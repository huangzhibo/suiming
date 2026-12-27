import { type DesktopBridge, EventType } from "@suiming/sdk";

declare const window: {
	suiming?: DesktopBridge;
	innerWidth: number;
	requestAnimationFrame(callback: () => void): number;
};
declare const document: { documentElement: { scrollWidth: number } };

import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { LocalProjectService, materializeOpenStoryDirectorySnapshot } from "@suiming/runtime";
import type { ElectronApplication, Page } from "playwright";
import { assertAgUiConformance } from "../../../packages/runtime/test/harness-fixtures.js";
import { sampleWorkFiles } from "../../../packages/runtime/test/sample-work.js";
import { collectPageErrors, launchDesktop, openGate } from "./launch.js";

/** 「打开作品」走系统对话框；E2E 在主进程里把对话框换成直接返回给定目录，其余路径与真实点击相同。 */
async function chooseDirectory(app: ElectronApplication, page: Page, path: string) {
	await app.evaluate(({ dialog }, selected) => {
		dialog.showOpenDialog = (async () => ({
			canceled: false,
			filePaths: [selected],
		})) as typeof dialog.showOpenDialog;
	}, path);
	return page.evaluate(() => window.suiming?.chooseProject(false));
}

test("Electron typed IPC：编辑 CAS、版本比较、窗口重载只 attach、作者回应、正文与独立审稿贯通", {
	timeout: 90000,
}, async () => {
	const directory = await mkdtemp(join(tmpdir(), "suiming-desktop-"));
	const root = join(directory, "长夜来信");
	await mkdir(root);
	await materializeOpenStoryDirectorySnapshot(root, sampleWorkFiles());
	const project = await LocalProjectService.init({ checkoutPath: root, projectId: "desktop-story" });
	project.close();
	const app = await launchDesktop({ directory, project: root, flags: ["--hold-first-reply"], timeout: 20000 });
	const page = await app.firstWindow();
	// Electron 的 will-prevent-unload 负责原生确认；禁止 Playwright 再处理同一个 Chromium 通知。
	page.on("dialog", () => undefined);
	const errors = collectPageErrors(page);
	try {
		await page.getByRole("button", { name: "发送", exact: true }).waitFor();
		await page.locator("[data-navigation-icons]").getByRole("button", { name: "材料", exact: true }).click();
		await page.getByRole("button", { name: /计谋的代价/ }).click();
		await page.getByRole("button", { name: "切换到编辑视图", exact: true }).click();
		await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.focus());
		await page.locator(".cm-editor .cm-content").first().click();
		await page.keyboard.press("Meta+A");
		await page.keyboard.insertText("主角的计谋必须当场付出不可逆的代价。");
		await page.locator('.tab-btn[data-active="true"] [aria-label="未保存"]').waitFor();
		await page.reload();
		await page.locator('.tab-btn[data-active="true"] [aria-label="未保存"]').waitFor();
		assert.equal(app.process().exitCode, null);
		assert.ok(!(await readFile(join(root, "intent/计谋的代价.md"), "utf8")).includes("不可逆"));
		await page.getByRole("button", { name: "保存 ⌘S", exact: true }).click();
		await page.getByText("已保存", { exact: true }).waitFor();
		assert.ok((await readFile(join(root, "intent/计谋的代价.md"), "utf8")).includes("不可逆"));
		await page.getByRole("button", { name: "切换到阅读视图", exact: true }).click();
		await page.getByRole("button", { name: "更多", exact: true }).click();
		await page.getByRole("menuitem", { name: "查看版本差异", exact: true }).click();
		await page.locator(".cm-mergeView").waitFor();
		// 底栏的「N 个文件未提交」就是看这份改动的入口；Agent 面板原来另有一条常驻的「候选」横幅，与底栏、本轮对账说同一件事。
		await page.getByRole("button", { name: "1 个文件未提交", exact: true }).click();
		await page
			.getByRole("button", { name: "选择作品版本", exact: true })
			.filter({ hasText: "未提交的修改" })
			.waitFor();
		await page.getByRole("button", { name: "关闭标签", exact: true }).click();
		await page.locator(".cm-mergeView").waitFor();
		await page.getByRole("button", { name: "提交版本", exact: true }).click();
		await page.getByText("已提交一个新版本", { exact: true }).waitFor();
		await page.getByRole("button", { name: "关闭标签", exact: true }).click();
		await page.getByRole("textbox", { name: "输入消息" }).fill("确认作者想要真打还是做做样子");
		await page.getByRole("textbox", { name: "输入消息" }).press("Meta+Enter");
		await page.locator(".run-status").getByText("正在处理", { exact: true }).waitFor();
		await page.reload();
		// 重载只 attach、不重跑：回复还压在闸门后面，新页面看到的仍是这一轮在处理；放行后回复经 attach 送到。
		await page.locator(".run-status").getByText("正在处理", { exact: true }).waitFor();
		await openGate(app, "first-reply");
		await page.locator(".message.assistant").filter({ hasText: "黄盖要当众挨这顿打，还是另想办法？" }).waitFor();
		const state = await page.evaluate(() => window.suiming?.invoke("session.list", {}));
		assert.equal(state?.sessions.length, 1);
		await page.getByRole("textbox", { name: "输入消息" }).fill("诈降");
		await page.getByRole("button", { name: "发送", exact: true }).click();
		await page.locator(".run-status").getByText("等你继续", { exact: true }).waitFor();
		// turn 结束对账：只问不改的第一轮不显示；这一轮写了正文、留了审稿、提交了两次，意图没动。
		const turnSummary = page.locator("[data-turn-summary]");
		await turnSummary.waitFor();
		assert.equal(await turnSummary.count(), 1);
		assert.equal(
			await turnSummary.innerText(),
			"本轮：作者 1 条 · 意图未改动 · 正文改了 1 个文件 · 审稿改了 1 个文件 · 提交了 2 个版本",
		);
		await page.locator(".message.user").filter({ hasText: "诈降" }).first().waitFor();
		await page.locator(".transcript .activity").first().waitFor();
		// 活动的 target 指向真实作品路径时可直接点开。子任务那一行与连着的同类动作都收着，逐个展开再找。
		for (const group of await page.locator(".activities").all()) await group.locator("summary").first().click();
		for (const run of await page.locator(".activity-run").all()) await run.locator("summary").first().click();
		// 显示作品标题，不是路径：作者认不出 text/beat-0001.md 是哪一节。
		assert.match(
			await page.locator('.transcript [data-page="text/beat-0001.md"]').first().innerText(),
			/^[^/]+ · 正文$/u,
		);
		// 点开一个动作看完整的输入与输出：事件里只有一句摘要，完整内容点开时从执行记录读；提交的 JSON 结果按字段列。
		const committed = page.locator(".transcript .activity").filter({ hasText: "提交作品" }).first();
		await committed.locator("summary").first().click();
		await committed
			.locator(".action-detail")
			.filter({ hasText: /revisionLabel：r\d+/u })
			.waitFor();
		await page.locator('.transcript [data-page="text/beat-0001.md"]').first().click();
		// 复用当前标签打开，不新增页：后面按基线标签数断言。
		await page.locator(".tab-btn").filter({ hasText: "beat-0001" }).first().waitFor();
		// 审稿从左栏的 Review 组进入；被审版本的稿与当前稿并置在同一页。
		await page
			.getByRole("button", { name: /^审稿 / })
			.first()
			.click();
		await page.getByRole("heading", { name: "审稿报告 · 6 条问题" }).waitFor();
		// 搜索/文件入口也应进入同一份核对界面，源文件编辑仍可往返。
		const reviewPath = await page.evaluate(async () => {
			const bridge = window.suiming;
			if (!bridge) throw new Error("Missing bridge");
			return (await bridge.invoke("workspace.reviews", {}))[0]?.path;
		});
		assert.ok(reviewPath);
		await page.locator("[data-navigation-icons]").getByRole("button", { name: "搜索", exact: true }).click();
		await page.getByRole("textbox", { name: "搜索作品", exact: true }).fill(reviewPath);
		await page.locator(`.item-btn[data-page="${reviewPath}"]`).click();
		await page.getByRole("heading", { name: "审稿报告 · 6 条问题" }).waitFor();
		assert.equal(await page.locator("article dl").count(), 0);
		await page.getByRole("button", { name: "切换到编辑视图", exact: true }).click();
		await page.locator(".cm-content").filter({ hasText: "findings:" }).waitFor();
		await page.getByRole("button", { name: "切换到阅读视图", exact: true }).click();
		await page.getByRole("heading", { name: "审稿报告 · 6 条问题" }).waitFor();
		await page.locator("[data-navigation-icons]").getByRole("button", { name: "材料", exact: true }).click();
		const findings = page.getByRole("region", { name: "审稿结论与问题" });
		assert.equal(await page.locator("[data-review-summary]").getAttribute("open"), null);
		await page.getByRole("radio", { name: "当前稿", exact: true }).waitFor();

		const currentBox = await page.locator(".issue-current").boundingBox();
		const mainBox = await page.locator("main").boundingBox();
		assert.ok(
			currentBox &&
				mainBox &&
				currentBox.height > 200 &&
				currentBox.y + currentBox.height <= mainBox.y + mainBox.height,
		);
		// 问题列表只负责选择；证据、段号与操作跟随当前意见。
		await findings.getByRole("button", { name: /补充审读问题 5/ }).click();
		await findings.getByRole("button", { name: /取信动作略显概括/ }).click();
		await page.getByRole("radio", { name: "被审的稿", exact: true }).click();
		await page.locator(".evidence-text").filter({ hasText: "他没有喊" }).waitFor();
		await page.getByRole("radio", { name: "当前稿", exact: true }).click();
		// finding 的引文对回当前稿：标出第 2 段，当前稿里那一段带 data-mark。
		await page.getByText("第 2 段", { exact: true }).first().waitFor();
		await page.locator(".issue-current p[data-mark='true']").filter({ hasText: "他没有喊" }).waitFor();
		// 窄窗按单条意见核对，选择与稿件视图在重载后仍然保留。
		await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setSize(960, 640));
		await page.waitForFunction(() => window.innerWidth === 960);
		await page.evaluate(
			() => new Promise<void>((done) => window.requestAnimationFrame(() => window.requestAnimationFrame(done))),
		);
		const expandReviewSide = page.getByRole("button", { name: "展开右栏", exact: true });
		if (await expandReviewSide.isVisible()) await expandReviewSide.click();
		const chooser = page.getByRole("combobox", { name: "选择审稿意见", exact: true });
		await chooser.waitFor();
		await chooser.click();
		await page.getByRole("option", { name: /补充审读问题 5/ }).click();
		const selectedEvidence = await page.getByRole("region", { name: "当前审稿意见" }).boundingBox();
		const recheckAction = await page.getByRole("button", { name: "复核这条意见", exact: true }).boundingBox();
		const manuscript = await page.locator(".issue-current").boundingBox();
		assert.ok(selectedEvidence && recheckAction && manuscript);
		assert.ok(recheckAction.y >= selectedEvidence.y + selectedEvidence.height - 1);
		assert.ok(recheckAction.y + recheckAction.height <= manuscript.y);
		assert.ok(manuscript.height > 100);
		await page.getByRole("radio", { name: "被审的稿", exact: true }).click();
		await page.reload();
		await chooser.filter({ hasText: "补充审读问题 5" }).waitFor();
		await page.locator(".evidence-text").filter({ hasText: "他没有喊" }).waitFor();
		assert.equal(
			await page.getByRole("radio", { name: "被审的稿", exact: true }).getAttribute("aria-checked"),
			"true",
		);
		await chooser.click();
		await page.getByRole("option", { name: /取信动作略显概括/ }).click();
		await page.getByRole("radio", { name: "当前稿", exact: true }).click();
		await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setSize(1460, 940));
		await findings.getByRole("button", { name: /取信动作略显概括/ }).waitFor();

		await page
			.getByRole("button", { name: /在正文中打开/ })
			.first()
			.click();
		await page.locator(".cm-editor .cm-content").first().click();
		await page.keyboard.press("Meta+A");
		await page.keyboard.insertText("军杖落到第三十下，黄盖背上已经见了血。他抬头看了周瑜一眼，仍然一声没吭。");
		await writeFile(join(root, "text/beat-0001.md"), "外部作者修改：黄盖在军杖落下前停了一下。\n");
		await page.getByRole("button", { name: "外部修改冲突", exact: true }).waitFor();
		await page.getByRole("button", { name: "外部修改冲突", exact: true }).click();
		await page.getByRole("button", { name: "比较外部修改", exact: true }).click();
		await page.locator(".cm-mergeView").waitFor();
		await page.getByRole("button", { name: "外部修改冲突", exact: true }).click();
		await page.getByRole("button", { name: "以外部版本为合并基线", exact: true }).click();
		await page.getByRole("button", { name: "保存 ⌘S", exact: true }).click();
		await page.getByText("已保存", { exact: true }).waitFor();
		await page.getByRole("button", { name: "提交版本", exact: true }).click();
		await page.getByText("已提交一个新版本", { exact: true }).waitFor();
		await page.getByRole("button", { name: "关闭标签", exact: true }).click();
		await page
			.getByRole("button", { name: /^审稿 / })
			.first()
			.click();
		await page.getByText("稿子已改，需重新核对", { exact: true }).waitFor();
		await page.getByRole("radio", { name: "被审的稿", exact: true }).click();
		await page.locator(".evidence-text").filter({ hasText: "他没有喊" }).waitFor();
		await page.getByRole("radio", { name: "当前稿", exact: true }).click();
		// 专注阅读 = 收起两侧面板；重新展开后回到原对象。
		await page
			.getByRole("button", { name: /在正文中打开/ })
			.first()
			.click();
		await page.getByRole("button", { name: "切换到阅读视图", exact: true }).click();
		await page.getByRole("button", { name: "收起左栏", exact: true }).click();
		await page.getByRole("button", { name: "收起右栏", exact: true }).click();
		await page.getByRole("button", { name: "展开左栏", exact: true }).click();
		await page.getByRole("button", { name: "展开右栏", exact: true }).click();
		await page.getByRole("button", { name: "发送", exact: true }).waitFor();
		await page.getByRole("button", { name: "打开故事轴", exact: true }).click();
		await page.locator("svg[aria-label='故事轴']").waitFor();
		const axis = page.getByRole("img", { name: "故事轴", exact: true });
		const axisAligned = async () => {
			const svg = await axis.elementHandle();
			assert.ok(svg);
			await page.waitForFunction((svg) => {
				const viewport = svg.parentElement?.parentElement;
				const background = svg.querySelector("rect[data-axis-band]");
				if (!viewport || !background) return false;
				const right = viewport.getBoundingClientRect().left + viewport.clientWidth;
				return (
					Math.abs(svg.getBoundingClientRect().right - right) < 1 &&
					Math.abs(background.getBoundingClientRect().right - right) < 1 &&
					viewport.scrollWidth === viewport.clientWidth
				);
			}, svg);
		};
		await axisAligned();
		await page.getByRole("button", { name: "缩小", exact: true }).click();
		await axisAligned();
		await page.getByRole("button", { name: "适应窗口", exact: true }).click();
		await axisAligned();
		// 点 Beat 列只改变选择；双击打开它的页面。
		await page.locator("[data-beat='beat-0002']").click();
		await page.getByRole("button", { name: "查看此处状态", exact: true }).waitFor();
		// 人物泳道来自 refs.character。样例唯一的 refs.beat 是 beat-0002 连紧挨着的 beat-0001：
		// 相邻由列的先后表达，不画因果弧，泳道也就不出现。
		await page.getByRole("button", { name: "黄盖", exact: true }).first().waitFor();
		assert.equal(await page.locator("path[data-arc]").count(), 0);
		// 刷选：在列头从 beat-0001 拖到 beat-0002 → 区间标出并能引用给 Agent；finding 密度开关给有 finding 的列上底色。
		const a = await page.locator("[data-beat='beat-0001']").boundingBox();
		const b = await page.locator("[data-beat='beat-0002']").boundingBox();
		assert.ok(a && b);
		await page.mouse.move(a.x + a.width / 2, a.y + 10);
		await page.mouse.down();
		await page.mouse.move(b.x + b.width / 2, b.y + 10, { steps: 4 });
		await page.mouse.up();
		await page.getByText(/已选 .* 2 个情节/).waitFor();
		// 此时唯一的审稿已 stale，密度不计 stale 报告，所以只断言开关本身；映射逻辑由单元测试覆盖。
		await page.getByRole("button", { name: "审稿意见密度", exact: true }).click();
		assert.equal(
			await page.getByRole("button", { name: "审稿意见密度", exact: true }).getAttribute("aria-pressed"),
			"true",
		);
		assert.equal(await page.locator("[data-findings]").count(), 0);
		await page.getByRole("button", { name: "引用给 Agent", exact: true }).click();
		await page.getByText(/故事轴区间 beat-0001 → beat-0002/).waitFor();
		await page.getByRole("button", { name: "清除", exact: true }).click();
		// 点轴上的卷名进入该卷，面包屑「故事轴」回到全书。
		await page.locator("[data-volume='vol-0001']").click();
		await axisAligned();
		// 进入卷后面包屑多出可点的「故事轴」（标签页那个也叫故事轴，所以是第二个）；点它回到全书后消失。
		const backToBook = page.getByRole("button", { name: "故事轴", exact: true }).nth(1);
		await backToBook.waitFor();
		await backToBook.click();
		await backToBook.waitFor({ state: "hidden" });
		// 标题列宽度可拖：把手向右拖 60px。
		const handle = page.getByRole("slider", { name: "标题列宽度" });
		const before = Number(await handle.getAttribute("aria-valuenow"));
		const box = await handle.boundingBox();
		assert.ok(box);
		await page.mouse.move(box.x + box.width / 2, box.y + 200);
		await page.mouse.down();
		await page.mouse.move(box.x + box.width / 2 + 60, box.y + 200, { steps: 4 });
		await page.mouse.up();
		assert.equal(Number(await handle.getAttribute("aria-valuenow")), before + 60);
		await axisAligned();
		await page.locator("[data-beat='beat-0001']").dblclick();
		await page.getByRole("heading", { name: "beat-0001", exact: true }).waitFor();
		// 情节页保留节点连线的关系图；期待页按阶段展示所有锚点。
		await page.getByRole("radio", { name: "设计", exact: true }).click();
		await page.locator("[data-neighborhood]").getByText("黄盖", { exact: true }).waitFor();
		await page.locator("[data-neighborhood] g[role='button']").filter({ hasText: "诈降" }).click();
		await page.getByRole("heading", { name: "诈降", exact: true }).waitFor();
		await page.locator("[data-contract-track]").waitFor();
		// 支持的最小窗口必须真正容纳操作控件，仅断言 body 无横向滚动会漏掉 overflow-hidden 裁切。
		await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setSize(960, 640));
		await page.getByRole("button", { name: "展开左栏", exact: true }).waitFor();
		await page.getByRole("button", { name: "后退", exact: true }).click();
		await page.getByRole("radio", { name: "设计", exact: true }).waitFor();
		const narrowMain = await page.locator("main").boundingBox();
		assert.ok(narrowMain && narrowMain.width >= 600);
		for (const control of [
			page.getByRole("button", { name: "切换到编辑视图", exact: true }),
			page.getByRole("button", { name: "更多", exact: true }),
			page.getByRole("status", { name: "作品与当前对象状态" }),
		]) {
			const bounds = await control.boundingBox();
			assert.ok(bounds && bounds.x >= narrowMain.x && bounds.x + bounds.width <= narrowMain.x + narrowMain.width);
		}
		await page.getByRole("button", { name: "切换到编辑视图", exact: true }).click();
		await page.locator(".cm-editor .cm-content").first().click();
		await page.keyboard.press("Meta+End");
		await page.keyboard.insertText("临时编辑");
		await page.getByRole("button", { name: "后退", exact: true }).click();
		assert.equal(await page.locator(".tab-btn").count(), 2, "后退保留未保存的原 tab");
		await page.locator(".tab-btn").first().locator("button").first().click();
		await page
			.getByRole("toolbar", { name: "文档工具", exact: true })
			.getByRole("button", { name: "更多", exact: true })
			.click();
		await page.getByRole("menuitem", { name: "放弃未保存修改…", exact: true }).click();
		await page.getByRole("dialog").getByRole("button", { name: "放弃修改", exact: true }).click();
		await page.getByRole("button", { name: "展开左栏", exact: true }).click();
		await page.getByRole("button", { name: "收起左栏", exact: true }).waitFor();
		await page.getByRole("button", { name: "展开右栏", exact: true }).waitFor();
		await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setSize(1460, 940));
		await page.getByRole("button", { name: "收起左栏", exact: true }).waitFor();
		await page.getByRole("button", { name: "收起右栏", exact: true }).waitFor();

		await page.getByRole("button", { name: "打开故事轴", exact: true }).click();
		await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setSize(1000, 740));
		assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth), false);

		const reopened = await LocalProjectService.open(root);
		try {
			const state = reopened.loadExecutionEntities();
			assert.equal(state.sessions.length, 1, "追问接着同一个 session");
			assert.equal(state.sessions[0]?.turn, 2);
			assert.equal(state.tasks.filter((task) => task.kind === "reviewer").length, 1);
			assert.equal(state.sessions[0]?.status, "idle");
		} finally {
			reopened.close();
		}
		assert.deepEqual(errors, []);
	} catch (error) {
		await page.screenshot({ path: "/tmp/suiming-desktop-failure.png" });
		console.error("renderer errors", errors, await page.locator("body").innerText());
		throw error;
	} finally {
		// 失败时编辑可能未保存；把原生确认框桩成「放弃」，否则 app.close 会挂在弹窗上等人点。
		await app
			.evaluate(({ dialog }) => {
				dialog.showMessageBoxSync = () => 1;
			})
			.catch(() => undefined);
		await app.close();
		await rm(directory, { recursive: true, force: true });
	}
});

