import type { ToolCall, ToolResultMessage } from "@earendil-works/pi-ai";
import { previewChangeInputSchema } from "@suiming/sdk";
import { Value } from "typebox/value";

/** 对话里点开一个动作时看到的完整输入与输出；还没交回的动作没有 output。 */
export interface ActionDetail {
	tool: string;
	input: Record<string, unknown>;
	output?: string;
	isError: boolean;
	truncated: boolean;
}

/** 作者点击和 Agent 应作者要求采用同一项试写，共用作品回执。 */
export const proposalCommandId = (sessionId: string, actionId: string) => `${sessionId}:adopt:${actionId}`;

export function checkedProposal(detail: ActionDetail | undefined) {
	if (detail?.tool !== "preview_change" || detail.output === undefined || detail.isError) return undefined;
	return Value.Check(previewChangeInputSchema, detail.input) ? detail.input : undefined;
}

/** 一次最多给这么多码点；斗破 120 章那次对话里最长的工具结果约 4 万字。 */
const MAX_OUTPUT_CODE_POINTS = 100_000;
/** 完整参数与结果只在作者展开动作时从 Pi 的任务和两条原始消息读取。 */
export function actionDetail(action: { call: ToolCall; message?: ToolResultMessage }): ActionDetail {
	const text = action.message?.content.map((part) => (part.type === "text" ? part.text : "")).join("");
	const codePoints = text === undefined ? [] : Array.from(text);
	const truncated = codePoints.length > MAX_OUTPUT_CODE_POINTS;
	return {
		tool: action.call.name,
		// 模型给的参数可能不是对象（pi-ai 把 null、[] 原样解析出来，动作以 invalid_tool_arguments 失败），原样放进一项
		input: isRecord(action.call.arguments) ? action.call.arguments : { arguments: action.call.arguments },
		...(text === undefined
			? {}
			: { output: truncated ? codePoints.slice(0, MAX_OUTPUT_CODE_POINTS).join("") : text }),
		isError: action.message?.isError ?? false,
		truncated,
	};
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
