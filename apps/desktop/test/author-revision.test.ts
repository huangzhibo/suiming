import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { LocalProjectService } from "@suiming/runtime";
import { collectPageErrors, eventually, launchDesktop } from "./launch.js";

test("原稿优先打开，试读位置按码点计算，版本比较只采用选中的文件", { timeout: 90000 }, async () => {
	const directory = await mkdtemp(join(tmpdir(), "suiming-author-pick-"));
	const root = join(directory, "work");
	await mkdir(root);
	const { service } = await LocalProjectService.initWithStarter({ checkoutPath: root });
	const revision = await service.adoptChange(
		{
			kind: "append",
			baseRevisionId: service.project().headRevisionId,
			chapters: [
				{ title: "渡口", text: "🔥顺风。\n\n他递过两文。" },
				{ title: "还乡", text: "她说，欠的两文呢？" },
			],
		},
		"start",
	);
	service.close();
	const first = join(root, "text/chapter-0001.md");
	await writeFile(first, "🔥顺风。\n\n他拿出两文。");
	await writeFile(join(root, "text/chapter-0002.md"), "欠的两文呢？");
	const app = await launchDesktop({ directory, project: root });
	const page = await app.firstWindow();
	page.setDefaultTimeout(10000);
	const errors = collectPageErrors(page);
	const button = (name: string) => page.getByRole("button", { name, exact: true });
	try {
		await page.getByRole("heading", { name: "渡口", exact: true }).first().waitFor();
		await page
			.locator("main p")
			.filter({ hasText: "🔥顺风。" })
			.first()
			.evaluate((element) => {
				const selection = element.ownerDocument.getSelection();
				const range = element.ownerDocument.createRange();
				range.selectNodeContents(element);
				selection?.removeAllRanges();
				selection?.addRange(range);
			});
		await button("试读到这里").click();
		const composer = page.getByRole("textbox", { name: "输入消息", exact: true });
		await eventually(async () => (await composer.inputValue()).includes("first_read"), "选段定位完成后填入初读要求");
		const request = await composer.inputValue();
		assert.match(request, /codePoints 4/u);
		assert.ok(request.includes(revision.revisionId));
		assert.doesNotMatch(request, /两文/u);
		await button("2 个文件未提交").click();
		await page.getByRole("checkbox", { name: "选中本文件" }).check();
		await button("采用选中（1）").click();
		await button("1 个文件未提交").waitFor();
		const reopened = await LocalProjectService.open(root);
		try {
			assert.deepEqual(
				(await reopened.status()).entries.map((item) => item.after?.path),
				["text/chapter-0002.md"],
			);
		} finally {
			reopened.close();
		}
		assert.deepEqual(errors, []);
	} finally {
		await app.close();
		await rm(directory, { recursive: true, force: true });
	}
});
test("多份试写在重启后并读，改选只填回复，采用一份后能定位版本并识别另一稿冲突", { timeout: 90000 }, async () => {
	const directory = await mkdtemp(join(tmpdir(), "suiming-dialog-proposal-"));
	const root = join(directory, "work");
	await mkdir(root);
	const { service } = await LocalProjectService.initWithStarter({ checkoutPath: root });
	const opening = Array.from({ length: 68 }, (_, i) => `风起第 ${i + 1} 趟船。`).join("\n\n");
	const old = `${opening}\n\n他递过两文。\n\n${opening}`;
	await service.adoptChange(
		{ kind: "append", baseRevisionId: service.project().headRevisionId, chapters: [{ title: "渡口", text: old }] },
		"start",
	);
	service.close();
	const path = join(root, "text/chapter-0001.md");
	const launch = () => launchDesktop({ directory, project: root, flags: ["--proposal-test"] });
	let app = await launch();
	try {
		let page = await app.firstWindow();
		page.setDefaultTimeout(10000);
		const input = page.getByRole("textbox", { name: "输入消息", exact: true });
		await input.fill("写两个翻钱的版本让我比较。只试写。");
		await input.press("Meta+Enter");
		await page.getByText("试写好了，原稿还在。", { exact: true }).waitFor();
		assert.equal(await readFile(path, "utf8"), old);
		await app.close();
		app = await launch();
		page = await app.firstWindow();
		page.setDefaultTimeout(10000);
		const errors = collectPageErrors(page);
		const button = (name: string) => page.getByRole("button", { name, exact: true });
		await page.getByRole("heading", { name: "钱落在哪里？" }).waitFor();
		const decision = page.getByRole("region", { name: "写法选择" });
		assert.equal(await decision.count(), 1);
		assert.equal(await decision.evaluate((el) => el.scrollWidth <= el.clientWidth), true);
		if (process.env.SUIMING_CAPTURE_DIR)
			await page.screenshot({ path: join(process.env.SUIMING_CAPTURE_DIR, "choices.png") });
		const composer = page.getByRole("textbox", { name: "输入消息", exact: true });
		await composer.fill("末句别改。");
		await button("填入回复：掌心").click();
		await eventually(async () => (await composer.inputValue()).includes("掌心"), "填入当前倾向");
		await button("填入回复：船沿").click();
		await eventually(
			async () => (await composer.inputValue()) === "末句别改。\n关于「钱落在哪里？」，我倾向于「船沿」。",
			"保留原输入，替换尚未发送的选择",
		);
		await button("比较两稿").click();
		const dialog = page.getByRole("dialog");
		await dialog.getByText("钱在船沿上搁着，字朝下。", { exact: true }).waitFor();
		await dialog.getByText("他伸出手，掌心里两文钱背靠着背。", { exact: true }).waitFor();
		if (process.env.SUIMING_CAPTURE_DIR)
			await page.screenshot({ path: join(process.env.SUIMING_CAPTURE_DIR, "compare.png") });
		assert.equal(await readFile(path, "utf8"), old);
		assert.equal(await button("采用改稿").count(), 0);
		await button("预览：船沿").click();
		await dialog.getByText("钱在船沿上搁着，字朝下。", { exact: true }).waitFor();
		await button("采用改稿").click();
		await dialog.waitFor({ state: "detached" });
		const changed = "钱在船沿上搁着，字朝下。";
		assert.equal(await readFile(path, "utf8"), old.replace("他递过两文。", changed));
		const revised = page.locator("main .prose-text p[data-sel=true]").filter({ hasText: changed });
		await revised.waitFor({ timeout: 4000 });
		const viewport = await page.locator('main [data-scroll-key^="body:"]').first().boundingBox();
		const box = await revised.boundingBox();
		assert.ok(viewport && box && box.y >= viewport.y && box.y + box.height <= viewport.y + viewport.height);
		await button("比较两稿").click();
		await dialog.getByText("已采用", { exact: true }).waitFor();
		await dialog.getByRole("alert").waitFor();
		assert.equal(await button("预览：掌心").count(), 0);
		await button("查看记录：船沿").click();
		await dialog.getByText("这次试写已经采用。", { exact: true }).waitFor();
		assert.equal(await button("采用改稿").count(), 0);
		await button("查看采用版本").click();
		await dialog.waitFor({ state: "detached" });
		const project = await LocalProjectService.open(root);
		try {
			assert.equal((await project.history()).length, 3);
		} finally {
			project.close();
		}
		assert.deepEqual(errors, []);
	} finally {
		await app.close();
		await rm(directory, { recursive: true, force: true });
	}
});

