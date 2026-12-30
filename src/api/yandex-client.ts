import type { CanonicalReadSession } from "../sync/canonical/manager";
import type {
	UploadJournal,
	UploadReview,
} from "../sync/local/pending-uploads";
import type { NativeRequestActivity } from "./read-transport";
/**
 * HTTP client for Yandex Disk API
 */

import { requestUrl, RequestUrlParam, RequestUrlResponse } from "obsidian";
import { md5 } from "@noble/hashes/legacy.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import type {
	YandexResource,
	YandexUploadLink,
	YandexDownloadLink,
	YandexError,
} from "../types";
import type { EncryptionCodec } from "../crypto/encryption";
import { logger } from "../utils/logger";
import {
	YandexApiError,
	UploadPendingError,
	RemoteHttpError,
	RemoteReadTimeoutError,
	RemoteReadInterruptedError,
	NetworkRequestError,
	OperationFailure,
	ConcurrentSyncChangeError,
	decideRecovery,
	withFailureContext,
	type RetryProgress,
	isRemoteReadTimeout,
} from "../errors";
export {
	YandexApiError,
	RemoteReadTimeoutError,
	isRemoteReadTimeout,
} from "../errors";
import {
	encodePathForUrl,
	isUniqueBackupPath,
	isProtectedPath,
	isRootIndexLockPath,
	normalizePath,
	joinPath,
	toLocalPath,
} from "../utils/path-utils";
import { runWithConcurrencySettled } from "../utils/semaphore";
import { computeSha256 } from "../utils/hash-utils";
import { RemoteReadTransport, type RemoteReadBudget } from "./read-transport";
import {
	getMatchingStableContentFingerprint,
	getStableContentFingerprint,
} from "../utils/resource-fingerprint";

const API_BASE_URL = "https://cloud-api.yandex.net/v1/disk";
const SYNC_INVENTORY_FIELDS = [
	"path",
	"type",
	"name",
	"created",
	"modified",
	"resource_id",
	"_embedded.total",
	"_embedded.limit",
	"_embedded.offset",
	"_embedded.items.path",
	"_embedded.items.type",
	"_embedded.items.name",
	"_embedded.items.created",
	"_embedded.items.modified",
	"_embedded.items.size",
	"_embedded.items.md5",
	"_embedded.items.sha256",
	"_embedded.items.resource_id",
].join(",");

export interface YandexClientConfig {
	token: string;
	maxRetries?: number;
	retryDelay?: number;
	readTimeoutMs?: number;
	downloadTimeoutMs?: number;
	apiReadAttemptTimeoutMs?: number;
	maxConcurrency?: number;
}

type DownloadReadBudget = RemoteReadBudget;

interface StableRawFileSnapshot {
	raw: ArrayBuffer;
	resource: YandexResource;
	fingerprint: string;
}

/** Reuse the SHA-256 verified by downloadStableRawFile, hashing only when Disk omitted it. */
export async function getVerifiedRawSha256(
	snapshot: StableRawFileSnapshot,
): Promise<string> {
	return snapshot.resource?.sha256 || computeSha256(snapshot.raw);
}

export interface StableLogicalFileSnapshot {
	content: ArrayBuffer;
	/** SHA-256 of exactly these plaintext bytes, independent of the provider fingerprint. */
	readonly sha256: string;
	resource: YandexResource;
	fingerprint: string;
	verifiedRawSha256?: string;
	verifiedRawHashAlgorithm?: "sha256" | "md5";
}

/** Check the downloaded bytes against the strongest checksum supplied by Disk. */
async function matchesResourceBytes(
	raw: ArrayBuffer,
	resource: YandexResource,
): Promise<boolean> {
	if (resource.sha256) {
		return (await computeSha256(raw)) === resource.sha256;
	}
	return (
		!resource.md5 || bytesToHex(md5(new Uint8Array(raw))) === resource.md5
	);
}

type ApiReadCategory = "manifest" | "index" | "root" | "tree" | "other";

export class YandexDiskClient {
	private token: string;
	private authenticationRejected = false;

	/** A completed API request rejected the currently configured access token. */
	hasAuthenticationRejection(): boolean {
		return this.authenticationRejected;
	}

	clearAuthenticationRejection(): void {
		this.authenticationRejected = false;
	}
	private retryCallback?: (progress?: RetryProgress) => void;

	/** Report existing backoff without opening a new session or Notice. */
	setRetryCallback(callback?: (progress?: RetryProgress) => void): void {
		this.retryCallback = callback;
	}
	private maxRetries: number;
	private retryDelay: number;
	private readonly readTimeoutMs: number;
	private readonly downloadTimeoutMs: number;
	private readonly apiReadAttemptTimeoutMs: number;
	private readonly readTransport: RemoteReadTransport;
	private readLifetime = new AbortController();
	private readsStopped = false;
	private folderCache: Set<string> = new Set();
	private encryptionService: EncryptionCodec | null = null;
	private remotePath = "";
	private uploadJournal?: UploadJournal;
	private observedRootId?: string;

	setUploadJournal(journal: UploadJournal): void {
		this.uploadJournal = journal;
	}

	/** Resolve in-flight writes before letting any workflow interpret the remote tree. */
	async recoverPendingUploads(reconcile = false): Promise<void> {
		const version = this.readConfigurationVersion;
		await this.uploadJournal?.recover(
			this.normalizeFolderObservation(this.remotePath),
			async () => {
				// This is read-only. The journal verifies the captured physical root,
				// which can differ from the pre-replacement local binding.
				this.assertUploadConfiguration(version);
			},
			reconcile,
		);
	}

	canAwaitFileUploads(): boolean {
		return this.uploadJournal?.canAwaitFileUploads() ?? false;
	}

	async inspectPendingUploads(
		assertActive: () => void,
		reconcile = false,
		read?: CanonicalReadSession,
	): Promise<UploadReview> {
		const version = this.readConfigurationVersion;
		if (!this.uploadJournal) {
			throw new UploadPendingError();
		}
		return this.uploadJournal.inspect(
			this.normalizeFolderObservation(this.remotePath),
			async () => {
				assertActive();
				this.assertUploadConfiguration(version);
			},
			reconcile,
			read,
		);
	}

	private assertUploadConfiguration(version: number): void {
		if (version !== this.readConfigurationVersion || this.readsStopped) {
			throw new RemoteReadInterruptedError();
		}
		this.assertWriteInvocation();
	}

	private readConfigurationVersion = 0;
	private writeGuard: (() => Promise<void>) | null = null;
	private readonly invocationWriteGuards = new Set<() => void>();
	private readonly nativeRequests = new Map<
		symbol,
		{ read: boolean; startedAt: number }
	>();
	private readonly nativeActivityListeners = new Set<() => void>();

	/** Observe real native occupancy without exposing URLs, credentials or request bodies. */
	getNativeRequestActivity(): NativeRequestActivity {
		let reads = 0;
		let writes = 0;
		let oldestStartedAt: number | null = null;
		for (const request of this.nativeRequests.values()) {
			if (request.read) {
				reads++;
			} else {
				writes++;
			}
			oldestStartedAt =
				oldestStartedAt === null
					? request.startedAt
					: Math.min(oldestStartedAt, request.startedAt);
		}
		return { reads, writes, oldestStartedAt };
	}

	/** Notify mobile recovery after native settlement independently of the abandoned caller. */
	onNativeActivityChange(callback: () => void): () => void {
		this.nativeActivityListeners.add(callback);
		return () => {
			this.nativeActivityListeners.delete(callback);
		};
	}

	private notifyNativeActivity(): void {
		for (const callback of this.nativeActivityListeners) {
			try {
				callback();
			} catch {
				logger.warn("Native activity observer failed");
			}
		}
	}

	/** Check storage ownership again for each physical write or retry. */
	setWriteGuard(guard: () => Promise<void>): void {
		this.writeGuard = guard;
	}

	/** Bind physical dispatch to an invocation without replacing fresh remote authority checks. */
	async withWriteGuard<T>(
		assertCurrent: () => void,
		action: () => Promise<T>,
	): Promise<T> {
		const guard = () => assertCurrent();
		this.invocationWriteGuards.add(guard);
		try {
			guard();
			const result = await action();
			guard();
			return result;
		} finally {
			this.invocationWriteGuards.delete(guard);
		}
	}

	/** Recheck synchronous lifecycle/config guards after awaited authority and before dispatch. */
	private assertWriteInvocation(): void {
		for (const guard of this.invocationWriteGuards) {
			guard();
		}
	}
	private apiReadMetrics: Record<ApiReadCategory, number> = {
		manifest: 0,
		index: 0,
		root: 0,
		tree: 0,
		other: 0,
	};
	private transportMetrics = {
		requests: 0,
		apiRequests: 0,
		uploadTransfers: 0,
		downloadTransfers: 0,
		uploadBytes: 0,
		downloadBytes: 0,
		polls: 0,
		requestMs: 0,
	};

	/** Return aggregate transport cost without URLs, headers or payloads. */
	getTransportMetrics(): Record<string, number> {
		return { ...this.transportMetrics };
	}

	constructor(config: YandexClientConfig) {
		this.token = config.token;
		this.maxRetries = config.maxRetries ?? 3;
		this.retryDelay = config.retryDelay ?? 1000;
		this.readTimeoutMs = config.readTimeoutMs ?? 60_000;
		this.downloadTimeoutMs = config.downloadTimeoutMs ?? 60_000;
		this.apiReadAttemptTimeoutMs =
			config.apiReadAttemptTimeoutMs ??
			Math.min(15_000, this.readTimeoutMs);
		this.readTransport = new RemoteReadTransport(
			(params) => this.requestNative(params),
			config.maxConcurrency ?? 20,
		);
	}

