import type { BoundDesign, ReadingChapter, StoryContract } from "@suiming/story";
import { excerpt, type PassageIndex, phrases, reciprocalRanks, type Span, units } from "./story-passages.js";

/** 写手已有的作者视角。不能由带 through 的正文查找自行补读设计。 */
export interface AuthorGuide {
	chapters: ReadonlyMap<string, string>;
	aliases: readonly (readonly string[])[];
}
export function authorGuide(book: BoundDesign, order: readonly ReadingChapter[]): AuthorGuide {
	const beats = new Map(book.story.beats.map((beat) => [beat.id, [beat.title, beat.text].filter(Boolean).join("\n")]));
	const chapters = new Map<string, string>();
	for (const ch of order) {
		const text = [ch.title, ...ch.beatIds.map((id) => beats.get(id))].filter(Boolean).join("\n");
		if (text) chapters.set(ch.id, text);
	}
	const aliases = [...book.characters, ...book.places, ...book.resources]
		.filter((x) => x.aliases.length)
		.map((x) => [x.name, ...x.aliases]);
	return { chapters, aliases };
}

/** 一次变化可分散在多章，选择最贴近该变化的现场。 */
export interface StoryReference {
	textIds: readonly string[];
	clue: string;
	role: "resolve" | "latest" | "prior";
	contract?: StoryContract;
	beatId?: string;
}

export function routeToText(index: PassageIndex, guide: AuthorGuide, query: string) {
	// 本名、单独询问的别名或带姓的称呼可直接展开。句中碰巧含有小名时，须在同段原文里另有线索佐证。
	const direct = new Set<string>();
	const incidental: { names: string[]; clues: string[] }[] = [];
	for (const group of guide.aliases) {
		const primary = group[0];
		if (!primary) continue;
		const found = group.filter((name) => query.includes(name));
		if (!found.length) continue;
		const other = group.filter((name) => !found.includes(name));
		const initial = Array.from(primary)[0];
		if (found.some((name) => name === primary || name === query || query.includes(`${initial}${name}`))) {
			for (const name of other) direct.add(name);
		} else {
			const rest = found.reduce((text, name) => text.replaceAll(name, " "), query);
			incidental.push({ names: other, clues: phrases(rest) });
		}
	}
	function aliasIn(raw: string) {
		for (const name of direct) if (raw.includes(name)) return name;
		for (const { names, clues } of incidental) {
			const alias = names.find((name) => raw.includes(name));
			if (!alias) continue;
			const folded = raw.toLowerCase();
			if (clues.some((word) => folded.includes(word))) return alias;
		}
	}
	const words = [...new Set([...phrases(query), ...direct])];
	const titles = index.docs.map((doc) => guide.chapters.get(doc.identity.localId)?.toLowerCase() ?? "");
	const scores = new Float64Array(titles.length);
	for (const word of words) {
		const matches = titles.flatMap((text, i) => (text.includes(word) ? [i] : []));
		const weight = Math.log((titles.length + 1) / (matches.length + 0.5));
		for (const i of matches) scores[i] = (scores[i] ?? 0) + weight;
	}
	const ranks = reciprocalRanks(scores);
	return { ranks, aliasIn };
}

export interface ReferenceMatch {
	role: StoryReference["role"];
	scene: Span;
	anchor?: Span;
	resolves: StoryReference[];
}
interface Resolution {
	block: number;
	clue: string;
}

