export {
	type SessionEvent,
	type SessionEventBody,
	type SessionEventListener,
	SessionEventSchema,
} from "@suiming/sdk";

import { randomUUID } from "node:crypto";
import {
	EventType,
	type SessionEvent,
	type SessionEventBody,
	type SessionEventListener,
	validateProductEvent,
} from "@suiming/sdk";
import jsonPatch from "fast-json-patch";

type TextStart = Extract<SessionEventBody, { type: EventType.TEXT_MESSAGE_START }>;
type Activity = Extract<SessionEventBody, { type: EventType.ACTIVITY_SNAPSHOT }>;

/** 从日志派生仍在流的消息；一次运行或子任务结束后，旧的半截文本只能作为历史保留。 */
export function openTextMessages(events: readonly SessionEvent[]): TextStart[] {
	const open = new Map<string, TextStart>();
	for (const { event } of events) {
		if (event.type === EventType.TEXT_MESSAGE_START) open.set(event.messageId, event);
		else if (event.type === EventType.TEXT_MESSAGE_END) open.delete(event.messageId);
		else if (
			event.type === EventType.RUN_STARTED ||
			event.type === EventType.RUN_FINISHED ||
			event.type === EventType.RUN_ERROR
		)
			open.clear();
		else if (event.type === EventType.SUBAGENT_FINISHED || event.type === EventType.SUBAGENT_ERROR) {
			for (const [id, message] of open) if (message.subagentRunId === event.subagentRunId) open.delete(id);
		}
	}
	return [...open.values()];
}

/** 当前 turn 尚在运行的活动；结束状态由执行存储与生命周期一起确认，不依赖进程的 finally。 */
export function openActivities(events: readonly SessionEvent[]): Activity[] {
	const open = new Map<string, Activity>();
	for (const { event } of events) {
		if (
			event.type !== EventType.ACTIVITY_SNAPSHOT ||
			!["suiming.action", "suiming.progress"].includes(event.activityType)
		)
			continue;
		if (event.content.status === "running") open.set(event.messageId, event);
		else open.delete(event.messageId);
	}
	return [...open.values()];
}

