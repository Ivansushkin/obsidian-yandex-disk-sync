import type {
	FileMetadata,
	LocalSyncState,
	RemoteStorageScope,
	SyncIndex,
	UploadIntent,
	UploadRetirement,
} from "../../types";
import { sameRemoteStorageScope } from "./storage-scope";

/** Before dispatch a reservation is safe to retire. Claiming it transfers ownership to the journal. */
export class UploadAttempts {
	private readonly reserved = new Map<string, UploadIntent>();
	private readonly finished = new Map<string, UploadRetirement>();
	private scope: RemoteStorageScope | null = null;
	private epoch: string | null = null;

	reset(state: LocalSyncState, epoch = state.observedEpoch): void {
		this.reserved.clear();
		this.finished.clear();
		this.scope = state.remoteScope && { ...state.remoteScope };
		this.epoch = epoch;
	}

	/** Recovered reservations are never dispatchable, even when the same mutation is retried. */
	restore(
		state: LocalSyncState,
		saved?: LocalSyncState["uploadRetirements"],
	): void {
		this.reset(state);
		if (
			saved &&
			saved.epoch === this.epoch &&
			sameRemoteStorageScope(saved, this.scope)
		) {
			for (const entry of saved.entries) {
				if (
					entry.deviceId === state.deviceId &&
					entry.sha256 !== null
				) {
					this.finished.set(entry.id, entry);
				}
			}
		}
	}

	private owns(state: LocalSyncState, epoch: string | null): boolean {
		return (
			this.epoch === epoch &&
			(this.scope
				? sameRemoteStorageScope(this.scope, state.remoteScope)
				: state.remoteScope === null)
		);
	}

	/** The state containing this list supplies the device, physical root and epoch. */
	snapshot(state: LocalSyncState): LocalSyncState["uploadRetirements"] {
		if (
			!this.scope ||
			!this.epoch ||
			!this.owns(state, state.observedEpoch) ||
			!(this.reserved.size || this.finished.size)
		) {
			return undefined;
		}
		return {
			...this.scope,
			epoch: this.epoch,
			entries: [...this.finished.values(), ...this.reserved.values()],
		};
	}

	prepare(
		state: LocalSyncState,
		epoch: string,
		entries: UploadIntent[],
	): void {
		if (!this.owns(state, epoch)) {
			this.reset(state, epoch);
		}
		this.finishUnused();
		for (const item of entries) {
			this.reserved.set(item.path, item);
		}
	}

	finishUnused(): void {
		for (const item of this.reserved.values()) {
			this.finish(item);
		}
		this.reserved.clear();
	}

	claim(path: string, hash: string): UploadIntent | undefined {
		const item = this.reserved.get(path);
		if (item?.sha256 !== hash) {
			return undefined;
		}
		this.reserved.delete(path);
		return item;
	}

	finish(
		item: UploadIntent,
		outcome: "unused" | "written" | "retry-parent" = "unused",
	): void {
		if (outcome === "retry-parent") {
			this.reserved.set(item.path, item);
		} else {
			this.finished.set(
				item.id,
				outcome === "written" ? { ...item, written: true } : item,
			);
		}
	}

	/** Compaction reuses the oldest ID for a summary that can protect other devices. */
	canRetire(
		state: LocalSyncState,
		epoch: string,
		item: UploadIntent,
		lockedWinner?: FileMetadata,
	): boolean {
		const proof = this.matchingProof(state, epoch, item);
		return (
			!!proof &&
			(!proof.written ||
				(!!lockedWinner &&
					!lockedWinner.deleted &&
					lockedWinner.sha256 === item.sha256))
		);
	}

	private matchingProof(
		state: LocalSyncState,
		epoch: string,
		item: UploadIntent,
	): UploadRetirement | undefined {
		const known = this.finished.get(item.id);
		return known &&
			item.sha256 !== null &&
			this.owns(state, epoch) &&
			item.deviceId === state.deviceId &&
			known.deviceId === item.deviceId &&
			known.path === item.path &&
			known.sha256 === item.sha256 &&
			known.seq === item.seq &&
			known.revision === item.revision
			? known
			: undefined;
	}

	/** Forget local proof only after publication or a verified read shows the exact record is gone. */
	observe(state: LocalSyncState, index: SyncIndex): void {
		if (!this.finished.size || !this.owns(state, index.epoch)) {
			return;
		}
		const present = new Set(
			index.uploadIntents
				?.filter((item) => this.matchingProof(state, index.epoch, item))
				.map((item) => item.id),
		);
		for (const id of this.finished.keys()) {
			if (!present.has(id)) {
				this.finished.delete(id);
			}
		}
	}
}
