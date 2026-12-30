/**
 * Path utilities
 */

/** System-protected paths that should never be synchronized */
const PROTECTED_PATHS = [
	".backup",
	".obsidian-sync-index.json",
	".obsidian-encrypt.json",
];

export const REMOTE_INDEX_LOCK_PREFIX = ".obsidian-sync-index.lock.";
const PROTECTED_PATH_PREFIXES = [REMOTE_INDEX_LOCK_PREFIX];
const PLUGIN_DIRECTORY_NAMES = new Set([
	"yandex-disk-sync",
	"obsidian-yandex-disk-sync",
]);
const LEGACY_LOG_DIRECTORY = "yandex-disk-sync";

/** Validate a literal vault-relative path before a Force filesystem operation. */
export function assertForcePath(path: string): void {
	if (
		!path ||
		normalizePath(path) !== path ||
		path.includes("\0") ||
		path.split("/").some((part) => part === "." || part === "..")
	) {
		throw new Error("Force path is outside the selected tree or invalid");
	}
}

export const VAULT_TRASH_DIRECTORY = ".trash";

/** Dot-prefixed entries can be present in storage but absent from the Vault tree. */
export function hasHiddenSegment(path: string): boolean {
	return path.split("/").some((part) => part.startsWith("."));
}

/** Reserve Obsidian's vault-root trash without reserving nested names or codec metadata. */
export function isVaultTrashPath(path: string): boolean {
	return (
		normalizePath(path).split("/", 1)[0]?.toLowerCase() ===
		VAULT_TRASH_DIRECTORY
	);
}

/** A six-byte trash name plus the 16-byte authentication tag encodes to 30 characters. */
export function mayBeEncodedVaultTrashRoot(path: string): boolean {
	return /^[A-Za-z0-9_-]{29}[AQgw](?:\/|$)/.test(path);
}

/** Reserve only the root service namespace; nested names remain literal user paths. */
export function isForceServicePath(path: string): boolean {
	const root = path.split("/")[0]!;
	return (
		root === ".obsidian-sync-index.json" ||
		root === ".obsidian-encrypt.json" ||
		root.startsWith(REMOTE_INDEX_LOCK_PREFIX)
	);
}

/** Protect sync plugin files and legacy logs across profiles and case variants. */
export function isSyncStorage(path: string, configDir?: string): boolean {
	const key = getPortablePathKey(path);
	const root = key.split("/")[0]!;
	return (
		isLegacyPluginDataPath(key) ||
		(root.startsWith(".") &&
			(key === root + "/" + LEGACY_LOG_DIRECTORY ||
				key.startsWith(root + "/" + LEGACY_LOG_DIRECTORY + "/"))) ||
		Boolean(
			configDir && isForcePluginPath(key, getPortablePathKey(configDir)),
		)
	);
}

/** Keep the installed sync plugin, its state and its old log directory local. */
export function isForcePluginPath(path: string, configDir: string): boolean {
	return (
		[...PLUGIN_DIRECTORY_NAMES].some((name) => {
			const plugin = joinPath(configDir, "plugins", name);
			return path === plugin || path.startsWith(`${plugin}/`);
		}) ||
		path === joinPath(configDir, LEGACY_LOG_DIRECTORY) ||
		path.startsWith(`${joinPath(configDir, LEGACY_LOG_DIRECTORY)}/`)
	);
}

/** Match both historical timestamps and current names with a random suffix. */
export function matchBackupName(name: string): RegExpMatchArray | null {
	return name.match(
		/^backup_(\d{4})-(\d{2})-(\d{2})_(\d{2})-(\d{2})-(\d{2})(?:-(\d{3})_[A-Za-z0-9_-]{16})?(?:\.enc)?\.zip$/,
	);
}

/** Only direct children with the current random suffix are single-use archive targets. */
export function isUniqueBackupPath(relative: string): boolean {
	const prefix = ".backup/";
	if (!relative.startsWith(prefix)) {
		return false;
	}
	const match = matchBackupName(relative.slice(prefix.length));
	const millisecondsWithRandomSuffix = match?.[7];
	return millisecondsWithRandomSuffix !== undefined;
}

