import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { YandexApiError, YandexDiskClient } from "../src/api/yandex-client";
import { DEFAULT_SETTINGS, type YandexResource } from "../src/types";
import { IndexManager } from "../src/sync/canonical/manager";
import type { VaultAdapter } from "../src/api/vault-adapter";
import { captureRemoteRawSnapshot } from "../src/backup/backup-snapshot";
import { MemoryDisk, bytes, codecFor } from "./helpers/sync-flow";
import { deferred } from "./helpers/deferred";
import { computeSha256 } from "../src/utils/hash-utils";

import {
	createClient,
	fileResource,
	httpTest as test,
	requestGlobal,
	response,
} from "./helpers/client-fixtures";

test("HTTP 401 requests renewal before a later API operation", async () => {
	requestGlobal.__obsidianRequestUrl = async () =>
		response(401, { error: "unauthorized" });
	const client = createClient();
	await assert.rejects(client.getResource("vault"));
	assert.equal(client.hasAuthenticationRejection(), true);
	client.clearAuthenticationRejection();
	assert.equal(client.hasAuthenticationRejection(), false);
	await assert.rejects(client.getResource("vault"));
	client.setToken("synthetic-renewed");
	assert.equal(client.hasAuthenticationRejection(), false);
});

test("remote snapshot retries server listing errors and preserves persistent failures", async () => {
	for (const [status, failures, invalidBody] of [
		[500, 1, false],
		[503, 1, true],
		[502, 1, false],
		[504, 1],
		[500, 9],
	] as const) {
		const disk = new MemoryDisk();
		disk.files.set("vault/note.md", bytes("remote bytes"));
		let listings = 0;
		requestGlobal.__obsidianRequestUrl = async (params) => {
			if (params.url.includes("/resources?")) {
				listings++;
				if (listings <= failures) {
					if (invalidBody) {
						return Object.defineProperty(response(status), "json", {
							get: () => {
								throw new Error(
									"synthetic non-JSON provider body",
								);
							},
						});
					}
					return response(status, {
						error: "InternalServerError",
						description: "synthetic server failure",
					});
				}
			}
			return await disk.request(params);
		};
		const client = createClient({ maxRetries: 2 });
		if (failures === 9) {
			await assert.rejects(
				captureRemoteRawSnapshot(client, "vault"),
				(error) =>
					error instanceof YandexApiError && error.status === 500,
			);
			assert.equal(listings, 3);
		} else {
			const snapshot = await captureRemoteRawSnapshot(client, "vault");
			assert.deepEqual(snapshot.files, [
				{ path: "note.md", content: bytes("remote bytes") },
			]);
			assert.equal(listings, 2);
		}
	}
});

function directory(path: string, items: YandexResource[] = []): YandexResource {
	return {
		...fileResource(path),
		type: "dir",
		_embedded: {
			items,
			total: items.length,
			limit: 1000,
			offset: 0,
			path,
			sort: "",
		},
	};
}

class StableReadClient extends YandexDiskClient {
	private readIndex = 0;

	constructor(private readonly resources: Array<YandexResource | null>) {
		super({ token: "test", maxRetries: 0 });
	}

	override async getResource(): Promise<YandexResource | null> {
		return this.resources[this.readIndex++] ?? null;
	}

	override async downloadFile(): Promise<ArrayBuffer> {
		return new Uint8Array([1, 2, 3, 4]).buffer;
	}
}

test("stable raw reads require unchanged content identity with optional caller observations", async () => {
	const same = fileResource("vault/index", { md5: "same" });
	const sha256 = await computeSha256(new Uint8Array([1, 2, 3, 4]).buffer);
	const stronger = { ...same, sha256 };
	const changed = { ...same, md5: "after" };
	const unprovable = {
		...same,
		md5: undefined,
		modified: "",
		resource_id: "stable-resource-id",
	};
	for (const [label, before, after, supplied, error] of [
		["stronger metadata", same, stronger, false, null],
		["caller observation", same, stronger, true, null],
		["changed hash", same, changed, false, /changed while being read/],
		[
			"resource ID only",
			unprovable,
			unprovable,
			false,
			/no stable content fingerprint/,
		],
	] as const) {
		const client = new StableReadClient(
			supplied ? [after] : [before, after],
		);
		const read = client.downloadStableRawFile(
			"vault/index",
			supplied ? before : undefined,
		);
		if (error) {
			await assert.rejects(read, error, label);
		} else {
			const snapshot = await read;
			assert.ok(snapshot, label);
			assert.equal(snapshot.fingerprint, `sha256:${sha256}`, label);
			assert.equal(snapshot.raw.byteLength, 4, label);
		}
	}
});

