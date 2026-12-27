import assert from "node:assert/strict";
import test from "node:test";
import { PassageIndex } from "../src/artifact/story-passages.js";
import { type ArtifactCandidate, candidateFromStoryFiles, searchStoryCandidate } from "../src/index.js";
import type { StoryEmbedder } from "../src/model/story-embedding.js";
import { retrievalThreadCount } from "../src/model/story-retrieval-model.js";

test("本地推理在处理器繁忙时减少线程，双核和单核始终只用一个线程", () => {
	assert.equal(retrievalThreadCount(8, 3), 6);
	assert.equal(retrievalThreadCount(8, 24), 2);
	assert.equal(retrievalThreadCount(4, 4), 2);
	assert.equal(retrievalThreadCount(4, 0), 3);
	for (const n of [1, 2]) for (const load of [0, 8]) assert.equal(retrievalThreadCount(n, load), 1);
});

const basis = { kind: "checkout" as const, projectRevisionId: "test" };
const utf8 = new TextEncoder();
function story(tail = "阿满就是儿子。", second = "他要上岸。") {
	return candidateFromStoryFiles(
		"test",
		(
			[
				["text/index.yaml", "chapters:\n  - id: chapter-a\n  - id: chapter-b\n  - id: chapter-c\n"],
				["text/chapter-a.md", "🍂她把他的手指一根根合在钱上。\n\n船离岸了。"],
				["text/chapter-b.md", second + tail],
				["text/chapter-c.md", tail],
				["world/characters/杜娘.md", `船娘知道他的身份。${tail}`],
				["source/旧本/material.txt", tail],
			] as const
		).map(([path, body]) => ({
			path,
			mediaType: path.endsWith(".yaml") ? "application/yaml" : "text/markdown",
			bytes: utf8.encode(body),
		})),
	);
}

const probe = (seen: string[]): StoryEmbedder => ({
	async encode(texts) {
		seen.push(...texts);
		return texts.map((t) => Float32Array.from(/免票|钱上/u.test(t) ? [1, 0] : [0, 1]));
	},
});
const ask = (c: ArtifactCandidate, embedding: StoryEmbedder) =>
	searchStoryCandidate(
		c,
		basis,
		{ query: "乘客免票", mode: "hybrid", through: { textId: "chapter-b", end: 5 } },
		{ embedding },
	);

test("句中别名要和其他线索相互印证，单独查别名和用本名回查仍可导航", async () => {
	const c = story("沈掌柜留下一封书信。", "平安夜的钟声传到码头。");
	const guide = { aliases: [["沈掌柜", "平安"]], chapters: new Map([["chapter-c", "沈掌柜留信"]]) };
	const find = async (query: string) =>
		(await searchStoryCandidate(c, basis, { query, kinds: ["story-text"] }, { guide })).hits.find(
			(h) => h.identity.localId === "chapter-c",
		);
	const night = await find("平安夜听到了什么钟声");
	assert(!night?.channels.includes("navigation"));
	assert(!night?.matchedTerms.includes("沈掌柜"));
	assert((await find("平安"))?.matchedTerms.includes("沈掌柜"));
	assert((await find("沈平安去了哪里"))?.matchedTerms.includes("沈掌柜"));
	assert((await find("平安写的书信在哪里"))?.matchedTerms.includes("沈掌柜"));
	assert(
		(await searchStoryCandidate(story("平安不见了。"), basis, { query: "沈掌柜出门带着谁" }, { guide })).hits.some(
			(h) => h.matchedTerms.includes("平安") && h.channels.includes("navigation"),
		),
	);
});

