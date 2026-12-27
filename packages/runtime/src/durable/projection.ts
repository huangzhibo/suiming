import type { AssistantMessage, ToolCall } from "@earendil-works/pi-ai";
import type { CommitPublication, ConversationId, EntryRecord, LiveState, TaskId } from "@earendil-works/pi-durable";
import { AuthorChoiceSchema, EventType, SuimingSessionNoticeSchema, type SuimingTurnSummary } from "@suiming/sdk";
import { Value } from "typebox/value";
import { openActivities, openTextMessages, type SessionEventStream } from "../agent/events.js";
import { readProjectStatus } from "../agent/project-status.js";
import { executionProductEvents, turnEnd } from "../agent/state-events.js";
import { textWrittenWithoutContext, turnSummary } from "../agent/turn-summary.js";
import type { ArtifactCandidate } from "../artifact/types.js";
import type { ExecutionEntities, SessionRecord, TaskRecord } from "../execution/types.js";
import { AUTHOR_ENTRY, type AuthorInput, actionId, interrupted, ROOT, runId, taskId } from "./records.js";
import type { StorySession } from "./story-session.js";

export function messageText(message: AssistantMessage): string {
	return message.content.map((item) => (item.type === "text" ? item.text : "")).join("");
}

function actionTarget(args: unknown): { target?: string } {
	if (!args || typeof args !== "object") return {};
	const fields = args as Record<string, unknown>;
	for (const key of ["path", "textId", "storyBeatId", "query", "messageId", "previewId", "taskId"]) {
		if (typeof fields[key] === "string" && fields[key]) return { target: [...fields[key]].slice(0, 160).join("") };
	}
	return {};
}

/** 只消费 Pi 已提交的 entry 和 live 进度。界面日志不参与调度、恢复或构造模型上下文。 */
export class Projection {
	readonly sessionId: string;
	readonly #calls = new Map<ConversationId, Map<string, ToolCall>>();
	readonly #started = new Set<TaskId>();
	readonly #pending: CommitPublication[] = [];
	readonly #metadata;
	readonly #start: number;
	#turnId: string | undefined;
	#failure: unknown;
	authorMessages = 0;
	constructor(
		readonly events: SessionEventStream,
		private readonly publish: (before: ExecutionEntities, after: ExecutionEntities) => void,
	) {
		this.sessionId = events.sessionId;
		this.#metadata = { suiming: { sessionId: events.sessionId } };
		this.#start = events.lastSequence();
	}

	assertWritable() {
		if (this.#failure) throw this.#failure;
		this.events.assertWritable();
	}

	#publish(before: ExecutionEntities, after: ExecutionEntities) {
		for (const item of executionProductEvents(before, after)) this.events.emit(item.event, item.id);
		this.publish(before, after);
	}

	start(record: SessionRecord) {
		this.#finishDangling();
		this.#turnId = record.turnId;
		this.#publish({ sessions: [], tasks: [] }, { sessions: [record], tasks: [] });
		for (const publication of this.#pending) this.advance(publication);
		this.#pending.length = 0;
	}

	child(task: TaskRecord, previous?: TaskRecord) {
		if (previous) this.#closePartial(task.id);
		this.#publish({ sessions: [], tasks: previous ? [previous] : [] }, { sessions: [], tasks: [task] });
	}

	finish(start: SessionRecord, end: SessionRecord) {
		this.#closePartial();
		this.#publish({ sessions: [start], tasks: [] }, { sessions: [end], tasks: [] });
		this.assertWritable();
	}

	#closePartial(child?: string, history = this.events.durableEventsAfter(this.#start)) {
		for (const item of openTextMessages(history)) {
			if (child !== undefined && item.subagentRunId !== child) continue;
			this.events.emit(
				{
					type: EventType.TEXT_MESSAGE_END,
					messageId: item.messageId,
					metadata: this.#metadata,
					...(item.subagentRunId ? { subagentRunId: item.subagentRunId } : {}),
				},
				`${item.messageId}:end`,
			);
		}
		for (const item of openActivities(history)) {
			if (child !== undefined && item.subagentRunId !== child) continue;
			this.events.emit(
				{ ...item, content: { ...item.content, status: "interrupted" } },
				`${item.messageId}:interrupted`,
			);
		}
	}

