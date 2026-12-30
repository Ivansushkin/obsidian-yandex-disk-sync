import type {
	EncryptionEpochAdoption,
	EncryptionReplacement,
	EncryptionReplacementScope,
	YandexDiskSyncSettings,
} from "../types";
import { sameIndexValue } from "../sync/canonical/transaction-rules";
import { InvalidCurrentIndexError } from "../sync/canonical/errors";
import {
	hasHiddenSegment,
	isProtectedPath,
	isVaultTrashPath,
	normalizePath,
	shouldSyncFile,
} from "../utils/path-utils";
import { isJsonRecord } from "../utils/record-utils";

/** Validate local-only progress before it can authorize replacement mutations. */
export function validateLocalReplacementReceive(value: unknown): void {
	if (
		!isJsonRecord(value) ||
		Object.keys(value).sort().join() !==
			"applied,epoch,initial,operationId,scope,watcherBoundary" ||
		typeof value.operationId !== "string" ||
		!value.operationId ||
		typeof value.epoch !== "string" ||
		!value.epoch ||
		!validScope(value.scope)
	) {
		throw new InvalidCurrentIndexError(
			"local replacement",
			"invalid receive receipt",
		);
	}
	for (const key of ["initial", "applied"] as const) {
		const hashes = value[key];
		if (
			!isJsonRecord(hashes) ||
			Object.entries(hashes).some(
				([path, hash]) =>
					!validPaths([path]) ||
					isProtectedPath(path) ||
					typeof hash !== "string" ||
					!/^[a-f0-9]{64}$/.test(hash),
			)
		) {
			throw new InvalidCurrentIndexError(
				"local replacement",
				"invalid local hashes",
			);
		}
	}
	if (
		!isJsonRecord(value.watcherBoundary) ||
		Object.values(value.watcherBoundary).some(
			(signature) => typeof signature !== "string",
		)
	) {
		throw new InvalidCurrentIndexError(
			"local replacement",
			"invalid watcher boundary",
		);
	}
}

const HIDDEN_EXCLUSIONS = [".*", ".*/**", "**/.*", "**/.*/**"];

/** Resume an older selection only if the new local choice merely excludes hidden paths. */
export function canResumeSelection(
	saved: EncryptionReplacementScope,
	current: EncryptionReplacementScope,
): boolean {
	return (
		sameIndexValue(saved, current) ||
		(!current.hiddenPatternMode &&
			!current.syncDotObsidian &&
			sameIndexValue(
				{
					...saved,
					syncDotObsidian: false,
					excludePatterns: [
						...saved.excludePatterns,
						...HIDDEN_EXCLUSIONS,
					],
				},
				current,
			))
	);
}

/** Keep implicit exclusions only for legacy selections that cannot opt in by pattern. */
export function freezeSelection(
	settings: YandexDiskSyncSettings,
	configDir: string,
): EncryptionReplacementScope {
	const explicit = settings.hiddenPatternMode === "explicit";
	return {
		...(explicit ? { hiddenPatternMode: "explicit" as const } : {}),
		configDir,
		syncPatterns: [...settings.syncPatterns],
		excludePatterns:
			explicit || settings.syncHiddenFiles
				? [...settings.excludePatterns]
				: [...settings.excludePatterns, ...HIDDEN_EXCLUSIONS],
		syncDotObsidian: settings.syncHiddenFiles,
	};
}

/** Undo only the dot exclusions appended by freezeSelection, preserving the user's own filters. */
export function restoreForceSelection(scope: EncryptionReplacementScope) {
	const excludePatterns = scope.excludePatterns.slice();
	if (!scope.hiddenPatternMode && !scope.syncDotObsidian) {
		if (
			!sameIndexValue(
				excludePatterns.slice(-HIDDEN_EXCLUSIONS.length),
				HIDDEN_EXCLUSIONS,
			)
		) {
			throw new Error(
				"Cannot restore an unverified hidden file selection",
			);
		}
		excludePatterns.splice(-HIDDEN_EXCLUSIONS.length);
	}
	return {
		hiddenPatternMode: scope.hiddenPatternMode ?? ("legacy" as const),
		syncHiddenFiles: scope.syncDotObsidian,
		hiddenSyncPromptPending: false,
		syncPatterns: scope.syncPatterns.slice(),
		excludePatterns,
	};
}

/** Apply the same frozen selection on the owner and returning devices. */
export function isReplacementPath(
	path: string,
	scope: EncryptionReplacementScope,
): boolean {
	// Historical scopes used the boolean only for the active config folder.
	if (
		!scope.hiddenPatternMode &&
		!scope.syncDotObsidian &&
		(path === scope.configDir || path.startsWith(scope.configDir + "/"))
	) {
		return false;
	}
	return shouldSyncFile(
		path,
		scope.syncPatterns,
		scope.excludePatterns,
		!scope.hiddenPatternMode || scope.syncDotObsidian,
		scope.configDir,
		scope.hiddenPatternMode === "explicit",
	);
}

/** Skip old-codec exclusions before attempting to decode raw names. */
export function isPreservedRawPath(
	path: string,
	paths: readonly string[],
): boolean {
	return paths.some((root) => path === root || path.startsWith(`${root}/`));
}

function validPaths(value: unknown): value is string[] {
	return (
		Array.isArray(value) &&
		new Set(value).size === value.length &&
		value.every(
			(path) =>
				typeof path === "string" &&
				path.length > 0 &&
				normalizePath(path) === path &&
				!path.includes("\\") &&
				!path.includes("\0") &&
				!path.split("/").some((part) => part === "." || part === ".."),
		)
	);
}

