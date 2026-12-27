import {
	type BoundDesign,
	CANDIDATE_REVISION,
	parseReviewFile,
	parseSourceNote,
	parseYaml,
	type ReviewFile,
	sha256Buffer,
	sha256Hex,
	TARGET_DESIGN_KINDS,
} from "@suiming/story";
import { beatDesign, readingBasis } from "./beat-design.js";
import { codePointCount } from "./code-points.js";
import { ArtifactError } from "./errors.js";
import { isSourceArtifactIdentity, isTargetArtifactIdentity } from "./identity.js";
import { sourceMaterialFromCandidate } from "./source-material.js";
import {
	chaptersOf,
	inspectStoryDesignCandidate,
	validateCompleteStoryTextCandidate,
} from "./story-design-validator.js";
import type { ArtifactCandidate, ProjectRevision } from "./types.js";

/**
 * 从版本历史派生的状态（[派生状态设计](../../../../docs/derived-evidence-design.md) 3.2）。
 * 这些函数只读 Canon 历史与当前候选，不落盘；通过 git 的历史读取面获取版本。
 */
export interface RevisionHistoryReader {
	/** 从创世到 head 的祖先链，最老的在前。 */
	history(): Promise<ProjectRevision[]>;
	/** 某个版本下每个作品文件的内容摘要；只要求同一实现内可比较。 */
	fileDigests(revisionId: string): Promise<ReadonlyMap<string, string>>;
	snapshot(revisionId: string): Promise<ArtifactCandidate>;
}

const decoder = new TextDecoder("utf-8", { fatal: true });
const DESIGN_KINDS = new Set<string>(TARGET_DESIGN_KINDS);

/** 每个在 head 里存在的路径最后一次变化所在的 revision。 */
export async function writtenAtMap(reader: RevisionHistoryReader, head: string): Promise<Map<string, string>> {
	const history = await reader.history();
	const index = history.findIndex((revision) => revision.id === head);
	if (index === -1) throw new ArtifactError("revision_not_found", `Revision not found: ${head}`);
	const written = new Map<string, string>();
	let previous: ReadonlyMap<string, string> = new Map();
	for (const revision of history.slice(0, index + 1)) {
		const digests = await reader.fileDigests(revision.id);
		for (const [path, digest] of digests) if (previous.get(path) !== digest) written.set(path, revision.id);
		for (const path of previous.keys()) if (!digests.has(path)) written.delete(path);
		previous = digests;
	}
	return written;
}

/** 必须复核的设计文件。时点依赖直接比较值，回读取材不在此列。 */
export function designClosurePaths(candidate: ArtifactCandidate, storyBeatId: string): string[] {
	const design = boundDesignOf(candidate);
	if (design === undefined) return designPaths(candidate).sort();
	const beat = design.story.beats.find((item) => item.id === storyBeatId);
	if (beat === undefined) return designPaths(candidate).sort();
	const read = beatDesign(design, beat);
	const paths = new Set<string>([
		beat.path,
		...read.prerequisites.map((item) => item.path),
		...read.identities.map((item) => item.entry.path),
		...read.world.map((entry) => entry.path),
		...read.contracts.map((item) => item.contract.path),
		...read.intents.map((intent) => intent.path),
	]);
	for (const artifact of candidate.artifacts)
		if (isTargetArtifactIdentity(artifact.identity) && artifact.identity.kind === "story-index")
			paths.add(artifact.path);
	return [...paths].sort();
}

/**
 * 一份候选只解析一次 Design：时效与审稿主体要对每个 Beat 取闭包，逐个解析时 231 篇正文的作品（《三国演义》前五十回）
 * 光 `suim status` 就要 44 秒——每篇正文把九百多个设计文件解析两遍。候选在派生计算里不被修改，按对象缓存即可。
 */
const boundDesigns = new WeakMap<ArtifactCandidate, BoundDesign | null>();
function boundDesignOf(candidate: ArtifactCandidate): BoundDesign | undefined {
	let design = boundDesigns.get(candidate);
	if (design === undefined) {
		try {
			design = inspectStoryDesignCandidate(candidate).design;
		} catch {
			design = null;
		}
		boundDesigns.set(candidate, design);
	}
	return design ?? undefined;
}

