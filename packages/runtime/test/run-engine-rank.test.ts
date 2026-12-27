import assert from "node:assert/strict";
import test from "node:test";
import { type Context, fauxToolCall } from "@earendil-works/pi-ai";
import type { EntryId } from "@earendil-works/pi-durable";
import { context } from "../src/durable/records.js";
import { AgentError, type LocalProjectService, runRankExperiment } from "../src/index.js";
import { withJournal } from "../src/local/durable-session.js";
import { fauxAssistantMessage } from "./faux-message.js";

async function resultEntry(project: LocalProjectService, id: string, entry: string | undefined) {
	assert.ok(entry);
	return withJournal(
		project.sessionFile(id),
		async ({ store }) => (await store.entry(Number(entry) as EntryId, context))?.entry,
	);
}
async function roundOrder(project: LocalProjectService, id: string, entry: string | undefined) {
	const message = (await resultEntry(project, id, entry))?.model?.find((m) => m.role === "toolResult");
	assert.ok(message?.details);
	return (message.details as { submission: { order: string[] } }).submission.order;
}

import { fauxGateway, type Responses, withSampleProject } from "./harness-fixtures.js";

function gateway(responses: Responses, judgeModel = "judge-model") {
	return fauxGateway("suiming-rank-faux", responses, {
		main: "agent-model",
		reviewer: "agent-model",
		writer: "writer-model",
		judge: judgeModel,
	});
}

const withProject = <T>(body: (project: LocalProjectService) => Promise<T>, extra: Record<string, string> = {}) =>
	withSampleProject(body, { projectId: "rank-1", extraFiles: extra });

/** 从 prompt 里读出本轮候选的盲标顺序，像评委一样只看到 甲 / 乙。 */
function userText(context: Context): string {
	return context.messages
		.filter((message) => message.role === "user")
		.map((message) => (typeof message.content === "string" ? message.content : JSON.stringify(message.content)))
		.join("\n");
}
function blindLabelsIn(context: Context): string[] {
	return [...userText(context).matchAll(/--- 候选(甲|乙|丙|丁) ---/gu)].map((match) => match[1] as string);
}

const candidates = [
	{ label: "flash", text: "军杖落到第三十下。黄盖咬住了衣角。他一声没吭。" },
	{ label: "pro", text: "赤壁的门吱呀一声。黄盖站在门口，没有马上进去；等他出来时，袖子里多了一封信。" },
];

test("盲读评委：默认按宪法口径；候选匿名打乱、每轮一个顺序、名次经校验后按原始 label 合并，结果保存在 Pi 的评比记录中", async () => {
	await withProject(async (project) => {
		const orders: string[][] = [];
		const goals: boolean[] = [];
		let system = "";
		// 评委第一轮把先出现的排第一，第二轮顺序反过来仍把先出现的排第一：两版平均名次相同，靠第一轮名次定序。
		const responses: Responses = [
			(context: Context) => {
				system = JSON.stringify(context.messages[0]);
				const labels = blindLabelsIn(context);
				orders.push(labels);
				goals.push(userText(context).includes("作者这次特别要比的：\n看谁更像人在现场"));
				return fauxAssistantMessage(
					fauxToolCall("submit_ranking", {
						ranking: labels.map((label, index) => ({
							candidate: `候选${label}`,
							rank: index + 1,
							reason: `第 ${index + 1} 名的理由`,
							flaws: index === 0 ? [] : ["旁白替人物作证"],
						})),
					}),
				);
			},
			(context: Context) => {
				const labels = blindLabelsIn(context);
				orders.push(labels);
				return fauxAssistantMessage(
					fauxToolCall("submit_ranking", {
						ranking: labels.map((label, index) => ({
							candidate: label,
							rank: index + 1,
							reason: `第二轮第 ${index + 1} 名`,
							flaws: [],
						})),
					}),
				);
			},
		];
		const result = await runRankExperiment(
			{ project, models: gateway(responses) },
			{
				storyBeatId: "beat-0001",
				candidates,
				goal: "看谁更像人在现场",
				// 默认 4 轮由 CLI 那条测试守；这里看两种顺序怎么排、怎么合并
				rounds: 2,
			},
		);
		assert.equal(result.rounds, 2);
		// 默认按本作宪法与写作准则评，结果标明口径（读者口径另有一条测试）。
		assert.equal(result.rubric, "constitution");
		assert.match(system, /旁白替人物作证/u);
		// 作者想比的点原样交给评委（原来只断言它存进了 session 记录的 input，那个字段没人读，已删）。
		assert.deepEqual(goals, [true]);
		assert.deepEqual(result.judge, {
			provider: "suiming-rank-faux",
			model: "judge-model",
			thinking: "default",
			sameModelAsWriter: false,
		});
		assert.equal(orders.length, 2);
		assert.deepEqual(orders[0], ["甲", "乙"], "评委每轮看到的盲标固定，变的是盲标背后的候选");
		assert.deepEqual(result.ranking.map((item) => item.label).sort(), ["flash", "pro"]);
		for (const item of result.ranking) {
			assert.deepEqual(item.ranks.length, 2);
			assert.equal(item.averageRank, 1.5, "两轮里各排过一次第一和第二");
		}
		assert.equal(result.ranking[0]?.ranks[0], 1, "平均名次相同时第一轮第一的在前");
		// 评委偏爱更长的一版是已知的长度偏差，正反换位压不住（docs/validation/2026-10-18-doupo-length）；每版标出字数，
		// 名次和长短放在一起看。口径与篇幅指标一样：去掉标题与空白。
		const chars = (text: string) => [...text.replace(/\s/gu, "")].length;
		for (const item of result.ranking)
			assert.equal(item.chars, chars(candidates.find((candidate) => candidate.label === item.label)?.text ?? ""));
		assert.ok(result.ranking.some((item) => item.flaws.includes("旁白替人物作证")));
		assert.equal(result.roundResultEntryIds.length, 2);

		const snapshot = await project.loadExecutionEntities();
		const session = snapshot.sessions.find((item) => item.id === result.session.id);
		assert.equal(session?.kind, "rank");
		assert.equal(session?.status, "idle");
		assert.deepEqual(session?.result?.kind, "entry");
		const rounds = snapshot.tasks.filter((task) => task.sessionId === result.session.id);
		assert.deepEqual(
			rounds.map((task) => [task.kind, task.status]),
			[
				["judge", "completed"],
				["judge", "completed"],
			],
		);
		assert.ok(rounds.every((task) => task.model?.modelProfileId === "judge"));
		const stored = (await resultEntry(project, session.id, session.result?.id))?.data as {
			ranking: { label: string }[];
			judge: { model: string };
		};
		assert.equal(stored.ranking.length, 2);
		assert.equal(stored.judge.model, "judge-model");
		// 每轮结果里记着本轮顺序：作者能对照评委看的是哪一版。
		const round = await roundOrder(project, session.id, result.roundResultEntryIds[0]);
		const second = await roundOrder(project, session.id, result.roundResultEntryIds[1]);
		assert.deepEqual([...round].sort(), ["flash", "pro"]);
		assert.deepEqual(second, [...round].reverse(), "第二轮是第一轮的反序");
	});
});