test("stable raw reads retry stale bytes once without accepting a mismatched body", async () => {
	for (const [failures, changed, md5Only] of [
		[1, false, false],
		[2, false, false],
		[1, true, false],
		[1, false, true],
		[2, false, true],
		[1, true, true],
	] as const) {
		const disk = new MemoryDisk();
		const current = bytes("current index");
		disk.files.set("vault/index", current);
		if (md5Only) {
			const resource = disk.resource.bind(disk);
			disk.resource = async (path) => {
				const metadata = await resource(path);
				const data = disk.files.get(path);
				if (metadata && data) {
					delete metadata.sha256;
					metadata.md5 = createHash("md5")
						.update(new Uint8Array(data))
						.digest("hex");
				}
				return metadata;
			};
		}
		let downloads = 0;
		requestGlobal.__obsidianRequestUrl = async (params) => {
			const result = await disk.request(params);
			if (
				new URL(params.url).pathname === "/download" &&
				++downloads <= failures
			) {
				return { ...result, arrayBuffer: bytes("previous index") };
			}
			if (
				changed &&
				downloads === 1 &&
				params.url.includes("/resources?")
			) {
				disk.files.set("vault/index", bytes("successor index"));
			}
			return result;
		};
		const read = createClient().downloadStableRawFile("vault/index");
		if (failures === 1 && !changed) {
			assert.deepEqual((await read)?.raw, current);
		} else {
			await assert.rejects(
				read,
				changed ? /changed while being read/ : /content hash/,
			);
		}
		assert.equal(downloads, 2);
		assert.deepEqual(
			disk.files.get("vault/index"),
			changed ? bytes("successor index") : current,
		);
	}
});

class TreeClient extends YandexDiskClient {
	readonly visited: string[] = [];
	maxActive = 0;
	private active = 0;

	constructor() {
		super({ token: "test", maxRetries: 0 });
	}

	override async getResource(path: string): Promise<YandexResource | null> {
		this.visited.push(path);
		this.active++;
		this.maxActive = Math.max(this.maxActive, this.active);
		await Promise.resolve();
		this.active--;
		const children: Record<string, YandexResource[]> = {
			vault: [
				directory("vault/a"),
				directory("vault/b"),
				directory("vault/.backup"),
			],
			"vault/a": [fileResource("vault/a/a.md", { md5: "a" })],
			"vault/b": [fileResource("vault/b/b.md", { md5: "b" })],
		};
		const items = children[path];
		if (!items) {
			return null;
		}
		return directory(path, items);
	}
}

test("remote tree uses bounded folder concurrency and skips backup", async () => {
	const client = new TreeClient();
	const resources = await client.getResourcesRecursive("vault", true, 2);
	assert.deepEqual(
		resources.map((resource) => resource.path),
		["vault/a/a.md", "vault/b/b.md"],
	);
	assert.equal(client.visited.includes("vault/.backup"), false);
	assert.equal(client.maxActive, 2);
});

test("ordinary inventory projects metadata and falls back on an incomplete page", async () => {
	const requested: Array<{ offset: number; projected: boolean }> = [];
	let unfilteredComplete = true;
	let projectionUnsupported = false;
	let fallbackUnavailable = false;
	let projectedIncompleteRoot = false;
	requestGlobal.__obsidianRequestUrl = async (params) => {
		const url = new URL(params.url);
		const offset = Number(url.searchParams.get("offset"));
		const projected = url.searchParams.has("fields");
		requested.push({ offset, projected });
		if (projected) {
			const fields = url.searchParams.get("fields")?.split(",") ?? [];
			for (const required of [
				"path",
				"type",
				"resource_id",
				"_embedded.total",
				"_embedded.offset",
				"_embedded.items.modified",
				"_embedded.items.md5",
				"_embedded.items.sha256",
			]) {
				assert.ok(fields.includes(required), required);
			}
		}
		if (projected && projectionUnsupported) {
			return response(400, { error: "Unsupported projection" });
		}
		if (!projected && fallbackUnavailable) {
			return response(404);
		}
		const item = fileResource(`vault/${offset}.md`, {
			md5: `hash-${offset}`,
		});
		const listing = directory("vault", [
			(projected && (offset === 1 || projectedIncompleteRoot)) ||
			(!unfilteredComplete && offset === 1)
				? ({
						...item,
						modified: undefined,
					} as unknown as YandexResource)
				: item,
		]);
		listing.resource_id = "stable-root";
		listing._embedded = {
			...listing._embedded!,
			total: 2,
			offset,
		};
		return response(200, listing);
	};
	const client = createClient();
	const readProjected = () =>
		client.getResourcesRecursive(
			"vault",
			true,
			2,
			false,
			undefined,
			true,
			undefined,
			true,
		);
	const files = await readProjected();
	assert.deepEqual(
		files.map((file) => file.path),
		["vault/0.md", "vault/1.md"],
	);
	assert.deepEqual(requested, [
		{ offset: 0, projected: true },
		{ offset: 1, projected: true },
		{ offset: 1, projected: false },
	]);
	requested.length = 0;
	await client.getResourcesRecursive("vault", true, 2);
	assert.deepEqual(requested, [
		{ offset: 0, projected: false },
		{ offset: 1, projected: false },
	]);
	unfilteredComplete = false;
	await assert.rejects(readProjected(), /listing is incomplete/);
	unfilteredComplete = true;
	projectionUnsupported = true;
	requested.length = 0;
	const fallback = await readProjected();
	assert.equal(fallback.length, 2);
	assert.deepEqual(requested, [
		{ offset: 0, projected: true },
		{ offset: 0, projected: false },
		{ offset: 1, projected: false },
	]);
	unfilteredComplete = false;
	await assert.rejects(readProjected(), /listing is incomplete/);
	projectionUnsupported = false;
	unfilteredComplete = true;
	fallbackUnavailable = true;
	projectedIncompleteRoot = true;
	await assert.rejects(readProjected(), /became unavailable/);
});

