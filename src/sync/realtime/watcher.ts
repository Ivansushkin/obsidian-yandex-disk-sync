/**
 * File change tracking for real-time synchronization
 */

import { App, TFile, TFolder, EventRef } from "obsidian";
import type { SyncEngine } from "../engine";
import type {
	SyncLifecycleContext,
	SyncLifecycleOutcome,
	SyncPreparation,
} from "../contracts";
import type { SyncResult, YandexDiskSyncSettings } from "../../types";
import { logger } from "../../utils/logger";
import type { FailureSummary } from "../../errors";
import { createSyncFailure } from "../errors";
import {
	getAncestorDirectories,
	isVaultTrashPath,
	shouldSyncFile,
	shouldTraverseSyncDirectory,
} from "../../utils/path-utils";
import { isMobileRetryableFailure } from "../mobile-recovery";
import {
	independentRenamePrefix,
	MAX_RENAME_BATCH_EVENTS,
} from "./rename-batch";
import {
	type DurableFileRenameEvent,
	type DurableRenameEvent,
	type RenameBatchResult,
	type RealtimeBatchResult,
	type RealtimeFileEvent,
	type UploadCausalReceipt,
	type WatcherCausalContext,
} from "./rules";

import { WatcherSettlement } from "./settlement";
import {
	reduceWatcherQueue,
	reduceUploadCausalReceipts,
	partitionFolderRenameQueue,
	retargetFolderDescendants,
	type DeferredWatcherEvent,
	type WatcherQueueEvent,
	type WatcherQueueContext,
} from "./queue-rules";

export type { DeferredWatcherEvent } from "./queue-rules";

export class FileWatcher {
	private app: App;
	private syncEngine: SyncEngine;
	private settings: YandexDiskSyncSettings;

	private eventRefs: EventRef[] = [];
	private debounceTimers = new Map<
		string,
		{
			timer: number;
			event: RealtimeFileEvent;
		}
	>();
	private readyFileEvents = new Map<string, RealtimeFileEvent>();
	private submittedFileEvents = new Map<string, RealtimeFileEvent>();
	private submittedWatcherEventIds = new Set<string>();
	private batchFlushTimer: number | null = null;
	private deferredReplayTimer: number | null = null;
	private deferredDrainPromise: Promise<void> | null = null;
	private deferredReplayRequested = false;
	private reconciliationRetries = 0;
	private queueRevision = 0;
	private changedPaths: {
		boundary: Record<string, string>;
		revision: number;
		paths: Set<string>;
		ancestors: Set<string>;
	} | null = null;
	private startGeneration = 0;
	private canStartAutomatic: () => boolean = () => true;
	private isEnabled = false;
	private observeOnly = false;
	private isLayoutReady = false;
	private isPausedForSync = false;
	private isPreparingFullSync = false;
	private syncPauseDepth = 0;
	private recentFolderDeletes = new Map<
		string,
		{ expiresAt: number; successors: WeakSet<TFile> }
	>();
	private mechanicalFolderRenames = new Map<
		string,
		{ targetPath: string; eventId: string }
	>();
	private deferredEvents: WatcherQueueEvent[] = [];
	private persistCallback: (() => void | Promise<void>) | null = null;
	private fullSyncRequestCallback: (() => void | Promise<void>) | null = null;
	private authorizationPreflight: (() => Promise<boolean>) | null = null;
	private authorizationRecovery: (() => Promise<boolean>) | null = null;
	private recoveryFailureObserver:
		((failure: FailureSummary) => void) | null = null;
	private epochReplacementObserved = false;
	private epochFullSyncRequest: Promise<void> | null = null;
	private persistPromise: Promise<void> | null = null;
	private delayedUploadChecks = new Map<string, () => Promise<boolean>>();
	private dirtyPersistRevision = 0;
	private savedPersistRevision = 0;
	private persistFailure: { cause: unknown } | null = null;
	private fullSyncBarrier: {
		sessionId: string;
		initialReceive: boolean;
		cutoffEventIds: Set<string>;
		uploadEventIds: Set<string>;
		reconciliationCandidateIds: Set<string>;
		alreadyAppliedEvents: number;
		supersededEvents: number;
		unresolvedEvents: number;
	} | null = null;
	private preparedFullBarrier: {
		sessionId: string;
		initialReceive: boolean;
		uploadEventIds: Set<string>;
		cutoffEventIds: Set<string>;
		reconciliationCandidateIds: Set<string>;
		causalChainIds: Set<string>;
	} | null = null;
	private pausedEventSignatures: Map<string, string> | null = null;
	private pausedEpoch: string | null = null;
	private readonly settlement = new WatcherSettlement({
		getEvents: () => this.deferredEvents,
		applyBatchResult: (result) => this.applyBatchResult(result),
		acknowledgeEvents: (ids) => this.acknowledgeEvents(ids),
		waitForPersistence: () => this.waitForPersistence(),
		observeEpochReplacement: () => {
			this.epochReplacementObserved = true;
		},
		deferEventToFull: (eventId) => {
			if (!this.preparedFullBarrier?.cutoffEventIds.has(eventId)) {
				return false;
			}
			this.preparedFullBarrier.reconciliationCandidateIds.add(eventId);
			return true;
		},
	});

	constructor(
		app: App,
		syncEngine: SyncEngine,
		settings: YandexDiskSyncSettings,
	) {
		this.app = app;
		this.syncEngine = syncEngine;
		this.settings = settings;
		this.syncEngine.setPendingWatcherPaths?.(() =>
			this.deferredEvents.flatMap((event) =>
				event.action === "rename"
					? [event.path, event.targetPath]
					: [event.path],
			),
		);
		this.syncEngine.setLocalObservationReader?.((paths) =>
			this.readLocalObservation(paths),
		);
	}
	private observationRevision = 0;
	private observedPaths = new Map<string, number>();
	private observedSubtrees = new Map<string, number>();

	/** Track raw events before queue coalescing, including structural changes. */
	private observeLocalPath(path: string): void {
		const revision = ++this.observationRevision;
		this.observedPaths.set(path, revision);
		this.observedSubtrees.set(path, revision);
		for (const parent of getAncestorDirectories([path])) {
			this.observedSubtrees.set(parent, revision);
		}
	}

	private readLocalObservation(paths: readonly string[]): number {
		let revision = 0;
		for (const path of paths) {
			revision = Math.max(revision, this.observedSubtrees.get(path) ?? 0);
			for (const parent of getAncestorDirectories([path])) {
				revision = Math.max(
					revision,
					this.observedPaths.get(parent) ?? 0,
				);
			}
		}
		return revision;
	}

	/**
	 * Update settings
	 */
	updateSettings(settings: YandexDiskSyncSettings): void {
		this.settings = settings;
		// Temporary observation protects full-sync writes even when realtime is off.
		if (!settings.enableRealtimeSync && !this.observeOnly) {
			this.stop();
		}
	}

	loadDeferredEvents(events: DeferredWatcherEvent[] | undefined): void {
		this.deferredEvents = Array.isArray(events)
			? events
					.filter(
						(event) =>
							!isVaultTrashPath(event.path) &&
							(event.action !== "rename" ||
								!isVaultTrashPath(event.targetPath)),
					)
					.map((event) => this.normalizeEvent(event))
			: [];
		logger.info("Loaded durable watcher event queue", {
			pendingWatcherEvents: this.deferredEvents.length,
		});
		if (this.deferredEvents.length > 0) {
			this.persistDeferredEvents();
		}
	}

	getDeferredEvents(): DeferredWatcherEvent[] {
		return this.deferredEvents.map((event) => ({ ...event }));
	}

	/** Capture identities without copying or taking ownership of the durable queue. */
	getEventBoundary(): Record<string, string> {
		return Object.fromEntries(
			this.deferredEvents.map((event) => [
				event.id,
				this.getEventSignature(event),
			]),
		);
	}

