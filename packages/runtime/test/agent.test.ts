import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { type BaseEvent, verifyEvents } from "@ag-ui/client";
import {
	createModels,
	type FauxModelDefinition,
	fauxProvider,
	fauxText,
	fauxToolCall,
	type JsonObject,
} from "@earendil-works/pi-ai";
import type { TelemetryContext } from "@earendil-works/pi-telemetry";
import { EventType, type SessionEventBody } from "@suiming/sdk";
import { from, lastValueFrom, toArray } from "rxjs";
import { productEventSnapshot } from "../src/agent/event-snapshot.js";
import { taskSummaries } from "../src/execution/session-summary.js";
import {
	LocalProjectService,
	LocalSessionController,
	ModelGateway,
	materializeOpenStoryDirectorySnapshot,
	TURN_USAGE_CHECKPOINT_TOKENS,
	weightedUsage,
} from "../src/index.js";
import { fauxAssistantMessage } from "./faux-message.js";
import { assertAgUiConformance, lastToolText, say as send } from "./harness-fixtures.js";
import { sampleWorkFiles } from "./sample-work.js";

async function fixture(
	options: {
		telemetryContext?: TelemetryContext;
		models?: FauxModelDefinition[];
		turnUsageCheckpointTokens?: number | (() => number);
	} = {},
) {
	const { telemetryContext } = options;
	const root = await mkdtemp(join(tmpdir(), "suiming-agent-"));
	await materializeOpenStoryDirectorySnapshot(root, sampleWorkFiles());
	const project = await LocalProjectService.init({ checkoutPath: root, projectId: "project-agent" });
	const provider = fauxProvider({ provider: "agent-test", ...(options.models ? { models: options.models } : {}) });
	const alternate = fauxProvider({ provider: "agent-alternate" });
	const models = createModels();
	models.setProvider(provider.provider);
	models.setProvider(alternate.provider);
	const profile = { provider: provider.provider.id, model: provider.getModel().id };
	const gateway = new ModelGateway(models, { profiles: { main: profile, reviewer: profile } });
	const harness = new LocalSessionController({
		...(telemetryContext ? { telemetryContext } : {}),
		...(options.turnUsageCheckpointTokens === undefined
			? {}
			: {
					usageCheckpoint: async () =>
						typeof options.turnUsageCheckpointTokens === "function"
							? options.turnUsageCheckpointTokens()
							: (options.turnUsageCheckpointTokens as number),
				}),
		project,
		models: gateway,
	});
	return {
		root,
		project,
		provider,
		alternate,
		gateway,
		harness,
		say(text: string, sessionId?: string, options?: Parameters<typeof send>[3]) {
			return send(harness, text, sessionId, options);
		},
		async steer(text: string) {
			const sessionId = harness.activeSessionIds()[0];
			assert.ok(sessionId);
			return harness.send({ text, sessionId, commandId: randomUUID() });
		},
		/** Agent 与作者共用一份 checkout：候选就在作品目录里。 */
		checkoutFile(path: string) {
			return readFile(join(root, path), "utf8");
		},
		async close() {
			try {
				await assertAgUiConformance(project);
			} finally {
				project.close();
				await rm(root, { recursive: true, force: true });
			}
		},
	};
}
const call = (name: string, args: JsonObject) => fauxAssistantMessage(fauxToolCall(name, args));
const reply = (text: string) => fauxAssistantMessage(text);
/** 根 Agent 看到被打断的子任务后用 resume_task 接着做；taskId 取自那条「被打断」结果里给的提示。 */
const resumeInterrupted = (context: { messages: unknown[] }) => {
	const taskId = /taskId: \\"(task_[0-9a-f-]+)\\"/u.exec(JSON.stringify(context.messages))?.[1];
	assert.ok(taskId, "被打断的委派结果里给出 taskId 与续做的办法");
	return call("resume_task", { taskId });
};

test("write / edit 带 check: true：写完一并返回 Checker 结论，省掉紧跟着的一次 check 来回", async () => {
	// 斗破运行里 Writer 写一节要 write 三四次、每次后面再来一次 check；合并之后一次观察拿到两者。
	const f = await fixture();
	try {
		const lastText = (context: { messages: readonly { role: string; content?: unknown }[] }) => {
			const part = (context.messages.at(-1)?.content as { type: string; text?: string }[] | undefined)?.[0];
			return part?.type === "text" ? (part.text ?? "") : "";
		};
		f.provider.setResponses([
			call("read", { path: "intent/计谋的代价.md" }),
			call("write", {
				path: "intent/计谋的代价.md",
				content: "揭示真相必须让选择者承担不可逆的后果。",
				check: true,
			}),
			async (context) => {
				const result = lastText(context);
				assert.match(result, /^已写入 intent\/计谋的代价\.md，\d+ 字/u);
				assert.match(result, /\n\n检查：PASSED/u, "写入结果后面接着 Checker 结论");
				return call("edit", {
					path: "world/characters/黄盖.md",
					oldText: "name: 黄盖",
					newText: "name: 黄盖\nfamily:\n  parent: [不存在的人]",
					check: true,
				});
			},
			async (context) => {
				const result = lastText(context);
				assert.match(result, /^已修改 world\/characters\/黄盖\.md/u);
				assert.match(result, /检查：FAILED/u, "检查不过也如实返回，改动已经落盘");
				return call("write", { path: "intent/另一条.md", content: "不带 check 的写入只返回写入结果。" });
			},
			async (context) => {
				assert.doesNotMatch(lastText(context), /检查：/u);
				return reply("改完了，黄盖的引用还要修。");
			},
		]);
		const outcome = await f.say("改两处");
		assert.equal(outcome.failure, undefined);
	} finally {
		await f.close();
	}
});

test("隔一轮采用试写只需预览编号，重发沿用作品回执，读版本可核对旧句", async (t) => {
	const f = await fixture();
	try {
		const path = "intent/计谋的代价.md";
		const before = await f.checkoutFile(path);
		const baseRevisionId = f.project.project().headRevisionId;
		const change = { kind: "revise", baseRevisionId, edits: [{ path, original: "每一步", replacement: "每一着" }] };
		let previewId = "";
		f.provider.setResponses([
			call("preview_change", { change }),
			(ctx) => {
				const preview = JSON.parse(lastToolText(ctx));
				previewId = preview.previewId;
				assert.ok(previewId);
				assert.equal(preview.passages[0].after, "每一着");
				return reply("试改成每一着。");
			},
		]);
		const read = t.mock.method(f.project, "readRevisionFile");
		const first = await f.say("试试替换，还不要动原稿");
		assert.equal(first.failure, undefined);
		assert.ok(previewId);
		assert.equal(await f.checkoutFile(path), before);
		f.provider.setResponses([
			call("adopt_change", { previewId: "不存在" }),
			(ctx) => {
				assert.match(lastToolText(ctx), /预览/u);
				return call("adopt_change", { previewId });
			},
			(ctx) => {
				assert.equal(JSON.parse(lastToolText(ctx)).replayed, false);
				return call("adopt_change", { previewId });
			},
			(ctx) => {
				assert.equal(JSON.parse(lastToolText(ctx)).replayed, true);
				return call("read_version", { path, revisionId: baseRevisionId });
			},
			(ctx) => {
				assert.match(lastToolText(ctx), /每一步/u);
				return reply("采用了，旧句还可以查。");
			},
		]);
		const next = await f.say("采用刚才那版，再给我看看旧句", first.sessionId);
		assert.equal(next.failure, undefined);
		assert.equal(await f.checkoutFile(path), before.replace("每一步", "每一着"));
		assert.equal((await f.project.history()).length, 2);
		assert.equal(next.value?.reply, "采用了，旧句还可以查。");
		assert.deepEqual(
			read.mock.calls.map((entry) => entry.arguments),
			[[baseRevisionId, path]],
			"查一句旧稿应只读指定文件",
		);
	} finally {
		await f.close();
	}
});

test("delete 从候选里真的移除 artifact；删掉仍被引用的文件由 Checker 挡住，是工具失败不是 turn 崩溃", async () => {
	const f = await fixture();
	try {
		// 删一份已经结晶进故事事实的 Intent——Story Language 明写这类 Intent 应当合并或删除。
		f.provider.setResponses([
			call("read", { path: "intent/计谋的代价.md" }),
			call("delete", { path: "intent/计谋的代价.md" }),
			call("commit", { summary: "这条 Intent 已经落进 Beat，删除" }),
			reply("已删除并提交"),
		]);
		const removed = await f.say("删掉那条已经结晶的 Intent");
		assert.equal(removed.session.status, "idle");
		assert.equal(removed.failure, undefined);
		assert.equal(removed.value?.reply, "已删除并提交");
		const after = await f.project.exportRevision();
		assert.equal(
			after.some((file) => file.path === "intent/计谋的代价.md"),
			false,
			"删除必须进入 Canon，而不是只改了工作区",
		);

		// 删一个仍被 refs 指着的人物：Checker 必须挡住，而且拒绝要作为可修复的工具失败回到模型手里。
		const head = f.project.project().headRevisionId;
		const liMu = await readFile(join(f.root, "world/characters/黄盖.md"), "utf8");
		f.provider.setResponses([
			call("read", { path: "world/characters/黄盖.md" }),
			call("delete", { path: "world/characters/黄盖.md" }),
			call("commit", { summary: "删掉黄盖" }),
			async (context) => {
				const last = JSON.stringify(context.messages.at(-1));
				assert.match(last, /黄盖/u, "Checker 的拒绝要回到模型手里");
				assert.match(last, /找不到引用 character/u, "诊断逐条给出，模型才知道改哪里");
				assert.match(last, /换掉这条引用/u, "Checker 算出的修复提示也要到模型手里，不能只给路径和 message");
				return call("write", { path: "world/characters/黄盖.md", content: liMu });
			},
			reply("黄盖仍被引用，已放回"),
		]);
		const blocked = await f.say("删掉黄盖", removed.sessionId);
		assert.equal(blocked.failure, undefined, "被 Checker 拒绝是一次可修复的失败，不是 turn 崩溃");
		assert.equal(f.project.project().headRevisionId, head, "被 Checker 拒绝的删除不得推进 Canon");

		// 删一个不存在的文件不是「成功」，是模型记错了路径。
		f.provider.setResponses([
			call("delete", { path: "world/characters/查无此人.md" }),
			async (context) => {
				assert.match(JSON.stringify(context.messages.at(-1)), /file_not_found|查无此人/u);
				return reply("路径不存在");
			},
		]);
		await f.say("删掉一个不存在的人物", removed.sessionId);
	} finally {
		await f.close();
	}
});

