import type { LanguagePreference } from "./i18n";
import type { OAuthAuthorization } from "./auth/authentication-state";
import type { FailureSummary, OperationFailure, RetryProgress } from "./errors";
/**
 * Types and interfaces for Yandex Disk synchronization plugin
 */

import type { EncryptionProfileId } from "./crypto/encryption";
import { createSafeRecord } from "./utils/record-utils";

// ============================================================================
// Plugin settings
// ============================================================================

export interface YandexDiskSyncSettings {
	/** Local interface override; system follows Obsidian language. */
	language: LanguagePreference;
	/** Show the floating sync status and actions over notes. */
	showSyncIndicator: boolean;
	/** OAuth token stored only in local plugin data */
	yandexTokenSecret: string;
	/** Credential provenance; legacy tokens remain explicitly manual. */
	authMethod: "manual" | "oauth";
	oauthAuthorization: OAuthAuthorization | null;
	/** Require an explicit full sync before automation can use this connection. */
	manualSyncRequired: boolean;
	manualAuthorizationConfirmed: boolean;
	/** Client ID for Yandex OAuth application */
	clientId: string;
	/** Path to folder on Yandex Disk */
	remotePath: string;
	/** Auto-sync interval in minutes (0 = disabled) */
	syncInterval: number;
	/** Enable real-time sync on filesystem events */
	enableRealtimeSync: boolean;
	/** Patterns for including files in synchronization */
	syncPatterns: string[];
	/** Patterns for excluding files from synchronization */
	excludePatterns: string[];
	/** Include dot-prefixed entries and their descendants, including configuration. */
	syncHiddenFiles: boolean;
	hiddenSyncPromptPending: boolean;
	/** Keep previously dormant hidden includes inactive until accepted on this device. */
	hiddenPatternMode: "explicit" | "pending" | "legacy";
	/** Unique device identifier */
	deviceId: string;
	/** Debounce delay for real-time sync in ms */
	debounceDelay: number;
	/** Maximum number of concurrent operations during sync */
	maxConcurrency: number;
	/** Enable debug logging (verbose output) */
	enableDebugLogging: boolean;
	/** Write logs to a file in the vault for debugging */
	logToFile: boolean;
	/** Enable end-to-end encryption */
	enableEncryption: boolean;
	/** Base64-encoded salt for key derivation (null = not initialized) */
	encryptionSalt: string | null;
	/**
	 * User-provided encryption password stored locally as a plaintext string.
	 * This field is intentionally not encrypted because Obsidian mobile plugins
	 * do not have access to the OS keychain. Keep it inside plugin sandbox data.
	 */
	encryptionPassword: string | null;
	/** Remote encryption manifest revision applied on this device */
	encryptionRevision: number | null;
	/** Explicit encryption wire profile for current plugin data. */
	encryptionProfileId: EncryptionProfileId | null;
}

export const DEFAULT_SETTINGS: YandexDiskSyncSettings = {
	language: "system",
	showSyncIndicator: true,
	yandexTokenSecret: "",
	authMethod: "oauth",
	oauthAuthorization: null,
	manualSyncRequired: false,
	manualAuthorizationConfirmed: false,
	clientId: "",
	remotePath: "obsidian-sync",
	syncInterval: 5,
	enableRealtimeSync: true,
	syncPatterns: ["**"],
	excludePatterns: ["workspace.json", "cache"],
	syncHiddenFiles: false,
	hiddenSyncPromptPending: false,
	hiddenPatternMode: "explicit",
	deviceId: "",
	debounceDelay: 1000,
	maxConcurrency: 20,
	enableDebugLogging: false,
	logToFile: true,
	enableEncryption: false,
	encryptionSalt: null,
	encryptionPassword: null,
	encryptionRevision: null,
	encryptionProfileId: null,
};

// ============================================================================
// Encryption manifest
// ============================================================================

export type EncryptionManifestState =
	"enabled" | "enabling" | "rotating" | "disabling";

export const ENCRYPTION_MANIFEST_FORMAT = "encryption-manifest" as const;

