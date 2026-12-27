import { estimateTextTokens } from "@earendil-works/pi-ai/utils/estimate";
import { matchedPhraseFrequency, units } from "../artifact/story-passages.js";
import { pinned, type StorySearchHit } from "../artifact/story-search.js";

export function estimate(text: string) {
	return Math.ceil((estimateTextTokens(text) * Buffer.byteLength(text)) / Math.max(1, text.length));
}
export function priorLine(hit: StorySearchHit) {
	const { path, excerptRange: range, excerpt } = hit;
	return `### ${path} [${range.start},${range.end})（${hit.channels.join("+")}，历史原文，仅供核对）\n${excerpt}`;
}

function passage(hit: StorySearchHit) {
	return { hit, tokens: estimate(priorLine(hit)) };
}

function crop(hit: StorySearchHit, start: number, end: number) {
	const excerpt = Array.from(hit.excerpt)
		.slice(start - hit.excerptRange.start, end - hit.excerptRange.start)
		.join("");
	return {
		...hit,
		excerpt,
		excerptRange: { start, end },
		matchedTerms: hit.matchedTerms.filter((t) => excerpt.toLowerCase().includes(t.toLowerCase())),
	};
}

function sentenceCuts(points: string[]) {
	const cuts = [0];
	for (const [i, ch] of points.entries())
		if ("\n。！？…".includes(ch)) {
			let at = i + 1;
			while (at < points.length && "”’」』".includes(points[at] as string)) at++;
			cuts.push(at);
		}
	cuts.push(points.length);
	return cuts;
}

// 短摘约 72 码点，给动作之后的反应多留一点。附近有句界时尽量不截断说话。
const detailWidth = 72;
function detailRange(points: string[], pos: number) {
	const left = Math.max(0, Math.min(pos - Math.round(detailWidth * 0.4), points.length - detailWidth));
	const right = left + detailWidth;
	let start = left,
		end = right;
	const slack = 30;
	let before = slack,
		after = slack;
	for (const cut of sentenceCuts(points)) {
		if (cut <= pos - 5 && Math.abs(cut - left) < before) {
			start = cut;
			before = Math.abs(cut - left);
		}
		if (cut >= pos + 9 && Math.abs(cut - right) < after) {
			end = cut;
			after = Math.abs(cut - right);
		}
	}
	return { start, end };
}

function strongestCue(cues: { pos: number; ch: string; weight: number }[]) {
	const radius = 56;
	let high = 0;
	let anchor: (typeof cues)[number] | undefined;
	for (const cue of cues) {
		const local = new Map<string, number>();
		for (const { pos, ch, weight } of cues) {
			const distance = Math.abs(pos - cue.pos);
			if (distance < radius) local.set(ch, Math.max(local.get(ch) ?? 0, weight * (1 - distance / radius)));
		}
		let score = 0;
		for (const value of local.values()) score += value;
		if (score > high) {
			high = score;
			anchor = cue;
		}
	}
	return anchor;
}