test("主进程 SIGKILL 后重开：没收到回复的请求作废，再发一句就接着同一份消息列表，作废的那次记为未确认调用", {
	timeout: 90000,
}, async () => {
	const directory = await mkdtemp(join(tmpdir(), "suiming-desktop-recovery-"));
	const root = join(directory, "work");
	await mkdir(root);
	await materializeOpenStoryDirectorySnapshot(root, sampleWorkFiles());
	const initialized = await LocalProjectService.init({ checkoutPath: root, projectId: "desktop-recovery" });
	initialized.close();
	let app = await launchDesktop({ directory, project: root, flags: ["--recovery-test"] });
	try {
		const stdout = app.process().stdout;
		assert.ok(stdout);
		const requestStarted = new Promise<void>((resolve) => {
			let output = "";
			const onData = (chunk: Buffer) => {
				output = (output + chunk.toString()).slice(-1024);
				if (!output.includes("SUIMING_TEST_MODEL_REQUEST_STARTED")) return;
				stdout.off("data", onData);
				resolve();
			};
			stdout.on("data", onData);
		});
		let page = await app.firstWindow();
		const errors = collectPageErrors(page);
		await page.getByRole("textbox", { name: "输入消息" }).fill("分析现有设计是否清楚");
		await page.getByRole("button", { name: "发送", exact: true }).click();
		// 调用计数会先于请求发送更新；等 faux provider 真正接到请求后再注入进程故障。
		await requestStarted;
		// 真模型故障复现：进程退出前已经发布一段正文，没有 TEXT_MESSAGE_END。
		// faux 在途请求保持不结束，直接向同一持久事件日志注入等价的流式前缀。
		const active = await page.evaluate(() => window.suiming?.invoke("session.list", {}));
		const sessionId = active?.sessions[0]?.id;
		assert.ok(sessionId);
		const streaming = await LocalProjectService.open(root);
		try {
			// 旧实现只读打开活跃作品也落空回执；同版本随后真的崩溃时不能被它去重。
			const execution = streaming.createExecutionState();
			const version = execution.session(sessionId).version;
			execution.recoverUnfinished(`process-restart:${sessionId}@${version}`, { holderAlive: () => true });
			const last = streaming.readSessionEvents(sessionId).at(-1)?.sequence ?? 0;
			streaming.appendSessionEvents([
				{
					sessionId,
					id: "partial:start",
					sequence: last + 1,
					at: new Date().toISOString(),
					event: { type: EventType.TEXT_MESSAGE_START, messageId: "partial", role: "assistant" },
				},
				{
					sessionId,
					id: "partial:text:0",
					sequence: last + 2,
					at: new Date().toISOString(),
					event: { type: EventType.TEXT_MESSAGE_CONTENT, messageId: "partial", delta: "分析还没说完" },
				},
			]);
		} finally {
			streaming.close();
		}
		const child = app.process();
		const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
		child.kill("SIGKILL");
		await exited;
		app = await launchDesktop({ directory, project: root, flags: ["--recovery-test", "--recovery-second"] });
		page = await app.firstWindow();
		const reopenedErrors = collectPageErrors(page);
		// 重开时持有进程已死：session 回 idle 记 process_restart；再发一句，停在半途的请求作废、按当前消息重新请求。
		await page.getByText("上次没有正常结束", { exact: true }).waitFor({ timeout: 7000 });
		await page.getByRole("textbox", { name: "输入消息" }).fill("接着分析");
		await page.getByRole("button", { name: "发送", exact: true }).click();
		await page.locator(".message.assistant").filter({ hasText: "恢复后的分析已完成" }).waitFor();
		await page.reload();
		await page.locator(".message.assistant").filter({ hasText: "恢复后的分析已完成" }).waitFor();
		assert.equal(
			await page.getByText("对话连接暂时中断，正在重新连接；Agent 的进度不会丢。", { exact: true }).count(),
			0,
		);
		await page.locator(".run-status").getByText("等你继续", { exact: true }).waitFor();
		const after = await page.evaluate(() => window.suiming?.invoke("session.list", {}));
		assert.equal(after?.sessions.length, 1);
		// usage 原样透传存储形状：未确认数是 calls - confirmedCalls，由界面派生，命令目录不存第二份。
		const usage = after?.sessions[0]?.usage;
		assert.ok(usage);
		assert.equal(usage.calls - (usage.confirmedCalls ?? usage.calls), 1, "被杀时在途的那次可能已计费，照记");
		const opened = await LocalProjectService.open(root);
		try {
			const state = opened.loadExecutionEntities();
			assert.equal(state.sessions.length, 1);
			assert.equal(state.sessions[0]?.status, "idle");
			assert.ok((state.sessions[0]?.usage?.calls ?? 0) >= 2);
			assert.equal((await opened.history()).length, 1);
			await assertAgUiConformance(opened);
		} finally {
			opened.close();
		}
		assert.deepEqual([...errors, ...reopenedErrors], []);
	} catch (error) {
		const page = await app.firstWindow();
		console.error("recovery UI", await page.locator("body").innerText());
		console.error("recovery state", await page.evaluate(() => window.suiming?.invoke("session.list", {})));
		const diagnostic = await LocalProjectService.open(root);
		try {
			const id = diagnostic.loadExecutionEntities().sessions[0]?.id;
			console.error("recovery events", id && diagnostic.readSessionEvents(id).slice(-8));
		} finally {
			diagnostic.close();
		}
		throw error;
	} finally {
		await app.close().catch(() => undefined);
		await rm(directory, { recursive: true, force: true });
	}
});

