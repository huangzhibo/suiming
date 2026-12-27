import type { StorySearchRequest, StorySearchResult } from "@suiming/sdk";
import { parseStoryIndexYaml, parseTextIndex, parseYaml, sha256Hex, TARGET_DESIGN_KINDS } from "@suiming/story";
import { localStoryEmbedder, type StoryEmbedder } from "../model/story-embedding.js";
import { localStoryReranker, type StoryReranker } from "../model/story-reranker.js";
import { ArtifactError } from "./errors.js";
import { compareArtifactIdentities, copyArtifactIdentity, sameArtifactNamespace } from "./identity.js";
import { type AuthorGuide, locateReferences, routeToText, type StoryReference } from "./story-navigation.js";
import {
	type StoryDocument as Document,
	excerpt,
	locate,
	matchedPhraseFrequency,
	overlap,
	type Passage,
	PassageIndex,
	RANK_OFFSET,
	reciprocalRanks,
} from "./story-passages.js";
import type { ArtifactCandidate, ArtifactNamespace } from "./types.js";

export type { StorySearchRequest, StorySearchResult };
export type StorySearchBasis = StorySearchResult["basis"];
export type StorySearchHit = StorySearchResult["hits"][number];
export type StorySearchTextRange = StorySearchHit["excerptRange"];
type SearchChannel = StorySearchHit["channels"][number];
export interface SearchOptions {
	embedding?: StoryEmbedder;
	reranker?: StoryReranker;
	projectId?: string;
	signal?: AbortSignal;
	rescan?: () => Promise<ArtifactCandidate>;
	/** 仅写作调用方持有的作者视角，普通正文截止查询不能自行补充。 */
	guide?: AuthorGuide;
	references?: readonly StoryReference[];
	/** 保留每次期待变化对应的实际定位，用于按最终交付的原文核对缺口。 */
	onResolution?: (ref: StoryReference, doc: Document, range: StorySearchTextRange) => void;
}
const decoder = new TextDecoder("utf-8", { fatal: true });
const excludedSourceKinds = new Set(["source-material", "source-input", "source-descriptor"]);
const targetKinds = new Set<string>([...TARGET_DESIGN_KINDS, "story-text"]);

/** 只解释目录。不得为一次受限检索先解析全书 Design、提取全书别名或把后文交给分词器。 */
function prefix(candidate: ArtifactCandidate, through: NonNullable<StorySearchRequest["through"]>) {
	const index = candidate.artifacts.find((item) => item.path === "text/index.yaml");
	const outline = candidate.artifacts.find((item) => item.path === "outline/story/index.yaml");
	const ids = index
		? parseTextIndex(parseYaml(decoder.decode(index.bytes), index.path)).map((ch) => ch.id)
		: outline
			? parseStoryIndexYaml(parseYaml(decoder.decode(outline.bytes), outline.path)).volumes.flatMap((v) => v.beatIds)
			: [];
	const end = ids.indexOf(through.textId);
	if (end < 0) throw new ArtifactError("story_text_not_found", `阅读目录中没有 ${through.textId}`);
	return new Set(ids.slice(0, end + 1));
}