/** 章节与情节的映射也是创作决定。 */
function mappedBeats(candidate: ArtifactCandidate, textId: string) {
	return chaptersOf(candidate, boundDesignOf(candidate)).find((item) => item.id === textId)?.beatIds ?? [];
}
function basisOf(candidate: ArtifactCandidate) {
	const book = boundDesignOf(candidate);
	return book ? readingBasis(book, chaptersOf(candidate, book)) : undefined;
}
function textDesignPaths(candidate: ArtifactCandidate, textId: string) {
	const paths = mappedBeats(candidate, textId).flatMap((id) => designClosurePaths(candidate, id));
	const core = boundDesignOf(candidate)?.world.find((item) => item.id === "core");
	if (core) paths.push(core.path);
	for (const intent of basisOf(candidate)?.intents.get(textId) ?? []) paths.push(intent.path);
	return [...new Set(paths)];
}
export interface TextCurrency {
	textId: string;
	/** current：写成之后 Design 闭包没变，或变了但已复核（见 `reviewedIn`）；design-changed：变了，`changed` 列出哪些；unknown：历史或当前 Design 无法解析，时效不能确认；uncommitted：候选里还没提交。 */
	state: "current" | "design-changed" | "unknown" | "uncommitted" | "missing";
	writtenAt?: string;
	changed: string[];
	/** 写成之后闭包变过，这份正文审稿看过这一节正文与它现在的整个闭包、没指出这一节的问题：复核过。审稿 id。 */
	reviewedIn?: string;
}

interface DerivedCache {
	written: Map<string, string>;
	snapshots: Map<string, Promise<ArtifactCandidate>>;
	digests: Map<string, Promise<ReadonlyMap<string, string>>>;
}

async function cacheFor(reader: RevisionHistoryReader, head: string, cache?: DerivedCache): Promise<DerivedCache> {
	return cache ?? { written: await writtenAtMap(reader, head), snapshots: new Map(), digests: new Map() };
}

function snapshotOf(reader: RevisionHistoryReader, cache: DerivedCache, revisionId: string) {
	let pending = cache.snapshots.get(revisionId);
	if (pending === undefined) {
		pending = reader.snapshot(revisionId);
		cache.snapshots.set(revisionId, pending);
	}
	return pending;
}

function digestsOf(reader: RevisionHistoryReader, cache: DerivedCache, revisionId: string) {
	let pending = cache.digests.get(revisionId);
	if (pending === undefined) {
		pending = reader.fileDigests(revisionId);
		cache.digests.set(revisionId, pending);
	}
	return pending;
}

async function changedBetween(
	reader: RevisionHistoryReader,
	cache: DerivedCache,
	from: string,
	to: string,
	paths: Iterable<string>,
): Promise<string[]> {
	if (from === to) return [];
	const [before, after] = await Promise.all([digestsOf(reader, cache, from), digestsOf(reader, cache, to)]);
	return [...new Set(paths)].filter((path) => before.get(path) !== after.get(path)).sort();
}

/**
 * story index 对一篇正文起作用的只是它那一段：所在卷（id、标题）与故事顺序里的前一个、后一个 Beat。
 * 整份比 index.yaml 时，全书末尾加一节就让前面每篇正文都变成 design-changed（斗破 host 运行加一卷续写，
 * 原作 27 篇全黄）——连载式写法每加一节都这样，信号就没用了。解析不了时返回 undefined，按整份比。
 */
function indexEntry(candidate: ArtifactCandidate, storyBeatId: string): string | undefined {
	const index = candidate.artifacts.find(
		(artifact) => isTargetArtifactIdentity(artifact.identity) && artifact.identity.kind === "story-index",
	);
	if (index === undefined) return undefined;
	try {
		const parsed = parseYaml(decoder.decode(index.bytes), index.path) as {
			volumes?: { id?: unknown; title?: unknown; beat_ids?: unknown }[];
		};
		const order = (parsed.volumes ?? []).flatMap((volume) =>
			Array.isArray(volume.beat_ids) ? volume.beat_ids.map((beat) => ({ beat: String(beat), volume })) : [],
		);
		const at = order.findIndex((entry) => entry.beat === storyBeatId);
		const entry = order[at];
		if (entry === undefined) return undefined;
		return JSON.stringify([
			entry.volume.id,
			entry.volume.title,
			order[at - 1]?.beat ?? null,
			order[at + 1]?.beat ?? null,
		]);
	} catch {
		return undefined;
	}
}

