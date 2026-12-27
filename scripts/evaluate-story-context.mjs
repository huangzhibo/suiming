// 读两部公开样书，量取证、出处与上下文体积。只查原文，不调用生成模型或 Judge。
// npm run eval:context [-- --hybrid]。先构建 workspace。显式请求 hybrid 时不接受静默降级。
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parseArgs } from "node:util";
import { sha256Hex } from "@suiming/story";
import { compileWriteContext } from "../packages/runtime/src/agent/index.ts";
import {
	candidateFromStoryFiles,
	inspectStoryDesignCandidate,
	readOpenStoryDirectory,
	searchStoryCandidate,
} from "../packages/runtime/src/index.ts";
import { localStoryEmbedder } from "../packages/runtime/src/model/story-embedding.ts";
import { embeddingDirectory } from "../packages/runtime/src/model/story-retrieval-files.ts";
import { retrievalThreads } from "../packages/runtime/src/model/story-retrieval-model.ts";

const {
	values: { hybrid },
} = parseArgs({ options: { hybrid: { type: "boolean" } } });
const modes = hybrid ? ["lexical", "hybrid"] : ["lexical"];
const cp = (text) => Array.from(text).length;

async function load(name) {
	const book = candidateFromStoryFiles(name, (await readOpenStoryDirectory(`examples/${name}`)).files);
	const docs = new Map(
		book.artifacts
			.filter((a) => a.identity.kind === "story-text")
			.map((a) => [a.path, new TextDecoder().decode(a.bytes)]),
	);
	return { book, docs, projectId: name };
}

// 两组检索截止在整章末。核对返回的每个位置，标题或同章别处命中不计作找到了现场。
function verify({ docs }, hits) {
	for (const {
		path,
		excerpt,
		excerptRange: { start, end },
		contentSha256,
	} of hits) {
		const text = docs.get(path);
		assert.equal(sha256Hex(text), contentSha256, path);
		assert.equal(Array.from(text).slice(start, end).join(""), excerpt, path);
	}
	return hits.length;
}

function rank(hits, id, quote) {
	const i = hits.findIndex((h) => h.path === `text/${id}.md` && h.excerpt.includes(quote));
	return i < 0 ? null : i + 1;
}
function robes(hits) {
	return { inside: rank(hits, "beat-0224", "旧袍罩之"), bridge: rank(hits, "beat-0231", "刀尖挑锦袍") };
}
const question = "关羽如何既领情又戒备";
const absent = "谁去借过一匹马";
async function search(sample, mode, query, textId) {
	const start = performance.now();
	const { book, projectId } = sample;
	const result = await searchStoryCandidate(
		book,
		{ kind: "project_revision", projectRevisionId: book.baseRevisionId },
		{ mode, query, through: { textId }, limit: 10 },
		{ projectId },
	);
	const ms = Math.round(performance.now() - start);
	if (mode === "hybrid") assert.equal(result.semantic, "used", "未运行语义检索，请先核对模型安装");
	const hits = result.hits;
	const checked = verify(sample, hits);
	return {
		mode,
		query,
		ms,
		checked,
		first: hits[0]?.path ?? null,
		...(query === question
			? robes(hits)
			: query === absent
				? { answerPresent: false }
				: query === "谁曾经被烫伤了？"
					? { scar: rank(hits, "chapter-home", "锅沿烫") }
					: { reason: rank(hits, "chapter-crossing", "怕过病") }),
	};
}

// 先读过全稿再查前缀，向量也必须与只读前缀的结果完全相同。刻意放入同尺寸的损坏值。
async function verifyCache() {
	assert.equal(homedir(), home);
	const visible = "姑娘站在船头，握着两文钱。她看向远处。";
	const id = "isolation";
	const embed = localStoryEmbedder(id);
	const [fromFull] = await embed.encode([visible, "秘密内容变化。让人们都知道。他改了姓。"], "passage");
	const [fresh] = await localStoryEmbedder().encode([visible], "passage");
	assert.ok(Buffer.from(fresh.buffer).equals(Buffer.from(fromFull.buffer)), "同一段原文的向量受批内其他文字影响");
	const [cached] = await embed.encode([visible], "passage");
	assert.deepEqual(cached, fresh);
	const path = join(home, ".suiming", "cache", "passages", `${sha256Hex(id)}.sqlite`);
	const db = new DatabaseSync(path);
	try {
		assert.equal(db.prepare("SELECT count(*) AS n FROM vectors").get().n, 2);
		db.exec("UPDATE vectors SET value=zeroblob(length(value))");
	} finally {
		db.close();
	}
	const [repaired] = await embed.encode([visible], "passage");
	assert.ok(Buffer.from(fresh.buffer).equals(Buffer.from(repaired.buffer)), "损坏的向量未重算");
	const checked = new DatabaseSync(path, { readOnly: true });
	try {
		const { n } = checked.prepare("SELECT count(*) AS n FROM vectors WHERE value != zeroblob(length(value))").get();
		assert.equal(n, 1, "只修复这次可见的缓存行，不能读入或重建隐藏片段");
	} finally {
		checked.close();
	}
	await rm(path);
	const [rebuilt] = await embed.encode([visible], "passage");
	assert.deepEqual(rebuilt, fresh, "清空本机索引不改变同一段的向量");
}

// 将一次修改限制在最后一章。只变更内存中的候选，记录已热的书增量回查耗时。
function edited(sg) {
	const path = "text/beat-0439.md";
	const docs = new Map(sg.docs);
	assert.ok(docs.has(path));
	const text = `${docs.get(path)}\n一枚铜铃滚到了桌脚。`;
	docs.set(path, text);
	const artifacts = sg.book.artifacts.map((a) =>
		a.path === path ? { ...a, bytes: new TextEncoder().encode(text) } : a,
	);
	return { ...sg, docs, book: { ...sg.book, artifacts } };
}