export function validScope(
	value: unknown,
): value is EncryptionReplacementScope {
	return (
		isJsonRecord(value) &&
		Object.keys(value).sort().join() ===
			(value.hiddenPatternMode === "explicit"
				? "configDir,excludePatterns,hiddenPatternMode,syncDotObsidian,syncPatterns"
				: "configDir,excludePatterns,syncDotObsidian,syncPatterns") &&
		Array.isArray(value.syncPatterns) &&
		value.syncPatterns.every((p) => typeof p === "string") &&
		Array.isArray(value.excludePatterns) &&
		value.excludePatterns.every((p) => typeof p === "string") &&
		typeof value.syncDotObsidian === "boolean" &&
		typeof value.configDir === "string" &&
		value.configDir.length > 0
	);
}

/** Reject malformed replacement authority before it can authorize a delete. */
export function validateEncryptionReplacement(
	value: unknown,
): asserts value is EncryptionReplacement {
	if (
		!isJsonRecord(value) ||
		Object.keys(value).sort().join() !==
			"deletions,preservedRawPaths,scope,sourceEpoch,targetEpoch" ||
		typeof value.sourceEpoch !== "string" ||
		!value.sourceEpoch ||
		typeof value.targetEpoch !== "string" ||
		!value.targetEpoch ||
		value.sourceEpoch === value.targetEpoch ||
		!validScope(value.scope) ||
		!validPaths(value.preservedRawPaths) ||
		!Array.isArray(value.deletions) ||
		!value.deletions.every(
			(entry) =>
				isJsonRecord(entry) &&
				Object.keys(entry).sort().join() === "kind,path" &&
				validPaths([entry.path]) &&
				!isProtectedPath(entry.path as string) &&
				(entry.kind === "file" || entry.kind === "dir") &&
				!isPreservedRawPath(
					entry.path as string,
					value.preservedRawPaths as string[],
				) &&
				!(value.preservedRawPaths as string[]).some((path) =>
					path.startsWith(`${entry.path as string}/`),
				),
		)
	) {
		throw new InvalidCurrentIndexError(
			"maintenance.replacement",
			"invalid replacement authority",
		);
	}
	const actions = value.deletions as { path: string }[];
	if (
		actions.some((entry, index) =>
			actions.some(
				(other, position) =>
					position !== index &&
					(entry.path === other.path ||
						entry.path.startsWith(`${other.path}/`)),
			),
		)
	) {
		throw new InvalidCurrentIndexError(
			"maintenance.replacement",
			"overlapping deletion authority",
		);
	}
}

/** Validate the stable receipt independently of an active maintenance record. */
export function validateEncryptionEpochAdoption(
	value: unknown,
): asserts value is EncryptionEpochAdoption {
	if (
		!isJsonRecord(value) ||
		Object.keys(value).sort().join() !==
			"initiatedBy,kind,operationId,preservedRawPaths,scope" ||
		value.kind !== "encryption-replacement" ||
		typeof value.operationId !== "string" ||
		!value.operationId ||
		typeof value.initiatedBy !== "string" ||
		!value.initiatedBy ||
		!validScope(value.scope) ||
		!validPaths(value.preservedRawPaths)
	) {
		throw new InvalidCurrentIndexError(
			"epochAdoption",
			"invalid encryption replacement receipt",
		);
	}
}

/** A restricted selection can strand late hidden files under the previous key. */
export function mayExcludeHiddenFiles(
	scope: EncryptionReplacementScope,
): boolean {
	return (
		!scope.syncDotObsidian ||
		!!scope.excludePatterns.length ||
		(!!scope.syncPatterns.length && !scope.syncPatterns.includes("**"))
	);
}

/** Excluded user files under the old key would be unreadable after a later hidden-file opt-in. */
export function isHiddenUserFile(
	path: string,
	scope: EncryptionReplacementScope,
): boolean {
	return (
		(hasHiddenSegment(path) || path.startsWith(scope.configDir + "/")) &&
		shouldSyncFile(path, [], [], true, scope.configDir)
	);
}

/** Prove complete filter coverage conservatively before deleting a whole directory. */
export function isReplacementSubtree(
	path: string,
	scope: EncryptionReplacementScope,
): boolean {
	const inside = (child: string, parent: string) =>
		child === parent || child.startsWith(`${parent}/`);
	const included =
		scope.syncPatterns.length === 0 ||
		scope.syncPatterns.some((pattern) => {
			if (pattern === "**") {
				return true;
			}
			if (!pattern.endsWith("/**")) {
				return false;
			}
			const prefix = pattern.slice(0, -3);
			return !prefix.includes("*") && inside(path, prefix);
		});
	if (
		isVaultTrashPath(path) ||
		!included ||
		// The general glob may leave hidden children outside a partially selected tree.
		(scope.hiddenPatternMode === "explicit" && !scope.syncDotObsidian) ||
		(!scope.syncDotObsidian &&
			(inside(path, scope.configDir) || inside(scope.configDir, path)))
	) {
		return false;
	}
	return !scope.excludePatterns.some((pattern) => {
		const wildcard = pattern.indexOf("*");
		if (wildcard < 0) {
			return inside(pattern, path) || inside(path, pattern);
		}
		const prefix = pattern.slice(0, wildcard);
		return (
			!prefix ||
			`${path}/`.startsWith(prefix) ||
			prefix.startsWith(`${path}/`)
		);
	});
}

/** Revocation is terminal for this invocation; only a later session may resume it. */
export class EncryptionReplacementRevokedError extends Error {}