test("ordinary inventory rejects missing file size after one unfiltered retry", async () => {
	const requested: boolean[] = [];
	let fullSize: number | undefined = 4;
	requestGlobal.__obsidianRequestUrl = async (params) => {
		const url = new URL(params.url);
		const projected = url.searchParams.has("fields");
		const offset = Number(url.searchParams.get("offset"));
		requested.push(projected);
		const listing = directory("vault", [
			fileResource(`vault/${offset}.md`, {
				md5: "stable-hash",
				size: offset === 0 && projected ? undefined : fullSize,
			}),
		]);
		listing.resource_id = "stable-root";
		listing._embedded = { ...listing._embedded!, total: 2, offset };
		return response(200, listing);
	};
	const client = createClient();
	const read = () =>
		client.getResourcesRecursive(
			"vault",
			true,
			1,
			false,
			undefined,
			true,
			undefined,
			true,
		);
	assert.deepEqual(
		(await read()).map((file) => file.size),
		[4, 4],
	);
	assert.deepEqual(requested, [true, false, false]);
	for (const invalidSize of [undefined, -1, 1.5]) {
		requested.length = 0;
		fullSize = invalidSize;
		await assert.rejects(read(), /listing is incomplete/);
		assert.deepEqual(requested, [true, false]);
	}
});

test("a rejected projection disables fields for later directories", async () => {
	const requested: Array<{ path: string; projected: boolean }> = [];
	let rejectionStatus = 400;
	requestGlobal.__obsidianRequestUrl = async (params) => {
		const url = new URL(params.url);
		const path = url.searchParams.get("path") ?? "";
		const projected = url.searchParams.has("fields");
		requested.push({ path, projected });
		if (projected) {
			return response(rejectionStatus, {
				error: "Unsupported projection",
			});
		}
		const listing = directory(
			path,
			path === "vault"
				? [directory("vault/sub")]
				: [fileResource("vault/sub/note.md", { md5: "stable-hash" })],
		);
		listing.resource_id = `id-${path}`;
		return response(200, listing);
	};
	for (const status of [400, 406]) {
		rejectionStatus = status;
		requested.length = 0;
		const files = await createClient().getResourcesRecursive(
			"vault",
			true,
			1,
			false,
			undefined,
			true,
			undefined,
			true,
		);
		assert.deepEqual(
			files.map((file) => file.path),
			["vault/sub/note.md"],
		);
		assert.deepEqual(requested, [
			{ path: "vault", projected: true },
			{ path: "vault", projected: false },
			{ path: "vault/sub", projected: false },
		]);
	}
});

test("a projection rejection stops new fields requests while fallback is pending", async () => {
	const fallbackStarted = deferred();
	const releaseFallback = deferred();
	const requested: Array<{ path: string; projected: boolean }> = [];
	requestGlobal.__obsidianRequestUrl = async (params) => {
		const url = new URL(params.url);
		const path = url.searchParams.get("path") ?? "";
		const projected = url.searchParams.has("fields");
		requested.push({ path, projected });
		if (path === "vault/a" && projected) {
			return response(400, { error: "Unsupported projection" });
		}
		if (path === "vault/a") {
			fallbackStarted.resolve();
			await releaseFallback.promise;
		}
		if (path === "vault/b") {
			await fallbackStarted.promise;
		}
		if (path === "vault/b/child") {
			releaseFallback.resolve();
		}
		const items =
			path === "vault"
				? [directory("vault/a"), directory("vault/b")]
				: path === "vault/b"
					? [directory("vault/b/child")]
					: path === "vault/b/child"
						? [
								fileResource("vault/b/child/note.md", {
									md5: "hash",
								}),
							]
						: [];
		const listing = directory(path, items);
		listing.resource_id = `id-${path}`;
		return response(200, listing);
	};
	const files = await createClient().getResourcesRecursive(
		"vault",
		true,
		2,
		false,
		undefined,
		true,
		undefined,
		true,
	);
	assert.deepEqual(
		files.map((file) => file.path),
		["vault/b/child/note.md"],
	);
	assert.deepEqual(
		requested.filter(({ path }) => path === "vault/b/child"),
		[{ path: "vault/b/child", projected: false }],
	);
});

test("index inventory projects only by explicit full-sync request in both modes", async () => {
	for (const encrypted of [false, true]) {
		const client = createClient();
		client.setRemotePath("vault");
		client.setEncryptionService(await codecFor(encrypted));
		const rawPath = await client.getPhysicalPath("vault/note.md");
		const requested: boolean[] = [];
		requestGlobal.__obsidianRequestUrl = async (params) => {
			const projected = new URL(params.url).searchParams.has("fields");
			requested.push(projected);
			const item = fileResource(rawPath, {
				md5: "stable-hash",
				size: 42,
				mime_type: "text/markdown",
				revision: 9,
			});
			if (projected) {
				delete item.mime_type;
				delete item.revision;
			}
			const listing = directory("vault", [item]);
			listing.resource_id = "stable-root";
			return response(200, listing);
		};
		const manager = new IndexManager(
			client,
			{
				shouldInspectRaw: () => true,
				shouldSync: () => true,
			} as unknown as VaultAdapter,
			{ ...DEFAULT_SETTINGS, remotePath: "vault" },
		);
		const complete = await manager.getRemoteFiles();
		assert.deepEqual(requested, [false]);
		requested.length = 0;
		const projected = await manager.getRemoteFiles(undefined, {
			projectSyncInventory: true,
		});
		assert.deepEqual(requested, [true]);
		assert.deepEqual(projected, complete);
	}
});

