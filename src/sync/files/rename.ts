import { VaultAdapter } from "../../api/vault-adapter";
import { YandexDiskClient } from "../../api/yandex-client";
import type { FailureSummary } from "../../errors";
import type {
	FileMetadata,
	IndexMove,
	PendingMutation,
	PendingPhysicalAction,
	SyncIndex,
	YandexDiskSyncSettings,
} from "../../types";
import { computeSha256 } from "../../utils/hash-utils";
import { logger, shortenDiagnosticValue } from "../../utils/logger";
import { joinPath } from "../../utils/path-utils";
import { setRecordValue } from "../../utils/record-utils";
import {
	getPhysicalResourceFingerprint,
	matchesPhysicalContentHash,
} from "../../utils/resource-fingerprint";
import { sameIndexValue } from "../canonical/transaction-rules";
import {
	IndexManager,
	RemoteIndexConcurrentModificationError,
} from "../canonical/manager";
import {
	canApplyDestructiveFolderMutation,
	isPathInsideFolder,
} from "../canonical/mutation-rules";
import type { IndexSaveCallback, SyncGuardResult } from "../contracts";
import {
	createConfirmedBaseline,
	sameLogicalState,
} from "../local/baseline-rules";
import {
	classifyPostFullRename,
	selectFileRenamePlan,
	wasMutationApplied,
	wasPendingPutAccepted,
	wasRenameSourceCausallyLive,
	type DurableRenameEvent,
	type DurableFolderDeleteEvent,
	type FileRenameOutcome,
	type WatcherCausalContext,
} from "../realtime/rules";
import { stageRealtimeDeletion } from "../realtime/batch";
import * as reconcileAcceptedUploads from "../reconciliation/accepted-uploads";
import * as syncReconciliation from "../reconciliation/commits";
import * as reconciliationContext from "../reconciliation/context";
import * as fileOperations from "./operations";
import * as remoteMoves from "./remote-moves";
import {
	materializeMovePut,
	settleMovePredecessors,
} from "./move-predecessors";
export interface Dependencies {
	assertActive: () => void;
	getWatcherCausalContext: () => WatcherCausalContext;
	vaultAdapter: VaultAdapter;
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
	indexManager: IndexManager;
	epochReplacementPending: boolean;
	indexSaveCallback: IndexSaveCallback | null;
	settings: YandexDiskSyncSettings;
	yandexClient: YandexDiskClient;
	expectWatcherEvent: (
		path: string,
		action: "upload" | "delete" | "rename",
	) => void;
	syncReconciliation: reconciliationContext.Dependencies;
	fileOperations: fileOperations.Dependencies;
	remoteMoves: remoteMoves.Dependencies;
}

/** Stage one causal file move; callers own persistence and canonical commits. */
export function stageFileMove(
	index: IndexManager,
	oldPath: string,
	newPath: string,
	newMetadata: FileMetadata,
	context: WatcherCausalContext,
	canonicalSource: FileMetadata | undefined,
	pendingMove?: PendingMutation,
): { mutation: PendingMutation; physicalMove: PendingPhysicalAction } {
	const oldLocalMeta = index.getLocalIndex().files[oldPath];
	const mutation =
		pendingMove ??
		index.enqueueMutation("move", oldPath, {
			targetPath: newPath,
			resourceKind: "file",
			epoch: context.epoch,
			baseRevision: context.baseRevision,
		});
	index.recordMove(
		mutation.id,
		oldPath,
		newPath,
		"file",
		mutation.baseRevision ?? index.getRemoteIndex().revision,
		mutation.seq,
	);
	const physicalMove = index.enqueuePhysicalAction("move-remote", oldPath, {
		targetPath: newPath,
		canonicalRevision: index.getRemoteIndex().revision + 1,
		expectedFingerprint:
			canonicalSource?.remoteFingerprint ??
			index.getRemoteIndex().files[oldPath]?.remoteFingerprint,
		origin: "move",
	});
	if (oldLocalMeta) {
		index.markLocalFileDeleted(oldPath, undefined, mutation.seq);
	}
	if (canonicalSource && !index.getRemoteIndex().files[oldPath]) {
		index.updateRemoteFile(oldPath, {
			...canonicalSource,
		});
	}
	if (canonicalSource) {
		index.markRemoteFileDeleted(
			oldPath,
			undefined,
			mutation.baseRevision ?? 0,
			mutation.seq,
		);
	}
	index.updateLocalFile(newPath, {
		...newMetadata,
		mutationSeq: mutation.seq,
	});
	index.updateRemoteFile(newPath, {
		...newMetadata,
		mutationSeq: mutation.seq,
	});
	if (mutation.baseRevision !== null) {
		index.getRemoteIndex().files[newPath]!.baseRevision =
			mutation.baseRevision;
	}
	stageRenameMutation(index, mutation, newPath);
	return { mutation, physicalMove };
}

/** Bind both receipt verification and exclusive creation to the selected target. */
async function assertRenameTarget(
	deps: Dependencies,
	path: string,
	epoch: string | null,
	target?: FileMetadata,
): Promise<void> {
	const guard = await deps.getSyncGuardResult(
		false,
		deps.realtimeGuardValidationToken,
	);
	const current = await deps.indexManager.readCanonicalIndex();
	deps.assertActive();
	if (guard.blockReason) {
		throw new Error(guard.blockReason);
	}
	if (
		current.maintenance ||
		current.epoch !== epoch ||
		!sameIndexValue(current.files[path], target)
	) {
		throw new RemoteIndexConcurrentModificationError(
			"Rename target authority changed",
		);
	}
}