test("先限原文再编码。隐藏别名、后文与同章截止点外的字不能影响命中、分数或片段", async () => {
	const seen: string[] = [];
	const result = await ask(story(), probe(seen));
	assert.equal(result.hits[0]?.path, "text/chapter-a.md");
	assert.equal(result.semantic, "used");
	assert.ok(result.hits[0]?.channels.includes("semantic"));
	assert.deepEqual(result, await ask(story("免票的原因写在后面。"), probe(seen)));
	assert.ok(seen.includes("他要上岸。"));
	assert.doesNotMatch(seen.join(""), /阿满|儿子|身份|原因/u);
	assert.doesNotMatch(JSON.stringify(result), /阿满|儿子|身份|原因/u);
});

test("局部替换和删除立即遮住旧文。词面降级和逐字查找带可核对的码点", async () => {
	const c = story();
	const broken: StoryEmbedder = {
		async encode() {
			throw Error("no model");
		},
	};
	const search = (c: ArtifactCandidate) =>
		searchStoryCandidate(c, basis, { query: "手指", mode: "hybrid" }, { embedding: broken });
	const result = await search(c);
	assert.equal(result.semantic, "unavailable");
	const hit = result.hits[0];
	assert.ok(hit);
	assert.equal(hit.path, "text/chapter-a.md");
	assert.deepEqual(hit.range, { start: 5, end: 7 });
	assert.ok(hit.excerpt?.includes("手指"));
	const rest = { ...c, artifacts: c.artifacts.filter((f) => f.path !== hit.path) };
	assert.deepEqual((await search(rest)).hits, []);
	const exact = await searchStoryCandidate(
		c,
		basis,
		{ query: "阿满就是", mode: "literal", through: { textId: "chapter-b", end: 5 } },
		{ embedding: broken },
	);
	assert.equal(exact.hits.length, 0);
	assert.equal(exact.semantic, "off");
	await assert.rejects(
		searchStoryCandidate(c, basis, { query: "他", through: { textId: "chapter-x" } }),
		/chapter-x/u,
	);
	await assert.rejects(
		searchStoryCandidate(c, basis, { query: "他", through: { textId: "chapter-b", end: 99 } }),
		/范围/u,
	);
});

test("逐字定位区分重复句与大小写，含表情的原文跨块后仍能用码点回查", async () => {
	const phrase = "🍂 Ab[1]？ ";
	const line = `${"叶".repeat(317) + phrase} / ${phrase.toLowerCase()} / ${phrase}`;
	const result = await searchStoryCandidate(story("", line), basis, { query: phrase, mode: "literal" });
	assert.equal(result.hits.length, 2);
	for (const [i, hit] of result.hits.entries()) {
		assert.ok(hit.range);
		assert.equal(hit.range.start, i === 0 ? 317 : Array.from(line).length - Array.from(phrase).length);
		assert.equal(Array.from(line).slice(hit.range.start, hit.range.end).join(""), phrase);
		assert.equal(Array.from(line).slice(hit.excerptRange.start, hit.excerptRange.end).join(""), hit.excerpt);
	}
	assert.deepEqual((await searchStoryCandidate(story(), basis, { query: "chapter-b", mode: "literal" })).hits, []);
});

test("不允许跨稿本发回结果，取消不会误报语义不可用", async () => {
	const c = story();
	const controller = new AbortController();
	await assert.rejects(
		searchStoryCandidate(
			c,
			basis,
			{ query: "免票", mode: "hybrid" },
			{
				embedding: {
					async encode() {
						controller.abort();
						throw Error("stop");
					},
				},
				signal: controller.signal,
			},
		),
		{ name: "AbortError" },
	);
	await assert.rejects(
		searchStoryCandidate(
			c,
			basis,
			{ query: "免票", mode: "hybrid" },
			{ embedding: probe([]), rescan: async () => story("不同", "新的一句。") },
		),
		{ code: "search_input_changed" },
	);
});

function tickets() {
	return candidateFromStoryFiles(
		"test",
		Array.from({ length: 24 }, (_, i) => ({
			path: `text/chapter-${String(i + 1).padStart(2, "0")}.md`,
			mediaType: "text/markdown",
			bytes: utf8.encode(`那张船票编号为${i + 1}。`),
		})),
	);
}