test("turn 结束事件带对账：作者几条、意图 / Design / 正文各改了什么、提交了几个版本、还剩几个未提交", async () => {
	const f = await fixture();
	try {
		f.provider.setResponses([
			call("read", { path: "intent/计谋的代价.md" }),
			call("write", { path: "intent/计谋的代价.md", content: "真相公开必须当场付出不可逆的代价。" }),
			call("commit", { summary: "写回意图" }),
			call("write", { path: "text/beat-0001.md", content: "军杖落到第三十下。" }),
			reply("意图已写回并提交；正文初稿还没提交。"),
		]);
		const { sessionId: id } = await f.say("真相必须当场付出代价，记进意图");
		const summaries = () =>
			f.project
				.readSessionEvents(id)
				.map((record) => record.event)
				.filter((event) => event.type === "ACTIVITY_SNAPSHOT" && event.activityType === "suiming.turn");
		const none = { count: 0, paths: [] };
		const first = summaries()[0];
		assert.ok(first?.type === "ACTIVITY_SNAPSHOT");
		assert.deepEqual(first.content, {
			authorMessages: 1,
			changed: {
				intent: { count: 1, paths: ["intent/计谋的代价.md"] },
				design: none,
				text: { count: 1, paths: ["text/beat-0001.md"] },
				review: none,
				other: none,
			},
			revisions: 1,
			uncommitted: 1,
			textWithoutContext: { count: 1, paths: ["text/beat-0001.md"] },
		});
		const types = f.project
			.readSessionEvents(id)
			.map((record) => (record.event.type === "ACTIVITY_SNAPSHOT" ? record.event.activityType : record.event.type));
		assert.ok(types.indexOf("suiming.turn") < types.indexOf("RUN_FINISHED"), "对账在 turn 结束之前发出");

		// 只讨论的 turn：本轮没改作品、没提交；未提交数是 turn 结束时 checkout 的实况。
		f.provider.setResponses([reply("可以，先这样。")]);
		await f.say("就这样？", id);
		const second = summaries()[1];
		assert.ok(second?.type === "ACTIVITY_SNAPSHOT");
		assert.deepEqual(second.content, {
			authorMessages: 1,
			changed: { intent: none, design: none, text: none, review: none, other: none },
			revisions: 0,
			uncommitted: 1,
			textWithoutContext: none,
		});
	} finally {
		await f.close();
	}
});

test("对账点名这一轮让哪些审稿过时：审完又改了 Design、没再审", async () => {
	// 2026-10-19 补：斗破留出第二次，Agent 回复「修订并复审」，最后一轮修改其实没再审，对账里看不出来。
	const f = await fixture();
	try {
		f.provider.setResponses([
			call("review", { layer: "design" }),
			call("submit_review", { verdict: "pass", summary: "没问题", findings: [], uncovered: [], uncertainties: [] }),
			call("edit", { path: "outline/story/vol-0001/beat-0001.md", oldText: "杖责五十", newText: "杖责六十" }),
			reply("审过了，又改了一处。"),
		]);
		const { sessionId: id } = await f.say("审一下设计，再把杖数改成六十");
		const summary = f.project
			.readSessionEvents(id)
			.map((record) => record.event)
			.find((event) => event.type === "ACTIVITY_SNAPSHOT" && event.activityType === "suiming.turn");
		assert.ok(summary?.type === "ACTIVITY_SNAPSHOT");
		const stale = (summary.content as { staleReviews?: { count: number; paths: string[] } }).staleReviews;
		assert.equal(stale?.count, 1);
		assert.match(stale?.paths[0] ?? "", /^review\/design-/u);

		// 下一轮没再动作品：开始时就过时的审稿不重复算
		f.provider.setResponses([reply("好的。")]);
		await f.say("知道了", id);
		const second = f.project
			.readSessionEvents(id)
			.map((record) => record.event)
			.filter((event) => event.type === "ACTIVITY_SNAPSHOT" && event.activityType === "suiming.turn")[1];
		assert.ok(second?.type === "ACTIVITY_SNAPSHOT");
		assert.equal((second.content as { staleReviews?: unknown }).staleReviews, undefined);
	} finally {
		await f.close();
	}
});

test("审 → 改 → 复审通过：被复审取代的第一份审稿不算过时", async () => {
	// 2026-10-21 原创长篇第一次写设计：复审通过了，对账仍报第一份审稿过时，与回复对不上。
	const f = await fixture();
	try {
		const verdict = (value: string) => ({
			verdict: value,
			summary: "审过",
			findings: [],
			uncovered: [],
			uncertainties: [],
		});
		f.provider.setResponses([
			call("review", { layer: "design" }),
			call("submit_review", verdict("pass")),
			call("edit", { path: "outline/story/vol-0001/beat-0001.md", oldText: "杖责五十", newText: "杖责六十" }),
			call("review", { layer: "design" }),
			call("submit_review", verdict("pass")),
			reply("改完复审过了。"),
		]);
		const { sessionId: id } = await f.say("审一下设计，把杖数改成六十，再复审");
		const summary = f.project
			.readSessionEvents(id)
			.map((record) => record.event)
			.find((event) => event.type === "ACTIVITY_SNAPSHOT" && event.activityType === "suiming.turn");
		assert.ok(summary?.type === "ACTIVITY_SNAPSHOT");
		const content = summary.content as { changed: { review: { count: number } }; staleReviews?: unknown };
		assert.equal(content.changed.review.count, 2, "两份审稿都在");
		assert.equal(content.staleReviews, undefined);

		// 下一轮又改了设计、没再审：这条链只数最新那份，不把更早的那份也算进来
		f.provider.setResponses([
			call("edit", { path: "outline/story/vol-0001/beat-0001.md", oldText: "杖责六十", newText: "杖责七十" }),
			reply("改成七十了。"),
		]);
		await f.say("杖数再改成七十", id);
		const second = f.project
			.readSessionEvents(id)
			.map((record) => record.event)
			.filter((event) => event.type === "ACTIVITY_SNAPSHOT" && event.activityType === "suiming.turn")[1];
		assert.ok(second?.type === "ACTIVITY_SNAPSHOT");
		const stale = (second.content as { staleReviews?: { count: number } }).staleReviews;
		assert.equal(stale?.count, 1);
	} finally {
		await f.close();
	}
});

test("对账点名根 Agent 没取写作依据就整篇写入的正文；取过 write_context、委派 writer 的不算，小改不算", async () => {
	// 2026-10-02 斗破留出评测：根 Agent 没委派 Writer、也没调 write_context，三节正文都是自己凭 Frame 写的，
	// 再用 118 次 edit 凑篇幅；写作方法与硬边界只跟着 Write Context 到，没人发现它跳过了。
	const f = await fixture();
	try {
		f.provider.setResponses([
			call("write_context", { storyBeatId: "beat-0001" }),
			call("write", { path: "text/beat-0001.md", content: "军杖落下，周瑜就坐在帐前。" }),
			call("write", { path: "text/beat-0002.md", content: "他把火船藏进袖中。" }),
			call("write_context", { storyBeatId: "beat-0002" }), // 写完才读，不能抵消已经发生的遗漏
			call("edit", { path: "text/beat-0001.md", oldText: "周瑜就坐在帐前", newText: "周瑜背过身去" }),
			reply("两节都写了。"),
		]);
		const { sessionId: id } = await f.say("写前两节");
		const withoutContext = () =>
			f.project
				.readSessionEvents(id)
				.map((record) => record.event)
				.flatMap((event) =>
					event.type === "ACTIVITY_SNAPSHOT" && event.activityType === "suiming.turn"
						? [(event.content as { textWithoutContext: unknown }).textWithoutContext]
						: [],
				);
		assert.deepEqual(withoutContext()[0], { count: 1, paths: ["text/beat-0002.md"] });

		// 委派 writer 的那一节：子任务自己拿 Write Context，它的写入不算
		let material = "";
		f.provider.setResponses([
			call("delegate", {
				profile: "writer",
				storyBeatId: "beat-0002",
				goal: "重写第二节",
				questions: ["火船由谁照看"],
			}),
			(context) => {
				material = JSON.stringify(context.messages);
				return call("read", { path: "text/beat-0002.md" });
			},
			call("write", { path: "text/beat-0002.md", content: "他把火船折好，藏进袖中最深处。" }),
			call("submit_task", { summary: "写好了" }),
			reply("交给 Writer 重写了第二节。"),
		]);
		await f.say("第二节交给 Writer 重写", id);
		assert.match(material, /待核对「火船由谁照看」/u);
		assert.deepEqual(withoutContext()[1], { count: 0, paths: [] });
	} finally {
		await f.close();
	}
});

test("搜错截止章是可修正的工具拒绝，按情节取材按实际章节对账", async () => {
	const f = await fixture();
	try {
		await mkdir(join(f.root, "text"), { recursive: true });
		await writeFile(
			join(f.root, "text/index.yaml"),
			"chapters:\n  - id: chapter-fire\n    beat_ids: [beat-0001]\n  - id: chapter-night\n    beat_ids: [beat-0002]\n",
		);
		let refused = "";
		let searchResult = "",
			writeContext = "";
		f.provider.setResponses([
			call("search", { query: "苦肉计", questions: ["杖责五十", "铁索连起来"] }),
			(context) => {
				searchResult = lastToolText(context);
				return call("search", { query: "军杖", through: { textId: "chapter-absent" } });
			},
			(context) => {
				refused = lastToolText(context);
				return call("write_context", { storyBeatId: "beat-0001", questions: ["起火之前谁巡夜"] });
			},
			(context) => {
				writeContext = lastToolText(context);
				return call("write", { path: "text/chapter-fire.md", content: "军杖落下。" });
			},
			call("write", { path: "text/chapter-night.md", content: "他点起火。" }),
			reply("写完。"),
		]);
		const result = await f.say("续写");
		assert.equal(result.failure, undefined);
		assert.match(refused, /chapter-absent/u);
		assert.match(searchResult, /子问题 1.*的线索/u);
		assert.match(searchResult, /子问题 .*2 的线索/u);
		assert.match(writeContext, /待核对「起火之前谁巡夜」.*补读/u);
		const event = f.project
			.readSessionEvents(result.sessionId)
			.map((r) => r.event)
			.find((e) => e.type === "ACTIVITY_SNAPSHOT" && e.activityType === "suiming.turn");
		assert.ok(event?.type === "ACTIVITY_SNAPSHOT");
		assert.deepEqual((event.content as { textWithoutContext: unknown }).textWithoutContext, {
			count: 1,
			paths: ["text/chapter-night.md"],
		});
	} finally {
		await f.close();
	}
});