/** Resolve a causal rename while retaining unfinished physical moves for recovery. */
export async function renameFileNow(
	deps: Dependencies,
	oldPath: string,
	newPath: string,
	context: WatcherCausalContext = deps.getWatcherCausalContext(),
): Promise<FileRenameOutcome> {
	deps.assertActive();
	const targetSnapshot = await captureRenameTarget(
		deps,
		oldPath,
		newPath,
		context,
	);
	deps.assertActive();
	if (targetSnapshot && "status" in targetSnapshot) {
		return targetSnapshot;
	}
	const { blockReason, validationToken } =
		await deps.getSyncGuardResult(false);
	if (blockReason) {
		logger.warn(`[SyncEngine] Skipping rename ${oldPath}: ${blockReason}`);
		deps.setBlockedState(blockReason);
		return {
			status: "retry",
			canonicalRevision: null,
			epoch: context.epoch,
			reason: blockReason,
			remoteStarted: true,
		};
	}
	deps.realtimeGuardValidationToken = validationToken;
	let retryFailure: FailureSummary | undefined;
	const recordRetryFailure = (failure: FailureSummary) => {
		retryFailure ??= failure;
	};

	if (!deps.vaultAdapter.shouldSync(newPath)) {
		return deleteExcludedRenameSource(deps, oldPath, context);
	}

	try {
		const { content, sha256, mtime } = targetSnapshot!;
		const oldLocalMeta = deps.indexManager.getLocalIndex().files[oldPath];
		const canonical = await deps.indexManager.refreshCanonicalForMutation();
		deps.assertActive();
		const pendingMove = deps.indexManager
			.getPendingMutations()
			.find(
				(mutation) =>
					mutation.type === "move" &&
					mutation.resourceKind === "file" &&
					mutation.path === oldPath &&
					mutation.targetPath === newPath &&
					mutation.epoch === canonical.epoch,
			);
		const canonicalSource = canonical.files[oldPath];
		const canonicalTarget = canonical.files[newPath];
		const existingMove = Object.values(canonical.moves).find(
			(move) =>
				move.pending &&
				move.kind === "file" &&
				move.fromPath === oldPath &&
				move.toPath === newPath,
		);
		const sourceIsSettled =
			!canonicalSource ||
			canonicalSource.deleted ||
			(context.baseRevision !== null &&
				(canonicalSource.changedRevision ?? 0) > context.baseRevision);
		if (
			canonicalTarget &&
			!existingMove &&
			!canonicalTarget.deleted &&
			canonicalTarget.sha256 === sha256 &&
			sourceIsSettled
		) {
			const remotePath = joinPath(deps.settings.remotePath, newPath);
			let physical =
				await deps.yandexClient.getLogicalResource(remotePath);
			const expected = canonicalTarget.remoteFingerprint;
			if (physical && !matchesPhysicalContentHash(expected, physical)) {
				const verified = await fileOperations.readUploadedSnapshot(
					deps.fileOperations,
					newPath,
					sha256,
					() =>
						assertRenameTarget(
							deps,
							newPath,
							canonical.epoch,
							canonicalTarget,
						),
					validationToken,
					physical,
				);
				physical = verified?.resource ?? null;
			}
			if (physical) {
				setRecordValue(
					deps.indexManager.getRemoteIndex().files,
					newPath,
					{
						...canonicalTarget,
					},
				);
				remoteMoves.stampMovedTarget(
					deps.remoteMoves,
					newPath,
					physical,
					{
						content,
						sha256,
					},
				);
				deps.indexManager.removeFromLocalIndex(oldPath);
				if (deps.indexSaveCallback) {
					await deps.indexSaveCallback();
				}
				logger.info("File rename already applied", {
					oldPath,
					newPath,
					plan: "already-applied",
					canonicalRevision: canonical.revision,
				});
				return {
					status: "completed",
					plan: "already-applied",
					canonicalRevision: canonical.revision,
					epoch: canonical.epoch,
					remoteStarted: true,
					requiresFullSync: deps.epochReplacementPending
						? "epoch-replaced"
						: undefined,
				};
			}
		}
		if (existingMove) {
			return await recoverFileRename(
				deps,
				oldPath,
				newPath,
				canonical,
				existingMove,
				{ content, sha256 },
			);
		}
		const pendingPut = [...deps.indexManager.getPendingMutations()]
			.reverse()
			.find(
				(mutation) =>
					mutation.type === "put" && mutation.path === oldPath,
			);
		const pendingPutAccepted = wasPendingPutAccepted(
			pendingPut,
			canonical.appliedMutationSeq,
			canonicalSource,
		);
		const pendingPutApplied =
			pendingPut !== undefined &&
			wasMutationApplied(pendingPut, canonical.appliedMutationSeq);
		if (pendingPutApplied && pendingPut) {
			deps.indexManager.confirmMutationAgainst(
				pendingPut.id,
				canonical.appliedMutationSeq,
			);
			if (deps.indexSaveCallback) {
				await deps.indexSaveCallback();
			}
		}
		const sourceCausallyLive =
			(pendingMove !== undefined &&
				canonicalSource !== undefined &&
				!canonicalSource.deleted &&
				canApplyDestructiveFolderMutation(
					canonicalSource,
					pendingMove.baseRevision ?? 0,
					deps.settings.deviceId,
					pendingMove.seq,
				)) ||
			pendingPutAccepted ||
			wasRenameSourceCausallyLive(
				oldLocalMeta,
				canonicalSource,
				context.baseRevision,
				deps.settings.deviceId,
			);
		const plan = selectFileRenamePlan(
			sourceCausallyLive,
			canonicalSource ?? oldLocalMeta,
			sha256,
		);
		if (
			plan !== "put-target" &&
			pendingPut &&
			pendingPut.sha256 !== undefined &&
			!pendingPutApplied &&
			pendingPut.epoch === canonical.epoch &&
			sourceCausallyLive
		) {
			deps.assertActive();
			const assertRecoverySource = (current: Readonly<SyncIndex>) => {
				deps.assertActive();
				const source = current.files[oldPath];
				if (
					current.epoch !== canonical.epoch ||
					current.maintenance ||
					source?.sha256 !== canonicalSource?.sha256 ||
					source?.deleted ||
					source?.changedRevision !==
						canonicalSource?.changedRevision ||
					source?.lastModifiedBy !==
						canonicalSource?.lastModifiedBy ||
					source?.mutationSeq !== canonicalSource?.mutationSeq
				) {
					throw new Error("Source put recovery authority changed");
				}
			};
			let recoveryPut = pendingPut;
			const remoteSource = joinPath(deps.settings.remotePath, oldPath);
			let uploaded =
				await deps.yandexClient.downloadStableLogicalFile(remoteSource);

			deps.assertActive();
			if (
				uploaded &&
				uploaded?.sha256 !== pendingPut.sha256 &&
				uploaded.sha256 !== canonicalSource?.sha256
			) {
				const committed = await putRenamedUnsyncedFile(
					deps,
					oldPath,
					newPath,
					{ content, sha256 },
					context,
					recordRetryFailure,
				);
				return {
					status: committed ? "completed" : "retry",
					plan: "put-target",
					canonicalRevision: committed
						? deps.indexManager.getRemoteIndex().revision
						: null,
					epoch: context.epoch,
					reason: committed
						? undefined
						: "index-commit-not-confirmed",
					retryFailure,
					remoteStarted: true,
				};
			}
			if (
				uploaded?.sha256 !== pendingPut.sha256 &&
				(!uploaded || uploaded.sha256 === canonicalSource?.sha256) &&
				pendingPut.seq ===
					(canonical.appliedMutationSeq[deps.settings.deviceId] ??
						0) +
						1
			) {
				const expectedSource = uploaded?.resource ?? null;
				const assertAuthority = async () => {
					deps.assertActive();
					const guard = await deps.getSyncGuardResult(
						false,
						validationToken,
					);
					const current =
						await deps.indexManager.readCanonicalIndex();
					deps.assertActive();
					if (guard.blockReason) {
						throw new Error(guard.blockReason);
					}
					assertRecoverySource(current);
				};
				const retained = deps.indexManager.retargetPendingPut(
					oldPath,
					oldPath,
					sha256,
					pendingPut.baselineSha256,
				);
				if (retained?.id !== pendingPut.id) {
					throw new Error("Source put recovery identity changed");
				}
				recoveryPut = retained;
				if (deps.indexSaveCallback) {
					await deps.indexSaveCallback();
				}
				deps.assertActive();
				await materializeMovePut(
					deps.fileOperations,
					retained,
					{ content, sha256 },
					expectedSource,
					assertAuthority,
					false,
				);
				uploaded =
					await deps.yandexClient.downloadStableLogicalFile(
						remoteSource,
					);

				deps.assertActive();
			}
			if (!uploaded || uploaded.sha256 !== recoveryPut.sha256) {
				return {
					status: "retry",
					canonicalRevision: null,
					epoch: context.epoch,
					reason: "source-put-not-materialized",
					remoteStarted: true,
				};
			}
			fileOperations.applyUploadedFileMetadata(
				deps.fileOperations,
				oldPath,
				{
					path: oldPath,
					sha256: uploaded.sha256,
					size: uploaded.content.byteLength,
					mtime: oldLocalMeta?.mtime ?? mtime,
					syncedAt: Date.now(),
					remoteMtime: Number.isFinite(
						new Date(uploaded.resource.modified).getTime(),
					)
						? new Date(uploaded.resource.modified).getTime()
						: undefined,
					remoteFingerprint:
						getPhysicalResourceFingerprint(uploaded.resource) ??
						undefined,
				},
				recoveryPut,
			);
			stageRenameMutation(deps.indexManager, recoveryPut, newPath);
			if (deps.indexSaveCallback) {
				await deps.indexSaveCallback();
			}
			deps.assertActive();
			const proof = await syncReconciliation.saveRemoteIndexBestEffort(
				deps.syncReconciliation,
				assertRecoverySource,
				recordRetryFailure,
			);
			deps.assertActive();
			if (!proof) {
				return {
					status: "retry",
					canonicalRevision: null,
					epoch: context.epoch,
					reason: "source-put-commit-not-confirmed",
					retryFailure,
					remoteStarted: true,
				};
			}
			await reconcileAcceptedUploads.repairMissingAcceptedUploads(
				deps.syncReconciliation,
				[
					{
						path: oldPath,
						snapshot: uploaded,
					},
				],
				proof,
			);
			deps.assertActive();
			deps.indexManager.confirmAppliedMutations();
			if (deps.indexSaveCallback) {
				await deps.indexSaveCallback();
			}
			deps.assertActive();
			const committed = deps.indexManager.getRemoteIndex();
			const acceptedSource = committed.files[oldPath];
			return await renameFileNow(deps, oldPath, newPath, {
				...context,
				baseRevision:
					acceptedSource?.sha256 === uploaded.sha256 &&
					acceptedSource.lastModifiedBy === deps.settings.deviceId &&
					acceptedSource.mutationSeq === pendingPut.seq
						? committed.revision
						: context.baseRevision,
			});
		}
		logger.info("File rename planned", {
			oldPath,
			newPath,
			epoch: shortenDiagnosticValue(context.epoch),
			baseRevision: context.baseRevision,
			sourceChangedRevision: canonicalSource?.changedRevision ?? null,
			pendingPutId: pendingPut?.id ?? null,
			pendingPutApplied,
			pendingPutAccepted,
			sourceCausallyLive,
			snapshotBytes: content.byteLength,
			snapshotMatchesSource: canonicalSource?.sha256 === sha256,
			plan,
		});

		const newMetadata: FileMetadata = {
			path: newPath,
			sha256,
			size: content.byteLength,
			mtime,
			syncedAt: Date.now(),
		};

		if (plan === "put-target") {
			const committed = await putRenamedUnsyncedFile(
				deps,
				oldPath,
				newPath,
				{ content, sha256 },
				context,
				recordRetryFailure,
			);
			if (!committed) {
				return {
					status: "retry",
					plan,
					canonicalRevision: null,
					epoch: context.epoch,
					reason: deps.epochReplacementPending
						? "epoch-replaced"
						: "index-commit-not-confirmed",
					retryFailure,
					remoteStarted: true,
				};
			}
			return {
				status: "completed",
				plan,
				canonicalRevision: deps.indexManager.getRemoteIndex().revision,
				epoch: deps.indexManager.getRemoteIndex().epoch,
				remoteStarted: true,
			};
		}

		return await commitFileRename(deps, {
			oldPath,
			newPath,
			newMetadata,
			context,
			canonicalSource,
			pendingMove,
			plan,
			snapshot: { content, sha256 },
		});
	} catch (e) {
		if (deps.indexSaveCallback) {
			await deps.indexSaveCallback();
		}
		if (e instanceof RemoteIndexConcurrentModificationError) {
			return {
				status: "retry",
				canonicalRevision: null,
				epoch: context.epoch,
				remoteStarted: true,
				requiresFullSync: "reconcile-rename",
				reason: "rename-needs-reconciliation",
			};
		}
		logger.error(`Error renaming file ${oldPath}:`, { error: e });
		throw e;
	}
}

