import { randomUUID } from "node:crypto";
import { lstat, realpath, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { TelemetryContext } from "@earendil-works/pi-telemetry";
import { candidateFromStoryFiles, changeOperationsBetween } from "../artifact/change-operations.js";
import { type CheckoutSelection, selectCheckout } from "../artifact/checkout-selection.js";
import type { RevisionHistoryReader } from "../artifact/derived.js";
import { ArtifactError } from "../artifact/errors.js";
import { artifactIdentityKey, copyArtifactIdentity } from "../artifact/identity.js";
import type { OpenPackageFile } from "../artifact/open-package.js";
import {
	classifyOpenStoryDirectoryFile,
	materializeOpenStoryDirectorySnapshot,
	readOpenStoryDirectory,
	unrecognizedPaths,
} from "../artifact/open-story-directory.js";
import { validateOpenStoryFiles } from "../artifact/open-story-validation.js";
import { type IngestSourceInput, sourceIngestChangeSet } from "../artifact/source-ingest.js";
import { type InspectedSource, inspectStorySourcesCandidate } from "../artifact/source-validator.js";
import { type InspectedStoryProject, validateStoryProjectCandidate } from "../artifact/story-design-validator.js";
import { storyPackageCodec } from "../artifact/story-package-codec.js";
import { type StorySearchRequest, type StorySearchResult, searchStoryCandidate } from "../artifact/story-search.js";
import type {
	ArtifactCandidate,
	ArtifactContent,
	ArtifactIdentity,
	CandidateArtifact,
	ChangeSet,
	ProjectRevision,
} from "../artifact/types.js";
import type { InMemoryExecutionState } from "../execution/in-memory-execution-state.js";
import type {
	ExecutionEntities,
	ExecutionEntitySnapshot,
	ExecutionEntityType,
	ExecutionStateDelta,
	ExecutionStateEvent,
	ExecutionStateSnapshot,
	SessionRecord,
	TaskRecord,
} from "../execution/types.js";
import type { SessionEvent } from "../harness/events.js";
import { executionProductEvents } from "../harness/state-events.js";
import { LocalCheckoutSynchronizer } from "./checkout-synchronizer.js";
import { LocalProjectLock, leaseHolderAlive } from "./project-lock.js";
import { scaffoldOpenStoryDirectory } from "./starter-project.js";

/** 并行 `suim` 调用重叠在 open / commit 临界区时的最长等待；超过就是真的有人长期持锁。 */
const PROJECT_LOCK_WAIT_MS = 5_000;
/**
 * 执行对象回收的节奏。一次回收要把所有还被引用的对象读一遍（三国作品约 9,700 个），每个 turn 后都跑划不来；
 * 一天一次够把增长压住。宽限一小时是给「在 turn 外写对象」留的余地，现在没有这样的写入。
 */
const EXECUTION_OBJECT_COLLECTION_INTERVAL_MS = 24 * 60 * 60 * 1000;
const EXECUTION_OBJECT_COLLECTION_GRACE_MS = 60 * 60 * 1000;

import {
	type AdoptedChange,
	type ChangePreview,
	type ReadingSample,
	type ReadPrefix,
	type StoryChange,
	storyChangeSchema,
} from "@suiming/sdk";
import { canonicalJson, sha256Buffer, sha256Hex } from "@suiming/story";
import { Value } from "typebox/value";
import { GitCanonStore } from "../artifact/git-canon-store.js";
import { readingSample } from "../artifact/reading.js";
import { changeReceiptId, planStoryChange } from "../artifact/story-change.js";
import type { ExecutionObjectCollection, LocalExecutionObject } from "./sqlite-local-store.js";
import {
	type InboxMessage,
	type LocalProjectRecord,
	SqliteLocalStore,
	type SqliteLocalStoreOptions,
} from "./sqlite-local-store.js";

/** 作品在本地的当前样子：登记信息来自 SQLite，`headRevisionId` 只来自作品仓的 canon ref。 */
export interface LocalProject extends LocalProjectRecord {
	headRevisionId: string;
}

export interface LocalProjectPaths {
	checkoutPath: string;
	privatePath: string;
	databasePath: string;
	objectRootPath: string;
}

export interface InitLocalProjectInput {
	checkoutPath: string;
	projectId?: string;
}

export interface LocalProjectDiffSide extends ArtifactContent {
	path: string;
	contentSha256: string;
}

export interface LocalProjectDiffEntry {
	kind: "added" | "modified" | "deleted";
	identity: ArtifactIdentity;
	before?: LocalProjectDiffSide;
	after?: LocalProjectDiffSide;
}

export interface LocalProjectDiff {
	projectId: string;
	baseRevisionId: string;
	state: "clean" | "dirty";
	entries: LocalProjectDiffEntry[];
	ignored: Awaited<ReturnType<typeof readOpenStoryDirectory>>["ignored"];
}

export interface LocalProjectCheck {
	projectId: string;
	baseRevisionId: string;
	state: "clean" | "dirty";
	diff: LocalProjectDiff;
	inspection: InspectedStoryProject;
}

export interface LocalProjectCommitResult {
	remaining: string[];
	created: boolean;
	revision: ProjectRevision;
	diff: LocalProjectDiff;
}

export interface LocalProjectSourceIngestResult {
	revision: ProjectRevision;
	source: InspectedSource;
}

export interface LocalRevisionFileSide {
	mediaType: string;
	contentSha256: string;
	byteLength: number;
}

export interface LocalRevisionFileChange {
	kind: "added" | "modified" | "deleted";
	path: string;
	before?: LocalRevisionFileSide;
	after?: LocalRevisionFileSide;
}

export interface LocalProjectRollbackResult {
	created: boolean;
	targetRevisionId: string;
	previousHeadRevisionId: string;
	revision: ProjectRevision;
	changes: LocalRevisionFileChange[];
}

export type LocalExecutionStateListener = (event: ExecutionStateEvent) => void;

interface BuiltCheckoutCandidate {
	base: ArtifactCandidate;
	remaining: string[];
	candidate: ArtifactCandidate;
	diff: LocalProjectDiff;
	changeSet: ChangeSet;
}

function copyBytes(bytes: Uint8Array): Uint8Array {
	return new Uint8Array(bytes);
}

function sha256(bytes: Uint8Array): string {
	return `sha256:${sha256Buffer(bytes)}`;
}

async function pathsFor(checkoutPath: string): Promise<LocalProjectPaths> {
	const resolved = resolve(checkoutPath);
	let normalized: string;
	try {
		normalized = await realpath(resolved);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		normalized = resolved;
	}
	const privatePath = join(normalized, ".suiming");
	return {
		checkoutPath: normalized,
		privatePath,
		databasePath: join(privatePath, "local.sqlite"),
		objectRootPath: join(privatePath, "objects"),
	};
}

function storeOptions(paths: LocalProjectPaths): SqliteLocalStoreOptions {
	return { databasePath: paths.databasePath, objectRootPath: paths.objectRootPath };
}

async function exists(path: string): Promise<boolean> {
	try {
		await lstat(path);
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
		throw error;
	}
}

export class LocalProjectService {
	readonly paths: LocalProjectPaths;
	readonly projectId: string;
	readonly #store: SqliteLocalStore;
	/**
	 * Canon 存储（[ADR-0010](../../../../docs/adr/0010-git-as-canon-storage-engine.md)）。
	 * 已提交的版本化 Story Artifact 在 git 里；SQLite 只留执行数据（Session / Task、事件、
	 * inbox、execution object）与作品-目录绑定。
	 */
	readonly #canon: GitCanonStore;
	readonly #digestCache = new Map<string, ReadonlyMap<string, string>>();
	readonly #checkout: LocalCheckoutSynchronizer;
	readonly #executionListeners = new Set<LocalExecutionStateListener>();
	#executionEventSequence = 0;
	#closed = false;
	/**
	 * 最后一次从 canon ref 读到的 Canon，供同步的 `project()` 返回。**它不是真源**：桌面、CLI 与 host 的
	 * `suim commit` 是不同进程里的不同实例，作品锁只锁 open 与 commit 这类短临界区，谁都会推进同一个
	 * ref。原先假设「本服务是 canon ref 的唯一写入者」只缓存不重读，2026-10-01 斗破运行时 CLI 提交到
	 * r7，开着的桌面还停在 r4：已提交的文件标成「候选未提交」，作者在桌面提交会因基线不是当前 Canon
	 * 被拒、直到重开。需要准确 head 的异步操作都先 `refreshHead()`（读 ref 是一次小文件读取）。
	 */
	#head: string;

	private constructor(
		paths: LocalProjectPaths,
		store: SqliteLocalStore,
		canon: GitCanonStore,
		projectId: string,
		head: string,
	) {
		this.paths = paths;
		this.#store = store;
		this.#canon = canon;
		this.projectId = projectId;
		this.#head = head;
		this.#checkout = new LocalCheckoutSynchronizer(paths.checkoutPath);
	}

	/** 作者开工作品：首次登记失败时撤回本次补写的文件；CLI 与桌面共用。 */
	static async initWithStarter(
		input: InitLocalProjectInput & { intent?: string },
	): Promise<{ service: LocalProjectService; written: string[] }> {
		return LocalProjectService.#initialize(input, input);
	}

	static async init(input: InitLocalProjectInput): Promise<LocalProjectService> {
		return (await LocalProjectService.#initialize(input)).service;
	}

	static async #initialize(
		input: InitLocalProjectInput,
		starter?: { intent?: string },
	): Promise<{ service: LocalProjectService; written: string[] }> {
		const paths = await pathsFor(input.checkoutPath);
		if (await exists(paths.databasePath)) {
			throw new ArtifactError(
				"local_project_already_initialized",
				`这里已经初始化过作品，不能重复初始化：${paths.checkoutPath}`,
			);
		}
		// 锁会先建出 .suiming；作品文件不合法时不能把这个空目录留在作者的文件夹里。
		const fresh = !(await exists(paths.privatePath));
		const lock = await LocalProjectLock.acquire(paths.checkoutPath, { waitMs: PROJECT_LOCK_WAIT_MS });
		// 等锁期间另一个入口可能已完成初始化；此时不能写文件或清理对方的登记。
		if (await exists(paths.databasePath)) {
			await lock.release();
			throw new ArtifactError(
				"local_project_already_initialized",
				`这里已经初始化过作品，不能重复初始化：${paths.checkoutPath}`,
			);
		}
		let store: SqliteLocalStore | undefined;
		const written: string[] = [];
		try {
			if (starter !== undefined) await scaffoldOpenStoryDirectory(paths.checkoutPath, starter, written);
			const scanned = await readOpenStoryDirectory(paths.checkoutPath);
			const storyFiles = scanned.files.filter((file) => classifyOpenStoryDirectoryFile(file.path) === "story");
			validateOpenStoryFiles(scanned.files);
			const artifacts = storyFiles.map(
				(file): CandidateArtifact => ({
					identity: storyPackageCodec.identityForPath(file.path),
					path: file.path,
					mediaType: file.mediaType,
					bytes: copyBytes(file.bytes),
				}),
			);
			const unrecognized = unrecognizedPaths(scanned.ignored);
			validateStoryProjectCandidate({
				baseRevisionId: "genesis",
				artifacts,
				...(unrecognized.length === 0 ? {} : { unrecognizedPaths: unrecognized }),
			});
			store = new SqliteLocalStore(storeOptions(paths));
			const projectId = input.projectId?.trim() || `project_${randomUUID()}`;
			store.createProject({ projectId, checkoutPath: paths.checkoutPath });
			// git 仓在作品目录本身：作者看到的就是一个普通 git 仓库，Canon 只是其中一条受保护的 ref。
			const canon = new GitCanonStore({ dir: paths.checkoutPath });
			const genesis = await canon.init(scanned.files);
			const service = new LocalProjectService(paths, store, canon, projectId, genesis.id);
			await lock.release();
			return { service, written };
		} catch (error) {
			store?.close();
			await Promise.all(written.map((file) => rm(join(paths.checkoutPath, file), { force: true })));
			await lock.release();
			if (fresh) await rm(paths.privatePath, { recursive: true, force: true }).catch(() => undefined);
			throw error;
		}
	}

	static async open(checkoutPath: string): Promise<LocalProjectService> {
		const paths = await pathsFor(checkoutPath);
		if (!(await exists(paths.databasePath))) {
			throw new ArtifactError("local_project_not_initialized", `这里还没有初始化作品：${paths.checkoutPath}`);
		}
		const lock = await LocalProjectLock.acquire(paths.checkoutPath, { waitMs: PROJECT_LOCK_WAIT_MS });
		let store: SqliteLocalStore | undefined;
		try {
			store = new SqliteLocalStore(storeOptions(paths));
			const project = store.projectForCheckout(paths.checkoutPath);
			const canon = new GitCanonStore({ dir: paths.checkoutPath });
			let head: string;
			try {
				head = await canon.headRevisionId(project.id);
			} catch (error) {
				if (!(error instanceof ArtifactError && error.code === "project_not_found")) throw error;
				// 已登记但没有 canon ref：.git 被删或换掉了。不能就地按 checkout 建创世版本——那会绕过 Checker，
				// 执行库里的 session 也还指着原版本。优先找回 Canon，不能把重置说成恢复。
				throw new ArtifactError(
					"local_project_canon_missing",
					`作品目录里找不到 refs/suiming/canon：${paths.checkoutPath}。先保留整个作品目录（含 .git、.suiming 与未提交文件），从完整备份找回 .git；若目录来自 git clone，须从原仓库或 bundle 显式恢复 refs/suiming/canon 后再打开。不要用重新初始化代替历史恢复；仅有当前作品文件无法找回原版本链，对话也需要 .suiming 内的执行库与 objects 一起保留。`,
				);
			}
			const service = new LocalProjectService(paths, store, canon, project.id, head);
			await service.#checkout.recover(head);
			service.#recoverExecutionAfterProcessRestart();
			return service;
		} catch (error) {
			store?.close();
			throw error;
		} finally {
			await lock.release();
		}
	}

	close(): void {
		if (this.#closed) return;
		this.#executionListeners.clear();
		this.#store.close();
		this.#closed = true;
	}

	/** head 是最后一次读到的值；需要准确值的调用方先 `await refreshHead()`。 */
	project(): LocalProject {
		this.#requireOpen();
		// head 只有 canon ref 一个真源：SQLite 只登记「哪个目录是哪个 Project」。
		return { ...this.#store.project(this.projectId), headRevisionId: this.#head };
	}

	/** 从 canon ref 重读当前 Canon；别的进程（CLI、host 的 `suim commit`）可能已经推进了它。 */
	async refreshHead(): Promise<string> {
		this.#requireOpen();
		this.#head = await this.#canon.headRevisionId(this.projectId);
		return this.#head;
	}

	/** checkout 相对 head 的差异；`suim status` 与 `suim diff` 是同一份数据的两种用法。 */
	async status(): Promise<LocalProjectDiff> {
		return (await this.#buildCheckoutCandidate()).diff;
	}

	/** 当前 checkout 的候选（可能 dirty）：单 Beat 检查与 impact 查询都在它上面做，不要求先提交。 */
	async checkoutCandidate(): Promise<ArtifactCandidate> {
		return (await this.#buildCheckoutCandidate()).candidate;
	}

	async check(): Promise<LocalProjectCheck> {
		const built = await this.#buildCheckoutCandidate();
		const inspection = validateStoryProjectCandidate(built.candidate, built.base);
		return {
			projectId: this.projectId,
			baseRevisionId: built.candidate.baseRevisionId,
			state: built.diff.state,
			diff: built.diff,
			inspection,
		};
	}

	/** 锁内选稿、校验、推进 Canon。checkout 已经包含选中的文字，不回写，锁内扫描之后的手改留作下一稿。 */
	async commitCheckout(
		options: CheckoutSelection & { commandId?: string; summary?: string; telemetryContext?: TelemetryContext } = {},
	): Promise<LocalProjectCommitResult> {
		this.#requireOpen();
		const lock = await LocalProjectLock.acquire(this.paths.checkoutPath, { waitMs: PROJECT_LOCK_WAIT_MS });
		try {
			await this.#checkout.recover(await this.refreshHead());
			const { candidate, changeSet, diff, remaining, base } = await this.#buildCheckoutCandidate(options);
			const validate = (actual: ArtifactCandidate) => {
				const check = () => validateStoryProjectCandidate(actual, base);
				if (!options.telemetryContext) return check();
				return options.telemetryContext.startSpan(
					{
						name: "suiming.checker.commit",
						attributes: {
							"langfuse.observation.type": "guardrail",
							"suiming.change_count": changeSet.operations.length,
						},
					},
					check,
				);
			};
			if (!changeSet.operations.length || candidate.unrecognizedPaths?.length) await validate(candidate);
			if (!changeSet.operations.length)
				return {
					created: false,
					revision: await this.#canon.readProjectRevision(this.projectId, candidate.baseRevisionId),
					diff,
					remaining,
				};
			const revision = await this.#canon.commit(
				this.projectId,
				changeSet,
				validate,
				options.commandId === undefined
					? undefined
					: { commandId: options.commandId, ...(options.summary ? { summary: options.summary } : {}) },
			);
			this.#head = revision.id;
			return { created: true, revision, diff, remaining };
		} finally {
			await lock.release();
		}
	}

	async #planChange(change: StoryChange) {
		if (!Value.Check(storyChangeSchema, change))
			throw new ArtifactError("invalid_story_change", "请提供本次改稿的版本、原文与替换内容");
		const id = change.kind === "revert" ? change.revisionId : change.baseRevisionId;
		const history = await this.history();
		const revision = history.find((item) => item.id === id);
		if (!revision) throw new ArtifactError("revision_project_mismatch", `本书没有采用过版本 ${id}`);
		const head = await this.#canon.snapshot(this.#head);
		const base = id === head.baseRevisionId ? head : await this.#canon.snapshot(id);
		const parent =
			change.kind === "revert" && revision.parentId ? await this.#canon.snapshot(revision.parentId) : undefined;
		const { files } = await readOpenStoryDirectory(this.paths.checkoutPath);
		return { ...planStoryChange(change, base, head, files, parent), head, before: files };
	}

	/** 试写不进目录、执行库或作品版本。即使预览通过，采用时也会从当时的原文重新计算。 */
	async previewChange(change: StoryChange): Promise<ChangePreview> {
		const { candidate, preview, head } = await this.#planChange(change);
		validateStoryProjectCandidate(candidate, head);
		return preview;
	}

	/** 以不可变的作品版本或本次试写为依据。读者不共享作者对话、整份候选或其他试写。 */
	async readPrefix(input: ReadPrefix): Promise<ReadingSample> {
		this.#requireOpen();
		if (input.change) {
			if (input.revisionId !== undefined)
				throw new ArtifactError("invalid_read_range", "试写与已采用版本只能选一份试读");
			const { candidate, head } = await this.#planChange(input.change);
			validateStoryProjectCandidate(candidate, head);
			return readingSample(candidate, input);
		}
		const revisionId = input.revisionId ?? (await this.refreshHead());
		if (!(await this.history()).some((revision) => revision.id === revisionId))
			throw new ArtifactError("revision_project_mismatch", `本书没有采用过版本 ${revisionId}`);
		return readingSample(await this.#canon.snapshot(revisionId), input);
	}

	async adoptChange(change: StoryChange, commandId: string): Promise<AdoptedChange> {
		this.#requireOpen();
		if (!commandId.trim()) throw new ArtifactError("invalid_command_input", "采用改稿需要操作编号");
		const command = { commandId: changeReceiptId(commandId), fingerprint: sha256Hex(canonicalJson(change)) };
		const lock = await LocalProjectLock.acquire(this.paths.checkoutPath, { waitMs: PROJECT_LOCK_WAIT_MS });
		try {
			await this.#checkout.recover(await this.refreshHead());
			const existing = await this.#canon.receipt(this.projectId, command.commandId, command.fingerprint);
			if (existing?.parentId) {
				const paths = this.#revisionFileChanges(
					await this.#filesForRevision(existing.parentId),
					await this.#filesForRevision(existing.id),
				).map((file) => file.path);
				const dirty = await this.status();
				const keptDrafts = paths.filter((path) =>
					dirty.entries.some((entry) => entry.before?.path === path || entry.after?.path === path),
				);
				return { revisionId: existing.id, paths, keptDrafts, replayed: true };
			}
			const { before, after, changeSet, preview } = await this.#planChange(change);
			const kept: string[] = [];
			const revision = await this.#publishChange(changeSet, before, { command, after, kept });
			return {
				revisionId: revision.id,
				paths: preview.paths,
				keptDrafts: [...new Set([...preview.keptDrafts, ...kept])].sort(),
				replayed: false,
			};
		} finally {
			await lock.release();
		}
	}

	async commitManagedChangeSet(changeSet: ChangeSet): Promise<ProjectRevision> {
		this.#requireOpen();
		const lock = await LocalProjectLock.acquire(this.paths.checkoutPath, { waitMs: PROJECT_LOCK_WAIT_MS });
		try {
			const currentHead = await this.refreshHead();
			await this.#checkout.recover(currentHead);
			const dirty = await this.#buildCheckoutCandidate();
			if (dirty.diff.state !== "clean") {
				throw new ArtifactError("dirty_checkout", "作品目录里有未提交的修改；先提交或放弃它们，再做这一步");
			}
			return await this.#publishChange(changeSet, dirty.candidate.artifacts);
		} finally {
			await lock.release();
		}
	}

	/** GitCanonStore 按当前 ref 共用历史与提交回执。这里保留最后一次实际读到的版本供 project() 使用。 */
	async history(): Promise<ProjectRevision[]> {
		this.#requireOpen();
		const revisions = await this.#canon.history(this.projectId);
		const head = revisions.at(-1);
		if (head) this.#head = head.id;
		return revisions;
	}

	/**
	 * 恢复一个历史快照，但不倒拨 head：目标内容会形成当前 head 的新子 revision。
	 * 这样 session 基线和历史 都保持单调可审计。
	 */
	async rollbackRevision(targetRevisionId: string): Promise<LocalProjectRollbackResult> {
		this.#requireOpen();
		const targetId = targetRevisionId.trim();
		if (targetId.length === 0) throw new ArtifactError("revision_project_mismatch", "Revision id is required");
		const lock = await LocalProjectLock.acquire(this.paths.checkoutPath, { waitMs: PROJECT_LOCK_WAIT_MS });
		try {
			const previousHeadRevisionId = await this.refreshHead();
			await this.#checkout.recover(previousHeadRevisionId);
			const current = await this.#buildCheckoutCandidate();
			if (current.diff.state !== "clean") {
				throw new ArtifactError("dirty_checkout", "回退需要干净的作品目录；先提交或放弃未提交的修改");
			}

			const targetRevision = await this.#canon.readProjectRevision(this.projectId, targetId);
			if (!(await this.#canon.history(this.projectId)).some((revision) => revision.id === targetRevision.id)) {
				throw new ArtifactError(
					"revision_project_mismatch",
					`ProjectRevision ${targetId} is not in the current Project history`,
				);
			}
			const beforeFiles = await this.#filesForRevision(previousHeadRevisionId);
			const targetFiles = await this.#filesForRevision(targetId);
			const changes = this.#revisionFileChanges(beforeFiles, targetFiles);
			if (changes.length === 0) {
				return {
					created: false,
					targetRevisionId: targetId,
					previousHeadRevisionId,
					revision: await this.#canon.readProjectRevision(this.projectId, previousHeadRevisionId),
					changes,
				};
			}

			const target = await this.#canon.snapshotForProject(this.projectId, targetId);
			const revision = await this.#publishChange(
				{ baseRevisionId: previousHeadRevisionId, operations: changeOperationsBetween(current.candidate, target) },
				beforeFiles,
			);
			return { created: true, targetRevisionId: targetId, previousHeadRevisionId, revision, changes };
		} finally {
			await lock.release();
		}
	}

	/** 缺省搜 checkout（含未提交的修改，与 Agent 的 `search` 同一份候选）；给 revisionId 搜那个已提交版本。 */
	async search(request: StorySearchRequest, requested?: string): Promise<StorySearchResult> {
		this.#requireOpen();
		const candidate =
			requested === undefined
				? await this.checkoutCandidate()
				: await this.#canon.snapshotForProject(this.projectId, requested);
		return searchStoryCandidate(
			candidate,
			{ kind: "project_revision", projectRevisionId: candidate.baseRevisionId },
			request,
		);
	}

	async exportRevision(revisionId?: string): Promise<OpenPackageFile[]> {
		this.#requireOpen();
		return this.#filesForRevision(revisionId ?? (await this.refreshHead()));
	}

	/** 某个已提交版本里的一个作品文件；版本里没有它时 undefined。 */
	async readRevisionFile(revisionId: string, path: string): Promise<Uint8Array | undefined> {
		this.#requireOpen();
		return this.#canon.readFile(revisionId, path);
	}

	async materializeRevision(destinationPath: string, revisionId?: string): Promise<void> {
		await materializeOpenStoryDirectorySnapshot(destinationPath, await this.exportRevision(revisionId));
	}

	async saveExecutionObject(mediaType: string, bytes: Uint8Array): Promise<LocalExecutionObject> {
		this.#requireOpen();
		return this.#store.saveExecutionObject(mediaType, bytes);
	}

	async readExecutionObject(id: string): Promise<LocalExecutionObject> {
		this.#requireOpen();
		return this.#store.readExecutionObject(id);
	}

	/**
	 * 到点了就回收执行对象：距上次完整回收满一天才跑，只动一小时以前写的。`LocalSessionController` 在一次 drive 的
	 * turn 都收口之后调；有 turn 在跑时回收自己会停下（见 `SqliteLocalStore.collectExecutionObjects`）。
	 * 没到点返回 undefined。`now` 给测试拨钟用。
	 */
	async collectExecutionObjects(options: { now?: Date } = {}): Promise<ExecutionObjectCollection | undefined> {
		this.#requireOpen();
		const now = options.now ?? new Date();
		const last = this.#store.executionObjectsCollectedAt();
		if (last !== undefined && now.getTime() - Date.parse(last) < EXECUTION_OBJECT_COLLECTION_INTERVAL_MS)
			return undefined;
		return this.#store.collectExecutionObjects({
			before: new Date(now.getTime() - EXECUTION_OBJECT_COLLECTION_GRACE_MS),
		});
	}

	/**
	 * 派生状态（正文时效、审稿时效、可发布性）的历史读取面。摘要按 revision 缓存——revision 不可变；
	 * 历史与 `history()` 共用按 head 的缓存。
	 */
	historyReader(): RevisionHistoryReader {
		this.#requireOpen();
		return {
			history: () => this.history(),
			fileDigests: async (revisionId) => {
				let digests = this.#digestCache.get(revisionId);
				if (digests === undefined) {
					digests = await this.#canon.fileDigests(this.projectId, revisionId);
					this.#digestCache.set(revisionId, digests);
				}
				return digests;
			},
			snapshot: (revisionId) => this.#canon.snapshotForProject(this.projectId, revisionId),
		};
	}

	/** 每条执行命令先持久确认；调用方无需另行保存快照。回执不读进来，重放时按 id 查。 */
	createExecutionState(options: { now?: () => Date } = {}): InMemoryExecutionState {
		this.#requireOpen();
		return this.#store.createExecutionState({
			...(options.now === undefined ? {} : { now: options.now }),
			commit: (delta) => this.applyExecutionDelta(delta),
		});
	}

	/** 只读查询用：session 与 task。turn 期间 `workspace.show` 每 100ms 一次，不能每次把全部命令回执读一遍。 */
	loadExecutionEntities(): ExecutionEntities {
		this.#requireOpen();
		return this.#store.loadExecutionEntities();
	}

	subscribeExecutionState(listener: LocalExecutionStateListener): () => void {
		this.#requireOpen();
		this.#executionListeners.add(listener);
		return () => this.#executionListeners.delete(listener);
	}

	/** 产品事件与变更通知都只看这条命令改动的实体：改动前取已持久的那几行，改动后就是写集合本身。 */
	applyExecutionDelta(delta: ExecutionStateDelta): void {
		this.#requireOpen();
		const previous = this.#store.readExecutionEntities(
			delta.changed.map((item) => ({ type: item.type, id: item.record.id })),
		);
		const current: ExecutionEntities = {
			sessions: delta.changed.flatMap((item) => (item.type === "session" ? [item.record as SessionRecord] : [])),
			tasks: delta.changed.flatMap((item) => (item.type === "task" ? [item.record as TaskRecord] : [])),
		};
		this.#store.applyExecutionDelta(delta, executionProductEvents(previous, current));
		this.#emitExecutionChanges(previous, current);
	}

	inboxReceipt(message: InboxMessage): number | undefined {
		this.#requireOpen();
		return this.#store.inboxReceipt(message);
	}

	acceptMessage(message: InboxMessage, prepare: (current: SessionRecord | undefined) => SessionRecord | undefined) {
		this.#requireOpen();
		const accepted = this.#store.acceptMessage(message, prepare);
		// idle 的对话不产生 AG-UI 运行事件。只有事务成功才通知工作台。
		if (accepted.updated)
			this.#emitExecutionChanges(
				{ sessions: accepted.previous ? [accepted.previous] : [], tasks: [] },
				{ sessions: [accepted.updated], tasks: [] },
			);
		return accepted;
	}

	/** 作者消息持久入队；相同命令返回原回执。 */
	queueInbox(sessionId: string, text: string, commandId?: string, fingerprintInput?: unknown): { sequence: number } {
		this.#requireOpen();
		return this.#store.queueInbox(sessionId, text, commandId, fingerprintInput);
	}

	firstInboxText(sessionId: string): string {
		this.#requireOpen();
		return this.#store.firstInboxText(sessionId);
	}

	readInbox(sessionId: string): { sequence: number; text: string }[] {
		this.#requireOpen();
		return this.#store.readInbox(sessionId);
	}

	appendSessionEvents(events: readonly SessionEvent[], ownerFence?: ExecutionStateSnapshot["ownerFence"]): void {
		this.#requireOpen();
		this.#store.appendSessionEvents(events, ownerFence);
	}

	readSessionEvents(sessionId: string, afterSequence = 0): SessionEvent[] {
		this.#requireOpen();
		return this.#store.readSessionEvents(sessionId, afterSequence);
	}

	/** 导入原作是系统生成的 ChangeSet：要求 checkout 干净，过 Checker 才成为新版本。 */
	async ingestSource(input: IngestSourceInput): Promise<LocalProjectSourceIngestResult> {
		this.#requireOpen();
		const base = await this.#canon.snapshotForProject(this.projectId, await this.refreshHead());
		const revision = await this.commitManagedChangeSet(sourceIngestChangeSet(base, input));
		const source = inspectStorySourcesCandidate(
			await this.#canon.snapshotForProject(this.projectId, revision.id),
		).find((item) => item.sourceId === input.sourceId);
		if (source === undefined)
			throw new ArtifactError("source_not_found", `Source not found after ingest: ${input.sourceId}`);
		return { revision, source };
	}

	/**
	 * 只读回执，不同步作品目录：提交时作品目录已经是提交的内容，之后作者可能又改了它，那是新的候选。
	 * 2026-10-07 之前这里还按「父版本 → 这个版本」重写一遍作品目录，作者在两轮之间改过那些文件时，
	 * 要么整轮以 checkout_write_conflict 失败、每轮都卡在同一处，要么悄悄盖掉作者的修改。
	 */
	async committedRevision(commandId: string): Promise<ProjectRevision | undefined> {
		this.#requireOpen();
		return this.#canon.readCommitReceipt(this.projectId, commandId);
	}

	async #buildCheckoutCandidate(selection: CheckoutSelection = {}): Promise<BuiltCheckoutCandidate> {
		this.#requireOpen();
		const baseRevisionId = await this.refreshHead();
		const base = await this.#canon.snapshotForProject(this.projectId, baseRevisionId);
		const scanned = await readOpenStoryDirectory(this.paths.checkoutPath);

		const { files, unknown, remaining } = selectCheckout(base.artifacts, scanned, selection);
		const candidate = candidateFromStoryFiles(baseRevisionId, files, unknown);
		const operations = changeOperationsBetween(base, candidate);
		const byIdentity = (source: ArtifactCandidate) =>
			new Map(source.artifacts.map((file) => [artifactIdentityKey(file.identity), file]));
		const original = byIdentity(base);
		const selected = byIdentity(candidate);
		const entries: LocalProjectDiffEntry[] = operations.map((operation) => {
			const key = artifactIdentityKey(operation.identity);
			const before = original.get(key);
			const after = selected.get(key);
			return {
				kind: before === undefined ? "added" : after === undefined ? "deleted" : "modified",
				identity: copyArtifactIdentity(operation.identity),
				...(before ? { before: this.#diffSide(before) } : {}),
				...(after ? { after: this.#diffSide(after) } : {}),
			};
		});
		const diff: LocalProjectDiff = {
			projectId: this.projectId,
			baseRevisionId,
			state: entries.length === 0 ? "clean" : "dirty",
			entries,
			ignored: scanned.ignored,
		};
		return { base, candidate, diff, remaining, changeSet: { baseRevisionId, operations } };
	}

	#diffSide(artifact: CandidateArtifact): LocalProjectDiffSide {
		return {
			path: artifact.path,
			mediaType: artifact.mediaType,
			contentSha256: sha256(artifact.bytes),
			bytes: copyBytes(artifact.bytes),
		};
	}

	#filesForCandidate(candidate: ArtifactCandidate): OpenPackageFile[] {
		return candidate.artifacts
			.map((artifact) => ({
				path: artifact.path,
				mediaType: artifact.mediaType,
				bytes: copyBytes(artifact.bytes),
			}))
			.sort((left, right) => left.path.localeCompare(right.path));
	}

	async #filesForRevision(revisionId: string): Promise<OpenPackageFile[]> {
		return this.#filesForCandidate(await this.#canon.snapshotForProject(this.projectId, revisionId));
	}

	/** 调用者持作品锁。先确认待写入的字节，再推进唯一的版本指针，最后按原文摘要逐个同步。 */
	async #publishChange(
		changeSet: ChangeSet,
		before: readonly OpenPackageFile[],
		options: {
			after?: readonly OpenPackageFile[];
			command?: { commandId: string; fingerprint: string };
			kept?: string[];
		} = {},
	): Promise<ProjectRevision> {
		const revision = await this.#canon.commit(
			this.projectId,
			changeSet,
			validateStoryProjectCandidate,
			options.command,
			(id, files) => this.#checkout.prepare(before, options.after ?? files, id, changeSet.baseRevisionId),
		);
		this.#head = revision.id;
		await this.#checkout.recover(revision.id, options.kept);
		return revision;
	}

	#revisionFileChanges(
		before: readonly OpenPackageFile[],
		after: readonly OpenPackageFile[],
	): LocalRevisionFileChange[] {
		const beforeByPath = new Map(before.map((file) => [file.path, file]));
		const afterByPath = new Map(after.map((file) => [file.path, file]));
		const side = (file: OpenPackageFile): LocalRevisionFileSide => ({
			mediaType: file.mediaType,
			contentSha256: sha256(file.bytes),
			byteLength: file.bytes.byteLength,
		});
		const changes: LocalRevisionFileChange[] = [];
		for (const path of [...new Set([...beforeByPath.keys(), ...afterByPath.keys()])].sort()) {
			const previous = beforeByPath.get(path);
			const next = afterByPath.get(path);
			if (previous === undefined && next !== undefined) {
				changes.push({ kind: "added", path, after: side(next) });
			} else if (previous !== undefined && next === undefined) {
				changes.push({ kind: "deleted", path, before: side(previous) });
			} else if (
				previous !== undefined &&
				next !== undefined &&
				(previous.mediaType !== next.mediaType || sha256(previous.bytes) !== sha256(next.bytes))
			) {
				changes.push({ kind: "modified", path, before: side(previous), after: side(next) });
			}
		}
		return changes;
	}

	#recoverExecutionAfterProcessRestart(): void {
		// 2026-10-06 之前落盘的 paused 也在这里收敛成 idle（recoverUnfinished）。
		const unfinished = this.#store
			.loadExecutionEntities()
			.sessions.filter(
				(session) =>
					(session.status === "running" || (session.status as string) === "paused") &&
					(session.lease === undefined || !leaseHolderAlive(session.lease)),
			)
			.map((session) => `${session.id}@${session.version}`)
			.sort();
		if (unfinished.length === 0) return;
		const execution = this.createExecutionState();
		// 活着的 owner 不进入命令指纹：否则只读打开会保存一份空恢复回执，真正退出后同版本被去重，永远留在 running。
		execution.recoverUnfinished(`process-restart:dead-owner:${unfinished.join(",")}`, {
			holderAlive: leaseHolderAlive,
		});
	}

	#emitExecutionChanges(previous: ExecutionEntities, current: ExecutionEntities): void {
		if (this.#executionListeners.size === 0) return;
		const before = new Map<string, number>();
		const index = (
			type: ExecutionEntityType,
			entities: readonly ExecutionEntitySnapshot[],
			visit: (type: ExecutionEntityType, entity: ExecutionEntitySnapshot) => void,
		): void => {
			for (const entity of entities) visit(type, entity);
		};
		index("session", previous.sessions, (type, entity) => before.set(`${type}\0${entity.id}`, entity.version));
		index("task", previous.tasks, (type, entity) => before.set(`${type}\0${entity.id}`, entity.version));
		const emit = (entityType: ExecutionEntityType, entity: ExecutionEntitySnapshot): void => {
			if (before.get(`${entityType}\0${entity.id}`) === entity.version) return;
			const event: ExecutionStateEvent = {
				sequence: ++this.#executionEventSequence,
				type: "execution.entity.changed",
				entityType,
				entityId: entity.id,
				snapshot: structuredClone(entity),
			};
			for (const listener of this.#executionListeners) {
				try {
					listener(event);
				} catch {
					// UI projection listeners cannot roll back an already committed execution snapshot.
				}
			}
		};
		index("session", current.sessions, emit);
		index("task", current.tasks, emit);
	}

	#requireOpen(): void {
		if (this.#closed) throw new ArtifactError("local_project_closed", "Local Project service is closed");
	}
}
