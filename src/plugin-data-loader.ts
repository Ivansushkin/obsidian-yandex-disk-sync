import {
	hasHiddenSegment,
	isExplicitHiddenPattern,
	normalizePath,
} from "./utils/path-utils";
import { normalizeAuthentication } from "./auth/authentication-state";
import {
	validateEncryptionReplacement,
	validateLocalReplacementReceive,
	isReplacementPath,
} from "./crypto/replacement";
import {
	validateCurrentIndexShape,
	validateUploadIntents,
} from "./sync/canonical/schema";
import { createEmptyIndex } from "./types";
import {
	assertForceRecovery,
	type ForceRecovery,
} from "./sync/workflows/force-state";
import type {
	FileMetadata,
	LocalSyncState,
	YandexDiskSyncSettings,
} from "./types";
import { UnsupportedHistoricalDataError } from "./compatibility-errors";
import {
	parseStable1xPluginData,
	type Stable1xIndex,
} from "./compatibility/stable-1x";
import {
	assertSafeTransitionPath,
	createTargetRawMapping,
	type LocalEncryptionTransition,
} from "./crypto/encryption-transition";
import {
	createSafeRecord,
	getRecordValue,
	protectRecord,
	setRecordValue,
} from "./utils/record-utils";

interface PersistedPluginData {
	format?: unknown;
	settings?: Partial<YandexDiskSyncSettings>;
	localState?: unknown;
	pendingMutations?: unknown;
	pendingUploads?: unknown;
	pendingPhysicalActions?: unknown;
	pendingWatcherEvents?: unknown;
	encryptionTransition?: LocalEncryptionTransition | null;
	forceRecovery?: ForceRecovery | null;
	lastSyncStats?: unknown;
}

export const PLUGIN_DATA_FORMAT = "plugin-data" as const;

export type PluginDataSource = "empty" | "current" | "stable-1x";

export interface PluginDataLoadResult<T extends PersistedPluginData> {
	source: PluginDataSource;
	data: (T & { format: typeof PLUGIN_DATA_FORMAT }) | null;
}

const CURRENT_PLUGIN_DATA_KEYS = new Set([
	"format",
	"settings",
	"localState",
	"pendingMutations",
	"pendingPhysicalActions",
	"pendingWatcherEvents",
	"encryptionTransition",
	"forceRecovery",
	"lastSyncStats",
]);

/**
 * Load current plugin data or convert the exact top-level shape persisted by
 * plaintext stable 1.0/1.1. Other unmarked data is not migrated.
 */
export function loadPluginData<T extends PersistedPluginData>(
	data: T | null | undefined,
): (T & { format: typeof PLUGIN_DATA_FORMAT }) | null {
	return loadPluginDataWithSource(data).data;
}

/** Resolve the local selection before the initial save and before any watcher or full scan. */
export function initialHiddenPatternMode(
	settings: YandexDiskSyncSettings,
	configDir: string,
	recovering: boolean,
): YandexDiskSyncSettings["hiddenPatternMode"] {
	if (
		settings.syncPatterns.some((pattern) =>
			isExplicitHiddenPattern(pattern, configDir),
		)
	) {
		return "pending";
	}
	return recovering ? "legacy" : "explicit";
}

