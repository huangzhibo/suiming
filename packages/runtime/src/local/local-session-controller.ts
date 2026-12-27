import { ConversationIdle, configure, LiveDoc, type SubmissionId } from "@earendil-works/pi-durable";
import type { TelemetryContext } from "@earendil-works/pi-telemetry";
import type { EditorFileHandler, GoalAction, ModelChoice, SessionGoal, WorkbenchHandler } from "@suiming/sdk";
import { canonicalJson, sha256Hex } from "@suiming/story";
import { agentDefinition, goalContinuation } from "../agent/agent.js";
import type { SessionEventListener } from "../agent/events.js";
import { ArtifactError } from "../artifact/errors.js";
import { installAgent, modelFailure } from "../durable/extension.js";
import {
	AUTHOR_ENTRY,
	context,
	type Journal,
	ROOT,
	replay,
	StoryDoc,
	type StoryMetadata,
	storedBinding,
} from "../durable/records.js";
import { executionFailure, type RootSpec, type StorySession } from "../durable/story-session.js";
import type { ExecutionFailure, ExecutionStateEvent, SessionRecord } from "../execution/types.js";
import type { ModelGateway } from "../model/model-gateway.js";
import { interruptedError, type OpenSession, openSession, withJournal } from "./durable-session.js";
import type { LocalProjectService } from "./local-project-service.js";

import { forwardSteering, listenForSteering } from "./session-steering.js";

export interface LocalSessionControllerOptions {
	editorFiles?: EditorFileHandler;
	workbench?: WorkbenchHandler;
	project: LocalProjectService;
	models: ModelGateway;
	telemetryContext?: TelemetryContext;
	now?: () => Date;
	/** 每轮用量检查点；桌面与 CLI 传读 config.toml 的函数，每个 turn 开始读一次。缺省用 Runtime 的默认值。 */
	usageCheckpoint?: () => Promise<number>;
}

interface ActiveSession {
	connection: OpenSession;
	story: StorySession;
	spec: RootSpec;
	completion: Promise<void>;
	closing: boolean;
}

/** 在另一个进程里跑的 turn 只能由那个进程停：本进程没有它的中止信号，也不能去改它持有的状态。 */
export function notActiveInProcess(sessionId: string): ArtifactError {
	return new ArtifactError(
		"session_not_active_in_process",
		`session ${sessionId} 的 turn 在另一个进程里跑（桌面或另一个 suim），只能在那边停：桌面点停止，或在那个 suim 里按 Ctrl+C`,
	);
}

/** 收口结果：idle 表示本进程已无活动 turn，timeout 表示请求已发出但当前动作还没结束。 */
export type IdleOutcome = "idle" | "timeout";

/**
 * 收口等待的兜底上限。它是「不把调用方挂死」的保证，不是 UX 期限——作者在等的路径
 * （`session.interrupt`）自己传更短的值。
 */
export const DEFAULT_IDLE_TIMEOUT_MS = 30_000;

export interface SendInput {
	commandId: string;
	text: string;
	/** 缺省新建 session。 */
	sessionId?: string;
	/** 新 session 的模型，或在 turn 边界换绑。 */
	model?: ModelChoice;
	/** 讨论开关（ADR-0039）：新 session 的初始设置，或从这一轮起打开、关上；对正在跑的对话切换会被拒绝。 */
	discuss?: boolean;
	/** 把这句话设为对话的目标（ADR-0038）；对正在跑的对话会被拒绝。 */
	goal?: boolean;
	onEvent?: SessionEventListener;
}

type GoalCommand = { commandId: string; sessionId: string; action: GoalAction };
type Request = SendInput | GoalCommand;
type Receipt = { sessionId: string; sequence: number };

async function goalReplay({ store }: Journal, request: GoalCommand) {
	const record = await store.submissionByRequest(ROOT, request.commandId, context);
	if (!record) return false;
	const entry = record.entry ? (await store.entry(record.entry, context))?.entry : undefined;
	if (entry?.kind !== "suiming.goal" || entry.data !== request.action)
		throw new ArtifactError("command_conflict", "同一条命令不能改变目标操作");
	return true;
}

