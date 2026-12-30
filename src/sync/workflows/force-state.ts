import { parseEncryptionManifest } from "../../crypto/manifest-schema";
import { isJsonRecord } from "../../utils/record-utils";
import {
	validateEncryptionModeDescriptor,
	validateUploadIntents,
} from "../canonical/schema";
import {
	assertForcePath,
	isRootIndexLockPath,
	shouldTraverseSyncDirectory,
} from "../../utils/path-utils";
import { validScope, isReplacementPath } from "../../crypto/replacement";
import type {
	EncryptionReplacementScope,
	EncryptionManifest,
	EncryptionModeDescriptor,
	FileMetadata,
	IndexMaintenanceCleanupAction,
	UploadIntent,
} from "../../types";
import { assertSafeTransitionPath } from "../../crypto/encryption-transition";

export type ForceDirection = "from_local" | "from_remote";
export type ForcePhase = "prepared" | "applying" | "cleanup";

export interface ForceSourceFile {
	path: string;
	sha256: string;
	size: number;
	mtime: number;
	rawPath: string;
	fingerprint: string | null;
}

/** Destination identities are local only and never grant authority to widen a purge. */
export interface ForceTargetEvidence {
	path: string;
	rawPath: string;
	location: "local" | "remote";
	kind: "file" | "dir" | "absent";
	sha256: string | null;
}
export interface ForceSafety {
	format: "force-safety-v1";
	selection: EncryptionReplacementScope;
	originalManifest: string | null;
	manifestInstalled: boolean;
	narrowed: boolean;
	targets: ForceTargetEvidence[];
}

/** Direct replacement progress is local; no locks or payload files are created remotely. */
export interface DirectForceCheckpoint {
	format: "direct-v1";
	configDir: string;
	stage: "purging" | "copying" | "publishing";
	directories: { path: string; rawPath: string }[];
	pendingDeletes: {
		path: string;
		location: "local" | "remote";
		kind: "file" | "dir";
	}[];
	pendingFiles: string[];
	pendingDirectories: string[];
	canonicalReset: boolean;
	/** Old writes can still arrive, but cannot authorize a dispatch in this epoch. */
	uploadIntents?: UploadIntent[];
	/** This deletion cover was prepared with the vault-trash policy. */
	trashExcluded?: true;
	safety?: ForceSafety;
}

/** Only remote root lock files may be removed without destination evidence. */
export function isForceIndexLock(
	action: DirectForceCheckpoint["pendingDeletes"][number],
): boolean {
	return (
		action.location === "remote" &&
		action.kind === "file" &&
		isRootIndexLockPath(action.path)
	);
}

/** Durable source identities and authority; credentials remain exclusively in local plugin data. */
export interface ForceRecovery {
	watcherBoundary?: Record<string, string>;
	direct?: DirectForceCheckpoint;
	completion: {
		epoch: string;
		revision: number;
		canonicalSha256: string;
	} | null;
	password: string | null;
	id: string;
	direction: ForceDirection;
	phase: ForcePhase;
	backupMode: "with-backup" | "without-backup";
	backupProof: {
		name: string;
		sha256: string;
		snapshotDigest: string;
	} | null;
	epoch: string;
	remotePath: string;
	rootResourceId: string | null;
	originalCanonicalFingerprint: string | null;
	serviceCleanup: IndexMaintenanceCleanupAction[];
	sourceDigest: string;
	source: ForceSourceFile[];
	target: EncryptionModeDescriptor;
	manifest: EncryptionManifest | null;
	watcherCutoff: string[];
	cleanup: IndexMaintenanceCleanupAction[];
	targetHashes: Record<string, string>;
	files: Record<string, FileMetadata>;
}