test("精排只重排融合后的前二十条，返回条数不改变候选池或尾部。同分保持顺序", async () => {
	const c = tickets();
	const query = "船票的来历";
	const pools: string[][] = [];
	const reranker = {
		async score(q: string, texts: readonly string[]) {
			assert.equal(q, query);
			pools.push([...texts]);
			return texts.map((_, i) => (i > 17 ? 18 : i));
		},
	};
	const search = (limit: number, rerank = false) =>
		searchStoryCandidate(c, basis, { query, limit, rerank }, { reranker });
	const base = await search(24);
	assert.equal(base.rerank, "off");
	assert.equal(pools.length, 0);
	const all = await search(24, true);
	const one = await search(1, true);
	assert.equal(all.rerank, "used");
	assert.deepEqual(all.hits.slice(20), base.hits.slice(20));
	assert.deepEqual(one.hits, all.hits.slice(0, 1));
	assert.deepEqual(
		all.hits.slice(0, 2),
		base.hits.slice(18, 20).map((hit) => ({ ...hit, rerankScore: 18 })),
	);
	const first20 = base.hits.slice(0, 20).map((hit) => hit.excerpt);
	assert.deepEqual(pools, [first20, first20]);
});

test("精排只接触本次可见的候选原文，不能移动逐字定位、原句、标识和写作引用", async () => {
	const seen: string[][] = [];
	const reranker = {
		async score(_query: string, texts: readonly string[]) {
			seen.push([...texts]);
			return texts.map((_, i) => i);
		},
	};
	const embedding = {
		async encode(texts: readonly string[]) {
			return texts.map(() => Float32Array.of(1));
		},
	};
	const search = (tail: string) =>
		searchStoryCandidate(
			story(tail),
			basis,
			{ query: "谁付了船钱", mode: "hybrid", through: { textId: "chapter-b", end: 5 }, rerank: true },
			{ embedding, reranker },
		);
	const r = await search("阿满身份。");
	assert.equal(r.hits[0]?.excerpt, "他要上岸。");
	assert.equal(r.rerank, "used");
	assert.deepEqual(await search("另一件后来的事"), r);
	assert.equal(seen[0]?.length, 2);
	assert.doesNotMatch(seen.flat().join(""), /阿满|身份|后来|船娘/u);
	const exact = await searchStoryCandidate(
		tickets(),
		basis,
		{ query: "船票", rerank: true, mode: "literal" },
		{ reranker },
	);
	assert.equal(exact.rerank, "skipped");
	assert.equal(seen.length, 2);
	for (const query of ["chapter-05", "编号为5", "船票谁买的"]) {
		const options = {
			embedding,
			reranker,
			references: [{ textIds: ["chapter-03"], clue: "那张船票", role: "resolve" as const }],
		};
		const plain = await searchStoryCandidate(tickets(), basis, { query, mode: "hybrid" }, options);
		const ranked = await searchStoryCandidate(tickets(), basis, { query, mode: "hybrid", rerank: true }, options);
		assert.equal(ranked.rerank, "used");
		const pinned = query.startsWith("船票") ? 1 : 2;
		assert.deepEqual(plain.hits.slice(0, pinned), ranked.hits.slice(0, pinned));
		for (const hit of plain.hits.slice(0, pinned)) assert.ok(!seen.at(-1)?.includes(hit.excerpt));
	}
});