interface RenameTargetSnapshot {
	content: ArrayBuffer;
	sha256: string;
	mtime: number;
}

/** Capture local target bytes before guard or canonical reads. */
async function captureRenameTarget(
	deps: Pick<Dependencies, "vaultAdapter">,
	oldPath: string,
	newPath: string,
	context: WatcherCausalContext,
): Promise<RenameTargetSnapshot | FileRenameOutcome | undefined> {
	let targetSnapshot: RenameTargetSnapshot | undefined;
	if (deps.vaultAdapter.shouldSync(newPath)) {
		if (!(await deps.vaultAdapter.fileExists(newPath))) {
			return {
				status: "retry",
				canonicalRevision: null,
				epoch: context.epoch,
				reason: "target-missing-before-remote",
				remoteStarted: false,
			};
		}
		try {
			const content = await deps.vaultAdapter.readFile(newPath);
			targetSnapshot = {
				content,
				sha256: await computeSha256(content),
				mtime: deps.vaultAdapter.getFileMtime(newPath) || Date.now(),
			};
		} catch (error) {
			logger.warn("File rename target snapshot is not available", {
				oldPath,
				newPath,
				error,
			});
			return {
				status: "retry",
				canonicalRevision: null,
				epoch: context.epoch,
				reason: "target-read-failed-before-remote",
				remoteStarted: false,
			};
		}
	}
	return targetSnapshot;
}

