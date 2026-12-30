import JSZip from "jszip";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import type { App } from "obsidian";
import { deferred } from "./helpers/deferred";
import { persistenceHarness } from "./helpers/lifecycle-fixtures";
import type { PluginData } from "../src/plugin-persistence";
import { BackupManager } from "../src/backup/backup-manager";
import { EncryptionManager } from "../src/crypto/encryption-manager";
import { EncryptionService } from "../src/crypto/encryption";
import { RemoteReadTimeoutError } from "../src/errors";
import { UnreadableRemoteIndexError } from "../src/sync/canonical/manager";
import { stableSerialize } from "../src/sync/canonical/transaction-rules";
import { SyncEngine } from "../src/sync/engine";
import { computeSha256 } from "../src/utils/hash-utils";
import { logger } from "../src/utils/logger";
import {
	UploadRefused,
	MemoryDisk,
	bytes,
	codecFor,
	delayUpload,
	managedDevices,
	runConfirmedForce,
	seedForceEncryption,
	type device,
} from "./helpers/sync-flow";

/** Exercise scope and manifest-token admission without unrelated startup UI. */
function bindInitialReadGuards(phone: ReturnType<typeof device>): void {
	phone.engine.setSyncGuardCallback(async (token, observation) => {
		await phone.index.assertRemoteScope(observation);
		if (token !== undefined) {
			return {
				blockReason:
					(await phone.index.isEncryptionManifestTokenCurrent(
						token,
						observation,
					))
						? null
						: "synthetic manifest changed",
				validationToken: token,
			};
		}
		const manifest = await phone.index.downloadEncryptionManifestForGuard();
		return { blockReason: null, validationToken: manifest.validationToken };
	});
}

test("replacement rechecks changes before replay and does not adopt excluded paths", async (t) => {
	const make = managedDevices(t);
	for (const encrypted of [false, true]) {
		const disk = new MemoryDisk();
		const codec = await codecFor(encrypted);
		const a = make(disk, "a", codec);
		const b = make(disk, "b", await codecFor(encrypted));
		const path = "shared.md";
		a.vault.put(path, bytes("old"));
		await a.full();
		await b.full();
		a.vault.put(path, bytes("target"));
		b.vault.put(path, bytes("target"));
		a.vault.put("excluded.md", bytes("remote"));
		b.vault.put("excluded.md", bytes("mine"));
		b.settings.excludePatterns = ["excluded.md"];
		await seedForceEncryption(disk, a, codec);
		assert.ok((await runConfirmedForce(a, "from_local")).success);
		const before = await a.canonical();
		const scan = b.index.buildLocalIndex.bind(b.index);
		let scans = 0;
		b.index.buildLocalIndex = async (...args) => {
			if (++scans === 2) {
				b.vault.remove(path);
			}
			return await scan(...args);
		};
		const failed = await b.engine.fullSync();
		assert.equal(failed.errors[0]?.code, "epoch-decision-required");
		assert.deepEqual(await a.canonical(), before);
		b.engine.setEpochAdoptionDecisionCallback(async () => "preserve");
		b.vault.put(path, bytes("target"));
		await b.full();
		assert.equal(b.index.getLocalIndex().files["excluded.md"], undefined);
		b.settings.excludePatterns = [];
		assert.equal((await b.full()).conflicts, 1);
		b.assertLocal("excluded.md", "remote");
	}
});

test("Force excluding a hidden file preserves its physical copy on the returning device", async (t) => {
	const make = managedDevices(t);
	for (const encrypted of [false, true]) {
		for (const mode of ["from_local", "from_remote"] as const) {
			const disk = new MemoryDisk(),
				codec = await codecFor(encrypted),
				a = make(disk, "a", codec),
				b = make(disk, "b", await codecFor(encrypted));
			a.settings.syncHiddenFiles = b.settings.syncHiddenFiles = true;
			const p = ".aux/keep.md";
			a.vault.put(p, bytes("keep"));
			a.vault.put("note.md", bytes("note"));
			await a.full();
			await b.full();
			await seedForceEncryption(disk, a, codec);
			a.settings.syncHiddenFiles = false;
			assert.equal((await runConfirmedForce(a, mode)).success, true);
			assert.equal((await a.canonical()).files[p], undefined);
			const raw = await b.client.getPhysicalPath("vault/" + p);
			assert.ok(disk.files.has(raw));
			for (let pass = 0; pass < 2; pass++) {
				const result = await b.full();
				assert.equal(result.deleted + result.conflicts, 0);
				b.assertLocal(p, "keep");
				assert.ok(disk.files.has(raw));
				assert.equal(
					(await b.canonical()).files[p]?.sha256,
					await computeSha256(bytes("keep")),
				);
			}
		}
	}
});
test("offline replacement resumes three hidden downloads after 142 successful writes", async (t) => {
	const make = managedDevices(t);
	for (const encrypted of [false, true]) {
		const disk = new MemoryDisk(),
			codec = await codecFor(encrypted);
		const a = make(disk, "a", codec),
			b = make(disk, "b", await codecFor(encrypted));
		a.settings.syncHiddenFiles = b.settings.syncHiddenFiles = true;
		for (let i = 0; i < 3; i++) {
			a.vault.put("same" + i + ".md", bytes("same"));
		}
		await a.full();
		await b.full();
		const updates = Array.from(
			{ length: 142 },
			(_, i) => "notes/" + (i % 8) + "/" + i + ".md",
		);
		const hidden = [".aux/a.md", ".aux/sub/b.md", ".aux/sub/c.md"];
		for (const p of [...updates, ...hidden]) {
			a.vault.put(p, bytes(p));
		}
		await seedForceEncryption(disk, a, codec);
		assert.ok((await runConfirmedForce(a, "from_local")).success);
		const v = b.vault,
			lookup = v.getAbstractFileByPath.bind(v);
		v.folder(".aux/sub");
		v.getAbstractFileByPath = (p) =>
			p.startsWith(".aux") ? null : lookup(p);
		v.createFolder = async (p) => {
			await new Promise((r) => setImmediate(r));
			if (await v.adapter.exists(p)) {
				throw Error("Folder already exists.");
			}
			v.folder(p);
		};
		const copy = v.adapter.copy;
		v.adapter.copy = async (from, p) => {
			if (hidden.includes(p)) {
				throw Error("simulated interruption");
			}
			await copy(from, p);
		};
		const first = await b.engine.fullSync();
		assert.equal(first.downloaded, 142);
		assert.equal(first.errors.length, 3);
		v.adapter.copy = copy;
		const c = make(disk, "b", await codecFor(encrypted), v, b.crash());
		c.settings.syncHiddenFiles = true;
		const resumed = await c.full();
		assert.equal(resumed.downloaded, 3);
		assert.equal(resumed.conflicts + resumed.uploaded + resumed.deleted, 0);
		const final = await c.full();
		assert.equal(
			final.downloaded + final.uploaded + final.deleted + final.conflicts,
			0,
		);
		for (const p of [...updates, ...hidden]) {
			c.assertLocal(p, p);
		}
		assert.equal(Object.keys((await c.canonical()).files).length, 148);
		assert.equal(c.index.getObservedEpoch(), (await a.canonical()).epoch);
	}
});

test("partial epoch downloads survive restart without inventing offline edits", async (t) => {
	const make = managedDevices(t);
	for (const encrypted of [false, true]) {
		const disk = new MemoryDisk();
		const codec = await codecFor(encrypted);
		const a = make(disk, "a", codec);
		const b = make(disk, "b", await codecFor(encrypted));
		a.vault.put("old.md", bytes("before"));
		await a.full();
		await b.full();
		a.vault.put("old.md", bytes("after"));
		a.vault.put("new.md", bytes("received"));
		a.vault.put("last.md", bytes("remaining"));
		await seedForceEncryption(disk, a, codec);
		assert.ok((await runConfirmedForce(a, "from_local")).success);
		const canonical = await a.canonical();
		const create = b.vault.createBinary.bind(b.vault);
		b.vault.createBinary = async (path, content) => {
			if (path === "last.md") {
				throw new Error("Temporary write failure");
			}
			await create(path, content);
		};
		const partial = await b.engine.fullSync();
		assert.equal(partial.success, false);
		assert.equal(partial.downloaded, 2);
		b.vault.createBinary = create;
		const saved = b.crash();
		assert.notEqual(saved.localState.observedEpoch, canonical.epoch);
		const retry = make(
			disk,
			"b",
			await codecFor(encrypted),
			b.vault,
			saved,
		);
		retry.vault.put("new.md", bytes("offline edit"));
		assert.equal(
			(await retry.engine.fullSync()).errors[0]?.code,
			"epoch-decision-required",
		);
		retry.assertLocal("new.md", "offline edit");
		retry.vault.put("new.md", bytes("received"));
		const result = await retry.full();
		assert.equal(result.downloaded, 1);
		assert.equal(result.conflicts, 0);
		assert.equal(retry.index.getObservedEpoch(), canonical.epoch);
		retry.assertLocal("old.md", "after");
		retry.assertLocal("last.md", "remaining");
		assert.deepEqual(await a.canonical(), canonical);
	}
});

test("pausing while verifying a hidden download prevents local publication", async (t) => {
	const make = managedDevices(t);
	const disk = new MemoryDisk();
	const a = make(disk, "a", null),
		b = make(disk, "b", null);
	a.settings.syncHiddenFiles = b.settings.syncHiddenFiles = true;
	a.vault.put(".prefs", bytes("cloud"));
	await a.full();
	let paused = false;
	const read = b.vault.adapter.readBinary;
	b.vault.adapter.readBinary = async (path) => {
		if (!paused && path.endsWith(".part")) {
			paused = true;
			b.engine.pause();
		}
		return read(path);
	};
	const result = await b.engine.fullSync();
	assert.equal(paused, true);
	assert.equal(result.success, false);
	assert.equal(result.downloaded, 0);
	assert.equal(b.index.getLocalIndex().files[".prefs"], undefined);
	assert.equal(b.vault.files.size, 0);
	b.engine.resume();
	await b.full();
	await b.assertSettled({ ".prefs": "cloud" });
});

test("hidden inventory receives, backs up and preserves concurrent dotfiles across restarts", async (t) => {
	const make = managedDevices(t);
	for (const encrypted of [false, true]) {
		const disk = new MemoryDisk();
		const a = make(disk, "a", await codecFor(encrypted));
		const b = make(disk, "b", await codecFor(encrypted));
		const p = "folder/.prefs";
		for (const d of [a, b]) {
			const lookup = d.vault.getAbstractFileByPath.bind(d.vault);
			d.vault.getAbstractFileByPath = (path) =>
				path.includes("/.") || path.startsWith(".")
					? null
					: lookup(path);
		}
		a.vault.put(p, bytes("one"));
		a.vault.put("anchor.md", bytes("anchor"));
		await a.full();
		assert.equal((await a.canonical()).files[p], undefined);
		a.settings.syncHiddenFiles = true;
		assert.equal((await a.full()).uploaded, 1);
		b.settings.syncHiddenFiles = true;
		b.vault.put(p, bytes("before"));
		await b.full();
		b.assertLocal(p, "one");
		assert.ok(
			[...b.vault.files.keys()].some((path) =>
				path.includes("/overwritten/"),
			),
		);
		b.vault.put(p, bytes("mine"));
		a.vault.put(p, bytes("theirs"));
		await a.full();
		assert.equal((await b.full()).conflicts, 1);
		await a.full();
		const copies = [...a.vault.files.keys()].filter((path) =>
			path.startsWith("folder/.prefs_conflict_"),
		);
		assert.equal(copies.length, 1);
		a.assertLocal(copies[0]!, "mine");
		assert.equal((await b.full()).conflicts, 0);
		b.settings.syncHiddenFiles = false;
		a.vault.put(p, bytes("later"));
		await a.full();
		await b.full();
		b.assertLocal(p, "theirs");
		b.settings.syncHiddenFiles = true;
		await b.full();
		b.assertLocal(p, "later");
	}
});

test("explicit hidden folders converge while excluded copies survive on both sides", async (t) => {
	const make = managedDevices(t);
	for (const encrypted of [false, true]) {
		const disk = new MemoryDisk();
		const a = make(disk, "a", await codecFor(encrypted));
		const b = make(disk, "b", await codecFor(encrypted));
		const profile = `${a.vault.configDir}3`;
		const selected = `${profile}/plugins/demo/main.js`;
		const excluded = `${profile}/cache/item`;
		const sibling = `${profile}0/local.md`;
		for (const d of [a, b]) {
			const lookup = d.vault.getAbstractFileByPath.bind(d.vault);
			d.vault.getAbstractFileByPath = (path) =>
				path.startsWith(".") ? null : lookup(path);
		}
		a.settings.syncHiddenFiles = true;
		a.vault.put(excluded, bytes("original"), false);
		await a.full();
		const before = (await a.canonical()).files[excluded];
		for (const d of [a, b]) {
			d.settings.syncPatterns = ["**", profile];
			d.settings.excludePatterns = [`${profile}/cache`];
		}
		a.settings.syncHiddenFiles = false;
		b.settings.syncHiddenFiles = true;
		a.vault.put(selected, bytes("first"), false);
		a.vault.put(excluded, bytes("local"), false);
		a.vault.put(sibling, bytes("private"), false);
		assert.equal((await a.full()).uploaded, 1);
		await b.full();
		b.assertLocal(selected, "first");
		b.assertLocal(excluded);
		b.assertLocal(sibling);
		assert.equal(b.index.getLocalIndex().files[excluded], undefined);
		b.vault.put(selected, bytes("second"), false);
		await b.full();
		await a.full();
		a.assertLocal(selected, "second");
		a.assertLocal(excluded, "local");
		for (const d of [a, b]) {
			const result = await d.full();
			assert.equal(
				result.downloaded +
					result.uploaded +
					result.deleted +
					result.conflicts,
				0,
			);
		}
		const after = await a.canonical();
		assert.deepEqual(after.files[excluded], before);
		assert.equal(after.files[sibling], undefined);
		assert.deepEqual(
			await a.client.downloadFile("vault/" + excluded),
			bytes("original"),
		);
	}
});

test("hidden folders after replacement allow new and identical downloads without overwriting raw files", async (t) => {
	const make = managedDevices(t);
	for (const encrypted of [false, true]) {
		const disk = new MemoryDisk();
		const codec = await codecFor(encrypted);
		const a = make(disk, "a", codec);
		const b = make(disk, "b", await codecFor(encrypted));
		a.vault.put("anchor.md", bytes("before"));
		await a.full();
		await b.full();
		a.settings.syncHiddenFiles = true;
		b.settings.syncHiddenFiles = true;
		const same = ".aux/sub/same.md";
		const added = ".aux/added.md";
		const changed = ".aux/sub/changed.md";
		for (const path of [same, added, changed, "anchor.md"]) {
			a.vault.put(path, bytes("published"));
		}
		await seedForceEncryption(disk, a, codec);
		assert.ok((await runConfirmedForce(a, "from_local")).success);
		const canonical = await a.canonical();
		const lookup = b.vault.getAbstractFileByPath.bind(b.vault);
		b.vault.getAbstractFileByPath = (path) =>
			path.startsWith(".aux") ? null : lookup(path);
		b.vault.createFolder = async (path) => {
			if (await b.vault.adapter.exists(path)) {
				throw new Error("Folder already exists.");
			}
			b.vault.folder(path);
		};
		b.vault.put(same, bytes("published"));
		b.vault.put(changed, bytes("local only"));
		const partial = await b.engine.fullSync();
		assert.equal(partial.errors[0]?.code, "epoch-decision-required");
		b.assertLocal(changed, "local only");
		b.assertLocal(added);
		b.assertLocal("anchor.md", "before");
		b.vault.remove(changed);
		const retry = make(
			disk,
			"b",
			await codecFor(encrypted),
			b.vault,
			b.crash(),
		);
		retry.settings.syncHiddenFiles = true;
		assert.equal((await retry.full()).conflicts, 0);
		assert.equal(retry.index.getObservedEpoch(), canonical.epoch);
		for (const path of [same, added, changed]) {
			retry.assertLocal(path, "published");
		}
		const next = await retry.full();
		assert.equal(next.deleted + next.downloaded + next.uploaded, 0);
		assert.deepEqual(await a.canonical(), canonical);
		a.vault.put(added, bytes("updated remotely"));
		a.vault.put(same, bytes("remote winner"));
		retry.vault.put(same, bytes("local edit"));
		retry.vault.put(changed, bytes("local update"));
		await a.full();
		const merged = await retry.full();
		retry.assertLocal(added, "updated remotely");
		retry.assertLocal(same, "remote winner");
		assert.equal(merged.conflicts, 1);
		await a.full();
		a.assertLocal(changed, "local update");
		const copies = [...a.vault.files.keys()].filter((path) =>
			path.includes("_conflict_"),
		);
		assert.equal(copies.length, 1);
		a.assertLocal(copies[0]!, "local edit");
		assert.equal((await retry.full()).conflicts, 0);
		assert.equal(await retry.adapter.fileExists(added), true);
		a.vault.remove(added);
		await a.full();
		const trash = retry.vault.adapter.trashLocal;
		retry.vault.adapter.trashLocal = async () => {
			throw new Error("Temporary trash failure");
		};
		assert.equal((await retry.engine.fullSync()).success, false);
		retry.vault.adapter.trashLocal = trash;
		const resumed = make(
			disk,
			"b",
			await codecFor(encrypted),
			b.vault,
			retry.crash(),
		);
		resumed.settings.syncHiddenFiles = true;
		await resumed.full();
		resumed.assertLocal(added);
		resumed.assertLocal(`.trash/${added}`, "updated remotely");
		resumed.vault.put(added, bytes("restored"));
		await resumed.full();
		await a.full();
		a.assertLocal(added, "restored");
	}
});

test("parallel downloads reuse a newly created Vault folder but reject a file in its place", async (t) => {
	const make = managedDevices(t);
	const disk = new MemoryDisk();
	const a = make(disk, "a", null);
	const b = make(disk, "b", null);
	a.vault.put("anchor.md", bytes("initial"));
	await a.full();
	await b.full();
	a.vault.put("group/one.md", bytes("first"));
	a.vault.put("group/two.md", bytes("second"));
	await a.full();
	b.vault.createFolder = async (path) => {
		b.vault.folder(path);
		throw new Error("Folder already exists.");
	};
	await b.full();
	b.assertLocal("group/one.md", "first");
	b.assertLocal("group/two.md", "second");
	b.vault.createFolder = async (path) => {
		b.vault.put(path, bytes("late file"));
		throw new Error("Folder already exists.");
	};
	a.vault.put("blocked/note.md", bytes("third"));
	await a.full();
	assert.equal((await b.engine.fullSync()).success, false);
	b.assertLocal("blocked", "late file");
	b.assertLocal("blocked/note.md");
});

test("ordinary full packs mixed downloads, preserves a late edit and stops new windows after timeout", async (t) => {
	const disk = new MemoryDisk();
	const make = managedDevices(t);
	const source = make(disk, "window-source", null);
	const target = make(disk, "window-target", null);
	source.vault.put("anchor.md", bytes("established"));
	await source.full();
	await target.full();
	target.settings.maxConcurrency = 20;
	const mib = 1024 * 1024;
	const fixture = new Map([
		["small.md", bytes("published")],
		["a-large.bin", new ArrayBuffer(5 * mib)],
		["b-medium.bin", new ArrayBuffer(3 * mib)],
		["c-oversized.bin", new ArrayBuffer(9 * mib)],
	]);
	for (const [path, content] of fixture) {
		source.vault.put(path, content);
	}
	await source.full();
	const read = target.client.downloadFile.bind(target.client);
	const started: string[] = [];
	const active = new Set<string>();
	let overlappingBytes = 0;
	target.client.downloadFile = async (remote, ...options) => {
		const path = remote.slice("vault/".length);
		if (!fixture.has(path)) {
			return read(remote, ...options);
		}
		started.push(path);
		active.add(path);
		try {
			if (active.size > 1) {
				overlappingBytes = Math.max(
					overlappingBytes,
					[...active].reduce(
						(sum, key) => sum + fixture.get(key)!.byteLength,
						0,
					),
				);
			}
			await new Promise<void>((resolve) => setImmediate(resolve));
			if (path === "a-large.bin") {
				throw new RemoteReadTimeoutError(10, "synthetic payload");
			}
			if (path === "small.md") {
				target.vault.put(path, bytes("late local edit"));
			}
			return await read(remote, ...options);
		} finally {
			active.delete(path);
		}
	};
	const result = await target.engine.fullSync();
	assert.equal(result.success, false);
	assert.deepEqual(started, ["small.md", "a-large.bin", "b-medium.bin"]);
	assert.equal(overlappingBytes, 8 * mib);
	target.assertLocal("small.md", "late local edit");
	assert.deepEqual(
		target.vault.files.get("b-medium.bin"),
		fixture.get("b-medium.bin"),
	);
	assert.equal(target.vault.files.has("c-oversized.bin"), false);
	assert.deepEqual(disk.files.get("vault/small.md"), fixture.get("small.md"));
});

