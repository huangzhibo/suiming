import { randomBytes } from "node:crypto";
import { normalizeReviewQuote, reviewQuoteFragments } from "@suiming/sdk";
import {
	canonicalJson,
	parseReviewDraft,
	type ReviewDraft,
	type ReviewFile,
	type ReviewLayer,
	type ReviewScope,
	renderReviewFile,
	sha256Hex,
} from "@suiming/story";
import { reviewSubjectPaths, subjectDigests } from "./derived.js";
import { ArtifactError } from "./errors.js";
import { isSourceArtifactIdentity, isTargetArtifactIdentity } from "./identity.js";
import { sourceMaterialFromCandidate } from "./source-material.js";
import { chaptersOf } from "./story-design-validator.js";
import type { ArtifactCandidate } from "./types.js";

const decoder = new TextDecoder("utf-8", { fatal: true });

export interface ComposeReviewInput {
	layer: ReviewLayer;
	scope: ReviewScope;
	/** 审的是哪个 Canon revision。 */
	revision: string;
	/** Reviewer 的 ReviewDraft，按 Story Language schema 严格解析。 */
	draft: unknown;
	/** 异步审稿用编译时的指纹，限于主体与依赖，不含偶然读过的邻节。 */
	inputDigest?: string;
	now?: Date;
}

export interface ComposedReview {
	id: string;
	path: string;
	content: string;
	file: ReviewFile;
}

function timestampId(now: Date): string {
	const iso = now
		.toISOString()
		.replace(/[-:]/gu, "")
		.replace(/\.\d+Z$/u, "");
	return `${iso.slice(0, 8)}-${iso.slice(9, 15)}`;
}

function textOf(candidate: ArtifactCandidate, path: string): string | undefined {
	const artifact = candidate.artifacts.find((item) => {
		try {
			return item.path === path;
		} catch {
			return false;
		}
	});
	if (artifact === undefined) return undefined;
	try {
		return decoder.decode(artifact.bytes);
	} catch {
		return undefined;
	}
}

/**
 * 引文必须逐字出自被审文件（[Harness 设计](../../../../docs/harness-design.md)第 6 节）：审稿页把 finding 锚回段落靠的
 * 就是这段引文，Reviewer 转述一句就锚不上。片段怎么取与审稿页共用 `reviewQuoteFragments`：有引号就要求每段引文都在原文里；
 * 没有引号时至少一个 8 字以上的句子要在原文里；连这样的句子都没有就要求整段 evidence 在原文里。
 */
function quoteMissing(evidence: string, content: string): boolean {
	const text = normalizeReviewQuote(content);
	const { quoted, fragments } = reviewQuoteFragments(evidence);
	const normalized = fragments.map(normalizeReviewQuote);
	if (quoted) return normalized.some((fragment) => !text.includes(fragment));
	if (normalized.length > 0) return !normalized.some((fragment) => text.includes(fragment));
	return !text.includes(normalizeReviewQuote(evidence));
}

function requireQuote(candidate: ArtifactCandidate, draft: ReviewDraft, scope: ReviewScope): void {
	// Source 层的真源是原作：「抽取写成 A、原作是 B」「人物档漏了原作的 X」要修的是抽取文件，证据却在原作里。
	// 锚在抽取文件上的 finding 因此也可以引原作，两边都能逐字核对；只引原作时审稿页退回到只锚文件。
	const sourceId = scope.kind === "source" ? scope.sourceId : undefined;
	const material = sourceId === undefined ? undefined : sourceMaterialFromCandidate(candidate, sourceId).text;
	for (const [index, finding] of draft.findings.entries()) {
		if (finding.anchor.kind === "artifact") {
			const content = textOf(candidate, finding.anchor.path);
			if (content === undefined)
				throw new ArtifactError(
					"review_anchor_not_found",
					`finding ${index + 1} 锚定的 ${finding.anchor.path} 不在作品里`,
				);
			if (scope.kind === "texts" && finding.anchor.path.startsWith("text/")) {
				const path = finding.anchor.path;
				if (!scope.textIds.some((id) => path === `text/${id}.md`))
					throw new ArtifactError(
						"invalid_review_anchor",
						`意见 ${index + 1} 指向范围外的正文 ${path}，请重新选择审稿范围`,
					);
			}
			// \0 隔开两份文本，引文不会跨界命中
			if (quoteMissing(finding.evidence, material === undefined ? content : `${content}\0${material}`))
				throw new ArtifactError(
					"review_quote_not_found",
					material === undefined
						? `finding ${index + 1} 的引文不是 ${finding.anchor.path} 里的原文：${finding.evidence.slice(0, 40)}…`
						: `finding ${index + 1} 的引文既不在 ${finding.anchor.path} 里，也不在 source/${sourceId} 的原作里：${finding.evidence.slice(0, 40)}…`,
				);
		} else {
			const view = sourceMaterialFromCandidate(candidate, finding.anchor.sourceId);
			const span = [...view.text].slice(finding.anchor.start, finding.anchor.end).join("");
			if (quoteMissing(finding.evidence, span))
				throw new ArtifactError(
					"review_quote_not_found",
					`finding ${index + 1} 的引文不在 source/${finding.anchor.sourceId} 的 [${finding.anchor.start}, ${finding.anchor.end}) 里`,
				);
		}
	}
}

