import { stateKey } from "./ir/holds.js";
import { buildStateTimeline, type StateAssignment } from "./ir/index.js";
import type { BoundBook, CreativeIntent } from "./parse-book.js";
import type { ReadingChapter } from "./reading-order.js";
import { intentTextIds } from "./story-text.js";

/**
 * 一份稿本的阅读投影。世界与人物沿事件重放，设计里的读者披露沿章序。
 * 同一次变化跨章时，到它最后一章结束才计入。未落到任何章节的计划不推断已披露。
 * 这里只能回答设计怎样安排，真实初读仍须按正文前缀另读。
 */
export function buildReadingBasis(book: BoundBook, order: readonly ReadingChapter[]) {
	const intents = new Map<string, CreativeIntent[]>(order.map((ch) => [ch.id, []]));
	for (const intent of book.intents)
		for (const id of intentTextIds(intent, book.story, order)) intents.get(id)?.push(intent);
	const byId = new Map(book.story.beats.map((b) => [b.id, b]));
	const chapters = new Map(order.map((c) => [c.id, c]));
	const last = new Map<string, string>();
	for (const chapter of order) for (const id of chapter.beatIds) last.set(id, chapter.id);
	const projection = book.stateProjection;
	const timeline = buildStateTimeline(projection);
	const changes = new Map(projection.changes.map((c) => [c.storyBeatId, c.assignments]));
	const before = new Map<string, ReadonlyMap<string, StateAssignment>>();
	const after = new Map<string, ReadonlyMap<string, StateAssignment>>();
	let reader = new Map<string, StateAssignment>();
	for (const chapter of order) {
		before.set(chapter.id, reader);
		for (const id of chapter.beatIds) {
			if (last.get(id) !== chapter.id) continue;
			for (const item of changes.get(id) ?? []) {
				if (item.scope !== "reader") continue;
				if (before.get(chapter.id) === reader) reader = new Map(reader);
				reader.set(stateKey(item), item);
			}
		}
		after.set(chapter.id, reader);
	}
	function state(beatId: string, textId: string, at: "before" | "after") {
		const world = at === "before" ? timeline.stateBefore(beatId) : timeline.stateAfter(beatId);
		const result = new Map([...world].filter(([, a]) => a.scope !== "reader"));
		for (const [key, value] of (at === "before" ? before : after).get(textId) ?? []) result.set(key, value);
		return result;
	}
	function atBeat(beatId: string, edge: "before" | "after", chapterId?: string) {
		const mapped = order.filter((ch) => ch.beatIds.includes(beatId));
		const chapter = chapterId ?? (edge === "before" ? mapped[0]?.id : mapped.at(-1)?.id);
		return state(beatId, chapter ?? "", edge);
	}
	function inputs(textId: string) {
		return (chapters.get(textId)?.beatIds ?? []).flatMap((id) => {
			const beat = byId.get(id);
			return (beat?.usesState ?? []).map((input) => {
				const key = stateKey(input);
				const entries = input.scope === "reader" ? before.get(textId) : timeline.stateBefore(id);
				return { beatId: id, ...input, value: entries?.get(key)?.value ?? null };
			});
		});
	}
	return { intents, state, atBeat, inputs, timeline };
}
