import assert from "node:assert/strict";
import {
	createModels,
	type FauxResponseFactory,
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
} from "@earendil-works/pi-ai";
import { JsonFileCredentialStore, LocalModelSettings, loadModelRoutingConfig, ModelGateway } from "@suiming/runtime";
import { app, type BrowserWindow, ipcMain, screen } from "electron";
import { oauthFixture } from "../../../packages/runtime/test/oauth-fixture.js";
import { startDesktop } from "../dist/main.js";

/**
 * 测试窗口不罩住宿主机的真实光标。窗口出现、拿到或失去焦点、reload、改大小让光标进出窗口时，macOS 会按
 * 真实光标的位置给页面送 pointerover / pointerout / pointermove，与 Playwright 经 CDP 注入的事件交错：
 * 光标恰好停在带提示的控件上，就多弹一个提示，或把测试正在做的悬停抢走。「提示」那条 E2E 两周来的
 * 偶发超时都是它（2026-10-02 查清：放宽窗口后页面收到 (408, 661) 的指针事件，测试的鼠标在 (624, 58)，
 * 差值正是窗口在屏幕上的偏移）。setIgnoreMouseEvents 挡不住这些事件，所以把窗口放到光标右侧：测试只从
 * 左上角往右下改大小，光标始终在窗口外。光标靠屏幕右缘放不下时改放左侧，改大小后再查一遍；全屏不管。
 * 跑 E2E 时把鼠标移进测试窗口照样会干扰——那是真实的鼠标，测不了也不该屏蔽。
 */
function keepClearOfHostCursor(window: BrowserWindow): void {
	const place = () => {
		if (window.isDestroyed() || window.isFullScreen()) return;
		const cursor = screen.getCursorScreenPoint();
		const bounds = window.getBounds();
		const margin = 8;
		const covered =
			cursor.x >= bounds.x - margin &&
			cursor.x <= bounds.x + bounds.width + margin &&
			cursor.y >= bounds.y - margin &&
			cursor.y <= bounds.y + bounds.height + margin;
		if (!covered) return;
		const area = screen.getDisplayNearestPoint(cursor).workArea;
		const right = cursor.x + margin;
		const x = right + 200 <= area.x + area.width ? right : cursor.x - margin - bounds.width;
		window.setPosition(x, bounds.y);
	};
	place();
	window.on("show", place);
	window.on("resize", place);
}
app.on("browser-window-created", (_event, window) => keepClearOfHostCursor(window));

/**
 * 测试闸门：faux 回复或 IPC 回包停在这里，等测试用 `openGate`（launch.ts）放行；先放行、后到达也成立。
 * 替代固定 sleep：计时器和界面操作赛跑，机器慢了超时，快了要测的场景根本没发生、测试照样通过（2026-10-04 改）。
 */
const gates = new Map<string, { opened: boolean; release?: () => void }>();
function gate(name: string): Promise<void> {
	const entry = gates.get(name) ?? { opened: false };
	gates.set(name, entry);
	return entry.opened ? Promise.resolve() : new Promise<void>((resolve) => (entry.release = resolve));
}
Object.assign(globalThis, {
	testGateReached(name: string) {
		return gates.has(name);
	},
	openTestGate(name: string) {
		const entry = gates.get(name) ?? { opened: false };
		entry.opened = true;
		entry.release?.();
		gates.set(name, entry);
	},
});

