import { buildContractLifecycles, type StateAssignment, stateKey } from "@suiming/story";
import { readingBasis } from "../artifact/beat-design.js";
import { ArtifactError } from "../artifact/errors.js";
import { chaptersOf, inspectStoryDesignCandidate } from "../artifact/story-design-validator.js";
import { storyPackageCodec } from "../artifact/story-package-codec.js";
import type { ArtifactCandidate, ArtifactIdentity } from "../artifact/types.js";
import type { CompiledDesignView } from "./design-view-context.js";

export type StoryStatePhase = "before" | "changes" | "after";
export interface StoryStateTask {
	kind: "state";
	id: string;
	phase: StoryStatePhase;
	subject?: { kind: "character" | "resource" | "contract"; id: string };
}

const phaseLabels = { before: "进入前", changes: "本幕变化", after: "结束后" };
const properties: Record<string, string> = {
	location: "位置",
	holder: "持有者",
	consumed: "已消耗",
	destroyed: "已毁坏",
	dead: "已死亡",
	revealed: "已揭示",
};
const name = (value: string) => value.replace(/^(character|resource|place|secret):/u, "");
const valueText = (assignment: StateAssignment | undefined) =>
	assignment === undefined
		? "未记录"
		: typeof assignment.value === "boolean"
			? assignment.value
				? "是"
				: "否"
			: assignment.value === "none"
				? "无"
				: name(assignment.value);
const label = (assignment: StateAssignment) => {
	const scope =
		assignment.scope === "world" ? "客观" : assignment.scope === "reader" ? "读者" : name(assignment.scope);
	return `${scope} · ${name(assignment.subject)} · ${properties[assignment.property] ?? assignment.property}`;
};