test("隔离初读超过窗口时逐页顺读，后页只保留上页读后记，整段原文恰好读完一次", async () => {
	const f = await fixture({ models: [{ id: "reader", contextWindow: 65536 }] });
	try {
		const read = `${Array.from({ length: 6900 }, (_, i) => `第${i}夜，灯又亮了。\n`).join("")}🪶停。`;
		await mkdir(join(f.root, "text"), { recursive: true });
		await writeFile(join(f.root, "text/beat-0001.md"), `${read}后文密令`);
		await f.project.commitCheckout();
		const pages: string[] = [];
		let result: { impression: string; pages: number } | undefined;
		f.provider.setResponses([
			call("first_read", { through: "beat-0001", codePoints: Array.from(read).length }),
			...[1, 2, 3].map((n) => (ctx: { messages: readonly { role: string; content?: unknown }[] }) => {
				const seen = JSON.stringify(ctx.messages);
				assert.doesNotMatch(seen, /提问暗号|后文密令|苦肉计|beat-0001|军令状|search_source/u);
				const users = ctx.messages.filter((m) => m.role === "user");
				assert.equal(users.length, 1);
				const raw = users[0]?.content;
				const current = typeof raw === "string" ? raw : ((raw as { text: string }[])[0]?.text ?? "");
				if (n > 1) assert.ok(current.includes(`上次猜测${n - 1}`));
				if (n === 3) assert.doesNotMatch(seen, /上次猜测1/u);
				pages.push(current.split("【本页原文】\n").at(-1) ?? "");
				return reply(`上次猜测${n}`);
			}),
			(ctx) => {
				result = JSON.parse(lastToolText(ctx));
				return reply("读完。");
			},
		]);
		const outcome = await f.say("提问暗号");
		assert.equal(outcome.failure, undefined);
		assert.equal(pages.length, 3);
		assert.ok(pages.join("") === read, "顺序、换行和码点不变");
		assert.ok(result);
		assert.equal(result.impression, "上次猜测3");
		assert.equal(result.pages, 3);
	} finally {
		await f.close();
	}
});

test("作者消息后的状态附注以 Pi 接收时间为准；开场写明是会话开始时的快照", async () => {
	const f = await fixture();
	try {
		f.provider.setResponses([
			call("read", { path: "intent/计谋的代价.md" }),
			async () => {
				// turn 进行中作者又说了一句：它在 Agent 改过文件之后才进消息列表。
				await f.steer("补充：代价要当场兑现");
				return call("write", { path: "intent/计谋的代价.md", content: "真相公开须承担不可逆代价。" });
			},
			async (context) => {
				// pi-ai 0.99 起 transcript 开头是折进去的 system message，作者的开场是第一条 user 消息。
				const opening = JSON.stringify(context.messages.find((message) => message.role === "user"));
				assert.match(opening, /会话开始时的作品快照/u, "开场不再自称「本轮起点」的权威状态");
				const last = JSON.stringify(context.messages.at(-1));
				assert.match(last, /补充：代价要当场兑现/u);
				assert.match(last, /候选里未提交的文件 0 个/u, "Pi 收到补充后工具才写入，历史附注不随之改写");
				return reply("已改意图，代价当场兑现。");
			},
		]);
		const outcome = await f.say("改一下意图");
		assert.equal(outcome.value?.reply, "已改意图，代价当场兑现。");
	} finally {
		await f.close();
	}
});

