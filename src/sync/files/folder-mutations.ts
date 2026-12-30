import type {
	PendingPhysicalAction,
	IndexMove,
	PendingMutation,
	SyncIndex,
	YandexDiskSyncSettings,
} from "../../types";
import { logger } from "../../utils/logger";
import type { FailureSummary } from "../../errors";
import { runWithConcurrencySettled } from "../../utils/semaphore";
import { IndexManager } from "../canonical/manager";
import {
	canApplyDestructiveFolderMutation,
	selectFolderDeleteTargets,
} from "../canonical/mutation-rules";
import type { IndexSaveCallback, SyncGuardResult } from "../contracts";
import {
	type FolderMutationOutcome,
	type WatcherCausalContext,
} from "../realtime/rules";
import * as syncReconciliation from "../reconciliation/commits";
import { createSyncFailure } from "../errors";
import * as reconciliationContext from "../reconciliation/context";
import * as reconcilePhysicalRecovery from "../reconciliation/physical-recovery";
import * as fileOperations from "./operations";
import * as remoteMoves from "./remote-moves";
import { settleMovePredecessors } from "./move-predecessors";
export interface Dependencies {
	indexManager: IndexManager;
	getSyncGuardResult: (
		skipGuard?: boolean,
		validationToken?: string,
		validateThroughExternalBlock?: boolean,
	) => Promise<SyncGuardResult>;
	setBlockedState: (
		reason: string,
		status?: "error" | "migration-required" | "encryption-required",
	) => void;
	realtimeGuardValidationToken: string | undefined;
	settings: YandexDiskSyncSettings;
	indexSaveCallback: IndexSaveCallback | null;
	fileOperations: fileOperations.Dependencies;
	syncReconciliation: reconciliationContext.Dependencies;
	remoteMoves: remoteMoves.Dependencies;
}

/** Preserve the first rejected physical cause without changing durable action shape. */
function firstRejectedFailure(
	results: readonly (
		{ status: "fulfilled" } | { status: "rejected"; reason: unknown }
	)[],
	stage: string,
): FailureSummary | undefined {
	const rejected = results.find((result) => result.status === "rejected");
	return rejected?.status === "rejected"
		? createSyncFailure(rejected.reason, { stage, action: "write" }).summary
		: undefined;
}

async function saveFolderIndex(
	deps: Dependencies,
): Promise<{ confirmed: boolean; retryFailure?: FailureSummary }> {
	let retryFailure: FailureSummary | undefined;
	const proof = await syncReconciliation.saveRemoteIndexBestEffort(
		deps.syncReconciliation,
		undefined,
		(failure) => {
			retryFailure = failure;
		},
	);
	return { confirmed: Boolean(proof), retryFailure };
}

/** Reuse a durable folder mutation receipt after restart or allocate it once. */
export function getOrCreateFolderMutation(
	deps: Dependencies,
	type: "delete-folder" | "move",
	path: string,
	targetPath: string | undefined,
	context: WatcherCausalContext,
): PendingMutation {
	const persisted = context.mutationId
		? deps.indexManager
				.getPendingMutations()
				.find(
					(candidate) =>
						candidate.id === context.mutationId &&
						candidate.seq === context.mutationSeq &&
						candidate.type === type,
				)
		: undefined;
	if (persisted) {
		return persisted;
	}
	return deps.indexManager.enqueueMutation(type, path, {
		targetPath,
		resourceKind: type === "move" ? "folder" : undefined,
		epoch: context.epoch,
		baseRevision: context.baseRevision,
	});
}