const modelTest = process.argv.includes("--model-picker-test");
const streamingTest = process.argv.includes("--streaming-test");
if (process.argv.includes("--version-page-test")) {
	let failedList = false;
	let failedFile = false;
	const handle = ipcMain.handle.bind(ipcMain);
	ipcMain.handle = (channel, listener) =>
		handle(channel, async (event, request, ...args) => {
			if (channel === "suiming:command") {
				if (request.command === "revision.diff" && !failedList) {
					failedList = true;
					await gate("version-list");
					return { ok: false, error: { code: "test_read_failed", message: "测试：版本清单读取失败" } };
				}
				if (request.command === "workspace.file.read" && request.input.revisionId && !failedFile) {
					failedFile = true;
					return { ok: false, error: { code: "test_read_failed", message: "测试：版本正文读取失败" } };
				}
			}
			return listener(event, request, ...args);
		});
}
const provider = fauxProvider(
	modelTest
		? {
				provider: "desktop-test",
				api: "openai-responses",
				models: [
					{ id: "first", name: "测试模型 A", reasoning: true },
					{ id: "second", name: "测试模型 B", reasoning: true },
				],
			}
		: {
				provider: "desktop-test",
				api: "desktop-test-api",
				...(streamingTest ? { tokensPerSecond: 120, tokenSize: { min: 32, max: 32 } } : {}),
			},
);
if (process.argv.includes("--composer-test")) {
	const commands: { command: string; input: Record<string, unknown> }[] = [];
	Object.assign(globalThis, { composerTestCommands: commands });
	let lostLaunch = false;
	let failedResume = false;
	const handle = ipcMain.handle.bind(ipcMain);
	ipcMain.handle = (channel, listener) =>
		handle(channel, async (event, request, ...args) => {
			if (channel !== "suiming:command") return listener(event, request, ...args);
			const command = request as { command: string; input: Record<string, unknown> };
			commands.push(command);
			// 第一次 send 的回包丢失；同一 session 的第二次 send 先失败一次，验证重试沿用同一命令。
			if (command.command === "session.send" && command.input.sessionId !== undefined && !failedResume) {
				failedResume = true;
				return { ok: false, error: { code: "test_send_failed", message: "测试：发送暂时失败" } };
			}
			const result = await listener(event, request, ...args);
			if (command.command === "session.send" && command.input.sessionId === undefined && !lostLaunch) {
				lostLaunch = true;
				// 回包在测试于「正在确认」期间继续输入之后才丢：放行前窗口一直在等这次发送。
				await gate("composer-reply-lost");
				return { ok: false, error: { code: "test_reply_lost", message: "测试：发送回包丢失" } };
			}
			return result;
		});
}
// 人工释放回包，验证窗格关闭期间的共享输入；只存在于测试入口。
if (process.argv.includes("--workspace-callback-test")) {
	const callbacks: { command: string; before?: boolean; release?: () => void } = { command: "" };
	Object.assign(globalThis, { workspaceTestCallbacks: callbacks });
	const hold = async () => {
		await new Promise<void>((resolve) => {
			callbacks.release = resolve;
		});
		delete callbacks.release;
	};
	const handle = ipcMain.handle.bind(ipcMain);
	ipcMain.handle = (channel, listener) =>
		handle(channel, async (event, request, ...args) => {
			if (channel !== "suiming:command" || request.command !== callbacks.command)
				return listener(event, request, ...args);
			callbacks.command = "";
			const before = callbacks.before === true;
			delete callbacks.before;
			if (before) await hold();
			const result = await listener(event, request, ...args);
			if (!before) await hold();
			return result;
		});
}
provider.setResponses([
	async () => {
		// 重载只 attach 那一步要在 turn 还没结束时重载：回复压在闸门后面，测试重载并看到仍在处理再放行。
		if (process.argv.includes("--hold-first-reply")) await gate("first-reply");
		return fauxAssistantMessage("黄盖要当众挨这顿打，还是另想办法？");
	},
	fauxAssistantMessage(fauxToolCall("commit", { summary: "提交设计" })),
	fauxAssistantMessage(fauxToolCall("write_context", { storyBeatId: "beat-0001" })),
	fauxAssistantMessage(
		fauxToolCall("write", {
			path: "text/beat-0001.md",
			content:
				"军杖落到第三十下，黄盖咬住了衣角。他知道曹操的人就在辕门外看着，也知道这顿打少一下都不像真的。\n\n他没有喊。",
		}),
	),
	fauxAssistantMessage(fauxToolCall("commit", { summary: "采用第一场正文" })),
	fauxAssistantMessage(fauxToolCall("review", { layer: "text", storyBeatIds: ["beat-0001"], goal: "核对行动与选择" })),
	fauxAssistantMessage(
		fauxToolCall("submit_review", {
			verdict: "revise",
			summary: "首场已建立选择，取信动作还可具体一些。".repeat(30),
			findings: [
				{
					severity: "minor",
					anchor: { kind: "artifact", path: "text/beat-0001.md" },
					issue: "取信动作略显概括",
					evidence: "结尾只有“他没有喊”，缺少一次有阻力的身体动作。",
					repairLayer: "text",
					suggestion: "写出军杖落下前的那一下停顿。",
				},
				...Array.from({ length: 5 }, (_, index) => ({
					severity: "minor",
					anchor: { kind: "artifact", path: "text/beat-0001.md" },
					issue: `补充审读问题 ${index + 1}`,
					evidence: `“他没有喊”——${"长报告布局验收用的审读说明，覆盖完整意见的滚动和正文对照。".repeat(6)}`,
					repairLayer: "text",
					suggestion: "逐项核对当前稿与被审快照。".repeat(4),
				})),
			],
			uncovered: [],
			uncertainties: [],
		}),
	),
	fauxAssistantMessage(fauxToolCall("commit", { summary: "保留独立审稿意见，交作者裁决" })),
	fauxAssistantMessage("首场正文与独立审稿已提交，取信动作的意见留给作者裁决。"),
]);
if (process.argv.includes("--proposal-test")) {
	provider.setResponses([
		fauxAssistantMessage(fauxToolCall("project_status", {})),
		(ctx) => {
			const last = ctx.messages.at(-1);
			assert.ok(last?.role === "toolResult");
			const text = last.content.find((part) => part.type === "text");
			assert.ok(text?.type === "text");
			const { headRevisionId } = JSON.parse(text.text);
			assert.ok(headRevisionId);
			return fauxAssistantMessage(
				fauxToolCall("preview_change", {
					change: {
						kind: "revise",
						baseRevisionId: headRevisionId,
						edits: [
							{
								path: "text/chapter-0001.md",
								original: "他递过两文。",
								replacement: "钱在船沿上搁着，字朝下。",
							},
						],
					},
				}),
			);
		},
		(ctx) => {
			assert.match(JSON.stringify(ctx.messages.at(-1)), /previewId/);
			return fauxAssistantMessage("试写好了，原稿还在。");
		},
	]);
}
if (process.argv.includes("--concurrent-file-test")) {
	provider.setResponses([
		fauxAssistantMessage(fauxToolCall("read", { path: "甲.md" })),
		async () => {
			await gate("agent-stale-write");
			return fauxAssistantMessage(fauxToolCall("write", { path: "甲.md", content: "迟到的旧结果" }));
		},
		async (context) => {
			assert.match(JSON.stringify(context.messages.at(-1)), /editor_sync_failed/);
			return fauxAssistantMessage(fauxToolCall("read", { path: "甲.md", editor: true }));
		},
		async (context) => {
			const message = context.messages.at(-1);
			assert.ok(message?.role === "toolResult");
			const part = message.content.find((part) => part.type === "text");
			assert.ok(part?.type === "text");
			const { draftSHA } = JSON.parse(part.text) as { draftSHA: string };
			return fauxAssistantMessage(
				fauxToolCall("write", { path: "甲.md", content: "甲的草稿，手动保存，作者继续写，Agent 合并", draftSHA }),
			);
		},
		async () => {
			await gate("agent-finish");
			return fauxAssistantMessage("已保留作者保存的内容，修改尚未提交。");
		},
	]);
}

