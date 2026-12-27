import type { StorySearchResult } from "@suiming/sdk";
import { useMutation } from "@tanstack/react-query";
import { ArrowDownWideNarrow, BookPlus, ChevronRight, ChevronsUpDown, Hash, LocateFixed, Search } from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { invoke } from "./bridge.js";
import {
	type Book,
	CANDIDATE_TITLE,
	CANDIDATE_VERSION,
	filePage,
	issuePage,
	KIND_LABEL,
	pageKind,
	pageTarget,
	type ReviewReport,
	reviewsFor,
	shortId,
	stripFrontmatter,
	versionPage,
} from "./model.js";
import { verdictLabel } from "./review-verdict.js";
import { focusNewSearchResult, navigateSearch } from "./search-keyboard.js";
import { Hint, OverflowHint, PanelToolbar, reviewCurrencyLabel, reviewLayerLabel, ToolButton } from "./ui-bits.js";
import { VersionPicker } from "./version-picker.js";
import type { ViewState } from "./view-state.js";
import { useWorkspace } from "./workspace-context.js";

export interface PaneProps {
	book: Book;
	reviews: ReviewReport[];
	view: ViewState;
	page: string;
	patch(partial: Partial<ViewState>): void;
	open(page: string, extra?: Partial<ViewState>): void;
}

const CONTRACT_MARK = "var(--amber)";
const REVIEW_MARK = "var(--purple)";
const Tools = ({ children }: { children: React.ReactNode }) => (
	<PanelToolbar className="justify-center">{children}</PanelToolbar>
);
const List = ({ children }: { children: React.ReactNode }) => (
	<div data-side-scroll="list" className="min-h-0 flex-1 overflow-auto px-2 pb-2">
		{children}
	</div>
);

const Head = ({ label, note }: { label: string; note: string }) => (
	<div className="group-head">
		<span>{label}</span>
		<span className="text-faint">{note}</span>
	</div>
);