function goalFor(request: Request, previous: StoryMetadata | undefined, now: string): SessionGoal | undefined {
	const goal = previous?.goal;
	if ("action" in request) {
		if (!goal) throw new ArtifactError("goal_not_found", "这段对话没有目标");
		if (request.action === "clear") return;
		if (request.action === "pause") return { ...goal, status: "paused", updatedAt: now };
		const { reason: _, ...rest } = goal;
		return { ...rest, status: "active", autoTurns: goal.autoTurns + 1, updatedAt: now };
	}
	if (request.goal)
		return { objective: request.text.trim(), status: "active", autoTurns: 0, setAt: now, updatedAt: now };
	if (goal?.status !== "blocked") return goal;
	const { reason: _, ...rest } = goal;
	return { ...rest, status: "active", updatedAt: now };
}

/** Local 只管理打开的 Pi 文件、作者命令和进程退出。模型迭代、排队和工具调度均属于 Pi。 */
export class LocalSessionController {
	readonly #active = new Map<string, ActiveSession>();
	readonly #project: LocalProjectService;
	#admission: Promise<void> = Promise.resolve();

	constructor(readonly options: LocalSessionControllerOptions) {
		this.#project = options.project;
	}

	subscribe(listener: (event: ExecutionStateEvent) => void): () => void {
		return this.#project.subscribeExecutionState(listener);
	}

	isBusy(): boolean {
		return this.#active.size > 0;
	}

	activeSessionIds(): string[] {
		return [...this.#active.keys()].sort();
	}

	/**
	 * 有界收口。调用方必须能在已知时间内拿回控制权：外部请求可能不响应 abort，无界等待会把
	 * `session.interrupt` 这类命令挂死。超时不清理任何状态——session 留在 running，由下一次操作或
	 * 重开进程按 lease 收敛，调用方据返回值决定怎么如实告诉作者。
	 */
	async waitForIdle(options: { timeoutMs?: number } = {}): Promise<IdleOutcome> {
		const pending = [...this.#active.values()].map((session) => session.completion);
		if (pending.length === 0) return "idle";
		const settled = Promise.allSettled(pending).then((): IdleOutcome => "idle");
		const timeoutMs = options.timeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const timedOut = new Promise<IdleOutcome>((resolve) => {
			timer = setTimeout(() => resolve("timeout"), timeoutMs);
			timer.unref?.();
		});
		try {
			return await Promise.race([settled, timedOut]);
		} finally {
			if (timer !== undefined) clearTimeout(timer);
		}
	}

	// 只串行化同一控制器的短命令，避免两次近乎同时的 send 在打开同一文件前都看到空闲。
	#accept(request: Request, models: ModelGateway, via?: OpenSession) {
		const pending = this.#admission.then(() => this.#submit(request, models, via));
		this.#admission = pending.then(
			() => undefined,
			() => undefined,
		);
		return pending;
	}

	send(input: SendInput, models = this.options.models): Promise<Receipt> {
		return this.#accept(input, models);
	}

	async updateGoal(input: GoalCommand) {
		const { sessionId } = await this.#accept(input, this.options.models);
		return { sessionId };
	}