test("旧稿校验与排序，选段试改、采用再撤回，保留手改并核对发布条件", { timeout: 60000 }, async () => {
	const directory = await mkdtemp(join(tmpdir(), "suiming-author-change-"));
	const root = join(directory, "work");
	await mkdir(root);
	const { service } = await LocalProjectService.initWithStarter({ checkoutPath: root });
	service.close();
	const app = await launchDesktop({ directory, project: root });
	const page = await app.firstWindow();
	page.setDefaultTimeout(8500);
	const errors = collectPageErrors(page);
	const button = (name: string) => page.getByRole("button", { name, exact: true });
	const first = join(root, "text/chapter-0001.md");
	const original = "他递过两文。";
	const changed = "他把铜钱翻过来，字朝下。";
	try {
		await button("写正文或接入旧稿").click();
		const dialog = page.getByRole("dialog");
		const files = dialog.locator('input[type="file"]');
		await files.setInputFiles({
			name: "旧文档.txt",
			mimeType: "text/plain",
			buffer: Buffer.from([0xff, 0xfe, 0x20]),
		});
		await dialog.getByText(/UTF-8/u).waitFor();
		const manuscript = `${original}\n\n风向已变。`;
		const second = "门外已经没有脚印了。\r\n";
		await files.setInputFiles([
			{ name: "清晨.txt", mimeType: "text/plain", buffer: Buffer.from(second) },
			{ name: "门环.md", mimeType: "text/markdown", buffer: Buffer.from(manuscript) },
		]);
		await dialog.getByRole("listitem").filter({ hasText: "门环" }).getByRole("button", { name: "上移" }).click();
		await button("预览改稿").click();
		await button("采用改稿").waitFor();
		assert.deepEqual(await dialog.locator("section h3").allTextContents(), ["门环", "清晨"]);
		assert.doesNotMatch(await dialog.innerText(), /index\.yaml|chapter-0001/);
		await assert.rejects(readFile(first), { code: "ENOENT" });
		await button("采用改稿").click();
		const sentence = page.locator("main p").filter({ hasText: original }).first();
		await sentence.waitFor();
		assert.equal(await readFile(first, "utf8"), manuscript);
		assert.equal(await readFile(join(root, "text/chapter-0002.md"), "utf8"), second);
		if (await button("展开右栏").isVisible()) await button("展开右栏").click();
		await button("依据").click();
		await page.getByText(/r2.*可生成发布稿/).waitFor();
		await sentence.evaluate((element) => {
			const selection = element.ownerDocument.getSelection();
			const range = element.ownerDocument.createRange();
			range.selectNodeContents(element);
			selection?.removeAllRanges();
			selection?.addRange(range);
		});
		await button("试改选段").click();
		const replace = page.getByRole("textbox", { name: "替换为" });
		await replace.fill(changed);
		await button("预览改稿").click();
		await button("采用改稿").waitFor();
		assert.match(await readFile(first, "utf8"), /他递过两文。/u);
		await button("采用改稿").click();
		await page.locator("main p").filter({ hasText: changed }).first().waitFor();
		await button("查看这次改稿").click();
		await button("撤回这次改稿").click();
		await button("采用撤回稿").waitFor();
		await writeFile(first, `${changed}\n\n起了北风。`);
		await button("采用撤回稿").click();
		await sentence.waitFor();
		assert.equal(await readFile(first, "utf8"), `${original}\n\n起了北风。`);
		await page.reload();
		await sentence.waitFor();
		await page.getByText(/r4.*未采用的修改不计入这次核对/).waitFor();
		const reopened = await LocalProjectService.open(root);
		try {
			assert.equal((await reopened.history()).length, 4);
			assert.equal((await reopened.status()).state, "dirty");
		} finally {
			reopened.close();
		}
		assert.deepEqual(errors, []);
	} finally {
		await app.close();
		await rm(directory, { recursive: true, force: true });
	}
});
