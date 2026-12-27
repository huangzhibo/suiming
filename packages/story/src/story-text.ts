import { sha256Hex } from "./canonical.js";
import { SuimError } from "./errors.js";
import { normalizeExactText } from "./intent-exact.js";
import type { CreativeIntent } from "./parse-book.js";
import { type ReadingChapter, readingOrder } from "./reading-order.js";
import type { StoryBeat, StoryOutline } from "./story-outline.js";

export interface StoryTextDocument {
	textId: string;
	text: string;
}

export interface StoryTextFile {
	textId: string;
	sha256: string;
	codePoints: number;
}

export interface StoryTextVerificationFailure {
	textId: string;
	code: "missing_text" | "empty_text" | "orphan_text" | "exact_intent_missing";
	message: string;
}

export interface StoryTextVerificationResult {
	passed: boolean;
	checkedTextIds: string[];
	files: StoryTextFile[];
	failures: StoryTextVerificationFailure[];
}

/** 仅判断故事变化。按阅读顺序约束的要求由 intentTextIds 定位。 */
export function intentCoversBeat(
	intent: CreativeIntent,
	beat: StoryBeat,
	ordinals: ReadonlyMap<string, number>,
): boolean {
	if (intent.target.kind === "book") return true;
	if (intent.target.kind !== "range") return false;
	const from = ordinals.get(intent.target.fromStoryBeatId);
	const to = ordinals.get(intent.target.toStoryBeatId);
	return from !== undefined && to !== undefined && beat.ordinal >= from && beat.ordinal <= to;
}

export function describeIntentTarget({ target }: CreativeIntent): string {
	switch (target.kind) {
		case "book":
			return "全书";
		case "range":
			return `${target.fromStoryBeatId} → ${target.toStoryBeatId}`;
		case "texts":
			return target.textIds.join("、");
		case "after":
			return `${target.textId} 之后（含新增章节）`;
	}
}

/** 明确选章绑定身份，开放结尾绑定阅读位置。新章插入时不回写 Intent。 */
export function intentTextIds(intent: CreativeIntent, story: StoryOutline, order: readonly ReadingChapter[]): string[] {
	const { target } = intent;
	const ids = order.map((item) => item.id);
	if (target.kind === "book") return ids;
	if (target.kind === "texts" || target.kind === "after") {
		const chosen = target.kind === "texts" ? target.textIds : [target.textId];
		for (const id of chosen)
			if (!ids.includes(id)) throw new SuimError("unknown_intent_text", `${intent.path} 的适用范围找不到章节 ${id}`);
		return target.kind === "after"
			? ids.slice(ids.indexOf(target.textId) + 1)
			: ids.filter((id) => chosen.includes(id));
	}
	const from = story.beats.findIndex((b) => b.id === target.fromStoryBeatId);
	const to = story.beats.findIndex((b) => b.id === target.toStoryBeatId);
	if (from < 0 || to < from)
		throw new SuimError(
			"invalid_intent_range",
			`${intent.path} 的情节区间不存在或顺序颠倒，${describeIntentTarget(intent)}`,
		);
	const beats = new Set(story.beats.slice(from, to + 1).map((b) => b.id));
	return order.filter((c) => c.beatIds.some((id) => beats.has(id))).map((c) => c.id);
}

/** 未写完时也能判断已经落过笔的逐字要求。缺章隔开前后文，不能跨缺口拼出一句话。 */
export function* exactTextChecks(
	story: StoryOutline,
	intents: readonly CreativeIntent[],
	texts: ReadonlyMap<string, string>,
	order: readonly ReadingChapter[],
) {
	for (const intent of intents) {
		const covered = new Set(intentTextIds(intent, story, order));
		if (!intent.exactFragments.length) continue;
		const range = order.filter((item) => covered.has(item.id));
		const segments: string[] = [""];
		let complete = range.length > 0;
		for (const item of order) {
			const text = texts.get(item.id);
			if (!covered.has(item.id)) {
				segments.push("");
				continue;
			}
			if (!text?.trim()) {
				segments.push("");
				complete = false;
			} else segments[segments.length - 1] += text;
		}
		const visible = segments.map(normalizeExactText);
		for (const [index, fragment] of intent.exactFragments.entries()) {
			yield {
				intentId: intent.id,
				fragment,
				index,
				range,
				complete,
				present: visible.some((text) => text.includes(normalizeExactText(fragment))),
			};
		}
	}
}

/** 逐字要求按阅读顺序在覆盖到的原文核对。缺稿时不把尚未兑现误报为已违反。 */
export function verifyStoryText(
	story: StoryOutline,
	intents: readonly CreativeIntent[],
	documents: readonly StoryTextDocument[],
	textId?: string,
	order: readonly ReadingChapter[] = readingOrder(story),
): StoryTextVerificationResult {
	const selected = textId === undefined ? order : order.filter((item) => item.id === textId);
	if (textId !== undefined && !selected.length)
		throw new SuimError("story_text_not_found", `正文目录中没有 ${textId}`);
	const texts = new Map<string, string>();
	for (const doc of documents) {
		if (texts.has(doc.textId)) throw new SuimError("duplicate_story_text", `Duplicate StoryText for ${doc.textId}`);
		texts.set(doc.textId, doc.text);
	}
	const failures: StoryTextVerificationFailure[] = [];
	for (const { id } of selected) {
		const text = texts.get(id);
		if (text === undefined) failures.push({ textId: id, code: "missing_text", message: `还没有正文 text/${id}.md` });
		else if (!text.trim()) failures.push({ textId: id, code: "empty_text", message: `text/${id}.md 是空的` });
	}
	if (textId === undefined) {
		const known = new Set(order.map((item) => item.id));
		for (const doc of documents)
			if (!known.has(doc.textId))
				failures.push({
					textId: doc.textId,
					code: "orphan_text",
					message: `text/${doc.textId}.md 不在阅读顺序里。请把它列入 text/index.yaml，或用对应的 StoryBeat 命名。`,
				});
	}
	for (const { intentId, index, range, complete, present } of exactTextChecks(story, intents, texts, order)) {
		if (!complete || present || !order[0]) continue;
		if (textId !== undefined && !range.some((item) => item.id === textId)) continue;
		failures.push({
			textId: textId ?? range[0]?.id ?? order[0].id,
			code: "exact_intent_missing",
			message: `${intentId} 的第 ${index + 1} 段逐字要求没有出现在目标正文范围里`,
		});
	}
	return {
		passed: failures.length === 0,
		checkedTextIds: selected.map((item) => item.id),
		files: documents.map((doc) => ({
			textId: doc.textId,
			sha256: sha256Hex(doc.text),
			codePoints: Array.from(doc.text).length,
		})),
		failures,
	};
}
