import { LocalFolderBlocksFileError } from "../sync/canonical/errors";
import { ForceScopeConflictError } from "../force-errors";
import { OperationFailure, ConcurrentSyncChangeError } from "../errors";
/**
 * Adapter for working with Obsidian Vault files
 */

import {
	App,
	TFile,
	TFolder,
	Vault,
	normalizePath as obsidianNormalize,
} from "obsidian";
import type { FileMetadata, YandexDiskSyncSettings } from "../types";
import { computeSha256, computeSha256FromString } from "../utils/hash-utils";
import {
	normalizePath,
	shouldSyncFile,
	shouldTraverseSyncDirectory,
	shouldInspectRawSyncPath,
	getDirectory,
	isInUnavailableDirectory,
	getPortablePathKey,
	hasHiddenSegment,
	hasPortablePathCollision,
	PortablePathIndex,
	getAncestorDirectories,
	assertForcePath,
	isForceSourcePath,
	isVaultTrashPath,
	preservesForceLocalPath,
	containsForceLocalPreservedPath,
} from "../utils/path-utils";
import { logger } from "../utils/logger";
import { runWithConcurrency } from "../utils/semaphore";

export interface LocalWriteGuard {
	expectedSha256: string | null;
	incomingSha256: string;
	validateBeforeWrite?: () => Promise<void>;
	hasPortableCollision?: (path: string) => boolean;
	beforeWrite?: () => void | (() => void);
	/** Record an admitted write only after its final bytes have been verified. */
	onVerified?: () => Promise<void>;
}

export class LocalFileChangedError extends ConcurrentSyncChangeError {
	constructor() {
		super("Local file changed; reconciliation required");
	}
}

export class VaultAdapter {
	private static readonly activeIncoming = new Set<string>();
	private app: App;
	private settings: YandexDiskSyncSettings;
	private localObservationReader?: (paths: readonly string[]) => number;
	private captureWriteLifetime?: () => () => void;

	/** Capture the owning engine's generation before preparing a local publication. */
	setWriteLifetimeGuard(capture: () => () => void): void {
		this.captureWriteLifetime = capture;
	}

	/** Reuse the lifecycle-owned watcher instead of registering a second observer. */
	setLocalObservationReader(
		read: (paths: readonly string[]) => number,
	): void {
		this.localObservationReader = read;
	}

	/** Reject local events admitted while asynchronous safety checks were running. */
	captureLocalObservation(paths: readonly string[]): () => void {
		const revision = this.localObservationReader?.(paths);
		return () => {
			if (revision !== this.localObservationReader?.(paths)) {
				throw new LocalFileChangedError();
			}
		};
	}

	constructor(app: App, settings: YandexDiskSyncSettings) {
		this.app = app;
		this.settings = settings;
	}

	/**
	 * Update settings
	 */
	updateSettings(settings: YandexDiskSyncSettings): void {
		this.settings = settings;
	}

	/**
	 * Get Vault
	 */
	get vault(): Vault {
		return this.app.vault;
	}

	/** Enumerate selected paths independently of Vault indexing or prior baselines. */
	async listSyncablePaths(
		unavailable?: Map<string, unknown>,
	): Promise<string[]> {
		const paths = new Set<string>();
		const directories = new Set([""]);
		const { syncPatterns, excludePatterns, syncHiddenFiles } =
			this.settings;
		for (const dir of directories) {
			// Do not follow an unbounded chain of linked directories.
			if (dir.split("/").length > 256) {
				throw new Error(
					"Local directory depth exceeds the safe traversal limit",
				);
			}
			let listed;
			try {
				listed = await this.vault.adapter.list(dir);
			} catch (error) {
				if (!dir || !unavailable) {
					throw error;
				}
				unavailable.set(dir, error);
				continue;
			}
			for (const path of [...listed.files, ...listed.folders]) {
				assertForcePath(path);
				if (getDirectory(path) !== dir) {
					throw new Error("Local listing escaped its parent");
				}
			}
			for (const path of listed.folders) {
				if (
					shouldTraverseSyncDirectory(
						path,
						syncPatterns,
						excludePatterns,
						syncHiddenFiles,
						this.vault.configDir,
						this.settings.hiddenPatternMode === "explicit",
					)
				) {
					directories.add(path);
				}
			}
			for (const path of listed.files) {
				if (this.shouldSync(path)) {
					paths.add(path);
				}
			}
		}
		for (const file of this.vault.getFiles()) {
			if (
				!paths.has(file.path) &&
				!isInUnavailableDirectory(file.path, unavailable) &&
				this.shouldSync(file.path)
			) {
				throw new LocalFileChangedError();
			}
		}
		if (hasPortablePathCollision(paths, [...directories].filter(Boolean))) {
			throw new Error("Portable local path collision");
		}
		return [...paths];
	}