	/** Index late paths once per queue revision; directory checks do not scan the whole queue. */
	hasLocalChanges(path: string, boundary: Record<string, string>): boolean {
		if (
			this.changedPaths?.boundary !== boundary ||
			this.changedPaths.revision !== this.queueRevision
		) {
			const paths = new Set<string>();
			const ancestors = new Set<string>();
			for (const event of this.deferredEvents) {
				if (boundary[event.id] === this.getEventSignature(event)) {
					continue;
				}
				for (const value of event.action === "rename"
					? [event.path, event.targetPath]
					: [event.path]) {
					paths.add(value);
					for (const parent of getAncestorDirectories([value])) {
						ancestors.add(parent);
					}
				}
			}
			this.changedPaths = {
				boundary,
				revision: this.queueRevision,
				paths,
				ancestors,
			};
		}
		return (
			this.changedPaths.paths.has(path) ||
			this.changedPaths.ancestors.has(path) ||
			[...getAncestorDirectories([path])].some((parent) =>
				this.changedPaths!.paths.has(parent),
			)
		);
	}

	/** Retire only events covered by the confirmed Force snapshot before releasing the coordinator. */
	async settleForceReplacement(
		cutoff: string[],
		boundary?: Record<string, string>,
	): Promise<void> {
		this.acknowledgeEvents(
			boundary
				? this.deferredEvents
						.filter(
							(event) =>
								boundary[event.id] ===
								this.getEventSignature(event),
						)
						.map((event) => event.id)
				: cutoff,
		);
		this.epochReplacementObserved = false;
		await this.waitForPersistence();
	}

	/** Gate automatic drains while continuing to observe and durably queue local changes. */
	setAutomaticAdmission(canStart: () => boolean): void {
		this.canStartAutomatic = canStart;
	}

	/** Report only a retained, durably settled transient failure. */
	setRecoveryFailureObserver(
		callback: (failure: FailureSummary) => void,
	): void {
		this.recoveryFailureObserver = callback;
	}

	/** Resume queued events after recovery, without bypassing explicit full preparation. */
	notifyAutomaticAdmissionChanged(): void {
		if (!this.canStartAutomatic()) {
			this.drainPendingFileEvents();
		} else if (this.isEnabled && this.deferredEvents.length > 0) {
			this.scheduleDeferredReplay();
		}
	}

	setPersistCallback(callback: () => void | Promise<void>): void {
		this.persistCallback = callback;
	}

	/** Request a full reconciliation for work that realtime cannot safely settle. */
	setFullSyncRequestCallback(callback: () => void | Promise<void>): void {
		this.fullSyncRequestCallback = callback;
	}

	/** Defer durable replay until the current access token is usable. */
	setAuthorizationPreflight(callback: () => Promise<boolean>): void {
		this.authorizationPreflight = callback;
	}

	setAuthorizationRecovery(callback: () => Promise<boolean>): void {
		this.authorizationRecovery = callback;
	}

	/**
	 * Freeze realtime scheduling and settle destructive work that predates a
	 * full-sync request before that full session enters the coordinator queue.
	 */
	async prepareForSync(
		context: SyncLifecycleContext,
	): Promise<SyncPreparation> {
		if (context.kind !== "full") {
			return;
		}
		this.isPreparingFullSync = true;
		context.preparationSignal?.addEventListener(
			"abort",
			() => {
				if (this.preparedFullBarrier?.sessionId === context.sessionId) {
					this.preparedFullBarrier = null;
					this.isPreparingFullSync = false;
				}
			},
			{ once: true },
		);
		this.drainPendingFileEvents();
		const cutoffEventIds = new Set(
			this.deferredEvents.flatMap((event) => {
				const id = this.getEventId(event);
				return id ? [id] : [];
			}),
		);
		const causalChainIds = new Set(
			this.deferredEvents.flatMap((event) =>
				this.isDurableFileRename(event) &&
				event.predecessorUploadId &&
				cutoffEventIds.has(event.id)
					? [event.id, event.predecessorUploadId]
					: [],
			),
		);
		const uploadEventIds = new Set(
			this.deferredEvents.flatMap((event) =>
				event.action === "upload" &&
				cutoffEventIds.has(event.id) &&
				!causalChainIds.has(event.id)
					? [event.id]
					: [],
			),
		);
		this.preparedFullBarrier = {
			sessionId: context.sessionId,
			initialReceive:
				this.syncEngine.isInitialRemoteReceivePending?.() ?? false,
			uploadEventIds,
			cutoffEventIds,
			reconciliationCandidateIds: new Set(),
			causalChainIds,
		};
		logger.info("Full sync watcher drain prepared", {
			sessionId: context.sessionId,
			cutoffEvents: cutoffEventIds.size,
			capturedUploads: uploadEventIds.size,
			causalChainEvents: causalChainIds.size,
		});
		this.syncEngine.showFullQueueWaitPhase(context.sessionId);

		try {
			await this.waitForPersistence();
			if (this.deferredDrainPromise) {
				await this.deferredDrainPromise;
			}
			const destructiveIds = new Set(
				this.preparedFullBarrier?.initialReceive
					? []
					: [...cutoffEventIds].filter(
							(id) => !uploadEventIds.has(id),
						),
			);
			if (destructiveIds.size > 0) {
				const mode = await this.syncEngine.prepareWatcherDrain?.();
				if (mode === "receive-only") {
					return mode;
				}
				await this.flushDeferredEvents(destructiveIds);
			}
			const unresolved = this.deferredEvents.filter((event) => {
				const id = this.getEventId(event);
				return id !== null && destructiveIds.has(id);
			});
			const reconcilableIds =
				this.preparedFullBarrier?.reconciliationCandidateIds ??
				new Set<string>();
			const blocking = unresolved.filter((event) => {
				const id = this.getEventId(event);
				return id === null || !reconcilableIds.has(id);
			});
			if (this.epochReplacementObserved) {
				blocking.length = 0;
				logger.info(
					"Pre-full watcher work deferred to epoch adoption",
					{
						sessionId: context.sessionId,
						cutoffEvents: cutoffEventIds.size,
					},
				);
			}
			const unresolvedCausalChain = blocking.some((event) => {
				const id = this.getEventId(event);
				return id !== null && causalChainIds.has(id);
			});
			if (
				blocking.length > 0 &&
				(!context.startup || unresolvedCausalChain)
			) {
				throw new Error(
					`Pre-full watcher drain left ${blocking.length} unresolved event(s)`,
				);
			}
			if (blocking.length > 0) {
				logger.warn(
					"Startup continues with durable watcher work blocked",
					{
						sessionId: context.sessionId,
						unresolvedEvents: blocking.length,
					},
				);
			}
			if (reconcilableIds.size > 0) {
				logger.info("Watcher work deferred to full reconciliation", {
					sessionId: context.sessionId,
					candidates: reconcilableIds.size,
				});
			}
		} catch (error) {
			this.preparedFullBarrier = null;
			this.isPreparingFullSync = false;
			throw error;
		}
	}

	/**
	 * Pause file watching during full synchronization
	 */
	async pauseForSync(context: SyncLifecycleContext): Promise<void> {
		this.syncPauseDepth++;
		this.isPausedForSync = true;
		if (this.app.vault && this.app.workspace) {
			this.start(true);
		}
		if (this.syncPauseDepth > 1) {
			return;
		}
		this.observedPaths.clear();
		this.observedSubtrees.clear();
		this.pausedEpoch =
			this.syncEngine.getWatcherCausalContext?.().epoch ?? null;
		this.isPreparingFullSync = false;
		logger.info("[FileWatcher] Paused for sync session", {
			sessionKind: context.kind,
		});

		this.drainPendingFileEvents();
		this.pausedEventSignatures = new Map(
			this.deferredEvents.flatMap((event) => {
				const id = this.getEventId(event);
				return id ? [[id, this.getEventSignature(event)]] : [];
			}),
		);
		this.syncEngine.setWatcherBoundary?.(
			Object.fromEntries(this.pausedEventSignatures),
		);
		if (context.kind === "full") {
			this.captureFullSyncBarrier(context);
		}
		await this.waitForPersistence();
	}