/** 一份正文的 Design 时效：它最后一次提交时的 Design 闭包，与 head 下的同一闭包相比。 */
export async function textCurrency(
	reader: RevisionHistoryReader,
	head: string,
	candidate: ArtifactCandidate,
	textId: string,
	cache?: DerivedCache,
): Promise<TextCurrency> {
	const shared = await cacheFor(reader, head, cache);
	const path = `text/${textId}.md`;
	const present = candidate.artifacts.some(
		(artifact) =>
			isTargetArtifactIdentity(artifact.identity) &&
			artifact.identity.kind === "story-text" &&
			artifact.identity.localId === textId,
	);
	if (!present) return { textId, state: "missing", changed: [] };
	const writtenAt = shared.written.get(path);
	if (writtenAt === undefined) return { textId, state: "uncommitted", changed: [] };
	const then = await snapshotOf(reader, shared, writtenAt);
	if (!boundDesignOf(then) || !boundDesignOf(candidate)) return { textId, state: "unknown", writtenAt, changed: [] };
	const oldPaths = new Set(textDesignPaths(then, textId));
	const currentPaths = new Set(textDesignPaths(candidate, textId));
	const closure = new Set([...currentPaths, ...oldPaths]);
	const reasons = new Set(await changedBetween(reader, shared, writtenAt, head, closure));
	for (const file of closure) if (oldPaths.has(file) !== currentPaths.has(file)) reasons.add(file);
	// 一个章节可以对应多个情节，只点名进入值确实变化的使用处。
	const inputs = (snapshot: ArtifactCandidate) =>
		Map.groupBy(basisOf(snapshot)?.inputs(textId) ?? [], (item) => item.beatId);
	const oldInputs = inputs(then);
	const currentInputs = inputs(candidate);
	for (const id of new Set([...oldInputs.keys(), ...currentInputs.keys()])) {
		if (JSON.stringify(oldInputs.get(id)) === JSON.stringify(currentInputs.get(id))) continue;
		const event = boundDesignOf(candidate)?.story.beats.find((b) => b.id === id);
		if (event) reasons.add(event.path);
	}
	let changed = [...reasons];
	const ids = mappedBeats(candidate, textId);
	if (JSON.stringify(ids) !== JSON.stringify(mappedBeats(then, textId))) changed.push("text/index.yaml");
	const indexPath = candidate.artifacts.find(
		(artifact) => isTargetArtifactIdentity(artifact.identity) && artifact.identity.kind === "story-index",
	)?.path;
	if (indexPath !== undefined && changed.includes(indexPath)) {
		if (ids.every((id) => indexEntry(then, id) !== undefined && indexEntry(then, id) === indexEntry(candidate, id)))
			changed = changed.filter((path) => path !== indexPath);
	}
	if (changed.length > 0) {
		const reviewedIn = await confirmingReview(reader, shared, candidate, textId, indexPath);
		if (reviewedIn !== undefined) return { textId, state: "current", writtenAt, changed: [], reviewedIn };
	}
	return { textId, state: changed.length === 0 ? "current" : "design-changed", writtenAt, changed };
}

/**
 * Design 变了而正文不必改时的复核：一份正文审稿看过这一节正文与它**现在的**整个 Design 闭包（摘要都对得上），也没有
 * 意见落在这一节的正文或 Design 上，就算对照当前 Design 看过了。2026-10-21 原创长篇：补人物基底让第一卷五章变成
 * design-changed，Agent 逐章核过、明说不改字，又把五章放进一次正文审稿；正文不改，状态就一直挂着，Release 也会拦。
 * 复核的记录本来就是审稿文件自己（「等待影响分析、修订或复核」），不另设确认动作。story index 与 `textCurrency` 一样
 * 只比这一节的那一段：摘要对不上时，拿审稿首次进版本时的 index 比；审稿还没提交就不认。
 */
