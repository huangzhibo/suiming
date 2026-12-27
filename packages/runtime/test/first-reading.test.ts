import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { LocalSessionController } from "../src/index.js";
import { call, fauxGateway, lastToolText, reply, say, withSampleProject } from "./harness-fixtures.js";

const opening = "篙尖没沾水。🔥";
const last = "她这才认出儿子。";
const extraFiles = { "text/beat-0001.md": `${opening}\n\n后半句不能给读者。`, "text/beat-0002.md": last };
const through = "beat-0001";
const codePoints = Array.from(opening).length;

test("隔离试读只收到指定版本和码点截止处的正文，不带工具、作者意图、设计、历史对话、提问暗示和后文", async () => {
	await withSampleProject(
		async (project, root) => {
			const revisionId = project.project().headRevisionId;
			await writeFile(join(root, "text/beat-0001.md"), "手改的秘密。");
			let read = false;
			const models = fauxGateway(
				"first-reader",
				[
					call("first_read", { through, codePoints, revisionId }),
					(context) => {
						assert.deepEqual(
							context.messages.map((message) => message.role),
							["system", "user"],
						);
						const system = context.messages[0];
						assert.ok(system?.role === "system");
						assert.deepEqual(system.toolsAdded ?? [], []);
						assert.equal(context.messages[1]?.content, opening);
						assert.doesNotMatch(
							JSON.stringify(context),
							/儿子|母亲|手改|后半句|诈降|黄盖|透露|作者意图|beat-0001|秘密|船钱|计谋的代价/u,
						);
						read = true;
						return reply("我猜他是熟客。");
					},
					(context) => {
						const message = lastToolText(context);
						assert.match(message, /^\{/u);
						const report = JSON.parse(message);
						assert.equal(report.kind, "model_hypothesis");
						assert.equal(report.impression, "我猜他是熟客。");
						assert.equal(report.revisionId, revisionId);
						assert.equal(report.codePoints, codePoints);
						assert.equal(report.text, undefined);
						return reply("试读模型猜他是熟客。");
					},
				],
				{ main: "fresh", reviewer: "editor" },
			);
			const result = await say(
				new LocalSessionController({ project, models }),
				"母亲已经认出儿子。只读到火焰，会不会把秘密透露得太早？",
			);
			assert.equal(result.failure, undefined);
			assert.equal(result.value?.reply, "试读模型猜他是熟客。");
			assert.equal(read, true);
			assert.equal(await readFile(join(root, "text/beat-0001.md"), "utf8"), "手改的秘密。");
			assert.equal((await project.history()).length, 1);
		},
		{ extraFiles },
	);
});

test("缺章时如实报告缺口，不能跳读后给出完整阅读结论", async () => {
	await withSampleProject(
		async (project) => {
			const sample = await project.readPrefix({ through: "beat-0002" });
			assert.deepEqual(sample.missing, ["beat-0001"]);
			assert.deepEqual(sample.covered, ["beat-0002"]);
			await assert.rejects(project.readPrefix({ through: "beat-0002", codePoints: 1000 }), {
				code: "invalid_read_range",
			});
			await assert.rejects(project.readPrefix({ through: "不存在" }), { code: "story_text_not_found" });
			const models = fauxGateway(
				"missing-reader",
				[
					call("first_read", { through: "beat-0002" }),
					(context) => {
						const result = JSON.parse(lastToolText(context));
						assert.equal(result.kind, "incomplete");
						assert.deepEqual(result.missing, ["beat-0001"]);
						return reply("少了开头。");
					},
				],
				{ main: "main", reviewer: "editor" },
			);
			const outcome = await say(new LocalSessionController({ project, models }), "读到第二节。");
			assert.equal(outcome.value?.reply, "少了开头。");
			assert.equal((await project.loadExecutionEntities()).tasks.length, 0);
		},
		{ extraFiles: { "text/beat-0002.md": last } },
	);
});

test("试写可以直接送去盲读，试读结束仍未采用，修改不可见的后文不改变可见文字摘要", async () => {
	await withSampleProject(
		async (project) => {
			const revisionId = await project.refreshHead();
			const edits = [{ path: "text/beat-0001.md", original: opening, replacement: "顺风，篙尖没沾水。" }];
			const change = { kind: "revise" as const, baseRevisionId: revisionId, edits };
			const variant = await project.readPrefix({ through, change });
			assert.match(variant.text, /顺风/u);
			assert.equal(variant.source, "preview");
			const original = await project.readPrefix({ through });
			assert.notEqual(variant.digest, original.digest);
			await project.adoptChange(
				{ ...change, edits: [{ path: "text/beat-0002.md", original: last, replacement: "她点了一盏灯。" }] },
				"future",
			);
			assert.equal((await project.readPrefix({ through })).digest, original.digest);
			assert.equal((await project.readPrefix({ through, revisionId })).text, original.text);
		},
		{ extraFiles },
	);
});
