import { once } from "node:events";
import { chmodSync, lstatSync, unlinkSync } from "node:fs";
import { createConnection, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LOCAL_COMMANDS, type LocalCommandInput, type LocalCommandOutput } from "@suiming/sdk";
import { sha256Hex } from "@suiming/story";
import { Value } from "typebox/value";
import { ArtifactError } from "../artifact/errors.js";

type Input = LocalCommandInput<"session.send">;
type Receipt = LocalCommandOutput<"session.send">;
const schema = LOCAL_COMMANDS["session.send"];

/** 只向单写进程转发一次 session.send。随机路径随 writer 更换，Pi admission 完成才回执。 */
export function steeringPath(owner: string) {
	const name = `suim-${sha256Hex(owner).slice(0, 32)}`;
	if (process.platform === "win32") return `\\\\.\\pipe\\${name}`;
	const path = join(tmpdir(), name);
	return Buffer.byteLength(path) < 103 ? path : join("/tmp", name);
}

/** SIGKILL 不会让 Node 自动清理 Unix socket。只移除已失效的本机写者留下的套接字。 */
export function removeStaleSteering(owner: string) {
	if (process.platform === "win32") return;
	const path = steeringPath(owner);
	try {
		if (lstatSync(path, { throwIfNoEntry: false })?.isSocket()) unlinkSync(path);
	} catch {
		// 新写者用独立路径，旧文件清理失败不影响接管。
	}
}

async function read(socket: Socket): Promise<unknown> {
	socket.setTimeout(15000, () => socket.destroy(new Error("IPC timeout")));
	socket.setEncoding("utf8");
	let data = "";
	// 对方发完请求只关闭写端。Node 24.24 的默认迭代器会连同本端尚未写回的回执一起销毁。
	for await (const chunk of socket.iterator({ destroyOnReturn: false })) data += chunk;
	return JSON.parse(data);
}

export async function listenForSteering(owner: string, sessionId: string, submit: (input: Input) => Promise<Receipt>) {
	const server = createServer({ allowHalfOpen: true }, (socket) => {
		socket.on("error", () => socket.destroy());
		void read(socket)
			.then(async (request) => {
				if (
					!request ||
					typeof request !== "object" ||
					!("owner" in request) ||
					request.owner !== owner ||
					!("input" in request)
				)
					throw new ArtifactError("invalid_message", "当前对话的接收进程已变化");
				const { input } = request;
				if (!Value.Check(schema.input, input) || input.sessionId !== sessionId)
					throw new ArtifactError("invalid_message", "请向正在运行的对话发送消息");
				return submit(input);
			})
			.then(
				(receipt) => socket.end(JSON.stringify(receipt)),
				(error) => {
					socket.end(
						JSON.stringify(
							error instanceof ArtifactError
								? { code: error.code, message: error.message }
								: { code: "session_running", message: "当前对话未能接收补充消息" },
						),
					);
				},
			);
	});
	const path = steeringPath(owner);
	server.listen(path);
	await once(server, "listening");
	try {
		if (process.platform !== "win32") chmodSync(path, 0o600);
	} catch (error) {
		server.close();
		throw error;
	}
	server.unref();
	return () => server.close();
}

export async function forwardSteering(owner: string, input: Input): Promise<Receipt> {
	const socket = createConnection(steeringPath(owner));
	try {
		const result = read(socket);
		socket.end(JSON.stringify({ owner, input }));
		const receipt = await result;
		if (Value.Check(schema.output, receipt) && receipt.sessionId === input.sessionId) return receipt;
		if (receipt && typeof receipt === "object" && "code" in receipt && "message" in receipt)
			throw new ArtifactError(String(receipt.code), String(receipt.message));
	} catch (error) {
		if (error instanceof ArtifactError) throw error;
	} finally {
		socket.destroy();
	}
	throw new ArtifactError("session_running", "未收到当前对话的回执，请先查看最新消息");
}
