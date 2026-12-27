import assert from "node:assert/strict";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { productEventSnapshot } from "../src/agent/event-snapshot.js";
import { readProjectStatus } from "../src/agent/project-status.js";
import { compileWriteContext } from "../src/agent/write-context.js";
import { LocalProjectService, LocalSessionController } from "../src/index.js";
import { LocalCheckoutSynchronizer } from "../src/local/checkout-synchronizer.js";
import { assertAgUiConformance, call, fauxGateway, lastToolText, reply, say } from "./harness-fixtures.js";

const crossing = "text/chapter-crossing.md";
const toll = "text/chapter-toll.md";
const home = "text/chapter-home.md";
const character = "world/characters/杜娘.md";
const paths = [
	crossing,
	toll,
	home,
	character,
	"outline/story/vol-0001/beat-crossing.md",
	"outline/story/vol-0002/beat-toll.md",
	"outline/story/vol-0003/beat-home.md",
];

function recognition(baseRevisionId: string) {
	return {
		kind: "revise" as const,
		baseRevisionId,
		requires: ["text/index.yaml", "intent/渡钱.md"],
		protect: [{ path: home, quote: "欠的两文呢？", position: "end" as const }],
		edits: [
			{
				path: crossing,
				original: "他点头，把两文钱送到她手边，偏在这时候咳起来。杜娘怕过病，忙把他的手推回去。",
				replacement:
					"他点点头，两文钱搁在船沿，一枚一枚翻得字朝下。杜娘伸手过去，在钱上掩了好一会儿。\n\n“替我撑一篙，抵了。”她把钱推还他。",
			},
			{
				path: crossing,
				original: "跳板便从泥里拔了出来。",
				replacement: "跳板便从泥里拔了出来。顺风，篙尖没沾水。",
			},
			{
				path: toll,
				original: "杜娘盯着那本册子。也不知她的阿满还活不活着。",
				replacement: "“再数一道吧。”杜娘把灯移到钱边。\n\n船上十三个客人，只有十二张脸还在灯里。",
			},
			{
				path: home,
				original: "杜娘这才认出他。",
				replacement:
					"“打小你就信，钱上有字，水鬼认得，能照着点你的名。”杜娘说。\n\n“你头一趟翻过来的时候，我就该收下。”",
			},
			{
				path: character,
				original: "她在还乡那晚看见烫疤才认出他。",
				replacement: "她在第一趟船上就从翻钱的动作认出了阿满。",
			},
			{
				path: "outline/story/vol-0001/beat-crossing.md",
				original: "他咳得厉害，杜娘怕过病，摆手没收他的船钱。",
				replacement: "他把钱翻得字朝下，杜娘认出他，叫他撑篙抵钱。",
			},
			{
				path: "outline/story/vol-0002/beat-toll.md",
				original: "杜娘望着役丁的名册，仍不知道儿子是死是活。",
				replacement: "杜娘把灯移近船钱，不让差役看清第十三个客人。",
			},
			{
				path: "outline/story/vol-0003/beat-home.md",
				original: "杜娘看见他腕上的烫疤才认出是阿满。",
				replacement: "杜娘提起水鬼点名，读者终于知道她在第一次渡河时就认出了阿满。",
			},
		],
	};
}

async function duqian() {
	const root = await mkdtemp(join(tmpdir(), "suiming-duqian-"));
	await cp(fileURLToPath(new URL("../../../examples/duqian/", import.meta.url)), root, { recursive: true });
	const project = await LocalProjectService.init({ checkoutPath: root, projectId: "duqian" });
	return { root, project, original: project.project().headRevisionId };
}

