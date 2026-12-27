import type { AuthorChoice, ChangePreview, StoryChange } from "@suiming/sdk";
import { useQuery } from "@tanstack/react-query";
import { FileUp } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { invoke } from "./bridge.js";
import { type Book, versionPage } from "./model.js";
import type { OpenPage } from "./view-state.js";
import { useWorkspace } from "./workspace-context.js";

type CompareRequest = { kind: "compare"; sessionId: string; choice: AuthorChoice };
export type ChangeRequest = CompareRequest | EditRequest;
type EditRequest =
	| { kind: "proposal"; sessionId: string; actionId: string }
	| { kind: "append"; baseRevisionId: string }
	| { kind: "revise"; baseRevisionId: string; path: string; quote: string }
	| { kind: "revert"; revisionId: string };

type Preview = { change: StoryChange; result: ChangePreview; commandId: string };

function commonStart(value: string, other: string) {
	let i = 0;
	while (i < value.length && value[i] === other[i]) i++;
	return i;
}

function readingAnchor(passage: ChangePreview["passages"][number]) {
	const offset = commonStart(passage.after, passage.before);
	const start = Math.max(0, offset - 90);
	return {
		id: crypto.randomUUID(),
		path: passage.path,
		quote: passage.after.slice(start, offset + 160),
		offset: offset - start,
	};
}

function Passage({ value, other = "" }: { value: string; other?: string }) {
	const [expanded, setExpanded] = useState(false);
	const long = value.length > 1200;
	// 先看真正变化处。整章新稿同时露出结尾。
	const start = Math.max(0, Math.min(value.length - 1000, commonStart(value, other) - 300));
	const excerpt = other
		? `${start ? "…" : ""}${value.slice(start, start + 1000)}${value.length > start + 1000 ? "…" : ""}`
		: `${value.slice(0, 700)}…${value.slice(-300)}`;
	return (
		<div className="text-sm leading-7 whitespace-pre-wrap">
			{long && !expanded ? excerpt : value}
			{long && (
				<Button className="ml-1" size="xs" variant="link" onClick={() => setExpanded(!expanded)}>
					{expanded ? "收起" : "查看全文"}
				</Button>
			)}
		</div>
	);
}

function PreviewPassages({ preview, book }: { preview: Preview; book: Book }) {
	const chapters = preview.change.kind === "append" ? preview.change.chapters : undefined;
	return (
		<div className="space-y-5">
			{preview.result.keptDrafts.length > 0 && (
				<p className="text-sm text-amber">另有手改的文件会保留工作稿，未选中的文字不进版本。</p>
			)}
			{chapters
				? chapters.map((chapter, i) => (
						<section key={preview.result.passages[i]?.path} className="space-y-2">
							<h3 className="text-sm font-medium">{chapter.title ?? `第 ${book.chapters.length + i + 1} 章`}</h3>
							<Passage value={chapter.text} />
						</section>
					))
				: preview.result.passages.map((passage) => (
						<section key={`${passage.path}:${passage.before}`} className="space-y-2">
							<h3 className="text-xs font-medium text-muted-foreground">
								{book.title(book.byPath.get(passage.path)) || passage.path}
							</h3>
							{passage.before && (
								<div className="border-l-2 border-hair pl-3 text-muted-foreground">
									<span className="text-xs">原文</span>
									<Passage value={passage.before} other={passage.after} />
								</div>
							)}
							{passage.draft && (
								<div className="border-l-2 border-amber pl-3">
									<span className="text-xs text-amber">将一同替换的手改</span>
									<Passage value={passage.draft} other={passage.after} />
								</div>
							)}
							<div className="border-l-2 border-primary pl-3">
								<span className="text-xs font-medium">{passage.after ? "采用后" : "删除"}</span>
								<Passage value={passage.after} other={passage.before} />
							</div>
						</section>
					))}
		</div>
	);
}

async function readProposal(sessionId: string, actionId: string): Promise<Preview | { adopted: string }> {
	const detail = await invoke("session.action", { sessionId, actionId });
	if (!("proposal" in detail)) throw new Error("没有找到这次试写，请重新预览。");
	if (detail.proposal.revisionId) return { adopted: detail.proposal.revisionId };
	const { change } = detail.input;
	const result = await invoke("change.preview", { change });
	return { result, change, commandId: detail.proposal.commandId };
}