/** Publish an exact source delete when the destination leaves the sync scope. */
async function deleteExcludedRenameSource(
	deps: Dependencies,
	oldPath: string,
	context: WatcherCausalContext,
): Promise<FileRenameOutcome> {
	const index = deps.indexManager;
	const current = () => ({
		plan: "delete-source" as const,
		canonicalRevision: index.getRemoteIndex().revision,
		epoch: index.getRemoteIndex().epoch,
		remoteStarted: true,
	});
	if (!deps.vaultAdapter.shouldSync(oldPath)) {
		return { ...current(), status: "superseded" };
	}
	const canonical = await index.refreshCanonicalForMutation();
	deps.assertActive();
	const reconcile: FileRenameOutcome = {
		...current(),
		status: "retry",
		requiresFullSync: "reconcile-rename",
		reason: "source-needs-reconciliation",
	};
	if (context.epoch !== canonical.epoch) {
		return { ...reconcile, requiresFullSync: "epoch-replaced" };
	}
	if (canonical.maintenance) {
		return reconcile;
	}
	const pending = index.getPendingMutations();
	const previous = pending.find(
		(item) =>
			item.type === "delete-file" &&
			item.path === oldPath &&
			item.epoch === context.epoch &&
			item.id === context.mutationId &&
			item.seq === context.mutationSeq &&
			!wasMutationApplied(item, canonical.appliedMutationSeq),
	);
	const baseline = index.getLocalIndex().files[oldPath];
	const source = canonical.files[oldPath];
	const recreated = await deps.vaultAdapter.fileExists(oldPath);
	deps.assertActive();
	const successor =
		source &&
		!source.deleted &&
		source.lastModifiedBy !== deps.settings.deviceId &&
		context.baseRevision !== null &&
		(source.changedRevision ?? 0) > context.baseRevision;
	if (successor || recreated) {
		// A failed commit may leave our original deletion in the FIFO across restart.
		if (previous) {
			index.replacePendingFileMutationWithNoop(
				previous.id,
				"delete-file",
			);
		}
		if (successor && !recreated && baseline && !baseline.deleted) {
			index.markLocalFileDeleted(oldPath);
		}
		await deps.indexSaveCallback?.();
		return reconcile;
	}
	if (
		pending.length > (previous ? 1 : 0) ||
		!source ||
		source.deleted ||
		(!previous &&
			(!wasRenameSourceCausallyLive(
				baseline,
				source,
				context.baseRevision,
				deps.settings.deviceId,
			) ||
				index
					.getPendingPhysicalActions()
					.some((action) => action.path === oldPath)))
	) {
		return reconcile;
	}
	const mutation =
		previous ??
		index.enqueueMutation("delete-file", oldPath, {
			epoch: context.epoch,
			baseRevision: context.baseRevision,
			baselineSha256: baseline?.sha256,
		});
	context.mutationId = mutation.id;
	context.mutationSeq = mutation.seq;
	stageRealtimeDeletion(index, oldPath, mutation);
	index.stageMutation(mutation);
	await deps.indexSaveCallback?.();
	let retryFailure: FailureSummary | undefined;
	let changed = false;
	const proof = await syncReconciliation.saveRemoteIndexBestEffort(
		deps.syncReconciliation,
		(latest) => {
			if (!sameIndexValue(latest.files[oldPath], source)) {
				changed = true;
				throw new RemoteIndexConcurrentModificationError(
					"Rename source changed before deletion",
				);
			}
		},
		(failure) => {
			retryFailure = failure;
		},
	);
	if (!proof) {
		if (changed) {
			index.replacePendingFileMutationWithNoop(
				mutation.id,
				"delete-file",
			);
			await deps.indexSaveCallback?.();
			return reconcile;
		}
		return {
			...current(),
			status: "retry",
			reason: deps.epochReplacementPending
				? "epoch-replaced"
				: "canonical-commit-not-confirmed",
			retryFailure,
			requiresFullSync: deps.epochReplacementPending
				? "epoch-replaced"
				: undefined,
		};
	}
	index.confirmMutation(mutation.id);
	const cleanup = await fileOperations.deleteRemoteFile(
		deps.fileOperations,
		oldPath,
	);
	await deps.indexSaveCallback?.();
	return cleanup === "deferred"
		? { ...reconcile, ...current(), reason: "physical-cleanup-pending" }
		: { ...current(), status: "completed" };
}

