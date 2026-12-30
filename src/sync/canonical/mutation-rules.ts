import type { FileMetadata, FolderTombstone, UploadIntent } from "../../types";
import { CURRENT_INDEX_FORMAT } from "../../types";
import { parseStable1xIndex } from "../../compatibility/stable-1x";
import { getRecordValue, setRecordValue } from "../../utils/record-utils";

/** Keep eight exact attempts per path plus a conservative record of older uncertainty. */
export function compactUploadIntents(entries: UploadIntent[]): UploadIntent[] {
	if (entries.length <= 8) {
		return entries;
	}
	const paths = new Map<string, UploadIntent[]>();
	for (const item of entries) {
		const group = paths.get(item.path);
		if (!group) {
			paths.set(item.path, [item]);
			continue;
		}
		group.push(item);
		if (group.length > 9) {
			const oldest = group.shift()!;
			group[0] = {
				...oldest,
				sha256: null,
				revision: Math.min(oldest.revision, group[0]!.revision),
			};
		}
	}
	return [...paths.values()].flat();
}

/** Only an observed different version after publication can displace a winner. */
export function matchesLateUpload(
	item: UploadIntent,
	current?: FileMetadata,
	hash?: string,
): boolean {
	return (
		!!hash &&
		!!current &&
		!current.deleted &&
		current.sha256 !== hash &&
		item.revision < (current.changedRevision ?? 0) &&
		(item.sha256 === null || item.sha256 === hash)
	);
}

/**
 * Classify current canonical data and the stable 1.x migration input.
 */
export function classifyIndexFormat(
	value: unknown,
): "current" | "legacy" | "unsupported" {
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		return "unsupported";
	}
	const data = value as Record<string, unknown>;
	if (data.format === CURRENT_INDEX_FORMAT) {
		return "current";
	}
	if (parseStable1xIndex(data)) {
		return "legacy";
	}
	return "unsupported";
}

/**
 * Check whether a path is equal to a folder or belongs to its subtree.
 */
export function isPathInsideFolder(path: string, folderPath: string): boolean {
	const normalizedFolder = folderPath.replace(/\/+$/, "");
	return path === normalizedFolder || path.startsWith(`${normalizedFolder}/`);
}

/** Excluded history and local-only paths restrict a prefix but never authorize a deletion. */
export function selectFolderDeleteTargets(
	files: Record<string, FileMetadata>,
	folderPath: string,
	knownPaths: ReadonlySet<string>,
	shouldSync: (path: string) => boolean,
) {
	const prefix = folderPath.replace(/\/+$/, "") + "/";
	const selected: string[] = [];
	let mixed = false;
	let knownDescendants = 0;
	let historicalTombstonesSkipped = 0;
	for (const path of knownPaths) {
		if (!path.startsWith(prefix)) {
			continue;
		}
		const metadata = getRecordValue(files, path);
		if (!metadata) {
			mixed = true;
			continue;
		}
		knownDescendants++;
		const included = shouldSync(path);
		if (!included) {
			mixed = true;
		}
		if (metadata.deleted) {
			historicalTombstonesSkipped++;
		} else if (included) {
			selected.push(path);
		}
	}
	return {
		selected,
		mixed,
		knownDescendants,
		liveTargets: knownDescendants - historicalTombstonesSkipped,
		historicalTombstonesSkipped,
	};
}

/** Identify the published parent deletion that accounts for this file tombstone. */
export function getPublishedFolderDeletion(
	path: string,
	file: FileMetadata | null | undefined,
	tombstones: Record<string, FolderTombstone>,
): FolderTombstone | null {
	const parent = file?.deletedByFolder;
	if (!file?.deleted || !parent || !path.startsWith(parent + "/")) {
		return null;
	}
	const folder = getRecordValue(tombstones, parent);
	if (folder && folder.changedRevision >= (file.changedRevision ?? 0)) {
		return folder;
	}
	// A mixed folder grants authority for this child only, never its siblings.
	if (
		file.mutationSeq === undefined ||
		file.baseRevision === undefined ||
		file.changedRevision === undefined ||
		file.deletedAt === undefined ||
		!file.lastModifiedBy
	) {
		return null;
	}
	return {
		path: parent,
		deletedAt: file.deletedAt,
		baseRevision: file.baseRevision,
		changedRevision: file.changedRevision,
		lastModifiedBy: file.lastModifiedBy,
		mutationSeq: file.mutationSeq,
	};
}

