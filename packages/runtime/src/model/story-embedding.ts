import { createHash } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { sha256Hex } from "@suiming/story";

import { embeddingDirectory, embeddingFiles } from "./story-retrieval-files.js";
import { localModel } from "./story-retrieval-model.js";

/** 只编码已授权的字符串。模型拿不到文件路径、项目服务或网络工具。 */
export interface StoryEmbedder {
	encode(texts: readonly string[], kind: "query" | "passage", signal?: AbortSignal): Promise<Float32Array[]>;
}

const loadModel = localModel(embeddingDirectory, embeddingFiles);
const version = [...Object.values(embeddingFiles), "cls-single-1"].join("/");

async function encodeOne(model: Awaited<ReturnType<typeof loadModel>>, text: string) {
	const tokens = model.tokenizer.encode(text).ids;
	if (tokens.length > 512) tokens.splice(511, tokens.length - 512);
	const output = (await model.run(tokens)).last_hidden_state;
	if (
		!(output?.data instanceof Float32Array) ||
		output.dims[0] !== 1 ||
		output.dims[1] !== tokens.length ||
		output.dims[2] !== 512
	)
		throw new Error("Unexpected BGE output");
	return output.data.slice(0, 512);
}

// 只在可丢弃的本机缓存中保存向量。它没有路径或文本，检索永远从当次可见原文枚举键。
async function vectorCache(projectId: string): Promise<DatabaseSync | undefined> {
	const dir = join(homedir(), ".suiming", "cache", "passages");
	let db: DatabaseSync | undefined;
	try {
		await mkdir(dir, { recursive: true, mode: 0o700 });
		const { DatabaseSync } = await import("node:sqlite");
		db = new DatabaseSync(join(dir, `${sha256Hex(projectId)}.sqlite`));
		// 每行约 2 KiB。普通表让 BLOB 留在数据页，主键索引只带键和行号。
		// 新库以较大页面减少空洞，旧库沿用原布局。映射只影响此连接的读取，仍逐行核对校验值。
		db.exec("PRAGMA page_size = 16384; PRAGMA mmap_size = 67108864");
		db.exec("CREATE TABLE IF NOT EXISTS vectors (id TEXT PRIMARY KEY, value BLOB NOT NULL)");
		return db;
	} catch {
		db?.close();
		return undefined;
	}
}

// 缓存行连同键校验，等长损坏或错配也只会触发重算。
function checksum(key: string, vector: Uint8Array) {
	return createHash("sha256").update(key).update(vector).digest();
}
function unpack(key: string, value: unknown) {
	if (!(value instanceof Uint8Array) || value.length !== 32 + 512 * 4) return;
	const data = value.subarray(32);
	if (!checksum(key, data).equals(value.subarray(0, 32))) return;
	return new Float32Array(Uint8Array.from(data).buffer);
}

// 一次只读事务查完整个请求，避免为上千个片段分别获取读锁。等待模型前释放事务。
function lookupBatch(db: DatabaseSync, keys: string[]) {
	const get = db.prepare("SELECT value FROM vectors WHERE id=?");
	db.exec("BEGIN");
	try {
		return keys.map((key) => unpack(key, get.get(key)?.value));
	} finally {
		db.exec("COMMIT");
	}
}

export function localStoryEmbedder(projectId?: string): StoryEmbedder {
	return {
		async encode(texts, kind, signal) {
			if (!texts.length) return [];
			signal?.throwIfAborted();
			const model = await loadModel();
			const db = kind === "passage" && projectId ? await vectorCache(projectId) : undefined;
			try {
				const keys = db ? texts.map((text) => sha256Hex(`${version}\n${text}`)) : [];
				const loaded = db ? lookupBatch(db, keys) : [];
				const save = db?.prepare("INSERT OR REPLACE INTO vectors VALUES (?,?)");
				const pending = new Map<string, Float32Array>();
				const flush = () => {
					if (!db || !save || !pending.size) return;
					// 一次事务写一批，推理与等待期间不占写锁。
					db.exec("BEGIN IMMEDIATE");
					for (const [key, vector] of pending) {
						const raw = new Uint8Array(vector.buffer, vector.byteOffset, vector.byteLength);
						save.run(key, Buffer.concat([checksum(key, raw), raw]));
					}
					db.exec("COMMIT");
					pending.clear();
				};
				const result: Float32Array[] = [];
				for (const [i, text] of texts.entries()) {
					signal?.throwIfAborted();
					const key = keys[i];
					let vector = loaded[i] ?? (key ? pending.get(key) : undefined);
					if (!vector) {
						vector = await encodeOne(
							model,
							kind === "query" ? `为这个句子生成表示以用于检索相关文章：${text}` : text,
						);
						signal?.throwIfAborted();
						if (key) pending.set(key, vector);
						if (pending.size >= 32) flush();
					}
					result.push(vector);
				}
				flush();
				return result;
			} finally {
				db?.close();
			}
		},
	};
}