	/** Include unsynchronized files and empty folders when validating a write. */
	getLocalPathEntries(): { files: string[]; folders: string[] } {
		const files: string[] = [];
		const folders: string[] = [];
		for (const entry of this.vault.getAllLoadedFiles()) {
			if (
				!entry.path ||
				entry.path === "/" ||
				isVaultTrashPath(entry.path)
			) {
				continue;
			}
			(entry instanceof TFolder ? folders : files).push(entry.path);
		}
		return { files, folders };
	}

	/**
	 * Check if file should be synchronized
	 */
	shouldSync(path: string): boolean {
		return shouldSyncFile(
			path,
			this.settings.syncPatterns,
			this.settings.excludePatterns,
			this.settings.syncHiddenFiles,
			this.app.vault.configDir,
			this.settings.hiddenPatternMode === "explicit",
		);
	}

	/** Apply shared raw-path protection before attempting filename decryption. */
	shouldInspectRaw(path: string, encrypted: boolean): boolean {
		return shouldInspectRawSyncPath(
			path,
			this.settings.syncPatterns,
			this.settings.excludePatterns,
			this.settings.syncHiddenFiles,
			this.app.vault.configDir,
			encrypted,
			this.settings.hiddenPatternMode === "explicit",
		);
	}

	/** Walk actual storage, including hidden configuration and empty directories. */
	async getForceTree(
		source: boolean,
		inspect: (path: string, directory: boolean) => boolean = () => true,
		root = "",
	): Promise<{ files: string[]; directories: string[] }> {
		const files: string[] = [];
		const directories: string[] = [];
		const visit = async (directory: string) => {
			const listed = await this.vault.adapter.list(directory);
			const folders = new Set(listed.folders);
			for (const path of [...listed.files, ...listed.folders]) {
				assertForcePath(path);
				if (getDirectory(path) !== directory) {
					throw new Error("Force local listing escaped its parent");
				}
				if (
					source
						? !isForceSourcePath(path, this.vault.configDir)
						: preservesForceLocalPath(path, this.vault.configDir)
				) {
					// Before trashing a whole subtree, skipped local installations must veto deletion.
					if (!source && root) {
						throw new ForceScopeConflictError();
					}
					continue;
				}
				const directoryEntry = folders.has(path);
				if (!inspect(path, directoryEntry)) {
					continue;
				}
				if (directoryEntry) {
					directories.push(path);
					await visit(path);
				} else {
					files.push(path);
				}
			}
		};
		await visit(root);
		return { files: files.sort(), directories: directories.sort() };
	}

	/** Read hidden storage through the public adapter and loaded files through Vault. */
	async readForceFile(path: string): Promise<ArrayBuffer> {
		assertForcePath(path);
		return this.getFile(path)
			? this.readFile(path)
			: this.vault.adapter.readBinary(path);
	}