/** A previous opt-in covered one profile, not all dotfiles. Never infer consent. */
function migrateHiddenSelection(data: PersistedPluginData): void {
	const settings = data.settings as Partial<YandexDiskSyncSettings> & {
		syncDotObsidian?: boolean;
	};
	if (
		settings.hiddenPatternMode !== undefined &&
		!["explicit", "pending", "legacy"].includes(settings.hiddenPatternMode)
	) {
		throw new UnsupportedHistoricalDataError("Invalid hidden pattern mode");
	}
	if (settings.syncHiddenFiles !== undefined) {
		if (
			typeof settings.syncHiddenFiles !== "boolean" ||
			(settings.hiddenSyncPromptPending !== undefined &&
				typeof settings.hiddenSyncPromptPending !== "boolean")
		) {
			throw new UnsupportedHistoricalDataError(
				"Invalid hidden sync setting",
			);
		}
		return;
	}
	const { syncDotObsidian, ...rest } = settings;
	data.settings = {
		...rest,
		syncHiddenFiles: false,
		hiddenSyncPromptPending: syncDotObsidian === true,
	};
	// Previous builds could acknowledge excluded canonical entries without observing their bytes.
	const state = data.localState as LocalSyncState | null;
	if (state?.files) {
		const pending = new Set<string>();
		for (const items of [
			data.pendingMutations,
			data.pendingPhysicalActions,
			data.pendingWatcherEvents,
		]) {
			if (!Array.isArray(items)) {
				continue;
			}
			for (const item of items as unknown[]) {
				if (isRecord(item)) {
					for (const path of [item.path, item.targetPath]) {
						if (typeof path === "string") {
							pending.add(path);
						}
					}
				}
			}
		}
		const unverifiedHiddenPaths = createSafeRecord<string | null>();
		const files = protectRecord({ ...state.files });
		const bound =
			state.observedEpoch &&
			state.remoteScope &&
			state.deviceId &&
			state.deviceId === settings.deviceId;
		for (const path of Object.keys(state.files)) {
			if (!hasHiddenSegment(path) || pending.has(path)) {
				continue;
			}
			const file = state.files[path];
			const hash =
				file?.path === path &&
				!file.deleted &&
				typeof file.sha256 === "string" &&
				/^[a-f0-9]{64}$/.test(file.sha256)
					? file.sha256
					: null;
			// Only this installation's own published PUT or completed Force proves a prior local file.
			const seq = file?.mutationSeq;
			const publishedHere =
				bound &&
				file &&
				hash &&
				file.lastModifiedBy === state.deviceId &&
				file.changedRevision !== undefined &&
				file.changedRevision > 0 &&
				file.changedRevision <= state.observedRevision &&
				(seq === 0
					? file.baseRevision === 0 && file.changedRevision === 1
					: seq !== undefined &&
						seq > 0 &&
						seq < state.nextMutationSeq);
			setRecordValue(
				unverifiedHiddenPaths,
				path,
				publishedHere ? null : hash,
			);
			if (!publishedHere) {
				delete files[path];
			}
		}
		if (Object.keys(unverifiedHiddenPaths).length) {
			data.localState = { ...state, unverifiedHiddenPaths, files };
		}
	}
}

/** Convert recognized stable data while reporting its source format. */
export function loadPluginDataWithSource<T extends PersistedPluginData>(
	data: T | null | undefined,
): PluginDataLoadResult<T> {
	if (data == null) {
		return { source: "empty", data: null };
	}
	if (typeof data !== "object" || Array.isArray(data)) {
		throw new UnsupportedHistoricalDataError(
			"Plugin data root must be a recognized object",
		);
	}
	if (data.format === PLUGIN_DATA_FORMAT) {
		if (!("forceRecovery" in data)) {
			data = { ...data, forceRecovery: null };
		}
		const force = data.forceRecovery as unknown;
		if (isRecord(force) && !("completion" in force)) {
			data = {
				...data,
				forceRecovery: {
					...force,
					completion: null,
				} as unknown as ForceRecovery,
			};
		}
		try {
			assertForceRecovery(data.forceRecovery);
		} catch {
			throw new UnsupportedHistoricalDataError(
				"Current Force recovery is invalid",
			);
		}
		if (
			isRecord(data.localState) &&
			(!("remoteScope" in data.localState) ||
				Array.isArray(data.localState.unverifiedHiddenPaths))
		) {
			data = {
				...data,
				localState: { remoteScope: null, ...data.localState },
			};
		}
		const expectedKeys = new Set(CURRENT_PLUGIN_DATA_KEYS);
		if ("pendingUploads" in data) {
			expectedKeys.add("pendingUploads");
			assertPendingUploads(data.pendingUploads, data.settings?.deviceId);
		}
		if (!("lastSyncStats" in data)) {
			expectedKeys.delete("lastSyncStats");
		}
		assertExactKeys(data, expectedKeys, "current plugin data");
		assertCurrentEncryptionState(data);
		const current = { ...data };
		delete current.lastSyncStats;
		migrateHiddenSelection(current);
		return {
			source: "current",
			data: current as T & { format: typeof PLUGIN_DATA_FORMAT },
		};
	}
	if (data.format !== undefined || "schemaVersion" in data) {
		throw new UnsupportedHistoricalDataError(
			"Plugin data uses an unsupported historical format",
		);
	}
	const stable = parseStable1xPluginData(data);
	const settings: Partial<YandexDiskSyncSettings> = { ...stable.settings };
	settings.encryptionProfileId = null;
	const converted = {
		format: PLUGIN_DATA_FORMAT,
		settings,
		localState: convertStable1xBaseline(
			stable.localIndex,
			stable.settings.deviceId,
		),
		pendingMutations: [],
		pendingPhysicalActions: [],
		pendingWatcherEvents: [],
		encryptionTransition: null,
		forceRecovery: null,
	} as T & { format: typeof PLUGIN_DATA_FORMAT };
	migrateHiddenSelection(converted);
	return {
		source: "stable-1x",
		data: converted,
	};
}

