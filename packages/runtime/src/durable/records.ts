import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { copyJson, type JsonRepresentation } from "@earendil-works/chord/json";
import type { ToolCall, ToolResultMessage } from "@earendil-works/pi-ai";
import {
	type ConversationId,
	type Cursor,
	defineDoc,
	type EntryId,
	type EntryRecord,
	type Harness,
	InboxDoc,
	LiveDoc,
	ROOT_CONVERSATION_ID as ROOT,
	type Storage,
	type TaskId,
	type ToolTaskInput,
	type ToolTaskResult,
	UsageDoc,
	type UsageState,
} from "@earendil-works/pi-durable";
import type { SessionGoal } from "@suiming/sdk";
import { sha256Hex } from "@suiming/story";
import { ArtifactError } from "../artifact/errors.js";
import type { ExecutionEntities, ExecutionFailure, ModelUsage, SessionRecord, TaskRecord } from "../execution/types.js";
import type { ModelBindingSnapshot } from "../model/model-gateway.js";

export { context, ROOT };

/** Pi 管理输入、消息、运行、工具、用量、恢复。这个扩展文档只描述创作语义。 */
export type StoryMetadata = {
	createdAt: string;
	updatedAt: string;
	binding?: ModelBindingSnapshot;
	title?: string;
	goal?: SessionGoal;
	discuss?: boolean;
	baseRevisionId?: string;
	writes?: import("../artifact/checkout-selection.js").ObservedWrite[];
	turn: number;
	authorCount: number;
	calls: number;
	confirmedCalls: number;
	failure?: ExecutionFailure;
	resultEntry?: EntryId;
	role?: { key: string; inputDigest?: string; parent?: { taskId?: string; actionId: string } };
	kind?: "rank";
};
/** 配置是冻结的只读值。Pi 文档需要自己的可写 JSON 副本。 */
export function storedBinding(value: ModelBindingSnapshot) {
	return copyJson(value) as JsonRepresentation<ModelBindingSnapshot>;
}

/** 压缩记录和工具结果可能比最终答复还晚落盘。以 Pi 在作者输入上确认的 answer 为准。 */
export async function lastAnswer({ store }: Journal) {
	let cursor: Cursor | undefined;
	do {
		const page = await store.scanSubmissions({ conversationId: ROOT, order: "descending" }, 16, cursor, context);
		for (const submission of page.items) {
			if (submission.type !== "input") continue;
			if (submission.status !== "done") return;
			const answer = await store.entry(submission.answer, context);
			return answer?.entry.model?.find((message) => message.role === "assistant");
		}
		cursor = page.next;
	} while (cursor);
}

export const StoryDoc = defineDoc<JsonRepresentation<StoryMetadata>>({
	kind: "suiming.story",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ createdAt: "", updatedAt: "", authorCount: 0, turn: 0, calls: 0, confirmedCalls: 0 }),
	checkpointWhen: () => false,
});

export type AuthorInput = { sequence: number; text: string; fingerprint: string };
export const AUTHOR_ENTRY = "suiming.author";

export type Journal = { pi: Harness; store: Storage };

export function actionId(id: TaskId): string {
	return `action_${id}`;
}
export function piTaskId(action: string): TaskId | undefined {
	if (!/^action_[1-9]\d*$/u.test(action)) return;
	const n = Number(action.slice(7));
	if (Number.isSafeInteger(n)) return n as TaskId;
}

/** 一个委派动作只拥有一个子对话。Pi 的 owner_task_id 索引直接定位原任务。 */
export async function childConversation(store: Storage, ownerTaskId: TaskId) {
	const children = await store.scanConversations({ ownerTaskId }, 2, undefined, context);
	if (children.items.length > 1) throw new Error("Unexpected multiple conversations for one delegation");
	return children.items[0]?.id;
}
export function taskId(sessionId: string, id: ConversationId): string {
	return `task_${sha256Hex(`${sessionId}:${id}`)}`;
}
export function runId(sessionId: string, n: number): string {
	return `${sessionId}_turn_${n}`;
}