/** 大纲：卷 → Beat，每行显示正文有无、承诺锚点与 Review evidence。 */
export function SpinePane({ book, reviews, view, page, patch, open }: PaneProps) {
	const { setChangeRequest } = useWorkspace();
	const volumes = book.data.volumes.length
		? book.data.volumes
		: [{ id: "all", title: "全部情节", beatIds: book.order }];
	const allOpen = volumes.every((volume) => view.openVols[volume.id] !== false);
	const index = book.data.files.find((file) => file.kind === "story-index" && file.namespace === "target");
	const current = book.byPath.get(pageKind(page) === "file" ? pageTarget(page) : page);
	// 与文件栏的「定位当前文件」一致：没有可定位的情节时禁用并说明，不点了没反应。
	const currentVolume = book.volumeOf(current?.localId ?? view.axisSelected);
	return (
		<>
			<Tools>
				<ToolButton
					label="定位当前情节"
					disabled={!currentVolume}
					disabledReason="当前页面不是某个情节，故事轴上也没有选中的情节"
					onClick={() => {
						const volume = currentVolume;
						if (volume) patch({ openVols: { ...view.openVols, [volume.id]: true } });
						requestAnimationFrame(() =>
							document
								.querySelector<HTMLElement>('[data-on="true"].beat-row')
								?.scrollIntoView({ block: "center" }),
						);
					}}
				>
					<LocateFixed />
				</ToolButton>
				<ToolButton
					label={allOpen ? "折叠全部卷" : "展开全部卷"}
					onClick={() => patch({ openVols: Object.fromEntries(volumes.map((volume) => [volume.id, !allOpen])) })}
				>
					<ChevronsUpDown />
				</ToolButton>
				<ToolButton
					label={view.showIds ? "隐藏标识符" : "显示标识符"}
					on={view.showIds}
					onClick={() => patch({ showIds: !view.showIds })}
				>
					<Hash />
				</ToolButton>
			</Tools>
			<List>
				<Button
					size="sm"
					variant="ghost"
					className="mb-1 w-full justify-start text-muted-foreground"
					onClick={() => setChangeRequest({ kind: "append", baseRevisionId: book.data.revisionId })}
				>
					<BookPlus />
					写正文或接入旧稿
				</Button>
				{book.data.textIndexError && (
					<p className="side-note text-amber">章节目录无法读取。{book.data.textIndexError}</p>
				)}
				{book.data.chapters && (
					<>
						<Head label="正文" note={String(book.chapters.length)} />
						{book.chapters.map(({ id, title }, i) => {
							const file = book.text(id);
							return (
								<button
									type="button"
									className="tree-row"
									key={id}
									data-page={file?.path}
									data-on={current?.localId === id}
									disabled={!file}
									onClick={() => file && open(file.path)}
								>
									<span className="w-5 shrink-0 text-right text-xs text-muted-foreground tabular-nums">
										{i + 1}
									</span>
									<span className="min-w-0 flex-1 truncate text-left">
										{title ?? file?.heading ?? book.beat(id)?.title ?? id}
									</span>
									{!file ? (
										<span className="text-xs text-muted-foreground">缺稿</span>
									) : file.dirty ? (
										<span className="text-xs text-amber">未提交</span>
									) : null}
								</button>
							);
						})}
						<button
							type="button"
							className="tree-row text-xs text-muted-foreground"
							onClick={() => open("text/index.yaml")}
						>
							章节目录 · index.yaml
						</button>
						{book.order.length > 0 && <Head label="情节" note={String(book.order.length)} />}
					</>
				)}
				{volumes
					.filter((volume) => !book.data.chapters || volume.beatIds.length)
					.map((volume) => {
						const isOpen = view.openVols[volume.id] !== false;
						const withText = volume.beatIds.filter((id) => book.textsForBeat(id).length).length;
						return (
							<div key={volume.id}>
								<Hint side="right" content={`${volume.title} · ${withText} / ${volume.beatIds.length} 有正文`}>
									<button
										type="button"
										className="tree-row"
										aria-expanded={isOpen}
										onClick={() => patch({ openVols: { ...view.openVols, [volume.id]: !isOpen } })}
									>
										<ChevronRight
											size={11}
											className={`shrink-0 text-muted-foreground ${isOpen ? "rotate-90" : ""}`}
										/>
										<span className="min-w-0 flex-1 truncate text-[12.5px] font-semibold">
											{volume.title}
										</span>
										<span className="text-[10.5px] text-faint tabular-nums">
											{withText} / {volume.beatIds.length}
										</span>
									</button>
								</Hint>
								{isOpen &&
									volume.beatIds.map((id) => {
										const beat = book.beat(id);
										const text = book.proseForBeat(id);
										const marks = [
											...book.links
												// advance 几乎每个 Beat 都有，标出来等于没标；左栏只标 open / resolve，完整锚点看故事轴。
												.filter(
													(link) =>
														link.from === beat?.path &&
														(link.key === "contracts.open" || link.key === "contracts.resolve"),
												)
												.map((link) => ({
													key: `${link.key}:${link.to}`,
													title: `${book.title(book.byPath.get(link.to))} · ${link.key === "contracts.open" ? "建立期待" : "回应期待"}`,
													color: CONTRACT_MARK,
													shape: "square" as const,
												})),
											// 只标锚到这一个 Beat 的报告；覆盖全书的设计审稿在故事轴上以区间表示，不在每行重复。
											...(beat
												? reviewsFor(book, reviews, beat.path)
														.filter(
															(report) =>
																new Set(report.paths.map((path) => book.byPath.get(path)?.localId))
																	.size === 1,
														)
														.map((report) => ({
															key: `review:${report.id}`,
															title: `审稿${verdictLabel(report.verdict)} · ${reviewCurrencyLabel(report.current)}`,
															color: REVIEW_MARK,
															shape: "tri" as const,
														}))
												: []),
										];
										const selected =
											pageKind(page) === "artifact" &&
											(page === beat?.path || (!book.independentChapters && page === text?.files[0]?.path));
										const current = view.axisSelected === id;
										return (
											<Hint
												side="right"
												content={[
													`${book.beatTitle(id)} · ${id}`,
													!beat
														? "故事目录里有这个情节，但找不到它的设计文件"
														: text
															? text.dirty
																? "正文有未提交修改"
																: text.state === "design-changed"
																	? "已有正文，设计已有更新"
																	: text.state === "unknown"
																		? "已提交正文，历史或当前设计无法解析，时效无法确认"
																		: "已提交正文"
															: "仅设计",
													...marks.map((mark) => mark.title),
												].join("\n")}
												key={id}
											>
												<button
													type="button"
													className="beat-row"
													data-on={selected}
													data-cur={current}
													aria-current={current ? "location" : undefined}
													data-page={beat?.path}
													onClick={() => beat && open(beat.path)}
													aria-disabled={!beat || undefined}
												>
													<span className={`h-4 w-0.5 rounded-[1px] ${current ? "bg-primary" : ""}`} />
													<span
														className={`size-[7px] rounded-full border-[1.5px] ${
															text
																? text.dirty
																	? "border-amber bg-white"
																	: text.state === "design-changed"
																		? "border-amber bg-[linear-gradient(90deg,var(--amber)_50%,var(--background)_50%)]"
																		: text.state === "unknown"
																			? "border-muted-foreground bg-muted-foreground"
																			: "border-success bg-success"
																: "border-faint"
														}`}
													/>
													<span className={`truncate text-[12.5px] ${beat ? "" : "text-faint"}`}>
														{view.showIds ? id : book.beatTitle(id)}
													</span>
													<span className="flex items-center gap-[3px]">
														{marks.map((mark) =>
															mark.shape === "tri" ? (
																<span
																	key={mark.key}
																	aria-hidden
																	className="tri"
																	style={{ borderBottomColor: mark.color }}
																/>
															) : (
																<span
																	key={mark.key}
																	aria-hidden
																	className="block size-[7px] rounded-[2px]"
																	style={{ background: mark.color }}
																/>
															),
														)}
													</span>
												</button>
											</Hint>
										);
									})}
							</div>
						);
					})}
				{!book.data.chapters && volumes.every((volume) => volume.beatIds.length === 0) && (
					<p className="side-note">可以直接写正文、接入旧稿，或告诉 Agent 想写怎样的故事。</p>
				)}
				{book.data.derivedError && (
					<p className="side-note text-amber">正文时效无法从版本历史派生：{book.data.derivedError}</p>
				)}
				{book.data.storyIndexError && (
					<p className="side-note text-amber">
						index.yaml 无法解析，以上按文件顺序列出；Checker 会在检查时报错：{book.data.storyIndexError}
					</p>
				)}
				{index && (
					<button
						type="button"
						className="tree-row mt-2 text-muted-foreground"
						data-on={page === index.path}
						data-page={index.path}
						onClick={() => open(index.path)}
					>
						<span className="min-w-0 flex-1 truncate text-[12px]">目录 · index.yaml</span>
					</button>
				)}
			</List>
		</>
	);
}