test("《渡钱》三卷试写、隔离初读、作者插改、重开换模型后一次采用、再撤回，互不吞并", async () => {
	const fixture = await duqian();
	const { root, original } = fixture;
	let project = fixture.project;
	const draft = () => readFile(join(root, crossing), "utf8");
	const at = async (id: string, path: string) => new TextDecoder().decode(await project.readRevisionFile(id, path));
	try {
		let previewId = "";
		let blind = false;
		const before = await draft();
		const manuscript = await project.checkoutCandidate();
		const status = await readProjectStatus(project, manuscript);
		assert.equal(status.committed.unwrittenBeats, 0);
		assert.equal(status.candidate.storyTexts, 3);
		const question = { query: "十三个客人", mode: "literal" as const, through: { textId: "chapter-toll" } };
		const altered = await project.search(question, recognition(original));
		assert.equal(altered.basis.kind, "preview");
		assert.equal(altered.hits[0]?.path, toll);
		assert.deepEqual((await project.search(question, original)).hits, []);
		assert.deepEqual((await project.search(question)).hits, []);
		assert.equal((await compileWriteContext(manuscript, "beat-toll")).targetPath, toll);
		const models = fauxGateway(
			"duqian",
			[
				call("preview_change", { change: recognition(original) }),
				(ctx) => {
					const result = JSON.parse(lastToolText(ctx));
					assert.deepEqual(result.paths.sort(), [...paths].sort());
					assert.deepEqual(
						result.passages.slice(0, 4).map(({ path }: { path: string }) => path),
						[crossing, crossing, toll, home],
					);
					previewId = result.previewId;
					return call("search", {
						query: "十三个客人",
						mode: "literal",
						rerank: true,
						previewId,
						through: { textId: "chapter-toll" },
					});
				},
				(ctx) => {
					assert.match(lastToolText(ctx), /十三个客人/u);
					assert.match(lastToolText(ctx), /已跳过精排/u);
					assert.doesNotMatch(lastToolText(ctx), /水鬼|烫疤/u);
					return call("write_context", {
						textId: "chapter-toll",
						selection: { start: 0, end: 5 },
						query: "船钱",
						rerank: true,
					});
				},
				(ctx) => {
					assert.match(lastToolText(ctx), /选段 \[0,5\)/u);
					assert.match(lastToolText(ctx), /精排/u);
					assert.doesNotMatch(lastToolText(ctx), /十三个客人/u);
					return call("first_read", { through: "chapter-toll", previewId });
				},
				(ctx) => {
					const seen = JSON.stringify(ctx.messages);
					assert.match(seen, /顺风，篙尖没沾水/u);
					assert.match(seen, /十三个客人/u);
					assert.doesNotMatch(seen, /阿满|母子|儿子|水鬼|烫疤|欠的两文呢|第三卷|认出|试写|chapter-/u);
					blind = true;
					return reply("她大约在替人逃差，为什么偏帮他？");
				},
				(ctx) => {
					const result = JSON.parse(lastToolText(ctx));
					assert.equal(result.kind, "model_hypothesis");
					assert.deepEqual(result.covered, ["chapter-crossing", "chapter-toll"]);
					return reply("试写到第三卷，末句没动。初读反应只是一种猜测。");
				},
			],
			{ main: "first", reviewer: "second" },
		);
		const first = await say(
			new LocalSessionController({ project, models }),
			"试写母亲在第一卷认出儿子，第三卷才确认。先别采用。",
		);
		assert.equal(first.failure, undefined);
		assert.ok(previewId && blind);
		assert.equal(await draft(), before);
		assert.equal(await project.refreshHead(), original);
		project.close();

		const manual = before.replace("梆子敲过两遍", "梆子敲了三遍");
		await writeFile(join(root, crossing), manual);
		project = await LocalProjectService.open(root);
		const nextModels = fauxGateway(
			"duqian",
			[
				(ctx) => {
					assert.match(JSON.stringify(ctx.messages), /末句没动/u);
					return call("adopt_change", { previewId });
				},
				(ctx) => {
					const result = JSON.parse(lastToolText(ctx));
					assert.deepEqual(result.keptDrafts, [crossing]);
					assert.deepEqual(result.paths.sort(), [...paths].sort());
					return reply("同一版采用了三卷和设计，开头的手改留在工作稿。");
				},
			],
			{ main: "second", reviewer: "first" },
		);
		const next = await say(
			new LocalSessionController({ project, models: nextModels }),
			"采用那份试写。",
			first.sessionId,
			{ model: { provider: (await nextModels.bind("main")).snapshot.provider, model: "second" } },
		);
		assert.equal(next.failure, undefined);
		assert.equal(next.session.model?.model, "second");
		assert.match(next.value?.reply ?? "", /同一版/u);
		const revised = await project.refreshHead();
		assert.equal((await project.history()).length, 2);
		assert.match(await draft(), /梆子敲了三遍/u);
		assert.match(await draft(), /篙尖没沾水/u);
		assert.match(await at(revised, crossing), /梆子敲过两遍/u);
		assert.match(await at(revised, character), /第一趟船上/u);
		assert.match(await at(revised, home), /水鬼.*欠的两文呢？\s*$/su);
		assert.doesNotMatch(await at(revised, toll), /还活不活着/u);
		await project.adoptChange(
			{
				kind: "revise",
				baseRevisionId: revised,
				edits: [{ path: toll, original: "过了沙嘴", replacement: "绕过沙嘴" }],
			},
			"later",
		);
		const undo = await project.adoptChange({ kind: "revert", revisionId: revised }, "withdraw");
		assert.equal(await draft(), manual);
		for (const path of paths) {
			const expected = await at(original, path);
			assert.equal(
				await at(undo.revisionId, path),
				path === toll ? expected.replace("过了沙嘴", "绕过沙嘴") : expected,
			);
		}
		assert.equal((await project.history()).length, 4);
		await assertAgUiConformance(project);
	} finally {
		project.close();
		await rm(root, { recursive: true, force: true });
	}
});

