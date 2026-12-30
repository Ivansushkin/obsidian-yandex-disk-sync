import type {
	PendingPhysicalAction,
	SyncIndex,
	YandexResource,
} from "../../types";
import {
	getPhysicalResourceFingerprint,
	matchesPhysicalResourceFingerprint,
} from "../../utils/resource-fingerprint";
import { getRecordValue } from "../../utils/record-utils";

export type PhysicalDeleteFingerprintDecision =
	"match" | "missing-expected" | "missing-current" | "mismatch";

/** Decide once per fresh snapshot whether to execute, retain or retire the deletion. */
export function classifyPhysicalDelete(
	action: PendingPhysicalAction,
	canonical: SyncIndex,
): "authorized" | "deferred" | "cancelled" {
	if (action.epoch !== canonical.epoch) {
		return "cancelled";
	}
	// A pending MOVE owns its source until the destination is verified.
	if (
		Object.values(canonical.moves).some(
			(move) =>
				move.pending &&
				(action.path === move.fromPath ||
					(move.kind === "folder" &&
						action.path.startsWith(move.fromPath + "/"))),
		)
	) {
		return "deferred";
	}
	const metadata = getRecordValue(canonical.files, action.path);
	if (action.origin === "force-reset" && metadata === undefined) {
		return "authorized";
	}
	if (action.origin === "rejected-upload" && action.targetPath) {
		if (metadata !== undefined) {
			return "cancelled";
		}
		const target = getRecordValue(canonical.files, action.targetPath);
		if (target === undefined) {
			return action.type === "delete-remote" ? "deferred" : "cancelled";
		}
		return !target.deleted &&
			(action.baselineSha256 === undefined ||
				target.sha256 === action.baselineSha256)
			? "authorized"
			: "cancelled";
	}
	return metadata?.deleted === true ? "authorized" : "cancelled";
}

/**
 * Classify a destructive guard against current Yandex resource metadata.
 * Persisted legacy fingerprints may refer to any server identity field.
 */
export function classifyPhysicalDeleteResource(
	expectedFingerprint: string | undefined,
	resource: YandexResource | null,
): PhysicalDeleteFingerprintDecision {
	if (!expectedFingerprint) {
		return "missing-expected";
	}
	if (!getPhysicalResourceFingerprint(resource)) {
		return "missing-current";
	}
	return matchesPhysicalResourceFingerprint(expectedFingerprint, resource)
		? "match"
		: "mismatch";
}

/**
 * Require a backup whenever the current content is not proven equal to the
 * device baseline. An absent baseline is unknown, not unchanged.
 */
export function shouldBackupLocalDelete(
	currentSha256: string,
	baselineSha256: string | undefined,
): boolean {
	return baselineSha256 === undefined || currentSha256 !== baselineSha256;
}