const ID_GROUPS: [string, string][] = ["character", "story-contract", "place", "resource", "world"].map((kind) => [
	kind,
	KIND_LABEL[kind] ?? kind,
]);
/** 身份：人物、承诺、地点、资源、世界；计数是全书范围内引用它的 Beat 数。 */
export function IdsPane({ book, view, page, patch, open }: PaneProps) {
	const byCount = view.idsByCount;
	const setByCount = (idsByCount: boolean) => patch({ idsByCount });
	const allOpen = ID_GROUPS.every(([kind]) => view.openGroups[kind]);
	return (
		<>
			<Tools>
				<ToolButton
					label={byCount ? "恢复默认排序" : "按引用数排序"}
					on={byCount}
					onClick={() => setByCount(!byCount)}
				>
					<ArrowDownWideNarrow />
				</ToolButton>
				<ToolButton
					label={allOpen ? "折叠全部分类" : "展开全部分类"}
					onClick={() => patch({ openGroups: Object.fromEntries(ID_GROUPS.map(([kind]) => [kind, !allOpen])) })}
				>
					<ChevronsUpDown />
				</ToolButton>
				{view.axisRange && (
					<span className="ml-1.5 truncate text-[11px] text-amber-ink">
						区间 {view.axisRange.start.replace("beat-", "")} → {view.axisRange.end.replace("beat-", "")}
					</span>
				)}
			</Tools>
			<List>
				{ID_GROUPS.map(([kind, label]) => {
					const isOpen = !!view.openGroups[kind];
					const files = book.data.files.filter((file) => file.kind === kind && file.namespace === "target");
					const items = files.map((file) => {
						if (kind === "story-contract") {
							const state = book.contractState(file.localId, book.order.length - 1);
							return {
								file,
								meta: state.label,
								color:
									state.opened && !state.resolved
										? CONTRACT_MARK
										: state.resolved
											? "var(--success)"
											: "var(--faint)",
								count: state.opened ? 1 : 0,
							};
						}
						// 故事轴刷选了区间就数区间内的引用，否则数全书范围内的。
						const count = view.axisRange
							? book.refCountInRange(
									file.path,
									book.ordinal(view.axisRange.start),
									book.ordinal(view.axisRange.end),
								)
							: book.refCountInRange(file.path, 0, book.order.length - 1);
						return {
							file,
							meta: count ? `${count} 个情节` : "—",
							color: count ? "var(--success)" : "#d4d4d8",
							count,
						};
					});
					if (byCount) items.sort((a, b) => b.count - a.count);
					return (
						<div key={kind}>
							<button
								type="button"
								className="tree-row"
								aria-expanded={isOpen}
								onClick={() => patch({ openGroups: { ...view.openGroups, [kind]: !isOpen } })}
							>
								<ChevronRight
									size={11}
									className={`shrink-0 text-muted-foreground ${isOpen ? "rotate-90" : ""}`}
								/>
								<span className="flex-1 text-[12.5px] font-semibold">{label}</span>
								<span className="text-[10.5px] text-faint">{files.length}</span>
							</button>
							{isOpen &&
								items.map(({ file, meta, color, count }) => (
									<button
										type="button"
										key={file.path}
										className="tree-row gap-2 pl-[21px]"
										data-on={page === file.path}
										data-page={file.path}
										onClick={() => open(file.path)}
									>
										<span className={`min-w-0 flex-1 truncate text-[12.5px] ${count ? "font-medium" : ""}`}>
											{book.title(file)}
										</span>
										<span className="text-[10.5px] whitespace-nowrap tabular-nums" style={{ color }}>
											{meta}
										</span>
									</button>
								))}
						</div>
					);
				})}
				<p className="side-note">计数是{view.axisRange ? "故事轴选中区间里" : "全书"}引用它的情节数。</p>
			</List>
		</>
	);
}