function visibleDocuments(candidate: ArtifactCandidate, request: StorySearchRequest): Document[] {
	const namespace: ArtifactNamespace =
		request.sourceId === undefined ? { kind: "target" } : { kind: "source", sourceId: request.sourceId };
	const cutoff = request.through;
	if (cutoff && (namespace.kind !== "target" || request.kinds?.some((kind) => kind !== "story-text")))
		throw new ArtifactError("invalid_story_search", "阅读截止点只能用于本书正文");
	const allowed = cutoff ? prefix(candidate, cutoff) : undefined;
	const result: Document[] = [];
	let located = false;
	for (const { path, identity, bytes, mediaType } of candidate.artifacts) {
		if (!sameArtifactNamespace(namespace, identity.namespace)) continue;
		if (allowed && (identity.kind !== "story-text" || !allowed.has(identity.localId))) continue;
		if (namespace.kind === "source" && excludedSourceKinds.has(identity.kind)) continue;
		if (
			request.kinds
				? !request.kinds.includes(identity.kind)
				: namespace.kind === "target" && !targetKinds.has(identity.kind)
		)
			continue;
		if (!/^(text\/|application\/(yaml|json))/u.test(mediaType)) continue;
		let content = decoder.decode(bytes);
		if (cutoff && identity.localId === cutoff.textId) {
			located = true;
			if (cutoff.end !== undefined) {
				const points = Array.from(content);
				if (!Number.isSafeInteger(cutoff.end) || cutoff.end < 0 || cutoff.end > points.length)
					throw new ArtifactError("invalid_story_search", "截止位置超出原文范围");
				content = points.slice(0, cutoff.end).join("");
			}
		}
		if (!content.trim()) continue;
		result.push({ identity: copyArtifactIdentity(identity), path, content, digest: sha256Hex(content) });
	}
	if (cutoff && !located) throw new ArtifactError("story_text_not_found", `截止章节还没有正文 ${cutoff.textId}`);
	return result.sort((a, b) => compareArtifactIdentities(a.identity, b.identity));
}

interface Ranked {
	part: Passage;
	supplement?: boolean;
	score: number;
	terms: string[];
	channels: SearchChannel[];
	location?: StorySearchTextRange;
	scene?: StorySearchTextRange;
	referenceRole?: StoryReference["role"];
	questionIndices?: number[];
}

/** 用原字串逐次定位，不能把大小写、首尾空格或重复的出现位置折叠掉。 */
function literalMatches(docs: Document[], query: string, limit: number): Ranked[] {
	const matches: Ranked[] = [];
	const length = Array.from(query).length;
	for (const doc of docs) {
		let index = doc.content.indexOf(query);
		if (index < 0) continue;
		const points = Array.from(doc.content);
		let previous = 0;
		let position = 0;
		while (index >= 0) {
			position += Array.from(doc.content.slice(previous, index)).length;
			const location = { start: position, end: position + length };
			const start = Math.max(0, location.start - 80);
			const end = Math.min(points.length, location.end + 80);
			matches.push({
				part: { doc, start, end, raw: points.slice(start, end).join("") },
				score: 1,
				channels: ["literal"],
				terms: [query],
				location,
			});
			if (matches.length === limit) return matches;
			previous = index;
			index = doc.content.indexOf(query, index + 1);
		}
	}
	return matches;
}

// 一轮查找只构建一份语料。复用前按新稿重新枚举全部可见文档，不能用 revision 代替工作稿内容检查。
function sameInput(left: readonly Document[], right: readonly Document[]) {
	return (
		left.length === right.length &&
		left.every((a, i) => {
			const b = right[i];
			return (
				b && a.path === b.path && a.digest === b.digest && compareArtifactIdentities(a.identity, b.identity) === 0
			);
		})
	);
}

function cosine(a: Float32Array, b: Float32Array) {
	if (!a.length || a.length !== b.length) throw new Error("Embedding dimensions differ");
	let dot = 0,
		left = 0,
		right = 0;
	for (let i = 0; i < a.length; i++) {
		const x = a[i] as number,
			y = b[i] as number;
		dot += x * y;
		left += x * x;
		right += y * y;
	}
	const similarity = dot / Math.sqrt(left * right);
	if (!Number.isFinite(similarity)) throw new Error("Invalid embedding");
	return similarity;
}

async function semanticRanks(index: PassageIndex, queries: string[], embedding: StoryEmbedder, signal?: AbortSignal) {
	const questions = await embedding.encode(queries, "query", signal);
	signal?.throwIfAborted();
	const vectors = await embedding.encode(
		index.parts.map((p) => p.raw),
		"passage",
		signal,
	);
	if (questions.length !== queries.length || vectors.length !== index.parts.length)
		throw new Error("Incomplete embedding batch");
	return questions.map((q) => reciprocalRanks(vectors.map((v) => cosine(q, v))));
}

