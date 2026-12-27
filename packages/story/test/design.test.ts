import assert from "node:assert/strict";
import test from "node:test";
import {
	bindDesignDocuments,
	buildReadingBasis,
	checkDesign,
	intentCoversBeat,
	intentTextIds,
	parseCharacterMarkdown,
	parseCreativeIntent,
	parseTextIndex,
	projectCharacterFamily,
	readingOrder,
	StoryParseError,
	verifyStoryText,
} from "../src/index.js";
import { twoBeatDesignDocuments } from "./fixture.js";

test("自然语言 Design 绑定为可检查的统一模型", () => {
	const design = bindDesignDocuments(twoBeatDesignDocuments());
	assert.equal(design.story.beats[1]?.refs.includes("beat:beat-0001"), true);
	assert.equal(design.stateProjection.initial[0]?.subject, "resource:火船");
	assert.equal(design.stateProjection.initial[0]?.value, "character:黄盖");
	assert.equal(design.contracts[0]?.id, "诈降");

	const full = checkDesign(design);
	assert.equal(full.passed, true);
	assert.equal(full.contracts.results[0]?.status, "resolved");
	assert.equal(
		full.state.finalState.some(
			(item) => item.subject === "resource:火船" && item.property === "consumed" && item.value === true,
		),
		true,
	);
});

test("未完待续允许开放期待；完整作品要求处理记录，从未建立的期待仍报错", () => {
	const docs = twoBeatDesignDocuments();
	const second = docs.beats[1];
	assert.ok(second);
	second.markdown = second.markdown.replace("contracts:\n  resolve: [诈降]\n", "");
	const finished = checkDesign(bindDesignDocuments(docs));
	assert.equal(finished.passed, false);
	assert.equal(finished.contracts.results[0]?.message, "作品声明完结，但没有回应记录");
	assert.match(finished.diagnostics[0]?.hint ?? "", /不要为了通过检查伪造回应/u);
	docs.storyIndex = { ...(docs.storyIndex as object), open_ended: true };
	const ongoing = checkDesign(bindDesignDocuments(docs));
	assert.equal(ongoing.passed, true);
	assert.deepEqual(ongoing.contracts.openContractIds, ["诈降"]);
	assert.deepEqual(ongoing.contracts.results, []);
	docs.contracts.push({ id: "空头", path: "outline/contracts/空头.md", markdown: "从未建立。" });
	const invalid = checkDesign(bindDesignDocuments(docs));
	assert.equal(invalid.passed, false);
	assert.equal(invalid.contracts.results[0]?.openedAt, null);
});

test("承诺失败、转化或有意义的否定可有回应记录，Checker 不裁定语义质量或正文中的节奏计划", () => {
	const docs = twoBeatDesignDocuments();
	const contract = docs.contracts[0];
	const second = docs.beats[1];
	assert.ok(contract && second);
	contract.markdown = "计划在首节结束前处理。黄盖承诺约定之夜纵火；失约的原因和后果也应得到回应。";
	second.markdown += "\n黄盖未能按约纵火，承认失败并承担代价。";
	const result = checkDesign(bindDesignDocuments(docs));
	assert.equal(result.passed, true);
	assert.equal(result.contracts.results[0]?.resolvedAt, "beat-0002");
	assert.match(result.contracts.results[0]?.message ?? "", /是否充分/u);
	docs.storyIndex = { ...(docs.storyIndex as object), open_ended: true };
	const ongoing = checkDesign(bindDesignDocuments(docs));
	assert.equal(ongoing.contracts.results[0]?.status, "resolved", "未完待续也保留已回应的结构结果");
	assert.deepEqual(ongoing.contracts.openContractIds, []);
});

test("Contract 不再接受结构化 deadline，避免旧期限被静默当成有效规则", () => {
	const docs = twoBeatDesignDocuments();
	const contract = docs.contracts[0];
	assert.ok(contract);
	contract.markdown = "---\ndeadline: beat-0001\n---\n三日之约。";
	assert.throws(() => bindDesignDocuments(docs), StoryParseError);
});

