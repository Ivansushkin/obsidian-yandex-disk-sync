import type { TFile } from "obsidian";
import { computeSha256 } from "../utils/hash-utils";
import { sameIndexValue } from "./canonical/transaction-rules";
import {
	freezeSelection,
	EncryptionReplacementRevokedError,
} from "../crypto/replacement";
import type { RemoteAuthorityObservation } from "./canonical/manager";
import { VaultAdapter } from "../api/vault-adapter";
import { YandexDiskClient } from "../api/yandex-client";
import type { FailureSummary, RetryProgress } from "../errors";
import { isConcurrentSyncChange, RemoteReadInterruptedError } from "../errors";
import { t } from "../i18n";
import type {
	SyncPhase,
	SyncProgress,
	SyncResult,
	SyncSessionKind,
	SyncState,
	YandexDiskSyncSettings,
} from "../types";
import { INITIAL_SYNC_STATE } from "../types";
import { logger, shortenDiagnosticValue } from "../utils/logger";
import { getAncestorDirectories } from "../utils/path-utils";
import {
	IndexManager,
	type CanonicalReadSession,
	type StartupReadSession,
	type EncryptionManifestRead,
} from "./canonical/manager";
import type {
	ExternalSyncBlock,
	ExternalSyncBlockKind,
	ForceRunOptions,
	IndexSaveCallback,
	SyncEventCallback,
	SyncGuardCallback,
	SyncGuardResult,
	SyncPreparation,
	SyncLifecycleContext,
	SyncLifecycleOutcome,
	SyncRunOptions,
} from "./contracts";
import {
	SyncCoordinator,
	type ActiveSyncSession,
	type SyncRunHooks,
	type QueuedSyncSession,
} from "./coordinator";
import * as syncErrors from "./errors";
import * as folderMutations from "./files/folder-mutations";
import * as fileOperations from "./files/operations";
import * as remoteMoves from "./files/remote-moves";
import * as fileRename from "./files/rename";
import * as realtimeSync from "./realtime/batch";
import { renameBatchNow } from "./realtime/rename-batch";
import {
	type DurableRenameEvent,
	type DurableFolderDeleteEvent,
	type FileRenameOutcome,
	type FolderMutationOutcome,
	type RealtimeBatchResult,
	type RealtimeFileEvent,
	type RenameBatchResult,
	type WatcherCausalContext,
} from "./realtime/rules";
import { ConflictResolver } from "./reconciliation/conflicts";
import * as reconciliationContext from "./reconciliation/context";
import * as encryptionRewrite from "./workflows/encryption-rewrite";
import {
	applyForceReplacement,
	isForceReplacementPlanConfirmed,
	resumeForceReplacement,
	type ForceReplacementDependencies,
	type ForceReplacementPorts,
} from "./workflows/force-replacement";
import {
	assertForceRecovery,
	type ForceDirection,
} from "./workflows/force-state";
import { receiveIndependentFiles } from "./workflows/pending-receive";
import { UploadPendingError } from "../errors";
import {
	isInterruptedFile,
	isOrdinaryFileUpload,
} from "./local/pending-uploads";
import * as fullSync from "./workflows/full";
export type {
	ExternalSyncBlock,
	ExternalSyncBlockKind,
	IndexSaveCallback,
	PhysicalRewriteUploadProof,
	SyncEventCallback,
	SyncGuardCallback,
	SyncGuardResult,
	SyncLifecycleContext,
	SyncLifecycleOutcome,
	SyncRunOptions,
} from "./contracts";
export class SyncEngine {
	private yandexClient: YandexDiskClient;
	private vaultAdapter: VaultAdapter;
	private indexManager: IndexManager;
	private conflictResolver: ConflictResolver;
	private settings: YandexDiskSyncSettings;

	private state: SyncState = { ...INITIAL_SYNC_STATE };
	private eventListeners: SyncEventCallback[] = [];
	private indexSaveCallback: IndexSaveCallback | null = null;
	private syncGuardCallback: SyncGuardCallback | null = null;
	private externalBlocks = new Map<
		ExternalSyncBlockKind,
		ExternalSyncBlock
	>();
	private isSyncing = false;
	private isPaused = false;
	private pauseGeneration = 0;
	private coordinator: SyncCoordinator;
	private uiOwnerSessionId: string | null = null;
	private sessionOutcomes = new Map<
		string,
		{
			outcome: NonNullable<SyncState["lastOutcome"]>;
			failure?: FailureSummary;
		}
	>();
	private delayedWatcherEvents = new WeakMap<TFile, string>();
	private expectedWatcherEvents = new Map<
		string,
		Set<{ consumed: boolean }>
	>();
	private watcherBoundary: Record<string, string> = {};

	/** Capture the observer's exact durable boundary without owning its event queue. */
	setWatcherBoundary(boundary: Record<string, string>): void {
		this.watcherBoundary = { ...boundary };
	}

	/** Share synchronous observation guards with the existing local mutation adapter. */
	setLocalObservationReader(
		read: (paths: readonly string[]) => number,
	): void {
		this.vaultAdapter.setLocalObservationReader(read);
	}
	private realtimeGuardValidationToken: string | undefined;
	private epochReplacementPending = false;

	private syncPauseCallbacks: Array<
		(context: SyncLifecycleContext) => void | Promise<void>
	> = [];
	private syncPrepareCallbacks: Array<
		(
			context: SyncLifecycleContext,
		) => SyncPreparation | Promise<SyncPreparation>
	> = [];
	private syncResumeCallbacks: Array<
		(outcome: SyncLifecycleOutcome) => void | Promise<void>
	> = [];
	private syncFinalizeCallbacks: Array<
		(
			context: SyncLifecycleContext,
			result: SyncResult,
		) => void | Promise<void>
	> = [];

	/** Surface transport backoff only inside the currently owned activity. */
	reportRetry(retry?: RetryProgress): void {
		if (this.state.status === "syncing") {
			this.updateState({ retry });
		}
	}

	hasPendingWork(): boolean {
		return this.coordinator.hasPendingWork();
	}

	constructor(
		yandexClient: YandexDiskClient,
		vaultAdapter: VaultAdapter,
		indexManager: IndexManager,
		settings: YandexDiskSyncSettings,
		private readonly isStopped: () => boolean = () => false,
	) {
		this.yandexClient = yandexClient;
		this.vaultAdapter = vaultAdapter;
		this.indexManager = indexManager;
		this.conflictResolver = new ConflictResolver();
		this.settings = settings;
		vaultAdapter?.setWriteLifetimeGuard?.(() => {
			const assertLifetime = this.createReadLifetimeGuard();
			const version = yandexClient.getReadConfigurationVersion();
			return () => {
				assertLifetime();
				if (
					this.isPaused ||
					yandexClient.getReadConfigurationVersion() !== version
				) {
					throw new Error("Local write interrupted");
				}
			};
		});
		this.coordinator = new SyncCoordinator({
			onPendingWorkChanged: () => this.updateState({}),
			onQueued: (session) => this.handleSessionQueued(session),
			onEnter: (session) => this.handleSessionEnter(session),
			onExit: (session, success, error) =>
				this.handleSessionExit(session, success, error),
		});
		logger.configure({
			contextProvider: () => {
				const session = this.coordinator.getActiveSession();
				return session
					? {
							sessionId: session.id,
							sessionKind: session.kind,
						}
					: undefined;
			},
		});
	}

	private forceReplacementPorts: ForceReplacementPorts | null = null;

	/** Wire plugin-owned Force callbacks separately from each verified run plan. */
	setForceReplacementPorts(ports: ForceReplacementPorts): void {
		this.forceReplacementPorts = ports;
	}

	private forceReplacementDependencies(): ForceReplacementDependencies {
		const readPorts = () => {
			if (!this.forceReplacementPorts) {
				throw new Error("Force replacement ports are not configured");
			}
			return this.forceReplacementPorts;
		};
		readPorts();
		const getSettings = () => this.settings;
		return {
			client: this.yandexClient,
			adapter: this.vaultAdapter,
			index: this.indexManager,
			get settings() {
				return getSettings();
			},
			get persist() {
				return readPorts().persist;
			},
			get password() {
				return readPorts().password;
			},
			get isCancelled() {
				return readPorts().isCancelled;
			},
			get watcherCutoff() {
				return readPorts().watcherCutoff;
			},
			get watcherBoundary() {
				return readPorts().watcherBoundary;
			},
			get hasLocalChanges() {
				return readPorts().hasLocalChanges;
			},
			get retireWatcherEvents() {
				return readPorts().retireWatcherEvents;
			},
			expectWatcherEvent: this.workflowWatcherEvent,
			progress: (phase, completed, total) =>
				this.setSyncPhase(phase, undefined, { completed, total }),
		};
	}

	/**
	 * Set callback for saving local index after auto-sync operations
	 */
	setIndexSaveCallback(callback: IndexSaveCallback): void {
		this.indexSaveCallback = callback;
	}

	/**
	 * Set callback that can block sync before any operation starts.
	 */
	setSyncGuardCallback(callback: SyncGuardCallback): void {
		this.syncGuardCallback = callback;
	}