	async #submit(request: Request, models: ModelGateway, via?: OpenSession): Promise<Receipt> {
		if (!request.commandId.trim()) throw new ArtifactError("invalid_command_id", "命令 ID 不能为空");
		const author = "text" in request;
		if (author && !request.text.trim()) throw new ArtifactError("invalid_message", "消息不能为空");
		const sessionId = request.sessionId ?? `session_${sha256Hex(request.commandId)}`;
		const fingerprint = author
			? sha256Hex(
					canonicalJson({
						text: request.text,
						newSession: request.sessionId === undefined,
						model: request.model ?? null,
						discuss: request.discuss ?? null,
						goal: request.goal ?? false,
					}),
				)
			: "";
		const known = this.#project.hasSession(sessionId);
		if (!known && request.sessionId) throw new ArtifactError("session_not_found", `找不到对话：${sessionId}`);
		const receipt = async (journal: Journal) =>
			author
				? replay(journal, request.commandId, fingerprint)
				: (await goalReplay(journal, request))
					? 0
					: undefined;
		if (known) {
			const sequence = await withJournal(this.#project.sessionFile(sessionId), receipt);
			if (sequence !== undefined) return { sessionId, sequence };
		}
		const active = this.#active.get(sessionId);
		if (via && active?.connection !== via) throw new ArtifactError("session_running", "上一轮已经结束，请重新发送");
		if (!active && author && request.sessionId) {
			const owner = this.#project.sessionWriterId(sessionId);
			if (owner) {
				const { onEvent: _, goal, ...input } = request;
				return forwardSteering(owner, { ...input, ...(goal ? { goal: true as const } : {}) });
			}
		}
		if (active) {
			if (!author) throw new ArtifactError("session_running", "对话正在进行，先停止当前回复再调整目标");
			if (!active.closing && !active.connection.controller.signal.aborted) {
				try {
					return await this.#steer(active, request, fingerprint);
				} catch (error) {
					if (!(error instanceof ConversationIdle)) throw error;
				}
			}
			if (via) throw new ArtifactError("session_running", "上一轮正在结束，请稍后再发");
			await active.completion;
		}

		const bound =
			author && (!request.sessionId || request.model) ? await models.bind("main", request.model) : undefined;
		const connection = await openSession(
			{ ...this.options, models },
			sessionId,
			author ? request.onEvent : undefined,
			!author && request.action !== "resume" ? "goal" : "agent",
		);
		let attached = false;
		let disconnect: (() => void) | undefined;
		const close = async () => {
			disconnect?.();
			await connection.close();
		};
		try {
			const { previous, root, now } = connection;
			const duplicate = await receipt(connection);
			if (duplicate !== undefined) return { sessionId, sequence: duplicate };
			if (previous?.kind === "rank") throw new ArtifactError("invalid_session_kind", "盲读评比不能用于创作对话");
			const stamp = now().toISOString();
			const goal = goalFor(request, previous, stamp);
			if (!author && request.action !== "resume") {
				await root.commit(async (tx) => {
					const doc = await tx.doc(StoryDoc, ROOT);
					if (goal) doc.goal = goal;
					else delete doc.goal;
					doc.updatedAt = stamp;
					await root.admit(tx, {
						type: "write",
						requestId: request.commandId,
						entry: { kind: "suiming.goal", data: request.action },
					});
				}, context);
				return { sessionId, sequence: 0 };
			}
			const binding = bound?.snapshot ?? previous?.binding;
			if (!binding) throw new ArtifactError("model_binding_missing", "这段对话没有模型绑定");
			if (!bound) await models.bindFrozen(binding);
			const discuss = (author ? request.discuss : undefined) ?? previous?.discuss ?? false;
			const story = await connection.story(binding, discuss, goal);
			const spec = agentDefinition(story);
			const tools = spec.tools(story.handle(sessionId));
			const agent = await installAgent(story, root, binding, spec.systemPrompt, tools);
			const interrupted = (await connection.pi.snapshot(LiveDoc, ROOT, context))?.runFailure;
			const note = interrupted ? await story.recoveryNote(tools, interrupted.first) : "";
			const opening = previous?.turn ? undefined : await spec.prompt();
			const message = author ? await spec.decorateInbox(request.text) : goalContinuation(goal as SessionGoal);
			const content = [opening, note, message].filter(Boolean).join("\n\n");
			const candidate = await story.scan();
			const sequence = (previous?.authorCount ?? 0) + (author ? 1 : 0);
			disconnect = await listenForSteering(connection.owner.id, sessionId, (input) =>
				this.#accept(input, models, connection),
			);
			const id = await root.commit(async (tx) => {
				const doc = await tx.doc(StoryDoc, ROOT);
				doc.createdAt ||= stamp;
				doc.updatedAt = stamp;
				doc.turn++;
				doc.authorCount = sequence;
				if (author && !doc.title) doc.title = request.text;
				doc.binding = storedBinding(binding);
				doc.discuss = discuss;
				doc.baseRevisionId = story.currentRevisionId;
				if (goal) doc.goal = goal;
				delete doc.failure;
				await configure(tx, ROOT, agent);
				return root.admit(tx, {
					type: "input",
					content,
					requestId: request.commandId,
					onAbort: "keep",
					entry: author
						? { kind: AUTHOR_ENTRY, data: { text: request.text, sequence, fingerprint } }
						: { kind: "suiming.goal", data: request.action },
				});
			}, context);
			const started = await connection.start();
			const running: ActiveSession = { connection, story, spec, closing: false, completion: Promise.resolve() };
			this.#active.set(sessionId, running);
			attached = true;
			running.completion = this.#observe(running, started, id, candidate).finally(async () => {
				try {
					await close();
				} finally {
					this.#active.delete(sessionId);
				}
			});
			void running.completion.catch(() => undefined);
			return { sessionId, sequence };
		} finally {
			if (!attached) await close();
		}
	}

	async #steer(active: ActiveSession, request: SendInput, fingerprint: string) {
		const { story, spec, connection } = active;
		if (request.discuss !== undefined && story.discuss !== request.discuss)
			throw new ArtifactError("session_running", "对话正在进行，请等这轮停下再切换讨论模式");
		if (request.goal) throw new ArtifactError("session_running", "对话正在进行，先停止当前回复再设目标");
		const model = story.options.binding;
		if (
			request.model &&
			(model.provider !== request.model.provider ||
				model.model !== request.model.model ||
				model.thinking !== request.model.thinking)
		)
			throw new ArtifactError("session_running", "对话正在进行，等它停下或先停止，再切换模型");
		const content = await spec.decorateInbox(request.text);
		if (active.closing) throw new ConversationIdle(ROOT);
		const sequence = await connection.root.commit(async (tx) => {
			const doc = await tx.doc(StoryDoc, ROOT);
			const sequence = ++doc.authorCount;
			doc.updatedAt = connection.now().toISOString();
			await connection.root.admit(tx, {
				type: "input",
				content,
				requestId: request.commandId,
				whenBusy: "steer",
				whenIdle: "reject",
				onAbort: "keep",
				entry: { kind: AUTHOR_ENTRY, data: { text: request.text, sequence, fingerprint } },
			});
			return sequence;
		}, context);
		return { sessionId: story.sessionId, sequence };
	}

	async #observe(active: ActiveSession, started: SessionRecord, id: SubmissionId, base: StorySession["base"]) {
		const { connection, story } = active;
		const { pi, controller } = connection;
		let failure: ExecutionFailure | undefined;
		try {
			const submission = await pi.submission(id, context);
			if (!submission) throw new Error("Pi did not admit the author input");
			const end = await submission.wait(context);
			await pi.waitForIdle(context);
			if (end.status === "unanswered") failure = executionFailure(modelFailure(end.reason, end.detail));
		} catch (error) {
			failure = executionFailure(error);
		}
		active.closing = true;
		failure = controller.signal.aborted ? interruptedError(controller.signal) : (story.failure ?? failure);
		await story.projection.summary(story, base, !!failure);
		await connection.finish(story, started, failure);
	}

	interrupt(sessionId: string, stop: Error = new Error("作者停止了当前回复")): void {
		const active = this.#active.get(sessionId);
		if (!active) {
			if (!this.#project.hasSession(sessionId))
				throw new ArtifactError("session_not_found", `找不到对话：${sessionId}`);
			if (this.#project.sessionOwned(sessionId)) throw notActiveInProcess(sessionId);
			return;
		}
		if (active.closing || active.connection.controller.signal.aborted) return;
		active.connection.controller.abort(stop);
		void active.connection.root.abort(context).catch((error) => {
			active.story.failure ??= executionFailure(error);
		});
	}
	completion(sessionId: string) {
		return this.#active.get(sessionId)?.completion ?? Promise.resolve();
	}
}