test("ordinary full rejects stale published bytes and verifies edits made directly on Disk", async (t) => {
	const make = managedDevices(t);
	for (const encrypted of [false, true]) {
		const disk = new MemoryDisk();
		const a = make(disk, "a", await codecFor(encrypted));
		const b = make(disk, "b", await codecFor(encrypted));
		const path = "note.md";
		const remote = `vault/${path}`;
		const rawPath = await a.client.getPhysicalPath(remote);
		a.vault.put(path, bytes("v1"));
		await a.full();
		await b.full();
		const previous = disk.files.get(rawPath)!;
		a.vault.put(path, bytes("v2"));
		await a.full();

		const before = await a.canonical();
		const baseline = structuredClone(b.index.getLocalIndex().files[path]);
		const latest = disk.files.get(rawPath)!;
		const request = disk.request.bind(disk);
		let sentStale = false;
		disk.request = async (params, accepted) => {
			const response = await request(params, accepted);
			const url = new URL(params.url);
			if (
				!sentStale &&
				url.pathname === "/download" &&
				url.searchParams.get("path") === rawPath
			) {
				sentStale = true;
				return { ...response, arrayBuffer: previous };
			}
			return response;
		};
		assert.equal((await b.engine.fullSync()).success, false);
		assert.equal(sentStale, true);
		b.assertLocal(path, "v1");
		assert.deepEqual(await b.canonical(), before);
		assert.deepEqual(b.index.getLocalIndex().files[path], baseline);
		assert.deepEqual(b.index.getPendingMutations(), []);
		assert.deepEqual(disk.files.get(rawPath), latest);

		await b.full();
		await b.assertSettled({ [path]: "v2" });
		const settled = await b.full();
		assert.deepEqual(
			[settled.uploaded, settled.downloaded, settled.deleted],
			[0, 0, 0],
		);
		assert.deepEqual(await b.canonical(), before);
		await a.client.uploadFile(remote, bytes("external"));
		const write = b.vault.adapter.writeBinary.bind(b.vault.adapter);
		b.vault.adapter.writeBinary = async (target, content) => {
			if (target.includes("/overwritten/")) {
				throw new Error("Synthetic local backup refusal");
			}
			await write(target, content);
		};
		assert.equal((await b.engine.fullSync()).success, false);
		b.assertLocal(path, "v2");
		assert.deepEqual(await b.canonical(), before);
		const savedBaseline = structuredClone(
			b.index.getLocalIndex().files[path],
		);
		b.vault.adapter.writeBinary = async (target, content) =>
			write(
				target,
				target.includes("/overwritten/")
					? new ArrayBuffer(content.byteLength)
					: content,
			);
		const refused = await b.engine.fullSync();
		assert.equal(refused.failure?.code, "mandatory-backup-failed");
		b.assertLocal(path, "v2");
		assert.deepEqual(b.index.getLocalIndex().files[path], savedBaseline);
		assert.deepEqual(await b.canonical(), before);
		assert.equal(
			[...b.vault.files.keys()].some((path) =>
				path.includes("/overwritten/"),
			),
			false,
		);
		b.vault.adapter.writeBinary = write;
		await b.full();
		const backups = [...b.vault.files]
			.filter(([name]) => name.includes("/overwritten/"))
			.map(([, content]) => content);
		assert.deepEqual(backups, [bytes("v2")]);
		await a.full();
		for (const profile of [a, b]) {
			await profile.assertSettled({ [path]: "external" });
			const repeat = await profile.full();
			assert.deepEqual(
				[repeat.uploaded, repeat.downloaded, repeat.deleted],
				[0, 0, 0],
			);
		}

		// The observer can publish the external bytes before their author returns.
		a.vault.put(path, bytes("last author version"));
		await a.full();
		await b.client.uploadFile(remote, bytes("another external edit"));
		await b.full();
		await a.full();
		await a.assertSettled({ [path]: "another external edit" });
		assert.ok(
			[...a.vault.files].some(
				([name, content]) =>
					name.includes("/overwritten/") &&
					new TextDecoder().decode(content) === "last author version",
			),
		);
	}
});