// 余量只能带短摘时，选能同时核对多条线索的原句。只在可见候选中比较同字的稀有度，
// 让「穿、迎、奔」这类聚在一起的动作胜过段首孤立的常用字。纯语义命中没有更细的位置。
function detailPicker(hits: StorySearchHit[], options: { query?: string; questions?: readonly string[] }) {
	const queries = [options.query, ...(options.questions ?? [])].map((q) => new Set(units(q ?? "")));
	const phrases = matchedPhraseFrequency(hits);
	const frequency = new Map<string, number>();
	for (const hit of hits)
		for (const word of new Set(units(hit.excerpt))) frequency.set(word, (frequency.get(word) ?? 0) + 1);

	return (hit: StorySearchHit) => {
		const group = (hit.questionIndices?.[0] ?? -1) + 1;
		const query = queries[group];
		if (!query?.size || !hit.matchedTerms.length || hit.questionIndices?.[1] !== undefined || pinned(hit.channels))
			return;
		const points = Array.from(hit.excerpt);
		if (points.length <= detailWidth) return;
		const words = new Set(hit.matchedTerms);
		const cues = [];
		for (const [pos, ch] of points.entries()) {
			if (!query.has(ch)) continue;
			const word = ch + (points[pos + 1] ?? "");
			const weight = Math.log((hits.length + 1) / ((frequency.get(ch) ?? 0) + 0.5));
			cues.push({ pos, ch, weight: weight + (words.has(word) ? 4 : 0) });
		}
		const anchor = strongestCue(cues);
		if (!anchor) return;
		const { pos, ch } = anchor;
		const { start, end } = detailRange(points, pos);
		const base = hit.excerptRange.start;
		const detail = crop(hit, base + start, base + end);
		detail.range = { start: base + pos, end: base + pos + 1 };
		if (!detail.matchedTerms.includes(ch)) detail.matchedTerms.push(ch);
		const coverage = new Set(units(detail.excerpt).filter((t) => query.has(t))).size;
		// 罕见称呼或地名也可能只见于事后评语。能放下时连同前面的动作一起读。
		const rare = hit.matchedTerms.some((t) => (phrases.get(t) ?? Infinity) <= 2);
		return { part: rare ? undefined : passage(detail), coverage };
	};
}

/** 只从本次可见的原文向内裁。保留命中所在的句子，不能凭空给纯语义命中猜一个更小的位置。 */
function focus(hit: StorySearchHit) {
	const { range, excerptRange } = hit;
	if (
		!range ||
		range.end - range.start >= 100 ||
		hit.referenceRole === "resolve" ||
		(hit.questionIndices && hit.questionIndices.length > 1)
	)
		return hit;
	const points = Array.from(hit.excerpt);
	const begin = range.start - excerptRange.start;
	const end = range.end - excerptRange.start;
	const cuts = sentenceCuts(points);
	const left = cuts.findLast((i) => i <= Math.max(0, begin - 36)) ?? 0;
	const right = cuts.find((i) => i >= end + 48) ?? points.length;
	if (!left && right === points.length) return hit;
	const part = crop(hit, excerptRange.start + left, excerptRange.start + right);
	if (hit.questionIndices && hit.channels.includes("literal") && part.matchedTerms.length !== hit.matchedTerms.length)
		return hit;
	return part;
}

// 先看动作前的铺垫和紧接的反应，展开不能跨越可见片段。没有可单独核对的段落时保留原范围。
function aroundScene(hit: StorySearchHit) {
	if (hit.referenceRole !== "resolve" || !hit.range || hit.channels.includes("literal") || hit.questionIndices)
		return hit;
	const paragraphs = [];
	let start = hit.excerptRange.start;
	for (const line of hit.excerpt.split("\n")) {
		const end = start + Array.from(line).length;
		if (line.trim()) paragraphs.push({ start, end });
		start = end + 1;
	}
	const i = paragraphs.findIndex((p) => p.start === hit.range?.start && p.end === hit.range.end);
	if (i < 0) return hit;
	return crop(hit, paragraphs[i - 1]?.start ?? hit.range.start, paragraphs[i + 1]?.end ?? hit.range.end);
}

// 没有跨场线索的引用保留完整现场。不能把问题定位到的原话裁掉。
function essential(hit: StorySearchHit) {
	if (hit.referenceRole === "resolve" && hit.range && !hit.channels.includes("literal") && !hit.questionIndices)
		return crop(hit, hit.range.start, hit.range.end);
	return focus(hit);
}

/** 先为回应承诺、原问和各子问题保留原文，再按检索次序补全现场。
 * 默认窗口在一般回查之外只按实际的回应现场、子问题线索增加，仍不得挤掉决定或接缝。 */