test("folder observations skip mkdir until delete or connection changes invalidate them", async () => {
	for (const [change, expectedPuts] of [
		["none", 0],
		["delete and token", 2],
		["missing delete", 1],
		["codec", 1],
	] as const) {
		let puts = 0;
		requestGlobal.__obsidianRequestUrl = async ({ method }) => {
			if (method === "PUT") {
				puts++;
			}
			return method === "DELETE"
				? response(change === "missing delete" ? 404 : 204)
				: response(method === "PUT" ? 201 : 200, directory("vault"));
		};
		const client = createClient();
		await client.getResource("vault", 1, 0, true);
		if (change === "delete and token" || change === "missing delete") {
			await client.deleteResource("vault", false, true);
		}
		if (change === "delete and token") {
			await client.createFolder("vault");
			client.setToken("second");
		} else if (change === "codec") {
			client.setEncryptionService({} as never);
		}
		await client.createFolderRecursive("vault");
		assert.equal(puts, expectedPuts, change);
	}
});

test("parallel folder preparation preserves depth barriers and joins failed siblings", async () => {
	for (const fail of [false, true]) {
		const disk = new MemoryDisk();
		disk.install();
		const client = createClient();
		const siblings = deferred<boolean>();
		const gate = deferred();
		let settled = false;
		disk.beforeRequest = async (method, endpoint, path) => {
			if (method !== "PUT" || !endpoint.endsWith("/resources")) {
				return;
			}
			if (path === "vault/A") {
				await gate.promise;
			}
			if (path === "vault/B") {
				siblings.resolve(true);
				if (fail) {
					throw new Error("synthetic folder failure");
				}
			}
			if (path.endsWith("/child")) {
				assert.equal(disk.folders.has("vault/A"), true);
				assert.equal(disk.folders.has("vault/B"), true);
			}
		};
		const operation = client
			.ensureFoldersExist(["vault/A/child", "vault/B/child"], 2)
			.then(
				() => null,
				(error: unknown) => error,
			)
			.finally(() => {
				settled = true;
			});
		const timeout = setTimeout(() => siblings.resolve(false), 1000);
		let overlapped: boolean;
		try {
			overlapped = await siblings.promise;
			await new Promise<void>((resolve) => setImmediate(resolve));
			assert.equal(settled, false);
			assert.equal(disk.folders.has("vault/A/child"), false);
		} finally {
			clearTimeout(timeout);
			gate.resolve();
		}
		const error = await operation;
		assert.equal(overlapped, true);
		if (fail) {
			assert.match(String(error), /folder failure/);
		} else {
			assert.equal(error, null);
		}
		for (const folder of ["A", "B"]) {
			assert.equal(disk.folders.has(`vault/${folder}/child`), !fail);
		}
		assert.equal(disk.files.size, 0);
	}
});

test("unknown folder conflict requires directory readback", async () => {
	requestGlobal.__obsidianRequestUrl = async (params) => {
		const method = params.method ?? "GET";
		if (method === "PUT") {
			return response(409, {
				error: "UnknownConflict",
				description: "Path is occupied",
			});
		}
		return response(200, fileResource("vault"));
	};
	const client = createClient();
	await assert.rejects(client.createFolder("vault"), /Path is occupied/);
});

test("exclusive upload conflict never retries through folder creation", async () => {
	const calls: string[] = [];
	requestGlobal.__obsidianRequestUrl = async (params) => {
		calls.push(`${params.method ?? "GET"} ${params.url}`);
		return response(409, {
			error: "DiskResourceAlreadyExistsError",
			description: "Upload target exists",
		});
	};
	const client = createClient();
	await assert.rejects(
		client.uploadFile(
			"vault/file.md",
			new ArrayBuffer(0),
			true,
			true,
			false,
		),
		/Upload target exists/,
	);
	assert.equal(calls.length, 1);
	assert.equal(calls[0]?.includes("/resources/upload?"), true);
});

test("missing cached upload parent is recreated before retry", async () => {
	let uploadLinkAttempts = 0;
	let folderCreates = 0;
	let contentUploads = 0;
	requestGlobal.__obsidianRequestUrl = async (params) => {
		const method = params.method ?? "GET";
		if (params.url.includes("/resources/upload?")) {
			uploadLinkAttempts++;
			return uploadLinkAttempts === 1
				? response(404, {
						error: "DiskNotFoundError",
						description: "Parent folder is missing",
					})
				: response(200, { href: "https://upload.test/file" });
		}
		if (params.url === "https://upload.test/file") {
			contentUploads++;
			return response(201);
		}
		if (method === "PUT") {
			folderCreates++;
			return response(201);
		}
		if (
			uploadLinkAttempts === 1 &&
			new URL(params.url).searchParams.get("path") === "vault/folder"
		) {
			return response(404);
		}
		return response(200, directory("vault/folder"));
	};
	const client = createClient();
	await client.getResource("vault/folder", 1, 0, true);
	await client.uploadFile(
		"vault/folder/file.md",
		new ArrayBuffer(0),
		true,
		true,
	);
	assert.equal(uploadLinkAttempts, 2);
	assert.equal(folderCreates, 1);
	assert.equal(contentUploads, 1);
});