test("Checker 报告硬状态冲突的原始 StoryBeat 位置", () => {
	const documents = twoBeatDesignDocuments();
	const second = documents.beats[1];
	assert.ok(second);
	second.markdown = second.markdown.replace(
		"    火船.consumed: true\n",
		"    火船.consumed: true\n    火船.holder: 黄盖\n",
	);
	const result = checkDesign(bindDesignDocuments(documents));
	assert.equal(result.passed, false);
	assert.equal(result.state.failures[0]?.code, "conflicting_assignment");
	assert.equal(result.diagnostics?.[0]?.path, "outline/story/vol-0001/beat-0002.md");
	assert.equal(result.diagnostics?.[0]?.pointer, "/frontmatter/changes/world/火船.holder");
});

test("StoryBeat 依赖必须指向更早且真实存在的 Beat", () => {
	const documents = twoBeatDesignDocuments();
	const first = documents.beats[0];
	assert.ok(first);
	first.markdown = first.markdown.replace("  secret: [苦肉计]", "  secret: [苦肉计]\n  beat: [beat-0002]");
	assert.throws(
		() => bindDesignDocuments(documents),
		(error: unknown) => error instanceof StoryParseError && error.code === "story_dependency_not_prior",
	);
});

test("Character 只保存人物入口与最小家族正向边，反向关系由视图派生", () => {
	const father = parseCharacterMarkdown("以结束乱世为志，也逐渐把秩序等同于自己。", "曹操");
	const son = parseCharacterMarkdown(
		"---\nfamily:\n  - kind: parent\n    character: 曹操\n    role: 生父\n---\n敬爱父亲，却会在危局中作出自己的选择。",
		"曹昂",
	);
	const family = projectCharacterFamily([father, son], "曹操");
	assert.deepEqual(family.characterIds, ["曹操", "曹昂"]);
	assert.equal(family.links[0]?.subjectCharacterId, "曹昂");
	assert.equal(family.links[0]?.relatedCharacterId, "曹操");
});

test("Intent 的解释与必须原样保留的片段共存于一个 Markdown artifact", () => {
	const intent = parseCreativeIntent(
		"---\napplies_to: text\n---\n用反话表现人物表面推辞、实际享受。\n\n~~~exact\n哎呀，你们真是害苦了朕啊\n~~~",
		"公众记忆",
	);
	assert.equal(intent.appliesTo, "text");
	assert.deepEqual(intent.exactFragments, ["哎呀，你们真是害苦了朕啊"]);
});

test("intentCoversBeat：全书 Intent 覆盖每一节，区间 Intent 只覆盖首尾之间（含两端）", () => {
	const documents = twoBeatDesignDocuments();
	documents.intents.push(
		{ id: "全书", path: "intent/全书.md", markdown: "---\napplies_to: text\n---\n全书都适用。\n" },
		{
			id: "第二节",
			path: "intent/第二节.md",
			markdown:
				"---\napplies_to: text\ntarget: { from_beat_id: beat-0002, to_beat_id: beat-0002 }\n---\n只管第二节。\n",
		},
	);
	const design = bindDesignDocuments(documents);
	const ordinals = new Map(design.story.beats.map((beat) => [beat.id, beat.ordinal]));
	const covered = (intentId: string) =>
		design.story.beats
			.filter((beat) =>
				intentCoversBeat(design.intents.find((intent) => intent.id === intentId) as never, beat, ordinals),
			)
			.map((beat) => beat.id);
	assert.deepEqual(covered("全书"), ["beat-0001", "beat-0002"]);
	assert.deepEqual(covered("第二节"), ["beat-0002"]);
});