	/**
	 * Resume file watching after full synchronization
	 */
	async resumeAfterSync(outcome: SyncLifecycleOutcome): Promise<void> {
		if (
			this.preparedFullBarrier?.sessionId === outcome.sessionId &&
			!this.syncPauseDepth
		) {
			// No pause was acquired. The preparation signal releases this barrier.
			return;
		}
		this.syncPauseDepth = Math.max(0, this.syncPauseDepth - 1);
		if (this.syncPauseDepth > 0) {
			return;
		}
		const pausedEventSignatures = this.pausedEventSignatures;
		const epochChanged =
			outcome.success &&
			this.pausedEpoch !== null &&
			this.pausedEpoch !==
				this.syncEngine.getWatcherCausalContext?.().epoch;
		this.pausedEpoch = null;
		if (epochChanged && !outcome.epochAdopted) {
			this.acknowledgeEvents(
				this.deferredEvents
					.filter(
						(event) =>
							pausedEventSignatures?.get(event.id) ===
							this.getEventSignature(event),
					)
					.map((event) => event.id),
			);
		}
		this.pausedEventSignatures = null;
		this.completeFullSyncBarrier(outcome);
		await this.waitForPersistence();
		this.isPausedForSync = false;
		this.isPreparingFullSync = false;
		const replayIds = new Set(
			this.deferredEvents.flatMap((event) => {
				const id = this.getEventId(event);
				if (!id) {
					return [];
				}
				const previous = pausedEventSignatures?.get(id);
				return previous === undefined ||
					previous !== this.getEventSignature(event)
					? [id]
					: [];
			}),
		);
		if (outcome.success && (outcome.epochAdopted || epochChanged)) {
			const context = this.syncEngine.getWatcherCausalContext();
			for (const event of this.deferredEvents) {
				const id = this.getEventId(event);
				if (!id) {
					continue;
				}
				replayIds.add(id);
				event.epoch = context.epoch;
				event.baseRevision = context.baseRevision;
				if (event.action === "upload" || event.action === "delete") {
					event.mutationId = undefined;
					event.mutationSeq = undefined;
				}
				if (
					event.action === "delete-folder" ||
					(event.action === "rename" && event.kind === "folder")
				) {
					event.mutationId = undefined;
					event.mutationSeq = undefined;
				}
				if (
					event.action === "rename" &&
					event.kind === "file" &&
					event.predecessorUploadId &&
					!this.deferredEvents.some(
						(candidate) =>
							this.getEventId(candidate) ===
							event.predecessorUploadId,
					)
				) {
					event.predecessorUploadId = undefined;
				}
			}
			this.persistDeferredEvents();
			await this.waitForPersistence();
		}
		logger.info("[FileWatcher] Resumed after sync session", {
			sessionKind: outcome.kind,
			newEventsReplayed: outcome.success ? replayIds.size : 0,
		});
		if (this.observeOnly) {
			this.stop();
			await this.waitForPersistence();
		}
		if (!this.isEnabled || this.deferredEvents.length === 0) {
			return;
		}
		if (!outcome.success) {
			if (outcome.deferred && this.reconciliationRetries++ < 2) {
				this.scheduleDeferredReplay(true);
				return;
			}
			logger.warn(
				"Deferred watcher replay postponed after failed sync session",
				{
					sessionId: outcome.sessionId,
					sessionKind: outcome.kind,
					pendingWatcherEvents: this.deferredEvents.length,
				},
			);
			return;
		}
		this.reconciliationRetries = 0;
		if (
			replayIds.size === 0 ||
			!this.canStartAutomatic() ||
			this.observeOnly
		) {
			return;
		}
		void this.flushDeferredEvents(replayIds).catch((e) => {
			logger.error("Failed to flush deferred watcher events:", {
				error: e,
			});
		});
	}

	/**
	 * Snapshot upload events that the upcoming full reconciliation will cover.
	 */
	private captureFullSyncBarrier(context: SyncLifecycleContext): void {
		const prepared = this.preparedFullBarrier;
		const uploadEventIds =
			prepared?.sessionId === context.sessionId
				? prepared.uploadEventIds
				: new Set(
						this.deferredEvents.flatMap((event) =>
							event.action === "upload" ? [event.id] : [],
						),
					);
		this.preparedFullBarrier = null;
		this.fullSyncBarrier = {
			sessionId: context.sessionId,
			initialReceive: prepared?.initialReceive ?? false,
			cutoffEventIds:
				prepared?.sessionId === context.sessionId
					? prepared.cutoffEventIds
					: new Set(),
			uploadEventIds,
			reconciliationCandidateIds:
				prepared?.sessionId === context.sessionId
					? prepared.reconciliationCandidateIds
					: new Set(),
			alreadyAppliedEvents: 0,
			supersededEvents: 0,
			unresolvedEvents: 0,
		};
		logger.info("Full sync watcher barrier captured", {
			sessionId: context.sessionId,
			cutoffEvents: prepared?.cutoffEventIds.size ?? 0,
			capturedUploads: uploadEventIds.size,
			reconciliationCandidates:
				this.fullSyncBarrier.reconciliationCandidateIds.size,
			pendingWatcherEvents: this.deferredEvents.length,
		});
	}

	/**
	 * Settle deferred renames and folder deletes from the logical state selected by
	 * full reconciliation before the observed revision can advance.
	 */
	async settleAfterReconciliation(
		context: SyncLifecycleContext,
		result: SyncResult,
	): Promise<void> {
		if (
			result.errors.some(
				(error) => error.code === "epoch-decision-required",
			)
		) {
			this.epochReplacementObserved = true;
		}
		const barrier = this.fullSyncBarrier;
		if (
			context.kind !== "full" ||
			!barrier ||
			barrier.sessionId !== context.sessionId ||
			result.errors.length > 0
		) {
			return;
		}
		if (result.epochAdopted) {
			const covered = result.settledWatcherEvents;
			this.acknowledgeEvents(
				covered
					? this.deferredEvents
							.filter(
								(event) =>
									covered[event.id] ===
									this.getEventSignature(event),
							)
							.map((event) => event.id)
					: [...barrier.cutoffEventIds],
			);
			this.epochReplacementObserved = false;
			await this.waitForPersistence();
			logger.info("Watcher events settled by epoch adoption", {
				sessionId: context.sessionId,
				acknowledgedEvents: barrier.cutoffEventIds.size,
				pendingWatcherEvents: this.deferredEvents.length,
			});
			return;
		}
		if (barrier.initialReceive) {
			const settled = this.deferredEvents.flatMap((event) => {
				const id = this.getEventId(event);
				return id &&
					barrier.cutoffEventIds.has(id) &&
					this.pausedEventSignatures?.get(id) ===
						this.getEventSignature(event)
					? [id]
					: [];
			});
			this.acknowledgeEvents(settled);
			await this.waitForPersistence();
			return;
		}

		for (const eventId of barrier.reconciliationCandidateIds) {
			const event = this.deferredEvents.find(
				(candidate) => candidate.id === eventId,
			);
			if (!event || event.action === "upload") {
				continue;
			}
			const outcome = await this.syncEngine.classifyPostFullEvent(event);
			if (
				this.pausedEventSignatures?.get(eventId) !==
					this.getEventSignature(event) ||
				!this.deferredEvents.includes(event)
			) {
				continue;
			}
			if (outcome.status === "completed") {
				this.acknowledgeEvents([event.id]);
				barrier.alreadyAppliedEvents++;
				continue;
			}
			if (outcome.status === "superseded") {
				this.acknowledgeEvents([event.id]);
				barrier.supersededEvents++;
				continue;
			}
			barrier.unresolvedEvents++;
			result.errors.push({
				path: event.path,
				operation: "none",
				code:
					event.action === "rename"
						? "watcher-rename-unresolved"
						: "watcher-delete-unresolved",
				message: `Watcher operation remains ambiguous after full reconciliation: ${outcome.reason ?? "unknown"}`,
			});
		}
		await this.waitForPersistence();
		logger[barrier.unresolvedEvents > 0 ? "warn" : "info"](
			"Post-full watcher settlement completed",
			{
				sessionId: context.sessionId,
				candidates: barrier.reconciliationCandidateIds.size,
				alreadyApplied: barrier.alreadyAppliedEvents,
				superseded: barrier.supersededEvents,
				unresolved: barrier.unresolvedEvents,
				pendingWatcherEvents: this.deferredEvents.length,
			},
		);
	}