async function confirmingReview(
	reader: RevisionHistoryReader,
	cache: DerivedCache,
	candidate: ArtifactCandidate,
	textId: string,
	indexPath: string | undefined,
): Promise<string | undefined> {
	const textPath = `text/${textId}.md`;
	const closure = textDesignPaths(candidate, textId);
	if (candidate.artifacts.some((item) => item.path === "text/index.yaml")) closure.push("text/index.yaml");
	const now = subjectDigests(candidate, [textPath, ...closure]);
	const related = new Set(mappedBeats(candidate, textId));
	const beatPaths = new Set(
		candidate.artifacts
			.filter(
				(item) =>
					isTargetArtifactIdentity(item.identity) &&
					item.identity.kind === "story-beat" &&
					related.has(item.identity.localId),
			)
			.map((item) => item.path),
	);
	const reviews = candidate.artifacts
		.filter((artifact) => isTargetArtifactIdentity(artifact.identity) && artifact.identity.kind === "review")
		.sort((left, right) => right.path.localeCompare(left.path));
	for (const artifact of reviews) {
		let file: ReviewFile;
		try {
			file = parseReviewFile(decoder.decode(artifact.bytes), artifact.path);
		} catch {
			continue; // 解析不了的审稿由 check 报，不拿来复核
		}
		const review = { id: artifact.identity.localId, path: artifact.path };
		if (file.layer !== "text" || file.subjects.get(textPath) !== now.get(textPath)) continue;
		if (
			file.draft.findings.some(
				(finding) =>
					finding.anchor.kind === "artifact" &&
					(finding.anchor.path === textPath || beatPaths.has(finding.anchor.path)),
			)
		)
			continue;
		const mismatched = closure.filter((path) => file.subjects.get(path) !== now.get(path));
		if (mismatched.length === 0) return review.id;
		if (mismatched.length > 1 || mismatched[0] !== indexPath) continue;
		const committedAt = cache.written.get(review.path);
		if (committedAt === undefined) continue;
		const checked = await snapshotOf(reader, cache, committedAt);
		if (
			[...related].every(
				(id) => indexEntry(checked, id) !== undefined && indexEntry(checked, id) === indexEntry(candidate, id),
			)
		)
			return review.id;
	}
	return undefined;
}

/** head 下全部正文的时效，按故事顺序。 */
export async function textCurrencies(
	reader: RevisionHistoryReader,
	head: string,
	candidate: ArtifactCandidate,
	shared?: DerivedCache,
): Promise<TextCurrency[]> {
	const cache = await cacheFor(reader, head, shared);
	const result: TextCurrency[] = [];
	for (const { id } of chaptersOf(candidate, boundDesignOf(candidate)))
		result.push(await textCurrency(reader, head, candidate, id, cache));
	return result;
}

export interface CommittedReview {
	/** `review/<id>.md` 的 id。 */
	id: string;
	path: string;
	file: ReviewFile;
}

/** 当前候选里的全部审稿文件；解析不了的直接抛出，Checker 在提交时也会拦住它们。 */
export function reviewsIn(candidate: ArtifactCandidate): CommittedReview[] {
	return candidate.artifacts
		.filter((artifact) => isTargetArtifactIdentity(artifact.identity) && artifact.identity.kind === "review")
		.map((artifact) => {
			const path = artifact.path;
			return { id: artifact.identity.localId, path, file: parseReviewFile(decoder.decode(artifact.bytes), path) };
		})
		.sort((left, right) => left.id.localeCompare(right.id));
}

export interface ReviewCurrency {
	state: "current" | "stale";
	changed: string[];
	/** 实际比较的起点版本；`candidate` 审稿解析成它首次提交的版本，尚未提交时没有。 */
	revision?: string;
	reason?: string;
}

function designPaths(candidate: ArtifactCandidate): string[] {
	return candidate.artifacts
		.filter((artifact) => isTargetArtifactIdentity(artifact.identity) && DESIGN_KINDS.has(artifact.identity.kind))
		.map((artifact) => artifact.path);
}