test("精排异常整批回退，不吞掉取消或期间发生的改稿", async () => {
	const c = tickets();
	const query = "船票的来历";
	const request = { query, rerank: true };
	const base = await searchStoryCandidate(c, basis, { query });
	for (const score of [
		async () => {
			throw Error("offline");
		},
		async () => [1],
		async () => Array(20).fill(Infinity),
	]) {
		const result = await searchStoryCandidate(c, basis, request, { reranker: { score } });
		assert.deepEqual(result, { ...base, rerank: "unavailable" });
	}
	const controller = new AbortController();
	await assert.rejects(
		searchStoryCandidate(c, basis, request, {
			signal: controller.signal,
			reranker: {
				async score() {
					controller.abort();
					throw Error("cancel");
				},
			},
		}),
		{ name: "AbortError" },
	);
	await assert.rejects(
		searchStoryCandidate(c, basis, request, {
			rescan: async () => story(),
			reranker: {
				async score() {
					return Array(20).fill(0);
				},
			},
		}),
		{ code: "search_input_changed" },
	);
});

test("同章多段都指向一件事时，固定候选池也能回读中间未复述问题的回答", async () => {
	const answer = "🍂他摊开手，两粒。";
	const voyage = ["谁在渡口交船钱？", "船钱可换成米吗？", answer, "船夫收了米，放船。", "船钱竟然这样便宜。"]
		.map((line) => line + "浪涌。".repeat(70))
		.join("\n");
	const book = candidateFromStoryFiles(
		"voyage",
		[voyage, ...Array.from({ length: 25 }, (_, i) => `第${i}班船开往南岸。`)].map((text, i) => ({
			path: `text/chapter-${i}.md`,
			mediaType: "text/markdown",
			bytes: utf8.encode(text),
		})),
	);
	const embedding: StoryEmbedder = {
		async encode(texts, kind) {
			return texts.map((t) =>
				Float32Array.of(1, kind === "query" ? 0 : t.includes("船钱") ? 0.1 : t.includes(answer) ? 2 : 1),
			);
		},
	};
	const search = (limit: number) =>
		searchStoryCandidate(book, basis, { query: "渡口的船钱交了多少米", mode: "hybrid", limit }, { embedding });
	const { hits } = await search(20);
	assert.equal(hits.length, 20);
	const reply = hits.find((h) => h.excerpt.includes(answer));
	assert(reply);
	assert.equal(reply.path, "text/chapter-0.md");
	assert.equal(Array.from(voyage).slice(reply.excerptRange.start, reply.excerptRange.end).join(""), reply.excerpt);
	assert.deepEqual((await search(5)).hits, hits.slice(0, 5));
	const all = (await search(50)).hits;
	assert.equal(all.length, 30);
	assert.equal(new Set(all.map((h) => `${h.path}/${h.excerptRange.start}`)).size, all.length);
});

test("同一章第三处独立证据也可回读，原句优先且码点位置不重叠", async () => {
	const body = ["柜底有墨，墨迹还在。", "墙上也有墨印。", "🍂他把墨瓶还给了徒弟。", "窗台底下还有一方砚。"]
		.map((t) => t + "落雨。".repeat(68))
		.join("\n");
	const result = await searchStoryCandidate(story("", body), basis, { query: "墨", through: { textId: "chapter-b" } });
	const hits = result.hits.filter((h) => h.path === "text/chapter-b.md" && h.channels.includes("literal"));
	assert.equal(hits.length, 3);
	assert(hits.some((h) => h.excerpt.includes("墨瓶还给了徒弟")));
	for (const h of hits) {
		assert(h.range);
		assert.equal(Array.from(body).slice(h.range.start, h.range.end).join(""), "墨");
		assert.equal(Array.from(body).slice(h.excerptRange.start, h.excerptRange.end).join(""), h.excerpt);
	}
});