/** Finish an existing canonical move without allocating another FIFO identity. */
async function recoverFileRename(
	deps: Dependencies,
	oldPath: string,
	newPath: string,
	canonical: SyncIndex,
	existingMove: IndexMove,
	{ content, sha256 }: Pick<RenameTargetSnapshot, "content" | "sha256">,
): Promise<FileRenameOutcome> {
	let retryFailure: FailureSummary | undefined;
	const canonicalSource = canonical.files[oldPath];
	setRecordValue(deps.indexManager.getRemoteIndex().moves, existingMove.id, {
		...existingMove,
	});
	for (const path of [oldPath, newPath]) {
		const metadata = canonical.files[path];
		if (metadata) {
			setRecordValue(deps.indexManager.getRemoteIndex().files, path, {
				...metadata,
			});
		}
	}
	const physicalMove = deps.indexManager.enqueuePhysicalAction(
		"move-remote",
		oldPath,
		{
			targetPath: newPath,
			canonicalRevision: canonical.revision,
			expectedFingerprint: canonicalSource?.remoteFingerprint,
			origin: "move",
		},
	);
	await remoteMoves.executeGuardedRemoteMove(
		deps.remoteMoves,
		oldPath,
		newPath,
		physicalMove.id,
		{ content, sha256 },
	);
	await fileOperations.pruneRemoteFolders(deps.fileOperations, [oldPath]);
	deps.indexManager.completeMove(existingMove.id);
	const pendingMoveMutation = deps.indexManager
		.getPendingMutations()
		.find(
			(mutation) =>
				mutation.id === existingMove.id && mutation.type === "move",
		);
	if (pendingMoveMutation) {
		deps.indexManager.stageMutation(pendingMoveMutation);
	}
	if (
		!(await syncReconciliation.saveMoveCompletionBestEffort(
			deps.syncReconciliation,
			(failure) => {
				retryFailure = failure;
			},
		))
	) {
		await deps.indexSaveCallback?.();
		return {
			status: "retry",
			plan: "materialize-target",
			canonicalRevision: deps.indexManager.getRemoteIndex().revision,
			epoch: canonical.epoch,
			reason: "move-completion-not-confirmed",
			remoteStarted: true,
			retryFailure,
		};
	}
	if (pendingMoveMutation) {
		deps.indexManager.confirmMutation(pendingMoveMutation.id);
	}
	if (deps.indexSaveCallback) {
		await deps.indexSaveCallback();
	}
	logger.info("Existing file move recovered", {
		oldPath,
		newPath,
		moveId: existingMove.id,
		plan: "materialize-target",
		canonicalRevision: deps.indexManager.getRemoteIndex().revision,
	});
	return {
		status: "completed",
		plan: "materialize-target",
		canonicalRevision: deps.indexManager.getRemoteIndex().revision,
		epoch: deps.indexManager.getRemoteIndex().epoch,
		remoteStarted: true,
		requiresFullSync: deps.epochReplacementPending
			? "epoch-replaced"
			: undefined,
	};
}