test("盲读评委：漏排、并列或未知盲标被工具拒绝并让评委重交；评委与 Writer 同模型时如实标出", async () => {
	await withProject(async (project) => {
		let attempts = 0;
		const responses: Responses = [
			(context: Context) => {
				attempts += 1;
				const labels = blindLabelsIn(context);
				return fauxAssistantMessage(
					fauxToolCall("submit_ranking", {
						ranking: [{ candidate: labels[0] as string, rank: 1, reason: "只排了一版", flaws: [] }],
					}),
				);
			},
			(context: Context) => {
				attempts += 1;
				const labels = blindLabelsIn(context);
				return fauxAssistantMessage(
					fauxToolCall("submit_ranking", {
						ranking: labels.map((label) => ({ candidate: label, rank: 1, reason: "并列", flaws: [] })),
					}),
				);
			},
			(context: Context) => {
				attempts += 1;
				const labels = blindLabelsIn(context);
				return fauxAssistantMessage(
					fauxToolCall("submit_ranking", {
						ranking: labels.map((label, index) => ({
							candidate: label,
							rank: index + 1,
							reason: "好了",
							flaws: [],
						})),
					}),
				);
			},
		];
		const result = await runRankExperiment(
			{ project, models: gateway(responses, "writer-model") },
			{
				storyBeatId: "beat-0001",
				candidates,
				rounds: 1,
			},
		);
		assert.equal(attempts, 3);
		assert.equal(result.rounds, 1);
		assert.equal(result.judge.sameModelAsWriter, true);
		assert.equal(result.ranking.length, 2);

		await assert.rejects(
			runRankExperiment(
				{ project, models: gateway([]) },
				{
					storyBeatId: "beat-0001",
					candidates: [candidates[0] as (typeof candidates)[number]],
				},
			),
			(error: unknown) => error instanceof AgentError && error.code === "invalid_goal",
		);
		await assert.rejects(
			runRankExperiment(
				{ project, models: gateway([]) },
				{
					storyBeatId: "beat-0099",
					candidates,
				},
			),
			{ code: "story_beat_not_found" },
		);
	});
});

