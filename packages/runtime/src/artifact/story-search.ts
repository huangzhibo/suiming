import type { StorySearchRequest, StorySearchResult } from "@suiming/sdk";
import { parseStoryIndexYaml, parseTextIndex, parseYaml, sha256Hex, TARGET_DESIGN_KINDS } from "@suiming/story";
import { localStoryEmbedder, type StoryEmbedder } from "../model/story-embedding.js";
import { localStoryReranker, type StoryReranker } from "../model/story-reranker.js";
import { ArtifactError } from "./errors.js";
import { compareArtifactIdentities, copyArtifactIdentity, sameArtifactNamespace } from "./identity.js";
import type { ArtifactCandidate, ArtifactIdentity, ArtifactNamespace } from "./types.js";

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
	/** 写作时额外的已知事件与别名线索，仅在本次可见正文中排位。 */
	references?: ReadonlyMap<string, { weight: number; clue: string }>;
}
interface Document {
	path: string;
	identity: ArtifactIdentity;
	content: string;
	digest: string;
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
		result.push({ identity, path, content, digest: sha256Hex(content) });
	}
	if (cutoff && !located) throw new ArtifactError("story_text_not_found", `截止章节还没有正文 ${cutoff.textId}`);
	return result.sort((a, b) => compareArtifactIdentities(a.identity, b.identity));
}

interface Passage extends StorySearchTextRange {
	doc: Document;
	raw: string;
}
/** 保持对话上下文，优先从自然段或句末切。原文坐标包含空白、换行与非 BMP 字。 */
function passages(doc: Document): Passage[] {
	const points = Array.from(doc.content);
	const ranges: Passage[] = [];
	let start = 0;
	while (start < points.length) {
		let end = Math.min(points.length, start + 320);
		if (end < points.length)
			for (const breaks of ["\n", "。！？…"]) {
				let at = end;
				while (at > start + 120 && !breaks.includes(points[at - 1] ?? "")) at--;
				if (at > start + 120) {
					end = at;
					break;
				}
			}
		const raw = points.slice(start, end).join("");
		if (raw.trim()) ranges.push({ doc, start, end, raw });
		start = end;
	}
	return ranges;
}

function queryTerms(query: string) {
	const terms = new Set<string>([query]);
	for (const token of query.match(/[\p{Script=Han}]+|[\p{L}\p{N}_-]+/gu) ?? []) {
		if (token.length >= 2) terms.add(token);
		if (!/^\p{Script=Han}+$/u.test(token)) continue;
		const chars = Array.from(token);
		for (let i = 1; i < chars.length; i++) terms.add(chars.slice(i - 1, i + 1).join(""));
	}
	return [...terms];
}

function cosine(left: Float32Array, right: Float32Array) {
	if (!left.length || left.length !== right.length) throw new Error("Embedding dimensions differ");
	let dot = 0,
		l = 0,
		r = 0;
	for (const [i, x] of left.entries()) {
		const y = right[i] as number;
		dot += x * y;
		l += x * x;
		r += y * y;
	}
	const similarity = dot / Math.sqrt(l * r);
	if (!Number.isFinite(similarity)) throw new Error("Invalid embedding");
	return similarity;
}

function locate(content: string, query: string, offset: number): StorySearchTextRange | undefined {
	// 在原字串上定位。大小写折叠可能改变 UTF-16 长度。
	const match = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"), "iu").exec(content);
	if (!match) return;
	const start = offset + Array.from(content.slice(0, match.index)).length;
	return { start, end: start + Array.from(match[0]).length };
}

