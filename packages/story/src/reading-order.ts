import { Type } from "typebox";
import { stringify } from "yaml";
import { STORY_BEAT_ID_FRAGMENT, STORY_BEAT_ID_PATTERN } from "./book-patterns.js";
import { SuimError } from "./errors.js";
import { checkedBookSchema } from "./schema-check.js";
import type { StoryOutline } from "./story-outline.js";

export const CHAPTER_ID_PATTERN = "^chapter-[A-Za-z0-9][A-Za-z0-9_.-]{0,126}$";
export const TEXT_ID_PATTERN = `^(?:${STORY_BEAT_ID_FRAGMENT}|${CHAPTER_ID_PATTERN.slice(1, -1)})$`;

export const TextIndexSchema = Type.Object(
	{
		chapters: Type.Array(
			Type.Object(
				{
					id: Type.String({ pattern: TEXT_ID_PATTERN }),
					title: Type.Optional(Type.String({ minLength: 1 })),
					beat_ids: Type.Optional(
						Type.Array(Type.String({ pattern: STORY_BEAT_ID_PATTERN }), { uniqueItems: true }),
					),
				},
				{ additionalProperties: false },
			),
			{ minItems: 1 },
		),
	},
	{ additionalProperties: false },
);

/** 一份原文在本书只出现一次。它可以与任意个情节相关，标题只用来导航。 */
export interface ReadingChapter {
	id: string;
	title?: string;
	beatIds: readonly string[];
}

export function parseTextIndex(value: unknown): ReadingChapter[] {
	const index = checkedBookSchema(TextIndexSchema, value, "text/index.yaml");
	const seen = new Set<string>();
	return index.chapters.map((entry) => {
		if (seen.has(entry.id)) throw new SuimError("duplicate_text_id", `text/index.yaml 中 ${entry.id} 出现了两次`);
		seen.add(entry.id);
		return {
			id: entry.id,
			...(entry.title === undefined ? {} : { title: entry.title }),
			beatIds: entry.beat_ids ?? (entry.id.startsWith("beat-") ? [entry.id] : []),
		};
	});
}

export function renderTextIndex(chapters: readonly ReadingChapter[]): string {
	return stringify(
		{
			chapters: chapters.map((item) => ({
				id: item.id,
				...(item.title ? { title: item.title } : {}),
				...(item.beatIds.length || item.id.startsWith("beat-") ? { beat_ids: item.beatIds } : {}),
			})),
		},
		{ lineWidth: 0 },
	);
}

/** 显式目录决定阅读顺序。没有单独编排时，一节一稿的作品沿用情节顺序。 */
export function readingOrder(
	story: Pick<StoryOutline, "beats">,
	chapters?: readonly ReadingChapter[],
): readonly ReadingChapter[] {
	if (!chapters) return story.beats.map(({ id }) => ({ id, beatIds: [id] }));
	const known = new Set(story.beats.map((beat) => beat.id));
	for (const chapter of chapters)
		for (const id of chapter.beatIds) {
			if (!known.has(id))
				throw new SuimError("unknown_chapter_beat", `text/index.yaml 的 ${chapter.id} 引用了不存在的情节 ${id}`);
		}
	return chapters;
}