/** Validate recovery before it can authorize any filesystem mutation. */
export function assertForceRecovery(
	value: unknown,
): asserts value is ForceRecovery | null {
	if (value === null) {
		return;
	}
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		throw new Error("Invalid Force recovery");
	}
	const state = value as ForceRecovery;
	const keys = [
		"completion",
		"password",
		"id",
		"direction",
		"phase",
		"backupMode",
		"backupProof",
		"epoch",
		"remotePath",
		"rootResourceId",
		"originalCanonicalFingerprint",
		"serviceCleanup",
		"sourceDigest",
		"source",
		"target",
		"manifest",
		"watcherCutoff",
		"cleanup",
		"targetHashes",
		"files",
	];
	if (state.watcherBoundary !== undefined) {
		keys.push("watcherBoundary");
		if (
			!state.watcherBoundary ||
			typeof state.watcherBoundary !== "object" ||
			Array.isArray(state.watcherBoundary) ||
			Object.values(state.watcherBoundary).some(
				(value) => typeof value !== "string",
			)
		) {
			throw new Error("Invalid Force watcher boundary");
		}
	}
	if ("direct" in state) {
		keys.push("direct");
		assertDirectCheckpoint(state.direct);
	}
	const assertPath = state.direct
		? assertForcePath
		: (path: string) => assertSafeTransitionPath(path, "Force");
	if (
		Object.keys(value).length !== keys.length ||
		!keys.every((key) => key in value) ||
		!["from_local", "from_remote"].includes(state.direction) ||
		!["prepared", "applying", "cleanup"].includes(state.phase) ||
		!["with-backup", "without-backup"].includes(state.backupMode) ||
		![state.id, state.epoch, state.remotePath, state.sourceDigest].every(
			(s) => typeof s === "string" && s.length > 0,
		) ||
		!(
			state.rootResourceId === null ||
			typeof state.rootResourceId === "string"
		) ||
		!Array.isArray(state.serviceCleanup) ||
		!Array.isArray(state.source) ||
		!Array.isArray(state.cleanup) ||
		!Array.isArray(state.watcherCutoff) ||
		!state.watcherCutoff.every((id) => typeof id === "string") ||
		!(state.password === null || typeof state.password === "string") ||
		!state.target ||
		typeof state.target.enabled !== "boolean" ||
		!state.files ||
		typeof state.files !== "object" ||
		Array.isArray(state.files)
	) {
		throw new Error("Invalid Force recovery shape");
	}
	if (
		state.backupMode === "with-backup" &&
		(!state.backupProof ||
			typeof state.backupProof.name !== "string" ||
			state.backupProof.name.includes("/") ||
			!state.backupProof.name ||
			!/^[a-f0-9]{64}$/.test(state.backupProof.sha256) ||
			!/^[a-f0-9]{64}$/.test(state.backupProof.snapshotDigest))
	) {
		throw new Error("Invalid Force archive proof");
	}
	if (
		state.completion !== null &&
		(!state.completion ||
			typeof state.completion !== "object" ||
			Array.isArray(state.completion) ||
			Object.keys(state.completion).length !== 3 ||
			state.completion.epoch !== state.epoch ||
			!Number.isSafeInteger(state.completion.revision) ||
			state.completion.revision < 1 ||
			!/^[a-f0-9]{64}$/.test(state.completion.canonicalSha256) ||
			state.phase !== "cleanup")
	) {
		throw new Error("Invalid Force completion receipt");
	}
	validateEncryptionModeDescriptor(state.target, "Force target");
	assertForceManifest(state);
	if (
		!/^[a-zA-Z0-9_-]{8,128}$/.test(state.id) ||
		!/^[a-zA-Z0-9_-]{8,128}$/.test(state.epoch) ||
		!/^[a-f0-9]{64}$/.test(state.sourceDigest) ||
		!(
			state.originalCanonicalFingerprint === null ||
			typeof state.originalCanonicalFingerprint === "string"
		)
	) {
		throw new Error("Invalid Force authority");
	}
	const rawPaths = new Set<string>();
	const paths = new Map<string, ForceSourceFile>();
	for (const file of state.source) {
		assertPath(file.path);
		assertPath(file.rawPath);
		if (
			Object.keys(file).length !== 6 ||
			paths.has(file.path) ||
			rawPaths.has(file.rawPath) ||
			!/^[a-f0-9]{64}$/.test(file.sha256) ||
			!Number.isSafeInteger(file.size) ||
			file.size < 0 ||
			!Number.isFinite(file.mtime) ||
			!(file.fingerprint === null || typeof file.fingerprint === "string")
		) {
			throw new Error("Invalid Force source manifest");
		}
		paths.set(file.path, file);
		rawPaths.add(file.rawPath);
	}
	const direct = state.direct;
	if (direct?.safety) {
		const { selection, targets } = direct.safety;
		const location = state.direction === "from_remote" ? "local" : "remote";
		const directories = new Set(
			direct.directories.map((item) => item.path),
		);
		const traversable = (path: string) =>
			shouldTraverseSyncDirectory(
				path,
				selection.syncPatterns,
				selection.excludePatterns,
				selection.syncDotObsidian,
				selection.configDir,
				selection.hiddenPatternMode === "explicit",
			);
		const evidence = new Map(targets.map((item) => [item.rawPath, item]));
		if (
			state.source.some(
				(file) => !isReplacementPath(file.path, selection),
			) ||
			direct.directories.some((dir) => !traversable(dir.path)) ||
			direct.pendingFiles.some((path) => !paths.has(path)) ||
			direct.pendingDirectories.some((path) => !directories.has(path)) ||
			targets.some(
				(item) =>
					item.location !== location ||
					(location === "local" && item.path !== item.rawPath) ||
					(item.kind === "dir" ||
					(item.kind === "absent" && directories.has(item.path))
						? !traversable(item.path)
						: !isReplacementPath(item.path, selection)),
			) ||
			direct.pendingDeletes.some(
				(item) =>
					!isForceIndexLock(item) &&
					(item.location !== location ||
						evidence.get(item.path)?.kind !== item.kind),
			)
		) {
			throw new Error(
				"Force checkpoint does not match the saved selection",
			);
		}
	}
	if (
		!state.targetHashes ||
		typeof state.targetHashes !== "object" ||
		Array.isArray(state.targetHashes)
	) {
		throw new Error("Invalid Force target proofs");
	}
	for (const [path, hash] of Object.entries(state.targetHashes)) {
		assertPath(path);
		if (!/^[a-f0-9]{64}$/.test(hash)) {
			throw new Error("Invalid Force target hash");
		}
	}
	for (const [path, metadata] of Object.entries(state.files)) {
		const source = paths.get(path);
		if (
			!source ||
			!metadata ||
			metadata.path !== path ||
			metadata.sha256 !== source.sha256 ||
			metadata.size !== source.size ||
			metadata.mutationSeq !== 0 ||
			metadata.deleted
		) {
			throw new Error("Invalid Force verified file");
		}
	}
	for (const action of state.serviceCleanup) {
		if (
			!isRootIndexLockPath(action.path) ||
			typeof action.expectedFingerprint !== "string" ||
			!action.expectedFingerprint ||
			Object.keys(action).length !== 2
		) {
			throw new Error("Invalid Force service cleanup proof");
		}
	}
	for (const action of state.cleanup) {
		assertSafeTransitionPath(action.path, "Force cleanup");
		if (
			typeof action.expectedFingerprint !== "string" ||
			!action.expectedFingerprint
		) {
			throw new Error("Invalid Force cleanup proof");
		}
	}
}