function sourcePaths(candidate: ArtifactCandidate, sourceId: string): string[] {
	return candidate.artifacts
		.filter(
			(artifact) =>
				isSourceArtifactIdentity(artifact.identity, sourceId) && artifact.identity.kind !== "source-note",
		)
		.map((artifact) => artifact.path);
}

/**
 * 一份审稿的主体路径：正文层是阅读目录、实际受审章节与关联情节的 Design 闭包，design 层是整个 Design，
 * source 层是那个 Source 的抽取文件。写审稿时用它算摘要，判时效时用它算当前摘要，两边同一个函数。
 */
export function reviewSubjectPaths(
	candidate: ArtifactCandidate,
	layer: ReviewFile["layer"],
	scope: ReviewFile["scope"],
): string[] {
	const subject = new Set<string>();
	if (layer === "design") {
		for (const path of designPaths(candidate)) subject.add(path);
	} else if (layer === "source") {
		if (scope.kind !== "source") throw new ArtifactError("invalid_review_subject", "source 审稿没有 sourceId");
		for (const path of sourcePaths(candidate, scope.sourceId)) subject.add(path);
	} else {
		const requested = scope.kind === "texts" ? new Set(scope.textIds) : undefined;
		if (candidate.artifacts.some((item) => item.path === "text/index.yaml")) subject.add("text/index.yaml");
		for (const chapter of chaptersOf(candidate, boundDesignOf(candidate))) {
			if (requested && !requested.has(chapter.id)) continue;
			subject.add(`text/${chapter.id}.md`);
			for (const path of textDesignPaths(candidate, chapter.id)) subject.add(path);
		}
	}
	return [...subject].sort();
}

/** 候选里这些路径当前的内容摘要；不在候选里的路径不出现在结果里。 */
export function subjectDigests(candidate: ArtifactCandidate, paths: readonly string[]): Map<string, string> {
	const byPath = new Map(candidate.artifacts.map((artifact) => [artifact.path, artifact.bytes]));
	const digests = new Map<string, string>();
	for (const path of paths) {
		const bytes = byPath.get(path);
		if (!bytes) continue;
		const id = /^text\/(.+)\.md$/u.exec(path)?.[1];
		const inputs = id ? basisOf(candidate)?.inputs(id) : undefined;
		const content = sha256Buffer(bytes);
		// 正文主体还绑定它声明依赖的进入值，换过持有者的审稿不能复用。
		digests.set(path, `sha256:${inputs?.length ? sha256Hex(JSON.stringify([content, inputs])) : content}`);
	}
	return digests;
}

/**
 * 审稿的时效：**比内容，不比时间**。审稿 frontmatter 里记着审的时候每个主体文件的摘要，
 * 拿它与当前候选的同一批路径比，摘要不同、文件没了、或者出现了审稿时不存在的主体文件，都是 stale。
 *
 * 曾经按版本比（审稿文件首次出现的版本 → head）。2026-09-16 第一次真实对话证明那样必然漏判：
 * Agent 的自然循环是「审 → 按意见改 → 一次提交」，审稿与改过的正文落在同一个 revision，
 * 比较区间为空，一份引文都已不在正文里的审稿被判成 current
 * （[记录](../../../../docs/validation/2026-09-16-first-real-session/README.md)）。
 *
 * `reader` 只用来给 `revision`（展示用的标签：`candidate` 审稿解析成它进版本的那一版），不参与判定。
 */
export async function reviewCurrency(
	reader: RevisionHistoryReader,
	head: string,
	candidate: ArtifactCandidate,
	review: { path: string; file: ReviewFile },
	cache?: DerivedCache,
): Promise<ReviewCurrency> {
	const file = review.file;
	const shared = await cacheFor(reader, head, cache);
	const revision = file.revision === CANDIDATE_REVISION ? shared.written.get(review.path) : file.revision;
	const label = revision === undefined ? {} : { revision };
	return { ...reviewContentCurrency(candidate, file), ...label };
}