	/** Delete a visible replacement target using Obsidian's deletion preference. */
	async deleteForcePath(
		path: string,
		beforeMutation?: () => Promise<void | (() => void)>,
		observe?: () => void | (() => void),
		emptyOnly = false,
		expectedHash?: string | null,
	): Promise<void> {
		assertForcePath(path);
		if (
			preservesForceLocalPath(path, this.vault.configDir) ||
			containsForceLocalPreservedPath(path, this.vault.configDir)
		) {
			throw new ForceScopeConflictError();
		}
		const entry = this.vault.getAbstractFileByPath(path);
		const assertObserved = this.captureLocalObservation([path]);
		const assertPrepared = await beforeMutation?.();
		const stat = await this.vault.adapter.stat(path);
		if (
			entry &&
			(!stat ||
				(stat.type === "folder") !== entry instanceof TFolder ||
				(emptyOnly && stat.type !== "folder") ||
				(expectedHash && stat.type !== "file"))
		) {
			throw new LocalFileChangedError();
		}
		if (entry instanceof TFolder) {
			const tree = await this.getForceTree(false, undefined, path);
			if (
				emptyOnly &&
				(tree.files.length ||
					tree.directories.some((child) => child !== path))
			) {
				throw new LocalFileChangedError();
			}
			if (
				[...tree.files, ...tree.directories].some(
					(child) => !this.vault.getAbstractFileByPath(child),
				)
			) {
				throw new ForceScopeConflictError();
			}
		}
		if (
			this.vault.getAbstractFileByPath(path) !== entry ||
			(entry && entry.path !== path)
		) {
			throw new LocalFileChangedError();
		}
		if (
			entry instanceof TFile &&
			expectedHash &&
			(await computeSha256(await this.readForceFile(path))) !==
				expectedHash
		) {
			throw new LocalFileChangedError();
		}
		assertObserved();
		assertPrepared?.();
		if (!entry) {
			if (stat) {
				throw new ForceScopeConflictError();
			}
			return;
		}
		await this.observeMutation(
			() => this.app.fileManager.trashFile(entry),
			observe,
		);
		if (await this.vault.adapter.exists(path)) {
			throw new Error("Local replacement deletion was not confirmed");
		}
	}

	/** Make a Force directory only after explicit deletion has removed its blockers. */
	async createForceDirectory(
		path: string,
		beforeMutation?: () => void,
	): Promise<void> {
		if (preservesForceLocalPath(path, this.vault.configDir)) {
			throw new ForceScopeConflictError();
		}
		for (const directory of [...getAncestorDirectories([path])]
			.reverse()
			.concat(path)) {
			assertForcePath(directory);
			const stat = await this.vault.adapter.stat(directory);
			if (stat && stat.type !== "folder") {
				throw new ForceScopeConflictError();
			}
			if (!stat) {
				beforeMutation?.();
				await this.vault.adapter.mkdir(directory);
			}
		}
	}

	/** Write directly to the final Force path without snapshots or protective copies. */
	async writeForceFile(
		path: string,
		content: ArrayBuffer,
		beforeMutation?: () => void,
		observe?: () => void | (() => void),
	): Promise<void> {
		assertForcePath(path);
		if (
			preservesForceLocalPath(path, this.vault.configDir) ||
			containsForceLocalPreservedPath(path, this.vault.configDir)
		) {
			throw new Error(
				"Force source collides with its local installation",
			);
		}
		const parent = getDirectory(path);
		if (parent) {
			await this.createForceDirectory(parent, beforeMutation);
		}
		// Deletion is a separate, verified action. A copy can only create a missing target.
		if (hasHiddenSegment(path)) {
			await this.createHiddenFile(
				path,
				content,
				{
					expectedSha256: null,
					incomingSha256: await computeSha256(content),
					beforeWrite: observe,
				},
				beforeMutation,
			);
			return;
		}
		const assertObserved = this.captureLocalObservation([path]);
		const stat = await this.vault.adapter.stat(path);
		assertObserved();
		if (stat || this.vault.getAbstractFileByPath(path)) {
			throw new LocalFileChangedError();
		}
		beforeMutation?.();
		await this.observeMutation(async () => {
			await this.vault.createBinary(path, content);
		}, observe);
	}

	/** Retire the exact event expectation even when native storage rejects a mutation. */
	private async observeMutation<T>(
		mutate: () => Promise<T>,
		observe?: () => void | (() => void),
	): Promise<T> {
		const release = observe?.();
		try {
			return await mutate();
		} finally {
			release?.();
		}
	}

	/**
	 * Get file by path
	 */
	getFile(path: string): TFile | null {
		const abstractFile = this.vault.getAbstractFileByPath(
			normalizePath(path),
		);
		if (abstractFile instanceof TFile) {
			return abstractFile;
		}
		return null;
	}