test("upload authority 404 cannot trigger parent recovery or confirm a write", async () => {
	const original = bytes("current remote version");
	let remoteBytes = original;
	let stage: "guard" | "verification" = "guard";
	let puts = 0;
	let mkdirs = 0;
	let checks = 0;
	const failure = new YandexApiError("authority read failed", 404);
	requestGlobal.__obsidianRequestUrl = async (params) => {
		if (params.url.includes("/resources/upload?")) {
			return response(200, { href: "https://upload.test/file" });
		}
		if (params.url === "https://upload.test/file") {
			puts++;
			if (stage === "verification" && puts === 1) {
				return response(503);
			}
			remoteBytes = params.body as ArrayBuffer;
			return response(201);
		}
		if (params.method === "PUT") {
			mkdirs++;
			return response(201);
		}
		return response(200, directory("vault/folder"));
	};
	const client = createClient();
	await client.getResource("vault/folder", 1, 0, true);
	for (stage of ["guard", "verification"] as const) {
		puts = 0;
		checks = 0;
		await assert.rejects(
			client.uploadFile(
				"vault/folder/file.md",
				bytes("stale replacement"),
				stage === "guard",
				true,
				true,
				async () => {
					if (stage === "guard" && ++checks === 2) {
						throw failure;
					}
				},
				async () => {
					throw failure;
				},
			),
			(error) => error === failure,
			stage,
		);
		assert.deepEqual(remoteBytes, original, stage);
		assert.equal(mkdirs, 0, stage);
		assert.equal(puts, stage === "guard" ? 0 : 1, stage);
	}

	// Expiry after async authority settles must still stop the native PUT.
	puts = 0;
	let active = true;
	client.setWriteGuard(async () => {
		queueMicrotask(() => {
			queueMicrotask(() => {
				active = false;
			});
		});
	});
	await assert.rejects(
		client.withWriteGuard(
			() => {
				if (!active) {
					throw new Error("Expired synthetic invocation");
				}
			},
			() =>
				client.uploadFile(
					"vault/folder/file.md",
					bytes("late write"),
					true,
					true,
				),
		),
		/Expired synthetic invocation/,
	);
	assert.equal(puts, 0);
	assert.deepEqual(remoteBytes, original);
	assert.equal(mkdirs, 0);
});

test("DELETE retry revalidates revoked authority before sending another request", async () => {
	const original = new TextEncoder().encode("current plaintext").buffer;
	let remoteBytes = original;
	let authorized = true;
	let requests = 0;
	requestGlobal.__obsidianRequestUrl = async () => {
		requests++;
		if (requests === 1) {
			authorized = false;
			return response(503);
		}
		remoteBytes = new ArrayBuffer(0);
		return response(204);
	};
	const client = createClient({ maxRetries: 2 });
	await assert.rejects(
		client.deleteResource("vault/note.md", false, true, async () => {
			if (!authorized) {
				throw new Error("cleanup authority revoked");
			}
		}),
		/authority revoked/,
	);
	assert.equal(requests, 1);
	assert.deepEqual(remoteBytes, original);
});

test("DELETE guard failures are not treated as resource absence", async () => {
	const client = createClient({ maxRetries: 1 });
	for (const priorAttempts of [0, 1]) {
		for (const failure of [
			new YandexApiError("canonical disappeared", 404),
			new YandexApiError("authentication failed", 401),
			new Error("decryption failed"),
		]) {
			let sent = 0;
			requestGlobal.__obsidianRequestUrl = async () => {
				sent++;
				return response(503);
			};
			await assert.rejects(
				client.deleteResource(
					"vault/note.md",
					false,
					true,
					async () => {
						if (sent === priorAttempts) {
							throw failure;
						}
					},
				),
				(error) => error === failure,
			);
			assert.equal(sent, priorAttempts);
		}
	}
	let checked = false;
	requestGlobal.__obsidianRequestUrl = async () => {
		assert.equal(checked, true);
		return response(404);
	};
	await client.deleteResource("vault/note.md", false, true, async () => {
		checked = true;
	});
	for (const [label, body, error] of [
		["missing operation link", {}, /operation link/],
		[
			"operation read 404",
			{ href: "https://synthetic.invalid/operation" },
			(error: unknown) =>
				error instanceof YandexApiError && error.status === 404,
		],
	] as const) {
		requestGlobal.__obsidianRequestUrl = async (params) =>
			params.method === "DELETE" ? response(202, body) : response(404);
		await assert.rejects(
			client.deleteResource("vault/note.md", false, true),
			error,
			label,
		);
	}
	let polls = 0;
	const polled = deferred();
	requestGlobal.__obsidianRequestUrl = async (params) => {
		if (params.method === "DELETE") {
			return response(202, {
				href: "https://synthetic.invalid/operation",
			});
		}
		polls++;
		polled.resolve();
		return response(200, {
			status: polls === 1 ? "in-progress" : "success",
		});
	};
	const interrupted = assert.rejects(
		client.deleteResource("vault/note.md", false, true),
		/interrupted/,
	);
	await polled.promise;
	await new Promise((resolve) => setTimeout(resolve, 0));
	client.setToken("synthetic-replacement");
	await interrupted;
	assert.equal(
		polls,
		1,
		"A poll cannot continue under a replacement connection",
	);
});

