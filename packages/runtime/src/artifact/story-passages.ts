import type { ArtifactIdentity } from "./types.js";

export interface StoryDocument {
	path: string;
	identity: ArtifactIdentity;
	content: string;
	digest: string;
}

export interface Span {
	start: number;
	end: number;
}
export interface Passage extends Span {
	doc: StoryDocument;
	raw: string;
}

export function excerpt(doc: StoryDocument, span: Span): string {
	return Array.from(doc.content).slice(span.start, span.end).join("");
}

// 检索块只负责找位置。写作时另按证据范围读前后文，长对话可以跨过这里的分界。
function passages(content: string) {
	const points = Array.from(content);
	const result = [];
	for (let start = 0; start < points.length; ) {
		let end = Math.min(points.length, start + 320);
		if (end < points.length) {
			for (const breaks of ["\n", "。！？…"]) {
				let at = end;
				while (at > start + 120 && !breaks.includes(points[at - 1] ?? "")) at--;
				if (at > start + 120) {
					end = at;
					break;
				}
			}
		}
		const raw = points.slice(start, end).join("");
		if (raw.trim()) result.push({ start, end, raw, folded: raw.toLowerCase() });
		start = end;
	}
	return result;
}

export function units(content: string) {
	return content.toLowerCase().match(/\p{Script=Han}|(?:(?!\p{Script=Han})[\p{L}\p{N}_-])+/gu) ?? [];
}

export function phrases(text: string): string[] {
	const found = new Set<string>();
	for (const token of text.toLowerCase().match(/[\p{Script=Han}]+|[\p{L}\p{N}_-]+/gu) ?? []) {
		if (!/^\p{Script=Han}+$/u.test(token)) {
			found.add(token);
			continue;
		}
		const chars = Array.from(token);
		for (let i = 1; i < chars.length; i++) found.add(chars.slice(i - 1, i + 1).join(""));
	}
	return [...found];
}

// 每篇只缓存本篇的原始词频。换章、换截止点后，不能沿用原来全书的稀有度和平均长度。
function analyze(content: string) {
	const parts = passages(content);
	const postings = new Map<string, number[]>();
	const lengths = parts.map(({ folded }, i) => {
		const words = units(folded);
		for (const word of words) {
			const row = postings.get(word);
			if (!row) postings.set(word, [i, 1]);
			else if (row[row.length - 2] === i) row[row.length - 1] = (row[row.length - 1] as number) + 1;
			else row.push(i, 1);
		}
		return words.length;
	});
	const length = lengths.reduce((n, t) => n + t, 0);
	return { parts, postings, lengths, length };
}
type Table = ReturnType<typeof analyze>;

