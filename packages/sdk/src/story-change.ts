import { type Static, Type } from "typebox";

const text = Type.String({ minLength: 1 });
const exact = { additionalProperties: false };

const passageEditSchema = Type.Object(
	{
		path: text,
		original: Type.Union([text, Type.Null()], { description: "基线中的唯一连续原文。新建文件传 null。" }),
		draft: Type.Optional(
			Type.String({
				minLength: 1,
				description: "仅在已核对并决定合并手改时，给出工作稿中对应的唯一原文，包含同段所有变化。",
			}),
		),
		replacement: Type.Union([Type.String(), Type.Null()], {
			description: "完整替换文字，保留换行。删除整份文件传 null，此时原文须覆盖全文。",
		}),
	},
	exact,
);

const protect = Type.Optional(
	Type.Array(
		Type.Object(
			{
				path: text,
				quote: text,
				position: Type.Optional(Type.Union([Type.Literal("any"), Type.Literal("end")])),
			},
			exact,
		),
		{ description: "必须原样保留的文字。end 要求保留在文末。" },
	),
);

/** 只描述本次目的涉及的原文、前提与保护项。提案可以留在对话或编辑器中，未采用前没有作品身份。 */
export const storyChangeSchema = Type.Union([
	Type.Object(
		{
			kind: Type.Literal("revise"),
			baseRevisionId: text,
			edits: Type.Array(passageEditSchema, { minItems: 1 }),
			requires: Type.Optional(
				Type.Array(text, { description: "内容必须与基线一致的其他文件，例如决定叙事顺序的索引。" }),
			),
			protect,
		},
		exact,
	),
	Type.Object(
		{
			kind: Type.Literal("append"),
			baseRevisionId: text,
			chapters: Type.Array(Type.Object({ title: Type.Optional(text), text }, exact), {
				minItems: 1,
				description: "按阅读顺序接在书末的原稿。不要求先写大纲。",
			}),
			protect,
		},
		exact,
	),
	Type.Object({ kind: Type.Literal("revert"), revisionId: text, protect }, exact),
]);
export type StoryChange = Static<typeof storyChangeSchema>;
export type PassageEdit = Static<typeof passageEditSchema>;

const paths = Type.Array(text);
export const changePreviewSchema = Type.Object(
	{
		headRevisionId: text,
		paths,
		keptDrafts: paths,
		passages: Type.Array(
			Type.Object({ path: text, before: Type.String(), draft: Type.Optional(text), after: Type.String() }, exact),
		),
	},
	exact,
);
export type ChangePreview = Static<typeof changePreviewSchema>;

export const adoptedChangeSchema = Type.Object(
	{
		revisionId: text,
		paths,
		keptDrafts: paths,
		replayed: Type.Boolean(),
	},
	exact,
);
export type AdoptedChange = Static<typeof adoptedChangeSchema>;

export const previewChangeInputSchema = Type.Object({ change: storyChangeSchema }, exact);
export const adoptChangeInputSchema = Type.Object({ change: storyChangeSchema, commandId: text }, exact);
