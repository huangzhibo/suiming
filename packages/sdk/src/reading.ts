import { type Static, Type } from "typebox";
import { identitySchema } from "./domain-schema.js";
import { storyChangeSchema } from "./story-change.js";

const id = Type.String({ minLength: 1 });

const searchRangeSchema = Type.Object(
	{ start: Type.Integer({ minimum: 0 }), end: Type.Integer({ minimum: 1 }) },
	{ additionalProperties: false },
);
export const searchModeSchema = Type.Union([Type.Literal("literal"), Type.Literal("lexical"), Type.Literal("hybrid")]);
const questions = Type.Optional(
	Type.Array(Type.String({ minLength: 1 }), {
		minItems: 1,
		description: "需要分别核对的子问题，保留原问，按起因与后果、建立与回应等实际需要拆开。逐字查询不用。",
	}),
);
const rerank = Type.Optional(
	Type.Boolean({ description: "需要细分相似候选时用本地模型精排。额外耗时，默认关闭，逐字查找跳过。" }),
);
export const writingOptionsSchema = Type.Object(
	{
		query: Type.Optional(Type.String({ minLength: 1, description: "要回查的旧事或创作问题。缺省从情节或接缝取词" })),
		questions,
		rerank,
		mode: Type.Optional(Type.Union([Type.Literal("hybrid"), Type.Literal("lexical")])),
		selection: Type.Optional(
			Type.Object(
				{ start: Type.Integer({ minimum: 0 }), end: Type.Integer({ minimum: 0 }) },
				{ additionalProperties: false, description: "章内 Unicode 码点区间 [start,end)，相等表示插入位置" },
			),
		),
	},
	{ additionalProperties: false },
);
export const searchQuerySchema = Type.Object(
	{
		query: Type.String({ minLength: 1, description: "原句、标识或要查证的问题" }),
		kinds: Type.Optional(
			Type.Array(id, { minItems: 1, description: "如 story-text、story-beat、character、story-contract、intent" }),
		),
		limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
		sourceId: Type.Optional(
			Type.String({ minLength: 1, description: "只查该 Source 的抽取与笔记。原始材料另用 search_source" }),
		),
		questions,
		rerank,
		mode: Type.Optional(searchModeSchema),
		through: Type.Optional(
			Type.Object(
				{ textId: id, end: Type.Optional(Type.Integer({ minimum: 0 })) },
				{ additionalProperties: false, description: "只查到这一章的正文，end 为章内 Unicode 码点半开终点。" },
			),
		),
	},
	{ additionalProperties: false },
);
export type StorySearchRequest = Static<typeof searchQuerySchema>;
export const searchResultSchema = Type.Object(
	{
		basis: Type.Object(
			{
				kind: Type.Union([Type.Literal("project_revision"), Type.Literal("checkout"), Type.Literal("preview")]),
				projectRevisionId: id,
			},
			{ additionalProperties: false },
		),
		query: id,
		semantic: Type.Union([Type.Literal("off"), Type.Literal("used"), Type.Literal("unavailable")]),
		rerank: Type.Union([
			Type.Literal("off"),
			Type.Literal("used"),
			Type.Literal("skipped"),
			Type.Literal("unavailable"),
		]),
		hits: Type.Array(
			Type.Object(
				{
					identity: identitySchema,
					path: id,
					contentSha256: Type.String({ pattern: "^[a-f0-9]{64}$" }),
					match: Type.Union([Type.Literal("content"), Type.Literal("identity")]),
					matchedTerms: Type.Array(id),
					referenceRole: Type.Optional(
						Type.Union([Type.Literal("resolve"), Type.Literal("latest"), Type.Literal("prior")], {
							description: "原文由当前期待的回应、最近推进或关联前提引出。",
						}),
					),
					questionIndices: Type.Optional(
						Type.Array(Type.Integer({ minimum: 0 }), {
							minItems: 1,
							description: "这条线索来自哪些子问题，按输入数组从零编号。仅用于定位，未判定答案。",
						}),
					),
					range: Type.Optional(searchRangeSchema),
					channels: Type.Array(
						Type.Union([
							Type.Literal("literal"),
							Type.Literal("lexical"),
							Type.Literal("identity"),
							Type.Literal("semantic"),
							Type.Literal("reference"),
							Type.Literal("navigation"),
						]),
						{ minItems: 1 },
					),
					excerpt: id,
					excerptRange: searchRangeSchema,
					score: Type.Number({ description: "首轮检索分数。结果以返回顺序为准。" }),
					rerankScore: Type.Optional(
						Type.Number({ description: "本次精排的原始 logit，只用于同一问题的参排片段。" }),
					),
				},
				{ additionalProperties: false },
			),
		),
	},
	{ additionalProperties: false },
);
export type StorySearchResult = Static<typeof searchResultSchema>;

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
