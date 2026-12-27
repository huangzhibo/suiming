import type { ReadingSample, ReadPrefix } from "@suiming/sdk";
import { sha256Hex } from "@suiming/story";
import { ArtifactError } from "./errors.js";
import { chaptersOf } from "./story-design-validator.js";
import type { ArtifactCandidate } from "./types.js";

/** 读者只拿 text。版本、文件名和覆盖情况另交给发起人，不能用未读章节或大纲补全缺口。 */
export function readingSample(snapshot: ArtifactCandidate, input: ReadPrefix): ReadingSample {
	const order = chaptersOf(snapshot);
	const last = order.findIndex((chapter) => chapter.id === input.through);
	if (last < 0) throw new ArtifactError("story_text_not_found", `阅读目录中没有 ${input.through}`);
	const texts = new Map(
		snapshot.artifacts
			.filter((file) => file.identity.namespace.kind === "target" && file.identity.kind === "story-text")
			.map((file) => [file.identity.localId, file]),
	);
	const covered: string[] = [];
	const missing: string[] = [];
	const parts: string[] = [];
	for (const { id } of order.slice(0, last + 1)) {
		const file = texts.get(id);
		let value = file ? new TextDecoder("utf-8", { fatal: true }).decode(file.bytes) : "";
		if (id === input.through && input.codePoints !== undefined && file) {
			const chars = Array.from(value);
			if (!Number.isSafeInteger(input.codePoints) || input.codePoints < 1 || input.codePoints > chars.length)
				throw new ArtifactError("invalid_read_range", `指定位置超过 ${id} 的正文范围（共 ${chars.length} 个码点）`);
			value = chars.slice(0, input.codePoints).join("");
		}
		if (!value.trim()) {
			missing.push(id);
			continue;
		}
		covered.push(id);
		parts.push(value);
	}
	const text = parts.join("\n\n");
	return {
		revisionId: snapshot.baseRevisionId,
		source: input.change ? "preview" : "revision",
		through: input.through,
		covered,
		missing,
		text,
		codePoints: Array.from(text).length,
		digest: sha256Hex(text),
	};
}
