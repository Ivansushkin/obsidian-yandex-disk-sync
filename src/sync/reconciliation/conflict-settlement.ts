import { isUploadPending } from "../../errors";
import { t } from "../../i18n";
import { LocalFileChangedError } from "../../api/vault-adapter";
import { type StableLogicalFileSnapshot } from "../../api/yandex-client";
import type {
	FileMetadata,
	PendingMutation,
	SyncIndex,
	SyncOperation,
} from "../../types";
import { computeSha256 } from "../../utils/hash-utils";
import { logger } from "../../utils/logger";
import { conflictCandidates } from "./conflicts";
import { joinPath } from "../../utils/path-utils";
import {
	getPhysicalResourceFingerprint,
	matchesListedFile,
} from "../../utils/resource-fingerprint";
import * as fileOperations from "../files/operations";
import { saveRemoteIndexBestEffort } from "./commits";
import type { Dependencies as ReconciliationDependencies } from "./context";
export type Dependencies = Pick<
	ReconciliationDependencies,
	| "conflictResolver"
	| "epochReplacementPending"
	| "expectWatcherEvent"
	| "fileOperations"
	| "getSyncGuardResult"
	| "indexManager"
	| "indexSaveCallback"
	| "realtimeGuardValidationToken"
	| "setBlockedState"
	| "settings"
	| "vaultAdapter"
	| "yandexClient"
>;

/** Verify one plaintext version while canonical authority and codec remain stable. */
export async function readVerifiedRemoteVersion(
	deps: Dependencies,
	path: string,
	selection?: Pick<SyncOperation, "remoteMeta" | "expectedDownloadSha256">,
): Promise<{
	canonical: SyncIndex;
	snapshot: StableLogicalFileSnapshot;
	sha256: string;
}> {
	const guard = await deps.getSyncGuardResult(false);
	if (guard.blockReason) {
		throw new Error(guard.blockReason);
	}
	const before = await deps.indexManager.readCanonicalIndex();
	const snapshot = await deps.yandexClient.downloadStableLogicalFile(
		joinPath(deps.settings.remotePath, path),
	);
	if (!snapshot) {
		throw new Error("Remote conflict version is not physically available");
	}
	const canonical = await deps.indexManager.readCanonicalIndex();
	const expected = before.files[path];
	const current = canonical.files[path];
	if (
		before.epoch !== canonical.epoch ||
		expected?.sha256 !== current?.sha256 ||
		expected?.changedRevision !== current?.changedRevision ||
		expected?.deleted !== current?.deleted
	) {
		throw new Error("Canonical changed during content verification");
	}
	const sha256 = snapshot.sha256;
	if (
		selection &&
		(!selection.remoteMeta ||
			!matchesListedFile(selection.remoteMeta, snapshot.resource))
	) {
		throw new Error(
			"Remote conflict file changed after full sync selected it",
		);
	}
	const publishedSha = selection?.expectedDownloadSha256;
	if (publishedSha !== undefined) {
		if (
			!current ||
			current.deleted ||
			current.sha256 !== publishedSha ||
			sha256 !== publishedSha
		) {
			throw new Error(
				"Conflict winner does not match the selected canonical content",
			);
		}
	} else if (
		!snapshot.verifiedRawHashAlgorithm &&
		(selection || !current || current.deleted || current.sha256 !== sha256)
	) {
		throw new Error("Remote conflict version has no verified content hash");
	}
	const unchanged = await deps.getSyncGuardResult(
		false,
		guard.validationToken,
	);
	if (unchanged.blockReason) {
		throw new Error(unchanged.blockReason);
	}
	return {
		canonical,
		snapshot,
		sha256,
	};
}

/** Require accepted logical and physical copy bytes before replacing another version. */
export async function assertRetainedConflictCopy(
	deps: Dependencies,
	path: string,
	sha256: string,
	epoch: string,
): Promise<void> {
	const retained = await readVerifiedRemoteVersion(deps, path);
	const canonical = retained.canonical.files[path];
	if (
		retained.canonical.epoch !== epoch ||
		!canonical ||
		canonical.deleted ||
		canonical.sha256 !== sha256 ||
		retained.sha256 !== sha256
	) {
		throw new Error(
			"Conflict copy was not retained by canonical and physical storage",
		);
	}
}