function convertStable1xBaseline(
	value: Stable1xIndex | null,
	deviceId: string,
): LocalSyncState {
	const files = createSafeRecord<FileMetadata>();
	for (const [path, metadata] of Object.entries(value?.files ?? {})) {
		setRecordValue(files, path, {
			path,
			sha256: metadata.sha256,
			size: metadata.size,
			mtime: metadata.mtime,
			syncedAt: metadata.syncedAt,
			deleted: metadata.deleted,
			deletedAt: metadata.deletedAt,
			lastModifiedBy: metadata.lastModifiedBy,
		});
	}
	return {
		deviceId,
		remoteScope: null,
		observedEpoch: null,
		observedRevision: 0,
		lastSyncTime: value?.lastSyncTime ?? 0,
		files,
		folderTombstones: {},
		nextMutationSeq: 1,
	};
}

function assertCurrentEncryptionState(data: PersistedPluginData): void {
	const settings = data.settings;
	if (!settings || typeof settings !== "object") {
		throw new UnsupportedHistoricalDataError(
			"Current settings are missing",
		);
	}
	try {
		normalizeAuthentication(settings);
	} catch {
		throw new UnsupportedHistoricalDataError(
			"Current authorization state is invalid",
		);
	}
	if (
		(settings.manualSyncRequired !== undefined &&
			typeof settings.manualSyncRequired !== "boolean") ||
		(settings.manualAuthorizationConfirmed !== undefined &&
			typeof settings.manualAuthorizationConfirmed !== "boolean")
	) {
		throw new UnsupportedHistoricalDataError(
			"Invalid manual sync admission state",
		);
	}
	const encryptedSettingsInvalid =
		settings.enableEncryption === true &&
		(settings.encryptionProfileId !== "hardened" ||
			typeof settings.encryptionSalt !== "string" ||
			settings.encryptionSalt.length === 0 ||
			(settings.encryptionPassword !== null &&
				(typeof settings.encryptionPassword !== "string" ||
					settings.encryptionPassword.length === 0)) ||
			!Number.isSafeInteger(settings.encryptionRevision) ||
			(settings.encryptionRevision ?? 0) <= 0);
	const plaintextSettingsInvalid =
		settings.enableEncryption === false &&
		(settings.encryptionProfileId !== null ||
			settings.encryptionSalt !== null ||
			settings.encryptionPassword !== null ||
			settings.encryptionRevision !== null);
	if (
		typeof settings.enableEncryption !== "boolean" ||
		encryptedSettingsInvalid ||
		plaintextSettingsInvalid
	) {
		throw new UnsupportedHistoricalDataError(
			"Current encryption settings are incomplete or incoherent",
		);
	}
	for (const field of [
		"pendingMutations",
		"pendingPhysicalActions",
		"pendingWatcherEvents",
	] as const) {
		if (!Array.isArray(data[field])) {
			throw new UnsupportedHistoricalDataError(
				`Current plugin data field ${field} must be an array`,
			);
		}
	}
	if (data.localState !== null) {
		if (!isRecord(data.localState)) {
			throw new UnsupportedHistoricalDataError(
				"Current local state must be an object or null",
			);
		}
		assertExactKeys(
			data.localState,
			new Set([
				"remoteScope",
				...("uploadRetirements" in data.localState
					? ["uploadRetirements"]
					: []),
				...(data.localState.unverifiedHiddenPaths === undefined
					? []
					: ["unverifiedHiddenPaths"]),
				...(data.localState.replacementReceive === undefined
					? []
					: ["replacementReceive"]),
				"deviceId",
				"observedEpoch",
				"observedRevision",
				"lastSyncTime",
				"files",
				"folderTombstones",
				"nextMutationSeq",
			]),
			"current local state",
		);
		const names = data.localState.unverifiedHiddenPaths;
		if (
			Array.isArray(names) &&
			names.every(
				(path: unknown) =>
					typeof path === "string" && hasHiddenSegment(path),
			)
		) {
			// Older candidates retained names only. Do not invent a hash for them.
			data.localState.unverifiedHiddenPaths = Object.fromEntries(
				names.map((path) => [path, null]),
			);
		} else if (
			names !== undefined &&
			(!isRecord(names) ||
				!Object.entries(names).every(
					([path, hash]) =>
						hasHiddenSegment(path) &&
						(hash === null ||
							(typeof hash === "string" &&
								/^[a-f0-9]{64}$/.test(hash))),
				))
		) {
			throw new UnsupportedHistoricalDataError(
				"Invalid hidden migration history",
			);
		}
		if (data.localState.replacementReceive !== undefined) {
			validateLocalReplacementReceive(data.localState.replacementReceive);
		}
		if (
			!isRecord(data.localState.files) ||
			!isRecord(data.localState.folderTombstones)
		) {
			throw new UnsupportedHistoricalDataError(
				"Current local path records must be objects",
			);
		}
		protectRecord(data.localState.files);
		const scope = data.localState.remoteScope;
		if (scope !== null) {
			if (!isRecord(scope)) {
				throw new UnsupportedHistoricalDataError(
					"Invalid storage binding",
				);
			}
			assertExactKeys(
				scope,
				new Set(["remotePath", "rootResourceId"]),
				"storage binding",
			);
			if (
				typeof scope.remotePath !== "string" ||
				!scope.remotePath ||
				typeof scope.rootResourceId !== "string" ||
				!scope.rootResourceId
			) {
				throw new UnsupportedHistoricalDataError(
					"Invalid storage binding",
				);
			}
		}
		if ("uploadRetirements" in data.localState) {
			assertUploadRetirements(
				data.localState,
				settings.deviceId,
				data.pendingUploads,
			);
		}
		protectRecord(data.localState.folderTombstones);
	}
	if (data.encryptionTransition) {
		assertCurrentTransition(data.encryptionTransition);
		if (
			!settingsMatchSnapshot(
				settings,
				data.encryptionTransition.source,
			) &&
			!settingsMatchSnapshot(settings, data.encryptionTransition.target)
		) {
			throw new UnsupportedHistoricalDataError(
				"Current settings do not match either transition mode",
			);
		}
	}
}