/** Count each child once, including cancellations whose physical action has already retired. */
async function settleFolderDeletes(
	deps: Dependencies,
	actions: PendingPhysicalAction[],
	stage: string,
) {
	const results = await runWithConcurrencySettled(
		actions.map(
			(action) => () =>
				fileOperations.deleteRemoteFile(
					deps.fileOperations,
					action.path,
				),
		),
		Math.min(Math.max(1, deps.settings.maxConcurrency || 4), 4),
	);
	const pending = new Set(
		deps.indexManager
			.getPendingPhysicalActions()
			.map((action) => action.id),
	);
	const completed = actions.filter((action, i) => {
		const result = results[i];
		return (
			result?.status === "fulfilled" &&
			result.value === "completed" &&
			!pending.has(action.id)
		);
	});
	const cancelled = results.filter(
		(result) =>
			result.status === "fulfilled" && result.value === "cancelled",
	).length;
	await fileOperations.pruneRemoteFolders(
		deps.fileOperations,
		completed.map((action) => action.path),
	);
	await deps.indexSaveCallback?.();
	return {
		unresolved: actions.length - completed.length,
		cancelled,
		retryFailure: firstRejectedFailure(results, stage),
	};
}

/** Publish a causal folder tombstone before guarded physical deletion. */
export async function deleteFolderNow(
	deps: Dependencies,
	path: string,
	context: WatcherCausalContext,
	onPrepared?: (outcome: FolderMutationOutcome) => void | Promise<void>,
): Promise<FolderMutationOutcome> {
	const folderPath = path.replace(/\/+$/, "");
	const guard = await deps.getSyncGuardResult(false);
	if (guard.blockReason) {
		deps.setBlockedState(guard.blockReason);
		return {
			status: "retry",
			canonicalRevision: null,
			epoch: context.epoch,
			reason: guard.blockReason,
		};
	}
	deps.realtimeGuardValidationToken = guard.validationToken;
	const canonical = await deps.indexManager.refreshCanonicalForMutation();
	const observedEpoch = deps.indexManager.getObservedEpoch();
	if (observedEpoch && observedEpoch !== canonical.epoch) {
		// Keep the old queue intact until full sync has adopted the replacement.
		deps.syncReconciliation.epochReplacementPending = true;
		return {
			status: "retry",
			canonicalRevision: canonical.revision,
			epoch: context.epoch,
			reason: "epoch-replaced",
		};
	}
	const { mutationId, mutationSeq } = context;
	const applied = canonical.appliedMutationSeq[deps.settings.deviceId] ?? 0;
	if (mutationId !== undefined || mutationSeq !== undefined) {
		if (
			context.epoch !== canonical.epoch ||
			mutationSeq === undefined ||
			mutationId !== `${deps.settings.deviceId}:${mutationSeq}`
		) {
			return {
				status: "retry",
				canonicalRevision: canonical.revision,
				epoch: context.epoch,
				reason: "folder-delete-receipt-mismatch",
			};
		}
	}
	const recoveryActions =
		mutationId && mutationSeq !== undefined && applied >= mutationSeq
			? deps.indexManager
					.getPendingPhysicalActions()
					.filter(
						(action) =>
							action.epoch === canonical.epoch &&
							action.parentMutationId === mutationId &&
							action.origin === "folder-delete" &&
							deps.fileOperations.vaultAdapter.shouldSync(
								action.path,
							),
					)
			: [];
	// A crash can leave just the receipt after a cancelled child DELETE.
	// Even a fully applied watermark cannot prove that the surviving bytes were merged.
	if (mutationId && mutationSeq !== undefined && applied >= mutationSeq) {
		deps.indexManager.confirmMutation(mutationId);
		const cleanup = await settleFolderDeletes(
			deps,
			recoveryActions,
			"folder-delete-recovery",
		);
		return {
			status: "retry",
			canonicalRevision: canonical.revision,
			epoch: canonical.epoch,
			mutationId,
			mutationSeq,
			unresolved: cleanup.unresolved,
			retryFailure: cleanup.retryFailure,
			requiresFullSync: "reconcile-delete",
			reason: "folder-delete-reconcile-receipt",
		};
	}
	const local = deps.indexManager.getLocalIndex();
	const targets = selectFolderDeleteTargets(
		canonical.files,
		folderPath,
		new Set([
			...Object.keys(canonical.files),
			...Object.keys(local.files),
			...Object.keys(local.unverifiedHiddenPaths ?? {}),
		]),
		(child) => deps.fileOperations.vaultAdapter.shouldSync(child),
	);
	const { selected } = targets;
	if (selected.length === 0) {
		logger.info("Folder deletion completed without canonical changes", {
			path: folderPath,
			knownDescendants: targets.knownDescendants,
			historicalTombstonesSkipped: targets.historicalTombstonesSkipped,
		});
		return {
			status: "superseded",
			canonicalRevision: canonical.revision,
			epoch: canonical.epoch,
			reason: "folder-has-no-live-canonical-descendants",
		};
	}

	const mutation = getOrCreateFolderMutation(
		deps,
		"delete-folder",
		folderPath,
		undefined,
		context,
	);
	const preparedOutcome: FolderMutationOutcome = {
		status: "retry",
		canonicalRevision: canonical.revision,
		epoch: mutation.epoch,
		mutationId: mutation.id,
		mutationSeq: mutation.seq,
		reason: "mutation-prepared",
	};
	if (onPrepared) {
		await onPrepared(preparedOutcome);
	} else if (deps.indexSaveCallback) {
		await deps.indexSaveCallback();
	}

	// A full pass replays this persisted delete behind the unresolved put.
	if (
		deps.indexManager
			.getPendingMutations()
			.some((item) => item.type === "put" && item.seq < mutation.seq)
	) {
		return {
			...preparedOutcome,
			requiresFullSync: "reconcile-delete",
			reason: "folder-delete-after-pending-put",
		};
	}
	const acceptedPaths: string[] = [];
	let survivors = 0;
	let ambiguous = 0;
	for (const filePath of selected) {
		const metadata = canonical.files[filePath]!;
		const accepted = canApplyDestructiveFolderMutation(
			metadata,
			mutation.baseRevision ?? 0,
			deps.settings.deviceId,
			mutation.seq,
		);
		if (accepted) {
			acceptedPaths.push(filePath);
			continue;
		}
		survivors++;
		if (typeof metadata.mutationSeq !== "number") {
			ambiguous++;
		}
	}
	logger.info("Folder deletion causality classified", {
		path: folderPath,
		mutationId: mutation.id,
		mutationSeq: mutation.seq,
		baseRevision: mutation.baseRevision,
		knownDescendants: targets.knownDescendants,
		liveTargets: targets.liveTargets,
		historicalTombstonesSkipped: targets.historicalTombstonesSkipped,
		causalTargets: acceptedPaths.length,
		survivors,
		ambiguous,
	});
	if (ambiguous > 0) {
		return {
			status: "retry",
			canonicalRevision: canonical.revision,
			epoch: canonical.epoch,
			mutationId: mutation.id,
			mutationSeq: mutation.seq,
			survivors,
			unresolved: ambiguous,
			reason: "folder-delete-descendant-without-causal-sequence",
		};
	}

	// Preserve the original causal boundary even for a child that survives.
	for (const child of selected) {
		deps.indexManager.markLocalFileDeleted(child, folderPath, mutation.seq);
	}
	if (!targets.mixed) {
		deps.indexManager.markFolderDeleted(
			folderPath,
			mutation.createdAt,
			mutation.baseRevision,
			mutation.seq,
		);
	}
	const physicalActions: PendingPhysicalAction[] = [];
	for (const filePath of acceptedPaths) {
		deps.indexManager.markRemoteFileDeleted(
			filePath,
			folderPath,
			mutation.baseRevision ?? 0,
			mutation.seq,
		);
		const physicalAction = deps.indexManager.enqueuePhysicalAction(
			"delete-remote",
			filePath,
			{
				canonicalRevision:
					deps.indexManager.getRemoteIndex().revision + 1,
				expectedFingerprint:
					canonical.files[filePath]?.remoteFingerprint,
				expectedChangedRevision:
					canonical.files[filePath]?.changedRevision,
				parentMutationId: mutation.id,
				origin: "folder-delete",
			},
		);
		physicalActions.push(physicalAction);
	}
	deps.indexManager.stageMutation(mutation);
	if (deps.indexSaveCallback) {
		await deps.indexSaveCallback();
	}

	const intentCommit = await saveFolderIndex(deps);
	if (!intentCommit.confirmed) {
		return {
			status: "retry",
			canonicalRevision: canonical.revision,
			epoch: canonical.epoch,
			mutationId: mutation.id,
			mutationSeq: mutation.seq,
			reason: "folder-delete-intent-not-committed",
			retryFailure: intentCommit.retryFailure,
		};
	}
	deps.indexManager.confirmMutation(mutation.id);
	if (deps.indexSaveCallback) {
		await deps.indexSaveCallback();
	}

	const committedPaths = acceptedPaths.filter((filePath) => {
		const meta = deps.indexManager.getRemoteIndex().files[filePath];
		return meta?.deleted === true && meta.deletedByFolder === folderPath;
	});
	const committedPathSet = new Set(committedPaths);
	for (const filePath of acceptedPaths) {
		if (committedPathSet.has(filePath)) {
			continue;
		}
		const action = deps.indexManager.getPendingPhysicalAction(
			"delete-remote",
			filePath,
		);
		if (action?.parentMutationId === mutation.id) {
			deps.indexManager.completePhysicalAction(action.id);
		}
	}
	const cleanup = await settleFolderDeletes(
		deps,
		physicalActions.filter((action) => committedPathSet.has(action.path)),
		"folder-delete-physical",
	);
	const superseded = acceptedPaths.length - committedPaths.length;
	const diagnosticContext = {
		path: folderPath,
		canonicalRevision: deps.indexManager.getRemoteIndex().revision,
		liveTargets: targets.liveTargets,
		committedTargets: committedPaths.length,
		survivors,
		confirmedActions: committedPaths.length - cleanup.unresolved,
		cancelledActions: cleanup.cancelled,
		remainingActions: cleanup.unresolved - cleanup.cancelled,
	};
	if (cleanup.unresolved || superseded) {
		logger.warn(
			"Folder deletion requires reconciliation",
			diagnosticContext,
		);
		return {
			status: "retry",
			canonicalRevision: deps.indexManager.getRemoteIndex().revision,
			epoch: deps.indexManager.getRemoteIndex().epoch,
			mutationId: mutation.id,
			mutationSeq: mutation.seq,
			survivors,
			unresolved: cleanup.unresolved + superseded,
			retryFailure: cleanup.retryFailure,
			requiresFullSync:
				cleanup.cancelled || superseded
					? "reconcile-delete"
					: undefined,
			reason: "folder-delete-physical-work-unresolved",
		};
	}
	logger.info("Folder deletion completed", diagnosticContext);
	return {
		status: "completed",
		canonicalRevision: deps.indexManager.getRemoteIndex().revision,
		epoch: deps.indexManager.getRemoteIndex().epoch,
		mutationId: mutation.id,
		mutationSeq: mutation.seq,
		survivors,
	};
}