	/**
	 * Return cached timestamps only. Content identity always uses the plaintext hash.
	 */
	getFileMtime(path: string): number | null {
		return this.getFile(path)?.stat.mtime ?? null;
	}
	async fileExists(path: string): Promise<boolean> {
		return (
			this.getFile(path) !== null ||
			(await this.statExact(path))?.type === "file"
		);
	}

	/**
	 * Get folder by path
	 */
	getFolder(path: string): TFolder | null {
		const abstractFile = this.vault.getAbstractFileByPath(
			normalizePath(path),
		);
		if (abstractFile instanceof TFolder) {
			return abstractFile;
		}
		return null;
	}

	/**
	 * Check folder existence
	 */
	async folderExists(path: string): Promise<boolean> {
		return (
			this.getFolder(path) !== null ||
			(await this.statExact(path))?.type === "folder"
		);
	}

	/** Check names on storage too. Vault omits dotfiles and their parents. */
	async hasPhysicalPathCollision(path: string): Promise<boolean> {
		assertForcePath(path);
		let parent = "";
		for (const name of path.split("/")) {
			const child = parent ? parent + "/" + name : name;
			const key = getPortablePathKey(child);
			const { files, folders } = await this.vault.adapter.list(parent);
			if (files.some((file) => getPortablePathKey(file) === key)) {
				return true;
			}
			const matches = folders.filter(
				(dir) => getPortablePathKey(dir) === key,
			);
			if (!matches.length) {
				return false;
			}
			if (
				child === path ||
				matches.length !== 1 ||
				matches[0] !== child
			) {
				return true;
			}
			parent = child;
		}
		return true;
	}

	/** A case-insensitive alias must never authorize a mutation. */
	private async statExact(path: string) {
		assertForcePath(path);
		const adapter = this.vault.adapter;
		const stat = await adapter.stat(path);
		if (stat && !(await adapter.exists(path, true))) {
			throw new Error("Portable local path collision");
		}
		return stat;
	}

	/** Prefer Vault for indexed files, otherwise read the exact storage path. */
	async readFile(path: string): Promise<ArrayBuffer> {
		const file = this.getFile(path);
		if (file) {
			return await this.vault.readBinary(file);
		}
		if ((await this.statExact(path))?.type !== "file") {
			throw new LocalFileChangedError();
		}
		return await this.vault.adapter.readBinary(path);
	}

	/** Guard both creation and replacement, then verify the bytes independently of Vault events. */
	async writeFile(
		path: string,
		content: ArrayBuffer,
		guard: LocalWriteGuard,
	): Promise<void> {
		assertForcePath(path);
		const assertActive = this.captureWriteLifetime?.();
		const dir = getDirectory(path);
		if (dir) {
			await this.createFolderRecursive(dir);
		}
		if (guard.expectedSha256 === null && hasHiddenSegment(path)) {
			await this.createHiddenFile(path, content, guard, assertActive);
			if (guard.onVerified) {
				await guard.onVerified();
			}
			assertActive?.();
			return;
		}
		await guard.validateBeforeWrite?.();
		const assertObserved = this.captureLocalObservation([path]);
		const file = this.getFile(path);
		this.assertPortableWrite(path, guard);
		await this.assertLocalIdentity(path, guard.expectedSha256);
		if (this.getFile(path) !== file) {
			throw new LocalFileChangedError();
		}
		// No await between the last watcher check and dispatch.
		assertObserved();
		assertActive?.();
		await this.observeMutation(async () => {
			if (file) {
				await this.vault.modifyBinary(file, content);
			} else if (guard.expectedSha256 !== null) {
				await this.vault.adapter.writeBinary(path, content);
			} else {
				try {
					await this.vault.createBinary(path, content);
				} catch (error) {
					if (
						(await this.fileExists(path)) ||
						(await this.folderExists(path))
					) {
						throw new LocalFileChangedError();
					}
					throw error;
				}
			}
		}, guard.beforeWrite);
		await this.assertLocalIdentity(path, guard.incomingSha256);
		if (guard.onVerified) {
			await guard.onVerified();
		}
	}

