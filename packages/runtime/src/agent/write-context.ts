import {
	type BoundDesign,
	describeIntentTarget,
	intentCoversBeat,
	type ReadingChapter,
	type StateAssignment,
	type StoryBeat,
	sha256Buffer,
	sha256Hex,
	stateKey,
	verifyStoryText,
} from "@suiming/story";
import { beatDesign, readingBasis } from "../artifact/beat-design.js";
import { bodyCharCount } from "../artifact/code-points.js";
import { artifactIdentityKey, isTargetArtifactIdentity, targetArtifactIdentity } from "../artifact/identity.js";
import { chaptersOf, inspectStoryDesignCandidate } from "../artifact/story-design-validator.js";
import { authorGuide, type StoryReference } from "../artifact/story-navigation.js";
import {
	type SearchOptions,
	type StorySearchHit,
	type StorySearchTextRange,
	searchStoryCandidate,
} from "../artifact/story-search.js";
import type { ArtifactCandidate, ArtifactIdentity, CandidateArtifact } from "../artifact/types.js";
import { AgentError } from "./errors.js";
import { estimate, packEvidence, priorLine } from "./write-evidence.js";
import { type WriterHost, writerSystemPrompt } from "./writing-methods.js";

const decoder = new TextDecoder("utf-8", { fatal: true });
export type WriteTarget = string | { textId: string };
export interface WriteContextOptions
	extends Pick<SearchOptions, "projectId" | "signal" | "embedding" | "reranker" | "rescan"> {
	host?: WriterHost;
	query?: string;
	questions?: string[];
	/** 显式限制远处原文的估算 token，先扣除决定与接缝。 */
	priorTokenBudget?: number;
	mode?: "hybrid" | "lexical";
	rerank?: boolean;
	selection?: StorySearchTextRange;
	contextWindow?: number;
}
export interface CompiledWriteContext {
	textId: string;
	storyBeatIds: readonly string[];
	targetPath: string;
	systemPrompt: string;
	text: string;
	artifacts: ArtifactIdentity[];
	passages: { identity: ArtifactIdentity; range: StorySearchTextRange; contentSha256: string }[];
	previousStoryBeatId?: string;
	nextStoryBeatId?: string;
	priorTexts: StorySearchHit[];
	priorBudget: number;
	priorTokens: number;
	hasCurrentText: boolean;
}

export interface StoryTextCheck {
	passed: boolean;
	codePoints: number;
	failures: string[];
}

export function textArtifacts(candidate: ArtifactCandidate): Map<string, string> {
	const texts = new Map<string, string>();
	for (const artifact of candidate.artifacts) {
		if (!isTargetArtifactIdentity(artifact.identity) || artifact.identity.kind !== "story-text") continue;
		texts.set(artifact.identity.localId, decoder.decode(artifact.bytes));
	}
	return texts;
}

/**
 * 硬状态逐行打印，带作用域：客观、读者、人物各自知道什么是三件事。2026-10-02 之前只打 `subject.property = value`，
 * 读者与人物同时得知一个秘密时是两行一模一样的字，Writer 分不出谁知道。Write Context 与 frame 共用。
 */
export function renderState(state: ReadonlyMap<string, StateAssignment>): string {
	const scope = (value: string) =>
		value === "world" ? "客观" : value === "reader" ? "读者" : `人物 ${value.replace(/^character:/u, "")}`;
	const lines = [...state.values()]
		.map(
			(assignment) =>
				`${scope(assignment.scope)}：${assignment.subject}.${assignment.property} = ${JSON.stringify(assignment.value)}`,
		)
		.sort();
	return lines.length === 0 ? "（无硬状态）" : lines.join("\n");
}

/**
 * 覆盖这些 Beat 的 Intent 用 style_refs 选中的风格证据，按 Intent 顺序去重。写一节正文的 Writer 与审这段
 * 正文的 Reviewer 共用，两边看到的表达证据是同一份；没被选中的 reference 不是作品事实，谁都不默认带上。
 */
