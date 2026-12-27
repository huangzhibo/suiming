import { estimateTextTokens } from "@earendil-works/pi-ai/utils/estimate";
import { configure, type EntryId, type EntryRecord } from "@earendil-works/pi-durable";
import { AgentError } from "../agent/errors.js";
import { installAgent, modelFailure } from "./extension.js";
import { messageText } from "./projection.js";
import { childConversation, context, piTaskId, StoryDoc, storedBinding, taskId, taskView } from "./records.js";
import { executionFailure, type StorySession, type TaskOutcome, type TaskSpec } from "./story-session.js";

function submitted(entry: EntryRecord | undefined) {
	const tool = entry?.model?.find((m) => m.role === "toolResult");
	if (tool?.isError && tool.details && typeof tool.details === "object" && "failure" in tool.details) {
		const issue = tool.details.failure as { code: string; message: string };
		throw new AgentError(issue.code, issue.message);
	}
	if (!tool || tool.isError || !tool.details || typeof tool.details !== "object" || !("submission" in tool.details))
		return;
	return tool.details.submission;
}

function resultOf(entry: EntryRecord | undefined, reply: boolean) {
	if (!reply) return submitted(entry);
	const message = entry?.model?.find((m) => m.role === "assistant");
	if (message?.stopReason === "length")
		throw new AgentError("model_output_truncated", "读者反应超出了模型的单次输出长度");
	return message ? messageText(message).trim() || undefined : undefined;
}

/** 每次委派直接创建 Pi 子对话，不把父消息、指令或工具带进去。续做时重新授予当前的领域权限。 */
export async function delegate(session: StorySession, spec: TaskSpec): Promise<TaskOutcome> {
	session.throwIfInterrupted();
	const { pi, store, now } = session.options;
	const stamp = () => now().toISOString();
	const owner = spec.parent && piTaskId(spec.parent.actionId);
	if (spec.parent && owner === undefined) throw new Error("Invalid parent tool task id");
	// 一次盲评创建独立对话。创作委派沿用创建它的 Pi 工具动作，重复取回交付无需遍历历史。
	const previous = owner === undefined ? undefined : await childConversation(store, owner);
	const prior = previous === undefined ? undefined : await pi.snapshot(StoryDoc, previous, context);
	if (previous !== undefined && prior?.role?.key !== spec.key) throw new Error("Mismatched Pi task ownership");
	if (prior?.role?.inputDigest !== undefined && prior.role.inputDigest !== spec.inputDigest)
		throw new AgentError("review_input_changed", "审稿依据已经变了，无法接着旧意见交付，请重新审稿");
	if (prior && prior.binding?.modelProfileId !== spec.profileId)
		throw new AgentError("task_contract_mismatch", "同一子任务不能切换角色");
	const reply = spec.result === "reply";
	if (previous !== undefined && prior?.resultEntry) {
		const entry = (await store.entry(prior.resultEntry, context))?.entry;
		const result = resultOf(entry, reply);
		if (result === undefined) throw new Error("missing validated Pi result");
		return { taskId: taskId(session.sessionId, previous), resultEntryId: String(prior.resultEntry), result };
	}
	const model = await session.bind(spec.profileId, prior?.binding).catch((error) => {
		throw new AgentError(
			"task_model_unavailable",
			`${error instanceof Error ? error.message : "子任务模型不可用"}，请重新委派`,
		);
	});
	const child =
		previous !== undefined
			? await pi.conversation(previous, context)
			: await pi.createConversation(
					{
						ownership: owner === undefined ? { kind: "ownerless" } : { kind: "task", taskId: owner },
						init: async (tx, id) => {
							const doc = await tx.doc(StoryDoc, id);
							doc.createdAt = doc.updatedAt = stamp();
							doc.binding = storedBinding(model.snapshot);
							if (spec.title) doc.title = spec.title;
							doc.role = {
								key: spec.key,
								...(spec.parent ? { parent: spec.parent } : {}),
								...(spec.inputDigest ? { inputDigest: spec.inputDigest } : {}),
							};
						},
					},
					context,
				);
	if (!child) throw new Error("missing Pi child conversation");
	const id = taskId(session.sessionId, child.id);
	const handle = session.handle(id, spec, child);
	const tools = spec.tools(handle);
	// pi-ai 的字符估算按英文取均值。中文正文按 UTF-8 字节折算，避免开场就挤掉回复和压缩空间。
	const opening =
		spec.systemPrompt +
		spec.prompt +
		JSON.stringify(tools.map(({ name, parameters, description }) => ({ name, parameters, description })));
	const estimate = Math.ceil((estimateTextTokens(opening) * Buffer.byteLength(opening)) / Math.max(1, opening.length));
	const limit = Math.floor(model.model.contextWindow * 0.7);
	if (!prior && limit > 0 && estimate > limit) {
		const error = new AgentError(
			"delegation_too_large",
			`本次委派估计 ${estimate} token，超过当前模型预留后的上限 ${limit} token。请拆小范围，或选择更大窗口的模型。`,
		);
		await child.commit(async (tx) => {
			(await tx.doc(StoryDoc, child.id)).failure = executionFailure(error);
		}, context);
		throw error;
	}
	const agent = await installAgent(session, child, model.snapshot, spec.systemPrompt, tools, spec);
	const submissionId = await child.commit(async (tx) => {
		const doc = await tx.doc(StoryDoc, child.id);
		doc.turn++;
		delete doc.failure;
		await configure(tx, child.id, agent);
		return child.admit(
			tx,
			prior
				? { type: "input", content: "请从已有进度继续这项任务，沿用原来的要求与交付范围。" }
				: { type: "input", content: spec.prompt },
		);
	}, context);
	const started = await taskView(pi, session.sessionId, child.id, true);
	if (!started) throw new Error("missing Pi task metadata");
	started.status = "running";
	started.version = (prior?.turn ?? 0) * 2 + 2;
	session.projection.child(started);
	let resultEntry: EntryId | undefined;
	let failure: ReturnType<typeof executionFailure> | undefined;
	try {
		const submission = await pi.submission(submissionId, context);
		if (!submission) throw new Error("Pi submission was not admitted");
		const end = await submission.wait(context);
		session.throwIfInterrupted();
		if (end.status === "unanswered") throw modelFailure(end.reason, end.detail);
		if (!end.answer) throw new Error("Pi submission has no answer");
		// Pi 用发出工具调用的 assistant entry 标记 answer。校验后的交付保存在其后的工具结果里。
		const entry = reply
			? (await store.entry(end.answer, context))?.entry
			: (await child.entries({ minEntryId: end.answer }, 128, undefined, context)).items.find(
					(e) => submitted(e) !== undefined,
				);
		const result = resultOf(entry, reply);
		if (!entry || result === undefined) throw new AgentError("task_not_submitted", "子任务没有提交通过校验的结果");
		resultEntry = entry.id;
		return { taskId: id, resultEntryId: String(resultEntry), result };
	} catch (error) {
		failure = executionFailure(error);
		throw error;
	} finally {
		const problem = failure;
		await child.commit(async (tx) => {
			const doc = await tx.doc(StoryDoc, child.id);
			doc.updatedAt = stamp();
			if (problem) doc.failure = problem;
			if (resultEntry) doc.resultEntry = resultEntry;
		}, context);
		const completed = await taskView(pi, session.sessionId, child.id, false);
		if (completed) session.projection.child(completed, started);
	}
}