function candidates(
	index: PassageIndex,
	query: string,
	dense: Float64Array | undefined,
	guide: AuthorGuide | undefined,
) {
	const sparse = index.matches(query);
	const via = guide && routeToText(index, guide, query);
	// 换词后可能只剩一个具体细节。若同字只在约 2% 以内的可见篇章出现，最多增加一份语义分，
	// 补到单路首位为止。已经命中词组或多路强匹配的片段沿用原分数。
	const rare = new Map<string, boolean>();
	function unusual(word: string) {
		if (!rare.has(word)) rare.set(word, index.rarity(word) >= Math.log(50));
		return rare.get(word);
	}
	const items: Ranked[] = sparse.map(({ part, terms, lexical, chapter, identity, exact }, i) => {
		const semantic = dense?.[i] ?? 0;
		const channels: SearchChannel[] = [];
		if (exact) channels.push("literal");
		else if (lexical) channels.push("lexical");
		if (identity) channels.push("identity");
		if (semantic) channels.push("semantic");
		// 整章只补一部分票，保留未命中章级线索的原文入口。精确定位和身份独立优先。
		const base = lexical + semantic;
		const detail =
			semantic &&
			base < 1 / RANK_OFFSET &&
			part.doc.identity.kind === "story-text" &&
			terms.every((t) => Array.from(t).length === 1) &&
			terms.some(unusual)
				? Math.min(semantic, 1 / RANK_OFFSET - base)
				: 0;
		const score = base + detail + (base ? chapter * 0.2 : 0) + (exact ? 2 : 0) + (identity ? 1 : 0);
		return { part, terms, score, channels, ...(exact ? { location: exact } : {}) };
	});
	if (via) {
		for (const [j, group] of index.groups.entries()) {
			const chapter = via.ranks[j] ?? 0;
			let best: Ranked | undefined;
			for (const i of group) {
				const item = items[i] as Ranked;
				const alias = via.aliasIn(item.part.raw);
				if (alias) {
					item.terms.push(alias);
					item.score += 0.025;
					item.channels.push("navigation");
				}
				if (!best || best.score < item.score) best = item;
			}
			if (best && chapter) {
				best.score += chapter * 0.5;
				if (!best.channels.includes("navigation")) best.channels.push("navigation");
			}
		}
	}
	return items;
}

function toHit(item: Ranked): StorySearchHit {
	const { part, channels, terms, questionIndices } = item;
	const { doc } = part;
	const location = item.location ?? (terms[0] ? locate(part.raw, terms[0], part.start) : undefined);
	const start = item.scene?.start ?? part.start;
	const end = Math.max(item.scene?.end ?? part.end, location?.end ?? 0);
	const identityOnly = channels.includes("identity") && !location;
	const excerptRange = { start, end };
	return {
		identity: copyArtifactIdentity(doc.identity),
		path: doc.path,
		contentSha256: doc.digest,
		match: identityOnly ? "identity" : "content",
		matchedTerms: terms,
		channels,
		score: item.score,
		...(questionIndices ? { questionIndices } : {}),
		...(item.referenceRole ? { referenceRole: item.referenceRole } : {}),
		...(identityOnly ? {} : { range: location ?? { start: part.start, end: part.end } }),
		excerptRange,
		excerpt: start === part.start && end === part.end ? part.raw : excerpt(doc, excerptRange),
	};
}

const RERANK_POOL = 20;
export const pinned = (channels: readonly SearchChannel[]) =>
	channels.some((c) => c === "literal" || c === "identity" || c === "reference");

