import type { YandexDiskClient } from "../../api/yandex-client";
import { UploadPendingError } from "../../errors";
import type { FileMetadata, PendingUpload, UploadIntent } from "../../types";
import { getRecordValue, setRecordValue } from "../../utils/record-utils";
import {
	isUniqueBackupPath,
	joinPath,
	toLocalPath,
} from "../../utils/path-utils";
import { REMOTE_INDEX_FILENAME } from "../canonical/recovery";
import type { IndexManager, CanonicalReadSession } from "../canonical/manager";
import type { ForceRecovery } from "../workflows/force-state";
import { conflictCandidates } from "../reconciliation/conflicts";
import { readRemoteStorageScope } from "./storage-scope";

/** Ordinary writes include conflict copies dispatched before their FIFO entry exists. */
export function isOrdinaryFileUpload(value: PendingUpload): boolean {
	return (
		value.kind === "file" &&
		(value.mutation !== null || value.operationId === value.id)
	);
}

/** Explicit acceptance still requires physical confirmation. */
export function isInterruptedFile(value: PendingUpload): boolean {
	return !value.accepted && isOrdinaryFileUpload(value);
}

export interface UploadReview {
	unresolved: number;
	canReceiveNew: boolean;
}

/** Join prepared dispatches to one durable snapshot. A later arrival waits for a new snapshot. */
export class UploadJournal {
	private batch?: Promise<void>;
	private batchVersion = 0;
	private readonly claimed = new Map<string, UploadIntent>();
	private readonly active = new Set<string>();

	constructor(
		private readonly client: YandexDiskClient,
		private readonly index: IndexManager,
		private readonly persist: () => Promise<void>,
		private readonly checkpoint: () => {
			id: string;
			epoch?: string;
			direct?: ForceRecovery["direct"];
			direction?: ForceRecovery["direction"];
		} | null = () => null,
		private readonly confirmSuccessor?: (
			upload: PendingUpload,
		) => Promise<boolean>,
	) {}

	private saveBatch(): Promise<void> {
		this.batchVersion++;
		this.batch ??= this.savePreparedUploads();
		return this.batch;
	}

	/** Allow other workers to finish preparing their hashes, without waiting on slow transfers. */
	private async savePreparedUploads(): Promise<void> {
		const deadline = Date.now() + 50;
		while (Date.now() < deadline) {
			const version = this.batchVersion;
			await new Promise<void>((resolve) => window.setTimeout(resolve, 8));
			if (version === this.batchVersion) {
				break;
			}
		}
		this.batch = undefined;
		await this.persist();
	}

	/** Refuse competing writes, including MOVE/DELETE recovery of an uncertain lock. */
	assertAvailable(path?: string): void {
		for (const item of this.index.uploadStore.getPendingUploads()) {
			if (!this.active.has(item.id) || path === item.path) {
				// A later queued file may be blocked solely by a previous 202.
				throw new UploadPendingError(
					!this.active.has(item.id) &&
						item.accepted === true &&
						item.kind === "file",
				);
			}
		}
	}

	async begin(
		target: Pick<
			PendingUpload,
			"remotePath" | "path" | "rawSha256" | "kind"
		>,
		logicalPath: string,
		plainSha256: string,
		size: number,
		rootId?: string,
		mode: "serial" | "batch" | "raw-exclusive" = "batch",
	): Promise<PendingUpload> {
		const { remotePath, path } = target;
		const state = this.index.getLocalIndex();
		const rootResourceId =
			rootId ??
			(await readRemoteStorageScope(this.client, remotePath))
				?.rootResourceId;
		if (!rootResourceId || !path.startsWith(remotePath + "/")) {
			throw new Error("Cannot identify the root of the upload");
		}
		this.assertAvailable(path);
		const owner = this.checkpoint();
		const filePath =
			!owner && target.kind === "file"
				? toLocalPath(logicalPath, remotePath)
				: undefined;
		const mutation = filePath
			? this.index.uploadStore.findMatchingPut(
					filePath,
					plainSha256,
					"last",
				)
			: undefined;
		const reservation = filePath
			? this.index.uploadAttempts?.claim(filePath, plainSha256)
			: undefined;
		const id = reservation?.id ?? crypto.randomUUID();
		if (reservation) {
			this.claimed.set(id, reservation);
		}
		const value: PendingUpload = {
			...target,
			id,
			deviceId: state.deviceId,
			rootResourceId,
			epoch: owner?.epoch ?? mutation?.epoch ?? state.observedEpoch,
			operationId: owner?.id ?? mutation?.id ?? id,
			mutation: mutation?.epoch
				? {
						path: mutation.path,
						sha256: plainSha256,
						baselineSha256: mutation.baselineSha256 ?? null,
						size,
					}
				: null,
		};
		this.active.add(id);
		this.index.uploadStore.stageUpload(value);
		try {
			// A lock, realtime file or sequential direct Force copy has no next worker to wait for.
			const forceCopy =
				mode === "raw-exclusive" &&
				target.kind === "file" &&
				owner?.direction === "from_local" &&
				owner.direct?.format === "direct-v1" &&
				owner.direct.stage === "copying";
			if (
				forceCopy ||
				(mode === "serial" && (mutation || target.kind === "index"))
			) {
				await this.persist();
			} else {
				await this.saveBatch();
			}
			return value;
		} catch (error) {
			this.active.delete(id);
			if (reservation) {
				this.claimed.delete(id);
				this.index.uploadAttempts.finish(reservation);
			}
			this.index.uploadStore.retireUpload(id);
			throw error;
		}
	}