export function usageOf(usage: UsageState | undefined, calls: number, confirmedCalls: number): ModelUsage {
	const sum: ModelUsage = {
		calls,
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		reasoning: 0,
		totalTokens: 0,
		costUsd: 0,
	};
	if (calls !== confirmedCalls) sum.confirmedCalls = confirmedCalls;
	for (const item of Object.values(usage?.models ?? {})) {
		sum.input += item.input;
		sum.output += item.output;
		sum.cacheRead += item.cacheRead;
		sum.cacheWrite += item.cacheWrite;
		sum.reasoning += item.reasoning ?? 0;
		sum.totalTokens += item.totalTokens;
		sum.costUsd += item.cost.total;
	}
	return sum;
}

/** 工作台只查询待送达输入。需要历史时按 submission 查原始输入，不读取所有工具结果。 */
export async function readAuthorInputs({ pi, store }: Journal, pendingOnly = false) {
	const result = new Map<number, { sequence: number; text: string; delivered: boolean }>();
	const inbox = await pi.snapshot(InboxDoc, ROOT, context);
	for (const item of inbox?.items ?? []) {
		if (item.mode === "write" || item.entry?.kind !== AUTHOR_ENTRY) continue;
		const { sequence, text } = item.entry.data as AuthorInput;
		result.set(sequence, { sequence, text, delivered: false });
	}
	if (!pendingOnly) {
		let cursor: Cursor | undefined;
		do {
			const page = await store.scanSubmissions({ conversationId: ROOT }, 200, cursor, context);
			for (const item of page.items) {
				if (item.type !== "input" || item.entry === undefined) continue;
				const entry = (await store.entry(item.entry, context))?.entry;
				if (entry?.kind !== AUTHOR_ENTRY) continue;
				const { sequence, text } = entry.data as AuthorInput;
				// 扫描期间由 inbox 进入对话的输入，只保留送达后的状态。
				result.set(sequence, { sequence, text, delivered: true });
			}
			cursor = page.next;
		} while (cursor);
	}
	return [...result.values()].sort((a, b) => a.sequence - b.sequence);
}

/** requestId 对应的原始 author entry 可能还在 Pi 的 steering inbox 里。 */
export async function replay(
	{ pi, store }: Journal,
	requestId: string,
	fingerprint: string,
): Promise<number | undefined> {
	const submission = await store.submissionByRequest(ROOT, requestId, context);
	if (!submission) return;
	const data =
		submission.entry !== undefined
			? (await store.entry(submission.entry, context))?.entry.data
			: (await pi.snapshot(InboxDoc, ROOT, context))?.items.find((item) => item.id === submission.id)?.entry?.data;
	const input = data as AuthorInput | undefined;
	if (!input || input.fingerprint !== fingerprint)
		throw new ArtifactError("command_conflict", "同一命令不能重复提交不同的内容");
	return input.sequence;
}

export async function readAction(
	store: Storage,
	id: string,
	conversationId?: ConversationId,
): Promise<
	| {
			call: ToolCall;
			message?: ToolResultMessage;
			entry?: EntryRecord;
			conversationId: ConversationId;
	  }
	| undefined
> {
	const taskId = piTaskId(id);
	if (taskId === undefined) return;
	const task = await store.task(taskId, context);
	if (task?.kind !== "pi.tool" || (conversationId !== undefined && task.conversationId !== conversationId)) return;
	const input = task.input as ToolTaskInput;
	if (input.kind !== "model") return;
	const assistant = (await store.entry(input.assistant, context))?.entry.model?.find((m) => m.role === "assistant");
	const call = assistant?.content.find((p): p is ToolCall => p.type === "toolCall" && p.id === input.callId);
	if (!call) return;
	const outcome = task.state.status === "terminal" ? task.state.outcome : undefined;
	const result = outcome?.status === "completed" ? (outcome.result as ToolTaskResult) : undefined;
	const entry = result?.kind === "model" ? (await store.entry(result.entryId, context))?.entry : undefined;
	const message = entry?.model?.find((m) => m.role === "toolResult");
	return { call, conversationId: task.conversationId, ...(entry ? { entry } : {}), ...(message ? { message } : {}) };
}