/** Reject malformed direct checkpoints rather than widening the scope of old recovery. */
function assertDirectCheckpoint(
	value: unknown,
): asserts value is DirectForceCheckpoint {
	const state = value as DirectForceCheckpoint | undefined;
	const keys = [
		"format",
		"configDir",
		"stage",
		"directories",
		"pendingDeletes",
		"pendingFiles",
		"pendingDirectories",
		"canonicalReset",
	];
	if (state?.uploadIntents !== undefined) {
		keys.push("uploadIntents");
		validateUploadIntents(state.uploadIntents, 0);
	}
	if (state?.safety !== undefined) {
		keys.push("safety");
		const safety = state.safety;
		if (
			!safety ||
			safety.format !== "force-safety-v1" ||
			Object.keys(safety).length !== 6 ||
			typeof safety.narrowed !== "boolean" ||
			!validScope(safety.selection) ||
			safety.selection.configDir !== state.configDir ||
			!(
				safety.originalManifest === null ||
				(typeof safety.originalManifest === "string" &&
					/^[a-f0-9]{64}$/.test(safety.originalManifest))
			) ||
			typeof safety.manifestInstalled !== "boolean" ||
			!Array.isArray(safety.targets)
		) {
			throw new Error("Invalid Force safety checkpoint");
		}
		const seen = new Set<string>();
		for (const target of safety.targets) {
			if (
				!target ||
				Object.keys(target).length !== 5 ||
				!["local", "remote"].includes(target.location) ||
				!["file", "dir", "absent"].includes(target.kind) ||
				(target.kind === "file"
					? typeof target.sha256 !== "string" ||
						!/^[a-f0-9]{64}$/.test(target.sha256)
					: target.sha256 !== null)
			) {
				throw new Error("Invalid Force target");
			}
			assertForcePath(target.path);
			assertForcePath(target.rawPath);
			const key = target.location + ":" + target.rawPath;
			if (seen.has(key)) {
				throw new Error("Duplicate Force target");
			}
			seen.add(key);
		}
	}
	if (state?.trashExcluded === true) {
		keys.push("trashExcluded");
	}
	if (
		!state ||
		Object.keys(state).length !== keys.length ||
		!keys.every((key) => key in state) ||
		state.format !== "direct-v1" ||
		typeof state.configDir !== "string" ||
		!["purging", "copying", "publishing"].includes(state.stage) ||
		typeof state.canonicalReset !== "boolean" ||
		!Array.isArray(state.directories) ||
		!Array.isArray(state.pendingDeletes) ||
		!Array.isArray(state.pendingFiles) ||
		!Array.isArray(state.pendingDirectories)
	) {
		throw new Error("Invalid direct Force checkpoint");
	}
	assertForcePath(state.configDir);
	for (const directory of state.directories) {
		if (!directory || Object.keys(directory).length !== 2) {
			throw new Error("Invalid Force source directory");
		}
		assertForcePath(directory.path);
		assertForcePath(directory.rawPath);
	}
	for (const entry of state.pendingDeletes) {
		if (
			!entry ||
			Object.keys(entry).length !== 3 ||
			!["local", "remote"].includes(entry.location) ||
			!["file", "dir"].includes(entry.kind)
		) {
			throw new Error("Invalid Force deletion");
		}
		assertForcePath(entry.path);
		if (entry.path === ".backup" || entry.path.startsWith(".backup/")) {
			throw new Error("Force cannot delete backups");
		}
	}
	for (const path of [...state.pendingFiles, ...state.pendingDirectories]) {
		assertForcePath(path);
	}
}