	/** Reuse only an unchanged prefix of the live Vault listing, even when events were lost. */
	createPortableWriteCheck(): (path: string) => boolean {
		const previous: { path: string; folder: boolean }[] = [];
		let index = new PortablePathIndex();
		return (path) => {
			const entries = this.vault.getAllLoadedFiles();
			if (
				entries.length < previous.length ||
				previous.some((item, i) => {
					const entry = entries[i]!;
					return (
						item.path !== entry.path ||
						item.folder !== entry instanceof TFolder
					);
				})
			) {
				index = new PortablePathIndex();
				previous.length = 0;
			}
			for (let i = previous.length; i < entries.length; i++) {
				const entry = entries[i]!;
				const name = entry.path;
				const folder = entry instanceof TFolder;
				if (
					name &&
					name !== "/" &&
					!isVaultTrashPath(name) &&
					index.inspect(name, !folder, true)
				) {
					// A partial insertion must not survive the next listing.
					index = new PortablePathIndex();
					previous.length = 0;
					return true;
				}
				previous.push({ path: name, folder });
			}
			return index.inspect(path, true, false);
		};
	}

	private assertPortableWrite(path: string, guard: LocalWriteGuard): void {
		const collides =
			guard.hasPortableCollision ?? this.createPortableWriteCheck();
		if (collides(path)) {
			throw new Error("Portable local path collision");
		}
	}

	private async incomingDirectory(): Promise<string> {
		const owner = await computeSha256FromString(this.settings.deviceId);
		return obsidianNormalize(
			`${this.vault.configDir}/plugins/yandex-disk-sync/incoming/${owner}`,
		);
	}

	/** Vault.createBinary may overwrite a concurrent creation outside the Vault tree. */
	private async createHiddenFile(
		path: string,
		content: ArrayBuffer,
		guard: LocalWriteGuard,
		assertActive?: () => void,
	): Promise<void> {
		const assertObserved = this.captureLocalObservation([path]);
		const adapter = this.vault.adapter;
		const dir = await this.incomingDirectory();
		await this.ensureAdapterDirectory(dir);
		const temp = `${dir}/${crypto.randomUUID()}.part`;
		if (
			(await this.statExact(dir))?.type !== "folder" ||
			(await this.statExact(temp))
		) {
			throw new Error("Invalid incoming file location");
		}
		VaultAdapter.activeIncoming.add(temp);
		try {
			assertActive?.();
			await adapter.writeBinary(temp, content);
			await guard.validateBeforeWrite?.();
			// Authority checks can wait on the network. Verify the source after that wait.
			if (
				(await computeSha256(await adapter.readBinary(temp))) !==
				guard.incomingSha256
			) {
				throw new Error("Incoming file verification failed");
			}
			const occupied = await this.statExact(path);
			if (occupied?.type === "folder") {
				throw new LocalFolderBlocksFileError(path);
			}
			if (occupied || this.getFile(path)) {
				throw new LocalFileChangedError();
			}
			this.assertPortableWrite(path, guard);
			assertObserved();
			assertActive?.();
			const refused = await this.observeMutation(async () => {
				try {
					await adapter.copy(temp, path);
					return null;
				} catch (error) {
					return { error };
				}
			}, guard.beforeWrite);
			// Retire the watcher expectation before checking an ambiguous copy.
			if (refused) {
				const target = await this.statExact(path);
				if (!target) {
					throw refused.error;
				}
				if (target.type !== "file") {
					throw new LocalFolderBlocksFileError(path);
				}
				await guard.validateBeforeWrite?.();
			}
			if (
				(await this.statExact(path))?.type !== "file" ||
				(await computeSha256(await adapter.readBinary(path))) !==
					guard.incomingSha256
			) {
				throw new LocalFileChangedError();
			}
		} finally {
			try {
				if ((await this.statExact(temp))?.type === "file") {
					await adapter.remove(temp);
				}
			} catch {
				logger.warn("Incoming file cleanup deferred");
			} finally {
				VaultAdapter.activeIncoming.delete(temp);
			}
		}
	}