/** 每稿独立重验。一份与手改冲突时，其他稿和已采用的回执仍然可读。 */
function ComparisonColumn({
	book,
	sessionId,
	actionId,
	option,
}: {
	book: Book;
	sessionId: string;
	actionId: string;
	option: AuthorChoice["options"][number];
}) {
	const { setChangeRequest, projectId } = useWorkspace();
	const check = useQuery({
		queryKey: ["proposal", projectId, sessionId, actionId, book.data.revisionId],
		queryFn: () => readProposal(sessionId, actionId),
		retry: false,
		gcTime: 0,
	});
	const adopted = check.data && "adopted" in check.data;
	return (
		<section className="min-w-0 space-y-3 rounded-lg border border-border p-4 wrap-anywhere">
			<div className="flex items-center justify-between gap-2">
				<h3 className="font-medium">{option.label}</h3>
				{!check.isError && check.data && (
					<Button
						type="button"
						variant="outline"
						size="sm"
						aria-label={`${adopted ? "查看记录" : "预览"}：${option.label}`}
						onClick={() => setChangeRequest({ kind: "proposal", sessionId, actionId })}
					>
						{adopted ? "查看记录" : "预览"}
					</Button>
				)}
			</div>
			<p className="text-xs leading-5 text-muted-foreground">{option.tradeoff}</p>
			{check.isPending ? (
				<p role="status">正在核对原文…</p>
			) : check.isError ? (
				<p role="alert" className="text-sm text-destructive">
					{check.error.message}
				</p>
			) : "adopted" in check.data ? (
				<p className="font-medium text-primary">已采用</p>
			) : (
				<PreviewPassages preview={check.data} book={book} />
			)}
		</section>
	);
}

export function ChangeDialog({
	request,
	book,
	refresh,
	open,
}: {
	request: ChangeRequest;
	book: Book;
	refresh(): void;
	open: OpenPage;
}) {
	const { setChangeRequest } = useWorkspace();
	if (request.kind !== "compare") return <EditDialog request={request} book={book} refresh={refresh} open={open} />;
	return (
		<Dialog
			open
			onOpenChange={(value) => {
				if (!value) setChangeRequest(null);
			}}
		>
			<DialogContent className="flex max-h-[86vh] flex-col gap-4 sm:max-w-5xl">
				<DialogHeader>
					<DialogTitle className="pr-6 wrap-anywhere">{request.choice.question}</DialogTitle>
					<DialogDescription>按当前稿核对每份试写。打开预览后可以单独采用。</DialogDescription>
				</DialogHeader>
				<div className="grid min-h-0 grid-cols-1 items-start gap-4 overflow-y-auto sm:grid-cols-2">
					{request.choice.options.map(
						(option) =>
							option.previewId && (
								<ComparisonColumn
									key={option.previewId}
									book={book}
									sessionId={request.sessionId}
									actionId={option.previewId}
									option={option}
								/>
							),
					)}
				</div>
			</DialogContent>
		</Dialog>
	);
}