test("换说法时，语义命中和少见的单字相互印证，仍给完整短语留在前面", async () => {
	const chapters = [
		...Array.from({ length: 27 }, (_, i) => `第${i}家修鞋铺的徒弟在夜里收拾旧楼梯。${"雨落下来。".repeat(33)}`),
		`老鲁点燃小半截洋蜡，摸黑上了台阶。${"他默默等着。".repeat(40)}`,
		...Array.from({ length: 70 }, (_, i) => `落日西斜，铺子已关门。第${i}页。${"深巷无人。".repeat(75)}`),
	];
	const book = candidateFromStoryFiles(
		"light",
		chapters.map((text, i) => ({
			path: `text/chapter-${i}.md`,
			mediaType: "text/markdown",
			bytes: utf8.encode(text),
		})),
	);
	const embedding: StoryEmbedder = {
		async encode(texts, kind) {
			return texts.map((text) => {
				const index = chapters.indexOf(text);
				if (kind === "query") return Float32Array.of(1, 0);
				if (text.includes("小半截")) return Float32Array.of(1, 0.3);
				return Float32Array.of(1, index < 0 ? 1 : index < 12 ? 0.2 : 0.6);
			});
		},
	};
	const query = "夜里是谁把蜡烛拿去给旧楼上的修鞋人照亮楼梯？";
	const { hits } = await searchStoryCandidate(book, basis, { query, mode: "hybrid", limit: 20 }, { embedding });
	assert(hits[0]?.excerpt.includes("修鞋铺"));
	const answer = hits.find((h) => h.excerpt.includes("老鲁"));
	assert(answer);
	assert(answer.matchedTerms.includes("蜡"));
	assert(answer.channels.includes("semantic"));
});

test("换说法时可用散在单字找到原文，短词和逐字查找仍保留精度", async () => {
	const c = story("", "三更，灯灭，僧乃闭门。");
	const req = { query: "那盏灯熄了以后谁来关门", through: { textId: "chapter-b" } };
	const result = await searchStoryCandidate(c, basis, req);
	assert.match(result.hits[0]?.excerpt ?? "", /灯灭/u);
	assert(result.hits[0]?.channels.includes("lexical"));
	assert.deepEqual((await searchStoryCandidate(c, basis, { ...req, mode: "literal" })).hits, []);
	assert.deepEqual((await searchStoryCandidate(c, basis, { ...req, query: "灯塔" })).hits, []);
});

test("原问题与各子问题共用一次语料编码，交替取回不同证据，同一出处只展示一次", async () => {
	const c = story("山门的名字是白云寺。", "落锁的僧人不肯回头。");
	const batches: { kind: string; texts: readonly string[] }[] = [];
	const embedding: StoryEmbedder = {
		async encode(texts, kind) {
			batches.push({ kind, texts });
			return texts.map((t) => Float32Array.of(t.includes("岸") ? 1 : 0, 1));
		},
	};
	const request = {
		query: "手指",
		questions: ["落锁", "僧人", "白云寺"],
		through: { textId: "chapter-b", end: 10 },
		mode: "hybrid" as const,
		limit: 2,
	};
	const { hits } = await searchStoryCandidate(c, basis, request, { embedding });
	assert.equal(batches.filter((b) => b.kind === "passage").length, 1);
	assert.deepEqual(batches.find((b) => b.kind === "query")?.texts, [request.query, ...request.questions]);
	assert.equal(hits.length, 2);
	assert(hits.some((h) => h.path === "text/chapter-a.md" && h.excerpt.includes("手指")));
	const lock = hits.find((h) => h.path === "text/chapter-b.md");
	assert(lock);
	assert(lock.excerpt.includes("落锁"));
	assert.deepEqual(lock.questionIndices, [0, 1], "无对应原句的弱候选不能冒充精确命中");
	assert.doesNotMatch(
		batches
			.filter((b) => b.kind === "passage")
			.flatMap((b) => b.texts)
			.join(""),
		/白云寺/u,
	);
	await assert.rejects(searchStoryCandidate(c, basis, { ...request, mode: "literal" }), {
		code: "invalid_story_search",
	});
	await assert.rejects(searchStoryCandidate(c, basis, { ...request, questions: ["   "] }), {
		code: "invalid_story_search",
	});
});