interface Ranked {
	part: Passage;
	score: number;
	terms: string[];
	channels: SearchChannel[];
	location?: StorySearchTextRange;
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

function rankWords(docs: Document[], query: string) {
	const terms = queryTerms(query.toLowerCase());
	const results: Ranked[] = [];
	const frequency = new Map<string, number>();
	for (const doc of docs) {
		const title = `${doc.path}\n${doc.identity.localId}`.toLowerCase();
		const exact = locate(doc.content, query, 0);
		const direct = title.includes(query.toLowerCase());
		for (const part of passages(doc)) {
			const raw = part.raw.toLowerCase();
			const identity = part.start === 0 && direct;
			const found = terms.filter((term) => raw.includes(term));
			for (const term of found) frequency.set(term, (frequency.get(term) ?? 0) + 1);
			const inside = exact && exact.start >= part.start && exact.start < part.end;
			const location = inside ? exact : found.length ? locate(part.raw, found[0] as string, part.start) : undefined;
			const channels: SearchChannel[] = [];
			if (inside || found.includes(terms[0] as string)) channels.push("literal");
			if (identity) channels.push("identity");
			if (found.length && !channels.includes("literal")) channels.push("lexical");

			results.push({
				part,
				score: 0,
				channels,
				terms: inside || identity ? [...new Set([query, ...found])] : found,
				...(location ? { location } : {}),
			});
		}
	}
	const words = (item: Ranked) =>
		item.terms.reduce((n, t) => n + Math.log(1 + results.length / (frequency.get(t) ?? 1)), 0);
	const lexical = results
		.filter((r) => r.terms.length)
		.map((r) => ({ r, weight: words(r) }))
		.sort((a, b) => b.weight - a.weight);
	for (const [index, { r }] of lexical.entries()) r.score += 1 / (10 + index);
	for (const item of results) {
		if (item.channels.includes("literal")) item.score += 2;
		if (item.channels.includes("identity")) item.score += 1;
	}
	return results;
}

/** 依赖指向一件事。用它的设计在关联章节内找原句，不给每章开头固定加分。 */
function rankReferences(ranked: Ranked[], references: NonNullable<SearchOptions["references"]>) {
	const groups = Map.groupBy(ranked, (item) => item.part.doc.identity.localId);
	for (const [id, { weight, clue }] of references) {
		const choices = groups.get(id);
		if (!choices?.length) continue;
		const words = queryTerms(clue.toLowerCase()).filter((term) => term.length === 2);
		// 同一场面往往跨数轮对白。只沿着与同一段设计持续对得上的原文展开，遇到支线切换便停。
		const density = choices.map(({ part }) => {
			const raw = part.raw.toLowerCase();
			return words.reduce((sum, term) => sum + Number(raw.includes(term)), 0) / Math.sqrt(raw.length);
		});
		let center = 0;
		for (let i = 1; i < choices.length; i++) {
			const rank = (index: number) => (density[index] ?? 0) + (choices[index]?.score ?? 0);
			if (rank(i) > rank(center)) center = i;
		}
		const best = choices[center];
		const high = density[center] ?? 0;
		if (!best || !high) continue;
		let { start, end } = best.part;
		for (let distance = 1, back = true, forward = true; back || forward; distance++) {
			const prev = choices[center - distance]?.part;
			const next = choices[center + distance]?.part;
			if (back && prev && end - prev.start <= 960 && (density[center - distance] ?? 0) >= high * 0.4)
				start = prev.start;
			else back = false;
			if (forward && next && next.end - start <= 960 && (density[center + distance] ?? 0) >= high * 0.4)
				end = next.end;
			else forward = false;
		}
		best.part = { doc: best.part.doc, start, end, raw: Array.from(best.part.doc.content).slice(start, end).join("") };
		best.channels.push("reference");
		best.score += weight;
	}
}

/** 只在同一份可见原文上融合排名。不同通道的分数不能当作同一概率相加。 */
async function rankSemantic(ranked: Ranked[], query: string, embedding: StoryEmbedder, signal?: AbortSignal) {
	const [question] = await embedding.encode([query], "query", signal);
	signal?.throwIfAborted();
	const vectors = await embedding.encode(
		ranked.map((r) => r.part.raw),
		"passage",
		signal,
	);
	if (!question || vectors.length !== ranked.length) throw new Error("Incomplete embedding batch");
	const ordered = ranked
		.map((r, index) => ({ r, similarity: cosine(question, vectors[index] as Float32Array) }))
		.filter(({ similarity }) => similarity > 0)
		.sort((a, b) => b.similarity - a.similarity);
	for (const [index, { r }] of ordered.entries()) {
		r.channels.push("semantic");
		r.score += 1 / (10 + index);
	}
}

function toHit(item: Ranked): StorySearchHit {
	const { part, location, channels } = item;
	const { doc, start } = part;
	// 完整引句有时跨过分块点，必须给出能在原文中复核的完整区间。
	const end = Math.max(part.end, location?.end ?? 0);
	const excerpt = end === part.end ? part.raw : Array.from(doc.content).slice(start, end).join("");
	const excerptRange = { start, end };
	const identityOnly = channels.includes("identity") && !location;
	return {
		identity: copyArtifactIdentity(doc.identity),
		path: doc.path,
		contentSha256: doc.digest,
		match: identityOnly ? "identity" : "content",
		matchedTerms: item.terms,
		channels,
		score: item.score,
		...(identityOnly ? {} : { range: location ?? excerptRange }),
		excerptRange,
		excerpt,
	};
}

const RERANK_POOL = 20;

/** 只换候选的位置。保留首轮的出处与分数，固定项和池外的名次不变。 */
async function rerankHits(
	hits: StorySearchHit[],
	query: string,
	ranker: StoryReranker,
	signal?: AbortSignal,
): Promise<StorySearchResult["rerank"]> {
	const movable = hits
		.slice(0, RERANK_POOL)
		.flatMap((hit, index) =>
			hit.channels.every((c) => c === "lexical" || c === "semantic") ? [{ hit, index }] : [],
		);
	if (movable.length < 2) return "skipped";
	let scores: number[];
	try {
		scores = await ranker.score(
			query,
			movable.map(({ hit }) => hit.excerpt),
			signal,
		);
	} catch {
		signal?.throwIfAborted();
		return "unavailable";
	}
	signal?.throwIfAborted();
	if (scores.length !== movable.length || movable.some((_, i) => !Number.isFinite(scores[i]))) return "unavailable";
	const order = movable
		.map(({ hit }, i) => ({ ...hit, rerankScore: scores[i] as number }))
		.sort((a, b) => b.rerankScore - a.rerankScore);
	for (const [i, { index }] of movable.entries()) hits[index] = order[i] as StorySearchHit;
	return "used";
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
	const docs = visibleDocuments(candidate, request);
	const ranked = request.mode === "literal" ? literalMatches(docs, query, limit) : rankWords(docs, query);
	let semantic: StorySearchResult["semantic"] = "off";
	if (request.mode === "hybrid" && ranked.length) {
		try {
			await rankSemantic(ranked, query, options.embedding ?? localStoryEmbedder(options.projectId), signal);
			semantic = "used";
		} catch {
			signal?.throwIfAborted();
			semantic = "unavailable";
		}
	}
	signal?.throwIfAborted();
	if (request.mode !== "literal" && options.references) rankReferences(ranked, options.references);
	const shouldRerank = request.rerank && request.mode !== "literal";
	const collect = shouldRerank ? Math.max(limit, RERANK_POOL) : limit;
	const hits: StorySearchHit[] = [];
	const count = new Map<string, number>();
	for (const item of ranked.filter((r) => r.score > 0).sort((a, b) => b.score - a.score)) {
		const path = item.part.doc.path;
		const used = count.get(path) ?? 0;
		if (
			request.mode !== "literal" &&
			(used >= 2 ||
				hits.some(
					(hit) =>
						hit.path === path && hit.excerptRange.start < item.part.end && item.part.start < hit.excerptRange.end,
				))
		)
			continue;
		count.set(path, used + 1);
		hits.push(toHit(item));
		if (hits.length >= collect) break;
	}
	const rerank = shouldRerank
		? await rerankHits(hits, query, options.reranker ?? localStoryReranker, signal)
		: request.rerank
			? "skipped"
			: "off";
	signal?.throwIfAborted();
	// 两次模型调用都可能让出执行权，返回前只需复核一次。
	if (rescan && (semantic !== "off" || shouldRerank)) {
		const latest = await rescan();
		signal?.throwIfAborted();
		const current = visibleDocuments(latest, request);
		if (
			candidate.baseRevisionId !== latest.baseRevisionId ||
			current.length !== docs.length ||
			docs.some((d, i) => d.digest !== current[i]?.digest || d.path !== current[i]?.path)
		) {
			throw new ArtifactError("search_input_changed", "检索期间稿本已经变化，请按新稿重查");
		}
	}
	return { basis, query, semantic, rerank, hits: hits.slice(0, limit) };
}