test("盲读评委在名次条目里多写字段、漏掉必填字段：拒绝信息点明是哪一层、这一层认哪些字段，评委照着改对后完成", async () => {
	// AGENTS.md 测试纪律：真实 provider 暴露的 malformed output 要有等价回归。2026-10-17 斗破留出，deepseek-v4-pro
	// 几次把当时必填的整批总评 summary 写进 ranking 的条目里，三次调用都没改对，那一节评委没有结果。原来的报错是
	// TypeBox 原文「: must have required properties summary; /ranking/0/summary: schema is false; /ranking/0: must not
	// have additional properties」，既没说缺的在顶层，也没说多出的是哪个字段。summary 没人读，已经删掉；
	// 这里守的是拒绝信息：多出的字段点名、列出这一层认的字段，顶层写成 (top level)。
	await withProject(async (project) => {
		const feedback: string[] = [];
		const responses: Responses = [
			(context: Context) => {
				const labels = blindLabelsIn(context);
				return fauxAssistantMessage(
					fauxToolCall("submit_ranking", {
						ranking: labels.map((label, index) => ({
							candidate: label,
							rank: index + 1,
							reason: "理由",
							flaws: [],
							...(index === labels.length - 1 ? { summary: "总评写进了条目" } : {}),
						})),
					}),
				);
			},
			(context: Context) => {
				feedback.push(JSON.stringify(context.messages.at(-1)?.content));
				return fauxAssistantMessage(fauxToolCall("submit_ranking", { summary: "只交了总评" }));
			},
			(context: Context) => {
				feedback.push(JSON.stringify(context.messages.at(-1)?.content));
				const labels = blindLabelsIn(context);
				return fauxAssistantMessage(
					fauxToolCall("submit_ranking", {
						ranking: labels.map((label, index) => ({
							candidate: label,
							rank: index + 1,
							reason: "理由",
							flaws: [],
						})),
					}),
				);
			},
		];
		const result = await runRankExperiment(
			{ project, models: gateway(responses) },
			{
				storyBeatId: "beat-0001",
				candidates,
				rounds: 1,
			},
		);
		assert.equal(result.ranking.length, 2);
		const [nested, topLevel] = feedback;
		assert.match(
			nested ?? "",
			/invalid_tool_arguments: \/ranking\/1: unexpected property summary \(allowed here: candidate, rank, reason, flaws\)/u,
		);
		assert.doesNotMatch(nested ?? "", /schema is false/u, "additionalProperties 的子错误是噪声，不重复报");
		assert.match(topLevel ?? "", /\(top level\): must have required properties ranking/u);
		assert.match(topLevel ?? "", /\(top level\): unexpected property summary \(allowed here: ranking\)/u);
	});
});

test("读者口径的评委：不带宪法与写作准则、不看 Design，只拿紧挨着的前文，问哪一版更像这部书接着往下写", async () => {
	// 2026-10-03 斗破留出评测：默认评委与 Writer 用同一份 AI 味清单、还带宪法，对照原作时 36 轮 35 轮判 Agent 胜，
	// 扣原作的理由正是那些条目——等于用 Writer 的考纲给原作阅卷。作者定：另加不带本作准则的评委专门对照原作。
	const prior = "## 第1章\n\n“斗之力，三段！”望着测验魔石碑，少年面无表情。\n\n族人的嘲讽从台下传来。\n";
	await withProject(
		async (project) => {
			let system = "";
			let prompt = "";
			const responses: Responses = [
				(context: Context) => {
					system = JSON.stringify(context.messages[0]);
					prompt = userText(context);
					const labels = blindLabelsIn(context);
					return fauxAssistantMessage(
						fauxToolCall("submit_ranking", {
							ranking: labels.map((label, index) => ({
								candidate: label,
								rank: index + 1,
								reason: "口气接得上前文",
								flaws: [],
							})),
						}),
					);
				},
			];
			const result = await runRankExperiment(
				{ project, models: gateway(responses) },
				{
					storyBeatId: "beat-0002",
					candidates,
					rounds: 1,
					rubric: "reader",
				},
			);
			assert.equal(result.rubric, "reader");
			assert.match(prompt, /少年面无表情/u, "紧挨着的前文交给评委");
			assert.doesNotMatch(prompt, /本 Beat 的 Design/u, "不给 Design");
			assert.doesNotMatch(prompt, /intent_and_style/u, "不给意图与风格");
			assert.doesNotMatch(system, /旁白替人物作证/u, "不带 Writer 的写作准则");
			assert.doesNotMatch(system, /故事创作宪法|宪法/u, "不带宪法");
			assert.match(system, /没有样章时，前文自己的写法就是标准/u);
			// 样例作品的意图选了一份样章：作者认定的写法交给评委，文风以它为准（前文质量参差或没有前文时只能靠它）
			assert.match(prompt, /作者选定的样章/u);
			assert.match(prompt, /短句，少解释/u);
			const stored = (await resultEntry(project, result.session.id, result.session.result?.id))?.data as {
				rubric: string;
			};
			assert.equal(stored.rubric, "reader");
		},
		{ "text/beat-0001.md": prior },
	);
});
