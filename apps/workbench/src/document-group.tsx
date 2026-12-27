import { CircleAlert, MessageSquarePlus, Save, X } from "lucide-react";
import { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverDescription, PopoverTitle, PopoverTrigger } from "@/components/ui/popover";
import { paragraphSpans } from "./anchors.js";
import { StoryAxis } from "./axis/StoryAxis.js";
import { invoke } from "./bridge.js";
import { CheckPage } from "./check-page.js";
import type { ComparisonController, ComparisonStatus } from "./code-editor.js";
import { ComparisonActions, ComparisonBaseline, ComparisonOptions } from "./comparison-controls.js";
import { hasDocumentDraft } from "./document-navigation.js";
import { DocumentToolbar } from "./document-toolbar.js";
import { EmptyPage } from "./empty-page.js";
import { Markdown } from "./markdown.js";
import { CANDIDATE_VERSION, pageTarget, stripFrontmatter } from "./model.js";
import { NavigationSurface } from "./navigation-surface.js";
import { ArtifactPage, IssuePage, VersionPage } from "./pages.js";
import { captureReadingSelection, readingBlock, restoreReadingSelection } from "./reading-selection.js";
import { type ReadingEditAnchor, SelectionBar } from "./selection-bar.js";
import { TabStrip } from "./tab-strip.js";
import { Hint, ToolButton } from "./ui-bits.js";
import { UnsavedChangesDialog } from "./unsaved-changes-dialog.js";
import { useCurrentDocument } from "./use-current-document.js";
import { useDocumentEditing } from "./use-document-editing.js";
import { useWorkspaceGroup } from "./use-workspace-group.js";
import {
	EMPTY_PAGE,
	historyMove,
	type PageState,
	pageState,
	patchView,
	type ReadingSelection,
	resolveComparisonLayout,
	resolveOpening,
} from "./view-state.js";
import { useWorkspace } from "./workspace-context.js";
import {
	closeWorkspaceTab,
	closingDraftPaths,
	groupView,
	mergeGroup,
	openComparison,
	splitGroup,
	updateGroup,
} from "./workspace-layout.js";

const CodeEditor = lazy(() => import("./code-editor.js"));