test("说完就停；同一 session 的下一句接着消息列表，新 session 隔离；只讨论不产生作品版本", async () => {
	const f = await fixture();
	try {
		f.provider.setResponses([reply("可选方案：让黄盖主动挨打诈降，并承担被自己人误会的代价。")]);
		const first = await f.say("讨论黄盖诈降的代价，不修改作品");
		assert.equal(first.session.status, "idle");
		assert.equal(first.session.turn, 1);
		assert.equal(first.value?.reply, "可选方案：让黄盖主动挨打诈降，并承担被自己人误会的代价。");
		assert.equal(f.provider.state.callCount, 1);
		assert.equal((await f.project.history()).length, 1);

		f.provider.setResponses([
			async (context) => {
				const input = JSON.stringify(context.messages);
				assert.match(input, /讨论黄盖诈降的代价/);
				assert.match(input, /承担失去信任的代价/);
				assert.match(input, /这个方案还有什么问题/);
				assert.match(input, /\[系统附注：收到这条消息时，版本/, "作者消息后面附确定性状态行");
				return reply("需要补足黄盖为何愿意承担这个代价的依据。");
			},
		]);
		const second = await f.say("这个方案还有什么问题？", first.sessionId);
		assert.equal(second.session.turn, 2);
		assert.equal((await f.project.readInbox(first.sessionId)).length, 2);
		assert.equal((await f.project.history()).length, 1);
		const events = f.project.readSessionEvents(first.sessionId);
		const started = events.flatMap((item) => (item.event.type === "RUN_STARTED" ? [item.event] : []));
		assert.deepEqual(
			started.map((event) => event.threadId),
			[first.sessionId, first.sessionId],
		);
		assert.equal(new Set(started.map((event) => event.runId)).size, 2, "每个 turn 一个 AG-UI runId");
		assert.ok(events.some((item) => JSON.stringify(item.event).includes("这个方案还有什么问题")));

		f.provider.setResponses([
			async (context) => {
				assert.doesNotMatch(JSON.stringify(context.messages), /可选方案：|这个方案还有什么问题/);
				return reply("可以一起讨论叙事节奏。");
			},
		]);
		const separate = await f.say("我们聊聊叙事节奏");
		assert.notEqual(separate.sessionId, first.sessionId);
		assert.equal((await f.project.loadExecutionEntities()).sessions.length, 2);
	} finally {
		await f.close();
	}
});

test("turn 进行中作者补一句：模型停下时 inbox 有新消息就在同一 turn 里继续；turn 结束后的消息等下一个 turn", async () => {
	const f = await fixture();
	try {
		const correction = "请改为分析黄盖的选择";
		f.provider.setResponses([
			async () => {
				await f.steer(correction);
				return reply("旧回答");
			},
			async (context) => {
				assert.ok(
					context.messages.some(
						(message) => message.role === "user" && String(message.content).startsWith(correction),
					),
				);
				return reply("黄盖主动选择挨打诈降");
			},
		]);
		const outcome = await f.say("讨论赤壁");
		assert.equal(outcome.value?.reply, "黄盖主动选择挨打诈降");
		assert.equal(f.provider.state.callCount, 2);
		assert.equal((await f.project.readInbox(outcome.sessionId)).length, 2);
		assert.ok(
			JSON.stringify(f.project.readSessionEvents(outcome.sessionId)).includes(correction),
			"事件里是作者原话",
		);
	} finally {
		await f.close();
	}
});

test("子任务运行中作者发消息：子任务看不到，交付之后根 Agent 在下一次请求里接着工具结果读到", async () => {
	// 作者插话只进根 Agent 的消息列表。Pi 子对话只接收被委派的要求，
	// 插话不会混进 Worker 的上下文，也不会因为子任务在跑而丢掉。
	const f = await fixture();
	try {
		const aside = "顺便把阚泽也看一下";
		f.provider.setResponses([
			call("delegate", { goal: "读黄盖的人物档后交付", profile: "main" }),
			async () => {
				await f.steer(aside);
				return call("read", { path: "world/characters/黄盖.md" });
			},
			async (context) => {
				assert.doesNotMatch(JSON.stringify(context.messages), /阚泽也看/u, "子任务的请求里没有作者插话");
				return call("submit_task", { summary: "黄盖的人物档读过了" });
			},
			async (context) => {
				const texts = context.messages.map((message) => JSON.stringify(message.content));
				const result = texts.findIndex((text) => text.includes("黄盖的人物档读过了"));
				const steered = texts.findIndex((text) => text.includes(aside));
				assert.ok(result >= 0 && steered > result, "插话排在子任务交付之后，不早于它也没有丢");
				return reply("黄盖看过了，接着看阚泽");
			},
		]);
		const outcome = await f.say("让子任务看看黄盖");
		assert.equal(outcome.failure, undefined);
		assert.equal(outcome.value?.reply, "黄盖看过了，接着看阚泽");
		assert.equal(f.provider.state.callCount, 4);
		assert.equal((await f.project.readInbox(outcome.sessionId)).length, 2);
	} finally {
		await f.close();
	}
});

test("连续重复同一被拒绝动作：turn 以 run_no_progress 结束回 idle；作者下一句就能续", async () => {
	const f = await fixture();
	try {
		f.provider.setResponses([call("missing_tool", {}), call("missing_tool", {}), call("missing_tool", {})]);
		const stuck = await f.say("仅分析现有设计");
		assert.equal(stuck.failure?.code, "run_no_progress");
		assert.equal(stuck.session.status, "idle");
		assert.equal(stuck.session.lastFailure?.code, "run_no_progress");
		f.provider.setResponses([
			async (context) => {
				assert.match(JSON.stringify(context.messages), /停止寻找不存在/);
				return reply("当前设计已有明确的主动选择要求");
			},
		]);
		const next = await f.say("停止寻找不存在的工具，给出已有分析", stuck.sessionId);
		assert.equal(next.failure, undefined);
		assert.equal(next.session.lastFailure, undefined);
		assert.equal(f.provider.state.callCount, 4);
	} finally {
		await f.close();
	}
});

test("同一动作得到同一结果连续三次，成功的也算：以 run_no_progress 结束；中间结果变了就不算", async () => {
	// opencode 的一个子任务把同一个 grep 成功执行了 364 次、50 分钟；只认被拒的动作就拦不住它。
	const f = await fixture();
	try {
		const read = () => call("read", { path: "world/characters/黄盖.md" });
		f.provider.setResponses([read(), read(), read(), reply("不该发出：同一结果已经读了三次")]);
		const stuck = await f.say("看看黄盖");
		assert.equal(stuck.failure?.code, "run_no_progress");
		assert.equal(f.provider.state.callCount, 3);
		f.provider.setResponses([
			read(),
			call("edit", {
				path: "world/characters/黄盖.md",
				oldText: "name: 黄盖",
				newText: "name: 黄盖\n# 重读之前改过",
			}),
			read(),
			read(),
			reply("改过之后重读，结果不同，不算重复"),
		]);
		const next = await f.say("改一下再看", stuck.sessionId);
		assert.equal(next.failure, undefined);
	} finally {
		await f.close();
	}
});

test("连续五次回复的动作都被拒绝、每次都不一样：同样以 run_no_progress 结束，不等它换着花样一直试", async () => {
	const f = await fixture();
	try {
		f.provider.setResponses([
			...["甲", "乙", "丙", "丁", "戊"].map((word) =>
				call("edit", { path: "world/characters/黄盖.md", oldText: `不存在的原文${word}`, newText: "改过" }),
			),
			reply("不该发出：已经连续五次被拒"),
		]);
		const stuck = await f.say("改黄盖");
		assert.equal(stuck.failure?.code, "run_no_progress");
		assert.equal(stuck.session.status, "idle");
		assert.equal(f.provider.state.callCount, 5);
	} finally {
		await f.close();
	}
});

/** 只按输出计价，每个输出 token $0.001：花费由回复本身的长短决定，测试里算得准。 */
const PRICED_MODEL: FauxModelDefinition = {
	id: "priced",
	cost: { input: 0, output: 1_000, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 128_000,
};
/** 4 万字符的回复按 1 万个输出 token 计：折算用量 5 万（输出按五倍），在 PRICED_MODEL 上约 $10。 */
const expensive = (toolCall: ReturnType<typeof fauxToolCall>) =>
	fauxAssistantMessage([fauxText("x".repeat(40_000)), toolCall]);

test("折算用量分得开空转与正常的重活：缓存读按一成、输出按五倍；原始 token 总数分不开", () => {
	// 真实运行的 token 构成（GPT-6.1 Sol）。空转几乎全是未缓存请求，正常的长任务大多命中缓存。
	const loop = { input: 45_185_916, cacheRead: 3_117_696, cacheWrite: 0, output: 131_591 }; // 三国补全空转，$92
	const doupo = { input: 3_387_406, cacheRead: 35_731_072, cacheWrite: 0, output: 366_577 }; // 斗破整本抽取，$14
	const sanguo = { input: 1_595_826, cacheRead: 15_520_384, cacheWrite: 0, output: 340_998 }; // 三国分段 + 整合，$8
	const raw = (u: typeof loop) => u.input + u.cacheRead + u.cacheWrite + u.output;
	assert.ok(raw(loop) < raw(doupo) * 1.3, "原始 token 总数上两者差不到三成");
	assert.ok(weightedUsage(loop) > weightedUsage(doupo) * 5, "折算之后差五倍以上");
	assert.ok(weightedUsage(loop) > TURN_USAGE_CHECKPOINT_TOKENS * 7, "空转在检查点的七分之一处就会停");
	assert.ok(weightedUsage(doupo) > TURN_USAGE_CHECKPOINT_TOKENS, "最重的正常单轮撞线一次");
	assert.ok(weightedUsage(sanguo) < TURN_USAGE_CHECKPOINT_TOKENS, "三国的分段加整合一轮做完");
});

test("一轮的折算用量到检查点：下一次请求之前停下回 idle，说明用了多少、估算花了多少；作者说继续就接着跑", async () => {
	// 2026-10-04 抽三国时 5 个补全子任务在压缩里空转了 19 分钟、估算 $92，没有任何东西停住它们。
	const f = await fixture({ models: [PRICED_MODEL], turnUsageCheckpointTokens: 50_000 });
	try {
		f.provider.setResponses([expensive(fauxToolCall("project_status", {})), reply("不该发出的第二次请求")]);
		const stopped = await f.say("看看作品状态，然后一直做下去");
		assert.equal(stopped.session.status, "idle");
		assert.equal(stopped.failure?.code, "turn_usage_checkpoint");
		const boundary = f.project.readSessionEvents(stopped.sessionId).at(-1)?.event;
		assert.equal(boundary?.type, "RUN_FINISHED");
		assert.equal(boundary.result.code, "turn_usage_checkpoint");
		assert.match(stopped.failure?.message ?? "", /折合 \d+ 万 token/u, "说清这一轮用了多少");
		assert.match(stopped.failure?.message ?? "", /\$10\.\d{2}/u, "也说估算花了多少");
		assert.match(stopped.failure?.message ?? "", /继续/u);
		assert.equal(f.provider.state.callCount, 1, "到线之后一个请求也不再发");
		f.provider.setResponses([
			async (context) => {
				const encoded = JSON.stringify(context.messages);
				assert.match(encoded, /committedRevisionCount/u, "停下之前的工具结果还在消息列表里");
				assert.match(encoded, /继续/u);
				return reply("接着做完了");
			},
		]);
		const next = await f.say("继续", stopped.sessionId);
		assert.equal(next.failure, undefined);
		assert.equal(next.session.lastFailure, undefined);
		assert.equal(f.provider.state.callCount, 2);
	} finally {
		await f.close();
	}
});

test("用量检查点每个 turn 开始时读一次：设置页改了，下一轮就按新值，不必重开作品", async () => {
	let limit = 50_000;
	const f = await fixture({ models: [PRICED_MODEL], turnUsageCheckpointTokens: () => limit });
	try {
		f.provider.setResponses([expensive(fauxToolCall("project_status", {})), reply("不该发出")]);
		const stopped = await f.say("一直做下去");
		assert.equal(stopped.failure?.code, "turn_usage_checkpoint");
		assert.match(stopped.failure?.message ?? "", /每轮 5 万的用量检查点/u);
		limit = 10_000_000;
		f.provider.setResponses([expensive(fauxToolCall("project_status", {})), reply("调大之后接着做完了")]);
		const next = await f.say("继续", stopped.sessionId);
		assert.equal(next.failure, undefined);
		assert.equal(next.value?.reply, "调大之后接着做完了");
		assert.equal(f.provider.state.callCount, 3);
	} finally {
		await f.close();
	}
});

test("没单独配置的子任务角色跟随这次对话选的模型；单独配置过的照旧用自己的", async () => {
	// 2026-10-05 审查：没配的角色原来回落到设置页的默认模型。作者把一段对话换成别的模型，委派出去的 writer
	// 仍用默认模型和它那份额度；启动预检也只查了对话用的模型，委派时才撞上凭据问题。
	const f = await fixture();
	try {
		const chosen = { provider: f.alternate.provider.id, model: f.alternate.getModel().id };
		f.alternate.setResponses([
			call("delegate", { goal: "写这一节", profile: "writer", storyBeatId: "beat-0001" }),
			call("submit_task", { summary: "写好了" }),
			call("delegate", { goal: "读黄盖的人物档", profile: "main" }),
			call("submit_task", { summary: "读过了" }),
			call("review", { layer: "design" }),
			reply("都做完了"),
		]);
		f.provider.setResponses([
			call("submit_review", { verdict: "pass", summary: "没问题", findings: [], uncovered: [], uncertainties: [] }),
		]);
		const outcome = await f.say("写第一节，再审一遍设计", undefined, { model: chosen });
		assert.equal(outcome.failure, undefined);
		const providerOf = new Map(
			(await f.project.loadExecutionEntities()).tasks.map((task) => [
				task.model?.modelProfileId,
				task.model?.provider,
			]),
		);
		assert.deepEqual(Object.fromEntries(providerOf), {
			writer: chosen.provider,
			main: chosen.provider,
			reviewer: f.provider.provider.id,
		});
	} finally {
		await f.close();
	}
});

test("子任务的开场输入就过了压缩线：一次请求都不发，作为委派失败交回根 Agent，turn 照常继续", async () => {
	// 2026-10-04 三国补全：子任务的开场消息超过 GPT-6.1 Sol 窗口的七成，五个子任务在压缩里空转 19 分钟、估算 $92。
	// 无限压缩当天修了，但放不下的委派仍会开跑：没有读写的余地，开场就超窗时还报「请开一个新对话」掀掉整轮。
	const f = await fixture({
		models: [
			{ id: "roomy", contextWindow: 1_000_000 },
			{ id: "cramped", contextWindow: 4_000 },
		],
	});
	try {
		const models = createModels();
		models.setProvider(f.provider.provider);
		const id = f.provider.provider.id;
		const harness = new LocalSessionController({
			project: f.project,
			models: new ModelGateway(models, {
				profiles: { main: { provider: id, model: "roomy" }, reviewer: { provider: id, model: "cramped" } },
			}),
		});
		let rejection = "";
		f.provider.setResponses([
			call("review", { layer: "design" }),
			async (context) => {
				const message = context.messages.at(-1);
				assert.equal(message?.role, "toolResult");
				rejection = JSON.stringify(message);
				return reply("审稿放不下，先拆小");
			},
		]);
		const outcome = await send(harness, "审一遍设计");
		assert.equal(outcome.failure, undefined, "不掀掉根 Agent 这一轮");
		assert.match(rejection, /delegation_too_large/u);
		assert.match(rejection, /拆小/u);
		assert.match(rejection, /估计 \d+ token/u);
		assert.match(rejection, /当前模型预留后的上限 \d+ token/u);
		assert.match(rejection, /更大窗口/u, "不能拆分的全书审稿应明确提示模型窗口选择");
		assert.doesNotMatch(rejection, /resume_task/u, "开场超窗需要缩小范围，不建议原样续做");
		assert.equal(f.provider.state.callCount, 2, "子任务一次请求都没发");
		assert.deepEqual(
			(await f.project.loadExecutionEntities()).tasks.map((task) => [task.kind, task.status]),
			[["reviewer", "failed"]],
		);
	} finally {
		await f.close();
	}
});

test("子任务按 AG-UI 的 subagent 发事件：开始、完成、挂起与续跑都过官方校验，在任意位置 attach 也过", async () => {
	// 2026-10-05 之前子任务的话只靠 metadata.suiming.taskKind 标出来，状态另发一份 suiming.task 活动，都是自定义的；
	// AG-UI 1.0 的 SUBAGENT_STARTED / FINISHED / ERROR 与 subagentRunId 就是这件事的标准写法。
	// 校验器就是桌面用的官方客户端里的那个（verifyEvents）：不合规的流在桌面上整条报错停下。
	const f = await fixture({ turnUsageCheckpointTokens: 50_000 });
	try {
		f.provider.setResponses([
			call("delegate", { goal: "读黄盖的人物档后交付", profile: "main" }),
			fauxAssistantMessage([fauxText("读过了"), fauxToolCall("submit_task", { summary: "黄盖读过了" })]),
			reply("第一件做完了"),
			call("delegate", { goal: "再读阚泽的人物档", profile: "main" }),
			expensive(fauxToolCall("read", { path: "world/characters/阚泽.md" })),
		]);
		const { sessionId: id } = await f.say("先读黄盖");
		const stopped = await f.say("再读阚泽", id);
		assert.equal(stopped.failure?.code, "turn_usage_checkpoint");
		f.provider.setResponses([
			async (context) => resumeInterrupted(context),
			call("submit_task", { summary: "阚泽读过了" }),
			reply("第二件也做完了"),
		]);
		const resumed = await f.say("继续", id);
		assert.equal(resumed.failure, undefined);

		const events = f.project.readSessionEvents(id).map((record) => record.event);
		const verify = (stream: readonly SessionEventBody[]) =>
			lastValueFrom(verifyEvents()(from(stream as BaseEvent[])).pipe(toArray()));
		await verify(events);
		const records = f.project.readSessionEvents(id);
		for (let at = 0; at <= records.length; at += 1)
			await verify([
				...productEventSnapshot(records.slice(0, at)),
				...records.slice(at).map((record) => record.event),
			]);

		assert.equal((await f.project.loadExecutionEntities()).tasks.length, 2, "两个子任务，第二个续跑而不是重派");
		const [first, second] = [
			...new Set(
				events.flatMap((event) => (event.type === EventType.SUBAGENT_STARTED ? [event.subagentRunId] : [])),
			),
		];
		assert.deepEqual(
			events.flatMap((event) =>
				event.type === EventType.SUBAGENT_STARTED
					? [["started", event.subagentRunId, event.name]]
					: event.type === EventType.SUBAGENT_FINISHED
						? [["finished", event.subagentRunId, event.outcome?.type]]
						: [],
			),
			[
				["started", first, "main"],
				["finished", first, "success"],
				["started", second, "main"],
				["finished", second, "suspended"],
				["started", second, "main"],
				["finished", second, "success"],
			],
			"挂起的子任务在下一轮以同一个 subagentRunId 续跑",
		);
		const childText = events.find(
			(event) => event.type === EventType.TEXT_MESSAGE_START && event.subagentRunId === first,
		);
		assert.ok(childText, "子任务的话带着 subagentRunId");
		assert.ok(
			events.some((event) => event.type === EventType.ACTIVITY_SNAPSHOT && event.subagentRunId === second),
			"子任务的动作也带着 subagentRunId",
		);
		assert.ok(
			events.every(
				(event) => !(event.type === EventType.ACTIVITY_SNAPSHOT && event.activityType === "suiming.task"),
			),
			"suiming.task 由标准事件取代",
		);
	} finally {
		await f.close();
	}
});

test("用量检查点与模型价格无关、根与子任务合计；落在子任务里不算失败，继续时根 Agent 用 resume_task 让它从自己的 checkpoint 接着跑", async () => {
	// 缺省的 faux 模型目录价为 0：按花费算的检查点在这里永远不触发，换成 DeepSeek 这类便宜模型也差不多。
	const f = await fixture({ turnUsageCheckpointTokens: 50_000 });
	try {
		f.provider.setResponses([
			call("delegate", { goal: "读黄盖的人物档后交付", profile: "main" }),
			expensive(fauxToolCall("read", { path: "world/characters/黄盖.md" })),
			reply("不该发出：子任务已到用量检查点"),
		]);
		const stopped = await f.say("让子任务看看黄盖");
		assert.equal(stopped.failure?.code, "turn_usage_checkpoint");
		assert.doesNotMatch(stopped.failure?.message ?? "", /\$/u, "目录价为 0 就不报花费");
		assert.equal(f.provider.state.callCount, 2);
		const [task] = (await f.project.loadExecutionEntities()).tasks;
		assert.equal(task?.status, "interrupted", "不是子任务失败：父模型收到失败会重派一个，从头再花一遍");
		f.provider.setResponses([
			async (context) => {
				assert.match(JSON.stringify(context.messages), /执行时被打断/u, "根 Agent 先看到委派被打断");
				return resumeInterrupted(context);
			},
			async (context) => {
				assert.match(JSON.stringify(context.messages), /name: 黄盖/u, "子任务停下之前读到的内容还在");
				return call("submit_task", { summary: "黄盖的人物档读过了" });
			},
			async (context) => {
				const encoded = JSON.stringify(context.messages);
				assert.match(encoded, /黄盖的人物档读过了/u);
				assert.match(encoded, /继续/u);
				return reply("子任务交付了");
			},
		]);
		const next = await f.say("继续", stopped.sessionId);
		assert.equal(next.failure, undefined);
		const tasks = (await f.project.loadExecutionEntities()).tasks;
		assert.equal(tasks.length, 1, "续跑的是同一个子任务，不是重派一个");
		assert.equal(tasks[0]?.status, "completed");
		assert.equal(f.provider.state.callCount, 5);
	} finally {
		await f.close();
	}
});

test("作品状态来自版本真源，候选修改不会冒充已提交版本", async () => {
	const f = await fixture();
	try {
		f.provider.setResponses([
			call("read", { path: "intent/计谋的代价.md" }),
			async (context) => {
				assert.match(JSON.stringify(context.messages), /committedRevisionCount/);
				assert.match(
					JSON.stringify(context.messages),
					/收到这条消息时/u,
					"附注是采集时的状态，不是持续更新的当前值",
				);
				assert.doesNotMatch(JSON.stringify(context.messages), /当前状态以作者消息后的系统附注/u);
				return call("write", { path: "intent/计谋的代价.md", content: "选择必须承担后果。" });
			},
			call("project_status", {}),
			async (context) => {
				const result = context.messages.at(-1);
				assert.equal(result?.role, "toolResult");
				const part = Array.isArray(result?.content) ? result.content[0] : undefined;
				assert.ok(part?.type === "text");
				const status = JSON.parse(part.text);
				assert.equal(status.committedRevisionCount, 1);
				assert.equal(status.candidate.uncommittedChanges, 1);
				assert.equal(status.committed.storyBeats, 2);
				return call("commit", { summary: "提交要求" });
			},
			call("project_status", {}),
			async (context) => {
				assert.match(JSON.stringify(context.messages.at(-1)), /committedRevisionCount\\":2/);
				return reply("版本状态已核对");
			},
		]);
		const outcome = await f.say("修改并核对版本");
		assert.equal(outcome.failure, undefined);
	} finally {
		await f.close();
	}
});

test("Agent 直接修改与阶段提交，不强制 Review 或子任务；不属于作品的文件不进版本，提交结果点名", async () => {
	const f = await fixture();
	try {
		f.provider.setResponses([
			call("read", { path: "intent/计谋的代价.md" }),
			call("write", { path: "intent/计谋的代价.md", content: "揭示真相必须让选择者承担不可逆的后果。" }),
			call("write", { path: "scripts/count.py", content: "print('统计用词频率')\n" }),
			call("commit", { summary: "强化后果" }),
			async (context) => {
				const result = context.messages.at(-1);
				const part = Array.isArray(result?.content) ? result.content[0] : undefined;
				assert.ok(part?.type === "text");
				const parsed = JSON.parse(part.text) as {
					revisionId?: string;
					revisionLabel?: string;
					ignored?: string[];
					committed?: string[];
				};
				assert.ok(parsed.revisionId);
				// 作者看到的是 r2 这样的版本号；不给的话模型自己推，斗破运行里一直少报一位（r7 说成 r6）。
				assert.equal(parsed.revisionLabel, "r2");
				assert.deepEqual(parsed.committed, ["intent/计谋的代价.md"], "进版本的文件如实列出");
				// checkout 里的仓库辅助文件都点名（`.gitattributes` 是建仓时写的），与 `suim diff` 的 ignored 同一份。
				assert.deepEqual(parsed.ignored, [".gitattributes", "scripts"], "提交结果要点名没进版本的文件");
				return reply("已提交明确的后果要求；scripts/count.py 只在工作区");
			},
		]);
		const outcome = await f.say("强化后果，顺便写个统计脚本");
		assert.equal(outcome.failure, undefined);
		assert.equal((await f.project.loadExecutionEntities()).tasks.length, 0);
		assert.equal((await f.project.history()).length, 2);
		const files = await f.project.exportRevision();
		assert.equal(
			files.some((file) => file.path === "scripts/count.py"),
			false,
		);
		assert.match(await f.checkoutFile("scripts/count.py"), /统计用词频率/);
		assert.ok(
			f.project
				.readSessionEvents(outcome.sessionId)
				.some(
					({ event }) =>
						event.type === "ACTIVITY_SNAPSHOT" && event.content.label === "commit" && !event.content.isError,
				),
		);
	} finally {
		await f.close();
	}
});

test("Agent 按模型决定调用独立 Review，结论随工具结果直接回来，提交时审稿一起进版本", async () => {
	// 2026-10-05 删掉 read_result：子任务交付只有结论，委派结果里已经原样带回，回读拿不到更多；逐条意见在审稿文件里。
	const f = await fixture();
	try {
		f.provider.setResponses([
			call("read", { path: "intent/计谋的代价.md" }),
			call("write", { path: "intent/计谋的代价.md", content: "真相必须来自主动选择，并有不可逆代价。" }),
			call("review", { layer: "design", goal: "核对因果与代价" }),
			(context) => {
				// 设计审稿查得到 Story Language（2026-10-19 补回）：此前只有 Source 层有 story_guide
				assert.ok(
					context.messages.some(
						(message) =>
							message.role === "system" &&
							(message.toolsAdded ?? []).some((tool) => tool.name === "story_guide"),
					),
					"设计 Reviewer 有 story_guide",
				);
				return call("submit_review", {
					verdict: "pass",
					summary: "因果与代价一致",
					findings: [],
					uncovered: [],
					uncertainties: [],
				});
			},
			async (context) => {
				const message = context.messages.at(-1);
				assert.equal(message?.role, "toolResult");
				const content = message?.content;
				assert.ok(Array.isArray(content));
				const body = content.find((part) => part.type === "text");
				assert.ok(body?.type === "text");
				const handoff = JSON.parse(body.text) as { verdict: string; summary: string; reviewPath: string };
				assert.equal(handoff.verdict, "pass");
				assert.equal(handoff.summary, "因果与代价一致");
				assert.match(handoff.reviewPath, /^review\/design-/u);
				assert.equal("resultEntryId" in handoff, false, "Pi 内部记录号不交给模型，回看交付用 taskId");
				return call("commit", { summary: "采纳候选" });
			},
			reply("修改、独立审查与提交完成"),
		]);
		const outcome = await f.say("改好后独立审查");
		assert.equal(outcome.failure, undefined);
		const tasks = (await f.project.loadExecutionEntities()).tasks;
		assert.deepEqual(
			tasks.map((task) => [task.kind, task.status]),
			[["reviewer", "completed"]],
		);
		assert.equal(tasks[0]?.sessionId, outcome.sessionId);
		assert.equal(tasks[0]?.parent?.taskId, undefined, "父是根 Agent");
		assert.ok(tasks[0]?.parent?.actionId);
		assert.ok(tasks[0]?.result?.id);
		assert.ok((await f.project.exportRevision()).some((file) => file.path.startsWith("review/design-")));
	} finally {
		await f.close();
	}
});

test("Reviewer 交的引文在被审文件里找不到：拒绝回到 Reviewer 手里，改正后重交、审稿照常落盘", async () => {
	// submit_review 的引文校验原来只在 composeReviewFile 与 story 解析层测，Reviewer 被拒之后能不能接着交没人测。
	const finding = (evidence: string) => ({
		severity: "minor",
		anchor: { kind: "artifact", path: "world/characters/黄盖.md" },
		issue: "人物档没交代他为什么肯挨这顿打",
		evidence,
		repairLayer: "design",
		suggestion: "补一句他对这条计的盘算。",
	});
	const draft = (evidence: string) => ({
		verdict: "revise",
		summary: "人物档还缺一笔",
		findings: [finding(evidence)],
		uncovered: [],
		uncertainties: [],
	});
	const f = await fixture();
	try {
		f.provider.setResponses([
			call("review", { layer: "design", goal: "核对人物档" }),
			call("submit_review", draft("「他从来没到过赤壁」")),
			async (context) => {
				const result = context.messages.at(-1);
				assert.equal(result?.role, "toolResult");
				assert.equal((result as { isError?: boolean }).isError, true);
				assert.match(JSON.stringify(result?.content), /review_quote_not_found/u);
				return call("submit_review", draft("「江东老将，跟过孙坚、孙策」"));
			},
			reply("审完了，人物档有一条意见"),
		]);
		const outcome = await f.say("独立审一下人物档");
		assert.equal(outcome.failure, undefined);
		assert.deepEqual(
			(await f.project.loadExecutionEntities()).tasks.map((task) => [task.kind, task.status]),
			[["reviewer", "completed"]],
		);
		const reviews = (await readdir(join(f.root, "review"))).filter((name) => name.startsWith("design-"));
		assert.equal(reviews.length, 1);
		const written = await f.checkoutFile(`review/${reviews[0]}`);
		assert.match(written, /江东老将，跟过孙坚、孙策/u);
		assert.doesNotMatch(written, /他从来没到过赤壁/u);
	} finally {
		await f.close();
	}
});

test("子任务带一句给作者看的标题：委派时给的 title，没给就取 goal 的第一句并截短；审稿按层与范围", async () => {
	// 2026-10-06 作者对照 Claude Code：对话里子任务那一行原来只写「子任务执行了 47 项操作」，
	// 斗破那次 16 个并行的抽取分不清谁负责哪一段。标题记在执行库的 Task 上，taskSummaries 带给界面。
	const f = await fixture();
	try {
		f.provider.setResponses([
			call("delegate", {
				goal: "核对黄盖人物档里写的年纪与官职，和赤壁之战时的记载对一遍；只读不改。",
				profile: "main",
				title: "核对黄盖的年纪与官职",
			}),
			call("submit_task", { summary: "对过了" }),
			call("delegate", {
				goal: "把苦肉计这一节的设计从头读一遍，找出代价写得不够具体的地方，列出来交回。不要改文件。",
				profile: "main",
			}),
			call("submit_task", { summary: "列好了" }),
			call("review", { layer: "design", goal: "核对人物档" }),
			call("submit_review", {
				verdict: "pass",
				summary: "没有问题",
				findings: [],
				uncovered: [],
				uncertainties: [],
			}),
			reply("都做完了"),
		]);
		const outcome = await f.say("分头看一下");
		assert.equal(outcome.failure, undefined);
		const execution = await f.project.loadExecutionEntities();
		assert.deepEqual(
			taskSummaries(execution, outcome.session.id).map((task) => [task.kind, task.title]),
			[
				["main", "核对黄盖的年纪与官职"],
				["main", "把苦肉计这一节的设计从头读一遍，找出代价写得不…"],
				["reviewer", "审设计 · 全书"],
			],
		);
	} finally {
		await f.close();
	}
});

test("委派的子任务没交付：失败回到父模型手里作为工具错误，turn 不崩", async () => {
	const f = await fixture();
	try {
		f.provider.setResponses([
			call("delegate", { goal: "只检查代价，不修改文件", profile: "main" }),
			reply("看过了，代价明确"),
			reply("看过了"),
			reply("没有别的了"),
			async (context) => {
				const last = JSON.stringify(context.messages.at(-1));
				assert.match(last, /子任务没有完成/);
				assert.match(last, /task_not_submitted/);
				return reply("子任务没交付，我自己看过了：代价明确");
			},
		]);
		const outcome = await f.say("检查代价");
		assert.equal(outcome.failure, undefined);
		assert.equal(outcome.session.status, "idle");
		assert.equal(f.provider.state.callCount, 5);
		const tasks = (await f.project.loadExecutionEntities()).tasks;
		assert.equal(tasks.length, 1);
		assert.equal(tasks[0]?.kind, "main");
		assert.equal(tasks[0]?.status, "failed");
		assert.equal(tasks[0]?.failure?.code, "task_not_submitted");
	} finally {
		await f.close();
	}
});

test("工具参数形状不对（真实 provider 把数组序列化成了字符串）是回到模型手里的拒绝，turn 不崩，改正后照常完成", async () => {
	// AGENTS.md 测试纪律：真实 provider 暴露的每种 malformed output 都要有等价回归，由 tool contract 拒绝。
	// qwen3.8-max 把 union 下的数组写成字符串（packages/runtime/AGENTS.md「模型与凭据」）。工具扩展必须在执行前拒绝。
	const f = await fixture();
	try {
		f.provider.setResponses([
			call("review", { layer: "design", storyBeatIds: '["beat-0001"]' }),
			async (context) => {
				const result = context.messages.at(-1);
				assert.equal(result?.role, "toolResult");
				assert.equal((result as { isError?: boolean }).isError, true);
				assert.match(JSON.stringify(result?.content), /invalid_tool_arguments: \/storyBeatIds/u);
				return reply("参数写错了，先不审");
			},
		]);
		const outcome = await f.say("审一下第一节的设计");
		assert.equal(outcome.failure, undefined);
		assert.equal(outcome.session.status, "idle");
		assert.equal(outcome.value?.reply, "参数写错了，先不审");
	} finally {
		await f.close();
	}
});

test("interrupt：打断的 turn 回 idle 不记故障；消息列表与候选文件保留，下一句接着跑", async () => {
	const f = await fixture();
	try {
		const controller = new AbortController();
		f.provider.setResponses([
			call("read", { path: "intent/计谋的代价.md" }),
			call("write", { path: "intent/计谋的代价.md", content: "真相公开须承担不可逆代价。" }),
			async () => {
				controller.abort(new Error("作者停止了当前回复"));
				return call("read", { path: "intent/计谋的代价.md" });
			},
		]);
		const outcome = await f.say("修改意图", undefined, { signal: controller.signal });
		const id = outcome.sessionId;
		assert.equal(outcome.session.status, "idle");
		assert.equal(outcome.failure, undefined);
		const summary = f.project
			.readSessionEvents(id)
			.map((record) => record.event)
			.findLast((event) => event.type === "ACTIVITY_SNAPSHOT" && event.activityType === "suiming.turn");
		assert.ok(summary?.type === "ACTIVITY_SNAPSHOT");
		assert.equal((summary.content as { stopped?: boolean }).stopped, true, "停下的 turn 在对账里标出来");
		assert.equal(outcome.session.lastFailure, undefined);
		assert.match(await f.checkoutFile("intent/计谋的代价.md"), /不可逆代价/);
		f.provider.setResponses([
			async (context) => {
				const encoded = JSON.stringify(context.messages);
				assert.match(encoded, /计谋的代价\.md/, "打断前已确认的文件动作还在消息列表里");
				assert.match(encoded, /接着刚才的/);
				return reply("接着刚才的改动继续");
			},
		]);
		const next = await f.say("接着刚才的", id);
		assert.equal(next.failure, undefined);
	} finally {
		await f.close();
	}
});

test("作者停下正在跑的子任务再说一句：根 Agent 先看到子任务被打断和新的话，由它决定续不续，不先按旧目标把它跑完", async () => {
	// 2026-10-05 审查：Harness 设计第 4 节说「要改子任务的方向就 interrupt」，实际下一条消息一到，被打断的子任务
	// 先按旧目标续跑完，根 Agent 之后才读到新消息。作者停下一个要写十几分钟的 writer 说「换个写法」，它照旧写完。
	const f = await fixture();
	try {
		const controller = new AbortController();
		f.provider.setResponses([
			call("delegate", { goal: "按原来的思路改黄盖的人物档", profile: "main" }),
			async () => {
				controller.abort(new Error("作者停止了当前回复"));
				return call("read", { path: "world/characters/黄盖.md" });
			},
			async (context) => {
				const encoded = JSON.stringify(context.messages);
				const stoppedAt = encoded.indexOf("执行时被打断");
				assert.ok(stoppedAt >= 0, "委派的结果是子任务被打断");
				assert.match(encoded, /resume_task/u, "告诉根 Agent 怎么接着做");
				assert.ok(stoppedAt < encoded.indexOf("改成写阚泽"), "先是被打断的结果，再是作者的新话");
				return reply("好，改写阚泽");
			},
		]);
		const stopped = await f.say("改黄盖的人物档", undefined, { signal: controller.signal });
		const id = stopped.sessionId;
		assert.equal(stopped.failure, undefined);
		assert.equal(stopped.session.status, "idle");
		const next = await f.say("改成写阚泽", id);
		assert.equal(next.failure, undefined);
		assert.equal(next.value?.reply, "好，改写阚泽");
		assert.equal(f.provider.state.callCount, 3, "被停下的子任务没有按旧目标接着跑");
		assert.deepEqual(
			(await f.project.loadExecutionEntities()).tasks.map((task) => task.status),
			["interrupted"],
		);
	} finally {
		await f.close();
	}
});

test("作者在模型输出到一半时按停止：半截的话先收尾成一条完整消息，再结束这一轮", async () => {
	// AG-UI 的官方客户端不接受「消息还没结束、运行先结束了」：RUN_FINISHED 之前每条文字消息都要有 TEXT_MESSAGE_END，
	// 否则桌面上这个对话整条报错、打不开（2026-10-05 换官方客户端后查到）。fixture 收尾时整条流过同一个校验器。
	const f = await fixture();
	try {
		const streaming = fauxProvider({ provider: "streaming", tokensPerSecond: 400, tokenSize: { min: 4, max: 4 } });
		const models = createModels();
		models.setProvider(streaming.provider);
		const profile = { provider: "streaming", model: streaming.getModel().id };
		const harness = new LocalSessionController({
			project: f.project,
			models: new ModelGateway(models, { profiles: { main: profile, reviewer: profile } }),
		});
		streaming.setResponses([reply("黄盖挨了军杖。".repeat(400))]);
		const controller = new AbortController();
		const replies = new Set<string>();
		const stopped = await send(harness, "讲讲黄盖", undefined, {
			signal: controller.signal,
			onEvent: ({ event }) => {
				if (event.type === EventType.TEXT_MESSAGE_START && event.role === "assistant") replies.add(event.messageId);
				if (event.type === EventType.TEXT_MESSAGE_CONTENT && replies.has(event.messageId))
					controller.abort(new Error("作者停止了当前回复"));
			},
		});
		assert.equal(stopped.session.status, "idle");
		const events = f.project.readSessionEvents(stopped.sessionId).map((record) => record.event);
		const [reply_] = replies;
		assert.ok(reply_, "停下之前已经流出了一段");
		assert.ok(
			events.some((event) => event.type === EventType.TEXT_MESSAGE_END && event.messageId === reply_),
			"半截的话也有结束事件",
		);
		const ended = events.findIndex(
			(event) => event.type === EventType.TEXT_MESSAGE_END && event.messageId === reply_,
		);
		assert.ok(ended < events.findIndex((event) => event.type === EventType.RUN_FINISHED), "先收尾消息，再结束这一轮");
	} finally {
		await f.close();
	}
});

test("应用退出打断的子任务与作者停下走同一条路：下一句根 Agent 看到它被打断，用 resume_task 从原 Pi 对话接着跑完", async () => {
	// 退出应用、CLI 收到 SIGINT、用量检查点与作者停止一样：子任务停在原处，续不续由根 Agent 定；续的话不从头再花一遍。
	const f = await fixture();
	try {
		const controller = new AbortController();
		f.provider.setResponses([
			call("delegate", { goal: "读黄盖的人物档后交付", profile: "main" }),
			async () => {
				controller.abort(new Error("应用退出，已请求保存进度"));
				return call("read", { path: "world/characters/黄盖.md" });
			},
			async (context) => resumeInterrupted(context),
			call("submit_task", { summary: "黄盖的人物档读过了" }),
			async (context) => {
				assert.match(JSON.stringify(context.messages), /黄盖的人物档读过了/u);
				return reply("子任务交付了");
			},
		]);
		const stopped = await f.say("读黄盖的人物档", undefined, { signal: controller.signal });
		const id = stopped.sessionId;
		assert.equal(stopped.failure, undefined);
		const next = await f.say("继续", id);
		assert.equal(next.value?.reply, "子任务交付了");
		const tasks = (await f.project.loadExecutionEntities()).tasks;
		assert.equal(tasks.length, 1, "续跑的是同一个子任务");
		assert.equal(tasks[0]?.status, "completed");
	} finally {
		await f.close();
	}
});

test("作者明确把手改纳入同一项修改时，Agent 可指定路径一起采用", async () => {
	const f = await fixture();
	try {
		f.provider.setResponses([
			call("read", { path: "intent/计谋的代价.md" }),
			call("write", { path: "intent/计谋的代价.md", content: "真相公开须承担不可逆代价。" }),
			reply("改好了，还没提交"),
		]);
		const { sessionId: id } = await f.say("完善创作意图");
		// 作者在编辑器里改了另一个文件，也没提交：checkout 里现在是两个人的改动，只有一份 diff。
		await writeFile(join(f.root, "world/places/赤壁.md"), "旧朝库房，入口新添了作者设计的双锁。\n");
		f.provider.setResponses([
			async (context) => {
				assert.match(JSON.stringify(context.messages), /候选里未提交的文件 2 个/, "附注按同一份候选算");
				return call("commit", {
					summary: "提交双方的改动",
					paths: ["intent/计谋的代价.md", "world/places/赤壁.md"],
				});
			},
			async (context) => {
				const result = context.messages.at(-1);
				const part = Array.isArray(result?.content) ? result.content[0] : undefined;
				assert.ok(part?.type === "text");
				// 作者那份改动不能静默进版本：提交结果如实列出这次进版本的每个文件。
				assert.deepEqual((JSON.parse(part.text) as { committed: string[] }).committed, [
					"intent/计谋的代价.md",
					"world/places/赤壁.md",
				]);
				return reply("双方修改都已保存，其中 world/places/赤壁.md 是你改的");
			},
		]);
		const outcome = await f.say("提交吧，保留我对库房的新设定", id);
		assert.equal(outcome.failure, undefined);
		assert.equal((await f.project.history()).length, 2, "一次提交，不是两次");
		const committed = await f.project.exportRevision();
		const text = (path: string) =>
			new TextDecoder().decode(committed.find((file) => file.path === path)?.bytes ?? new Uint8Array());
		assert.match(text("world/places/赤壁.md"), /双锁/);
		assert.match(text("intent/计谋的代价.md"), /不可逆/);
		assert.equal(outcome.session.baseRevisionId, f.project.project().headRevisionId);
	} finally {
		await f.close();
	}
});

test("作者在两个 turn 之间提交过：附注只在紧随其后的那个 turn 说「有新提交」", async () => {
	const f = await fixture();
	try {
		f.provider.setResponses([reply("先只讨论")]);
		const { sessionId: id } = await f.say("先聊聊");
		await writeFile(join(f.root, "world/places/赤壁.md"), "旧朝库房，入口新添了作者设计的双锁。\n");
		await f.project.commitCheckout();
		f.provider.setResponses([
			async (context) => {
				assert.match(JSON.stringify(context.messages.at(-1)), /上一轮之后作品有新提交/);
				return reply("看到你的新版本了");
			},
		]);
		await f.say("我提交了库房设定", id);
		f.provider.setResponses([
			async (context) => {
				assert.doesNotMatch(JSON.stringify(context.messages.at(-1)), /有新提交/, "同一条附注不重复说");
				return reply("继续");
			},
		]);
		await f.say("接着说", id);
	} finally {
		await f.close();
	}
});

test("作者与 Agent 改同一文件：edit 以 checkout 当前内容为准，对不上就失败让模型重读", async () => {
	const f = await fixture();
	try {
		f.provider.setResponses([
			call("read", { path: "intent/计谋的代价.md" }),
			call("write", { path: "intent/计谋的代价.md", content: "Agent 候选：真相必须付出代价。\n" }),
			reply("改好了"),
		]);
		const { sessionId: id } = await f.say("完善意图");
		// 作者直接覆盖了同一个文件：Agent 记住的 oldText 已经不在文件里。
		await writeFile(join(f.root, "intent/计谋的代价.md"), "作者版本：不要放弃唯一证据。\n");
		f.provider.setResponses([
			call("edit", { path: "intent/计谋的代价.md", oldText: "Agent 候选：真相必须付出代价。", newText: "改写" }),
			async (context) => {
				assert.match(JSON.stringify(context.messages.at(-1)), /edit_not_unique/);
				return call("read", { path: "intent/计谋的代价.md" });
			},
			async (context) => {
				assert.match(JSON.stringify(context.messages.at(-1)), /作者版本/, "重读拿到的是作者的内容");
				return call("edit", {
					path: "intent/计谋的代价.md",
					oldText: "不要放弃唯一证据。",
					newText: "不要放弃唯一证据，公开它要付出代价。",
				});
			},
			call("commit", { summary: "在作者版本上继续", paths: ["intent/计谋的代价.md"] }),
			reply("已按你的版本改并提交"),
		]);
		const outcome = await f.say("继续改", id);
		assert.equal(outcome.failure, undefined);
		assert.match(await f.checkoutFile("intent/计谋的代价.md"), /作者版本：不要放弃唯一证据，公开它要付出代价。/);
		assert.equal((await f.project.history()).length, 2);
	} finally {
		await f.close();
	}
});

test("模型调用失败：turn 回 idle 记 lastFailure；已确认的文件动作保留，下一句接着提交", async () => {
	const f = await fixture();
	try {
		f.provider.setResponses([
			call("edit", { path: "intent/计谋的代价.md", oldText: "骗局的每一步", newText: "骗局的每一环" }),
			{ ...fauxAssistantMessage("模型服务失败"), stopReason: "error", errorMessage: "provider unavailable" },
		]);
		const failed = await f.say("把「每一步」改成「每一环」");
		assert.equal(failed.failure?.code, "model_call_failed");
		assert.equal(failed.session.status, "idle");
		assert.equal(failed.session.lastFailure?.retryable, true);
		const terminal = f.project.readSessionEvents(failed.sessionId).at(-1)?.event;
		assert.equal(terminal?.type, "RUN_ERROR");
		assert.equal(terminal.code, failed.failure?.code);
		assert.equal(terminal.message, failed.failure?.message);
		f.provider.setResponses([
			async (context) => {
				assert.match(JSON.stringify(context.messages), /骗局的每一环/);
				return call("commit", { summary: "保存已完成的修改" });
			},
			reply("修改已提交"),
		]);
		const next = await f.say("继续", failed.sessionId);
		assert.equal(next.failure, undefined);
		assert.equal((await f.project.history()).length, 2);
		assert.equal(next.session.usage?.calls, 4);
	} finally {
		await f.close();
	}
});

test("准入前读取作品失败，不留下空对话，并释放进程写权", async () => {
	const f = await fixture();
	try {
		const historyReader = f.project.historyReader.bind(f.project);
		let fail = true;
		f.project.historyReader = () => {
			if (fail) {
				fail = false;
				throw new Error("injected session read failure");
			}
			return historyReader();
		};
		await assert.rejects(f.say("讨论作品"), /injected/);
		assert.equal((await f.project.loadExecutionEntities()).sessions.length, 0);
		f.provider.setResponses([
			async (context) => {
				assert.match(JSON.stringify(context.messages), /讨论作品/);
				return reply("恢复后回答");
			},
		]);
		const next = await f.say("讨论作品");
		assert.equal(next.value?.reply, "恢复后回答");
		assert.equal((await f.project.loadExecutionEntities()).sessions.length, 1);
	} finally {
		await f.close();
	}
});

test("续跑时读取权威状态失败也释放 lease，并保留 checkout 里的候选文件", async () => {
	const f = await fixture();
	try {
		f.provider.setResponses([
			call("read", { path: "intent/计谋的代价.md" }),
			call("write", { path: "intent/计谋的代价.md", content: "保留作者代价要求" }),
			reply("改好了"),
		]);
		const { sessionId: id } = await f.say("修订意图");
		const before = await f.checkoutFile("intent/计谋的代价.md");
		const reader = f.project.historyReader.bind(f.project);
		f.project.historyReader = () => {
			throw new Error("injected export failure");
		};
		await assert.rejects(f.say("继续", id), /injected export failure/);
		f.project.historyReader = reader;
		assert.equal((await f.project.loadExecutionEntities(id)).sessions[0]?.status, "idle");
		assert.equal(await f.checkoutFile("intent/计谋的代价.md"), before);
	} finally {
		await f.close();
	}
});

test("session_running：同一 session 不能并发开两个 turn", async () => {
	const f = await fixture();
	try {
		let release: () => void = () => undefined;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		f.provider.setResponses([
			async () => {
				await gate;
				return reply("第一个 turn 的回答");
			},
		]);
		const sent = await f.harness.send({ commandId: "one", text: "第一句" });
		try {
			const other = new LocalSessionController({ project: f.project, models: f.gateway });
			await assert.rejects(other.send({ commandId: "two", text: "第二句", sessionId: sent.sessionId, goal: true }), {
				code: "session_running",
			});
		} finally {
			release();
		}
		await f.harness.completion(sent.sessionId);
		const outcome = { value: { reply: await f.project.lastReply(sent.sessionId) } };
		assert.equal(outcome.value?.reply, "第一个 turn 的回答");
	} finally {
		await f.close();
	}
});

test("委派观测归属 turn；工具 / Checker 带同一 session 关联", async () => {
	const { InMemorySpanExporter, SimpleSpanProcessor } = await import("@opentelemetry/sdk-trace");
	const { createOpenTelemetry } = await import("../src/index.js");
	const exporter = new InMemorySpanExporter();
	const telemetry = createOpenTelemetry({ spanProcessors: [new SimpleSpanProcessor({ exporter })] });
	const f = await fixture({ telemetryContext: telemetry.context });
	try {
		f.provider.setResponses([
			call("read", { path: "intent/计谋的代价.md" }),
			call("write", { path: "intent/计谋的代价.md", content: "每次选择都有不可逆的代价。" }),
			call("review", { layer: "design", goal: "检查代价" }),
			call("submit_review", { verdict: "pass", summary: "通过", findings: [], uncovered: [], uncertainties: [] }),
			call("commit", { summary: "采用候选" }),
			reply("完成"),
		]);
		const outcome = await f.say("观测回归");
		const spans = exporter.getFinishedSpans();
		const turn = spans.find((s) => s.name === "suiming.turn agent");
		assert.ok(turn);
		assert.equal(turn.attributes["suiming.turn.id"], outcome.session.turnId);
		for (const span of spans) {
			assert.equal(span.attributes["langfuse.session.id"], outcome.sessionId, span.name);
			assert.equal(span.attributes["suiming.turn.id"], outcome.session.turnId, span.name);
			assert.equal(span.spanContext().traceId, turn.spanContext().traceId, span.name);
		}
		assert.equal(spans.filter((s) => s.name === "suiming.model.call").length, f.provider.state.callCount);
		const conversations = new Set(
			spans.filter((s) => s.name === "pi.durable.submit").map((s) => s.attributes["conversation.id"]),
		);
		assert.equal(conversations.size, 2, "根对话和审稿子对话在同一条 trace 上");
		for (const name of ["suiming.checker.commit", "suiming.model.call", "pi.durable.phase"])
			assert.ok(
				spans.some((s) => s.name === name),
				name,
			);
	} finally {
		await f.close();
		await telemetry.shutdown();
	}
});

test("独立审稿模型失败后交回可续做的任务编号：下一轮沿用模型与已读进度，只产生一份审稿和一个新版本", async () => {
	const f = await fixture();
	try {
		const models = createModels();
		models.setProvider(f.provider.provider);
		models.setProvider(f.alternate.provider);
		const harness = new LocalSessionController({
			project: f.project,
			models: new ModelGateway(models, {
				profiles: {
					main: { provider: f.provider.provider.id, model: f.provider.getModel().id },
					reviewer: { provider: f.alternate.provider.id, model: f.alternate.getModel().id },
				},
			}),
		});
		let rejection = "";
		f.provider.setResponses([
			call("review", { layer: "design" }),
			async (context) => {
				rejection = JSON.stringify(context.messages.at(-1));
				return reply("审稿模型暂时失败，进度已保存。");
			},
		]);
		f.alternate.setResponses([
			call("read", { path: "world/characters/黄盖.md" }),
			{ ...reply(""), stopReason: "error", errorMessage: "synthetic reviewer rejected request" },
		]);
		const failed = await send(harness, "独立审稿");
		assert.equal(failed.failure, undefined, "独立模型故障不掀掉根对话");
		const task = (await f.project.loadExecutionEntities()).tasks[0];
		assert.ok(task);
		assert.equal(task.status, "failed");
		assert.equal(task.failure?.code, "model_call_failed");
		assert.match(rejection, /model_call_failed/u);
		assert.match(rejection, /synthetic reviewer rejected request/u);
		assert.ok(rejection.includes(task.id), "父模型必须拿到真实任务编号，才能续做而非重建审稿");
		assert.match(rejection, /resume_task/u);
		f.provider.setResponses([
			call("resume_task", { taskId: task.id }),
			call("commit", { summary: "保存恢复后的独立审稿" }),
			reply("审稿完成并提交。"),
		]);
		f.alternate.setResponses([
			async (context) => {
				assert.ok(
					context.messages.some((message) => message.role === "toolResult" && message.toolName === "read"),
					"已完成的读取仍在原子任务进度中",
				);
				return call("submit_review", {
					verdict: "pass",
					summary: "设计一致。",
					findings: [],
					uncovered: [],
					uncertainties: [],
				});
			},
		]);
		const resumed = await send(harness, "继续", failed.sessionId);
		assert.equal(resumed.failure, undefined);
		const tasks = (await f.project.loadExecutionEntities()).tasks;
		assert.equal(tasks.length, 1);
		assert.equal(tasks[0]?.id, task.id);
		assert.equal(tasks[0]?.status, "completed");
		assert.equal(tasks[0]?.model?.provider, f.alternate.provider.id);
		assert.equal((await readdir(join(f.root, "review"))).length, 1);
		assert.equal((await f.project.history()).length, 2);
		await assertAgUiConformance(f.project);
	} finally {
		await f.close();
	}
});

test("默认只采用本对话写过的内容，跨轮仍记得，进入提交锁前作者新增的文件仍是草稿", async () => {
	const f = await fixture();
	try {
		const original = f.project.commitCheckout.bind(f.project);
		f.project.commitCheckout = async (...args) => {
			await writeFile(join(f.root, "intent/作者的草稿.md"), "保留这段话。");
			return original(...args);
		};
		f.provider.setResponses([
			call("write", { path: "intent/新方向.md", content: "提前相认。" }),
			reply("草稿已留。"),
		]);
		const { sessionId: id } = await f.say("先试试");
		f.provider.setResponses([
			call("commit", {}),
			(context) => {
				const message = context.messages.at(-1);
				const item = Array.isArray(message?.content) ? message.content[0] : undefined;
				assert.ok(item?.type === "text");
				const data = JSON.parse(item.text);
				assert.deepEqual(data.committed, ["intent/新方向.md"]);
				assert.deepEqual(data.remaining, ["intent/作者的草稿.md"]);
				return reply("只采用了新方向");
			},
		]);
		const turn = await f.say("采用这项修改", id);
		assert.equal(turn.failure, undefined);
		assert.deepEqual(
			(await f.project.status()).entries.map((e) => e.after?.path),
			["intent/作者的草稿.md"],
		);
		assert.equal((await f.project.history()).length, 2);
	} finally {
		await f.close();
	}
});

test("Agent 写入后作者又改同一文件，默认提交不能带入后来的改动", async () => {
	const f = await fixture();
	try {
		const path = "intent/新方向.md";
		f.provider.setResponses([
			call("write", { path, content: "提前相认。" }),
			async () => {
				await writeFile(join(f.root, path), "作者决定仍旧晚些相认。");
				return call("commit", { summary: "提前相认" });
			},
			(context) => {
				assert.match(JSON.stringify(context.messages.at(-1)), /重新读取/u);
				return reply("保留了你的改动。");
			},
		]);
		const outcome = await f.say("调整时点");
		assert.equal(outcome.failure, undefined);
		assert.equal((await f.project.history()).length, 1);
		assert.equal(await readFile(join(f.root, path), "utf8"), "作者决定仍旧晚些相认。");
		f.provider.setResponses([
			call("read", { path }),
			call("commit", {}),
			(context) => {
				assert.match(lastToolText(context), /重新读取/u, "读取不会自动扩大采用范围");
				return call("commit", { paths: [path] });
			},
			(context) => {
				assert.deepEqual(JSON.parse(lastToolText(context)).committed, [path]);
				return reply("现在采用你的新决定。");
			},
		]);
		const confirmed = await f.say("已改好，读后把这一份也一起采用", outcome.sessionId);
		assert.equal(confirmed.failure, undefined);
		assert.equal((await f.project.history()).length, 2);
	} finally {
		await f.close();
	}
});

test("被打断的 Reviewer 不能带着旧稿记忆接审新稿，重新委派才使用新稿", async () => {
	const f = await fixture();
	try {
		f.provider.setResponses([
			call("review", { layer: "design" }),
			call("read", { path: "world/characters/黄盖.md" }),
			{ ...reply(""), stopReason: "error", errorMessage: "synthetic reviewer rejected request" },
			reply("暂停"),
		]);
		const { sessionId: session } = await f.say("审设计");
		const task = (await f.project.loadExecutionEntities()).tasks[0];
		assert.ok(task?.id);
		assert.equal(task.status, "failed");
		await writeFile(join(f.root, "intent/新方向.md"), "提前相认。");
		f.provider.setResponses([
			call("resume_task", { taskId: task.id }),
			(context) => {
				assert.match(JSON.stringify(context.messages.at(-1)), /重新审稿/u);
				return reply("需要新审。");
			},
		]);
		const outcome = await f.say("继续", session);
		assert.equal(outcome.failure, undefined);
		assert.equal(
			(await f.project.status()).entries.some((entry) => entry.after?.path.startsWith("review/")),
			false,
		);
	} finally {
		await f.close();
	}
});