function settingsMatchSnapshot(
	settings: Partial<YandexDiskSyncSettings>,
	snapshot: LocalEncryptionTransition["source"],
): boolean {
	return (
		settings.enableEncryption === snapshot.enabled &&
		settings.encryptionSalt === snapshot.salt &&
		settings.encryptionPassword === snapshot.password &&
		settings.encryptionRevision === snapshot.revision &&
		settings.encryptionProfileId === snapshot.profileId
	);
}

function assertCurrentTransition(transition: LocalEncryptionTransition): void {
	assertExactKeys(
		transition,
		new Set([
			"id",
			"kind",
			"phase",
			"source",
			"target",
			"sourceRawPaths",
			"targetRawByLogicalPath",
			"sourceFingerprints",
			"targetFingerprints",
			"sourceCanonicalRevision",
			"backupProof",
			...(transition.replacement !== undefined
				? ["replacement", "referenceFiles"]
				: []),
		]),
		"current encryption transition",
	);
	if (transition.replacement !== undefined) {
		validateEncryptionReplacement(transition.replacement);
		if (!isRecord(transition.referenceFiles)) {
			throw new UnsupportedHistoricalDataError(
				"Replacement reference is missing",
			);
		}
		const reference = createEmptyIndex(
			"validation",
			transition.replacement.sourceEpoch,
		);
		reference.files = transition.referenceFiles;
		validateCurrentIndexShape(
			reference as unknown as Record<string, unknown>,
		);
		if (
			Object.keys(reference.files).some(
				(path) =>
					!isReplacementPath(path, transition.replacement!.scope),
			)
		) {
			throw new UnsupportedHistoricalDataError(
				"Replacement reference exceeds its scope",
			);
		}
	}
	assertCurrentSnapshot(transition.source, "source");
	assertCurrentSnapshot(transition.target, "target");
	if (
		!transition.id ||
		!["enable", "disable", "rotate"].includes(transition.kind) ||
		![
			"prepared",
			"files-copied",
			"index-committed",
			"stable",
			"cleanup",
		].includes(transition.phase) ||
		!Number.isSafeInteger(transition.sourceCanonicalRevision) ||
		transition.sourceCanonicalRevision < 0
	) {
		throw new UnsupportedHistoricalDataError(
			"Current transition identity or phase is invalid",
		);
	}
	const modeMismatch =
		(transition.kind === "enable" &&
			(transition.source.enabled || !transition.target.enabled)) ||
		(transition.kind === "disable" &&
			(!transition.source.enabled || transition.target.enabled)) ||
		(transition.kind === "rotate" &&
			(!transition.source.enabled ||
				!transition.target.enabled ||
				(transition.target.revision ?? 0) <=
					(transition.source.revision ?? 0) ||
				transition.target.salt === transition.source.salt));
	if (modeMismatch) {
		throw new UnsupportedHistoricalDataError(
			"Current transition modes do not match its kind",
		);
	}
	if (!Array.isArray(transition.sourceRawPaths)) {
		throw new UnsupportedHistoricalDataError(
			"Current transition source paths must be an array",
		);
	}
	const sourcePaths = new Set<string>();
	for (const path of transition.sourceRawPaths) {
		assertCurrentPhysicalPath(path, "source");
		if (sourcePaths.has(path)) {
			throw new UnsupportedHistoricalDataError(
				"Current transition contains duplicate source paths",
			);
		}
		sourcePaths.add(path);
	}
	assertStringRecord(transition.sourceFingerprints, "source fingerprints");
	protectRecord(transition.sourceFingerprints);
	if (
		Object.keys(transition.sourceFingerprints).length !==
			sourcePaths.size ||
		[...sourcePaths].some(
			(path) =>
				getRecordValue(transition.sourceFingerprints, path) ===
				undefined,
		)
	) {
		throw new UnsupportedHistoricalDataError(
			"Current transition source paths require exact fingerprints",
		);
	}
	assertStringRecord(
		transition.targetRawByLogicalPath,
		"target path mapping",
	);
	protectRecord(transition.targetRawByLogicalPath);
	let targetPaths: Set<string>;
	try {
		const normalizedMapping = createTargetRawMapping(
			Object.entries(transition.targetRawByLogicalPath),
			sourcePaths,
		);
		targetPaths = new Set(Object.values(normalizedMapping));
	} catch (error) {
		throw new UnsupportedHistoricalDataError(
			error instanceof Error
				? error.message
				: "Current transition target mapping is invalid",
		);
	}
	assertStringRecord(transition.targetFingerprints, "target fingerprints");
	protectRecord(transition.targetFingerprints);
	if (
		Object.keys(transition.targetFingerprints).some(
			(path) => !targetPaths.has(path),
		)
	) {
		throw new UnsupportedHistoricalDataError(
			"Current transition has a fingerprint outside its target mapping",
		);
	}
	if (
		transition.phase !== "prepared" &&
		[...targetPaths].some(
			(path) =>
				getRecordValue(transition.targetFingerprints, path) ===
				undefined,
		)
	) {
		throw new UnsupportedHistoricalDataError(
			"Current copied transition target requires exact fingerprints",
		);
	}
	if (transition.backupProof === null) {
		return;
	}
	assertExactKeys(
		transition.backupProof,
		new Set([
			"path",
			"sha256",
			"epoch",
			"canonicalRevision",
			"localSnapshotDigest",
			"createdAt",
		]),
		"current transition backup proof",
	);
	const proof = transition.backupProof;
	if (
		!proof.path ||
		!proof.sha256 ||
		!proof.epoch ||
		!proof.localSnapshotDigest ||
		!Number.isSafeInteger(proof.canonicalRevision) ||
		proof.canonicalRevision < 0 ||
		!Number.isSafeInteger(proof.createdAt) ||
		proof.createdAt < 0
	) {
		throw new UnsupportedHistoricalDataError(
			"Current transition backup proof is invalid",
		);
	}
}