export interface EncryptionManifestKdfParams {
	/** Key derivation algorithm */
	name: "PBKDF2";
	/** Hash algorithm used by PBKDF2 */
	hash: "SHA-256";
	/** Number of PBKDF2 iterations */
	iterations: number;
}

export interface EncryptionManifestCipherParams {
	/** Content and verifier cipher */
	name: "AES-GCM";
	/** AES key length in bits */
	keyLength: number;
	/** AES-GCM IV length in bytes */
	ivLength: number;
}

export type EncryptionTransitionPhase =
	"prepared" | "files-copied" | "index-committed" | "stable" | "cleanup";

export interface EncryptionTransitionDescriptor {
	/** Stable transition identifier */
	id: string;
	/** Current durable transition phase */
	phase: EncryptionTransitionPhase;
	/** Source encryption revision, or null for plaintext */
	sourceRevision: number | null;
	/** Target encryption revision, or null for plaintext */
	targetRevision: number | null;
	/** Device responsible for recovery */
	initiatedBy: string;
	/** Source encryption mode used before the canonical commit */
	source: EncryptionModeDescriptor;
	/** Target encryption mode used after the canonical commit */
	target: EncryptionModeDescriptor;
	/** Source codec profile, or null for plaintext. */
	sourceProfileId: EncryptionProfileId | null;
	/** Target codec profile, or null for plaintext. */
	targetProfileId: EncryptionProfileId | null;
}

export interface EncryptionModeDescriptor {
	/** Whether user files and canonical index content are encrypted */
	enabled: boolean;
	/** Key revision, or null for plaintext */
	revision: number | null;
	/** Base64-encoded PBKDF2 salt, or null for plaintext */
	salt: string | null;
	/** Password verifier, or null for plaintext */
	verifier: string | null;
}

export interface EncryptionManifestKeyScheduleParams {
	name: "HKDF";
	hash: "SHA-256";
}

export interface EncryptionManifestFilenameCipherParams {
	name: "AES-SIV";
	keyLength: 512;
	encoding: "base64url";
	aad: "obsidian-yandex-disk-sync:filename";
}

/** Strict hardened manifest. Unknown algorithms must block all remote writes. */
export interface EncryptionManifest {
	format: typeof ENCRYPTION_MANIFEST_FORMAT;
	profileId: "hardened";
	state: EncryptionManifestState;
	revision: number;
	salt: string;
	verifier: string;
	kdf: EncryptionManifestKdfParams;
	keySchedule: EncryptionManifestKeyScheduleParams;
	cipher: EncryptionManifestCipherParams;
	filenameCipher: EncryptionManifestFilenameCipherParams;
	updatedAt: number;
	updatedBy: string;
	transition?: EncryptionTransitionDescriptor;
}

export type RemoteEncryptionManifest = EncryptionManifest;

// ============================================================================
// Synchronization index
// ============================================================================

export const CURRENT_INDEX_FORMAT = "sync-index" as const;

/** Frozen user selection; replacement never widens ordinary sync filters. */
export interface EncryptionReplacementScope {
	hiddenPatternMode?: "explicit";
	syncPatterns: string[];
	excludePatterns: string[];
	syncDotObsidian: boolean;
	configDir: string;
}

/** One raw subtree or uncovered file, never the storage root. */
export interface RecursiveDeleteAction {
	path: string;
	kind: "file" | "dir";
}

/** Durable authority understood without the obsolete encryption key. */
export interface EncryptionReplacement {
	sourceEpoch: string;
	targetEpoch: string;
	scope: EncryptionReplacementScope;
	preservedRawPaths: string[];
	deletions: RecursiveDeleteAction[];
}

/** Survives maintenance so offline devices cannot replay the discarded epoch. */
export interface EncryptionEpochAdoption {
	kind: "encryption-replacement";
	operationId: string;
	initiatedBy: string;
	scope: EncryptionReplacementScope;
	preservedRawPaths: string[];
}

/** One reserved physical overwrite. It is not a published file or a FIFO receipt. */
export interface UploadIntent {
	id: string;
	path: string;
	/** Null combines older uncertain writes. Preserve both sides on any subsequent divergence. */
	sha256: string | null;
	revision: number;
	deviceId: string;
	seq: number;
}