/** Publish the displaced contents once, regardless of which side supplied them. */
export async function retainConflictVersion(
	deps: Dependencies,
	path: string,
	content: ArrayBuffer,
	sha256: string,
	epoch: string,
): Promise<string> {
	const snapshot = { content, sha256 };
	const copy = await preserveLocalConflictCopy(deps, path, snapshot);
	const mutation = await uploadCausalConflictCopy(deps, copy, snapshot);
	if (mutation) {
		if (!(await saveRemoteIndexBestEffort(deps))) {
			throw new Error("Conflict copy could not be committed");
		}
		deps.indexManager.confirmMutation(mutation.id);
	}
	await assertRetainedConflictCopy(deps, copy, sha256, epoch);
	return copy;
}

/** Handle conflict */
export async function handleConflict(
	deps: Dependencies,
	op: SyncOperation,
): Promise<void> {
	logger.warn(`Handling conflict: ${op.path}`);

	if (!op.localMeta || !op.remoteMeta) {
		throw new Error("Full sync could not identify both conflict versions");
	}
	const localContent = await deps.vaultAdapter.readFile(op.path);
	const localSha256 = await computeSha256(localContent);
	if (localSha256 !== op.localMeta.sha256) {
		throw new Error("Local file changed after conflict classification");
	}
	logger.debug("Conflict stage", { stage: "read-remote-version" });
	const remote = await readVerifiedRemoteVersion(deps, op.path, op);
	const checkFolder = fileOperations.folderSurvivorGuard(
		deps.indexManager,
		op.path,
		op.folderSurvivor,
	);
	await checkFolder?.(remote.canonical);
	if (!checkFolder && remote.canonical.files[op.path]?.deleted) {
		throw new Error("Canonical deletion superseded the conflict");
	}
	if (remote.sha256 === localSha256) {
		logger.debug("Conflict stage", { stage: "apply-winner" });
		await fileOperations.applyDownloadedContent(
			deps.fileOperations,
			op.path,
			remote.snapshot,
			{ expectedSha256: localSha256 },
			localSha256,
			checkFolder,
		);
		return;
	}
	const conflictPath = await retainConflictVersion(
		deps,
		op.path,
		localContent,
		localSha256,
		remote.canonical.epoch,
	);
	logger.debug("Conflict stage", { stage: "reread-winner" });
	const winner = await readVerifiedRemoteVersion(deps, op.path, op);
	await checkFolder?.(winner.canonical);
	if (
		winner.canonical.epoch !== remote.canonical.epoch ||
		(!checkFolder && winner.canonical.files[op.path]?.deleted) ||
		winner.sha256 !== remote.sha256
	) {
		throw new Error("Winner changed after preserving conflict copy");
	}
	logger.debug("Conflict stage", { stage: "apply-winner" });
	await fileOperations.applyDownloadedContent(
		deps.fileOperations,
		op.path,
		winner.snapshot,
		{ expectedSha256: remote.sha256, retainedConflictPath: conflictPath },
		localSha256,
		checkFolder,
	);
	logger.info(`Conflict resolved, copy retained: ${conflictPath}`);
}

