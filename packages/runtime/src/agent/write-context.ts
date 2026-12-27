import {
	type BoundDesign,
	buildStateTimeline,
	intentCoversBeat,
	type ReadingChapter,
	type StateAssignment,
	type StoryBeat,
	verifyStoryText,
} from "@suiming/story";
import { beatDesign } from "../artifact/beat-design.js";
import { bodyCharCount } from "../artifact/code-points.js";
import { isTargetArtifactIdentity, targetArtifactIdentity } from "../artifact/identity.js";
import { chaptersOf, inspectStoryDesignCandidate } from "../artifact/story-design-validator.js";
import type { ArtifactCandidate, ArtifactIdentity, CandidateArtifact } from "../artifact/types.js";
import { SuimingHarnessError } from "./errors.js";
import { type WriterHost, writerSystemPrompt } from "./writing-methods.js";

const decoder = new TextDecoder("utf-8", { fatal: true });

/** 非 previous 的前文最多从 previous 向前再扩展几步。 */
const PRIOR_TEXT_EXPANSION = 2;
/** 后文接缝只给开头这么多码点。 */
const OUTGOING_BOUNDARY_CODE_POINTS = 600;

export interface WriteContextTextSelection {
	textId: string;
	/** previous 连续向前扩展得到的为 continuous；refs.beat / 人物最近正文为 discontinuous。 */
	continuity: "continuous" | "discontinuous";
	reason: "refs.beat" | "refs.character" | "previous-expansion";
}