	/** Set or clear one non-persisted startup/runtime safety block. */
	setExternalBlock(
		kind: ExternalSyncBlockKind,
		reason: string | null,
		failure?: FailureSummary,
	): void {
		if (reason) {
			this.externalBlocks.set(kind, {
				failure,
				kind,
				reason,
				code: this.getExternalBlockCode(kind),
				status: this.getExternalBlockStatus(kind),
			});
		} else {
			this.externalBlocks.delete(kind);
		}
		const active = this.getHighestPriorityExternalBlock();
		if (active) {
			this.setBlockedState(active.reason, active.status, active.failure);
		} else if (
			this.state.status === "encryption-required" ||
			this.state.status === "migration-required" ||
			this.state.status === "error"
		) {
			this.updateState({
				status: "idle",
				errorMessage: undefined,
				retry: undefined,
				failure: undefined,
				currentOperation: undefined,
				progress: undefined,
				phase: undefined,
			});
		}
	}

	/** Compatibility wrapper for encryption-transition callers and tests. */
	setExternalBlockReason(reason: string | null): void {
		this.setExternalBlock("encryption", reason);
	}

	/**
	 * Register a callback for the start of a reconciliation or maintenance session.
	 */
	onSyncPause(
		callback: (context: SyncLifecycleContext) => void | Promise<void>,
	): () => void {
		this.syncPauseCallbacks.push(callback);
		return () => {
			const index = this.syncPauseCallbacks.indexOf(callback);
			if (index >= 0) {
				this.syncPauseCallbacks.splice(index, 1);
			}
		};
	}

	/** Register local preparation that must finish before a full session queues. */
	onSyncPrepare(
		callback: (
			context: SyncLifecycleContext,
		) => SyncPreparation | Promise<SyncPreparation>,
	): () => void {
		this.syncPrepareCallbacks.push(callback);
		return () => {
			const index = this.syncPrepareCallbacks.indexOf(callback);
			if (index >= 0) {
				this.syncPrepareCallbacks.splice(index, 1);
			}
		};
	}

	/**
	 * Register a callback for the end of a reconciliation or maintenance session.
	 */
	onSyncResume(
		callback: (outcome: SyncLifecycleOutcome) => void | Promise<void>,
	): () => void {
		this.syncResumeCallbacks.push(callback);
		return () => {
			const index = this.syncResumeCallbacks.indexOf(callback);
			if (index >= 0) {
				this.syncResumeCallbacks.splice(index, 1);
			}
		};
	}

	/**
	 * Register reconciliation settlement that must finish before a successful
	 * result advances the local observed revision.
	 */
	onSyncFinalize(
		callback: (
			context: SyncLifecycleContext,
			result: SyncResult,
		) => void | Promise<void>,
	): () => void {
		this.syncFinalizeCallbacks.push(callback);
		return () => {
			const index = this.syncFinalizeCallbacks.indexOf(callback);
			if (index >= 0) {
				this.syncFinalizeCallbacks.splice(index, 1);
			}
		};
	}

	/** Replacing UI settings must not revoke a file creation already in flight. */
	private receiveScope(settings: YandexDiskSyncSettings) {
		return {
			selection: freezeSelection(
				settings,
				this.vaultAdapter.vault.configDir,
			),
			deviceId: settings.deviceId,
			remotePath: settings.remotePath,
			enableEncryption: settings.enableEncryption,
			encryptionSalt: settings.encryptionSalt,
			encryptionProfileId: settings.encryptionProfileId,
			encryptionRevision: settings.encryptionRevision,
		};
	}

	private activeReceiveScope?: ReturnType<SyncEngine["receiveScope"]>;

	updateSettings(settings: YandexDiskSyncSettings): void {
		if (
			this.activeReceiveScope &&
			!sameIndexValue(
				this.activeReceiveScope,
				this.receiveScope(settings),
			)
		) {
			this.activeReceiveScope = undefined;
		}
		this.settings = settings;
	}

	/**
	 * Get current synchronization state
	 */
	getState(): SyncState {
		return { ...this.state };
	}

	/**
	 * Check if synchronization is in progress
	 */
	isSyncInProgress(): boolean {
		return this.isSyncing || this.uiOwnerSessionId !== null;
	}

	/**
	 * Check if synchronization is paused
	 */
	isSyncPaused(): boolean {
		return this.isPaused;
	}

	private pendingWatcherPaths?: () => string[];

	setPendingWatcherPaths(read: () => string[]): void {
		this.pendingWatcherPaths = read;
	}

	/** A pending upload allows only independent creates, never full settlement. */
	private async recoverFullUploads(
		context: SyncLifecycleContext,
		result: SyncResult,
		assertCurrent?: () => void,
	): Promise<void> {
		const lifetime = this.createReadLifetimeGuard();
		const scope = this.receiveScope(this.settings);
		this.activeReceiveScope = scope;
		const current = (phase?: "verified") => {
			// Pause revokes further I/O, but a verified create still belongs to this session.
			if (this.isPaused) {
				if (phase !== "verified") {
					throw new RemoteReadInterruptedError();
				}
			} else {
				lifetime();
				assertCurrent?.();
			}
			if (
				this.isStopped() ||
				this.coordinator.getActiveSession()?.id !== context.sessionId ||
				this.activeReceiveScope !== scope ||
				scope.selection.configDir !== this.vaultAdapter.vault.configDir
			) {
				throw new UploadPendingError();
			}
		};
		const read = this.indexManager.createCanonicalReadSession(
			current,
			true,
		);
		try {
			const report = await this.yandexClient.inspectPendingUploads(
				current,
				true,
				read,
			);
			current();
			if (!report.unresolved) {
				return;
			}
			if (
				report.canReceiveNew &&
				this.pendingWatcherPaths &&
				this.indexSaveCallback
			) {
				const guard = (phase?: "verified") => {
					current(phase);
					if (
						this.getHighestPriorityExternalBlock() ||
						this.forceReplacementPorts?.getRecovery?.()
					) {
						throw new UploadPendingError();
					}
				};
				guard();
				// The full session resumes the watcher in its finally block.
				await this.notifySyncPauseCallbacks(context);
				await receiveIndependentFiles(
					this.fullSyncDependencies(),
					this.indexManager.uploadStore.getPendingUploads(),
					this.pendingWatcherPaths,
					guard,
					result,
					read,
				);
				guard();
				throw new UploadPendingError(true);
			}
			throw new UploadPendingError();
		} finally {
			read.close();
			this.activeReceiveScope = undefined;
		}
	}

	hasInterruptedUpload(): boolean {
		return (
			this.indexManager.uploadStore
				?.getPendingUploads()
				.some(isInterruptedFile) ?? false
		);
	}

	/** Pre-full renames and deletions must pass the same admission check as full sync. */
	async prepareWatcherDrain(): Promise<SyncPreparation> {
		if (
			this.indexManager.uploadStore
				?.getPendingUploads()
				.some(isOrdinaryFileUpload)
		) {
			const lifetime = this.createReadLifetimeGuard();
			const current = () => {
				lifetime();
				if (this.isPaused) {
					throw new UploadPendingError();
				}
			};
			return this.coordinator.run(
				"maintenance",
				async (): Promise<SyncPreparation> => {
					current();
					const review =
						await this.yandexClient.inspectPendingUploads(
							current,
							true,
						);
					current();
					if (review.unresolved) {
						if (!review.canReceiveNew) {
							throw new UploadPendingError();
						}
						return "receive-only";
					}
				},
			);
		}
	}

	/**
	 * Serialize an encryption transition and buffer watcher events until it
	 * has fully completed.
	 */
	async runExclusiveMaintenance<T>(task: () => Promise<T>): Promise<T> {
		return await this.coordinator.run("maintenance", async () => {
			const context = this.getSyncLifecycleContext();
			let success = false;
			try {
				await this.yandexClient.recoverPendingUploads?.();
				await this.notifySyncPauseCallbacks(context);
				const result = await task();
				success = true;
				return result;
			} finally {
				await this.notifySyncResumeCallbacks({
					...context,
					success,
				});
			}
		});
	}

	/** Show post-commit maintenance cleanup without replacing session ownership. */
	showMaintenanceCleanupPhase(): void {
		if (this.coordinator.getActiveKind() === "maintenance") {
			this.setSyncPhase("cleanup");
		}
	}

	/** Keep an outer full activity visible while pre-full realtime work drains. */
	showFullQueueWaitPhase(sessionId: string): void {
		if (this.uiOwnerSessionId === sessionId) {
			this.setSyncPhase("queued");
		}
	}

	/**
	 * Consume a watcher event produced by a local mutation performed by the
	 * sync engine itself.
	 */
	consumeInternalWatcherEvent(
		path: string,
		action: "upload" | "delete" | "rename",
		file?: TFile,
	): boolean {
		const key = `${action}:${path}`;
		if (file && action === "delete") {
			const current = this.vaultAdapter.getFile?.(path);
			if (this.delayedWatcherEvents.get(file) === key) {
				this.delayedWatcherEvents.delete(file);
				return true;
			}
			if (current && current !== file) {
				return true;
			}
		}
		const receipts = this.expectedWatcherEvents.get(key);
		const receipt =
			receipts && [...receipts].find((value) => !value.consumed);
		if (!receipts || !receipt) {
			return (
				action === "delete" &&
				[...getAncestorDirectories([path])].some((parent) =>
					this.expectedWatcherEvents.has(`delete:${parent}`),
				)
			);
		}
		receipt.consumed = true;
		logger.debug("Suppressed internal watcher event", {
			action,
			path,
			remainingExpectedEvents: receipts.size,
		});
		return true;
	}