function assertCurrentSnapshot(
	snapshot: LocalEncryptionTransition["source"],
	label: string,
): void {
	assertExactKeys(
		snapshot,
		new Set(["enabled", "salt", "password", "revision", "profileId"]),
		`current transition ${label}`,
	);
	const encryptedSnapshotInvalid =
		snapshot.enabled &&
		(snapshot.profileId !== "hardened" ||
			typeof snapshot.salt !== "string" ||
			snapshot.salt.length === 0 ||
			typeof snapshot.password !== "string" ||
			snapshot.password.length === 0 ||
			!Number.isSafeInteger(snapshot.revision) ||
			(snapshot.revision ?? 0) <= 0);
	const plaintextSnapshotInvalid =
		!snapshot.enabled &&
		(snapshot.profileId !== null ||
			snapshot.salt !== null ||
			snapshot.password !== null ||
			snapshot.revision !== null);
	if (encryptedSnapshotInvalid || plaintextSnapshotInvalid) {
		throw new UnsupportedHistoricalDataError(
			`Current transition ${label} descriptor is invalid`,
		);
	}
}

function assertStringRecord(
	value: unknown,
	label: string,
): asserts value is Record<string, string> {
	if (
		!isRecord(value) ||
		Object.values(value).some(
			(entry) => typeof entry !== "string" || entry.length === 0,
		)
	) {
		throw new UnsupportedHistoricalDataError(
			`Current transition ${label} must contain non-empty strings`,
		);
	}
}