/** 材料：创作意图、原作、参考资料、审稿与版本。 */
export function SourcesPane({ book, reviews, page, open }: PaneProps) {
	const target = book.data.files.filter((file) => file.namespace === "target");
	const intents = target.filter((file) => file.kind === "intent");
	const sources = [...new Set(book.data.files.filter((file) => file.namespace !== "target").map((f) => f.namespace))];
	const references = target.filter((file) => file.kind.startsWith("reference-") || file.kind === "style-evidence");
	const currentVersion = pageKind(page) === "version" ? pageTarget(page) : "";
	const issue = pageKind(page) === "issue" ? pageTarget(page) : "";
	const activePath = pageKind(page) === "file" ? pageTarget(page) : page;
	const item = (key: string, on: boolean, title: string, meta: string, onClick: () => void) => (
		<OverflowHint key={key} content={`${title}\n${meta}`} side="right">
			<button type="button" data-page={key} className="item-btn" data-on={on} onClick={onClick}>
				<span className={`truncate text-[12.5px] ${on ? "font-semibold" : ""}`}>{title}</span>
				{meta && <span className="text-[11px] text-muted-foreground">{meta}</span>}
			</button>
		</OverflowHint>
	);

	return (
		<>
			{/* 空工具行只为与其它侧栏对齐；创作意图就列在下面第一组，原来这里另有一个只开第一份意图的按钮。 */}
			<Tools>{null}</Tools>
			<List>
				<Head label="创作意图" note={intents.length ? "" : "尚无"} />
				{intents.map((file) =>
					item(file.path, page === file.path, book.title(file), `${file.codePoints.toLocaleString()} 字`, () =>
						open(file.path),
					),
				)}
				<Head label="原作" note={sources.length ? `${sources.length} 份` : "无"} />
				{sources.map((sourceId) => {
					const files = book.data.files.filter((file) => file.namespace === sourceId);
					const first = files.find((file) => file.kind === "story-index") ?? files[0];
					return item(
						first?.path ?? sourceId,
						files.some((file) => file.path === activePath),
						sourceId,
						`${files.length} 个抽取文件`,
						() => first && open(first.path),
					);
				})}
				{sources.length === 0 && <p className="side-note">没有导入原作。</p>}
				<Head label="参考资料" note="" />
				{references.map((file) =>
					item(file.path, page === file.path, book.title(file), KIND_LABEL[file.kind] ?? file.kind, () =>
						open(file.path),
					),
				)}
				<Head label="审稿" note="" />
				{reviews.map((report) =>
					item(
						issuePage(report.id),
						issue === report.id,
						`审稿 ${shortId(report.id)}`,
						`${reviewLayerLabel(report.layer)} · ${verdictLabel(report.verdict)} · ${reviewCurrencyLabel(report.current)} · ${report.findings.length} 条意见`,
						() => open(issuePage(report.id)),
					),
				)}
				{reviews.length === 0 && <p className="side-note">还没有审稿。</p>}
				<Head label="版本" note={`当前 ${book.headLabel}`} />
				{book.data.dirty &&
					item(
						CANDIDATE_VERSION,
						currentVersion === "candidate",
						CANDIDATE_TITLE,
						`${book.data.files.filter((file) => file.dirty).length} 个文件与 ${book.headLabel} 不同`,
						() => open(CANDIDATE_VERSION),
					)}
				{book.data.revisions
					.slice(-10)
					.reverse()
					.map((revision) =>
						item(
							versionPage(revision.id),
							currentVersion === revision.id,
							`${book.revisionLabel(revision.id)} · ${shortId(revision.id)}`,
							revision.id === book.data.revisionId ? "当前" : "",
							() => open(versionPage(revision.id)),
						),
					)}
				{book.data.revisions.length > 10 && (
					<div className="px-2 py-1">
						<VersionPicker
							book={book}
							selected={currentVersion}
							label={`查找全部 ${book.data.revisions.length} 个版本`}
							name="查找历史版本"
							onSelect={(id) => open(versionPage(id))}
						/>
					</div>
				)}
			</List>
		</>
	);
}

