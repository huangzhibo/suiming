// 已构建的工作区运行 npm run eval:recall。对比不同版本时使用相同的脚本与输入，不在产品里保留旧检索器。
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { cpus, homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { estimateTextTokens } from "@earendil-works/pi-ai/utils/estimate";
import * as runtime from "@suiming/runtime";
import { localStoryReranker } from "../packages/runtime/dist/model/story-reranker.js";
import { retrievalThreads as rerankerThreads } from "../packages/runtime/dist/model/story-retrieval-model.js";

const { candidateFromStoryFiles, readOpenStoryDirectory } = runtime;

import { sha256Hex } from "@suiming/story";
import {
	embeddingDirectory,
	embeddingFiles,
	rerankerDirectory,
	rerankerFiles,
} from "../packages/runtime/dist/model/story-retrieval-files.js";

const {
	values: { out, against, rerank = false, expanded = false, holdout = false, trials = "2" },
} = parseArgs({
	options: {
		against: { type: "string" },
		out: { type: "string" },
		rerank: { type: "boolean" },
		expanded: { type: "boolean" },
		holdout: { type: "boolean" },
		trials: { type: "string" },
	},
});
const loops = Number(trials);
assert(Number.isSafeInteger(loops) && loops > 0);
const fixtures = "docs/validation/2026-12-27-story-recall";
const json = async (p) => JSON.parse(await readFile(p, "utf8"));
const cases = (await json("docs/validation/2026-12-27-local-rerank/questions.json")).map(
	([id, book, query, ...gold]) => ({ id, book, query, gold, set: /^(none|probe)/u.test(id) ? "probe" : "main" }),
);
for (const [id, query, ...gold] of await json(`${fixtures}/supplement.json`))
	cases.push({ id, book: "sanguo", query, gold, set: "extra" });
const questions = await json(`${fixtures}/questions.json`);
// 额外的无大纲白话短稿。按自然段作为短章导入，最后增加空白写作位置。标注不参与构造故事。
const paragraphId = (i) => `chapter-${String(i).padStart(2, "0")}`;
const scenes = (await readFile(`${fixtures}/modern.md`, "utf8"))
	.trim()
	.split(/\r?\n\r?\n/u)
	.slice(1);
const end = paragraphId(scenes.length + 1);
function modernFiles() {
	const file = (path, text) => ({
		path,
		mediaType: path.endsWith(".md") ? "text/markdown" : "application/yaml",
		bytes: new TextEncoder().encode(text),
	});
	const ids = [...scenes.map((_, i) => paragraphId(i + 1)), end];
	return [
		file("text/index.yaml", `chapters:\n${ids.map((id) => `  - id: ${id}`).join("\n")}\n`),
		...scenes.map((scene, i) => file(`text/${ids[i]}.md`, scene)),
	];
}
for (const [id, query, ...gold] of await json(`${fixtures}/modern-questions.json`)) {
	const anchors = gold.map(([n, q]) => {
		assert(Array.from(scenes.slice(n).join("")).length >= 1600, "白话稿标注落在接缝内");
		return [paragraphId(n), q];
	});
	cases.push({ id, query, gold: anchors, book: "modern", set: "modern" });
}
const books = new Map();
for (const [id, through] of [
	["sanguo", "beat-0439"],
	["duqian", "chapter-home"],
	["modern", paragraphId(scenes.length)],
]) {
	const book = candidateFromStoryFiles(
		id,
		id === "modern" ? modernFiles() : (await readOpenStoryDirectory(`examples/${id}`)).files,
	);
	const docs = new Map(
		book.artifacts
			.filter((a) => a.identity.kind === "story-text")
			.map((a) => {
				const text = new TextDecoder().decode(a.bytes);
				return [a.path, { points: Array.from(text), digest: sha256Hex(text) }];
			}),
	);
	const digest = sha256Hex(JSON.stringify(book.artifacts.map((a) => [a.path, sha256Hex(a.bytes)]).sort()));
	books.set(id, { book, through, docs, digest });
}
// 追加题在运行时修复完成后标注。固定从未作过答案的篇章等距取样，不混入旧的跨位置对照。
if (holdout) {
	const used = new Set(cases.flatMap((c) => c.gold.map(([id]) => id)));
	for (const [, , ...refs] of await json(`${fixtures}/resolutions.json`)) for (const [id] of refs) used.add(id);
	const pool = [...books.get("sanguo").docs.keys()]
		.sort()
		.filter((path) => path < "text/beat-0439.md")
		.map((path) => path.slice(5, -3))
		.filter((id) => !used.has(id));
	const fresh = await json("docs/validation/2026-12-27-evidence-fixes/fresh.json");
	assert.equal(fresh.length, 24);
	for (const [i, [id, query, anchor]] of fresh.entries()) {
		assert.equal(anchor[0], pool[Math.floor(((i + 0.5) * pool.length) / fresh.length)], id);
		cases.push({ id, query, book: "sanguo", gold: [anchor], set: "fresh" });
	}
}
assert.equal(new Set(cases.map((c) => c.id)).size, cases.length);
const originals = new Set(cases.filter((c) => c.set === "main").flatMap((c) => c.gold.map((g) => g[0])));
for (const c of cases) {
	assert.equal(c.gold.length === 2 && ["main", "extra"].includes(c.set), Boolean(questions[c.id]));
	for (const [ch, q] of c.gold) {
		if (c.set === "extra") assert(!originals.has(ch));
		assert.equal(books.get(c.book).docs.get(`text/${ch}.md`).points.join("").split(q).length, 2, c.id);
	}
}
const round = (n) => Math.round(n * 100) / 100;
const mean = (a) => round(a.reduce((x, y) => x + y, 0) / a.length);
const percentile = (v, p) => v.toSorted((a, b) => a - b)[Math.ceil(p * v.length) - 1];
const cp = (t) => Array.from(t).length;
const estimate = (t) => Math.ceil((estimateTextTokens(t) * Buffer.byteLength(t)) / Math.max(1, t.length));
function verify(c, hits) {
	const docs = books.get(c.book).docs;
	const ranges = new Map();
	for (const {
		path,
		excerptRange: { start, end },
		excerpt,
		contentSha256,
		range,
	} of hits) {
		const doc = docs.get(path);
		assert.equal(doc.digest, contentSha256, path);
		assert(start >= 0 && end > start && end <= doc.points.length);
		assert.equal(doc.points.slice(start, end).join(""), excerpt);
		if (range) assert(range.start >= start && range.end <= end && range.end > range.start);
		const previous = ranges.get(path) ?? [];
		assert(!previous.some(([a, b]) => a < end && start < b), "重复的原文范围");
		previous.push([start, end]);
		ranges.set(path, previous);
	}
	return c.gold.map(
		([chapter, quote]) =>
			hits.findIndex((h) => h.identity.localId === chapter && h.excerpt.includes(quote)) + 1 || null,
	);
}
const target = "beat-0440";
async function measure(engine, c, kind, position = target) {
	const { api } = engine;
	const storage = { projectId: `${engine.id}-${c.book}`, ...(rerank ? { reranker: localStoryReranker } : {}) };
	const { book, through } = books.get(c.book);
	const lexical = kind === "lexical" || kind === "lexicalWrite";
	const opts = {
		query: c.query,
		mode: lexical ? "lexical" : "hybrid",
		rerank: !lexical && rerank,
		...(kind.startsWith("split") ? { questions: questions[c.id] } : {}),
	};
	const direct = ["search", "lexical", "splitSearch"].includes(kind);
	const start = performance.now();
	const result = direct
		? await api.searchStoryCandidate(
				book,
				{ kind: "project_revision", projectRevisionId: book.baseRevisionId },
				{ ...opts, through: { textId: through }, limit: 20 },
				storage,
			)
		: await api.compileWriteContext(book, position, {
				...opts,
				...storage,
				...(kind === "adaptive" ? {} : { priorTokenBudget: 2400 }),
			});
	const ms = round(performance.now() - start);
	const hits = direct ? result.hits : result.priorTexts;
	engine.checked += hits.length;
	if (direct) {
		assert.equal(result.semantic, kind === "lexical" ? "off" : "used");
		assert.equal(result.rerank, opts.rerank ? "used" : "off");
	} else {
		assert.doesNotMatch(result.text, /本地语义检索不可用|本地精排不可用/u);
		if (rerank) assert.match(result.text, /已用本地精排/u);
	}
	const data = {
		r: verify(c, hits),
		chapterRanks: c.gold.map(([ch]) => hits.findIndex((h) => h.identity.localId === ch) + 1 || null),
		n: hits.length,
		chars: hits.reduce((a, h) => a + cp(h.excerpt), 0),
		chapters: new Set(hits.map((h) => h.path)).size,
	};
	if (!direct) {
		const [decisions, rest] = result.text.split("## prior_story_text");
		const boundary = rest.indexOf("## outgoing_story_text_boundary");
		assert(boundary >= 0);
		data.protected = sha256Hex(decisions + rest.slice(boundary));
		data.tokens = hits.reduce(
			(sum, h) =>
				sum +
				estimate(
					`### ${h.path} [${h.excerptRange.start},${h.excerptRange.end})（${h.channels.join("+")}，历史原文，仅供核对）\n${h.excerpt}`,
				),
			0,
		);
		data.input = estimate(result.text);
		if (result.priorTokens !== undefined) {
			assert.equal(result.priorTokens, data.tokens);
			assert(data.tokens <= result.priorBudget);
		}
		if (kind !== "adaptive") assert(data.tokens <= 2400);
		if (c.book === "modern") for (const [, q] of c.gold) assert(!rest.slice(boundary).includes(q));
		for (const h of hits) assert(rest.slice(0, boundary).includes(h.excerpt));
	}
	return { ...data, ms: [ms] };
}
function summarize(results) {
	const ranks = results.map((x) => x.r),
		ms = results.flatMap((r) => r.ms);
	const sizes = {
		segments: mean(results.map((r) => r.n)),
		chapters: mean(results.map((r) => r.chapters)),
		chars: mean(results.map((r) => r.chars)),
	};
	if (results[0].tokens !== undefined)
		Object.assign(sizes, { tokens: mean(results.map((r) => r.tokens)), input: mean(results.map((r) => r.input)) });
	return {
		n: results.length,
		anchors: ranks.flat().length,
		p50: percentile(ms, 0.5),
		p95: percentile(ms, 0.95),
		...sizes,
		at: Object.fromEntries(
			[1, 3, 5, 10, 20].map((k) => {
				const ok = (x) => x !== null && x <= k;
				return [
					k,
					{
						hit: ranks.filter((a) => a.some(ok)).length,
						evidence: ranks.flat().filter(ok).length,
						all: ranks.filter((a) => a.every(ok)).length,
						both: ranks.filter((a) => a.length === 2 && a.every(ok)).length,
					},
				];
			}),
		),
		mrr10: +(ranks.reduce((s, r) => s + 1 / Math.min(...r.filter((x) => x && x <= 10)), 0) / ranks.length).toFixed(4),
	};
}
// 对照两次独立构建。只比较共用的题目与读取范围，保留逐题得失和全部受保护区域的校验。
function compare(before, after) {
	for (const key of [
		"node",
		"cpu",
		"arch",
		"loops",
		"rerank",
		"embeddingFiles",
		"rerankerFiles",
		"questions",
		"corpus",
	])
		assert.deepEqual(before.meta[key], after.meta[key], key);
	assert.deepEqual(
		before.rows.map((x) => [x.id, x.set, x.target]),
		after.rows.map((x) => [x.id, x.set, x.target]),
	);
	const pairs = before.rows.map((left, i) => [left, after.rows[i]]);
	let identical = 0;
	for (const [a, b] of pairs)
		for (const key of ["fixed", "lexicalWrite", "other"]) {
			if (!a[key]) continue;
			assert.equal(a[key].protected, b[key].protected, a.id);
			identical++;
		}
	const delta = {};
	for (const [name, stats] of Object.entries(before.summary)) {
		if (name === "split") continue;
		const sample = pairs.filter(([a]) => (name === "other" ? a.other : a.set === name));
		const group = {};
		for (const key of Object.keys(stats)) {
			const elapsed = sample.flatMap(([a, b]) => a[key].ms.map((ms, i) => round(b[key].ms[i] - ms)));
			const change = (k) => {
				const ok = (x) => x[key].r.some((rank) => rank && rank <= k);
				const filter = (win) => sample.filter(([a, b]) => ok(a) !== ok(b) && ok(b) === win).map(([a]) => a.id);
				return { gained: filter(true), lost: filter(false) };
			};
			group[key] = {
				p50: percentile(elapsed, 0.5),
				p95: percentile(elapsed, 0.95),
				at3: change(3),
				at20: change(20),
			};
		}
		delta[name] = group;
	}
	return { identical, delta };
}

// 对照构建只由评测脚本加载。输入与权重相同，各有独立的词频和 SQLite 缓存。
// 两边的精排器使用同一组权重和推理参数，复用一次载入，避免内存争用干扰比较。
async function engine(id, root, api) {
	const dir = resolve(root, "packages/runtime/dist");
	const files = [
		"artifact/story-search.js",
		"artifact/story-navigation.js",
		"artifact/story-passages.js",
		"agent/write-context.js",
		"agent/write-evidence.js",
		"model/story-embedding.js",
		"model/story-retrieval-model.js",
	];
	const code = await Promise.all(
		files.map(async (file) => [
			file,
			await readFile(join(dir, file), "utf8").catch((e) => {
				if (e.code !== "ENOENT") throw e;
				return null;
			}),
		]),
	);
	if (!api) api = await import(pathToFileURL(join(dir, "index.js")).href);
	const model = await import(pathToFileURL(join(dir, "model/story-retrieval-model.js")).href);
	return {
		id,
		api,
		checked: 0,
		rows: cases.map((c) => ({ id: c.id, set: c.set })),
		meta: {
			get embeddingThreads() {
				return model.retrievalThreads;
			},
			get rerankerThreads() {
				return rerank ? rerankerThreads : undefined;
			},
			build: sha256Hex(JSON.stringify(code)),
			interleaved: Boolean(against),
			node: process.version,
			cpu: cpus()[0]?.model,
			arch: process.arch,
			loops,
			rerank,
			expanded: id === "after" && expanded,
			embeddingFiles,
			rerankerFiles,
			questions: sha256Hex(JSON.stringify([cases, questions])),
			corpus: Object.fromEntries([...books].map(([k, v]) => [k, v.digest])),
		},
	};
}
async function run() {
	const after = await engine("after", ".", runtime);
	const before = against ? await engine("before", against) : null;
	const pair = before ? [before, after] : [after];
	if (before) assert.notEqual(before.meta.build, after.meta.build, "对照构建与当前版本相同");
	const order = [...books.get("sanguo").docs.keys()].sort();
	const earlier = (c) =>
		["beat-0061", "beat-0210", "beat-0314", "beat-0415"].find((ch) =>
			c.gold.every(([chapter]) => order.indexOf(`text/${ch}.md`) - order.indexOf(`text/${chapter}.md`) >= 10),
		);
	for (const build of pair) {
		build.meta.coldLexical = (await measure(build, cases[0], "lexical")).ms[0];
		build.meta.cold = (await measure(build, cases[0], "search")).ms[0];
		await measure(build, cases[0], "fixed");
	}
	for (const kind of [
		"search",
		"fixed",
		...(rerank
			? []
			: ["lexical", "other", ...(expanded ? ["lexicalWrite", "adaptive", "splitSearch", "splitWrite"] : [])]),
	]) {
		for (let n = 0; n < (kind === "search" || kind === "fixed" ? loops : 1); n++) {
			for (const [i, c] of cases.entries()) {
				if (kind.startsWith("split") && !questions[c.id]) continue;
				if (kind === "other" && c.set === "fresh") continue;
				if (c.book === "modern" && !["search", "lexical", "fixed", "lexicalWrite"].includes(kind)) continue;
				if (!["search", "lexical"].includes(kind) && c.book === "duqian") continue;
				if (c.set === "probe" && !["search", "fixed", "lexical", "adaptive"].includes(kind)) continue;
				const pos = kind === "other" ? earlier(c) : c.book === "modern" ? { textId: end } : target;
				if (!pos) continue;
				const runs =
					kind === "adaptive" || kind.startsWith("split") ? [after] : (i + n) % 2 ? pair.toReversed() : pair;
				for (const build of runs) {
					const row = build.rows[i];
					if (kind === "other") row.target = pos;
					const value = await measure(build, c, kind, pos);
					if (!n) row[kind] = value;
					else {
						const { ms, ...original } = row[kind];
						const { ms: elapsed, ...again } = value;
						assert.deepEqual(original, again, c.id);
						ms.push(...elapsed);
					}
				}
			}
			console.error(
				kind,
				n + 1,
				pair.map((build) => build.checked),
			);
		}
	}
	const result = report(after);
	if (before) {
		result.before = report(before);
		result.paired = compare(result.before, result);
	}
	return result;
}
function report({ rows, meta, checked }) {
	for (const c of rows) {
		for (const extra of [c.adaptive, c.splitWrite, c.lexicalWrite])
			if (extra) assert.equal(c.fixed.protected, extra.protected, c.id);
	}
	const summary = {};
	for (const name of ["main", "extra", "fresh", "modern", "other", "split"]) {
		const subset = rows.filter((c) =>
			name === "other" ? c.other : name === "split" ? c.splitSearch : c.set === name,
		);
		if (!subset.length) continue;
		const keys =
			name === "other"
				? ["other"]
				: name === "split"
					? ["search", "fixed", "splitSearch", "splitWrite"]
					: ["search", "fixed", "adaptive", "lexical", "lexicalWrite"];
		summary[name] = Object.fromEntries(
			keys.filter((k) => subset[0][k]).map((k) => [k, summarize(subset.map((r) => r[k]))]),
		);
	}
	meta.peakMiB = round(process.resourceUsage().maxRSS / 1024);
	return { meta, checked, summary, rows };
}

process.env.SUIMING_EMBEDDING_DIR = embeddingDirectory();
process.env.SUIMING_RERANKER_DIR = rerankerDirectory();
const home = await mkdtemp(join(tmpdir(), "suiming-evidence-"));
process.env.HOME = home;
process.env.USERPROFILE = home;
assert.equal(homedir(), home);
try {
	const results = await run();
	if (out) await writeFile(out, `${JSON.stringify(results)}\n`);
	console.log(JSON.stringify(results.summary, null, 2));
} finally {
	await rm(home, { recursive: true, force: true });
}
