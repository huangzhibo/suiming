// npm run eval:rerank [-- --writing --out <file>]。只读公开样书。每次从空向量缓存开始，任何模型降级都中止。
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { cpus, homedir, tmpdir, totalmem } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { sha256Hex } from "@suiming/story";
import { compileWriteContext } from "../packages/runtime/src/agent/index.ts";
import {
	candidateFromStoryFiles,
	readOpenStoryDirectory,
	searchStoryCandidate,
} from "../packages/runtime/src/index.ts";
import { localStoryReranker } from "../packages/runtime/src/model/story-reranker.ts";
import {
	embeddingDirectory,
	embeddingFiles,
	rerankerDirectory,
	rerankerFiles,
} from "../packages/runtime/src/model/story-retrieval-files.ts";
import { retrievalThreads as rerankerThreads } from "../packages/runtime/src/model/story-retrieval-model.ts";

const {
	values: { out, writing },
} = parseArgs({ options: { out: { type: "string" }, writing: { type: "boolean" } } });
const source = await readFile("docs/validation/2026-12-27-local-rerank/questions.json", "utf8");
const cases = JSON.parse(source).map(([id, book, query, ...gold]) => ({ id, book, query, gold }));
const trials = 3;
const pool = 20;
const key = (h) => [h.path, h.excerptRange.start, h.excerptRange.end].join("/");
const main = (c) => !c.id.startsWith("probe") && c.gold.length > 0;
const round = (n) => Math.round(n * 100) / 100;

async function load(name, through) {
	const book = candidateFromStoryFiles(name, (await readOpenStoryDirectory(`examples/${name}`)).files);
	const texts = new Map();
	for (const a of book.artifacts) {
		if (a.identity.kind !== "story-text") continue;
		const text = new TextDecoder().decode(a.bytes);
		texts.set(a.path, { points: Array.from(text), hash: sha256Hex(text) });
	}
	const digest = sha256Hex(JSON.stringify([...texts].map(([p, t]) => [p, t.hash]).sort()));
	return { book, through, texts, digest };
}

const corpus = { sanguo: await load("sanguo", "beat-0439"), duqian: await load("duqian", "chapter-home") };
assert.equal(new Set(cases.map((c) => c.id)).size, cases.length);
assert.equal(new Set(cases.map((c) => c.query)).size, cases.length);
for (const { id, book, gold } of cases) {
	assert.equal(gold.length === 0, id.startsWith("none"));
	for (const [chapter, quote] of gold) {
		const text = corpus[book].texts.get(`text/${chapter}.md`)?.points.join("");
		assert.equal(text?.split(quote).length, 2, `${id} 的原句须在指定章节中唯一出现`);
	}
}

let checked = 0;
function checkExcerpts(texts, hits) {
	for (const { path, excerpt, excerptRange, contentSha256 } of hits) {
		const doc = texts.get(path);
		assert.equal(contentSha256, doc.hash);
		assert.equal(excerpt, doc.points.slice(excerptRange.start, excerptRange.end).join(""));
		checked++;
	}
}

async function search({ book: name, query }, rerank, limit = pool) {
	const { book, through, texts } = corpus[name];
	const request = { mode: "hybrid", query, through: { textId: through }, limit, rerank };
	const usage = process.cpuUsage(),
		t = performance.now();
	const result = await searchStoryCandidate(
		book,
		{ kind: "project_revision", projectRevisionId: book.baseRevisionId },
		request,
		{ projectId: name },
	);
	const ms = performance.now() - t,
		cpu = process.cpuUsage(usage);
	assert.equal(result.semantic, "used", "未调用本地向量模型，请先运行 npm run install:embedding");
	assert.equal(result.rerank, rerank ? "used" : "off", "精排未按要求执行，请核对模型及候选数量");
	const { hits } = result;
	assert.equal(hits.length, name === "sanguo" ? limit : 3);
	assert.equal(new Set(hits.map(key)).size, hits.length);
	checkExcerpts(texts, hits);
	return { hits, ms: round(ms), cpuMs: round((cpu.user + cpu.system) / 1000) };
}

