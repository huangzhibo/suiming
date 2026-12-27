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

/**
 * 这条 Intent 管不管这一节：全书 Intent 管每一节，区间 Intent 管首尾之间（含两端）。写作依据选 Intent、正文时效取
 * Design 闭包、`impact` 找受影响的节都用这一条，三处必须一致——写的时候读到的，才是改了会让正文过时的。
 */
export function intentCoversBeat(
	intent: CreativeIntent,
	beat: StoryBeat,
	ordinals: ReadonlyMap<string, number>,
): boolean {
	if (intent.target.kind === "book") return true;
	const from = ordinals.get(intent.target.fromStoryBeatId);
	const to = ordinals.get(intent.target.toStoryBeatId);
	return from !== undefined && to !== undefined && beat.ordinal >= from && beat.ordinal <= to;
}

/** 未写完时也能判断已经落过笔的逐字要求。缺章隔开前后文，不能跨缺口拼出一句话。 */
export function* exactTextChecks(
	story: StoryOutline,
	intents: readonly CreativeIntent[],
	texts: ReadonlyMap<string, string>,
	order: readonly ReadingChapter[],
) {
	const ordinals = new Map(story.beats.map((beat) => [beat.id, beat.ordinal]));
	for (const intent of intents) {
		if (!intent.exactFragments.length) continue;
		const beats = new Set(
			story.beats.filter((beat) => intentCoversBeat(intent, beat, ordinals)).map((beat) => beat.id),
		);
		const range =
			intent.target.kind === "book" ? order : order.filter((item) => item.beatIds.some((id) => beats.has(id)));
		const segments: string[] = [""];
		for (const item of range) {
			const text = texts.get(item.id);
			if (!text?.trim()) segments.push("");
			else segments[segments.length - 1] += text;
		}
		const visible = segments.map(normalizeExactText);
		for (const [index, fragment] of intent.exactFragments.entries()) {
			yield {
				intentId: intent.id,
				fragment,
				index,
				range,
				complete: segments.length === 1,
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