function assertCurrentPhysicalPath(
	value: unknown,
	label: string,
): asserts value is string {
	if (typeof value !== "string") {
		throw new UnsupportedHistoricalDataError(
			`Current transition ${label} path is invalid`,
		);
	}
	try {
		assertSafeTransitionPath(value, label);
	} catch (error) {
		throw new UnsupportedHistoricalDataError(
			error instanceof Error
				? error.message
				: `Current transition ${label} path is invalid`,
		);
	}
}

function assertExactKeys(
	value: object,
	expected: ReadonlySet<string>,
	label: string,
): void {
	for (const key of Object.keys(value)) {
		if (!expected.has(key)) {
			throw new UnsupportedHistoricalDataError(
				`${label} contains unsupported field ${key}`,
			);
		}
	}
	for (const key of expected) {
		if (!(key in value)) {
			throw new UnsupportedHistoricalDataError(
				`${label} is missing required field ${key}`,
			);
		}
	}
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** Only this installation's exact, inactive reservations can authorize cleanup. */
function assertUploadRetirements(
	state: Record<string, unknown>,
	deviceId: unknown,
	pending: unknown,
): void {
	const invalid = () =>
		new UnsupportedHistoricalDataError("Invalid upload retirements");
	const group = state.uploadRetirements;
	if (
		!isRecord(group) ||
		!isRecord(state.remoteScope) ||
		group.remotePath !== state.remoteScope.remotePath ||
		group.rootResourceId !== state.remoteScope.rootResourceId ||
		typeof group.epoch !== "string" ||
		!group.epoch ||
		group.epoch !== state.observedEpoch ||
		state.deviceId !== deviceId
	) {
		throw invalid();
	}
	assertExactKeys(
		group,
		new Set(["remotePath", "rootResourceId", "epoch", "entries"]),
		"upload retirements",
	);
	if (!Array.isArray(group.entries)) {
		throw invalid();
	}
	// The local completion flag has no place in a canonical upload intent.
	const entries: unknown = group.entries.map((entry: unknown) => {
		if (!isRecord(entry) || !("written" in entry)) {
			return entry;
		}
		const { written, ...intent } = entry;
		if (written !== true) {
			throw invalid();
		}
		return intent;
	});
	try {
		validateUploadIntents(entries, Number.MAX_SAFE_INTEGER);
	} catch {
		throw invalid();
	}
	const active = new Set(
		Array.isArray(pending)
			? pending.map((item: { id: string }) => item.id)
			: [],
	);
	if (
		!entries.length ||
		entries.some(
			(item) =>
				item.deviceId !== deviceId ||
				item.sha256 === null ||
				active.has(item.id),
		)
	) {
		throw invalid();
	}
}

/** Unknown fields or duplicate targets make dispatch ownership ambiguous. */
function assertPendingUploads(
	value: unknown,
	deviceId: string | undefined,
): void {
	const invalid = () =>
		new UnsupportedHistoricalDataError("Invalid pending upload");
	if (!Array.isArray(value)) {
		throw invalid();
	}
	const ids = new Set<string>();
	const operations = new Set<string>();
	const paths = new Set<string>();
	const text = (v: unknown): v is string =>
		typeof v === "string" && v.length > 0;
	const hash = (v: unknown) => text(v) && /^[a-f0-9]{64}$/.test(v);
	const path = (v: unknown): v is string =>
		text(v) &&
		normalizePath(v) === v &&
		!v.split("/").some((part) => part === "." || part === "..") &&
		!v.includes("\0");
	for (const item of value as unknown[]) {
		if (!isRecord(item)) {
			throw invalid();
		}
		assertExactKeys(
			item,
			new Set([
				"id",
				"deviceId",
				"operationId",
				"epoch",
				"remotePath",
				"rootResourceId",
				"kind",
				"path",
				"rawSha256",
				...("accepted" in item ? ["accepted"] : []),
				...("providerOperationId" in item
					? ["providerOperationId"]
					: []),
				"mutation",
			]),
			"pending upload",
		);
		if (
			!text(item.id) ||
			!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(item.id) ||
			ids.has(item.id) ||
			!text(deviceId) ||
			item.deviceId !== deviceId ||
			!text(item.operationId) ||
			!(item.epoch === null || text(item.epoch)) ||
			!path(item.remotePath) ||
			!text(item.rootResourceId) ||
			!path(item.path) ||
			!item.path.startsWith(item.remotePath + "/") ||
			paths.has(item.path) ||
			!hash(item.rawSha256) ||
			("accepted" in item &&
				(item.accepted !== true || item.kind !== "file")) ||
			!text(item.kind) ||
			!["file", "index", "manifest", "archive"].includes(item.kind)
		) {
			throw invalid();
		}
		if ("providerOperationId" in item) {
			if (
				!item.mutation ||
				!text(item.providerOperationId) ||
				!/^[-_a-zA-Z0-9]{1,512}$/.test(item.providerOperationId) ||
				operations.has(item.providerOperationId)
			) {
				throw invalid();
			}
			operations.add(item.providerOperationId);
		}
		ids.add(item.id);
		paths.add(item.path);
		const mutation = item.mutation;
		if (mutation === null) {
			continue;
		}
		if (!isRecord(mutation)) {
			throw invalid();
		}
		assertExactKeys(
			mutation,
			new Set(["path", "sha256", "baselineSha256", "size"]),
			"pending upload mutation",
		);
		if (
			item.kind !== "file" ||
			!path(mutation.path) ||
			!hash(mutation.sha256) ||
			!(
				mutation.baselineSha256 === null ||
				hash(mutation.baselineSha256)
			) ||
			typeof mutation.size !== "number" ||
			!Number.isSafeInteger(mutation.size) ||
			mutation.size < 0 ||
			!item.operationId.startsWith(deviceId + ":") ||
			!item.epoch
		) {
			throw invalid();
		}
	}
}
