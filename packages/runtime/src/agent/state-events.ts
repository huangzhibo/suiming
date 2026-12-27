import { EventType, type SessionEventBody, validateProductEvent } from "@suiming/sdk";
import type { ExecutionEntities, ExecutionFailure } from "../execution/types.js";

export interface ConfirmedStateEvent {
	sessionId: string;
	id: string;
	event: SessionEventBody;
}

/** 正常收尾与进程恢复共用同一判断。等待作者继续的用量检查点不会触发客户端的故障处理。 */
export function turnEnd(sessionId: string, turnId: string, failure?: ExecutionFailure): SessionEventBody {
	const metadata = { suiming: { sessionId } };
	if (failure && failure.code !== "run_interrupted" && failure.code !== "turn_usage_checkpoint")
		return { type: EventType.RUN_ERROR, code: failure.code, message: failure.message, metadata };
	return {
		type: EventType.RUN_FINISHED,
		threadId: sessionId,
		runId: turnId,
		outcome: { type: "success" },
		...(failure ? { result: failure } : {}),
		metadata,
	};
}

/**
 * 从 Pi 已提交状态派生，投影落盘后才通知界面。
 *
 * AG-UI 的 threadId 是 sessionId，runId 是 turn id。每轮以 RUN_STARTED 开始，以 RUN_FINISHED 或 RUN_ERROR 结束。
 * 官方客户端按运行生命周期校验整条流，所以 `suiming.session` 只在运行中与运行收尾时发；
 * 新建 session 这类运行之外的变化不发，session 列表本来就走查询。
 *
 * 子任务是 AG-UI 的 subagent，`subagentRunId` 就是 task id：开始跑（新建或续跑）发 SUBAGENT_STARTED，
 * 完成发 SUBAGENT_FINISHED（success），失败发 SUBAGENT_ERROR，打断或停在用量检查点发 SUBAGENT_FINISHED（suspended），
 * 下一轮续跑时以同一个 id 再发 SUBAGENT_STARTED。官方客户端要求 RUN_FINISHED 之前子任务都已结束，所以同一次确认里
 * 子任务的事件排在这个 session 的 RUN_FINISHED 之前。2026-10-05 之前另发一份自定义的 `suiming.task` 活动，
 * 而且排在 RUN_FINISHED 之后。
 */
export function executionProductEvents(before: ExecutionEntities, after: ExecutionEntities): ConfirmedStateEvent[] {
	const events: ConfirmedStateEvent[] = [];
	const previousSessions = new Map(before.sessions.map((session) => [session.id, session]));
	const previousTasks = new Map(before.tasks.map((task) => [task.id, task]));
	const taskEvents = new Map<string, ConfirmedStateEvent[]>();
	for (const task of after.tasks) {
		const previous = previousTasks.get(task.id);
		if (previous?.version === task.version || previous?.status === task.status) continue;
		const event = subagentEvent(task, previous?.status);
		if (event === undefined) continue;
		const list = taskEvents.get(task.sessionId) ?? [];
		list.push({ sessionId: task.sessionId, id: `${task.id}:state:${task.version}`, event });
		taskEvents.set(task.sessionId, list);
	}
	for (const session of after.sessions) {
		const previous = previousSessions.get(session.id);
		if (previous?.version === session.version) continue;
		const turnId = session.turnId;
		const metadata = { suiming: { sessionId: session.id } };
		if (turnId !== undefined && previous?.turnId !== turnId)
			events.push({
				sessionId: session.id,
				id: `${turnId}:started`,
				event: { type: EventType.RUN_STARTED, threadId: session.id, runId: turnId, metadata },
			});
		if (session.status === "running" || previous?.status === "running")
			events.push({
				sessionId: session.id,
				id: `${session.id}:state:${session.version}`,
				event: {
					type: EventType.CUSTOM,
					name: "suiming.session",
					value: {
						status: session.status,
						version: session.version,
						turn: session.turn,
						...(session.lastFailure === undefined ? {} : { lastFailure: session.lastFailure }),
						...(session.usage === undefined ? {} : { usage: session.usage }),
					},
				},
			});
		events.push(...(taskEvents.get(session.id) ?? []));
		taskEvents.delete(session.id);
		if (turnId !== undefined && previous?.status === "running" && session.status !== "running") {
			events.push({
				sessionId: session.id,
				id: `${turnId}:finished`,
				event: turnEnd(session.id, turnId, session.lastFailure),
			});
		}
	}
	// session 这次没变（子任务在一轮中间开始或结束）的，跟在后面
	for (const list of taskEvents.values()) events.push(...list);
	for (const record of events) validateProductEvent(record.event);
	return events;
}

/** 子任务状态的一次变化对应的 AG-UI subagent 事件；没有对应的（如 interrupted 之间）不发。 */
function subagentEvent(
	task: ExecutionEntities["tasks"][number],
	previous: ExecutionEntities["tasks"][number]["status"] | undefined,
): SessionEventBody | undefined {
	const subagentRunId = task.id;
	if (task.status === "running") return { type: EventType.SUBAGENT_STARTED, subagentRunId, name: task.kind };
	if (previous !== "running") return undefined;
	if (task.status === "completed")
		return { type: EventType.SUBAGENT_FINISHED, subagentRunId, outcome: { type: "success" } };
	if (task.status === "interrupted")
		return { type: EventType.SUBAGENT_FINISHED, subagentRunId, outcome: { type: "suspended" } };
	return {
		type: EventType.SUBAGENT_ERROR,
		subagentRunId,
		message: task.failure?.message ?? "子任务失败",
		...(task.failure === undefined ? {} : { code: task.failure.code }),
	};
}