// 问答、转折可能落在多个命中之间。至少三段、且至少半章独立入选时，尝试在固定池内读完一章。
// 补读不能挤走原有的同章线索和保护项，也不能反过来给相邻线索加分。
function followScene(order: Ranked[]) {
	if (order.length <= RERANK_POOL) return order;
	const head = order.slice(0, RERANK_POOL);
	for (const [doc, leads] of Map.groupBy(head, (r) => r.part.doc)) {
		if (doc.identity.kind !== "story-text" || leads.length < 3) continue;
		const missing = order.slice(RERANK_POOL).filter((item) => item.part.doc === doc);
		if (!missing.length || missing.length > leads.length) continue;
		const start = RERANK_POOL - missing.length;
		if (head.slice(start).some((r) => r.part.doc === doc || pinned(r.channels))) continue;
		for (const item of missing) item.supplement = true;
		return [...order.slice(0, start), ...missing, ...order.slice(start).filter((item) => item.part.doc !== doc)];
	}
	return order;
}

// 原句可能在另一问题的可见区间里，引用也可能跨过已选段落。合并时保留原句的精确位置和最强的引用。
function combine(doc: Document, first: StorySearchHit, other: StorySearchHit) {
	const span = first.excerptRange;
	if (other.excerptRange.start < span.start || other.excerptRange.end > span.end) {
		span.start = Math.min(span.start, other.excerptRange.start);
		span.end = Math.max(span.end, other.excerptRange.end);
		first.excerpt = excerpt(doc, span);
	}
	const stronger =
		other.referenceRole === "resolve" ||
		(!first.referenceRole && other.referenceRole) ||
		(first.referenceRole === "prior" && other.referenceRole === "latest");
	if (!first.channels.includes("literal") && other.range && (other.channels.includes("literal") || stronger)) {
		first.match = "content";
		first.range = other.range;
	}
	if (stronger && other.referenceRole) first.referenceRole = other.referenceRole;
	first.channels = [...new Set([...first.channels, ...other.channels])];
	first.matchedTerms = [...new Set([...first.matchedTerms, ...other.matchedTerms])];
	if (other.questionIndices)
		first.questionIndices = [...new Set([...(first.questionIndices ?? []), ...other.questionIndices])];
}

// 原问题、前因、后果等各自排位，同一出处只占一个位置。重复的上下文靠后保留，不设每章硬上限。
function collect(orders: Ranked[][], limit: number) {
	const supplements = new Set<StorySearchHit>();
	const hits: StorySearchHit[] = [],
		deferred: StorySearchHit[] = [];
	const seen = new Map<string, StorySearchHit[]>();
	const cursors = orders.map(() => 0);
	let available = true;
	while (available && hits.length < limit) {
		available = false;
		for (const [j, order] of orders.entries()) {
			let pos = cursors[j] ?? 0;
			while (pos < order.length) {
				const item = order[pos++] as Ranked;
				const { doc, start, end } = item.part;
				const span = {
					start: item.scene?.start ?? start,
					end: Math.max(item.scene?.end ?? end, item.location?.end ?? 0),
				};
				const same = seen.get(doc.path) ?? [];
				const overlaps = same.filter((h) => overlap(span, h.excerptRange));
				const prior = overlaps[0];
				if (prior) {
					if (!pinned(item.channels)) continue;
					if (j) item.questionIndices = [j - 1];
					combine(doc, prior, toHit(item));
					for (const duplicate of overlaps.slice(1)) {
						combine(doc, prior, duplicate);
						hits.splice(hits.indexOf(duplicate), 1);
						same.splice(same.indexOf(duplicate), 1);
					}
					continue;
				}
				if (hits.length >= limit) break;
				if (j) item.questionIndices = [j - 1];
				const hit = toHit(item);
				if (item.supplement) supplements.add(hit);
				const repeated = !pinned(hit.channels) && same.some((h) => h.excerpt === hit.excerpt);
				if (repeated) {
					deferred.push(hit);
					continue;
				}
				same.push(hit);
				seen.set(doc.path, same);
				hits.push(hit);
				available = true;
				break;
			}
			cursors[j] = pos;
		}
	}
	for (const hit of deferred) {
		if (hits.length >= limit) break;
		const same = seen.get(hit.path) ?? [];
		if (same.some((h) => overlap(h.excerptRange, hit.excerptRange))) continue;
		same.push(hit);
		hits.push(hit);
	}
	return { hits, supplements };
}