	/** A delayed notification can point at a real edit on the same mutable Vault object. */
	takeDelayedUploadCheck(file: TFile): (() => Promise<boolean>) | undefined {
		const path = file.path;
		if (this.delayedWatcherEvents.get(file) !== `upload:${path}`) {
			return;
		}
		this.delayedWatcherEvents.delete(file);
		const baseline = this.indexManager.getLocalIndex().files[path];
		if (!baseline || baseline.deleted || !baseline.sha256) {
			return;
		}
		const expected = baseline.sha256;
		return async () => {
			try {
				const sha256 = await computeSha256(
					await this.vaultAdapter.readFile(path),
				);
				return (
					sha256 === expected &&
					this.vaultAdapter.getFile(path) === file
				);
			} catch {
				return false;
			}
		};
	}

	private expectWatcherEvent(
		path: string,
		action: "upload" | "delete" | "rename",
	): () => void {
		const key = `${action}:${path}`;
		const receipts =
			this.expectedWatcherEvents.get(key) ??
			new Set<{ consumed: boolean }>();
		const original =
			action === "delete" ? this.vaultAdapter.getFile?.(path) : null;
		const receipt = { consumed: false };
		receipts.add(receipt);
		this.expectedWatcherEvents.set(key, receipts);
		logger.debug("Registered expected internal watcher event", {
			action,
			path,
			expectedEvents: receipts.size,
		});
		return () => {
			if (!receipt.consumed) {
				const current = this.vaultAdapter.getFile?.(path);
				if (original && current !== original) {
					this.delayedWatcherEvents.set(original, key);
				} else if (action === "upload" && current) {
					this.delayedWatcherEvents.set(current, key);
				}
			}
			receipts.delete(receipt);
			if (
				receipts.size === 0 &&
				this.expectedWatcherEvents.get(key) === receipts
			) {
				this.expectedWatcherEvents.delete(key);
			}
		};
	}

	/**
	 * Subscribe to state changes
	 */
	onStateChange(callback: SyncEventCallback): () => void {
		this.eventListeners.push(callback);
		return () => {
			const index = this.eventListeners.indexOf(callback);
			if (index >= 0) {
				this.eventListeners.splice(index, 1);
			}
		};
	}

	/**
	 * Notify listeners about state change
	 */
	private notifyStateChange(): void {
		for (const listener of this.eventListeners) {
			try {
				listener(this.state);
			} catch (e) {
				logger.error("Error in state handler:", { error: e });
			}
		}
	}

	/**
	 * Update state
	 */
	private updateState(partial: Partial<SyncState>): void {
		this.state = { ...this.state, ...partial };
		this.notifyStateChange();
	}

	/** Start representing a coordinator session without replacing an outer owner. */
	private beginUiActivity(
		sessionId: string,
		sessionKind: SyncSessionKind,
		phase: SyncPhase,
		startedAt = Date.now(),
	): boolean {
		if (this.uiOwnerSessionId && this.uiOwnerSessionId !== sessionId) {
			return false;
		}
		const existingOwner = this.uiOwnerSessionId === sessionId;
		this.uiOwnerSessionId = sessionId;
		this.updateState({
			status: "syncing",
			lastOutcome:
				sessionKind === "maintenance"
					? this.state.lastOutcome
					: undefined,
			errorMessage: undefined,
			retry: undefined,
			failure: undefined,
			sessionId,
			sessionKind,
			startedAt: existingOwner
				? (this.state.startedAt ?? startedAt)
				: startedAt,
		});
		this.setSyncPhase(phase);
		return true;
	}

	/** Update one honest phase and clear stale determinate progress by default. */
	private setSyncPhase(
		phase: SyncPhase,
		currentOperation = this.getPhaseLabel(phase),
		progress?: SyncProgress,
	): void {
		this.updateState({
			phase,
			currentOperation,
			progress:
				progress && progress.total > 0
					? {
							completed: Math.min(
								Math.max(0, progress.completed),
								progress.total,
							),
							total: progress.total,
						}
					: undefined,
		});
	}

	/** Resolve the localized default operation text for a stable phase. */
	private getPhaseLabel(phase: SyncPhase): string {
		const keys: Record<SyncPhase, Parameters<typeof t>[0]> = {
			"preparing-local": "status.op.preparing_local",
			queued: "status.op.queued",
			validating: "status.op.validating",
			"checking-remote": "status.op.checking_remote_folder",
			"loading-index": "status.op.loading_remote_index",
			"scanning-local": "status.op.scanning_local_files",
			"scanning-remote": "status.op.getting_remote_files",
			analyzing: "status.op.analyzing_changes",
			"creating-folders": "status.op.creating_folders",
			applying: "status.op.applying_changes",
			"saving-index": "status.op.saving_indexes",
			cleanup: "status.op.cleanup",
			finalizing: "status.op.finalizing",
		};
		return t(keys[phase]);
	}

	/** Represent a session as waiting without replacing an outer UI owner. */
	private handleSessionQueued(session: QueuedSyncSession): void {
		this.beginUiActivity(
			session.id,
			session.kind,
			"queued",
			session.enqueuedAt,
		);
	}

	/** Represent a coordinator session after it obtains exclusive ownership. */
	private handleSessionEnter(session: ActiveSyncSession): void {
		this.beginUiActivity(
			session.id,
			session.kind,
			"validating",
			session.enqueuedAt,
		);
	}

	/** Publish the terminal status only after coordinator settlement completes. */
	private handleSessionExit(
		session: ActiveSyncSession,
		success: boolean,
		error?: unknown,
	): void {
		const recorded = this.sessionOutcomes.get(session.id);
		this.sessionOutcomes.delete(session.id);
		if (this.uiOwnerSessionId !== session.id) {
			return;
		}
		this.uiOwnerSessionId = null;
		const activeBlock = this.getHighestPriorityExternalBlock();
		const failed =
			!success ||
			recorded?.outcome === "error" ||
			(this.state.status === "error" && !activeBlock);
		const outcome =
			failed || activeBlock
				? "error"
				: (recorded?.outcome ??
					(session.kind === "maintenance" ? "success" : "deferred"));
		const terminalFailure =
			error instanceof Error
				? syncErrors.createSyncFailure(error, {
						stage: this.state.phase ?? session.kind,
						action: "unknown",
					}).summary
				: (activeBlock?.failure ??
					recorded?.failure ??
					(failed ? this.state.failure : undefined));
		this.updateState({
			status: this.isPaused
				? "paused"
				: (activeBlock?.status ?? (failed ? "error" : "idle")),
			failure: terminalFailure,
			lastOutcome:
				session.kind === "maintenance" && outcome === "success"
					? this.state.lastOutcome === "deferred"
						? "deferred"
						: undefined
					: outcome,
			lastSyncTime:
				outcome === "success" && session.kind !== "maintenance"
					? Date.now()
					: this.state.lastSyncTime,
			errorMessage:
				error instanceof Error
					? syncErrors.formatOperationFailure(terminalFailure!)
					: activeBlock
						? activeBlock.reason
						: failed
							? terminalFailure
								? syncErrors.formatOperationFailure(
										terminalFailure,
									)
								: this.state.errorMessage
							: undefined,
			sessionId: undefined,
			sessionKind: undefined,
			phase: undefined,
			startedAt: undefined,
			currentOperation: undefined,
			progress: undefined,
			retry: undefined,
		});
	}

	/** Record domain completion separately from promise fulfillment and UI ownership. */
	private recordSessionOutcome(
		sessionId: string,
		pending: boolean,
		failure?: FailureSummary,
	): void {
		this.sessionOutcomes.set(sessionId, {
			outcome: failure ? "error" : pending ? "deferred" : "success",
			failure,
		});
	}

	/** Retained rename or folder work cannot publish a successful exchange. */
	private recordMutationOutcome(
		sessionId: string,
		results: readonly (FileRenameOutcome | FolderMutationOutcome)[],
	): void {
		this.recordSessionOutcome(
			sessionId,
			results.length === 0 ||
				results.some(
					(result) =>
						result.status === "retry" ||
						("requiresFullSync" in result &&
							Boolean(result.requiresFullSync)) ||
						("requiresUserAction" in result &&
							Boolean(result.requiresUserAction)) ||
						("unresolved" in result &&
							(result.unresolved ?? 0) > 0),
				),
			results.find((result) => result.retryFailure)?.retryFailure,
		);
	}

	/** Capture cancellation across startup reads before coordinator admission, including pause/resume ABA. */
	createReadLifetimeGuard(): () => void {
		const generation = this.pauseGeneration;
		return () => {
			if (this.isStopped() || this.pauseGeneration !== generation) {
				throw new Error("Read invocation interrupted");
			}
		};
	}

	/**
	 * Pause synchronization
	 */
	pause(): void {
		this.pauseGeneration++;
		this.yandexClient.interruptReads();
		this.isPaused = true;
		this.updateState({
			status: "paused",
			sessionId: undefined,
			sessionKind: undefined,
			phase: undefined,
			startedAt: undefined,
			currentOperation: undefined,
			progress: undefined,
			retry: undefined,
		});
		logger.info("Synchronization paused");
	}

	/**
	 * Resume synchronization
	 */
	resume(): void {
		this.isPaused = false;
		const activeBlock = this.getHighestPriorityExternalBlock();
		this.updateState({
			status: activeBlock?.status ?? "idle",
			errorMessage: activeBlock?.reason,
		});
		logger.info("Synchronization resumed");
	}