test("direct download retries transient transfer failures with fresh links and stops at final errors", async () => {
	const content = new TextEncoder().encode("complete download").buffer;
	for (const kind of [
		"network",
		503,
		500,
		502,
		504,
		"exhausted",
		"authentication",
	] as const) {
		let links = 0;
		let transfers = 0;
		requestGlobal.__obsidianRequestUrl = async (params) => {
			if (params.url.includes("/resources/download?")) {
				links++;
				return response(200, {
					href: `https://synthetic.invalid/content/${links}`,
				});
			}
			transfers++;
			assert.equal(
				params.url,
				`https://synthetic.invalid/content/${transfers}`,
			);
			if (kind === "authentication") {
				return response(401);
			}
			if (
				kind === "exhausted" ||
				(kind === "network" && transfers === 1)
			) {
				throw new Error(
					"Request Failed. SocketException Software caused connection abort",
				);
			}
			if (typeof kind === "number" && transfers === 1) {
				return response(kind);
			}
			return { ...response(200), arrayBuffer: content };
		};
		const client = createClient({ maxRetries: 2 });
		if (kind === "exhausted") {
			await assert.rejects(
				client.downloadFile("vault/note.md"),
				/connection abort/,
			);
		} else if (kind === "authentication") {
			await assert.rejects(
				client.downloadFile("vault/note.md"),
				(error) =>
					error instanceof YandexApiError && error.status === 401,
			);
		} else {
			assert.deepEqual(
				await client.downloadFile("vault/note.md"),
				content,
			);
		}
		assert.equal(
			transfers,
			kind === "exhausted" ? 3 : kind === "authentication" ? 1 : 2,
		);
		assert.equal(links, transfers);
	}
});

test("signed download 404 cannot classify a present encryption manifest as absent", async () => {
	requestGlobal.__obsidianRequestUrl = async (params) => {
		if (params.url.includes("/resources/download?")) {
			return response(200, { href: "https://synthetic.invalid/content" });
		}
		if (params.url.includes("/resources?")) {
			return response(
				200,
				fileResource("vault/.obsidian-encrypt.json", {
					sha256: "present",
				}),
			);
		}
		return response(404);
	};
	const client = createClient();
	const manager = new IndexManager(client, {} as VaultAdapter, {
		...DEFAULT_SETTINGS,
		remotePath: "vault",
	});
	await assert.rejects(
		manager.downloadEncryptionManifestForGuard(),
		/Download HTTP 404/,
	);
});

test("download budget includes metadata, fresh links and completed network failures", async () => {
	const originalNow = Date.now;
	for (const kind of ["raw", "logical", "retries"] as const) {
		let now = originalNow();
		Date.now = () => now;
		let transfers = 0;
		requestGlobal.__obsidianRequestUrl = async (params) => {
			now += 20;
			if (params.url.includes("/resources/download?")) {
				return response(200, {
					href: "https://synthetic.invalid/content",
				});
			}
			if (params.url.includes("/resources?")) {
				return response(
					200,
					fileResource("vault/note.md", { sha256: "stable" }),
				);
			}
			transfers++;
			if (kind === "retries") {
				throw new Error("synthetic completed network failure");
			}
			return response(200);
		};
		try {
			const client = new YandexDiskClient({
				token: "synthetic",
				retryDelay: 0,
				readTimeoutMs: 1000,
				downloadTimeoutMs: 50,
			});
			await assert.rejects(
				kind === "raw"
					? client.downloadStableRawFile("vault/note.md")
					: kind === "logical"
						? client.downloadStableLogicalFile("vault/note.md")
						: client.downloadFile("vault/note.md"),
				/Remote read timed out/,
			);
			assert.equal(
				transfers,
				1,
				"Budget exhaustion cannot start another transfer",
			);
		} finally {
			Date.now = originalNow;
			delete requestGlobal.__obsidianRequestUrl;
		}
	}
});

test("stalled API reads allow one bounded replacement while signed bytes remain single-flight", async () => {
	for (const stage of ["link", "bytes", "metadata"] as const) {
		const gate = deferred();
		let blockedRequests = 0;
		requestGlobal.__obsidianRequestUrl = async (params) => {
			const link = params.url.includes("/resources/download?");
			if (
				(stage === "link" && link) ||
				stage === "metadata" ||
				(stage === "bytes" && !link)
			) {
				blockedRequests++;
				await gate.promise;
			}
			return link
				? response(200, { href: "https://synthetic.invalid/content" })
				: response(200);
		};
		let safetyTimer: ReturnType<typeof setTimeout> | undefined;
		try {
			const client = new YandexDiskClient({
				token: "synthetic",
				maxRetries: 3,
				retryDelay: 0,
				readTimeoutMs: 10,
				apiReadAttemptTimeoutMs: 10,
				downloadTimeoutMs: 100,
			});
			const operation =
				stage === "metadata"
					? client.getResource("vault/note.md")
					: client.downloadFile("vault/note.md");
			await assert.rejects(
				Promise.race([
					operation,
					new Promise((_, reject) => {
						safetyTimer = setTimeout(
							() => reject(new Error("test safety deadline")),
							250,
						);
					}),
				]),
				/Remote read timed out/,
			);
			assert.equal(blockedRequests, stage === "bytes" ? 1 : 2);
		} finally {
			clearTimeout(safetyTimer);
			gate.resolve();
			delete requestGlobal.__obsidianRequestUrl;
		}
	}
});

