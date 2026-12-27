import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { StoryChange } from "@suiming/sdk";
import { releaseReadiness, reviewSubjectPaths, textCurrencies } from "../src/artifact/derived.js";
import { publishRelease } from "../src/artifact/release-service.js";
import { readProjectStatus } from "../src/harness/project-status.js";
import { compileReviewContext } from "../src/harness/review-context.js";
import { LocalProjectService } from "../src/local/local-project-service.js";
import { LocalWorkspace } from "../src/local/local-workspace.js";
import { withSampleProject } from "./harness-fixtures.js";

test("空白作品接手旧稿，不造情节。检查、全知审稿、时效与发布共用原稿阅读顺序", async () => {
	const root = await mkdtemp(join(tmpdir(), "suiming-manuscript-"));
	const { service } = await LocalProjectService.initWithStarter({ checkoutPath: root });
	const workbench = new LocalWorkspace(service, async () => {
		throw new Error("不调用模型");
	});
	try {
		const emptyHead = await service.refreshHead();
		const empty = await releaseReadiness(service.historyReader(), emptyHead, await service.checkoutCandidate());
		assert.equal(empty.publishable, false);
		assert.match(empty.blockers[0] ?? "", /正文/u);
		assert.equal((await workbench.invoke("workspace.show", {})).readiness?.publishable, false);
		const chapters: [
			{ title: string; text: string },
			{ title: string; text: string },
			{ title: string; text: string },
		] = [
			{ title: "渡口", text: "他递过两文。\r\n\r\n她没有接。\n" },
			{ title: "夜查", text: "差役重新数钱。🔥" },
			{ title: "还乡", text: "欠的两文呢？" },
		];
		const change: StoryChange = { kind: "append", baseRevisionId: await service.refreshHead(), chapters };
		const preview = await service.previewChange(change);
		assert.equal(preview.paths.length, 4);
		assert.equal((await service.status()).state, "clean");
		const { revisionId } = await service.adoptChange(change, "import");
		const shown = await workbench.invoke("workspace.show", {});
		assert.equal(shown.readiness?.publishable, true);
		assert.deepEqual(
			shown.readiness,
			(await readProjectStatus(service, await service.checkoutCandidate())).readiness,
		);
		const file = join(root, "text/chapter-0001.md");
		await writeFile(file, "");
		const dirty = await workbench.invoke("workspace.show", {});
		assert.equal(dirty.dirty, true);
		assert.deepEqual(dirty.readiness, shown.readiness, "未采用的空稿不改写已采用版本的交付条件");
		await writeFile(file, chapters[0].text);
		const { inspection } = await service.check();
		assert.equal(inspection.design.story.beats.length, 0);
		assert.equal(inspection.storyText.passed, true);
		const candidate = await service.checkoutCandidate();
		const reader = service.historyReader();
		const texts = await textCurrencies(reader, revisionId, candidate);
		assert.deepEqual(
			texts.map((x) => [x.textId, x.state]),
			[
				["chapter-0001", "current"],
				["chapter-0002", "current"],
				["chapter-0003", "current"],
			],
		);
		assert.deepEqual((await releaseReadiness(reader, revisionId, candidate)).blockers, []);
		const edited = await service.adoptChange(
			{
				kind: "revise",
				baseRevisionId: revisionId,
				edits: [
					{ path: "text/index.yaml", original: "chapter-0003", replacement: "chapter-x" },
					{ path: "text/chapter-0003.md", original: chapters[2].text, replacement: null },
					{ path: "text/chapter-x.md", original: null, replacement: chapters[2].text },
				],
			},
			"rename",
		);
		const next = await service.checkoutCandidate();
		const scope = { kind: "book" as const };
		const paths = reviewSubjectPaths(next, "text", scope);
		assert.ok(paths.includes("text/index.yaml"));
		assert.ok(paths.includes("text/chapter-x.md"));
		const context = compileReviewContext({ candidate: next, layer: "text", scope });
		assert.match(context.prompt, /他递过两文。/u);
		assert.ok(context.prompt.indexOf("差役重新数钱") < context.prompt.indexOf("欠的两文呢"));
		const published = await publishRelease(reader, { candidate: next, headRevisionId: edited.revisionId });
		assert.deepEqual(
			published.operations
				.filter((op) => op.operation !== "delete" && op.path.endsWith(".md"))
				.map((op) => (op.operation !== "delete" ? new TextDecoder().decode(op.bytes) : "")),
			chapters.map((c) => c.text),
		);
	} finally {
		await workbench.shutdown();
		await rm(root, { recursive: true, force: true });
	}
});