/** A completed synchronous PUT can be retired only after its content wins the locked merge. */
export type UploadRetirement = UploadIntent & { written?: true };

export interface SyncIndex {
	uploadIntents?: UploadIntent[];
	/** Stable artifact marker; causal revisions are stored separately. */
	format: typeof CURRENT_INDEX_FORMAT;
	/** Causal generation replaced by explicit Force or authoritative encryption */
	epoch: string;
	/** Monotonic revision of the authoritative remote index */
	revision: number;
	/** Last synchronization time (timestamp) */
	lastSyncTime: number;
	/** Device ID that created the index */
	deviceId: string;
	/** File map: path -> metadata */
	files: Record<string, FileMetadata>;
	/** Folder deletion markers keyed by normalized folder path */
	folderTombstones: Record<string, FolderTombstone>;
	/** Pending logical moves keyed by mutation ID */
	moves: Record<string, IndexMove>;
	/** Highest contiguous mutation sequence accepted for each device */
	appliedMutationSeq: Record<string, number>;
	/** Distributed encryption maintenance owned through the index transaction */
	maintenance?: IndexMaintenance;
	epochAdoption?: EncryptionEpochAdoption;
}

export interface IndexMaintenanceCleanupAction {
	/** Raw physical path that belongs to the obsolete encryption mode */
	path: string;
	/** Immutable server fingerprint captured before the transition commit */
	expectedFingerprint: string;
}

export interface EncryptionIndexMaintenance {
	/** Globally unique transition identifier */
	id: string;
	/** Maintenance operation kind */
	kind: "enable" | "disable" | "rotate";
	/** Durable phase used for crash recovery */
	phase: EncryptionTransitionPhase;
	/** Installation that acquired the distributed transition ownership */
	initiatedBy: string;
	/** Canonical revision observed before maintenance started */
	sourceRevision: number;
	/** Canonical revision that switched authority to the target mode */
	targetRevision: number | null;
	/** Source encryption mode */
	source: EncryptionModeDescriptor;
	/** Target encryption mode */
	target: EncryptionModeDescriptor;
	/** Guarded cleanup work that any target-capable device may resume */
	cleanup: IndexMaintenanceCleanupAction[];
	/** Absent on historical guarded transitions; never inferred on load. */
	replacement?: EncryptionReplacement;
}

/** Explicit replacement authority, independent from encryption transitions. */
export interface ForceIndexMaintenance extends Omit<
	EncryptionIndexMaintenance,
	"kind" | "phase"
> {
	kind: "force";
	phase: "prepared" | "applying" | "cleanup";
	direction: "from_local" | "from_remote";
	sourceDigest: string;
}

export type IndexMaintenance =
	EncryptionIndexMaintenance | ForceIndexMaintenance;

/**
 * Device-local causal baseline. It is deliberately not shaped as a canonical
 * index: reading remote state must not advance what this installation has
 * fully observed and applied.
 */
export interface RemoteStorageScope {
	remotePath: string;
	rootResourceId: string;
}

/** Physical PUT receipt. It never grants permission to resend the body. */
export interface PendingUpload extends RemoteStorageScope {
	/** Disk explicitly returned 202. A transport interruption has no such receipt. */
	accepted?: true;
	/** Legacy metadata. An operation status never authorizes a retry. */
	providerOperationId?: string;
	id: string;
	deviceId: string;
	operationId: string;
	epoch: string | null;
	kind: "file" | "index" | "manifest" | "archive";
	path: string;
	rawSha256: string;
	mutation: {
		path: string;
		sha256: string;
		baselineSha256: string | null;
		size: number;
	} | null;
}