if (process.argv.includes("--editor-missing-test")) {
	provider.setResponses([
		fauxAssistantMessage(fauxToolCall("read", { path: "甲.md" })),
		async (context) => {
			assert.match(JSON.stringify(context.messages.at(-1)), /editor_sync_failed/);
			return fauxAssistantMessage(fauxToolCall("read", { path: "甲.md", editor: true }));
		},
		async (context) => {
			const message = context.messages.at(-1);
			assert.ok(message?.role === "toolResult");
			const part = message.content.find((part) => part.type === "text");
			assert.ok(part?.type === "text");
			const snapshot = JSON.parse(part.text) as { draftSHA: string; file: unknown };
			assert.equal(snapshot.file, null);
			return fauxAssistantMessage(
				fauxToolCall("write", {
					path: "甲.md",
					content: "甲的草稿",
					draftSHA: snapshot.draftSHA,
				}),
			);
		},
		fauxAssistantMessage("已按要求恢复甲的草稿，尚未提交版本。"),
	]);
}
if (process.argv.includes("--workbench-test") || process.argv.includes("--workbench-race-test")) {
	let location = "";
	const snapshot = (context: Parameters<FauxResponseFactory>[0]) => {
		const message = context.messages.at(-1);
		assert.equal(message?.role, "toolResult");
		if (message?.role !== "toolResult") throw new Error("Missing tool result");
		const text = message.content.find((part) => part.type === "text");
		assert.ok(text?.type === "text");
		return JSON.parse(text.text) as {
			location: string;
			active: { path: string; view: string; comparison?: { against: string } };
		};
	};
	const race = process.argv.includes("--workbench-race-test");
	const target = process.argv.includes("--workbench-story-test") ? "text/beat-0001.md" : "乙.md";
	provider.setResponses([
		async (context) => {
			assert.match(JSON.stringify(context.messages), /界面上下文：/);
			return fauxAssistantMessage(fauxToolCall("workbench", { action: "context" }));
		},
		async (context) => {
			const result = snapshot(context);
			assert.equal(result.active.path, "甲.md");
			location = result.location;
			await gate("ui-open");
			return fauxAssistantMessage(
				fauxToolCall("workbench", {
					action: "open",
					path: target,
					line: 2,
					quote: "乙的第二行",
					expectedLocation: location,
				}),
			);
		},
		async (context) => {
			if (race) {
				assert.match(JSON.stringify(context.messages.at(-1)), /切换页面|重载|关闭/);
				return fauxAssistantMessage("作者现场已变化，未执行迟到导航。");
			}
			const result = snapshot(context);
			assert.equal(result.active.path, target);
			assert.equal(result.active.view, "edit");
			location = result.location;
			return fauxAssistantMessage(
				fauxToolCall("workbench", {
					action: "open",
					path: target,
					line: 2,
					quote: "乙的第二行",
					expectedLocation: location,
				}),
			);
		},
		async (context) => {
			location = snapshot(context).location;
			await gate("ui-diff");
			return fauxAssistantMessage(
				fauxToolCall("workbench", { action: "diff", path: "甲.md", against: "disk", expectedLocation: location }),
			);
		},
		async (context) => {
			const result = snapshot(context);
			assert.equal(result.active.comparison?.against, "disk");
			return fauxAssistantMessage("已定位第二行并展示草稿与磁盘差异，文件未修改。");
		},
	]);
}
if (process.argv.includes("--slash-command-test")) {
	// ADR-0039：`/目标` 设目标后续跑到模型标「需要作者拍板」；`/讨论 <话>` 打开讨论并把这句话发出去。
	const last = (context: { messages: unknown[] }) => JSON.stringify(context.messages.at(-1));
	provider.setResponses([
		async (context) => {
			assert.match(last(context), /当前目标/);
			assert.doesNotMatch(last(context), /\/目标/, "发出去的是目标原文，不带命令名");
			return fauxAssistantMessage(
				fauxToolCall("edit", {
					path: "outline/story/vol-0001/beat-0001.md",
					oldText: "杖责五十",
					newText: "杖责六十",
				}),
			);
		},
		fauxAssistantMessage("先改了第一节的杖数。"),
		async (context) => {
			assert.match(last(context), /按作者设定的目标继续/);
			return fauxAssistantMessage(
				fauxToolCall("update_goal", { status: "blocked", reason: "要不要连人物档一起改，需要你定" }),
			);
		},
		fauxAssistantMessage("要不要连人物档一起改？"),
		async (context) => {
			assert.match(last(context), /第一节怎么改/);
			assert.match(last(context), /讨论：开/);
			return fauxAssistantMessage("先说方案。");
		},
	]);
}
if (process.argv.includes("--discuss-test")) {
	// ADR-0039：讨论开着只读；faux 模型故意越界，看工具面挡不挡得住。关上讨论后能改也能提交。
	const last = (context: { messages: unknown[] }) => JSON.stringify(context.messages.at(-1));
	provider.setResponses([
		async (context) => {
			assert.match(last(context), /讨论：开/);
			return fauxAssistantMessage(fauxToolCall("read", { path: "world/core.md" }));
		},
		async (context) => {
			assert.doesNotMatch(last(context), /作者的草稿/, "讨论开着读文件不替作者存草稿");
			return fauxAssistantMessage(fauxToolCall("write", { path: "world/core.md", content: "讨论里偷偷改" }));
		},
		async (context) => {
			assert.match(last(context), /unknown_tool/);
			return fauxAssistantMessage("方案：核心设定的开头压短一句，关掉讨论再动手。");
		},
		async (context) => {
			assert.match(last(context), /讨论：关/);
			return fauxAssistantMessage(fauxToolCall("read", { path: "world/core.md" }));
		},
		async (context) => {
			assert.match(last(context), /作者的草稿/);
			return fauxAssistantMessage(
				fauxToolCall("write", { path: "world/core.md", content: "赤壁之战的天下，作者的草稿，按方案压短\n" }),
			);
		},
		fauxAssistantMessage(fauxToolCall("commit", { summary: "照方案压短核心设定", paths: ["world/core.md"] })),
		async (context) => {
			assert.match(last(context), /committed/u, "关上讨论后，连同作者指定的草稿一同提交");
			return fauxAssistantMessage("改好了，已经提交。");
		},
	]);
}
if (process.argv.includes("--editor-sync-test")) {
	provider.setResponses([
		async () => {
			await gate("editor-start");
			return fauxAssistantMessage(fauxToolCall("read", { path: "甲.md" }));
		},
		async (context) => {
			assert.match(JSON.stringify(context.messages.at(-1)), /甲的草稿/);
			await gate("editor-after-read");
			return fauxAssistantMessage(fauxToolCall("write", { path: "甲.md", content: "过期的 Agent 内容" }));
		},
		async (context) => {
			assert.match(JSON.stringify(context.messages.at(-1)), /file_write_conflict/);
			return fauxAssistantMessage(fauxToolCall("read", { path: "甲.md" }));
		},
		async (context) => {
			assert.match(JSON.stringify(context.messages.at(-1)), /继续输入/);
			return fauxAssistantMessage(
				fauxToolCall("write", { path: "甲.md", content: "甲的草稿，继续输入，Agent 合并" }),
			);
		},
		fauxAssistantMessage(fauxToolCall("read", { path: "乙.md" })),
		async (context) => {
			assert.match(JSON.stringify(context.messages.at(-1)), /乙的草稿/);
			return fauxAssistantMessage("按需同步已完成，尚未提交版本。");
		},
	]);
}
if (process.argv.includes("--editor-conflict-test")) {
	let draftSHA = "";
	const inspected: FauxResponseFactory = async (context) => {
		const message = context.messages.at(-1);
		assert.ok(message?.role === "toolResult");
		const value = message.content.find((part) => part.type === "text");
		assert.ok(value?.type === "text");
		draftSHA = (JSON.parse(value.text) as { draftSHA: string }).draftSHA;
		await gate("editor-merge");
		return fauxAssistantMessage(
			fauxToolCall("write", { path: "乙.md", content: "乙的外部改动，乙的草稿", draftSHA }),
		);
	};
	provider.setResponses([
		fauxAssistantMessage(fauxToolCall("read", { path: "甲.md" })),
		async () => {
			await gate("editor-second");
			return fauxAssistantMessage(fauxToolCall("read", { path: "乙.md" }));
		},
		async (context) => {
			assert.match(JSON.stringify(context.messages.at(-1)), /editor_sync_failed/);
			return fauxAssistantMessage(fauxToolCall("read", { path: "乙.md", editor: true }));
		},
		inspected,
		async (context) => {
			assert.match(JSON.stringify(context.messages.at(-1)), /继续编辑/);
			return fauxAssistantMessage(fauxToolCall("read", { path: "乙.md", editor: true }));
		},
		async (context) => {
			const message = context.messages.at(-1);
			assert.ok(message?.role === "toolResult");
			const value = message.content.find((part) => part.type === "text");
			assert.ok(value?.type === "text");
			draftSHA = (JSON.parse(value.text) as { draftSHA: string }).draftSHA;
			await gate("editor-merge-again");
			return fauxAssistantMessage(
				fauxToolCall("write", { path: "乙.md", content: "乙的外部改动，乙的草稿，继续输入", draftSHA }),
			);
		},
		fauxAssistantMessage("已合并作者草稿和外部内容，尚未提交版本。"),
	]);
}
if (process.argv.includes("--editor-lifecycle-test")) {
	provider.setResponses([
		async () => {
			await gate("editor-start");
			return fauxAssistantMessage(fauxToolCall("read", { path: "甲.md" }));
		},
		async (context) => {
			assert.match(JSON.stringify(context.messages.at(-1)), /甲的草稿/);
			return fauxAssistantMessage("编辑器重接后已读取作者草稿。");
		},
	]);
}