test("《渡钱》采用指针已推进时故障退出，重开补齐未写文件，保留停机期间的手改，重交不重复生效", async (t) => {
	const { root, project, original } = await duqian();
	const change = recognition(original);
	const recover = LocalCheckoutSynchronizer.prototype.recover;
	const crash = t.mock.method(
		LocalCheckoutSynchronizer.prototype,
		"recover",
		function (this: LocalCheckoutSynchronizer, id: string, kept?: string[]) {
			if (id !== original) throw new Error("process exited before checkout");
			return recover.call(this, id, kept);
		},
	);
	const path = join(root, toll);
	let reopened: LocalProjectService | undefined;
	try {
		await assert.rejects(project.adoptChange(change, "first"), /process exited before checkout/u);
		crash.mock.restore();
		project.close();
		const during = (await readFile(path, "utf8")).replace("木盘", "铜盘");
		await writeFile(path, during);
		reopened = await LocalProjectService.open(root);
		const result = await reopened.adoptChange(change, "first");
		assert.ok(result.replayed);
		assert.deepEqual(result.keptDrafts, [toll]);
		assert.equal((await reopened.history()).length, 2);
		assert.equal(await readFile(path, "utf8"), during);
		assert.match(await readFile(join(root, home), "utf8"), /水鬼/u);
		assert.match(new TextDecoder().decode(await reopened.readRevisionFile(result.revisionId, toll)), /十三个客人/u);
	} finally {
		(reopened ?? project).close();
		await rm(root, { recursive: true, force: true });
	}
});
test("已经兑现的逐字要求不能随普通改稿丢失，尚未兑现的新要求仍可分阶段编写", async () => {
	const { root, project, original } = await duqian();
	try {
		const replace = { path: home, original: "欠的两文呢？", replacement: "铜钱呢？" };
		const change = { kind: "revise" as const, baseRevisionId: original, edits: [replace] };
		const lost = { code: "protected_text_changed" };
		await assert.rejects(project.previewChange(change), lost);
		await assert.rejects(project.adoptChange(change, "lost"), lost);
		const ending = await readFile(join(root, home), "utf8");
		await writeFile(join(root, home), ending.replace(replace.original, replace.replacement));
		await assert.rejects(project.check(), lost);
		await assert.rejects(project.commitCheckout(), lost);
		assert.equal(await project.refreshHead(), original);
		await writeFile(join(root, home), ending);
		const next = await project.adoptChange(
			{
				...change,
				edits: [
					{
						path: "intent/渡钱.md",
						original: "最后一句一字不动。",
						replacement: "最后一句一字不动。\n\n~~~exact\n待补的岸上人声。\n~~~",
					},
				],
			},
			"new-intent",
		);
		assert.notEqual(next.revisionId, original);
		const accepted = await project.adoptChange(
			{ ...change, baseRevisionId: next.revisionId, edits: [replace, { ...replace, path: "intent/渡钱.md" }] },
			"authorized",
		);
		assert.notEqual(accepted.revisionId, next.revisionId);
	} finally {
		project.close();
		await rm(root, { recursive: true, force: true });
	}
});