const first = "text/beat-0001.md";
const last = "text/beat-0002.md";
const extraFiles = {
	[first]: "起风了。\n\n他递过两文。\n\n有人打了个喷嚏。\n",
	[last]: "灯影里，她这才认出儿子。\n\n欠的两文呢？\n",
};
const protect = [{ path: last, quote: "欠的两文呢？", position: "end" as const }];
const change = (baseRevisionId: string): StoryChange => ({
	kind: "revise",
	baseRevisionId,
	protect,
	edits: [
		{ path: first, original: "他递过两文。", replacement: "他把铜钱翻过来，字朝下。" },
		{ path: last, original: "灯影里，她这才认出儿子。", replacement: "她说，头一趟你就把钱翻了。" },
	],
});

test("试写无副作用，跨章采用和独立撤回均保留同章的手改与后来采用的另一处修改", async () => {
	await withSampleProject(
		async (project, root) => {
			const original = project.project().headRevisionId;
			const proposal = change(original);
			const path = join(root, first);
			const draft = extraFiles[first].replace("起风了。", "起的是北风。");
			await writeFile(path, draft);
			const preview = await project.previewChange(proposal);
			assert.deepEqual(preview.paths, [first, last]);
			assert.deepEqual(preview.keptDrafts, [first]);
			assert.equal(preview.passages[0]?.after, "他把铜钱翻过来，字朝下。");
			assert.equal(await project.refreshHead(), original);
			assert.equal(await readFile(path, "utf8"), draft);
			const result = await project.adoptChange(proposal, "recognition");
			assert.deepEqual(result.paths, [first, last]);
			assert.deepEqual(result.keptDrafts, [first]);
			const text = (id: string) =>
				project.readRevisionFile(id, first).then((bytes) => new TextDecoder().decode(bytes));
			assert.equal(
				await text(result.revisionId),
				extraFiles[first].replace("他递过两文。", "他把铜钱翻过来，字朝下。"),
			);
			assert.equal(await readFile(path, "utf8"), draft.replace("他递过两文。", "他把铜钱翻过来，字朝下。"));
			const next = await project.adoptChange(
				{
					kind: "revise",
					baseRevisionId: result.revisionId,
					edits: [{ path: first, original: "喷嚏", replacement: "哈欠" }],
				},
				"noise",
			);
			const replay = await project.adoptChange(proposal, "recognition");
			assert.equal(replay.revisionId, result.revisionId);
			assert.equal(replay.replayed, true);
			await assert.rejects(project.adoptChange({ kind: "revert", revisionId: result.revisionId }, "recognition"), {
				code: "command_conflict",
			});
			assert.equal(await project.refreshHead(), next.revisionId);
			const undo: StoryChange = { kind: "revert", revisionId: result.revisionId, protect };
			assert.deepEqual((await project.previewChange(undo)).paths, [first, last]);
			const undone = await project.adoptChange(undo, "undo");
			assert.equal(await text(undone.revisionId), extraFiles[first].replace("喷嚏", "哈欠"));
			assert.equal(await readFile(path, "utf8"), draft.replace("喷嚏", "哈欠"));
			assert.equal(await readFile(join(root, last), "utf8"), extraFiles[last]);
			assert.equal((await project.history()).length, 4);
		},
		{ extraFiles },
	);
});

