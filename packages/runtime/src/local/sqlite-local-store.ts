import { randomUUID } from "node:crypto";
import { mkdirSync, rmSync } from "node:fs";
import { hostname } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { sha256Hex } from "@suiming/story";
import type { SessionEvent } from "../agent/events.js";
import { ArtifactError } from "../artifact/errors.js";
import { leaseHolderAlive } from "./project-lock.js";
import { removeStaleSteering } from "./session-steering.js";

export interface SqliteLocalStoreOptions {
	databasePath: string;
	now?: () => Date;
}

export interface LocalProjectRecord {
	id: string;
	checkoutPath: string;
	createdAt: string;
	updatedAt: string;
}
function nonempty(value: string, label: string): string {
	const normalized = value.trim();
	if (normalized.length === 0 || normalized.includes("\0"))
		throw new ArtifactError("invalid_local_store_input", `${label} is invalid`);
	return normalized;
}

function projectRecord(row: Record<string, unknown>): LocalProjectRecord {
	return {
		id: row.id as string,
		checkoutPath: row.checkout_path as string,
		createdAt: row.created_at as string,
		updatedAt: row.updated_at as string,
	};
}

const LOCAL_STORE_SCHEMA_VERSION = 7;

interface Owner {
	id: string;
	session_id: string;
	pid: number;
	hostname: string;
}
export interface SessionWriter {
	id: string;
	file: string;
	register(): void;
	assertOwner(): void;
	release(): void;
}

/** 只登记对话文件、协调单写进程和投影 AG-UI。消息、调度和任务全部由 Pi Durable 存储。 */
export class SqliteLocalStore {
	readonly databasePath: string;
	readonly #database: DatabaseSync;
	readonly #now: () => Date;
	constructor(options: SqliteLocalStoreOptions) {
		this.databasePath = nonempty(options.databasePath, "databasePath");
		this.#now = options.now ?? (() => new Date());
		mkdirSync(dirname(this.databasePath), { recursive: true, mode: 0o700 });
		this.#database = new DatabaseSync(this.databasePath, { timeout: 5000 });
		try {
			this.#initialize();
		} catch (error) {
			this.#database.close();
			throw error;
		}
	}

	close(): void {
		this.#database.close();
	}

	project(projectId: string): LocalProjectRecord {
		const row = this.#database
			.prepare("SELECT id, checkout_path, created_at, updated_at FROM projects WHERE id = ?")
			.get(projectId) as Record<string, unknown> | undefined;
		if (row === undefined) throw new ArtifactError("project_not_found", `Project not found: ${projectId}`);
		return projectRecord(row);
	}