test("只改变被裁掉的同章后半和未来章节，词频、章级导航、精排和子问题结果均不改变", async () => {
	const prefix = "船将离岸，她拿起木桨。";
	const search = async (tail: string) => {
		const calls: string[] = [];
		const result = await searchStoryCandidate(
			story(tail, prefix),
			basis,
			{
				query: "岸边的老妇把什么递给旅客",
				questions: ["木桨", "还钱"],
				through: { textId: "chapter-b", end: Array.from(prefix).length },
				mode: "hybrid",
				rerank: true,
			},
			{
				embedding: probe(calls),
				reranker: {
					async score(q, ps) {
						calls.push(q, ...ps);
						return ps.map(() => 0);
					},
				},
			},
		);
		assert.doesNotMatch(calls.join(""), /旧名|渡口密信|山河/u);
		return result;
	};
	assert.deepEqual(await search("旧名是渡口密信。"), await search("山河。岸边。还钱。".repeat(400)));
});

test("同一个片段既命中原问又命中子问题时，保住原句和精排保护", async () => {
	const text = `${"他冒雨赶到省城。".repeat(17)}终于见到失散的妹妹。`;
	const result = await searchStoryCandidate(
		story("", text),
		basis,
		{
			query: "他的妹妹是不是也在省城",
			questions: ["失散的妹妹"],
			mode: "hybrid",
			through: { textId: "chapter-b" },
			rerank: true,
		},
		{
			embedding: {
				async encode(xs) {
					return xs.map((x) => Float32Array.of(x.includes("妹妹") ? 1 : 0, 1));
				},
			},
			reranker: {
				async score(_q, bodies) {
					assert(bodies.every((t) => !t.includes("失散的妹妹")));
					return bodies.map(() => 0);
				},
			},
		},
	);
	const found = result.hits.find((h) => h.excerpt.includes("失散的妹妹"));
	assert(found);
	assert(found.channels.includes("literal"));
	assert(found.matchedTerms.includes("失散的妹妹"));
	assert.deepEqual(found.questionIndices, [0]);
	assert(found.range);
	assert.equal(Array.from(text).slice(found.range.start, found.range.end).join(""), "失散的妹妹");
});

test("同一出处的精确命中和结构引用合并，不能漏掉前面相关的现场", async () => {
	const body = `${"她伸手去拿账簿，没敢翻。".repeat(14)}\n\n${"次日账簿被水浸透，封面发皱。".repeat(14)}她终于揭开账页。`;
	const result = await searchStoryCandidate(
		story("", body),
		basis,
		{ query: "终于揭开账页", through: { textId: "chapter-b" } },
		{
			references: [{ role: "resolve", textIds: ["chapter-b"], clue: "她伸手去拿账簿没敢翻，账簿被水浸透" }],
		},
	);
	const found = result.hits.find((h) => h.excerpt.includes("终于揭开账页"));
	assert(found);
	assert(found.channels.includes("literal"));
	assert(found.channels.includes("reference"));
	assert.equal(found.referenceRole, "resolve");
	assert.equal(result.hits.filter((h) => h.path === "text/chapter-b.md").length, 1);
	assert(found.excerpt.includes("没敢翻"));
});

test("精排按原问和子问题分别打分，只在各自位置排序，任一批失败保留完整原序", async () => {
	const candidate = tickets();
	const request = { query: "船票的来历", questions: ["票据是从哪里来的", "那班船几点出发"], limit: 20 };
	const base = (await searchStoryCandidate(candidate, basis, request)).hits;
	const queries: string[] = [];
	const run = (fail: boolean) =>
		searchStoryCandidate(
			candidate,
			basis,
			{ ...request, rerank: true },
			{
				reranker: {
					async score(q, texts) {
						queries.push(q);
						return fail && queries.length === 2 ? [] : texts.map((_, i) => i);
					},
				},
			},
		);
	const fallback = await run(true);
	assert.equal(fallback.rerank, "unavailable");
	assert.equal(queries.length, 2);
	assert.deepEqual(fallback.hits, base);
	queries.length = 0;
	const sorted = await run(false);
	assert.equal(sorted.rerank, "used");
	assert.deepEqual(queries, [request.query, ...request.questions]);
	assert.deepEqual(
		sorted.hits.map((h) => h.questionIndices),
		base.map((h) => h.questionIndices),
	);
	for (const i of [undefined, 0, 1]) {
		const group = (hits: typeof base) => hits.filter((h) => h.questionIndices?.[0] === i).map((h) => h.path);
		assert.ok(group(base).length >= 2);
		assert.deepEqual(group(sorted.hits), group(base).reverse());
	}
});