/** Protect the Force/archive namespace before applying caller-specific user filters. */
export function isForceSourcePath(path: string, configDir: string): boolean {
	return (
		!isVaultTrashPath(path) &&
		path !== ".backup" &&
		!path.startsWith(".backup/") &&
		!isForceServicePath(path) &&
		!isSyncStorage(path, configDir)
	);
}

/** A local purge must descend into ancestors instead of deleting the running plugin. */
export function preservesForceLocalPath(
	path: string,
	configDir: string,
): boolean {
	return (
		isVaultTrashPath(path) ||
		path === ".backup" ||
		path.startsWith(".backup/") ||
		isSyncStorage(path, configDir)
	);
}

export function containsForceLocalPreservedPath(
	path: string,
	configDir: string,
): boolean {
	return [...PLUGIN_DIRECTORY_NAMES]
		.map((name) => joinPath(configDir, "plugins", name))
		.concat(joinPath(configDir, LEGACY_LOG_DIRECTORY))
		.some((protectedPath) => protectedPath.startsWith(`${path}/`));
}

/**
 * Path normalization (remove leading/trailing slashes, replace backslashes)
 */
export function normalizePath(path: string): string {
	return path
		.replace(/\\/g, "/")
		.replace(/^\/+/, "")
		.replace(/\/+$/, "")
		.replace(/\/+/g, "/");
}

/**
 * Path parts joining
 */
export function joinPath(...parts: string[]): string {
	return normalizePath(parts.filter(Boolean).join("/"));
}

/**
 * Get file name from path
 */
export function getFileName(path: string): string {
	const normalized = normalizePath(path);
	const lastSlash = normalized.lastIndexOf("/");
	return lastSlash >= 0 ? normalized.slice(lastSlash + 1) : normalized;
}

/**
 * Get directory from path
 */
export function getDirectory(path: string): string {
	const normalized = normalizePath(path);
	const lastSlash = normalized.lastIndexOf("/");
	return lastSlash >= 0 ? normalized.slice(0, lastSlash) : "";
}

/**
 * Collect unique ancestor directories without sorting.
 */
export function getAncestorDirectories(
	filePaths: Iterable<string>,
): Set<string> {
	const directories = new Set<string>();
	for (const filePath of filePaths) {
		let directory = getDirectory(filePath);
		while (directory) {
			directories.add(directory);
			directory = getDirectory(directory);
		}
	}
	return directories;
}

/** Keep an unreadable directory and all its descendants out of a partial scan. */
export function isInUnavailableDirectory(
	path: string,
	unavailable?: ReadonlyMap<string, unknown>,
): boolean {
	if (!unavailable?.size) {
		return false;
	}
	for (let current = path; current; current = getDirectory(current)) {
		if (unavailable.has(current)) {
			return true;
		}
	}
	return false;
}

/** Collect unique ancestors in deletion order, without changing path policy. */
export function getAncestorDirectoriesDeepestFirst(
	filePaths: Iterable<string>,
): string[] {
	return [...getAncestorDirectories(filePaths)].sort((left, right) => {
		const depthDifference =
			right.split("/").length - left.split("/").length;
		return depthDifference || left.localeCompare(right);
	});
}

/**
 * Get file extension
 */
export function getExtension(path: string): string {
	const fileName = getFileName(path);
	const lastDot = fileName.lastIndexOf(".");
	return lastDot > 0 ? fileName.slice(lastDot + 1) : "";
}

/**
 * Convert remote path to local path
 */