	/** Persist an explicit 202 before waiting for a potentially slow read-back. */
	async recordAcceptance(value: PendingUpload): Promise<void> {
		if (isInterruptedFile(value)) {
			this.index.uploadStore.stageUpload({ ...value, accepted: true });
			await this.saveBatch();
		}
	}

	/** A successful lock may immediately disappear in a MOVE, so save its retirement first. */
	async release(
		id: string,
		pending: boolean,
		flush: boolean,
		outcome: "unused" | "written" | "unknown" | "retry-parent",
	): Promise<void> {
		this.active.delete(id);
		const reservation = this.claimed.get(id);
		this.claimed.delete(id);
		if (reservation && !pending && outcome !== "unknown") {
			this.index.uploadAttempts.finish(reservation, outcome);
		}
		if (!pending) {
			this.index.uploadStore.retireUpload(id);
			if (flush) {
				await this.persist();
			}
		}
	}

	/** Logical publication stays with the FIFO or maintenance owner. */
	async recover(
		remotePath: string,
		assertCurrent: () => Promise<void>,
		reconcile = false,
	): Promise<void> {
		if (!this.index.uploadStore.hasPendingUploads()) {
			return;
		}
		const report = await this.inspect(remotePath, assertCurrent, reconcile);
		if (report.unresolved) {
			throw new UploadPendingError();
		}
	}

	/** A missing ordinary target must not hide a later independently verifiable receipt. */
	async inspect(
		remotePath: string,
		assertCurrent: () => Promise<void>,
		reconcile = false,
		read?: CanonicalReadSession,
	): Promise<UploadReview> {
		const store = this.index.uploadStore;
		const uploads = store.getPendingUploads();
		const independent = uploads.every(
			(value) => value.kind === "file" && value.mutation !== null,
		);

		for (const value of uploads) {
			if (
				this.active.has(value.id) ||
				value.remotePath !== remotePath ||
				value.deviceId !== this.index.getLocalIndex().deviceId
			) {
				throw new UploadPendingError();
			}
			const guard = async () => {
				await assertCurrent();
				const scope = await readRemoteStorageScope(
					this.client,
					remotePath,
				);
				if (scope?.rootResourceId !== value.rootResourceId) {
					throw new UploadPendingError();
				}
				await assertCurrent();
			};
			const owner = this.checkpoint();
			// A late unique archive cannot replace a live file or certify a future backup.
			const abandonedArchive =
				!owner &&
				value.kind === "archive" &&
				value.mutation === null &&
				value.operationId === value.id &&
				value.path.startsWith(remotePath + "/") &&
				isUniqueBackupPath(value.path.slice(remotePath.length + 1));
			let receipt: FileMetadata | undefined;
			try {
				const matched =
					!abandonedArchive &&
					(await this.client.confirmAcceptedUpload(
						value.path,
						value.rawSha256,
						guard,
					));
				// A lost request may never become visible. Drop only the transport
				// intent. Full sync still has to reconcile the original mutation.
				const interrupted =
					abandonedArchive ||
					(!matched &&
						reconcile &&
						!owner &&
						(isInterruptedFile(value) ||
							(await this.wasRetained(value, read))));
				if (!matched && !interrupted) {
					if (independent) {
						continue;
					}
					if (
						!owner ||
						uploads.length !== 1 ||
						value.kind !== "index" ||
						value.mutation !== null ||
						value.path !==
							joinPath(remotePath, REMOTE_INDEX_FILENAME) ||
						!(await this.confirmSuccessor?.(value))
					) {
						break;
					}
				}
				receipt = matched
					? await this.confirmMutation(value, read)
					: undefined;
				await guard();
				if (
					!matched &&
					(owner !== this.checkpoint() ||
						value.deviceId !== this.index.getLocalIndex().deviceId)
				) {
					throw new UploadPendingError();
				}
			} catch (error) {
				if (
					reconcile &&
					!owner &&
					value.accepted &&
					value.kind === "file"
				) {
					throw UploadPendingError.interruptedCheck(error) ?? error;
				}
				throw error;
			}
			const files = this.index.getLocalIndex().files;
			const previous = receipt && getRecordValue(files, receipt.path);
			if (receipt) {
				this.index.updateLocalFile(receipt.path, receipt);
			}
			store.retireUpload(value.id);
			try {
				await this.persist();
			} catch (error) {
				store.stageUpload(value);
				if (receipt) {
					if (previous) {
						setRecordValue(files, receipt.path, previous);
					} else {
						delete files[receipt.path];
					}
				}
				throw error;
			}
		}
		const remaining = store.getPendingUploads();
		const canReceiveNew = independent && this.canReceiveNew(remaining);
		return { unresolved: remaining.length, canReceiveNew };
	}