export function packEvidence(
	hits: StorySearchHit[],
	remaining: number,
	options: { priorTokenBudget?: number; query?: string; questions?: readonly string[] },
	visibleScenes: ReadonlyMap<string, string>,
) {
	// 从情节或接缝自动生成的词只负责补充。没有人额外提问时，优先交付承诺现场。
	const asked = Boolean(options.query?.trim() || options.questions?.length);
	const covered = new Set<number>();
	const all = hits.map((hit) => {
		const full = passage(asked ? aroundScene(hit) : hit);
		const core = passage(essential(hit));
		const scene = hit.referenceRole === "resolve";
		const groups = hit.questionIndices ?? [-1];
		const lead = asked && !scene && groups.some((i) => !covered.has(i));
		if (!scene) for (const i of groups) covered.add(i);
		return { full, core, scene, lead };
	});
	let allowance = 2400,
		scenes = 0;
	for (const { scene, lead, full, core } of all) {
		if (scene) {
			scenes += full.tokens;
			if (asked) allowance += full.tokens - core.tokens;
		}
		if (lead && full.hit.questionIndices) allowance += full.tokens;
	}
	const budget = Math.min(remaining, options.priorTokenBudget ?? Math.max(allowance, scenes));
	const selected = new Map<number, ReturnType<typeof passage>>();
	let tokens = 0;
	function place(i: number, part: ReturnType<typeof passage>) {
		const next = tokens + part.tokens - (selected.get(i)?.tokens ?? 0);
		if (next > budget) return false;
		selected.set(i, part);
		tokens = next;
		return true;
	}
	for (const [i, { scene, lead, core }] of all.entries()) if (scene || lead) place(i, core);
	for (const [i, { lead, full }] of all.entries()) if (lead) place(i, full);
	for (const [i, { scene, full }] of all.entries()) if (scene && (!asked || budget >= allowance)) place(i, full);
	// 没有另提问题时，先用余量把能读完的承诺现场读完。人物的反应或转述可能隔了几段。
	// 只接收检索时已截到接缝前的正文。同章多次变化可共用一段，长章放不下仍保留各自锚点。
	const complete = new Set<string>();
	if (!asked) {
		const byPath = Map.groupBy([...selected.entries()], ([, { hit }]) => hit.path);
		const expansions = [];
		for (const [path, items] of byPath) {
			const first = items[0];
			const excerpt = visibleScenes.get(path);
			if (!first || !excerpt || estimate(excerpt) > budget) continue;
			const [i, { hit }] = first;
			const whole = passage({ ...hit, excerpt, excerptRange: { start: 0, end: Array.from(excerpt).length } });
			const cost = whole.tokens - items.reduce((sum, [, item]) => sum + item.tokens, 0);
			expansions.push({ path, items, i, whole, cost });
		}
		for (const { path, items, i, whole, cost } of expansions.sort((a, b) => a.cost - b.cost)) {
			if (tokens + cost > budget) continue;
			for (const [key] of items) selected.delete(key);
			selected.set(i, whole);
			tokens += cost;
			complete.add(path);
		}
	}
	// 有明确问题时，先用约三分之二的可用篇幅保留靠前的完整现场。余下的位置看能补入多少问题细节。
	const sceneCost = all.reduce((sum, item, i) => sum + (item.scene ? (selected.get(i)?.tokens ?? 0) : 0), 0);
	const threshold = asked ? sceneCost + ((budget - sceneCost) * 2) / 3 : budget;
	const tail = [];
	for (const [i, { full, core }] of all.entries()) {
		if (complete.has(full.hit.path) || selected.has(i)) continue;
		if (tokens < threshold && place(i, full)) continue;
		if (!asked) place(i, core);
		else tail.push({ i, full, core });
	}
	const pick = asked && tail.length ? detailPicker(hits, options) : undefined;
	const choices = tail.map(({ i, full, core }) => {
		const detail = pick?.(full.hit);
		// 在补充摘录中，每多覆盖一个问题用词可提前一个位置。精排过的片段沿用模型顺序。
		const rank = full.hit.rerankScore === undefined ? i - (detail?.coverage ?? 0) : i;
		return { i, part: detail?.part ?? full, core, rank };
	});
	for (const { i, part, core } of choices.sort((a, b) => a.rank - b.rank)) if (!place(i, part)) place(i, core);
	for (const [i, { full }] of all.entries()) if (!complete.has(full.hit.path) && selected.has(i)) place(i, full);
	return { hits: [...selected].sort(([i], [j]) => i - j).map(([, part]) => part.hit), tokens, budget };
}