/**
 * Select the newest folder tombstone that contains a path.
 */
export function findFolderTombstone(
	path: string,
	tombstones: Record<string, FolderTombstone>,
): FolderTombstone | null {
	let result: FolderTombstone | null = null;
	const segments = path.replace(/\/+$/, "").split("/");
	for (let depth = 1; depth < segments.length; depth++) {
		const tombstone = getRecordValue(
			tombstones,
			segments.slice(0, depth).join("/"),
		);
		if (!tombstone) {
			continue;
		}
		if (!result || tombstone.changedRevision > result.changedRevision) {
			result = tombstone;
		}
	}
	return result;
}

/**
 * Check whether a live child changed after the deleting device's baseline.
 */
export function shouldPreserveConcurrentFolderChild(
	metadata: FileMetadata,
	folderBaseRevision: number,
	incomingDeviceId?: string,
	incomingMutationSeq?: number,
): boolean {
	if (metadata.deleted) {
		return false;
	}
	if ((metadata.changedRevision ?? 0) <= folderBaseRevision) {
		return false;
	}
	return !isCausalSameDevicePredecessor(
		metadata,
		incomingDeviceId,
		incomingMutationSeq,
	);
}

/**
 * Authorize a destructive folder mutation only from current causal data.
 * Missing sequence information never proves causal ownership.
 */
export function canApplyDestructiveFolderMutation(
	metadata: FileMetadata,
	folderBaseRevision: number,
	incomingDeviceId: string,
	incomingMutationSeq: number,
): boolean {
	if (metadata.deleted) {
		return false;
	}
	if (typeof metadata.mutationSeq !== "number") {
		return false;
	}
	return !shouldPreserveConcurrentFolderChild(
		metadata,
		folderBaseRevision,
		incomingDeviceId,
		incomingMutationSeq,
	);
}

/**
 * Check whether metadata was produced by an earlier mutation of the same
 * installation. Missing sequence information never authorizes destruction.
 */
export function isCausalSameDevicePredecessor(
	metadata: Pick<FileMetadata, "lastModifiedBy" | "mutationSeq">,
	incomingDeviceId: string | undefined,
	incomingMutationSeq: number | undefined,
): boolean {
	return (
		incomingDeviceId !== undefined &&
		metadata.lastModifiedBy === incomingDeviceId &&
		typeof metadata.mutationSeq === "number" &&
		typeof incomingMutationSeq === "number" &&
		metadata.mutationSeq < incomingMutationSeq
	);
}

export type FileMutationDecision =
	| "apply"
	| "idempotent"
	| "stale-same-device"
	| "concurrent-foreign"
	| "rejected-by-delete"
	| "fifo-gap"
	| "invalid-sequence";

export interface FileMutationCausalContext {
	currentWatermark: number;
	desiredWatermark: number;
	baselineSha256?: string;
}

function hasSameLogicalFileState(
	current: FileMetadata,
	incoming: FileMetadata,
): boolean {
	return (
		current.sha256 === incoming.sha256 &&
		Boolean(current.deleted) === Boolean(incoming.deleted) &&
		(current.deletedByFolder ?? null) === (incoming.deletedByFolder ?? null)
	);
}

/**
 * Classify a logical file mutation without comparing client clocks.
 *
 * A continuous per-device watermark proves causality even when a later local
 * snapshot was captured from an older full-sync revision.
 */
