import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { ArtifactError, LocalProjectLock } from "../src/index.js";

test("project lock 拒绝双开、可安全释放并回收本机死进程锁", async () => {
	const root = await mkdtemp(join(tmpdir(), "suiming-project-lock-"));
	try {
		const first = await LocalProjectLock.acquire(root);
		await assert.rejects(
			() => LocalProjectLock.acquire(root),
			(error: unknown) => error instanceof ArtifactError && error.code === "project_locked",
		);
		await first.release();
		await first.release();

		const lockPath = join(root, ".suiming", "project.lock");
		await mkdir(dirname(lockPath), { recursive: true });
		await writeFile(
			lockPath,
			`${JSON.stringify({
				version: 1,
				token: "stale-token",
				pid: 2_147_483_647,
				hostname: hostname(),
				createdAt: "2026-09-03T00:00:00.000Z",
			})}\n`,
		);
		const reclaimed = await LocalProjectLock.acquire(root);
		await reclaimed.release();
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("project lock 带等待：别人释放之后在等待期内拿到，host 并行跑 suim 不必立刻失败", async () => {
	// waitMs 是为 host 同时跑几个 suim 设计的（作品锁只锁 open 与 commit，一瞬间就放）；原来只有超时那条路被测到。
	const root = await mkdtemp(join(tmpdir(), "suiming-project-lock-wait-"));
	try {
		const first = await LocalProjectLock.acquire(root);
		const waiting = LocalProjectLock.acquire(root, { waitMs: 3000 });
		setTimeout(() => void first.release(), 100);
		const second = await waiting;
		await second.release();
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("project lock 带等待：锁文件刚建好还没写完、或刚被放掉，等的一方照常等，不报「读不出是谁持有」", async () => {
	// 2026-10-07 CI 撞上：持有者在等的一方读文件前一刻放掉了锁，读到 ENOENT 就直接失败，等待期白给了。
	const root = await mkdtemp(join(tmpdir(), "suiming-project-lock-race-"));
	try {
		const lockPath = join(root, ".suiming", "project.lock");
		await mkdir(dirname(lockPath), { recursive: true });
		await writeFile(lockPath, "");
		const waiting = LocalProjectLock.acquire(root, { waitMs: 3000 });
		setTimeout(() => void rm(lockPath), 100);
		await (await waiting).release();
		// 同一时刻抢锁的一串：建文件、写内容、放掉的空档里总有人读到空文件或读不到文件
		await Promise.all(
			Array.from({ length: 20 }, async () => {
				const lock = await LocalProjectLock.acquire(root, { waitMs: 5000 });
				await lock.release();
			}),
		);
		// 一直读不出内容的锁文件（崩在建文件与写内容之间）等到期限照旧报错，由作者处理
		await writeFile(lockPath, "");
		await assert.rejects(LocalProjectLock.acquire(root, { waitMs: 100 }), {
			code: "project_locked",
			message: /读不出是谁持有/u,
		});
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});
