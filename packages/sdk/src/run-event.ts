import { type AGUIEvent, EventType } from "@ag-ui/core";
import { EventSchemas } from "@ag-ui/core/schemas";
import { type Static, type TSchema, type TUnsafe, Type } from "typebox";
import { Value } from "typebox/value";
import { z } from "zod/v4";
import { executionFailureSchema, modelUsageSchema, sessionStatusSchema } from "./domain-schema.js";

export type { AGUIEvent } from "@ag-ui/core";
export { EventType } from "@ag-ui/core";

const nonempty = Type.String({ minLength: 1 });

/**
 * 标准字段直接来自上游；TypeBox 仅组合传输信封与 Suiming 扩展。AG-UI 1.0 的 schema 用 zod v4 写，
 * 由 zod 自带的转换生成 JSON Schema（0.0.x 时用的 zod-to-json-schema 只认 v3）。
 */
export const ProductEventSchema: TUnsafe<AGUIEvent> = Type.Unsafe<AGUIEvent>(
	z.toJSONSchema(EventSchemas, { unrepresentable: "any" }) as TSchema,
);
/** `suiming.session`：session 状态的确认点投影。AG-UI 的 threadId 是 sessionId，runId 是 turn id。 */
export const SuimingSessionNoticeSchema = Type.Object(
	{
		status: sessionStatusSchema,
		version: Type.Integer({ minimum: 1 }),
		turn: Type.Integer({ minimum: 0 }),
		lastFailure: Type.Optional(executionFailureSchema),
		usage: Type.Optional(modelUsageSchema),
	},
	{ additionalProperties: false },
);
/** 只传问题、取舍和已核对的动作引用。试写与原文由作者打开时按需读取。 */
export const AuthorChoiceSchema = Type.Object(
	{
		question: Type.String({ pattern: "\\S", description: "需要作者决定的具体问题" }),
		options: Type.Array(
			Type.Object(
				{
					label: Type.String({ pattern: "\\S", description: "简短、可区分的写法" }),
					tradeoff: Type.String({ pattern: "\\S", description: "这样写的效果与代价，不放正文" }),
					previewId: Type.Union([Type.String({ pattern: "^action_[1-9][0-9]*$" }), Type.Null()], {
						description:
							"有试写必须填对应的 preview_change 返回编号，例如 action_22。没有试写才填 null。编号不写进问题、标签或说明。",
					}),
					recommended: Type.Optional(Type.Boolean({ description: "最多推荐一个选项" })),
				},
				{ additionalProperties: false },
			),
			{ minItems: 2 },
		),
	},
	{ additionalProperties: false },
);
export type AuthorChoice = Static<typeof AuthorChoiceSchema>;

export function choiceProblem({ question, options }: AuthorChoice): string | undefined {
	if (
		[question, ...options.flatMap((option) => [option.label, option.tradeoff])].some((text) =>
			/\baction_\d+\b/u.test(text),
		)
	)
		return "试写编号只能填在对应写法的 previewId，不能写进给作者看的文字";
	const labels = new Set<string>();
	const previews = new Set<string>();
	let recommended = false;
	for (const option of options) {
		const label = option.label.trim();
		if (labels.has(label)) return "每个写法需要不同的名称";
		labels.add(label);
		if (option.previewId) {
			if (previews.has(option.previewId)) return "同一份试写只能对应一个写法";
			previews.add(option.previewId);
		}
		if (option.recommended && recommended) return "最多推荐一个写法";
		recommended ||= !!option.recommended;
	}
	return undefined;
}

/** `suiming.action`：一个动作的结果。子任务的动作在事件上带 subagentRunId，内容里不再带 taskId（2026-10-05 前有）。 */
export const SuimingActivitySchema = Type.Object(
	{
		label: nonempty,
		status: Type.Union([
			Type.Literal("running"),
			Type.Literal("completed"),
			Type.Literal("failed"),
			Type.Literal("interrupted"),
		]),
		summary: Type.Optional(Type.String()),
		target: Type.Optional(Type.String()),
		isError: Type.Optional(Type.Boolean()),
		choice: Type.Optional(AuthorChoiceSchema),
	},
	{ additionalProperties: false },
);
export type SuimingActivity = Static<typeof SuimingActivitySchema>;