export async function conversationIds(store: Storage): Promise<ConversationId[]> {
	const ids: ConversationId[] = [];
	let cursor: Cursor | undefined;
	do {
		const page = await store.scanConversations({}, 100, cursor, context);
		ids.push(...page.items.map((row) => row.id));
		cursor = page.next;
	} while (cursor);
	return ids;
}

export const interrupted: ExecutionFailure = {
	code: "process_restart",
	message: "上次运行在进程退出时中断。发消息后从原处继续。",
	retryable: true,
};

export async function taskView(
	pi: Harness,
	sessionId: string,
	id: ConversationId,
	owner: boolean,
): Promise<TaskRecord | undefined> {
	const doc = await pi.snapshot(StoryDoc, id, context);
	if (!doc?.role || !doc.binding) return;
	const live = await pi.snapshot(LiveDoc, id, context);
	const status = doc.resultEntry
		? "completed"
		: owner && live?.run
			? "running"
			: doc.failure && !["run_interrupted", "turn_usage_checkpoint"].includes(doc.failure.code)
				? "failed"
				: "interrupted";
	return {
		id: taskId(sessionId, id),
		sessionId,
		kind: doc.binding.modelProfileId,
		key: doc.role.key,
		...(doc.role.parent ? { parent: doc.role.parent } : {}),
		...(doc.title ? { title: doc.title } : {}),
		status,
		model: doc.binding,
		usage: usageOf(await pi.snapshot(UsageDoc, id, context), doc.calls, doc.confirmedCalls),
		...(doc.resultEntry ? { result: { kind: "entry" as const, id: String(doc.resultEntry) } } : {}),
		...(doc.failure ? { failure: doc.failure } : {}),
		createdAt: doc.createdAt,
		updatedAt: doc.updatedAt,
		version: doc.turn * 2 + (status === "running" ? 0 : 1),
	};
}

export async function readViews(
	journal: Journal,
	projectId: string,
	sessionId: string,
	owner: boolean,
): Promise<ExecutionEntities> {
	const { pi, store } = journal;
	const doc = await pi.snapshot(StoryDoc, ROOT, context);
	if (!doc?.turn) return { sessions: [], tasks: [] };
	const tasks: TaskRecord[] = [];
	for (const id of await conversationIds(store)) {
		if (id === ROOT) continue;
		const task = await taskView(pi, sessionId, id, owner);
		if (task) tasks.push(task);
	}
	const live = await pi.snapshot(LiveDoc, ROOT, context);
	const pending = doc.kind === "rank" ? !doc.resultEntry && !doc.failure : Boolean(live?.run);
	const running = owner && pending;
	const failure = pending && !owner ? interrupted : doc.failure?.code === "run_interrupted" ? undefined : doc.failure;
	const usage = usageOf(await pi.usage(context), doc.calls, doc.confirmedCalls);
	for (const task of tasks)
		if (task.usage) {
			if (usage.confirmedCalls !== undefined || task.usage.confirmedCalls !== undefined)
				usage.confirmedCalls =
					(usage.confirmedCalls ?? usage.calls) + (task.usage.confirmedCalls ?? task.usage.calls);
			usage.calls += task.usage.calls;
		}
	const session: SessionRecord = {
		id: sessionId,
		projectId,
		kind: doc.kind ?? "agent",
		status: running ? "running" : "idle",
		turn: doc.turn,
		turnId: runId(sessionId, doc.turn),
		usage,
		...(doc.binding ? { model: doc.binding } : {}),
		...(doc.title ? { title: doc.title } : {}),
		...(doc.discuss !== undefined ? { discuss: doc.discuss } : {}),
		...(doc.goal ? { goal: doc.goal } : {}),
		...(doc.baseRevisionId ? { baseRevisionId: doc.baseRevisionId } : {}),
		...(failure ? { lastFailure: failure } : {}),
		...(doc.resultEntry ? { result: { kind: "entry" as const, id: String(doc.resultEntry) } } : {}),
		createdAt: doc.createdAt,
		updatedAt: doc.updatedAt,
		version: doc.turn * 2 + (running ? 0 : 1),
	};
	return { sessions: [session], tasks };
}