export function selectedStyleEvidence(
	candidate: ArtifactCandidate,
	book: BoundDesign,
	storyBeatIds: readonly string[],
	textIds?: readonly string[],
): CandidateArtifact[] {
	const ordinals = new Map(book.story.beats.map((beat) => [beat.id, beat.ordinal]));
	const beats = book.story.beats.filter((beat) => storyBeatIds.includes(beat.id));
	const ids = new Set<string>();
	const order = chaptersOf(candidate, book);
	const chapters =
		textIds ?? order.filter((ch) => ch.beatIds.some((id) => storyBeatIds.includes(id))).map((ch) => ch.id);
	const basis = readingBasis(book, order);
	const applicable = new Set(chapters.flatMap((id) => basis.intents.get(id) ?? []));
	for (const intent of book.intents)
		if (
			applicable.has(intent) ||
			intent.target.kind === "book" ||
			beats.some((beat) => intentCoversBeat(intent, beat, ordinals))
		)
			for (const id of intent.styleRefs) ids.add(id);
	return [...ids].flatMap((id) =>
		candidate.artifacts.filter(
			(item) =>
				isTargetArtifactIdentity(item.identity) &&
				item.identity.kind === "style-evidence" &&
				item.identity.localId === id,
		),
	);
}

/**
 * 前文各节标出正文与它那一节 Design 的字数，写手才能按这部作品自己的比例定篇幅：2026-10-18 斗破留出，写手只看得到前文多长、
 * 看不到那一节本来要写多少事，每个 Design 字写出约 8.3 字正文（原作 4.1）；标出之后降到 5.8 字（docs/validation/2026-10-18-doupo-length）。
 *
 * 2026-10-19 试过在这里加前文的平均段长（动笔前给数，照篇幅的经验），留出 13 节平均段长 31 → 37 字，原作 53，仍在旧配置
 * 32–47 的波动里，按判定撤掉：段落偏短不是缺数字（写入结果早就给段长），是模型自己的写法倾向（docs/validation/2026-10-19-old-skills-audit）。
 */
function lengthNote(text: string, beat?: StoryBeat): string {
	if (!beat) return `正文 ${bodyCharCount(text)} 字`;
	return `正文 ${bodyCharCount(text)} 字，这一节的 Design ${bodyCharCount(beat.text)} 字`;
}

/** Beat 是便利定位。跨章同一变化只在调用者给出实际章节后才确定写入路径。 */
function writerChapterIndex(order: readonly ReadingChapter[], target: WriteTarget) {
	if (typeof target !== "string" || target.startsWith("chapter-")) {
		const id = typeof target === "string" ? target : target.textId;
		const index = order.findIndex((item) => item.id === id);
		if (index === -1) throw new AgentError("story_text_not_found", `阅读目录中没有 ${id}`);
		return index;
	}
	const matching = order.filter((item) => item.beatIds.includes(target));
	const chapter = matching[0];
	if (!chapter) throw new AgentError("story_beat_not_found", `当前章节没有关联 ${target}，可直接给 textId`);
	if (matching.length > 1)
		throw new AgentError(
			"invalid_writer_scope",
			`${target} 关联多章，请指定 textId（${matching.map((c) => c.id).join("、")}）`,
		);
	return order.indexOf(chapter);
}

function uniqueByPath<T extends { path: string }>(items: T[]): T[] {
	return [...new Map(items.map((item) => [item.path, item])).values()];
}

function stateSection(
	book: BoundDesign,
	basis: ReturnType<typeof readingBasis>,
	chapter: ReadingChapter,
	beats: StoryBeat[],
) {
	const lines = [
		"## hard_state",
		"以下是设计投影。世界和人物按事件，读者按阅读顺序。跨章披露在末章计入，是否已写出须核对原文。仅列相关状态，未列出的值不能据此推断。",
	];
	const inputs = basis.inputs(chapter.id);
	for (const beat of beats) {
		const before = basis.state(beat.id, chapter.id, "before");
		const after = basis.state(beat.id, chapter.id, "after");
		const subjects = new Set([...beat.refs, ...beat.stateRefs]);
		const required = new Set(beat.usesState.map(stateKey));
		const relevant = new Map(
			[...before].filter(
				([key, a]) =>
					required.has(key) ||
					subjects.has(a.subject) ||
					subjects.has(a.scope) ||
					(typeof a.value === "string" && subjects.has(a.value)),
			),
		);
		const secrets = new Set(
			[...relevant.values()].filter((item) => item.subject.startsWith("secret:")).map((a) => a.subject),
		);
		for (const [key, item] of before) if (secrets.has(item.subject)) relevant.set(key, item);
		const changes = new Map<string, StateAssignment>();
		// 原子状态规则可能同时清空旧持有者或位置。直接比较重放结果，不能只看显式 changes。
		const declared = book.stateProjection.changes.find((item) => item.storyBeatId === beat.id)?.assignments;
		for (const [key, assignment] of after) {
			if (assignment.scope === "reader" && !declared?.includes(assignment)) continue;
			if (before.get(key)?.value !== assignment.value) changes.set(key, assignment);
		}
		lines.push(`### ${beat.id} 进入之前`, renderState(relevant));
		for (const input of inputs)
			if (input.beatId === beat.id && input.value === null)
				lines.push(`必要前提尚未知：${input.scope} ${input.subject}.${input.property}，须核对。`);
		lines.push("### 本节变化", changes.size ? renderState(changes) : "（无变化）");
	}
	if (!beats.length) lines.push("本章没有绑定事件，故事时点未知。");
	return lines.join("\n");
}

