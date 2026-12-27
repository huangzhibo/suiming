import assert from "node:assert/strict";
import { rename, stat } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import type { Context } from "@earendil-works/pi-ai";
import { createModels, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { createRegistry, Harness, LiveDoc, type TaskId } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { ROOT, taskId } from "../src/durable/records.js";
import { LocalProjectService, LocalSessionController } from "../src/index.js";
import { withJournal } from "../src/local/durable-session.js";
import { call, fauxGateway, reply, say, withSampleProject } from "./harness-fixtures.js";

test("Pi Durable 独占输入、模型迭代和工具任务，关掉控制器后用上游 API 直接读取", async () => {
	await withSampleProject(async (project) => {
		const models = fauxGateway(
			"pi-test",
			[
				fauxAssistantMessage(fauxToolCall("read", { path: "world/core.md" }), { stopReason: "toolUse" }),
				fauxAssistantMessage("读完了。"),
			],
			{ main: "story", reviewer: "story" },
		);
		const controller = new LocalSessionController({ project, models });
		const request = { commandId: "read-once", text: "看看世界设定。" };
		const sent = await controller.send(request);
		await controller.completion(sent.sessionId);
		assert.deepEqual(await controller.send(request), sent);
		await assert.rejects(controller.send({ ...request, text: "换句话" }), { code: "command_conflict" });
		const store = await openNodeSqliteStorage(project.sessionFile(sent.sessionId));
		const pi = await Harness.open(
			store,
			{ models: createModels(), registry: createRegistry(), readOnly: true },
			context,
		);
		try {
			const root = await pi.root(context);
			assert.equal((await pi.snapshot(LiveDoc, root.id, context))?.run, undefined);
			const submission = await store.submissionByRequest(root.id, request.commandId, context);
			assert.equal(submission?.status, "done");
			const transcript = await root.entries({}, 30, undefined, context);
			assert.deepEqual(
				transcript.items
					.flatMap((e) => e.model?.map((m) => m.role) ?? [])
					.reverse()
					.filter((r) => r !== "system"),
				["user", "assistant", "toolResult", "assistant"],
			);
			const tools = transcript.items.filter((e) => e.kind === "pi.tool-result");
			assert.equal(tools.length, 1);
			assert.ok(tools[0]?.byTaskId);
			assert.equal((await store.task(tools[0].byTaskId, context))?.state.status, "terminal");
		} finally {
			await pi.close(context);
		}
		const local = new DatabaseSync(project.paths.databasePath, { readOnly: true });
		try {
			assert.deepEqual(
				local
					.prepare(
						"SELECT name FROM sqlite_master WHERE type='table' AND (name LIKE 'execution_%' OR name LIKE '%inbox%' OR name IN ('sessions','tasks'))",
					)
					.all(),
				[],
			);
		} finally {
			local.close();
		}
	});
});
test("按 Pi 父动作定位不同的子对话，跨轮取回已交付的结果不会重新委派", async () => {
	await withSampleProject(async (project) => {
		let firstId = "";
		let reads = 0;
		const models = fauxGateway(
			"pi-children",
			[
				call("delegate", { profile: "main", goal: "看人物" }),
				call("submit_task", { summary: "人物交付" }),
				call("delegate", { profile: "main", goal: "看地点" }),
				call("submit_task", { summary: "地点交付" }),
				reply("两份都看过了"),
				async () => call("resume_task", { taskId: firstId }),
				async (input) => {
					reads++;
					assert.match(JSON.stringify(input.messages.at(-1)), /人物交付/u);
					assert.doesNotMatch(JSON.stringify(input.messages.at(-1)), /地点交付/u);
					return reply("人物交付已取回");
				},
			],
			{ main: "story", reviewer: "story" },
		);
		const controller = new LocalSessionController({ project, models });
		const { sessionId } = await say(controller, "看看人物与地点");
		const { tasks } = await project.loadExecutionEntities(sessionId);
		assert.equal(tasks.length, 2);
		await withJournal(project.sessionFile(sessionId), async ({ store }) => {
			for (const child of tasks) {
				const ownerTaskId = Number(child.key.slice("action_".length)) as TaskId;
				const children = await store.scanConversations({ ownerTaskId }, 2, undefined, context);
				assert.equal(children.items.length, 1);
				const [record] = children.items;
				assert.ok(record);
				assert.equal(taskId(sessionId, record.id), child.id);
			}
		});
		const first = tasks.find((task) => task.title?.includes("人物"));
		assert.ok(first);
		firstId = first.id;
		const resumed = await say(controller, "再看一次人物", sessionId);
		assert.equal(resumed.failure, undefined);
		assert.equal(reads, 1);
		assert.deepEqual((await project.loadExecutionEntities(sessionId)).tasks, tasks);
	});
});

test("Pi admission 回滚时作者输入、目标、模型轮次和事件都不生效，原命令可重试", async () => {
	await withSampleProject(async (project) => {
		const models = fauxGateway("pi-rollback", [reply("第一轮"), reply("重发成功")], {
			main: "story",
			reviewer: "story",
		});
		const controller = new LocalSessionController({ project, models });
		const { sessionId } = await say(controller, "先讨论一下");
		const before = await project.loadExecutionEntities(sessionId);
		const events = project.readSessionEvents(sessionId);
		const db = new DatabaseSync(project.sessionFile(sessionId));
		const command = { sessionId, commandId: "blocked", text: "只讨论，不采用修改", discuss: true };
		try {
			const table = db
				.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE '%submissions'")
				.get()?.name;
			assert.equal(typeof table, "string");
			db.exec(
				`CREATE TRIGGER reject_submission BEFORE INSERT ON "${table}" BEGIN SELECT RAISE(ABORT, 'test admission rollback'); END`,
			);
			await assert.rejects(controller.send({ ...command, goal: true }), /test admission rollback/u);
			assert.equal(project.sessionOwned(sessionId), false);
			assert.deepEqual(await project.loadExecutionEntities(sessionId), before);
			assert.deepEqual(project.readSessionEvents(sessionId), events);
			assert.equal((await project.readInbox(sessionId)).length, 1);
		} finally {
			db.exec("DROP TRIGGER IF EXISTS reject_submission");
			db.close();
		}
		const next = await controller.send(command);
		assert.equal(next.sequence, 2);
		await controller.completion(sessionId);
		assert.equal(await project.lastReply(sessionId), "重发成功");
	});
});

test("compact_context 使用 Pi 的压缩记录，旧消息仍可供作者读取，模型只拿到摘要和新内容", async () => {
	await withSampleProject(async (project) => {
		let summarized = "",
			nextInput = "";
		const response = (ctx: Context) => {
			const text = JSON.stringify(ctx.messages);
			if (text.includes("summarization assistant")) {
				summarized = text;
				return reply("摘要标记：主角在城外等人。");
			}
			nextInput = text;
			return reply("已记录进度。");
		};
		const models = fauxGateway(
			"pi-compact",
			[
				reply("读到了。"),
				call("compact_context", { summary: "请保留主角要等的人" }),
				response,
				response,
				response,
				response,
			],
			{ main: "story", reviewer: "story" },
		);
		const controller = new LocalSessionController({ project, models });
		const { sessionId } = await say(controller, "只在旧对话里出现的标记，主角在城外。");
		const turn = await say(controller, `新线索。${"test words ".repeat(7000)}`, sessionId);
		assert.equal(turn.failure, undefined);
		assert.equal(turn.value.reply, "已记录进度。", "后台落入压缩记录也要能按 submission 找到本轮回复");
		assert.ok(summarized.includes("请保留主角要等的人"));
		assert.ok(summarized.includes("只在旧对话里出现的标记"));
		const kinds = await withJournal(project.sessionFile(sessionId), async ({ store }) =>
			(await store.scanEntries({ conversationId: ROOT }, 100, undefined, context)).items.map((e) => e.kind),
		);
		assert.ok(kinds.includes("pi.compaction"), kinds.join(","));
		assert.ok((await project.readInbox(sessionId))[0]?.text.includes("只在旧对话里出现的标记"));
		await say(controller, "继续", sessionId);
		assert.ok(nextInput.includes("摘要标记"));
		assert.equal(nextInput.includes("只在旧对话里出现的标记"), false);
		assert.equal(turn.session.usage?.calls, 4, "压缩请求与创作请求都计入本轮用量");
	});
});
test("登记失败不能让 Pi 偷跑，原命令可在修复后重新提交", async () => {
	await withSampleProject(async (project) => {
		let calls = 0;
		const command = { commandId: "register", text: "读一下" };
		const controller = new LocalSessionController({
			project,
			models: fauxGateway(
				"register",
				[
					async () => {
						calls++;
						return reply("读完了。");
					},
				],
				{ main: "story", reviewer: "story" },
			),
		});
		const db = new DatabaseSync(project.paths.databasePath);
		try {
			db.exec(
				"CREATE TRIGGER fail_register BEFORE INSERT ON conversation_files BEGIN SELECT RAISE(ABORT,'registration failed'); END",
			);
			await assert.rejects(controller.send(command), /registration failed/u);
			assert.equal(calls, 0);
			assert.equal((await project.loadExecutionEntities()).sessions.length, 0);
		} finally {
			db.exec("DROP TRIGGER IF EXISTS fail_register");
			db.close();
		}
		const { sessionId } = await controller.send(command);
		await controller.completion(sessionId);
		assert.equal(calls, 1);
		assert.equal(await project.lastReply(sessionId), "读完了。");
	});
});

test("空闲摘要复用不污染后续读取，跨连接写入立即可见，缺失的对话文件不被空库覆盖", async () => {
	await withSampleProject(async (project, path) => {
		const models = fauxGateway("view", [reply("初稿"), reply("第二轮")], { main: "story", reviewer: "story" });
		const { sessionId } = await say(new LocalSessionController({ project, models }), "开始");
		const old = (await project.loadExecutionEntities()).sessions[0];
		assert.ok(old);
		old.turn = 999;
		assert.equal((await project.loadExecutionEntities()).sessions[0]?.turn, 1);
		const other = await LocalProjectService.open(path);
		try {
			await say(new LocalSessionController({ project: other, models }), "继续", sessionId);
		} finally {
			other.close();
		}
		assert.equal((await project.loadExecutionEntities()).sessions[0]?.turn, 2);
		const file = project.sessionFile(sessionId);
		await rename(file, `${file}.backup`);
		try {
			await assert.rejects(project.loadExecutionEntities(), { code: "session_store_corrupt" });
			await assert.rejects(project.lastReply(sessionId), { code: "session_store_corrupt" });
			await assert.rejects(stat(file), { code: "ENOENT" });
		} finally {
			await rename(`${file}.backup`, file);
		}
		assert.equal(await project.lastReply(sessionId), "第二轮");
	});
});
test("根模型截断不能算成功，不执行不完整调用，也不在目标模式盲目续写", async () => {
	await withSampleProject(async (project) => {
		const models = fauxGateway(
			"pi-truncate",
			[
				fauxAssistantMessage(fauxToolCall("write", { path: "intent/损坏.md", content: "未完成" }), {
					stopReason: "length",
				}),
				reply("下一轮已恢复。"),
			],
			{ main: "story", reviewer: "story" },
		);
		const controller = new LocalSessionController({ project, models });
		const first = await say(controller, "先写明目标", undefined, { goal: true });
		assert.equal(first.failure?.code, "model_output_truncated");
		assert.equal(first.session.usage?.calls, 1);
		assert.equal(first.session.goal?.status, "paused");
		assert.equal(
			(await project.checkoutCandidate()).artifacts.some((a) => a.path === "intent/损坏.md"),
			false,
		);
		const next = await say(controller, "只说说刚才发生了什么", first.sessionId);
		assert.equal(next.failure, undefined);
		assert.equal(next.value.reply, "下一轮已恢复。");
	});
});