export function reviewContentCurrency(candidate: ArtifactCandidate, file: ReviewFile): ReviewCurrency {
	const { changed, reason } = reviewChanges(candidate, file);
	return {
		state: changed.length === 0 && reason === undefined ? "current" : "stale",
		changed,
		...(reason === undefined ? {} : { reason }),
	};
}

/** 审稿主体里内容变了的路径；主体本身算不出来（范围里的 Beat 没了）时给 reason。判定只比内容，不需要版本历史。 */
function reviewChanges(candidate: ArtifactCandidate, file: ReviewFile): { changed: string[]; reason?: string } {
	let paths: string[];
	try {
		paths = reviewSubjectPaths(candidate, file.layer, file.scope);
	} catch (error) {
		return { changed: [], reason: (error as Error).message };
	}
	const now = subjectDigests(candidate, paths);
	const changed = new Set<string>();
	for (const [path, digest] of file.subjects) if (now.get(path) !== digest) changed.add(path);
	// 审稿时不存在、现在成了主体的文件（新写的正文、新加的 Design）也让它过时。
	for (const path of now.keys()) if (!file.subjects.has(path)) changed.add(path);
	return { changed: [...changed].sort() };
}

/**
 * 候选里已经过时、也没被复审取代的审稿路径，过时的判定与 `reviewCurrency` 同一份。turn 结束的对账用它数「这一轮让几份
 * 审稿过时」：斗破留出第二次，Agent 回复「修订并复审」，最后一轮修改其实没再审（2026-10-19 补）。
 *
 * 同一层另有一份审稿看过它还在的全部主体、而且是当前的或者比它晚，它就算被取代，不数——一条「审 → 改 → 复审」的链只数
 * 最新那份。2026-10-21 原创长篇：审 → 改 → 复审通过，对账仍报第一份过时；后来设计又改了，同一条链上的三份设计审稿各数一次。
 * 先后看审稿 id：`composeReviewFile` 起的 id 是「层-时间-随机」，同一层里 id 大的晚。审稿面板里旧的照样是过时，这里只管
 * 对账。解析不了的审稿文件不算，那由 check 报。
 */
export function staleReviewPaths(candidate: ArtifactCandidate): Set<string> {
	const reviews: { path: string; file: ReviewFile; current: boolean }[] = [];
	for (const artifact of candidate.artifacts) {
		if (!isTargetArtifactIdentity(artifact.identity) || artifact.identity.kind !== "review") continue;
		try {
			const file = parseReviewFile(decoder.decode(artifact.bytes), artifact.path);
			const { changed, reason } = reviewChanges(candidate, file);
			reviews.push({ path: artifact.path, file, current: changed.length === 0 && reason === undefined });
		} catch {
			// 解析不了的审稿文件由 check 报，不在对账里数
		}
	}
	const present = new Set(candidate.artifacts.map((artifact) => artifact.path));
	const stale = new Set<string>();
	for (const review of reviews) {
		if (review.current) continue;
		const remaining = [...review.file.subjects.keys()].filter((path) => present.has(path));
		const superseded = reviews.some(
			(other) =>
				other !== review &&
				(other.current || other.path > review.path) &&
				other.file.layer === review.file.layer &&
				remaining.every((path) => other.file.subjects.has(path)),
		);
		if (!superseded) stale.add(review.path);
	}
	return stale;
}

export interface SourceCoverage {
	sourceId: string;
	materialCodePoints: number;
	/** 当前 `material.txt` 的 sha；笔记 frontmatter 的 `material_sha256` 要等于它才算数。 */
	materialSha256: string;
	/** 按 span 合并后的已读区间。 */
	covered: [number, number][];
	gaps: [number, number][];
	notes: { id: string; path: string; span: [number, number] }[];
}

