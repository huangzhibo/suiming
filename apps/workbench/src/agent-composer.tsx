import type { GoalAction, WorkbenchActiveContext } from "@suiming/sdk";
import { ArrowUp, FileText, Loader2, Plus, RotateCcw, Square, Target, X } from "lucide-react";
import { type RefObject, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuGroup,
	DropdownMenuItem,
	DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { InputGroup, InputGroupAddon, InputGroupTextarea } from "@/components/ui/input-group";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { invoke } from "./bridge.js";
import { ComposerModeChip } from "./composer-mode-chip.js";
import {
	type ComposerAttachment,
	type ComposerDraft,
	composerReferenceBytes,
	composerText,
	describeWorkbenchContext,
	MAX_INPUT_BYTES,
	textFileAttachment,
} from "./composer-state.js";
import { ConversationDiscussToggle } from "./conversation-discuss-toggle.js";
import { ConversationModelPicker } from "./conversation-model-picker.js";
import type { Book } from "./model.js";
import { isSessionActive } from "./run-presentation.js";
import {
	commandDetail,
	commandMenu,
	findCommand,
	goalIntent,
	parseSlash,
	type SlashCommand,
} from "./slash-commands.js";
import { Hint } from "./ui-bits.js";
import { useComposerSubmit } from "./use-composer-submit.js";

export interface ComposerBinding {
	uiContext?: WorkbenchActiveContext;
	composer: ComposerDraft;
	draftKey: string;
	updateComposer(key: string, update: (draft: ComposerDraft) => ComposerDraft, persist?: boolean): void;
	onSubmitted(key: string, id: string, sessionId: string): void;
	readReference(path: string, selection?: string): Promise<ComposerAttachment>;
	completeAttachment(result: ComposerAttachment): void;
	currentPath: string;
	currentSelection: string;
	isCurrentProject(): boolean;
}
export function AgentComposer({
	textarea,
	book,
	session,
	expanded,
	refresh,
	openSettings,
	...binding
}: ComposerBinding & {
	textarea: RefObject<HTMLTextAreaElement | null>;
	book: Book;
	session:
		| {
				id: string;
				status: string;
				model?: import("@suiming/sdk").ModelChoice;
				discuss?: boolean;
		  }
		| undefined;
	expanded: boolean;
	refresh(): void;
	openSettings(): void;
}) {
	const {
		composer,
		uiContext,
		draftKey,
		updateComposer,
		onSubmitted,
		readReference,
		completeAttachment,
		currentPath,
		currentSelection,
		isCurrentProject,
	} = binding;
	const { busy, setBusy, error, setError, submit, submitDraft, submitGoal } = useComposerSubmit({
		...(uiContext ? { uiContext } : {}),
		composer,
		draftKey,
		session,
		updateComposer,
		onSubmitted,
		refresh,
		isCurrentProject,
	});
	const [picker, setPicker] = useState(false);
	const [query, setQuery] = useState("");
	// `/` 命令（ADR-0039）：只放没有别的入口的事。dismissed 是按 Esc 收起菜单的记号，输入一变就清掉。
	const [dismissed, setDismissed] = useState<string | undefined>();
	const [highlight, setHighlight] = useState(0);
	const [modelOpen, setModelOpen] = useState(false);
	const discussing = composer.discuss ?? session?.discuss === true;
	const menu = dismissed === composer.goal ? [] : commandMenu(composer.goal);
	const highlighted = Math.min(highlight, Math.max(menu.length - 1, 0));
	const input = useRef<HTMLInputElement>(null);
	const attachmentFiles = useRef(new Map<string, File>());
	const replacement = useRef<ComposerAttachment | null>(null);
	const update = (change: (draft: ComposerDraft) => ComposerDraft, persist = false) =>
		updateComposer(draftKey, change, persist);
	const active = isSessionActive(session);
	const hasContent = Boolean(composerText(composer));
	const stopping = active && !hasContent;
	const sendLabel = stopping ? "停止" : "发送";
	async function stop() {
		if (!session || busy) return;
		setBusy(true);
		setError("");
		try {
			await invoke("session.interrupt", { sessionId: session.id });
			refresh();
		} catch (error) {
			setError(error instanceof Error ? error.message : String(error));
		} finally {
			setBusy(false);
		}
	}
	async function readAttachment(item: ComposerAttachment, file?: File) {
		const id = item.id;
		const readId = crypto.randomUUID();
		update((draft) => ({
			...draft,
			attachments: [
				...draft.attachments.filter((entry) => entry.id !== id),
				{ ...item, readId, status: "reading", error: "" },
			],
		}));
		if (file) attachmentFiles.current.set(id, file);
		try {
			const result = file
				? { ...item, content: await textFileAttachment(file) }
				: await readReference(item.path ?? "", item.selection);
			completeAttachment({ ...item, ...result, id, readId, status: "ready", error: "" });
		} catch (reason) {
			completeAttachment({
				...item,
				readId,
				status: "failed",
				content: "",
				error: reason instanceof Error ? reason.message : "读取失败，请重新选择。",
			});
		}
	}
	const addFiles = (files: File[]) => {
		for (const file of files)
			void readAttachment(
				{ id: crypto.randomUUID(), label: file.name, kind: "text", status: "reading", content: "" },
				file,
			);
	};
	const addDocument = (path: string, selection = false) => {
		void readAttachment({
			id: crypto.randomUUID(),
			label: book.title(book.byPath.get(path)) || path,
			path,
			kind: selection ? "selection" : "document",
			...(selection ? { selection: currentSelection } : {}),
			status: "reading",
			content: "",
		});
	};
	const attachments = composer.attachments;
	const tooLarge = composerReferenceBytes(composer) > MAX_INPUT_BYTES;
	const canSend =
		hasContent && !busy && !composer.pending && !tooLarge && attachments.every((item) => item.status === "ready");
	const matches = book.data.files.filter((file) =>
		`${book.title(file)} ${file.path} ${file.kind === "story-beat" ? "设计" : file.kind === "story-text" ? "正文" : ""}`
			.normalize("NFKC")
			.toLowerCase()
			.includes(query.trim().normalize("NFKC").toLowerCase()),
	);
	const openPicker = () => {
		setQuery("");
		setPicker(true);
	};
	const clearInput = () => update((draft) => ({ ...draft, goal: "" }), true);
	async function goalAction(action: GoalAction) {
		if (!session) {
			setError("还没有对话：先用 /目标 写上目标");
			return;
		}
		setBusy(true);
		setError("");
		try {
			await invoke("session.goal", { commandId: crypto.randomUUID(), sessionId: session.id, action });
			clearInput();
			refresh();
		} catch (reason) {
			setError(reason instanceof Error ? reason.message : String(reason));
		} finally {
			setBusy(false);
		}
	}
	/**
	 * 选中菜单里的一项：`/目标` 进入目标输入，底部出现「目标」标记，下一条发出的话设为目标；`/讨论` 立刻开关，
	 * 与底部的讨论标记是同一个状态；`/模型` 打开输入框里同一个模型面板。
	 */
	function pick(command: SlashCommand) {
		setError("");
		if (command.kind === "goal") {
			update((draft) => ({ ...draft, goal: "", goalMode: true }), true);
			textarea.current?.focus();
			return;
		}
		if (command.kind === "discuss") {
			update((draft) => ({ ...draft, goal: "", discuss: !(draft.discuss ?? session?.discuss === true) }), true);
			return;
		}
		update((draft) => ({ ...draft, goal: "" }), true);
		setModelOpen(true);
	}
	/** 发送前先看是不是命令；是命令就由这里处理，返回 true。 */
	async function runSlash(): Promise<boolean> {
		const parsed = parseSlash(composer.goal);
		if (!parsed) return false;
		const command = findCommand(parsed.name);
		if (!command) {
			setError(`没有这个命令：/${parsed.name}`);
			return true;
		}
		if (command.kind === "goal") {
			const intent = goalIntent(parsed.argument);
			if (!intent) setError("在 /目标 后面写上目标，或者 暂停、继续、清除");
			else if ("action" in intent) await goalAction(intent.action);
			else await submitGoal({ ...composer, goal: intent.objective });
			return true;
		}
		// `/讨论 <话>`：打开讨论并把这句话发出去，与 Claude Code 的 `/plan <描述>` 相同
		if (command.kind === "discuss" && parsed.argument)
			await submitDraft({ ...composer, discuss: true, goal: parsed.argument });
		else pick(command);
		return true;
	}
	return (
		<form
			className={`agent-composer @container/composer mx-auto w-full shrink-0 ${expanded ? "max-w-[720px]" : ""}`}
			onSubmit={(event) => {
				event.preventDefault();
				void (async () => {
					if (!(await runSlash())) await (composer.goalMode ? submitGoal(composer) : submit());
				})();
			}}
			onDragOver={(event) => {
				if (event.dataTransfer.types.includes("Files")) event.preventDefault();
			}}
			onDrop={(event) => {
				if (event.dataTransfer.files.length) {
					event.preventDefault();
					addFiles([...event.dataTransfer.files]);
				}
			}}
		>
			<input
				ref={input}
				type="file"
				multiple
				hidden
				accept=".txt,.md,.markdown,.json,.yaml,.yml,.csv,.log,.ts,.tsx,.js,.jsx,.css,.html,.xml"
				onChange={(event) => {
					const files = [...(event.target.files ?? [])];
					if (replacement.current && files[0]) {
						void readAttachment({ ...replacement.current, label: files[0].name }, files[0]);
						addFiles(files.slice(1));
					} else addFiles(files);
					replacement.current = null;
					event.target.value = "";
				}}
			/>
			{composer.pending && (
				<div className="composer-pending mb-2 rounded-lg border p-2 text-xs" role="status">
					<p>{busy ? "正在确认本次发送，可以继续输入。" : "上次发送尚未确认，原内容已保留。"}</p>
					<details>
						<summary className="cursor-pointer text-muted-foreground">查看本次内容</summary>
						<p className="max-h-40 overflow-auto whitespace-pre-wrap break-words">{composer.pending.text}</p>
					</details>
					{composer.pending.error && (
						<p className="mt-1 text-destructive" role="alert">
							{composer.pending.error}
						</p>
					)}
					{!busy && (
						<Button
							type="button"
							variant="outline"
							size="xs"
							className="mt-2"
							onClick={() => void submit(composer.pending)}
						>
							<RotateCcw />
							确认发送结果
						</Button>
					)}
				</div>
			)}
			{uiContext && uiContext.page !== "private" && uiContext.page !== "empty:" && (
				<Popover>
					<PopoverTrigger
						render={
							<Button
								variant="ghost"
								size="xs"
								className="mb-1 max-w-full"
								aria-label="查看自动附带的界面上下文"
							/>
						}
					>
						<FileText />
						<span className="truncate">
							{uiContext.title}
							{uiContext.selection ? " · 选区" : ""}
						</span>
					</PopoverTrigger>
					<PopoverContent align="start" className="max-h-64 overflow-auto text-xs">
						<p className="mb-2 text-muted-foreground">发送时附带当前页面和选区，全文由 Agent 按需读取。</p>
						<pre className="whitespace-pre-wrap break-words font-sans">{describeWorkbenchContext(uiContext)}</pre>
					</PopoverContent>
				</Popover>
			)}
			{attachments.length > 0 && (
				<div className="composer-attachments mb-2 flex max-h-40 flex-col gap-1.5 overflow-auto">
					{attachments.map((item) => (
						<div key={item.id} className="flex min-w-0 items-center gap-1 rounded-md bg-muted px-2 py-1 text-xs">
							<Popover>
								<PopoverTrigger
									render={
										<Button
											type="button"
											variant="ghost"
											size="xs"
											className="min-w-0 flex-1 justify-start"
											aria-label="查看引用内容"
										>
											<FileText />
											<span className="truncate">{item.label}</span>
											{item.status === "reading" && <Loader2 className="animate-spin" />}
											{item.status === "failed" && <span>读取失败</span>}
										</Button>
									}
								/>
								<PopoverContent
									side="top"
									align="end"
									className="w-[min(560px,calc(100vw-32px))] [--ring:var(--resize-active)]"
								>
									<h3 className="mb-2 text-sm font-medium">引用内容</h3>
									<div className="reference-preview max-h-[50vh] overflow-auto text-xs [overflow-wrap:anywhere]">
										{item.status === "ready" ? (
											<pre className="m-0 whitespace-pre-wrap break-words font-[inherit]">
												{item.content}
											</pre>
										) : (
											<p>{item.error ?? "尚未完成读取；重载后请重试或重新选择文件。"}</p>
										)}
									</div>
									{item.status !== "ready" && (item.path || attachmentFiles.current.has(item.id)) && (
										<Button
											type="button"
											size="xs"
											variant="outline"
											className="mt-2"
											onClick={() => void readAttachment(item, attachmentFiles.current.get(item.id))}
										>
											重新读取
										</Button>
									)}
									{item.status !== "ready" &&
										item.kind === "text" &&
										!attachmentFiles.current.has(item.id) && (
											<Button
												type="button"
												size="xs"
												variant="outline"
												className="mt-2"
												onClick={() => {
													replacement.current = item;
													input.current?.click();
												}}
											>
												重新选择文件
											</Button>
										)}
								</PopoverContent>
							</Popover>
							<Button
								type="button"
								size="icon-xs"
								variant="ghost"
								aria-label={`移除引用：${item.label}`}
								onClick={() => {
									attachmentFiles.current.delete(item.id);
									update((draft) => ({
										...draft,
										attachments: draft.attachments.filter((entry) => entry.id !== item.id),
									}));
								}}
							>
								<X />
							</Button>
						</div>
					))}
				</div>
			)}
			{tooLarge && (
				<p role="alert" className="mb-2 text-xs text-destructive">
					引用总量超过 256 KB，请移除部分内容或改为引用选段。
				</p>
			)}
			{/* 命令菜单浮在输入框上方，盖住上面的内容而不是把它们往上推（2026-10-19 作者截图发现） */}
			<div className="relative">
				{menu.length > 0 && (
					<div
						role="listbox"
						aria-label="命令"
						className="absolute inset-x-0 bottom-full z-20 mb-1 max-h-56 overflow-auto rounded-lg border bg-popover p-1 text-sm shadow-sm"
					>
						{menu.map((command, index) => (
							<div
								key={command.name}
								role="option"
								tabIndex={-1}
								aria-selected={index === highlighted}
								data-highlighted={index === highlighted ? "" : undefined}
								className="flex cursor-default items-baseline gap-2 rounded-md px-2 py-1 data-[highlighted]:bg-accent"
								onMouseDown={(event) => {
									event.preventDefault();
									pick(command);
								}}
							>
								<span className="shrink-0 font-medium">/{command.name}</span>
								<span className="min-w-0 truncate text-xs text-muted-foreground">
									{commandDetail(command, discussing)}
								</span>
							</div>
						))}
					</div>
				)}
				<InputGroup data-variant="composer">
					<InputGroupTextarea
						ref={textarea}
						value={composer.goal}
						aria-label="输入消息"
						rows={2}
						placeholder={
							composer.goalMode
								? "描述目标，写清做到什么程度算完成…"
								: discussing
									? "说说想商量的事，Agent 只出方案…"
									: "输入消息…"
						}
						onChange={(event) => {
							const goal = event.target.value;
							setHighlight(0);
							setDismissed(undefined);
							update((draft) => ({ ...draft, goal }));
						}}
						onPaste={(event) => {
							if (event.clipboardData.files.length) {
								event.preventDefault();
								addFiles([...event.clipboardData.files]);
							}
						}}
						onKeyDown={(event) => {
							if (event.nativeEvent.isComposing || event.keyCode === 229) return;
							// 即使命令菜单开着，也让输入框原生处理换行。
							if (event.key === "Enter" && (event.shiftKey || event.altKey)) return;
							if (menu.length > 0 && !event.metaKey && !event.ctrlKey) {
								if (event.key === "ArrowDown" || event.key === "ArrowUp") {
									event.preventDefault();
									const step = event.key === "ArrowDown" ? 1 : -1;
									setHighlight((highlighted + step + menu.length) % menu.length);
									return;
								}
								if (event.key === "Enter" || event.key === "Tab") {
									event.preventDefault();
									const command = menu[highlighted];
									if (command) pick(command);
									return;
								}
								if (event.key === "Escape") {
									event.preventDefault();
									setDismissed(composer.goal);
									return;
								}
							}
							const cursor = event.currentTarget.selectionStart;
							if (
								event.key === "@" &&
								(cursor === 0 || /\s/u.test(event.currentTarget.value[cursor - 1] ?? ""))
							) {
								event.preventDefault();
								openPicker();
								return;
							}
							if (event.key === "Enter") {
								event.preventDefault();
								if (canSend && !event.repeat) event.currentTarget.form?.requestSubmit();
							}
						}}
					/>
					<InputGroupAddon align="block-end">
						<DropdownMenu>
							<DropdownMenuTrigger
								render={
									<Button type="button" variant="ghost" size="icon-sm" aria-label="添加内容">
										<Plus />
									</Button>
								}
							/>
							<DropdownMenuContent side="top" align="start">
								<DropdownMenuGroup>
									<DropdownMenuItem
										disabled={!currentPath}
										onClick={() => addDocument(currentPath, !!currentSelection)}
									>
										{currentSelection
											? "引用当前选段"
											: currentPath
												? "引用当前文档"
												: "引用当前文档（当前页面不是作品文件）"}
									</DropdownMenuItem>
									<DropdownMenuItem onClick={openPicker}>
										选择作品文件…
										<span className="ml-auto text-muted-foreground">@</span>
									</DropdownMenuItem>
									<DropdownMenuItem
										onClick={() => {
											replacement.current = null;
											input.current?.click();
										}}
									>
										添加文本文件…
									</DropdownMenuItem>
								</DropdownMenuGroup>
							</DropdownMenuContent>
						</DropdownMenu>
						<ConversationDiscussToggle
							choice={composer.discuss}
							current={session?.discuss}
							active={active}
							disabled={busy || !!composer.pending}
							onChange={(discuss) => update((draft) => ({ ...draft, discuss }), true)}
						/>
						{composer.goalMode && (
							<ComposerModeChip
								icon={<Target />}
								label="目标"
								hint="这条消息会设为目标：Agent 接着做，直到完成或需要你拍板。点一下取消（/目标）"
								pressed
								disabled={busy || !!composer.pending}
								onRemove={() => update(({ goalMode: _, ...draft }) => draft, true)}
							/>
						)}
						<span className="flex-1" />
						<ConversationModelPicker
							open={modelOpen}
							onOpenChange={setModelOpen}
							choice={composer.model}
							current={session?.model}
							active={active}
							disabled={busy || !!composer.pending}
							onChange={(model) => update((draft) => ({ ...draft, model }), true)}
							openSettings={openSettings}
						/>
						{active && !stopping && (
							<Hint side="top" content="停止当前回复">
								<Button
									type="button"
									size="icon-sm"
									variant="ghost"
									aria-label="停止"
									disabled={busy}
									onClick={() => void stop()}
								>
									<Square />
								</Button>
							</Hint>
						)}
						<Hint side="top" content={stopping ? "停止当前回复" : "发送消息\nEnter 发送，Shift + Enter 换行"}>
							<Button
								type={stopping ? "button" : "submit"}
								onClick={stopping ? () => void stop() : undefined}
								size="icon-sm"
								data-composer-submit
								aria-label={sendLabel}
								aria-keyshortcuts={stopping ? undefined : "Enter Meta+Enter Control+Enter"}
								disabled={stopping ? busy : !canSend}
							>
								{busy ? <Loader2 className="animate-spin" /> : stopping ? <Square /> : <ArrowUp />}
							</Button>
						</Hint>
					</InputGroupAddon>
				</InputGroup>
			</div>
			{error && (
				<p role="alert" className="mt-2 text-xs text-destructive">
					{error}
				</p>
			)}
			<Dialog open={picker} onOpenChange={setPicker}>
				<DialogContent className="[--ring:var(--resize-active)]" finalFocus={textarea}>
					<DialogHeader>
						<DialogTitle>选择作品文件</DialogTitle>
						<DialogDescription>引用当前文件内容；已修改的内容按工作草稿发送。</DialogDescription>
					</DialogHeader>
					<Input
						aria-label="搜索作品引用"
						placeholder="搜索中文标题或相对路径…"
						value={query}
						onChange={(event) => setQuery(event.target.value)}
					/>
					<div className="flex max-h-[50vh] flex-col gap-1 overflow-auto">
						{!matches.length && (
							<p className="py-4 text-center text-sm text-muted-foreground">没有找到匹配的作品文件</p>
						)}
						{matches.map((file) => (
							<Button
								type="button"
								key={file.path}
								variant="ghost"
								className="h-auto justify-start py-2 text-left"
								onClick={() => {
									addDocument(file.path);
									setPicker(false);
									textarea.current?.focus();
								}}
							>
								<span className="min-w-0">
									<span className="block truncate">
										{book.title(file)}
										{file.kind === "story-beat" ? " · 设计" : file.kind === "story-text" ? " · 正文" : ""}
									</span>
									<span className="block truncate text-xs text-muted-foreground">{file.path}</span>
								</span>
							</Button>
						))}
					</div>
				</DialogContent>
			</Dialog>
		</form>
	);
}