export interface LocalSyncState {
	/** Exact reservations this device can retire in its bound root and observed epoch. */
	uploadRetirements?: RemoteStorageScope & {
		epoch: string;
		entries: UploadRetirement[];
	};
	/** Legacy hidden paths awaiting reconciliation. A hash can identify unchanged local bytes only. */
	unverifiedHiddenPaths?: Record<string, string | null>;
	/** Device-local progress of an interrupted authoritative receive. */
	replacementReceive?: LocalReplacementReceive;
	/** Physical root that owns this device's causal history. */
	remoteScope: RemoteStorageScope | null;
	/** Installation identifier that owns pending FIFO sequences */
	deviceId: string;
	/** Canonical epoch last fully applied on this installation */
	observedEpoch: string | null;
	/** Canonical revision last fully applied on this installation */
	observedRevision: number;
	/** Last successful local reconciliation time */
	lastSyncTime: number;
	/** Per-path plaintext baselines and canonical causal metadata */
	files: Record<string, FileMetadata>;
	/** Folder tombstones last observed by this installation */
	folderTombstones: Record<string, FolderTombstone>;
	/** Next sequence reserved for a new local mutation */
	nextMutationSeq: number;
}

export interface LocalReplacementReceive {
	operationId: string;
	epoch: string;
	scope: EncryptionReplacementScope;
	initial: Record<string, string>;
	applied: Record<string, string>;
	watcherBoundary: Record<string, string>;
}

export interface FileMetadata {
	/** Relative file path */
	path: string;
	/** SHA256 hash of content */
	sha256: string;
	/** File size in bytes */
	size: number;
	/** Modification time (timestamp) */
	mtime: number;
	/** Last sync time for this file */
	syncedAt: number;
	/**
	 * Server-side modification time of the remote resource (Yandex Disk
	 * `resource.modified`). Stored separately from `mtime` (which is the local
	 * filesystem mtime) so remote-side change detection can compare server
	 * timestamps against server timestamps, avoiding clock skew between devices
	 * and the different semantics of local vs server mtime.
	 * undefined for entries written by older plugin versions or rebuilt from
	 * a fresh local index; consumers must fall back to the legacy mixed-clock
	 * comparison logic in that case.
	 */
	remoteMtime?: number;
	/** Server content fingerprint used for guarded cleanup */
	remoteFingerprint?: string;
	/** Soft delete flag */
	deleted?: boolean;
	/** Deletion time (timestamp) */
	deletedAt?: number;
	/** Folder tombstone that caused this derived file deletion */
	deletedByFolder?: string;
	/** Device ID that last modified the file */
	lastModifiedBy?: string;
	/** Device-local mutation sequence that produced this logical state */
	mutationSeq?: number;
	/** Remote index revision that last changed this entry */
	changedRevision?: number;
	/** Revision visible to the device when this change was created */
	baseRevision?: number;
}

export interface FolderTombstone {
	/** Normalized folder path */
	path: string;
	/** Deletion timestamp for diagnostics only */
	deletedAt: number;
	/** Revision that accepted the deletion */
	changedRevision: number;
	/** Revision visible to the deleting device */
	baseRevision: number;
	/** Device that created the deletion */
	lastModifiedBy: string;
	/** Device-local mutation sequence that created the deletion */
	mutationSeq?: number;
}

export interface IndexMove {
	/** Stable mutation identifier */
	id: string;
	/** Source path */
	fromPath: string;
	/** Destination path */
	toPath: string;
	/** Whether the moved resource is a file or folder */
	kind: "file" | "folder";
	/** Revision visible when the move was created */
	baseRevision: number;
	/** Revision that accepted the move */
	changedRevision: number;
	/** Whether the physical move is still pending */
	pending: boolean;
	/** Device that created the move */
	lastModifiedBy: string;
	/** Device-local mutation sequence shared by all children of this move */
	mutationSeq?: number;
}

export type PendingMutationType =
	"put" | "noop" | "delete-file" | "delete-folder" | "move";

export interface PendingMutation {
	/** Globally unique, stable mutation identifier */
	id: string;
	/** Monotonic sequence scoped to the originating device */
	seq: number;
	/** Canonical epoch in which this mutation was created */
	epoch: string | null;
	/** Mutation kind */
	type: PendingMutationType;
	/** Revision visible when the local event occurred, or null on first sync */
	baseRevision: number | null;
	/** Source or affected path */
	path: string;
	/** Destination path for move mutations */
	targetPath?: string;
	/** Resource kind for move mutations */
	resourceKind?: "file" | "folder";
	/** Plaintext content hash for put mutations */
	sha256?: string;
	/** Last confirmed local hash before the put changed the in-memory entry */
	baselineSha256?: string;
	/** Creation timestamp for diagnostics and FIFO ordering */
	createdAt: number;
}