test("没有大纲也能约束指定章节或从一章之后延伸，范围随插入和重排分别变化", () => {
	const story = { beats: [], volumes: [] };
	const order = ["a", "b", "c"].map((id) => ({ id: `chapter-${id}`, beatIds: [] }));
	const rule = (target: string) =>
		parseCreativeIntent(
			`---\napplies_to: text\ntarget: { ${target} }\n---\n原话。\n\n~~~exact\n欠的两文呢？\n~~~`,
			"渡钱",
		);
	const selected = rule("text_ids: [chapter-a, chapter-c]");
	const tail = rule("after_text_id: chapter-b");
	assert.deepEqual(intentTextIds(selected, story, order), ["chapter-a", "chapter-c"]);
	assert.deepEqual(intentTextIds(tail, story, order), ["chapter-c"]);
	const inserted = [...order.slice(1), { id: "chapter-new", beatIds: [] }, ...order.slice(0, 1)];
	assert.deepEqual(intentTextIds(selected, story, inserted), ["chapter-c", "chapter-a"]);
	assert.deepEqual(intentTextIds(tail, story, inserted), ["chapter-c", "chapter-new", "chapter-a"]);
	assert.throws(() => intentTextIds(tail, story, order.slice(2)), /chapter-b/u);
	assert.throws(() => intentTextIds(selected, story, order.slice(1)), /chapter-a/u);
	const files = order.map(({ id }) => ({ textId: id, text: id === "chapter-b" ? "欠的两文呢？" : "船。" }));
	assert.equal(verifyStoryText(story, [selected], files, undefined, order).passed, false);
	assert.equal(verifyStoryText(story, [tail], files.slice(0, 2), undefined, order.slice(0, 2)).passed, true);
	assert.equal(
		verifyStoryText(
			story,
			[selected],
			[{ textId: "chapter-a", text: "欠的" }, ...files.slice(1, 2), { textId: "chapter-c", text: "两文呢？" }],
			undefined,
			order,
		).passed,
		false,
	);
});

test("必要的时点依赖只声明属性，绑定身份后不复制当前值", () => {
	const docs = twoBeatDesignDocuments();
	const beat = docs.beats[1];
	assert.ok(beat);
	beat.markdown = beat.markdown.replace("changes:", "uses_state: [火船.holder]\nchanges:");
	assert.deepEqual(bindDesignDocuments(docs).story.beats[1]?.usesState, [
		{ scope: "world", subject: "resource:火船", property: "holder" },
	]);
	beat.markdown = beat.markdown.replace("uses_state: [火船.holder]", "uses_state: [假船.holder]");
	assert.throws(() => bindDesignDocuments(docs), StoryParseError);
});

test("插叙与重排只改变读者披露，人物知情与世界持有者仍按事件，跨章到最后一章才算披露", () => {
	const docs = twoBeatDesignDocuments();
	const first = docs.beats.at(0);
	const second = docs.beats.at(1);
	assert.ok(first && second);
	first.markdown = first.markdown.replace(
		"changes:",
		"uses_state: [{scope: reader, path: 苦肉计.revealed}]\nchanges:\n  character:\n    黄盖:\n      苦肉计.revealed: true",
	);
	second.markdown = second.markdown.replace(
		"changes:",
		"uses_state: [{scope: 'character:黄盖', path: 苦肉计.revealed}, 火船.holder]\nchanges:",
	);
	const book = bindDesignDocuments(docs);
	const past = { id: "chapter-past", beatIds: ["beat-0001"] };
	const future = { id: "chapter-now", beatIds: ["beat-0002"] };
	const more = { id: "chapter-end", beatIds: ["beat-0002"] };
	for (const order of [
		[past, future],
		[future, past],
		[future, past, more],
	]) {
		const projection = buildReadingBasis(book, order);
		assert.deepEqual(
			projection.inputs(future.id).map((item) => item.value),
			[true, "character:黄盖"],
		);
		assert.deepEqual(
			projection.inputs(past.id).map((item) => item.value),
			[order.at(-1) === past ? true : null],
		);
		assert.equal(
			[...projection.state("beat-0001", past.id, "before").values()].some((a) => a.scope === "character:黄盖"),
			false,
		);
	}
});