	/** Keep the native read ceiling aligned with the existing runtime setting. */
	setReadConcurrency(concurrency: number): void {
		this.readTransport.setConcurrency(concurrency);
	}

	/** Revoke queued waits and late responses without claiming native cancellation. */
	interruptReads(): void {
		this.readLifetime.abort();
		this.readLifetime = new AbortController();
	}

	/** Unload permanently closes this client's read admission. */
	stopReads(): void {
		this.readsStopped = true;
		this.interruptReads();
	}

	/**
	 * Update token
	 */
	setToken(token: string): void {
		if (this.token !== token) {
			this.authenticationRejected = false;
			this.clearFolderCache();
			this.readConfigurationVersion++;
			this.interruptReads();
		}
		this.token = token;
	}

	/**
	 * Set encryption service for transparent encryption/decryption.
	 * Pass null to disable encryption.
	 */
	setEncryptionService(service: EncryptionCodec | null): void {
		if (this.encryptionService !== service) {
			this.clearFolderCache();
			this.readConfigurationVersion++;
			this.interruptReads();
		}
		this.encryptionService = service;
	}

	/**
	 * Check whether an encryption service is currently active. Used by callers
	 * (e.g. `IndexManager.loadRemoteIndex`) to choose the optimal download mode
	 * without a wasteful fallback round-trip.
	 */
	hasEncryptionService(): boolean {
		return this.encryptionService !== null;
	}

	/**
	 * Set the remote base path. The base path itself stays raw while user path
	 * segments below it are encrypted independently.
	 */
	setRemotePath(remotePath: string): void {
		const normalized = normalizePath(remotePath);
		if (this.remotePath !== normalized) {
			this.clearFolderCache();
			this.readConfigurationVersion++;
			this.interruptReads();
		}
		this.remotePath = normalized;
	}

	/** Identify connection or codec changes without exposing their values. */
	getReadConfigurationVersion(): number {
		return this.readConfigurationVersion;
	}

	/**
	 * Clear folder cache
	 */
	clearFolderCache(): void {
		this.observedRootId = undefined;
		this.folderCache.clear();
	}

	/** Remember one observed folder and its already-existing ancestors. */
	private rememberFolder(path: string): void {
		const parts = this.normalizeFolderObservation(path)
			.split("/")
			.filter(Boolean);
		let current = "";
		for (const part of parts) {
			current = current ? `${current}/${part}` : part;
			this.folderCache.add(current);
		}
	}

	/** Invalidate a folder observation and every cached descendant. */
	private invalidateFolder(path: string): void {
		const normalized = this.normalizeFolderObservation(path);
		if (normalized === this.normalizeFolderObservation(this.remotePath)) {
			this.observedRootId = undefined;
		}
		if (!normalized) {
			return;
		}
		for (const cached of [...this.folderCache]) {
			if (cached === normalized || cached.startsWith(`${normalized}/`)) {
				this.folderCache.delete(cached);
			}
		}
	}

	private hasObservedFolder(path: string): boolean {
		return this.folderCache.has(this.normalizeFolderObservation(path));
	}