// 同一承诺在几次推进里可能反复用到同一动作或物件。只用各次设计和对应原文共有的线索，按原文稀有度找出可单独核对的段落。
function echo(index: PassageIndex, scenes: Resolution[], matches: Map<number, ReferenceMatch>) {
	if (scenes.length < 2) return;
	const visible = scenes.flatMap(({ block, clue }) => {
		const match = matches.get(block),
			part = index.parts[block];
		if (!match || !part || match.resolves.length !== 1) return [];
		return [{ match, text: excerpt(part.doc, match.scene), clue }];
	});
	if (visible.length < 2) return;
	const common = ({ text, clue }: (typeof visible)[number]) => {
		const words = new Set(units(clue));
		return new Set(units(text).filter((t) => words.has(t)));
	};
	const shared = visible.map(common).reduce((a, b) => {
		for (const token of a) if (!b.has(token)) a.delete(token);
		return a;
	});
	// 各处都见得到的常用字不能单独据以缩短一个场面。
	for (const token of shared) if (index.rarity(token) < Math.LN2) shared.delete(token);
	if (shared.size < 2) return;
	for (const { match, text } of visible) {
		let start = match.scene.start,
			high = 0;
		for (const line of text.split("\n")) {
			const counts = new Map<string, number>();
			for (const t of units(line)) if (shared.has(t)) counts.set(t, (counts.get(t) ?? 0) + 1);
			const length = Array.from(line).length;
			if (counts.size >= 2) {
				let score = 0;
				for (const [word, n] of counts) score += index.rarity(word) * Math.sqrt(n);
				score /= Math.sqrt(length);
				if (score > high) {
					high = score;
					match.anchor = { start, end: start + length };
				}
			}
			start += length + 1;
		}
	}
}

function contractDetails(contract: StoryContract, words: readonly string[]) {
	const names = contract.subjects
		.filter((id) => id.startsWith("character:"))
		.map((id) => id.slice("character:".length).toLowerCase());
	const text = contract.body.toLowerCase();
	return words.filter((word) => text.includes(word) && !names.some((name) => name.includes(word)));
}

// 不让别的章、命中数或搜索排名决定哪个场面承担某个承诺。没有定位依据时交给写手补读。
export function locateReferences(index: PassageIndex, references: readonly StoryReference[]) {
	const result = new Map<number, ReferenceMatch>();
	const groups = new Map(index.docs.map((doc, i) => [doc.identity.localId, index.groups[i] as number[]]));
	const related = new Map<string, Resolution[]>();
	for (const reference of references) {
		const { textIds, clue, role, contract } = reference;
		const words = phrases(clue);
		// 同一情节可能写了几条支线。回应时单独比较期待与当时设计共有的细节，不让篇幅最长的支线主导定位。
		const focus = role === "resolve" && contract ? contractDetails(contract, words) : [];
		const weight = focus.length ? Math.sqrt(words.length / focus.length) : 0;
		let best = 0;
		let match: { block: number; scene: Span } | undefined;
		for (const id of textIds) {
			const group = groups.get(id);
			if (!group) continue;
			const density = group.map((i) => {
				const text = index.parts[i]?.raw.toLowerCase() ?? "";
				const relevant = focus.reduce((n, w) => n + Number(text.includes(w)), 0);
				const hits = words.reduce((n, w) => n + Number(text.includes(w)), 0);
				return (hits + (relevant >= 2 ? weight * relevant : 0)) / Math.sqrt(text.length);
			});
			const high = Math.max(...density);
			if (!(high > best)) continue;
			const center = density.indexOf(high);
			const block = group[center] as number;
			const part = index.parts[block];
			if (!part) continue;
			best = high;
			let { start, end } = part;
			// 只有正在回应的承诺需要跨块保留现场，普通引用在分配预算后再补邻文。
			if (role === "resolve") {
				for (let distance = 1, back = true, forward = true; back || forward; distance++) {
					const prev = index.parts[group[center - distance] ?? -1];
					const next = index.parts[group[center + distance] ?? -1];
					if (back && prev && end - prev.start <= 960 && (density[center - distance] ?? 0) >= high * 0.4)
						start = prev.start;
					else back = false;
					if (forward && next && next.end - start <= 960 && (density[center + distance] ?? 0) >= high * 0.4)
						end = next.end;
					else forward = false;
				}
			}
			match = { block, scene: { start, end } };
		}
		if (!match) continue;
		if (role === "resolve" && contract) {
			const scenes = related.get(contract.id) ?? [];
			if (!scenes.some((s) => s.block === match.block)) scenes.push({ block: match.block, clue });
			related.set(contract.id, scenes);
		}
		const prior = result.get(match.block);
		if (!prior || role === "resolve" || (prior.role === "prior" && role === "latest"))
			result.set(match.block, {
				role,
				scene: match.scene,
				resolves: role === "resolve" ? [...(prior?.resolves ?? []), reference] : [],
			});
	}
	for (const pair of related.values()) echo(index, pair, result);
	return result;
}