type Passage = StorySearchResult["hits"][number];

function preview(hit: Passage) {
	const text = Array.from(hit.excerpt);
	const focus = (hit.range?.start ?? hit.excerptRange.start) - hit.excerptRange.start;
	const start = Math.max(0, focus - 20);
	return (
		(start ? "…" : "") +
		text
			.slice(start, start + 100)
			.join("")
			.trim() +
		(start + 100 < text.length ? "…" : "")
	);
}

/** 标题和路径只在前端匹配。原文与情节按需发起，不在每次输入或刷新工作区时索引全书。 */
export function SearchPane({
	book,
	page,
	open,
	query,
	setQuery,
}: PaneProps & { query: string; setQuery(value: string): void }) {
	const { layout, projectId, setNotice } = useWorkspace();
	const [rerank, setRerank] = useState(false);
	const search = useMutation({
		mutationFn: (mode: "literal" | "hybrid") =>
			invoke("read.search", {
				query: mode === "literal" ? query : query.trim(),
				kinds: ["story-text"],
				mode,
				...(mode === "hybrid" && rerank ? { rerank } : {}),
				limit: 12,
				expectedProjectId: projectId,
			}),
		retry: false,
	});
	const result =
		search.data?.query === (search.variables === "literal" ? query : query.trim()) ? search.data : undefined;
	const reveal = async (hit: Passage) => {
		try {
			const file = await invoke("workspace.file.read", { path: hit.path, expectedProjectId: projectId });
			if (file.sha256 !== hit.contentSha256) throw new Error("原文已变化，请重新搜索");
			if (layout.documents[hit.path] && layout.documents[hit.path]?.content !== file.content)
				throw new Error("这章还有未保存的修改，命中来自磁盘上的工作稿。");
			const prefix = Array.from(file.content).slice(0, hit.excerptRange.start).join("");
			const sourceStart = prefix.length - (file.content.length - stripFrontmatter(file.content).length);
			const offset = Array.from(hit.excerpt)
				.slice(0, (hit.range?.start ?? hit.excerptRange.start) - hit.excerptRange.start)
				.join("").length;
			open(filePage(hit.path), {
				edit: "read",
				beatView: "text",
				reveal: { id: crypto.randomUUID(), path: hit.path, quote: hit.excerpt, sourceStart, offset },
			});
		} catch (error) {
			setNotice({ tone: "warn", text: error instanceof Error ? error.message : String(error) });
		}
	};
	const needle = query.trim().toLowerCase();
	const files = book.data.files.filter((file) => file.kind !== "story-index");
	const [expanded, setExpanded] = useState({ query, limit: 60 });
	const limit = expanded.query === query ? expanded.limit : 60;
	const matches = needle
		? files.filter((file) => `${book.title(file)} ${file.localId} ${file.path}`.toLowerCase().includes(needle))
		: files.slice(0, 12);
	const results = matches.slice(0, limit);
	return (
		<div className="flex min-h-0 flex-1 flex-col" data-search>
			<PanelToolbar className="gap-2 px-2.5">
				<div className="flex h-7 flex-1 items-center gap-1.5 rounded-md border bg-white px-2 text-faint">
					<Search className="size-[12px]" />
					<Input
						aria-label="搜索作品"
						data-search-input
						onKeyDown={navigateSearch}
						placeholder="搜标题、原句或情节…"
						value={query}
						autoFocus
						className="h-6 min-w-0 flex-1 border-0 bg-transparent px-0 text-xs shadow-none focus-visible:ring-0"
						onChange={(event) => {
							search.reset();
							setQuery(event.target.value);
						}}
					/>
				</div>
			</PanelToolbar>
			{needle && (
				<div className="flex items-center gap-2 px-2.5 pb-2">
					<Button
						size="xs"
						variant="outline"
						className="flex-1"
						disabled={search.isPending}
						onClick={() => search.mutate("literal")}
					>
						查原句
					</Button>
					<Button
						size="xs"
						variant="outline"
						className="flex-1"
						disabled={search.isPending}
						onClick={() => search.mutate("hybrid")}
					>
						找情节
					</Button>
					<Hint side="bottom" content="仅用于找情节。用本地模型逐段比较候选，会增加等待时间。">
						<Label className="gap-1 text-xs text-muted-foreground">
							<Switch size="sm" checked={rerank} disabled={search.isPending} onCheckedChange={setRerank} />
							精排
						</Label>
					</Hint>
				</div>
			)}
			<List>
				{search.isPending && (
					<p className="side-note" role="status">
						{search.variables === "literal"
							? "正在查找原句…"
							: rerank
								? "正在本机查找并精排…"
								: "正在查找，首次在本机处理正文需要一些时间…"}
					</p>
				)}
				{search.error && (
					<p className="side-note" role="alert">
						{search.error.message}
					</p>
				)}
				{result && (
					<>
						<Head label="已保存的工作稿" note={`${result.hits.length} 段`} />
						<p className="side-note" role="status">
							{result.semantic === "unavailable"
								? "本地语义模型不可用，仅按词查找。"
								: result.semantic === "used"
									? "含本地语义。相似段落可能无关，请回看原文。"
									: search.variables === "literal"
										? "按原句查找。"
										: "暂无可检索的正文。"}
							{result.rerank === "used" && "已用本地精排。"}
							{result.rerank === "unavailable" && "本地精排不可用，保留原排序。"}
							{result.rerank === "skipped" && "可比较的片段不足，已跳过精排。"}
						</p>
						{result.hits.map((hit) => {
							const file = book.byPath.get(hit.path);
							return (
								<Hint
									key={`${hit.path}:${hit.range?.start ?? hit.excerptRange.start}`}
									side="right"
									content={
										<span className="block max-w-sm whitespace-pre-line break-words text-xs leading-relaxed">
											{hit.excerpt.trim()}
										</span>
									}
								>
									<button
										type="button"
										className="item-btn"
										data-story-hit
										data-search-result
										onKeyDown={navigateSearch}
										onClick={() => void reveal(hit)}
									>
										<span className="truncate text-xs font-medium">
											{file ? book.title(file) : hit.identity.localId}
											{hit.range &&
												result.hits.some((other) => other !== hit && other.path === hit.path) && (
													<span className="ml-1 text-muted-foreground">· 位置 {hit.range.start + 1}</span>
												)}
										</span>
										<span className="line-clamp-3 text-xs leading-relaxed text-muted-foreground">
											{preview(hit)}
										</span>
									</button>
								</Hint>
							);
						})}
						{!result.hits.length && <p className="side-note">没有找到对应的原文。</p>}
					</>
				)}
				{(!result || matches.length > 0) && (
					<div className="group-head">
						<span>
							{needle && "标题和路径 · "}
							{results.length < matches.length
								? `已显示 ${results.length} / ${matches.length} 个结果`
								: `${results.length} 个结果`}
							{!needle && " · 输入关键词查找全部作品"}
						</span>
					</div>
				)}
				{results.map((file) => (
					<button
						type="button"
						key={file.path}
						className="item-btn"
						data-on={page === file.path}
						data-page={file.path}
						data-search-result
						onKeyDown={navigateSearch}
						onClick={() => open(file.path, file.kind === "story-beat" ? { beatView: "design" } : undefined)}
					>
						<span className="truncate text-[12.5px]">{book.title(file)}</span>
						<span className="truncate text-[11px] text-muted-foreground">{file.path}</span>
					</button>
				))}
				{results.length < matches.length && (
					<Button
						variant="outline"
						size="sm"
						className="mt-3"
						onClick={(event) => {
							setExpanded({ query, limit: limit + 60 });
							focusNewSearchResult(event.currentTarget, results.length + (result?.hits.length ?? 0));
						}}
					>
						显示更多结果
					</Button>
				)}
				{needle && !result && !search.isPending && results.length === 0 && (
					<p className="side-note">标题和路径中没有「{query}」。</p>
				)}
			</List>
		</div>
	);
}
