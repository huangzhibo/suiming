import { type Static, Type } from "typebox";
import { storyChangeSchema } from "./story-change.js";

const id = Type.String({ minLength: 1 });
const position = {
	through: Type.String({
		minLength: 1,
		description: "读到这一份正文的末尾，传章节或原文 id，例如 chapter-0002 或 beat-0001。",
	}),
	codePoints: Type.Optional(
		Type.Integer({ minimum: 1, description: "若停在章内，只给最后这一章开头的这些 Unicode 码点。" }),
	),
	revisionId: Type.Optional(Type.String({ minLength: 1, description: "已采用的完整版本 id，默认当前版本。" })),
};
export const firstReadingSchema = Type.Object(
	{
		...position,
		previewId: Type.Optional(
			Type.String({ minLength: 1, description: "可直接用 preview_change 的编号读未采用稿。" }),
		),
	},
	{ additionalProperties: false },
);
export const readPrefixSchema = Type.Object(
	{ ...position, change: Type.Optional(storyChangeSchema) },
	{ additionalProperties: false },
);
export type ReadPrefix = Static<typeof readPrefixSchema>;

export const readingSampleSchema = Type.Object(
	{
		revisionId: id,
		source: Type.Union([Type.Literal("revision"), Type.Literal("preview")]),
		through: id,
		codePoints: Type.Integer({ minimum: 0 }),
		covered: Type.Array(id),
		missing: Type.Array(id),
		text: Type.String(),
		digest: id,
	},
	{ additionalProperties: false },
);
export type ReadingSample = Static<typeof readingSampleSchema>;
