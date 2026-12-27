import { copyJson } from "@earendil-works/chord/json";
import {
	type AgentChange,
	type Conversation,
	defineExtension,
	defineTool,
	GenerationTask,
	hook,
	ProviderDoc,
	type ToolRegistration,
} from "@earendil-works/pi-durable";
import { EventType } from "@suiming/sdk";
import { sha256Buffer, sha256Hex } from "@suiming/story";
import { Value } from "typebox/value";
import { goalContinuation } from "../agent/agent.js";
import { AgentError } from "../agent/errors.js";
import { describeArgumentErrors, rejectionForToolError, type StoryTool, ToolRejection } from "../agent/tool.js";
import type { ModelBindingSnapshot } from "../model/model-gateway.js";
import { messageText } from "./projection.js";
import { actionId, context, ROOT, StoryDoc } from "./records.js";
import { executionFailure, type StorySession, type TaskSpec } from "./story-session.js";

/** 由每次模型回复声明输出范围，整批能否并行交给 Pi 的 executionMode。 */
async function disjoint(calls: readonly import("@earendil-works/pi-ai").ToolCall[], tools: Map<string, StoryTool>) {
	if (calls.length < 2) return false;
	if (calls.every((call) => tools.get(call.name)?.readOnly)) return true;
	const paths = new Set<string>();
	for (const call of calls) {
		const tool = tools.get(call.name);
		if (!tool?.parallel || !Value.Check(tool.parameters, call.arguments)) return false;
		const scope = await tool.parallel(call.arguments);
		if (!scope || scope.some((path) => paths.has(path))) return false;
		for (const path of scope) paths.add(path);
	}
	return true;
}

function registerTool(
	session: StorySession,
	tool: StoryTool,
	parallel: () => boolean,
	spec?: TaskSpec,
): ToolRegistration {
	return defineTool({
		name: tool.name,
		description: tool.description,
		parameters: tool.parameters,
		get executionMode() {
			return parallel() ? ("parallel" as const) : ("sequential" as const);
		},
		replay: "unsafe",
		prepareArguments(input) {
			if (!Value.Check(tool.parameters, input))
				throw new ToolRejection("invalid_tool_arguments", describeArgumentErrors(tool.parameters, input));
			return input;
		},
		async execute(args, api, ctx) {
			const id = actionId(api.taskId);

			try {
				session.throwIfInterrupted();
				const result = await tool.execute(id, args, ctx.abortSignal);
				session.throwIfInterrupted();
				// 可续做的结果与 Pi 的工具消息同时持久化，父 Agent 只收到领域摘要。
				const submitted = result.terminate && spec && typeof spec.result === "function" ? spec.result() : undefined;
				const details = submitted === undefined ? result.details : { submission: submitted };
				return {
					output: result.content,
					...(details === undefined ? {} : { details: copyJson(details) }),
					...(result.terminate ? { control: { terminate: true } } : {}),
				};
			} catch (error) {
				const rejected = rejectionForToolError(error);
				if (rejected instanceof ToolRejection)
					return { isError: true, output: [{ type: "text", text: rejected.message }] };
				if (spec && rejected instanceof AgentError && rejected.code === "review_input_changed") {
					return {
						isError: true,
						control: { terminate: true },
						details: copyJson({ failure: executionFailure(rejected) }),
						output: [{ type: "text", text: rejected.message }],
					};
				}
				if (!ctx.abortSignal?.aborted) session.failure ??= executionFailure(error);
				throw error;
			}
		},
	});
}