	/**
	 * Capture the causal baseline when a watcher event is observed.
	 */
	getWatcherCausalContext(): WatcherCausalContext {
		const local = this.indexManager.getLocalIndex();
		return {
			epoch: local.observedEpoch,
			baseRevision:
				local.observedEpoch === null ? null : local.observedRevision,
		};
	}

	/**
	 * Classify a deferred rename or deletion from the final in-memory state of
	 * a successful full reconciliation without performing remote operations.
	 */
	classifyPostFullEvent(
		event:
			DurableRenameEvent | DurableFolderDeleteEvent | RealtimeFileEvent,
	): Promise<FileRenameOutcome> {
		if (event.action !== "rename" && event.action !== "delete-folder") {
			const canonical = this.indexManager.getRemoteIndex();
			const file = canonical.files[event.path];
			const { deviceId } = this.settings;
			const local = this.indexManager.getLocalIndex().files[event.path];
			const unbound =
				event.mutationSeq === undefined &&
				event.mutationId === undefined;
			const covered =
				event.action === "delete" &&
				event.epoch === canonical.epoch &&
				(unbound ||
					(event.mutationSeq !== undefined &&
						event.mutationSeq > 0 &&
						event.mutationId ===
							`${deviceId}:${event.mutationSeq}` &&
						(canonical.appliedMutationSeq[deviceId] ?? 0) >=
							event.mutationSeq));
			const related = (item: { path: string; targetPath?: string }) =>
				item.path === event.path || item.targetPath === event.path;
			const settled =
				covered &&
				!this.indexManager.getPendingMutations().some(related) &&
				!this.indexManager.getPendingPhysicalActions().some(related) &&
				!Object.values(canonical.moves).some(
					(move) =>
						move.pending &&
						(move.fromPath === event.path ||
							move.toPath === event.path),
				);
			let status: FileRenameOutcome["status"] = "retry";
			if (settled && (!file || file.deleted)) {
				status = "completed";
			} else if (
				settled &&
				file &&
				!file.deleted &&
				local &&
				!local.deleted &&
				local.sha256 === file.sha256
			) {
				status = "superseded";
			}
			return Promise.resolve({
				status,
				canonicalRevision: canonical.revision,
				epoch: canonical.epoch,
				remoteStarted: false,
				reason: unbound
					? "local-successor"
					: "delete-after-pending-put",
			});
		}
		return fileRename.classifyPostFullRenameOutcome(
			this.fileRenameDependencies(),
			event,
		);
	}

	/**
	 * Perform full synchronization
	 */
	async fullSync(
		options?: SyncRunOptions,
		startupReads?: StartupReadSession,
	): Promise<SyncResult> {
		const pendingForce = this.forceReplacementPorts?.getRecovery?.();
		const forceReplacement = pendingForce?.direct
			? {
					plan: await resumeForceReplacement(
						this.forceReplacementDependencies(),
						pendingForce,
					),
					backupMode: pendingForce.backupMode,
				}
			: undefined;
		const adoption: fullSync.FullSyncContext = {
			adoptionSnapshot: null,
			adoptedEpoch: null,
		};
		const invocationPauseGeneration = this.pauseGeneration;
		const run = async (preparation?: SyncPreparation) => {
			let readSession: CanonicalReadSession | undefined = startupReads;
			const assertCurrent = () => readSession?.assertCurrent();
			const sessionId = this.coordinator.getActiveSession()?.id;
			startupReads?.bind(() => {
				if (
					this.isStopped() ||
					this.isPaused ||
					this.pauseGeneration !== invocationPauseGeneration ||
					this.coordinator.getActiveSession()?.id !== sessionId
				) {
					throw new Error("Full startup read session interrupted");
				}
			});
			try {
				const result = await this.runSyncSession(
					{ ...options, forceReplacement },
					async (result, startTime, validationToken) => {
						if (forceReplacement) {
							const applied = await applyForceReplacement(
								this.forceReplacementDependencies(),
								forceReplacement.plan,
								forceReplacement.backupMode,
							);
							result.uploaded += applied.uploaded;
							result.downloaded += applied.downloaded;
							result.deleted += applied.deleted;
							result.errors.push(...applied.errors);
							if (!applied.completed) {
								result.deferred = applied.errors.length === 0;
								return;
							}
							result.replacementCommitted = true;
						}
						const deps = this.fullSyncDependencies(
							validationToken,
							!forceReplacement &&
								!options?.skipMaintenanceGuard &&
								!options?.skipEncryptionGuard,
							startupReads,
						);
						readSession = deps.canonicalReadSession;
						const reconcile = () =>
							fullSync.reconcileFullSync(
								deps,
								options,
								adoption,
								result,
								startTime,
								validationToken,
							);
						return await (deps.canonicalReadSession
							? this.yandexClient.withWriteGuard(
									assertCurrent,
									reconcile,
								)
							: reconcile());
					},
					(result) =>
						`Full reconciliation completed: uploaded ${result.uploaded}, downloaded ${result.downloaded}, deleted ${result.deleted}, conflicts ${result.conflicts}, errors ${result.errors.length}`,
					startupReads,
					assertCurrent,
					preparation,
				);
				if (adoption.adoptionSnapshot && !result.success) {
					fullSync.restoreAdoptionSnapshot(
						this.indexManager,
						adoption.adoptionSnapshot,
					);
					if (this.indexSaveCallback) {
						await this.indexSaveCallback();
					}
				}
				fullSync.reportEpochAdoption(adoption, result);
				return result;
			} finally {
				this.indexManager.endEpochAdoption?.();
			}
		};
		let result: SyncResult;
		try {
			result = await this.runCoordinatedSession("full", options, run);
		} catch (error) {
			if (adoption.adoptionSnapshot) {
				fullSync.restoreAdoptionSnapshot(
					this.indexManager,
					adoption.adoptionSnapshot,
				);
				if (this.indexSaveCallback) {
					await this.indexSaveCallback();
				}
			}
			const failure = syncErrors.createSyncError(
				error,
				"",
				"none",
				"preparing-local",
			);
			logger.warn("Full reconciliation preparation failed", {
				error: failure.failureCause,
			});
			result = this.createEmptyResult(Date.now());
			result.success = false;
			result.endTime = Date.now();
			result.errors.push(failure);
			syncErrors.summarizeSyncFailure(result, "preparing-local");
		}
		// Both watcher preparation and the full session may check the same receipt.
		if (
			!forceReplacement &&
			!this.isPaused &&
			!this.isStopped() &&
			!this.getHighestPriorityExternalBlock() &&
			result.errors.length > 0 &&
			result.errors.every((error) => error.failure?.receiptCheck) &&
			this.yandexClient.canAwaitFileUploads()
		) {
			result.awaitingUpload = true;
		}
		return result;
	}

	/** Keep watcher work local until a new installation has received the cloud baseline. */
	isInitialRemoteReceivePending(): boolean {
		return this.indexManager.isInitialRemoteReceivePending?.() ?? false;
	}

	/**
	 * Rewrite only the physical representation of every live canonical file
	 * preserving causal history for legacy guarded rewrites; an explicit
	 * authoritative transition publishes its own replacement epoch.
	 */
	async reencodeRemoteFiles(options?: SyncRunOptions): Promise<SyncResult> {
		if (!options?.verifyPhysicalRewriteUpload) {
			throw new Error(
				"Encryption rewrite requires exact target upload proof",
			);
		}
		const run = async () =>
			await this.runSyncSession(
				options,
				async (result) => {
					const lifetime = this.createReadLifetimeGuard();
					const configuration =
						this.yandexClient.getReadConfigurationVersion();
					return await this.yandexClient.withWriteGuard(
						() => {
							try {
								lifetime();
								if (
									this.yandexClient.getReadConfigurationVersion() !==
									configuration
								) {
									throw new Error(
										"Encryption rewrite configuration changed",
									);
								}
							} catch (error) {
								if (options.authoritativeEncryption) {
									throw new EncryptionReplacementRevokedError(
										"Encryption rewrite lifetime or configuration ended",
									);
								}
								throw error;
							}
						},
						() =>
							encryptionRewrite.rewriteRemoteFiles(
								this.encryptionRewriteDependencies(),
								options,
								result,
							),
					);
				},
				(result) =>
					`Encryption rewrite completed: uploaded ${result.uploaded}, errors ${result.errors.length}`,
			);
		return await this.runCoordinatedSession("maintenance", options, run);
	}

	/** Replace the selected remote destination from a confirmed local plan. */
	async forceSyncFromLocal(options?: ForceRunOptions): Promise<SyncResult> {
		return await this.runForceReplacement("from_local", options);
	}

	/** Replace the selected local destination from a confirmed remote plan. */
	async forceSyncFromRemote(options?: ForceRunOptions): Promise<SyncResult> {
		return await this.runForceReplacement("from_remote", options);
	}