/** 按明确的 Beat 边界读取已有 Design；桌面和 host Context 共用，不保存第二份状态。 */
export function compileStoryStateContext(candidate: ArtifactCandidate, task: StoryStateTask): CompiledDesignView {
	const { design, check } = inspectStoryDesignCandidate(candidate);
	const beats = design.story.beats;
	const target = beats.find((beat) => beat.id === task.id);
	if (!target) throw new ArtifactError("story_beat_not_found", `StoryBeat not found: ${task.id}`);
	const sourceLink = (path: string) => {
		const title =
			beats.find((beat) => beat.path === path)?.title ?? path.split("/").at(-1)?.replace(/\.md$/u, "") ?? path;
		const href = path.split("/").map(encodeURIComponent).join("/").replace(/\(/gu, "%28").replace(/\)/gu, "%29");
		return `[${title.replace(/[[\]]/gu, "\\$&")}](./${href})`;
	};
	const cutoff = target.ordinal - (task.phase === "before" ? 1 : 0);
	const prefix = beats.filter((beat) => beat.ordinal <= cutoff);
	const failures = check.state.failures.filter(
		(failure) => !failure.storyBeatId || prefix.some((beat) => beat.id === failure.storyBeatId),
	);
	if (failures.length)
		throw new ArtifactError("invalid_design_context", "该位置之前的硬状态未通过 Checker，无法可靠重放。");
	const order = chaptersOf(candidate, design);
	const { timeline, atBeat } = readingBasis(design, order);
	const before = atBeat(target.id, "before");
	const after = atBeat(target.id, "after");
	const current = task.phase === "before" ? before : after;
	const subject = task.subject;
	const ref = subject ? `${subject.kind}:${subject.id}` : undefined;
	if (subject) {
		const entries =
			subject.kind === "character"
				? design.characters
				: subject.kind === "resource"
					? design.resources
					: design.contracts;
		if (!entries.some((entry) => entry.id === subject.id))
			throw new ArtifactError("invalid_context_task", `观察主体不存在：${ref}`);
	}
	const matches = (assignment: StateAssignment | undefined) =>
		assignment !== undefined &&
		(!subject ||
			assignment.subject === ref ||
			assignment.scope === ref ||
			(assignment.property === "holder" && assignment.value === ref));
	const sourceByKey = new Map<string, string>();
	const identityForRef = (ref: string): ArtifactIdentity | undefined => {
		const split = ref.indexOf(":");
		return candidate.artifacts.find(
			(artifact) =>
				artifact.identity.namespace.kind === "target" &&
				artifact.identity.kind === ref.slice(0, split) &&
				artifact.identity.localId === ref.slice(split + 1),
		)?.identity;
	};
	for (const [key, assignment] of timeline.stateBefore(beats[0]?.id ?? target.id)) {
		const identity = identityForRef(assignment.subject);
		if (identity) sourceByKey.set(key, storyPackageCodec.pathForIdentity(identity, candidate));
	}
	// 比较已有快照，包含 holder / location 等原子规则隐含的清空；不自行重写状态规则。
	for (const beat of prefix) {
		const left = timeline.stateBefore(beat.id);
		const right = timeline.stateAfter(beat.id);
		for (const key of new Set([...left.keys(), ...right.keys()]))
			if (left.get(key)?.value !== right.get(key)?.value) sourceByKey.set(key, beat.path);
	}
	const disclosurePaths = new Set<string>();
	for (const change of design.stateProjection.changes)
		for (const item of change.assignments) {
			if (item.scope !== "reader" || current.get(stateKey(item)) !== item) continue;
			const source = beats.find((beat) => beat.id === change.storyBeatId);
			if (!source) continue;
			sourceByKey.set(stateKey(item), source.path);
			disclosurePaths.add(source.path);
		}
	/**
	 * 有人拿着的物品，位置是原子规则隐含清空的「无」：单列一行只是噪声，故事轴上每件被持有的物品都多一行。
	 * 从某个地方被拿走（位置 X → 无）仍然列出，那是有信息的清空。
	 */
	const heldElsewhere = (state: ReadonlyMap<string, StateAssignment>, assignment: StateAssignment | undefined) =>
		assignment?.property === "location" &&
		assignment.value === "none" &&
		[...state.values()].some(
			(other) =>
				other.subject === assignment.subject &&
				other.scope === assignment.scope &&
				other.property === "holder" &&
				other.value !== "none",
		);
	const lines: string[] = [];
	if (task.phase === "changes") {
		for (const key of new Set([...before.keys(), ...after.keys()])) {
			const left = before.get(key);
			const right = after.get(key);
			if (left?.value === right?.value || (!matches(left) && !matches(right))) continue;
			if ((left === undefined || left.value === "none") && heldElsewhere(after, right)) continue;
			lines.push(
				`- ${label((right ?? left) as StateAssignment)}：${valueText(left)} → ${valueText(right)}（依据：${sourceLink(target.path)}）`,
			);
		}
	} else {
		for (const [key, assignment] of current) {
			if (!matches(assignment) || heldElsewhere(current, assignment)) continue;
			const source = sourceByKey.get(key);
			lines.push(
				`- ${label(assignment)}：${valueText(assignment)}（依据：${source ? sourceLink(source) : "开场声明"}）`,
			);
		}
	}
	const contracts: string[] = [];
	const lifecycles = buildContractLifecycles(design.story, design.contracts);
	for (const contract of design.contracts) {
		if (
			subject &&
			(subject.kind === "contract" ? contract.id !== subject.id : !contract.subjects.includes(ref as string))
		)
			continue;
		const anchors = lifecycles.get(contract.id)?.anchors ?? [];
		const visible = anchors.filter((anchor) => anchor.ordinal <= cutoff);
		if (task.phase === "changes") {
			for (const anchor of visible.filter((anchor) => anchor.storyBeatId === target.id)) {
				const action = { open: "建立", advance: "推进", resolve: "回应" }[anchor.operation];
				contracts.push(`- ${contract.id}：${action}（依据：${sourceLink(anchor.path)}）`);
			}
		} else {
			const resolved = visible.find((anchor) => anchor.operation === "resolve");
			const opened = visible.find((anchor) => anchor.operation === "open");
			const status = resolved ? "设计已安排回应" : !opened ? "尚未建立" : "等待回应";
			const latest = visible.at(-1);
			contracts.push(`- ${contract.id}：${status}（依据：${sourceLink(latest?.path ?? contract.path)}）`);
		}
	}
	const identities = candidate.artifacts
		.filter(
			({ identity, path }) =>
				identity.namespace.kind === "target" &&
				(path === "text/index.yaml" ||
					disclosurePaths.has(path) ||
					identity.kind === "story-index" ||
					["character", "place", "resource", "story-contract"].includes(identity.kind) ||
					(identity.kind === "story-beat" && prefix.some((beat) => beat.id === identity.localId))),
		)
		.map(({ identity }) => identity);
	// 进入前也绑定目标位置。插叙时，早于本章披露的依据可能在更晚发生的事件。
	if (!identities.some((identity) => identity.kind === "story-beat" && identity.localId === target.id))
		identities.push({ namespace: { kind: "target" }, kind: "story-beat", localId: target.id });
	return {
		text: [
			`## ${target.title ?? target.id} · ${phaseLabels[task.phase]}`,
			`观察范围：${subject ? subject.id : "全部人物、资源与读者期待"}。世界和人物按故事顺序，读者按章节顺序。披露为设计安排，读者实际见过什么须回读原文。未记录不等于没有发生，也不等于人物不知道。`,
			"### 硬状态",
			lines.join("\n") || (task.phase === "changes" ? "没有已声明的硬状态变化。" : "没有相关硬状态记录。"),
			"### 读者期待",
			contracts.join("\n") || (task.phase === "changes" ? "本幕没有相关读者期待变化。" : "没有相关读者期待。"),
		].join("\n\n"),
		artifacts: identities.map((identity) => ({ identity })),
		view: {
			kind: "state",
			id: target.id,
			phase: task.phase,
			...(subject ? { subject } : {}),
			storyBeatIds: prefix.map((beat) => beat.id),
		},
	};
}
