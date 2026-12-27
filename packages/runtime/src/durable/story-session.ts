import type { Conversation, Cursor, Registry } from "@earendil-works/pi-durable";
import { NOOP_TELEMETRY_CONTEXT, type TelemetryContext } from "@earendil-works/pi-telemetry";
import {
	type EditorFileHandler,
	retryableErrorCode,
	type SessionGoal,
	USAGE_CHECKPOINT_TOKENS,
	type WorkbenchHandler,
} from "@suiming/sdk";
import { actionDetail, checkedProposal, proposalCommandId } from "../agent/action-detail.js";
import { type ConfinedEnvPolicy, ConfinedExecutionEnv } from "../agent/confined-env.js";
import { AgentError } from "../agent/errors.js";
import type { StoryProjectPort } from "../agent/project-port.js";
import { type StoryTool, ToolRejection } from "../agent/tool.js";
import type { CandidateScanner } from "../agent/tools.js";
import { candidateFromStoryFiles } from "../artifact/change-operations.js";
import type { ObservedWrite } from "../artifact/checkout-selection.js";
import { readOpenStoryDirectory, unrecognizedPaths } from "../artifact/open-story-directory.js";
import { changeReceiptId } from "../artifact/story-change.js";
import type { ArtifactCandidate, ProjectRevision } from "../artifact/types.js";
import type { ExecutionFailure, ModelUsage, TaskRecord } from "../execution/types.js";
import type { ModelProfileId } from "../model/config.js";
import type {
	BoundModelProfile,
	ConversationBinding,
	ModelBindingSnapshot,
	ModelGateway,
} from "../model/model-gateway.js";
import { delegate } from "./delegation.js";
import type { Projection } from "./projection.js";
import {
	actionId,
	childConversation,
	context,
	conversationIds,
	type Journal,
	piTaskId,
	ROOT,
	readAction,
	StoryDoc,
	type StoryMetadata,
	taskId,
	taskView,
	usageOf,
} from "./records.js";

export const TURN_USAGE_CHECKPOINT_TOKENS: number = USAGE_CHECKPOINT_TOKENS.default;

/** 折算用量：未缓存输入与缓存写按一，缓存读按一成，输出按五倍——主流模型目录价的大致比例，不随单价变。 */
export function weightedUsage(usage: Pick<ModelUsage, "input" | "cacheRead" | "cacheWrite" | "output">): number {
	return usage.input + usage.cacheWrite + usage.cacheRead * 0.1 + usage.output * 5;
}

export interface TaskHandle {
	telemetryContext?: TelemetryContext;
	/** 根 Agent 的 handle 上是 sessionId。 */
	taskId: string;
	projectId: string;
	env: ConfinedExecutionEnv;
	scan: CandidateScanner;
	compact(instructions: string): Promise<void>;
}

/** 子智能体的规格。 */
export interface TaskSpec {
	/** 同一契约的稳定身份：委派用父动作 id，脚本（rank）用自己的 key。恢复按它找已完成的子任务。 */
	key: string;
	parent?: { taskId?: string; actionId: string };
	/** 角色决定模型档位和工具权限。 */
	profileId: ModelProfileId;
	/** 必须继续使用同一输入的任务，在恢复旧上下文前核对。 */
	inputDigest?: string;
	/** 给作者看的一句话（对话里子任务那一行显示它），不进模型的请求。 */
	title?: string;
	policy: ConfinedEnvPolicy;
	writable?: (logicalPath: string) => boolean;
	readable?: (logicalPath: string) => boolean;
	systemPrompt: string;
	prompt: string;
	/** 隔离初读用 Pi 的 onYield 翻页。每次输入已含读者自己的前文笔记，之前的页不再交给模型。 */
	nextReadingPage?(impression: string): string | undefined;
	maxTurns?: number;
	tools(handle: TaskHandle): StoryTool[];
	/** 提交工具校验通过后写入 Pi 工具结果的值；返回 undefined 表示没有提交。 */
	result: "reply" | (() => unknown);
}

export interface TaskOutcome {
	taskId: string;
	resultEntryId: string;
	result: unknown;
}

export interface RootSpec {
	systemPrompt: string;
	prompt(): Promise<string>;
	tools(handle: TaskHandle): StoryTool[];
	decorateInbox(text: string): Promise<string>;
}