test("replacement metadata ignores the first response even when it arrives before the winner", async () => {
	const first = deferred<ReturnType<typeof response>>();
	const second = deferred<ReturnType<typeof response>>();
	const entered = deferred();
	let requests = 0;
	requestGlobal.__obsidianRequestUrl = async () => {
		requests++;
		if (requests === 1) {
			return first.promise;
		}
		entered.resolve();
		return second.promise;
	};
	const client = createClient({ maxRetries: 3, apiReadAttemptTimeoutMs: 10 });
	let settled = false;
	const reading = client.getResource("vault/note.md").finally(() => {
		settled = true;
	});
	try {
		await entered.promise;
		first.resolve(response(200, fileResource("vault/old.md")));
		await new Promise((resolve) => setTimeout(resolve, 0));
		assert.equal(settled, false);
		second.resolve(response(200, fileResource("vault/current.md")));
		assert.equal((await reading)?.name, "current.md");
		assert.equal(requests, 2);
	} finally {
		first.resolve(response(200));
		second.resolve(response(200));
		await reading.catch(() => {});
	}
});

test("read revocation stops replacement dispatch and observes a late native rejection", async () => {
	for (const change of ["token", "path", "pause", "unload"] as const) {
		let rejectNative!: (error: Error) => void;
		let requests = 0;
		requestGlobal.__obsidianRequestUrl = async () => {
			requests++;
			return new Promise<ReturnType<typeof response>>((_, reject) => {
				rejectNative = reject;
			});
		};
		const client = createClient({
			maxRetries: 3,
			apiReadAttemptTimeoutMs: 5,
		});
		client.setRetryCallback((progress) => {
			if (!progress) {
				return;
			}
			if (change === "token") {
				client.setToken("synthetic-replacement");
			} else if (change === "path") {
				client.setRemotePath("different-root");
			} else if (change === "pause") {
				client.interruptReads();
			} else {
				client.stopReads();
			}
		});
		await assert.rejects(
			client.getResource("vault/note.md"),
			/interrupted/,
		);
		assert.equal(requests, 1);
		rejectNative(new Error("synthetic late network rejection"));
		await new Promise((resolve) => setTimeout(resolve, 0));
	}
});

test("native read capacity survives deadlines and expired waiters never dispatch later", async () => {
	const gates = Array.from({ length: 4 }, () => deferred());
	let preparing = true;
	let requests = 0;
	requestGlobal.__obsidianRequestUrl = async () => {
		if (preparing) {
			return response(200, directory("vault"));
		}
		const index = requests++;
		await gates[index]?.promise;
		return response(200, fileResource("vault/note.md"));
	};
	const client = createClient({
		maxRetries: 3,
		maxConcurrency: 2,
		apiReadAttemptTimeoutMs: 10,
		downloadTimeoutMs: 45,
	});
	try {
		await client.getResourcesRecursive("vault");
		preparing = false;
		await Promise.all(
			[1, 2].map(async (n) => {
				await assert.rejects(
					client.getResource(`vault/${n}.md`),
					/timed out/,
				);
			}),
		);
		assert.equal(requests, 4);
		await assert.rejects(
			client.getResource("vault/queued.md"),
			/timed out/,
		);
		assert.equal(requests, 4);
		gates[0]!.resolve();
		await new Promise((resolve) => setTimeout(resolve, 0));
		assert.equal(requests, 4, "An expired waiter cannot use a late permit");
		assert.equal(
			(await client.getResource("vault/fresh.md"))?.name,
			"note.md",
		);
		assert.equal(requests, 5);
	} finally {
		for (const gate of gates) {
			gate.resolve();
		}
	}
});

test("unknown response decoding failure stops snapshot capture without transport retry", async () => {
	let requests = 0;
	const cause = new Error("synthetic invalid provider response");
	requestGlobal.__obsidianRequestUrl = async () => {
		requests++;
		return Object.defineProperty(response(200), "json", {
			get: () => {
				throw cause;
			},
		});
	};
	const client = new YandexDiskClient({
		token: "synthetic",
		maxRetries: 3,
		retryDelay: 0,
	});
	await assert.rejects(
		captureRemoteRawSnapshot(client, "vault"),
		(error) => error === cause,
	);
	assert.equal(requests, 1);
});

test("metadata collection joins failures and gives revocation precedence", async () => {
	for (const revoked of [false, true]) {
		const client = createClient();
		const entered = deferred();
		const release = deferred();
		const first = new Error("first metadata failure");
		const later = new Error("later metadata failure");
		const revocation = new Error("metadata lifetime revoked");
		let started = 0;
		let finished = false;
		let invalid = false;
		client.getLogicalResource = async (path) => {
			if (++started === 4) {
				entered.resolve();
			}
			await entered.promise;
			if (path === "vault/1.md") {
				throw first;
			}
			await release.promise;
			if (path === "vault/0.md") {
				throw later;
			}
			return fileResource(path);
		};
		const operation = client
			.collectLogicalMetadata(
				Array.from({ length: 6 }, (_, i) => `vault/${i}.md`),
				4,
				async () => {},
				{
					assertCurrent: () => {
						if (invalid) {
							throw revocation;
						}
					},
				},
			)
			.finally(() => {
				finished = true;
			});
		const result = assert.rejects(
			operation,
			(error) => error === (revoked ? revocation : first),
		);
		try {
			await entered.promise;
			await new Promise((resolve) => setTimeout(resolve, 0));
			assert.equal(started, 4, "failure stops new admissions");
			assert.equal(finished, false, "admitted reads are joined");
			invalid = revoked;
		} finally {
			release.resolve();
		}
		await result;
	}
});