	/** Admit a new Force before any guard, lifecycle callback or storage access. */
	private async runForceReplacement(
		direction: ForceDirection,
		options?: ForceRunOptions,
	): Promise<SyncResult> {
		const replacement = options?.forceReplacement;
		const plan = replacement?.plan;
		if (
			!replacement ||
			!plan?.scope ||
			!isForceReplacementPlanConfirmed(plan) ||
			plan.recovery?.direct?.format !== "direct-v1" ||
			plan.recovery.direction !== direction ||
			plan.recovery.phase !== "prepared" ||
			typeof plan.assertConfiguration !== "function" ||
			!["with-backup", "without-backup"].includes(replacement.backupMode)
		) {
			return this.createErrorResult(
				"Force requires a confirmed Direct plan for the requested direction",
			);
		}
		try {
			assertForceRecovery({
				...plan.recovery,
				backupMode: replacement.backupMode,
			});
		} catch {
			return this.createErrorResult(
				"Force requires a valid, confirmed Direct plan",
			);
		}
		const runOptions = {
			forceReplacement: replacement,
			onActivity: options?.onActivity,
		};
		const run = async () => {
			if (plan.recovery.phase !== "prepared") {
				return this.createErrorResult(
					"Force plan has already been applied",
				);
			}
			return await this.runSyncSession(
				runOptions,
				async (result) => {
					const applied = await applyForceReplacement(
						this.forceReplacementDependencies(),
						plan,
						replacement.backupMode,
					);
					result.replacementCommitted = applied.completed;
					result.epochAdopted = applied.completed;
					result.deferred =
						!applied.completed && applied.errors.length === 0;
					result.uploaded = applied.uploaded;
					result.downloaded = applied.downloaded;
					result.deleted = applied.deleted;
					result.errors.push(...applied.errors);
				},
				(result) =>
					`Force sync ${direction} completed: uploaded ${result.uploaded}, downloaded ${result.downloaded}, deleted ${result.deleted}, errors ${result.errors.length}`,
			);
		};
		return await this.runCoordinatedSession("force", runOptions, run);
	}

	/**
	 * Upload file to Yandex Disk.
	 *
	 * When `stampRemoteMtime` is true (default) the server-side mtime of the
	 * just-uploaded resource is fetched and stored on the remote index entry so
	 * the next sync can detect external remote changes via server-mtime
	 * comparison. Set it to false for bulk upload flows that perform a single
	 * batch re-read of the remote file list afterwards (see
	 * `IndexManager.applyServerMtimes`); this saves one `getResource` API call
	 * per uploaded file.
	 */
	async uploadFile(
		path: string,
		skipFolderCheck = false,
		stampRemoteMtime = true,
		snapshot?: { content: ArrayBuffer; sha256: string },
	): Promise<void> {
		return fileOperations.uploadFile(
			this.fileOperationsDependencies(),
			path,
			skipFolderCheck,
			stampRemoteMtime,
			snapshot,
		);
	}

	/**
	 * Download file from Yandex Disk.
	 * `serverMtime` is the server-side modification time of the remote resource
	 * (typically `remoteMeta.mtime` from the conflict resolver), used to stamp
	 * {@link FileMetadata.remoteMtime} on the remote index entry without an
	 * extra API call. When omitted, the server mtime is fetched best-effort.
	 */
	async downloadFile(
		path: string,
		serverMtime?: number,
		expectedLocalSha?: string | null,
	): Promise<void> {
		return fileOperations.downloadFile(
			this.fileOperationsDependencies(),
			path,
			serverMtime,
			expectedLocalSha,
		);
	}

	/**
	 * Delete file on Yandex Disk
	 */
	async deleteRemoteFile(path: string): Promise<void> {
		await fileOperations.deleteRemoteFile(
			this.fileOperationsDependencies(),
			path,
		);
	}

	/**
	 * Delete local file
	 */
	async deleteLocalFile(path: string): Promise<void> {
		await fileOperations.deleteLocalFile(
			this.fileOperationsDependencies(),
			path,
		);
	}

	/**
	 * Apply sequential file windows within one realtime coordinator session.
	 *
	 * The settlement callback receives each window once, before the next read.
	 * @returns Aggregate metadata used to acknowledge only completed or
	 * causally superseded watcher work.
	 */
	async syncFileBatch(
		events: RealtimeFileEvent[],
		settle?: (
			result: RealtimeBatchResult,
			context: SyncLifecycleContext,
		) => void | Promise<void>,
	): Promise<RealtimeBatchResult> {
		let windowsSettled = false;
		const batchResult = await this.runRealtime(
			async () => {
				const deps = this.realtimeSyncDependencies(async (result) => {
					if (this.epochReplacementPending) {
						result.requiresFullSync = "epoch-replaced";
					}
					const session = this.coordinator.getActiveSession()!;
					await settle?.(result, {
						sessionId: session.id,
						kind: session.kind,
					});
					windowsSettled = true;
				});
				const lifetime = this.indexManager.createCanonicalReadSession(
					this.createReadLifetimeGuard(),
				);
				deps.readCanonical = lifetime;
				deps.assertCurrent = () => lifetime.assertCurrent();
				try {
					return await this.yandexClient.withWriteGuard(
						() => lifetime.assertCurrent(),
						() => realtimeSync.reconcileRealtimeBatch(deps, events),
					);
				} finally {
					lifetime.close();
				}
			},
			{
				settle: async (outcome, session) => {
					if (outcome.status === "fulfilled") {
						if (!windowsSettled) {
							await settle?.(outcome.value, {
								sessionId: session.id,
								kind: session.kind,
							});
						}
						const result = outcome.value;
						this.recordSessionOutcome(
							session.id,
							result.retry.length > 0 ||
								Boolean(result.requiresFullSync) ||
								this.epochReplacementPending ||
								result.uploadReceipts.some(
									(receipt) =>
										receipt.status === "pending-put",
								),
							result.retryFailure,
						);
					}
				},
			},
		).finally(() => {
			this.realtimeGuardValidationToken = undefined;
		});
		if (this.epochReplacementPending) {
			batchResult.requiresFullSync = "epoch-replaced";
		}
		return batchResult;
	}

	/** Run ordinary independent renames with shared commits and owned settlement. */
	async renameBatch(
		events: readonly DurableRenameEvent[],
		settle: (
			outcomes: RenameBatchResult,
			lifecycle: SyncLifecycleContext,
		) => void | Promise<void>,
	): Promise<RenameBatchResult | null> {
		return await this.runRealtime(
			() => {
				this.setSyncPhase("applying", t("status.op.renaming_file"));
				const deps = this.fileRenameDependencies();
				return this.yandexClient.withWriteGuard(deps.assertActive, () =>
					renameBatchNow(deps, events),
				);
			},
			{
				settle: async (result, session) => {
					if (result.status === "fulfilled" && result.value) {
						await settle(result.value, {
							sessionId: session.id,
							kind: session.kind,
						});
						this.recordMutationOutcome(
							session.id,
							result.value.map((item) => item.outcome),
						);
					}
				},
			},
		).finally(() => {
			this.realtimeGuardValidationToken = undefined;
		});
	}

	/**
	 * Rename file on Yandex Disk
	 */
	async renameFile(
		oldPath: string,
		newPath: string,
		context?: WatcherCausalContext,
		settle?: (
			outcome: FileRenameOutcome,
			lifecycle: SyncLifecycleContext,
		) => void | Promise<void>,
	): Promise<FileRenameOutcome> {
		return await this.runRealtime(
			() => {
				this.setSyncPhase("applying", t("status.op.renaming_file"));
				const deps = this.fileRenameDependencies();
				return this.yandexClient.withWriteGuard(deps.assertActive, () =>
					fileRename.renameFileNow(deps, oldPath, newPath, context),
				);
			},
			{
				settle: async (outcome, session) => {
					if (outcome.status === "fulfilled") {
						await settle?.(outcome.value, {
							sessionId: session.id,
							kind: session.kind,
						});
						this.recordMutationOutcome(session.id, [outcome.value]);
					}
				},
			},
		).finally(() => {
			this.realtimeGuardValidationToken = undefined;
		});
	}

	/**
	 * Synchronize deletion of a folder as one logical prefix mutation.
	 */
	async deleteFolder(
		path: string,
		context: WatcherCausalContext = this.getWatcherCausalContext(),
		onPrepared?: (outcome: FolderMutationOutcome) => void | Promise<void>,
		settle?: (outcome: FolderMutationOutcome) => void | Promise<void>,
	): Promise<FolderMutationOutcome> {
		return await this.enqueueRealtime(
			async () => {
				return await folderMutations.deleteFolderNow(
					this.folderMutationsDependencies(),
					path,
					context,
					onPrepared,
				);
			},
			async (result, sessionId) => {
				await settle?.(result);
				this.recordMutationOutcome(sessionId, [result]);
			},
		);
	}

	/**
	 * Synchronize a folder rename while preserving a logical move marker.
	 */
	async renameFolder(
		oldPath: string,
		newPath: string,
		context: WatcherCausalContext = this.getWatcherCausalContext(),
		onPrepared?: (outcome: FolderMutationOutcome) => void | Promise<void>,
		settle?: (outcome: FolderMutationOutcome) => void | Promise<void>,
	): Promise<FolderMutationOutcome> {
		return await this.enqueueRealtime(
			async () => {
				return await folderMutations.renameFolderNow(
					this.folderMutationsDependencies(),
					oldPath,
					newPath,
					context,
					onPrepared,
				);
			},
			async (result, sessionId) => {
				await settle?.(result);
				this.recordMutationOutcome(sessionId, [result]);
			},
		);
	}

	/**
	 * Create an empty result for a new sync session.
	 */
	private createEmptyResult(startTime: number): SyncResult {
		return {
			success: true,
			uploaded: 0,
			downloaded: 0,
			deleted: 0,
			conflicts: 0,
			errors: [],
			startTime,
			endTime: 0,
		};
	}

