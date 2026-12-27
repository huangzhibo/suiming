import type { JsonValue, Tool, ToolResultMessage } from "@earendil-works/pi-ai";
import { formatDiagnostic, SuimError } from "@suiming/story";
import type { Static, TSchema } from "typebox";
import { Value } from "typebox/value";
import { ArtifactError } from "../artifact/errors.js";
import { AgentError } from "./errors.js";

export function requireDomain(error: unknown): never {
	// 领域 ArtifactError 回到模型手里；Story 诊断（StoryParseError 等）由 Pi 扩展统一转，见 rejectionForToolError。
	if (
		error instanceof AgentError &&
		[
			"invalid_writer_scope",
			"story_beat_not_found",
			"story_text_not_found",
			"write_context_too_large",
			"search_input_changed",
		].includes(error.code)
	)
		throw new ToolRejection(error.code, error.message, { cause: error });
	if (
		error instanceof ArtifactError &&
		(error.code === "change_conflict" || !/corrupt|integrity|store|lock|conflict/u.test(error.code))
	)
		throw new ToolRejection(error.code, error.message, { cause: error });
	throw error;
}

/** 工具结果随 Pi 的 tool-result entry 一起提交。 */
export type ToolDetails = JsonValue | undefined;

/** 作品工具只声明领域契约，扩展把声明注册到 Pi。 */
export interface StoryTool<TParameters extends TSchema = TSchema, TDetails extends ToolDetails = ToolDetails>
	extends Tool<TParameters> {
	/** 此工具校验并交付 Task；自然语言停下不能替代它。 */
	submission?: boolean;
	/** 同批全是只读动作才允许同时读取。 */
	readOnly?: boolean;
	/**
	 * false 表示串行；数组列出这次动作独占的输出标识。相邻动作的标识没有交集才并行，结果按派出顺序交付。
	 * 空数组只用于只读或输出已按动作隔离的任务。它不是依赖图，也不跨模型回复调度。
	 */
	parallel?(params: Static<TParameters>): false | readonly string[] | Promise<false | readonly string[]>;
	execute(actionId: string, params: Static<TParameters>, signal?: AbortSignal): Promise<StoryToolResult<TDetails>>;
	/**
	 * 动作执行到一半被打断（作者停止、应用退出、进程中断）后，新一轮把中断事实交给模型。
	 * 工具可以在后面补一句模型做决定用得上的事实，比如子任务做到哪、提交成了哪个版本。只读，不产生副作用。
	 */
	interrupted?(actionId: string, params: Static<TParameters>): Promise<string | undefined>;
}

export interface StoryToolResult<TDetails extends ToolDetails = ToolDetails> {
	content: ToolResultMessage["content"];
	details?: TDetails;
	terminate?: boolean;
}

/** 可由模型修复的参数、权限或领域拒绝；基础设施错误停止执行。 */
export class ToolRejection extends Error {
	constructor(
		readonly code: string,
		message: string,
		options?: ErrorOptions,
	) {
		super(`${code}: ${message}`, options);
		this.name = "ToolRejection";
	}
}

/**
 * Pi 工具扩展把 Story 诊断连同 expected、received 和 hint 交回模型。
 * ArtifactError 也可能指执行故障，是否可以交给模型由具体工具判断。
 */
export function rejectionForToolError(error: unknown): unknown {
	if (!(error instanceof SuimError)) return error;
	const detail = error.diagnostics.map(formatDiagnostic).join("\n");
	return new ToolRejection(error.code, detail.length === 0 ? error.message : `${error.message}\n${detail}`, {
		cause: error,
	});
}

/**
 * 工具参数不合 schema 时回给模型的说明。TypeBox 的原文保持英文（AGENTS.md「错误信息与退出码」），只补它不说的两样：
 * 顶层写成 `(top level)`；多出的字段点名，并列出这一层认的字段。additionalProperties 每多一个字段还会附一条
 * 「schema is false」，与点名那条重复，不报。2026-10-17 斗破留出，deepseek-v4-pro 两次把评委的 summary 写进
 * ranking 的条目里，原文只说「: must have required properties summary」「/ranking/0: must not have additional
 * properties」，三次调用都没改对。
 */
export function describeArgumentErrors(schema: TSchema, value: unknown): string {
	return [...Value.Errors(schema, value)]
		.flatMap((error) => {
			const path = error.instancePath || "(top level)";
			if (error.keyword === "boolean" && error.schemaPath.endsWith("/additionalProperties")) return [];
			if (error.keyword !== "additionalProperties") return [`${path}: ${error.message}`];
			const extra = (error.params as { additionalProperties?: unknown }).additionalProperties;
			const allowed = Object.keys(schemaAt(schema, error.schemaPath)?.properties ?? {});
			return (Array.isArray(extra) ? extra.map(String) : []).map(
				(name) =>
					`${path}: unexpected property ${name}${allowed.length > 0 ? ` (allowed here: ${allowed.join(", ")})` : ""}`,
			);
		})
		.join("; ");
}

/** 按 Value.Errors 给的 schemaPath（`#/properties/ranking/items` 这种 JSON Pointer）找到那一层 schema。 */
function schemaAt(schema: TSchema, pointer: string): { properties?: Record<string, unknown> } | undefined {
	let node: unknown = schema;
	for (const segment of pointer.replace(/^#\/?/u, "").split("/").filter(Boolean)) {
		if (node === null || typeof node !== "object") return undefined;
		node = (node as Record<string, unknown>)[segment.replaceAll("~1", "/").replaceAll("~0", "~")];
	}
	return node !== null && typeof node === "object" ? (node as { properties?: Record<string, unknown> }) : undefined;
}