const TurnChangeSchema = Type.Object(
	{ count: Type.Integer({ minimum: 0 }), paths: Type.Array(nonempty, { maxItems: 20 }) },
	{ additionalProperties: false },
);
/**
 * `suiming.turn`：turn 结束时的对账，纯算术，进事件不进 prompt。作者说了几条、这一轮意图 / Design / 正文 /
 * 审稿 / 其它各改了哪些文件、Agent 提交了几个版本、checkout 里还有几个文件没提交。「作者目标是否达成」
 * 不在这里——那由作者看作品定（AGENTS.md「能力交给模型，可见性交给系统」）。路径每类最多 20 条，count 是全数。
 */
export const SuimingTurnSummarySchema = Type.Object(
	{
		authorMessages: Type.Integer({ minimum: 0 }),
		changed: Type.Object(
			{
				intent: TurnChangeSchema,
				design: TurnChangeSchema,
				text: TurnChangeSchema,
				review: TurnChangeSchema,
				other: TurnChangeSchema,
			},
			{ additionalProperties: false },
		),
		revisions: Type.Integer({ minimum: 0 }),
		uncommitted: Type.Integer({ minimum: 0 }),
		/** 这一轮没取写作依据（write_context / 委派 writer）就整篇写入的正文；2026-10-03 加，更早的事件没有它。 */
		textWithoutContext: Type.Optional(TurnChangeSchema),
		/** 作者按了停止，这一轮停在半途；2026-10-05 加，之前停下的 turn 与说完的看起来一样。 */
		stopped: Type.Optional(Type.Literal(true)),
		/** 这一轮的修改让哪些审稿过时（审完又改了、没再审）；2026-10-19 加，没有时不带。 */
		staleReviews: Type.Optional(TurnChangeSchema),
	},
	{ additionalProperties: false },
);
export type SuimingTurnSummary = Static<typeof SuimingTurnSummarySchema>;
/** 持久事件信封：sessionId 是持久身份，event.runId（turn id）只在 AG-UI 生命周期事件里出现。 */
export interface SessionEvent {
	sessionId: string;
	id: string;
	sequence: number;
	at: string;
	event: AGUIEvent;
}
export const SessionEventSchema: TUnsafe<SessionEvent> = Type.Unsafe<SessionEvent>(
	Type.Object(
		{
			sessionId: nonempty,
			id: nonempty,
			sequence: Type.Integer({ minimum: 1 }),
			at: nonempty,
			event: ProductEventSchema,
		},
		{ additionalProperties: false },
	),
);
export type SessionEventBody = AGUIEvent;
export type SessionEventListener = (event: SessionEvent) => void;

export function validateProductEvent(event: AGUIEvent): void {
	EventSchemas.parse(event);
	if (event.type === EventType.CUSTOM) {
		if (event.name !== "suiming.session" || !Value.Check(SuimingSessionNoticeSchema, event.value))
			throw new TypeError(`Invalid Suiming event ${event.name}`);
	}
	if (event.type === EventType.ACTIVITY_SNAPSHOT && event.activityType.startsWith("suiming.")) {
		const schema =
			event.activityType === "suiming.turn"
				? SuimingTurnSummarySchema
				: event.activityType === "suiming.action" || event.activityType === "suiming.progress"
					? SuimingActivitySchema
					: undefined;
		if (schema === undefined || !Value.Check(schema, event.content))
			throw new TypeError(`Invalid Suiming activity ${event.activityType}`);
		if ("label" in event.content) {
			const { label, status, isError, choice } = event.content;
			const presented = label === "present_choices" && status === "completed";
			if (
				presented !== (choice !== undefined) ||
				(choice &&
					(event.activityType !== "suiming.action" ||
						event.subagentRunId !== undefined ||
						isError ||
						choiceProblem(choice)))
			)
				throw new TypeError(`Invalid Suiming activity ${event.activityType} choice`);
		}
	}
}

export type { Message as AGUIMessage } from "@ag-ui/core";
