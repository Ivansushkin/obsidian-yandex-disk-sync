import { YandexApiError } from "../../errors";
import type { PendingMutation, YandexResource } from "../../types";
import { RemoteIndexConcurrentModificationError } from "../canonical/manager";
import { computeSha256 } from "../../utils/hash-utils";
import { matchesPhysicalContentHash } from "../../utils/resource-fingerprint";
import { joinPath } from "../../utils/path-utils";
import { canApplyDestructiveFolderMutation } from "../canonical/mutation-rules";
import { sameIndexValue } from "../canonical/transaction-rules";
import type { Dependencies } from "./operations";
import {
	applyUploadedFileMetadata,
	confirmUploadedSnapshot,
	materializeUploadedFile,
	readUploadedSnapshot,
} from "./operations";

/** Re-read the exact body identity before trusting a receipt or overwriting its path. */
async function assertMoveResource(
	deps: Dependencies,
	path: string,
	expected: string | undefined,
) {
	const current = await deps.yandexClient.getLogicalResource(
		joinPath(deps.settings.remotePath, path),
	);
	if (!matchesPhysicalContentHash(expected, current)) {
		throw new RemoteIndexConcurrentModificationError(
			"Move predecessor physical source changed",
		);
	}
}

/** Create a move target exclusively or reserve a verified predecessor overwrite. */
export async function materializeMovePut(
	deps: Dependencies,
	mutation: PendingMutation,
	snapshot: { content: ArrayBuffer; sha256: string },
	physical: YandexResource | null,
	assertAuthority: () => Promise<void>,
	stampRemoteMtime: boolean,
) {
	const { path } = mutation;
	const index = deps.indexManager;
	const expected = physical?.sha256 ?? physical?.md5;
	if (physical) {
		if (!expected) {
			throw new RemoteIndexConcurrentModificationError(
				"Move predecessor needs a strong physical identity",
			);
		}
		await index.reserveUploads([mutation]);
	}
	try {
		return await materializeUploadedFile(
			deps,
			path,
			snapshot,
			false,
			stampRemoteMtime,
			async (stage) => {
				await assertAuthority();
				if (physical && stage !== "preflight") {
					await assertMoveResource(deps, path, expected);
				}
			},
			() =>
				confirmUploadedSnapshot(
					deps,
					path,
					snapshot.sha256,
					assertAuthority,
					deps.validationToken,
				),
			physical !== null,
		);
	} catch (error) {
		if (
			!physical &&
			error instanceof YandexApiError &&
			error.status === 409
		) {
			throw new RemoteIndexConcurrentModificationError(
				"Move predecessor appeared before upload",
			);
		}
		throw error;
	} finally {
		if (physical) {
			index.uploadAttempts.finishUnused();
		}
	}
}