function intentSection(
	candidate: ArtifactCandidate,
	book: BoundDesign,
	chapter: ReadingChapter,
	artifacts: ArtifactIdentity[],
) {
	const intents = readingBasis(book, chaptersOf(candidate, book)).intents.get(chapter.id) ?? [];
	const lines = ["## intent_and_style"];
	for (const intent of intents) {
		artifacts.push(targetArtifactIdentity("intent", intent.id));
		lines.push(
			`### intent ${intent.id}（${intent.path}，${intent.appliesTo === "text" ? "正文 Intent" : "Design Intent"}，范围 ${describeIntentTarget(intent)}）`,
			intent.body.trim(),
		);
		if (intent.exactFragments.length)
			lines.push("必须逐字出现在范围正文中的片段：", ...intent.exactFragments.map((f) => `> ${f}`));
	}
	if (intents.every((intent) => !intent.exactFragments.length)) lines.push("本章范围没有必须逐字出现的 exact 片段。");
	for (const artifact of selectedStyleEvidence(candidate, book, chapter.beatIds, [chapter.id])) {
		artifacts.push(artifact.identity);
		lines.push(
			`### style ${artifact.identity.localId}（${artifact.path}，作者指定的文风依据，只学表达）`,
			decoder.decode(artifact.bytes).trim(),
		);
	}
	return lines.join("\n");
}

/** 盲评只读意图与样章，不构建写手上下文，也不接触留出正文。 */
export function intentAndStyle(candidate: ArtifactCandidate, beatId: string) {
	const book = inspectStoryDesignCandidate(candidate).design;
	const order = chaptersOf(candidate, book);
	return intentSection(candidate, book, order[writerChapterIndex(order, beatId)] as ReadingChapter, []);
}

/** 一个事件可能包括几条支线。用期待所涉的人物与物件先选相关段落，再回对应原文找现场。 */
function relatedClue(beat: StoryBeat, subjects: readonly string[]) {
	const names = subjects.map((ref) => ref.slice(ref.indexOf(":") + 1));
	const paragraphs = beat.text
		.split(/\n+/u)
		.map((text) => ({ text, count: names.filter((name) => text.includes(name)).length }));
	const best = Math.max(...paragraphs.map((p) => p.count));
	return paragraphs
		.filter((p) => p.count === best)
		.map((p) => p.text)
		.join("\n");
}