test("倒排命中保留生僻字和查询顺序，词组须连续，英文仍按子串匹配", async () => {
	const book = story("", "🍂𠮷灯，钟落在 AlphaBeta 旁。");
	const terms = async (query: string) =>
		(await searchStoryCandidate(book, basis, { query, kinds: ["story-text"] }, {})).hits.find(
			(h) => h.identity.localId === "chapter-b",
		)?.matchedTerms;
	assert.deepEqual(await terms("𠮷灯熄灭了吗"), ["𠮷灯"]);
	assert.deepEqual(await terms("钟声和𠮷字的灯"), ["钟", "𠮷", "灯"]);
	assert.deepEqual(await terms("灯与 ALPHA 的关系"), ["alpha"]);
});

test("整章只有一段时，由短语和语义共同校正首位，保留其余线索和原句优先级", async () => {
	const chapters = [
		"那年他在八号铺子取件，笔头在纸上停了停，写着名字。",
		"柜台上一张收条，八百，目的地写的柳林巷。",
		"门口的车子开走了。",
		"那笔钱早就打了水漂。",
		"那年他八岁。",
		"最早他在庄上放牛。",
		"他的笔记丢了。",
	];
	const book = candidateFromStoryFiles(
		"receipts",
		chapters.map((line, i) => ({
			path: `text/chapter-${i + 1}.md`,
			bytes: utf8.encode(line),
			mediaType: "text/markdown",
		})),
	);
	// 语义单路把含有“八”和“写着名字”的取件记录略排在收条之前。
	const embedding: StoryEmbedder = {
		async encode(lines, kind) {
			return lines.map((line) => Float32Array.of(1, kind === "query" ? 0 : (chapters.indexOf(line) + 1) / 10));
		},
	};
	const query = "那笔八百的收款凭据上写什么";
	const search = (text: string, limit: number) =>
		searchStoryCandidate(book, basis, { query: text, mode: "hybrid", limit }, { embedding });
	const { hits } = await search(query, 20);
	assert.equal(hits[0]?.excerpt, chapters[1]);
	assert.equal(hits[1]?.excerpt, chapters[0]);
	assert.equal(new Set(hits.map((h) => h.path)).size, chapters.length);
	assert.deepEqual((await search(query, 1)).hits, hits.slice(0, 1));
	assert.equal((await search("写着名字", 1)).hits[0]?.excerpt, chapters[0]);
});

test("整章只有一段时不重复给同一词面加分，跨段线索仍能获得章级支持", () => {
	const docs = story("", "他刚走进暗房。")
		.artifacts.filter((a) => a.identity.kind === "story-text")
		.map(({ path, identity }, i) => {
			const content =
				i === 0 ? "她把银钥匙放在了桌上。" : `她把银钥匙放在了桌上。${"天黑了。".repeat(90)}暗房锁上了。`;
			return { path, identity, content, digest: String(i) };
		});
	const matches = new PassageIndex(docs).matches("银钥匙能打开暗房吗");
	assert(matches[0]);
	assert(matches[0].lexical);
	assert.equal(matches[0].chapter, 0);
	assert(matches.slice(1).some((m) => m.chapter > 0 && m.lexical > 0));
});
