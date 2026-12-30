import type { Dependencies } from "./full";
import type { PendingUpload, SyncResult } from "../../types";
import { OperationFailure, UploadPendingError } from "../../errors";
import { t } from "../../i18n";
import {
	getAncestorDirectories,
	getPortablePathKey,
	joinPath,
	PathAncestryIndex,
} from "../../utils/path-utils";
import { matchesPhysicalResourceFingerprint } from "../../utils/resource-fingerprint";
import { stableSerialize } from "../canonical/transaction-rules";
import { createConfirmedBaseline } from "../local/baseline-rules";
import type {
	RemoteAuthorityObservation,
	CanonicalReadSession,
} from "../canonical/manager";

/** Block portable aliases, ancestors and descendants of every protected path. */
function overlaps(paths: string[]) {
	const exact = new Set(paths.map(getPortablePathKey));
	const tree = new PathAncestryIndex(exact);
	return (path: string) => {
		const key = getPortablePathKey(path);
		return (
			!!tree.get(key) ||
			[...getAncestorDirectories([key])].some((parent) =>
				exact.has(parent),
			)
		);
	};
}

/** Read a stable canonical without lock repair and create only previously unseen files. */
export async function receiveIndependentFiles(
	deps: Dependencies,
	pending: readonly PendingUpload[],
	watcherPaths: () => string[],
	current: (phase?: "verified") => void,
	result: Pick<SyncResult, "downloaded">,
	session: CanonicalReadSession,
): Promise<void> {
	const {
		indexManager: index,
		yandexClient: client,
		settings,
		indexSaveCallback: persist,
	} = deps;
	const { vaultAdapter: adapter, expectWatcherEvent } = deps.fileOperations;
	if (!persist || !pending.length) {
		throw new UploadPendingError();
	}
	const history = index.getLocalIndex();
	const version = client.getReadConfigurationVersion(),
		remotePath = settings.remotePath;
	const assertActive = (phase?: "verified") => {
		current(phase);
		if (
			client.getReadConfigurationVersion() !== version ||
			settings.remotePath !== remotePath ||
			deps.indexSaveCallback !== persist ||
			index.getLocalIndex() !== history
		) {
			throw new UploadPendingError();
		}
	};
	assertActive();
	const { manifest, validationToken } =
		await index.downloadEncryptionManifestForGuard();
	if (
		Boolean(manifest) !== settings.enableEncryption ||
		client.hasEncryptionService() !== settings.enableEncryption ||
		(manifest &&
			(manifest.state !== "enabled" ||
				manifest.transition ||
				manifest.salt !== settings.encryptionSalt ||
				manifest.revision !== settings.encryptionRevision ||
				manifest.profileId !== settings.encryptionProfileId))
	) {
		throw new UploadPendingError();
	}
	const validate = async (observation: RemoteAuthorityObservation) => {
		assertActive();
		await index.assertRemoteScope(observation);
		const guard = await deps.getSyncGuardResult(
			false,
			validationToken,
			false,
			observation,
		);
		if (guard.blockReason) {
			throw new OperationFailure(
				new Error(guard.failure?.message ?? guard.blockReason),
				guard.failure ?? { stage: "validating", action: "read" },
				{
					category: guard.failure?.category ?? "safety",
					code:
						guard.failure?.code ??
						guard.blockCode ??
						"encryption-blocked",
				},
			);
		}
		if (
			!guard.validationToken &&
			!(await index.isEncryptionManifestTokenCurrent(
				validationToken,
				observation,
			))
		) {
			throw new OperationFailure(
				new Error(t("notice.encryption_state_changed")),
				{ stage: "validating", action: "read" },
				{ category: "safety", code: "encryption-state-changed" },
			);
		}
		assertActive();
	};
	const canonical = await session(validate);
	assertActive();
	if (
		canonical.maintenance ||
		canonical.epoch !== history.observedEpoch ||
		canonical.revision < history.observedRevision ||
		history.replacementReceive
	) {
		throw new UploadPendingError();
	}
	const blocked: string[] = [];
	for (const item of pending) {
		if (
			!item.mutation ||
			(await client.getPhysicalPath(
				joinPath(settings.remotePath, item.mutation.path),
			)) !== item.path
		) {
			throw new UploadPendingError();
		}
		assertActive();
		blocked.push(item.mutation.path);
	}
	for (const action of [
		...index.getPendingMutations(),
		...index.getPendingPhysicalActions(),
	]) {
		if (!action.path) {
			throw new UploadPendingError();
		}
		blocked.push(action.path);
		if (action.targetPath) {
			blocked.push(action.targetPath);
		}
	}
	const events = watcherPaths();
	for (const move of Object.values(canonical.moves)) {
		blocked.push(move.fromPath, move.toPath);
	}
	const excluded = overlaps([
		...blocked,
		...events,
		...Object.keys(history.files),
		...Object.keys(history.folderTombstones),
		...Object.keys(history.unverifiedHiddenPaths ?? {}),
		...Object.keys(canonical.folderTombstones),
	]);
	let signature: string | undefined;
	const collision = adapter.createPortableWriteCheck();
	for (const [path, file] of Object.entries(canonical.files)) {
		assertActive();
		if (
			file.deleted ||
			!file.sha256 ||
			!file.remoteFingerprint ||
			excluded(path) ||
			!adapter.shouldSync(path) ||
			collision(path) ||
			(await adapter.fileExists(path)) ||
			(await adapter.folderExists(path)) ||
			(await adapter.hasPhysicalPathCollision(path))
		) {
			continue;
		}
		const unchanged = adapter.captureLocalObservation([path]);
		const snapshot = await client.downloadStableLogicalFile(
			joinPath(settings.remotePath, path),
		);
		if (
			!snapshot ||
			!matchesPhysicalResourceFingerprint(
				file.remoteFingerprint,
				snapshot.resource,
			) ||
			snapshot.sha256 !== file.sha256
		) {
			throw new OperationFailure(
				new Error("remote-file-changed"),
				{ stage: "download", action: "read", path },
				{ category: "safety", code: "remote-file-changed" },
			);
		}
		const guard = async (checkLocal: () => void) => {
			signature ??= stableSerialize(canonical);
			await session.assertUnchanged(signature, validate);
			if (await adapter.hasPhysicalPathCollision(path)) {
				throw new UploadPendingError();
			}
			assertActive();
			checkLocal();
			if (!adapter.shouldSync(path) || overlaps(watcherPaths())(path)) {
				throw new UploadPendingError();
			}
		};
		await guard(unchanged);
		await adapter.writeFile(path, snapshot.content, {
			expectedSha256: null,
			incomingSha256: file.sha256,
			// writeFile may have created an ancestor and emitted a folder event.
			// Recheck local activity over the new authority read after that creation.
			validateBeforeWrite: () =>
				guard(adapter.captureLocalObservation([path])),
			hasPortableCollision: collision,
			beforeWrite: () => {
				assertActive();
				return expectWatcherEvent(path, "upload");
			},
			onVerified: async () => {
				assertActive("verified");
				index.updateLocalFile(
					path,
					createConfirmedBaseline(
						{
							...file,
							mtime: adapter.getFileMtime(path) || Date.now(),
							syncedAt: Date.now(),
						},
						file,
						file,
					),
				);
				await persist();
				result.downloaded++;
				assertActive();
			},
		});
	}
}