export function executionFailure(error: unknown, fallbackCode = "turn_failed"): ExecutionFailure {
	const coded =
		error instanceof Error && "code" in error && typeof (error as { code?: unknown }).code === "string"
			? (error as Error & { code: string })
			: undefined;
	const code = coded?.code ?? fallbackCode;
	return {
		code,
		message: error instanceof Error ? error.message : "Unknown failure",
		retryable: retryableErrorCode(code),
	};
}

interface SessionOptions extends Journal {
	sessionId: string;
	root: Conversation;
	registry: Registry;
	bindings: Map<string, ConversationBinding>;
	project: StoryProjectPort;
	models: ModelGateway;
	binding: ModelBindingSnapshot;
	discuss: boolean;
	goal?: SessionGoal;
	editorFiles?: EditorFileHandler;
	workbench?: WorkbenchHandler;
	telemetryContext?: TelemetryContext;
	now: () => Date;
	signal: AbortSignal;
	assertOwner(): void;
	projection: Projection;
	checkpoint: number;
}

/** 当前创作操作的领域环境。运行和恢复均由 Pi 拥有。 */
export class StorySession {
	readonly sessionId: string;
	readonly projectPort: StoryProjectPort;
	readonly headMoved: boolean;
	readonly checkoutPath: string;
	readonly discuss: boolean;
	readonly workbench: WorkbenchHandler | undefined;
	readonly #telemetry: TelemetryContext;
	readonly #signal: AbortSignal;
	readonly #baselineUsage: ModelUsage;
	#revisions = 0;
	goal: SessionGoal | undefined;
	failure: ExecutionFailure | undefined;
	/** 已提交基线：当前 head 的快照。turn 开场 Context 与「未提交了几个文件」都相对它算。 */
	#base: ArtifactCandidate;
	/** 只记首写前与最后一次成功写入后的摘要，正文仍只在作者可读的文件中。 */
	readonly #writes = new Map<string, ObservedWrite>();
	/** 本轮根 Agent 最新读过的内容，只用于核对明确选中的整份文件。 */
	readonly #seen = new Map<string, string | null>();
	readonly observeRead = (path: string, digest: string | null) => {
		this.#seen.set(path, digest);
	};
	readonly #observe = (write: ObservedWrite) => {
		this.#seen.delete(write.path);
		const previous = this.#writes.get(write.path);
		const before = previous?.after === write.before ? previous.before : write.before;
		if (before === write.after) this.#writes.delete(write.path);
		else this.#writes.set(write.path, { ...write, before });
	};

	constructor(
		readonly options: SessionOptions,
		base: ArtifactCandidate,
		previous: StoryMetadata | undefined,
		baselineUsage: ModelUsage,
	) {
		this.#base = base;
		this.sessionId = options.sessionId;
		this.#signal = options.signal;
		this.projectPort = options.project;
		this.checkoutPath = options.project.paths.checkoutPath;
		this.#telemetry = options.telemetryContext ?? NOOP_TELEMETRY_CONTEXT;
		this.headMoved = !!previous?.baseRevisionId && previous.baseRevisionId !== this.currentRevisionId;
		this.#baselineUsage = baselineUsage;
		this.discuss = options.discuss;
		this.goal = options.goal;
		this.workbench = options.workbench;
		if (!this.headMoved) for (const write of previous?.writes ?? []) this.#observe(write);
	}

	get journal() {
		return this.options;
	}
	get projection() {
		return this.options.projection;
	}

	async persistWrites() {
		await this.options.root.commit(async (tx) => {
			const doc = await tx.doc(StoryDoc, ROOT);
			doc.baseRevisionId = this.currentRevisionId;
			if (this.#writes.size) doc.writes = [...this.#writes.values()];
			else delete doc.writes;
		}, context);
	}

	async taskForAction(action: string) {
		const owner = piTaskId(action);
		if (owner === undefined) return;
		const id = await childConversation(this.options.store, owner);
		if (id !== undefined) return taskView(this.options.pi, this.sessionId, id, true);
	}

	async task(id: string) {
		const { pi, store } = this.options;
		const child = (await conversationIds(store)).find((c) => c !== ROOT && taskId(this.sessionId, c) === id);
		if (child !== undefined) return taskView(pi, this.sessionId, child, true);
	}

	/** 仅给出被中断动作的作品事实。是否重试由模型决定，不重放工具。 */
	async recoveryNote(tools: StoryTool[], start: number | undefined) {
		const { store } = this.options;
		const notes: string[] = [];
		let cursor: Cursor | undefined;
		do {
			const page = await store.scanTasks(
				{ conversationId: ROOT, kind: "pi.tool", order: "descending" },
				24,
				cursor,
				context,
			);
			for (const task of page.items) {
				if (start !== undefined && task.id < start) return notes.reverse().join("\n");
				if (task.state.status === "terminal" && task.state.outcome.status === "completed") continue;
				const id = actionId(task.id);
				const action = await readAction(store, id, ROOT);
				const tool = tools.find((t) => t.name === action?.call.name);
				if (!tool || !action) continue;
				const detail = await tool.interrupted?.(id, action.call.arguments);
				notes.push(`${tool.name} 执行时被打断。${detail ?? "请核对现状再决定下一步。"}`);
			}
			cursor = page.next;
		} while (cursor && start !== undefined);
		return notes.reverse().join("\n");
	}

	async originalCall(task: TaskRecord) {
		return (await readAction(this.options.store, task.key, ROOT))?.call;
	}

	async markGoal(status: "complete" | "blocked", reason: string) {
		if (this.goal?.status !== "active") throw new ToolRejection("goal_not_active", "这段对话现在没有进行中的目标");
		await this.setGoal({ ...this.goal, status, reason, updatedAt: this.options.now().toISOString() });
	}

	async setGoal(goal: SessionGoal) {
		await this.options.root.commit(async (tx) => {
			(await tx.doc(StoryDoc, ROOT)).goal = goal;
		}, context);
		this.goal = goal;
	}

	async contextWindow(profile: ModelProfileId) {
		try {
			return (await this.bind(profile)).model.contextWindow || undefined;
		} catch {
			return undefined;
		}
	}

	async bind(profile: ModelProfileId, frozen?: ModelBindingSnapshot): Promise<BoundModelProfile> {
		const { models, binding } = this.options;
		if (frozen) return models.bindFrozen(frozen);
		return models.followsConversation(profile)
			? models.bindFrozen({ ...binding, modelProfileId: profile })
			: models.bind(profile);
	}

	handle(id: string, spec?: TaskSpec, conversation: Conversation = this.options.root): TaskHandle {
		const env = new ConfinedExecutionEnv({
			rootPath: this.checkoutPath,
			onWrite: this.#observe,
			policy: spec?.policy ?? (this.discuss ? "read" : "write"),
			...this.#editorOptions({ save: !this.discuss }),
			...(spec?.writable ? { writable: spec.writable } : {}),
			...(spec?.readable ? { readable: spec.readable } : {}),
		});
		return {
			taskId: id,
			projectId: this.projectPort.projectId,
			env,
			scan: async () => {
				const candidate = await this.scan();
				return { ...candidate, artifacts: candidate.artifacts.filter((item) => env.canRead(item.path)) };
			},
			telemetryContext: this.#telemetry,
			compact: async (instructions) => {
				await conversation.compact(instructions, context);
			},
		};
	}

	#editorOptions(options: { save: boolean } = { save: true }): { editorFiles?: EditorFileHandler } {
		const handler = this.options.editorFiles;
		if (!handler) return {};
		return {
			editorFiles: (request, signal) =>
				!options.save && request.operation === "save"
					? Promise.resolve(null)
					: handler(request, signal ?? this.#signal),
		};
	}

	/** 已提交基线，即 turn 开始时的 head、或最近一次阶段提交之后的版本。 */
	get currentRevisionId(): string {
		return this.#base.baseRevisionId;
	}

	/** 已提交基线的快照。它是权威作品，不含 checkout 里尚未提交的修改。 */
	get base(): ArtifactCandidate {
		return this.#base;
	}

	/** 扫描 checkout 得到当前候选。非规范路径、重复 identity 在这里抛 ArtifactError。 */
	async scan(): Promise<ArtifactCandidate> {
		return (await this.scanAll()).candidate;
	}

	/** 候选加上被忽略的非作品文件（`scripts/` 之类）：提交结果要点名它们不进版本。 */
	async scanAll(): Promise<{ candidate: ArtifactCandidate; ignored: string[] }> {
		const scanned = await readOpenStoryDirectory(this.checkoutPath);
		return {
			candidate: candidateFromStoryFiles(this.currentRevisionId, scanned.files, unrecognizedPaths(scanned.ignored)),
			ignored: scanned.ignored.filter((entry) => entry.kind === "repository-auxiliary").map((entry) => entry.path),
		};
	}

	/** 本 turn 里 Agent 的提交推进了几个版本；turn 结束的对账用它。 */
	get revisionsThisTurn(): number {
		return this.#revisions;
	}

	throwIfInterrupted() {
		this.options.assertOwner();
		this.projection.assertWritable();
		if (this.#signal.aborted)
			throw new AgentError("run_interrupted", this.#signal.reason?.message ?? "作者停止了当前回复");
		if (this.failure) throw new AgentError(this.failure.code, this.failure.message);
	}

	async checkUsage() {
		this.throwIfInterrupted();
		const usage = usageOf(await this.options.pi.usage(context), 0, 0);
		const spentUsd = usage.costUsd - this.#baselineUsage.costUsd;
		const limit = this.options.checkpoint;
		const tokens = weightedUsage(usage) - weightedUsage(this.#baselineUsage);
		if (tokens < limit) return;
		const tenThousands = (tokens: number) => Math.round(tokens / 10_000);
		const spent = spentUsd > 0 ? `，按模型目录价估算 $${spentUsd.toFixed(2)}` : "";
		throw new AgentError(
			"turn_usage_checkpoint",
			`这一轮的用量折合 ${tenThousands(tokens)} 万 token${spent}，到了每轮 ${tenThousands(limit)} 万的用量检查点，先停在这里。进度都保留着，说一句「继续」就从原处接着做。`,
		);
	}

	executeChild(parent: TaskHandle, key: string, spec: Omit<TaskSpec, "key" | "parent">) {
		return this.executeTask({
			...spec,
			key,
			parent: { ...(parent.taskId === this.sessionId ? {} : { taskId: parent.taskId }), actionId: key },
		});
	}

	executeTask(spec: TaskSpec) {
		return delegate(this, spec);
	}

	async commitStage(
		actionId: string,
		selection: { paths?: readonly string[]; summary?: string },
		telemetryContext: TelemetryContext = this.#telemetry,
	) {
		this.throwIfInterrupted();
		const commandId = `${this.sessionId}:commit:${actionId}`;
		const writes = new Map(this.#writes);
		for (const path of selection.paths ?? []) {
			const digest = this.#seen.get(path);
			if (digest !== undefined) writes.set(path, { path, before: digest, after: digest });
		}
		const committed = await this.projectPort.commitCheckout({
			...selection,
			writes: [...writes.values()],
			commandId,
			telemetryContext,
		});
		if (!selection.paths) this.#writes.clear();
		else for (const path of selection.paths) this.#writes.delete(path);
		await this.#advanceRevision(committed.revision.id);
		return committed;
	}

	/** 同一提案跨轮重用 Pi 工具调用里的原文。成功的预览动作本身就是提案引用，没有另一本草稿账。 */
	async previewInput(previewId: string) {
		const original = await readAction(this.options.store, previewId, ROOT);
		const action = original && checkedProposal(actionDetail(original));
		if (!action) throw new ToolRejection("preview_not_found", "找不到这个对话里已成功检查的预览，请重新试写");
		return action.change;
	}
	async adoptPreview(previewId: string) {
		this.throwIfInterrupted();
		const change = await this.previewInput(previewId);
		const commandId = proposalCommandId(this.sessionId, previewId);
		const result = await this.projectPort.adoptChange(change, commandId);
		if (!result.replayed) {
			for (const path of result.paths) {
				this.#writes.delete(path);
				this.#seen.delete(path);
			}
			await this.#advanceRevision(result.revisionId);
		}
		return result;
	}

	adoptedPreview(previewId: string) {
		return this.projectPort.committedRevision(changeReceiptId(proposalCommandId(this.sessionId, previewId)));
	}

	async #advanceRevision(revisionId: string) {
		if (this.currentRevisionId !== revisionId) {
			this.#base = await this.projectPort.historyReader().snapshot(revisionId);
			this.#revisions += 1;
		}
		await this.persistWrites();
	}

	/** 这个 commit 动作有没有提交成：提交与回执是同一个 git 提交，查得到回执就是成了。 */
	committedRevision(actionId: string): Promise<ProjectRevision | undefined> {
		return this.projectPort.committedRevision(`${this.sessionId}:commit:${actionId}`);
	}
}