	/** Recover accepted writes after queue admission, including pre-full watcher drains. */
	private runRealtime<T>(
		task: () => Promise<T>,
		hooks?: SyncRunHooks<T>,
	): Promise<T> {
		return this.coordinator.run(
			"realtime",
			async () => {
				await this.yandexClient.recoverPendingUploads?.();
				return task();
			},
			hooks,
		);
	}

	private async enqueueRealtime<T>(
		task: () => Promise<T>,
		classify?: (result: T, sessionId: string) => void | Promise<void>,
	): Promise<T> {
		return await this.runRealtime(async () => {
			this.setSyncPhase("applying", t("status.op.applying_realtime"));
			const result = await task();
			await classify?.(result, this.coordinator.getActiveSession()!.id);
			return result;
		});
	}

	/** Dispatch a session while allowing an owned maintenance body to nest. */
	private async runCoordinatedSession(
		kind: SyncSessionKind,
		options: SyncRunOptions | undefined,
		run: (preparation?: SyncPreparation) => Promise<SyncResult>,
	): Promise<SyncResult> {
		if (
			options?.skipMaintenanceGuard &&
			this.coordinator.getActiveKind() === "maintenance"
		) {
			return await run();
		}
		let preparedSessionId: string | null = null;
		let preparation: SyncPreparation = undefined;
		let preparationLifetime: AbortController | undefined;
		const unsubscribe = options?.onActivity
			? this.onStateChange((state) => {
					if (state.sessionId === preparedSessionId) {
						options.onActivity?.(state);
					}
				})
			: undefined;
		try {
			return await this.coordinator.run(kind, () => run(preparation), {
				settle: (settlement, session) => {
					if (settlement.status === "fulfilled") {
						const result = settlement.value;
						this.recordSessionOutcome(
							session.id,
							!result.success || Boolean(result.deferred),
							result.failure,
						);
					}
				},
				prepare: async (session) => {
					preparedSessionId = session.id;
					if (kind !== "full") {
						return;
					}
					this.beginUiActivity(
						session.id,
						session.kind,
						"preparing-local",
					);
					preparationLifetime = new AbortController();
					const context: SyncLifecycleContext = {
						preparationSignal: preparationLifetime.signal,
						sessionId: session.id,
						kind: session.kind,
						startup: options?.startup,
					};
					for (const callback of this.syncPrepareCallbacks) {
						if ((await callback(context)) === "receive-only") {
							preparation = "receive-only";
						}
					}
				},
			});
		} catch (error) {
			if (
				preparedSessionId &&
				this.uiOwnerSessionId === preparedSessionId
			) {
				this.uiOwnerSessionId = null;
				const failure = syncErrors.createSyncFailure(error, {
					stage: "preparing-local",
					action: "unknown",
				}).summary;
				this.updateState({
					status: "error",
					failure,
					errorMessage: syncErrors.formatOperationFailure(failure),
					sessionId: undefined,
					sessionKind: undefined,
					phase: undefined,
					startedAt: undefined,
					currentOperation: undefined,
					progress: undefined,
				});
			}
			throw error;
		} finally {
			preparationLifetime?.abort();
			unsubscribe?.();
		}
	}

	/**
	 * Notify listeners that sync has started.
	 */
	private async notifySyncPauseCallbacks(
		context: SyncLifecycleContext,
	): Promise<void> {
		for (const callback of this.syncPauseCallbacks) {
			await callback(context);
		}
	}

	/**
	 * Notify listeners that sync has ended.
	 */
	private async notifySyncResumeCallbacks(
		outcome: SyncLifecycleOutcome,
	): Promise<void> {
		let failure: { cause: unknown } | undefined;
		for (const callback of this.syncResumeCallbacks) {
			try {
				await callback({
					...outcome,
					success: outcome.success && !failure,
					epochAdopted: outcome.epochAdopted && !failure,
				});
			} catch (e) {
				failure ??= { cause: e };
				logger.error("Error in sync resume callback:", { error: e });
			}
		}
		if (failure && outcome.success) {
			throw failure.cause;
		}
	}

	/** Run durable reconciliation settlement before marking remote state observed. */
	private async notifySyncFinalizeCallbacks(
		context: SyncLifecycleContext,
		result: SyncResult,
		assertCurrent?: () => void,
	): Promise<void> {
		for (const callback of this.syncFinalizeCallbacks) {
			assertCurrent?.();
			await callback(context, result);
			assertCurrent?.();
		}
	}

	/**
	 * Capture immutable coordinator identity for watcher lifecycle callbacks.
	 */
	private getSyncLifecycleContext(): SyncLifecycleContext {
		const session = this.coordinator.getActiveSession();
		return {
			sessionId: session?.id ?? "uncoordinated",
			kind: session?.kind ?? "full",
		};
	}

	/**
	 * Update progress state during operation execution.
	 */
	private reportProgress(processedOps: number, totalOps: number): void {
		if (totalOps <= 0) {
			return;
		}
		this.setSyncPhase(
			"applying",
			this.state.currentOperation ?? this.getPhaseLabel("applying"),
			{ completed: processedOps, total: totalOps },
		);
	}

	/**
	 * Run a sync session with common guard, lifecycle, and error handling.
	 */
	private async runSyncSession(
		options: (SyncRunOptions & ForceRunOptions) | undefined,
		body: (
			result: SyncResult,
			startTime: number,
			validationToken?: string,
		) => Promise<void>,
		logMessage: (result: SyncResult) => string,
		startupReads?: StartupReadSession,
		assertCurrent?: () => void,
		preparation?: SyncPreparation,
	): Promise<SyncResult> {
		if (
			this.coordinator.getActiveKind() === "maintenance" &&
			!options?.skipMaintenanceGuard
		) {
			return this.createErrorResult(
				"Encryption maintenance is in progress",
			);
		}
		if (
			this.isPaused &&
			!(
				this.coordinator.getActiveKind() === "force" &&
				options?.forceReplacement
			)
		) {
			logger.warn("Synchronization is paused");
			return this.createErrorResult("Synchronization is paused");
		}

		const startTime = Date.now();
		const result = this.createEmptyResult(startTime);
		const lifecycleContext = this.getSyncLifecycleContext();
		const apiReadsBefore = this.yandexClient.getApiReadMetrics?.();
		const transportBefore = this.yandexClient.getTransportMetrics?.();
		this.isSyncing = true;
		let resumeAttempted = false;
		let receiving = false;

		try {
			if (
				lifecycleContext.kind === "full" &&
				!options?.forceReplacement &&
				this.indexManager.uploadStore?.hasPendingUploads()
			) {
				receiving = true;
				await this.recoverFullUploads(
					lifecycleContext,
					result,
					assertCurrent,
				);
				receiving = false;
			} else {
				await this.yandexClient.recoverPendingUploads?.(
					lifecycleContext.kind === "full",
				);
			}
			if (preparation === "receive-only") {
				// The last receipt arrived after preparation. Drain the skipped events on a fresh full.
				result.deferred = true;
				result.retryAfterReceipt = true;
				result.success = false;
				result.endTime = Date.now();
				return result;
			}
			await this.notifySyncPauseCallbacks(lifecycleContext);
			logger.info(
				"Sync reconciliation started",
				this.getDiagnosticSnapshot(),
			);
			this.setSyncPhase("validating");
			const guard = options?.forceReplacement?.plan.recovery.direct
				? {
						blockReason: null,
						validationToken: undefined,
						blockCode: undefined,
						failure: undefined,
						blockStatus: undefined,
					}
				: await this.getSyncGuardResult(
						options?.skipEncryptionGuard,
						undefined,
						options?.validateThroughExternalEncryptionBlock,
						undefined,
						startupReads
							? await startupReads.manifest()
							: undefined,
					);
			if (guard.blockReason) {
				result.errors.push({
					path: "",
					operation: "none",
					code: guard.blockCode ?? "encryption-blocked",
					message: guard.blockReason,
					failure: guard.failure,
				});
				this.setBlockedState(
					guard.blockReason,
					guard.blockStatus ?? "encryption-required",
					guard.failure,
				);
			} else {
				await body(result, startTime, guard.validationToken);
			}

			if (
				result.errors.length > 0 &&
				result.errors.every((error) =>
					isConcurrentSyncChange(error.failureCause),
				)
			) {
				result.errors = [];
				result.deferred = true;
				await this.indexSaveCallback?.();
			}
			if (result.errors.length === 0 && !result.deferred) {
				assertCurrent?.();
				if (
					result.epochAdopted &&
					!options?.forceReplacement?.plan.recovery.direct
				) {
					await this.indexManager.assertCanonicalEpoch(
						this.indexManager.getRemoteIndex().epoch,
					);
				}
				this.setSyncPhase("finalizing");
				await this.notifySyncFinalizeCallbacks(
					lifecycleContext,
					result,
					assertCurrent,
				);
				assertCurrent?.();
			}
			result.success = result.errors.length === 0 && !result.deferred;
			if (result.success) {
				// Direct Force already saved the copied baseline, even if a successor revision exists.
				if (
					lifecycleContext.kind === "force" ||
					options?.authoritativeEncryption
				) {
					await this.indexSaveCallback?.();
					assertCurrent?.();
				} else {
					await this.indexManager.markRemoteObserved(
						this.indexSaveCallback,
						assertCurrent,
					);
				}
			}
			this.isSyncing = false;
			resumeAttempted = true;
			await this.notifySyncResumeCallbacks({
				...lifecycleContext,
				success: result.success,
				deferred: result.deferred,
				epochAdopted: result.success && result.epochAdopted,
			});
			result.endTime = Date.now();
			syncErrors.summarizeSyncFailure(result, this.state.phase ?? "sync");

			if (!guard.blockReason) {
				this.updateState({
					status:
						result.success || result.deferred ? "syncing" : "error",
					failure: result.failure,
					errorMessage:
						result.success || result.deferred
							? undefined
							: syncErrors.formatSyncErrorSummary(result.errors),
				});
			}

			const diagnosticResult = {
				...this.getDiagnosticSnapshot(),
				failure: result.failure,
				durationMs: result.endTime - startTime,
				transport: this.diffRequestMetrics(
					transportBefore,
					this.yandexClient.getTransportMetrics?.(),
				),
				apiReads: this.diffRequestMetrics(
					apiReadsBefore,
					this.yandexClient.getApiReadMetrics?.(),
				),
				success: result.success,
				result: {
					uploaded: result.uploaded,
					downloaded: result.downloaded,
					deleted: result.deleted,
					conflicts: result.conflicts,
					errors: result.errors.length,
				},
			};
			if (result.deferred) {
				logger.info(
					"Sync reconciliation deferred after concurrent changes",
					diagnosticResult,
				);
			} else if (result.success) {
				logger.info(logMessage(result), diagnosticResult);
			} else {
				logger.warn(
					"Sync reconciliation completed with errors",
					diagnosticResult,
				);
			}

			return result;
		} catch (e) {
			if (
				receiving &&
				this.isPaused &&
				e instanceof RemoteReadInterruptedError &&
				!this.getHighestPriorityExternalBlock()
			) {
				result.success = false;
				result.endTime = Date.now();
				return result;
			}
			if (isConcurrentSyncChange(e)) {
				result.success = false;
				result.deferred = true;
				result.endTime = Date.now();
				await this.indexSaveCallback?.();
				this.updateState({
					status: "syncing",
					failure: undefined,
					errorMessage: undefined,
				});
				logger.info(
					"Sync reconciliation deferred after concurrent changes",
					{
						...this.getDiagnosticSnapshot(),
						durationMs: result.endTime - startTime,
						success: false,
						transport: this.diffRequestMetrics(
							transportBefore,
							this.yandexClient.getTransportMetrics?.(),
						),
						apiReads: this.diffRequestMetrics(
							apiReadsBefore,
							this.yandexClient.getApiReadMetrics?.(),
						),
					},
				);
				return result;
			}
			if (
				this.coordinator.getActiveKind() === "force" &&
				options?.forceReplacement &&
				options.forceReplacement.plan.recovery.completion !== null
			) {
				result.replacementCommitted = true;
			}
			result.success = false;
			result.errors.push(
				syncErrors.createSyncError(
					e,
					"",
					"none",
					this.state.phase ?? "sync",
				),
			);
			result.endTime = Date.now();
			const storage = receiving
				? this.externalBlocks.get("persistence")
				: undefined;
			const first = result.errors[0];
			if (storage?.failure && first) {
				first.failure = storage.failure;
				first.code = storage.failure.code;
				first.message = storage.failure.message;
			}
			syncErrors.summarizeSyncFailure(
				result,
				this.state.phase ?? "sync",
				(options?.receivedBeforeRefresh ?? 0) +
					(receiving ? result.downloaded : 0),
			);
			if (storage && result.failure?.receivedFiles) {
				storage.failure = result.failure;
				storage.reason = syncErrors.formatOperationFailure(
					result.failure,
				);
			}

			this.updateState({
				status: "error",
				failure: result.failure,
				errorMessage: syncErrors.formatSyncErrorSummary(result.errors),
				progress: undefined,
			});

			logger.error("Critical synchronization error:", {
				...this.getDiagnosticSnapshot(),
				durationMs: result.endTime - startTime,
				transport: this.diffRequestMetrics(
					transportBefore,
					this.yandexClient.getTransportMetrics?.(),
				),
				apiReads: this.diffRequestMetrics(
					apiReadsBefore,
					this.yandexClient.getApiReadMetrics?.(),
				),
				error: result.failureCause,
			});
			return result;
		} finally {
			this.isSyncing = false;
			this.expectedWatcherEvents.clear();
			if (!resumeAttempted) {
				await this.notifySyncResumeCallbacks({
					...lifecycleContext,
					success: false,
					deferred: result.deferred,
				});
			}
		}
	}

