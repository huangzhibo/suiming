import type { ChangePreview, PassageEdit, StoryChange } from "@suiming/sdk";
import { renderTextIndex, sha256Buffer, sha256Hex } from "@suiming/story";
import { diffLines } from "diff";
import { candidateFromStoryFiles, changeOperationsBetween } from "./change-operations.js";
import { ArtifactError } from "./errors.js";
import type { OpenPackageFile } from "./open-package.js";
import { classifyOpenStoryDirectoryFile, mediaTypeForPath } from "./open-story-directory.js";
import { chaptersOf } from "./story-design-validator.js";
import type { ArtifactCandidate } from "./types.js";

/** 操作编号可能来自外部命令行，git trailer 只写固定长度的摘要。 */
export const changeReceiptId = (commandId: string) => `change_${sha256Hex(commandId)}`;

const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const encoder = new TextEncoder();
type Files = Map<string, OpenPackageFile>;
const byPath = (files: readonly OpenPackageFile[]): Files => new Map(files.map((file) => [file.path, file]));
const digest = (file?: OpenPackageFile) => file && sha256Buffer(file.bytes);

function content(files: Files, path: string): string | null {
	const file = files.get(path);
	if (!file) return null;
	try {
		return decoder.decode(file.bytes);
	} catch {
		throw new ArtifactError("invalid_story_text", `${path} 无法按 UTF-8 原文修改`);
	}
}
function conflict(path: string, reason: string): never {
	throw new ArtifactError(
		"change_conflict",
		`${path} ${reason}。请对照已采用的版本与当前工作稿，重新定位要改的原文。`,
	);
}
function writable(path: string) {
	if (
		classifyOpenStoryDirectoryFile(path) !== "story" ||
		path.startsWith("release/") ||
		path.endsWith("/original.bin")
	)
		throw new ArtifactError("invalid_story_path", `${path} 不能作为改稿文本`);
}

function locate(path: string, text: string, quote: string) {
	const start = text.indexOf(quote);
	if (!quote || start < 0) conflict(path, "找不到指定原文");
	if (text.indexOf(quote, start + 1) >= 0) conflict(path, "指定原文出现多次，请多带几句上下文");
	const end = start + quote.length;
	const right = quote.endsWith("\n") ? end : text.indexOf("\n", end);
	return {
		start,
		end,
		paragraph: text.slice(
			start === 0 ? 0 : text.lastIndexOf("\n", start - 1) + 1,
			right === -1 ? text.length : right,
		),
	};
}

/** 同一文件的所有引文都在动笔前定位。倒序拼接，替换文本里的 $ 和别处的新句子都没有特殊含义。 */
function replace(path: string, edits: PassageEdit[], base: string | null, current: string | null, draft: boolean) {
	const first = edits[0];
	if (!first) conflict(path, "没有指定原文");
	if (first.original === null) {
		if (
			edits.length !== 1 ||
			base !== null ||
			current !== null ||
			first.replacement === null ||
			first.draft !== undefined
		)
			conflict(path, "新建文件的前提不成立");
		return first.replacement;
	}
	if (base === null || current === null) conflict(path, "需要修改的文件不存在");
	const spans = edits
		.map((edit) => {
			if (edit.original === null) conflict(path, "不能同时新建和改写同一份文件");
			const original = locate(path, base, edit.original);
			const given = draft ? edit.draft : undefined;
			const here = locate(path, current, given ?? edit.original);
			// 手改必须能放回原位。换入后仍然重复、前后还有同段改动、原句另在一处，都需要重读。
			if (given !== undefined && given !== edit.original) {
				const expected = base.slice(0, original.start) + given + base.slice(original.end);
				if (
					here.paragraph !== locate(path, expected, given).paragraph ||
					current.slice(0, here.start).includes(edit.original) ||
					current.slice(here.end).includes(edit.original)
				)
					conflict(path, "工作稿的对应文字不明确，请核对完整段落");
			} else if (here.paragraph !== original.paragraph) conflict(path, "原文所在段落已经变化");
			if (edit.replacement === null && (edit.original !== base || current !== (given ?? base) || edits.length !== 1))
				conflict(path, "删除文件需要核对完整原文");
			return { ...here, replacement: edit.replacement };
		})
		.sort((a, b) => b.start - a.start);
	let boundary = current.length;
	let result = current;
	for (const span of spans) {
		if (span.end > boundary) conflict(path, "指定的原文彼此重叠");
		if (span.replacement === null) return null;
		result = result.slice(0, span.start) + span.replacement + result.slice(span.end);
		boundary = span.start;
	}
	return result;
}