function ranks(hits, gold) {
	return gold.map(
		([ch, quote]) => hits.findIndex((h) => h.path === `text/${ch}.md` && h.excerpt.includes(quote)) + 1 || null,
	);
}

// 把每一条前后命中配对，核实正文、分数、范围与来源相同，只有顺序和新增的精排分数可以变化。
function compare(before, after, gold) {
	const scores = new Map();
	for (const [index, h] of after.entries()) {
		const { rerankScore, ...hit } = h;
		const original = before.find((b) => key(b) === key(hit));
		assert.deepEqual(hit, original);
		if (hit.channels.some((c) => ["literal", "identity", "reference"].includes(c))) {
			assert.equal(rerankScore, undefined);
			assert.equal(before[index], original);
		} else {
			assert.ok(Number.isFinite(rerankScore));
			scores.set(key(hit), rerankScore);
		}
	}
	// 每一对单独推理，可以用同一得分推演较小的池。也要能完全复原实测的二十条顺序。
	function simulate(k) {
		const movable = before
			.slice(0, k)
			.filter((h) => scores.has(key(h)))
			.sort((a, b) => scores.get(key(b)) - scores.get(key(a)));
		let i = 0;
		return before.map((h, index) => (index < k && scores.has(key(h)) ? movable[i++] : h));
	}
	assert.deepEqual(simulate(pool).map(key), after.map(key));
	return {
		candidates: before.length,
		scored: scores.size,
		before: ranks(before, gold),
		top5: ranks(simulate(5), gold),
		top10: ranks(simulate(10), gold),
		after: ranks(after, gold),
	};
}

const first = (rs) => Math.min(...rs.map((r) => r ?? Infinity));
function quality(rows, field) {
	const ranks = rows.map((row) => row[field]);
	const multi = ranks.filter((rs) => rs.length > 1);
	return {
		hits: Object.fromEntries([1, 3, 5, 10, 20].map((k) => [k, ranks.filter((rs) => first(rs) <= k).length])),
		mrr10: Number((ranks.reduce((s, rs) => s + (first(rs) <= 10 ? 1 / first(rs) : 0), 0) / ranks.length).toFixed(4)),
		all5: multi.filter((rs) => rs.every((r) => r && r <= 5)).length,
		evidence: Object.fromEntries([3, 5, 10, 20].map((k) => [k, ranks.flat().filter((r) => r && r <= k).length])),
	};
}
function summary(rows) {
	const changes = rows.map((r) => [first(r.before), first(r.after)]);
	const ids = (fn) => rows.filter((_, i) => fn(...changes[i])).map((r) => r.id);
	return {
		n: rows.length,
		gold: rows.flatMap((r) => r.before).length,
		multi: rows.filter((r) => r.before.length > 1).length,
		...Object.fromEntries(["before", "top5", "top10", "after"].map((field) => [field, quality(rows, field)])),
		improved: ids((a, b) => b < a),
		worsened: ids((a, b) => b > a),
		gainedAt3: ids((a, b) => a > 3 && b <= 3),
		lostAt3: ids((a, b) => a <= 3 && b > 3),
	};
}

function stats(values) {
	const sorted = values.toSorted((a, b) => a - b);
	const p = (q) => round(sorted[Math.ceil(sorted.length * q) - 1]);
	return {
		n: sorted.length,
		p50: p(0.5),
		p95: p(0.95),
		mean: round(values.reduce((a, b) => a + b, 0) / values.length),
	};
}
function timings(rows) {
	const pairs = rows.flatMap((r) => r.trials);
	return {
		beforeMs: stats(pairs.map((t) => t[0])),
		afterMs: stats(pairs.map((t) => t[1])),
		deltaMs: stats(pairs.map((t) => t[1] - t[0])),
		beforeCpuMs: stats(pairs.map((t) => t[2])),
		afterCpuMs: stats(pairs.map((t) => t[3])),
	};
}

