import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { createConnection } from "node:net";
import { join } from "node:path";
import test from "node:test";
import { LocalSessionController } from "../src/index.js";
import { steeringPath } from "../src/local/session-steering.js";
import { crashGateway, crashSession } from "./crash-session.js";
import { reply, say, withSampleProject } from "./harness-fixtures.js";

for (const point of ["write", "commit", "delegate"] as const) {
	test(`在 ${point} 边界强杀进程，只读连接保持静止，作者再发消息才接续 Pi 历史`, async () => {
		await withSampleProject(async (project, directory) => {
			const id = await crashSession(directory, point);
			const before = project.readSessionEvents(id);
			const original = await project.loadExecutionEntities(id);
			assert.equal(original.sessions[0]?.lastFailure?.code, "process_restart");
			assert.equal(original.sessions[0]?.status, "idle");
			assert.equal(project.sessionOwned(id), false);
			assert.equal((await project.history()).length, point === "commit" ? 2 : 1);
			let calls = 0;
			let input = "";
			const models = crashGateway([
				async (context) => {
					calls++;
					input = JSON.stringify(context.messages);
					return reply("我先核对当前状态。");
				},
			]);
			const controller = new LocalSessionController({ project, models });
			assert.deepEqual(await controller.send({ commandId: "crash", text: "讨论一下诈降的代价" }), {
				sessionId: id,
				sequence: 1,
			});
			assert.deepEqual(project.readSessionEvents(id), before);
			assert.equal(calls, 0);
			if (point === "delegate") {
				assert.equal(original.tasks.length, 1);
				assert.equal(original.tasks[0]?.status, "interrupted");
			}
			const resumed = await say(controller, "现在继续", id);
			assert.equal(resumed.failure, undefined);
			assert.equal(resumed.session.turn, 2);
			const resumedEvents = project.readSessionEvents(id).map(({ event }) => event);
			const previousEnd = resumedEvents.find((event) => event.type === "RUN_ERROR" || event.type === "RUN_FINISHED");
			assert.equal(previousEnd?.type, "RUN_ERROR");
			assert.equal(previousEnd.code, "process_restart");
			assert.equal(resumedEvents.at(-1)?.type, "RUN_FINISHED");
			assert.equal(calls, 1, "没有偷偷重跑上次的模型或工具请求");
			assert.match(input, /讨论一下诈降的代价/u);
			assert.match(input, /现在继续/u);
			if (point === "commit") assert.match(input, /这次提交其实已经完成/u);
			if (point === "delegate") {
				const task = original.tasks[0];
				assert.ok(task);
				assert.ok(input.includes(task.id), "能根据原任务引用继续委派");
				assert.equal((await project.loadExecutionEntities(id)).tasks[0]?.status, "interrupted");
			} else {
				assert.equal(await readFile(join(directory, "intent/选择.md"), "utf8"), "保留这段未改写的选择。");
			}
			assert.equal((await project.history()).length, point === "commit" ? 2 : 1);
			assert.deepEqual(
				(await project.readInbox(id)).map((i) => i.text),
				["讨论一下诈降的代价", "现在继续"],
			);
		});
	});
}
test("进程间插话在 Pi 确认后才回执，持有者被强杀也能原序接续，不重复投递", async () => {
	await withSampleProject(async (project, path) => {
		let inputs: string[] = [];
		const controller = new LocalSessionController({
			project,
			models: crashGateway([
				async (context) => {
					inputs = context.messages.filter((m) => m.role === "user").map((m) => JSON.stringify(m.content));
					return reply("听到了。");
				},
			]),
		});
		const send = (sessionId: string) =>
			controller.send({ commandId: "steering", sessionId, text: "代价要留到下一卷" });
		let endpoint = "";
		const id = await crashSession(path, "request", async (sessionId) => {
			const writer = project.sessionWriterId(sessionId);
			assert.ok(writer);
			endpoint = steeringPath(writer);
			if (process.platform !== "win32") assert.equal((await stat(endpoint)).mode & 0o777, 0o600);
			const socket = createConnection(endpoint);
			socket.end(JSON.stringify({ owner: "unrelated", input: { commandId: "other", text: "误投", sessionId } }));
			let response = "";
			for await (const data of socket) response += data;
			assert.equal(JSON.parse(response).code, "invalid_message");
			assert.equal((await project.readInbox(sessionId)).length, 1);
			const receipt = await send(sessionId);
			assert.equal(receipt.sequence, 2);
			assert.deepEqual(await send(sessionId), receipt);
			await assert.rejects(controller.send({ commandId: "steering", sessionId, text: "改成现在" }), {
				code: "command_conflict",
			});
			assert.equal(controller.isBusy(), false);
			assert.deepEqual(await project.readInbox(sessionId, { pendingOnly: true }), [
				{ sequence: 2, text: "代价要留到下一卷", delivered: false },
			]);
		});
		assert.equal((await send(id)).sequence, 2);
		const resumed = await say(controller, "现在继续", id);
		assert.equal(resumed.failure, undefined);
		if (process.platform !== "win32") assert.equal(existsSync(endpoint), false, "接管时清理被强杀进程的套接字");
		assert.deepEqual(await project.readInbox(id, { pendingOnly: true }), []);
		const transcript = inputs.join("\n");
		assert.equal(transcript.match(/代价要留到下一卷/gu)?.length, 1);
		assert.match(transcript, /讨论一下诈降的代价[\s\S]*代价要留到下一卷[\s\S]*现在继续/u);
		assert.deepEqual(
			(await project.readInbox(id)).map((i) => [i.sequence, i.delivered]),
			[
				[1, true],
				[2, true],
				[3, true],
			],
		);
	});
});