test("paginated inventory rejects a changing total instead of accepting a partial source", async () => {
	const disk = new MemoryDisk();
	for (let i = 0; i < 1001; i++) {
		disk.files.set(
			`vault/${String(i).padStart(4, "0")}.md`,
			bytes("source"),
		);
	}
	let changed = false;
	disk.afterRequest = async (method, endpoint, path) => {
		if (
			!changed &&
			method === "GET" &&
			endpoint.endsWith("/resources") &&
			path === "vault"
		) {
			changed = true;
			disk.files.set("vault/late.md", bytes("late source"));
		}
	};
	disk.install();
	await assert.rejects(
		createClient().getResourcesRecursive("vault", true),
		/listing/,
	);
	changed = false;
	disk.files.delete("vault/late.md");
	let admitted = 0;
	await assert.rejects(
		createClient().collectLogicalMetadata(
			["vault/0000.md", "vault/1000.md"],
			20,
			async () => {
				admitted++;
			},
			{ knownDirectoryPages: new Map([["vault", 1]]) },
		),
		/listing/,
	);
	assert.equal(
		admitted,
		0,
		"No file may be admitted from an inconsistent parent listing",
	);
	disk.files.delete("vault/late.md");
	const resource = disk.resource.bind(disk);
	let replaced = false;
	disk.resource = async (path) => {
		const meta = await resource(path);
		return path === "vault" && replaced ? { ...meta, type: "file" } : meta;
	};
	disk.afterRequest = async () => {
		replaced = true;
	};
	await assert.rejects(
		createClient().collectLogicalMetadata(
			["vault/0000.md", "vault/1000.md"],
			20,
			async () => {
				admitted++;
			},
			{ knownDirectoryPages: new Map([["vault", 1]]) },
		),
		/listing/,
	);
	assert.equal(
		admitted,
		0,
		"Directory replacement cannot admit a partial listing",
	);

	// A complete listing is a positive observation, never an absence proof.
	const missingDisk = new MemoryDisk();
	missingDisk.files.set("vault/present.md", bytes("present"));
	missingDisk.install();
	let missingGets = 0;
	missingDisk.beforeRequest = async (method, endpoint, path) => {
		if (
			method === "GET" &&
			endpoint.endsWith("/resources") &&
			path === "vault/missing.md"
		) {
			missingGets++;
		}
	};
	const observed = new Map<string, YandexResource | null>();
	await createClient().collectLogicalMetadata(
		["vault/present.md", "vault/missing.md"],
		4,
		async (path, resource) => {
			observed.set(path, resource);
		},
		{ knownDirectoryPages: new Map([["vault", 1]]) },
	);
	assert.equal(missingGets, 1);
	assert.equal(observed.get("vault/missing.md"), null);
	assert.equal(observed.get("vault/present.md")?.type, "file");
});

test("native activity retains timed out reads and pending writes until actual settlement", async () => {
	const read = deferred<ReturnType<typeof response>>();
	const write = deferred<ReturnType<typeof response>>();
	const writeEntered = deferred();
	requestGlobal.__obsidianRequestUrl = async (params) => {
		if (params.method === "PUT") {
			writeEntered.resolve();
			return write.promise;
		}
		if (params.url.includes("/resources/upload?")) {
			return response(200, { href: "https://synthetic.invalid/upload" });
		}
		return read.promise;
	};
	const client = createClient({
		apiReadAttemptTimeoutMs: 5,
		downloadTimeoutMs: 20,
	});
	const uploading = client.uploadFile(
		"vault/note.md",
		"synthetic",
		true,
		true,
	);
	const reading = assert.rejects(
		client.getResource("vault/other.md"),
		/timed out/,
	);
	try {
		await writeEntered.promise;
		await reading;
		client.interruptReads();
		const activity = client.getNativeRequestActivity();
		assert.equal(activity.reads, 1);
		assert.equal(activity.writes, 1);
		assert.equal(typeof activity.oldestStartedAt, "number");
		read.resolve(response(200, fileResource("vault/other.md")));
		write.resolve(response(201));
		await uploading;
		await new Promise((resolve) => setTimeout(resolve, 0));
		assert.deepEqual(client.getNativeRequestActivity(), {
			reads: 0,
			writes: 0,
			oldestStartedAt: null,
		});
	} finally {
		read.resolve(response(200));
		write.resolve(response(201));
		await uploading.catch(() => {});
		delete requestGlobal.__obsidianRequestUrl;
	}
});

test("accepted PUT verifies only stable physical bytes and never retries on revoked authority", async () => {
	const target = "vault/note.md";
	const disk = new MemoryDisk();
	const client = createClient({ maxRetries: 3 });
	client.setRemotePath("vault");
	let puts = 0;
	let revoked = false;
	requestGlobal.__obsidianRequestUrl = async (params) => {
		const result = await disk.request(params);
		if (params.method !== "PUT") {
			return result;
		}
		puts++;
		return Object.defineProperty(response(202), "json", {
			get() {
				throw new Error("empty body");
			},
		});
	};
	const attempt = () =>
		client.uploadFile(
			target,
			bytes("accepted"),
			true,
			false,
			true,
			undefined,
			async () => !revoked,
		);
	await attempt();
	assert.deepEqual(disk.files.get(target), bytes("accepted"));
	revoked = true;
	await assert.rejects(attempt(), { code: "upload-pending" });
	assert.equal(puts, 2);
});