	private normalizeFolderObservation(path: string): string {
		return normalizePath(path.replace(/^disk:\//, ""));
	}

	/** Return a copy of cumulative API GET counters for session diagnostics. */
	getApiReadMetrics(): Record<ApiReadCategory, number> {
		return { ...this.apiReadMetrics };
	}

	/**
	 * Read a raw service file while proving that its remote content identity
	 * did not change between metadata observations.
	 */
	async downloadStableRawFile(
		path: string,
		expectedResource?: YandexResource,
		budget = this.createDownloadBudget(),
		retryContentMismatch = true,
	): Promise<StableRawFileSnapshot | null> {
		budget = this.bindReadBudget(budget);
		const startedAt = Date.now();
		const before =
			expectedResource ??
			(await this.getResource(path, 1, 0, true, budget));
		if (!before) {
			return null;
		}
		if (!this.getContentFingerprint(before)) {
			throw new Error(
				"Remote service file has no stable content fingerprint",
			);
		}

		const raw = await this.downloadFile(path, true, budget);
		const after = await this.getResource(path, 1, 0, true, budget);
		if (!after) {
			throw new ConcurrentSyncChangeError(
				"Remote service file disappeared while being read",
				"missing",
			);
		}
		const matchingFingerprint = this.getMatchingContentFingerprint(
			before,
			after,
		);
		const afterFingerprint = this.getContentFingerprint(after);
		if (!matchingFingerprint || !afterFingerprint) {
			throw new ConcurrentSyncChangeError(
				"Remote service file changed while being read",
			);
		}
		if (!(await matchesResourceBytes(raw, after))) {
			if (retryContentMismatch) {
				return this.downloadStableRawFile(path, before, budget, false);
			}
			throw new Error(
				"Remote service file content hash does not match downloaded bytes",
			);
		}
		logger.debug("Stable raw service-file read completed", {
			durationMs: Date.now() - startedAt,
			rawSize: raw.byteLength,
		});
		return { raw, resource: after, fingerprint: afterFingerprint };
	}

	/**
	 * Read a logical user file between two matching physical metadata
	 * observations. The returned bytes are decrypted by the active codec.
	 */
	async downloadStableLogicalFile(
		path: string,
		expectedResource?: YandexResource,
		budget = this.createDownloadBudget(),
	): Promise<StableLogicalFileSnapshot | null> {
		budget = this.bindReadBudget(budget);
		const configurationVersion = this.getReadConfigurationVersion();
		const before =
			expectedResource ?? (await this.getLogicalResource(path, budget));
		if (!before || !this.getContentFingerprint(before)) {
			return null;
		}
		const rawPath = await this.encryptFilePath(path);
		const raw = await this.downloadFile(rawPath, true, budget);
		const after = await this.getLogicalResource(path, budget);
		if (!after) {
			throw new ConcurrentSyncChangeError(
				"Remote user file disappeared while being read",
			);
		}
		const matchingFingerprint = this.getMatchingContentFingerprint(
			before,
			after,
		);
		const afterFingerprint = this.getContentFingerprint(after);
		if (!matchingFingerprint || !afterFingerprint) {
			throw new ConcurrentSyncChangeError(
				"Remote user file changed while being read",
			);
		}
		if (!(await matchesResourceBytes(raw, after))) {
			throw new Error(
				"Remote user file content hash does not match downloaded bytes",
			);
		}
		const verifiedRawSha256 = after.sha256 || undefined;
		const verifiedRawHashAlgorithm = after.sha256
			? "sha256"
			: after.md5
				? "md5"
				: undefined;
		if (configurationVersion !== this.getReadConfigurationVersion()) {
			throw new Error("Logical read configuration changed");
		}
		const content = await this.decryptContent(raw);
		const sha256 =
			content === raw && verifiedRawSha256
				? verifiedRawSha256
				: await computeSha256(content);
		if (configurationVersion !== this.getReadConfigurationVersion()) {
			throw new Error("Logical read configuration changed");
		}
		return {
			content,
			sha256,
			resource: after,
			fingerprint: afterFingerprint,
			verifiedRawSha256,
			verifiedRawHashAlgorithm,
		};
	}

	/**
	 * Return a content-version fingerprint suitable for guarding service-file
	 * reads. A resource ID alone is intentionally insufficient after overwrite.
	 */
	getContentFingerprint(resource: YandexResource | null): string | null {
		return getStableContentFingerprint(resource);
	}

	private getMatchingContentFingerprint(
		before: YandexResource,
		after: YandexResource,
	): string | null {
		return getMatchingStableContentFingerprint(before, after);
	}

	/**
	 * Check token validity
	 */
	async checkToken(): Promise<boolean> {
		try {
			await this.request("GET", "/");
			return true;
		} catch (e) {
			logger.error("Token validation failed", {
				error: e instanceof Error ? e.message : String(e),
			});
			return false;
		}
	}

	// ============================================================================
	// Encryption helpers
	// ============================================================================

	private async encryptContent(data: ArrayBuffer): Promise<ArrayBuffer> {
		if (!this.encryptionService) {
			return data;
		}
		return this.encryptionService.encrypt(data);
	}

	private async decryptContent(data: ArrayBuffer): Promise<ArrayBuffer> {
		if (!this.encryptionService) {
			return data;
		}
		return this.encryptionService.decrypt(data);
	}

	/** Map a logical file path to the current physical layout. */
	private async encryptFilePath(path: string): Promise<string> {
		if (!this.encryptionService) {
			return path;
		}
		if (isProtectedPath(path)) {
			return path;
		}

		const base = this.remotePath;
		const full = normalizePath(path);
		if (!full || full === base) {
			return path;
		}

		const hasBase = base !== "" && full.startsWith(base + "/");
		const relative = hasBase ? full.slice(base.length + 1) : full;
		const encrypted = await Promise.all(
			relative
				.split("/")
				.map((seg) => this.encryptionService!.encryptFilename(seg)),
		);
		const joined = encrypted.join("/");
		return hasBase ? `${base}/${joined}` : joined;
	}

	private async decryptFileName(name: string): Promise<string> {
		if (!this.encryptionService) {
			return name;
		}
		return await this.encryptionService.decryptFilename(name);
	}

	/** Decode a physical resource path without accepting ciphertext fallback. */
	private async decryptFilePath(path: string): Promise<string> {
		if (!this.encryptionService) {
			return path;
		}
		if (isProtectedPath(path)) {
			return path;
		}

		const diskPrefix = path.startsWith("disk:/") ? "disk:/" : "";
		const clean = normalizePath(path.replace(/^disk:\//, ""));
		const base = normalizePath(this.remotePath.replace(/^disk:\//, ""));
		if (!clean || clean === base) {
			return path;
		}

		const hasBase = base !== "" && clean.startsWith(base + "/");
		const relative = hasBase ? clean.slice(base.length + 1) : clean;
		const decrypted = await Promise.all(
			relative.split("/").map((seg) => this.decryptFileName(seg)),
		);
		const joined = decrypted.join("/");
		return hasBase
			? `${diskPrefix}${base}/${joined}`
			: `${diskPrefix}${joined}`;
	}

	private async decryptResource(
		resource: YandexResource,
	): Promise<YandexResource> {
		if (!this.encryptionService) {
			return resource;
		}
		const protectedRawResource = isProtectedPath(resource.path);
		return {
			...resource,
			name: protectedRawResource
				? resource.name
				: await this.decryptFileName(resource.name),
			path: await this.decryptFilePath(resource.path),
			_embedded: resource._embedded
				? {
						...resource._embedded,
						items: await Promise.all(
							resource._embedded.items.map((item) =>
								this.decryptResource(item),
							),
						),
					}
				: undefined,
		};
	}

	/**
	 * Convert raw Yandex resource metadata to the active logical path.
	 */
	async toLogicalResource(resource: YandexResource): Promise<YandexResource> {
		return await this.decryptResource(resource);
	}

	/**
	 * Get resource information (file or folder)
	 */
	async getResource(
		path: string,
		limit = 1000,
		offset = 0,
		raw = false,
		budget?: DownloadReadBudget,
		fields?: string,
	): Promise<YandexResource | null> {
		try {
			const encodedPath = encodePathForUrl(path);
			const projection = fields
				? `&fields=${encodeURIComponent(fields)}`
				: "";
			const response = await this.request(
				"GET",
				`/resources?path=${encodedPath}&limit=${limit}&offset=${offset}${projection}`,
				undefined,
				undefined,
				budget,
			);
			const resource = response.json as YandexResource;
			if (resource.type === "dir") {
				this.rememberFolder(path);
				if (
					this.normalizeFolderObservation(path) ===
					this.normalizeFolderObservation(this.remotePath)
				) {
					this.observedRootId = resource.resource_id;
				}
			}
			if (raw) {
				return resource;
			}
			return await this.decryptResource(resource);
		} catch (e: unknown) {
			if (this.isNotFoundError(e)) {
				this.invalidateFolder(path);
				return null;
			}
			throw e;
		}
	}

	/**
	 * Get a resource addressed by its logical, unencrypted path.
	 */
	async getLogicalResource(
		path: string,
		budget?: DownloadReadBudget,
	): Promise<YandexResource | null> {
		budget = this.bindReadBudget(budget);
		const target = await this.encryptFilePath(path);
		return await this.getResource(target, 1000, 0, true, budget);
	}

	/** Collect requested metadata within one invocation; listings never establish absence. */
	async collectLogicalMetadata(
		paths: string[],
		concurrency: number,
		onResource: (
			path: string,
			resource: YandexResource | null,
			budget: DownloadReadBudget,
		) => Promise<void>,
		options: {
			knownDirectoryPages?: ReadonlyMap<string, number>;
			observedResources?: readonly YandexResource[];
			assertCurrent?: () => void;
		} = {},
	): Promise<void> {
		const configurationVersion = this.getReadConfigurationVersion();
		const assertCurrent = () => {
			options.assertCurrent?.();
			if (configurationVersion !== this.getReadConfigurationVersion()) {
				throw new Error("Metadata collection configuration changed");
			}
		};
		const physical = new Map<string, string>();
		const groups = new Map<string, string[]>();
		const observed = new Map(
			(options.observedResources ?? []).map((resource) => [
				resource.path.replace(/^disk:\//, ""),
				resource,
			]),
		);
		for (const path of new Set(paths)) {
			assertCurrent();
			const target = (await this.encryptFilePath(path)).replace(
				/^disk:\//,
				"",
			);
			assertCurrent();
			physical.set(path, target);
			if (!observed.has(target)) {
				const parent = target.slice(0, target.lastIndexOf("/"));
				const group = groups.get(parent) ?? [];
				group.push(path);
				groups.set(parent, group);
			}
		}
		const listings = new Map<
			string,
			Promise<Map<string, YandexResource>>
		>();
		const leading: Array<[string, string]> = [];
		const remaining: Array<[string, string]> = [];
		const scheduledParents = new Set<string>();
		for (const entry of physical) {
			const [path, target] = entry;
			const parent = target.slice(0, target.lastIndexOf("/"));
			const pages = options.knownDirectoryPages?.get(parent);
			if (
				!observed.has(target) &&
				pages !== undefined &&
				pages < (groups.get(parent)?.length ?? 0) &&
				!scheduledParents.has(parent)
			) {
				scheduledParents.add(parent);
				leading.push([path, target]);
			} else {
				remaining.push([path, target]);
			}
		}
		let failed = false;
		let firstFailure: unknown;
		await runWithConcurrencySettled(
			// Start independent parent reads before their siblings occupy all worker slots.
			[...leading, ...remaining].map(([path, target]) => async () => {
				assertCurrent();
				const budget = this.createDownloadBudget();
				let resource = observed.get(target);
				const parent = target.slice(0, target.lastIndexOf("/"));
				const pages = options.knownDirectoryPages?.get(parent);
				if (
					!resource &&
					pages !== undefined &&
					pages < (groups.get(parent)?.length ?? 0)
				) {
					let listing = listings.get(parent);
					if (!listing) {
						listing = this.readDirectoryPageSet(
							parent,
							true,
							false,
							false,
							undefined,
							budget,
						).then(
							(batch) =>
								new Map(
									batch.files.map((entry) => [
										entry.path.replace(/^disk:\//, ""),
										entry,
									]),
								),
						);
						listings.set(parent, listing);
					}
					resource = (await listing).get(target);
					assertCurrent();
				}
				// Missing or unlisted resources require their own GET, never inferred deletion.
				const current =
					resource ?? (await this.getLogicalResource(path, budget));
				assertCurrent();
				await onResource(path, current, budget);
				assertCurrent();
			}),
			Math.max(1, Math.min(concurrency, 40)),
			undefined,
			{
				stopOnError: () => true,
				onError: (reason) => {
					if (!failed) {
						failed = true;
						firstFailure = reason;
					}
				},
			},
		);
		// A revoked invocation must not recover under a new configuration after joining reads.
		assertCurrent();
		if (failed) {
			throw firstFailure;
		}
	}

	/**
	 * Resolve a logical path to the physical remote path for transition cleanup.
	 */
	async getPhysicalPath(path: string): Promise<string> {
		return await this.encryptFilePath(path);
	}

	/** Decode one root-relative user path with an explicit transition codec. */
	async decodePhysicalUserPath(
		path: string,
		service: EncryptionCodec | null,
	): Promise<string> {
		const normalized = normalizePath(path);
		if (!normalized || normalized !== path || isProtectedPath(normalized)) {
			throw new Error(
				"Transition target contains an invalid physical path",
			);
		}
		if (!service) {
			return normalized;
		}
		return (
			await Promise.all(
				normalized
					.split("/")
					.map((segment) => service.decryptFilename(segment)),
			)
		).join("/");
	}

	/**
	 * Recursively get all files in folder
	 */
	async getResourcesRecursive(
		path: string,
		raw = false,
		concurrency = 4,
		includeDirectories = false,
		inspectRawPath?: (path: string, type: "file" | "dir") => boolean,
		allowMissingRoot = true,
		onDirectoryPages?: (path: string, pages: number) => void,
		projectSyncInventory = false,
	): Promise<YandexResource[]> {
		const startedAt = Date.now();
		const results: YandexResource[] = [];
		const visited = new Set<string>();
		const queue = [path];
		visited.add(normalizePath(path.replace(/^disk:\//, "")));
		const projectionState = projectSyncInventory
			? { enabled: true }
			: undefined;
		const limit = Math.max(1, Math.min(concurrency, 40));
		let active = 0;
		let failed = false;
		let failure: Error | undefined;
		await new Promise<void>((resolve, reject) => {
			const dispatch = () => {
				while (!failed && active < limit && queue.length > 0) {
					const currentPath = queue.shift()!;
					active++;
					void this.readDirectoryPageSet(
						currentPath,
						raw,
						allowMissingRoot && currentPath === path,
						includeDirectories,
						inspectRawPath,
						undefined,
						projectionState,
					)
						.then((batch) => {
							results.push(...batch.files);
							for (const child of batch.directories) {
								const key = normalizePath(
									child.replace(/^disk:\//, ""),
								);
								if (!visited.has(key)) {
									visited.add(key);
									queue.push(child);
								}
							}
							onDirectoryPages?.(
								currentPath.replace(/^disk:\//, ""),
								batch.pages,
							);
						})
						.catch((error: unknown) => {
							if (!failed) {
								failed = true;
								failure =
									error instanceof Error
										? error
										: new Error(
												"Remote tree traversal failed",
											);
							}
						})
						.finally(() => {
							active--;
							dispatch();
						});
				}
				if (active === 0) {
					if (failed) {
						reject(
							failure ??
								new Error("Remote tree traversal failed"),
						);
					} else {
						resolve();
					}
				}
			};
			dispatch();
		});
		logger.debug("Remote tree traversal completed", {
			folders: visited.size,
			files: results.length,
			concurrency: limit,
			durationMs: Date.now() - startedAt,
		});

		return results.sort((left, right) =>
			(left.path || left.name).localeCompare(right.path || right.name),
		);
	}

	/** List every immediate raw child for a confirmed full replacement. */
	async getRawChildren(path: string): Promise<YandexResource[]> {
		return (
			await this.readDirectoryPageSet(path, true, true, true, () => true)
		).files;
	}

	private async readDirectoryPageSet(
		path: string,
		raw: boolean,
		allowMissingRoot: boolean,
		includeDirectories: boolean,
		inspectRawPath?: (path: string, type: "file" | "dir") => boolean,
		budget?: DownloadReadBudget,
		projectionState?: { enabled: boolean },
	): Promise<{
		files: YandexResource[];
		directories: string[];
		pages: number;
	}> {
		const files: YandexResource[] = [];
		const directories: string[] = [];
		let offset = 0;
		let total: number | null = null;
		let identity: string | undefined;
		let pages = 0;
		const seen = new Set<string>();
		const limit = 1000;
		while (true) {
			let resource: YandexResource | null;
			let projectedResponse = projectionState?.enabled ?? false;
			try {
				resource = await this.getResource(
					path,
					limit,
					offset,
					true,
					budget,
					projectedResponse ? SYNC_INVENTORY_FIELDS : undefined,
				);
			} catch (error) {
				if (
					!projectedResponse ||
					!(error instanceof YandexApiError) ||
					![400, 406].includes(error.status)
				) {
					throw error;
				}
				if (projectionState) {
					projectionState.enabled = false;
				}
				resource = await this.getResource(
					path,
					limit,
					offset,
					true,
					budget,
				);
				if (!resource) {
					throw new Error(
						"Observed remote directory became unavailable during listing",
					);
				}
				projectedResponse = false;
			}
			if (projectionState && resource) {
				const hasRequiredFields = (
					candidate: YandexResource,
				): boolean =>
					typeof candidate.path === "string" &&
					(candidate.type === "file"
						? typeof candidate.modified === "string" &&
							typeof candidate.size === "number" &&
							Number.isSafeInteger(candidate.size) &&
							candidate.size >= 0
						: candidate.type === "dir" &&
							!!candidate._embedded &&
							Array.isArray(candidate._embedded.items) &&
							Number.isSafeInteger(candidate._embedded.total) &&
							Number.isSafeInteger(candidate._embedded.limit) &&
							Number.isSafeInteger(candidate._embedded.offset) &&
							candidate._embedded.items.every(
								(item) =>
									item &&
									typeof item.path === "string" &&
									typeof item.name === "string" &&
									["file", "dir"].includes(item.type) &&
									(item.type !== "file" ||
										(typeof item.modified === "string" &&
											typeof item.size === "number" &&
											Number.isSafeInteger(item.size) &&
											item.size >= 0)),
							));
				const fieldsComplete = hasRequiredFields(resource);
				const missingFingerprint =
					fieldsComplete && resource.type === "file"
						? !resource.sha256 && !resource.md5
						: fieldsComplete &&
							(resource._embedded?.items?.some(
								(item) =>
									item.type === "file" &&
									!item.sha256 &&
									!item.md5,
							) ??
								false);
				if (!projectedResponse && !fieldsComplete) {
					throw new Error("Remote directory listing is incomplete");
				}
				if (
					projectedResponse &&
					(!fieldsComplete ||
						(resource.type === "dir" && !resource.resource_id) ||
						missingFingerprint)
				) {
					projectionState.enabled = false;
					resource = await this.getResource(
						path,
						limit,
						offset,
						true,
						budget,
					);
					if (!resource) {
						throw new Error(
							"Observed remote directory became unavailable during listing",
						);
					}
					if (!hasRequiredFields(resource)) {
						throw new Error(
							"Remote directory listing is incomplete",
						);
					}
				}
			}
			pages++;
			if (!resource) {
				if (allowMissingRoot && offset === 0) {
					break;
				}
				throw new Error(
					"Observed remote directory became unavailable during listing",
				);
			}
			if (resource.type === "file") {
				if (offset !== 0) {
					throw new Error(
						"Remote directory type changed during listing",
					);
				}
				files.push(
					raw ? resource : await this.decryptResource(resource),
				);
				break;
			}
			if (resource.type !== "dir") {
				throw new Error("Remote directory listing has an invalid type");
			}
			const directoryPath = normalizePath(path.replace(/^disk:\//, ""));
			const resourceIdentity = `${resource.path}:${resource.resource_id ?? ""}`;
			if (
				normalizePath(resource.path.replace(/^disk:\//, "")) !==
					directoryPath ||
				(identity !== undefined && identity !== resourceIdentity)
			) {
				throw new Error(
					"Remote directory identity changed during listing",
				);
			}
			identity = resourceIdentity;
			const embedded = resource._embedded;
			if (
				!embedded ||
				!Array.isArray(embedded.items) ||
				!Number.isSafeInteger(embedded.total) ||
				embedded.total < 0 ||
				embedded.offset !== offset ||
				!Number.isSafeInteger(embedded.limit) ||
				embedded.limit < 1 ||
				embedded.items.length > embedded.limit ||
				offset + embedded.items.length > embedded.total ||
				(total !== null && total !== embedded.total) ||
				(embedded.items.length === 0 && offset < embedded.total)
			) {
				throw new Error("Remote directory listing is incomplete");
			}
			total = embedded.total;
			for (const item of embedded.items) {
				if (
					!item ||
					!item.name ||
					!item.path ||
					!["file", "dir"].includes(item.type) ||
					normalizePath(item.path.replace(/^disk:\//, "")) !==
						joinPath(directoryPath, item.name) ||
					item.name.includes("/") ||
					item.name === "." ||
					item.name === ".."
				) {
					throw new Error(
						"Remote directory listing contains invalid paths",
					);
				}
				const itemPath = normalizePath(
					item.path.replace(/^disk:\//, ""),
				);
				if (seen.has(itemPath)) {
					throw new Error(
						"Remote directory listing contains duplicate paths",
					);
				}
				seen.add(itemPath);
				if (inspectRawPath && !inspectRawPath(item.path, item.type)) {
					continue;
				}
				if (item.type === "dir") {
					this.rememberFolder(item.path.replace(/^disk:\//, ""));
					if (inspectRawPath || !isProtectedPath(item.path)) {
						directories.push(item.path);
						if (includeDirectories) {
							files.push(
								raw ? item : await this.decryptResource(item),
							);
						}
					}
				} else {
					files.push(raw ? item : await this.decryptResource(item));
				}
			}
			if (offset + embedded.items.length >= embedded.total) {
				break;
			}
			offset += embedded.items.length;
		}
		return { files, directories, pages };
	}

	/**
	 * Create folder
	 */
	async createFolder(path: string): Promise<void> {
		// Check cache first
		if (this.hasObservedFolder(path)) {
			return;
		}

		const encodedPath = encodePathForUrl(path);
		try {
			await this.request("PUT", `/resources?path=${encodedPath}`);
			this.rememberFolder(path);
			logger.debug(`Created folder: ${path}`);
		} catch (e: unknown) {
			// Ignore error if folder already exists
			if (
				this.isConflictError(e) &&
				e instanceof YandexApiError &&
				e.code === "DiskPathPointsToExistentDirectoryError"
			) {
				this.rememberFolder(path);
			} else if (this.isConflictError(e)) {
				const existing = await this.getResource(path, 1, 0, true);
				if (existing?.type !== "dir") {
					throw e;
				}
				this.rememberFolder(path);
			} else {
				throw e;
			}
		}
	}

	/**
	 * Create folder with parent directories
	 */
	async createFolderRecursive(path: string): Promise<void> {
		const parts = path.split("/").filter(Boolean);
		let currentPath = "";

		for (const part of parts) {
			currentPath = currentPath ? `${currentPath}/${part}` : part;
			await this.createFolder(currentPath);
		}
	}

	/**
	 * Ensure multiple folders exist (optimized batch creation)
	 */
	async ensureFoldersExist(paths: string[], concurrency = 1): Promise<void> {
		// Encrypt every folder segment independently under the current profile.
		const effectivePaths = this.encryptionService
			? await Promise.all(paths.map((p) => this.encryptFilePath(p)))
			: paths;

		// Collect all unique folder paths including parent folders
		const allFolders = new Set<string>();

		for (const path of effectivePaths) {
			const parts = path.split("/").filter(Boolean);
			let currentPath = "";

			for (const part of parts) {
				currentPath = currentPath ? `${currentPath}/${part}` : part;
				if (!this.hasObservedFolder(currentPath)) {
					allFolders.add(currentPath);
				}
			}
		}

		// Sort by depth to create parent folders first
		const sortedFolders = Array.from(allFolders).sort((a, b) => {
			const depthA = a.split("/").length;
			const depthB = b.split("/").length;
			return depthA - depthB;
		});

		const configuration = this.getReadConfigurationVersion();
		let offset = 0;
		while (offset < sortedFolders.length) {
			const depth = sortedFolders[offset]!.split("/").length;
			let end = offset + 1;
			while (
				end < sortedFolders.length &&
				sortedFolders[end]!.split("/").length === depth
			) {
				end++;
			}
			const outcomes = await runWithConcurrencySettled(
				sortedFolders.slice(offset, end).map((folder) => async () => {
					if (configuration !== this.getReadConfigurationVersion()) {
						throw new Error(
							"Folder preparation configuration changed",
						);
					}
					await this.createFolder(folder);
				}),
				Math.max(1, Math.min(concurrency, 4)),
				undefined,
				{ stopOnError: () => true },
			);
			const failure = outcomes.find(
				(outcome) => outcome.status === "rejected",
			);
			if (failure?.status === "rejected") {
				throw failure.reason;
			}
			offset = end;
		}
	}

	/**
	 * Check whether a remote folder is empty (no child resources of any kind).
	 * The path uses the active encrypted directory layout so the real remote
	 * folder is inspected. Returns true when the folder does not exist or has
	 * no children. Used by the sync engine before pruning a folder that the
	 * in-memory index believes to be empty, to guard against a stale index
	 * (e.g. written by an older plugin version) wrongly claiming emptiness
	 * and causing the folder's actually-present files to be deleted.
	 */
	async isFolderEmpty(remotePath: string): Promise<boolean> {
		const target = await this.encryptFilePath(remotePath);
		const resource = await this.getResource(target, 1000, 0, true);
		return this.isListedFolderEmpty(resource);
	}

	/**
	 * Check a physical transition-cleanup folder without applying path
	 * encryption.
	 */
	async isRawFolderEmpty(remotePath: string): Promise<boolean> {
		const resource = await this.getResource(remotePath, 1000, 0, true);
		return this.isListedFolderEmpty(resource);
	}

	/** Missing or malformed directory children never authorize a destructive prune. */
	private isListedFolderEmpty(resource: YandexResource | null): boolean {
		if (!resource) {
			return true;
		}
		if (resource.type !== "dir") {
			return false;
		}
		const embedded = resource._embedded;
		if (
			!embedded ||
			!Array.isArray(embedded.items) ||
			!Number.isSafeInteger(embedded.total) ||
			embedded.total < 0
		) {
			throw new Error("Remote directory listing is incomplete");
		}
		return embedded.total === 0 && embedded.items.length === 0;
	}

	/**
	 * Get upload link for file
	 */
	async getUploadLink(
		path: string,
		overwrite = true,
		raw = false,
	): Promise<YandexUploadLink> {
		const targetPath = raw ? path : await this.encryptFilePath(path);
		const encodedPath = encodePathForUrl(targetPath);
		const response = await this.request(
			"GET",
			`/resources/upload?path=${encodedPath}&overwrite=${overwrite}`,
		);
		return response.json as YandexUploadLink;
	}

	/**
	 * Upload file to Yandex Disk.
	 * When `raw` is true, skips content and path encryption (for metadata files).
	 * Logical user uploads return the SHA-256 of the body sent on the wire.
	 *
	 * Preflight may be skipped for an already observed parent. In either mode,
	 * a transport 404 or a known missing-parent 409 permits a raw parent GET.
	 * Only a confirmed parent 404 recreates it and retries once. Guard and ambiguous
	 * verification failures never authorize parent recovery, regardless of status.
	 */
	async uploadFile(
		remotePath: string,
		content: ArrayBuffer | string,
		skipFolderCheck = false,
		raw = false,
		overwrite = true,
		beforeAttempt?: (stage?: "preflight" | "put") => Promise<void>,
		confirmAmbiguousResult?: () => Promise<boolean>,
	): Promise<string | void> {
		await beforeAttempt?.("preflight");
		// Ensure parent folder exists (if not skipped) — derive the parent from
		// the encrypted target path so encrypted folder segments are created.
		if (!skipFolderCheck) {
			await this.ensureUploadParent(remotePath, raw);
		}
		let callbackFailed = false;
		const beforePut = async () => {
			try {
				await beforeAttempt?.("put");
				await this.writeGuard?.();
				this.assertWriteInvocation();
			} catch (error) {
				callbackFailed = true;
				throw error;
			}
		};
		const confirmUpload = confirmAmbiguousResult
			? async () => {
					try {
						return await confirmAmbiguousResult();
					} catch (error) {
						callbackFailed = true;
						throw error;
					}
				}
			: undefined;

		try {
			const rawSha256 = await this.putFile(
				remotePath,
				content,
				raw,
				overwrite,
				beforePut,
				confirmUpload,
			);
			logger.debug(`Uploaded file: ${remotePath}`);
			return rawSha256;
		} catch (e) {
			if (
				callbackFailed ||
				!(
					this.isNotFoundError(e) ||
					(e instanceof YandexApiError &&
						e.status === 409 &&
						e.code === "DiskPathDoesntExistsError")
				)
			) {
				throw e;
			}
			await beforeAttempt?.();
			const parentPath = await this.getUploadParent(remotePath, raw);
			if (
				!parentPath ||
				(await this.getResource(parentPath, 1, 0, true))
			) {
				throw e;
			}
			logger.info("Upload parent missing; recreating before one retry", {
				status: 404,
				skipFolderCheck,
			});
			await this.recreateUploadParent(remotePath, raw);
			const rawSha256 = await this.putFile(
				remotePath,
				content,
				raw,
				overwrite,
				beforePut,
				confirmUpload,
			);
			logger.debug(`Uploaded file after folder retry: ${remotePath}`);
			return rawSha256;
		}
	}

	/** Dispatch one raw overwrite in an existing root; publication recovery owns any later attempt. */
	async uploadRawFileOnce(
		path: string,
		raw: ArrayBuffer,
		beforePut: () => Promise<void>,
		overwrite = true,
		confirmPublication?: () => Promise<boolean>,
	): Promise<void> {
		await this.putFile(
			path,
			raw,
			true,
			overwrite,
			async () => {
				await this.writeGuard?.();
				await beforePut();
			},
			undefined,
			0,
			confirmPublication,
		);
	}

	/**
	 * Upload a file only when the target path does not already exist.
	 *
	 * The Yandex upload link carries `overwrite=false`, so a competing writer
	 * receives HTTP 409 instead of replacing the existing resource.
	 */
	async uploadFileExclusive(
		remotePath: string,
		content: ArrayBuffer | string,
		skipFolderCheck = false,
		raw = false,
	): Promise<void> {
		await this.uploadFile(remotePath, content, skipFolderCheck, raw, false);
	}

	/**
	 * Ensure the parent folder of the given target path exists, deriving the
	 * parent from the (optionally encrypted) target path.
	 */
	private async ensureUploadParent(
		remotePath: string,
		raw: boolean,
	): Promise<void> {
		const parentPath = await this.getUploadParent(remotePath, raw);
		if (parentPath) {
			await this.createFolderRecursive(parentPath);
		}
	}

	/** Revalidate a cached upload parent after the server reports it missing. */
	private async recreateUploadParent(
		remotePath: string,
		raw: boolean,
	): Promise<void> {
		const parentPath = await this.getUploadParent(remotePath, raw);
		if (!parentPath) {
			return;
		}
		let candidate = parentPath;
		while (candidate) {
			const resource = await this.getResource(candidate, 1, 0, true);
			if (resource) {
				if (resource.type !== "dir") {
					throw new Error("Upload parent is not a directory");
				}
				break;
			}
			this.invalidateFolder(candidate);
			candidate = candidate.slice(
				0,
				Math.max(0, candidate.lastIndexOf("/")),
			);
		}
		await this.createFolderRecursive(parentPath);
	}

	private async getUploadParent(
		remotePath: string,
		raw: boolean,
	): Promise<string> {
		const targetPath = raw
			? remotePath
			: await this.encryptFilePath(remotePath);
		return targetPath.substring(0, targetPath.lastIndexOf("/"));
	}

	/**
	 * Encrypt (unless raw) and PUT the file content to Yandex Disk via the
	 * upload link. Does not perform any folder checks.
	 */
	private async putFile(
		remotePath: string,
		content: ArrayBuffer | string,
		raw: boolean,
		overwrite: boolean,
		beforeAttempt: () => Promise<void>,
		confirmAmbiguousResult?: () => Promise<boolean>,
		retries = this.maxRetries,
		confirmPublication?: () => Promise<boolean>,
	): Promise<string | undefined> {
		const version = this.readConfigurationVersion;
		const bytes =
			typeof content === "string"
				? new TextEncoder().encode(content).buffer
				: content;
		const bodyContent = raw ? bytes : await this.encryptContent(bytes);
		const path = raw ? remotePath : await this.encryptFilePath(remotePath);
		const onlineAtAdmission = globalThis.navigator?.onLine;
		const uploadLink = await this.getUploadLink(path, overwrite, true);
		const root = this.normalizeFolderObservation(this.remotePath);
		const relative = toLocalPath(path, root);
		const kind = relative.startsWith(".backup/")
			? "archive"
			: this.getDownloadResourceKind(path);
		const sha256 =
			this.uploadJournal || (!raw && kind === "user")
				? await computeSha256(bodyContent)
				: undefined;
		const plain =
			sha256 && bytes !== bodyContent && kind === "user"
				? await computeSha256(bytes)
				: sha256;
		this.assertUploadConfiguration(version);
		const intent = await this.uploadJournal?.begin(
			{
				path: this.normalizeFolderObservation(path),
				remotePath: root,
				rawSha256: sha256!,
				kind:
					kind === "canonical"
						? "index"
						: kind === "user"
							? "file"
							: kind,
			},
			remotePath,
			plain!,
			bytes.byteLength,
			this.observedRootId,
			kind === "canonical" || (!raw && !confirmAmbiguousResult)
				? "serial"
				: raw && !overwrite
					? "raw-exclusive"
					: "batch",
		);
		let pending = false;
		let acknowledged = false;
		// All retries share one reservation. A later success cannot disprove a delayed earlier PUT.
		let uncertain = false;
		let retryParent = false;
		const assertCurrent = async () => {
			await this.writeGuard?.();
			this.assertUploadConfiguration(version);
		};
		// A transport failure can mean that Disk already accepted the bytes.
		// The final Force PUT replaces its own marker, so its owner verifies
		// the committed generation instead of requiring a stale write guard.
		const confirmDispatch = async (lostResponse?: NetworkRequestError) => {
			pending = true;
			if (intent && !lostResponse) {
				await this.uploadJournal!.recordAcceptance(intent);
			}
			const acceptedFile =
				!lostResponse &&
				intent?.kind === "file" &&
				!raw &&
				!confirmPublication;
			let checkingReceipt = false;
			try {
				this.assertUploadConfiguration(version);
				checkingReceipt = acceptedFile;
				const confirmed = confirmPublication
					? await confirmPublication()
					: await this.confirmAcceptedUpload(
							path,
							sha256 ?? (await computeSha256(bodyContent)),
							assertCurrent,
						);
				checkingReceipt = false;
				if (
					confirmed &&
					(confirmPublication ||
						!confirmAmbiguousResult ||
						(await confirmAmbiguousResult()))
				) {
					if (!confirmPublication) {
						await assertCurrent();
					}
					this.assertUploadConfiguration(version);
					pending = false;
					acknowledged = true;
					return;
				}
			} catch (error) {
				if (checkingReceipt) {
					if (
						error instanceof RemoteHttpError &&
						(error.status === 401 || error.status === 403)
					) {
						throw error;
					}
					throw (
						UploadPendingError.interruptedCheck(error) ??
						new UploadPendingError()
					);
				}
				if (
					lostResponse &&
					confirmAmbiguousResult &&
					error instanceof NetworkRequestError
				) {
					throw error;
				}
				throw new UploadPendingError();
			}
			throw new UploadPendingError(acceptedFile);
		};
		try {
			let lastError: Error | null = null;
			for (let attempt = 0; attempt <= retries; attempt++) {
				await beforeAttempt();
				this.uploadJournal?.assertAvailable();
				this.assertUploadConfiguration(version);
				if (
					onlineAtAdmission &&
					globalThis.navigator?.onLine === false
				) {
					// No request was dispatched, so the journal can release this intent.
					throw new NetworkRequestError(
						new Error("Connection lost before upload"),
					);
				}

				const startedAt = Date.now();
				try {
					const response = await this.requestNative({
						url: uploadLink.href,
						method: "PUT",
						body: bodyContent,
						throw: false,
					});
					if (response.status === 202) {
						// Another writer can supply identical bytes before this PUT takes effect.
						uncertain = true;
						await confirmDispatch();
						return sha256;
					}
					if (response.status >= 200 && response.status < 300) {
						acknowledged = true;
						return sha256;
					}

					const errorData = this.readProviderError(response);
					retryParent =
						response.status === 404 ||
						(response.status === 409 &&
							errorData?.error === "DiskPathDoesntExistsError");
					if (
						!retryParent &&
						![400, 401, 403, 409, 413, 423, 429, 507].includes(
							response.status,
						)
					) {
						uncertain = true;
					}
					const error = new YandexApiError(
						errorData?.description ||
							`Upload HTTP ${response.status}`,
						response.status,
						errorData?.error,
					);
					throw error;
				} catch (e) {
					if (pending) {
						throw e;
					}
					if (intent && e instanceof NetworkRequestError) {
						uncertain = true;
						if (
							kind === "user" &&
							!raw &&
							!confirmAmbiguousResult
						) {
							// Exact bytes resolve transport only. Realtime still needs a fresh
							// logical FIFO check before it can acknowledge this mutation.
							await confirmDispatch(e);
							throw e;
						}
						// A competing index prevents our exclusive creation. Its owner
						// must still parse and validate the winner.
						if (kind === "canonical" && !overwrite) {
							pending = true;
							try {
								if (await this.getResource(path, 1, 0, true)) {
									pending = false;
								}
							} catch {
								throw new UploadPendingError();
							}
							if (!pending) {
								throw e;
							}
						}
						await confirmDispatch(e);
						return sha256;
					}
					lastError = e as Error;
					const decision = this.recovery(e, "put", retries - attempt);
					if (decision.confirm) {
						const context = {
							stage: "upload",
							action: "put" as const,
							requestState: "completed" as const,
							outcome: "write-unconfirmed" as const,
							durationMs: Date.now() - startedAt,
						};
						withFailureContext(e, context);
						logger.warn("PUT response requires verification", {
							error: new OperationFailure(e, context),
							attempt: attempt + 1,
						});
						try {
							if (await confirmAmbiguousResult?.()) {
								return sha256;
							}
						} catch (verificationError) {
							throw withFailureContext(verificationError, {
								...context,
								stage: "upload-verification",
							});
						}
					}
					if (!decision.retry) {
						break;
					}
				}
				await this.waitBeforeRetry(
					this.getRetryDelay(attempt),
					attempt,
					"upload",
				);
			}
			throw lastError || new Error("Upload failed");
		} finally {
			if (intent) {
				const exclusiveBackup =
					raw &&
					!overwrite &&
					kind === "archive" &&
					isUniqueBackupPath(relative);
				await this.uploadJournal!.release(
					intent.id,
					pending && !exclusiveBackup,
					!acknowledged || isRootIndexLockPath(relative),
					uncertain
						? "unknown"
						: acknowledged
							? "written"
							: retryParent
								? "retry-parent"
								: "unused",
				);
			}
		}
	}

	/** A 202 body is optional. Only stable bytes at the exact physical path can confirm the transfer. */
	async confirmAcceptedUpload(
		path: string,
		rawSha256: string,
		assertCurrent: () => Promise<void>,
	): Promise<boolean> {
		const budget = this.createDownloadBudget();
		for (let attempt = 0; attempt < 2; attempt++) {
			if (attempt) {
				await this.sleepBeforeReadRetry(
					Math.min(500, this.retryDelay),
					budget,
				);
			}
			await assertCurrent();
			const snapshot = await this.downloadStableRawFile(
				path,
				undefined,
				budget,
			);
			const matches =
				snapshot &&
				(await getVerifiedRawSha256(snapshot)) === rawSha256;
			await assertCurrent();
			this.remainingReadTime(budget, "upload verification");
			if (matches) {
				return true;
			}
		}
		return false;
	}

	/**
	 * Get download link for file
	 */
	async getDownloadLink(
		path: string,
		raw = false,
		budget?: DownloadReadBudget,
	): Promise<YandexDownloadLink> {
		const targetPath = raw ? path : await this.encryptFilePath(path);
		const encodedPath = encodePathForUrl(targetPath);
		const response = await this.request(
			"GET",
			`/resources/download?path=${encodedPath}`,
			undefined,
			undefined,
			budget,
		);
		return response.json as YandexDownloadLink;
	}

	/**
	 * Download complete bytes, retrying transient transfers with a fresh signed link.
	 * Decode only after transfer success; codec failures are not network retries.
	 * When `raw` is true, skip path and content decryption for service files.
	 */
	async downloadFile(
		remotePath: string,
		raw = false,
		budget = this.createDownloadBudget(),
	): Promise<ArrayBuffer> {
		const resourceKind = this.getDownloadResourceKind(remotePath);
		budget = this.bindReadBudget(budget);
		for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
			const downloadLink = await this.getDownloadLink(
				remotePath,
				raw,
				budget,
			);
			let response: RequestUrlResponse | undefined;
			const startedAt = Date.now();
			logger.debug("Download transfer started", {
				resourceKind,
				attempt: attempt + 1,
				timeoutMs: this.readTimeoutMs,
			});
			try {
				response = await this.readTransport.request(
					{
						url: downloadLink.href,
						method: "GET",
						throw: false,
					},
					{
						operation: "download transfer",
						endpoint: "signed-transfer",
						category: "transfer",
						attempt: attempt + 1,
					},
					this.bindReadBudget(budget),
					this.readTimeoutMs,
				);
			} catch (error) {
				logger.warn("Download transfer failed", {
					resourceKind,
					attempt: attempt + 1,
					durationMs: Date.now() - startedAt,
					kind: isRemoteReadTimeout(error) ? "timeout" : "network",
				});
				if (isRemoteReadTimeout(error)) {
					throw error;
				}
				this.remainingReadTime(budget, "download transfer");
				if (
					!this.recovery(
						error,
						"read",
						this.maxRetries - attempt,
						budget,
					).retry
				) {
					throw error;
				}
			}
			if (response) {
				if (response.status >= 200 && response.status < 300) {
					logger.debug("Download transfer completed", {
						resourceKind,
						attempt: attempt + 1,
						durationMs: Date.now() - startedAt,
						size: response.arrayBuffer.byteLength,
						status: response.status,
					});
					this.transportMetrics.downloadBytes +=
						response.arrayBuffer.byteLength;
					const result = raw
						? response.arrayBuffer
						: await this.decryptContent(response.arrayBuffer);
					this.remainingReadTime(budget, "download decode");
					logger.debug(`Downloaded file: ${remotePath}`);
					return result;
				}
				if (
					!this.recovery(
						new YandexApiError("Download failed", response.status),
						"read",
						this.maxRetries - attempt,
						budget,
					).retry
				) {
					const message = `Download HTTP ${response.status}`;
					if (response.status === 401 || response.status === 403) {
						throw new YandexApiError(message, response.status);
					}
					// A signed-link 404 does not prove that the API resource is absent.
					throw withFailureContext(
						new RemoteHttpError(message, response.status),
						{
							stage: "download",
							action: "read",
							requestState: "completed",
						},
					);
				}
			}
			const delay = this.getRetryDelay(attempt);
			logger.warn("Download transfer interrupted; retrying", {
				attempt: attempt + 1,
				delay,
				status: response?.status,
			});
			await this.waitBeforeRetry(delay, attempt, "download", budget);
		}
		throw new Error("Download failed");
	}

	/**
	 * Decode already downloaded service-file bytes with an explicit codec.
	 * Passing undefined uses the currently configured codec, while null means
	 * plaintext. This keeps index rollback snapshots byte-identical.
	 */
	async decodeServiceFileContent(
		raw: ArrayBuffer,
		service?: EncryptionCodec | null,
	): Promise<ArrayBuffer> {
		if (service === undefined) {
			return await this.decryptContent(raw);
		}
		return service ? await service.decrypt(raw) : raw;
	}

	/**
	 * Upload a service file with an explicit content codec while keeping its
	 * physical path unencrypted.
	 */
	async uploadFileWithEncryptionService(
		remotePath: string,
		content: string,
		service: EncryptionCodec | null,
		overwrite = true,
	): Promise<void> {
		const plain = new TextEncoder().encode(content).buffer;
		const encoded = service ? await service.encrypt(plain) : plain;
		await this.uploadFile(remotePath, encoded, true, true, overwrite);
	}

	/**
	 * Delete file or folder.
	 * When `raw` is true, skips path encryption.
	 */
	async deleteResource(
		path: string,
		permanently = false,
		raw = false,
		beforeAttempt?: () => Promise<void>,
	): Promise<void> {
		const targetPath = raw ? path : await this.encryptFilePath(path);
		const encodedPath = encodePathForUrl(targetPath);
		let preflightFailed = false;
		let deleteAccepted = false;
		const revalidate = beforeAttempt
			? async () => {
					try {
						await beforeAttempt();
					} catch (error) {
						preflightFailed = true;
						throw error;
					}
				}
			: undefined;
		try {
			const response = await this.request(
				"DELETE",
				`/resources?path=${encodedPath}&permanently=${permanently}`,
				undefined,
				revalidate,
			);
			deleteAccepted = true;
			await this.waitForAsyncOperation(response);
			this.invalidateFolder(targetPath);
			logger.debug(`Deleted resource: ${path}`);
		} catch (e: unknown) {
			// Only the DELETE response can prove absence, never a guard or polling failure.
			if (preflightFailed || deleteAccepted || !this.isNotFoundError(e)) {
				throw e;
			}
			this.invalidateFolder(targetPath);
		}
	}

	/**
	 * Move/rename resource
	 */
	async moveResource(
		fromPath: string,
		toPath: string,
		overwrite = false,
		beforeAttempt?: () => Promise<void>,
		existingParentOnly = false,
	): Promise<void> {
		await beforeAttempt?.();
		const encryptedFrom = await this.encryptFilePath(fromPath);
		const encryptedTo = await this.encryptFilePath(toPath);
		const encodedFrom = encodePathForUrl(encryptedFrom);
		const encodedTo = encodePathForUrl(encryptedTo);

		// Ensure target folder exists — derive parent from the encrypted path.
		const parentPath = encryptedTo.substring(
			0,
			encryptedTo.lastIndexOf("/"),
		);
		if (existingParentOnly) {
			const root = normalizePath(this.remotePath.replace(/^disk:\//, ""));
			for (const path of [encryptedFrom, encryptedTo]) {
				const normalized = normalizePath(path.replace(/^disk:\//, ""));
				const name = normalized.slice(normalized.lastIndexOf("/") + 1);
				if (
					normalized.slice(0, normalized.lastIndexOf("/")) !== root ||
					(name !== ".obsidian-sync-index.json" &&
						!isRootIndexLockPath(name))
				) {
					throw new Error(
						"Existing-parent MOVE is restricted to canonical service paths",
					);
				}
			}
		}
		if (parentPath && !existingParentOnly) {
			const parent = await this.getResource(parentPath, 1, 0, true);
			if (!parent) {
				await beforeAttempt?.();
				await this.recreateUploadParent(encryptedTo, true);
			} else if (parent.type !== "dir") {
				throw new Error("Move destination parent is not a directory");
			}
		}

		const response = await this.request(
			"POST",
			`/resources/move?from=${encodedFrom}&path=${encodedTo}&overwrite=${overwrite}`,
			undefined,
			beforeAttempt,
		);
		await this.waitForAsyncOperation(response);
		this.invalidateFolder(encryptedFrom);
		logger.debug(`Moved resource: ${fromPath} -> ${toPath}`);
	}

	/**
	 * Atomically move a resource without replacing an existing target.
	 */
	async moveResourceExclusive(
		fromPath: string,
		toPath: string,
		beforeAttempt?: () => Promise<void>,
		options?: { existingParentOnly: true },
	): Promise<void> {
		await this.moveResource(
			fromPath,
			toPath,
			false,
			beforeAttempt,
			options?.existingParentOnly,
		);
	}

	/**
	 * Base method for HTTP requests with retry logic
	 */
	private async request(
		method: string,
		endpoint: string,
		body?: unknown,
		beforeAttempt?: () => Promise<void>,
		budget?: DownloadReadBudget,
	): Promise<RequestUrlResponse> {
		const url = `${API_BASE_URL}${endpoint}`;
		const endpointName = endpoint.split("?", 1)[0] ?? endpoint;
		if (method === "GET") {
			budget = this.bindReadBudget(budget);
		}
		const canReplace =
			method === "GET" &&
			["/resources", "/resources/download", "/resources/upload"].includes(
				endpointName,
			);
		let replacement = false;

		const params: RequestUrlParam = {
			url,
			method,
			headers: {
				Authorization: `OAuth ${this.token}`,
				"Content-Type": "application/json",
			},
			throw: false,
		};

		if (body) {
			params.body = JSON.stringify(body);
		}

		let lastError: Error | null = null;

		for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
			if (method !== "GET") {
				this.uploadJournal?.assertAvailable();
				await this.writeGuard?.();
			}
			await beforeAttempt?.();
			if (method !== "GET") {
				this.uploadJournal?.assertAvailable();
				this.assertWriteInvocation();
			}
			const startedAt = Date.now();
			try {
				this.remainingReadTime(budget, `API ${method} ${endpointName}`);
				logger.debug(`API request: ${method} ${endpointName}`, {
					attempt: attempt + 1,
					maxRetries: this.maxRetries,
				});

				const response =
					method === "GET"
						? await this.readTransport.request(
								params,
								{
									operation: `API ${method} ${endpointName}`,
									endpoint: endpointName,
									category:
										endpointName.endsWith("/download") ||
										endpointName.endsWith("/upload")
											? "link"
											: this.getApiReadCategory(endpoint),
									attempt: attempt + 1,
								},
								budget!,
								this.apiReadAttemptTimeoutMs,
								replacement,
							)
						: await this.requestNative(params);

				// Successful statuses
				if (response.status >= 200 && response.status < 300) {
					logger.debug(
						`API response: ${method} ${endpointName} -> ${response.status}`,
					);
					return response;
				}

				if (response.status === 401) {
					this.authenticationRejected = true;
				}
				const errorData = this.readProviderError(response);
				const failure = new YandexApiError(
					errorData?.description || `HTTP ${response.status}`,
					response.status,
					errorData?.error,
				);
				const diagnostic = new OperationFailure(failure, {
					stage: `API ${method} ${endpointName}`,
					durationMs: Date.now() - startedAt,
					action: method === "GET" ? "read" : "write",
				});
				logger.debug("API response failed", {
					failure: diagnostic.summary,
					attempt: attempt + 1,
				});
				if (
					!replacement &&
					this.recovery(
						failure,
						method === "GET" ? "read" : "write",
						this.maxRetries - attempt,
						budget,
					).retry
				) {
					lastError = failure;
					const delay = this.getRetryDelay(attempt);
					logger.warn("Retrying API request", {
						failure: diagnostic.summary,
						attempt: attempt + 1,
						delay,
					});
					await this.waitBeforeRetry(
						delay,
						attempt,
						`API ${method} ${endpointName}`,
						budget,
					);
					continue;
				}
				throw withFailureContext(failure, {
					stage: `API ${method} ${endpointName}`,
					action: method === "GET" ? "read" : "write",
					requestState: "completed",
				});
			} catch (e) {
				if (isRemoteReadTimeout(e)) {
					const retry =
						canReplace &&
						!replacement &&
						e instanceof RemoteReadTimeoutError &&
						e.requestState === "unresolved" &&
						attempt < this.maxRetries &&
						Boolean(
							budget &&
							budget.deadline > Date.now() &&
							!budget.signal?.aborted,
						);
					logger.warn("API read timeout recovery", {
						endpoint: endpointName,
						category: this.getApiReadCategory(endpoint),
						attempt: attempt + 1,
						retry,
						remainingMs: Math.max(
							0,
							(budget?.deadline ?? Date.now()) - Date.now(),
						),
					});
					if (!retry) {
						throw e;
					}
					replacement = true;
					await this.waitBeforeRetry(
						this.getRetryDelay(attempt),
						attempt,
						`API ${method} ${endpointName}`,
						budget,
					);
					continue;
				}
				if (e instanceof YandexApiError) {
					throw e;
				}
				this.remainingReadTime(budget, `API ${method} ${endpointName}`);
				lastError = e as Error;

				logger.error(`API request failed: ${method} ${endpointName}`, {
					attempt: attempt + 1,
					error: (e as Error).message,
				});

				if (
					!replacement &&
					this.recovery(
						e,
						method === "GET" ? "read" : "write",
						this.maxRetries - attempt,
						budget,
					).retry
				) {
					const delay = this.getRetryDelay(attempt);
					logger.warn(`Network error, retry in ${delay}ms:`);
					await this.waitBeforeRetry(
						delay,
						attempt,
						`API ${method} ${endpointName}`,
						budget,
					);
				} else {
					throw e;
				}
			}
		}

		throw lastError || new Error("Unknown error");
	}

	/** HTTP status remains authoritative when an optional provider error body is not JSON. */
	private readProviderError(
		response: RequestUrlResponse,
	): YandexError | undefined {
		try {
			return response.json as YandexError;
		} catch {
			return undefined;
		}
	}

	/** Isolate native rejection from application and provider response parsing failures. */
	private async requestNative(
		params: RequestUrlParam,
	): Promise<RequestUrlResponse> {
		const startedAt = Date.now();
		const nativeId = Symbol();
		this.nativeRequests.set(nativeId, {
			read:
				!params.method ||
				params.method === "GET" ||
				params.method === "HEAD",
			startedAt,
		});
		this.notifyNativeActivity();
		this.transportMetrics.requests++;
		if (params.url.startsWith(API_BASE_URL + "/")) {
			this.transportMetrics.apiRequests++;
			if (params.method === "GET") {
				this.apiReadMetrics[
					this.getApiReadCategory(
						params.url.slice(API_BASE_URL.length),
					)
				]++;
			}
		} else if (params.method === "PUT") {
			this.transportMetrics.uploadTransfers++;
			if (params.body instanceof ArrayBuffer) {
				this.transportMetrics.uploadBytes += params.body.byteLength;
			}
		} else if (params.method === "GET" && !params.headers?.Authorization) {
			this.transportMetrics.downloadTransfers++;
		}
		try {
			return await requestUrl(params);
		} catch (error) {
			throw new NetworkRequestError(error);
		} finally {
			this.transportMetrics.requestMs += Date.now() - startedAt;
			this.nativeRequests.delete(nativeId);
			this.notifyNativeActivity();
		}
	}

	private recovery(
		error: unknown,
		action: "read" | "write" | "put" | "poll",
		attemptsRemaining: number,
		budget?: DownloadReadBudget,
	) {
		return decideRecovery(
			new OperationFailure(error, { stage: "transport", action }),
			{
				attemptsRemaining,
				remainingMs: budget ? budget.deadline - Date.now() : Infinity,
			},
		);
	}

	/** Share one wall-clock deadline across a stable snapshot and its retries. */
	createDownloadBudget(): DownloadReadBudget {
		return {
			deadline: Date.now() + this.downloadTimeoutMs,
			timeoutMs: this.downloadTimeoutMs,
			signal: this.readLifetime.signal,
		};
	}

	private bindReadBudget(
		budget = this.createDownloadBudget(),
	): DownloadReadBudget {
		this.remainingReadTime(budget, "read admission");
		return { ...budget, signal: budget.signal ?? this.readLifetime.signal };
	}

	private remainingReadTime(
		budget: DownloadReadBudget | undefined,
		operation: string,
	): number {
		if (this.readsStopped || budget?.signal?.aborted) {
			throw new RemoteReadInterruptedError();
		}
		if (!budget) {
			return this.readTimeoutMs;
		}
		const remaining = budget.deadline - Date.now();
		if (remaining <= 0) {
			throw new RemoteReadTimeoutError(
				budget.timeoutMs,
				operation,
				"not-started",
			);
		}
		return remaining;
	}

	/** Presentation must never change transport success, retry count or budget. */
	private async waitBeforeRetry(
		delayMs: number,
		attempt: number,
		stage: string,
		budget?: DownloadReadBudget,
	): Promise<void> {
		const notify = (progress?: RetryProgress) => {
			try {
				this.retryCallback?.(progress);
			} catch (error) {
				logger.warn("Retry presentation failed", { error });
			}
		};
		notify({
			stage,
			attempt: attempt + 2,
			maxAttempts: stage === "polling" ? 120 : this.maxRetries + 1,
			delayMs,
		});
		try {
			await this.sleepBeforeReadRetry(delayMs, budget);
		} finally {
			notify();
		}
	}

	/** Backoff consumes the same budget, without starting another native read. */
	private async sleepBeforeReadRetry(
		delay: number,
		budget?: DownloadReadBudget,
	): Promise<void> {
		const remaining = this.remainingReadTime(budget, "download retry");
		await this.sleep(budget ? Math.min(delay, remaining) : delay);
		this.remainingReadTime(budget, "download retry");
	}

	/** Classify diagnostics without retaining paths or signed transfer URLs. */
	private getDownloadResourceKind(
		path: string,
	): "canonical" | "manifest" | "user" {
		const relative = toLocalPath(path, this.remotePath);
		if (relative === ".obsidian-encrypt.json") {
			return "manifest";
		}
		return relative === ".obsidian-sync-index.json" ||
			isRootIndexLockPath(relative)
			? "canonical"
			: "user";
	}

	private getApiReadCategory(endpoint: string): ApiReadCategory {
		let category: ApiReadCategory = "other";
		const query = endpoint.slice(endpoint.indexOf("?") + 1);
		const encodedPath = new URLSearchParams(query).get("path") ?? "";
		const kind = this.getDownloadResourceKind(encodedPath);
		if (kind === "manifest") {
			category = "manifest";
		} else if (kind === "canonical") {
			category = "index";
		} else if (endpoint.startsWith("/resources?")) {
			const path = normalizePath(encodedPath.replace(/^disk:\//, ""));
			category = path === this.remotePath ? "root" : "tree";
		}
		return category;
	}

	private sleep(ms: number): Promise<void> {
		return new Promise((resolve) => window.setTimeout(resolve, ms));
	}

	private getRetryDelay(attempt: number): number {
		return (
			this.retryDelay * Math.pow(2, attempt) +
			Math.floor(Math.random() * this.retryDelay)
		);
	}

	/**
	 * Wait for a server-side operation returned as HTTP 202.
	 */
	private async waitForAsyncOperation(
		response: RequestUrlResponse,
	): Promise<void> {
		if (response.status !== 202) {
			return;
		}
		const href = (response.json as { href?: unknown } | null)?.href;
		if (typeof href !== "string" || !href) {
			throw new Error(
				"Accepted async operation is missing its operation link; completion is unknown",
			);
		}
		const operationUrl = href.startsWith("http")
			? href
			: `${API_BASE_URL}${href.startsWith("/") ? "" : "/"}${href}`;
		const signal = this.bindReadBudget().signal;

		for (let attempt = 0; attempt < 120; attempt++) {
			const budget = this.bindReadBudget({
				...this.createDownloadBudget(),
				signal,
			});
			this.transportMetrics.polls++;
			const operationResponse = await this.readTransport.request(
				{
					url: operationUrl,
					method: "GET",
					headers: {
						Authorization: `OAuth ${this.token}`,
					},
					throw: false,
				},
				{
					operation: "operation status",
					endpoint: "/operations",
					category: "poll",
					attempt: attempt + 1,
				},
				budget,
				this.readTimeoutMs,
			);
			if (
				operationResponse.status < 200 ||
				operationResponse.status >= 300
			) {
				if (
					this.recovery(
						new YandexApiError(
							"Operation polling failed",
							operationResponse.status,
						),
						"poll",
						119 - attempt,
					).retry
				) {
					await this.waitBeforeRetry(
						this.getRetryDelay(attempt % 4),
						attempt,
						"polling",
						budget,
					);
					continue;
				}
				throw new YandexApiError(
					`Operation status HTTP ${operationResponse.status}`,
					operationResponse.status,
				);
			}
			const rawStatus = (
				operationResponse.json as { status?: unknown } | null
			)?.status;
			const status =
				typeof rawStatus === "string" ? rawStatus.toLowerCase() : "";
			if (status === "success") {
				return;
			}
			if (status === "failed") {
				throw new YandexApiError(
					"Yandex Disk asynchronous operation failed",
					409,
				);
			}
			await this.sleep(500);
		}
		throw new YandexApiError(
			"Yandex Disk asynchronous operation timed out",
			408,
		);
	}

	private isNotFoundError(e: unknown): boolean {
		return e instanceof YandexApiError && e.status === 404;
	}

	private isConflictError(e: unknown): boolean {
		return e instanceof YandexApiError && e.status === 409;
	}
}