test("《渡钱》同一轮多次呈现取舍，检查试写引用、停止续跑，重开后仍有独立的两张卡片", async () => {
	const { root, original, project } = await duqian();
	let first = "";
	let second = "";
	const question = "哪一刻让读者起疑？";
	const a = { label: "翻钱", previewId: null, tradeoff: "埋下习惯的线索" };
	const b = { label: "收篙", previewId: null, tradeoff: "让动作更隐蔽" };
	const trial = (replacement: string) =>
		call("preview_change", {
			change: {
				kind: "revise",
				baseRevisionId: original,
				edits: [{ path: crossing, original: "跳板便从泥里拔了出来。", replacement }],
			},
		});
	const models = fauxGateway(
		"choices",
		[
			call("present_choices", { question, options: [{ ...a, previewId: "action_999999" }, b] }),
			async (ctx) => {
				assert.match(lastToolText(ctx), /preview_not_found/u);
				return call("present_choices", { question, options: [a, { ...b, label: a.label }] });
			},
			async (ctx) => {
				assert.match(lastToolText(ctx), /invalid_choice/u);
				return trial("杜娘把钱翻了个面。");
			},
			async (ctx) => {
				first = JSON.parse(lastToolText(ctx)).previewId;
				return trial("杜娘慢慢收了篙。");
			},
			async (ctx) => {
				second = JSON.parse(lastToolText(ctx)).previewId;
				return call("present_choices", {
					question,
					options: [
						{ ...a, previewId: first, recommended: true },
						{ ...b, previewId: second },
					],
				});
			},
			async (ctx) => {
				assert.equal(ctx.messages.at(-1)?.role, "toolResult");
				return call("present_choices", {
					question: "如何收尾？",
					options: [
						{ label: "留白", previewId: null, tradeoff: "余味更长" },
						{ label: "直说", previewId: null, tradeoff: "更清楚" },
					],
				});
			},
			reply("翻钱还是收篙？结尾留白还是点明？"),
		],
		{ main: "m", reviewer: "m" },
	);
	try {
		const result = await say(new LocalSessionController({ project, models }), "比较两种写法，等我决定", undefined, {
			goal: true,
		});
		assert.equal(result.failure, undefined);
		assert.equal(result.session.goal?.status, "blocked");
		assert.equal(result.session.goal?.reason, question);
		assert.ok(first && second && first !== second);
		assert.equal(await project.refreshHead(), original);
		assert.deepEqual((await project.status()).entries, []);
		await assertAgUiConformance(project);
		const reopened = await LocalProjectService.open(root);
		try {
			const events = reopened.readSessionEvents(result.sessionId);
			const trials = events.filter(
				({ event }) => event.type === "ACTIVITY_SNAPSHOT" && event.content.label === "preview_change",
			);
			assert.doesNotMatch(JSON.stringify(trials), /杜娘|跳板/u);
			const cards = productEventSnapshot(events).flatMap((event) =>
				event.type === "ACTIVITY_SNAPSHOT" && event.content.choice ? [event] : [],
			);
			assert.equal(cards.length, 2);
			assert.notEqual(cards[0]?.messageId, cards[1]?.messageId);
			assert.deepEqual(
				cards.map((event) => event.content.choice.question),
				[question, "如何收尾？"],
			);
			assert.deepEqual(
				cards[0]?.content.choice.options.map((o: { previewId: string }) => o.previewId),
				[first, second],
			);
			assert.doesNotMatch(JSON.stringify(cards), /杜娘|跳板/u);
			assert.equal((await reopened.history()).length, 1);
		} finally {
			reopened.close();
		}
	} finally {
		project.close();
		await rm(root, { recursive: true, force: true });
	}
});