// 写作回查另测。固定同一个改写位置，允许真实的结构引用和上下文预算影响选择。
async function evaluateWriting() {
	const target = "beat-0440";
	const { book, texts } = corpus.sanguo;
	const rows = [];
	for (const c of cases.filter((c) => main(c) || c.id === "probe01")) {
		const compile = async (rerank, priorTokenBudget) => {
			const options = {
				query: c.query,
				mode: "hybrid",
				projectId: c.book,
				rerank,
				...(priorTokenBudget === undefined ? {} : { priorTokenBudget }),
			};
			const result = await compileWriteContext(book, target, options);
			assert.doesNotMatch(result.text, /本地语义检索不可用/u);
			if (rerank) assert.match(result.text, /已用本地精排/u);
			checkExcerpts(texts, result.priorTexts);
			for (const hit of result.priorTexts) assert.ok(result.text.includes(hit.excerpt));
			return result;
		};
		const x = await compile(false);
		const y = await compile(true);
		// 分开检查直接检索的深度与写作取材。只在诊断时放开原文预算，问题、位置、结构导航与候选数不变。
		const wide = await compile(false, Number.MAX_SAFE_INTEGER);
		const { hits } = await search(c, false, 100);
		const rest = (s) => s.replace(/## prior_story_text[\s\S]*?## outgoing_story_text_boundary/u, "");
		assert.equal(rest(x.text), rest(y.text), "两组必须保留相同的决定和接缝");
		assert.equal(rest(x.text), rest(wide.text));
		for (const h of x.priorTexts)
			assert(
				wide.priorTexts.some(
					(other) =>
						other.path === h.path &&
						other.excerptRange.start <= h.excerptRange.start &&
						other.excerptRange.end >= h.excerptRange.end,
				),
			);
		const xs = x.priorTexts,
			ys = y.priorTexts;
		rows.push({
			id: c.id,
			anchors: c.gold.map(([id, quote]) => {
				const points = texts.get(`text/${id}.md`).points;
				const start = Array.from(points.join("").split(quote)[0]).length;
				return { id, start, end: start + Array.from(quote).length };
			}),
			search100: ranks(hits, c.gold),
			wide: ranks(wide.priorTexts, c.gold),
			before: ranks(xs, c.gold),
			after: ranks(ys, c.gold),
			included: [xs.length, ys.length, wide.priorTexts.length],
			lengths: [xs, ys, wide.priorTexts].map((hits) =>
				hits.reduce((sum, h) => sum + Array.from(h.excerpt).length, 0),
			),
		});
		if (rows.length % 10 === 0) console.error(`已复核 ${rows.length} 对写作依据`);
	}
	const primary = rows.filter((r) => r.id !== "probe01");
	const summarize = (field, column) => {
		const rs = primary.map((r) => r[field]);
		return {
			hit: rs.filter((r) => r.some(Boolean)).length,
			all: rs.filter((r) => r.every(Boolean)).length,
			multiAll: rs.filter((r) => r.length > 1 && r.every(Boolean)).length,
			evidence: rs.flat().filter(Boolean).length,
			meanIncluded: stats(primary.map((r) => r.included[column])).mean,
			meanLength: stats(primary.map((r) => r.lengths[column])).mean,
		};
	};
	return {
		target,
		questions: sha256Hex(source),
		corpus: corpus.sanguo.digest,
		checked,
		n: primary.length,
		wide: summarize("wide", 2),
		before: summarize("before", 0),
		after: summarize("after", 1),
		rows,
	};
}

// 只在完整对照之后诊断首轮遗漏。扩大返回范围，不让多出的条目参加精排或计时。
async function measureDepth(primary) {
	const depth = [];
	for (const [i, c] of cases.filter(main).entries()) {
		const { hits } = await search(c, false, 100);
		const positions = ranks(hits, c.gold);
		assert.deepEqual(
			positions.map((n) => (n > pool ? null : n)),
			primary[i].before,
		);
		depth.push({ id: c.id, ranks: positions });
	}
	return depth;
}

const memoryMiB = () => round(process.memoryUsage.rss() / 1048576);
async function evaluate() {
	const cold = { initialRssMiB: memoryMiB() };
	console.error("从空向量缓存建立基线…");
	for (const book of Object.keys(corpus)) {
		const start = await search({ book, query: "雨后赶路该带什么" }, false);
		cold[`${book}Ms`] = start.ms;
	}
	cold.embeddingRssMiB = memoryMiB();
	const t = performance.now();
	const [unrelated, relevant] = await localStoryReranker.score("雨天出门带什么？", [
		"骑马去吃饭",
		"带上雨伞以免淋湿。",
	]);
	cold.openAndTwoPairsMs = round(performance.now() - t);
	assert.ok(relevant > unrelated);
	cold.bothRssMiB = memoryMiB();
	console.error(JSON.stringify(cold));
	const rows = new Map();
	const orders = new Map();
	for (let round = 0; round < trials; round++) {
		for (const [index, c] of cases.entries()) {
			const ab = (round + index) % 2 === 0;
			const a = await search(c, !ab),
				b = await search(c, ab);
			const [x, y] = ab ? [a, b] : [b, a];
			const order = [x.hits.map(key), y.hits.map(key)];
			const result = compare(x.hits, y.hits, c.gold);
			if (!rows.has(c.id)) {
				orders.set(c.id, order);
				rows.set(c.id, { id: c.id, ...result, trials: [] });
			}
			const row = rows.get(c.id);
			assert.deepEqual(orders.get(c.id), order, `${c.id} 多轮名次不同`);
			assert.deepEqual({ ...row, trials: [] }, { id: c.id, ...result, trials: [] });
			row.trials.push([x.ms, y.ms, x.cpuMs, y.cpuMs]);
			if ((index + 1) % 10 === 0 || index + 1 === cases.length)
				console.error(`第 ${round + 1}/${trials} 轮完成 ${index + 1}/${cases.length} 对`);
		}
	}
	const primary = cases.filter(main).map((c) => rows.get(c.id));
	const metadata = {
		node: process.version,
		os: process.platform,
		arch: process.arch,
		cpu: cpus()[0].model,
		cores: cpus().length,
		ramGiB: round(totalmem() / 2 ** 30),
		questions: sha256Hex(source),
		corpus: Object.fromEntries(
			Object.entries(corpus).map(([name, { through, digest }]) => [name, { through, digest }]),
		),
		embeddingFiles,
		rerankerFiles,
		rerankerThreads,
		pool,
		trials,
		checked,
		peakRssMiB: round(process.resourceUsage().maxRSS / 1024),
	};
	return {
		metadata,
		cold,
		quality: summary(primary),
		timing: timings(primary),
		byGroup: Object.fromEntries(
			["near", "para", "cause", "multi"].map((g) => [g, summary(primary.filter((x) => x.id.startsWith(g)))]),
		),
		shortBookTiming: timings(cases.filter((c) => c.book === "duqian").map((c) => rows.get(c.id))),
		rows: [...rows.values()],
		depth: await measureDepth(primary),
	};
}

process.env.SUIMING_EMBEDDING_DIR = embeddingDirectory();
process.env.SUIMING_RERANKER_DIR = rerankerDirectory();
const home = await mkdtemp(join(tmpdir(), "suiming-rerank-eval-"));
try {
	process.env.HOME = home;
	process.env.USERPROFILE = home;
	assert.equal(homedir(), home);
	const report = writing ? await evaluateWriting() : await evaluate();
	if (out) await writeFile(out, `${JSON.stringify(report, null, 2)}\n`);
	console.log(
		JSON.stringify(
			out
				? writing
					? { before: report.before, after: report.after }
					: { cold: report.cold, quality: report.quality, timing: report.timing }
				: report,
			null,
			2,
		),
	);
} finally {
	await rm(home, { force: true, recursive: true });
}