	/**
	 * `.suiming/` 就在作品目录里，数据库的位置即 checkout。目录被移动、改名或复制后登记的路径会过期，
	 * 这时按当前位置重新登记（数据库里只会有这一个 Project），不让作者的作品因为挪了目录就打不开。
	 */
	projectForCheckout(checkoutPath: string): LocalProjectRecord {
		const normalized = nonempty(checkoutPath, "checkoutPath");
		const select = "SELECT id, checkout_path, created_at, updated_at FROM projects";
		let rows = this.#database.prepare(`${select} WHERE checkout_path = ?`).all(normalized) as Record<
			string,
			unknown
		>[];
		if (rows.length === 0) {
			const all = this.#database.prepare(select).all() as Record<string, unknown>[];
			if (all.length === 1) {
				this.#database
					.prepare("UPDATE projects SET checkout_path = ?, updated_at = ? WHERE id = ?")
					.run(normalized, this.#timestamp(), all[0]?.id as string);
				rows = this.#database.prepare(`${select} WHERE checkout_path = ?`).all(normalized) as Record<
					string,
					unknown
				>[];
			}
		}
		if (rows.length === 0) {
			throw new ArtifactError("project_not_found", `No Local Project is registered at ${normalized}`);
		}
		if (rows.length !== 1) {
			throw new ArtifactError("local_store_corrupt", `Multiple Local Projects are registered at ${normalized}`);
		}
		return projectRecord(rows[0] as Record<string, unknown>);
	}

	/** 登记「这个目录是哪个 Project」。作品内容不进这里——创世版本由 `GitCanonStore.init` 写进 canon ref。 */
	createProject(input: { projectId: string; checkoutPath: string }): LocalProjectRecord {
		const projectId = nonempty(input.projectId, "projectId");
		const checkoutPath = nonempty(input.checkoutPath, "checkoutPath");
		if (this.#database.prepare("SELECT 1 AS found FROM projects WHERE id = ?").get(projectId) !== undefined) {
			throw new ArtifactError("project_already_exists", `Project already exists: ${projectId}`);
		}
		const timestamp = this.#timestamp();
		this.#database
			.prepare("INSERT INTO projects (id, checkout_path, created_at, updated_at) VALUES (?, ?, ?, ?)")
			.run(projectId, checkoutPath, timestamp, timestamp);
		return this.project(projectId);
	}

	sessionFile(sessionId: string): string {
		return join(dirname(this.databasePath), "sessions", `${sha256Hex(nonempty(sessionId, "sessionId"))}.sqlite`);
	}

	sessionIds(): string[] {
		return this.#database
			.prepare("SELECT id FROM conversation_files WHERE deleted=0 ORDER BY rowid")
			.all()
			.map((row) => String(row.id));
	}

	known(sessionId: string): boolean {
		const row = this.#database.prepare("SELECT deleted FROM conversation_files WHERE id=?").get(sessionId);
		if (row?.deleted) throw new ArtifactError("session_not_found", "这段对话已删除");
		return !!row;
	}

	#owner(): Owner | undefined {
		return this.#database.prepare("SELECT id, session_id, pid, hostname FROM writer WHERE slot=1").get() as unknown as
			| Owner
			| undefined;
	}

	writerId(sessionId: string): string | undefined {
		const owner = this.#owner();
		if (owner?.session_id === sessionId && leaseHolderAlive(owner)) return owner.id;
	}
	owns(sessionId: string): boolean {
		return this.writerId(sessionId) !== undefined;
	}