/** notes 的 span 并集：只算 `material_sha256` 等于当前材料 sha 的笔记，材料换了旧笔记自然作废。 */
export function sourceCoverage(candidate: ArtifactCandidate, sourceId: string): SourceCoverage {
	const material = sourceMaterialFromCandidate(candidate, sourceId);
	const materialSha = sha256Buffer(material.artifact.bytes);
	const points = codePointCount(material.text);
	const notes = candidate.artifacts
		.filter(
			(artifact) =>
				isSourceArtifactIdentity(artifact.identity, sourceId) && artifact.identity.kind === "source-note",
		)
		.map((artifact) => {
			const path = artifact.path;
			return { id: artifact.identity.localId, path, note: parseSourceNote(decoder.decode(artifact.bytes), path) };
		})
		.filter((entry) => entry.note.materialSha256 === materialSha)
		.sort((left, right) => left.note.span.start - right.note.span.start || left.id.localeCompare(right.id));
	const covered: [number, number][] = [];
	for (const entry of notes) {
		const start = entry.note.span.start;
		const end = Math.min(entry.note.span.end, points);
		if (start >= end) continue;
		const last = covered.at(-1);
		if (last !== undefined && start <= last[1]) last[1] = Math.max(last[1], end);
		else covered.push([start, end]);
	}
	const gaps: [number, number][] = [];
	let cursor = 0;
	for (const [start, end] of covered) {
		if (start > cursor) gaps.push([cursor, start]);
		cursor = end;
	}
	if (cursor < points) gaps.push([cursor, points]);
	return {
		sourceId,
		materialCodePoints: points,
		materialSha256: materialSha,
		covered,
		gaps,
		notes: notes.map((entry) => ({
			id: entry.id,
			path: entry.path,
			span: [entry.note.span.start, entry.note.span.end],
		})),
	};
}

export interface ReleaseReadiness {
	publishable: boolean;
	blockers: string[];
	texts: TextCurrency[];
	/** 最近一份 current 的全书正文审稿，供作者选用。 */
	review?: { id: string; verdict: ReviewFile["draft"]["verdict"] };
}

/** 已采用版本的确定性发布条件。只给第一处待办，完整列表留给发布检查。 */
export function releaseSummary(readiness: ReleaseReadiness) {
	const { publishable, blockers, review } = readiness;
	return { publishable, ...(blockers[0] ? { blocker: blockers[0] } : {}), ...(review ? { review } : {}) };
}

/** 可发布要求正文完整且 current。可选审稿由发布者显式选择，不按 verdict 决定。 */
export async function releaseReadiness(
	reader: RevisionHistoryReader,
	head: string,
	candidate: ArtifactCandidate,
): Promise<ReleaseReadiness> {
	const blockers: string[] = [];
	try {
		validateCompleteStoryTextCandidate(candidate);
	} catch (error) {
		blockers.push(error instanceof Error ? error.message : String(error));
	}
	const cache = await cacheFor(reader, head);
	const texts = await textCurrencies(reader, head, candidate, cache);
	if (!texts.length) blockers.push("还没有可以发布的正文");
	for (const text of texts)
		if (text.state !== "current")
			blockers.push(`正文 ${text.textId} ${text.state}${text.changed.length ? `：${text.changed.join("、")}` : ""}`);
	let review: ReleaseReadiness["review"];
	const wholeBook = reviewsIn(candidate).filter(
		(item) => item.file.layer === "text" && item.file.scope.kind === "book",
	);
	// 最近写的排前面：同样 current 时取最新的一份。
	wholeBook.sort((left, right) => {
		const leftAt = cache.written.get(left.path) ?? "";
		const rightAt = cache.written.get(right.path) ?? "";
		return revisionOrder(rightAt, cache) - revisionOrder(leftAt, cache) || left.id.localeCompare(right.id);
	});
	for (const item of wholeBook) {
		const currency = reviewContentCurrency(candidate, item.file);
		if (currency.state === "current") {
			review = { id: item.id, verdict: item.file.draft.verdict };
			break;
		}
	}
	return { publishable: blockers.length === 0, blockers, texts, ...(review === undefined ? {} : { review }) };
}

function revisionOrder(revisionId: string, cache: DerivedCache): number {
	// written 里的 revision 只在祖先链上出现；用它在 map 里的插入顺序近似先后（同一 head 下稳定）。
	let index = 0;
	for (const value of new Set(cache.written.values())) {
		if (value === revisionId) return index;
		index += 1;
	}
	return -1;
}