// 单段短章没有相邻命中可交叉核对。只校正同一问题的首个候选，不挪动原句、引用或其他问题的名次。
// 同时有语义支持和辨识度高的词组，比许多分散的同字更适合作为阅读起点。
function preferShortAnswer(ordered: StorySearchHit[], standalone: ReadonlyMap<string, number>, dense: Float64Array) {
	if (ordered.length < 2 || !standalone.has(ordered[0]?.path ?? "")) return;
	const frequency = matchedPhraseFrequency(ordered);
	let best = 0,
		high = 0;
	for (const [i, hit] of ordered.entries()) {
		const slot = standalone.get(hit.path);
		if (slot === undefined) continue;
		let rarest = Infinity;
		for (const term of hit.matchedTerms) rarest = Math.min(rarest, frequency.get(term) ?? Infinity);
		const score = hit.score + ((dense[slot] ?? 0) * (1 + 1 / Math.sqrt(rarest))) / 2;
		if (score > high) {
			high = score;
			best = i;
		}
	}
	if (best) ordered.unshift(...ordered.splice(best, 1));
}

// 相邻段也独立入选时，场面比孤立的字词更值得先读。只调整池内同一问题的探索性位置。
function localOrder({ hits, supplements }: ReturnType<typeof collect>, index: PassageIndex, vectors?: Float64Array[]) {
	const standalone = new Map<string, number>();
	if (vectors)
		for (const [i, group] of index.groups.entries()) {
			const doc = index.docs[i];
			if (doc && group.length === 1 && group[0] !== undefined && doc.identity.kind === "story-text")
				standalone.set(doc.path, group[0]);
		}
	const groups = movableGroups(hits);
	for (const [question, slots] of groups) {
		const group = slots.filter(({ hit }) => !supplements.has(hit));
		const ordered = group
			.map(({ hit }) => {
				let support = 0;
				for (const { hit: other } of group)
					if (
						other.path === hit.path &&
						(other.excerptRange.end === hit.excerptRange.start ||
							hit.excerptRange.end === other.excerptRange.start)
					)
						support += other.score;
				return { hit, score: hit.score + support * 0.25 };
			})
			.sort((a, b) => b.score - a.score)
			.map(({ hit }) => hit);
		const dense = vectors?.[question];
		if (dense) preferShortAnswer(ordered, standalone, dense);
		group.forEach(({ index }, i) => {
			hits[index] = ordered[i] as StorySearchHit;
		});
	}
}
function movableGroups(hits: StorySearchHit[]) {
	const movable = hits.slice(0, RERANK_POOL).flatMap((hit, index) => (pinned(hit.channels) ? [] : [{ hit, index }]));
	return Map.groupBy(movable, ({ hit }) => (hit.questionIndices?.[0] ?? -1) + 1);
}

// 只在同一个问题的可移动位置之间比较。所有批次都成功后才写回，失败时保留整批首轮名次。
async function rerankHits(
	hits: StorySearchHit[],
	queries: string[],
	ranker: StoryReranker,
	signal?: AbortSignal,
): Promise<StorySearchResult["rerank"]> {
	const groups = movableGroups(hits);
	const output = [...hits];
	let changed = false;
	try {
		for (const [q, items] of groups) {
			if (items.length < 2) continue;
			const scores = await ranker.score(
				queries[q] as string,
				items.map(({ hit }) => hit.excerpt),
				signal,
			);
			signal?.throwIfAborted();
			if (scores.length !== items.length || scores.some((s) => !Number.isFinite(s))) return "unavailable";
			const order = items
				.map(({ hit }, i) => ({ ...hit, rerankScore: scores[i] as number }))
				.sort((a, b) => b.rerankScore - a.rerankScore);
			items.forEach(({ index }, i) => {
				output[index] = order[i] as StorySearchHit;
			});
			changed = true;
		}
	} catch {
		signal?.throwIfAborted();
		return "unavailable";
	}
	for (const [index, hit] of output.entries()) hits[index] = hit;
	return changed ? "used" : "skipped";
}