	/** 同一 checkout 只许一个执行进程写入。强杀后下一位写者可认领，读者不会触碰调度器。 */
	claim(sessionId: string): SessionWriter {
		const id = randomUUID();
		const file = this.sessionFile(sessionId);
		mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
		this.#transaction(() => {
			this.known(sessionId);
			const owner = this.#owner();
			if (owner && leaseHolderAlive(owner))
				throw new ArtifactError("session_running", `作品正由对话 ${owner.session_id} 使用，请等这轮结束`);
			if (owner?.hostname === hostname()) removeStaleSteering(owner.id);
			this.#database
				.prepare("INSERT OR REPLACE INTO writer (slot,id,session_id,pid,hostname) VALUES (1,?,?,?,?)")
				.run(id, sessionId, process.pid, hostname());
		});
		const assertOwner = () => {
			if (this.#owner()?.id !== id) throw new ArtifactError("session_owner_lost", "对话已经交给另一进程");
		};
		return {
			id,
			file,
			assertOwner,
			register: () =>
				this.#transaction(() => {
					assertOwner();
					this.#database.prepare("INSERT OR IGNORE INTO conversation_files (id) VALUES (?)").run(sessionId);
				}),
			release: () => {
				this.#database.prepare("DELETE FROM writer WHERE id=?").run(id);
			},
		};
	}

	deleteSession(sessionId: string) {
		if (!this.known(sessionId)) throw new ArtifactError("session_not_found", `找不到对话：${sessionId}`);
		const owner = this.claim(sessionId);
		try {
			this.#transaction(() => {
				owner.assertOwner();
				this.#database.prepare("UPDATE conversation_files SET deleted=1 WHERE id=?").run(sessionId);
				this.#database.prepare("DELETE FROM session_events WHERE session_id=?").run(sessionId);
			});
			for (const suffix of ["", "-wal", "-shm"]) rmSync(owner.file + suffix, { force: true });
		} finally {
			owner.release();
		}
	}

	appendEvent(event: SessionEvent) {
		this.#database
			.prepare("INSERT INTO session_events (session_id,sequence,event_json) VALUES (?,?,?)")
			.run(event.sessionId, event.sequence, JSON.stringify(event));
	}

	/** 新一轮只接上最后一次结束和其后尚未结束的事件，避免每次发送都解码整段长对话。 */
	projectionTail(sessionId: string) {
		const closed = this.#database
			.prepare(`SELECT sequence FROM session_events WHERE session_id=?
            AND json_extract(event_json,'$.event.type') IN ('RUN_FINISHED','RUN_ERROR') ORDER BY sequence DESC LIMIT 1`)
			.get(sessionId);
		return this.readSessionEvents(sessionId, closed ? Number(closed.sequence) - 1 : 0);
	}

	readSessionEvents(sessionId: string, afterSequence = 0): SessionEvent[] {
		const rows = this.#database
			.prepare("SELECT event_json FROM session_events WHERE session_id = ? AND sequence > ? ORDER BY sequence")
			.all(nonempty(sessionId, "session.id"), afterSequence) as { event_json: string }[];
		return rows.map((row) => JSON.parse(row.event_json) as SessionEvent);
	}
	#transaction<T>(operation: () => T): T {
		this.#database.exec("BEGIN IMMEDIATE");
		try {
			const result = operation();
			this.#database.exec("COMMIT");
			return result;
		} catch (error) {
			this.#database.exec("ROLLBACK");
			throw error;
		}
	}

	#timestamp(): string {
		return this.#now().toISOString();
	}
	#initialize(): void {
		const hasMeta =
			this.#database
				.prepare("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = 'schema_meta'")
				.get() !== undefined;
		if (hasMeta) {
			const versions = (
				this.#database.prepare("SELECT version FROM schema_meta ORDER BY version").all() as { version: number }[]
			).map((row) => row.version);
			if (versions.length !== 1 || versions[0] !== LOCAL_STORE_SCHEMA_VERSION)
				throw new ArtifactError(
					"unsupported_local_store_schema",
					`本地执行库 ${this.databasePath} 是 v${versions.join(" / v")}，这一版只认 v${LOCAL_STORE_SCHEMA_VERSION}，不能自动升级。先退出使用此作品的应用和 CLI，完整备份作品目录，包含 .git、.suiming/local.sqlite、可能存在的 SQLite 日志和 .suiming 下的所有对话文件；需要原对话时，用兼容的旧版打开备份副本。若只继续作品，可在另一个完整副本中移出整个 .suiming 后重新打开（或 suim init），接上 git 的 Canon 历史；旧对话不会自动迁入。`,
				);
		}
		// 切到 WAL 会改写文件头，须在接受库版本之后。
		this.#database.exec(`
			PRAGMA journal_mode=WAL;
			PRAGMA synchronous=FULL;
			PRAGMA foreign_keys=ON;
			CREATE TABLE IF NOT EXISTS schema_meta (
				version INTEGER PRIMARY KEY
			) STRICT;
			INSERT INTO schema_meta (version)
			SELECT ${LOCAL_STORE_SCHEMA_VERSION}
			WHERE NOT EXISTS (SELECT 1 FROM schema_meta);
			CREATE TABLE IF NOT EXISTS projects (
				id TEXT PRIMARY KEY,
				checkout_path TEXT NOT NULL UNIQUE,
				created_at TEXT NOT NULL,
				updated_at TEXT NOT NULL
			) STRICT;
			CREATE TABLE IF NOT EXISTS conversation_files(
				id TEXT PRIMARY KEY, deleted INTEGER NOT NULL DEFAULT 0
			) STRICT;
			CREATE TABLE IF NOT EXISTS writer(
				slot INTEGER PRIMARY KEY CHECK(slot=1), id TEXT NOT NULL,
				session_id TEXT NOT NULL, pid INTEGER NOT NULL, hostname TEXT NOT NULL
			) STRICT;
			CREATE TABLE IF NOT EXISTS session_events(
				session_id TEXT NOT NULL, sequence INTEGER NOT NULL, event_json TEXT NOT NULL,
				PRIMARY KEY(session_id,sequence)
			) STRICT;
		`);
	}
}