/** Plan causal descendants without allocating mutations or changing either index. */
export function planFolderMove(
	canonical: SyncIndex,
	deviceId: string,
	oldPath: string,
	newPath: string,
	baseRevision: number,
	mutationSeq: number,
) {
	const oldPrefix = `${oldPath.replace(/\/+$/, "")}/`;
	const newPrefix = `${newPath.replace(/\/+$/, "")}/`;
	const targetHashes = new Map<string, string>();
	const plannedPairs: Array<{ fromPath: string; toPath: string }> = [];
	let survivors = 0;
	let conflicts = 0;
	let ambiguous = 0;
	for (const [filePath, meta] of Object.entries({
		...canonical.files,
	})) {
		if (!filePath.startsWith(oldPrefix) || meta.deleted) {
			continue;
		}
		const target = `${newPrefix}${filePath.slice(oldPrefix.length)}`;
		if (
			!canApplyDestructiveFolderMutation(
				meta,
				baseRevision,
				deviceId,
				mutationSeq,
			)
		) {
			survivors++;
			if (typeof meta.mutationSeq !== "number") {
				ambiguous++;
			}
			continue;
		}
		const existingTarget = canonical.files[target];
		if (
			existingTarget &&
			!existingTarget.deleted &&
			existingTarget.sha256 !== meta.sha256
		) {
			conflicts++;
			continue;
		}
		targetHashes.set(target, meta.sha256);
		plannedPairs.push({ fromPath: filePath, toPath: target });
	}
	return { targetHashes, plannedPairs, survivors, conflicts, ambiguous };
}

