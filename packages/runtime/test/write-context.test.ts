import assert from "node:assert/strict";
import test from "node:test";
import { compileWriteContext } from "../src/agent/index.js";
import { estimate } from "../src/agent/write-evidence.js";
import { artifactIdentityKey, candidateFromOpenStoryFiles, designClosurePaths } from "../src/index.js";
import { sampleWorkFiles, sampleWorkText } from "./sample-work.js";

/** 样例作品里有 world/core（全书公理，不要求 Beat 引用）与只出现在 beat-0001 硬状态变化里的阚泽。 */
function workWithCoreAndStateOnlyCharacter() {
	return candidateFromOpenStoryFiles(sampleWorkFiles(), "write-context-test");
}

function file(path: string, body: string) {
	return {
		path,
		mediaType: path.endsWith("yaml") ? "application/yaml" : "text/markdown",
		bytes: new TextEncoder().encode(body),
	};
}
test("旧稿可以直接指定选段。适用决定不争名额，接缝连续，远处取材只选原文、能反查位置", async () => {
	const earlier = `${"雨簟。".repeat(650)}一进巷子他把那张旧借条抵在窗下。`;
	const current = "进门。🍂阿婆说：进来吧。门开着。";
	const candidate = candidateFromOpenStoryFiles(
		[
			file(
				"text/index.yaml",
				"chapters:\n  - id: chapter-a\n  - id: chapter-b\n  - id: chapter-c\n  - id: chapter-d",
			),
			file("text/chapter-a.md", earlier),
			file("text/chapter-b.md", `${"她还在等。".repeat(800)}天亮时，门响了。`),
			file("text/chapter-c.md", current),
			file("text/chapter-d.md", "他走了。"),
			file("intent/口吻.md", "---\ntarget: {after_text_id: chapter-b}\napplies_to: text\n---\n本章不用敬语。"),
			file("intent/别处.md", "---\ntarget: {text_ids: [chapter-d]}\n---\n独属下章。"),
		],
		"old",
	);
	const context = await compileWriteContext(
		candidate,
		{ textId: "chapter-c" },
		{ selection: { start: 4, end: 12 }, query: "旧借条" },
	);
	assert.equal(context.targetPath, "text/chapter-c.md");
	assert.match(context.text, /本章不用敬语/u);
	assert.doesNotMatch(context.text, /独属下章|雨簟。.{600}|她还在等。.{1800}/u);
	assert.match(context.text, /门响了/u);
	assert.ok(context.text.includes(Array.from(current).slice(4, 12).join("")));
	assert.match(context.text, /门开着/u);
	assert.match(context.text, /旧借条抵在窗下/u);
	// 自动取词有长度预算，作者自己提出的问题不能丢掉最后一句。
	const detail = await compileWriteContext(
		candidate,
		{ textId: "chapter-c" },
		{ query: `${"再看一遍窗外的情形。".repeat(30)}当年是谁把旧借条抵在窗下？` },
	);
	assert.ok(detail.priorTexts.some((item) => item.excerpt.includes("旧借条抵在窗下")));
	const hit = context.priorTexts.find((item) => item.identity.localId === "chapter-a");
	assert.ok(hit);
	assert.equal(hit.excerpt, Array.from(earlier).slice(hit.excerptRange.start, hit.excerptRange.end).join(""));
	await assert.rejects(
		compileWriteContext(candidate, { textId: "chapter-c" }, { selection: { start: 0, end: 90 } }),
		/选段/u,
	);
});

