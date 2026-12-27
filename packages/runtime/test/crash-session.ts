import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { fileURLToPath } from "node:url";
import { LocalProjectService, LocalSessionController } from "../src/index.js";
import { call, fauxGateway, type Responses } from "./harness-fixtures.js";

type Point = "request" | "write" | "commit" | "delegate";
const fixture = fileURLToPath(import.meta.url);
export function crashGateway(replies: Responses) {
	return fauxGateway("crash-fixture", replies, { main: "writer", reviewer: "reader" });
}

/** 子进程到指定边界才发 IPC，父进程直接终止它，不给 Runtime、Pi、SQLite 任何清理机会。 */
export async function crashSession(
	path: string,
	point: Point = "request",
	beforeCrash?: (id: string) => Promise<void>,
) {
	const child = fork(fixture, [path, point], { execArgv: ["--import", "tsx"], silent: true });
	let error = "";
	child.stderr?.on("data", (data) => {
		error += data;
	});
	const timer = setTimeout(() => child.kill("SIGKILL"), 20_000);
	let id: string | undefined;
	let failure: unknown;
	try {
		await new Promise<void>((resolve, reject) => {
			child.once("error", reject);
			child.once("message", async (message: { id: string }) => {
				id = message.id;
				try {
					await beforeCrash?.(id);
				} catch (error) {
					failure = error;
				} finally {
					child.kill("SIGKILL");
				}
			});
			child.once("exit", (_code, signal) =>
				signal === "SIGKILL" ? resolve() : reject(new Error(error || "Unexpected child exit")),
			);
		});
	} finally {
		clearTimeout(timer);
	}
	if (failure) throw failure;
	assert.ok(id, error || `The child did not reach ${point}`);
	return id;
}

if (process.argv[1] === fixture && process.send) {
	const path = process.argv[2];
	assert.ok(path);
	const project = await LocalProjectService.open(path);
	const point = process.argv[3];
	const ready = Promise.withResolvers<string>();
	const crash = async (): Promise<never> => {
		process.send?.({ id: await ready.promise });
		return new Promise<never>(() => process.on("message", () => {}));
	};
	const write = call("write", { path: "intent/选择.md", content: "保留这段未改写的选择。" });
	const models = crashGateway(
		point === "commit"
			? [write, call("commit", { summary: "采用选择" })]
			: point === "write"
				? [write, crash]
				: point === "delegate"
					? [call("delegate", { profile: "main", goal: "独立阅读选择" }), crash]
					: [crash],
	);
	if (point === "commit") {
		const commit = project.commitCheckout.bind(project);
		project.commitCheckout = async (input) => {
			await commit(input);
			return crash();
		};
	}
	const controller = new LocalSessionController({ project, models });
	const { sessionId } = await controller.send({ commandId: "crash", text: "讨论一下诈降的代价" });
	ready.resolve(sessionId);
	await controller.completion(sessionId);
	throw new Error(`The turn completed before ${point}`);
}