if (process.argv.includes("--recovery-test"))
	provider.setResponses([
		async () => {
			if (!process.argv.includes("--recovery-second")) {
				process.stdout.write("SUIMING_TEST_MODEL_REQUEST_STARTED\n");
				await new Promise((resolve) => setTimeout(resolve, 60000));
			}
			return fauxAssistantMessage("恢复后的分析已完成，无需修改作品");
		},
	]);
if (process.argv.includes("--composer-test"))
	provider.setResponses([
		async () => {
			await gate("composer-first-reply");
			return fauxAssistantMessage("需要让黄盖当众挨打吗？");
		},
		fauxAssistantMessage("对话回看测试。黄盖在军杖落下前停了一下，仍决定诈降。\n\n".repeat(120)),
	]);
// 选段就地修改：模型读正文、只改选中的那句，再回一句改了什么
if (process.argv.includes("--selection-edit-test"))
	provider.setResponses([
		fauxAssistantMessage(fauxToolCall("read", { path: "text/beat-0001.md" })),
		fauxAssistantMessage(
			fauxToolCall("edit", {
				path: "text/beat-0001.md",
				oldText: "军杖落到第三十下。",
				newText: "军杖落下之前，黄盖抬头看了周瑜一眼。",
			}),
		),
		fauxAssistantMessage("改好了：推门前先停了一下，其余没动。"),
	]);
