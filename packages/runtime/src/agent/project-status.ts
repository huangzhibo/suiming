import { candidateFromStoryFiles, changeOperationsBetween } from "../artifact/change-operations.js";
import {
	releaseReadiness,
	releaseSummary,
	reviewContentCurrency,
	reviewsIn,
	textCurrencies,
} from "../artifact/derived.js";
import { chaptersOf } from "../artifact/story-design-validator.js";
import type { ArtifactCandidate } from "../artifact/types.js";
import type { HarnessProjectPort } from "./project-port.js";

function counts(candidate: ArtifactCandidate) {
	const target = candidate.artifacts.filter((artifact) => artifact.identity.namespace.kind === "target");
	const beats = target.filter((artifact) => artifact.identity.kind === "story-beat");
	const written = new Set(
		target.filter((artifact) => artifact.identity.kind === "story-text").map((artifact) => artifact.identity.localId),
	);
	let covered = written;
	if (target.some((item) => item.path === "text/index.yaml")) {
		covered = new Set<string>();
		// 编辑中的目录可能还不能绑定。仍如实返回文件数，不把无法核对的情节算作已写。
		try {
			for (const chapter of chaptersOf(candidate))
				if (written.has(chapter.id)) for (const id of chapter.beatIds) covered.add(id);
		} catch {
			/* 具体诊断由 check 与 stale.error 返回。 */
		}
	}
	const writtenBeats = beats.filter((artifact) => covered.has(artifact.identity.localId)).length;
	return { storyBeats: beats.length, storyTexts: written.size, unwrittenBeats: beats.length - writtenBeats };
}

/**
 * 作品状态的唯一投影：Agent 的 `status` 工具、CLI 的 `project.status` 与桌面共用这一份。
 * 从作品与版本真源派生；会话、文件名搜索和 trace 都不能证明是否提交。
 *
 * `state` 由 `changeOperationsBetween` 派生，与 ChangeSet 的构造用同一个判断，不另立一套
 * clean / dirty 规则。
 */
/** 作者看到的版本号（r1 起）：按历史里的位置算。状态读取与提交结果共用这一个算法，两处不会说出不同的号。 */
export function revisionLabel(revisions: readonly { id: string }[], revisionId: string): string {
	return `r${revisions.findIndex((revision) => revision.id === revisionId) + 1}`;
}

/** 每类最多列这么多 id；count 是全数。整部作品的 Design 改一处，可能让几十篇正文同时过时。 */
const MAX_STALE_IDS = 30;

function listed(ids: string[]) {
	return { count: ids.length, ids: ids.slice(0, MAX_STALE_IDS) };
}

/**
 * 过时的正文与审稿，与桌面同一套派生（`artifact/derived.ts`）：正文是写成之后它的 Design 闭包在已提交版本里改过，
 * 审稿是审的时候的主体摘要与当前候选对不上。Skill 曾说 `suim status` 会标出「Design 已变」的正文，实际只有计数，
 * Agent 的 project_status 也一样。作品读不出来（Design 解析失败、审稿文件损坏）时报原因，不让整份状态失败。
 */
async function projectEvidence(
	project: HarnessProjectPort,
	head: string,
	committed: ArtifactCandidate,
	candidate: ArtifactCandidate,
	complete: boolean,
) {
	let readiness: ReturnType<typeof releaseSummary> | undefined;
	try {
		const reader = project.historyReader();
		// 有读取边界的子任务不能凭局部内容判断全书是否齐备。
		const checked = complete ? await releaseReadiness(reader, head, committed) : undefined;
		if (checked) readiness = releaseSummary(checked);
		const texts = (checked?.texts ?? (await textCurrencies(reader, head, committed)))
			.filter((item) => item.state === "design-changed")
			.map((item) => item.textId);
		const reviews: string[] = [];
		for (const review of reviewsIn(candidate))
			if (reviewContentCurrency(candidate, review.file).state === "stale") reviews.push(review.id);
		return { ...(readiness ? { readiness } : {}), stale: { texts: listed(texts), reviews: listed(reviews) } };
	} catch (error) {
		return {
			...(readiness ? { readiness } : {}),
			stale: { texts: listed([]), reviews: listed([]), error: (error as Error).message },
		};
	}
}

/**
 * `stale: false` 给只要未提交数的内部调用（作者消息后的附注、turn 结束的对账）：它们每条消息、每个 turn 都跑，
 * 时效要走版本历史，eval-022 上整条 `suim status` 约 1 秒。
 */
export async function readProjectStatus(
	project: HarnessProjectPort,
	candidate: ArtifactCandidate,
	options: { stale?: boolean; readable?: (path: string) => boolean } = {},
) {
	const headRevisionId = await project.refreshHead();
	const revisions = await project.history();
	const allFiles = await project.exportRevision(headRevisionId);
	const visible = options.readable ? allFiles.filter((file) => options.readable?.(file.path)) : allFiles;
	const committed = candidateFromStoryFiles(headRevisionId, visible);
	const uncommittedChanges = changeOperationsBetween(committed, candidate).length;
	const evidence: Partial<Awaited<ReturnType<typeof projectEvidence>>> =
		options.stale === false
			? {}
			: await projectEvidence(project, headRevisionId, committed, candidate, visible.length === allFiles.length);
	return {
		projectId: project.projectId,
		headRevisionId,
		headRevisionLabel: revisionLabel(revisions, headRevisionId),
		committedRevisionCount: revisions.length,
		state: uncommittedChanges === 0 ? ("clean" as const) : ("dirty" as const),
		committed: counts(committed),
		candidate: {
			baseRevisionId: candidate.baseRevisionId,
			...counts(candidate),
			uncommittedChanges,
		},
		...evidence,
	};
}
