import { sha256Buffer } from "@suiming/story";
import { ArtifactError } from "./errors.js";
import type { OpenPackageFile } from "./open-package.js";
import {
	classifyOpenStoryDirectoryFile,
	type OpenStoryDirectoryScan,
	unrecognizedPaths,
} from "./open-story-directory.js";

export interface ObservedWrite {
	path: string;
	/** 首次修改之前与最后一次写入之后的原文摘要，null 表示文件不存在。 */
	before: string | null;
	after: string | null;
}

export interface CheckoutSelection {
	/** 省略两项是作者显式采用整个目录。指定路径时只采用这些文件，空数组永远不代表全部。 */
	paths?: readonly string[];
	/** 比较页选中的文件必须与作者核对时的字节一致，删除文件用 null。 */
	selected?: readonly { path: string; sha256: string | null }[];
	/** 只有这些写入来自当前对话。读取过、在同一目录中或同时变脏都不构成授权。 */
	writes?: readonly ObservedWrite[];
}

function digest(file: OpenPackageFile | undefined): string | null {
	return file ? sha256Buffer(file.bytes) : null;
}

/** 在版本文件上覆盖选中内容。未选的草稿不会参与校验，也不会被同步回工作目录。 */
export function selectCheckout(
	base: readonly OpenPackageFile[],
	scan: OpenStoryDirectoryScan,
	selection: CheckoutSelection,
) {
	const unknown = unrecognizedPaths(scan.ignored);
	if (selection.paths === undefined && selection.writes === undefined && selection.selected === undefined)
		return { files: scan.files, unknown, remaining: [] as string[] };
	const before = new Map(base.map((f) => [f.path, f]));
	const after = new Map(scan.files.map((f) => [f.path, f]));
	const writes = new Map(selection.writes?.map((w) => [w.path, w]));
	const reviewed = new Map(selection.selected?.map((item) => [item.path, item.sha256]));
	const selected = new Set(selection.selected ? reviewed.keys() : (selection.paths ?? writes.keys()));
	for (const path of selected) {
		const kind = classifyOpenStoryDirectoryFile(path);
		if (kind !== "story") {
			// 辅助文件照常随工具结果说明，不让它们进入作品。
			if (selection.selected === undefined && selection.paths === undefined && kind === "repository-auxiliary") {
				selected.delete(path);
				continue;
			}
			throw new ArtifactError("invalid_story_path", `${path} 不是可采用的作品路径`);
		}
		const current = digest(after.get(path));
		if (reviewed.has(path) && current !== reviewed.get(path))
			throw new ArtifactError("checkout_selection_changed", `${path} 在选中后又有修改，请重新核对并勾选。`);
		const original = digest(before.get(path));
		const write = writes.get(path);
		if (!write && original === null && current === null)
			throw new ArtifactError("artifact_not_found", `找不到要采用的文件 ${path}`);
		// 如果内容已经在版本里，不会再次写入。明确指定路径可以纳入原先的手改，仍不能夹带写完后的变化。
		if (
			write &&
			current !== original &&
			(current !== write.after || (selection.paths === undefined && original !== write.before))
		)
			throw new ArtifactError(
				"checkout_selection_changed",
				`${path} 含有这次写入以外的修改，请重新读取并核对。只采用本次改动可用定点改稿，确认要一同采用整份文件后再显式指定路径。`,
			);
	}
	const remaining = [...new Set([...before.keys(), ...after.keys()])].filter(
		(path) => !selected.has(path) && digest(before.get(path)) !== digest(after.get(path)),
	);
	return {
		files: [
			...base.filter((file) => !selected.has(file.path)),
			...scan.files.filter((file) => selected.has(file.path)),
		],
		unknown: unknown.filter((path) => selected.has(path)),
		remaining: [...remaining, ...unknown.filter((path) => !selected.has(path))].sort(),
	};
}