test("没有大纲时自动回查只用接缝原文，不能把标题提示、路径或选段后的字拿去搜", async () => {
	const candidate = candidateFromOpenStoryFiles(
		[
			file("text/index.yaml", "chapters:\n  - id: chapter-a\n  - id: chapter-b"),
			file("text/chapter-a.md", `${"远处过船。".repeat(500)}小船入港。`),
			file("text/chapter-b.md", "开门。后文藏着什么？"),
		],
		"old",
	);
	const seen: string[] = [];
	const pool: string[] = [];
	const context = await compileWriteContext(
		candidate,
		{ textId: "chapter-b" },
		{
			mode: "hybrid",
			rerank: true,
			reranker: {
				async score(question, texts) {
					pool.push(question, ...texts);
					return texts.map((_, i) => i);
				},
			},
			selection: { start: 3, end: 3 },
			embedding: {
				async encode(texts, kind) {
					if (kind === "query") seen.push(...texts);
					return texts.map(() => Float32Array.of(1));
				},
			},
		},
	);
	assert.match(context.text, /已用本地精排/u);
	assert.equal(pool[0], seen[0]);
	assert.ok(pool.length >= 3);
	assert.doesNotMatch(pool.join(""), /后文藏|chapter-/u);
	assert.equal(seen.length, 1);
	assert.match(seen[0] ?? "", /小船入港。[\s]*开门。$/u);
	assert.doesNotMatch(seen[0] ?? "", /chapter|###|选段|后文/u);
});

test("一章多事、跨章一事按正文取依据，前提与进入状态必须到场，缺页不能假装相接", async () => {
	const files = [
		...sampleWorkFiles(),
		file(
			"text/index.yaml",
			"chapters:\n  - id: chapter-a\n    beat_ids: [beat-0001]\n  - id: chapter-b\n    beat_ids: [beat-0001, beat-0002]",
		),
	];
	const candidate = candidateFromOpenStoryFiles(files, "multi");
	await assert.rejects(compileWriteContext(candidate, "beat-0001"), /chapter-a.*chapter-b/u);
	const context = await compileWriteContext(candidate, { textId: "chapter-b" });
	assert.match(context.text, /当众顶撞/u);
	assert.match(context.text, /青龙牙旗/u);
	assert.match(context.text, /chapter-a 尚无正文/u);
	assert.equal(context.text.match(/计谋要让读者看见代价/gu)?.length, 1);
	assert.equal(context.text.match(/### world core/gu)?.length, 1);
	assert.match(context.text, /火船\.consumed = true/u);
});

test("Write Context 带上 world/core 与只出现在本节硬状态变化里的人物", async () => {
	const candidate = workWithCoreAndStateOnlyCharacter();
	const context = await compileWriteContext(candidate, "beat-0001");
	assert.match(context.text, /### world core（world\/core\.md，全书公理）\n# 赤壁之战的天下/u);
	assert.match(context.text, /### character 阚泽（world\/characters\/阚泽\.md，仅为核对本节硬状态引入）/u);
	// refs 里写了的人物排在前面，只在 changes 里出现的跟在后面。
	assert.ok(context.text.indexOf("### character 黄盖") < context.text.indexOf("### character 阚泽"));
	// 第二节不碰阚泽，不带他的人物档（硬状态里照样有他在第一节之后的位置）；world/core 每一节都带。
	const second = await compileWriteContext(candidate, "beat-0002");
	assert.doesNotMatch(second.text, /### character 阚泽/u);
	assert.match(second.text, /### world core/u);
});

test("Writer 读到的 Design 就是正文时效比较的 Design 闭包，一个文件不多不少", async () => {
	// 两边不一致的后果：写的时候没读过的文件改了，正文却被标成「设计已变」；读过的改了却不标。
	const candidate = workWithCoreAndStateOnlyCharacter();
	const pathOf = new Map(candidate.artifacts.map((artifact) => [artifactIdentityKey(artifact.identity), artifact]));
	for (const beatId of ["beat-0001", "beat-0002"]) {
		const read = (await compileWriteContext(candidate, beatId)).artifacts
			.filter((identity) => !["story-text", "style-evidence"].includes(identity.kind))
			.map((identity) => pathOf.get(artifactIdentityKey(identity))?.path)
			.sort();
		const closure = designClosurePaths(candidate, beatId).filter((path) => path !== "outline/story/index.yaml");
		assert.deepEqual(read, closure, beatId);
	}
});

test("Write Context 标出本节 Design 与前文各节正文、Design 的字数：写手照前文的比例定篇幅，不照上一节的长度", async () => {
	// 2026-10-18 斗破留出：只有第一节接原作前文，篇幅是原作的 1.03–1.30 倍；之后接 Agent 自己写长了的上一节，开新章的节
	// 也到 1.7–1.8 倍。写手看得到上一节多长，看不到那一节本来要写多少事（Write Context 不装别的节的 Design）。
	const previousText = "## 第一章 苦肉计\n\n黄盖出列。\n\n周瑜拍案：“打！”";
	const files = [
		...sampleWorkFiles(),
		{
			path: "text/beat-0001.md",
			mediaType: "text/markdown; charset=utf-8",
			bytes: new TextEncoder().encode(previousText),
		},
	];
	const candidate = candidateFromOpenStoryFiles(files, "write-context-length");
	const chars = (text: string) => [...text.replace(/\s/gu, "")].length;
	const designBody = (path: string) => sampleWorkText(path).replace(/^---\n[\s\S]*?\n---\n/u, "");
	const context = await compileWriteContext(candidate, "beat-0002");
	assert.match(
		context.text,
		new RegExp(`（顺序 2 / 2，[^）]*；Design ${chars(designBody("outline/story/vol-0001/beat-0002.md"))} 字）`, "u"),
	);
	assert.match(
		context.text,
		new RegExp(
			`### previous text/beat-0001\\.md（直接续写表面；正文 ${chars("黄盖出列。周瑜拍案：“打！”")} 字，这一节的 Design ${chars(designBody("outline/story/vol-0001/beat-0001.md"))} 字）`,
			"u",
		),
		"字数不算章题，与对照原作时的口径一样",
	);
});

test("写作在同一预算内先给不同问题留原文，出示可核对的原句和补读缺口", async () => {
	const names = ["甲", "乙", "丙", "丁", "戊"];
	const prose = [
		"我已把钥匙交给掌柜。",
		"他把收据撕成了碎片。",
		"桥上有人等渡船。",
		"接缝落在这里。",
		"房门仍上着锁。",
	];
	const candidate = candidateFromOpenStoryFiles(
		[
			file("text/index.yaml", `chapters:\n${names.map((_, i) => `  - id: chapter-${i}`).join("\n")}`),
			...prose.map((line, i) =>
				file(`text/chapter-${i}.md`, i === 3 ? line.repeat(500) : "天黑。".repeat(40) + line + "下雨。".repeat(34)),
			),
		],
		"evidence",
	);
	const options = { query: "钥匙", questions: ["收据"], priorTokenBudget: 340 };
	const get = (size: number) =>
		compileWriteContext(candidate, { textId: "chapter-4" }, { ...options, priorTokenBudget: size });
	const normal = await get(340);
	assert(normal.priorTokens <= 340);
	for (const word of ["钥匙", "收据"]) assert(normal.priorTexts.some((h) => h.excerpt.includes(word)));
	for (const hit of normal.priorTexts) {
		assert(hit.range && hit.excerptRange.start <= hit.range.start && hit.excerptRange.end >= hit.range.end);
		const raw = candidate.artifacts.find((a) => a.path === hit.path);
		assert(raw);
		assert.equal(
			hit.excerpt,
			Array.from(new TextDecoder().decode(raw.bytes)).slice(hit.excerptRange.start, hit.excerptRange.end).join(""),
		);
		assert(normal.text.includes(hit.excerpt));
	}
	const tiny = await get(20);
	assert.equal(tiny.priorTexts.length, 0);
	assert.equal(tiny.priorTokens, 0);
	assert.match(tiny.text, /补读/u);
	assert.match(tiny.text, /收据/u);
	assert.equal(
		tiny.text.split("## immediate_story_text_input")[1],
		normal.text.split("## immediate_story_text_input")[1],
	);
	await assert.rejects(get(-1), /预算/u);
	const window = Math.ceil((estimate(`${tiny.systemPrompt}\n\n${tiny.text}`) + 160) / 0.6);
	const narrow = await compileWriteContext(candidate, { textId: "chapter-4" }, { ...options, contextWindow: window });
	assert(estimate(`${narrow.systemPrompt}\n\n${narrow.text}`) <= Math.floor(window * 0.6));
	await assert.rejects(
		compileWriteContext(
			candidate,
			{ textId: "chapter-4" },
			{ ...options, questions: ["收据".repeat(1000)], contextWindow: window },
		),
		{ code: "write_context_too_large" },
	);
});

test("同一预算先留完整现场，靠后的候选用相邻细节定位，不让首个同字挤掉原话", async () => {
	const target =
		"夜已深。🍂" + "风吹动窗棂。".repeat(39) + "他连靴也来不及穿，赤脚奔至门口相迎。" + "众人惊愕。".repeat(6);
	const chapters = [
		...Array.from({ length: 12 }, (_, i) => `夜里谁穿鞋去迎客，第${i}回书里写过。${"檐下雨声急。".repeat(44)}`),
		target,
		...Array.from({ length: 24 }, (_, i) => `日头正午。第${i}艘船离岸。`),
		"岸边起雾。".repeat(600),
		"新章。",
	];
	const id = (i: number) => `chapter-${String(i).padStart(2, "0")}`;
	const book = candidateFromOpenStoryFiles(
		[
			file("text/index.yaml", `chapters:\n${chapters.map((_, i) => `  - id: ${id(i)}`).join("\n")}`),
			...chapters.map((text, i) => file(`text/${id(i)}.md`, text)),
		],
		"late-clue",
	);
	const result = await compileWriteContext(
		book,
		{ textId: id(chapters.length - 1) },
		{
			query: "夜里谁顾不上穿鞋就从家中跑到门外迎客？",
			priorTokenBudget: 2400,
		},
	);
	assert(result.priorTokens <= 2400);
	assert.equal(result.priorTexts[0]?.excerpt, chapters[0]);
	const late = result.priorTexts.find((h) => h.identity.localId === id(12));
	assert(late?.range);
	assert.match(late.excerpt, /赤脚奔至门口相迎/u);
	assert(late.excerpt.length < target.length);
	const { start, end } = late.excerptRange;
	assert.equal(late.excerpt, Array.from(target).slice(start, end).join(""));
	assert(late.range.start >= start && late.range.end <= end);
	assert(late.matchedTerms.length && late.matchedTerms.every((t) => late.excerpt.includes(t)));
	assert(result.text.includes(late.excerpt));
});

test("作者用情节导航到异名章节，不把设计文案当成原话或带入检索正文", async () => {
	const candidate = candidateFromOpenStoryFiles(
		[
			...sampleWorkFiles(),
			file(
				"text/index.yaml",
				"chapters:\n  - id: chapter-river\n    beat_ids: [beat-0001]\n  - id: chapter-bridge\n  - id: chapter-last\n",
			),
			file("text/chapter-river.md", "老将默默解开上衣。木杖落下，血一点点浸透了衣背。"),
			file("text/chapter-bridge.md", "四野静悄悄。".repeat(440)),
			file("text/chapter-last.md", "等来了东风。"),
		],
		"navigation",
	);
	const query = "黄盖为什么当众顶撞周瑜";
	const { priorTexts } = await compileWriteContext(candidate, { textId: "chapter-last" }, { query });
	const h = priorTexts.find((hit) => hit.identity.localId === "chapter-river");
	assert(h);
	assert(h.channels.includes("navigation"));
	assert.match(h.excerpt, /木杖落下/u);
	assert.doesNotMatch(h.excerpt, /黄盖|当众顶撞/u);
});

test("同一基线反复取材时，重排目录、修改设计和只改原文都立即生效", async () => {
	const build = (order: string[], word: string, decision: string) =>
		candidateFromOpenStoryFiles(
			[
				file("text/index.yaml", `chapters:\n${order.map((id) => `  - id: chapter-${id}`).join("\n")}`),
				file("text/chapter-a.md", `昨天${word}。`),
				file("text/chapter-b.md", "今天水落了。"),
				file("text/chapter-c.md", "明天风起。"),
				file("intent/取材.md", `---\ntarget: {text_ids: [chapter-b]}\napplies_to: text\n---\n${decision}`),
			],
			"same",
		);
	const order = ["a", "b", "c"];
	const candidate = build(order, "风高", "保留钟声");
	const get = async () => (await compileWriteContext(candidate, { textId: "chapter-b" })).text;
	assert.match(await get(), /保留钟声.*昨天风高/su);
	candidate.artifacts = build(order, "雨急", "保留钟声").artifacts;
	assert.match(await get(), /昨天雨急/u);
	candidate.artifacts = build(order, "雨急", "改成蝉声").artifacts;
	assert.match(await get(), /改成蝉声/u);
	candidate.artifacts = build(["c", "b", "a"], "雨急", "改成蝉声").artifacts;
	const prior = (await get()).split("## immediate_story_text_input")[1] ?? "";
	assert.match(prior, /明天风起/u);
	assert.doesNotMatch(prior, /昨天雨急/u);
});

test("等待语义召回时原文被就地修改，写手不能拿到旧稿本的证据", async () => {
	const candidate = candidateFromOpenStoryFiles(
		[
			file("text/index.yaml", "chapters:\n  - id: chapter-a\n  - id: chapter-b\n"),
			file("text/chapter-a.md", "铜铃落地。".repeat(410)),
			file("text/chapter-b.md", "墙脚响了。"),
		],
		"unstable",
	);
	const bytes = candidate.artifacts.find((a) => a.path === "text/chapter-a.md")?.bytes;
	assert(bytes);
	await assert.rejects(
		compileWriteContext(
			candidate,
			{ textId: "chapter-b" },
			{
				query: "铜铃",
				mode: "hybrid",
				embedding: {
					async encode(texts) {
						bytes.set(new TextEncoder().encode("风铃"));
						return texts.map(() => Float32Array.of(1));
					},
				},
				rescan: async () => candidate,
			},
		),
		{ code: "search_input_changed" },
	);
});

test("回应期待时连同动作后的确认一起读，完整短章不重复占用接缝", async () => {
	const before = `黄盖当众顶撞，周瑜下令杖责五十。\n\n${"潮声远去。".repeat(96)}\n\n夜里使者核过印信，取走降书。🍂\n\n${"灯影摇动。".repeat(350)}来人已进营。`;
	const candidate = candidateFromOpenStoryFiles([...sampleWorkFiles(), file("text/beat-0001.md", before)], "echo");
	const context = await compileWriteContext(candidate, "beat-0002", { priorTokenBudget: 1250 });
	const [lead] = context.priorTexts;
	assert(lead);
	assert.equal(lead.referenceRole, "resolve");
	assert.match(lead.excerpt, /杖责五十.*核过印信/su);
	assert.doesNotMatch(lead.excerpt, /来人已进营/u);
	assert.equal(context.text.match(/来人已进营/gu)?.length, 1);
	assert.equal(context.priorTexts.length, 1);
	assert(context.priorTokens <= 1250);
	const tail = context.passages.find(
		(p) => p.identity.localId === "beat-0001" && p.range.end === Array.from(before).length,
	);
	assert(tail);
	assert.equal(lead.excerptRange.end, tail.range.start);
	assert.equal(Array.from(before).slice(lead.excerptRange.start, lead.excerptRange.end).join(""), lead.excerpt);
	const narrow = await compileWriteContext(candidate, "beat-0002", { priorTokenBudget: 340 });
	assert(narrow.priorTokens <= 340);
	assert(narrow.priorTexts.some((h) => h.excerpt.includes("杖责五十")));
});

test("一章承担期待的建立与推进，只找回其中一处时明确提示另一处缺口", async () => {
	const index = "outline/story/index.yaml";
	const source = [
		...sampleWorkFiles().filter((f) => f.path !== index),
		file(index, sampleWorkText(index).replace("beat-0001, beat-0002", "beat-0001, beat-0003, beat-0002")),
		file("outline/story/vol-0001/beat-0003.md", "---\ncontracts:\n  advance: [诈降]\n---\n使者展示带漆印的封套。"),
		file(
			"text/index.yaml",
			"chapters:\n  - id: chapter-first\n    beat_ids: [beat-0001, beat-0003]\n  - id: chapter-bridge\n  - id: chapter-last\n    beat_ids: [beat-0002]",
		),
		file("text/chapter-bridge.md", "江水奔流。".repeat(400)),
	];
	const get = (later: string) =>
		compileWriteContext(
			candidateFromOpenStoryFiles(
				[...source, file("text/chapter-first.md", `黄盖当众顶撞，周瑜下令杖责五十。${later}`)],
				"shared",
			),
			"beat-0002",
			{ query: "青龙旗" },
		);
	const missing = await get("");
	assert(missing.priorTexts.some((h) => h.referenceRole === "resolve" && h.excerpt.includes("杖责五十")));
	assert.match(missing.text, /期待 诈降.*beat-0003.*补读.*chapter-first/u);
	assert.doesNotMatch(missing.text, /期待 诈降.*beat-0001.*补读/u);
	const both = await get("使者展示带漆印的封套。");
	assert.doesNotMatch(both.text, /期待 诈降.*补读/u);
});
