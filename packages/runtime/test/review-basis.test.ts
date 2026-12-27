import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import {
	compileHostContext,
	composeHostReview,
	LocalSessionController,
	reviewsIn,
	textCurrency,
} from "../src/index.js";
import { call, fauxGateway, lastToolText, reply, say, withSampleProject } from "./harness-fixtures.js";

const text = "text/beat-0001.md";
const design = "outline/story/vol-0001/beat-0001.md";
const draft = { verdict: "pass", summary: "没有发现问题", findings: [], uncovered: [], uncertainties: [] };
for (const changed of [text, design]) {
	test(`Reviewer 交付前主体变了，旧意见不为新稿背书 · ${changed}`, async () => {
		await withSampleProject(
			async (project, root) => {
				const models = fauxGateway(
					"review-race",
					[
						call("review", { layer: "text", storyBeatIds: ["beat-0001"] }),
						async (context) => {
							assert.match(JSON.stringify(context.messages), /杖责五十/);
							const path = join(root, changed);
							await writeFile(path, (await readFile(path, "utf8")).replace("杖责五十", "杖责六十"));
							if (changed === design) await project.commitCheckout();
							return call("submit_review", draft);
						},
						(context) => {
							assert.match(lastToolText(context), /重新审稿/);
							return reply("原稿变了。");
						},
					],
					{ main: "m", reviewer: "m" },
				);
				const turn = await say(new LocalSessionController({ project, models }), "审第一节");
				assert.equal(turn.failure, undefined);
				const candidate = await project.checkoutCandidate();
				assert.deepEqual(reviewsIn(candidate), []);
				if (changed === design)
					assert.equal(
						(await textCurrency(project.historyReader(), await project.refreshHead(), candidate, "beat-0001"))
							.state,
						"design-changed",
					);
			},
			{ extraFiles: { [text]: "周瑜下令杖责五十。", "text/beat-0002.md": "战船全都烧了。" } },
		);
	});
}
test("旧稿可以按实际章节只审一章。读到的邻章不冒充审稿主体，范围外不能落意见", async () => {
	const one = "text/chapter-one.md";
	const two = "text/chapter-two.md";
	const index = "chapters:\n  - id: chapter-one\n  - id: chapter-two\n    beat_ids: [beat-0001, beat-0002]\n";
	await withSampleProject(
		async (project, root) => {
			const review = await compileHostContext(project, "review:text:chapter-one");
			assert.deepEqual(review.review?.textIds, ["chapter-one"]);
			const compiled = await compileHostContext(project, "review:text:beat-0002");
			assert.deepEqual(compiled.review?.textIds, ["chapter-two"]);
			const input = {
				layer: "text" as const,
				scope: { kind: "chapters" as const, textIds: ["chapter-one"] },
				inputDigest: review.review?.inputDigest ?? "",
				draft,
			};
			await assert.rejects(
				composeHostReview(project, {
					...input,
					draft: {
						...draft,
						verdict: "revise",
						findings: [
							{
								severity: "minor",
								anchor: { kind: "artifact", path: two },
								issue: "这一章不是本次审稿的范围。",
								evidence: "第二章的灯还亮着。",
								repairLayer: "text",
							},
						],
					},
				}),
				{ code: "invalid_review_anchor" },
			);
			await writeFile(join(root, two), "第二章的灯熄了。");
			const report = await composeHostReview(project, input);
			assert.deepEqual(report.file.scope, { kind: "texts", textIds: ["chapter-one"] });
			assert.ok(report.file.subjects.has(one));
			assert.ok(!report.file.subjects.has(two));
			await writeFile(join(root, one), "她把钱收起来。");
			await assert.rejects(composeHostReview(project, input), { code: "review_input_changed" });
			const models = fauxGateway(
				"chapter-review",
				[
					call("review", { layer: "text", textIds: ["chapter-one"] }),
					(ctx) => {
						assert.match(JSON.stringify(ctx.messages), /她把钱收起来/u);
						return call("submit_review", draft);
					},
					(ctx) => {
						assert.match(lastToolText(ctx), /reviewId/u);
						return call("commit", { summary: "保留单章审读意见" });
					},
					() => reply("审过第一章。"),
				],
				{ main: "main", reviewer: "editor" },
			);
			const result = await say(new LocalSessionController({ project, models }), "审第一章");
			assert.equal(result.failure, undefined);
			const [saved] = reviewsIn(await project.checkoutCandidate());
			assert.deepEqual(saved?.file.scope, { kind: "texts", textIds: ["chapter-one"] });
			assert.ok(saved?.file.subjects.has(one));
			assert.ok(!saved?.file.subjects.has(two));
		},
		{ extraFiles: { "text/index.yaml": index, [one]: "她数着手上的钱。", [two]: "第二章的灯还亮着。" } },
	);
});
