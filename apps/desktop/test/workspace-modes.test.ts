import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { LocalProjectService, materializeOpenStoryDirectorySnapshot } from "@suiming/runtime";
import { sampleWorkFiles } from "../../../packages/runtime/test/sample-work.js";
import type { WorkspaceLayout } from "../../workbench/src/workspace-layout.js";
import { collectPageErrors, launchDesktop } from "./launch.js";

test("统一文档：文件树准确切换设计与正文，草稿分别保存，旧文件标签恢复且错误格式可修复", {
	timeout: 90000,
}, async () => {
	const directory = await mkdtemp(join(tmpdir(), "suiming-document-"));
	const root = join(directory, "work");
	await mkdir(root);
	await materializeOpenStoryDirectorySnapshot(root, sampleWorkFiles());
	(await LocalProjectService.init({ checkoutPath: root })).close();
	const design = "outline/story/vol-0001/beat-0001.md";
	const prose = "text/beat-0001.md";
	const originalDesign = await readFile(join(root, design), "utf8");
	await mkdir(join(root, "text"), { recursive: true });
	await writeFile(join(root, prose), "原来的正文。");
	const app = await launchDesktop({ directory, project: root });
	const page = await app.firstWindow();
	page.setDefaultTimeout(10000);
	const errors = collectPageErrors(page);
	try {
		await page.getByRole("heading", { name: "beat-0001", exact: true }).waitFor();
		await page.getByRole("radio", { name: "正文", checked: true, exact: true }).waitFor();
		await page.getByText("原来的正文。", { exact: true }).waitFor();
		await page.getByRole("radio", { name: "设计", exact: true }).click();
		await page.getByRole("button", { name: "更多", exact: true }).click();
		await page.getByRole("menuitem", { name: "在文件树中定位", exact: true }).click();
		await page.locator('[data-file-path="outline/story/index.yaml"]').click();
		await page.getByRole("navigation", { name: "文件路径" }).waitFor();
		await page.getByLabel("源文件内容", { exact: true }).filter({ hasText: "beat_ids:" }).waitFor();
		await page.locator(`[data-file-path="${design}"]`).click();
		await page.getByRole("radio", { name: "正文", exact: true }).click();
		await page.getByRole("button", { name: "更多", exact: true }).click();
		await page.getByRole("menuitem", { name: "在文件树中定位", exact: true }).click();
		const proseFile = page.locator(`[data-file-path="${prose}"]`);
		await proseFile.click();
		assert.equal(await page.locator(".tab-btn").count(), 1);
		await page.getByRole("button", { name: "切换到编辑视图", exact: true }).click();
		await page.locator(".cm-content").fill("未保存的正文草稿。");
		for (const name of ["outline", "story", "vol-0001"]) {
			const folder = page.getByRole("treeitem", { name, exact: true });
			if ((await folder.getAttribute("aria-expanded")) !== "true") await folder.click();
		}
		const designFile = page.locator(`[data-file-path="${design}"]`);
		await designFile.click();
		await page.getByRole("radio", { name: "设计", exact: true, checked: true }).waitFor();
		await page.locator(".cm-content").filter({ hasText: "黄盖当众顶撞" }).waitFor();
		const updatedDesign = `${originalDesign}\n设计补充。`;
		await page.locator(".cm-content").fill(updatedDesign);
		await page.getByRole("button", { name: "保存 ⌘S", exact: true }).click();
		await page.getByRole("button", { name: "保存 ⌘S", exact: true }).waitFor({ state: "hidden" });
		await page.getByText("已保存", { exact: true }).waitFor();
		assert.equal(await readFile(join(root, design), "utf8"), updatedDesign);
		assert.equal(await readFile(join(root, prose), "utf8"), "原来的正文。", "保存设计不能覆盖正文草稿");
		await proseFile.click();
		await page.getByRole("radio", { name: "正文", exact: true, checked: true }).waitFor();
		await page.locator(".cm-content").filter({ hasText: "未保存的正文草稿。" }).waitFor();
		assert.equal(await page.locator(".tab-btn").count(), 1);
		// 模拟已有用户保存的源文件标签，在启动时恢复同一份草稿。
		await page.addInitScript((prose) => {
			const key = Object.keys(localStorage).find((key) => key.startsWith("suiming.") && key.endsWith(".view"));
			if (!key) return;
			const layout = JSON.parse(localStorage.getItem(key) ?? "null") as WorkspaceLayout;
			const group = layout.groups.find((group) => group.id === layout.activeGroup);
			const tab = group?.tabs[group.active];
			if (tab) tab.location.page = `file:${prose}`;
			localStorage.setItem(key, JSON.stringify(layout));
		}, prose);
		await page.reload();
		await page.getByRole("navigation", { name: "作品位置" }).waitFor();
		await page.locator(".cm-content").filter({ hasText: "未保存的正文草稿。" }).waitFor();
		assert.equal(await page.locator(".tab-btn").count(), 1);
		await page.getByRole("button", { name: "保存 ⌘S", exact: true }).click();
		await page.getByRole("button", { name: "保存 ⌘S", exact: true }).waitFor({ state: "hidden" });
		await page.getByText("已保存", { exact: true }).waitFor();
		assert.equal(await readFile(join(root, prose), "utf8"), "未保存的正文草稿。");
		// 路径能识别但 frontmatter 损坏时，仍能看到诊断并进入同一编辑器修复。
		await writeFile(join(root, design), "---\ntitle: [未闭合\n---\n仍可修复。");
		await designFile.click();
		await page.getByRole("button", { name: "切换到阅读视图", exact: true }).click();
		await page.getByRole("button", { name: "文件格式有误", exact: true }).click();
		await page.getByRole("dialog", { name: "文件格式有误", exact: true }).waitFor();
		await page.keyboard.press("Escape");
		await page.getByRole("button", { name: "切换到编辑视图", exact: true }).click();
		await page.locator(".cm-content").filter({ hasText: "title: [未闭合" }).waitFor();
		await page.locator(".cm-content").fill(originalDesign);
		await page.getByRole("button", { name: "保存 ⌘S", exact: true }).click();
		await page.getByRole("button", { name: "保存 ⌘S", exact: true }).waitFor({ state: "hidden" });
		await page.getByText("已保存", { exact: true }).waitFor();
		assert.equal(await readFile(join(root, design), "utf8"), originalDesign);
		assert.deepEqual(errors, []);
	} finally {
		await app.close();
		await rm(directory, { recursive: true, force: true });
	}
});
