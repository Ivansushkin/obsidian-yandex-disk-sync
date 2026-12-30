import type { Dependencies } from "./full";
import type { PendingUpload } from "../../types";
import { UploadPendingError } from "../../errors";
import {
	getAncestorDirectories,
	getPortablePathKey,
	joinPath,
	PathAncestryIndex,
} from "../../utils/path-utils";
import { matchesPhysicalResourceFingerprint } from "../../utils/resource-fingerprint";
import { stableSerialize } from "../canonical/transaction-rules";
import { createConfirmedBaseline } from "../local/baseline-rules";
import type { RemoteAuthorityObservation } from "../canonical/manager";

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
	current: () => void,
	options: { checkOnly?: boolean; onPartial?: (count: number) => void } = {},
): Promise<number> {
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
	const assertActive = () => {
		current();
		if (
			client.getReadConfigurationVersion() !== version ||
			settings.remotePath !== remotePath ||
			deps.settings !== settings ||
			deps.indexSaveCallback !== persist ||
			deps.isPaused ||
			index.getLocalIndex() !== history
		) {
			throw new UploadPendingError();
		}
	};
	let count = 0;
	const session = index.createCanonicalReadSession(assertActive, true);
	try {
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
			if (
				guard.blockReason ||
				(!guard.validationToken &&
					!(await index.isEncryptionManifestTokenCurrent(
						validationToken,
						observation,
					)))
			) {
				throw new UploadPendingError();
			}
			assertActive();
		};
		const canonical = await session(validate);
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
		if (options.checkOnly) {
			return 0;
		}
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
		const signature = stableSerialize(canonical);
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
				throw new UploadPendingError();
			}
			const guard = async (checkLocal: () => void) => {
				await session.assertUnchanged(signature, validate);
				if (await adapter.hasPhysicalPathCollision(path)) {
					throw new UploadPendingError();
				}
				assertActive();
				checkLocal();
				if (
					!adapter.shouldSync(path) ||
					overlaps(watcherPaths())(path)
				) {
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
			});
			assertActive();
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
			count++;
		}
		return count;
	} catch (error) {
		if (count) {
			options.onPartial?.(count);
		}
		throw error;
	} finally {
		session.close();
	}
}
