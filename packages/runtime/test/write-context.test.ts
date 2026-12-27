import assert from "node:assert/strict";
import test from "node:test";
import { compileWriteContext } from "../src/agent/index.js";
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