interface FileRenameCommit {
	oldPath: string;
	newPath: string;
	newMetadata: FileMetadata;
	context: WatcherCausalContext;
	canonicalSource: FileMetadata | undefined;
	pendingMove: PendingMutation | undefined;
	plan: ReturnType<typeof selectFileRenamePlan>;
	snapshot: Pick<RenameTargetSnapshot, "content" | "sha256">;
}

/** Persist intent, materialize the accepted target, then confirm physical completion. */
async function commitFileRename(
	deps: Dependencies,
	{
		oldPath,
		newPath,
		newMetadata,
		context,
		canonicalSource,
		pendingMove,
		plan,
		snapshot: { content, sha256 },
	}: FileRenameCommit,
): Promise<FileRenameOutcome> {
	let retryFailure: FailureSummary | undefined;
	if (
		!(await settleMovePredecessors(
			deps.fileOperations,
			oldPath,
			newPath,
			false,
			deps.indexSaveCallback,
		))
	) {
		return {
			status: "retry",
			canonicalRevision: null,
			epoch: context.epoch,
			remoteStarted: true,
			requiresFullSync: "reconcile-rename",
			reason: "move-predecessor-pending",
		};
	}
	const { mutation, physicalMove } = stageFileMove(
		deps.indexManager,
		oldPath,
		newPath,
		newMetadata,
		context,
		canonicalSource,
		pendingMove,
	);
	if (deps.indexSaveCallback) {
		await deps.indexSaveCallback();
	}

	if (
		!(await syncReconciliation.saveRemoteIndexBestEffort(
			deps.syncReconciliation,
			undefined,
			(failure) => {
				retryFailure = failure;
			},
		))
	) {
		return {
			status: "retry",
			plan,
			canonicalRevision: null,
			epoch: context.epoch,
			reason: deps.epochReplacementPending
				? "epoch-replaced"
				: "index-commit-not-confirmed",
			remoteStarted: true,
			retryFailure,
		};
	}
	if (
		deps.indexManager.getRemoteIndex().files[newPath]?.sha256 !==
		newMetadata.sha256
	) {
		throw new Error(`Move target changed concurrently: ${newPath}`);
	}
	if (deps.indexManager.getRemoteIndex().files[newPath]?.deleted) {
		deps.indexManager.enqueuePhysicalAction("delete-local", newPath, {
			origin: "rejected-upload",
		});
		if (deps.indexSaveCallback) {
			await deps.indexSaveCallback();
		}
		const deletion = await fileOperations.deleteLocalFile(
			deps.fileOperations,
			newPath,
		);
		if (deletion !== "completed") {
			if (deps.indexSaveCallback) {
				await deps.indexSaveCallback();
			}
			return {
				status: "retry",
				plan,
				canonicalRevision: deps.indexManager.getRemoteIndex().revision,
				epoch: deps.indexManager.getRemoteIndex().epoch,
				reason: "rejected-rename-cleanup-unresolved",
				remoteStarted: true,
			};
		}
		deps.indexManager.markLocalFileDeleted(newPath);
		deps.indexManager.completePhysicalAction(physicalMove.id);
		deps.indexManager.completeMove(mutation.id);
		deps.indexManager.stageMutation(mutation);
		if (
			await syncReconciliation.saveRemoteIndexBestEffort(
				deps.syncReconciliation,
			)
		) {
			deps.indexManager.confirmMutation(mutation.id);
		}
		if (deps.indexSaveCallback) {
			await deps.indexSaveCallback();
		}
		return {
			status: "superseded",
			plan,
			canonicalRevision: deps.indexManager.getRemoteIndex().revision,
			epoch: deps.indexManager.getRemoteIndex().epoch,
			reason: "target-deleted-concurrently",
			remoteStarted: true,
		};
	}

	await remoteMoves.executeGuardedRemoteMove(
		deps.remoteMoves,
		oldPath,
		newPath,
		physicalMove.id,
		{ content, sha256 },
	);

	await fileOperations.pruneRemoteFolders(deps.fileOperations, [oldPath]);

	deps.indexManager.completeMove(mutation.id);
	deps.indexManager.stageMutation(mutation);
	if (
		!(await syncReconciliation.saveMoveCompletionBestEffort(
			deps.syncReconciliation,
			(failure) => {
				retryFailure = failure;
			},
		))
	) {
		await deps.indexSaveCallback?.();
		return {
			status: "retry",
			plan,
			canonicalRevision: deps.indexManager.getRemoteIndex().revision,
			epoch: context.epoch,
			reason: "move-completion-not-confirmed",
			remoteStarted: true,
			retryFailure,
		};
	}
	deps.indexManager.confirmAppliedMutations();
	const confirmedTarget = deps.indexManager.getRemoteIndex().files[newPath];
	const targetBaseline = deps.indexManager.getLocalIndex().files[newPath];
	if (
		confirmedTarget &&
		!confirmedTarget.deleted &&
		targetBaseline?.sha256 === confirmedTarget.sha256
	) {
		deps.indexManager.updateLocalFile(
			newPath,
			createConfirmedBaseline(
				targetBaseline,
				confirmedTarget,
				confirmedTarget,
			),
		);
	}
	if (deps.indexSaveCallback) {
		await deps.indexSaveCallback();
	}
	logger.info("File rename completed", {
		oldPath,
		newPath,
		plan,
		canonicalRevision: deps.indexManager.getRemoteIndex().revision,
	});
	return {
		status: "completed",
		plan,
		canonicalRevision: deps.indexManager.getRemoteIndex().revision,
		epoch: deps.indexManager.getRemoteIndex().epoch,
		remoteStarted: true,
	};
}