	/**
	 * Acknowledge only uploads included in a successful full reconciliation.
	 */
	private completeFullSyncBarrier(outcome: SyncLifecycleOutcome): void {
		const barrier = this.fullSyncBarrier;
		if (
			!barrier ||
			outcome.kind !== "full" ||
			outcome.sessionId !== barrier.sessionId
		) {
			return;
		}
		this.fullSyncBarrier = null;
		const currentUploadIds = new Set(
			this.deferredEvents
				.filter(
					(event): event is RealtimeFileEvent =>
						event.action === "upload",
				)
				.map((event) => event.id),
		);
		const acknowledgedIds = outcome.success
			? [...barrier.uploadEventIds].filter((id) =>
					currentUploadIds.has(id),
				)
			: [];
		if (acknowledgedIds.length > 0) {
			this.acknowledgeEvents(acknowledgedIds);
		}
		logger[outcome.success ? "info" : "warn"](
			"Full sync watcher barrier completed",
			{
				sessionId: outcome.sessionId,
				success: outcome.success,
				capturedUploads: barrier.uploadEventIds.size,
				acknowledgedUploads: acknowledgedIds.length,
				reconciliationCandidates:
					barrier.reconciliationCandidateIds.size,
				alreadyAppliedEvents: barrier.alreadyAppliedEvents,
				supersededEvents: barrier.supersededEvents,
				unresolvedEvents: barrier.unresolvedEvents,
				uploadsCreatedDuringFull: [...currentUploadIds].filter(
					(id) => !barrier.uploadEventIds.has(id),
				).length,
				pendingWatcherEvents: this.deferredEvents.length,
			},
		);
	}

	/**
	 * Start tracking
	 */
	start(observeOnly = false): void {
		if (!observeOnly && this.settings.manualSyncRequired) {
			return;
		}
		if (!observeOnly) {
			this.observeOnly = false;
		}
		logger.info("[FileWatcher] Attempting to start FileWatcher");

		if (this.isEnabled) {
			if (!observeOnly && this.deferredEvents.length > 0) {
				this.scheduleDeferredReplay();
			}
			logger.info("[FileWatcher] FileWatcher already running");
			return;
		}

		if (!observeOnly && !this.settings.enableRealtimeSync) {
			logger.info("[FileWatcher] Real-time sync disabled in settings");
			return;
		}

		this.observeOnly = observeOnly;
		const generation = ++this.startGeneration;
		// Wait for layout to be ready
		if (!this.app.workspace.layoutReady) {
			this.app.workspace.onLayoutReady(() => {
				if (generation !== this.startGeneration || !this.isEnabled) {
					return;
				}
				this.isLayoutReady = true;
				this.registerEvents();
			});
		} else {
			this.isLayoutReady = true;
			this.registerEvents();
		}

		this.isEnabled = true;
		logger.info("FileWatcher started");
		if (!observeOnly && this.deferredEvents.length > 0) {
			this.scheduleDeferredReplay();
		}
	}

	/**
	 * Stop tracking
	 */
	stop(): void {
		this.startGeneration++;
		if (!this.isEnabled) {
			return;
		}

		this.drainPendingFileEvents();

		// Unsubscribe from events
		for (const ref of this.eventRefs) {
			this.app.vault.offref(ref);
		}
		this.eventRefs = [];
		this.mechanicalFolderRenames.clear();
		this.recentFolderDeletes.clear();

		this.isEnabled = false;
		logger.info("FileWatcher stopped");
	}

	/**
	 * Register event handlers
	 */
	private registerEvents(): void {
		logger.info("[FileWatcher] Registering event handlers");

		// File creation
		const createRef = this.app.vault.on("create", (file) => {
			this.observeLocalPath(file.path);
			if (!this.isLayoutReady) {
				return;
			}
			if (file instanceof TFile) {
				this.handleFileCreate(file);
			}
		});
		this.eventRefs.push(createRef);

		// File modification
		const modifyRef = this.app.vault.on("modify", (file) => {
			this.observeLocalPath(file.path);
			if (!this.isLayoutReady) {
				return;
			}
			if (file instanceof TFile) {
				this.handleFileModify(file);
			}
		});
		this.eventRefs.push(modifyRef);

		// File deletion
		const deleteRef = this.app.vault.on("delete", (file) => {
			this.observeLocalPath(file.path);
			if (!this.isLayoutReady) {
				return;
			}
			if (file instanceof TFile) {
				this.handleFileDelete(file);
			} else if (file instanceof TFolder) {
				this.handleFolderDelete(file.path);
			}
		});
		this.eventRefs.push(deleteRef);

		// File rename
		const renameRef = this.app.vault.on("rename", (file, oldPath) => {
			this.observeLocalPath(file.path);
			this.observeLocalPath(oldPath);
			if (!this.isLayoutReady) {
				return;
			}
			if (file instanceof TFile) {
				this.handleFileRename(file, oldPath);
			} else if (file instanceof TFolder) {
				this.handleFolderRename(file, oldPath);
			}
		});
		this.eventRefs.push(renameRef);
	}

	/**
	 * Handle file creation
	 */
	private handleFileCreate(file: TFile): void {
		this.handleFileUpload(file, "created");
	}

	/**
	 * Handle file modification
	 */
	private handleFileModify(file: TFile): void {
		this.handleFileUpload(file, "modified");
	}

	private selects(path: string, folder = false): boolean {
		const { syncPatterns, excludePatterns, syncHiddenFiles } =
			this.settings;
		const configDir = this.app.vault?.configDir ?? "";
		const select = folder ? shouldTraverseSyncDirectory : shouldSyncFile;
		return select(
			path,
			syncPatterns,
			excludePatterns,
			syncHiddenFiles,
			configDir,
			this.settings.hiddenPatternMode === "explicit",
		);
	}

	/** Route create and modify events through one durable upload path. */
	private handleFileUpload(
		file: TFile,
		reason: "created" | "modified",
	): void {
		if (!this.selects(file.path)) {
			return;
		}
		this.observeLiveDescendant(file);
		if (this.syncEngine.consumeInternalWatcherEvent(file.path, "upload")) {
			return;
		}
		logger.debug(`File ${reason}: ${file.path}`);
		this.scheduleSync(file.path, "upload", file);
	}

	/** Retire scheduling references; their events were already queued for persistence before debounce. */
	private drainPendingFileEvents(): void {
		for (const pending of this.debounceTimers.values()) {
			window.clearTimeout(pending.timer);
		}
		this.debounceTimers.clear();
		this.readyFileEvents.clear();
		if (this.batchFlushTimer) {
			window.clearTimeout(this.batchFlushTimer);
			this.batchFlushTimer = null;
		}
		if (this.deferredReplayTimer) {
			window.clearTimeout(this.deferredReplayTimer);
			this.deferredReplayTimer = null;
		}
	}

	/**
	 * Handle file deletion
	 */
	private handleFileDelete(file: TFile, path = file.path): void {
		if (!this.selects(path)) {
			return;
		}
		const now = Date.now();
		for (const [prefix, deletion] of this.recentFolderDeletes) {
			if (deletion.expiresAt < now) {
				this.recentFolderDeletes.delete(prefix);
				continue;
			}
			if (path.startsWith(prefix) && !deletion.successors.has(file)) {
				return;
			}
		}
		if (this.syncEngine.consumeInternalWatcherEvent(path, "delete", file)) {
			return;
		}
		logger.info(`[FileWatcher] File deleted: ${path}`);
		this.scheduleSync(path, "delete");
	}