	#finishDangling() {
		const history = this.events.durableEventsAfter(0);
		const last = history.findLast(
			({ event }) =>
				event.type === EventType.RUN_STARTED ||
				event.type === EventType.RUN_FINISHED ||
				event.type === EventType.RUN_ERROR,
		)?.event;
		if (last?.type !== EventType.RUN_STARTED) return;
		// 空闲通知和终止事件之间进程也可能退出。已落盘的结果必须原样保留。
		const notice = history.findLast(
			({ event }) => event.type === EventType.CUSTOM && event.name === "suiming.session",
		)?.event;
		const result =
			notice?.type === EventType.CUSTOM &&
			Value.Check(SuimingSessionNoticeSchema, notice.value) &&
			notice.value.status === "idle" &&
			runId(this.sessionId, notice.value.turn) === last.runId
				? notice.value.lastFailure
				: interrupted;
		this.#closePartial(undefined, history);
		const children = new Set<string>();
		for (const { event } of history) {
			if (event.type === EventType.SUBAGENT_STARTED) children.add(event.subagentRunId);
			if (event.type === EventType.SUBAGENT_FINISHED || event.type === EventType.SUBAGENT_ERROR)
				children.delete(event.subagentRunId);
		}
		for (const subagentRunId of children)
			this.events.emit({ type: EventType.SUBAGENT_FINISHED, subagentRunId, outcome: { type: "suspended" } });
		this.events.emit(turnEnd(this.sessionId, last.runId, result), `${last.runId}:finished`);
	}

	async summary(session: StorySession, start: ArtifactCandidate, stopped: boolean) {
		if (!this.#turnId) return;
		let content: SuimingTurnSummary;
		try {
			const end = await session.scan();
			const status = await readProjectStatus(session.projectPort, end, { stale: false });
			content = turnSummary(start, end, {
				authorMessages: this.authorMessages,
				revisions: session.revisionsThisTurn,
				uncommitted: status.candidate.uncommittedChanges,
				textWithoutContext: textWrittenWithoutContext(this.events.durableEventsAfter(this.#start)),
			});
			if (stopped) content.stopped = true;
		} catch {
			return;
		}
		const messageId = `${this.#turnId}:summary`;
		this.events.emit(
			{ type: EventType.ACTIVITY_SNAPSHOT, activityType: "suiming.turn", replace: true, content, messageId },
			messageId,
		);
	}

	advance(publication: CommitPublication) {
		if (!this.#turnId) {
			this.#pending.push(publication);
			return;
		}
		try {
			for (const change of publication.changes) {
				if (change.type === "entry") this.#entry(change.value);
				if (
					change.type === "document" &&
					change.kind === "change" &&
					change.record.kind === "pi.live" &&
					change.conversationId
				) {
					this.#live(change.conversationId, change.value as LiveState);
				}
			}
		} catch (error) {
			this.#failure ??= error;
		}
	}

	#live(id: ConversationId, live: LiveState) {
		const subagentRunId = id === ROOT ? undefined : taskId(this.sessionId, id);
		if (live.generation?.message && live.run) {
			this.#message(live.run.taskId, live.generation.message, false, subagentRunId);
		}
		for (const slot of live.tools ?? []) {
			if (!slot.taskId || this.#started.has(slot.taskId)) continue;
			this.#started.add(slot.taskId);
			const messageId = actionId(slot.taskId);
			const target = actionTarget(this.#calls.get(id)?.get(slot.callId)?.arguments);
			this.events.emit(
				{
					type: EventType.ACTIVITY_SNAPSHOT,
					messageId,
					activityType: "suiming.action",
					replace: true,
					...(subagentRunId ? { subagentRunId } : {}),
					content: { label: slot.name, status: "running", ...target },
				},
				`${messageId}:start`,
			);
		}
	}

	#message(task: TaskId, message: AssistantMessage, complete: boolean, child?: string) {
		const text = messageText(message);
		if (!text) return;
		const id = `${this.sessionId}:response:${task}`;
		const previous = this.events.messageText(id);
		// provider 可以修正尚在流式输出的文本。结束旧片段后单独显示最终文本。
		if (!text.startsWith(previous)) {
			if (!complete) return;
			this.events.emit(
				{
					type: EventType.TEXT_MESSAGE_END,
					messageId: id,
					metadata: this.#metadata,
					...(child ? { subagentRunId: child } : {}),
				},
				`${id}:end`,
			);
			this.events.message(`${id}:final`, text, true, this.#metadata, "assistant", child);
			return;
		}
		this.events.message(id, text, complete, this.#metadata, "assistant", child);
	}

	#entry(entry: EntryRecord) {
		const id = entry.conversationId;
		const subagentRunId = id === ROOT ? undefined : taskId(this.sessionId, id);
		if (entry.kind === AUTHOR_ENTRY && id === ROOT) {
			const author = entry.data as AuthorInput;
			this.authorMessages++;
			this.events.message(
				`${this.sessionId}:author:${author.sequence}`,
				author.text,
				true,
				{ suiming: { sessionId: this.sessionId, inboxSequence: author.sequence } },
				"user",
			);
		}
		if (!entry.byTaskId) return;
		for (const message of entry.model ?? []) {
			if (message.role === "assistant") {
				this.#calls.set(id, new Map(message.content.filter((p) => p.type === "toolCall").map((p) => [p.id, p])));
				this.#message(entry.byTaskId, message, true, subagentRunId);
			}
			if (message.role === "toolResult") {
				const messageId = actionId(entry.byTaskId);
				const choice =
					!message.isError &&
					!subagentRunId &&
					message.toolName === "present_choices" &&
					Value.Check(AuthorChoiceSchema, message.details)
						? message.details
						: undefined;
				// 试写结果含原文与修改，完整内容只经 session.action 按需读取。
				const summary =
					message.toolName === "preview_change"
						? undefined
						: message.content
								.map((p) => (p.type === "text" ? p.text : ""))
								.join("")
								.slice(0, 500);
				this.events.emit(
					{
						type: EventType.ACTIVITY_SNAPSHOT,
						messageId,
						activityType: "suiming.action",
						replace: true,
						...(subagentRunId ? { subagentRunId } : {}),
						content: {
							label: message.toolName,
							status: message.isError ? "failed" : "completed",
							...(choice ? { choice } : summary ? { summary } : {}),
							// 取材时可能传入 Beat。完成事件按实际读到的章对账，目录后来重排也不改历史。
							...actionTarget(
								(message.toolName === "write_context" || message.toolName === "delegate") &&
									message.details &&
									typeof message.details === "object" &&
									"textId" in message.details
									? message.details
									: this.#calls.get(id)?.get(message.toolCallId)?.arguments,
							),
							isError: message.isError,
						},
					},
					`${messageId}:result`,
				);
			}
		}
	}
}