test("实际采用时复核明示前提、唯一原文与保护项，冲突不部分写入", async () => {
	await withSampleProject(
		async (project, root) => {
			const id = project.project().headRevisionId;
			const proposal = change(id);
			assert.equal(proposal.kind, "revise");
			await project.previewChange(proposal);
			await writeFile(join(root, last), "渡口改了名字。\n\n欠的两文呢？\n");
			await assert.rejects(project.adoptChange(proposal, "conflict"), { code: "change_conflict" });
			assert.equal(await readFile(join(root, first), "utf8"), extraFiles[first]);
			await writeFile(join(root, last), extraFiles[last]);
			await assert.rejects(
				project.previewChange({
					...proposal,
					edits: [{ path: last, original: "欠的两文呢？", replacement: "欠的两文呢？她问。" }],
				}),
				{ code: "protected_text_changed" },
			);
			await assert.rejects(
				project.previewChange({ ...proposal, edits: [{ path: first, original: "。", replacement: "！" }] }),
				{ code: "change_conflict" },
			);
			await assert.rejects(
				project.previewChange({
					...proposal,
					edits: [...proposal.edits, { path: first, original: "两文", replacement: "三文" }],
				}),
				{ code: "change_conflict" },
			);
			const required = "intent/计谋的代价.md";
			await writeFile(join(root, required), "临时手记，不能夹带。");
			await assert.rejects(project.adoptChange({ ...proposal, requires: [required] }, "stale"), {
				code: "change_prerequisite_changed",
			});
			assert.equal(await project.refreshHead(), id);
			const applied = await project.adoptChange(proposal, "independent");
			assert.equal(await readFile(join(root, required), "utf8"), "临时手记，不能夹带。");
			await writeFile(join(root, first), "有人故意换了这段话。");
			await assert.rejects(project.adoptChange({ kind: "revert", revisionId: applied.revisionId }, "undo"), {
				code: "change_conflict",
			});
			assert.equal(await project.refreshHead(), applied.revisionId);
		},
		{ extraFiles },
	);
});

test("原样替换，保留美元符号，允许明确纳入一处手改，拒绝越界、空改和对不存在的版本操作", async () => {
	await withSampleProject(
		async (project, root) => {
			const baseRevisionId = project.project().headRevisionId;
			const proposal = change(baseRevisionId);
			assert.equal(proposal.kind, "revise");
			const path = first;
			await writeFile(join(root, path), extraFiles[first].replace("两文", "一文"));
			const edit = { path, original: "他递过两文。", draft: "他递过一文。", replacement: "他递过一文和 $&。" };
			const edits = [edit];
			await assert.rejects(project.previewChange({ ...proposal, edits: [{ ...edit, path: ".git/config" }] }));
			await assert.rejects(project.previewChange({ ...proposal, baseRevisionId: "does-not-exist" }), {
				code: "revision_project_mismatch",
			});
			await assert.rejects(project.previewChange({ kind: "revert", revisionId: baseRevisionId }), {
				code: "cannot_revert_genesis",
			});
			await assert.rejects(
				project.previewChange({ ...proposal, edits: [{ path, original: "起风了。", replacement: "起风了。" }] }),
				{ code: "empty_change" },
			);
			const preview = await project.previewChange({ ...proposal, edits });
			assert.equal(preview.passages[0]?.draft, "他递过一文。");
			await project.adoptChange({ ...proposal, edits }, "edit");
			assert.equal(
				await readFile(join(root, path), "utf8"),
				extraFiles[first].replace("两文", () => "一文和 $&"),
			);
		},
		{ extraFiles },
	);
});

test("合并手改只能认领与原文对应的片段，不能错认另一段或借 draft 省略刚添的同段文字", async () => {
	await withSampleProject(
		async (project, root) => {
			const id = await project.refreshHead();
			const draft = extraFiles[first].replace("他递过两文。", "他递过一文。是祖母给的。");
			await writeFile(join(root, first), draft);
			const edit = { path: first, original: "他递过两文。", replacement: "他递过祖母给的一文。" };
			for (const written of ["起风了。", "他递过一文。", "有人打了个喷嚏。"]) {
				await assert.rejects(
					project.adoptChange(
						{ kind: "revise", baseRevisionId: id, edits: [{ ...edit, draft: written }] },
						"wrong-piece",
					),
					{ code: "change_conflict" },
				);
			}
			assert.equal(await project.refreshHead(), id);
			assert.equal(await readFile(join(root, first), "utf8"), draft);
			const merged = await project.adoptChange(
				{ kind: "revise", baseRevisionId: id, edits: [{ ...edit, draft: "他递过一文。是祖母给的。" }] },
				"right-piece",
			);
			assert.deepEqual(merged.keptDrafts, []);
			assert.equal(
				await readFile(join(root, first), "utf8"),
				extraFiles[first].replace(edit.original, edit.replacement),
			);
		},
		{ extraFiles },
	);
});