	/**
	 * Handle file rename
	 */
	private handleFileRename(file: TFile, oldPath: string): void {
		if (!this.selects(oldPath)) {
			this.handleFileCreate(file);
			return;
		}
		if (isVaultTrashPath(file.path)) {
			this.handleFileDelete(file, oldPath);
			return;
		}
		this.observeLiveDescendant(file);
		if (this.isMechanicalFolderChild(oldPath, file.path)) {
			return;
		}
		const context = this.syncEngine.getWatcherCausalContext();
		const predecessorUpload = [...this.submittedFileEvents.values()]
			.filter(
				(event) => event.action === "upload" && event.path === oldPath,
			)
			.sort((left, right) => right.createdAt - left.createdAt)[0];
		const event: DeferredWatcherEvent = {
			action: "rename",
			path: oldPath,
			targetPath: file.path,
			kind: "file",
			id: this.createEventId(),
			...context,
			createdAt: Date.now(),
			predecessorUploadId: predecessorUpload?.id,
		};
		if (predecessorUpload) {
			predecessorUpload.superseded = true;
			predecessorUpload.supersededByRenameId = event.id;
		}
		this.deferEvent(event);
		this.cancelPendingSync(oldPath);
		if (this.isWatcherFrozen()) {
			return;
		}

		logger.debug(`File renamed: ${oldPath} -> ${file.path}`);
		this.scheduleDeferredReplay();
	}

	private handleFolderDelete(path: string): void {
		if (!this.selects(path, true)) {
			return;
		}
		this.recentFolderDeletes.set(`${path.replace(/\/+$/, "")}/`, {
			expiresAt:
				Date.now() + Math.max(2_000, this.settings.debounceDelay * 2),
			successors: new WeakSet(),
		});
		if (this.syncEngine.consumeInternalWatcherEvent(path, "delete")) {
			return;
		}
		const absorbedDescendantEvents = this.cancelPendingDescendants(path);
		logger.info(`[FileWatcher] Folder deleted: ${path}`, {
			absorbedDescendantEvents,
		});
		this.deferEvent({ action: "delete-folder", path });
		if (!this.isWatcherFrozen()) {
			this.scheduleDeferredReplay();
		}
	}

	/** A restore publishes only the visible files under the new path. */
	private queueTrashRestore(entry: TFile | TFolder): void {
		if (isVaultTrashPath(entry.path)) {
			return;
		}
		if (entry instanceof TFolder) {
			for (const child of entry.children) {
				if (child instanceof TFile || child instanceof TFolder) {
					this.queueTrashRestore(child);
				}
			}
		} else if (this.app.vault.getAbstractFileByPath(entry.path) === entry) {
			this.handleFileCreate(entry);
		}
	}

	/** Exempt live successors while keeping late deletes of old file objects mechanical. */
	private observeLiveDescendant(entry: TFile | TFolder): void {
		if (this.recentFolderDeletes.size === 0) {
			return;
		}
		if (entry instanceof TFolder) {
			for (const child of entry.children) {
				if (child instanceof TFile || child instanceof TFolder) {
					this.observeLiveDescendant(child);
				}
			}
			return;
		}
		if (this.app.vault.getAbstractFileByPath(entry.path) !== entry) {
			return;
		}
		const now = Date.now();
		for (const [prefix, deletion] of this.recentFolderDeletes) {
			if (deletion.expiresAt < now) {
				this.recentFolderDeletes.delete(prefix);
			} else if (entry.path.startsWith(prefix)) {
				deletion.successors.add(entry);
			}
		}
	}

	/** Ignore descendant notifications already represented by a queued parent move. */
	private isMechanicalFolderChild(oldPath: string, newPath: string): boolean {
		for (const [source, move] of this.mechanicalFolderRenames) {
			if (
				!this.deferredEvents.some(
					(event) => this.getEventId(event) === move.eventId,
				)
			) {
				this.mechanicalFolderRenames.delete(source);
				continue;
			}
			if (
				oldPath.startsWith(`${source}/`) &&
				newPath === move.targetPath + oldPath.slice(source.length)
			) {
				return true;
			}
		}
		return false;
	}

	private handleFolderRename(folder: TFolder, oldPath: string): void {
		if (!this.selects(oldPath, true)) {
			if (this.selects(folder.path, true)) {
				this.queueTrashRestore(folder);
			}
			return;
		}
		if (!this.selects(folder.path, true)) {
			if (this.isMechanicalFolderChild(oldPath, folder.path)) {
				return;
			}
			this.handleFolderDelete(oldPath);
			const parent = this.deferredEvents.find(
				(event) =>
					event.action === "delete-folder" && event.path === oldPath,
			);
			if (parent?.id) {
				this.mechanicalFolderRenames.set(oldPath, {
					targetPath: folder.path,
					eventId: parent.id,
				});
			}
			return;
		}
		this.observeLiveDescendant(folder);
		if (this.isMechanicalFolderChild(oldPath, folder.path)) {
			return;
		}
		this.drainPendingFileEvents();
		const { retained, descendants, coalescedParent } =
			partitionFolderRenameQueue(
				this.deferredEvents,
				oldPath,
				this.queueContext(),
			);
		this.deferredEvents = retained;
		this.deferEvent({
			action: "rename",
			path: oldPath,
			targetPath: folder.path,
			kind: "folder",
		});
		const parent = this.deferredEvents.find(
			(event) =>
				event.action === "rename" &&
				event.kind === "folder" &&
				event.targetPath === folder.path,
		);
		if (parent?.id) {
			this.mechanicalFolderRenames.set(oldPath, {
				targetPath: folder.path,
				eventId: parent.id,
			});
		}
		const { predecessors, successors } = retargetFolderDescendants(
			descendants,
			oldPath,
			folder.path,
			parent?.id,
			coalescedParent,
		);
		for (const successor of successors) {
			this.deferEvent(successor);
		}
		if (parent && predecessors.length > 0) {
			this.deferredEvents.splice(
				this.deferredEvents.indexOf(parent),
				0,
				...predecessors,
			);
			this.persistDeferredEvents();
		}
		if (!this.isWatcherFrozen()) {
			this.scheduleDeferredReplay();
		}
	}

	private queueContext(): WatcherQueueContext {
		return {
			submittedFileIds: new Set(this.submittedFileEvents.keys()),
			submittedWatcherIds: this.submittedWatcherEventIds,
		};
	}

	private deferEvent(incoming: DeferredWatcherEvent): boolean {
		const event = this.normalizeEvent(incoming);
		const before = this.deferredEvents.length;
		const reduction = reduceWatcherQueue(
			this.deferredEvents,
			event,
			this.queueContext(),
		);
		this.deferredEvents = reduction.events;
		const reduced = reduction.event;
		if (reduction.folderChild?.ambiguous) {
			logger.warn("Child rename has ambiguous folder parent", {
				eventId: event.id,
				oldPath: event.path,
				targetPath:
					event.action === "rename" ? event.targetPath : undefined,
				parentEventId: reduction.folderChild.parentId,
			});
		}
		if (reduction.disposition === "absorbed") {
			logger.info(
				event.action === "upload"
					? "Watcher modify absorbed by queued rename"
					: "Mechanical child rename absorbed by folder move",
				{
					eventId: event.id,
					path: event.path,
					renameEventId: reduction.deletedRenameId,
					parentEventId: reduction.folderChild?.parentId,
					state: "superseded",
				},
			);
			return false;
		}
		if (reduction.chain && reduced.action === "rename") {
			logger.info(
				reduced.kind === "folder"
					? "Watcher folder rename chain reduced"
					: "Watcher file rename chain reduced",
				{
					eventId: reduced.id,
					predecessorId: reduction.chain.predecessorId,
					oldPath: reduced.path,
					intermediatePath: event.path,
					targetPath: reduced.targetPath,
					state: reduction.chain.disposition,
					absorbedChildren: reduction.absorbedChildren,
				},
			);
		}
		if (reduction.absorbedChildren > 0) {
			logger.info("Folder move absorbed mechanical child renames", {
				eventId: event.id,
				oldPath: event.path,
				absorbedChildren: reduction.absorbedChildren,
			});
		}
		if (reduction.deletedRenameId) {
			logger.info("Queued rename reduced to source deletion", {
				eventId: reduced.id,
				predecessorId: reduction.deletedRenameId,
				path: reduced.path,
				state: "rebased",
			});
		}
		if (reduction.absorbedDescendantEvents !== undefined) {
			logger.info("Folder delete absorbed earlier descendant events", {
				eventId: reduced.id,
				path: reduced.path,
				absorbedDescendantEvents: reduction.absorbedDescendantEvents,
			});
		}
		logger.debug("Watcher event persisted for replay", {
			eventId: reduced.id,
			action: reduced.action,
			path: reduced.path,
			targetPath:
				reduced.action === "rename" ? reduced.targetPath : undefined,
			coalescedEvents: before + 1 - this.deferredEvents.length,
			pendingWatcherEvents: this.deferredEvents.length,
		});
		this.persistDeferredEvents();
		return true;
	}