if (process.argv.includes("--conversation-test")) {
	// 被停下的那次请求只能由停止结束，不靠计时器赌停止先到。停止落在请求发出前还是进行中都可以，
	// 两种情况下一句都只发一次请求、带着停止前那句，所以按有没有「接着说」分辨，排两份。
	const stopThenContinue: FauxResponseFactory = async (context, options) => {
		const encoded = JSON.stringify(context.messages);
		if (!encoded.includes("接着说")) {
			const signal = options?.signal;
			if (!signal?.aborted)
				await new Promise((resolve) => signal?.addEventListener("abort", resolve, { once: true }));
			return fauxAssistantMessage("停止没有生效");
		}
		if (!encoded.includes("继续分析这个选择")) throw new Error("停止前那句不见了");
		return fauxAssistantMessage("接着停下前的分析：他甘愿挨打，是在赌曹操只信亲眼所见。");
	};
	provider.setResponses([
		fauxAssistantMessage(fauxToolCall("read", { path: "outline/story/vol-0001/beat-0001.md" })),
		fauxAssistantMessage("可以让黄盖主动挨这顿打，把皮肉之苦作为代价。先讨论这个选择，不修改作品。"),
		async (context) => {
			if (!JSON.stringify(context.messages).includes("把皮肉之苦作为代价")) throw new Error("追问缺少前文");
			return fauxAssistantMessage(
				"接着刚才的方案，关键是补足他为什么愿意挨这顿打，以及这顿打如何影响他和周瑜的关系。",
			);
		},
		async (context) => {
			if (JSON.stringify(context.messages).includes("接着刚才的方案")) throw new Error("新对话混入历史");
			return fauxAssistantMessage("这是独立的新对话，可以重新讨论叙事节奏。");
		},
		stopThenContinue,
		stopThenContinue,
	]);
}
if (streamingTest) {
	// 只让只读 attach 断线，模型继续输出；不会接触开发者的提供商、凭据或作品。
	const control = { disconnected: false, failedAttaches: 0, calls: () => provider.state.callCount };
	Object.assign(globalThis, { streamingTest: control });
	const handle = ipcMain.handle.bind(ipcMain);
	ipcMain.handle = (channel, listener) =>
		handle(channel, async (event, request, ...args) => {
			if (channel === "suiming:command" && request.command === "session.attach" && control.disconnected) {
				control.failedAttaches += 1;
				return { ok: false, error: { code: "test_disconnected", message: "测试：连接中断" } };
			}
			return listener(event, request, ...args);
		});
	provider.setResponses([
		fauxAssistantMessage(
			fauxToolCall("read", { path: "outline/story/vol-0001/beat-0001.md" }, { id: "streaming-read" }),
		),
		fauxAssistantMessage(
			Array.from({ length: 20000 }, (_, i) => `流式片段 ${i}：黄盖此时还没有说出自己的打算。\n\n`).join(""),
		),
		fauxAssistantMessage("停止之后可以继续，仍然是同一个对话。"),
	]);
}
if (process.argv.includes("--subtask-resume-test")) {
	// 子任务读完第一个文件停在闸门上，测试点开那一行再放行；第三次请求等作者按停止。
	// 下一句根 Agent 从委派「被打断」的结果里取 taskId 续做。
	provider.setResponses([
		fauxAssistantMessage(
			fauxToolCall("delegate", { profile: "main", goal: "读黄盖与阚泽的人物档", title: "读两个人物" }),
		),
		fauxAssistantMessage(fauxToolCall("read", { path: "world/characters/黄盖.md" })),
		async () => {
			await gate("subtask-second-read");
			return fauxAssistantMessage(fauxToolCall("read", { path: "world/characters/阚泽.md" }));
		},
		async (_context, options) => {
			void gate("subtask-waiting-abort");
			const signal = options?.signal;
			if (!signal?.aborted)
				await new Promise((resolve) => signal?.addEventListener("abort", resolve, { once: true }));
			return fauxAssistantMessage("停止没有生效");
		},
		(context) => {
			const taskId = /taskId: \\"(task_[0-9a-f-]+)\\"/u.exec(JSON.stringify(context.messages))?.[1];
			if (taskId === undefined) throw new Error("被打断的委派没有给出 taskId");
			return fauxAssistantMessage(fauxToolCall("resume_task", { taskId }));
		},
		fauxAssistantMessage(fauxToolCall("submit_task", { summary: "两个人物档都读过了" })),
		fauxAssistantMessage("两个人物都读过了。"),
	]);
}
if (process.argv.includes("--action-layout-test")) {
	provider.setResponses([
		fauxAssistantMessage(
			fauxToolCall("delegate", {
				profile: "main",
				goal: `读取人物档并核对：${"longreference".repeat(5)}`,
				title: "核对人物",
			}),
		),
		fauxAssistantMessage(fauxToolCall("read", { path: "world/characters/黄盖.md" })),
		fauxAssistantMessage(fauxToolCall("submit_task", { summary: "已核对人物档" })),
		fauxAssistantMessage("已核对。"),
	]);
}
const credentials =
	modelTest && process.env.SUIMING_CONFIG_PATH
		? new JsonFileCredentialStore({ path: `${process.env.SUIMING_CONFIG_PATH}.auth.json` })
		: undefined;