export interface CompiledWriteContext {
	storyBeatId: string;
	targetPath: string;
	/**
	 * Writer 的角色定义，与 Context 成对交付：谁消费是传输差异，不是内容差异。
	 * 与 `CompiledReviewContext.systemPrompt` 同一形状。
	 */
	systemPrompt: string;
	/** 渲染好的 Write Context，分区顺序固定。 */
	text: string;
	/** 进入 Context 的全部 artifact；`context compile` 把它作为 artifacts 清单交给 host。 */
	artifacts: ArtifactIdentity[];
	previousStoryBeatId?: string;
	nextStoryBeatId?: string;
	priorTexts: WriteContextTextSelection[];
	/** 目标 Beat 已有正文时为 true（修订模式）。 */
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
): CandidateArtifact[] {
	const ordinals = new Map(book.story.beats.map((beat) => [beat.id, beat.ordinal]));
	const beats = book.story.beats.filter((beat) => storyBeatIds.includes(beat.id));
	const ids = new Set<string>();
	for (const intent of book.intents)
		if (intent.target.kind === "book" || beats.some((beat) => intentCoversBeat(intent, beat, ordinals)))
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

function refIds(beat: StoryBeat, kind: string): string[] {
	const prefix = `${kind}:`;
	return beat.refs.filter((ref) => ref.startsWith(prefix)).map((ref) => ref.slice(prefix.length));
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

function head(text: string, codePoints: number): string {
	const points = Array.from(text);
	return points.length <= codePoints ? text : `${points.slice(0, codePoints).join("")}…`;
}

/** writer 一次负责一节。交错编排时不替作者选章，也不把一节直接写成整章。 */
function writerChapterIndex(order: readonly ReadingChapter[], id: string) {
	const matching = order.filter((item) => item.beatIds.includes(id));
	const chapter = matching[0];
	if (!chapter || matching.length !== 1 || chapter.beatIds.length !== 1) {
		throw new SuimingHarnessError(
			"invalid_writer_scope",
			`${id} 没有独立对应的一章。请按 text/index.yaml 中的实际章节直接试写或改稿，保留同章其他内容。`,
		);
	}
	return order.indexOf(chapter);
}

/** 先找本节引用的情节、人物最近出现的原文，再补邻近前文。一律按读者看到的章序，去掉当前章与紧邻前章。 */
function selectPriorTexts(
	book: BoundDesign,
	target: StoryBeat,
	texts: ReadonlyMap<string, string>,
	order: readonly ReadingChapter[],
	current: number,
): WriteContextTextSelection[] {
	const byId = new Map(book.story.beats.map((beat) => [beat.id, beat]));
	const previous = order[current - 1];
	const earlier = order.slice(0, Math.max(0, current - 1)).filter((item) => texts.has(item.id));
	const selected = new Map<string, WriteContextTextSelection>();
	const pick = (item: ReadingChapter, reason: WriteContextTextSelection["reason"]) => {
		if (selected.has(item.id)) return;
		selected.set(item.id, {
			textId: item.id,
			continuity: reason === "previous-expansion" ? "continuous" : "discontinuous",
			reason,
		});
	};
	const refs = new Set(refIds(target, "beat"));
	for (const item of earlier) if (item.beatIds.some((id) => refs.has(id))) pick(item, "refs.beat");
	const hasCharacter = (item: ReadingChapter, character: string) =>
		item.beatIds.some((id) => {
			const beat = byId.get(id);
			return beat !== undefined && refIds(beat, "character").includes(character);
		});
	for (const character of refIds(target, "character")) {
		if (previous && texts.has(previous.id) && hasCharacter(previous, character)) continue;
		if (earlier.some((item) => selected.has(item.id) && hasCharacter(item, character))) continue;
		const latest = earlier.findLast((item) => hasCharacter(item, character));
		if (latest) pick(latest, "refs.character");
	}
	for (let step = 1; step <= PRIOR_TEXT_EXPANSION; step++) {
		const item = order[current - 1 - step];
		if (!item || !texts.has(item.id)) break;
		pick(item, "previous-expansion");
	}
	return earlier.flatMap((item) => selected.get(item.id) ?? []);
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
 * 读者口径的评委用它判断「像不像这部书接着往下写」；Writer 的前文另按 refs 与人物选取，见 selectPriorTexts。
 */
export function precedingStoryText(candidate: ArtifactCandidate, storyBeatId: string, codePoints: number): string {
	const book = inspectStoryDesignCandidate(candidate).design;
	const beats = book.story.beats;
	const target = beats.find((beat) => beat.id === storyBeatId);
	if (target === undefined)
		throw new SuimingHarnessError(
			"story_beat_not_found",
			`StoryBeat not found in the current Design: ${storyBeatId}`,
		);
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

/**
 * Write Context（ADR-0009 决定 13）：当前 Beat 的自然语言 Design、它要读的那部分 Design（`beatDesign`：world/core、
 * 本节的人物地点物品——含只在硬状态变化里出现的——、触及的 Contract、适用的 Intent）、硬状态、style evidence、
 * 按规则选出的真实前文与后文接缝。Design 部分与正文时效的闭包是同一份选择。不装入其它 Beat 的细纲；其它未来
 * 信息由 Agent 的 brief 提供。
 */
export function compileWriteContext(
	candidate: ArtifactCandidate,
	storyBeatId: string,
	options: { host?: WriterHost } = {},
): CompiledWriteContext {
	const book = inspectStoryDesignCandidate(candidate).design;
	const beats = book.story.beats;
	const target = beats.find((beat) => beat.id === storyBeatId);
	if (target === undefined) {
		throw new SuimingHarnessError(
			"story_beat_not_found",
			`StoryBeat not found in the current Design: ${storyBeatId}`,
		);
	}
	const read = beatDesign(book, target);
	const volume = book.story.volumes.find((item) => item.id === target.volumeId);
	const texts = textArtifacts(candidate);
	const order = chaptersOf(candidate, book);
	const current = writerChapterIndex(order, target.id);
	const textId = order[current]?.id as string;
	const previous = order[current - 1];
	const next = order[current + 1];
	const singleBeat = (item?: ReadingChapter) =>
		item?.beatIds.length === 1 ? beats.find((beat) => beat.id === item.beatIds[0]) : undefined;
	const artifacts: ArtifactIdentity[] = [targetArtifactIdentity("story-beat", target.id)];
	const sections: string[] = [];

	// 1. target_story_design
	sections.push(
		[
			"## target_story_design",
			`${target.path}（顺序 ${target.ordinal + 1} / ${beats.length}，${target.volumeId}${volume?.title ? `「${volume.title}」` : ""}；Design ${bodyCharCount(target.text)} 字）`,
			`refs: ${target.refs.join(", ") || "无"}`,
			`contracts: open=[${target.contracts.open.join(", ")}] advance=[${target.contracts.advance.join(", ")}] resolve=[${target.contracts.resolve.join(", ")}]`,
			"",
			target.text.trim(),
		].join("\n"),
	);

	// 2. world_in_force：world/core、本节的人物地点物品（含只在硬状态变化里出现的）、refs 里的 World 文档
	const world: string[] = ["## world_in_force"];
	for (const entry of read.world) {
		artifacts.push(targetArtifactIdentity("world", entry.id));
		world.push(
			`### world ${entry.id}（${entry.path}${entry.id === "core" ? "，全书公理" : ""}）`,
			entry.body.trim(),
			"",
		);
	}
	for (const { kind, entry, stateOnly } of read.identities) {
		artifacts.push(targetArtifactIdentity(kind, entry.id));
		const initial = Object.entries(entry.initial)
			.map(([key, value]) => `${key}=${String(value)}`)
			.join(", ");
		const notes = [
			entry.path,
			...(entry.aliases.length === 0 ? [] : [`别名 ${entry.aliases.join("、")}`]),
			...(initial ? [`初始 ${initial}`] : []),
			...(stateOnly ? ["只出现在本节的硬状态变化里"] : []),
		];
		world.push(`### ${kind} ${entry.name}（${notes.join("，")}）`, entry.body.trim() || "（无基底）", "");
	}
	if (world.length === 1) world.push("（本 Beat 未引用世界基底）");
	sections.push(world.join("\n").trimEnd());

	// 3. hard_state
	const timeline = buildStateTimeline(book.stateProjection);
	sections.push(
		[
			"## hard_state",
			"### 进入之前",
			renderState(timeline.stateBefore(target.id)),
			"### 结束之后",
			renderState(timeline.stateAfter(target.id)),
		].join("\n"),
	);

	// 4. authorial_lookahead：本 Beat 实际触及的 Contract
	const lookahead: string[] = ["## authorial_lookahead"];
	for (const { phase, contract } of read.contracts) {
		artifacts.push(targetArtifactIdentity("story-contract", contract.id));
		lookahead.push(`### ${phase} ${contract.id}（${contract.path}）`, contract.body.trim(), "");
	}
	if (lookahead.length === 1) lookahead.push("（本 Beat 不建立、推进或兑现 Contract）");
	sections.push(lookahead.join("\n").trimEnd());

	// 5. intent_and_style
	const intents = read.intents;
	const intentLines: string[] = ["## intent_and_style"];
	for (const intent of intents) {
		artifacts.push(targetArtifactIdentity("intent", intent.id));
		const targetLabel =
			intent.target.kind === "book" ? "全书" : `${intent.target.fromStoryBeatId} → ${intent.target.toStoryBeatId}`;
		intentLines.push(
			`### intent ${intent.id}（${intent.path}，${intent.appliesTo === "text" ? "正文 Intent" : "Design Intent"}，范围 ${targetLabel}）`,
			intent.body.trim(),
		);
		if (intent.exactFragments.length > 0) {
			intentLines.push(
				"必须逐字出现在范围正文中的片段：",
				...intent.exactFragments.map((fragment) => `> ${fragment}`),
			);
		}
		intentLines.push("");
	}
	// R0 观察：Writer 会猜测是否另有看不见的 exact 片段清单；这里把"没有"也说清楚。
	if (intents.every((intent) => intent.exactFragments.length === 0)) {
		intentLines.push("本 Beat 范围没有必须逐字出现的 exact 片段；check 只核对上面列出的内容。", "");
	}
	for (const artifact of selectedStyleEvidence(candidate, book, [storyBeatId])) {
		artifacts.push(artifact.identity);
		intentLines.push(
			`### style ${artifact.identity.localId}（${artifact.path}，质量证据，不是可粘贴素材）`,
			decoder.decode(artifact.bytes).trim(),
			"",
		);
	}
	if (intentLines.length === 1) intentLines.push("（没有适用于本 Beat 的 Intent）");
	sections.push(intentLines.join("\n").trimEnd());

	// 6. prior_story_text
	const priorTexts = selectPriorTexts(book, target, texts, order, current);
	const prior: string[] = ["## prior_story_text"];
	for (const selection of priorTexts) {
		artifacts.push(targetArtifactIdentity("story-text", selection.textId));
		const text = texts.get(selection.textId) ?? "";
		const beat = singleBeat(order.find((item) => item.id === selection.textId));
		prior.push(
			`### text/${selection.textId}.md（${selection.continuity === "continuous" ? "与 previous 连续" : "非连续，只提供历史表达证据，不代表当前状态"}；来源 ${selection.reason}；${lengthNote(text, beat)}）`,
			text.trim(),
			"",
		);
	}
	if (prior.length === 1) prior.push("（没有更早的相关正文）");
	sections.push(prior.join("\n").trimEnd());

	// 7. outgoing_story_text_boundary
	const outgoing: string[] = ["## outgoing_story_text_boundary"];
	const nextText = next === undefined ? undefined : texts.get(next.id);
	if (next !== undefined && nextText !== undefined) {
		artifacts.push(targetArtifactIdentity("story-text", next.id));
		outgoing.push(
			`### text/${next.id}.md 开头（只用于自然接入）`,
			head(nextText.trim(), OUTGOING_BOUNDARY_CODE_POINTS),
		);
	} else {
		outgoing.push("（后文尚无正文）");
	}
	sections.push(outgoing.join("\n"));

	// 8. immediate_story_text_input
	const immediate: string[] = ["## immediate_story_text_input"];
	const previousText = previous === undefined ? undefined : texts.get(previous.id);
	if (previous !== undefined && previousText !== undefined) {
		artifacts.push(targetArtifactIdentity("story-text", previous.id));
		immediate.push(
			`### previous text/${previous.id}.md（直接续写表面；${lengthNote(previousText, singleBeat(previous))}）`,
			previousText.trim(),
			"",
		);
	} else {
		immediate.push(
			previous === undefined ? "（这是第一章，没有 previous）" : `（previous ${previous.id} 尚无正文；不阻止写作）`,
			"",
		);
	}
	const currentText = texts.get(textId);
	if (currentText !== undefined) {
		artifacts.push(targetArtifactIdentity("story-text", textId));
		immediate.push(`### current text/${textId}.md（待修正文）`, currentText.trim());
	} else {
		immediate.push(`### current text/${textId}.md`, "（尚无正文）");
	}
	sections.push(immediate.join("\n").trimEnd());

	return {
		storyBeatId: target.id,
		targetPath: `text/${textId}.md`,
		systemPrompt: writerSystemPrompt(options.host ?? "engine"),
		text: sections.join("\n\n"),
		artifacts,
		...(singleBeat(previous) ? { previousStoryBeatId: previous?.beatIds[0] as string } : {}),
		...(singleBeat(next) ? { nextStoryBeatId: next?.beatIds[0] as string } : {}),
		priorTexts,
		hasCurrentText: currentText !== undefined,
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