	private async flushDeferredEvents(
		onlyIds?: ReadonlySet<string>,
	): Promise<void> {
		if (this.deferredDrainPromise) {
			this.deferredReplayRequested = true;
			return await this.deferredDrainPromise;
		}
		this.deferredReplayRequested = false;
		const drain = this.flushDeferredEventsNow(onlyIds);
		this.deferredDrainPromise = drain;
		try {
			await drain;
		} finally {
			this.deferredDrainPromise = null;
			if (this.deferredReplayRequested && !this.isWatcherFrozen()) {
				this.deferredReplayRequested = false;
				this.scheduleDeferredReplay();
			}
		}
	}

	/** Submit adjacent independent events and persist their outcomes before releasing the session. */
	private async replayRenameBatch(
		events: WatcherQueueEvent[],
		start: number,
		replayResult: RealtimeBatchResult,
	): Promise<RenameBatchResult | null> {
		if (!this.syncEngine.renameBatch) {
			return null;
		}
		const adjacent: DurableRenameEvent[] = [];
		let queueIndex = this.deferredEvents.indexOf(events[start]!);
		for (
			let i = start;
			i < events.length && adjacent.length < MAX_RENAME_BATCH_EVENTS;
			i++, queueIndex++
		) {
			const candidate = events[i]!;
			if (
				candidate !== this.deferredEvents[queueIndex] ||
				candidate.action !== "rename" ||
				!candidate.id ||
				this.submittedWatcherEventIds.has(candidate.id)
			) {
				break;
			}
			adjacent.push(candidate);
		}
		const candidates = independentRenamePrefix(adjacent);
		if (candidates.length < 2) {
			return null;
		}
		const originals = new Map(
			candidates.map((candidate) => [candidate.id, candidate]),
		);
		for (const candidate of candidates) {
			this.submittedWatcherEventIds.add(candidate.id);
		}
		try {
			return await this.syncEngine.renameBatch(
				candidates,
				async (outcomes, lifecycle) => {
					for (const item of outcomes) {
						const original = originals.get(item.eventId)!;
						if (item.kind === "file") {
							await this.settlement.settleRenameEvent(
								original as DurableFileRenameEvent,
								item.outcome,
								lifecycle,
								replayResult,
							);
						} else {
							await this.settlement.settleFolderEvent(
								original,
								item.outcome,
								replayResult,
							);
						}
					}
				},
			);
		} finally {
			for (const candidate of candidates) {
				this.submittedWatcherEventIds.delete(candidate.id);
			}
		}
	}

	/** Submit one file prefix and durably settle it while its runtime references are protected. */
	private async replayFileBatch(
		batch: RealtimeFileEvent[],
		replayResult: RealtimeBatchResult,
	): Promise<boolean> {
		logger.debug("Replaying watcher file batch", {
			batchSize: batch.length,
			events: batch,
		});
		for (const event of batch) {
			this.submittedFileEvents.set(event.id, event);
			if (this.readyFileEvents.get(event.path)?.id === event.id) {
				this.readyFileEvents.delete(event.path);
			}
		}
		try {
			let settled = false;
			const result = await this.syncEngine.syncFileBatch(
				batch,
				async (settledResult, lifecycle) => {
					settled = true;
					await this.settlement.settleFileBatch(
						settledResult,
						replayResult,
						lifecycle,
					);
				},
			);
			if (!settled) {
				await this.settlement.settleFileBatch(result, replayResult);
			}
			return result.retry.length === 0;
		} finally {
			for (const event of batch) {
				this.submittedFileEvents.delete(event.id);
			}
		}
	}

	private async flushDeferredEventsNow(
		onlyIds?: ReadonlySet<string>,
	): Promise<void> {
		await this.waitForPersistence();
		if (
			this.authorizationPreflight &&
			!(await this.authorizationPreflight())
		) {
			return;
		}
		if (
			this.epochReplacementObserved ||
			this.syncEngine.isInitialRemoteReceivePending?.()
		) {
			return;
		}
		if (!onlyIds && this.syncEngine.hasInterruptedUpload?.()) {
			// Realtime uploads cannot resolve a concurrent edit on another device.
			this.scheduleDeferredReplay(true);
			return;
		}
		const events = this.deferredEvents.filter((event) => {
			const id = this.getEventId(event);
			if (onlyIds && (!id || !onlyIds.has(id))) {
				return false;
			}
			if (
				(event.action === "upload" || event.action === "delete") &&
				this.debounceTimers.get(event.path)?.event.id === event.id
			) {
				return false;
			}
			return (
				!(
					(event.action === "upload" || event.action === "delete") &&
					this.submittedFileEvents.has(event.id)
				) &&
				!(
					event.action === "rename" &&
					event.kind === "file" &&
					event.id &&
					this.submittedWatcherEventIds.has(event.id)
				)
			);
		});
		logger.info("Replaying durable watcher events", {
			watcherEvents: events.length,
		});
		const replayResult: RealtimeBatchResult = {
			completed: [],
			superseded: [],
			retry: [],
			uploadReceipts: [],
		};
		let fileBatch: RealtimeFileEvent[] = [];
		const flushFileBatch = async (): Promise<boolean> => {
			if (fileBatch.length === 0) {
				return true;
			}
			const batch = fileBatch;
			fileBatch = [];
			return await this.replayFileBatch(batch, replayResult);
		};

		for (let eventIndex = 0; eventIndex < events.length; eventIndex++) {
			const event = events[eventIndex]!;
			try {
				logger.debug("Replaying watcher event", {
					eventId: this.getEventId(event),
					action: event.action,
					path: event.path,
					targetPath:
						event.action === "rename"
							? event.targetPath
							: undefined,
				});
				if (event.action === "upload" || event.action === "delete") {
					fileBatch.push(event);
					continue;
				}
				if (!(await flushFileBatch())) {
					break;
				}
				if (event.action === "rename") {
					const batch = await this.replayRenameBatch(
						events,
						eventIndex,
						replayResult,
					);
					if (batch) {
						eventIndex += batch.length - 1;
						if (
							batch.some(
								(item) => item.outcome.status === "retry",
							)
						) {
							break;
						}
						continue;
					}
					if (event.kind === "folder") {
						if (event.id) {
							this.submittedWatcherEventIds.add(event.id);
						}
						try {
							await this.syncEngine.renameFolder(
								event.path,
								event.targetPath,
								this.getEventContext(event),
								async (prepared) => {
									event.mutationId = prepared.mutationId;
									event.mutationSeq = prepared.mutationSeq;
									this.persistDeferredEvents();
									await this.waitForPersistence();
								},
								(outcome) =>
									this.settlement.settleFolderEvent(
										event,
										outcome,
										replayResult,
									),
							);
						} finally {
							if (event.id) {
								this.submittedWatcherEventIds.delete(event.id);
							}
						}
					} else {
						if (event.folderParentAmbiguous) {
							if (
								event.id &&
								!replayResult.retry.includes(event.id)
							) {
								replayResult.retry.push(event.id);
							}
							logger.warn(
								"Ambiguous child rename remains durable",
								{
									eventId: event.id,
									oldPath: event.path,
									targetPath: event.targetPath,
								},
							);
							break;
						}
						if (event.id) {
							this.submittedWatcherEventIds.add(event.id);
						}
						try {
							let settled = false;
							const outcome = await this.syncEngine.renameFile(
								event.path,
								event.targetPath,
								event,
								async (renameOutcome, lifecycle) => {
									settled = true;
									await this.settlement.settleRenameEvent(
										event,
										renameOutcome,
										lifecycle,
										replayResult,
									);
								},
							);
							if (!settled) {
								await this.settlement.settleRenameEvent(
									event,
									outcome,
									undefined,
									replayResult,
								);
							}
							if (
								outcome.status === "retry" &&
								outcome.requiresFullSync !==
									"reconcile-rename" &&
								this.deferredEvents.some(
									(candidate) =>
										this.getEventId(candidate) === event.id,
								)
							) {
								break;
							}
						} finally {
							if (event.id) {
								this.submittedWatcherEventIds.delete(event.id);
							}
						}
					}
				} else if (event.action === "delete-folder") {
					await this.syncEngine.deleteFolder(
						event.path,
						this.getEventContext(event),
						async (prepared) => {
							event.mutationId = prepared.mutationId;
							event.mutationSeq = prepared.mutationSeq;
							this.persistDeferredEvents();
							await this.waitForPersistence();
						},
						(outcome) =>
							this.settlement.settleFolderEvent(
								event,
								outcome,
								replayResult,
							),
					);
				}
			} catch (e) {
				const eventId = this.getEventId(event);
				if (eventId && !replayResult.retry.includes(eventId)) {
					replayResult.retry.push(eventId);
				}
				replayResult.retryFailure ??= createSyncFailure(e, {
					stage: "realtime-watcher",
					path: event.path,
					action: "write",
				}).summary;
				logger.error(
					`Deferred watcher event failed for ${event.path}:`,
					{ error: e },
				);
				break;
			}
		}
		await flushFileBatch();
		this.persistDeferredEvents();
		const retryableFailure =
			replayResult.retry.length > 0 &&
			isMobileRetryableFailure(replayResult.retryFailure);
		if (retryableFailure) {
			await this.waitForPersistence();
		}
		const authorizationRecovered =
			replayResult.retry.length > 0 &&
			this.authorizationRecovery &&
			(await this.authorizationRecovery());
		if (authorizationRecovered) {
			this.scheduleDeferredReplay();
		}
		if (!authorizationRecovered && retryableFailure) {
			this.recoveryFailureObserver?.(replayResult.retryFailure!);
		}
		if (this.syncEngine.consumeEpochReplacementRequest?.()) {
			this.epochReplacementObserved = true;
			this.requestEpochFullSync();
		} else if (
			replayResult.requiresFullSync === "reconcile-rename" ||
			replayResult.requiresFullSync === "reconcile-delete" ||
			replayResult.requiresFullSync === "reconcile-upload"
		) {
			this.scheduleDeferredReplay(true);
		}
		const deferredToFull =
			this.preparedFullBarrier?.reconciliationCandidateIds.size ?? 0;
		logger[replayResult.retry.length > 0 ? "warn" : "info"](
			"Durable watcher event replay completed",
			{
				replayedEvents: events.length,
				completed: replayResult.completed.length,
				superseded: replayResult.superseded.length,
				retry: replayResult.retry.length,
				deferredToFull,
				pendingWatcherEvents: this.deferredEvents.length,
			},
		);
	}