	/**
	 * Capture compact causal state at durable sync boundaries.
	 */
	private getDiagnosticSnapshot(): Record<string, unknown> {
		const local = this.indexManager.getLocalIndex();
		const canonical = this.indexManager.getRemoteIndex();
		const maintenance = this.indexManager.getMaintenance();
		return {
			transportTotal: this.yandexClient.getTransportMetrics?.(),
			epoch: shortenDiagnosticValue(canonical.epoch),
			observedEpoch: shortenDiagnosticValue(local.observedEpoch),
			observedRevision: local.observedRevision,
			canonicalRevision: canonical.revision,
			pendingMutations: this.indexManager.getPendingMutations().length,
			pendingPhysicalActions:
				this.indexManager.getPendingPhysicalActions().length,
			maintenance: maintenance
				? {
						transitionId: shortenDiagnosticValue(maintenance.id),
						kind: maintenance.kind,
						phase: maintenance.phase,
						cleanupPending: maintenance.cleanup.length,
					}
				: null,
		};
	}

	private diffRequestMetrics(
		before?: Record<string, number>,
		after?: Record<string, number>,
	): Record<string, number> | undefined {
		if (!before || !after) {
			return undefined;
		}
		return Object.fromEntries(
			Object.entries(after).map(([key, value]) => [
				key,
				value - (before[key] ?? 0),
			]),
		);
	}

	/** Consume the one-shot request emitted by a realtime epoch replacement. */
	consumeEpochReplacementRequest(): boolean {
		const pending = this.epochReplacementPending;
		this.epochReplacementPending = false;
		return pending;
	}

	/**
	 * Create an error result.
	 */
	private createErrorResult(message: string): SyncResult {
		return {
			success: false,
			uploaded: 0,
			downloaded: 0,
			deleted: 0,
			conflicts: 0,
			errors: [{ path: "", operation: "none", message }],
			startTime: Date.now(),
			endTime: Date.now(),
		};
	}

	private async getSyncGuardResult(
		skipGuard?: boolean,
		validationToken?: string,
		validateThroughExternalBlock = false,
		observation?: RemoteAuthorityObservation,
		manifestRead?: EncryptionManifestRead,
	): Promise<SyncGuardResult> {
		const external = this.getHighestPriorityExternalBlock((block) => {
			if (
				block.kind === "encryption" &&
				(skipGuard || validateThroughExternalBlock)
			) {
				return false;
			}
			return true;
		});
		if (external) {
			return {
				blockReason: external.reason,
				failure: external.failure,
				blockCode: external.code,
				blockStatus: external.status,
			};
		}
		if (skipGuard) {
			return { blockReason: null };
		}
		if (!this.syncGuardCallback) {
			return { blockReason: null };
		}
		return await this.syncGuardCallback(
			validationToken,
			observation,
			manifestRead,
		);
	}

	private getExternalBlockCode(kind: ExternalSyncBlockKind): string {
		switch (kind) {
			case "persistence":
				return "local-persistence";
			case "force":
				return "force-recovery-pending";
			case "local-state":
				return "local-state-blocked";
			case "migration":
				return "migration-required";
			case "historical":
				return "unsupported-historical";
			case "authentication":
				return "authentication";
			case "encryption":
				return "encryption-blocked";
		}
	}

	private getExternalBlockStatus(
		kind: ExternalSyncBlockKind,
	): ExternalSyncBlock["status"] {
		if (kind === "migration") {
			return "migration-required";
		}
		if (kind === "encryption") {
			return "encryption-required";
		}
		return "error";
	}

	private getHighestPriorityExternalBlock(
		include: (block: ExternalSyncBlock) => boolean = () => true,
	): ExternalSyncBlock | null {
		for (const kind of [
			"persistence",
			"local-state",
			"force",
			"historical",
			"authentication",
			"encryption",
			"migration",
		] as const) {
			const block = this.externalBlocks.get(kind);
			if (block && include(block)) {
				return block;
			}
		}
		return null;
	}

	private setBlockedState(
		reason: string,
		status:
			| "error"
			| "migration-required"
			| "encryption-required" = "encryption-required",
		failure?: FailureSummary,
	): void {
		this.updateState({
			status,
			errorMessage: reason,
			failure,
			currentOperation: undefined,
			phase: undefined,
			progress: undefined,
			retry: undefined,
		});
	}

	private readonly workflowGuard = this.getSyncGuardResult.bind(this);
	private readonly workflowBlocked = this.setBlockedState.bind(this);
	private readonly workflowWatcherEvent = this.expectWatcherEvent.bind(this);
	private readonly workflowPhase = this.setSyncPhase.bind(this);
	private readonly workflowProgress = this.reportProgress.bind(this);