/** 只在打开的对话框里保存一份可修改的提案。预览与采用通过同一作品接口，重试仍用原操作编号。 */
function EditDialog({
	request,
	book,
	refresh,
	open,
}: {
	request: EditRequest;
	book: Book;
	refresh(): void;
	open: OpenPage;
}) {
	const { setChangeRequest, setNotice, composerActions } = useWorkspace();
	const [title, setTitle] = useState("");
	const [body, setBody] = useState(request.kind === "revise" ? request.quote : "");
	const [keep, setKeep] = useState("");
	const [atEnd, setAtEnd] = useState(false);
	const [files, setFiles] = useState<{ key: string; title: string; text: string }[]>([]);
	const [preview, setPreview] = useState<Preview>();
	const [adopted, setAdopted] = useState<string>();
	const [pending, setPending] = useState(false);
	const [error, setError] = useState("");
	const picker = useRef<HTMLInputElement>(null);
	const heading =
		request.kind === "append"
			? "写正文或接入旧稿"
			: request.kind === "revise"
				? "试改选段"
				: request.kind === "proposal"
					? "对话中的试写"
					: "撤回这次改稿";
	const close = () => {
		if (!pending) setChangeRequest(null);
	};
	const load = async (list: File[]) => {
		if (!list.length) return;
		setError("");
		setPending(true);
		try {
			const chapters = await Promise.all(
				list.map(async (file) => ({
					key: crypto.randomUUID(),
					title: file.name.replace(/\.(txt|md)$/iu, "") || file.name,
					text: new TextDecoder("utf-8", { fatal: true }).decode(await file.arrayBuffer()),
				})),
			);
			if (chapters.some((chapter) => !chapter.text.trim())) throw new Error("选中的文件里有空稿，请检查后再选。");
			setFiles(chapters);
		} catch (cause) {
			setError(cause instanceof TypeError ? "文件需要使用 UTF-8 编码。" : String(cause));
		} finally {
			setPending(false);
		}
	};
	const propose = useCallback(async () => {
		setError("");
		setPending(true);
		try {
			let change: StoryChange;
			if (request.kind === "proposal") {
				const loaded = await readProposal(request.sessionId, request.actionId);
				if ("adopted" in loaded) setAdopted(loaded.adopted);
				else setPreview(loaded);
				return;
			} else if (request.kind === "append") {
				change = {
					...request,
					chapters: files.length
						? files.map(({ title, text }) => ({ title, text }))
						: [{ text: body, ...(title.trim() ? { title: title.trim() } : {}) }],
				};
			} else if (request.kind === "revise") {
				change = {
					kind: "revise",
					baseRevisionId: request.baseRevisionId,
					edits: [{ path: request.path, original: request.quote, replacement: body }],
					...(keep.trim()
						? { protect: [{ path: request.path, quote: keep, position: atEnd ? "end" : "any" }] }
						: {}),
				};
			} else change = request;
			const result = await invoke("change.preview", { change });
			setPreview({ result, change, commandId: crypto.randomUUID() });
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : String(cause));
		} finally {
			setPending(false);
		}
	}, [request, files, body, title, keep, atEnd]);
	useEffect(() => {
		if (request.kind === "revert" || request.kind === "proposal") void propose();
	}, [request.kind, propose]);
	const adopt = async () => {
		if (!preview || pending) return;
		setPending(true);
		setError("");
		try {
			const result = await invoke("change.adopt", { change: preview.change, commandId: preview.commandId });
			if (!composerActions.isCurrentProject()) return;
			refresh();
			setChangeRequest(null);
			const first = preview.result.passages.find(
				(p) => p.path.startsWith("text/") && p.path.endsWith(".md") && p.after,
			);
			if (first)
				open(first.path, {
					edit: "read",
					targetPath: "",
					selectedText: "",
					selPara: -1,
					proseSelection: null,
					reveal: first.before ? readingAnchor(first) : null,
				});
			else open(versionPage(result.revisionId));
			setNotice({
				text: result.keptDrafts.length
					? `已采用，${result.keptDrafts.length} 份文件仍有手改`
					: `已采用 · ${result.paths.length} 份文件`,
				tone: "ok",
				action: { label: "查看这次改稿", page: versionPage(result.revisionId) },
			});
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : String(cause));
		} finally {
			setPending(false);
		}
	};
	const writing = request.kind === "append";
	const chapters = preview?.change.kind === "append" ? preview.change.chapters : undefined;
	return (
		<Dialog
			open
			onOpenChange={(value) => {
				if (!value) close();
			}}
		>
			<DialogContent className="flex max-h-[86vh] flex-col gap-4 sm:max-w-2xl">
				<DialogHeader>
					<DialogTitle>{preview ? (request.kind === "revert" ? "预览撤回稿" : "预览改稿") : heading}</DialogTitle>
					<DialogDescription>
						{adopted
							? "这次试写已经采用。"
							: preview
								? chapters
									? `将按以下顺序接入 ${chapters.length} 章，采用后可整次撤回。`
									: `将一次采用 ${preview.result.paths.length} 份文件的改动。已核对原文，采用时会再次检查。`
								: writing
									? "直接写第一段，也可以选择已有的纯文本或 Markdown。每份文件接入为一章。"
									: request.kind === "revert"
										? "只撤回这个版本带来的改动，保留后来独立的修改。"
										: "试写留在这里。点采用后才会写入作品。"}
					</DialogDescription>
				</DialogHeader>
				<div className="min-h-0 space-y-4 overflow-y-auto px-0.5 py-1">
					{preview ? (
						<PreviewPassages preview={preview} book={book} />
					) : request.kind === "proposal" ? (
						adopted ? null : (
							<p className="text-sm">{pending ? "正在核对原文…" : "请与当前稿对照后重新试写。"}</p>
						)
					) : request.kind === "revert" ? (
						<p className="text-sm">先查看撤回后的片段。若原句已被改写，系统会保留当前两稿并提示冲突。</p>
					) : (
						<>
							{writing ? (
								<div className="flex items-center gap-2">
									{!files.length && (
										<Input
											value={title}
											aria-label="章名"
											placeholder="章名（可选）"
											onChange={(event) => setTitle(event.target.value)}
										/>
									)}
									<input
										hidden
										type="file"
										aria-label="选择旧稿"
										multiple
										accept=".txt,.md,text/plain,text/markdown"
										ref={picker}
										onChange={(event) => {
											void load(Array.from(event.target.files ?? []));
											event.target.value = "";
										}}
									/>
									<Button
										size="sm"
										variant="outline"
										disabled={pending}
										onClick={() => picker.current?.click()}
									>
										<FileUp />
										{files.length ? "重新选择" : "选择旧稿"}
									</Button>
									{files.length > 0 && (
										<Button size="sm" variant="ghost" onClick={() => setFiles([])}>
											返回手写
										</Button>
									)}
								</div>
							) : (
								<blockquote className="border-l-2 border-hair pl-3 text-sm leading-7 whitespace-pre-wrap text-muted-foreground">
									{request.quote}
								</blockquote>
							)}
							{files.length ? (
								<ol className="space-y-2">
									{files.map((file, i) => (
										<li className="flex items-center gap-3 text-sm" key={file.key}>
											<span className="text-muted-foreground">{i + 1}</span>
											<span className="flex-1 truncate">{file.title}</span>
											<Button
												size="xs"
												variant="outline"
												disabled={!i}
												onClick={() => {
													const next = files.slice();
													next.splice(i - 1, 0, ...next.splice(i, 1));
													setFiles(next);
												}}
											>
												上移
											</Button>
										</li>
									))}
								</ol>
							) : (
								<Textarea
									aria-label={writing ? "章节正文" : "替换为"}
									className="min-h-48 leading-7"
									placeholder={writing ? "从这里写起，或粘贴一段旧稿…" : "写下新的文字…"}
									value={body}
									onChange={(event) => setBody(event.target.value)}
								/>
							)}
							{!writing && (
								<div className="space-y-2">
									<Input
										value={keep}
										aria-label="本次保留原句"
										placeholder="本次改稿要保留的同章原句（可选）"
										onChange={(event) => setKeep(event.target.value)}
									/>
									{keep && (
										<label className="flex items-center gap-2 text-xs">
											<input
												type="checkbox"
												checked={atEnd}
												onChange={(event) => setAtEnd(event.target.checked)}
											/>
											保持在章末
										</label>
									)}
								</div>
							)}
						</>
					)}
				</div>
				{error && (
					<p role="alert" className="max-h-28 overflow-auto text-sm text-destructive">
						{error}
					</p>
				)}
				<DialogFooter>
					<Button variant="ghost" disabled={pending} onClick={close}>
						取消
					</Button>
					{adopted ? (
						<Button
							onClick={() => {
								close();
								open(versionPage(adopted));
							}}
						>
							查看采用版本
						</Button>
					) : preview ? (
						<>
							{request.kind !== "proposal" && (
								<Button
									variant="outline"
									disabled={pending}
									onClick={() => {
										setPreview(undefined);
										setError("");
									}}
								>
									返回
								</Button>
							)}
							<Button disabled={pending} onClick={adopt}>
								{request.kind === "revert" ? "采用撤回稿" : "采用改稿"}
							</Button>
						</>
					) : (
						<Button
							disabled={
								pending ||
								(writing && !files.length && !body.trim()) ||
								(request.kind === "revise" && request.quote === body)
							}
							onClick={propose}
						>
							预览改稿
						</Button>
					)}
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}
