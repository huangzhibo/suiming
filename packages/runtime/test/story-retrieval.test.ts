import assert from "node:assert/strict";
import test from "node:test";
import { type ArtifactCandidate, candidateFromStoryFiles, searchStoryCandidate } from "../src/index.js";
import type { StoryEmbedder } from "../src/model/story-embedding.js";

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
		const options = { embedding, reranker, references: new Map([["chapter-03", { clue: "那张船票", weight: 3 }]]) };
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