test("阅读顺序与情节顺序各自独立，一章可写多个变化，一个变化也可跨章", () => {
	const documents = twoBeatDesignDocuments();
	documents.intents.push({
		id: "原句",
		path: "intent/原句.md",
		markdown: "---\napplies_to: text\n---\n保留原话。\n\n~~~exact\n且听下回\n~~~",
	});
	const { story, intents } = bindDesignDocuments(documents);
	const index = parseTextIndex({
		chapters: [
			{ id: "chapter-2", title: "夜查", beat_ids: ["beat-0002", "beat-0001"] },
			{ id: "chapter-1", beat_ids: ["beat-0001"] },
			{ id: "chapter-end" },
		],
	});
	const order = readingOrder(story, index);
	assert.deepEqual(
		order.map((chapter) => chapter.id),
		["chapter-2", "chapter-1", "chapter-end"],
	);
	const files = [
		{ textId: "chapter-1", text: "还乡" },
		{ textId: "chapter-2", text: "夜查" },
		{ textId: "chapter-end", text: "且听下回" },
	];
	assert.equal(verifyStoryText(story, intents, files, undefined, order).passed, true);
	const missing = verifyStoryText(story, intents, files.slice(1), undefined, order);
	assert.deepEqual(
		missing.failures.map((item) => [item.textId, item.code]),
		[["chapter-1", "missing_text"]],
	);
	assert.throws(() => parseTextIndex({ chapters: [{ id: "chapter-x" }, { id: "chapter-x" }] }), /chapter-x/u);
	assert.throws(
		() => readingOrder(story, parseTextIndex({ chapters: [{ id: "chapter-x", beat_ids: ["beat-no"] }] })),
		/beat-no/u,
	);
	assert.throws(() => parseTextIndex({ chapters: [{ id: "../secret" }] }));
});

test("单个 Beat 的正文检查：覆盖它的 exact Intent 在范围正文齐全时逐字核对，不齐时不报", () => {
	const documents = twoBeatDesignDocuments();
	documents.intents.push({
		id: "保留原句",
		path: "intent/保留原句.md",
		markdown: "---\napplies_to: text\n---\n结尾必须保留确认过的短句。\n\n~~~exact\n此事到此为止\n~~~",
	});
	const design = bindDesignDocuments(documents);
	// 全书范围的正文还不齐：只查这一节自己的文件，逐字要求等写齐了再核对。
	const partial = verifyStoryText(
		design.story,
		design.intents,
		[{ textId: "beat-0001", text: "黄盖读完火船。" }],
		"beat-0001",
	);
	assert.equal(partial.passed, true);
	const missing = verifyStoryText(
		design.story,
		design.intents,
		[
			{ textId: "beat-0001", text: "黄盖读完火船。" },
			{ textId: "beat-0002", text: "他烧掉火船，转身离开。" },
		],
		"beat-0002",
	);
	assert.deepEqual(
		missing.failures.map((failure) => [failure.textId, failure.code]),
		[["beat-0002", "exact_intent_missing"]],
	);
	const complete = verifyStoryText(
		design.story,
		design.intents,
		[
			{ textId: "beat-0001", text: "黄盖读完火船。" },
			{ textId: "beat-0002", text: "他烧掉火船：此事到此为止。" },
		],
		"beat-0002",
	);
	assert.equal(complete.passed, true);
});

test("StoryText 完整性与 exact Intent 由纯验证器检查", () => {
	const documents = twoBeatDesignDocuments();
	documents.intents.push({
		id: "保留原句",
		path: "intent/保留原句.md",
		markdown: "---\napplies_to: text\n---\n结尾必须保留确认过的短句。\n\n~~~exact\n此事到此为止\n~~~",
	});
	const design = bindDesignDocuments(documents);
	const incomplete = verifyStoryText(design.story, design.intents, [{ textId: "beat-0001", text: "黄盖读完火船。" }]);
	assert.deepEqual(
		incomplete.failures.map((failure) => failure.code),
		["missing_text"],
	);

	const missingExact = verifyStoryText(design.story, design.intents, [
		{ textId: "beat-0001", text: "黄盖读完火船。" },
		{ textId: "beat-0002", text: "他烧掉火船，转身离开。" },
	]);
	assert.equal(missingExact.failures[0]?.code, "exact_intent_missing");

	const complete = verifyStoryText(design.story, design.intents, [
		{ textId: "beat-0001", text: "黄盖读完火船。" },
		{ textId: "beat-0002", text: "他烧掉火船：此事到此为止。" },
	]);
	assert.equal(complete.passed, true);
});