/** 一个文档窗格：标签栏、文档区，以及关闭有未保存修改的标签时的确认框。分屏时每格一个。 */
export function DocumentGroup({ groupId, first, last }: { groupId: string; first: boolean; last: boolean }) {
	const {
		layout,
		editorHistory,
		setLayout,
		settingsOpen,
		helpOpen,
		setHelpOpen,
		setPanePriority,
		error,
		setError,
		notice,
		setNotice,
		busy,
	} = useWorkspace();
	const workspace = useWorkspaceGroup(groupId);
	const {
		group,
		state,
		setView,
		layoutLive,
		live,
		view,
		patch,
		selectedText,
		selPara,
		setSelectedText,
		setSelPara,
		gesture,
		conversation,
		draftKey,
		composer,
		addReference,
		projection,
		directory,
		shown,
		reviews,
		reviewsLoading,
		book,
		refresh,
		showLeft,
		showRight,
		act,
		open,
		showAgent,
		observe,
		locate,
	} = workspace;
	const currentDocument = useCurrentDocument({ state, view, shown, book, setView });
	const {
		tab,
		page,
		kind,
		rawPath,
		file,
		isBeat,
		textPath,
		editPath,
		primary,
		secondary,
		committed,
		comparisonLoading,
		comparisonError,
		comparisonOriginal,
		saved,
		buffer,
		changed,
		anyChanged,
		conflict,
		missingFile,
		rawFile,
		fileDiagnostic,
		editable,
		contentFor,
		discard,
	} = currentDocument;
	const [closeRequest, setCloseRequest] = useState<{ tabId?: string; paths: string[] } | null>(null);
	const bodyRef = useRef<HTMLDivElement>(null);
	const mainRef = useRef<HTMLElement>(null);
	const {
		statusOpen,
		saveError,
		setSaveError,
		statusRef,
		changeStatusOpen,
		statusFinalFocus,
		rebase,
		savePath,
		save,
		updateBuffer,
		beginEdit,
		finishTask,
		documentProblem,
	} = useDocumentEditing(workspace, currentDocument, mainRef);

	const comparisonController = useRef<ComparisonController | null>(null);
	const [comparisonStatus, setComparisonStatus] = useState<ComparisonStatus | null>(null);
	const [comparisonWidth, setComparisonWidth] = useState(window.innerWidth);
	useEffect(() => {
		if ((kind !== "diff" && kind !== "version") || !mainRef.current) return;
		const observer = new ResizeObserver(([entry]) => setComparisonWidth(entry?.contentRect.width ?? 0));
		observer.observe(mainRef.current);
		return () => observer.disconnect();
	}, [kind]);
	const comparisonLayout = resolveComparisonLayout(view.diffLayout, comparisonWidth);
	useEffect(() => {
		if (!tab || !isBeat || !view.resolveContent || !secondary.isSuccess || secondary.isFetching) return;
		const content = state.documents[textPath]?.content ?? secondary.data.content;
		setView((current) => resolveOpening(current, tab.id, stripFrontmatter(content).trim().length > 0));
	}, [
		tab,
		isBeat,
		view.resolveContent,
		secondary.isSuccess,
		secondary.isFetching,
		secondary.data,
		state.documents,
		textPath,
		setView,
	]);

	const restoredFor = useRef("");
	const restoreKey = `${tab?.id}:${page}:${view.beatView}:${view.edit}`;
	const restoredReading = useRef<ReadingSelection | null>(null);
	const draggingSelection = useRef(false);
	const [readingTarget, setReadingTarget] = useState<
		(ReadingEditAnchor & { key: string; content: string; text: string }) | null
	>(null);
	const [hoveredBlock, setHoveredBlock] = useState<HTMLElement | null>(null);
	const readingEnabled = view.edit === "read" && editable && (kind === "artifact" || kind === "file");
	const reading =
		readingEnabled &&
		readingTarget?.key.startsWith(`${restoreKey}\n`) &&
		readingTarget.content === buffer &&
		readingTarget.scope.isConnected
			? readingTarget
			: undefined;
	// biome-ignore lint/correctness/useExhaustiveDependencies: live / layoutLive 是 useWorkspaceGroup 给的 ref，读的是事件发生那一刻的值，不该让 effect 随它重跑
	useEffect(() => {
		if (!mainRef.current || restoredFor.current === restoreKey) return;
		if (
			((kind === "artifact" || kind === "file") && primary.isLoading) ||
			(isBeat && secondary.isLoading) ||
			(kind === "empty" && directory.isLoading)
		)
			return;
		const frame = requestAnimationFrame(() => {
			for (const element of mainRef.current?.querySelectorAll<HTMLElement>("[data-scroll-key]") ?? []) {
				const position = view.scrolls[element.dataset.scrollKey ?? ""];
				if (position) {
					element.scrollTop = position.top;
					element.scrollLeft = position.left;
				}
			}
			const selection = live.current.tabs[live.current.active]?.location.proseSelection;
			if (bodyRef.current && selection) {
				restoredReading.current = selection;
				restoreReadingSelection(bodyRef.current, selection);
			}
			restoredFor.current = restoreKey;
		});
		return () => cancelAnimationFrame(frame);
	}, [restoreKey, kind, primary.isLoading, isBeat, secondary.isLoading, directory.isLoading, view.scrolls]);
	// 已采用的文字可能比章节查询先到。等目标原句在当前稿中唯一出现后，再走阅读态原有的段落定位。
	useEffect(() => {
		const reveal = view.reveal;
		if (!reveal || !("quote" in reveal) || view.edit !== "read" || editPath !== reveal.path || !reveal.quote) return;
		const body = stripFrontmatter(buffer);
		const start = reveal.sourceStart ?? body.indexOf(reveal.quote);
		if (start < 0 || !body.startsWith(reveal.quote, start)) return;
		if (reveal.sourceStart === undefined && start !== body.lastIndexOf(reveal.quote)) return;
		const span = paragraphSpans(body).find((p) => p.end >= start + reveal.offset);
		if (!span) return;
		const frame = requestAnimationFrame(() => {
			const paragraph = bodyRef.current?.querySelector<HTMLElement>(`.prose-text p[data-index="${span.index}"]`);
			if (!paragraph) return;
			paragraph.scrollIntoView({ block: "center" });
			patch({ selPara: span.index, reveal: null });
		});
		return () => cancelAnimationFrame(frame);
	}, [view.reveal, view.edit, editPath, buffer, patch]);
	const selectReadingText = useCallback(
		(selection: Selection, focusInput = false) => {
			const body = bodyRef.current;
			if (!readingEnabled || !body || selection.isCollapsed || !selection.rangeCount) return;
			const offsets = captureReadingSelection(body, selection);
			const scope = offsets && body.querySelectorAll<HTMLElement>("[data-prose]")[offsets.scope];
			if (!offsets || !scope) return;
			const restored = restoredReading.current;
			restoredReading.current = null;
			if (
				!focusInput &&
				restored?.scope === offsets.scope &&
				restored.anchor === offsets.anchor &&
				restored.focus === offsets.focus
			)
				return;
			const text = selection.toString();
			const selectedText = text.slice(0, 12000);
			if (!selectedText.trim()) return;
			const range = selection.getRangeAt(0).cloneRange();
			const parent = (node: Node) => (node instanceof Element ? node : node.parentElement);
			const paragraph = parent(range.startContainer)?.closest("p[data-index]");
			const selPara =
				paragraph && paragraph === parent(range.endContainer)?.closest("p[data-index]")
					? Number(paragraph.getAttribute("data-index"))
					: -1;
			patch({ selectedText, proseSelection: offsets, selPara, reveal: null });
			const key = `${restoreKey}\n${offsets.scope}:${offsets.anchor}:${offsets.focus}`;
			setReadingTarget((current) =>
				!focusInput && current?.key === key && current.scope === scope && current.content === buffer
					? current
					: {
							key,
							content: buffer,
							text: focusInput ? text : selectedText,
							range,
							scope,
							boundary: body,
							focusInput,
						},
			);
		},
		[readingEnabled, patch, restoreKey, buffer],
	);
	useEffect(() => {
		const onSelect = () => {
			if (!readingEnabled || draggingSelection.current) return;
			const selection = window.getSelection();
			if (!selection) return;
			if (!selection.isCollapsed) selectReadingText(selection);
			else if (
				selection.anchorNode &&
				bodyRef.current?.contains(selection.anchorNode) &&
				!document.activeElement?.closest("[data-reading-edit]")
			) {
				setReadingTarget(null);
				patch({ selectedText: "", proseSelection: null, selPara: -1 });
			}
		};
		const endDrag = () => {
			if (!draggingSelection.current) return;
			draggingSelection.current = false;
			onSelect();
		};
		document.addEventListener("selectionchange", onSelect);
		document.addEventListener("pointerup", endDrag);
		document.addEventListener("pointercancel", endDrag);
		return () => {
			document.removeEventListener("selectionchange", onSelect);
			document.removeEventListener("pointerup", endDrag);
			document.removeEventListener("pointercancel", endDrag);
		};
	}, [readingEnabled, selectReadingText, patch]);

	const go = (direction: "back" | "forward") =>
		setView((v) =>
			historyMove(v, direction, !!v.tabs[v.active] && hasDocumentDraft(book, v.tabs[v.active]?.location, v)),
		);
	const activate = (index: number) => setView((v) => ({ ...v, active: index }));
	const remove = (id: string) => setLayout((current) => closeWorkspaceTab(current, group, id));
	const closeTab = (index: number) => {
		const v = live.current;
		const closing = v.tabs[index];
		if (!closing) return;
		const paths = closingDraftPaths(layoutLive.current, book, closing.id);
		if (paths.length) setCloseRequest({ tabId: closing.id, paths });
		else remove(closing.id);
	};
	const newTab = () => open(EMPTY_PAGE, {}, { newTab: true });

	const finishClose = () => {
		const id = closeRequest?.tabId;
		if (id) remove(id);
		else
			patch({
				edit: "read",
				targetPath: "",
			});
		setCloseRequest(null);
	};
	useEffect(() => {
		const key = (event: KeyboardEvent) => {
			if (
				groupId !== layout.activeGroup ||
				event.isComposing ||
				closeRequest ||
				settingsOpen ||
				helpOpen ||
				document.querySelector('[role="dialog"]:not([data-closed]), [role="menu"]:not([data-closed])')
			)
				return;
			if ((event.metaKey || event.ctrlKey) && event.key === "t") {
				event.preventDefault();
				newTab();
			}
			if ((event.metaKey || event.ctrlKey) && event.key === "w") {
				event.preventDefault();
				closeTab(view.active);
			}
			if ((event.metaKey || event.ctrlKey) && event.key === "s") {
				event.preventDefault();
				if (changed) void save();
			}
			if ((event.metaKey || event.ctrlKey) && event.key === "e" && editable && kind !== "diff") {
				event.preventDefault();
				if (view.edit === "read") beginEdit(editPath);
				else finishTask();
			}
			if ((event.metaKey || event.ctrlKey) && event.key === "k") {
				event.preventDefault();
				setPanePriority("left");
				patch({ side: "search", sideOpen: true });
				requestAnimationFrame(() =>
					document.querySelector<HTMLInputElement>("#workbench-left [data-search-input]")?.focus(),
				);
			}
			if (event.key === "Escape") {
				setSelectedText("");
				setSelPara(-1);
			}
		};
		window.addEventListener("keydown", key);
		return () => window.removeEventListener("keydown", key);
	});

	const beginDiff = (path: string, external = false) =>
		setLayout((current) =>
			openComparison(current, group, path, external ? null : (shown?.revisionId ?? null), external),
		);

	// 外壳只在作品读到之后才画出各窗格，这里只是让类型收窄。
	if (!shown || !book) return null;
	const data = shown;
	const viewport = bodyRef.current;
	const block = readingEnabled && !reading && viewport?.contains(hoveredBlock) ? hoveredBlock : null;
	const blockBox = block?.getBoundingClientRect();
	const viewportBox = blockBox && viewport?.getBoundingClientRect();
	const reviewFile = kind === "artifact" && file?.kind === "review" && !file.dirty && !changed;
	const loadingReview = reviewFile && reviewsLoading;
	const report = reviews.find((item) =>
		kind === "issue" ? item.id === pageTarget(page) : reviewFile && item.path === rawPath,
	);
	const textCount = book.chapters.filter(({ id }) => book.text(id)).length;
	const dirtyCount = data.files.filter((item) => item.dirty).length;
	const feedback =
		groupId === layout.activeGroup && !closeRequest
			? error ||
				(typeof notice === "object" ? notice.text : notice) ||
				(projection.error ? `作品暂时无法解析，请在文件树中修复：${projection.error.message}` : "")
			: "";
	const documentActions = (
		<>
			{documentProblem && (
				<Popover open={statusOpen} onOpenChange={(on, details) => changeStatusOpen(on, details.reason)}>
					<Hint content={`${documentProblem} · 查看处理方式`}>
						<PopoverTrigger render={<Button variant="ghost" size="xs" aria-label={documentProblem} />}>
							<CircleAlert className="size-4 text-amber" />
							<span className="document-status-label">{documentProblem}</span>
						</PopoverTrigger>
					</Hint>
					<PopoverContent
						ref={statusRef}
						initialFocus={(interaction) => interaction === "keyboard" || interaction === ""}
						align="end"
						className="w-80 max-w-[calc(100vw-24px)] max-h-[70vh] overflow-auto"
						finalFocus={statusFinalFocus}
					>
						<PopoverTitle>{documentProblem}</PopoverTitle>
						<PopoverDescription>
							{missingFile
								? "原文件已被删除或移动，未保存的编辑已保留。恢复会在原路径重新创建文件；若文件已改名，请从文件树打开新路径。"
								: conflict !== undefined
									? "未保存的编辑已保留。请先比较外部文件与当前草稿，再决定如何合并。"
									: saveError || fileDiagnostic || primary.error?.message}
						</PopoverDescription>
						<code className="break-all text-xs text-muted-foreground">{editPath}</code>
						{saveError && (missingFile || conflict !== undefined) && (
							<p role="alert" className="text-destructive">
								{saveError}
							</p>
						)}
						{missingFile ? (
							<Button size="sm" disabled={busy} onClick={() => void save(true)}>
								恢复到原路径
							</Button>
						) : conflict !== undefined ? (
							<div className="flex flex-col gap-2">
								{kind !== "diff" || !view.diffExternal ? (
									<Button
										size="sm"
										onClick={() => {
											changeStatusOpen(false, "none");
											beginDiff(editPath, true);
										}}
									>
										比较外部修改
									</Button>
								) : null}
								{kind === "diff" && view.diffExternal && (
									<Button size="sm" onClick={rebase}>
										以外部版本为合并基线
									</Button>
								)}
							</div>
						) : (
							saveError && (
								<Button size="sm" disabled={busy} onClick={() => void save()}>
									重试保存
								</Button>
							)
						)}
					</PopoverContent>
				</Popover>
			)}
			{changed && !missingFile && conflict === undefined && !saveError && (
				<ToolButton label="保存 ⌘S" disabled={busy} onClick={() => void save()}>
					<Save />
				</ToolButton>
			)}
		</>
	);
	const split = (orientation: "horizontal" | "vertical", paired = false) => {
		setLayout((current) => {
			let base = current;
			let location: PageState | undefined;
			if (paired && isBeat) {
				const original = groupView(current, group).tabs[state.active]?.location;
				location =
					original?.beatView === "text"
						? { ...original, resolveContent: false }
						: { ...pageState(page), beatView: "text" };
				if (original?.beatView === "text")
					base = updateGroup(base, group, (value) =>
						patchView(value, { beatView: "design", edit: "read", targetPath: "" }),
					);
			}
			return splitGroup(base, group, orientation, location);
		});
	};
	const documentPane = (
		<main
			ref={mainRef}
			style={{ containerType: "inline-size", containerName: "document" }}
			onScrollCapture={(event) => {
				const element = event.target as HTMLElement;
				const key = element.dataset.scrollKey;
				if (key)
					patch({
						scrolls: { ...view.scrolls, [key]: { top: element.scrollTop, left: element.scrollLeft } },
					});
			}}
			className={`relative flex min-w-0 flex-1 flex-col overflow-hidden bg-white min-h-0`}
		>
			<DocumentToolbar
				documentActions={documentActions}
				discard={
					changed
						? () => {
								setCloseRequest({ paths: [editPath] });
								setError("");
							}
						: undefined
				}
				book={book}
				view={view}
				file={file}
				reports={reviews}
				patch={patch}
				open={open}
				go={go}
				locate={locate}
				edit={beginEdit}
				split={split}
				merge={layout.groups.length > 1 ? () => setLayout((v) => mergeGroup(v, group)) : undefined}
				selectContent={(beatView) =>
					patch({
						beatView,
						targetPath: view.edit === "edit" ? (beatView === "design" ? rawPath : textPath) : "",
					})
				}
				comparisonActions={
					kind === "diff" || kind === "version" ? (
						<ComparisonActions
							readOnly={kind === "version"}
							controller={comparisonController}
							layout={comparisonLayout}
							onLayout={(diffLayout) => patch({ diffLayout })}
							status={kind === "diff" && (comparisonLoading || comparisonError) ? null : comparisonStatus}
							identical={
								kind === "version"
									? "两侧内容相同"
									: view.diffExternal
										? "与外部文件内容相同"
										: view.diffRevision === shown?.revisionId
											? "没有未提交修改"
											: "与所选版本内容相同"
							}
						/>
					) : undefined
				}
				comparisonOptions={
					kind === "diff" || kind === "version" ? (
						<ComparisonOptions view={view} patch={patch} layout={comparisonLayout} />
					) : undefined
				}
				diff={beginDiff}
				finish={finishTask}
				editable={editable}
				copy={(path) =>
					void act(async () => {
						await navigator.clipboard.writeText(path);
						setNotice("已复制相对路径");
					})
				}
				system={(path) => void act(() => invoke("workspace.file.open", { path, action: "reveal" }))}
			/>
			{(kind === "artifact" || kind === "file") && view.edit === "edit" && editable && (
				<div className="flex min-h-0 flex-1 flex-col overflow-hidden">
					<Suspense fallback={<p className="p-5 text-[11.5px] text-muted-foreground">正在打开编辑器…</p>}>
						<CodeEditor
							content={buffer}
							path={editPath}
							measure={
								kind === "artifact"
									? editPath === textPath || file?.kind === "story-text"
										? "reading"
										: "document"
									: "full"
							}
							autoFocus={groupId === layout.activeGroup && !view.reveal}
							reveal={view.reveal}
							key={`${tab?.id}:${editPath}:${view.edit}`}
							editHistory={editorHistory(tab?.id ?? "", editPath)}
							position={view.editors[`${editPath}:${view.edit}`]}
							onPosition={(position) =>
								patch({ editors: { ...view.editors, [`${editPath}:${view.edit}`]: position } })
							}
							onChange={updateBuffer}
							onSelection={(value, revealed) =>
								patch({ selectedText: value.slice(0, 12000), ...(!revealed ? { reveal: null } : {}) })
							}
						/>
					</Suspense>
				</div>
			)}
			{kind === "diff" && (
				<div className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
					{(comparisonLoading || comparisonError) && (
						<div
							className="absolute inset-0 z-10 flex items-center justify-center bg-background/95 p-6 text-sm text-muted-foreground"
							role="status"
						>
							{comparisonError ? (
								<div>
									无法读取比较内容：{comparisonError.message}
									<Button
										size="xs"
										variant="outline"
										className="ml-2"
										onClick={() => {
											void primary.refetch();
											if (!view.diffExternal && view.diffRevision) void committed.refetch();
										}}
									>
										重试
									</Button>
								</div>
							) : (
								"正在读取比较内容…"
							)}
						</div>
					)}
					{primary.data && (
						<Suspense fallback={<p className="p-5 text-xs text-muted-foreground">正在打开比较…</p>}>
							<CodeEditor
								original={comparisonOriginal}
								content={buffer}
								path={editPath}
								measure={file?.kind === "story-text" || editPath.startsWith("text/") ? "reading" : "full"}
								key={`${tab?.id}:${editPath}:diff`}
								editHistory={editorHistory(tab?.id ?? "", editPath)}
								autoFocus={false}
								position={view.editors[`${editPath}:diff`]}
								onPosition={(position) =>
									patch({ editors: { ...view.editors, [`${editPath}:diff`]: position } })
								}
								onChange={updateBuffer}
								comparison={{
									controller: comparisonController,
									layout: comparisonLayout,
									onStatus: (next) =>
										setComparisonStatus((old) =>
											old?.count === next?.count && old?.active === next?.active ? old : next,
										),
									before: <ComparisonBaseline book={book} view={view} patch={patch} />,
									after: <span>当前内容{changed ? " · 未保存" : ""}</span>,
									ratio: view.diffRatio,
									onRatio: (diffRatio) => patch({ diffRatio }),
									sync: view.diffSync,
									changesOnly: view.diffChangesOnly,
								}}
							/>
						</Suspense>
					)}
				</div>
			)}
			{kind !== "diff" && !((kind === "artifact" || kind === "file") && view.edit !== "read" && editable) && (
				<div
					className={`relative min-h-0 flex-1 ${kind === "artifact" && !report && !loadingReview ? "overflow-auto [scrollbar-gutter:stable]" : "flex flex-col overflow-hidden"}`}
					ref={bodyRef}
					data-scroll-key={`body:${view.beatView}`}
					key={restoreKey}
					onPointerDown={(event) => {
						if (
							readingEnabled &&
							event.button === 0 &&
							event.target instanceof Element &&
							event.target.closest("[data-prose]")
						) {
							draggingSelection.current = true;
							setHoveredBlock(null);
						}
					}}
					onPointerMove={(event) => {
						if (!readingEnabled || event.buttons || !(event.target instanceof Element)) return;
						if (event.target.closest("[data-block-edit]")) return;
						setHoveredBlock(readingBlock(event.currentTarget, event.target));
					}}
					onPointerLeave={() => setHoveredBlock(null)}
				>
					{block && blockBox && viewport && viewportBox && (
						<Hint content="请 Agent 修改">
							<Button
								data-block-edit
								aria-label="请 Agent 修改"
								variant="tool"
								size="icon-xs"
								className="absolute z-[1] size-5"
								style={{
									top: Math.max(0, blockBox.top - viewportBox.top) + viewport.scrollTop,
									left:
										Math.min(blockBox.right - viewportBox.left, viewport.clientWidth - 20) +
										viewport.scrollLeft,
								}}
								onClick={() => {
									const selection = window.getSelection();
									if (!selection) return;
									selection.selectAllChildren(block);
									selectReadingText(selection, true);
								}}
							>
								<MessageSquarePlus aria-hidden="true" />
							</Button>
						</Hint>
					)}
					{kind === "empty" && (
						<EmptyPage
							autoFocus={groupId === layout.activeGroup}
							filesLoading={directory.isLoading}
							book={book}
							files={
								directory.data?.entries.filter((entry) => entry.type === "file").map((entry) => entry.path) ??
								[]
							}
							recent={state.recentPages}
							searchState={view.objectSearch}
							onSearch={(objectSearch) => patch({ objectSearch })}
							open={open}
						/>
					)}
					{kind === "file" && (
						<>
							{(rawFile?.diagnostic || primary.error) && (
								<p role="status" className="border-b bg-amber-bg p-3 text-xs text-amber">
									{rawFile?.diagnostic || primary.error?.message}
								</p>
							)}
							{primary.isLoading ? (
								<p className="p-8 text-xs text-muted-foreground">正在读取文件…</p>
							) : rawFile?.textual ? (
								!file && rawPath.endsWith(".md") ? (
									<div
										className="min-h-0 flex-1 overflow-auto [scrollbar-gutter:stable]"
										data-scroll-key="file-preview"
									>
										<div className="document-page" data-measure="document">
											<Markdown
												className="design-body"
												data-prose
												content={stripFrontmatter(contentFor(rawPath, rawFile.content))}
											/>
										</div>
									</div>
								) : (
									<Suspense fallback={<p className="p-8 text-xs">正在打开源文件…</p>}>
										<CodeEditor
											key={`${tab?.id}:${rawPath}:source`}
											path={rawPath}
											content={contentFor(rawPath, rawFile.content)}
											position={view.editors[`${rawPath}:source`]}
											onPosition={(position) =>
												patch({ editors: { ...view.editors, [`${rawPath}:source`]: position } })
											}
										/>
									</Suspense>
								)
							) : (
								rawFile && (
									<div className="p-8 text-sm">
										<h1 className="mb-2 text-lg font-medium">{rawPath.split("/").at(-1)}</h1>
										<p className="mb-5 text-muted-foreground">
											{rawFile.size.toLocaleString()} 字节 · 此文件不支持文本预览
										</p>
										<Button
											size="sm"
											variant="outline"
											onClick={() =>
												act(() => invoke("workspace.file.open", { path: rawPath, action: "open" }))
											}
										>
											使用系统应用打开
										</Button>
									</div>
								)
							)}
						</>
					)}
					{kind === "artifact" && file && !report && !loadingReview && !view.resolveContent && (
						<ArtifactPage
							book={book}
							reviews={reviews}
							file={file}
							content={contentFor(rawPath, primary.data?.content)}
							{...(isBeat
								? {
										text: {
											file: book.text(file.localId),
											content: contentFor(textPath, secondary.data?.content),
										},
									}
								: {})}
							view={view.beatView}
							selected={selPara}
							open={open}
							delegateWrite={() => {
								addReference(
									`作品引用：${file.path}\nrevision: ${data.revisionId}\n这个 Beat 尚无 StoryText。`,
								);
								showAgent(`请写「${book.beatTitle(file.localId)}」的正文`);
							}}
							openEditor={() => {
								patch({ beatView: "text" });
								beginEdit(textPath);
							}}
						/>
					)}
					{kind === "artifact" && file && view.resolveContent && (
						<p role="status" className="p-8 text-xs text-muted-foreground">
							{secondary.error ? "正文读取失败，请稍后重试或切换到设计。" : "正在读取内容…"}
						</p>
					)}
					{kind === "artifact" && !file && (
						<div className="px-8 py-20 text-center text-muted-foreground">
							<h2 className="mb-2 text-base font-medium">这个文件已不在作品目录中</h2>
							<p className="text-xs text-faint">{page}</p>
						</div>
					)}
					{kind === "spine" && (
						<StoryAxis
							book={book}
							reviews={reviews}
							selected={view.axisSelected}
							volume={view.axisVolume}
							onVolume={(axisVolume) => patch({ axisVolume, axisColumn: null })}
							column={view.axisColumn}
							labelWidth={view.axisLabelWidth}
							onLabelWidth={(axisLabelWidth) => patch({ axisLabelWidth })}
							onColumn={(axisColumn) => patch({ axisColumn })}
							onSelect={(axisSelected) => patch({ axisSelected })}
							onObserve={(storyBeatId) => observe({ storyBeatId, phase: "before" })}
							open={open}
							expanded={{
								characters: view.axisAllCharacters,
								worlds: view.axisWorlds,
								resources: view.axisResources,
							}}
							onExpand={(group, on) =>
								patch(
									group === "characters"
										? { axisAllCharacters: on }
										: group === "worlds"
											? { axisWorlds: on }
											: { axisResources: on },
								)
							}
							showFindings={view.axisFindings}
							onToggleFindings={(axisFindings) => patch({ axisFindings })}
							range={view.axisRange}
							onRange={(axisRange) => patch({ axisRange })}
							onReference={(axisRange) => {
								const ids = book.order.slice(book.ordinal(axisRange.start), book.ordinal(axisRange.end) + 1);
								addReference(
									`作品引用：故事轴区间 ${axisRange.start} → ${axisRange.end}（${ids.length} 个 Beat：${ids.map((id) => book.beatTitle(id)).join("、")}）\nrevision: ${data.revisionId}`,
								);
								showAgent();
							}}
							onHelp={() => setHelpOpen(true)}
						/>
					)}
					{kind === "check" && (
						<CheckPage
							filter={view.checkFilter}
							onFilter={(checkFilter) => patch({ checkFilter })}
							book={book}
							open={open}
							disabledReason={busy ? "正在处理，请稍候" : anyChanged ? "请先保存未保存的修改" : undefined}
							onRecheck={() => setNotice("")}
						/>
					)}
					{report && (
						<IssuePage
							key={`${tab?.id}:${report.id}`}
							scrolls={view.scrolls}
							selection={view.review}
							pane={view.reviewPane}
							onPane={(reviewPane) => patch({ reviewPane })}
							onSelection={(review) => patch({ review })}
							book={book}
							report={report}
							open={open}
							openInText={(path) =>
								open(path, { edit: "edit", beatView: path.startsWith("text/") ? "text" : "design" })
							}
							sendToAgent={(text) => {
								addReference(`审稿 ${report.id}\n${text}`);
								showAgent();
							}}
						/>
					)}
					{((kind === "issue" && !report) || loadingReview) && (
						<div className="px-8 py-20 text-center text-muted-foreground">
							<h2 className="mb-2 text-base font-medium">
								{reviewsLoading ? "正在读取审稿报告…" : "找不到这份审稿报告"}
							</h2>
						</div>
					)}
					{kind === "version" && (
						<VersionPage
							comparison={{
								layout: comparisonLayout,
								controller: comparisonController,
								onStatus: setComparisonStatus,
								ratio: view.diffRatio,
								onRatio: (diffRatio) => patch({ diffRatio }),
								sync: view.diffSync,
								changesOnly: view.diffChangesOnly,
							}}
							positions={view.editors}
							positionChange={(path, position) => patch({ editors: { ...view.editors, [path]: position } })}
							selected={view.versionFile}
							onSelect={(versionFile) => patch({ versionFile })}
							key={`${tab?.id}:${pageTarget(page)}`}
							book={book}
							revisionId={pageTarget(page)}
							open={open}
						/>
					)}
				</div>
			)}
			<SelectionBar
				key={`selection:${reading?.key ?? restoreKey}`}
				visible={
					groupId === layout.activeGroup &&
					!view.reveal &&
					(!!reading || (kind === "artifact" && view.edit === "edit"))
				}
				reading={reading}
				dismissReading={() => setReadingTarget(null)}
				selectedText={reading?.text ?? selectedText}
				selPara={selPara}
				source={`${book.title(file)} · ${book.headLabel}`}
				path={editPath}
				revisionId={data.revisionId}
				contentSHA={saved.sha256}
				setSelectedText={(text) => {
					if (!text) setReadingTarget(null);
					setSelectedText(text);
				}}
				setSelPara={setSelPara}
				composer={composer}
				draftKey={draftKey}
				conversation={conversation}
				addReference={addReference}
				showAgent={showAgent}
				refresh={refresh}
			/>
			{/* 紧凑状态栏：贴底单行 24px，长反馈按需展开，不推移或遮住内容。 */}
			<div
				className="flex min-w-0 shrink-0 items-center justify-end gap-x-3 px-3 text-xs leading-6 whitespace-nowrap text-muted-foreground"
				role="status"
				aria-label="作品与当前对象状态"
			>
				{feedback && (
					<div className="mr-auto flex min-w-0 items-center gap-1">
						<Popover>
							<PopoverTrigger render={<Button variant="ghost" size="xs" className="min-w-0 shrink" />}>
								{(error || projection.error || (typeof notice === "object" && notice.tone === "warn")) && (
									<CircleAlert className="size-3 shrink-0 text-amber" />
								)}
								<span className="truncate">{feedback}</span>
							</PopoverTrigger>
							<PopoverContent side="top" align="start" className="max-w-[calc(100vw-24px)]">
								<PopoverTitle>{error || projection.error ? "操作未完成" : "操作结果"}</PopoverTitle>
								<PopoverDescription className="break-words whitespace-pre-line">{feedback}</PopoverDescription>
							</PopoverContent>
						</Popover>
						{!error && typeof notice === "object" && notice.action && (
							<Button variant="outline" size="xs" onClick={() => notice.action && open(notice.action.page)}>
								{notice.action.label}
							</Button>
						)}
						<ToolButton
							label="关闭提示"
							className="size-6"
							side="top"
							onClick={() => {
								setError("");
								setNotice("");
							}}
						>
							<X />
						</ToolButton>
					</div>
				)}
				{/* 底栏只说整部作品：版本、未提交与正文进度。字数、属性这类对象信息在页面标题下。 */}
				<span className="shrink-0">
					{book.headLabel} ·{" "}
					{data.dirty ? (
						<Button
							variant="link"
							size="xs"
							className="h-auto p-0 text-xs text-inherit"
							data-page={CANDIDATE_VERSION}
							onClick={() => open(CANDIDATE_VERSION)}
						>
							{dirtyCount ? `${dirtyCount} 个文件未提交` : "有未提交的修改"}
						</Button>
					) : (
						"已提交"
					)}
				</span>
				<span className="document-progress shrink-0">
					正文 {textCount} / {book.chapters.length}
				</span>
			</div>
		</main>
	);
	return (
		<NavigationSurface
			open={open}
			gesture={gesture}
			className="flex h-full min-h-0 min-w-0 flex-col overflow-hidden bg-chrome"
		>
			<section
				aria-label="文档窗格"
				data-pane-id={groupId}
				data-pane-active={groupId === layout.activeGroup}
				className="flex h-full min-h-0 min-w-0 flex-col"
				onPointerDownCapture={() => setLayout((v) => (v.activeGroup === group ? v : { ...v, activeGroup: group }))}
				onFocusCapture={() => setLayout((v) => (v.activeGroup === group ? v : { ...v, activeGroup: group }))}
			>
				<TabStrip
					tabs={view.tabs}
					active={view.active}
					book={book}
					reviews={reviews}
					insetLeft={first && !showLeft}
					insetRight={last && !showRight}
					unsaved={(location) => hasDocumentDraft(book, location, state)}
					onActivate={activate}
					onClose={closeTab}
					onTogglePin={(id) =>
						setView((v) => ({
							...v,
							tabs: v.tabs.map((t) => (t.id === id ? { ...t, pinned: !t.pinned } : t)),
						}))
					}
					onDuplicate={(location) => open(location.page, location, { newTab: true })}
					onNewTab={newTab}
				/>
				{documentPane}
			</section>
			<UnsavedChangesDialog
				paths={closeRequest?.paths}
				busy={busy}
				error={error}
				onCancel={() => {
					setCloseRequest(null);
					setError("");
				}}
				onDiscard={() => {
					setSaveError("");
					discard(closeRequest?.paths ?? []);
					finishClose();
				}}
				onSave={() =>
					act(async () => {
						for (const path of closeRequest?.paths ?? []) await savePath(path);
						finishClose();
					})
				}
			/>
		</NavigationSurface>
	);
}
