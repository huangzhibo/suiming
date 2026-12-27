import assert from "node:assert/strict";
import { cp, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { GitCanonStore } from "../src/artifact/git-canon-store.js";
import { agentTurn } from "../src/harness/agent.js";
import { CheckpointArchive } from "../src/harness/checkpoint-archive.js";
import {
	ArtifactError,
	composeReviewFile,
	InMemoryExecutionState,
	LocalProjectService,
	materializeOpenStoryDirectorySnapshot,
	type OpenPackageFile,
	readOpenStoryDirectory,
	reviewCurrency,
	reviewsIn,
	SqliteLocalStore,
	SuimingHarness,
	targetArtifactIdentity,
	textCurrencies,
	validateStoryProjectCandidate,
} from "../src/index.js";
import { LocalCheckoutSynchronizer } from "../src/local/checkout-synchronizer.js";
import { call, fauxGateway, reply, say } from "./harness-fixtures.js";
import { sampleWorkFiles } from "./sample-work.js";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

interface ServiceFixture {
	root: string;
	checkoutPath: string;
	files: OpenPackageFile[];
}

async function createServiceFixture(): Promise<ServiceFixture> {
	const root = await mkdtemp(join(tmpdir(), "suiming-local-service-"));
	const checkoutPath = join(root, "checkout");
	await materializeOpenStoryDirectorySnapshot(checkoutPath, sampleWorkFiles());
	await writeFile(join(checkoutPath, "README.md"), "# Repository auxiliary\n");
	return { root, checkoutPath, files: sampleWorkFiles() };
}

async function cleanup(fixture: ServiceFixture): Promise<void> {
	await rm(fixture.root, { recursive: true, force: true });
}

function byPath(files: readonly OpenPackageFile[]): Map<string, string> {
	return new Map(files.map((file) => [file.path, `${file.mediaType}:${Buffer.from(file.bytes).toString("base64")}`]));
}

test("Local Project application service 从真实 checkout 计算、检查并提交 host diff", async () => {
	const fixture = await createServiceFixture();
	let service: LocalProjectService | undefined;
	try {
		service = await LocalProjectService.init({ checkoutPath: fixture.checkoutPath, projectId: "project-1" });
		const genesis = service.project().headRevisionId;
		assert.equal((await service.status()).state, "clean");

		const beatPath = join(fixture.checkoutPath, "outline", "story", "vol-0001", "beat-0002.md");
		const beat = decoder.decode(await readFile(beatPath));
		await writeFile(beatPath, beat.replace("各船同时点火", "二十艘船同时点火"));

		const diff = await service.status();
		assert.equal(diff.state, "dirty");
		assert.equal(diff.baseRevisionId, genesis);
		assert.deepEqual(
			diff.entries.map((entry) => [entry.kind, entry.before?.path, entry.after?.path]),
			[["modified", "outline/story/vol-0001/beat-0002.md", "outline/story/vol-0001/beat-0002.md"]],
		);
		assert.equal((await service.check()).inspection.check.state.passed, true);

		const committed = await service.commitCheckout();
		assert.equal(committed.created, true);
		assert.equal(committed.revision.parentId, genesis);
		assert.equal((await service.status()).state, "clean");
		assert.equal((await service.commitCheckout()).created, false);
		service.close();

		service = await LocalProjectService.open(fixture.checkoutPath);
		assert.equal((await service.history()).length, 2);
		assert.equal(service.project().headRevisionId, committed.revision.id);
		assert.equal(decoder.decode(await readFile(join(fixture.checkoutPath, "README.md"))), "# Repository auxiliary\n");

		const exported = await service.exportRevision();
		const destination = join(fixture.root, "exported");
		await service.materializeRevision(destination);
		assert.deepEqual(byPath((await readOpenStoryDirectory(destination)).files), byPath(exported));
	} finally {
		service?.close();
		await cleanup(fixture);
	}
});

test("多次跨进程提交后仍能找回早期操作，消费历史和回执不能改写下一次查询", async () => {
	const checkoutPath = await mkdtemp(join(tmpdir(), "suiming-long-history-"));
	const { service: writer } = await LocalProjectService.initWithStarter({ checkoutPath });
	const reader = await LocalProjectService.open(checkoutPath);
	try {
		const [genesis] = await reader.history();
		assert.ok(genesis);
		const initial = genesis.id;
		genesis.id = "本次视图的临时值";
		assert.equal((await reader.history())[0]?.id, initial);
		assert.equal(await reader.committedRevision("edit-0"), undefined);
		const path = join(checkoutPath, "intent", "过河.md");
		await mkdir(dirname(path), { recursive: true });
		for (let i = 0; i <= 65; i++) {
			await writeFile(path, `第 ${i} 稿，摆渡人不留姓名。\n`);
			const { revision } = await writer.commitCheckout({ commandId: `edit-${i}` });
			assert.equal((await writer.committedRevision(`edit-${i}`))?.id, revision.id);
			if (i === 0) assert.equal((await reader.committedRevision("edit-0"))?.id, revision.id);
		}
		const latest = await reader.history();
		assert.equal(latest.length, 67);
		assert.equal(reader.project().headRevisionId, latest.at(-1)?.id);
		assert.equal((await reader.committedRevision("edit-65"))?.id, latest.at(-1)?.id);
		const old = await reader.committedRevision("edit-0");
		assert.ok(old);
		assert.deepEqual(old, latest[1]);
		old.id = "不属于作品";
		assert.deepEqual(await reader.committedRevision("edit-0"), latest[1]);
		assert.deepEqual(await reader.history(), latest);
		assert.equal(await reader.committedRevision("edit-66"), undefined);
	} finally {
		reader.close();
		writer.close();
		await rm(checkoutPath, { recursive: true, force: true });
	}
});

test("另一个进程推进了 Canon：本实例读状态、提交都以当前 Canon 为基线，不停在自己打开时的版本", async () => {
	// 2026-10-01 斗破真实运行：CLI 提交到 r7，开着的桌面还停在 r4，把已提交的文件标成「候选未提交」；
	// 作者此时在桌面提交，会因基线不是当前 Canon 被拒，直到重开作品。桌面、CLI 与 host 的 suim commit
	// 是不同进程里的不同实例，作品锁只锁 open 与 commit，谁都不是 canon ref 的唯一写入者。
	const fixture = await createServiceFixture();
	let desktop: LocalProjectService | undefined;
	let cli: LocalProjectService | undefined;
	try {
		desktop = await LocalProjectService.init({ checkoutPath: fixture.checkoutPath, projectId: "project-1" });
		cli = await LocalProjectService.open(fixture.checkoutPath);
		const beatPath = join(fixture.checkoutPath, "outline", "story", "vol-0001", "beat-0002.md");
		const beat = decoder.decode(await readFile(beatPath));
		await writeFile(beatPath, beat.replace("各船同时点火", "二十艘船同时点火"));
		const elsewhere = await cli.commitCheckout();
		assert.equal(elsewhere.created, true);

		const status = await desktop.status();
		assert.equal(status.state, "clean");
		assert.equal(status.baseRevisionId, elsewhere.revision.id);
		assert.equal(desktop.project().headRevisionId, elsewhere.revision.id);

		await writeFile(beatPath, beat.replace("各船同时点火", "各船一齐点火"));
		const mine = await desktop.commitCheckout();
		assert.equal(mine.created, true);
		assert.equal(mine.revision.parentId, elsewhere.revision.id);
	} finally {
		cli?.close();
		desktop?.close();
		await cleanup(fixture);
	}
});

test("Local Project 将 symlink 与系统 canonical path 归一为同一 checkout identity", async () => {
	const fixture = await createServiceFixture();
	const aliasPath = join(fixture.root, "checkout-alias");
	let service: LocalProjectService | undefined;
	try {
		await symlink(fixture.checkoutPath, aliasPath, "dir");
		service = await LocalProjectService.init({ checkoutPath: aliasPath, projectId: "project-canonical-path" });
		assert.equal(service.paths.checkoutPath, await realpath(fixture.checkoutPath));
		service.close();
		service = await LocalProjectService.open(fixture.checkoutPath);
		assert.equal(service.projectId, "project-canonical-path");
	} finally {
		service?.close();
		await cleanup(fixture);
	}
});

test("revision rollback 从当前 head 创建恢复 revision，并准确恢复历史作品文件", async () => {
	const fixture = await createServiceFixture();
	let service: LocalProjectService | undefined;
	try {
		service = await LocalProjectService.init({ checkoutPath: fixture.checkoutPath, projectId: "project-rollback" });
		const activeService = service;
		const targetRevisionId = service.project().headRevisionId;
		const targetFiles = await service.exportRevision(targetRevisionId);
		const changed = await service.commitManagedChangeSet({
			baseRevisionId: targetRevisionId,
			operations: [
				{
					operation: "replace",
					identity: targetArtifactIdentity("character", "黄盖"),
					path: "world/characters/黄盖.md",
					mediaType: "text/markdown; charset=utf-8",
					bytes: encoder.encode("---\nname: 黄盖\n---\n这是回退前的临时人物版本。\n"),
				},
			],
		});
		const rolledBack = await service.rollbackRevision(targetRevisionId);
		assert.equal(rolledBack.created, true);
		assert.equal(rolledBack.previousHeadRevisionId, changed.id);
		assert.equal(rolledBack.revision.parentId, changed.id);
		assert.equal(rolledBack.targetRevisionId, targetRevisionId);
		assert.ok(rolledBack.changes.some((change) => change.path === "world/characters/黄盖.md"));
		assert.deepEqual(byPath(await service.exportRevision()), byPath(targetFiles));
		assert.deepEqual(byPath((await readOpenStoryDirectory(fixture.checkoutPath)).files), byPath(targetFiles));
		assert.equal((await service.history()).length, 3);

		const noOp = await service.rollbackRevision(rolledBack.revision.id);
		assert.equal(noOp.created, false);
		assert.equal(noOp.revision.id, rolledBack.revision.id);
		assert.deepEqual(noOp.changes, []);

		const characterPath = join(fixture.checkoutPath, "world", "characters", "黄盖.md");
		await writeFile(characterPath, `${await readFile(characterPath, "utf8")}未提交候选。\n`);
		await assert.rejects(
			() => activeService.rollbackRevision(targetRevisionId),
			(error: unknown) => error instanceof ArtifactError && error.code === "dirty_checkout",
		);
	} finally {
		service?.close();
		await cleanup(fixture);
	}
});

test("host 提交 StoryText 后正文时效从 git 历史派生：Design 闭包没变是 current，改了闭包里的文件就是 design-changed，重开也一样", async () => {
	const fixture = await createServiceFixture();
	let service: LocalProjectService | undefined;
	try {
		service = await LocalProjectService.init({ checkoutPath: fixture.checkoutPath, projectId: "project-1" });
		await mkdir(join(fixture.checkoutPath, "text"), { recursive: true });
		await writeFile(join(fixture.checkoutPath, "text", "beat-0001.md"), "黄盖走入赤壁，在木匣中找到火船。\n");
		await writeFile(join(fixture.checkoutPath, "text", "beat-0002.md"), "约定那夜，二十艘火船一齐点火，直冲曹营。\n");
		const committed = await service.commitCheckout();
		assert.equal(committed.created, true);
		const currencies = async (project: LocalProjectService) => {
			const reader = project.historyReader();
			const head = project.project().headRevisionId;
			return textCurrencies(reader, head, await reader.snapshot(head));
		};
		assert.deepEqual(await currencies(service), [
			{ textId: "beat-0001", state: "current", writtenAt: committed.revision.id, changed: [] },
			{ textId: "beat-0002", state: "current", writtenAt: committed.revision.id, changed: [] },
		]);

		service.close();
		service = await LocalProjectService.open(fixture.checkoutPath);
		assert.ok((await currencies(service)).every((entry) => entry.state === "current"));

		await writeFile(
			join(fixture.checkoutPath, "world", "characters", "黄盖.md"),
			"---\nname: 黄盖\n---\n宁可自己受刑，也不让计谋露出破绽。\n",
		);
		await service.commitCheckout();
		assert.deepEqual(
			(await currencies(service)).map((entry) => [entry.state, entry.writtenAt, entry.changed]),
			[
				["design-changed", committed.revision.id, ["world/characters/黄盖.md"]],
				["design-changed", committed.revision.id, ["world/characters/黄盖.md"]],
			],
		);
	} finally {
		service?.close();
		await cleanup(fixture);
	}
});
test("host 换卷是改 index 加 mv 两步，diff 里两个 artifact 都算改过", async () => {
	const fixture = await createServiceFixture();
	let service: LocalProjectService | undefined;
	try {
		service = await LocalProjectService.init({ checkoutPath: fixture.checkoutPath, projectId: "project-1" });
		const indexPath = join(fixture.checkoutPath, "outline", "story", "index.yaml");
		await writeFile(
			indexPath,
			"schema_version: 2\nvolumes:\n  - id: vol-0001\n    title: 赤壁之战\n    beat_ids: [beat-0001]\n  - id: vol-0002\n    title: 余波\n    beat_ids: [beat-0002]\n",
		);
		const from = join(fixture.checkoutPath, "outline", "story", "vol-0001", "beat-0002.md");
		const to = join(fixture.checkoutPath, "outline", "story", "vol-0002", "beat-0002.md");
		await mkdir(dirname(to), { recursive: true });
		await rename(from, to);

		const diff = await service.status();
		// 文件挪了位置、内容一个字没改，也是这个 artifact 变了：路径是事实，不是从 index 推出来的。
		assert.deepEqual(
			diff.entries.map((entry) => [entry.kind, entry.identity.kind, entry.identity.localId]),
			[
				["modified", "story-beat", "beat-0002"],
				["modified", "story-index", "main"],
			],
		);
		const beatEntry = diff.entries.find((entry) => entry.identity.kind === "story-beat");
		assert.equal(beatEntry?.before?.path, "outline/story/vol-0001/beat-0002.md");
		assert.equal(beatEntry?.after?.path, "outline/story/vol-0002/beat-0002.md");
		await service.commitCheckout();
		assert.equal((await service.status()).state, "clean");
		assert.equal(decoder.decode(await readFile(to)).includes("各船同时点火"), true);
	} finally {
		service?.close();
		await cleanup(fixture);
	}
});

test("非法 host candidate 不推进 ProjectRevision，Agent 也不能覆盖 dirty checkout", async () => {
	const fixture = await createServiceFixture();
	let service: LocalProjectService | undefined;
	try {
		service = await LocalProjectService.init({ checkoutPath: fixture.checkoutPath, projectId: "project-1" });
		const activeService = service;
		const genesis = service.project().headRevisionId;
		const characterPath = join(fixture.checkoutPath, "world", "characters", "黄盖.md");
		await writeFile(characterPath, "---\nname: 黄盖\nfamily:\n  parent: [不存在的人]\n---\n错误引用。\n");
		await assert.rejects(() => activeService.check());
		await assert.rejects(() => activeService.commitCheckout());
		assert.equal(service.project().headRevisionId, genesis);

		await assert.rejects(
			() =>
				activeService.commitManagedChangeSet({
					baseRevisionId: genesis,
					operations: [
						{
							operation: "replace",
							identity: targetArtifactIdentity("character", "黄盖"),
							path: "world/characters/黄盖.md",
							mediaType: "text/markdown; charset=utf-8",
							bytes: encoder.encode("---\nname: 黄盖\n---\nAgent candidate。\n"),
						},
					],
				}),
			(error: unknown) => error instanceof ArtifactError && error.code === "dirty_checkout",
		);
		assert.equal(decoder.decode(await readFile(characterPath)).includes("不存在的人"), true);
	} finally {
		service?.close();
		await cleanup(fixture);
	}
});

test("Story 根下放错路径的文件：状态与 diff 照常读得出来并点名它，check 与 commit 拒绝，挪走之后照常提交", async () => {
	// 2026-10-01 斗破那一轮：Agent 写了 world/secrets/x.md，扫描直接抛错，整部作品连 session list 都读不出来。
	const fixture = await createServiceFixture();
	let service: LocalProjectService | undefined;
	try {
		service = await LocalProjectService.init({ checkoutPath: fixture.checkoutPath, projectId: "project-1" });
		const activeService = service;
		const genesis = service.project().headRevisionId;
		const stray = join(fixture.checkoutPath, "world", "secrets", "secret-x.md");
		await mkdir(dirname(stray), { recursive: true });
		await writeFile(stray, "# 一个秘密\n");
		await writeFile(join(fixture.checkoutPath, "world", "characters", "黄盖.md"), "---\nname: 黄盖\n---\n改过。\n");

		const status = await service.status();
		assert.equal(status.state, "dirty");
		assert.deepEqual(
			status.ignored.filter((entry) => entry.kind === "unrecognized"),
			[{ path: "world/secrets/secret-x.md", kind: "unrecognized" }],
		);
		const unrecognized = (error: unknown) =>
			error instanceof ArtifactError &&
			error.code === "unsupported_story_package_path" &&
			error.message.includes("world/secrets/secret-x.md");
		await assert.rejects(() => activeService.check(), unrecognized);
		await assert.rejects(() => activeService.commitCheckout(), unrecognized);
		assert.equal(service.project().headRevisionId, genesis);

		await rm(dirname(stray), { recursive: true });
		const committed = await service.commitCheckout();
		assert.equal(committed.created, true);
	} finally {
		service?.close();
		await cleanup(fixture);
	}
});

test("Agent managed ChangeSet 原子回写 checkout，且保留仓库辅助文件", async () => {
	const fixture = await createServiceFixture();
	let service: LocalProjectService | undefined;
	try {
		service = await LocalProjectService.init({ checkoutPath: fixture.checkoutPath, projectId: "project-1" });
		const genesis = service.project().headRevisionId;
		const revision = await service.commitManagedChangeSet({
			baseRevisionId: genesis,
			operations: [
				{
					operation: "replace",
					identity: targetArtifactIdentity("character", "黄盖"),
					path: "world/characters/黄盖.md",
					mediaType: "text/markdown; charset=utf-8",
					bytes: encoder.encode("---\nname: 黄盖\n---\n宁可自己受刑，也不让计谋露出破绽，事后也认这顿打。\n"),
				},
			],
		});
		assert.equal(revision.parentId, genesis);
		assert.equal((await service.status()).state, "clean");
		assert.equal(
			decoder
				.decode(await readFile(join(fixture.checkoutPath, "world", "characters", "黄盖.md")))
				.includes("这顿打"),
			true,
		);
		assert.equal(decoder.decode(await readFile(join(fixture.checkoutPath, "README.md"))), "# Repository auxiliary\n");
		await assert.rejects(() => readFile(join(fixture.checkoutPath, ".suiming", "checkout-write.json")));
	} finally {
		service?.close();
		await cleanup(fixture);
	}
});

test("open 能恢复 Canon 已推进但 checkout 尚未写回的崩溃窗口", async () => {
	const fixture = await createServiceFixture();
	let service: LocalProjectService | undefined;
	try {
		service = await LocalProjectService.init({ checkoutPath: fixture.checkoutPath, projectId: "project-1" });
		const paths = service.paths;
		const genesis = service.project().headRevisionId;
		service.close();
		service = undefined;

		// 模拟写前日志已经确认、canon ref 已移、checkout 还没开始写的崩溃窗口。
		const before = (await readOpenStoryDirectory(paths.checkoutPath)).files;
		const canon = new GitCanonStore({ dir: paths.checkoutPath });
		const committed = await canon.commit(
			"project-1",
			{
				baseRevisionId: genesis,
				operations: [
					{
						operation: "replace",
						identity: targetArtifactIdentity("character", "黄盖"),
						path: "world/characters/黄盖.md",
						mediaType: "text/markdown; charset=utf-8",
						bytes: encoder.encode("---\nname: 黄盖\n---\n崩溃恢复后的权威人物版本。\n"),
					},
				],
			},
			validateStoryProjectCandidate,
			undefined,
			async (id, after) => new LocalCheckoutSynchronizer(paths.checkoutPath).prepare(before, after, id, genesis),
		);
		assert.equal(
			decoder
				.decode(await readFile(join(fixture.checkoutPath, "world", "characters", "黄盖.md")))
				.includes("崩溃恢复后的权威人物版本"),
			false,
		);

		service = await LocalProjectService.open(fixture.checkoutPath);
		assert.equal(service.project().headRevisionId, committed.id);
		assert.equal((await service.status()).state, "clean");
		assert.equal(
			decoder
				.decode(await readFile(join(fixture.checkoutPath, "world", "characters", "黄盖.md")))
				.includes("崩溃恢复后的权威人物版本"),
			true,
		);
	} finally {
		service?.close();
		await cleanup(fixture);
	}
});

test("open 只收敛持有进程已死的 running session：回 idle 记 process_restart，子任务标 interrupted", async () => {
	const fixture = await createServiceFixture();
	let service: LocalProjectService | undefined;
	try {
		service = await LocalProjectService.init({ checkoutPath: fixture.checkoutPath, projectId: "project-1" });
		const paths = service.paths;
		const genesis = service.project().headRevisionId;
		service.close();
		service = undefined;

		const store = new SqliteLocalStore({ databasePath: paths.databasePath, objectRootPath: paths.objectRootPath });
		const execution = new InMemoryExecutionState({ commit: (delta) => store.applyExecutionDelta(delta) });
		execution.createSession({
			commandId: "session:create",
			id: "session-1",
			projectId: "project-1",
			baseRevisionId: genesis,
		});
		execution.startTurn({
			commandId: "turn:start",
			sessionId: "session-1",
			lease: { ownerId: "owner-1", pid: 1, hostname: "elsewhere", acquiredAt: new Date().toISOString() },
		});
		execution.addTask({ commandId: "task:add", id: "task-1", sessionId: "session-1", kind: "main", key: "a" });
		execution.createSession({
			commandId: "session:create:2",
			id: "session-2",
			projectId: "project-1",
			baseRevisionId: genesis,
		});
		execution.startTurn({
			commandId: "turn:start:2",
			sessionId: "session-2",
			lease: { ownerId: "owner-2", pid: process.pid, hostname: hostname(), acquiredAt: new Date().toISOString() },
		});
		store.close();

		service = await LocalProjectService.open(fixture.checkoutPath);
		const recovered = service.loadExecutionEntities();
		const dead = recovered.sessions.find((session) => session.id === "session-1");
		assert.equal(dead?.status, "idle");
		assert.equal(dead?.lease, undefined);
		assert.equal(dead?.lastFailure?.code, "process_restart");
		assert.equal(recovered.tasks[0]?.status, "interrupted");
		const alive = recovered.sessions.find((session) => session.id === "session-2");
		assert.equal(alive?.status, "running", "本机还活着的进程持有的 session 不是崩溃遗留");
	} finally {
		service?.close();
		await cleanup(fixture);
	}
});

test("canon ref 丢了（例如 .git 被删）时 open 拒绝，不把没过 Checker 的 checkout 写成新的创世版本", async () => {
	// 2026-10-04 审查发现：open 曾在这里按当前 checkout 直接建 Canon，绕过 Checker。
	const fixture = await createServiceFixture();
	try {
		const service = await LocalProjectService.init({ checkoutPath: fixture.checkoutPath, projectId: "project-1" });
		const history = await service.history();
		service.close();
		await rename(join(fixture.checkoutPath, ".git"), join(fixture.root, "git-backup"));
		const characterPath = join(fixture.checkoutPath, "world", "characters", "黄盖.md");
		await writeFile(characterPath, "---\nname: 黄盖\nfamily:\n  parent: [不存在的人]\n---\n错误引用。\n");

		await assert.rejects(
			LocalProjectService.open(fixture.checkoutPath),
			(error: unknown) =>
				error instanceof ArtifactError &&
				error.code === "local_project_canon_missing" &&
				error.message.includes("先保留整个作品目录") &&
				error.message.includes("恢复 refs/suiming/canon") &&
				!error.message.includes("挪走"),
		);
		await assert.rejects(readFile(join(fixture.checkoutPath, ".git", "HEAD")), { code: "ENOENT" });

		// 恢复原 .git，保留原版本与候选；不以重建创世版本冒充恢复。
		await rename(join(fixture.root, "git-backup"), join(fixture.checkoutPath, ".git"));
		const recovered = await LocalProjectService.open(fixture.checkoutPath);
		try {
			assert.deepEqual(await recovered.history(), history);
			assert.match(await readFile(characterPath, "utf8"), /错误引用/u);
			await assert.rejects(recovered.commitCheckout(), "找回 Canon 不等于候选绕过 Checker");
		} finally {
			recovered.close();
		}
	} finally {
		await cleanup(fixture);
	}
});

test("审稿文件与作品变更同一次提交；重开后审稿从版本快照读回并按历史判时效", async () => {
	const fixture = await createServiceFixture();
	let service: LocalProjectService | undefined;
	try {
		service = await LocalProjectService.init({ checkoutPath: fixture.checkoutPath, projectId: "project-1" });
		const genesis = service.project().headRevisionId;
		const review = composeReviewFile(await service.historyReader().snapshot(genesis), {
			layer: "design",
			scope: { kind: "book" },
			revision: genesis,
			draft: {
				verdict: "pass",
				summary: "更新后的 Design 检查通过。",
				findings: [],
				uncovered: [],
				uncertainties: [],
			},
		});
		await writeFile(
			join(fixture.checkoutPath, "world", "characters", "黄盖.md"),
			"---\nname: 黄盖\n---\n宁可自己受刑，也不让计谋露出破绽，并愿意事后认下这顿打。\n",
		);
		await mkdir(join(fixture.checkoutPath, "review"), { recursive: true });
		await writeFile(join(fixture.checkoutPath, review.path), review.content);

		const committed = await service.commitCheckout();
		assert.equal(committed.created, true);
		assert.deepEqual(committed.diff.entries.map((entry) => [entry.kind, entry.identity.kind]).sort(), [
			["added", "review"],
			["modified", "character"],
		]);
		assert.equal((await service.commitCheckout()).created, false);
		const exported = await service.exportRevision(committed.revision.id);
		assert.ok(exported.some((file) => file.path === review.path));

		service.close();
		service = await LocalProjectService.open(fixture.checkoutPath);
		const reader = service.historyReader();
		const head = service.project().headRevisionId;
		const candidate = await reader.snapshot(head);
		const restored = reviewsIn(candidate);
		assert.deepEqual(
			restored.map((item) => [item.id, item.file.draft.verdict, item.file.revision]),
			[[review.id, "pass", genesis]],
		);
		// 审的是 genesis，head 多了一次 Design 修改：审稿已 stale，changed 点名是哪个文件。
		assert.deepEqual(await reviewCurrency(reader, head, candidate, restored[0] as never), {
			state: "stale",
			changed: ["world/characters/黄盖.md"],
			revision: genesis,
		});
	} finally {
		service?.close();
		await cleanup(fixture);
	}
});
test("作品目录移动或改名后，Local Project 按当前位置重新登记，历史不丢", async () => {
	const fixture = await createServiceFixture();
	try {
		const initial = await LocalProjectService.init({ checkoutPath: fixture.checkoutPath, projectId: "moved" });
		const headRevisionId = initial.project().headRevisionId;
		initial.close();
		const movedPath = join(fixture.root, "moved-checkout");
		await rename(fixture.checkoutPath, movedPath);

		const reopened = await LocalProjectService.open(movedPath);
		try {
			assert.equal(reopened.projectId, "moved");
			assert.equal(reopened.project().checkoutPath, await realpath(movedPath));
			assert.equal(reopened.project().headRevisionId, headRevisionId);
			assert.equal((await reopened.status()).state, "clean");
			assert.equal((await reopened.history()).length, 1);
		} finally {
			reopened.close();
		}
	} finally {
		await rm(fixture.root, { recursive: true, force: true });
	}
});

test("init 校验失败不留下 .suiming：锁建出的目录随失败收回，已有的 .suiming 不动", async () => {
	const root = await mkdtemp(join(tmpdir(), "suiming-local-init-fail-"));
	try {
		await materializeOpenStoryDirectorySnapshot(root, sampleWorkFiles());
		await mkdir(join(root, "source/source_old"), { recursive: true });
		await writeFile(join(root, "source/source_old/source.yaml"), "schema_version: 3\nsource_id: old\n");
		await writeFile(join(root, "source/source_old/original.bin"), "旧材料\n");
		await writeFile(join(root, "source/source_old/material.txt"), "旧材料\n");
		await assert.rejects(LocalProjectService.init({ checkoutPath: root }), { code: "invalid_document" });
		await assert.rejects(readFile(join(root, ".suiming")), { code: "ENOENT" });
		// 作者自己已有 .suiming（例如放了别的东西）时不删。
		await mkdir(join(root, ".suiming"));
		await writeFile(join(root, ".suiming/keep.txt"), "mine\n");
		await assert.rejects(LocalProjectService.init({ checkoutPath: root }), { code: "invalid_document" });
		assert.equal(await readFile(join(root, ".suiming/keep.txt"), "utf8"), "mine\n");
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("完整冷备份在新目录保留 Canon、未提交文件、对话与子任务，沿原会话继续而不重跑旧动作", async () => {
	const fixture = await createServiceFixture();
	let service: LocalProjectService | undefined;
	try {
		service = await LocalProjectService.init({ checkoutPath: fixture.checkoutPath });
		const models = fauxGateway(
			"backup-faux",
			[
				call("delegate", { profile: "main", goal: "把长期选择写入 intent/选择.md" }),
				call("write", { path: "intent/选择.md", content: "选择要有代价。" }),
				call("submit_task", { summary: "已写入长期选择。" }),
				call("commit", { summary: "保存长期选择" }),
				reply("历史回复，需要完整保留。".repeat(8000)),
			],
			{ main: "main", reviewer: "main" },
		);
		const first = await say(new SuimingHarness({ project: service, models }), "请保留角色选择的代价。");
		assert.equal(first.failure, undefined);
		await writeFile(join(fixture.checkoutPath, "world/places/赤壁.md"), "第三版赤壁。\n");
		await service.commitCheckout();
		await writeFile(join(fixture.checkoutPath, "intent/未提交.md"), "候选也必须随完整备份保留。\n");
		await writeFile(join(fixture.checkoutPath, "README.md"), "仓库辅助文件也要保留。\n");
		service.queueInbox(first.sessionId, "迁移后继续，保留旧消息。", "backup-inbox");
		const history = await service.history();
		assert.equal(history.length, 3);
		const initial = service;
		const snapshots = await Promise.all(history.map((r) => initial.exportRevision(r.id)));
		const candidate = await service.checkoutCandidate();
		const entities = service.loadExecutionEntities();
		const events = service.readSessionEvents(first.sessionId);
		const checkpoints = await Promise.all(
			[...entities.sessions, ...entities.tasks].map(async (entity) => {
				assert.ok(entity.checkpointRef);
				return new CheckpointArchive(initial).read(
					(await initial.readExecutionObject(entity.checkpointRef.id)).bytes,
				);
			}),
		);
		service.close();
		const backup = join(fixture.root, "backup");
		await cp(fixture.checkoutPath, backup, { recursive: true, errorOnExist: true, force: false });
		// 恢复到新目录，备份保持不动；移开旧位置可暴露意外读取旧绝对路径。
		await rename(fixture.checkoutPath, join(fixture.root, "old-location"));
		const restored = join(fixture.root, "restored");
		await cp(backup, restored, { recursive: true, errorOnExist: true, force: false });
		service = await LocalProjectService.open(restored);
		assert.deepEqual(await service.history(), history);
		const recovered = service;
		assert.deepEqual(await Promise.all(history.map((r) => recovered.exportRevision(r.id))), snapshots);
		assert.deepEqual(await service.checkoutCandidate(), candidate);
		assert.deepEqual(service.loadExecutionEntities(), entities);
		assert.deepEqual(service.readSessionEvents(first.sessionId), events);
		assert.equal(service.project().checkoutPath, await realpath(restored));
		assert.equal(await readFile(join(restored, "README.md"), "utf8"), "仓库辅助文件也要保留。\n");
		for (const [i, entity] of [...entities.sessions, ...entities.tasks].entries()) {
			assert.ok(entity.checkpointRef);
			assert.deepEqual(
				await new CheckpointArchive(service).read(
					(await service.readExecutionObject(entity.checkpointRef.id)).bytes,
				),
				checkpoints[i],
			);
			if ("result" in entity && entity.result) await service.readExecutionObject(entity.result.id);
		}
		let requests = 0;
		const continued = new SuimingHarness({
			project: service,
			models: fauxGateway(
				"backup-faux",
				[
					(context) => {
						requests++;
						const messages = JSON.stringify(context.messages);
						assert.match(messages, /请保留角色选择的代价/u);
						assert.match(messages, /历史回复，需要完整保留/u);
						assert.match(messages, /迁移后继续，保留旧消息/u);
						return reply("迁移后接着同一对话。");
					},
				],
				{ main: "main", reviewer: "main" },
			),
		});
		assert.equal((await continued.turn(first.sessionId, {}, (handle) => agentTurn(handle))).failure, undefined);
		assert.equal(requests, 1, "只发起新一轮请求，不重放已完成任务");
		assert.equal(service.loadExecutionEntities().tasks.length, entities.tasks.length);
		assert.deepEqual(await service.history(), history, "打开和继续对话不凭空产生版本");
		assert.equal((await service.status()).state, "dirty", "未提交候选没有被自动提交或覆盖");
	} finally {
		service?.close();
		await cleanup(fixture);
	}
});

test("作者手动恢复到上一稿后重开，不凭目录恰好与父版本相同把手改抹掉", async () => {
	const fixture = await createServiceFixture();
	let service = await LocalProjectService.init({ checkoutPath: fixture.checkoutPath });
	try {
		const file = join(fixture.checkoutPath, "intent/手改.md");
		await writeFile(file, "作者试写");
		await service.commitCheckout();
		await rm(file);
		service.close();
		service = await LocalProjectService.open(fixture.checkoutPath);
		assert.deepEqual(
			(await service.status()).entries.map((e) => [e.kind, e.before?.path]),
			[["deleted", "intent/手改.md"]],
		);
	} finally {
		service.close();
		await cleanup(fixture);
	}
});
