import { lstatSync } from "node:fs";
import { createModels } from "@earendil-works/pi-ai";
import { type Conversation, createRegistry, Harness, LiveDoc, type Storage } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { NOOP_TELEMETRY_CONTEXT, type TelemetrySpan } from "@earendil-works/pi-telemetry";
import type { SessionGoal } from "@suiming/sdk";
import { type SessionEventListener, SessionEventStream } from "../agent/events.js";
import { ArtifactError } from "../artifact/errors.js";
import { Projection } from "../durable/projection.js";
import type { Journal, StoryMetadata } from "../durable/records.js";
import { context, ROOT, readViews, runId, StoryDoc, usageOf } from "../durable/records.js";
import { executionFailure, StorySession, TURN_USAGE_CHECKPOINT_TOKENS } from "../durable/story-session.js";
import type { ExecutionFailure, SessionRecord } from "../execution/types.js";
import type { ConversationBinding, ModelBindingSnapshot } from "../model/model-gateway.js";
import type { LocalSessionControllerOptions } from "./local-session-controller.js";
import type { SessionWriter } from "./sqlite-local-store.js";

/** 只在无活跃写者且文件与 WAL 都没变时复用查询摘要。缺失的日志不能由 SQLite 自动重建。 */
export function journalStamp(file: string) {
	const db = lstatSync(file, { bigint: true, throwIfNoEntry: false });
	if (!db?.isFile() || !db.size)
		throw new ArtifactError("session_store_corrupt", `Missing or invalid Pi journal: ${file}`);
	const wal = lstatSync(`${file}-wal`, { bigint: true, throwIfNoEntry: false });
	return [db, wal].map((s) => (s ? `${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}` : "")).join("/");
}

export async function withJournal<T>(file: string, read: (journal: Journal) => Promise<T>): Promise<T> {
	journalStamp(file);
	const store = await openNodeSqliteStorage(file);
	const pi = await Harness.open(
		store,
		{ readOnly: true, registry: createRegistry(), models: createModels() },
		context,
	);
	try {
		return await read({ pi, store });
	} finally {
		await pi.close(context);
	}
}

export interface OpenSession extends Journal {
	previous: StoryMetadata | undefined;
	root: Conversation;
	now(): Date;
	controller: AbortController;
	story(binding: ModelBindingSnapshot, discuss: boolean, goal?: SessionGoal): Promise<StorySession>;
	start(): Promise<SessionRecord>;
	finish(session: StorySession, started: SessionRecord, failure?: ExecutionFailure): Promise<SessionRecord>;
	close(): Promise<void>;
	owner: SessionWriter;
	view(): Promise<SessionRecord>;
}