function decisions(
	candidate: ArtifactCandidate,
	book: BoundDesign,
	chapter: ReadingChapter,
	beats: StoryBeat[],
	artifacts: ArtifactIdentity[],
	texts: Map<string, string>,
) {
	const order = chaptersOf(candidate, book);
	const reads = beats.map((beat) => beatDesign(book, beat));
	const labels = beats.map((beat) => beat.id);
	const design = [
		"## target_story_design",
		`写作位置 text/${chapter.id}.md${chapter.title ? `「${chapter.title}」` : ""}。只写本章承担的部分。`,
	];
	if (!beats.length) design.push("按原稿直接续写，无需补设占位情节。");
	for (const beat of beats) {
		artifacts.push(targetArtifactIdentity("story-beat", beat.id));
		const volume = book.story.volumes.find((item) => item.id === beat.volumeId);
		design.push(
			`${beat.path}（顺序 ${beat.ordinal + 1} / ${book.story.beats.length}，${beat.volumeId}${volume?.title ? `「${volume.title}」` : ""}；Design ${bodyCharCount(beat.text)} 字）`,
			`refs: ${beat.refs.join(", ") || "无"}`,
			`contracts: open=[${beat.contracts.open.join(", ")}] advance=[${beat.contracts.advance.join(", ")}] resolve=[${beat.contracts.resolve.join(", ")}]`,
			beat.text.trim(),
		);
		const other = order.filter((ch) => ch.id !== chapter.id && ch.beatIds.includes(beat.id));
		if (other.length)
			design.push(`这一变化还关联 ${other.map((ch) => ch.id).join("、")}，按原文分清各章承担的部分。`);
	}
	const references: StoryReference[] = [];
	for (const beat of uniqueByPath(reads.flatMap((read) => read.prerequisites)).filter((b) => !labels.includes(b.id))) {
		artifacts.push(targetArtifactIdentity("story-beat", beat.id));
		const written = order.filter((ch) => ch.beatIds.includes(beat.id) && texts.get(ch.id)?.trim());
		if (written.length) references.push({ textIds: written.map((ch) => ch.id), clue: beat.text, role: "prior" });
		design.push(
			`### 必要前提 ${beat.path}（${written.length ? `有关联原文 ${written.map((c) => c.id).join("、")}，实现情况待核` : "只有设计，尚无原文"}）`,
			beat.text.trim(),
		);
	}
	const world = ["## world_in_force"];
	for (const entry of uniqueByPath([
		...book.world.filter((item) => item.id === "core"),
		...reads.flatMap((read) => read.world),
	])) {
		artifacts.push(targetArtifactIdentity("world", entry.id));
		world.push(`### world ${entry.id}（${entry.path}${entry.id === "core" ? "，全书公理" : ""}）`, entry.body.trim());
	}
	const seen = new Set<string>();
	const aliases: string[] = [];
	for (const { kind, entry, stateOnly } of reads
		.flatMap((read) => read.identities)
		.sort((a, b) => Number(a.stateOnly) - Number(b.stateOnly))) {
		if (seen.has(entry.path)) continue;
		seen.add(entry.path);
		artifacts.push(targetArtifactIdentity(kind, entry.id));
		const notes = [entry.path];
		if (entry.aliases.length) notes.push(`别名 ${entry.aliases.join("、")}`);
		if (stateOnly) notes.push("仅为核对本节硬状态引入");
		aliases.push(entry.name, ...entry.aliases);
		world.push(`### ${kind} ${entry.name}（${notes.join("，")}）`, entry.body.trim() || "（无基底）");
	}
	const lookahead = ["## authorial_lookahead"];
	for (const read of reads)
		for (const { phase, contract } of read.contracts) {
			artifacts.push(targetArtifactIdentity("story-contract", contract.id));
			lookahead.push(`### ${phase} ${contract.id}（${contract.path}）`);
			if (!seen.has(contract.path)) lookahead.push(contract.body.trim());
			seen.add(contract.path);
			// 写到回应处，既要能回到期待初建时的原话，也要看到最近一次推进。
			const previous = book.story.beats.filter(
				(beat) =>
					beat.ordinal < (beats[0]?.ordinal ?? 0) &&
					(beat.contracts.open.includes(contract.id) || beat.contracts.advance.includes(contract.id)),
			);
			for (const beat of previous) {
				const latest = beat === previous.at(-1);
				const opening = beat.contracts.open.includes(contract.id);
				const role = phase === "resolve" && (latest || opening) ? "resolve" : latest ? "latest" : "prior";
				const textIds = order.filter((ch) => ch.beatIds.includes(beat.id)).map((ch) => ch.id);
				if (textIds.length || role === "resolve")
					references.push({
						beatId: beat.id,
						textIds,
						role,
						contract,
						clue: opening ? beat.text : relatedClue(beat, contract.subjects),
					});
			}
		}
	if (lookahead.length === 1) lookahead.push("（本章没有关联期待）");
	const sections = [
		design.join("\n"),
		world.join("\n"),
		stateSection(book, readingBasis(book, order), chapter, beats),
		lookahead.join("\n"),
		intentSection(candidate, book, chapter, artifacts),
	];
	return { sections, references, aliases };
}
/**
 * 这一节的样章：覆盖它的 Intent 用 style_refs 选中的 reference/style/<id>.md。作者认定「这部书该这么写」的依据，
 * 前文质量参差或没有前文时，文风以它为准。读者口径的评委与写正文时的段长对照共用。
 */