/** Stage one planned folder move using its original causal snapshot. */
export function stageFolderMove(
	index: IndexManager,
	canonical: SyncIndex,
	oldPath: string,
	newPath: string,
	mutation: PendingMutation,
	plannedPairs: ReturnType<typeof planFolderMove>["plannedPairs"],
): void {
	const localIndex = index.getLocalIndex();
	const baseRevision = mutation.baseRevision ?? 0;
	index.recordMove(
		mutation.id,
		oldPath,
		newPath,
		"folder",
		baseRevision,
		mutation.seq,
	);
	const move = index.getRemoteIndex().moves[mutation.id]!;
	index.markFolderDeleted(
		oldPath,
		mutation.createdAt,
		baseRevision,
		mutation.seq,
	);
	for (const { fromPath, toPath } of plannedPairs) {
		const targetState = {
			path: toPath,
			deleted: false,
			deletedAt: undefined,
			deletedByFolder: undefined,
			lastModifiedBy: move.lastModifiedBy,
			baseRevision,
			mutationSeq: mutation.seq,
		};
		index.markRemoteFileDeleted(
			fromPath,
			oldPath,
			baseRevision,
			mutation.seq,
		);
		index.updateRemoteFile(toPath, {
			...canonical.files[fromPath]!,
			...targetState,
		});
		const local = localIndex.files[fromPath];
		if (local && !local.deleted) {
			index.markLocalFileDeleted(fromPath, oldPath, mutation.seq);
			index.updateLocalFile(toPath, { ...local, ...targetState });
		}
	}
	index.stageMutation(mutation);
}