export type PendingPhysicalActionType =
	"delete-local" | "delete-remote" | "move-remote" | "guarded-cleanup";

export type PendingPhysicalActionOrigin =
	| "exact-delete"
	| "folder-delete"
	| "move"
	| "rejected-upload"
	| "encryption-cleanup"
	| "force-reset";

/**
 * Durable local work that must happen after its canonical intent is committed.
 */
export interface PendingPhysicalAction {
	/** Stable identifier used for idempotent retries */
	id: string;
	/** Physical operation kind */
	type: PendingPhysicalActionType;
	/** Canonical epoch that authorized this action */
	epoch: string | null;
	/** Logical operation that created this physical work */
	origin: PendingPhysicalActionOrigin;
	/** Source or affected logical path */
	path: string;
	/** Destination logical path for move operations */
	targetPath?: string;
	/** Parent logical mutation for a multi-file folder operation */
	parentMutationId?: string;
	/** Canonical revision that authorized this action */
	canonicalRevision: number;
	/** Server fingerprint required by guarded cleanup */
	expectedFingerprint?: string;
	/** Canonical file revision that authorized a destructive action */
	expectedChangedRevision?: number;
	/** Target fingerprint used to verify a completed move */
	expectedTargetFingerprint?: string;
	/** Plaintext baseline used to decide whether local backup is required */
	baselineSha256?: string;
	/** Creation timestamp used to retain FIFO ordering */
	createdAt: number;
}

