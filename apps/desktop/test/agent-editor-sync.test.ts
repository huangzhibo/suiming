import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { LocalProjectService, materializeOpenStoryDirectorySnapshot } from "@suiming/runtime";
import { sampleWorkFiles } from "../../../packages/runtime/test/sample-work.js";
import { collectPageErrors, eventually, launchDesktop, openGate } from "./launch.js";

type CallbackFixture = typeof globalThis & {
	workspaceTestCallbacks: { command: string; before?: boolean; release?: () => void };
};

async function fixture() {
	const directory = await mkdtemp(join(tmpdir(), "suiming-save-send-"));
	const root = join(directory, "work");
	await mkdir(root);
	await materializeOpenStoryDirectorySnapshot(root, sampleWorkFiles());
	for (const name of ["甲", "乙", "丙"]) await writeFile(join(root, `${name}.md`), `${name}的原文`);
	(await LocalProjectService.init({ checkoutPath: root })).close();
	const app = await launchDesktop({
		directory,
		project: root,
		flags: ["--workspace-callback-test", "--editor-conflict-test"],
	});
	const page = await app.firstWindow();
	page.setDefaultTimeout(10000);
	const errors = collectPageErrors(page);
	app.on("window", (next) => next.on("pageerror", (error) => errors.push(error.message)));
	await page.getByRole("heading", { name: "beat-0001", exact: true }).waitFor();
	const input = page.getByRole("textbox", { name: "输入消息", exact: true });
	const editor = page.getByLabel("编辑文件内容", { exact: true });
	const tabs = new Map<string, string>();
	for (const name of ["甲", "乙", "丙"]) {
		await page.keyboard.press("Meta+t");
		await page.getByRole("textbox", { name: "搜索对象或文件", exact: true }).fill(`${name}.md`);
		await page.keyboard.press("Enter");
		await page.getByRole("button", { name: "切换到编辑视图", exact: true }).click();
		await editor.fill(`${name}的草稿`);
		tabs.set(name, (await page.locator('.tab-btn[data-active="true"]').getAttribute("data-tab-id")) ?? "");
	}
	const activate = (name: string) => page.locator(`[data-tab-id="${tabs.get(name)}"]`).click();
	const hold = (command: string, before = false) =>
		app.evaluate(
			(_, value) => {
				Object.assign((globalThis as CallbackFixture).workspaceTestCallbacks, value);
			},
			{ command, before },
		);
	const held = () =>
		eventually(
			() => app.evaluate(() => !!(globalThis as CallbackFixture).workspaceTestCallbacks.release),
			"回执已被截住",
		);
	const release = () => app.evaluate(() => (globalThis as CallbackFixture).workspaceTestCallbacks.release?.());
	const disk = (name: string) => readFile(join(root, `${name}.md`), "utf8");
	const close = async () => {
		await app.close();
		await rm(directory, { recursive: true, force: true });
	};
	return { app, page, root, input, editor, errors, activate, hold, held, release, disk, close };
}

async function gateReached(app: Awaited<ReturnType<typeof fixture>>["app"], name: string) {
	await eventually(
		() =>
			app.evaluate(
				(_, name) =>
					(globalThis as typeof globalThis & { testGateReached(name: string): boolean }).testGateReached(name),
				name,
			),
		name,
	);
}

test("自动保存第二文件失败：Agent 自己读取并合并；两次继续编辑都受版本保护", { timeout: 90000 }, async () => {
	const f = await fixture();
	const { app, page, input, editor } = f;
	try {
		await input.fill("保留作者与外部两边的修改，合并甲乙");
		await page.getByRole("button", { name: "发送", exact: true }).click();
		await gateReached(app, "editor-second");
		assert.equal(await f.disk("甲"), "甲的草稿");
		await writeFile(join(f.root, "乙.md"), "乙的外部改动");
		await openGate(app, "editor-second");
		await gateReached(app, "editor-merge");
		await f.activate("乙");
		await editor.fill("乙的草稿，继续输入");
		await openGate(app, "editor-merge");
		await gateReached(app, "editor-merge-again");
		assert.equal(await f.disk("乙"), "乙的外部改动", "旧合并结果没有覆盖两边");
		await f.hold("workspace.file.save");
		await openGate(app, "editor-merge-again");
		await f.held();
		await editor.fill("乙的草稿，继续输入，又写了一句");
		await f.release();
		await page.getByText("已合并作者草稿和外部内容，尚未提交版本。", { exact: true }).waitFor();
		assert.equal(await f.disk("乙"), "乙的外部改动，乙的草稿，继续输入");
		assert.equal(await editor.innerText(), "乙的草稿，继续输入，又写了一句");
		assert.equal(await f.disk("丙"), "丙的原文");
		await page.reload();
		await editor.waitFor();
		assert.equal(await editor.innerText(), "乙的草稿，继续输入，又写了一句");
		await page.keyboard.press("Meta+s");
		await page.getByRole("dialog").filter({ hasText: "外部" }).waitFor();
		assert.equal(
			await f.disk("乙"),
			"乙的外部改动，乙的草稿，继续输入",
			"迟到合并回执没有把新草稿错误设为可覆盖磁盘",
		);
		assert.deepEqual(f.errors, []);
	} finally {
		await f.close();
	}
});
