import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { LocalProjectService, materializeOpenStoryDirectorySnapshot } from "@suiming/runtime";
import type { DesktopBridge } from "@suiming/sdk";
import type { Locator } from "playwright";
import { sampleWorkFiles } from "../../../packages/runtime/test/sample-work.js";
import { collectPageErrors, eventually, launchDesktop } from "./launch.js";

declare const window: { suiming: DesktopBridge };
declare const innerWidth: number;
// 短 fixture 全部在视口内；innerText 会把 contenteditable 的空行重复算入，逐行读取真实文档文本。
const editorText = (editor: Locator) =>
	editor.locator(".cm-line").evaluateAll((lines) => lines.map((line) => line.textContent).join("\n"));
const focused = (locator: Locator) => locator.evaluate((element) => element === element.ownerDocument.activeElement);

async function fixture() {
	const directory = await mkdtemp(join(tmpdir(), "suiming-external-files-"));
	const root = join(directory, "work");
	await mkdir(root);
	await materializeOpenStoryDirectorySnapshot(root, sampleWorkFiles());
	await mkdir(join(root, "text"), { recursive: true });
	await writeFile(join(root, "text/beat-0001.md"), "黄盖望向江面。\n");
	(await LocalProjectService.init({ checkoutPath: root })).close();
	const app = await launchDesktop({ directory, project: root });
	const page = await app.firstWindow();
	page.setDefaultTimeout(5000);
	const errors = collectPageErrors(page);
	await page.getByRole("heading", { name: "beat-0001", exact: true }).waitFor();
	const editor = page.getByLabel("编辑文件内容", { exact: true });
	const snapshot = () => page.evaluate(() => window.suiming.invoke("workspace.show", {}));
	const initial = await snapshot();
	return {
		root,
		app,
		page,
		editor,
		errors,
		snapshot,
		initial,
		close: async () => {
			await app.close();
			await rm(directory, { recursive: true, force: true });
		},
	};
}

test("外部删除正在编辑的正文，切页和重载保留草稿，确认后恢复原路径", { timeout: 60000 }, async () => {
	const target = "text/beat-0001.md";
	const { root, page, editor, errors, snapshot, initial, close } = await fixture();
	try {
		await page.getByRole("radio", { name: "正文", exact: true }).click();
		await page.getByRole("button", { name: "切换到编辑视图", exact: true }).click();
		await eventually(() => focused(editor), "进入编辑聚焦");
		await page.keyboard.press("Meta+End");
		await page.keyboard.insertText("\n保留未保存的句子。");
		const draft = await editorText(editor);
		const tabId = await page.locator('.tab-btn[data-active="true"]').getAttribute("data-tab-id");
		const contentTop = (await page.locator(".cm-host").boundingBox())?.y;
		await rm(join(root, target));
		await page.getByRole("button", { name: "文件已移除", exact: true }).waitFor();
		assert.equal(await page.getByRole("dialog").count(), 0, "外部变化只标记状态，不弹层打断");
		assert.equal((await page.locator(".cm-host").boundingBox())?.y, contentTop, "文件状态不推移编辑内容");
		assert.equal(await editorText(editor), draft);
		assert.equal(await focused(editor), true, "外部变化不抢焦点");
		await page.keyboard.press("Meta+s");
		const recovery = page.getByRole("dialog", { name: "文件已移除", exact: true });
		await recovery.waitFor();
		assert.equal(await page.getByText("文件已被删除或移动", { exact: true }).count(), 0, "没有重复的横幅或卡片");
		const rect = await recovery.boundingBox();
		assert.ok(
			rect && rect.x >= 0 && rect.y >= 0 && rect.x + rect.width <= (await page.evaluate(() => innerWidth)),
			"处理入口在窗口内",
		);
		await page.keyboard.press("Escape");
		await eventually(() => focused(editor), "关闭恢复入口返回原编辑器");
		await assert.rejects(readFile(join(root, target)), { code: "ENOENT" });
		await page.keyboard.press("Meta+t");
		await page.getByRole("textbox", { name: "搜索对象或文件", exact: true }).waitFor();
		await page.locator(`[data-tab-id="${tabId}"]`).locator("button").first().click();
		await eventually(() => focused(editor), "切页返回恢复编辑焦点");
		await page.keyboard.insertText("继续。");
		assert.equal(await editorText(editor), `${draft}继续。`, "光标恢复到原位置");
		await page.keyboard.press("Meta+z");
		assert.equal(await editorText(editor), draft, "切页后撤销仍可用");
		await page.keyboard.press("Meta+e");
		await page.getByRole("button", { name: "切换到编辑视图", exact: true }).click();
		await eventually(() => focused(editor), "缺失文档从阅读仍可回到草稿编辑");
		assert.equal(await editorText(editor), draft);
		await page.reload();
		await page.getByRole("button", { name: "文件已移除", exact: true }).waitFor();
		await eventually(() => focused(editor), "重载后恢复草稿编辑焦点");
		assert.equal(await editorText(editor), draft);
		await page.keyboard.press("Meta+w");
		const dialog = page.getByRole("dialog", { name: "保留未保存的修改？" });
		await dialog.waitFor();
		await dialog.getByRole("button", { name: "保存并继续", exact: true }).click();
		await dialog.getByRole("alert").waitFor();
		await page.keyboard.press("Escape");
		await eventually(() => focused(editor), "保存失败取消关闭回到草稿");
		await page.getByRole("button", { name: "文件已移除", exact: true }).click();
		await page.getByRole("button", { name: "恢复到原路径", exact: true }).click();
		await eventually(
			async () =>
				(await readFile(join(root, target), "utf8").catch((error: NodeJS.ErrnoException) => {
					if (error.code === "ENOENT") return null;
					throw error;
				})) === draft,
			"明确恢复草稿落盘",
		);
		await eventually(() => focused(editor), "恢复完成仍能继续输入");
		const after = await snapshot();
		assert.equal(after.revisionId, initial.revisionId, "保存只改变候选，不自动提交 Canon");
		assert.equal(after.revisions.length, initial.revisions.length);
		assert.deepEqual(errors, []);
	} finally {
		await close();
	}
});
