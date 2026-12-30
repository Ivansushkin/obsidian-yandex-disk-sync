import { matchesLateUpload } from "../canonical/mutation-rules";
import { computeSha256 } from "../../utils/hash-utils";
import { logger, shortenDiagnosticValue } from "../../utils/logger";
import { joinPath } from "../../utils/path-utils";
import { setRecordValue } from "../../utils/record-utils";
import {
	getPhysicalResourceFingerprint,
	matchesPhysicalResourceFingerprint,
} from "../../utils/resource-fingerprint";
import type { CanonicalCommitProof } from "../canonical/transaction";
import { sameIndexValue } from "../canonical/transaction-rules";
import type { SyncIndex, YandexResource } from "../../types";
import * as fileOperations from "../files/operations";
import { createConfirmedBaseline } from "../local/baseline-rules";
import { saveMoveCompletionBestEffort } from "./commits";
import {
	assertRetainedConflictCopy,
	retainConflictVersion,
	readVerifiedRemoteVersion,
} from "./conflict-settlement";
import type { Dependencies as ReconciliationDependencies } from "./context";
export type Dependencies = Pick<
	ReconciliationDependencies,
	| "createReadLifetimeGuard"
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

/** Repair a published version only while the winner and any selected late write are still current. */
export async function repairMissingAcceptedUploads(
	deps: Dependencies,
	items: Array<
		| string
		| {
				path: string;
				snapshot?: { content: ArrayBuffer; sha256: string };
		  }
	>,
	commitProof?: CanonicalCommitProof,
	validationToken = deps.realtimeGuardValidationToken,
	late?: { index: SyncIndex; hashes: ReadonlyMap<string, string> },
): Promise<void> {
	if (items.length === 0) {
		return;
	}
	const lifetime = deps.createReadLifetimeGuard();
	const configuration = deps.yandexClient.getReadConfigurationVersion();
	const assertCurrent = () => {
		lifetime();
		if (configuration !== deps.yandexClient.getReadConfigurationVersion()) {
			throw new Error(
				"Accepted upload verification configuration changed",
			);
		}
	};
	await deps.yandexClient.withWriteGuard(assertCurrent, async () => {
		const canonical =
			await deps.indexManager.readCanonicalIndexForRepair(commitProof);
		let repaired = false;
		const snapshots = new Map<
			string,
			{ content: ArrayBuffer; sha256: string }
		>();
		for (const item of items) {
			if (typeof item !== "string" && item.snapshot) {
				snapshots.set(item.path, item.snapshot);
			}
		}
		const paths = [
			...new Set(
				items.map((item) =>
					typeof item === "string" ? item : item.path,
				),
			),
		].filter(
			(path) => canonical.files[path] && !canonical.files[path].deleted,
		);
		const metadata = new Map<string, YandexResource | null>();
		if (paths.length === 0) {
			return;
		}
		await deps.yandexClient.collectLogicalMetadata(
			paths.map((path) => joinPath(deps.settings.remotePath, path)),
			Math.max(1, Math.min(deps.settings.maxConcurrency, 4)),
			async (path, resource) => {
				metadata.set(path, resource);
			},
			{ assertCurrent },
		);
		assertCurrent();
		const admission = await deps.getSyncGuardResult(false, validationToken);
		if (admission.blockReason) {
			throw new Error(
				"Encryption state changed during accepted metadata verification",
			);
		}
		const latest =
			await deps.indexManager.readCanonicalIndexForRepair(commitProof);
		assertCurrent();
		if (
			latest.epoch !== canonical.epoch ||
			latest.maintenance ||
			paths.some(
				(path) =>
					!sameIndexValue(latest.files[path], canonical.files[path]),
			)
		) {
			throw new Error(
				"Canonical changed during accepted metadata verification",
			);
		}
		for (const path of paths) {
			assertCurrent();
			let accepted = canonical.files[path];
			if (
				late &&
				(canonical.epoch !== late.index.epoch ||
					!sameIndexValue(accepted, late.index.files[path]) ||
					!canonical.uploadIntents?.some(
						(item) =>
							item.path === path &&
							!deps.indexManager.canRetireUpload?.(
								canonical.epoch,
								item,
							) &&
							matchesLateUpload(
								item,
								accepted,
								late.hashes.get(path),
							),
					))
			) {
				throw new Error("Late upload selection changed");
			}
			if (!accepted || accepted.deleted) {
				continue;
			}
			const remotePath = joinPath(deps.settings.remotePath, path);
			const physical = metadata.get(remotePath)!;
			let repairFingerprint =
				getPhysicalResourceFingerprint(physical) ?? undefined;
			let retainedCopy: { path: string; sha256: string } | undefined;
			const physicalMatches =
				physical !== null &&
				accepted.remoteFingerprint !== undefined &&
				matchesPhysicalResourceFingerprint(
					accepted.remoteFingerprint,
					physical,
				);
			if (physicalMatches) {
				continue;
			}
			let snapshot = snapshots.get(path);
			if (!snapshot && (await deps.vaultAdapter.fileExists(path))) {
				const content = await deps.vaultAdapter.readFile(path);
				snapshot = { content, sha256: await computeSha256(content) };
			}
			if (!snapshot || snapshot.sha256 !== accepted.sha256) {
				if (late) {
					throw new Error(
						"Published version is no longer available locally",
					);
				}
				continue;
			}
			const freshCanonical = await deps.indexManager.readCanonicalIndex();
			assertCurrent();
			const currentlyAuthorized = freshCanonical.files[path];
			if (freshCanonical.maintenance !== undefined) {
				throw new Error(
					"Encryption maintenance started before physical upload repair",
				);
			}
			if (
				freshCanonical.epoch !== canonical.epoch ||
				!currentlyAuthorized ||
				currentlyAuthorized.deleted ||
				currentlyAuthorized.sha256 !== accepted.sha256
			) {
				logger.info(
					"Post-commit upload repair cancelled by newer canonical state",
					{
						committedEpoch: shortenDiagnosticValue(canonical.epoch),
						currentEpoch: shortenDiagnosticValue(
							freshCanonical.epoch,
						),
						committedRevision: canonical.revision,
						currentRevision: freshCanonical.revision,
					},
				);
				continue;
			}
			if (validationToken !== undefined) {
				const guard = await deps.getSyncGuardResult(
					false,
					validationToken,
				);
				if (guard.blockReason) {
					throw new Error(
						"Encryption state changed before physical upload repair",
					);
				}
			}
			accepted = currentlyAuthorized;
			if (late && !physical) {
				throw new Error("Late upload disappeared before repair");
			}
			if (physical) {
				const verified = await readVerifiedRemoteVersion(deps, path);
				assertCurrent();
				repairFingerprint =
					getPhysicalResourceFingerprint(
						verified.snapshot.resource,
					) ?? undefined;
				const remoteContent = verified.snapshot.content;
				const remoteSha256 = verified.sha256;
				if (remoteSha256 !== accepted.sha256) {
					if (
						late &&
						(remoteSha256 !== late.hashes.get(path) ||
							!sameIndexValue(
								verified.canonical.files[path],
								accepted,
							))
					) {
						throw new Error("Late upload changed before repair");
					}
					const conflictPath = await retainConflictVersion(
						deps,
						path,
						remoteContent,
						remoteSha256,
						canonical.epoch,
					);
					retainedCopy = { path: conflictPath, sha256: remoteSha256 };
				} else {
					const remoteFingerprint =
						getPhysicalResourceFingerprint(
							verified.snapshot.resource,
						) ?? undefined;
					const remoteMtime = new Date(
						verified.snapshot.resource.modified,
					).getTime();
					setRecordValue(
						deps.indexManager.getRemoteIndex().files,
						path,
						{
							...accepted,
							remoteMtime: Number.isFinite(remoteMtime)
								? remoteMtime
								: accepted.remoteMtime,
							remoteFingerprint,
						},
					);
					repaired = true;
					continue;
				}
			}
			setRecordValue(deps.indexManager.getRemoteIndex().files, path, {
				...accepted,
			});
			const uploadGuard = await deps.getSyncGuardResult(
				false,
				validationToken,
			);
			if (uploadGuard.blockReason) {
				throw new Error(uploadGuard.blockReason);
			}
			const uploadValidationToken =
				validationToken ?? uploadGuard.validationToken;
			const assertAuthority = async () => {
				assertCurrent();
				if (retainedCopy) {
					await assertRetainedConflictCopy(
						deps,
						retainedCopy.path,
						retainedCopy.sha256,
						canonical.epoch,
					);
				}
				const guard = await deps.getSyncGuardResult(
					false,
					uploadValidationToken,
				);
				if (guard.blockReason) {
					throw new Error(guard.blockReason);
				}
				const latest = await deps.indexManager.readCanonicalIndex();
				assertCurrent();
				const current = latest.files[path];
				if (
					latest.maintenance ||
					latest.epoch !== canonical.epoch ||
					!current ||
					current.deleted ||
					current.sha256 !== accepted.sha256 ||
					current.changedRevision !== accepted.changedRevision
				) {
					throw new Error(
						"Canonical changed before corrective upload",
					);
				}
			};
			if (physical) {
				await deps.indexManager.reserveUploads?.([
					{
						path,
						sha256: snapshot.sha256,
						seq: accepted.mutationSeq ?? 0,
					},
				]);
			}
			const uploaded = await fileOperations.materializeUploadedFile(
				deps.fileOperations,
				path,
				snapshot,
				false,
				true,
				async () => {
					if (late) {
						await fileOperations.assertDownloadLocalUnchanged(
							deps.fileOperations,
							path,
							snapshot.sha256,
						);
					}
					await assertAuthority();
					const actual =
						await deps.yandexClient.getLogicalResource(remotePath);
					if (
						physical
							? !matchesPhysicalResourceFingerprint(
									repairFingerprint,
									actual,
								)
							: actual !== null
					) {
						throw new Error(
							"Physical version changed before corrective upload",
						);
					}
				},
				() =>
					fileOperations.confirmUploadedSnapshot(
						deps.fileOperations,
						path,
						snapshot.sha256,
						assertAuthority,
						uploadValidationToken,
					),
				Boolean(physical),
			);
			assertCurrent();
			deps.indexManager.updateLocalFile(
				path,
				createConfirmedBaseline(uploaded, uploaded, accepted),
			);
			setRecordValue(deps.indexManager.getRemoteIndex().files, path, {
				...accepted,
				remoteFingerprint: uploaded.remoteFingerprint,
				remoteMtime: uploaded.remoteMtime,
			});
			repaired = true;
		}
		assertCurrent();
		if (repaired && !(await saveMoveCompletionBestEffort(deps))) {
			throw new Error(
				"Repaired uploads could not be confirmed in canonical index",
			);
		}
	});
}