export function styleEvidenceFor(
	candidate: ArtifactCandidate,
	storyBeatId: string,
): { id: string; path: string; text: string }[] {
	const book = inspectStoryDesignCandidate(candidate).design;
	return selectedStyleEvidence(candidate, book, [storyBeatId]).map((artifact) => ({
		id: artifact.identity.localId,
		path: artifact.path,
		text: decoder.decode(artifact.bytes).trim(),
	}));
}

/**
 * 紧挨着某个 Beat 的连续前文：按故事顺序往前取正文，遇到没有正文的节就停，超过 codePoints 时最早那节只留结尾。
 * 读者口径的评委用它判断「像不像这部书接着往下写」；Writer 可另行回读更远的原文。
 */
export function precedingStoryText(candidate: ArtifactCandidate, storyBeatId: string, codePoints: number): string {
	const book = inspectStoryDesignCandidate(candidate).design;
	const beats = book.story.beats;
	const target = beats.find((beat) => beat.id === storyBeatId);
	if (target === undefined)
		throw new AgentError("story_beat_not_found", `StoryBeat not found in the current Design: ${storyBeatId}`);
	const texts = textArtifacts(candidate);
	const parts: string[] = [];
	let remaining = codePoints;
	const order = chaptersOf(candidate, book);
	for (let ordinal = writerChapterIndex(order, target.id) - 1; ordinal >= 0 && remaining > 0; ordinal -= 1) {
		const beat = order[ordinal];
		const text = beat === undefined ? undefined : texts.get(beat.id)?.trim();
		if (text === undefined || text.length === 0) break;
		const points = Array.from(text);
		if (points.length <= remaining) {
			parts.unshift(text);
			remaining -= points.length;
		} else {
			parts.unshift(`……${points.slice(points.length - remaining).join("")}`);
			remaining = 0;
		}
	}
	return parts.join("\n\n");
}

/** 取两端连续原文。优先停在自然段，其次句尾，极长无标点段落按码点截断。 */
function boundary(points: string[], from: number, limit: number, direction: -1 | 1) {
	const edge = direction === 1 ? points.length : 0;
	if (Math.abs(edge - from) <= limit) return edge;
	const far = from + direction * limit;
	for (const breaks of ["\n", "。！？…"]) {
		for (let pos = far; Math.abs(pos - from) > limit * 0.65; pos -= direction)
			if (breaks.includes(points[pos - 1] ?? "")) return pos;
	}
	return far;
}