export async function installAgent(
	session: StorySession,
	conversation: Conversation,
	binding: ModelBindingSnapshot,
	instructions: string,
	tools: StoryTool[],
	spec?: TaskSpec,
): Promise<AgentChange> {
	const provider = await session.options.pi.snapshot(ProviderDoc, conversation.id, context);
	if (!provider) throw new Error("Pi provider identity is missing");
	session.options.bindings.set(provider.sessionId, {
		snapshot: binding,
		async begin() {
			try {
				await session.checkUsage();
				await conversation.commit(async (tx) => {
					(await tx.doc(StoryDoc, conversation.id)).calls++;
				}, context);
				session.throwIfInterrupted();
			} catch (error) {
				session.failure ??= executionFailure(error);
				throw error;
			}
		},
		async confirm() {
			await conversation.commit(async (tx) => {
				(await tx.doc(StoryDoc, conversation.id)).confirmedCalls++;
			}, context);
		},
	});
	let parallel = false;
	const byName = new Map(tools.map((t) => [t.name, t]));
	const root = conversation.id === ROOT;
	let nudges = 0;
	let previous: string | undefined;
	let repetitions = 0;
	let rejectedRounds = 0;
	let progress: string | undefined;
	const ext = defineExtension({
		name: `suiming.story.${conversation.id}`,
		tools: tools.map((tool) => registerTool(session, tool, () => parallel, spec)),
		hooks: [
			hook(GenerationTask, {
				beforeRequest({ messages }) {
					if (!spec?.nextReadingPage) return;
					const page = messages.findLast((m) => m.role === "user");
					if (!page) throw new Error("Missing reading page");
					return { messages: [...messages.filter((m) => m.role === "system"), page] };
				},
				async afterResponse(message) {
					if (root && message.stopReason === "length") {
						session.failure ??= executionFailure(
							new AgentError(
								"model_output_truncated",
								"回复达到本次模型的输出长度上限，内容可能不完整。发消息后可以继续。",
							),
						);
					}
					parallel = false;
					parallel = await disjoint(
						message.content.filter((p) => p.type === "toolCall"),
						byName,
					);
				},
				async afterTools(assistant, results, api, ctx) {
					await session.persistWrites();
					const message = (await api.entry(assistant, ctx))?.model?.find((m) => m.role === "assistant");
					const actions = message?.content
						.filter((item) => item.type === "toolCall")
						.map((item) => [item.name, item.arguments]);
					const outputs = await Promise.all(
						results.map(async (id) => (await api.entry(id, ctx))?.model?.find((m) => m.role === "toolResult")),
					);
					const key = sha256Hex(JSON.stringify([actions, outputs.map((item) => [item?.content, item?.isError])]));
					repetitions = key === previous ? repetitions + 1 : 1;
					previous = key;
					rejectedRounds = outputs.length > 0 && outputs.every((item) => item?.isError) ? rejectedRounds + 1 : 0;
					if (repetitions >= 3 || rejectedRounds >= 5) {
						session.failure ??= {
							code: "run_no_progress",
							message: "连续重复相同操作或多次被拒绝，已停止本轮。",
							retryable: false,
						};
					}
					return;
				},
				async onYield(answer) {
					if (session.failure) return;
					if (!root) {
						if (spec?.nextReadingPage && answer.stopReason !== "length") {
							const next = spec.nextReadingPage(messageText(answer));
							if (next !== undefined) return { kind: "continue" as const, continue: next };
						}
						if (spec && spec.result !== "reply" && nudges++ < 2) {
							const name = tools.find((item) => item.submission)?.name;
							return {
								kind: "continue" as const,
								continue: `这项任务需要用 ${name} 提交校验后的结果。请完成并提交。`,
							};
						}
						return;
					}
					const goal = session.goal;
					if (goal?.status !== "active") return;
					const now = session.options.now().toISOString();
					const scan = await session.scan();
					const current = JSON.stringify([
						session.currentRevisionId,
						scan.artifacts.map((a) => [a.path, sha256Buffer(a.bytes)]),
					]);
					if (current === progress) {
						await session.setGoal({
							...goal,
							status: "blocked",
							reason: "自动续跑没有改动作品，请确认下一步。",
							updatedAt: now,
						});
						return;
					}
					progress = current;
					const next = { ...goal, autoTurns: goal.autoTurns + 1, updatedAt: now };
					await session.setGoal(next);
					const messageId = `${session.sessionId}:goal:${goal.setAt}:${next.autoTurns}`;
					session.projection.events.emit(
						{
							type: EventType.ACTIVITY_SNAPSHOT,
							activityType: "suiming.progress",
							messageId,
							replace: true,
							content: { label: "按目标继续", status: "completed", summary: `自动续跑第 ${next.autoTurns} 轮` },
						},
						messageId,
					);
					return { kind: "continue" as const, continue: goalContinuation(next) };
				},
			}),
		],
	});
	session.options.registry.install(ext);
	return {
		model: { provider: binding.provider, modelId: binding.model },
		thinkingLevel: binding.thinking === "default" ? null : (binding.thinking ?? null),
		instructions,
		extensions: [ext],
		...(spec?.maxTurns !== undefined ? { maxTurns: spec.maxTurns } : {}),
		...(spec?.result === "reply" ? { compaction: { enabled: false } } : {}),
	};
}

export function modelFailure(reason: string, detail: unknown): AgentError {
	const message = typeof detail === "string" ? detail : undefined;
	if (["interrupted", "aborted", "orphaned"].includes(reason))
		return new AgentError("run_interrupted", message ?? "本轮已中止");
	if (reason === "turn_limit") return new AgentError("task_not_submitted", "子任务到达轮次上限，没有交付结果");
	return new AgentError("model_call_failed", message ?? reason);
}