export function classifyFileMutation(
	current: FileMetadata | undefined,
	incoming: FileMetadata,
	baseRevision: number,
	causal?: FileMutationCausalContext,
): FileMutationDecision {
	const incomingDevice = incoming.lastModifiedBy;
	const incomingSequence = incoming.mutationSeq;
	if (causal && incomingSequence !== undefined) {
		if (incomingSequence === 0) {
			return "invalid-sequence";
		}
		if (causal.desiredWatermark < incomingSequence) {
			return "fifo-gap";
		}
	}

	const sameDevice =
		current !== undefined &&
		incomingDevice !== undefined &&
		current.lastModifiedBy === incomingDevice &&
		typeof current.mutationSeq === "number" &&
		typeof incomingSequence === "number";
	if (sameDevice) {
		const currentSequence = current.mutationSeq!;
		if (incomingSequence === currentSequence) {
			return hasSameLogicalFileState(current, incoming)
				? "idempotent"
				: "invalid-sequence";
		}
		if (incomingSequence < currentSequence) {
			return "stale-same-device";
		}
		if (!causal) {
			return "apply";
		}
		if (incomingSequence <= causal.currentWatermark) {
			return "stale-same-device";
		}
		return "apply";
	}

	if (incoming.deleted) {
		if (
			incoming.deletedByFolder &&
			current &&
			!current.deleted &&
			(current.changedRevision ?? 0) > baseRevision
		) {
			return "concurrent-foreign";
		}
		return "apply";
	}
	if (
		current &&
		!current.deleted &&
		(current.changedRevision ?? 0) > baseRevision &&
		current.sha256 !== incoming.sha256 &&
		current.sha256 !== causal?.baselineSha256
	) {
		return "concurrent-foreign";
	}
	if (!current?.deleted) {
		return "apply";
	}
	if (current.deletedByFolder) {
		return "apply";
	}
	return (current.changedRevision ?? 0) <= baseRevision
		? "apply"
		: "rejected-by-delete";
}

/**
 * Decide whether an incoming file state may replace the current state.
 *
 * Exact-file deletion wins over a concurrent put. A causally later put, whose
 * base revision already includes the deletion, is an intentional recreation.
 */
export function shouldApplyFileMutation(
	current: FileMetadata | undefined,
	incoming: FileMetadata,
	baseRevision: number,
): boolean {
	const decision = classifyFileMutation(current, incoming, baseRevision);
	return decision === "apply" || decision === "idempotent";
}

/**
 * Merge one file mutation and stamp the accepting revision.
 */
export function mergeFileMutation(
	current: FileMetadata | undefined,
	incoming: FileMetadata,
	baseRevision: number,
	nextRevision: number,
	deviceId: string,
	causal?: FileMutationCausalContext,
	classifiedDecision?: FileMutationDecision,
): FileMetadata | undefined {
	const decision =
		classifiedDecision ??
		classifyFileMutation(current, incoming, baseRevision, causal);
	if (decision === "idempotent") {
		return current;
	}
	if (decision !== "apply") {
		return current;
	}
	return {
		...incoming,
		baseRevision,
		changedRevision: nextRevision,
		lastModifiedBy: incoming.lastModifiedBy ?? deviceId,
	};
}

/**
 * Advance a device mutation watermark only for the next FIFO sequence.
 */
export function advanceMutationSequence(
	appliedMutationSeq: Record<string, number>,
	deviceId: string,
	sequence: number,
): boolean {
	const current = appliedMutationSeq[deviceId] || 0;
	if (sequence !== current + 1) {
		return false;
	}
	setRecordValue(appliedMutationSeq, deviceId, sequence);
	return true;
}

/**
 * Check whether a lock has remained unchanged beyond its recovery lease.
 */
export function isStableLockStale(
	firstSeenAt: number,
	now: number,
	staleAfterMs: number,
): boolean {
	return now - firstSeenAt >= staleAfterMs;
}
