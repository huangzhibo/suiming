// 只在作者主动安装时获取模型。只下载三个公开文件，不读取任何作品。
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, mkdtemp, rename, rm, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { parseArgs } from "node:util";
import {
	embeddingDirectory,
	embeddingFiles,
	rerankerDirectory,
	rerankerFiles,
} from "../packages/runtime/src/model/story-retrieval-files.ts";

const {
	values: { from, reranker },
} = parseArgs({ options: { from: { type: "string" }, reranker: { type: "boolean" } } });
const { remote, files, directory, env, label } = reranker
	? {
			remote: "https://huggingface.co/Xenova/bge-reranker-base/resolve/280bcc27a84e0b898c251e06fddb25171bd9b101/",
			files: rerankerFiles,
			directory: rerankerDirectory,
			env: "SUIMING_RERANKER_DIR",
			label: "精排",
		}
	: {
			remote: "https://huggingface.co/Xenova/bge-small-zh-v1.5/resolve/75c43b069aac4d136ba6bc1122f995fedcfd2781/",
			files: embeddingFiles,
			directory: embeddingDirectory,
			env: "SUIMING_EMBEDDING_DIR",
			label: "中文检索",
		};
const destination = resolve(directory());

async function digest(path) {
	const hash = createHash("sha256");
	for await (const chunk of createReadStream(path)) hash.update(chunk);
	return hash.digest("hex");
}

async function download(file) {
	const response = await fetch(remote + file, { signal: AbortSignal.timeout(420000) });
	if (!response.ok || !response.body)
		throw new Error(`下载 ${file} 失败（HTTP ${response.status}）。也可以用 --from 指定本地模型目录。`);
	return response.body;
}

async function install() {
	const existing = await stat(destination).catch((error) => {
		if (error.code !== "ENOENT") throw error;
	});
	if (existing) {
		for (const [file, sha] of Object.entries(files)) {
			if ((await digest(join(destination, file)).catch(() => undefined)) !== sha)
				throw new Error(`模型目录中有缺失或不同的文件，已保留。请检查该目录或指定新的 ${env}。`);
		}
		console.log(`已有本地${label}模型，校验通过。`);
		return;
	}
	await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
	const staging = await mkdtemp(join(dirname(destination), ".bge-"));
	try {
		for (const [file, sha] of Object.entries(files)) {
			console.log(`正在${from ? "导入" : "下载"} ${file}…`);
			const path = join(staging, file);
			await mkdir(dirname(path), { recursive: true });
			await pipeline(
				from ? createReadStream(join(from, file)) : await download(file),
				createWriteStream(path, { flags: "wx" }),
			);
			if ((await digest(path)) !== sha) throw new Error(`${file} 的 SHA-256 与指定版本不同，未安装。`);
		}
		await rename(staging, destination);
		console.log(`本地${label}模型已安装。可用 suim search --mode hybrid${reranker ? " --rerank" : ""} 查找情节。`);
	} finally {
		await rm(staging, { recursive: true, force: true });
	}
}
await install();