	private requestEpochFullSync(): void {
		if (!this.fullSyncRequestCallback || this.epochFullSyncRequest) {
			return;
		}
		const request = Promise.resolve(this.fullSyncRequestCallback()).then(
			() => undefined,
		);
		this.epochFullSyncRequest = request.finally(() => {
			if (this.epochFullSyncRequest === tracked) {
				this.epochFullSyncRequest = null;
			}
		});
		const tracked = this.epochFullSyncRequest;
	}

	/** Verify only unconsumed local writes and retire only their original event IDs. */
	private async discardDelayedUploads(): Promise<void> {
		for (const [id, verify] of this.delayedUploadChecks) {
			this.delayedUploadChecks.delete(id);
			const event = this.deferredEvents.find((item) => item.id === id);
			if (
				!event ||
				!(await verify()) ||
				!this.deferredEvents.includes(event)
			) {
				continue;
			}
			const pending = this.debounceTimers.get(event.path);
			if (pending?.event.id === id) {
				window.clearTimeout(pending.timer);
				this.debounceTimers.delete(event.path);
			}
			if (this.readyFileEvents.get(event.path)?.id === id) {
				this.readyFileEvents.delete(event.path);
			}
			this.acknowledgeEvents([id]);
		}
	}

	/** Coalesce waiting requests while retaining a new revision for arrivals during a save. */
	private persistDeferredEvents(): void {
		this.queueRevision++;
		if (!this.persistCallback) {
			return;
		}
		this.dirtyPersistRevision++;
		if (this.persistPromise) {
			return;
		}
		const save = Promise.resolve().then(async () => {
			try {
				while (this.savedPersistRevision < this.dirtyPersistRevision) {
					if (this.delayedUploadChecks.size) {
						await this.discardDelayedUploads();
					}
					const revision = this.dirtyPersistRevision;
					const pendingWatcherEvents = this.deferredEvents.length;
					try {
						await this.persistCallback?.();
					} catch (error) {
						this.persistFailure = { cause: error };
						logger.error(
							"Could not persist deferred watcher events:",
							{
								pendingWatcherEvents,
								error,
							},
						);
						throw error;
					}
					this.savedPersistRevision = revision;
					this.persistFailure = null;
					logger.debug("Durable watcher event queue saved", {
						pendingWatcherEvents,
					});
				}
			} finally {
				// Release with the last dirty check, before another microtask can request a save.
				this.persistPromise = null;
			}
		});
		this.persistPromise = save;
		// Event handlers are synchronous; durability callers still receive the rejection.
		void save.catch(() => undefined);
	}

	/** Drain stopped watcher persistence before changing its connection context. */
	async waitForPendingPersistence(retryFailed = false): Promise<void> {
		if (retryFailed && this.persistFailure) {
			this.persistDeferredEvents();
		}
		await this.waitForPersistence();
		if (this.deferredDrainPromise) {
			await this.deferredDrainPromise;
		}
		await this.waitForPersistence();
	}

	/**
	 * Wait until the durable event queue is confirmed on local storage.
	 */
	private async waitForPersistence(): Promise<void> {
		while (this.savedPersistRevision < this.dirtyPersistRevision) {
			if (this.persistPromise) {
				await this.persistPromise;
			} else if (this.persistFailure) {
				throw this.persistFailure.cause;
			}
		}
	}

	/**
	 * Schedule sync with debounce
	 */
	private scheduleSync(
		path: string,
		action: "upload" | "delete",
		file?: TFile,
	): void {
		const event = this.createFileEvent(path, action);
		const verify = file && this.syncEngine.takeDelayedUploadCheck?.(file);
		if (
			verify &&
			this.persistCallback &&
			!this.deferredEvents.some((item) => item.path === path)
		) {
			this.delayedUploadChecks.set(event.id, verify);
		}
		if (this.isWatcherFrozen()) {
			this.deferEvent(event);
			if (action === "delete") {
				this.cancelPendingSync(path);
			}
			return;
		}
		const retained = this.deferEvent(event);
		this.cancelPendingSync(path);
		if (!retained) {
			return;
		}

		const timer = window.setTimeout(() => {
			this.debounceTimers.delete(path);
			this.readyFileEvents.set(path, event);
			this.scheduleBatchFlush();
		}, this.settings.debounceDelay);

		this.debounceTimers.set(path, { timer, event });
		logger.debug("Watcher event scheduled for realtime batch", {
			action,
			path,
			debounceDelayMs: this.settings.debounceDelay,
			pendingDebounceEvents: this.debounceTimers.size,
		});
	}

	/**
	 * Cancel pending sync
	 */
	private cancelPendingSync(path: string): void {
		const pending = this.debounceTimers.get(path);
		if (pending) {
			window.clearTimeout(pending.timer);
			this.debounceTimers.delete(path);
			pending.event.superseded = true;
			this.acknowledgeEvents([pending.event.id]);
		}
		const ready = this.readyFileEvents.get(path);
		if (ready) {
			ready.superseded = true;
			this.readyFileEvents.delete(path);
			this.acknowledgeEvents([ready.id]);
		}
		for (const event of this.submittedFileEvents.values()) {
			if (event.path !== path) {
				continue;
			}
			event.superseded = true;
		}
	}