function adjacent(
	order: readonly ReadingChapter[],
	at: number,
	texts: Map<string, string>,
	beats: StoryBeat[],
	selection: StorySearchTextRange | undefined,
	artifacts: ArtifactIdentity[],
	passages: CompiledWriteContext["passages"],
) {
	const chapter = order[at] as ReadingChapter;
	const current = texts.get(chapter.id);
	const body = Array.from(current ?? "");
	const around = selection ?? { start: 0, end: body.length };
	if (
		selection &&
		(!current ||
			![around.start, around.end].every(Number.isSafeInteger) ||
			around.start < 0 ||
			around.start > around.end ||
			around.end > body.length)
	)
		throw new AgentError("invalid_writer_scope", "选段应在已有章内，起止位置用 Unicode 码点表示");
	const get = (id: string, points: string[], start: number, end: number) => {
		const identity = targetArtifactIdentity("story-text", id);
		artifacts.push(identity);
		if (end > start)
			passages.push({ identity, range: { start, end }, contentSha256: sha256Hex(texts.get(id) ?? "") });
		return points.slice(start, end).join("");
	};
	const incoming: string[] = [];
	const previousText: string[] = [];
	const outgoing: string[] = [];
	let through: { textId: string; end: number } | undefined;
	const left = boundary(body, around.start, 1600, -1);
	const right = boundary(body, around.end, 600, 1);
	if (selection && left > 0) through = { textId: chapter.id, end: left };
	const previous = order[at - 1];
	if (left === 0) {
		let remaining = 1600 - around.start;
		for (let i = at - 1; i >= 0 && remaining > 0; i--) {
			const item = order[i] as ReadingChapter;
			const text = texts.get(item.id);
			if (!text?.trim()) {
				incoming.unshift(`（previous ${item.id} 尚无正文，接缝在此中断）`);
				break;
			}
			const points = Array.from(text);
			const start = boundary(points, points.length, remaining, -1);
			const beat = item.beatIds.length === 1 ? beats.find((b) => b.id === item.beatIds[0]) : undefined;
			const tail = get(item.id, points, start, points.length);
			previousText.unshift(tail);
			incoming.unshift(
				`### previous text/${item.id}.md（直接续写表面；${lengthNote(text, beat)}）`,
				(start ? `仅末段 [${start},${points.length})\n` : "") + tail,
			);
			remaining -= points.length - start;
			if (start) {
				through = { textId: item.id, end: start };
				break;
			}
		}
		if (!previous && around.start === 0) incoming.push("（这是第一章，没有 previous）");
	}
	if (around.start > left)
		incoming.push(`### 选段之前 [${left},${around.start})`, get(chapter.id, body, left, around.start));
	if (current !== undefined) {
		incoming.push(
			`### current text/${chapter.id}.md（${selection ? `选段 [${around.start},${around.end})，保留其余原文` : "待修正文"}）`,
			get(chapter.id, body, around.start, around.end),
		);
	} else incoming.push(`### current text/${chapter.id}.md`, "（尚无正文）");
	if (right > around.end)
		outgoing.push(`### 选段之后 [${around.end},${right})`, get(chapter.id, body, around.end, right));
	const next = order[at + 1];
	if (next && right === body.length && right - around.end < 600) {
		const points = Array.from(texts.get(next.id) ?? "");
		const end = boundary(points, 0, 600 - (right - around.end), 1);
		if (end) outgoing.push(`### text/${next.id}.md 开头（只用于自然接入）[0,${end})`, get(next.id, points, 0, end));
		else outgoing.push(`（${next.id} 尚无正文）`);
	}
	if (!through) {
		const included = new Set(passages.map((item) => item.identity.localId));
		const earlier = order.slice(0, at).findLast((item) => !included.has(item.id) && texts.has(item.id));
		if (earlier) through = { textId: earlier.id, end: Array.from(texts.get(earlier.id) ?? "").length };
	}
	const seed = Array.from([...previousText, body.slice(left, around.end).join("")].join("\n").trim())
		.slice(-120)
		.join("");
	return {
		through,
		seed,
		sections: [
			`## outgoing_story_text_boundary\n${outgoing.join("\n") || "（后文尚无正文）"}`,
			`## immediate_story_text_input\n${incoming.join("\n")}`,
		],
	};
}

// 同一稿本上常会连续追问或只动正文。只复用最近一次写作的设计绑定，不复用正文、选段、接缝或取材结果。
// 每次对当次可读的设计、目录、样章和审稿逐项核对。不能按 revision 或候选对象地址复用工作稿。
let lastDesign: { key: string; book: BoundDesign } | undefined;
function writingDesign(candidate: ArtifactCandidate) {
	const key = JSON.stringify(
		candidate.artifacts
			.filter((a) => isTargetArtifactIdentity(a.identity) && a.identity.kind !== "story-text")
			.map((a) => [a.path, artifactIdentityKey(a.identity), sha256Buffer(a.bytes)]),
	);
	if (lastDesign?.key !== key) lastDesign = { key, book: inspectStoryDesignCandidate(candidate).design };
	return lastDesign.book;
}

function manuscript(candidate: ArtifactCandidate) {
	return new Map(
		candidate.artifacts
			.filter((item) => isTargetArtifactIdentity(item.identity) && item.identity.kind !== "review")
			.map((item) => [item.path, sha256Buffer(item.bytes)]),
	);
}