	/** Reclaim only old, installation-owned parts. Leave recent files to other running instances. */
	async cleanupIncomingFiles(assertActive: () => void): Promise<number> {
		if (!this.settings.deviceId) {
			return 0;
		}
		const dir = await this.incomingDirectory();
		assertActive();
		if ((await this.statExact(dir))?.type !== "folder") {
			return 0;
		}
		const cutoff = Date.now() - 24 * 60 * 60 * 1000;
		let removed = 0;
		const { files } = await this.vault.adapter.list(dir);
		for (const path of files) {
			assertActive();
			if (
				getDirectory(path) !== dir ||
				!/^([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\.part$/.test(
					path.slice(dir.length + 1),
				)
			) {
				continue;
			}
			const stat = await this.statExact(path);
			assertActive();
			if (
				stat?.type === "file" &&
				stat.mtime < cutoff &&
				!VaultAdapter.activeIncoming.has(path)
			) {
				await this.vault.adapter.remove(path);
				removed++;
			}
		}
		return removed;
	}

	/** Revalidate the local snapshot after asynchronous preparation. */
	async assertLocalIdentity(
		path: string,
		expectedSha256: string | null,
	): Promise<void> {
		const actual = (await this.fileExists(path))
			? await computeSha256(await this.readFile(path))
			: null;
		if (actual !== expectedSha256) {
			throw new LocalFileChangedError();
		}
	}

	/** Preserve the local trash policy when the selected file has no TFile. */
	async deleteFile(path: string): Promise<void> {
		const file = this.getFile(path);
		if (file) {
			await this.app.fileManager.trashFile(file);
		} else if ((await this.statExact(path))?.type === "file") {
			await this.vault.adapter.trashLocal(path);
		}
		if (await this.statExact(path)) {
			throw new LocalFileChangedError();
		}
	}

	/** Create only missing parents, allowing other downloads to finish first. */
	async createFolderRecursive(path: string): Promise<void> {
		const parts = normalizePath(path).split("/");
		let currentPath = "";

		for (const part of parts) {
			currentPath = currentPath ? `${currentPath}/${part}` : part;
			if (await this.folderExists(currentPath)) {
				continue;
			}
			try {
				if (await this.fileExists(currentPath)) {
					throw new Error("File blocks local folder");
				}
				if (hasHiddenSegment(currentPath)) {
					await this.vault.adapter.mkdir(currentPath);
				} else {
					await this.vault.createFolder(currentPath);
				}
			} catch (error) {
				if (!(await this.folderExists(currentPath))) {
					throw error;
				}
			}
		}
	}

	/** Prune empty ancestors non-recursively so a hidden or newly created child survives. */
	async pruneEmptyLocalAncestors(
		filePath: string,
		canPrune?: (path: string) => boolean,
		observe?: (path: string) => void | (() => void),
	): Promise<void> {
		const configDir = this.app.vault.configDir;
		let dir = getDirectory(normalizePath(filePath));
		while (dir) {
			if (dir === configDir || (canPrune && !canPrune(dir))) {
				break;
			}
			const folder = this.getFolder(dir);
			if (!folder || folder.children.length > 0) {
				break;
			}
			try {
				const { files, folders } = await this.vault.adapter.list(dir);
				if (files.length > 0 || folders.length > 0) {
					break;
				}
				await this.observeMutation(
					() => this.vault.adapter.rmdir(dir, false),
					() => observe?.(dir),
				);
				logger.debug(`Pruned empty local folder: ${dir}`);
			} catch (e) {
				logger.warn(`Failed to prune empty local folder ${dir}:`, {
					error: e,
				});
				break;
			}
			dir = getDirectory(dir);
		}
	}

	private copyDirectory(): string {
		return obsidianNormalize(
			this.vault.configDir + "/plugins/yandex-disk-sync/overwritten",
		);
	}

	async backupOverwrittenFile(
		originalPath: string,
		content: ArrayBuffer,
	): Promise<string> {
		try {
			const backupDir = this.copyDirectory();
			const hash = await computeSha256(content);
			const safeName = originalPath
				.replace(/[\\/]+/g, "__")
				.replace(/[\r\n]/g, "_");
			const label = Array.from(safeName).slice(-36).join("");
			const backupName = `v2-${hash}-${crypto.randomUUID()}-${label}`;
			const backupPath = backupDir + "/" + backupName;
			await this.ensureAdapterDirectory(backupDir);
			await this.vault.adapter.writeBinary(backupPath, content);
			const backupStat = await this.vault.adapter.stat(backupPath);
			if (
				!backupStat ||
				backupStat.type !== "file" ||
				backupStat.size !== content.byteLength ||
				(await computeSha256(
					await this.vault.adapter.readBinary(backupPath),
				)) !== hash
			) {
				// Discard only the incomplete copy created by this attempt.
				if (backupStat?.type === "file") {
					await this.vault.adapter.remove(backupPath).catch(() => {});
				}
				throw new Error("Written backup could not be verified");
			}
			logger.info("Verified protective copy");
			return backupPath;
		} catch (error) {
			const failure = new OperationFailure(
				error,
				{
					stage: "protective-backup",
					path: originalPath,
					action: "local",
					outcome: "stopped-before-write",
				},
				{ category: "safety", code: "mandatory-backup-failed" },
			);
			logger.warn("Mandatory protective backup failed", {
				error: failure,
			});
			throw failure;
		}
	}

	/**
	 * Remove backup files under `overwritten/` older than `maxAgeDays`. Called
	 * once at plugin load to keep the backup directory from growing without
	 * bound. Each backup is trashed (recoverable) and counted. Errors per-file
	 * are logged and skipped so one bad file doesn't abort the whole sweep.
	 */
	async cleanupOldBackups(
		maxAgeDays = 30,
		assertActive: () => void = () => {},
	): Promise<number> {
		assertActive();
		const backupDir = this.copyDirectory();
		if (!(await this.vault.adapter.exists(backupDir))) {
			return 0;
		}

		const cutoff = Date.now() - maxAgeDays * 24 * 60 * 60 * 1000;
		let removed = 0;
		const listed = await this.vault.adapter.list(backupDir);
		for (const backupPath of listed.files) {
			assertActive();
			try {
				const stat = await this.vault.adapter.stat(backupPath);
				assertActive();
				if (stat?.type === "file" && stat.mtime < cutoff) {
					if (await this.vault.adapter.trashSystem(backupPath)) {
						removed++;
					} else {
						logger.warn(
							"System trash is unavailable, preserving stale backup",
						);
					}
				}
			} catch (e) {
				logger.warn("Failed to remove stale backup", {
					error: e,
				});
			}
		}
		assertActive();
		if (removed > 0) {
			logger.info(
				`Cleaned up ${removed} stale overwritten-file backup(s) older than ${maxAgeDays}d`,
			);
		}
		return removed;
	}

	/**
	 * Create a physical vault directory without relying on the Vault cache.
	 * Hidden config folders are not guaranteed to be represented as TFolder.
	 */
	private async ensureAdapterDirectory(path: string): Promise<void> {
		const parts = obsidianNormalize(path).split("/");
		let currentPath = "";
		for (const part of parts) {
			currentPath = currentPath ? `${currentPath}/${part}` : part;
			if (await this.vault.adapter.exists(currentPath)) {
				continue;
			}
			try {
				await this.vault.adapter.mkdir(currentPath);
			} catch (error) {
				if (!(await this.vault.adapter.exists(currentPath))) {
					throw error;
				}
			}
		}
	}

	/**
	 * Get metadata of synchronizable files; strict snapshots fail on any unreadable file.
	 */
	async getAllFileMetadata(
		unavailable?: Map<string, unknown>,
	): Promise<Map<string, FileMetadata>> {
		const paths = await this.listSyncablePaths(unavailable);
		const tasks = paths.map(
			(path) => async (): Promise<[string, FileMetadata]> => {
				const file = this.getFile(path);
				const stat = file?.stat ?? (await this.statExact(path));
				if (!stat || ("type" in stat && stat.type !== "file")) {
					throw new LocalFileChangedError();
				}
				const mtime = stat.mtime;
				const content = file
					? await this.vault.readBinary(file)
					: await this.vault.adapter.readBinary(path);
				const sha256 = await computeSha256(content);
				const latest = file?.stat ?? (await this.statExact(path));
				if (
					this.getFile(path) !== file ||
					!latest ||
					latest.mtime !== mtime ||
					latest.size !== content.byteLength ||
					("type" in latest && latest.type !== "file")
				) {
					throw new LocalFileChangedError();
				}
				return [
					path,
					{
						path,
						sha256,
						size: content.byteLength,
						mtime,
						syncedAt: 0,
					},
				];
			},
		);
		return new Map(await runWithConcurrency(tasks, 10));
	}
}