/** Check nested wire parameters before local recovery can publish a manifest. */
function assertForceManifest(state: ForceRecovery): void {
	const manifest = state.manifest;
	if (!state.target.enabled) {
		if (manifest !== null || state.password !== null) {
			throw new Error(
				"Plaintext Force has encrypted recovery parameters",
			);
		}
		return;
	}
	if (
		!isJsonRecord(manifest) ||
		!state.password ||
		"transition" in manifest
	) {
		throw new Error("Force manifest parameters are incoherent");
	}
	const parsed = parseEncryptionManifest(manifest);
	if (
		parsed.state !== "enabled" ||
		parsed.salt !== state.target.salt ||
		parsed.verifier !== state.target.verifier ||
		parsed.revision !== state.target.revision
	) {
		throw new Error("Force manifest parameters are incoherent");
	}
}

/** Uncertain Force state requires explicit recovery rather than encryption authentication. */
export class ForceRecoveryPendingError extends Error {
	readonly code = "force-recovery-pending";
	constructor(
		message = "Force recovery is pending; continue the saved operation or explicitly confirm a new replacement",
	) {
		super(message);
		this.name = "ForceRecoveryPendingError";
	}
}

export {
	ForceSourceFormatError,
	ForceScopeConflictError,
} from "../../force-errors";