/** Prepare one folder mutation and recover its descendant moves. */
export async function renameFolderNow(
	deps: Dependencies,
	oldPath: string,
	newPath: string,
	context: WatcherCausalContext,
	onPrepared?: (outcome: FolderMutationOutcome) => void | Promise<void>,
): Promise<FolderMutationOutcome> {
	const { mutationId, mutationSeq } = context;
	const pendingMutation = mutationId
		? deps.indexManager
				.getPendingMutations()
				.find((item) => item.id === mutationId && item.type === "move")
		: undefined;
	if (
		(!mutationId || pendingMutation) &&
		!(await settleMovePredecessors(
			deps.fileOperations,
			oldPath,
			newPath,
			true,
			deps.indexSaveCallback,
		))
	) {
		return {
			status: "retry",
			canonicalRevision: null,
			epoch: context.epoch,
			requiresFullSync: "reconcile-rename",
			reason: "move-predecessor-pending",
		};
	}
	const guard = await deps.getSyncGuardResult(false);
	if (guard.blockReason) {
		deps.setBlockedState(guard.blockReason);
		return {
			status: "retry",
			canonicalRevision: null,
			epoch: context.epoch,
			reason: guard.blockReason,
		};
	}
	deps.realtimeGuardValidationToken = guard.validationToken;
	const canonical = await deps.indexManager.refreshCanonicalForMutation();
	const pendingMove = mutationId ? canonical.moves[mutationId] : undefined;
	if (mutationId && mutationSeq !== undefined) {
		const deviceId = deps.settings.deviceId;
		const receipt = {
			mutationId,
			mutationSeq,
			canonicalRevision: canonical.revision,
			epoch: canonical.epoch,
		};
		if (
			context.epoch !== canonical.epoch ||
			mutationId !== `${deviceId}:${mutationSeq}` ||
			(pendingMove &&
				(pendingMove.kind !== "folder" ||
					pendingMove.fromPath !== oldPath ||
					pendingMove.toPath !== newPath ||
					pendingMove.lastModifiedBy !== deviceId ||
					pendingMove.mutationSeq !== mutationSeq))
		) {
			return {
				...receipt,
				status: "retry",
				reason: "folder-move-receipt-mismatch",
			};
		}
		if (
			!pendingMove &&
			(canonical.appliedMutationSeq[deviceId] ?? 0) >= mutationSeq
		) {
			// A later folder deletion can supersede the remote tombstone before watcher ACK.
			const tombstone = [
				canonical.folderTombstones[oldPath],
				deps.indexManager.getLocalIndex().folderTombstones[oldPath],
			].find(
				(entry) =>
					entry?.lastModifiedBy === deviceId &&
					entry.mutationSeq === mutationSeq &&
					entry.baseRevision === (context.baseRevision ?? 0),
			);
			if (!tombstone) {
				return {
					...receipt,
					status: "retry",
					reason: "folder-move-receipt-mismatch",
				};
			}
			// A completed marker may disappear before the watcher ACK is durable.
			deps.indexManager.confirmMutation(mutationId);
			for (const action of deps.indexManager.getPendingPhysicalActions()) {
				if (
					action.type === "move-remote" &&
					action.epoch === canonical.epoch &&
					action.parentMutationId === mutationId
				) {
					deps.indexManager.completePhysicalAction(action.id);
				}
			}
			await deps.indexSaveCallback?.();
			return {
				...receipt,
				status: "completed",
				canonicalRevision: tombstone.changedRevision,
			};
		}
	}
	if (pendingMove?.pending && pendingMove.kind === "folder") {
		return recoverFolderRename(
			deps,
			pendingMove,
			canonical.revision,
			canonical.epoch,
		);
	}
	const prefix = oldPath.replace(/\/+$/, "") + "/";
	if (
		Object.entries(canonical.files).some(
			([path, meta]) =>
				!meta.deleted &&
				path.startsWith(prefix) &&
				(!deps.fileOperations.vaultAdapter.shouldSync(path) ||
					!deps.fileOperations.vaultAdapter.shouldSync(
						newPath + "/" + path.slice(prefix.length),
					)),
		)
	) {
		return {
			status: "retry",
			canonicalRevision: canonical.revision,
			epoch: canonical.epoch,
			requiresFullSync: "reconcile-rename",
			reason: "mixed-folder-requires-file-reconciliation",
		};
	}
	const mutation = getOrCreateFolderMutation(
		deps,
		"move",
		oldPath,
		newPath,
		context,
	);
	const preparedOutcome: FolderMutationOutcome = {
		status: "retry",
		canonicalRevision: canonical.revision,
		epoch: mutation.epoch,
		mutationId: mutation.id,
		mutationSeq: mutation.seq,
		reason: "mutation-prepared",
	};
	if (onPrepared) {
		await onPrepared(preparedOutcome);
	} else if (deps.indexSaveCallback) {
		await deps.indexSaveCallback();
	}
	const id = mutation.id;
	const oldPrefix = `${oldPath.replace(/\/+$/, "")}/`;
	const remoteIndex = deps.indexManager.getRemoteIndex();
	const localIndex = deps.indexManager.getLocalIndex();
	const hasIndexedDescendants =
		Object.entries(remoteIndex.files).some(
			([filePath, meta]) =>
				filePath.startsWith(oldPrefix) && !meta.deleted,
		) ||
		Object.entries(localIndex.files).some(
			([filePath, meta]) =>
				filePath.startsWith(oldPrefix) && !meta.deleted,
		);
	if (!hasIndexedDescendants) {
		deps.indexManager.discardMutation(mutation.id);
		if (deps.indexSaveCallback) {
			await deps.indexSaveCallback();
		}
		return {
			status: "superseded",
			canonicalRevision: canonical.revision,
			epoch: canonical.epoch,
			mutationId: mutation.id,
			mutationSeq: mutation.seq,
			reason: "folder-has-no-causal-descendants",
		};
	}

	const { targetHashes, plannedPairs, survivors, conflicts, ambiguous } =
		planFolderMove(
			canonical,
			deps.settings.deviceId,
			oldPath,
			newPath,
			mutation.baseRevision ?? 0,
			mutation.seq,
		);
	logger.info("Folder move causality classified", {
		mutationId: mutation.id,
		mutationSeq: mutation.seq,
		baseRevision: mutation.baseRevision,
		oldPath,
		newPath,
		causalPairs: plannedPairs.length,
		survivors,
		conflicts,
		ambiguous,
	});
	if (conflicts > 0 || ambiguous > 0) {
		return {
			status: "retry",
			canonicalRevision: canonical.revision,
			epoch: canonical.epoch,
			mutationId: mutation.id,
			mutationSeq: mutation.seq,
			conflicts,
			survivors,
			unresolved: conflicts + ambiguous,
			requiresUserAction: conflicts > 0,
			reason:
				conflicts > 0
					? "folder-target-conflict"
					: "folder-move-descendant-without-causal-sequence",
		};
	}

	stageFolderMove(
		deps.indexManager,
		canonical,
		oldPath,
		newPath,
		mutation,
		plannedPairs,
	);
	const intentCommit = await saveFolderIndex(deps);
	if (!intentCommit.confirmed) {
		return {
			status: "retry",
			canonicalRevision: canonical.revision,
			epoch: canonical.epoch,
			mutationId: mutation.id,
			mutationSeq: mutation.seq,
			reason: "folder-move-intent-not-committed",
			retryFailure: intentCommit.retryFailure,
		};
	}
	const { committedPairs, unresolved, retryFailure } =
		await materializeFolderRename(
			deps,
			canonical,
			mutation,
			plannedPairs,
			targetHashes,
		);
	if (unresolved > 0) {
		if (deps.indexSaveCallback) {
			await deps.indexSaveCallback();
		}
		return {
			status: "retry",
			canonicalRevision: deps.indexManager.getRemoteIndex().revision,
			epoch: deps.indexManager.getRemoteIndex().epoch,
			mutationId: mutation.id,
			mutationSeq: mutation.seq,
			conflicts,
			survivors,
			unresolved,
			retryFailure,
			reason: "folder-move-physical-work-unresolved",
		};
	}
	deps.indexManager.completeMove(id);
	let completionFailure: FailureSummary | undefined;
	if (
		!(await syncReconciliation.saveMoveCompletionBestEffort(
			deps.syncReconciliation,
			(failure) => {
				completionFailure = failure;
			},
		))
	) {
		await deps.indexSaveCallback?.();
		return {
			status: "retry",
			canonicalRevision: deps.indexManager.getRemoteIndex().revision,
			epoch: deps.indexManager.getRemoteIndex().epoch,
			mutationId: mutation.id,
			mutationSeq: mutation.seq,
			reason: "folder-move-completion-not-committed",
			retryFailure: completionFailure,
		};
	}
	deps.indexManager.confirmMutation(mutation.id);
	if (deps.indexSaveCallback) {
		await deps.indexSaveCallback();
	}
	await fileOperations.pruneRemoteFolders(
		deps.fileOperations,
		committedPairs.map((pair) => pair.fromPath),
	);
	return {
		status: "completed",
		canonicalRevision: deps.indexManager.getRemoteIndex().revision,
		epoch: deps.indexManager.getRemoteIndex().epoch,
		mutationId: mutation.id,
		mutationSeq: mutation.seq,
		conflicts,
		survivors,
	};
}