const models = createModels(credentials ? { credentials } : {});
if (modelTest) {
	const extra = fauxProvider({
		provider: "connection-test",
		api: "openai-responses",
		models: [{ id: "story-model-with-a-long-id", name: "示例故事模型 · 长名称排版验证", reasoning: false }],
	});
	models.setProvider({
		...extra.provider,
		name: "示例提供商",
		auth: {
			apiKey: {
				name: "API key",
				async login(interaction) {
					const key = await interaction.prompt({ type: "secret", message: "输入测试 API key" });
					if (key !== "test-only-key") throw new Error("测试连接失败，请重新输入");
					return { type: "api_key", key };
				},
				async resolve({ credential }) {
					return credential?.key ? { auth: { apiKey: credential.key }, source: "local" } : undefined;
				},
			},
		},
	});
}
if (process.argv.includes("--telemetry-test"))
	provider.setResponses([
		fauxAssistantMessage(fauxToolCall("read", { path: "intent/计谋的代价.md" })),
		fauxAssistantMessage("Synthetic desktop telemetry probe"),
	]);
if (process.argv.includes("--product-audit-test")) {
	const commands: string[] = [];
	Object.assign(globalThis, { productAuditCommands: commands });
	const handle = ipcMain.handle.bind(ipcMain);
	ipcMain.handle = (channel, listener) =>
		handle(channel, (event, request, ...args) => {
			if (channel === "suiming:command") commands.push(request.command);
			return listener(event, request, ...args);
		});
	provider.setResponses([fauxAssistantMessage("已核对作品状态，作品未修改。".repeat(20))]);
}
let reviewerProfile: { provider: string; model: string } | undefined;
if (process.argv.includes("--reviewer-recovery-test")) {
	const reviewer = fauxProvider({ provider: "independent-reviewer-test" });
	models.setProvider(reviewer.provider);
	reviewerProfile = { provider: reviewer.provider.id, model: reviewer.getModel().id };
	reviewer.setResponses([
		fauxAssistantMessage(fauxToolCall("read", { path: "world/characters/黄盖.md" })),
		{ ...fauxAssistantMessage(""), stopReason: "error", errorMessage: "测试：独立审稿模型暂时不可用" },
		(context) => {
			if (!context.messages.some((message) => message.role === "toolResult" && message.toolName === "read"))
				throw new Error("审稿恢复丢失已读取的进度");
			return fauxAssistantMessage(
				fauxToolCall("submit_review", {
					verdict: "pass",
					summary: "设计连续，恢复后的审稿完成。",
					findings: [],
					uncovered: [],
					uncertainties: [],
				}),
			);
		},
	]);
	provider.setResponses([
		fauxAssistantMessage(fauxToolCall("review", { layer: "design" })),
		fauxAssistantMessage("独立审稿模型暂时失败，已读进度仍在。恢复服务后说继续即可。"),
		(context) => {
			const taskId = /taskId: \\"(task_[0-9a-f-]+)\\"/u.exec(JSON.stringify(context.messages))?.[1];
			if (!taskId) throw new Error("失败结果没有给出续做任务编号");
			return fauxAssistantMessage(fauxToolCall("resume_task", { taskId }));
		},
		fauxAssistantMessage(fauxToolCall("commit", { summary: "提交恢复后的独立审稿" })),
		fauxAssistantMessage("已沿用原审稿进度完成并提交。"),
	]);
}
models.setProvider(provider.provider);
const profile = { provider: provider.provider.id, model: provider.getModel().id };
if (modelTest) {
	provider.setResponses([
		async (_context, options, _state, model) => {
			if (model.id !== "second" || (options as Record<string, unknown>).reasoningEffort !== "high")
				throw new Error("对话模型或思考参数未生效");
			return fauxAssistantMessage("模型 B 已按高思考深度完成讨论。");
		},
		async (_context, options, _state, model) => {
			if (model.id !== "first" || (options as Record<string, unknown>).reasoningEffort !== "low")
				throw new Error("新对话没有恢复全局默认");
			return fauxAssistantMessage("新对话使用模型 A 和低思考深度。");
		},
	]);
	const settings = new LocalModelSettings({
		models,
		...(credentials ? { credentials } : {}),
		...(process.env.SUIMING_CONFIG_PATH ? { configPath: process.env.SUIMING_CONFIG_PATH } : {}),
	});
	const sessions: string[] = [];
	const startLogin = settings.startLogin.bind(settings);
	settings.startLogin = (input) => {
		const result = startLogin(input);
		sessions.push(result.sessionId);
		return result;
	};
	Object.assign(globalThis, { modelSettingsTest: { settings, sessions } });
	await settings.save({ profile: "main", ...profile, thinking: "low" });
	await settings.save({ profile: "reviewer", ...profile });
	startDesktop({ settings, models: async () => new ModelGateway(models, (await loadModelRoutingConfig()).config) });
} else if (process.argv.includes("--oauth-recovery-test")) {
	const endpoint = process.env.SUIMING_TEST_OAUTH_ENDPOINT;
	const auth = process.env.SUIMING_AUTH_PATH;
	if (!endpoint || !auth) throw new Error("Missing isolated OAuth configuration");
	const fixture = oauthFixture(auth, endpoint);
	const settings = new LocalModelSettings({ models: fixture.models, credentials: fixture.credentials });
	await settings.save({ profile: "main", provider: "isolated-oauth", model: "story" });
	startDesktop({ settings, models: async () => fixture.gateway });
} else if (process.argv.includes("--unconfigured-model-test")) startDesktop();
else
	startDesktop({
		models: async () =>
			new ModelGateway(models, { profiles: { main: profile, reviewer: reviewerProfile ?? profile } }),
	});