/** 明确决定和接缝先占窗口，检索只分配余量。正文仅作本次参考，不注册新的复核依赖。 */
export async function compileWriteContext(
	input: ArtifactCandidate,
	target: WriteTarget,
	options: WriteContextOptions = {},
): Promise<CompiledWriteContext> {
	options.signal?.throwIfAborted();
	const candidate = { ...input };
	const book = writingDesign(candidate);
	const order = chaptersOf(candidate, book);
	const at = writerChapterIndex(order, target);
	const chapter = order[at] as ReadingChapter;
	const beats = chapter.beatIds
		.map((id) => book.story.beats.find((beat) => beat.id === id))
		.filter((beat) => beat !== undefined);
	const texts = textArtifacts(candidate);
	const artifacts: ArtifactIdentity[] = [];
	const passages: CompiledWriteContext["passages"] = [];
	const { sections, references, aliases } = decisions(candidate, book, chapter, beats, artifacts, texts);
	const seams = adjacent(order, at, texts, book.story.beats, options.selection, artifacts, passages);
	const systemPrompt = writerSystemPrompt(options.host ?? "engine");
	const opening = [systemPrompt, ...sections, ...seams.sections].join("\n\n");
	// 留给工具、生成和会话的空间沿用委派预算，实际请求仍由 Pi 核算。
	const window =
		options.contextWindow === undefined ? Number.POSITIVE_INFINITY : Math.floor(options.contextWindow * 0.6);
	const remaining = window - estimate(opening);
	if (remaining < 0)
		throw new AgentError(
			"write_context_too_large",
			"当前范围的明确决定与原文已超过写作窗口，请缩小选段或分段核对后再写。没有省略保护项。",
		);
	const questions = options.questions?.map((q) => q.trim()) ?? [];
	if (questions.some((q) => !q)) throw new AgentError("invalid_writer_scope", "取材的子问题不能为空。");
	if (
		options.priorTokenBudget !== undefined &&
		(!Number.isSafeInteger(options.priorTokenBudget) || options.priorTokenBudget < 0)
	)
		throw new AgentError("invalid_writer_scope", "远处原文预算须为非负整数。");
	let candidates: StorySearchHit[] = [];
	const locations = new Map<StoryReference, { textId: string; range: StorySearchTextRange }>();
	const visibleScenes = new Map<string, string>();
	const prior = ["## prior_story_text"];
	const seed =
		[...beats.map((b) => b.title ?? ""), ...aliases, ...beats.map((b) => b.text)].join(" ").trim() || seams.seed;
	const query = options.query?.trim() || Array.from(seed).slice(0, 240).join("") || questions.join(" ");
	if (seams.through && remaining > 0 && options.priorTokenBudget !== 0 && query) {
		const before =
			options.rescan && (options.mode === "hybrid" || options.rerank) ? manuscript(candidate) : undefined;
		const result = await searchStoryCandidate(
			candidate,
			{ kind: "checkout", projectRevisionId: candidate.baseRevisionId },
			{
				query,
				...(questions.length ? { questions } : {}),
				through: seams.through,
				mode: options.mode ?? "lexical",
				...(options.rerank ? { rerank: true } : {}),
				limit: options.query?.trim() || questions.length ? Math.min(100, 20 + questions.length * 2) : 12,
			},
			{
				references,
				onResolution: (ref, doc, range) => {
					locations.set(ref, { textId: doc.identity.localId, range });
					visibleScenes.set(doc.path, doc.content);
				},
				guide: authorGuide(book, order),
				...(options.reranker ? { reranker: options.reranker } : {}),
				...(options.embedding ? { embedding: options.embedding } : {}),
				...(options.projectId ? { projectId: options.projectId } : {}),
				...(options.signal ? { signal: options.signal } : {}),
			},
		);
		if (before && options.rescan) {
			const latest = await options.rescan();
			options.signal?.throwIfAborted();
			const after = manuscript(latest);
			if (
				candidate.baseRevisionId !== latest.baseRevisionId ||
				before.size !== after.size ||
				[...before].some(([path, digest]) => after.get(path) !== digest)
			)
				throw new AgentError("search_input_changed", "读取写作依据期间稿本发生变化，请重新取材");
		}
		if (result.semantic === "unavailable") prior.push("本地语义检索不可用，仅按词和关联召回。");
		if (result.rerank === "used") prior.push("已用本地精排，仍需核对原文。");
		if (result.rerank === "unavailable") prior.push("本地精排不可用，保留原排序。");
		if (result.rerank === "skipped") prior.push("可比较的片段不足，已跳过精排。");
		// 短稿每个候选都只有几句话，无需扩大取材范围来找可裁的长片段。
		candidates = result.hits.every((h) => h.excerptRange.end <= 100)
			? result.hits.slice(0, 12 + questions.length * 2)
			: result.hits;
	} else if (options.rerank) prior.push("没有可供精排的片段。");
	// 同一章可能承担多次变化。已带入的现场必须含有该次变化的锚点，不能只按章节销账。
	const gaps = references.filter(
		(ref) =>
			ref.role === "resolve" &&
			!(
				ref.textIds.length &&
				ref.textIds.every((id) =>
					passages.some(
						(p) =>
							p.identity.localId === id &&
							p.range.start === 0 &&
							p.range.end === Array.from(texts.get(id) ?? "").length,
					),
				)
			),
	);
	function render(hits: StorySearchHit[]) {
		const lines = [...prior, ...hits.map(priorLine)];
		if (hits.length < candidates.length) lines.push("其余候选未展开，可按问题补读。");
		for (const [i, question] of questions.entries()) {
			const leads = hits.filter((h) => h.questionIndices?.includes(i));
			lines.push(
				`待核对「${question}」：${leads.length ? leads.map((h) => `${h.path} [${h.excerptRange.start},${h.excerptRange.end})`).join("、") : "未带入对应线索，请补读"}`,
			);
		}
		for (const ref of gaps) {
			const at = locations.get(ref);
			if (
				at &&
				hits.some(
					(h) =>
						h.identity.localId === at.textId &&
						h.excerptRange.start <= at.range.start &&
						h.excerptRange.end >= at.range.end,
				)
			)
				continue;
			const hint = ref.textIds.length ? `请在可读范围内补读 ${ref.textIds.join("、")}` : "没有关联章节";
			lines.push(`期待 ${ref.contract?.id} 在 ${ref.beatId} 的关联现场未带入，${hint}。`);
		}
		if (!hits.length) lines.push(seams.through ? "未补入远处原文，不能据此判定没有关联。" : "（没有更早的相关正文）");
		return [...sections, lines.join("\n"), ...seams.sections].join("\n\n");
	}
	let packed = packEvidence(candidates, remaining, options, visibleScenes);
	let text = render(packed.hits);
	// 显式子问题、补读提示和分隔符也会占窗口。每次缩减都小于已经实际选中的用量，只重新选段，不重复检索。
	while (Number.isFinite(window)) {
		const over = estimate(`${systemPrompt}\n\n${text}`) - window;
		if (over <= 0) break;
		if (!packed.tokens)
			throw new AgentError("write_context_too_large", "写作依据和回查提示已超过窗口，请缩小选段或分开提问。");
		packed = packEvidence(candidates, Math.max(0, packed.tokens - over), options, visibleScenes);
		text = render(packed.hits);
	}
	const priorTexts = packed.hits.map((hit) => {
		const { identity, excerptRange: range } = hit;
		const contentSha256 = sha256Hex(texts.get(identity.localId) ?? "");
		passages.push({ identity, range, contentSha256 });
		artifacts.push(identity);
		return { ...hit, contentSha256 };
	});
	const previous = order[at - 1]?.beatIds;
	const next = order[at + 1]?.beatIds;
	return {
		textId: chapter.id,
		storyBeatIds: [...chapter.beatIds],
		targetPath: `text/${chapter.id}.md`,
		systemPrompt,
		text,
		artifacts: [...new Map(artifacts.map((item) => [artifactIdentityKey(item), item])).values()],
		passages,
		priorTexts,
		priorTokens: packed.tokens,
		priorBudget: packed.budget,
		hasCurrentText: texts.has(chapter.id),
		...(previous?.length === 1 ? { previousStoryBeatId: previous[0] as string } : {}),
		...(next?.length === 1 ? { nextStoryBeatId: next[0] as string } : {}),
	};
}

/**
 * 单章的确定性正文检查：文件存在且非空，Design 仍可绑定；
 * 覆盖该章 的 exact Intent 在范围正文齐全时逐字核对。
 */
export function checkStoryText(candidate: ArtifactCandidate, textId: string): StoryTextCheck {
	let book: BoundDesign;
	try {
		book = inspectStoryDesignCandidate(candidate).design;
	} catch (error) {
		return {
			passed: false,
			codePoints: 0,
			failures: [`Design 无法绑定：${error instanceof Error ? error.message : String(error)}`],
		};
	}
	const texts = textArtifacts(candidate);
	const documents = [...texts.entries()].map(([id, text]) => ({ textId: id, text }));
	const failures: string[] = [];
	let checked: ReturnType<typeof verifyStoryText>;
	try {
		checked = verifyStoryText(book.story, book.intents, documents, textId, chaptersOf(candidate, book));
	} catch (error) {
		return { passed: false, codePoints: 0, failures: [error instanceof Error ? error.message : String(error)] };
	}
	failures.push(...checked.failures.map((failure) => `${failure.code}: ${failure.message}`));
	const codePoints = Array.from(texts.get(textId) ?? "").length;
	return { passed: failures.length === 0, codePoints, failures };
}