/** Stage this snapshot and consecutive target puts superseded by the same rename retry. */
function stageRenameMutation(
	index: IndexManager,
	mutation: PendingMutation,
	targetPath: string,
): void {
	index.stageMutation(mutation);
	let sequence = mutation.seq;
	for (const pending of index
		.getPendingMutations()
		.sort((a, b) => a.seq - b.seq)) {
		if (pending.seq <= sequence) {
			continue;
		}
		if (
			pending.seq !== sequence + 1 ||
			pending.epoch !== mutation.epoch ||
			(pending.type !== "put" && pending.type !== "noop") ||
			pending.path !== targetPath
		) {
			break;
		}
		const noop =
			pending.type === "noop"
				? pending
				: index.replacePendingFileMutationWithNoop(pending.id);
		if (!noop) {
			break;
		}
		index.stageMutation(noop);
		sequence = pending.seq;
	}
}

/** Retarget an uncommitted source put and materialize only the new path. */
export async function putRenamedUnsyncedFile(
	deps: Dependencies,
	oldPath: string,
	newPath: string,
	snapshot: { content: ArrayBuffer; sha256: string },
	context: WatcherCausalContext,
	onRetryableFailure?: (failure: FailureSummary) => void,
): Promise<boolean> {
	const target = deps.indexManager.getRemoteIndex().files[newPath];
	const remotePath = joinPath(deps.settings.remotePath, newPath);
	const observed = await deps.yandexClient.getLogicalResource(remotePath);
	const assertAuthority = () =>
		assertRenameTarget(deps, newPath, context.epoch, target);
	if (target && !target.deleted && target.sha256 !== snapshot.sha256) {
		throw new RemoteIndexConcurrentModificationError(
			"Rename target is occupied",
		);
	}
	const verified =
		observed &&
		(await fileOperations.readUploadedSnapshot(
			deps.fileOperations,
			newPath,
			snapshot.sha256,
			assertAuthority,
			deps.realtimeGuardValidationToken,
			observed,
		));
	const physical = verified?.resource;
	const fingerprint = physical?.sha256 ?? physical?.md5;
	if (observed && !fingerprint) {
		throw new RemoteIndexConcurrentModificationError(
			"Rename target is occupied",
		);
	}
	const oldPendingPut = [...deps.indexManager.getPendingMutations()]
		.reverse()
		.find(
			(mutation) => mutation.type === "put" && mutation.path === oldPath,
		);
	const cleanupAction = oldPendingPut?.sha256
		? await prepareRetargetedUploadCleanup(
				deps,
				oldPath,
				newPath,
				oldPendingPut.sha256,
				snapshot.sha256,
			)
		: undefined;
	const mutation =
		deps.indexManager.retargetPendingPut(
			oldPath,
			newPath,
			snapshot.sha256,
		) ??
		deps.indexManager
			.getPendingMutations()
			.find(
				(pending) =>
					pending.type === "put" &&
					pending.path === newPath &&
					pending.epoch === context.epoch,
			) ??
		deps.indexManager.enqueueMutation("put", newPath, {
			sha256: snapshot.sha256,
			baselineSha256:
				deps.indexManager.getLocalIndex().files[newPath]?.sha256,
			epoch: context.epoch,
			baseRevision: context.baseRevision,
		});
	deps.indexManager.removeFromLocalIndex(oldPath);
	if (deps.indexSaveCallback) {
		await deps.indexSaveCallback();
	}
	if (physical) {
		await assertAuthority();
		const actual = await deps.yandexClient.getLogicalResource(remotePath);
		if (!matchesPhysicalContentHash(fingerprint, actual)) {
			throw new RemoteIndexConcurrentModificationError(
				"Rename target changed",
			);
		}
		fileOperations.applyUploadedFileMetadata(
			deps.fileOperations,
			newPath,
			{
				path: newPath,
				sha256: snapshot.sha256,
				size: snapshot.content.byteLength,
				mtime: deps.vaultAdapter.getFileMtime(newPath) || Date.now(),
				syncedAt: Date.now(),
				remoteFingerprint: fingerprint,
				remoteMtime: Date.parse(physical.modified),
			},
			mutation,
		);
	} else {
		const metadata = await materializeMovePut(
			deps.fileOperations,
			mutation,
			snapshot,
			null,
			assertAuthority,
			true,
		);
		fileOperations.applyUploadedFileMetadata(
			deps.fileOperations,
			newPath,
			metadata,
			mutation,
		);
	}
	stageRenameMutation(deps.indexManager, mutation, newPath);
	const commitProof = await syncReconciliation.saveRemoteIndexBestEffort(
		deps.syncReconciliation,
		undefined,
		onRetryableFailure,
	);
	if (!commitProof) {
		return false;
	}
	await reconcileAcceptedUploads.repairMissingAcceptedUploads(
		deps.syncReconciliation,
		[newPath],
		commitProof,
	);
	const local = deps.indexManager.getLocalIndex().files[newPath];
	const canonical = deps.indexManager.getRemoteIndex().files[newPath];
	if (
		local &&
		canonical &&
		!canonical.deleted &&
		local.sha256 === canonical.sha256
	) {
		deps.indexManager.updateLocalFile(
			newPath,
			createConfirmedBaseline(local, canonical, canonical),
		);
	}
	deps.indexManager.confirmAppliedMutations();
	if (deps.indexSaveCallback) {
		await deps.indexSaveCallback();
	}
	if (cleanupAction) {
		let cleanupComplete = true;
		try {
			const cleanup = await fileOperations.deleteRemoteFile(
				deps.fileOperations,
				oldPath,
			);
			cleanupComplete = cleanup !== "deferred";
		} catch (error) {
			cleanupComplete = false;
			logger.warn("Retargeted source upload cleanup remains pending", {
				actionId: cleanupAction.id,
				oldPath,
				newPath,
				error,
			});
		}
		if (deps.indexSaveCallback) {
			await deps.indexSaveCallback();
		}
		if (!cleanupComplete) {
			return false;
		}
	}
	logger.info("Unsynced file rename committed as target put", {
		oldPath,
		newPath,
		mutationId: mutation.id,
		mutationSeq: mutation.seq,
		baseRevision: mutation.baseRevision,
	});
	return true;
}