export function toLocalPath(
	fullRemotePath: string,
	remoteBasePath: string,
): string {
	const normalized = normalizePath(fullRemotePath);
	const base = normalizePath(remoteBasePath);

	// Remove "disk:/" prefix if present
	const cleanPath = normalized.replace(/^disk:\//, "");
	const cleanBase = base.replace(/^disk:\//, "");

	if (cleanPath.startsWith(cleanBase + "/")) {
		return cleanPath.slice(cleanBase.length + 1);
	}
	if (cleanPath === cleanBase) {
		return "";
	}
	return cleanPath;
}

/**
 * Check if path is protected from synchronization
 */
export function isProtectedPath(path: string): boolean {
	const normalized = normalizePath(path);
	const parts = normalized.split("/");

	// Check if any part of the path matches protected paths
	return parts.some(
		(part) =>
			PROTECTED_PATHS.includes(part) ||
			PROTECTED_PATH_PREFIXES.some((prefix) => part.startsWith(prefix)),
	);
}

/** Detect plugin data that stable 1.1 could expose when syncing `.obsidian`. */
export function isLegacyPluginDataPath(path: string): boolean {
	const parts = normalizePath(path).split("/");
	for (let index = 0; index < parts.length - 1; index++) {
		if (
			parts[index] === "plugins" &&
			PLUGIN_DIRECTORY_NAMES.has(parts[index + 1] ?? "")
		) {
			return true;
		}
	}
	return false;
}

/**
 * Return true when a stable user path collides with a current service name.
 * Such paths must be renamed manually instead of disappearing from migration.
 */
export function isLegacyServicePathCollision(path: string): boolean {
	return isProtectedPath(path);
}

/** Only root files in the reserved namespace can be canonical transaction locks. */
export function isRootIndexLockPath(path: string): boolean {
	return (
		path === normalizePath(path) &&
		!path.includes("/") &&
		path.startsWith(REMOTE_INDEX_LOCK_PREFIX) &&
		path.length > REMOTE_INDEX_LOCK_PREFIX.length
	);
}

/** Compare logical vault paths across case-insensitive and Unicode-normalizing filesystems. */
export function getPortablePathKey(path: string): string {
	return path.normalize("NFC").toLocaleLowerCase("en-US");
}

/** Index exact spelling and file/folder identity at every portable path prefix. */
export class PortablePathIndex {
	private readonly observed = new Map<
		string,
		{ spelling: string; file: boolean }
	>();
	inspect(path: string, file: boolean, record: boolean): boolean {
		const segments = normalizePath(path).split("/");
		for (let i = 1; i <= segments.length; i++) {
			const spelling = segments.slice(0, i).join("/");
			if (!spelling) {
				continue;
			}
			const key = getPortablePathKey(spelling);
			const isFile = file && i === segments.length;
			const previous = this.observed.get(key);
			if (
				previous &&
				(previous.spelling !== spelling || previous.file !== isFile)
			) {
				return true;
			}
			if (record) {
				this.observed.set(key, { spelling, file: isFile });
			}
		}
		return false;
	}
}

/** Check a portable tree and its intersections with independently retained paths. */
export function hasPortablePathCollision(
	paths: Iterable<string>,
	folders: Iterable<string> = [],
	retained?: { files: Iterable<string>; directories: Iterable<string> },
): boolean {
	const index = new PortablePathIndex();
	for (const path of folders) {
		if (index.inspect(path, false, true)) {
			return true;
		}
	}
	for (const path of paths) {
		if (index.inspect(path, true, true)) {
			return true;
		}
	}
	if (retained) {
		for (const path of retained.directories) {
			if (index.inspect(path, false, false)) {
				return true;
			}
		}
		for (const path of retained.files) {
			if (index.inspect(path, true, false)) {
				return true;
			}
		}
	}
	return false;
}

/**
 * Simple pattern matching (supports * and **)
 */
export function matchPattern(path: string, pattern: string): boolean {
	const normalizedPath = normalizePath(path);
	const normalizedPattern = normalizePath(pattern);

	// Convert glob pattern to regular expression
	const regexPattern = normalizedPattern
		.replace(/[.+^${}()|[\]\\]/g, "\\$&") // Escape regex special chars
		.replace(/\*\*/g, "<<<GLOBSTAR>>>") // Temporary replacement for **
		.replace(/\*/g, "[^/]*") // * = any chars except /
		.replace(/<<<GLOBSTAR>>>/g, ".*"); // ** = any chars including /

	const regex = new RegExp(`^${regexPattern}$`);
	return regex.test(normalizedPath);
}

/**
 * Check if path matches any pattern in list
 */
export function matchesPatterns(path: string, patterns: string[]): boolean {
	return patterns.some((pattern) => matchPattern(path, pattern));
}

/** Find the first hidden boundary. A general wildcard must not cross it. */
function hiddenRoot(path: string, configDir?: string): string | undefined {
	if (configDir && (path === configDir || path.startsWith(configDir + "/"))) {
		return configDir;
	}
	const segment = /(?:^|\/)\.[^/]*/.exec(path);
	return segment
		? path.slice(0, segment.index + segment[0].length)
		: undefined;
}

/** Only an explicit dot segment or the named configuration root can opt in. */
export function isExplicitHiddenPattern(
	pattern: string,
	configDir?: string,
): boolean {
	return hiddenRoot(normalizePath(pattern), configDir) !== undefined;
}

/** Literal directory exclusions apply to descendants, including direct recovery lookups. */
function excludesSubtree(path: string, patterns: string[]): boolean {
	return patterns.some((pattern) => {
		const normalized = normalizePath(pattern);
		if (!normalized.includes("*")) {
			return path === normalized || path.startsWith(normalized + "/");
		}
		if (!normalized.split("/").pop()?.startsWith(".")) {
			return false;
		}
		return [path, ...getAncestorDirectories([path])].some((parent) =>
			matchPattern(parent, normalized),
		);
	});
}

/** Match a hidden root separately from its suffix so ** cannot grant another hidden parent. */
function explicitSelection(
	path: string,
	root: string,
	patterns: string[],
	configDir?: string,
	directory = false,
): boolean {
	return patterns.some((pattern) => {
		const normalized = normalizePath(pattern);
		const grant = hiddenRoot(normalized, configDir);
		if (!grant || !matchPattern(root, grant)) {
			return false;
		}
		const suffix = normalized.slice(grant.length + 1);
		if (!suffix) {
			return true;
		}
		if (path === root) {
			return directory;
		}
		const relative = path.slice(root.length + 1);
		if (
			!suffix.includes("*") &&
			(relative === suffix || relative.startsWith(suffix + "/"))
		) {
			return true;
		}
		return directory
			? mayContainMatch(relative, suffix)
			: matchPattern(relative, suffix);
	});
}

/** Directory discovery may follow a glob prefix without selecting the whole folder. */
function mayContainMatch(path: string, pattern: string): boolean {
	if (!pattern.includes("/") && !pattern.includes("**")) {
		return false;
	}
	const prefix = pattern.split("*")[0]!;
	return (
		!prefix ||
		prefix.startsWith(path + "/") ||
		(path + "/").startsWith(prefix)
	);
}

/** Apply permanent protections and exclusions before considering any explicit grant. */
export function shouldSyncFile(
	path: string,
	includePatterns: string[],
	excludePatterns: string[],
	syncHiddenFiles: boolean,
	configDir?: string,
	explicit = true,
): boolean {
	const normalized = normalizePath(path);
	if (
		isVaultTrashPath(normalized) ||
		isProtectedPath(normalized) ||
		isSyncStorage(normalized, configDir)
	) {
		return false;
	}
	const root = hiddenRoot(normalized, configDir);
	if (root && !syncHiddenFiles && !explicit) {
		return false;
	}
	if (
		matchesPatterns(normalized, excludePatterns) ||
		(explicit && excludesSubtree(normalized, excludePatterns))
	) {
		return false;
	}
	if (
		root &&
		explicit &&
		explicitSelection(normalized, root, includePatterns, configDir)
	) {
		return true;
	}
	return (
		(!root || syncHiddenFiles) &&
		(!includePatterns.length ||
			matchesPatterns(normalized, includePatterns))
	);
}

/** Traverse possible included descendants without mistaking a directory for a file glob. */
export function shouldTraverseSyncDirectory(
	path: string,
	includePatterns: string[],
	excludePatterns: string[],
	syncHiddenFiles: boolean,
	configDir: string,
	explicit = true,
): boolean {
	const normalized = normalizePath(path);
	if (
		!shouldSyncFile(normalized, [], [], true, configDir) ||
		(explicit && excludesSubtree(normalized, excludePatterns)) ||
		excludePatterns.some(
			(pattern) =>
				pattern === "**" ||
				(pattern.endsWith("/**") &&
					[normalized, ...getAncestorDirectories([normalized])].some(
						(parent) => matchPattern(parent, pattern.slice(0, -3)),
					)),
		)
	) {
		return false;
	}
	const root = hiddenRoot(normalized, configDir);
	if (
		root &&
		explicit &&
		explicitSelection(normalized, root, includePatterns, configDir, true)
	) {
		return true;
	}
	return (
		(!root || syncHiddenFiles) &&
		(!includePatterns.length ||
			includePatterns.some((pattern) =>
				mayContainMatch(normalized, normalizePath(pattern)),
			))
	);
}

/** Filename codecs add a 16-byte tag and emit unpadded Base64URL segments. */
export function mayBeEncryptedPath(path: string): boolean {
	return path.split("/").every((segment) => {
		if (!/^[A-Za-z0-9_-]{23,}$/.test(segment)) {
			return false;
		}
		// Match the codec's canonical unpadded Base64URL check, including unused trailing bits.
		switch (segment.length % 4) {
			case 0:
				return true;
			case 2:
				return /[AQgw]$/.test(segment);
			case 3:
				return /[AEIMQUYcgkosw048]$/.test(segment);
			default:
				return false;
		}
	});
}

/** Raw encrypted directory names must be decoded before applying logical file filters. */
export function shouldInspectRawSyncDirectory(
	path: string,
	includePatterns: string[],
	excludePatterns: string[],
	syncHiddenFiles: boolean,
	configDir: string,
	encrypted: boolean,
	explicit = true,
): boolean {
	return encrypted && mayBeEncryptedPath(path)
		? shouldSyncFile(path, [], [], true, configDir)
		: shouldTraverseSyncDirectory(
				path,
				includePatterns,
				excludePatterns,
				syncHiddenFiles,
				configDir,
				explicit,
			);
}

/** Keep raw excluded plaintext objects outside codec conversion while validating possible ciphertext. */
export function shouldInspectRawSyncPath(
	path: string,
	includePatterns: string[],
	excludePatterns: string[],
	syncHiddenFiles: boolean,
	configDir: string,
	encrypted: boolean,
	explicit = true,
): boolean {
	return encrypted && mayBeEncryptedPath(path)
		? shouldSyncFile(path, [], [], true, configDir)
		: shouldSyncFile(
				path,
				includePatterns,
				excludePatterns,
				syncHiddenFiles,
				configDir,
				explicit,
			);
}

/**
 * Encode path for URL
 */
export function encodePathForUrl(path: string): string {
	return normalizePath(path)
		.split("/")
		.map((part) => encodeURIComponent(part))
		.join("/");
}

/**
 * Generate unique device ID
 */
export function generateDeviceId(): string {
	const uuid = window.crypto?.randomUUID?.();
	if (uuid) {
		return `device_${uuid}`;
	}
	const timestamp = Date.now().toString(36);
	const random = Math.random().toString(36).substring(2, 10);
	return `device_${timestamp}_${random}`;
}

/** Index literal slash prefixes, including exact paths, without caching metadata or authority. */
export class PathAncestryIndex {
	private readonly descendants = new Map<string, Set<string>>();

	constructor(paths: Iterable<string>) {
		for (const path of paths) {
			this.add(path);
		}
	}

	/** Include a newly materialized key while preserving descendant iteration order. */
	add(path: string): void {
		let ancestor = path;
		while (true) {
			let paths = this.descendants.get(ancestor);
			if (!paths) {
				paths = new Set();
				this.descendants.set(ancestor, paths);
			}
			paths.add(path);
			const separator = ancestor.lastIndexOf("/");
			if (separator < 0) {
				return;
			}
			ancestor = ancestor.slice(0, separator);
		}
	}

	get(path: string): ReadonlySet<string> | undefined {
		return this.descendants.get(path);
	}
}