export function createSyncEpoch(): string {
	const uuid = window.crypto?.randomUUID?.();
	if (uuid) {
		return uuid;
	}
	return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

export function createEmptyIndex(
	deviceId: string,
	epoch = createSyncEpoch(),
): SyncIndex {
	return {
		format: CURRENT_INDEX_FORMAT,
		epoch,
		revision: 0,
		lastSyncTime: 0,
		deviceId,
		files: createSafeRecord(),
		folderTombstones: createSafeRecord(),
		moves: createSafeRecord(),
		appliedMutationSeq: createSafeRecord(),
	};
}

export function createEmptyLocalState(deviceId: string): LocalSyncState {
	return {
		remoteScope: null,
		deviceId,
		observedEpoch: null,
		observedRevision: 0,
		lastSyncTime: 0,
		files: createSafeRecord(),
		folderTombstones: createSafeRecord(),
		nextMutationSeq: 1,
	};
}

// ============================================================================
// Synchronization state
// ============================================================================

export type SyncStatus =
	| "idle"
	| "syncing"
	| "error"
	| "paused"
	| "offline"
	| "initializing"
	| "migration-required"
	| "encryption-required";

export type SyncSessionKind = "full" | "force" | "realtime" | "maintenance";

export type SyncPhase =
	| "preparing-local"
	| "queued"
	| "validating"
	| "checking-remote"
	| "loading-index"
	| "scanning-local"
	| "scanning-remote"
	| "analyzing"
	| "creating-folders"
	| "applying"
	| "saving-index"
	| "cleanup"
	| "finalizing";

export interface SyncProgress {
	/** Number of completed work items in the current determinate phase. */
	completed: number;
	/** Total work items known for the current determinate phase. */
	total: number;
}

export interface SyncState {
	retry?: RetryProgress;
	failure?: FailureSummary;
	/** Current synchronization status */
	status: SyncStatus;
	/** Error message (if any) */
	errorMessage?: string;
	/** Last fully settled successful full, Force or realtime exchange time. */
	lastSyncTime?: number;
	/** Non-persisted result of the last represented session. */
	lastOutcome?: "success" | "deferred" | "error";
	/** Coordinator session currently represented by the UI. */
	sessionId?: string;
	/** Kind of coordinator session represented by the UI. */
	sessionKind?: SyncSessionKind;
	/** Stable machine-readable phase for presentation and diagnostics. */
	phase?: SyncPhase;
	/** Wall-clock time when the represented activity was requested. */
	startedAt?: number;
	/** Determinate progress, present only when the work-item total is known. */
	progress?: SyncProgress;
	/** Current operation description */
	currentOperation?: string;
}

export const INITIAL_SYNC_STATE: SyncState = {
	status: "idle",
};

// ============================================================================
// Synchronization operations
// ============================================================================

export type SyncAction =
	| "upload"
	| "download"
	| "delete_remote"
	| "delete_local"
	| "conflict"
	| "none";

export type SyncCausalOrigin =
	"new-local-operation" | "apply-canonical" | "physical-repair";

export interface SyncOperation {
	/** Operation type */
	action: SyncAction;
	/** File path */
	path: string;
	/** Operation reason */
	reason: string;
	/** Local metadata (if available) */
	localMeta?: FileMetadata;
	/** Remote metadata (if available) */
	remoteMeta?: FileMetadata;
	/** Plaintext SHA-256 of the published version selected by full sync. */
	expectedDownloadSha256?: string;
	/** Recheck the listed physical identity before restoring a folder survivor. */
	requireStableDownload?: boolean;
	/** Published deletion observed when selecting a physical descendant for recovery. */
	folderSurvivor?: {
		epoch: string;
		parent: string;
		folderRevision: number;
		fileRevision?: number;
		sha256: string;
	};
	/** Folder tombstone responsible for the selected operation. */
	folderTombstonePath?: string;
	/** Causal source used to decide whether canonical metadata may be changed. */
	causalOrigin?: SyncCausalOrigin;
}

export interface SyncResult {
	/** This run stopped only to await accepted, owned file uploads. */
	awaitingUpload?: true;
	/** The last receipt cleared after watcher preparation skipped queued work. */
	retryAfterReceipt?: true;
	/** Work retained after a verified concurrent change; not an error or a completed reconciliation. */
	deferred?: boolean;
	/** Exact event signatures covered by a completed replacement receive. */
	settledWatcherEvents?: Record<string, string>;
	failure?: FailureSummary;
	/** Original failure is internal and is never passed to presentation or persistence. */
	failureCause?: OperationFailure;
	/** Whether synchronization completed successfully */
	success: boolean;
	/** Number of uploaded files */
	uploaded: number;
	/** Number of downloaded files */
	downloaded: number;
	/** Number of deleted files */
	deleted: number;
	/** Number of conflicts */
	conflicts: number;
	/** Errors (if any) */
	errors: SyncError[];
	/** Synchronization start time */
	startTime: number;
	/** Synchronization end time */
	endTime: number;
	/** Whether this full run accepted a replacement canonical epoch */
	epochAdopted?: boolean;
	/** A Force replacement became authoritative; rollback is no longer valid. */
	replacementCommitted?: boolean;
}

export interface SyncError {
	failure?: FailureSummary;
	/** Original failure is internal and is never passed to presentation or persistence. */
	failureCause?: OperationFailure;
	/** File path */
	path: string;
	/** Operation that caused the error */
	operation: SyncAction;
	/** Error message */
	message: string;
	/** Error code (if available) */
	code?: string;
}

// ============================================================================
// Yandex Disk API types
// ============================================================================

export interface YandexResource {
	path: string;
	type: "file" | "dir";
	name: string;
	created: string;
	modified: string;
	size?: number;
	mime_type?: string;
	/** MD5 hash of the resource content (Yandex Disk, present for files) */
	md5?: string;
	sha256?: string;
	resource_id?: string;
	revision?: number;
	file?: string;
	_embedded?: YandexResourceList;
}

export interface YandexResourceList {
	total: number;
	limit: number;
	offset: number;
	path: string;
	sort: string;
	items: YandexResource[];
}

export interface YandexUploadLink {
	method: string;
	href: string;
	templated: boolean;
	operation_id?: string;
}

export interface YandexDownloadLink {
	method: string;
	href: string;
	templated: boolean;
}

export interface YandexError {
	error: string;
	description: string;
	message?: string;
	reason?: string;
}

// ============================================================================
// Backup management
// ============================================================================

export interface BackupInfo {
	/** Backup filename (e.g., backup_2026-01-25_14-30-00.zip) */
	name: string;
	/** Date created, parsed from filename */
	created: Date;
	/** File size in bytes */
	size: number;
	/** Full path on Yandex Disk */
	remotePath: string;
}
