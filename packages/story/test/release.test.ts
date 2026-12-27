import assert from "node:assert/strict";
import test from "node:test";
import { deriveRelease, parseReleaseManifest, parseYaml, renderReleaseManifest, verifyRelease } from "../src/index.js";

const revision = "a".repeat(40);
const storyTextReview = "text-20260913-120000-ab12";
const storyText = [
	{ textId: "beat-0001", text: "诸葛亮抬起头。\n\n帐中安静下来。" },
	{ textId: "beat-0002", text: "他没有退。🔥众人终于听见了回答。" },
];

test("Release 只做无损发布切分，并保留 StoryText 到章节的精确映射", () => {
	const release = deriveRelease({
		revision,
		storyTextReview,
		storyText,
		minCodePoints: 8,
		targetCodePoints: 12,
		maxCodePoints: 18,
	});
	assert.equal(release.chapters.map((chapter) => chapter.text).join(""), storyText.map((item) => item.text).join(""));
	assert.equal(release.manifest.revision, revision);
	assert.equal(release.manifest.storyTextReview, storyTextReview);
	assert.equal(
		release.manifest.chapters.some((chapter) => chapter.spans.length > 1),
		true,
	);
	assert.equal(verifyRelease(release.manifest, release.chapters, storyText).passed, true);

	const parsed = parseReleaseManifest(parseYaml(renderReleaseManifest(release.manifest), "release/manifest.yaml"));
	assert.deepEqual(parsed, release.manifest);
});

test("原稿有章节编排时按原章发布，保留跨度、空行与非 BMP 字符", () => {
	const chapters = [
		{ textId: "chapter-night", text: "灯挪近些。🔥\n\n十二文。\n" },
		{ textId: "chapter-end", text: "欠的两文呢？" },
	];
	const release = deriveRelease({ revision, storyText: chapters, keepChapters: true });
	assert.deepEqual(
		release.chapters.map((item) => item.text),
		chapters.map((item) => item.text),
	);
	const manifest = parseReleaseManifest(parseYaml(renderReleaseManifest(release.manifest), "release/manifest.yaml"));
	assert.equal(verifyRelease(manifest, release.chapters, chapters).passed, true);
	assert.deepEqual(
		manifest.storyText.map((item) => item.textId),
		["chapter-night", "chapter-end"],
	);
});

test("Release 校验能发现章节内容或 StoryText 被改写", () => {
	const release = deriveRelease({
		revision,
		storyText,
		minCodePoints: 8,
		targetCodePoints: 12,
		maxCodePoints: 18,
	});
	const chapters = release.chapters.map((chapter, index) =>
		index === 0 ? { ...chapter, text: `${chapter.text}多` } : chapter,
	);
	assert.equal(verifyRelease(release.manifest, chapters, storyText).passed, false);
	assert.equal(
		verifyRelease(release.manifest, release.chapters, [storyText[0] as (typeof storyText)[number]]).passed,
		false,
	);
});