function requireScope(candidate: ArtifactCandidate, layer: ReviewLayer, scope: ReviewScope): void {
	if (scope.kind === "texts") {
		const known = new Set(chaptersOf(candidate).map((chapter) => chapter.id));
		const unknown = scope.textIds.filter((id) => !known.has(id));
		if (unknown.length > 0)
			throw new ArtifactError("story_text_not_found", `审稿范围中的正文不存在：${unknown.join("、")}`);
		if (layer !== "text") throw new ArtifactError("invalid_review_subject", `${layer} 审稿的范围只能是 book`);
	}
	if (scope.kind === "source") {
		if (layer !== "source") throw new ArtifactError("invalid_review_subject", `${layer} 审稿不能指向 Source`);
		if (!candidate.artifacts.some((artifact) => isSourceArtifactIdentity(artifact.identity, scope.sourceId)))
			throw new ArtifactError("source_not_found", `Source not found: ${scope.sourceId}`);
	}
	if (layer === "source" && scope.kind !== "source")
		throw new ArtifactError("invalid_review_subject", "source 审稿需要 sourceId");
}

/** 包括缺失的正文路径。既能发现换稿，也能发现审稿期间新增或删除了主体。 */
function reviewBasis(candidate: ArtifactCandidate, layer: ReviewLayer, scope: ReviewScope) {
	const paths = reviewSubjectPaths(candidate, layer, scope);
	const subjects = subjectDigests(candidate, paths);
	return {
		subjects,
		inputDigest: sha256Hex(
			canonicalJson({ layer, scope, files: paths.map((path) => [path, subjects.get(path) ?? null]) }),
		),
	};
}

export function reviewInputDigest(candidate: ArtifactCandidate, layer: ReviewLayer, scope: ReviewScope): string {
	return reviewBasis(candidate, layer, scope).inputDigest;
}

/** 校验并渲染一份审稿文件；写进作品目录由调用方负责（Reviewer 经 write，host 经 `suim review record`）。 */
export function composeReviewFile(candidate: ArtifactCandidate, input: ComposeReviewInput): ComposedReview {
	const draft = parseReviewDraft(input.draft);
	requireScope(candidate, input.layer, input.scope);
	const { subjects, inputDigest } = reviewBasis(candidate, input.layer, input.scope);
	if (input.inputDigest !== undefined && input.inputDigest !== inputDigest)
		throw new ArtifactError("review_input_changed", "审稿范围、正文或依赖已经变化，请按当前稿重新审稿");
	requireQuote(candidate, draft, input.scope);
	const now = input.now ?? new Date();
	const id = `${input.layer}-${timestampId(now)}-${randomBytes(2).toString("hex")}`;
	if (
		candidate.artifacts.some(
			(artifact) =>
				isTargetArtifactIdentity(artifact.identity) &&
				artifact.identity.kind === "review" &&
				artifact.identity.localId === id,
		)
	)
		throw new ArtifactError("review_exists", `review/${id}.md 已存在`);
	// 审的时候主体文件长什么样，写进文件——时效比的是它，不是审稿何时进版本。
	const file: ReviewFile = { layer: input.layer, scope: input.scope, revision: input.revision, subjects, draft };
	return { id, path: `review/${id}.md`, content: renderReviewFile(file), file };
}