/** 逆向只取该版本真正改过的连续行。插回被删内容时借相邻原句定位，绝不模糊套用补丁。 */
function inverse(path: string, selected: string | null, parent: string | null, unchanged: boolean): PassageEdit[] {
	if (selected === null || parent === null || unchanged) return [{ path, original: selected, replacement: parent }];
	const parts = diffLines(selected, parent);
	const edits: PassageEdit[] = [];
	let i = 0;
	while (i < parts.length) {
		const part = parts[i] as (typeof parts)[number];
		if (!part.added && !part.removed) {
			i++;
			continue;
		}
		const previous = parts[i - 1]?.value;
		let original = "";
		let replacement = "";
		while (i < parts.length) {
			const p = parts[i] as (typeof parts)[number];
			if (p.added) replacement += p.value;
			else if (p.removed) original += p.value;
			else break;
			i++;
		}
		if (!original || selected.indexOf(original) !== selected.lastIndexOf(original)) {
			const next = parts[i]?.value.match(/^(?:\s*[^\n]+)(?:\n|$)/u)?.[0];
			const prev = previous?.match(/[^\n]+\s*$/u)?.[0];
			if (next) {
				original += next;
				replacement += next;
			} else if (prev) {
				original = prev + original;
				replacement = prev + replacement;
			} else conflict(path, "撤回时找不到可确认的位置");
		}
		edits.push({ path, original, replacement });
	}
	return edits;
}

function set(files: Files, path: string, text: string | null) {
	if (text === null) files.delete(path);
	else files.set(path, { path, mediaType: mediaTypeForPath(path), bytes: encoder.encode(text) });
}

function checkProtection(change: StoryChange, ...versions: Files[]) {
	for (const item of change.protect ?? []) {
		writable(item.path);
		for (const files of versions) {
			const text = content(files, item.path);
			if (
				text === null ||
				!(item.position === "end" ? text.trimEnd().endsWith(item.quote) : text.includes(item.quote))
			) {
				throw new ArtifactError(
					"protected_text_changed",
					`${item.path} 未能原样保留${item.position === "end" ? "末句" : "指定文字"}「${item.quote}」`,
				);
			}
		}
	}
}

/** 接手原稿也是一项可撤回的改稿。排入书末时以原目录为前提，不能挤掉作者刚加的一章。 */
function appendEdits(base: ArtifactCandidate, change: Extract<StoryChange, { kind: "append" }>): PassageEdit[] {
	const chapters = [...chaptersOf(base)];
	const ids = new Set(chapters.map((chapter) => chapter.id));
	const edits: PassageEdit[] = [];
	let serial = chapters.length;
	for (const input of change.chapters) {
		if (!input.text.trim()) throw new ArtifactError("empty_change", "正文不能只有空白");
		let id: string;
		do {
			id = `chapter-${String(++serial).padStart(4, "0")}`;
		} while (ids.has(id));
		ids.add(id);
		chapters.push({ id, beatIds: [], ...(input.title ? { title: input.title } : {}) });
		edits.push({ path: `text/${id}.md`, original: null, replacement: input.text });
	}
	const path = "text/index.yaml";
	edits.push({ path, original: content(byPath(base.artifacts), path), replacement: renderTextIndex(chapters) });
	return edits;
}

