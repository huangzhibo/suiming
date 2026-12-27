import type { TelemetryContext } from "@earendil-works/pi-telemetry";
import type { AdoptedChange, ChangePreview, ReadingSample, ReadPrefix, StoryChange } from "@suiming/sdk";
import type { CheckoutSelection } from "../artifact/checkout-selection.js";
import type { RevisionHistoryReader } from "../artifact/derived.js";
import type { OpenPackageFile } from "../artifact/open-package.js";
import type { ProjectRevision } from "../artifact/types.js";
import type { InMemoryExecutionState } from "../execution/in-memory-execution-state.js";
import type { ExecutionEntities, ExecutionStateSnapshot } from "../execution/types.js";
import type { SessionEvent } from "./events.js";

/**
 * Harness 对 Project 的全部依赖，`SuimingHarness` 只认这个端口。
 *
 * 「deployment-neutral Runtime」过去是一句不成立的声称：`SuimingHarnessOptions.project` 的类型是
 * 具体类 `LocalProjectService`，使执行与本地存储实现耦合。端口只列 harness 真正调用的成员；
 * 新增成员必须先有 harness 的调用点，不为「Cloud 以后可能要」预留。
 */
export interface HarnessProjectPort {
	readonly projectId: string;
	/** Agent 的文件工具直接在这个目录里工作：作者、host agent 与 Agent 共用一份候选，没有 per-session worktree。 */
	readonly paths: { readonly checkoutPath: string };

	/** head 是最后一次读到的值；别的进程可能已推进 Canon，需要准确值先 `refreshHead()`。 */
	project(): { id: string; headRevisionId: string };
	refreshHead(): Promise<string>;
	/** Canon 换成 git 后 history 是异步的；同步与否是实现细节，端口两种都收。 */
	history(): ProjectRevision[] | Promise<ProjectRevision[]>;
	exportRevision(revisionId?: string): Promise<OpenPackageFile[]>;
	readRevisionFile(revisionId: string, path: string): Promise<Uint8Array | undefined>;
	/** 派生状态（正文与审稿时效）与基线快照的历史读取面。 */
	historyReader(): RevisionHistoryReader;
	/** 以已采用版本或试写为依据，不把工作稿混入初读。 */
	readPrefix(input: ReadPrefix): Promise<ReadingSample>;
	previewChange(change: StoryChange): Promise<ChangePreview>;
	adoptChange(change: StoryChange, commandId: string): Promise<AdoptedChange>;
	/** 仅将选中内容经 Checker 推进 Canon，不回写已有的工作文件。 */
	commitCheckout(
		command?: CheckoutSelection & { commandId?: string; summary?: string; telemetryContext?: TelemetryContext },
	): Promise<{
		created: boolean;
		revision: ProjectRevision;
		remaining: string[];
		diff: {
			entries: { before?: { path: string }; after?: { path: string } }[];
			ignored: { path: string; kind: string }[];
		};
	}>;

	saveExecutionObject(mediaType: string, bytes: Uint8Array): Promise<{ id: string }>;
	readExecutionObject(id: string): Promise<{ id: string; mediaType: string; bytes: Uint8Array }>;

	/** 只读查询用：session 与 task，不带命令回执。 */
	loadExecutionEntities(): ExecutionEntities;
	createExecutionState(options?: { now?: () => Date }): InMemoryExecutionState;
	appendSessionEvents(events: readonly SessionEvent[], ownerFence?: ExecutionStateSnapshot["ownerFence"]): void;
	readSessionEvents(sessionId: string, afterSequence?: number): SessionEvent[];
	/** 作者的收件箱：第一条消息和后续补充走同一条通道，根 loop 在 `ready` 阶段第一步取走。入队不经过 Harness。 */
	readInbox(sessionId: string): { sequence: number; text: string }[];
	/** 带这个 commandId 的提交成了没有：提交与回执是同一个 git 提交。只读，不碰作品目录。 */
	committedRevision(commandId: string): Promise<ProjectRevision | undefined>;
}