test("ordinary full rejects stale conflict bytes that match a later local edit", async (t) => {
	const make = managedDevices(t);
	for (const encrypted of [false, true]) {
		const disk = new MemoryDisk();
		const a = make(disk, "publisher", await codecFor(encrypted));
		const b = make(disk, "editor", await codecFor(encrypted));
		const path = "note.md";
		const rawPath = await a.client.getPhysicalPath(`vault/${path}`);
		a.vault.put(path, bytes("v0"));
		await a.full();
		const oldBytes = disk.files.get(rawPath)!;
		a.vault.put(path, bytes("v1"));
		await a.full();
		await b.full();
		a.vault.put(path, bytes("v2"));
		await a.full();
		b.vault.put(path, bytes("v0"));
		const canonical = await a.canonical();
		const published = disk.files.get(rawPath)!;

		const request = disk.request.bind(disk);
		let returned = false;
		disk.request = async (params, accepted) => {
			const response = await request(params, accepted);
			const url = new URL(params.url);
			if (
				url.searchParams.get("path")?.replace(/^disk:\//, "") ===
				rawPath
			) {
				if (url.pathname.endsWith("/resources")) {
					return {
						...response,
						json: {
							...response.json,
							sha256: undefined,
							md5: undefined,
						},
					};
				}
				if (!returned && url.pathname === "/download") {
					returned = true;
					return { ...response, arrayBuffer: oldBytes };
				}
			}
			return response;
		};
		assert.equal((await b.engine.fullSync()).success, false);
		assert.equal(returned, true);
		assert.deepEqual(await b.canonical(), canonical);
		assert.deepEqual(disk.files.get(rawPath), published);
		assert.deepEqual(b.index.getPendingMutations(), []);
		b.assertLocal(path, "v0");
		disk.request = request;
		assert.equal((await b.full()).conflicts, 1);
		await a.full();
		const copy = Object.keys((await a.canonical()).files).find((name) =>
			name.startsWith("note_conflict_"),
		);
		assert.ok(copy);
		for (const profile of [a, b]) {
			await profile.assertSettled({ [path]: "v2", [copy]: "v0" });
		}
	}
});

test("ordinary full reuses verified service bytes and avoids healthy repair reads across two devices", async (t) => {
	const device = managedDevices(t);
	for (const encrypted of [false, true]) {
		const disk = new MemoryDisk();
		const desktopCodec = await codecFor(encrypted);
		const desktop = device(disk, "desktop", desktopCodec);
		const phone = device(disk, "phone", await codecFor(encrypted));
		const expected: Record<string, string> = {};
		for (let n = 0; n < 42; n++) {
			const path = `note-${n}.md`;
			expected[path] = `original-${n}`;
			desktop.vault.put(path, bytes(expected[path]));
		}
		expected["kept/branch/note.md"] = "untouched";
		desktop.vault.put("kept/branch/note.md", bytes("untouched"));
		await desktop.full();
		await phone.full();
		if (desktopCodec) {
			const manifest = await new EncryptionManager().createManifest({
				service: desktopCodec,
				salt: EncryptionService.bytesToBase64(
					new Uint8Array(16).fill(12),
				),
				state: "enabled",
				revision: 1,
				deviceId: "desktop",
			});
			disk.files.set(
				"vault/.obsidian-encrypt.json",
				bytes(JSON.stringify(manifest)),
			);
		}
		// A pre-existing stamp gap must be refreshed even when it is not an upload.
		const pages = new Map<string, number>();
		await phone.index.getRemoteFiles(pages);
		const missing = ["note-0.md", "note-1.md", "kept/branch/note.md"];
		for (const path of missing) {
			delete phone.index.getRemoteIndex().files[path]!.remoteMtime;
		}
		const unchangedBytes = structuredClone([...disk.files]);
		const savedBeforeStamp = await phone.saved();
		const stampRequests: string[] = [];
		disk.beforeRequest = async (_method, endpoint, path) => {
			assert.equal(endpoint, "/v1/disk/resources");
			stampRequests.push(path);
		};
		const stamps = await phone.index.refreshMissingServerMetadata(
			new Map([["vault", pages.get("vault")!]]),
		);
		disk.beforeRequest = undefined;
		assert.equal(stamps.size, 3);
		assert.equal(phone.index.applyServerMtimes(stamps), true);
		assert.deepEqual(
			stampRequests.sort(),
			[
				"vault",
				await phone.client.getPhysicalPath("vault/kept/branch/note.md"),
			].sort(),
		);
		for (const path of missing) {
			assert.ok(
				Number.isFinite(
					phone.index.getRemoteIndex().files[path]!.remoteMtime,
				),
			);
		}
		assert.deepEqual([...disk.files], unchangedBytes);
		assert.deepEqual(await phone.saved(), savedBeforeStamp);
		bindInitialReadGuards(phone);
		for (const path of Object.keys(expected).filter((path) =>
			path.startsWith("note-"),
		)) {
			expected[path] = `edited:${path}`;
			phone.vault.put(path, bytes(expected[path]));
		}
		let canonicalBodies = 0;
		let manifestBodies = 0;
		let repairReads = 0;
		let unaffectedListings = 0;
		const unaffected =
			await phone.client.getPhysicalPath("vault/kept/branch");
		const readLocal = phone.vault.readBinary.bind(phone.vault);
		phone.vault.readBinary = async (file) => {
			if (phone.engine.getState().phase === "saving-index") {
				repairReads++;
			}
			return await readLocal(file);
		};
		disk.beforeRequest = async (_method, endpoint, path) => {
			if (endpoint === "/v1/disk/resources" && path === unaffected) {
				unaffectedListings++;
			}
			if (endpoint === "/download") {
				canonicalBodies += Number(
					path === "vault/.obsidian-sync-index.json",
				);
				manifestBodies += Number(
					path === "vault/.obsidian-encrypt.json",
				);
			}
		};
		assert.equal((await phone.full()).uploaded, 42);
		assert.equal(
			unaffectedListings,
			1,
			"Post-upload stamps must not recurse into unaffected branches",
		);
		disk.beforeRequest = undefined;
		await phone.assertSettled(expected);
		await desktop.full();
		await desktop.assertSettled(expected);
		assert.ok(canonicalBodies <= 2, `canonical bodies: ${canonicalBodies}`);
		assert.equal(manifestBodies, encrypted ? 1 : 0);
		assert.equal(
			repairReads,
			0,
			"Healthy accepted uploads need no local repair bytes",
		);
		assert.equal((await phone.full()).uploaded, 0);
		assert.equal((await phone.saved()).pendingMutations.length, 0);
	}
});

test("ordinary reception keeps canonical read-only but commits pending FIFO acknowledgements", async (t) => {
	const device = managedDevices(t);
	for (const encrypted of [false, true]) {
		const disk = new MemoryDisk();
		const codec = await codecFor(encrypted);
		const desktop = device(disk, "desktop", codec);
		const phone = device(disk, "phone", await codecFor(encrypted));
		desktop.vault.put("note.md", bytes("original"));
		await desktop.full();
		await phone.full();
		if (codec) {
			const manifest = await new EncryptionManager().createManifest({
				service: codec,
				salt: EncryptionService.bytesToBase64(
					new Uint8Array(16).fill(12),
				),
				state: "enabled",
				revision: 1,
				deviceId: "desktop",
			});
			disk.files.set(
				"vault/.obsidian-encrypt.json",
				bytes(JSON.stringify(manifest)),
			);
		}
		bindInitialReadGuards(phone);
		desktop.vault.put("note.md", bytes("published successor"));
		await desktop.full();
		const canonical = await desktop.canonical();
		const remoteBytes = structuredClone([...disk.files]);
		let moves = 0;
		disk.beforeRequest = async (method, endpoint) => {
			moves += Number(
				method === "POST" && endpoint.endsWith("/resources/move"),
			);
		};
		const received = await phone.full();
		assert.equal(received.downloaded, 1);
		assert.equal(
			moves,
			0,
			"Reception of published bytes must not lock canonical",
		);
		assert.deepEqual([...disk.files], remoteBytes);
		assert.equal(
			phone.lastSaved().localState.observedRevision,
			canonical.revision,
		);
		assert.equal(
			phone.lastSaved().localState.files["note.md"]?.sha256,
			canonical.files["note.md"]?.sha256,
		);
		assert.deepEqual(phone.lastSaved().pendingMutations, []);
		await phone.assertSettled({ "note.md": "published successor" });

		const mutation = phone.index.enqueueMutation("put", "note.md", {
			sha256: canonical.files["note.md"]!.sha256,
			baselineSha256: canonical.files["note.md"]!.sha256,
		});
		await phone.saved();
		const acknowledged = await phone.full();
		assert.equal(acknowledged.uploaded, 0);
		assert.equal(acknowledged.downloaded, 0);
		assert.equal(
			moves,
			2,
			"A matching pending put still requires its FIFO watermark commit",
		);
		const committed = await phone.canonical();
		assert.equal(committed.appliedMutationSeq.phone, mutation.seq);
		assert.equal(committed.revision, canonical.revision + 1);
		assert.equal(
			committed.files["note.md"]?.sha256,
			canonical.files["note.md"]?.sha256,
		);
		assert.deepEqual(phone.lastSaved().pendingMutations, []);
		assert.equal(
			phone.lastSaved().localState.observedRevision,
			committed.revision,
		);
		disk.beforeRequest = undefined;
		await desktop.full();
		await desktop.assertSettled({ "note.md": "published successor" });
		await phone.assertSettled({ "note.md": "published successor" });
	}
});

test("published rename reception applies a durable local tombstone without canonical writes after restart", async (t) => {
	const makeDevice = managedDevices(t);
	for (const encrypted of [false, true]) {
		const disk = new MemoryDisk();
		const codec = await codecFor(encrypted);
		const desktop = makeDevice(disk, "desktop", codec);
		let phone = makeDevice(disk, "phone", await codecFor(encrypted));
		desktop.vault.put("Old.md", bytes("original"));
		await desktop.full();
		await phone.full();
		const saved = await phone.saved();
		await phone.stop();
		desktop.vault.rename("Old.md", "New.md");
		desktop.vault.put("New.md", bytes("renamed and edited"));
		let targetReads = 0;
		const target = await desktop.client.getPhysicalPath("vault/New.md");
		disk.beforeRequest = async (_method, endpoint, path) => {
			if (endpoint === "/download" && path === target) {
				targetReads++;
			}
		};
		await desktop.engine.renameFile("Old.md", "New.md");
		assert.equal(
			targetReads,
			1,
			"Stable target proof is reused only under fresh matching hashes",
		);
		disk.beforeRequest = undefined;
		const remote = structuredClone([...disk.files]);
		phone = makeDevice(
			disk,
			"phone",
			await codecFor(encrypted),
			phone.vault,
			saved,
		);
		bindInitialReadGuards(phone);
		let writes = 0;
		disk.beforeRequest = async (method) => {
			writes += Number(method !== "GET");
		};
		const received = await phone.full();
		assert.deepEqual([received.downloaded, received.deleted], [1, 1]);
		assert.equal(
			writes,
			0,
			"Published tombstones require no canonical transaction",
		);
		assert.deepEqual([...disk.files], remote);
		await phone.assertSettled({ "New.md": "renamed and edited" });
		const noop = await phone.full();
		assert.deepEqual(
			[noop.uploaded, noop.downloaded, noop.deleted],
			[0, 0, 0],
		);
		assert.equal(writes, 0);
		disk.beforeRequest = undefined;
	}
});

test("rename cleanup preserves a physical source edited while canonical authority is in flight", async (t) => {
	const makeDevice = managedDevices(t);
	for (const encrypted of [false, true]) {
		const disk = new MemoryDisk();
		const codec = await codecFor(encrypted);
		const a = makeDevice(disk, "desktop", codec);
		a.vault.put("Old.md", bytes("original"));
		await a.full();
		a.vault.rename("Old.md", "New.md");
		a.vault.put("New.md", bytes("renamed"));
		const source = await a.client.getPhysicalPath("vault/Old.md");
		const foreign = codec
			? await codec.encrypt(bytes("foreign physical edit"))
			: bytes("foreign physical edit");
		const read = a.index.readCanonicalIndex.bind(a.index);
		let moveReads = 0;
		a.index.readCanonicalIndex = async () => {
			const canonical = await read();
			if (
				a.index.hasPendingPhysicalAction("move-remote", "Old.md") &&
				++moveReads === 2
			) {
				await new Promise((resolve) => setTimeout(resolve, 10));
				disk.files.set(source, foreign);
			}
			return canonical;
		};
		await a.engine.renameFile("Old.md", "New.md").catch(() => undefined);
		assert.ok(moveReads >= 2);
		assert.ok(
			disk.files.has(source),
			"A delayed authority read cannot authorize deletion of later physical bytes",
		);
		assert.deepEqual(
			await a.client.downloadFile("vault/Old.md"),
			bytes("foreign physical edit"),
		);
		a.assertLocal("New.md", "renamed");
		assert.equal(
			a.index.hasPendingPhysicalAction("move-remote", "Old.md"),
			true,
		);
	}
});

test("stable logical verification rejects bytes that do not match the physical ciphertext hash", async (t) => {
	const makeDevice = managedDevices(t);
	for (const encrypted of [false, true]) {
		const disk = new MemoryDisk();
		const codec = await codecFor(encrypted);
		const a = makeDevice(disk, "a", codec);
		a.vault.put("Note.md", bytes("foreign"));
		await a.full();
		const path = await a.client.getPhysicalPath("vault/Note.md");
		const original = disk.files.get(path)!;
		const transient = codec
			? await codec.encrypt(bytes("expected"))
			: bytes("expected");
		disk.beforeRequest = async (_method, endpoint, target) => {
			if (endpoint === "/download" && target === path) {
				disk.files.set(path, transient);
			}
		};
		disk.afterRequest = async (_method, endpoint, target) => {
			if (endpoint === "/download" && target === path) {
				disk.files.set(path, original);
			}
		};
		await assert.rejects(
			a.client.downloadStableLogicalFile("vault/Note.md"),
			/content hash/,
		);
		disk.beforeRequest = undefined;
		disk.afterRequest = undefined;
		assert.deepEqual(
			await a.client.downloadFile("vault/Note.md"),
			bytes("foreign"),
		);
	}
});

test("published local tombstones retain protection and durable recovery after save or backup failure", async (t) => {
	const makeDevice = managedDevices(t);
	for (const encrypted of [false, true]) {
		for (const failure of ["before-write", "lost-ack", "backup"] as const) {
			const disk = new MemoryDisk();
			const desktop = makeDevice(
				disk,
				"desktop",
				await codecFor(encrypted),
			);
			let armed = false;
			let rejected = false;
			let phone = makeDevice(
				disk,
				"phone",
				await codecFor(encrypted),
				undefined,
				undefined,
				{},
				(snapshot) => {
					if (
						armed &&
						failure === "before-write" &&
						snapshot.pendingPhysicalActions.some(
							(action) =>
								action.type === "delete-local" &&
								action.path === "Old.md",
						)
					) {
						rejected = true;
						throw new Error("Synthetic write rejected");
					}
				},
			);
			desktop.vault.put("Old.md", bytes("original"));
			await desktop.full();
			await phone.full();
			const observed = phone.index.getObservedRevision();
			desktop.vault.rename("Old.md", "New.md");
			desktop.vault.put("New.md", bytes("published"));
			await desktop.engine.renameFile("Old.md", "New.md");
			const remote = structuredClone([...disk.files]);
			armed = true;
			if (failure === "lost-ack") {
				phone.engine.setIndexSaveCallback(async (observation) => {
					await phone.saved(observation);
					if (
						phone.index.hasPendingPhysicalAction(
							"delete-local",
							"Old.md",
						)
					) {
						rejected = true;
						throw new Error("Synthetic lost save acknowledgement");
					}
				});
			} else if (failure === "backup") {
				phone.vault.put("Old.md", bytes("offline edit"));
				phone.adapter.backupOverwrittenFile = async () => {
					throw new Error("Synthetic mandatory backup failure");
				};
			}
			assert.equal(
				(await phone.engine.fullSync()).success,
				false,
				failure,
			);
			phone.assertLocal(
				"Old.md",
				failure === "backup" ? "offline edit" : "original",
			);
			assert.equal(phone.index.getObservedRevision(), observed);
			const saved = phone.crash();
			armed = false;
			assert.equal(rejected, failure !== "backup");
			assert.equal(
				saved.pendingPhysicalActions.some(
					(action) =>
						action.type === "delete-local" &&
						action.path === "Old.md",
				),
				failure !== "before-write",
			);
			assert.deepEqual([...disk.files], remote);
			phone = makeDevice(
				disk,
				"phone",
				await codecFor(encrypted),
				phone.vault,
				saved,
			);
			await phone.full();
			await phone.assertSettled({ "New.md": "published" });
			assert.deepEqual([...disk.files], remote);
		}
	}
});

test("unchanged realtime notifications preserve FIFO and retain a genuinely later edit", async (t) => {
	const makeDevice = managedDevices(t);
	for (const encrypted of [false, true]) {
		const disk = new MemoryDisk();
		const a = makeDevice(disk, "desktop", await codecFor(encrypted));
		a.vault.put("Old.md", bytes("old"));
		await a.full();
		a.vault.rename("Old.md", "New.md");
		a.vault.put("New.md", bytes("renamed"));
		await a.engine.renameFile("Old.md", "New.md");
		const before = await a.canonical();
		const sequence = a.index.getLocalIndexData().nextMutationSeq;
		let writes = 0;
		disk.beforeRequest = async (method) => {
			writes += Number(method !== "GET");
		};
		a.start();
		a.vault.put("New.md", bytes("renamed"));
		await a.drain();
		assert.equal(
			writes,
			0,
			"A confirmed snapshot needs no put or canonical write",
		);
		assert.equal(a.index.getLocalIndexData().nextMutationSeq, sequence);
		assert.deepEqual(await a.canonical(), before);
		assert.deepEqual(a.watcher.getDeferredEvents(), []);
		disk.beforeRequest = undefined;
		const b = makeDevice(disk, "foreign", await codecFor(encrypted));
		await b.full();
		b.vault.put("New.md", bytes("foreign intermediate edit"));
		await b.full();
		b.vault.put("New.md", bytes("renamed"));
		await b.full();
		let unchangedReceipt = false;
		const batch = a.engine.syncFileBatch.bind(a.engine);
		a.engine.syncFileBatch = async (...args) => {
			const result = await batch(...args);
			unchangedReceipt ||= result.uploadReceipts.some(
				(receipt) => receipt.status === "confirmed-unchanged",
			);
			return result;
		};
		a.vault.put("New.md", bytes("renamed"));
		await a.drain();
		assert.equal(a.index.getLocalIndexData().nextMutationSeq, sequence + 1);
		assert.equal(
			unchangedReceipt,
			false,
			"Same SHA does not erase a foreign causal successor",
		);
		const physical = await a.client.getPhysicalPath("vault/New.md");
		let lateEdit = false;
		disk.beforeRequest = async (_method, endpoint, path) => {
			if (
				!lateEdit &&
				endpoint.endsWith("/resources") &&
				path === physical
			) {
				lateEdit = true;
				a.vault.put("New.md", bytes("real successor"));
			}
		};
		a.vault.put("New.md", bytes("renamed"));
		await a.drain();
		await a.drain();
		assert.equal(lateEdit, true);
		disk.beforeRequest = undefined;
		await a.full();
		await a.assertSettled({ "New.md": "real successor" });
	}
});

test("startup services overlap raw reads without accepting encrypted canonical before authentication", async (t) => {
	const makeDevice = managedDevices(t);
	const disk = new MemoryDisk();
	const codec = (await codecFor(true))!;
	const a = makeDevice(disk, "a", codec);
	a.vault.put("Note.md", bytes("encrypted"));
	await a.full();
	const manifest = await new EncryptionManager().createManifest({
		service: codec,
		salt: EncryptionService.bytesToBase64(new Uint8Array(16).fill(12)),
		state: "enabled",
		revision: 1,
		deviceId: "a",
	});
	disk.files.set(
		"vault/.obsidian-encrypt.json",
		bytes(JSON.stringify(manifest)),
	);
	const b = makeDevice(disk, "b", null);
	let started = 0;
	let expired = false;
	let release!: () => void;
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	const timeout = setTimeout(() => {
		expired = true;
		release();
	}, 1000);
	disk.beforeRequest = async (_method, endpoint, path) => {
		if (
			endpoint === "/download" &&
			(path.endsWith(".obsidian-sync-index.json") ||
				path.endsWith(".obsidian-encrypt.json"))
		) {
			started++;
			if (started === 2) {
				release();
			}
			await gate;
		}
	};
	const session = b.index.createStartupReadSession();
	try {
		const read = await session.inspectServices();
		assert.equal(started, 2);
		assert.equal(
			expired,
			false,
			"Both bodies start before either completes",
		);
		assert.equal(read.manifest?.format, "encryption-manifest");
		assert.equal(b.index.getRemoteIndex().revision, 0);
		const canonical = await session.readWithCodecIfPresent(codec);
		assert.ok(canonical?.files["Note.md"]?.sha256);
		assert.equal(Boolean(canonical?.files["Note.md"]?.deleted), false);
		assert.equal(
			started,
			2,
			"Authenticated decoding reuses private pinned raw bytes",
		);
	} finally {
		clearTimeout(timeout);
		release();
		session.close();
		disk.beforeRequest = undefined;
	}
});

test("ordinary full overlaps local and remote scans before analysis", async (t) => {
	const makeDevice = managedDevices(t);
	const disk = new MemoryDisk();
	const a = makeDevice(disk, "a", null);
	a.vault.put("Note.md", bytes("unchanged"));
	await a.full();
	const original = a.index.buildLocalIndex.bind(a.index);
	let scanning = false;
	let overlapped = false;
	let release!: () => void;
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	const timeout = setTimeout(release, 250);
	a.index.buildLocalIndex = async () => {
		scanning = true;
		await gate;
		const files = await original();
		scanning = false;
		return files;
	};
	const remote = a.index.getRemoteFiles.bind(a.index);
	a.index.getRemoteFiles = async (...args) => {
		overlapped = scanning;
		release();
		return await remote(...args);
	};
	const result = await a.full();
	clearTimeout(timeout);
	assert.equal(overlapped, true);
	assert.deepEqual(
		[result.uploaded, result.downloaded, result.deleted],
		[0, 0, 0],
	);
	await a.assertSettled({ "Note.md": "unchanged" });
});

test("ordinary reception preserves partial baselines on final drift and rejects failed saves across restart", async (t) => {
	const device = managedDevices(t);
	for (const encrypted of [false, true]) {
		for (const failure of [
			"canonical",
			"save",
			"manifest",
			"connection",
		] as const) {
			const disk = new MemoryDisk();
			const codec = await codecFor(encrypted);
			const desktop = device(disk, "desktop", codec);
			let injected = false;
			let rejectSave = false;
			let phone: ReturnType<typeof device> = device(
				disk,
				"phone",
				await codecFor(encrypted),
				undefined,
				undefined,
				{},
				() => {
					if (
						rejectSave &&
						phone.engine.getState().phase === "saving-index"
					) {
						injected = true;
						throw new Error("synthetic baseline save failure");
					}
				},
			);
			desktop.vault.put("note.md", bytes("original"));
			await desktop.full();
			await phone.full();
			if (codec) {
				const manifest = await new EncryptionManager().createManifest({
					service: codec,
					salt: EncryptionService.bytesToBase64(
						new Uint8Array(16).fill(12),
					),
					state: "enabled",
					revision: 1,
					deviceId: "desktop",
				});
				disk.files.set(
					"vault/.obsidian-encrypt.json",
					bytes(JSON.stringify(manifest)),
				);
			}
			bindInitialReadGuards(phone);
			const manifestBytes = disk.files.get(
				"vault/.obsidian-encrypt.json",
			);
			const before = phone.lastSaved();
			rejectSave = failure === "save";
			desktop.vault.put("note.md", bytes("published successor"));
			await desktop.full();
			let moves = 0;
			disk.beforeRequest = async (method, endpoint) => {
				moves += Number(
					method === "POST" && endpoint.endsWith("/resources/move"),
				);
				if (
					!injected &&
					failure !== "save" &&
					phone.engine.getState().phase === "saving-index"
				) {
					injected = true;
					if (failure === "canonical") {
						desktop.vault.put("note.md", bytes("later successor"));
						await desktop.full();
					} else if (failure === "manifest") {
						disk.files.set(
							"vault/.obsidian-encrypt.json",
							bytes("{}"),
						);
					} else {
						phone.client.setToken("other-synthetic");
						phone.client.setToken("synthetic");
					}
				}
			};
			const failed = await phone.engine.fullSync();
			assert.equal(injected, true);
			assert.equal(failed.success, false);
			assert.equal(failed.downloaded, 1);
			phone.assertLocal("note.md", "published successor");
			assert.equal(
				phone.index.getObservedRevision(),
				before.localState.observedRevision,
			);
			assert.equal(
				phone.index.getLocalIndex().lastSyncTime,
				before.localState.lastSyncTime,
			);
			const saved = phone.crash();
			assert.equal(
				saved.localState.observedRevision,
				before.localState.observedRevision,
			);
			assert.equal(
				saved.localState.lastSyncTime,
				before.localState.lastSyncTime,
			);
			assert.deepEqual(saved.pendingMutations, before.pendingMutations);
			assert.deepEqual(
				saved.pendingPhysicalActions,
				before.pendingPhysicalActions,
			);
			assert.deepEqual(
				saved.pendingWatcherEvents,
				before.pendingWatcherEvents,
			);
			if (failure !== "save") {
				assert.equal(
					saved.localState.files["note.md"]?.sha256,
					await computeSha256(bytes("published successor")),
					"Durable partial baseline must prevent a false conflict after drift/restart",
				);
				assert.equal(
					moves,
					failure === "canonical" ? 4 : 0,
					"Only the independent desktop may reserve and publish the successor",
				);
			} else {
				assert.equal(moves, 0);
			}
			disk.beforeRequest = undefined;
			if (manifestBytes) {
				disk.files.set("vault/.obsidian-encrypt.json", manifestBytes);
			} else {
				disk.files.delete("vault/.obsidian-encrypt.json");
			}
			phone = device(
				disk,
				"phone",
				await codecFor(encrypted),
				phone.vault,
				saved,
			);
			const recovered = await phone.full();
			assert.equal(recovered.conflicts, 0);
			const expected = {
				"note.md":
					failure === "canonical"
						? "later successor"
						: "published successor",
			};
			await phone.assertSettled(expected);
			await desktop.full();
			await desktop.assertSettled(expected);
		}
	}
});

test("ordinary full preserves verified downloads and late watcher events after a failed final save", async (t) => {
	const make = managedDevices(t);
	for (const write of [
		"rejected",
		"acknowledgement-lost",
		"revoked-while-queued",
		"revoked-during-save",
		"revoked-initial-save",
	] as const) {
		const revoked = write.startsWith("revoked-");
		const disk = new MemoryDisk();
		const codec = await codecFor(write === "acknowledgement-lost");
		const source = make(disk, "source", codec);
		const target = make(disk, "target", codec);
		if (codec) {
			await seedForceEncryption(disk, target, codec);
			const manifest = await target.index.downloadEncryptionManifest();
			assert.ok(manifest);
			Object.assign(target.settings, {
				authMethod: "manual",
				manualAuthorizationConfirmed: true,
				yandexTokenSecret: "synthetic",
				encryptionSalt: manifest.salt,
				encryptionRevision: manifest.revision,
				encryptionProfileId: manifest.profileId,
			});
		}
		source.vault.put("first.md", bytes("established"));
		await source.full();
		if (write === "revoked-initial-save") {
			await target.saved();
		} else {
			await target.full();
		}
		const before = target.crash();
		before.localState.remoteScope = {
			remotePath: "vault",
			rootResourceId: `${disk.identity}:vault`,
		};
		const { plugin, persistence } = persistenceHarness({
			format: "plugin-data",
			settings: target.settings,
			...before,
			encryptionTransition: null,
			forceRecovery: null,
		});
		plugin.app = {
			vault: target.vault,
			workspace: { layoutReady: true },
		} as unknown as App;
		Object.assign(plugin, {
			register() {},
			registerObsidianProtocolHandler() {},
		});
		await plugin.loadSettings();
		plugin["initializeComponents"]();
		await plugin["encryptionWorkflow"].initEncryption();
		plugin["restoreLocalStateOnce"]();
		plugin["registerSyncLifecycleOnce"]();
		const engine = plugin["syncEngine"];
		const watcher = plugin["fileWatcher"];
		const index = plugin["indexManager"];
		watcher.start();
		source.vault.put("received.md", bytes("peer edit"));
		await source.full();
		const canonical = await source.canonical();
		const verified = canonical.files["received.md"]!.sha256;
		let lateBase: number | null | undefined;
		let inFlightTime: number | undefined;
		let durable = structuredClone(persistence.current!);
		let atFailure: PluginData | undefined;
		let precedingSave = false;
		let candidateWrites = 0;
		if (write === "revoked-while-queued") {
			engine.setIndexSaveCallback(async (observation) => {
				if (observation) {
					precedingSave = true;
					const prior = persistence.persist();
					const final = persistence.persist(undefined, observation);
					await Promise.all([prior, final]);
				} else {
					await persistence.persist();
				}
			});
		}
		plugin.saveData = async (snapshot: PluginData) => {
			const candidate =
				snapshot.localState?.observedRevision === canonical.revision;
			if (candidate) {
				candidateWrites++;
			}
			if (!atFailure && (candidate || precedingSave)) {
				if (write === "acknowledgement-lost") {
					durable = structuredClone(snapshot);
				}
				atFailure = structuredClone(durable);
				target.vault.put("late.md", bytes("during final save"));
				lateBase = watcher.getDeferredEvents()[0]?.baseRevision;
				inFlightTime = index.getLocalIndex().lastSyncTime;
				// Let the watcher enqueue its save behind the outstanding final write.
				await Promise.resolve();
				if (revoked) {
					engine.pause();
					engine.resume();
				} else {
					throw new Error("synthetic final save failure");
				}
			}
			durable = structuredClone(snapshot);
		};
		let loggedSuccess = false;
		const info = logger.info.bind(logger);
		logger.info = (message) => {
			loggedSuccess ||=
				message.startsWith("Full reconciliation completed:") ||
				message === "Initial remote receive completed";
		};
		const failed = await engine.fullSync().finally(() => {
			logger.info = info;
		});
		assert.equal(loggedSuccess, false);
		await watcher.waitForPendingPersistence();
		assert.equal(failed.success, false);
		assert.equal(
			failed.downloaded,
			write === "revoked-initial-save" ? 2 : 1,
		);
		assert.equal(persistence.failed, !revoked);
		assert.equal(
			candidateWrites,
			write === "revoked-while-queued" ? 0 : 1,
			write,
		);
		target.assertLocal("received.md", "peer edit");
		assert.equal(lateBase, before.localState.observedRevision);
		assert.equal(inFlightTime, before.localState.lastSyncTime);
		assert.ok(atFailure?.localState);
		assert.equal(
			atFailure.localState.files?.["received.md"]?.sha256,
			verified,
		);
		assert.equal(
			atFailure.localState.observedRevision,
			write === "acknowledgement-lost"
				? canonical.revision
				: before.localState.observedRevision,
		);
		const late = watcher.getDeferredEvents();
		assert.deepEqual(
			late.map((event) => event.path),
			["late.md"],
		);
		assert.equal(
			index.getObservedRevision(),
			before.localState.observedRevision,
		);
		assert.equal(
			index.getLocalIndex().lastSyncTime,
			before.localState.lastSyncTime,
		);
		assert.equal(
			index.getLocalIndex().files["received.md"]?.sha256,
			verified,
		);
		assert.equal(
			durable.localState?.observedRevision,
			before.localState.observedRevision,
		);
		assert.equal(
			durable.localState?.lastSyncTime,
			before.localState.lastSyncTime,
		);
		assert.equal(
			durable.localState?.files?.["received.md"]?.sha256,
			verified,
		);
		assert.deepEqual(
			durable.pendingWatcherEvents,
			JSON.parse(JSON.stringify(late)),
		);
		assert.deepEqual(durable.pendingMutations, []);
		assert.deepEqual(durable.pendingPhysicalActions, []);
		const afterWatcherSave = structuredClone(durable.localState);
		await persistence.persist();
		plugin.onunload();
		await persistence.idle();
		assert.deepEqual(durable.localState, afterWatcherSave);
		assert.deepEqual(
			durable.pendingWatcherEvents,
			JSON.parse(JSON.stringify(late)),
		);
		assert.deepEqual(await source.canonical(), canonical);

		const restartSnapshot =
			write === "acknowledgement-lost" ? atFailure : durable;
		const resumed = make(disk, "target", codec, target.vault, {
			...restartSnapshot,
			localState: restartSnapshot.localState as typeof before.localState,
		});
		const retry = await resumed.full();
		assert.equal(retry.conflicts, 0);
		await resumed.assertSettled({
			"first.md": "established",
			"received.md": "peer edit",
			"late.md": "during final save",
		});
		const settled = await resumed.canonical();
		assert.equal(settled.appliedMutationSeq.target, 1);
		await resumed.full();
		assert.deepEqual(await resumed.canonical(), settled);
	}
});

test("initial receive reuses canonical bytes when all 42 local files already match", async (t) => {
	const device = managedDevices(t);
	for (const encrypted of [false, true]) {
		const disk = new MemoryDisk();
		const codec = await codecFor(encrypted);
		const desktop = device(disk, "desktop", codec);
		for (let n = 0; n < 42; n++) {
			desktop.vault.put(`note-${n}.md`, bytes(`content-${n}`));
		}
		await desktop.full();
		const remote = structuredClone([...disk.files]);
		for (const limit of [1, 20, 40]) {
			const phone = device(disk, `phone-${limit}`, codec);
			phone.settings.maxConcurrency = limit;
			const physicalPaths = new Set<string>();
			for (const [path, content] of desktop.vault.files) {
				phone.vault.put(path, content.slice(0));
				physicalPaths.add(
					await phone.client.getPhysicalPath(`vault/${path}`),
				);
			}
			phone.index.getLocalIndex().remoteScope = {
				remotePath: "vault",
				rootResourceId: `${disk.identity}:vault`,
			};
			bindInitialReadGuards(phone);
			let canonicalDownloads = 0;
			let active = 0;
			let peak = 0;
			disk.beforeRequest = async (method, endpoint, path) => {
				assert.equal(
					method,
					"GET",
					"Matching files cannot cause a remote write",
				);
				if (
					endpoint === "/v1/disk/resources" &&
					physicalPaths.has(path)
				) {
					active++;
					peak = Math.max(peak, active);
					await new Promise((resolve) => setTimeout(resolve, 2));
				}
				if (endpoint !== "/download") {
					return;
				}
				assert.equal(
					path,
					"vault/.obsidian-sync-index.json",
					"Matching user bytes cannot be downloaded",
				);
				canonicalDownloads++;
				if (canonicalDownloads > 2) {
					throw new Error(
						"Repeated canonical transfer is unavailable",
					);
				}
			};
			disk.afterRequest = async (_method, endpoint, path) => {
				if (
					endpoint === "/v1/disk/resources" &&
					physicalPaths.has(path)
				) {
					active--;
				}
			};
			const before = phone.client.getApiReadMetrics();
			const result = await phone.engine.fullSync();
			const after = phone.client.getApiReadMetrics();
			const reads = Object.fromEntries(
				Object.entries(after).map(([key, count]) => [
					key,
					count - before[key as keyof typeof before],
				]),
			);
			assert.equal(result.success, true, result.errors[0]?.message);
			assert.equal(result.downloaded, 0);
			assert.ok(
				reads.root! <= 30,
				`Root reads must be bounded per receive, got ${reads.root}`,
			);
			assert.ok(
				reads.manifest! <= 6,
				`Manifest reads must be bounded per receive, got ${reads.manifest}`,
			);
			assert.ok(
				Object.values(reads).reduce((sum, count) => sum + count, 0) <=
					85,
			);
			assert.equal(active, 0);
			assert.equal(
				peak,
				0,
				"Fresh root observations replace individual file metadata GETs",
			);
			assert.ok(canonicalDownloads <= 2);
			assert.equal(phone.index.getObservedRevision(), 1);
			assert.equal(
				Object.keys(phone.index.getLocalIndex().files).length,
				42,
			);
			assert.deepEqual([...disk.files], remote);
			for (let n = 0; n < 42; n++) {
				phone.assertLocal(`note-${n}.md`, `content-${n}`);
			}
			assert.deepEqual(phone.index.getPendingMutations(), []);
			assert.deepEqual(phone.index.getPendingPhysicalActions(), []);
			disk.beforeRequest = undefined;
			disk.afterRequest = undefined;
		}
	}
});

test("initial fingerprint fallback finishes within its original budget before later metadata", async (t) => {
	const device = managedDevices(t);
	const disk = new MemoryDisk();
	const desktop = device(disk, "desktop", null);
	const phone = device(disk, "phone", null);
	phone.settings.maxConcurrency = 1;
	for (const path of ["folder/a.md", "folder/b.md"]) {
		desktop.vault.put(path, bytes("kept"));
		phone.vault.put(path, bytes("kept"));
	}
	await desktop.full();
	const canonical = await desktop.canonical();
	canonical.files = {
		"folder/a.md": canonical.files["folder/a.md"]!,
		"folder/b.md": canonical.files["folder/b.md"]!,
	};
	canonical.files["folder/a.md"]!.remoteFingerprint = "stale-metadata";
	disk.files.set(
		"vault/.obsidian-sync-index.json",
		bytes(JSON.stringify(canonical)),
	);
	bindInitialReadGuards(phone);
	let metadataBudget: Parameters<typeof phone.client.getLogicalResource>[1];
	const read = phone.client.getLogicalResource.bind(phone.client);
	phone.client.getLogicalResource = async (path, budget) => {
		if (path === "vault/folder/a.md" && budget) {
			budget.deadline = Math.min(budget.deadline, Date.now() + 100);
			metadataBudget ??= budget;
		}
		return read(path, budget);
	};
	let fallbackChecked = false;
	const download = phone.client.downloadStableLogicalFile.bind(phone.client);
	phone.client.downloadStableLogicalFile = async (path, resource, budget) => {
		if (path === "vault/folder/a.md" && !fallbackChecked) {
			fallbackChecked = true;
			assert.equal(
				budget,
				metadataBudget,
				"Fallback must keep the original metadata deadline",
			);
			assert.ok(
				budget && Date.now() < budget.deadline,
				"Fallback starts before later metadata can exhaust its budget",
			);
		}
		return await download(path, resource, budget);
	};
	const originalNow = Date.now;
	let now = originalNow();
	Date.now = () => now;
	disk.beforeRequest = async (_method, endpoint, path) => {
		if (endpoint === "/v1/disk/resources" && path === "vault/folder/b.md") {
			now += 150;
		}
	};
	try {
		const result = await phone.engine.fullSync();
		assert.equal(result.success, true, result.errors[0]?.message);
		assert.equal(result.downloaded, 1);
		assert.equal(fallbackChecked, true);
		phone.assertLocal("folder/a.md", "kept");
		phone.assertLocal("folder/b.md", "kept");
		assert.ok(phone.index.getObservedRevision() > 0);
		assert.deepEqual(phone.index.getPendingPhysicalActions(), []);
	} finally {
		Date.now = originalNow;
		disk.beforeRequest = undefined;
	}
});

test("initial matching batch rejects drift and failed observations without acknowledging success across restart", async (t) => {
	const device = managedDevices(t);
	for (const encrypted of [false, true]) {
		const codec = await codecFor(encrypted);
		for (const failure of [
			"pause",
			"canonical",
			"manifest",
			"root",
			"lock",
			"connection",
			"local-edit",
			"physical",
			"save",
			"timeout",
		] as const) {
			const disk = new MemoryDisk();
			const desktop = device(disk, "desktop", codec);
			const phone = device(
				disk,
				"phone",
				codec,
				undefined,
				undefined,
				{
					readTimeoutMs: 1000,
				},
				(snapshot) => {
					if (
						failure === "save" &&
						Object.keys(snapshot.localState.files).length > 0
					) {
						throw new Error("synthetic batch save failed");
					}
				},
			);
			for (const path of ["a.md", "b.md", "c.md"]) {
				desktop.vault.put(path, bytes("kept"));
				phone.vault.put(path, bytes("kept"));
			}
			phone.vault.put("local-only.md", bytes("local"));
			const stopBatch = failure === "pause" || failure === "connection";
			if (stopBatch) {
				phone.settings.maxConcurrency = 1;
			}
			await desktop.full();
			const canonical = await desktop.canonical();
			if (stopBatch) {
				// Parallel uploads do not promise a.md is the first canonical entry.
				canonical.files = Object.fromEntries(
					["c.md", "b.md", "a.md"].map((path) => [
						path,
						canonical.files[path]!,
					]),
				);
				const raw = bytes(JSON.stringify(canonical));
				disk.files.set(
					"vault/.obsidian-sync-index.json",
					codec ? await codec.encrypt(raw) : raw,
				);
			}
			phone.index.getLocalIndex().remoteScope = {
				remotePath: "vault",
				rootResourceId: `${disk.identity}:vault`,
			};
			await phone.saved();
			bindInitialReadGuards(phone);
			let observingInitialMetadata = false;
			const buildLocal = phone.index.buildLocalIndex.bind(phone.index);
			phone.index.buildLocalIndex = async () => {
				const result = await buildLocal();
				observingInitialMetadata = true;
				return result;
			};
			const original = structuredClone([...disk.files]);
			const physical = await phone.client.getPhysicalPath("vault/a.md");

			const resource = disk.resource.bind(disk);
			let changed = false;
			let finishObservation!: () => void;
			const observationFinished = new Promise<void>((resolve) => {
				finishObservation = resolve;
			});
			let userMetadataReads = 0;
			let userMetadataReadsAtStop = 0;
			let userMetadataReadsAfterStop = 0;
			let firstUserMetadataPath: string | undefined;
			let release!: () => void;
			const gate = new Promise<void>((resolve) => {
				release = resolve;
			});
			disk.resource = async (path) => {
				const meta = await resource(path);
				return failure === "root" && changed && path === "vault"
					? { ...meta, resource_id: "replaced-root" }
					: meta;
			};
			disk.beforeRequest = async (method, endpoint, path) => {
				if (
					observingInitialMetadata &&
					endpoint === "/v1/disk/resources" &&
					path === "vault"
				) {
					userMetadataReads++;
					firstUserMetadataPath ??= path;
					if (stopBatch && changed) {
						userMetadataReadsAfterStop++;
					}
				}
				assert.equal(
					method,
					"GET",
					"An incomplete initial batch cannot publish local-only files",
				);
				if (
					failure === "physical" &&
					endpoint === "/v1/disk/resources" &&
					observingInitialMetadata &&
					path === "vault" &&
					!changed
				) {
					changed = true;
					disk.files.set(
						physical,
						codec
							? await codec.encrypt(bytes("foreign"))
							: bytes("foreign"),
					);
				}
				if (
					failure === "timeout" &&
					endpoint === "/v1/disk/resources" &&
					observingInitialMetadata &&
					path === "vault"
				) {
					await gate;
				}
			};
			disk.afterRequest = async (_method, endpoint, path) => {
				if (
					changed ||
					endpoint !== "/v1/disk/resources" ||
					!observingInitialMetadata ||
					path !== firstUserMetadataPath
				) {
					return;
				}
				changed = true;
				if (stopBatch) {
					userMetadataReadsAtStop = userMetadataReads;
				}
				if (failure === "pause") {
					phone.engine.pause();
				}
				if (failure === "canonical") {
					canonical.epoch = crypto.randomUUID();
					const raw = bytes(JSON.stringify(canonical));
					disk.files.set(
						"vault/.obsidian-sync-index.json",
						codec ? await codec.encrypt(raw) : raw,
					);
				}
				if (failure === "manifest") {
					disk.files.set("vault/.obsidian-encrypt.json", bytes("{}"));
				}
				if (failure === "lock") {
					for (const id of ["a", "b"]) {
						disk.files.set(
							`vault/.obsidian-sync-index.lock.${id}.1`,
							original.find(
								([path]) =>
									path === "vault/.obsidian-sync-index.json",
							)![1],
						);
					}
				}
				if (failure === "connection") {
					phone.client.setToken("other-synthetic");
					phone.client.setToken("synthetic");
				}
				if (failure === "local-edit") {
					phone.vault.put("a.md", bytes("late edit"));
				}
				finishObservation();
			};
			const result = await phone.engine.fullSync().finally(release);
			if (failure === "timeout") {
				await observationFinished;
			}
			assert.equal(
				changed,
				true,
				`Initial injection did not settle: ${encrypted}/${failure}`,
			);
			if (stopBatch) {
				assert.deepEqual(
					Object.keys(phone.index.getRemoteIndex().files),
					["c.md", "b.md", "a.md"],
				);
				assert.equal(userMetadataReadsAtStop, 1);
				assert.equal(userMetadataReadsAfterStop, 0);
				assert.equal(
					userMetadataReads,
					1,
					`A stopped batch cannot start queued metadata reads: ${encrypted}/${failure}`,
				);
			}
			assert.equal(result.success, false, `${encrypted}/${failure}`);
			const saved = phone.crash();
			assert.equal(saved.localState.observedRevision, 0, failure);
			assert.equal(saved.localState.lastSyncTime, 0, failure);
			assert.deepEqual(saved.pendingMutations, []);
			assert.deepEqual(saved.pendingPhysicalActions, []);
			phone.assertLocal(
				"a.md",
				failure === "local-edit" ? "late edit" : "kept",
			);
			phone.assertLocal("b.md", "kept");
			phone.assertLocal("c.md", "kept");
			phone.assertLocal("local-only.md", "local");
			assert.ok(!disk.files.has("vault/local-only.md"));
			if (failure === "save" || stopBatch) {
				assert.deepEqual(saved.localState.files, {});
			}
			disk.beforeRequest = undefined;
			disk.afterRequest = undefined;
			disk.resource = resource;
			disk.files = new Map(original);
			const restarted = device(
				disk,
				"phone",
				codec,
				phone.vault,
				JSON.parse(JSON.stringify(saved)) as typeof saved,
			);
			bindInitialReadGuards(restarted);
			await restarted.full();
			assert.ok(restarted.index.getObservedRevision() > 0);
			for (const path of ["a.md", "b.md", "c.md"]) {
				restarted.assertLocal(path, "kept");
			}
			restarted.assertLocal("local-only.md", "local");
		}
	}
});

test("canonical read sessions revalidate hashes and locks without sharing mutable or cross-session state", async (t) => {
	const device = managedDevices(t);
	for (const encrypted of [false, true]) {
		const codec = await codecFor(encrypted);
		for (const hash of ["sha256", "md5", "none"] as const) {
			const disk = new MemoryDisk();
			const desktop = device(disk, "desktop", codec);
			const phone = device(disk, "phone", codec);
			desktop.vault.put("note.md", bytes("original"));
			await desktop.full();
			const path = "vault/.obsidian-sync-index.json";
			const resource = disk.resource.bind(disk);
			disk.resource = async (name) => {
				const meta = await resource(name);
				if (meta && name === path && hash !== "sha256") {
					delete meta.sha256;
					if (hash === "md5") {
						meta.md5 = createHash("md5")
							.update(new Uint8Array(disk.files.get(path)!))
							.digest("hex");
					}
				}
				return meta;
			};
			let downloads = 0;
			disk.beforeRequest = async (_method, endpoint, name) => {
				if (endpoint === "/download" && name === path) {
					downloads++;
				}
			};
			let decryptions = 0;
			const decrypt = codec?.decrypt.bind(codec);
			if (codec) {
				codec.decrypt = async (content) => {
					decryptions++;
					return await decrypt!(content);
				};
			}
			const read = phone.index.createCanonicalReadSession();
			const canonical = await read.load(true);
			const expectedSignature = stableSerialize(canonical);
			const originalSha = canonical.files["note.md"]!.sha256;
			canonical.files["note.md"]!.sha256 = "caller mutation";
			phone.index.getRemoteIndex().files["note.md"]!.sha256 =
				"desired mutation";
			assert.equal((await read()).files["note.md"]!.sha256, originalSha);
			assert.equal(downloads, hash === "none" ? 2 : 1);
			if (encrypted && hash === "sha256") {
				let validations = 0;
				let guardMetadata = 0;
				const observe = disk.beforeRequest;
				disk.beforeRequest = async (method, endpoint, name) => {
					await observe?.(method, endpoint, name);
					guardMetadata += Number(endpoint === "/v1/disk/resources");
				};
				const guarded = await Promise.all(
					Array.from({ length: 84 }, () =>
						read(async () => {
							validations++;
						}),
					),
				);
				assert.equal(validations, 84);
				assert.equal(
					guardMetadata,
					168,
					"each cached read still observes a fresh stable root pair",
				);
				disk.beforeRequest = observe;
				assert.ok(
					guarded.every(
						(index) =>
							index.files["note.md"]!.sha256 === originalSha,
					),
				);
				assert.equal(downloads, 1);
			}
			if (encrypted) {
				assert.equal(
					decryptions,
					hash === "none" ? 2 : 1,
					"unchanged decode context must reuse the parsed canonical after fresh guards",
				);
			}
			if (hash === "sha256") {
				const { validationToken } =
					await phone.index.downloadEncryptionManifestForGuard();
				let checked = false;
				let metadata = 0;
				let expired: Parameters<
					typeof phone.index.assertRemoteScope
				>[0];
				const observe = disk.beforeRequest;
				disk.beforeRequest = async (method, endpoint, path) => {
					await observe?.(method, endpoint, path);
					metadata += Number(endpoint === "/v1/disk/resources");
				};
				await read.assertUnchanged(
					expectedSignature,
					async (observation) => {
						checked = true;
						expired = observation;
						await phone.index.assertRemoteScope(observation);
						assert.equal(
							await phone.index.isEncryptionManifestTokenCurrent(
								validationToken,
								observation,
							),
							true,
						);
					},
				);
				assert.equal(
					checked,
					true,
					"Authority validators must run inside the fresh observation",
				);
				assert.equal(
					metadata,
					2,
					"One authority evaluation needs exactly one stable root pair",
				);
				await assert.rejects(
					phone.index.assertRemoteScope(expired),
					/observation/,
				);
				disk.beforeRequest = observe;
			}
			const concurrent = await Promise.all([read(), read()]);
			assert.ok(
				concurrent.every(
					(index) => index.files["note.md"]!.sha256 === originalSha,
				),
			);
			assert.equal(downloads, hash === "none" ? 4 : 1);
			assert.equal(
				phone.index.getRemoteIndex().files["note.md"]!.sha256,
				"desired mutation",
			);
			await phone.index.readCanonicalIndex();
			assert.equal(
				downloads,
				hash === "none" ? 5 : 2,
				"Independent reads must transfer their own snapshot",
			);
			if (codec && hash === "sha256") {
				const contexts = phone.index.createStartupReadSession();
				const before = decryptions;
				assert.equal(
					(await contexts()).files["note.md"]!.sha256,
					originalSha,
				);
				await contexts.readWithCodecIfPresent(codec);
				await contexts.readWithCodecIfPresent(codec);
				assert.equal(
					decryptions,
					before + 2,
					"active and explicit codec contexts authenticate independently, then reuse",
				);
				const other = (await codecFor(true))!;
				const decryptOther = other.decrypt.bind(other);
				let candidateDecryptions = 0;
				other.decrypt = async (content) => {
					candidateDecryptions++;
					return await decryptOther(content);
				};
				assert.equal(
					(await contexts.readWithCodecIfPresent(other))!.files[
						"note.md"
					]!.sha256,
					originalSha,
				);
				await contexts.readWithCodecIfPresent(other);
				assert.equal(
					candidateDecryptions,
					1,
					"a different valid candidate must authenticate the cached raw once",
				);
				await contexts();
				assert.equal(
					decryptions,
					before + 3,
					"returning to active context requires its own authentication",
				);
				contexts.close();
				const wrong = new EncryptionService(
					new Uint8Array(16).fill(12),
				);
				await wrong.initializeKey("different-password");
				for (const rejected of [null, wrong]) {
					const denied = phone.index.createStartupReadSession();
					await denied();
					await assert.rejects(
						denied.readWithCodecIfPresent(rejected),
						UnreadableRemoteIndexError,
					);
					await assert.rejects(
						denied(),
						"a rejected candidate must poison the session",
					);
					denied.close();
				}
			}
			const readResource = disk.resource.bind(disk);
			disk.resource = resource;
			desktop.vault.put("note.md", bytes("foreign update"));
			await desktop.full();
			disk.resource = readResource;
			assert.equal(
				(await read()).files["note.md"]!.sha256,
				await computeSha256(bytes("foreign update")),
			);
			assert.equal(phone.index.getObservedRevision(), 0);
			assert.deepEqual(phone.index.getPendingMutations(), []);
			const raw = disk.files.get(path)!.slice(0);
			for (const id of ["a", "b"]) {
				disk.files.set(`vault/.obsidian-sync-index.lock.${id}.1`, raw);
			}
			await assert.rejects(read(), /Multiple orphan index locks/);
			assert.deepEqual(disk.files.get(path), raw);
			desktop.assertLocal("note.md", "foreign update");
			disk.beforeRequest = undefined;
			if (codec) {
				codec.decrypt = decrypt!;
			}
		}
	}
});

test("canonical observations reject paginated root replacement and incomplete listings", async (t) => {
	const device = managedDevices(t);
	for (const failure of [
		"root",
		"incomplete",
		"unknown-root",
		"canonical",
		"manifest",
		"lock",
	] as const) {
		const disk = new MemoryDisk();
		const desktop = device(disk, "desktop", null);
		const phone = device(disk, "phone", null);
		desktop.vault.put("note.md", bytes("kept"));
		await desktop.full();
		for (let i = 0; i < 1001; i++) {
			disk.folders.add(`vault/folder-${i}`);
		}
		if (failure === "manifest" || failure === "lock") {
			disk.files.set(
				failure === "manifest"
					? "vault/.obsidian-encrypt.json"
					: "vault/.obsidian-sync-index.lock.reader.1",
				disk.files.get("vault/.obsidian-sync-index.json")!.slice(0),
			);
		}
		phone.index.getLocalIndex().remoteScope = {
			remotePath: "vault",
			rootResourceId: `${disk.identity}:vault`,
		};
		const remote = structuredClone([...disk.files]);
		const state = phone.index.captureLocalCausalState();
		const request = disk.request.bind(disk);
		let pages = 0;
		let passes = 0;
		disk.request = async (params, accepted) => {
			const response = await request(params, accepted);
			const url = new URL(params.url);
			if (
				url.pathname.endsWith("/resources") &&
				url.searchParams.get("path") === "vault"
			) {
				pages++;
				if (
					Number(url.searchParams.get("limit")) === 1000 &&
					Number(url.searchParams.get("offset")) === 0
				) {
					passes++;
					const name =
						failure === "canonical"
							? ".obsidian-sync-index.json"
							: failure === "manifest"
								? ".obsidian-encrypt.json"
								: failure === "lock"
									? ".obsidian-sync-index.lock.reader.1"
									: null;
					const items = (
						response.json._embedded as {
							items: Array<Record<string, unknown>>;
						}
					).items;
					const service = items.find((item) => item.name === name);
					if (service) {
						service.sha256 = `drift-${passes % 2}`;
					}
				}
				if (failure === "root" && pages > 1) {
					response.json.resource_id = "replaced-root";
				}
				if (failure === "unknown-root") {
					delete response.json.resource_id;
				}
				if (
					failure === "incomplete" &&
					Number(url.searchParams.get("offset")) > 0
				) {
					(response.json._embedded as { items: unknown[] }).items =
						[];
				}
			}
			return response;
		};
		const read = phone.index.createCanonicalReadSession();
		await assert.rejects(read.load(true), failure);
		await assert.rejects(
			read(),
			"Rejected observation must poison queued reads",
		);
		assert.deepEqual(phone.index.captureLocalCausalState(), state);
		assert.deepEqual([...disk.files], remote);
		assert.equal(phone.vault.files.has("note.md"), false);
		desktop.assertLocal("note.md", "kept");
	}
});

test("initial canonical timeout stops queued authority reads and recovers after restart", async (t) => {
	const device = managedDevices(t);
	const paths = ["a.md", "папка #?+%/заметка.md", "c.md"];
	for (const encrypted of [false, true]) {
		const disk = new MemoryDisk();
		const codec = await codecFor(encrypted);
		const desktop = device(disk, "desktop", codec);
		const phone = device(disk, "phone", codec, undefined, undefined, {
			readTimeoutMs: 1000,
		});
		await phone.saved();
		for (const path of paths) {
			desktop.vault.put(path, bytes("kept"));
			phone.vault.put(path, bytes("kept"));
		}
		await desktop.full();
		const remote = structuredClone([...disk.files]);
		// Without a server hash the fresh initial guard must download again.
		const resource = disk.resource.bind(disk);
		disk.resource = async (path) => {
			const value = await resource(path);
			if (path === "vault/.obsidian-sync-index.json" && value) {
				delete value.sha256;
			}
			return value;
		};
		let downloads = 0;
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		disk.beforeRequest = async (_method, endpoint, path) => {
			if (
				endpoint === "/download" &&
				path === "vault/.obsidian-sync-index.json"
			) {
				downloads++;
				if (downloads === 2) {
					await gate;
				}
			}
		};
		const result = await phone.engine.fullSync().finally(() => release());
		assert.equal(result.success, false);
		assert.ok(result.errors.length > 0);
		assert.ok(
			result.errors.every(
				(error) => error.code === "remote-read-timeout",
			),
		);
		assert.equal(
			downloads,
			2,
			"Queued guards cannot retry an unresolved canonical read",
		);
		await new Promise((resolve) => setTimeout(resolve, 5));
		const saved = phone.crash();
		assert.equal(saved.localState.observedRevision, 0);
		assert.equal(saved.localState.lastSyncTime, 0);
		assert.deepEqual(saved.localState.files, {});
		assert.deepEqual([...disk.files], remote);
		for (const path of paths) {
			phone.assertLocal(path, "kept");
		}
		disk.beforeRequest = undefined;
		const restarted = device(
			disk,
			"phone",
			await codecFor(encrypted),
			phone.vault,
			saved,
			{
				maxRetries: 3,
				apiReadAttemptTimeoutMs: 10,
			},
		);
		const target = await restarted.client.getPhysicalPath(
			`vault/${paths[1]}`,
		);
		let metadataReads = 0;
		let releaseMetadata!: () => void;
		const lateMetadata = new Promise<void>((resolve) => {
			releaseMetadata = resolve;
		});
		disk.beforeRequest = async (_method, endpoint, path) => {
			if (endpoint === "/v1/disk/resources" && path === target) {
				metadataReads++;
				if (metadataReads === 1) {
					await lateMetadata;
				}
			}
		};
		try {
			assert.equal((await restarted.full()).downloaded, 0);
			assert.equal(metadataReads, 2);
		} finally {
			releaseMetadata();
			disk.beforeRequest = undefined;
		}
		assert.equal(restarted.index.getObservedRevision(), 1);
		assert.deepEqual([...disk.files], remote);
		assert.deepEqual(restarted.index.getPendingMutations(), []);
		assert.deepEqual(restarted.index.getPendingPhysicalActions(), []);
		disk.resource = resource;
		const connected = restarted.crash();
		restarted.vault.put(paths[1]!, bytes("phone offline edit"));
		desktop.vault.put("desktop-new.md", bytes("desktop edit"));
		await desktop.full();
		const returned = device(
			disk,
			"phone",
			await codecFor(encrypted),
			restarted.vault,
			connected,
		);
		await returned.full();
		await desktop.full();
		returned.assertLocal(paths[1]!, "phone offline edit");
		desktop.assertLocal(paths[1]!, "phone offline edit");
		returned.assertLocal("desktop-new.md", "desktop edit");
		assert.deepEqual(returned.index.getPendingMutations(), []);
	}
});

test("canonical read sessions reject connection changes before and during cached observations", async (t) => {
	const device = managedDevices(t);
	for (const encrypted of [false, true]) {
		const codec = await codecFor(encrypted);
		const otherCodec = await codecFor(!encrypted);
		const disk = new MemoryDisk();
		const desktop = device(disk, "desktop", codec);
		const phone = device(disk, "phone", codec);
		desktop.vault.put("note.md", bytes("kept"));
		await desktop.full();
		const remote = structuredClone([...disk.files]);
		for (const kind of ["token", "path", "codec", "transition"] as const) {
			for (const boundary of [
				"before-read",
				"cached-read",
				"load-body",
			] as const) {
				const read = phone.index.createCanonicalReadSession();
				const priorDesired = structuredClone(
					phone.index.getRemoteIndex(),
				);
				if (boundary !== "load-body") {
					await read.load(true);
				}
				const change = () => {
					if (kind === "token") {
						phone.client.setToken("changed synthetic");
						phone.client.setToken("synthetic");
					} else if (kind === "path") {
						phone.client.setRemotePath("other");
						phone.client.setRemotePath("vault");
					} else if (kind === "transition") {
						phone.index.setIndexTransitionServices(
							codec,
							otherCodec,
						);
						phone.index.clearIndexTransitionServices();
					} else {
						phone.client.setEncryptionService(otherCodec);
						phone.client.setEncryptionService(codec);
					}
				};
				if (boundary !== "before-read") {
					disk.afterRequest = async (_method, endpoint) => {
						if (
							boundary === "load-body" &&
							endpoint !== "/download"
						) {
							return;
						}
						disk.afterRequest = undefined;
						change();
					};
				} else {
					change();
				}
				await assert.rejects(
					boundary === "load-body" ? read.load(true) : read(),
					/Canonical read configuration changed|Read invocation interrupted/,
				);
				await assert.rejects(
					read(),
					/Canonical read configuration changed|Read invocation interrupted/,
				);
				if (boundary === "load-body") {
					assert.deepEqual(
						phone.index.getRemoteIndex(),
						priorDesired,
					);
				}
				assert.equal(phone.index.getObservedRevision(), 0);
				assert.deepEqual([...disk.files], remote);
				disk.afterRequest = undefined;
			}
		}
	}
});

test("ordinary full rejects a late canonical load after pause or host stop without acknowledging state", async (t) => {
	const device = managedDevices(t);
	for (const encrypted of [false, true]) {
		for (const interruption of ["pause", "host-stop"] as const) {
			const disk = new MemoryDisk();
			const codec = await codecFor(encrypted);
			const desktop = device(disk, "desktop", codec);
			const phone = device(disk, "phone", await codecFor(encrypted));
			let stopped = false;
			const engine = new SyncEngine(
				phone.client,
				phone.adapter,
				phone.index,
				phone.settings,
				() => stopped,
			);
			desktop.vault.put("note.md", bytes("remote"));
			await desktop.full();
			phone.vault.put("note.md", bytes("local"));
			const remote = structuredClone([...disk.files]);
			const before = structuredClone(phone.index.getRemoteIndex());
			disk.afterRequest = async (_method, endpoint, path) => {
				if (
					endpoint === "/download" &&
					path === "vault/.obsidian-sync-index.json"
				) {
					disk.afterRequest = undefined;
					if (interruption === "pause") {
						engine.pause();
						engine.resume();
					} else {
						stopped = true;
					}
				}
			};
			const result = await engine.fullSync();
			assert.equal(result.success, false);
			assert.match(
				result.errors[0]!.message,
				/session interrupted|Read invocation interrupted/,
			);
			assert.deepEqual(phone.index.getRemoteIndex(), before);
			assert.deepEqual([...disk.files], remote);
			phone.assertLocal("note.md", "local");
			const saved = await phone.saved();
			assert.equal(saved.localState.observedRevision, 0);
			assert.equal(saved.localState.lastSyncTime, 0);
			assert.deepEqual(saved.pendingMutations, []);
			assert.deepEqual(saved.pendingPhysicalActions, []);
		}
	}

	for (const encrypted of [false, true]) {
		for (const interruption of ["pause", "host-stop"] as const) {
			const disk = new MemoryDisk();
			const codec = await codecFor(encrypted);
			const phone = device(disk, "phone", codec);
			phone.vault.put("note.md", bytes("before"));
			await phone.full();
			if (codec) {
				const manifest = await new EncryptionManager().createManifest({
					service: codec,
					salt: EncryptionService.bytesToBase64(
						new Uint8Array(16).fill(12),
					),
					state: "enabled",
					revision: 1,
					deviceId: "phone",
				});
				disk.files.set(
					"vault/.obsidian-encrypt.json",
					bytes(JSON.stringify(manifest)),
				);
			}
			const before = await phone.saved();
			const remote = structuredClone([...disk.files]);
			phone.vault.put("note.md", bytes("after"));
			let stopped = false;
			const engine = new SyncEngine(
				phone.client,
				phone.adapter,
				phone.index,
				phone.settings,
				() => stopped,
			);
			engine.setIndexSaveCallback(async (observation) => {
				await phone.saved(observation);
			});
			bindInitialReadGuards({ ...phone, engine });
			let armed = false;
			let interrupted = false;
			let writesAfterStop = 0;
			disk.beforeRequest = async (method, endpoint, path) => {
				if (
					method === "GET" &&
					endpoint.endsWith("/resources/upload") &&
					!path.includes(".obsidian-sync-index")
				) {
					armed = true;
					// Compare all resources against the instant before revocation, after reservation.
					remote.splice(
						0,
						remote.length,
						...structuredClone([...disk.files]),
					);
				}
				if (interrupted && ["PUT", "POST", "DELETE"].includes(method)) {
					writesAfterStop++;
				}
			};
			phone.client.setWriteGuard(async () => {
				await phone.index.assertRemoteScope();
				if (armed && !interrupted) {
					// Expire after the async authority callback resolves, before native dispatch.
					queueMicrotask(() =>
						queueMicrotask(() => {
							interrupted = true;
							if (interruption === "pause") {
								engine.pause();
								engine.resume();
							} else {
								stopped = true;
							}
						}),
					);
				}
			});
			const result = await engine.fullSync();
			assert.equal(interrupted, true);
			assert.equal(result.success, false);
			assert.equal(writesAfterStop, 0);
			assert.deepEqual([...disk.files], remote);
			phone.assertLocal("note.md", "after");
			const saved = phone.crash();
			assert.equal(
				saved.localState.observedRevision,
				before.localState.observedRevision,
			);
			assert.equal(
				saved.localState.lastSyncTime,
				before.localState.lastSyncTime,
			);
			assert.equal(saved.pendingMutations.length, 1);
			assert.equal(saved.pendingMutations[0]!.type, "put");
			disk.beforeRequest = undefined;
			const restarted = device(
				disk,
				"phone",
				await codecFor(encrypted),
				phone.vault,
				saved,
			);
			await restarted.full();
			await restarted.assertSettled({ "note.md": "after" });

			const peer = device(disk, "peer", await codecFor(encrypted));
			await peer.full();
			peer.vault.put("note.md", bytes("successor"));
			await peer.full();
			const beforeFinalize = await restarted.saved();
			stopped = false;
			const finalEngine = new SyncEngine(
				restarted.client,
				restarted.adapter,
				restarted.index,
				restarted.settings,
				() => stopped,
			);
			finalEngine.setIndexSaveCallback(async (observation) => {
				await restarted.saved(observation);
			});
			bindInitialReadGuards({ ...restarted, engine: finalEngine });
			finalEngine.onSyncFinalize(async () => {
				if (interruption === "pause") {
					finalEngine.pause();
					finalEngine.resume();
				} else {
					stopped = true;
				}
			});
			const finalResult = await finalEngine.fullSync();
			assert.equal(finalResult.success, false);
			restarted.assertLocal("note.md", "successor");
			const afterFinalize = restarted.lastSaved();
			assert.equal(
				afterFinalize.localState.observedRevision,
				beforeFinalize.localState.observedRevision,
			);
			assert.equal(
				afterFinalize.localState.lastSyncTime,
				beforeFinalize.localState.lastSyncTime,
			);
			assert.deepEqual(afterFinalize.pendingMutations, []);
			assert.deepEqual(afterFinalize.pendingPhysicalActions, []);
			await restarted.full();
			await restarted.assertSettled({ "note.md": "successor" });
		}
	}
});

test("canonical reads reuse stable root metadata without weakening snapshot checks", async (t) => {
	const device = managedDevices(t);
	for (const encrypted of [false, true]) {
		const disk = new MemoryDisk();
		const codec = await codecFor(encrypted);
		const a = device(disk, "device-a", codec);
		const b = device(
			disk,
			"device-b",
			encrypted ? null : await codecFor(true),
		);
		const path = "vault/.obsidian-sync-index.json";

		a.vault.put("__proto__", bytes("kept"));
		await a.full();
		const raw = disk.files.get(path)!.slice(0);
		let requests = 0;
		disk.beforeRequest = async (method) => {
			assert.equal(method, "GET");
			requests++;
		};
		const canonical = await a.index.readCanonicalIndex();
		assert.equal(
			canonical.files["__proto__"]?.sha256,
			await computeSha256(bytes("kept")),
		);
		assert.equal(requests, 5);
		requests = 0;
		assert.deepEqual(
			await b.index.readCanonicalIndexWithCodecIfPresent(codec),
			canonical,
		);
		assert.equal(requests, 5);
		assert.deepEqual(disk.files.get(path), raw);

		// Change raw bytes after download, before the final metadata observation.
		disk.afterRequest = async (_method, endpoint, resourcePath) => {
			if (endpoint === "/download" && resourcePath === path) {
				const changed = new Uint8Array(raw.slice(0));
				changed[0] = (changed[0] ?? 0) ^ 1;
				disk.files.set(path, changed.buffer);
			}
		};
		await assert.rejects(
			a.index.readCanonicalIndex(),
			/changed while being read/,
		);
		disk.afterRequest = undefined;
		disk.files.set(path, raw);
		assert.deepEqual(await a.index.readCanonicalIndex(), canonical);

		const locks = [
			"vault/.obsidian-sync-index.lock.a.1",
			"vault/.obsidian-sync-index.lock.b.2",
		];
		for (const lock of locks) {
			disk.files.set(lock, raw);
		}
		await assert.rejects(
			a.index.readCanonicalIndex(),
			/Multiple orphan index locks/,
		);
		for (const lock of locks) {
			disk.files.delete(lock);
		}
		disk.files.delete(path);
		assert.equal(
			await b.index.readCanonicalIndexWithCodecIfPresent(codec),
			null,
		);
		await assert.rejects(
			a.index.readCanonicalIndex(),
			/Canonical index is missing/,
		);
		assert.equal(disk.files.has(path), false);
		disk.files.set(path, raw);
		a.assertLocal("__proto__", "kept");
		assert.deepEqual(a.index.getPendingMutations(), []);
		assert.deepEqual(a.index.getPendingPhysicalActions(), []);
	}
});

for (const encrypted of [false, true]) {
	const mode = encrypted ? "encrypted" : "plaintext";
	test(`${mode} independent rename and delete from one revision converge in either delivery order`, async (t) => {
		const make = managedDevices(t);
		for (const renameFirst of [true, false]) {
			const disk = new MemoryDisk();
			const a = make(disk, "rename", await codecFor(encrypted));
			const b = make(disk, "delete", await codecFor(encrypted));
			a.vault.put("Old.md", bytes("shared base"));
			await a.full();
			await b.full();
			for (const profile of [a, b]) {
				profile.watcher.setAutomaticAdmission(() => false);
				profile.start();
			}
			a.vault.rename("Old.md", "New.md");
			b.vault.remove("Old.md");
			const base = (await a.canonical()).revision;
			for (const [profile, action] of [
				[a, "rename"],
				[b, "delete"],
			] as const) {
				const [event] = profile.watcher.getDeferredEvents();
				assert.equal(event?.action, action);
				assert.equal(event.baseRevision, base);
			}
			const [first, second] = renameFirst ? [a, b] : [b, a];
			await first.drain();
			const delivered = await first.canonical();
			assert.equal(delivered.files["Old.md"]?.deleted, true);
			assert.equal(
				Boolean(delivered.files["New.md"]?.sha256),
				renameFirst,
			);
			await second.drain();
			const settled = await b.canonical();
			assert.equal(settled.files["Old.md"]?.deleted, true);
			assert.equal(
				settled.files["New.md"]?.sha256,
				await computeSha256(bytes("shared base")),
			);
			assert.equal(
				await a.client.getLogicalResource("vault/Old.md"),
				null,
			);
			assert.deepEqual(
				await a.client.downloadFile("vault/New.md"),
				bytes("shared base"),
			);
			for (const profile of [a, b]) {
				await profile.full();
				await profile.assertSettled({ "New.md": "shared base" });
				assert.deepEqual(await profile.canonical(), settled);
			}
		}
	});

	test(`${mode} a failed local listing isolates its subtree without acknowledging missing files`, async (t) => {
		const make = managedDevices(t);
		const disk = new MemoryDisk();
		const codec = await codecFor(encrypted);
		const a = make(disk, "a", codec);
		const b = make(disk, "b", codec);
		const path = "Notes/a.md";
		a.vault.put(path, bytes("base"));
		await a.full();
		await b.full();
		const revision = b.index.getLocalIndex().observedRevision;
		a.vault.put(path, bytes("remote"));
		a.vault.put("Notes2/in.md", bytes("incoming"));
		await a.full();
		b.vault.put("out.md", bytes("outgoing"));
		const list = b.vault.adapter.list.bind(b.vault.adapter);
		b.vault.adapter.list = async (dir) => {
			if (dir === "Notes") {
				throw new Error("Cannot list directory");
			}
			return list(dir);
		};
		const partial = await b.engine.fullSync();
		assert.equal(partial.success, false);
		assert.deepEqual(
			partial.errors.map((error) => error.path),
			["Notes"],
		);
		b.assertLocal(path, "base");
		b.assertLocal("Notes2/in.md", "incoming");
		assert.deepEqual(
			await a.client.downloadFile("vault/out.md"),
			bytes("outgoing"),
		);
		assert.equal(b.index.getLocalIndex().observedRevision, revision);
		const c = make(disk, "b", codec, b.vault, b.crash());
		c.vault.adapter.list = list;
		const retry = await c.full();
		assert.deepEqual(
			[retry.downloaded, retry.uploaded, retry.deleted, retry.conflicts],
			[1, 0, 0, 0],
		);
		c.assertLocal(path, "remote");
	});

	test(`${mode} absent foreign tombstones stay read-only across restart`, async (t) => {
		const device = managedDevices(t);
		const disk = new MemoryDisk();
		const codec = await codecFor(encrypted);
		const a = device(disk, "device-a", codec);
		let b = device(disk, "device-b", codec);
		const known = "Папка/известный #?&+.md";
		const unknown = "Папка/📝 %2F/__proto__.md";
		const expected = { "Keep.md": "keep" };

		a.vault.put("Keep.md", bytes("keep"));
		a.vault.put(known, bytes("known"));
		await a.full();
		await b.full();
		b.vault.remove(known);
		a.vault.put(unknown, bytes("unseen"));
		await a.full();
		a.vault.remove(known);
		a.vault.remove(unknown);
		await a.full();
		const committed = disk.files
			.get("vault/.obsidian-sync-index.json")!
			.slice(0);
		let writes = 0;
		disk.beforeRequest = async (method) => {
			if (method !== "GET") {
				writes++;
			}
		};
		for (let pass = 0; pass < 2; pass++) {
			const result = await b.full();
			assert.equal(result.deleted, 0);
			assert.equal(writes, 0);
			assert.deepEqual(
				disk.files.get("vault/.obsidian-sync-index.json"),
				committed,
			);
			assert.equal(b.index.getLocalIndex().files[known]?.deleted, true);
			assert.equal(b.index.getLocalIndex().files[unknown], undefined);
			await b.assertSettled(expected);
			const saved = b.crash();
			b = device(disk, "device-b", codec, b.vault, saved);
		}

		// A scan read failure and an existing folder are not proof of absence.
		b.vault.put(unknown, bytes("unreadable local file"));
		const read = b.vault.readBinary.bind(b.vault);
		b.vault.readBinary = async (file) => {
			if (file.path === unknown) {
				throw new Error("synthetic local read failure");
			}
			return await read(file);
		};
		assert.equal((await b.engine.fullSync()).success, false);
		b.assertLocal(unknown, "unreadable local file");
		assert.equal(writes, 0);
		b.vault.readBinary = read;
		b.vault.remove(unknown);
		b.vault.folder(unknown);
		assert.equal((await b.engine.fullSync()).success, false);
		assert.equal(await b.adapter.folderExists(unknown), true);
		assert.equal(writes, 0);
		b.vault.remove(unknown);

		// A failed local save cannot turn a read-only reconciliation into success.
		b.engine.setIndexSaveCallback(async () => {
			throw new Error("synthetic persistence failure");
		});
		assert.equal((await b.engine.fullSync()).success, false);
		assert.equal(writes, 0);
		const saved = b.crash();
		b = device(disk, "device-b", codec, b.vault, saved);

		// The local scan is already finished when the physical tree is requested.
		const list = b.index.getRemoteFiles.bind(b.index);
		b.index.getRemoteFiles = async () => {
			const files = await list();
			b.vault.put(unknown, bytes("late create"));
			return files;
		};
		const late = await b.engine.fullSync();
		assert.equal(late.success, false);
		assert.equal(late.deleted, 0);
		b.assertLocal(unknown, "late create");
		assert.equal(writes, 0);
		assert.deepEqual(b.index.getPendingPhysicalActions(), []);
		b.index.getRemoteFiles = list;
		disk.beforeRequest = undefined;
		await b.full();
		await a.full();
		await b.assertSettled({ ...expected, [unknown]: "late create" });
		await a.assertSettled({ ...expected, [unknown]: "late create" });
	});
	test(
		`${mode} real transactions drain rapid note and folder operations`,
		{ timeout: 30_000 },
		async (t) => {
			const device = managedDevices(t);
			const disk = new MemoryDisk();
			const a = device(disk, "device-a", await codecFor(encrypted));

			a.vault.put("Без названия.md", bytes("initial"));
			await a.full();
			a.start();
			a.vault.put("Без названия.md", bytes("edited while renaming"));
			a.vault.rename("Без названия.md", "Новая.md");
			await a.drain();
			await a.assertSettled({ "Новая.md": "edited while renaming" });
			a.vault.folder("Папка/Вложенная");
			a.vault.rename("Новая.md", "Папка/Вложенная/Новая.md");
			a.vault.put("Папка/Копия.md", bytes("copy"));
			a.vault.put(
				"Папка/Вложенная/Без названия.md",
				bytes("nested copy"),
			);
			a.vault.rename(
				"Папка/Вложенная/Без названия.md",
				"Папка/Вложенная/Копия.md",
			);
			await a.drain();
			await a.assertSettled({
				"Папка/Вложенная/Новая.md": "edited while renaming",
				"Папка/Копия.md": "copy",
				"Папка/Вложенная/Копия.md": "nested copy",
			});
			a.vault.rename("Папка", "Промежуточная");
			a.vault.rename("Промежуточная", "Итог");
			a.vault.rename(
				"Итог/Вложенная/Копия.md",
				"Итог/Вложенная/Другое имя.md",
			);
			a.vault.put("Итог/Копия.md", bytes("latest edit"));
			await a.drain();
			await a.assertSettled({
				"Итог/Вложенная/Новая.md": "edited while renaming",
				"Итог/Копия.md": "latest edit",
				"Итог/Вложенная/Другое имя.md": "nested copy",
			});
			a.vault.remove("Итог/Вложенная");
			a.vault.put("Черновик.md", bytes("never synchronized"));
			a.vault.rename("Черновик.md", "Итог/Удалить.md");
			a.vault.remove("Итог/Удалить.md");
			await a.drain();
			await a.assertSettled({ "Итог/Копия.md": "latest edit" });
			a.vault.put("Draft/Deep/A.md", bytes("pending copy"));
			a.vault.put("Draft/B.md", bytes("second copy"));
			a.vault.rename("Draft", "Moved");
			a.vault.rename("Moved/Deep/A.md", "Moved/Deep/Final.md");
			await a.drain();
			await a.assertSettled({
				"Итог/Копия.md": "latest edit",
				"Moved/Deep/Final.md": "pending copy",
				"Moved/B.md": "second copy",
			});
			a.vault.remove("Moved");
			await a.drain();
			const uploadingPath = await a.client.getPhysicalPath(
				"vault/InFlight/Note.md",
			);
			a.vault.put("InFlight/Note.md", bytes("tracked before upload"));
			await a.drain();
			let release!: () => void, entered!: () => void;
			const requestStarted = new Promise<void>((resolve) => {
				entered = resolve;
			});
			const continueRequest = new Promise<void>((resolve) => {
				release = resolve;
			});
			disk.beforeRequest = async (method, endpoint, path) => {
				if (
					method === "PUT" &&
					endpoint === "/upload" &&
					path === uploadingPath
				) {
					disk.beforeRequest = undefined;
					entered();
					await continueRequest;
				}
			};
			a.vault.put("InFlight/Note.md", bytes("upload snapshot"));
			const running = a.drain();
			await requestStarted;
			a.vault.rename("InFlight/Note.md", "InFlight/Renamed.md");
			a.vault.rename("InFlight", "AfterFlight");
			a.vault.put(
				"AfterFlight/Renamed.md",
				bytes("edited during upload"),
			);
			a.vault.put("AfterFlight/Copy.md", bytes("copied during upload"));
			release();
			await running;
			await a.drain();
			await a.assertSettled({
				"Итог/Копия.md": "latest edit",
				"AfterFlight/Renamed.md": "edited during upload",
				"AfterFlight/Copy.md": "copied during upload",
			});
			const movedPath = await a.client.getPhysicalPath(
				"vault/AfterFlight/Final.md",
			);
			let lostResponse = false;
			disk.afterRequest = async (method, endpoint, path) => {
				if (
					method === "POST" &&
					endpoint.endsWith("/resources/move") &&
					path === movedPath
				) {
					disk.afterRequest = undefined;
					lostResponse = true;
					throw new Error(
						"Synthetic lost response after physical move",
					);
				}
			};
			a.vault.rename("AfterFlight/Renamed.md", "AfterFlight/Final.md");
			await a.drain();
			assert.equal(lostResponse, true);
			await a.assertSettled({
				"Итог/Копия.md": "latest edit",
				"AfterFlight/Final.md": "edited during upload",
				"AfterFlight/Copy.md": "copied during upload",
			});
			a.vault.remove("AfterFlight");
			await a.drain();
			const folderUploadPath = await a.client.getPhysicalPath(
				"vault/PendingFolder/One.md",
			);
			const folderRequestStarted = new Promise<void>((resolve) => {
				entered = resolve;
			});
			const continueFolderRequest = new Promise<void>((resolve) => {
				release = resolve;
			});
			disk.beforeRequest = async (method, endpoint, path) => {
				if (
					method === "PUT" &&
					endpoint === "/upload" &&
					path === folderUploadPath
				) {
					disk.beforeRequest = undefined;
					entered();
					await continueFolderRequest;
				}
			};
			a.vault.put("PendingFolder/One.md", bytes("one"));
			a.vault.put("PendingFolder/Two.md", bytes("two"));
			const folderRunning = a.drain();
			await folderRequestStarted;
			a.vault.rename("PendingFolder", "Step");
			a.vault.rename("Step", "Ready");
			a.vault.rename("Ready/One.md", "Ready/Final.md");
			a.vault.remove("Ready/Two.md");
			a.vault.put("Ready/Three.md", bytes("three"));
			release();
			await folderRunning;
			await a.drain();
			await a.assertSettled({
				"Итог/Копия.md": "latest edit",
				"Ready/Final.md": "one",
				"Ready/Three.md": "three",
			});
			a.vault.remove("Ready");
			await a.drain();
			const b = device(disk, "device-b", await codecFor(encrypted));

			await b.full();
			await b.assertSettled({ "Итог/Копия.md": "latest edit" });
			b.vault.put("Итог/Копия.md", bytes("offline B edit"));
			a.vault.put("Итог/Копия.md", bytes("online A edit"));
			await a.drain();
			await b.full();
			await a.full();
			await b.full();
			const copies = (await b.adapter.listSyncablePaths())
				.filter((path) => path.startsWith("Итог/Копия_conflict_"))
				.map((path) => ({ path }));
			assert.equal(copies.length, 1);
			const expected: Record<string, string> = {
				"Итог/Копия.md": "online A edit",
				[copies[0]!.path]: "offline B edit",
			};
			await a.assertSettled(expected);
			await b.assertSettled(expected);
			a.vault.put("Restored.md", bytes("before deletion"));
			await a.drain();
			await b.full();
			a.vault.remove("Restored.md");
			await a.drain();
			await b.full();
			assert.equal(b.vault.files.has("Restored.md"), false);
			b.vault.put("Restored.md", bytes("explicitly restored"));
			await b.full();
			await a.full();
			expected["Restored.md"] = "explicitly restored";
			await a.assertSettled(expected);
			await b.assertSettled(expected);
			const backup = new BackupManager(
				a.client,
				a.adapter,
				{
					...a.settings,
					encryptionPassword: encrypted
						? "synthetic-flow-password"
						: null,
				},
				"2.0.0",
			);
			const created = await a.engine.runExclusiveMaintenance(() =>
				backup.createBackup(),
			);
			assert.equal(created.success, true, created.error);
			const zip = await JSZip.loadAsync(
				await backup.downloadBackup(
					`vault/.backup/${created.backupName}`,
				),
			);
			for (const [path, text] of Object.entries(expected)) {
				assert.equal(await zip.file(path)!.async("string"), text);
			}
		},
	);
}

for (const encrypted of [false, true]) {
	const mode = encrypted ? "encrypted" : "plaintext";
	test(
		`${mode} real transactions recover a failed rename and its blocked copies after restart`,
		{ timeout: 30_000 },
		async (t) => {
			const device = managedDevices(t);
			for (const {
				failBeforeBody,
				targetText,
				foreignCommit = false,
				foreignPhysical = false,
			} of [
				{ failBeforeBody: false, targetText: "new" },
				{ failBeforeBody: true, targetText: "new" },
				{ failBeforeBody: false, targetText: "old" },
				{
					failBeforeBody: false,
					targetText: "new",
					foreignCommit: true,
				},
				{
					failBeforeBody: false,
					targetText: "new",
					foreignPhysical: true,
				},
			]) {
				const disk = new MemoryDisk(),
					codec = await codecFor(encrypted);
				let a = device(disk, "device-a", codec);

				a.vault.put("Source.md", bytes("old"));
				await a.full();
				if (codec) {
					const manifest =
						await new EncryptionManager().createManifest({
							service: codec,
							salt: EncryptionService.bytesToBase64(
								new Uint8Array(16).fill(12),
							),
							state: "enabled",
							revision: 1,
							deviceId: "device-a",
						});
					disk.files.set(
						"vault/.obsidian-encrypt.json",
						bytes(JSON.stringify(manifest)),
					);
				}
				const peer = foreignCommit
					? device(disk, "peer", await codecFor(encrypted))
					: undefined;
				if (peer) {
					bindInitialReadGuards(peer);
					await peer.full();
				}
				bindInitialReadGuards(a);
				a.start();
				const uploadingSource =
					await a.client.getPhysicalPath("vault/Source.md");
				let attempted = false;
				disk.beforeRequest = async (method, endpoint, path) => {
					if (
						method === "PUT" &&
						endpoint === "/upload" &&
						path === uploadingSource
					) {
						attempted = true;
						a.vault.rename("Source.md", "Renamed.md");
						a.vault.put("Renamed.md", bytes(targetText));
						if (failBeforeBody) {
							throw new UploadRefused(
								"Synthetic connection lost before user body",
							);
						}
					}
					if (
						method === "PUT" &&
						endpoint === "/upload" &&
						attempted &&
						path.includes(".lock.")
					) {
						throw new UploadRefused(
							"Synthetic connection lost before commit",
						);
					}
				};
				a.vault.put("Source.md", bytes("submitted snapshot"));
				await a.drain();
				// Older builds accumulated these target puts on each failed rename retry.
				for (let retry = 0; retry < 2; retry++) {
					a.index.enqueueMutation("put", "Renamed.md", {
						sha256: await computeSha256(
							bytes("obsolete retry snapshot"),
						),
						...a.engine.getWatcherCausalContext(),
					});
				}
				a.vault.put("Folder/Deep/Copy.md", bytes("copy"));
				await a.watcher.waitForPendingPersistence();
				const saved = a.crash();
				if (saved.pendingMutations.length !== 3) {
					throw new Error(
						"Failure must retain the original predecessor and both old retry puts",
					);
				}
				disk.beforeRequest = undefined;
				a = device(disk, "device-a", codec, a.vault, saved);
				bindInitialReadGuards(a);
				assert.deepEqual(
					a.index.getPendingMutations(),
					saved.pendingMutations,
				);
				a.start();
				{
					const physicalBefore = structuredClone([...disk.files]);
					let interrupted = false;
					let writesAfter = 0;
					let sourceRead = false;
					let sourceStable = false;
					disk.beforeRequest = async (method, endpoint, path) => {
						if (
							method === "GET" &&
							endpoint === "/download" &&
							path === uploadingSource
						) {
							sourceRead = true;
						}
						if (
							sourceRead &&
							method === "GET" &&
							endpoint.endsWith("/resources") &&
							path === uploadingSource
						) {
							sourceStable = true;
						}
						if (
							!interrupted &&
							method === "GET" &&
							(failBeforeBody || targetText === "old"
								? endpoint === "/download" &&
									path === uploadingSource
								: sourceStable &&
									endpoint.endsWith("/resources") &&
									path === "vault")
						) {
							interrupted = true;
							if (failBeforeBody) {
								a.engine.pause();
								a.engine.resume();
							} else {
								a.client.setToken("synthetic-changed");
								a.client.setToken("synthetic");
							}
							a.watcher.stop();
						}
						if (
							interrupted &&
							["PUT", "POST", "DELETE"].includes(method)
						) {
							writesAfter++;
						}
					};
					await a.drain();
					assert.equal(interrupted, true);
					assert.equal(writesAfter, 0);
					assert.deepEqual([...disk.files], physicalBefore);
					assert.deepEqual(
						a.index
							.getPendingMutations()
							.map(({ id, seq }) => ({ id, seq })),
						saved.pendingMutations.map(({ id, seq }) => ({
							id,
							seq,
						})),
					);
					assert.ok(
						a.watcher
							.getDeferredEvents()
							.some((event) => event.action === "rename"),
					);
					disk.beforeRequest = undefined;
					const blocked = a.crash();
					a = device(disk, "device-a", codec, a.vault, blocked);
					bindInitialReadGuards(a);
					a.start();
				}
				if (foreignPhysical) {
					await a.client.uploadFile(
						"vault/Source.md",
						bytes("foreign physical"),
						true,
					);
				}
				let foreignPublished = false;
				if (peer) {
					disk.beforeRequest = async (method, endpoint, path) => {
						if (
							method === "POST" &&
							endpoint.endsWith("/resources/move") &&
							path.includes(".lock.")
						) {
							disk.beforeRequest = undefined;
							peer.vault.put(
								"Source.md",
								bytes("submitted snapshot"),
							);
							await peer.full();
							assert.equal(
								(await peer.canonical()).files["Source.md"]
									?.lastModifiedBy,
								"peer",
							);
							foreignPublished = true;
						}
					};
				}
				await a.drain();
				if (peer) {
					assert.equal(foreignPublished, true);
					const retained = await peer.canonical();
					assert.equal(
						Boolean(retained.files["Source.md"]?.deleted),
						false,
					);
					assert.equal(
						retained.files["Source.md"]?.lastModifiedBy,
						"peer",
					);
					assert.deepEqual(
						a.index
							.getPendingMutations()
							.map(({ id, seq }) => ({ id, seq })),
						saved.pendingMutations.map(({ id, seq }) => ({
							id,
							seq,
						})),
					);
					assert.ok(
						a.watcher
							.getDeferredEvents()
							.some((event) => event.action === "rename"),
					);
					const retainedSnapshot = a.crash();
					a = device(
						disk,
						"device-a",
						await codecFor(encrypted),
						a.vault,
						retainedSnapshot,
					);
					bindInitialReadGuards(a);
					await a.full();
					await peer.full();
				}
				if (foreignPhysical) {
					await a.full();
				}
				const retainedSource: Record<string, string> = peer
					? { "Source.md": "submitted snapshot" }
					: foreignPhysical
						? { "Source.md": "foreign physical" }
						: {};
				await a.assertSettled({
					...retainedSource,
					"Renamed.md": targetText,
					"Folder/Deep/Copy.md": "copy",
				});
				const noop = await a.full();
				assert.deepEqual(
					[noop.uploaded, noop.downloaded, noop.deleted],
					[0, 0, 0],
				);
				await a.assertSettled({
					...retainedSource,
					"Renamed.md": targetText,
					"Folder/Deep/Copy.md": "copy",
				});
				await a.stop();
				const context = a.engine.getWatcherCausalContext();
				const b = device(disk, "device-b", await codecFor(encrypted));
				bindInitialReadGuards(b);

				await b.full();
				b.vault.put("Rejected.md", bytes(targetText));
				await b.full();
				b.vault.remove("Rejected.md");
				await b.full();
				a.vault.rename("Renamed.md", "Rejected.md");
				const writeBackup = a.vault.adapter.writeBinary;
				let raced = false;
				a.vault.adapter.writeBinary = async (path, content) => {
					await writeBackup(path, content);
					if (!raced) {
						raced = true;
						a.vault.put(
							"Rejected.md",
							bytes("late edit during rejected rename backup"),
						);
					}
				};
				const outcome = await a.engine.renameFile(
					"Renamed.md",
					"Rejected.md",
					context,
				);
				assert.equal(raced, true);
				assert.equal(
					new TextDecoder().decode(a.vault.files.get("Rejected.md")),
					"late edit during rejected rename backup",
				);
				assert.equal(outcome.status, "retry");
				assert.equal(
					(await a.canonical()).files["Rejected.md"]?.deleted,
					true,
				);
				assert.ok(
					a.index
						.getPendingPhysicalActions()
						.some(
							(action) =>
								action.type === "delete-local" &&
								action.path === "Rejected.md",
						),
				);
				a = device(disk, "device-a", codec, a.vault, a.crash());
				await a.full();
				assert.ok(
					[...a.vault.files.values()].some(
						(content) =>
							new TextDecoder().decode(content) ===
							"late edit during rejected rename backup",
					),
					"Late bytes remain in a verified protective copy after recovery",
				);
				await a.assertSettled({
					...retainedSource,
					"Folder/Deep/Copy.md": "copy",
				});
			}
		},
	);
}

for (const encrypted of [false, true]) {
	const mode = encrypted ? "encrypted" : "plaintext";
	test(
		`${mode} real Force replacement and foreign adoption preserve offline edits`,
		{ timeout: 30_000 },
		async (t) => {
			const device = managedDevices(t);
			for (const withBackup of [false, true]) {
				const disk = new MemoryDisk();
				const codec = await codecFor(encrypted);
				const a = device(disk, "device-a", codec);
				let b = device(disk, "device-b", await codecFor(encrypted));

				a.vault.put("Keep.md", bytes("initial"));
				await a.full();
				await b.full();
				b.vault.put("Keep.md", bytes("offline edit"));
				a.vault.remove("Keep.md");
				a.vault.put("Authoritative.md", bytes("force local"));
				await seedForceEncryption(disk, a, codec);
				for (const direction of [
					"from_local",
					"from_remote",
				] as const) {
					const result = await runConfirmedForce(
						a,
						direction,
						withBackup,
					);
					assert.equal(
						result.success,
						true,
						JSON.stringify(result.errors),
					);
					await a.full();
					if (direction === "from_local") {
						await a.assertSettled({
							"Authoritative.md": "force local",
						});
						if (!withBackup) {
							const before = await b.saved();
							disk.beforeRequest = async (
								method,
								endpoint,
								path,
							) => {
								if (
									method === "PUT" &&
									endpoint === "/upload" &&
									path.includes(".lock.")
								) {
									throw new UploadRefused(
										"Synthetic failed adoption commit",
									);
								}
							};
							assert.equal(
								(
									await b.engine.fullSync({
										epochAdoption: {
											epoch: (await a.canonical()).epoch,
											decision: "preserve",
										},
									})
								).success,
								false,
							);
							await b.stop();
							const failed = await b.saved();
							assert.deepEqual(
								failed.localState.files,
								before.localState.files,
							);
							assert.equal(
								failed.localState.observedEpoch,
								before.localState.observedEpoch,
							);
							assert.deepEqual(
								failed.pendingMutations,
								before.pendingMutations,
							);
							disk.beforeRequest = undefined;
							b = device(
								disk,
								"device-b",
								await codecFor(encrypted),
								b.vault,
								failed,
							);
						}
						const gated = await b.engine.fullSync();
						assert.equal(
							gated.errors[0]?.code,
							"epoch-decision-required",
						);
						b.engine.setEpochAdoptionDecisionCallback(
							async () => null,
						);
						disk.beforeRequest = async (
							method,
							_endpoint,
							path,
						) => {
							if (
								method === "GET" &&
								path === "vault/.obsidian-sync-index.json"
							) {
								b.engine.setEpochAdoptionDecisionCallback(
									async () => "preserve",
								);
							}
						};
						const accepted = await b.engine.fullSync();
						disk.beforeRequest = undefined;
						assert.equal(
							accepted.success,
							true,
							JSON.stringify(accepted.errors),
						);
						await a.full();
						await a.assertSettled({
							"Authoritative.md": "force local",
							"Keep.md": "offline edit",
						});
						a.vault.put(
							"Authoritative.md",
							bytes("discarded local edit"),
						);
						a.vault.put(
							"Discard.md",
							bytes("discarded local addition"),
						);
					} else {
						await a.assertSettled({
							"Authoritative.md": "force local",
							"Keep.md": "offline edit",
						});
						await b.full();
						await b.assertSettled({
							"Authoritative.md": "force local",
							"Keep.md": "offline edit",
						});
					}
				}
				for (const current of [a, b]) {
					const settled = await current.full();
					assert.deepEqual(
						[
							settled.uploaded,
							settled.downloaded,
							settled.deleted,
							settled.conflicts,
						],
						[0, 0, 0, 0],
					);
				}
			}
		},
	);
}

for (const folder of [false, true]) {
	test(`programmatic ${folder ? "folder" : "file"} rename across trash syncs the visible side only`, async (t) => {
		const disk = new MemoryDisk();
		const a = managedDevices(t)(disk, "trash-boundary", null);
		const source = folder ? "Folder" : "Note.md";
		const child = folder ? "/nested/Note.md" : "";
		const restored = folder ? "Restored" : "Restored.md";
		const trashed = `.trash/${source}`;
		a.vault.put(source + child, bytes("original"));
		await a.full();
		a.start();
		a.vault.rename(source, trashed);
		await a.drain();
		const deleted = await a.canonical();
		assert.equal(deleted.files[source + child]?.deleted, true);
		if (folder) {
			assert.equal(
				deleted.files[source + child]?.deletedByFolder,
				source,
			);
		}
		assert.equal(disk.files.has(`vault/${source}${child}`), false);
		a.assertLocal(trashed + child, "original");

		const renamedInTrash = `.trash/other/${source}`;
		a.vault.rename(trashed, renamedInTrash);
		await a.drain();
		assert.deepEqual(await a.canonical(), deleted);

		a.vault.rename(renamedInTrash, restored);
		await a.drain();
		const canonical = await a.canonical();
		assert.equal(canonical.files[restored + child]?.deleted, undefined);
		assert.ok(canonical.files[restored + child]);
		assert.deepEqual(
			disk.files.get(`vault/${restored}${child}`),
			bytes("original"),
		);
		assert.ok(
			Object.keys(canonical.files).every(
				(path) => !path.startsWith(".trash/"),
			),
		);
		assert.ok(
			[...disk.files.keys()].every(
				(path) => !path.startsWith("vault/.trash/"),
			),
		);
		assert.deepEqual(a.watcher.getDeferredEvents(), []);
	});
}

test("accepted PUT survives JSON restart and a later edit without publishing invisible content", async (t) => {
	const make = managedDevices(t);
	for (const lostResponse of [false, true]) {
		for (const encrypted of [false, true]) {
			const disk = new MemoryDisk();
			const a = make(disk, "a", await codecFor(encrypted));
			const b = make(disk, "b", await codecFor(encrypted));
			const path = "note.md";
			a.vault.put(path, bytes("base"));
			await a.full();
			await b.full();
			const target = await a.client.getPhysicalPath("vault/" + path);
			let beforeResponse: ReturnType<typeof a.lastSaved> | undefined;
			const held = delayUpload(disk, target, lostResponse, () => {
				beforeResponse = a.lastSaved();
			});
			a.vault.put(path, bytes("first"));
			const first = await a.engine.fullSync();
			assert.equal(first.success, false);
			assert.equal(first.failure?.code, "upload-pending");
			assert.equal(
				(await a.canonical()).files[path]?.sha256,
				await computeSha256(bytes("base")),
			);
			await b.full();
			const c = make(disk, "c", await codecFor(encrypted));
			await c.full();
			b.assertLocal(path, "base");
			c.assertLocal(path, "base");
			const pending = a.crash();
			assert.equal(pending.pendingUploads?.length, 1);
			assert.equal(
				beforeResponse?.pendingUploads?.[0]?.id,
				pending.pendingUploads?.[0]?.id,
			);
			assert.equal(
				pending.pendingUploads?.[0]?.accepted,
				lostResponse ? undefined : true,
			);
			a.vault.put(path, bytes("later"));
			const next = make(
				disk,
				"a",
				await codecFor(encrypted),
				a.vault,
				pending,
			);
			assert.equal(
				(
					await next.client.inspectPendingUploads(
						next.engine.createReadLifetimeGuard(),
						false,
					)
				).unresolved,
				1,
			);
			if (!lostResponse) {
				assert.equal((await next.engine.fullSync()).success, false);
			}
			assert.equal(held.puts, 1);
			await held.apply();
			const recovered = make(
				disk,
				"a",
				await codecFor(encrypted),
				a.vault,
				next.crash(),
			);
			await recovered.full();
			recovered.assertLocal(path, "later");
			assert.equal(recovered.lastSaved().pendingUploads?.length ?? 0, 0);
			await recovered.assertSettled({ [path]: "later" });
		}
	}
});

test("pending upload persistence failure or revocation before dispatch leaves no sent PUT", async (t) => {
	const make = managedDevices(t);
	for (const mode of ["failure", "revocation"]) {
		const disk = new MemoryDisk();
		let reject = true;
		let atSave: import("./helpers/sync-flow").SavedDevice | undefined;
		const a = make(
			disk,
			"a",
			null,
			undefined,
			undefined,
			{},
			(snapshot) => {
				if (
					!reject ||
					!snapshot.pendingUploads?.some(
						(item) => item.kind === "file",
					)
				) {
					return;
				}
				reject = false;
				if (mode === "failure") {
					throw new Error("synthetic storage failure");
				}
				atSave = structuredClone(snapshot);
				a.client.setToken("synthetic-reconfigured");
			},
		);
		a.vault.put("note.md", bytes("latest"));
		const first = await a.engine.fullSync();
		assert.equal(first.success, false);
		assert.equal(reject, false);
		assert.equal(disk.files.has("vault/note.md"), false);
		const saved = a.crash();
		assert.equal(saved.pendingUploads, undefined);
		if (mode === "revocation") {
			assert.ok(atSave);
			const interrupted = make(disk, "a", null, a.vault, atSave);
			for (let i = 0; i < 5; i++) {
				assert.equal(
					(
						await interrupted.client.inspectPendingUploads(
							interrupted.engine.createReadLifetimeGuard(),
							false,
						)
					).unresolved,
					1,
				);
			}
			assert.equal(disk.files.has("vault/note.md"), false);
			await interrupted.full();
			await interrupted.assertSettled({ "note.md": "latest" });
			continue;
		}
		const restarted = make(disk, "a", null, a.vault, saved);
		await restarted.full();
		await restarted.assertSettled({ "note.md": "latest" });
	}
});

test("pending move across a filter boundary preserves the only source", async (t) => {
	const make = managedDevices(t);
	for (const encrypted of [false, true]) {
		for (const [from, to] of [
			["a.md", "skip/a.md"],
			["a.md", ".hidden/a.md"],
			["skip/a.md", "a.md"],
		] as const) {
			const disk = new MemoryDisk(),
				codec = await codecFor(encrypted),
				a = make(disk, "a", codec),
				b = make(disk, "b", codec);
			a.settings.syncHiddenFiles = true;
			b.settings.excludePatterns = ["skip/**"];
			a.vault.put(from, bytes("one"));
			await a.full();
			await b.full();
			const source = await a.client.getPhysicalPath("vault/" + from),
				target = await a.client.getPhysicalPath("vault/" + to);
			a.vault.rename(from, to);
			disk.beforeRequest = async (method, _endpoint, path) => {
				if (path === target && method !== "GET") {
					throw new Error("interrupt");
				}
			};
			await a.engine.renameFile(from, to).catch(() => undefined);
			disk.beforeRequest = undefined;
			const before = await b.canonical(),
				move = Object.values(before.moves).find((m) => m.pending);
			assert.ok(move);
			const action = b.index.enqueuePhysicalAction(
				"delete-remote",
				from,
				{
					canonicalRevision: before.revision,
					expectedFingerprint: before.files[from]?.remoteFingerprint,
					origin: "exact-delete",
				},
			);
			if (b.adapter.shouldSync(from)) {
				await b.engine.deleteRemoteFile(from);
				assert.ok(disk.files.has(source));
				assert.ok(
					b.index
						.getPendingPhysicalActions()
						.some((candidate) => candidate.id === action.id),
				);
			}
			const result = await b.engine.fullSync();
			assert.equal(result.success, false);
			assert.ok(disk.files.has(source));
			assert.ok(!disk.files.has(target));
			assert.ok((await b.canonical()).moves[move.id]?.pending);
			assert.ok(
				b.index
					.getPendingPhysicalActions()
					.some((candidate) => candidate.id === action.id),
			);
			await a.full();
			await b.full();
			assert.ok(!disk.files.has(source));
			assert.ok(disk.files.has(target));
			a.assertLocal(to, "one");
			assert.ok(!(await b.canonical()).moves[move.id]?.pending);
			if (!b.adapter.shouldSync(from)) {
				b.settings.excludePatterns = [];
				await b.full();
			}
			assert.deepEqual(b.index.getPendingPhysicalActions(), []);
		}
	}
});

test("accepted PUT settles before watcher renames without restarting", async (t) => {
	const make = managedDevices(t);
	for (const encrypted of [true, false]) {
		for (const edit of ["unchanged", "later", "delete", "lost"]) {
			const disk = new MemoryDisk(),
				a = make(disk, "a", await codecFor(encrypted));
			const path = "note.md";
			a.vault.put(path, bytes("base"));
			a.vault.put("other.md", bytes("other"));
			await a.full();
			const raw = await a.client.getPhysicalPath("vault/" + path);
			const held = delayUpload(disk, raw, edit === "lost");
			a.vault.put(path, bytes("first"));
			const first = await a.engine.fullSync();
			assert.equal(first.failure?.code, "upload-pending");
			a.settings.debounceDelay = 60000;
			a.start();
			a.vault.rename("other.md", "moved.md");
			if (edit === "delete") {
				a.vault.remove(path);
			} else if (edit === "later") {
				a.vault.put(path, bytes("later"));
			}
			await a.saved();
			if (edit !== "lost") {
				await held.apply();
				const resource = await a.client.getLogicalResource(
					"vault/" + path,
				);
				assert.equal(
					resource?.sha256 === (await computeSha256(bytes("first"))),
					!encrypted,
				);
			}
			await a.full();
			assert.equal(
				held.puts,
				edit === "later" || edit === "lost" ? 2 : 1,
			);
			assert.deepEqual(a.index.uploadStore.getPendingUploads(), []);
			assert.deepEqual(a.watcher.getDeferredEvents(), []);
			assert.deepEqual(a.index.getPendingMutations(), []);
			await a.assertSettled({
				...(edit === "delete"
					? {}
					: { [path]: edit === "later" ? "later" : "first" }),
				"moved.md": "other",
			});
		}
	}
});

test("checking a legacy operation leaves reconciliation to full sync", async (t) => {
	const make = managedDevices(t);
	for (const encrypted of [false, true]) {
		const disk = new MemoryDisk();
		const codec = await codecFor(encrypted);
		const a = make(disk, "a", codec);
		const path = "note.md";
		a.vault.put(path, bytes("base"));
		await a.full();
		const before = await a.canonical();
		const raw = await a.client.getPhysicalPath("vault/" + path);
		const request = disk.request.bind(disk);
		const id = crypto.randomUUID();
		disk.request = async (params, accepted) => {
			const response = await request(params, accepted);
			const url = new URL(params.url);
			if (url.pathname.endsWith("/operations/" + id)) {
				return { ...response, status: 200, json: { status: "failed" } };
			}
			if (url.pathname.endsWith("/resources/upload")) {
				response.json.operation_id = id;
			}
			return response;
		};
		const held = delayUpload(disk, raw, true);
		a.vault.put(path, bytes("first"));
		assert.equal(
			(await a.engine.fullSync()).failure?.code,
			"upload-pending",
		);
		const saved = a.crash();
		const pending = saved.pendingUploads?.[0];
		assert.ok(pending);
		assert.equal(pending.providerOperationId, undefined);
		pending.providerOperationId = id;
		const next = make(disk, "a", codec, a.vault, saved);
		next.vault.put(path, bytes("later"));
		next.vault.put("other.md", bytes("other"));
		assert.equal(
			(
				await next.client.inspectPendingUploads(
					next.engine.createReadLifetimeGuard(),
					false,
				)
			).unresolved,
			1,
		);
		assert.equal(held.puts, 1);
		const after = await next.canonical();
		assert.deepEqual(after.files, before.files);
		assert.deepEqual(after.appliedMutationSeq, before.appliedMutationSeq);
		assert.equal(after.uploadIntents?.[0]?.id, pending.id);
		assert.deepEqual(
			next.index.getPendingMutations(),
			saved.pendingMutations,
		);
		await next.full();
		assert.equal(held.puts, 2);
		await next.assertSettled({ "note.md": "later", "other.md": "other" });
		assert.equal(next.lastSaved().pendingUploads, undefined);
	}
});

test("lost PUT retries current content on the next full sync after restart", async (t) => {
	const make = managedDevices(t);
	for (const encrypted of [false, true]) {
		const disk = new MemoryDisk();
		const codec = await codecFor(encrypted);
		const a = make(disk, "a", codec);
		const path = "note.md";
		a.vault.put(path, bytes("base"));
		await a.full();
		const held = delayUpload(
			disk,
			await a.client.getPhysicalPath("vault/" + path),
			true,
		);
		a.vault.put(path, bytes("new"));
		assert.equal(
			(await a.engine.fullSync()).failure?.code,
			"upload-pending",
		);
		assert.equal(held.puts, 1);
		const next = make(disk, "a", codec, a.vault, a.crash());
		await next.full();
		await next.assertSettled({ [path]: "new" });
		assert.equal(next.lastSaved().pendingUploads, undefined);
		assert.equal((await next.full()).uploaded, 0);
		assert.equal(held.puts, 2);
	}
});

test(
	"watcher reconciles a lost PUT with a peer edit before uploading again",
	{ timeout: 10000 },
	async (t) => {
		const make = managedDevices(t);
		for (const encrypted of [false, true]) {
			const disk = new MemoryDisk();
			const a = make(disk, "a", await codecFor(encrypted));
			const b = make(disk, "b", await codecFor(encrypted));
			const path = "note.md";
			a.vault.put(path, bytes("base"));
			await a.full();
			await b.full();
			const held = delayUpload(
				disk,
				await a.client.getPhysicalPath("vault/" + path),
				true,
			);
			a.vault.put(path, bytes("first"));
			assert.equal(
				(await a.engine.fullSync()).failure?.code,
				"upload-pending",
			);
			b.vault.put(path, bytes("peer"));
			await b.full();
			const result = new Promise<number>((resolve, reject) => {
				a.watcher.setFullSyncRequestCallback(() =>
					a.full().then((r) => resolve(r.conflicts), reject),
				);
			});
			a.start();
			a.vault.put(path, bytes("latest"));
			await a.drain();
			assert.equal(await result, 1);
			const copy = [...a.vault.files.keys()].find((p) =>
				p.startsWith("note_conflict_"),
			);
			assert.ok(copy);
			await a.assertSettled({ [path]: "peer", [copy]: "latest" });
			assert.equal(held.puts, 2);
		}
	},
);

test("late accepted upload preserves a recoverable published version", async (t) => {
	const make = managedDevices(t);
	for (const encrypted of [false, true]) {
		for (const force of [false, true]) {
			const disk = new MemoryDisk(),
				codec = await codecFor(encrypted),
				a = make(disk, "a", codec),
				b = make(disk, "b", codec);
			const path = "note.md";
			a.vault.put(path, bytes("old"));
			if (!force) {
				a.vault.put("remove.md", bytes("sibling"));
			}
			await a.full();
			await b.full();
			const raw = await a.client.getPhysicalPath("vault/" + path);
			a.vault.put(path, bytes("late A"));
			const held = delayUpload(disk, raw);
			assert.equal(
				(await a.engine.fullSync()).failure?.code,
				"upload-pending",
			);
			b.vault.put(path, bytes("version B"));
			if (force) {
				await seedForceEncryption(disk, b, codec);
				assert.ok((await runConfirmedForce(b, "from_local")).success);
			} else {
				await b.full();
			}
			await held.apply();
			const result = await b.full();
			assert.equal(result.conflicts, 1);
			const copy = [...b.vault.files.keys()].find((p) =>
				p.startsWith("note_conflict_"),
			);
			assert.ok(copy);
			assert.equal(
				[...b.vault.files.keys()].some((p) =>
					p.includes("/overwritten/"),
				),
				false,
			);
			const restarted = make(disk, "b", codec, b.vault, b.crash());
			const repeat = await restarted.full();
			assert.equal(
				repeat.uploaded + repeat.downloaded + repeat.conflicts,
				0,
			);
			const expected = { [path]: "version B", [copy]: "late A" };
			await restarted.assertSettled(
				force ? expected : { ...expected, "remove.md": "sibling" },
			);
			if (!force) {
				const returning = make(disk, "a", codec, a.vault, a.crash());
				returning.settings.debounceDelay = 60000;
				returning.start();
				returning.vault.remove("remove.md");
				await returning.saved();
				await returning.full();
				assert.deepEqual(returning.watcher.getDeferredEvents(), []);
				assert.deepEqual(
					returning.index.uploadStore.getPendingUploads(),
					[],
				);
				await returning.assertSettled(expected);
				assert.equal(
					[...returning.vault.files.keys()].some((p) =>
						p.includes("/overwritten/"),
					),
					false,
				);
			}
		}
	}
});

test("late upload leaves unrelated work available and preserves subsequent edits", async (t) => {
	const make = managedDevices(t);
	for (const encrypted of [false, true]) {
		for (const mode of ["observer", "watcher", "direct"]) {
			const disk = new MemoryDisk(),
				codec = await codecFor(encrypted);
			const a = make(disk, "a", codec),
				b = make(disk, "b", codec),
				c = make(disk, "c", codec);
			const path = ".aux/note.md";
			a.settings.syncHiddenFiles =
				b.settings.syncHiddenFiles =
				c.settings.syncHiddenFiles =
					true;
			a.vault.put(path, bytes("old"));
			await a.full();
			await b.full();
			await c.full();
			const raw = await a.client.getPhysicalPath("vault/" + path);
			const held = delayUpload(disk, raw, true);
			a.vault.put(path, bytes("late"));
			assert.equal((await a.engine.fullSync()).success, false);
			b.vault.put(path, bytes("published"));
			await b.full();
			if (mode === "direct") {
				await b.client.uploadFile("vault/" + path, bytes("external"));
				assert.equal((await b.full()).conflicts, 0);
				await b.assertSettled({ [path]: "external" });
				continue;
			}
			if (mode === "observer") {
				await held.apply();
				c.vault.put("other.md", bytes("other"));
				assert.equal((await c.engine.fullSync()).success, false);
				assert.equal(
					(await c.canonical()).files[path]?.sha256,
					await computeSha256(bytes("published")),
				);
				assert.deepEqual(
					await c.client.downloadFile("vault/other.md"),
					bytes("other"),
				);
			} else {
				b.start();
				b.vault.put(path, bytes("newer"));
				b.vault.put("other.md", bytes("other"));
				disk.beforeRequest = async (_method, endpoint, target) => {
					if (
						endpoint.endsWith("/resources/upload") &&
						target === raw
					) {
						disk.beforeRequest = undefined;
						await held.apply();
					}
				};
				await b.drain();
				assert.deepEqual(
					await b.client.downloadFile("vault/" + path),
					bytes("late"),
				);
			}
			assert.equal((await b.full()).conflicts, 1);
			const copy = [...b.vault.files.keys()].find((p) =>
				p.includes("_conflict_"),
			);
			assert.ok(copy);
			const repeat = await b.full();
			assert.equal(
				repeat.uploaded + repeat.downloaded + repeat.conflicts,
				0,
			);
			await b.assertSettled({
				[path]: mode === "observer" ? "published" : "newer",
				[copy]: "late",
				"other.md": "other",
			});
		}
	}
});

test("full counts both late versions when only one published file has a local edit", async (t) => {
	const make = managedDevices(t);
	const disk = new MemoryDisk();
	const a = make(disk, "a", null),
		b = make(disk, "b", null),
		c = make(disk, "c", null);
	a.vault.put("one.md", bytes("base"));
	a.vault.put("two.md", bytes("base"));
	await a.full();
	await b.full();
	await c.full();
	const first = delayUpload(disk, "vault/one.md", true);
	a.vault.put("one.md", bytes("old A"));
	assert.equal((await a.engine.fullSync()).success, false);
	const second = delayUpload(disk, "vault/two.md");
	b.vault.put("two.md", bytes("old B"));
	assert.equal((await b.engine.fullSync()).success, false);
	c.vault.put("one.md", bytes("published"));
	c.vault.put("two.md", bytes("published"));
	await c.full();
	c.vault.put("two.md", bytes("new edit"));
	await first.apply();
	await second.apply();
	const result = await c.full();
	const copies = [...c.vault.files.keys()].filter((path) =>
		path.includes("_conflict_"),
	);
	assert.equal(copies.length, 2);
	assert.equal(result.conflicts, copies.length);
	assert.equal((await c.full()).conflicts, 0);
});

test("a late body before metadata or a rejected 201 cannot displace the published winner", async (t) => {
	const make = managedDevices(t);
	for (const encrypted of [false, true]) {
		for (const race of ["before-stamp", "rejected-201", "identical-202"]) {
			if (encrypted && race === "identical-202") {
				continue;
			}
			const disk = new MemoryDisk();
			const codec = await codecFor(encrypted);
			const a = make(disk, "a", codec);
			const b = make(disk, "b", codec);
			const path = "note.md";
			const raw = await a.client.getPhysicalPath("vault/" + path);
			a.vault.put(path, bytes("base"));
			await a.full();
			await b.full();
			a.vault.put(path, bytes("late"));
			b.vault.put(path, bytes("winner"));
			if (race === "rejected-201") {
				disk.beforeRequest = async (method, endpoint, target) => {
					if (
						method === "PUT" &&
						endpoint === "/upload" &&
						target === raw
					) {
						disk.beforeRequest = undefined;
						await b.full();
					}
				};
				assert.equal((await a.engine.fullSync()).success, false);
			} else if (race === "before-stamp") {
				const held = delayUpload(disk, raw);
				assert.equal(
					(await a.engine.fullSync()).failure?.code,
					"upload-pending",
				);
				disk.afterRequest = async (method, endpoint, target) => {
					if (
						method === "PUT" &&
						endpoint === "/upload" &&
						target === raw
					) {
						disk.afterRequest = undefined;
						await held.apply();
					}
				};
				await b.full();
				assert.deepEqual(
					await b.client.downloadFile("vault/" + path),
					bytes("winner"),
				);
			} else {
				const held = delayUpload(disk, raw, false, () => {
					disk.files.set(raw, bytes("late"));
				});
				await a.full();
				b.vault.put(path, bytes("base"));
				await b.full();
				b.vault.put(path, bytes("winner"));
				await b.full();
				await held.apply();
			}
			await b.full();
			const copy = [...b.vault.files.keys()].find((name) =>
				name.includes("_conflict_"),
			);
			assert.ok(copy);
			await b.assertSettled({ [path]: "winner", [copy]: "late" });
			assert.equal((await b.full()).conflicts, 0);
		}
	}
});

test("a lost exclusive backup cannot authorize Force or block ordinary sync after restart", async (t) => {
	const make = managedDevices(t);
	const disk = new MemoryDisk();
	const a = make(disk, "a", null);
	a.vault.put("note.md", bytes("base"));
	await a.full();
	a.vault.put("note.md", bytes("edit"));
	let beforeResponse: ReturnType<typeof a.lastSaved> | undefined;
	disk.beforeRequest = async (method, endpoint, path) => {
		if (
			method === "PUT" &&
			endpoint === "/upload" &&
			path.startsWith("vault/.backup/")
		) {
			beforeResponse = a.lastSaved();
			throw new Error("archive lost");
		}
	};
	await assert.rejects(runConfirmedForce(a, "from_local", true));
	assert.equal(beforeResponse?.pendingUploads?.[0]?.kind, "archive");
	assert.equal(a.lastSaved().pendingUploads, undefined);
	assert.deepEqual(disk.files.get("vault/note.md"), bytes("base"));
	disk.beforeRequest = undefined;
	a.crash();
	const restarted = make(disk, "a", null, a.vault, beforeResponse);
	await restarted.client.recoverPendingUploads();
	assert.equal(restarted.lastSaved().pendingUploads, undefined);
	await restarted.full();
	await restarted.assertSettled({ "note.md": "edit" });
});

test("rejected overwrite and unused reservation survive restart without a false late conflict", async (t) => {
	const make = managedDevices(t);
	for (const encrypted of [false, true]) {
		const disk = new MemoryDisk();
		const codec = await codecFor(encrypted);
		let a = make(disk, "a", codec);
		a.index.getLocalIndex().remoteScope = {
			remotePath: "vault",
			rootResourceId: disk.identity + ":vault",
		};
		const paths = ["accepted.md", "body.md", "link.md", "quota.md"];
		for (const path of paths) {
			a.vault.put(path, bytes("base"));
		}
		await a.full();
		const body = await a.client.getPhysicalPath("vault/body.md");
		const link = await a.client.getPhysicalPath("vault/link.md");
		const quota = await a.client.getPhysicalPath("vault/quota.md");
		disk.beforeRequest = async (method, endpoint, path) => {
			if (method === "PUT" && path === quota) {
				throw new UploadRefused("insufficient storage", 507);
			}
			if (method === "PUT" && path === body) {
				throw new UploadRefused("rejected");
			}
			if (endpoint.endsWith("/resources/upload") && path === link) {
				throw new Error("no upload link");
			}
		};
		for (const path of paths) {
			a.vault.put(path, bytes("second"));
		}
		assert.equal((await a.engine.fullSync()).success, false);
		disk.beforeRequest = undefined;
		assert.equal((await a.canonical()).uploadIntents?.length, paths.length);
		assert.deepEqual(
			await a.client.downloadFile("vault/accepted.md"),
			bytes("second"),
		);
		a = make(disk, "a", codec, a.vault, a.crash());
		await a.full();
		for (const path of paths) {
			a.vault.put(path, bytes("third"));
		}
		await a.full();
		for (const path of paths) {
			await a.client.uploadFile("vault/" + path, bytes("second"));
		}
		assert.equal((await a.full()).conflicts, 0);
		await a.assertSettled(
			Object.fromEntries(paths.map((path) => [path, "second"])),
		);
		assert.equal((await a.canonical()).uploadIntents, undefined);
	}
});

test("failed journal handoff blocks the body and permits cleanup after restart", async (t) => {
	const make = managedDevices(t);
	const disk = new MemoryDisk();
	let blocked = false;
	let a = make(disk, "a", null, undefined, undefined, {}, (snapshot) => {
		if (
			snapshot.pendingUploads?.some((item) => item.kind === "file") &&
			snapshot.localState.files["note.md"]
		) {
			blocked = true;
			throw new Error("cannot persist dispatch");
		}
	});
	a.index.getLocalIndex().remoteScope = {
		remotePath: "vault",
		rootResourceId: disk.identity + ":vault",
	};
	a.vault.put("note.md", bytes("base"));
	await a.full();
	let prepared: string | undefined;
	disk.beforeRequest = async (_method, endpoint, path) => {
		if (
			endpoint.endsWith("/resources/upload") &&
			path === "vault/note.md"
		) {
			prepared =
				a.lastSaved().localState.uploadRetirements?.entries[0]?.id;
		}
	};
	a.vault.put("note.md", bytes("edit"));
	assert.equal((await a.engine.fullSync()).success, false);
	disk.beforeRequest = undefined;
	assert.ok(blocked && prepared);
	assert.equal((await a.canonical()).uploadIntents?.[0]?.id, prepared);
	assert.deepEqual(
		await a.client.downloadFile("vault/note.md"),
		bytes("base"),
	);
	a = make(disk, "a", null, a.vault, a.crash());
	await a.full();
	await a.assertSettled({ "note.md": "edit" });
	assert.equal((await a.canonical()).uploadIntents, undefined);
	assert.equal(a.lastSaved().localState.uploadRetirements, undefined);
});

test("repeated lost overwrites keep bounded evidence of the oldest write", async (t) => {
	const make = managedDevices(t),
		disk = new MemoryDisk(),
		a = make(disk, "a", null),
		b = make(disk, "b", null);
	const path = "note.md";
	a.vault.put(path, bytes("old"));
	await a.full();
	await b.full();
	// Compaction inherits the ID of B's refused attempt, but also represents A's delayed body.
	b.vault.put(path, bytes("published"));
	disk.beforeRequest = async (method, endpoint, target) => {
		if (
			method === "PUT" &&
			endpoint === "/upload" &&
			target === "vault/" + path
		) {
			throw new UploadRefused("rejected");
		}
	};
	assert.equal((await b.engine.fullSync()).success, false);
	disk.beforeRequest = undefined;
	let first: ReturnType<typeof delayUpload> | undefined;
	for (let n = 0; n < 12; n++) {
		const held = delayUpload(disk, "vault/" + path, true);
		first ??= held;
		a.vault.put(path, bytes("lost" + n));
		assert.equal((await a.engine.fullSync()).success, false);
		assert.equal(held.puts, 1);
	}
	await b.full();
	const entries = (await b.canonical()).uploadIntents!;
	assert.ok(
		entries.length <= 9 && entries.some((item) => item.sha256 === null),
	);
	await first!.apply();
	assert.equal((await b.full()).conflicts, 1);
	const copy = [...b.vault.files.keys()].find((p) =>
		p.includes("_conflict_"),
	);
	assert.ok(copy);
	await b.assertSettled({ [path]: "published", [copy]: "lost0" });
});

test("pending receive reuses stable canonical bytes within one full", async (t) => {
	const make = managedDevices(t);
	const disk = new MemoryDisk();
	const a = make(disk, "a", null);
	a.index.getLocalIndex().remoteScope = {
		remotePath: "vault",
		rootResourceId: disk.identity + ":vault",
	};
	a.vault.put("note.md", bytes("base"));
	await a.full();
	const held = delayUpload(disk, "vault/note.md");
	a.vault.put("note.md", bytes("next"));
	assert.equal((await a.engine.fullSync()).failure?.code, "upload-pending");
	const before = a.crash();
	const next = make(disk, "a", null, a.vault, before);
	const remote = new Map(disk.files);
	for (let i = 0; i < 2; i++) {
		let bodies = 0;
		disk.beforeRequest = async (method, endpoint, path) => {
			if (
				method === "GET" &&
				endpoint === "/download" &&
				path === "vault/.obsidian-sync-index.json"
			) {
				bodies++;
			}
		};
		const result = await next.engine.fullSync();
		assert.equal(result.awaitingUpload, true);
		assert.equal(result.downloaded, 0);
		assert.equal(bodies, 1);
		assert.deepEqual(
			next.lastSaved().pendingUploads,
			before.pendingUploads,
		);
		assert.deepEqual(disk.files, remote);
		assert.equal(held.puts, 1);
	}
});

test("pending user upload permits independent new downloads only", async (t) => {
	const make = managedDevices(t);
	for (const [encrypted, action] of [
		[false, "none"],
		[true, "none"],
		[false, "move"],
		[true, "move"],
		[false, "delete"],
		[true, "delete"],
	] as const) {
		const disk = new MemoryDisk(),
			codec = await codecFor(encrypted),
			a = make(disk, "a", codec),
			b = make(disk, "b", codec);
		a.index.getLocalIndex().remoteScope = {
			remotePath: "vault",
			rootResourceId: disk.identity + ":vault",
		};
		for (const p of ["first.md", "second.md", "existing.md", "queued.md"]) {
			a.vault.put(p, bytes("before"));
		}
		await a.full();
		await b.full();
		const request = disk.request.bind(disk);
		const paths = new Set(
			await Promise.all(
				["first.md", "second.md"].map((p) =>
					a.client.getPhysicalPath("vault/" + p),
				),
			),
		);
		const held = new Map<string, () => Promise<unknown>>();
		const bothSent = deferred();
		disk.request = async (p, x) => {
			const u = new URL(p.url);
			if (
				p.method === "PUT" &&
				u.pathname === "/upload" &&
				paths.has(u.searchParams.get("path")!)
			) {
				held.set(u.searchParams.get("path")!, () => request(p, true));
				if (held.size === 2) {
					bothSent.resolve();
				}
				await bothSent.promise;
				return {
					status: 202,
					json: {},
					text: "",
					headers: {},
					arrayBuffer: new ArrayBuffer(0),
				};
			}
			return request(p, x);
		};
		for (const p of ["first.md", "second.md"]) {
			a.vault.put(p, bytes("after"));
		}
		assert.equal(
			(await a.engine.fullSync()).failure?.code,
			"upload-pending",
		);
		disk.request = request;
		const snap = a.crash();
		assert.equal(snap.pendingUploads?.length, 2);
		b.settings.syncHiddenFiles = true;
		b.vault.put("existing.md", bytes("changed"));
		b.vault.put("notes/new.md", bytes("new"));
		b.vault.put(".aux/alias.md", bytes("remote"));
		b.vault.put(".aux/excluded", bytes("hidden"));
		await b.full();
		await held.get(snap.pendingUploads[1]!.path)!();
		const restarted = make(disk, "a", codec, a.vault, snap);
		await seedForceEncryption(disk, restarted, codec);
		if (encrypted) {
			const manifest = await restarted.index.downloadEncryptionManifest();
			assert.ok(manifest);
			restarted.settings.encryptionRevision = manifest.revision;
			restarted.settings.encryptionSalt = manifest.salt;
			restarted.settings.encryptionProfileId = "hardened";
		}
		const writes: string[] = [];
		disk.beforeRequest = async (method) => {
			if (method !== "GET") {
				writes.push(method);
			}
		};
		const beforeRevision = restarted.index.getObservedRevision();
		restarted.engine.pause();
		assert.equal((await restarted.engine.fullSync()).success, false);
		restarted.assertLocal("notes/new.md");
		assert.deepEqual(
			restarted.lastSaved().pendingUploads,
			snap.pendingUploads,
		);
		restarted.engine.resume();
		restarted.settings.debounceDelay = 60000;
		restarted.start();
		if (action === "move") {
			restarted.vault.rename("queued.md", "moved.md");
		}
		if (action === "delete") {
			restarted.vault.remove("queued.md");
		}
		const before = await restarted.saved();
		assert.equal(
			before.pendingWatcherEvents.length,
			action === "none" ? 0 : 1,
		);
		const received = await restarted.engine.fullSync({
			trigger: action === "move" ? "manual" : "automatic",
		});
		assert.equal(received.failure?.code, "upload-pending");
		assert.equal(received.success, false);
		assert.equal(received.downloaded, 1);
		assert.equal(received.failure?.receivedFiles, 1);
		assert.equal(received.failure?.outcome, "partial");
		const afterReceive = restarted.lastSaved();
		assert.deepEqual(
			afterReceive.pendingWatcherEvents,
			before.pendingWatcherEvents,
		);
		assert.equal(
			afterReceive.localState.lastSyncTime,
			before.localState.lastSyncTime,
		);
		assert.deepEqual(afterReceive.pendingUploads, [snap.pendingUploads[0]]);
		assert.deepEqual(
			restarted.index.getPendingMutations(),
			snap.pendingMutations,
		);
		assert.equal(restarted.index.getObservedRevision(), beforeRevision);
		assert.ok(afterReceive.localState.files["notes/new.md"]);
		restarted.assertLocal("notes/new.md", "new");
		restarted.assertLocal("existing.md", "before");
		restarted.assertLocal(".aux/excluded");
		const retry = await restarted.engine.fullSync({
			trigger: "manual",
		});
		assert.equal(retry.failure?.code, "upload-pending");
		assert.equal(retry.downloaded, 0);
		if (action !== "none") {
			assert.deepEqual(writes, []);
			assert.deepEqual(
				restarted.lastSaved().pendingWatcherEvents,
				before.pendingWatcherEvents,
			);
			disk.beforeRequest = undefined;
			if (action === "move") {
				const off = restarted.engine.onSyncPrepare(async () => {
					await held.get(snap.pendingUploads![0]!.path)!();
				});
				const race = await restarted.engine.fullSync();
				off();
				assert.equal(race.deferred, true);
				assert.deepEqual(
					restarted.lastSaved().pendingWatcherEvents,
					before.pendingWatcherEvents,
				);
				restarted.assertLocal("existing.md", "before");
			} else {
				await held.get(snap.pendingUploads[0]!.path)!();
			}
			await restarted.full();
			assert.deepEqual(restarted.watcher.getDeferredEvents(), []);
			restarted.assertLocal("existing.md", "changed");
			restarted.assertLocal("queued.md");
			restarted.assertLocal(
				"moved.md",
				action === "move" ? "before" : undefined,
			);
			continue;
		}
		restarted.settings.syncHiddenFiles = true;
		const lookup = restarted.vault.getAbstractFileByPath.bind(
			restarted.vault,
		);
		restarted.vault.getAbstractFileByPath = (path) =>
			path.startsWith(".aux") ? null : lookup(path);
		restarted.vault.put(".aux/Alias.md", bytes("original"), false);
		const read = restarted.client.downloadStableLogicalFile.bind(
			restarted.client,
		);
		restarted.client.downloadStableLogicalFile = async (...args) => {
			const file = await read(...args);
			if (args[0] === "vault/.aux/excluded") {
				restarted.vault.put(".aux/excluded", bytes("local"), false);
			}
			return file;
		};
		assert.equal((await restarted.engine.fullSync()).success, false);
		restarted.assertLocal(".aux/excluded", "local");
		restarted.assertLocal(".aux/Alias.md", "original");
		restarted.assertLocal(".aux/alias.md");
		restarted.watcher.stop();
		restarted.client.downloadStableLogicalFile = read;
		restarted.settings.syncHiddenFiles = false;
		assert.equal(restarted.index.getObservedRevision(), beforeRevision);
		assert.deepEqual(writes, []);
		assert.equal(
			(await restarted.engine.fullSync()).failure?.code,
			"upload-pending",
		);
		disk.beforeRequest = undefined;
		await held.get(snap.pendingUploads[0]!.path)!();
		await restarted.full();
		restarted.assertLocal("existing.md", "changed");
		assert.equal(restarted.index.uploadStore.getPendingUploads().length, 0);
	}
});

test("remaining local folder blocks a file with the same exact path", async (t) => {
	const make = managedDevices(t);
	for (const encrypted of [false, true]) {
		for (const fail of [true, false]) {
			const disk = new MemoryDisk(),
				codec = await codecFor(encrypted),
				a = make(disk, "a", codec),
				b = make(disk, "b", codec);
			const p = "Name.md";
			a.vault.put(p + "/note.md", bytes("old"));
			await a.full();
			await b.full();
			if (fail) {
				b.vault.adapter.rmdir = async () => {
					throw Object.assign(Error(), { code: "ERR_FS_EISDIR" });
				};
			}
			const folderRaw = await a.client.getPhysicalPath("vault/" + p);
			a.vault.remove(p);
			await a.full();
			await b.full();
			if (disk.folders.has(folderRaw)) {
				assert.ok(
					![...disk.files.keys()].some((k) =>
						k.startsWith(folderRaw + "/"),
					),
				);
				await a.client.deleteResource(folderRaw, false, true);
			}
			a.vault.put(p, bytes("new"));
			await a.full();
			if (fail) {
				for (let i = 0; i < 2; i++) {
					const x = await b.engine.fullSync();
					assert.equal(x.failure?.code, "local-folder-blocks-file");
					assert.equal(x.failure?.path, p);
					assert.ok(b.vault.entries.get(p));
				}
				b.vault.remove(p);
			}
			await b.full();
			b.assertLocal(p, "new");
		}
	}
});

test("completed upload superseded before restart preserves the newer revision", async (t) => {
	const make = managedDevices(t);
	for (const encrypted of [false, true]) {
		const disk = new MemoryDisk(),
			codec = await codecFor(encrypted),
			a = make(disk, "a", codec),
			b = make(disk, "b", codec);
		const path = "lost.md";
		a.vault.put(path, bytes("old"));
		await a.full();
		await b.full();
		a.vault.put(path, bytes("first"));
		const raw = await a.client.getPhysicalPath("vault/" + path);
		const held = delayUpload(disk, raw);
		assert.equal(
			(await a.engine.fullSync()).failure?.code,
			"upload-pending",
		);
		const snap = a.crash();
		await held.apply();
		await b.full();
		b.assertLocal(path, "first");
		b.vault.put(path, bytes("newer"));
		await b.full();
		const after = structuredClone(disk.files);
		const next = make(disk, "a", codec, a.vault, snap);
		next.vault.put(path, bytes("next local edit"));
		for (let i = 0; i < 4; i++) {
			assert.equal(
				(
					await next.client.inspectPendingUploads(
						next.engine.createReadLifetimeGuard(),
						false,
					)
				).unresolved,
				1,
			);
		}
		assert.equal(
			(await next.engine.fullSync()).failure?.code,
			"upload-pending",
		);
		next.assertLocal(path, "next local edit");
		assert.deepEqual(disk.files, after);
		assert.deepEqual(
			next.index.uploadStore.getPendingUploads(),
			snap.pendingUploads,
		);
	}
});