/** Recover a committed folder intent using its original mutation identity. */
async function recoverFolderRename(
	deps: Dependencies,
	pendingMove: IndexMove,
	canonicalRevision: number,
	canonicalEpoch: string,
): Promise<FolderMutationOutcome> {
	const recovery = await reconcilePhysicalRecovery.resumePendingFolderMove(
		deps.syncReconciliation,
		pendingMove,
	);
	if (recovery.unresolved > 0) {
		if (deps.indexSaveCallback) {
			await deps.indexSaveCallback();
		}
		return {
			status: "retry",
			canonicalRevision: canonicalRevision,
			epoch: canonicalEpoch,
			mutationId: pendingMove.id,
			mutationSeq: pendingMove.mutationSeq,
			unresolved: recovery.unresolved,
			reason: "folder-move-recovery-unresolved",
		};
	}
	deps.indexManager.completeMove(pendingMove.id);
	let completionFailure: FailureSummary | undefined;
	if (
		!(await syncReconciliation.saveMoveCompletionBestEffort(
			deps.syncReconciliation,
			(failure) => {
				completionFailure = failure;
			},
		))
	) {
		await deps.indexSaveCallback?.();
		return {
			status: "retry",
			canonicalRevision: canonicalRevision,
			epoch: canonicalEpoch,
			mutationId: pendingMove.id,
			mutationSeq: pendingMove.mutationSeq,
			reason: "folder-move-recovery-completion-not-committed",
			retryFailure: completionFailure,
		};
	}
	deps.indexManager.confirmMutation(pendingMove.id);
	if (deps.indexSaveCallback) {
		await deps.indexSaveCallback();
	}
	return {
		status: "completed",
		canonicalRevision: deps.indexManager.getRemoteIndex().revision,
		epoch: deps.indexManager.getRemoteIndex().epoch,
		mutationId: pendingMove.id,
		mutationSeq: pendingMove.mutationSeq,
		reason: "folder-move-recovered",
	};
}