	/** Only explicit acceptances owned by this device can keep the startup timer alive. */
	canAwaitFileUploads(): boolean {
		const remaining = this.index.uploadStore.getPendingUploads();
		return (
			remaining.every((item) => item.accepted && item.kind === "file") &&
			this.canReceiveNew(remaining)
		);
	}

	private canReceiveNew(remaining: readonly PendingUpload[]): boolean {
		const state = this.index.getLocalIndex();
		return (
			remaining.length > 0 &&
			!this.checkpoint() &&
			!!state.observedEpoch &&
			state.observedRevision > 0 &&
			!state.replacementReceive &&
			remaining.every(
				(item) =>
					item.deviceId === state.deviceId &&
					state.remoteScope?.remotePath === item.remotePath &&
					state.remoteScope.rootResourceId === item.rootResourceId &&
					!!this.owningPut(item),
			)
		);
	}

	/** A full pass owns its read session. Standalone recovery owns only this read. */
	private async readCanonical(read?: CanonicalReadSession) {
		if (read) {
			return read();
		}
		const session = this.index.createCanonicalReadSession(undefined, true);
		try {
			return await session();
		} finally {
			session.close();
		}
	}

	/** A peer may have already moved an accepted body into a verified conflict file. */
	private async wasRetained(
		value: PendingUpload,
		read?: CanonicalReadSession,
	): Promise<boolean> {
		const mutation = value.mutation;
		if (!value.accepted || !mutation || !this.owningPut(value)) {
			return false;
		}
		const index = await this.readCanonical(read);
		const current = index.files[mutation.path];
		if (
			!current ||
			current.deleted ||
			index.maintenance ||
			!index.uploadIntents?.some(
				(item) =>
					item.path === mutation.path &&
					(item.sha256 === null ||
						(item.id === value.id &&
							item.deviceId === value.deviceId &&
							item.sha256 === mutation.sha256)) &&
					item.revision < (current.changedRevision ?? 0),
			)
		) {
			return false;
		}
		for (const path of await conflictCandidates(
			mutation.path,
			mutation.sha256,
		)) {
			const copy = index.files[path];
			if (copy && !copy.deleted && copy.sha256 === mutation.sha256) {
				const file = await this.client.downloadStableLogicalFile(
					joinPath(value.remotePath, path),
				);
				if (file && file.sha256 === mutation.sha256) {
					return true;
				}
			}
		}
		return false;
	}

	/** A receipt must still belong to the same queued version. */
	private owningPut(value: PendingUpload) {
		const { mutation } = value;
		if (
			!mutation ||
			value.epoch !== this.index.getLocalIndex().observedEpoch
		) {
			return;
		}
		const put = this.index.uploadStore.findMatchingPut(
			mutation.path,
			mutation.sha256,
			"last",
		);
		if (
			put?.id === value.operationId &&
			put.epoch === value.epoch &&
			(put.baselineSha256 ?? null) === mutation.baselineSha256
		) {
			return put;
		}
		return undefined;
	}

	/** Preserve the uploaded version as a predecessor, never as the current local edit. */
	private async confirmMutation(
		value: PendingUpload,
		read?: CanonicalReadSession,
	) {
		const mutation = value.mutation;
		const put = this.owningPut(value);
		if (!put || !mutation) {
			return;
		}
		const path = joinPath(value.remotePath, mutation.path);
		if ((await this.client.getPhysicalPath(path)) !== value.path) {
			throw new UploadPendingError();
		}
		const snapshot = await this.client.downloadStableLogicalFile(path);
		if (!snapshot || snapshot.sha256 !== mutation.sha256) {
			throw new UploadPendingError();
		}
		// A recreation may have been sent inside an ordinary lock. Its owner verifies
		// the bytes again after canonical recovery, without advancing this baseline.
		if (
			!(await this.client.getResource(
				joinPath(value.remotePath, REMOTE_INDEX_FILENAME),
				1,
				0,
				true,
			))
		) {
			return;
		}
		const canonical = await this.readCanonical(read);
		const current = canonical.files[mutation.path];
		if (
			canonical.epoch !== value.epoch ||
			current?.deleted ||
			(current?.sha256 ?? null) !== mutation.baselineSha256 ||
			(current?.changedRevision ?? 0) > (put.baseRevision ?? 0)
		) {
			return;
		}
		return {
			path: mutation.path,
			sha256: mutation.sha256,
			size: mutation.size,
			mtime: put.createdAt,
			syncedAt: Date.now(),
			mutationSeq: put.seq,
			lastModifiedBy: value.deviceId,
		};
	}
}