/** Preserve a local version without overwriting a conflict copy edited since its canonical commit. */
export async function preserveLocalConflictCopy(
	deps: Dependencies,
	path: string,
	{ content, sha256 }: { content: ArrayBuffer; sha256: string },
): Promise<string> {
	const canonical = await deps.indexManager.readCanonicalIndex();
	let allowed = false;
	for (const candidate of await conflictCandidates(path, sha256)) {
		if (!deps.vaultAdapter.shouldSync(candidate)) {
			continue;
		}
		allowed = true;
		const existing = canonical.files[candidate];
		if (
			(existing && (existing.deleted || existing.sha256 !== sha256)) ||
			(await deps.vaultAdapter.folderExists(candidate))
		) {
			continue;
		}
		const physical = await deps.yandexClient.getLogicalResource(
			joinPath(deps.settings.remotePath, candidate),
		);
		if (physical?.type === "dir") {
			continue;
		}
		if (physical) {
			const verified = await deps.yandexClient.downloadStableLogicalFile(
				joinPath(deps.settings.remotePath, candidate),
				physical,
			);
			if (!verified) {
				throw new Error(
					"Conflict candidate changed while being reserved",
				);
			}
			if (verified.sha256 !== sha256) {
				continue;
			}
		}
		const matchesLocal = async () =>
			(await computeSha256(
				await deps.vaultAdapter.readFile(candidate),
			)) === sha256;
		if (await deps.vaultAdapter.fileExists(candidate)) {
			if (await matchesLocal()) {
				return candidate;
			}
			continue;
		}
		try {
			await deps.vaultAdapter.writeFile(candidate, content, {
				incomingSha256: sha256,
				expectedSha256: null,
				validateBeforeWrite: () =>
					deps.indexManager.assertRemoteScope(),
				beforeWrite: () => deps.expectWatcherEvent(candidate, "upload"),
			});
			return candidate;
		} catch (error) {
			if (!(error instanceof LocalFileChangedError)) {
				throw error;
			}
			if (
				(await deps.vaultAdapter.fileExists(candidate)) &&
				(await matchesLocal())
			) {
				return candidate;
			}
		}
	}
	if (!allowed) {
		throw new Error(t("notice.conflict_filtered"));
	}
	throw new Error("Could not reserve a free conflict path");
}

/** Confirm one retained version without replacing a competing physical copy. */
export async function uploadCausalConflictCopy(
	deps: Dependencies,
	path: string,
	{ content, sha256 }: { content: ArrayBuffer; sha256: string },
): Promise<PendingMutation | null> {
	const canonical = await deps.indexManager.readCanonicalIndex();
	const retained = canonical.files[path];
	if (retained?.deleted || (retained && retained.sha256 !== sha256)) {
		throw new Error(
			"Conflict path is reserved by another canonical version",
		);
	}
	const remotePath = joinPath(deps.settings.remotePath, path);
	let physical =
		await deps.yandexClient.downloadStableLogicalFile(remotePath);
	if (!physical) {
		try {
			await deps.yandexClient.uploadFileExclusive(remotePath, content);
		} catch (error) {
			if (isUploadPending(error)) {
				throw error;
			}
			physical =
				await deps.yandexClient.downloadStableLogicalFile(remotePath);
			if (!physical) {
				throw error;
			}
		}
		physical ??=
			await deps.yandexClient.downloadStableLogicalFile(remotePath);
	}
	if (!physical || physical.sha256 !== sha256) {
		throw new Error("Conflict copy changed before confirmation");
	}
	const existing = deps.indexManager.findPendingMatchingPut(
		path,
		sha256,
		"first",
	);
	if (retained && !existing) {
		deps.indexManager.updateLocalFile(path, retained);
		return null;
	}
	const mutation =
		existing ?? deps.indexManager.enqueueMutation("put", path, { sha256 });
	const metadata: FileMetadata = {
		path,
		sha256,
		size: content.byteLength,
		mtime: deps.vaultAdapter.getFileMtime(path) || Date.now(),
		syncedAt: Date.now(),
		remoteFingerprint:
			getPhysicalResourceFingerprint(physical.resource) ?? undefined,
		remoteMtime: new Date(physical.resource.modified).getTime(),
		mutationSeq: mutation.seq,
	};
	deps.indexManager.updateLocalFile(path, metadata);
	deps.indexManager.updateRemoteFile(path, {
		...metadata,
		baseRevision: mutation.baseRevision ?? canonical.revision,
	});
	deps.indexManager.stageMutation(mutation);
	if (deps.indexSaveCallback) {
		await deps.indexSaveCallback();
	}
	return mutation;
}