/** 唯一 UI 事件日志；确认后发布，稳定 id 补发去重，订阅错误与持久错误分开处理。 */
export class SessionEventStream {
	readonly sessionId: string;
	readonly #now: () => Date;
	readonly #listeners = new Set<SessionEventListener>();
	readonly #events: SessionEvent[];
	readonly #ids: Map<string, SessionEvent>;
	/** 每条消息已持久的正文，随事件追加；流式补发每 40ms 一次，不能每次扫一遍整个会话的事件。 */
	readonly #texts = new Map<string, string>();
	readonly #persist: ((event: SessionEvent) => void) | undefined;
	#failure: { error: unknown } | undefined;
	#sequence: number;
	constructor(
		sessionId: string,
		now: () => Date = () => new Date(),
		options: {
			history?: SessionEvent[];
			persist?: (event: SessionEvent) => void;
		} = {},
	) {
		this.sessionId = sessionId;
		this.#now = now;
		this.#persist = options.persist;
		this.#events = structuredClone(options.history ?? []);
		this.#sequence = this.#events.at(-1)?.sequence ?? 0;
		this.#ids = new Map(this.#events.map((event) => [event.id, event]));
		for (const event of this.#events) this.#indexText(event);
	}
	#indexText({ event }: SessionEvent): void {
		if (event.type === EventType.TEXT_MESSAGE_CONTENT)
			this.#texts.set(event.messageId, (this.#texts.get(event.messageId) ?? "") + event.delta);
	}
	subscribe(listener: SessionEventListener): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}
	/** 增量只在写入边界展开一次。重试从原事件之前找依据，不能把同一个补丁再套在最新结果上。 */
	#snapshot(
		event: Extract<SessionEventBody, { type: EventType.ACTIVITY_DELTA }> | Activity,
		before: number,
	): Activity {
		for (let i = this.#events.length - 1; i >= 0; i--) {
			const item = this.#events[i];
			if (!item || item.sequence >= before) continue;
			const base = item.event;
			if (
				base.type === EventType.RUN_STARTED ||
				base.type === EventType.RUN_FINISHED ||
				base.type === EventType.RUN_ERROR
			)
				break;
			if (base.type !== EventType.ACTIVITY_SNAPSHOT || base.messageId !== event.messageId) continue;
			if (base.activityType !== event.activityType || base.subagentRunId !== event.subagentRunId)
				throw new Error("Activity type or owner changed during update");
			if (event.type === EventType.ACTIVITY_SNAPSHOT) return base;
			const { newDocument } = jsonPatch.applyPatch(base.content, structuredClone(event.patch), true, false);
			const updated = { ...base, replace: true, content: newDocument };
			validateProductEvent(updated);
			return updated;
		}
		if (event.type === EventType.ACTIVITY_SNAPSHOT) return event;
		throw new Error("Activity update requires a snapshot in this turn");
	}
	emit(event: SessionEventBody, id: string = randomUUID()): SessionEvent {
		this.assertWritable();
		validateProductEvent(event);
		const previous = this.#ids.get(id);
		if (
			event.type === EventType.ACTIVITY_DELTA ||
			(event.type === EventType.ACTIVITY_SNAPSHOT && event.replace === false)
		)
			event = this.#snapshot(event, previous?.sequence ?? this.#sequence + 1);
		if (previous !== undefined) {
			if (JSON.stringify(previous.event) !== JSON.stringify(event))
				throw new Error(`Event ${id} changed during replay`);
			return structuredClone(previous);
		}
		const envelope: SessionEvent = {
			sessionId: this.sessionId,
			sequence: this.#sequence + 1,
			at: this.#now().toISOString(),
			id,
			event,
		};
		try {
			this.#persist?.(structuredClone(envelope));
		} catch (error) {
			this.#failure = { error };
			throw error;
		}
		this.#sequence = envelope.sequence;
		const stored = structuredClone(envelope);
		this.#events.push(stored);
		this.#ids.set(id, stored);
		this.#indexText(envelope);
		for (const listener of this.#listeners) {
			try {
				listener(structuredClone(envelope));
			} catch {
				/* UI listener 隔离。 */
			}
		}
		return structuredClone(envelope);
	}
	messageText(messageId: string): string {
		return this.#texts.get(messageId) ?? "";
	}
	/**
	 * 已确认完整模型响应可以补齐尚未发布的文本；不依赖易丢失的 streaming callback。子任务的话带 `subagentRunId`
	 * （就是 task id，AG-UI 的 subagent 标准写法），根 Agent 与作者的话不带。
	 */
	message(
		messageId: string,
		text: string,
		complete: boolean,
		metadata: Record<string, unknown>,
		role: "assistant" | "user" = "assistant",
		subagentRunId?: string,
	): void {
		const previous = this.messageText(messageId);
		if (!text.startsWith(previous)) throw new Error(`Message ${messageId} does not match persisted prefix`);
		if (text.length === 0) return;
		const origin = subagentRunId === undefined ? {} : { subagentRunId };
		this.emit({ type: EventType.TEXT_MESSAGE_START, messageId, role, metadata, ...origin }, `${messageId}:start`);
		const delta = text.slice(previous.length);
		if (delta.length > 0)
			this.emit(
				{ type: EventType.TEXT_MESSAGE_CONTENT, messageId, delta, metadata, ...origin },
				`${messageId}:text:${previous.length}`,
			);
		if (complete) {
			this.emit({ type: EventType.TEXT_MESSAGE_END, messageId, metadata, ...origin }, `${messageId}:end`);
		}
	}
	assertWritable(): void {
		if (this.#failure !== undefined) throw this.#failure.error;
	}
	/** 最后一条已持久事件的序号；turn 开始时记下，结束时的对账只看这之后的事件。 */
	lastSequence(): number {
		return this.#sequence;
	}
	/** 序号大于 sequence 的已持久事件，不必为一个 turn 克隆整个会话的事件。 */
	durableEventsAfter(sequence: number): SessionEvent[] {
		const index = this.#events.findIndex((event) => event.sequence > sequence);
		return index < 0 ? [] : structuredClone(this.#events.slice(index));
	}
}