test("打开没有 .suiming 的 Open Story Directory：主进程就地初始化，作品文件成为第一个版本", {
	timeout: 60000,
}, async () => {
	const directory = await mkdtemp(join(tmpdir(), "suiming-desktop-plain-"));
	const root = join(directory, "plain");
	await mkdir(root);
	await materializeOpenStoryDirectorySnapshot(root, sampleWorkFiles());
	const app = await launchDesktop({ directory, project: root, timeout: 20000 });
	try {
		const page = await app.firstWindow();
		const errors = collectPageErrors(page);
		await page.getByRole("button", { name: "发送", exact: true }).waitFor();
		const state = await page.evaluate(() => window.suiming?.invoke("workspace.show", {}));
		assert.equal(state?.revisions.length, 1);
		assert.equal(state?.dirty, false);
		assert.ok(state?.files.some((file) => file.path === "outline/story/vol-0001/beat-0001.md"));
		assert.ok(state?.storyText.every((item) => item.state === "missing"));
		const recent = await page.evaluate(() => window.suiming?.recentProjects());
		assert.equal(recent?.length, 1);
		assert.equal(recent?.[0]?.name, "plain");
		// 误选一个既非空又没有作品文件的目录：拒绝，不写入任何东西。
		const foreign = join(directory, "not-a-story");
		await mkdir(foreign);
		await writeFile(join(foreign, "notes.txt"), "随手记\n");
		// 不在最近列表里的目录不能经 openProject 直接打开（空目录会被就地建成作品）。
		await assert.rejects(
			page.evaluate((path) => window.suiming?.openProject(path), foreign),
			/最近列表/,
		);
		// 提示要写出是哪个目录：2026-10-18 作者误选了一个盲读包目录，提示没说是哪个，不知道选错了哪一个。
		const foreignPath = await realpath(foreign);
		await assert.rejects(
			chooseDirectory(app, page, foreign),
			(error: Error) => error.message.includes("没有作品文件") && error.message.includes(foreignPath),
		);
		await assert.rejects(readFile(join(foreign, "outline/story/index.yaml")), { code: "ENOENT" });
		// 旧仓格式的作品：不做迁移，错误说清是哪份文件、哪一项；scaffold 补的 index.yaml 与 .suiming 都收回。
		const legacy = join(directory, "legacy");
		await mkdir(join(legacy, "source/source_old"), { recursive: true });
		await writeFile(join(legacy, "intent/book.md"), "旧仓作品。\n").catch(async () => {
			await mkdir(join(legacy, "intent"), { recursive: true });
			await writeFile(join(legacy, "intent/book.md"), "旧仓作品。\n");
		});
		await writeFile(join(legacy, "source/source_old/source.yaml"), "schema_version: 3\nsource_id: old\ninput: {}\n");
		await writeFile(join(legacy, "source/source_old/original.bin"), "旧材料\n");
		await writeFile(join(legacy, "source/source_old/material.txt"), "旧材料\n");
		await assert.rejects(chooseDirectory(app, page, legacy), (error: Error) => {
			assert.match(error.message, /不是当前 Story Language 格式/);
			assert.match(error.message, /source\/source_old\/source\.yaml/);
			assert.doesNotMatch(error.message, /Error invoking remote method/);
			return true;
		});
		await assert.rejects(readFile(join(legacy, "outline/story/index.yaml")), { code: "ENOENT" });
		await assert.rejects(readFile(join(legacy, ".suiming")), { code: "ENOENT" });
		// 只有 intent 的目录：scaffold 补齐缺失的 index.yaml 后照常打开。
		const partial = join(directory, "partial");
		await mkdir(join(partial, "intent"), { recursive: true });
		await writeFile(join(partial, "intent/只有意图.md"), "# 只有意图\n\n先立意图，**再写大纲**。\n");
		assert.equal(await chooseDirectory(app, page, partial), true);
		await page.getByText("只有意图", { exact: true }).first().waitFor();
		// 图例与操作说明只在帮助模态框里常驻。
		await page.getByRole("button", { name: "帮助", exact: true }).click();
		await page.getByRole("dialog").getByRole("heading", { name: "图例与操作" }).waitFor();
		await page.keyboard.press("Escape");
		await page.getByRole("dialog").waitFor({ state: "hidden" });
		// 设计文档按 Markdown 渲染：加粗成为 <strong>，标题不再原样露出 #。
		await page.locator(".design-body strong").filter({ hasText: "再写大纲" }).waitFor();
		assert.equal((await page.locator(".design-body").innerText()).includes("# 只有意图"), false);
		assert.deepEqual(errors, []);
	} finally {
		await app.close();
		await rm(directory, { recursive: true, force: true });
	}
});