/** Execute only accepted descendant pairs, retaining fresh guarded reads per physical move. */
async function materializeFolderRename(
	deps: Dependencies,
	canonical: SyncIndex,
	mutation: PendingMutation,
	plannedPairs: ReturnType<typeof planFolderMove>["plannedPairs"],
	targetHashes: Map<string, string>,
): Promise<{
	committedPairs: typeof plannedPairs;
	unresolved: number;
	retryFailure?: FailureSummary;
}> {
	const committedPairs = plannedPairs.filter(({ fromPath, toPath }) => {
		const source = deps.indexManager.getRemoteIndex().files[fromPath];
		const target = deps.indexManager.getRemoteIndex().files[toPath];
		return (
			source?.deleted === true &&
			source.mutationSeq === mutation.seq &&
			target?.deleted !== true &&
			target?.mutationSeq === mutation.seq &&
			target.sha256 === targetHashes.get(toPath)
		);
	});
	const moveResults = await runWithConcurrencySettled(
		committedPairs.map(({ fromPath, toPath }) => async () => {
			const source = canonical.files[fromPath];
			const action = deps.indexManager.enqueuePhysicalAction(
				"move-remote",
				fromPath,
				{
					targetPath: toPath,
					parentMutationId: mutation.id,
					canonicalRevision:
						deps.indexManager.getRemoteIndex().revision,
					expectedFingerprint: source?.remoteFingerprint,
					expectedChangedRevision: source?.changedRevision,
					origin: "move",
				},
			);
			await remoteMoves.executeGuardedRemoteMove(
				deps.remoteMoves,
				fromPath,
				toPath,
				action.id,
			);
		}),
		Math.min(Math.max(1, deps.settings.maxConcurrency), 4),
	);
	const unresolved =
		plannedPairs.length -
		committedPairs.length +
		moveResults.filter((result) => result.status === "rejected").length;
	return {
		committedPairs,
		unresolved,
		retryFailure: firstRejectedFailure(moveResults, "folder-move-physical"),
	};
}