export async function searchStoryCandidate(
	candidate: ArtifactCandidate,
	basis: StorySearchBasis,
	request: StorySearchRequest,
	options: SearchOptions = {},
): Promise<StorySearchResult> {
	const { signal, rescan } = options;
	signal?.throwIfAborted();
	const query = request.mode === "literal" ? request.query : request.query.trim();
	const limit = request.limit ?? 10;
	if (!query.trim() || !Number.isSafeInteger(limit) || limit < 1 || limit > 100)
		throw new ArtifactError("invalid_story_search", "搜索词不能为空，条数应在 1 到 100 之间");
	const questions = request.questions?.map((q) => q.trim()) ?? [];
	if (questions.some((q) => !q) || (request.mode === "literal" && questions.length))
		throw new ArtifactError("invalid_story_search", "子问题不能为空，也不能和逐字查找同时使用");
	const docs = visibleDocuments(candidate, request);
	if (request.mode === "literal") {
		return {
			basis,
			query,
			semantic: "off",
			rerank: request.rerank ? "skipped" : "off",
			hits: literalMatches(docs, query, limit).map(toHit),
		};
	}
	const index = new PassageIndex(docs);
	const queries = [query, ...questions];
	let semantic: StorySearchResult["semantic"] = "off";
	let vectors: Float64Array[] | undefined;
	if (request.mode === "hybrid" && index.parts.length) {
		try {
			vectors = await semanticRanks(
				index,
				queries,
				options.embedding ?? localStoryEmbedder(options.projectId),
				signal,
			);
			semantic = "used";
		} catch {
			signal?.throwIfAborted();
			semantic = "unavailable";
		}
	}
	signal?.throwIfAborted();
	const orders = queries.map((q, i) => candidates(index, q, vectors?.[i], options.guide));
	if (options.references?.length) {
		for (const [i, ref] of locateReferences(index, options.references)) {
			const item = orders[0]?.[i];
			if (!item) continue;
			item.channels.push("reference");
			item.score += ref.role === "resolve" ? 1 : ref.role === "latest" ? 0.045 : 0.015;
			item.scene = ref.scene;
			item.referenceRole = ref.role;
			if (ref.role === "resolve") {
				const range = ref.anchor ?? ref.scene;
				item.location ??= range;
				for (const source of ref.resolves) options.onResolution?.(source, item.part.doc, range);
			}
		}
	}
	const sorted = orders.map((list) => list.filter((r) => r.score > 0).sort((a, b) => b.score - a.score));
	const batch = collect(vectors ? sorted.map(followScene) : sorted, Math.max(limit, RERANK_POOL));
	localOrder(batch, index, vectors);
	const { hits } = batch;
	const rerank = request.rerank
		? await rerankHits(hits, queries, options.reranker ?? localStoryReranker, signal)
		: "off";
	signal?.throwIfAborted();
	if (rescan && (semantic !== "off" || request.rerank)) {
		const latest = await rescan();
		signal?.throwIfAborted();
		if (candidate.baseRevisionId !== latest.baseRevisionId || !sameInput(docs, visibleDocuments(latest, request)))
			throw new ArtifactError("search_input_changed", "检索期间稿本已经变化，请按新稿重查");
	}
	return { basis, query, semantic, rerank, hits: hits.slice(0, limit) };
}