// 遍历样书里实际回应的全部期待，按最初建立与最近推进逐次核对。题签只在编译完毕后判分。
function checkResolutions(sample, beats, labels, beat, context) {
	const result = [];
	for (const contract of beat.contracts.resolve) {
		const entry = labels.find(([id, name]) => id === beat.id && name === contract);
		assert(entry, `缺少期待样本 ${contract}`);
		const sources = beats.filter(
			(b) =>
				b.ordinal < beat.ordinal && (b.contracts.open.includes(contract) || b.contracts.advance.includes(contract)),
		);
		const anchors = entry.slice(2);
		assert.deepEqual(
			anchors.map(([id]) => id),
			[...new Set([sources[0].id, sources.at(-1).id])],
			contract,
		);
		const found = anchors.map(([id, quote]) => {
			const source = sample.docs.get(`text/${id}.md`);
			assert.equal(source.split(quote).length, 2, quote);
			const start = cp(source.slice(0, source.indexOf(quote)));
			const end = start + cp(quote);
			const part = context.passages.find(
				(p) => p.identity.localId === id && p.range.start <= start && p.range.end >= end,
			);
			if (!part) return null;
			assert.equal(part.contentSha256, sha256Hex(source));
			const prior = rank(context.priorTexts, id, quote);
			const section = context.text.split(prior ? "## prior_story_text\n" : "## immediate_story_text_input\n")[1];
			const actual = prior ? section.split("## outgoing_story_text_boundary\n")[0] : section;
			assert(actual.includes(Array.from(source).slice(part.range.start, part.range.end).join("")), quote);
			return prior ? "prior" : "seam";
		});
		result.push({ target: beat.id, contract, found });
	}
	return result;
}

async function collect() {
	const sg = await load("sanguo");
	const du = await load("duqian");
	const direct = [],
		writing = [];
	for (const mode of modes) {
		const run = (sample) => search(sample, mode, question, "beat-0439");
		const first = await run(sg);
		const again = await run(sg);
		assert.deepEqual({ ...first, ms: 0 }, { ...again, ms: 0 });
		direct.push(
			{ ...first, cache: "first" },
			{ ...again, cache: "repeat" },
			{ ...(await run(edited(sg))), cache: "edit" },
		);
		for (const query of ["船娘为何让人白坐船", "谁曾经被烫伤了？", absent])
			direct.push(await search(du, mode, query, "chapter-home"));
		const { priorTexts } = await compileWriteContext(sg.book, "beat-0440", {
			mode,
			query: question,
			projectId: sg.projectId,
		});
		writing.push({ mode, query: question, checked: verify(sg, priorTexts), ...robes(priorTexts) });
	}
	direct.push(await search(du, "literal", "怕过病", "chapter-home"));
	const total = { count: 0, chars: 0, state: 0, prior: 0, checked: 0 };
	const labels = JSON.parse(await readFile("docs/validation/2026-12-27-story-recall/resolutions.json", "utf8"));
	const beats = inspectStoryDesignCandidate(sg.book).design.story.beats;
	const resolutions = [];
	const fixedResolutions = [];
	const protectedInputs = [];
	let target;
	for (const beat of beats) {
		const { id } = beat;
		const context = await compileWriteContext(sg.book, id);
		const { text, priorTexts } = context;
		const [decisions, rest] = text.split("## prior_story_text\n");
		const boundary = rest.indexOf("## outgoing_story_text_boundary\n");
		assert(boundary >= 0);
		protectedInputs.push([id, sha256Hex(decisions + rest.slice(boundary))]);
		resolutions.push(...checkResolutions(sg, beats, labels, beat, context));
		if (beat.contracts.resolve.length) {
			const fixed = await compileWriteContext(sg.book, id, { priorTokenBudget: 2400 });
			if (fixed.priorTokens !== undefined) assert(fixed.priorTokens <= 2400);
			verify(sg, fixed.priorTexts);
			fixedResolutions.push(...checkResolutions(sg, beats, labels, beat, fixed));
		}
		const block = (a, b) => {
			const from = text.indexOf(`## ${a}\n`),
				to = text.indexOf(`## ${b}\n`);
			assert.ok(from >= 0 && to > from);
			return cp(text.slice(from, to));
		};
		const row = {
			count: 1,
			chars: cp(text),
			state: block("hard_state", "authorial_lookahead"),
			prior: block("prior_story_text", "outgoing_story_text_boundary"),
			checked: verify(sg, priorTexts),
		};
		if (id === "beat-0440") target = { id, ...row, ...robes(priorTexts) };
		for (const key of Object.keys(total)) total[key] += row[key];
	}
	assert.equal(resolutions.length, labels.length);
	return {
		retrievalThreads,
		direct,
		writing,
		total,
		target,
		resolutions,
		fixedResolutions,
		protected: sha256Hex(JSON.stringify(protectedInputs)),
	};
}

// 临时目录确保第一遍没有旧缓存，也不把样书索引留给日常创作。保留调用者选定的本地模型。
const home = await mkdtemp(join(tmpdir(), "suiming-reads-"));
process.env.SUIMING_EMBEDDING_DIR = embeddingDirectory();
process.env.HOME = home;
process.env.USERPROFILE = home;
try {
	assert.equal(homedir(), home);
	const result = await collect();
	if (hybrid) await verifyCache();
	console.log(JSON.stringify(result, null, 2));
} finally {
	await rm(home, { recursive: true, force: true });
}
