import type { SessionGoal } from "@suiming/sdk";
import type { ModelBindingSnapshot } from "../model/model-gateway.js";

/** 仅供 CLI、IPC 与 AG-UI 使用的只读视图。执行状态在 Pi Durable 中。 */
export type SessionStatus = "idle" | "running";
export type SessionKind = "agent" | "rank";
export type TaskStatus = "running" | "completed" | "failed" | "interrupted";

export interface ExecutionResultReference {
	kind: "entry";
	id: string;
}
export interface ExecutionFailure {
	code: string;
	message: string;
	retryable: boolean;
}

/** 一次或多次模型调用的累计用量；金额来自 pi-ai 按模型目录价格算出的 usage.cost，Suiming 不自建价格表。 */
export interface ModelUsage {
	calls: number;
	/** provider 已返回 usage 的调用数；缺省表示历史记录全部已确认。 */
	confirmedCalls?: number;
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	/** output 的子集；provider 不报告时为 0。 */
	reasoning: number;
	totalTokens: number;
	costUsd: number;
}

export interface SessionRecord {
	id: string;
	projectId: string;
	kind: SessionKind;
	status: SessionStatus;
	/** 根 Agent 当前的模型绑定；换模型在 turn 边界改它。 */
	model?: ModelBindingSnapshot;
	/** 讨论开着（ADR-0039）：根 Agent 只读。与模型一样在 turn 边界改；没有就是关着。 */
	discuss?: boolean;
	/** 作者设定的目标（ADR-0038）：执行数据，不是作品事实。作者只在 idle 时改，跑着时只由持有 turn 的进程改。 */
	goal?: SessionGoal;
	/** 已开始的 turn 数；`turnId` 是当前（或最近一个）turn 的 AG-UI runId。 */
	turn: number;
	turnId?: string;
	/** 全部 turn 与子任务的累计用量，每次模型调用后更新。 */
	usage?: ModelUsage;
	title?: string;
	/** session 已知的已提交基线：创建时是 head，作者在两个 turn 之间提交过、或本 session 阶段提交后推进。 */
	baseRevisionId?: string;
	/** 最近一个 turn 非正常结束的原因（作者一句话就能续的那类）；下一个 turn 开始时清掉。 */
	lastFailure?: ExecutionFailure;
	/** rank 之类脚本驱动的 session 的结果。 */
	result?: ExecutionResultReference;
	createdAt: string;
	updatedAt: string;
	version: number;
}

export interface TaskRecord {
	id: string;
	sessionId: string;
	kind: string;
	/** 父动作 id（或脚本给的稳定 key）；恢复按它找到已完成的子任务，不靠 JavaScript 栈。 */
	key: string;
	/** 发起委派的动作；taskId 缺省表示父是 session 的根 Agent。 */
	parent?: { taskId?: string; actionId: string };
	/** 给作者看的任务标题。 */
	title?: string;
	status: TaskStatus;
	/** 子任务创建时冻结的模型绑定，跑完为止。 */
	model?: ModelBindingSnapshot;
	usage?: ModelUsage;
	result?: ExecutionResultReference;
	failure?: ExecutionFailure;
	createdAt: string;
	updatedAt: string;
	version: number;
}

export interface ExecutionEntities {
	sessions: SessionRecord[];
	tasks: TaskRecord[];
}
export type ExecutionEntityType = "session" | "task";
export type ExecutionEntitySnapshot = SessionRecord | TaskRecord;

export interface ExecutionStateEvent {
	sequence: number;
	type: "execution.entity.changed";
	entityType: ExecutionEntityType;
	entityId: string;
	snapshot: ExecutionEntitySnapshot;
}