// 每个词只访问倒排表里的非零项。片段与整章各在当次可见集合中计算 BM25。
class BM25 {
	readonly #tables: readonly Table[];
	readonly #norms: number[];
	readonly #whole: boolean;
	readonly #idf = new Map<string, number>();
	constructor(tables: Table[], level: "document" | "passage") {
		this.#tables = tables;
		this.#whole = level === "document";
		const lengths = tables.flatMap((t) => (this.#whole ? [t.length] : t.lengths));
		const average = lengths.reduce((s, n) => s + n, 0) / lengths.length || 1;
		this.#norms = lengths.map((n) => 1.2 * (0.25 + (0.75 * n) / average));
	}
	idf(term: string) {
		const cached = this.#idf.get(term);
		if (cached !== undefined) return cached;
		let count = 0;
		for (const { postings } of this.#tables)
			count += this.#whole ? Number(postings.has(term)) : (postings.get(term)?.length ?? 0) / 2;
		const weight = Math.log((this.#norms.length + 1) / (count + 0.5));
		this.#idf.set(term, weight);
		return weight;
	}
	score(query: readonly string[], matched?: Set<string>[]) {
		const weights = new Float64Array(this.#norms.length);
		for (const term of query) {
			const idf = this.idf(term);
			let base = 0;
			for (const { postings, lengths } of this.#tables) {
				const row = postings.get(term);
				let total = 0;
				if (row)
					for (let j = 0; j < row.length; j += 2) {
						const i = base + (row[j] as number),
							freq = row[j + 1] as number;
						if (this.#whole) total += freq;
						else {
							matched?.[i]?.add(term);
							weights[i] = (weights[i] as number) + (idf * freq * 2.2) / (freq + (this.#norms[i] as number));
						}
					}
				if (total)
					weights[base] =
						(weights[base] as number) + (idf * total * 2.2) / (total + (this.#norms[base] as number));
				base += this.#whole ? 1 : lengths.length;
			}
		}
		return weights;
	}
}

/** 只比较本次命中的短语。同一个候选里的重复字词只算一次。 */
export function matchedPhraseFrequency(hits: readonly { matchedTerms: readonly string[] }[]) {
	const frequency = new Map<string, number>();
	for (const hit of hits)
		for (const term of new Set(hit.matchedTerms))
			if (Array.from(term).length > 1) frequency.set(term, (frequency.get(term) ?? 0) + 1);
	return frequency;
}

export const RANK_OFFSET = 10;
export function reciprocalRanks(scores: ArrayLike<number>) {
	const order = Array.from({ length: scores.length }, (_, i) => i).filter((i) => (scores[i] ?? 0) > 0);
	order.sort((a, b) => (scores[b] as number) - (scores[a] as number));
	const ranks = new Float64Array(scores.length);
	for (const [n, i] of order.entries()) ranks[i] = 1 / (RANK_OFFSET + n);
	return ranks;
}

export function locate(content: string, query: string, offset: number): Span | undefined {
	if (!/[^\p{Script=Han}\p{N}\p{P}\p{Z}]/u.test(query)) {
		const at = content.indexOf(query);
		if (at < 0) return;
		const start = offset + Array.from(content.slice(0, at)).length;
		return { start, end: start + Array.from(query).length };
	}
	// 大小写折叠可能改变 UTF-16 长度，区间必须来自原字串。
	const match = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"), "iu").exec(content);
	if (!match) return;
	const start = offset + Array.from(content.slice(0, match.index)).length;
	return { start, end: start + Array.from(match[0]).length };
}

export function overlap(a: Span, b: Span) {
	return a.start < b.end && b.start < a.end;
}

export interface QueryMatch {
	part: Passage;
	terms: string[];
	lexical: number;
	chapter: number;
	exact?: Span;
	identity: boolean;
}

// 只保留上次可见文档的分析。正文、身份和出处始终取自新枚举的文档，截断在分析之前。
let recent = new Map<string, ReturnType<typeof analyze>>();
export class PassageIndex {
	readonly docs: readonly StoryDocument[];
	readonly parts: Passage[] = [];
	readonly groups: number[][] = [];
	readonly #blocks: BM25;
	readonly #documents: BM25;
	readonly #raw: string[] = [];
	constructor(docs: readonly StoryDocument[]) {
		this.docs = docs;
		const next = new Map<string, ReturnType<typeof analyze>>();
		const data = docs.map((doc) => {
			const table = recent.get(doc.digest) ?? next.get(doc.digest) ?? analyze(doc.content);
			next.set(doc.digest, table);
			const group = [];
			for (const { start, end, raw, folded } of table.parts) {
				group.push(this.parts.length);
				this.parts.push({ doc, start, end, raw });
				this.#raw.push(folded);
			}
			this.groups.push(group);
			return table;
		});
		recent = next;
		this.#blocks = new BM25(data, "passage");
		this.#documents = new BM25(data, "document");
	}
	rarity(token: string) {
		return this.#documents.idf(token);
	}
	matches(query: string): QueryMatch[] {
		const folded = query.toLowerCase();
		const tokens = [...new Set(units(folded))];
		const hanOnly = tokens.every((t) => /^\p{Script=Han}$/u.test(t));
		const words = phrases(folded).map((word) => {
			const [first, second] = /^\p{Script=Han}{2}$/u.test(word) ? Array.from(word) : [];
			return { word, first, second };
		});
		const short = Array.from(folded).length <= 4;
		const matched = this.parts.map(() => new Set<string>());
		const sparse = this.#blocks.score(tokens, matched);
		// 整章只有一段时，章、段完全相同。相同证据不能再投一次票。
		const chapters = this.groups.some((g) => g.length > 1)
			? reciprocalRanks(this.#documents.score(tokens))
			: undefined;
		const matches: QueryMatch[] = [];
		const phraseFrequency = new Map<string, number>();
		for (const [index, doc] of this.docs.entries()) {
			const direct = doc.path.toLowerCase().includes(folded) || doc.identity.localId.toLowerCase().includes(folded);
			const first = locate(doc.content, query, 0);
			for (const i of this.groups[index] as number[]) {
				const part = this.parts[i] as Passage;
				const raw = this.#raw[i] as string;
				const exact =
					first && first.start >= part.start && first.start < part.end
						? first
						: raw.includes(folded)
							? locate(part.raw, query, part.start)
							: undefined;
				// 缺任一汉字就不必扫原文。字都在仍须核对相邻和次序，英文子串也须查原文。
				const seen = matched[i] as Set<string>;
				const terms: string[] = [];
				for (const { word, first, second } of words) {
					if (first && second && (!seen.has(first) || !seen.has(second))) continue;
					if (raw.includes(word)) terms.push(word);
				}
				for (const w of terms) phraseFrequency.set(w, (phraseFrequency.get(w) ?? 0) + 1);
				matches.push({
					part,
					terms,
					lexical: 0,
					chapter: this.groups[index]?.length === 1 ? 0 : (chapters?.[index] ?? 0),
					identity: direct && part.start === 0,
					...(exact ? { exact } : {}),
				});
			}
		}
		const ranks = reciprocalRanks(
			matches.map(({ terms, exact, identity }, i) => {
				if (short && !terms.length && !exact && !identity) return 0;
				const rarity = (word: string) => Math.log((matches.length + 1) / ((phraseFrequency.get(word) ?? 0) + 0.5));
				terms.sort((a, b) => rarity(b) - rarity(a));
				return (sparse[i] ?? 0) + terms.reduce((s, w) => s + rarity(w), 0) * 0.35;
			}),
		);
		for (const [i, m] of matches.entries()) {
			m.lexical = ranks[i] ?? 0;
			if (m.exact || m.identity) m.terms = [...new Set([query, ...m.terms])];
			else if (m.lexical && !m.terms.length) {
				const text = this.#raw[i] as string;
				m.terms = hanOnly ? [...(matched[i] as Set<string>)] : tokens.filter((t) => text.includes(t));
			}
		}
		return matches;
	}
}