	private fileOperationsDependencies(
		canonicalReadSession?: CanonicalReadSession,
		validationToken?: string,
	): fileOperations.Dependencies {
		const getSettings = () => this.settings;
		const getIsPaused = () => this.isPaused;
		return {
			canonicalReadSession,
			validationToken,
			getSyncGuardResult: (validationToken, observation) =>
				this.getSyncGuardResult(
					false,
					validationToken,
					false,
					observation,
				),
			vaultAdapter: this.vaultAdapter,
			yandexClient: this.yandexClient,
			get settings() {
				return getSettings();
			},
			indexManager: this.indexManager,
			expectWatcherEvent: this.workflowWatcherEvent,
			setSyncPhase: this.workflowPhase,
			onOperationError: (error) => {
				if (isConcurrentSyncChange(error.failureCause)) {
					return;
				}
				if (!this.state.errorMessage) {
					this.updateState({
						failure: error.failure,
						errorMessage: syncErrors.formatSyncErrorSummary([
							error,
						]),
					});
				}
			},
			get isPaused() {
				return getIsPaused();
			},
		};
	}

	private remoteMovesDependencies(): remoteMoves.Dependencies {
		const getSettings = () => this.settings;
		return {
			indexManager: this.indexManager,
			get settings() {
				return getSettings();
			},
			yandexClient: this.yandexClient,
			vaultAdapter: this.vaultAdapter,
		};
	}

	private syncReconciliationDependencies(): reconciliationContext.Dependencies {
		const getIndexSaveCallback = () => this.indexSaveCallback;
		const getRealtimeGuardValidationToken = () =>
			this.realtimeGuardValidationToken;
		const getEpochReplacementPending = () => this.epochReplacementPending;
		const getSettings = () => this.settings;
		const setRealtimeGuardValidationToken = (
			value: typeof this.realtimeGuardValidationToken,
		) => {
			this.realtimeGuardValidationToken = value;
		};
		const setEpochReplacementPending = (
			value: typeof this.epochReplacementPending,
		) => {
			this.epochReplacementPending = value;
		};
		return {
			createReadLifetimeGuard: () => this.createReadLifetimeGuard(),
			indexManager: this.indexManager,
			get indexSaveCallback() {
				return getIndexSaveCallback();
			},
			get realtimeGuardValidationToken() {
				return getRealtimeGuardValidationToken();
			},
			set realtimeGuardValidationToken(value) {
				setRealtimeGuardValidationToken(value);
			},
			getSyncGuardResult: this.workflowGuard,
			setBlockedState: this.workflowBlocked,
			get epochReplacementPending() {
				return getEpochReplacementPending();
			},
			set epochReplacementPending(value) {
				setEpochReplacementPending(value);
			},
			vaultAdapter: this.vaultAdapter,
			get settings() {
				return getSettings();
			},
			yandexClient: this.yandexClient,
			conflictResolver: this.conflictResolver,
			expectWatcherEvent: this.workflowWatcherEvent,
			fileOperations: this.fileOperationsDependencies(),
			remoteMoves: this.remoteMovesDependencies(),
		};
	}

	/** Supply the explicit UI decision used before transferring old offline changes. */
	setEpochAdoptionDecisionCallback(
		callback: (epoch: string) => Promise<"accept" | "preserve" | null>,
	): void {
		this.epochAdoptionDecision = callback;
	}

	private epochAdoptionDecision:
		((epoch: string) => Promise<"accept" | "preserve" | null>) | undefined;

	private encryptionRewriteDependencies(): encryptionRewrite.Dependencies {
		const getSettings = () => this.settings;
		return {
			yandexClient: this.yandexClient,
			setSyncPhase: this.workflowPhase,
			indexManager: this.indexManager,
			vaultAdapter: this.vaultAdapter,
			get settings() {
				return getSettings();
			},
			reportProgress: this.workflowProgress,
			fileOperations: this.fileOperationsDependencies(),
			syncReconciliation: this.syncReconciliationDependencies(),
		};
	}

	private fullSyncDependencies(
		validationToken?: string,
		reuseCanonical = false,
		startupReads?: StartupReadSession,
	): fullSync.Dependencies {
		const sessionId = this.coordinator.getActiveSession()?.id;
		const pauseGeneration = this.pauseGeneration;
		const canonicalReadSession = reuseCanonical
			? (startupReads ??
				this.indexManager.createCanonicalReadSession(() => {
					if (
						this.isStopped() ||
						this.isPaused ||
						this.pauseGeneration !== pauseGeneration ||
						this.coordinator.getActiveSession()?.id !== sessionId
					) {
						throw new Error(
							"Full canonical read session interrupted",
						);
					}
				}))
			: undefined;
		const getSettings = () => this.settings;
		const getIndexSaveCallback = () => this.indexSaveCallback;
		const getIsPaused = () => this.isPaused;
		return {
			watcherBoundary: this.watcherBoundary,
			canonicalReadSession,
			decideEpochAdoption: (epoch) =>
				this.epochAdoptionDecision?.(epoch) ?? Promise.resolve(null),
			indexManager: this.indexManager,
			get settings() {
				return getSettings();
			},
			setSyncPhase: this.workflowPhase,
			yandexClient: this.yandexClient,
			get indexSaveCallback() {
				return getIndexSaveCallback();
			},
			conflictResolver: this.conflictResolver,
			reportProgress: this.workflowProgress,
			get isPaused() {
				return getIsPaused();
			},
			getSyncGuardResult: this.workflowGuard,
			fileOperations: this.fileOperationsDependencies(
				canonicalReadSession,
				validationToken,
			),
			syncReconciliation: this.syncReconciliationDependencies(),
		};
	}

	private realtimeSyncDependencies(
		settleWindow?: realtimeSync.Dependencies["settleWindow"],
	): realtimeSync.Dependencies {
		const getSettings = () => this.settings;
		const getIsPaused = () => this.isPaused;
		const getRealtimeGuardValidationToken = () =>
			this.realtimeGuardValidationToken;
		const getIndexSaveCallback = () => this.indexSaveCallback;
		const setRealtimeGuardValidationToken = (
			value: typeof this.realtimeGuardValidationToken,
		) => {
			this.realtimeGuardValidationToken = value;
		};
		return {
			settleWindow,
			indexManager: this.indexManager,
			get settings() {
				return getSettings();
			},
			getSyncGuardResult: this.workflowGuard,
			get isPaused() {
				return getIsPaused();
			},
			setBlockedState: this.workflowBlocked,
			get realtimeGuardValidationToken() {
				return getRealtimeGuardValidationToken();
			},
			set realtimeGuardValidationToken(value) {
				setRealtimeGuardValidationToken(value);
			},
			setSyncPhase: this.workflowPhase,
			vaultAdapter: this.vaultAdapter,
			get indexSaveCallback() {
				return getIndexSaveCallback();
			},
			fileOperations: this.fileOperationsDependencies(),
			syncReconciliation: this.syncReconciliationDependencies(),
		};
	}

	private fileRenameDependencies(): fileRename.Dependencies {
		const lifetime = this.indexManager.createCanonicalReadSession(
			this.createReadLifetimeGuard(),
		);
		const getRealtimeGuardValidationToken = () =>
			this.realtimeGuardValidationToken;
		const getEpochReplacementPending = () => this.epochReplacementPending;
		const getIndexSaveCallback = () => this.indexSaveCallback;
		const getSettings = () => this.settings;
		const setRealtimeGuardValidationToken = (
			value: typeof this.realtimeGuardValidationToken,
		) => {
			this.realtimeGuardValidationToken = value;
		};
		const setEpochReplacementPending = (
			value: typeof this.epochReplacementPending,
		) => {
			this.epochReplacementPending = value;
		};
		return {
			assertActive: () => lifetime.assertCurrent(),
			getWatcherCausalContext: () => this.getWatcherCausalContext(),
			vaultAdapter: this.vaultAdapter,
			getSyncGuardResult: this.workflowGuard,
			setBlockedState: this.workflowBlocked,
			get realtimeGuardValidationToken() {
				return getRealtimeGuardValidationToken();
			},
			set realtimeGuardValidationToken(value) {
				setRealtimeGuardValidationToken(value);
			},
			indexManager: this.indexManager,
			get epochReplacementPending() {
				return getEpochReplacementPending();
			},
			set epochReplacementPending(value) {
				setEpochReplacementPending(value);
			},
			get indexSaveCallback() {
				return getIndexSaveCallback();
			},
			get settings() {
				return getSettings();
			},
			yandexClient: this.yandexClient,
			expectWatcherEvent: this.workflowWatcherEvent,
			syncReconciliation: this.syncReconciliationDependencies(),
			fileOperations: this.fileOperationsDependencies(),
			remoteMoves: this.remoteMovesDependencies(),
		};
	}

	private folderMutationsDependencies(): folderMutations.Dependencies {
		const getRealtimeGuardValidationToken = () =>
			this.realtimeGuardValidationToken;
		const getSettings = () => this.settings;
		const getIndexSaveCallback = () => this.indexSaveCallback;
		const setRealtimeGuardValidationToken = (
			value: typeof this.realtimeGuardValidationToken,
		) => {
			this.realtimeGuardValidationToken = value;
		};
		return {
			indexManager: this.indexManager,
			getSyncGuardResult: this.workflowGuard,
			setBlockedState: this.workflowBlocked,
			get realtimeGuardValidationToken() {
				return getRealtimeGuardValidationToken();
			},
			set realtimeGuardValidationToken(value) {
				setRealtimeGuardValidationToken(value);
			},
			get settings() {
				return getSettings();
			},
			get indexSaveCallback() {
				return getIndexSaveCallback();
			},
			fileOperations: this.fileOperationsDependencies(),
			syncReconciliation: this.syncReconciliationDependencies(),
			remoteMoves: this.remoteMovesDependencies(),
		};
	}
}
