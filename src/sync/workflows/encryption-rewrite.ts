import { isUploadPending } from "../../errors";
import { EncryptionReplacementRevokedError } from "../../crypto/replacement";
import { findErrorCause } from "../../utils/error-utils";
import { VaultAdapter } from "../../api/vault-adapter";
import { YandexApiError, YandexDiskClient } from "../../api/yandex-client";
import { t } from "../../i18n";
import type {
	FileMetadata,
	SyncPhase,
	SyncProgress,
	SyncResult,
	YandexDiskSyncSettings,
} from "../../types";
import { computeSha256 } from "../../utils/hash-utils";
import { logger } from "../../utils/logger";
import { isVaultTrashPath, joinPath } from "../../utils/path-utils";
import { setRecordValue } from "../../utils/record-utils";
import { runWithConcurrencySettled } from "../../utils/semaphore";
import { IndexManager } from "../canonical/manager";
import type { PhysicalRewriteUploadProof, SyncRunOptions } from "../contracts";
import { createSyncError } from "../errors";
import * as fileOperations from "../files/operations";
import * as syncReconciliation from "../reconciliation/commits";
import * as reconciliationContext from "../reconciliation/context";
export interface Dependencies {
	yandexClient: YandexDiskClient;
	setSyncPhase: (
		phase: SyncPhase,
		currentOperation?: string,
		progress?: SyncProgress,
	) => void;
	indexManager: IndexManager;
	vaultAdapter: VaultAdapter;
	settings: YandexDiskSyncSettings;
	reportProgress: (processedOps: number, totalOps: number) => void;
	fileOperations: fileOperations.Dependencies;
	syncReconciliation: reconciliationContext.Dependencies;
}

/** Treat every upload response as untrusted until exact read-back succeeds. */
export async function uploadPhysicalRewriteTarget(
	deps: Dependencies,
	remotePath: string,
	content: ArrayBuffer,
	verify: () => Promise<PhysicalRewriteUploadProof>,
	abandonTarget?: () => Promise<void>,
): Promise<PhysicalRewriteUploadProof> {
	try {
		await deps.yandexClient.uploadFileExclusive(remotePath, content, true);
	} catch (error) {
		if (isUploadPending(error)) {
			throw error;
		}
		if (
			findErrorCause(
				error,
				(candidate) =>
					candidate instanceof EncryptionReplacementRevokedError,
			)
		) {
			throw error;
		}
		// A conflict can follow an earlier lost response. Even identical bytes
		// cannot establish who created this path or authorize rollback deletion.
		if (
			findErrorCause(
				error,
				(cause) =>
					cause instanceof YandexApiError && cause.status === 409,
			)
		) {
			await abandonTarget?.();
			throw error;
		}
		logger.warn("Encryption target upload response was not conclusive", {
			status: error instanceof YandexApiError ? error.status : undefined,
			error,
		});
	}
	return await verify();
}

/** Re-encode live canonical files with exclusive uploads and exact target proofs. */
export async function rewriteRemoteFiles(
	deps: Dependencies,
	options: SyncRunOptions,
	result: SyncResult,
): Promise<void> {
	deps.setSyncPhase("scanning-local");
	const localFiles = await deps.indexManager.buildLocalIndex();
	const canonical = deps.indexManager.getRemoteIndex();
	const liveCanonical = Object.entries(canonical.files).filter(
		([path, metadata]) => !metadata.deleted && !isVaultTrashPath(path),
	);
	for (const [path, metadata] of liveCanonical) {
		const local = localFiles.get(path);
		if (
			(!local || local.sha256 !== metadata.sha256) &&
			!options.authoritativeEncryption
		) {
			throw new Error(
				`Encryption preflight baseline is incomplete for ${path}`,
			);
		}
	}

	await fileOperations.ensureFoldersExist(
		deps.fileOperations,
		liveCanonical.map(([path]) => ({
			action: "upload",
			path,
			reason: "Encryption transition",
		})),
		Math.max(1, Math.min(deps.settings.maxConcurrency || 1, 4)),
	);

	const tasks = liveCanonical.map(([path, logicalMetadata]) => async () => {
		let content: ArrayBuffer;
		try {
			content = await deps.vaultAdapter.readFile(path);
		} catch (error) {
			if (
				!options.authoritativeEncryption ||
				(await deps.vaultAdapter.fileExists(path))
			) {
				throw error;
			}
			delete canonical.files[path];
			await options.capturePhysicalRewriteReference?.(path);
			return false;
		}
		const sha256 = await computeSha256(content);
		if (sha256 !== logicalMetadata.sha256) {
			if (!options.authoritativeEncryption) {
				throw new Error(
					`File changed during encryption transition: ${path}`,
				);
			}
			await options.capturePhysicalRewriteReference?.(path, {
				...logicalMetadata,
				sha256,
				size: content.byteLength,
			});
		}
		const stamp = await uploadPhysicalRewriteTarget(
			deps,
			joinPath(deps.settings.remotePath, path),
			content,
			async () =>
				await options.verifyPhysicalRewriteUpload!(path, sha256),
			async () => await options.capturePhysicalRewriteReference?.(path),
		);
		const rewritten: FileMetadata = {
			...logicalMetadata,
			size: content.byteLength,
			sha256,
			remoteMtime: stamp.remoteMtime,
			remoteFingerprint: stamp.remoteFingerprint,
		};
		setRecordValue(canonical.files, path, rewritten);
		// A replacement adopts the complete baseline only after verified cleanup.
		// Marking a local edit as synced here could lose it after rollback.
		if (!options.authoritativeEncryption) {
			deps.indexManager.updateLocalFile(path, { ...rewritten });
		}
		return true;
	});
	deps.setSyncPhase("applying", t("status.op.reencoding_files"));
	const settled = await runWithConcurrencySettled(
		tasks,
		Math.max(1, deps.settings.maxConcurrency || 5),
		(completed, total) => deps.reportProgress(completed, total),
	);
	for (let index = 0; index < settled.length; index++) {
		const outcome = settled[index];
		if (outcome?.status === "fulfilled") {
			result.uploaded += outcome.value ? 1 : 0;
			continue;
		}
		const path = liveCanonical[index]?.[0] ?? "";
		result.errors.push(
			createSyncError(
				outcome?.reason,
				path,
				"upload",
				"encryption-rewrite",
			),
		);
	}
	if (result.errors.length > 0) {
		return;
	}
	deps.setSyncPhase("saving-index");
	try {
		await options?.beforeIndexCommit?.();
		deps.indexManager.updateSyncTime();
		deps.indexManager.beginPhysicalRewriteCommit();
		await syncReconciliation.saveRemoteIndexOrAbort(
			deps.syncReconciliation,
			result,
			false,
		);
	} finally {
		deps.indexManager.cancelPhysicalRewriteCommit();
	}
}