export async function openSession(
	options: LocalSessionControllerOptions,
	id: string,
	onEvent?: SessionEventListener,
	kind: "agent" | "rank" | "goal" = "agent",
): Promise<OpenSession> {
	const { project, models, telemetryContext, now = () => new Date() } = options;
	const owner = project.claimSession(id);
	const registry = createRegistry();
	// admission 先回执，span 到 Pi 文件关闭才结束，包括后续模型、工具和 Checker。
	const ready = Promise.withResolvers<TelemetrySpan>();
	const done = Promise.withResolvers<void>();
	const trace = (telemetryContext ?? NOOP_TELEMETRY_CONTEXT)
		.startSpan(
			{
				name: `suiming.turn ${kind}`,
				attributes: {
					"suiming.project.id": project.projectId,
					"suiming.session.id": id,
					"langfuse.session.id": id,
					"langfuse.trace.name": `Suiming ${kind}`,
				},
			},
			(span) => {
				ready.resolve(span);
				return done.promise;
			},
		)
		.catch(ready.reject);
	let opened: Harness | undefined;
	async function close() {
		try {
			await opened?.close(context);
		} finally {
			done.resolve();
			owner.release();
			await trace;
		}
	}
	try {
		const span = await ready.promise;
		if (project.hasSession(id)) journalStamp(owner.file);
		const store: Storage = await openNodeSqliteStorage(owner.file);
		const bindings = new Map<string, ConversationBinding>();
		const pi: Harness = await Harness.open(
			store,
			{
				models: models.forConversations(bindings),
				registry,
				now: () => now().getTime(),
				telemetry: span,
				settings: {
					extensions: [],
					toolExecution: "parallel",
					steeringMode: "all",
					afterFailedRun: "keep",
					progress: { partialIntervalMs: 40, persistWithinMs: 40 },
					retry: { maxRetries: 2 },
				},
			},
			context,
		);
		opened = pi;
		const root = await pi.root(context);
		// 读者永不唤醒任务。只有下一次显式写入接管无主日志时，才让 Pi 中止断掉的运行。
		if ((await pi.snapshot(LiveDoc, ROOT, context))?.run) await root.abort(context);
		const previous = await pi.snapshot(StoryDoc, ROOT, context);
		span.setAttributes({ "suiming.turn.id": runId(id, (previous?.turn ?? 0) + (kind === "goal" ? 0 : 1)) });
		const events = new SessionEventStream(id, now, {
			history: project.projectionTail(id),
			persist: (event) => {
				owner.assertOwner();
				project.appendSessionEvent(event);
			},
		});
		if (onEvent) events.subscribe(onEvent);
		const projection = new Projection(events, (before, after) => project.publishExecutionChanges(before, after));
		pi.observeCommits({ advance: (pub) => projection.advance(pub), end() {} });
		const journal = { store, pi };
		async function view() {
			const result = (await readViews(journal, project.projectId, id, true)).sessions[0];
			if (!result) throw new ArtifactError("session_not_found", `找不到对话：${id}`);
			return result;
		}
		const controller = new AbortController();
		const story = async (binding: ModelBindingSnapshot, discuss: boolean, goal?: SessionGoal) => {
			const base = await project.historyReader().snapshot(await project.refreshHead());
			const usage = usageOf(await pi.usage(context), 0, 0);
			// 先登记打开的文件再允许 Pi 接收第一条命令。没有作者轮次的空文件不投影为会话。
			if (!previous?.turn) owner.register();
			return new StorySession(
				{
					...options,
					telemetryContext: span,
					...journal,
					registry,
					bindings,
					root,
					sessionId: id,
					binding,
					discuss,
					...(goal ? { goal } : {}),
					now,
					assertOwner: owner.assertOwner,
					projection,
					signal: controller.signal,
					checkpoint: (await options.usageCheckpoint?.()) ?? TURN_USAGE_CHECKPOINT_TOKENS,
				},
				base,
				previous,
				usage,
			);
		};
		const start = async () => {
			const record = await view();
			record.status = "running";
			record.version = record.turn * 2;
			projection.start(record);
			return record;
		};
		const finish = async (session: StorySession, started: SessionRecord, failure?: ExecutionFailure) => {
			span.setAttributes({ "langfuse.observation.metadata.outcome": failure?.code ?? "completed" });
			if (failure && failure.code !== "run_interrupted" && failure.code !== "turn_usage_checkpoint")
				span.setStatus({ status: "error", error: { name: failure.code, message: "Turn interrupted" } });
			await session.persistWrites();
			await root.commit(async (tx) => {
				const doc = await tx.doc(StoryDoc, ROOT);
				doc.updatedAt = now().toISOString();
				if (failure) doc.failure = failure;
				if (doc.goal?.status === "active" && failure?.code !== "turn_usage_checkpoint")
					doc.goal = { ...doc.goal, status: "paused", updatedAt: doc.updatedAt };
			}, context);
			const completed = await view();
			projection.finish(started, completed);
			return completed;
		};
		return { pi, store, previous, root, now, controller, story, start, finish, close, owner, view };
	} catch (error) {
		await close();
		throw error;
	}
}

export function interruptedError(signal: AbortSignal) {
	return executionFailure(signal.reason, "run_interrupted");
}