/** Return false when a preceding PUT still needs ordinary reconciliation before the move. */
export async function settleMovePredecessors(
	deps: Dependencies,
	from: string,
	to: string,
	folder: boolean,
	persist?: (() => void | Promise<void>) | null,
): Promise<boolean> {
	const index = deps.indexManager;
	const pending = index.getPendingMutations();
	const boundary = pending.findIndex((item) => item.type === "move");
	const prefix = boundary < 0 ? pending : pending.slice(0, boundary);
	const puts = new Set(
		prefix.filter((item) => item.type === "put").map((item) => item.id),
	);
	if (!puts.size) {
		return true;
	}
	await index.refreshCanonicalForMutation();
	let staged = false;
	for (const mutation of prefix) {
		if (mutation.type === "noop") {
			index.stageMutation(mutation);
			staged = true;
			continue;
		}
		if (
			mutation.type !== "put" ||
			mutation.epoch !== index.getRemoteIndex().epoch ||
			!deps.vaultAdapter.shouldSync(mutation.path)
		) {
			break;
		}
		const localPath =
			mutation.path === from ||
			(folder && mutation.path.startsWith(`${from}/`))
				? to + mutation.path.slice(from.length)
				: mutation.path;
		const source = index.getRemoteIndex().files[mutation.path];
		if (
			source &&
			!canApplyDestructiveFolderMutation(
				source,
				mutation.baseRevision ?? 0,
				deps.settings.deviceId,
				mutation.seq,
			)
		) {
			break;
		}
		const remotePath = joinPath(deps.settings.remotePath, mutation.path);
		const physical = await deps.yandexClient.getLogicalResource(remotePath);
		const fingerprint = physical?.sha256 ?? physical?.md5;
		const assertAuthority = async () => {
			const guard = await deps.getSyncGuardResult(deps.validationToken);
			const current = await index.readCanonicalIndex();
			if (
				guard.blockReason ||
				current.epoch !== mutation.epoch ||
				current.maintenance ||
				!sameIndexValue(current.files[mutation.path], source)
			) {
				throw new RemoteIndexConcurrentModificationError(
					"Move predecessor authority changed",
				);
			}
		};
		// A recovered receipt belongs to the original PUT, even if the local note has changed again.
		const receipt = index.getLocalIndex().files[mutation.path];
		if (
			physical &&
			receipt &&
			!receipt.deleted &&
			receipt.lastModifiedBy === deps.settings.deviceId &&
			receipt.mutationSeq === mutation.seq &&
			receipt.sha256 === mutation.sha256 &&
			index.getObservedEpoch() === mutation.epoch &&
			source?.sha256 === mutation.baselineSha256
		) {
			const verified = await readUploadedSnapshot(
				deps,
				mutation.path,
				receipt.sha256,
				assertAuthority,
				deps.validationToken,
				physical,
			);
			if (
				!verified ||
				!matchesPhysicalContentHash(fingerprint, verified.resource)
			) {
				break;
			}
			await assertMoveResource(deps, mutation.path, fingerprint);
			applyUploadedFileMetadata(
				deps,
				mutation.path,
				{
					...receipt,
					remoteFingerprint: fingerprint ?? undefined,
					remoteMtime: Date.parse(verified.resource.modified),
				},
				mutation,
			);
			index.stageMutation(mutation);
			staged = true;
			continue;
		}
		// A receipt above proves the old bytes. The mapped local file may now be private.
		if (
			!deps.vaultAdapter.shouldSync(localPath) ||
			!(await deps.vaultAdapter.fileExists(localPath))
		) {
			break;
		}
		const content = await deps.vaultAdapter.readFile(localPath);
		const sha256 = await computeSha256(content);
		const retained = index.retargetPendingPut(
			mutation.path,
			mutation.path,
			sha256,
			mutation.baselineSha256,
		);
		if (retained?.id !== mutation.id) {
			break;
		}
		await persist?.();
		if (
			physical &&
			physical.sha256 !== sha256 &&
			!matchesPhysicalContentHash(source?.remoteFingerprint, physical)
		) {
			break;
		}
		let metadata;
		if (physical?.sha256 === sha256) {
			metadata = {
				path: mutation.path,
				sha256,
				size: content.byteLength,
				mtime: deps.vaultAdapter.getFileMtime(localPath) || Date.now(),
				syncedAt: Date.now(),
				remoteFingerprint: fingerprint ?? undefined,
				remoteMtime: Date.parse(physical.modified),
			};
		} else {
			try {
				metadata = await materializeMovePut(
					deps,
					retained,
					{ content, sha256 },
					physical,
					assertAuthority,
					true,
				);
			} catch (error) {
				if (error instanceof RemoteIndexConcurrentModificationError) {
					break;
				}
				throw error;
			}
		}
		applyUploadedFileMetadata(deps, mutation.path, metadata, retained);
		index.stageMutation(retained);
		staged = true;
	}
	if (staged) {
		await index.saveRemoteIndex();
		index.confirmAppliedMutations();
		await persist?.();
	}
	return !index.getPendingMutations().some((item) => puts.has(item.id));
}