	private cancelPendingDescendants(folderPath: string): number {
		const prefix = `${folderPath.replace(/\/+$/, "")}/`;
		let cancelled = 0;
		for (const [path, pending] of this.debounceTimers) {
			if (!path.startsWith(prefix)) {
				continue;
			}
			window.clearTimeout(pending.timer);
			this.debounceTimers.delete(path);
			pending.event.superseded = true;
			this.acknowledgeEvents([pending.event.id]);
			cancelled++;
		}
		for (const [path, event] of this.readyFileEvents) {
			if (path.startsWith(prefix)) {
				this.readyFileEvents.delete(path);
				event.superseded = true;
				this.acknowledgeEvents([event.id]);
				cancelled++;
			}
		}
		for (const event of this.submittedFileEvents.values()) {
			if (event.path.startsWith(prefix)) {
				event.superseded = true;
			}
		}
		return cancelled;
	}

	private scheduleBatchFlush(): void {
		if (this.batchFlushTimer) {
			return;
		}
		this.batchFlushTimer = window.setTimeout(() => {
			this.batchFlushTimer = null;
			if (!this.canStartAutomatic()) {
				this.drainPendingFileEvents();
				return;
			}
			void this.flushDeferredEvents().catch((error) => {
				logger.error("Error synchronizing realtime watcher drain:", {
					error,
				});
			});
		}, 75);
	}

	private scheduleDeferredReplay(full = false): void {
		if (
			!this.isEnabled ||
			(this.deferredReplayTimer && !full) ||
			this.isWatcherFrozen()
		) {
			return;
		}
		if (this.deferredReplayTimer) {
			window.clearTimeout(this.deferredReplayTimer);
		}
		this.deferredReplayTimer = window.setTimeout(() => {
			this.deferredReplayTimer = null;
			if (!this.isEnabled || this.isWatcherFrozen()) {
				return;
			}
			if (full) {
				void Promise.resolve(this.fullSyncRequestCallback?.()).catch(
					(error) => {
						logger.warn(
							"Deferred reconciliation could not resume",
							{ error },
						);
					},
				);
				return;
			}
			void this.flushDeferredEvents().catch((error) => {
				logger.error("Could not drain durable watcher queue:", {
					error,
				});
			});
		}, 75);
	}

	/**
	 * Remove only events explicitly acknowledged by the sync engine.
	 */
	private applyBatchResult(result: RealtimeBatchResult): void {
		if (result.requiresFullSync === "epoch-replaced") {
			this.epochReplacementObserved = true;
		}
		this.applyUploadCausalReceipts(result);
		const settledIds = [...result.completed, ...result.superseded];
		for (const id of settledIds) {
			this.submittedFileEvents.delete(id);
		}
		this.acknowledgeEvents(settledIds);
		logger[result.retry.length > 0 ? "warn" : "info"](
			"Realtime file batch reconciled",
			{
				completed: result.completed.length,
				superseded: result.superseded.length,
				retry: result.retry.length,
				requiresFullSync: result.requiresFullSync ?? null,
			},
		);
	}

	/**
	 * Transfer a verified upload result to its durable rename successor before
	 * the predecessor event is acknowledged.
	 */
	private applyUploadCausalReceipts(result: RealtimeBatchResult): void {
		const reduction = reduceUploadCausalReceipts(
			this.deferredEvents,
			result,
		);
		const eventsById = new Map(
			this.deferredEvents.map((event) => [event.id, event]),
		);
		for (const effect of reduction.effects) {
			const current = eventsById.get(effect.event.id);
			if (current) {
				Object.assign(current, effect.event);
			}
			if (effect.kind === "rename") {
				this.logUploadHandoff(effect.event, effect.receipt);
			} else {
				logger.info("Watcher upload receipt advanced successor", {
					eventId: effect.event.id,
					predecessorUploadId: effect.receipt.eventId,
					path: effect.event.path,
					canonicalRevision: effect.receipt.canonicalRevision,
					mutationSeq: effect.event.mutationSeq ?? null,
					reason: effect.receipt.reason,
				});
			}
		}
	}

	private logUploadHandoff(
		rename: DurableFileRenameEvent,
		receipt: UploadCausalReceipt | undefined,
	): void {
		logger.info("Watcher upload handed off to rename", {
			eventId: rename.id,
			predecessorUploadId: receipt?.eventId ?? null,
			oldPath: rename.path,
			targetPath: rename.targetPath,
			state: receipt?.status ?? "not-committed",
			reason: receipt?.reason ?? "unresolved",
			canonicalRevision: receipt?.canonicalRevision ?? null,
			mutationId: receipt?.mutationId ?? null,
			mutationSeq: receipt?.mutationSeq ?? null,
		});
	}

	private acknowledgeEvents(ids: string[]): void {
		if (ids.length === 0) {
			return;
		}
		const acknowledged = new Set(ids);
		this.deferredEvents = this.deferredEvents.filter(
			(event) =>
				!("id" in event) || !event.id || !acknowledged.has(event.id),
		);
		this.persistDeferredEvents();
	}

	private getEventContext(event: {
		epoch?: string | null;
		baseRevision?: number | null;
		mutationId?: string;
		mutationSeq?: number;
	}): WatcherCausalContext {
		const current = this.syncEngine.getWatcherCausalContext();
		return {
			epoch: event.epoch === undefined ? current.epoch : event.epoch,
			baseRevision:
				event.baseRevision === undefined
					? current.baseRevision
					: event.baseRevision,
			mutationId: event.mutationId,
			mutationSeq: event.mutationSeq,
		};
	}

	private normalizeEvent(event: DeferredWatcherEvent): WatcherQueueEvent {
		const context = this.getEventContext(event);
		return {
			...event,
			id: event.id ?? this.createEventId(),
			...context,
			createdAt: event.createdAt ?? Date.now(),
		};
	}

	private getEventId(event: DeferredWatcherEvent): string | null {
		return "id" in event && event.id ? event.id : null;
	}

	private getEventSignature(event: DeferredWatcherEvent): string {
		return [
			event.action,
			event.path,
			event.action === "rename" ? event.targetPath : "",
			event.action === "rename" ? event.kind : "",
			"epoch" in event ? (event.epoch ?? "") : "",
			"baseRevision" in event
				? (event.baseRevision?.toString() ?? "")
				: "",
			event.action === "rename" && event.kind === "file"
				? (event.predecessorUploadId ?? "")
				: "",
			event.action === "rename" && event.kind === "file"
				? String(event.folderParentAmbiguous === true)
				: "",
			"mutationSeq" in event ? (event.mutationSeq?.toString() ?? "") : "",
			"predecessorFolderEventId" in event
				? (event.predecessorFolderEventId ?? "")
				: "",
		].join("\u0000");
	}

	private isDurableFileRename(
		event: DeferredWatcherEvent,
	): event is DurableFileRenameEvent {
		return (
			event.action === "rename" &&
			event.kind === "file" &&
			typeof event.id === "string" &&
			typeof event.createdAt === "number" &&
			"epoch" in event &&
			"baseRevision" in event
		);
	}

	private isWatcherFrozen(): boolean {
		return (
			this.observeOnly ||
			this.settings.manualSyncRequired ||
			!this.settings.enableRealtimeSync ||
			!this.canStartAutomatic() ||
			this.epochReplacementObserved ||
			this.isPausedForSync ||
			this.isPreparingFullSync ||
			(this.syncEngine.isInitialRemoteReceivePending?.() ?? false)
		);
	}

	private createEventId(): string {
		return (
			window.crypto?.randomUUID?.() ??
			`${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
		);
	}

	/**
	 * Capture the causal watermark together with a new watcher event.
	 */
	private createFileEvent(
		path: string,
		action: "upload" | "delete",
	): RealtimeFileEvent {
		if (!this.isPausedForSync) {
			this.reconciliationRetries = 0;
		}
		return {
			id: this.createEventId(),
			path,
			action,
			createdAt: Date.now(),
			...this.syncEngine.getWatcherCausalContext(),
		};
	}
}