/** Guard cleanup of a source object uploaded before its put was retargeted. */
export async function prepareRetargetedUploadCleanup(
	deps: Dependencies,
	oldPath: string,
	newPath: string,
	expectedOldSha256: string,
	targetSha256: string,
): Promise<PendingPhysicalAction | undefined> {
	const remotePath = joinPath(deps.settings.remotePath, oldPath);
	const resource = await deps.yandexClient.getLogicalResource(remotePath);
	if (!resource) {
		return undefined;
	}
	try {
		const content = await deps.yandexClient.downloadFile(remotePath);
		if ((await computeSha256(content)) !== expectedOldSha256) {
			logger.warn(
				"Retargeted source upload differs from the pending put",
				{
					oldPath,
					newPath,
					expectedSha256: shortenDiagnosticValue(expectedOldSha256),
				},
			);
			return undefined;
		}
	} catch (error) {
		logger.warn("Could not verify retargeted source upload", {
			oldPath,
			newPath,
			error,
		});
		return undefined;
	}
	const fingerprint = getPhysicalResourceFingerprint(resource);
	if (!fingerprint) {
		return undefined;
	}
	return deps.indexManager.enqueuePhysicalAction("delete-remote", oldPath, {
		targetPath: newPath,
		canonicalRevision: deps.indexManager.getRemoteIndex().revision + 1,
		expectedFingerprint: fingerprint,
		baselineSha256: targetSha256,
		origin: "rejected-upload",
	});
}

/** Check deferred renames and folder deletes against the reconciled state without performing remote operations. */
export async function classifyPostFullRenameOutcome(
	deps: Dependencies,
	event: DurableRenameEvent | DurableFolderDeleteEvent,
): Promise<FileRenameOutcome> {
	const canonical = deps.indexManager.getRemoteIndex();
	const local = deps.indexManager.getLocalIndex();
	const related = (path: string) =>
		event.action === "delete-folder" || event.kind === "folder"
			? (isPathInsideFolder(path, event.path) ||
					(event.action === "rename" &&
						isPathInsideFolder(path, event.targetPath))) &&
				deps.vaultAdapter.shouldSync(path)
			: path === event.path || path === event.targetPath;
	const hasPendingWork =
		deps.indexManager
			.getPendingMutations()
			.some(
				(mutation) =>
					related(mutation.path) ||
					(mutation.targetPath !== undefined &&
						related(mutation.targetPath)),
			) ||
		deps.indexManager
			.getPendingPhysicalActions()
			.some(
				(action) =>
					related(action.path) ||
					(action.targetPath !== undefined &&
						related(action.targetPath)),
			) ||
		Object.values(canonical.moves).some(
			(move) =>
				move.pending &&
				(related(move.fromPath) || related(move.toPath)),
		);
	if (event.action === "delete-folder" || event.kind === "folder") {
		const unresolved = (path: string) =>
			!sameLogicalState(local.files[path], canonical.files[path]) &&
			related(path);
		const pending =
			(event.action === "delete-folder" &&
				event.mutationSeq !== undefined &&
				(event.epoch !== canonical.epoch ||
					(canonical.appliedMutationSeq[deps.settings.deviceId] ??
						0) < event.mutationSeq)) ||
			hasPendingWork ||
			Object.keys(canonical.files).some(unresolved) ||
			Object.keys(local.files).some(unresolved);
		return {
			status: pending ? "retry" : "completed",
			reason: pending
				? "folder-children-unresolved"
				: "folder-reconciled-by-full",
			canonicalRevision: canonical.revision,
			epoch: canonical.epoch,
			remoteStarted: false,
		};
	}
	if (
		!deps.vaultAdapter.shouldSync(event.targetPath) &&
		!hasPendingWork &&
		sameLogicalState(local.files[event.path], canonical.files[event.path])
	) {
		return {
			status: "completed",
			plan: "already-applied",
			canonicalRevision: canonical.revision,
			epoch: canonical.epoch,
			remoteStarted: false,
		};
	}
	return classifyPostFullRename(event, {
		canonicalEpoch: canonical.epoch,
		canonicalRevision: canonical.revision,
		canonicalSource: canonical.files[event.path],
		canonicalTarget: canonical.files[event.targetPath],
		localTarget: local.files[event.targetPath],
		targetExists:
			deps.vaultAdapter.shouldSync(event.targetPath) &&
			(await deps.vaultAdapter.fileExists(event.targetPath)),
		hasPendingWork,
	});
}
