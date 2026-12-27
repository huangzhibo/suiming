import { estimateTextTokens } from "@earendil-works/pi-ai/utils/estimate";
import type { StorySearchHit } from "../artifact/story-search.js";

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
	const cuts = [0];
	for (const [i, ch] of points.entries())
		if ("\n。！？…".includes(ch)) {
			let at = i + 1;
			while (at < points.length && "”’」』".includes(points[at] as string)) at++;
			cuts.push(at);
		}
	cuts.push(points.length);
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
	for (const [i, { full, core }] of all.entries())
		if (!complete.has(full.hit.path) && !selected.has(i) && !place(i, full)) place(i, core);
	for (const [i, { full }] of all.entries()) if (!complete.has(full.hit.path) && selected.has(i)) place(i, full);
	return { hits: [...selected].sort(([i], [j]) => i - j).map(([, part]) => part.hit), tokens, budget };
}