/** 已采用的稿子与作者手边的稿子各自套用同一项改动。只有前者进入版本，后者只用于安全写回。 */
export function planStoryChange(
	change: StoryChange,
	base: ArtifactCandidate,
	head: ArtifactCandidate,
	checkout: readonly OpenPackageFile[],
	parent?: ArtifactCandidate,
) {
	const basis = byPath(base.artifacts);
	const canon = byPath(head.artifacts);
	const working = byPath(checkout);
	const revised = new Map(canon);
	const draft = new Map(working);
	const grouped = new Map<string, PassageEdit[]>();
	if (change.kind !== "revert") {
		const required =
			change.kind === "append"
				? ["text/index.yaml", ...(basis.has("text/index.yaml") ? [] : ["outline/story/index.yaml"])]
				: (change.requires ?? []);
		for (const path of required) {
			const expected = digest(basis.get(path));
			if (
				(change.kind === "revise" && !expected) ||
				digest(canon.get(path)) !== expected ||
				digest(working.get(path)) !== expected
			)
				throw new ArtifactError("change_prerequisite_changed", `改稿依赖的 ${path} 不存在或已有改动，请重新核对`);
		}
		for (const edit of change.kind === "append" ? appendEdits(base, change) : change.edits) {
			const group = grouped.get(edit.path) ?? [];
			group.push(edit);
			grouped.set(edit.path, group);
		}
	} else {
		if (!parent) throw new ArtifactError("cannot_revert_genesis", "起始版本没有可以撤回的上一稿");
		const prior = byPath(parent.artifacts);
		for (const path of new Set([...basis.keys(), ...prior.keys()])) {
			const selected = digest(basis.get(path));
			if (selected === digest(prior.get(path))) continue;
			writable(path);
			grouped.set(
				path,
				inverse(
					path,
					content(basis, path),
					content(prior, path),
					selected === digest(canon.get(path)) && selected === digest(working.get(path)),
				),
			);
		}
	}
	const preview: ChangePreview = { headRevisionId: head.baseRevisionId, paths: [], keptDrafts: [], passages: [] };
	for (const [path, edits] of [...grouped].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
		writable(path);
		const original = content(basis, path);
		const current = content(canon, path);
		const target = replace(path, edits, original, current, false);
		const local = replace(path, edits, original, content(working, path), true);
		if (target === current) {
			if (local !== content(working, path)) conflict(path, "不能借空改动覆盖工作稿");
			continue;
		}
		set(revised, path, target);
		set(draft, path, local);
		if (target !== local) preview.keptDrafts.push(path);
		preview.paths.push(path);
		// 允许 Agent 按发现问题的顺序提出修改。交给作者时同一章按原文排列。
		if (original !== null && edits.length > 1)
			edits.sort((a, b) => original.indexOf(a.original ?? "") - original.indexOf(b.original ?? ""));
		for (const edit of edits)
			preview.passages.push({
				path,
				before: edit.original ?? "",
				...(edit.draft !== undefined && edit.draft !== edit.original ? { draft: edit.draft } : {}),
				after: edit.replacement ?? "",
			});
	}
	if (!preview.paths.length) throw new ArtifactError("empty_change", "这次改稿没有产生任何变化");
	checkProtection(change, basis, canon, working, revised, draft);
	const candidate = candidateFromStoryFiles(head.baseRevisionId, [...revised.values()]);
	// 先连读正文，再看支撑这些改动的设计。删除的章节沿用原稿顺序。
	const order = new Map<string, number>();
	for (const chapter of [...chaptersOf(candidate), ...chaptersOf(head)]) {
		const path = `text/${chapter.id}.md`;
		if (!order.has(path)) order.set(path, order.size);
	}
	preview.passages.sort((a, b) => (order.get(a.path) ?? order.size) - (order.get(b.path) ?? order.size));
	const changeSet = { baseRevisionId: head.baseRevisionId, operations: changeOperationsBetween(head, candidate) };
	return { candidate, preview, changeSet, after: [...draft.values()] };
}
