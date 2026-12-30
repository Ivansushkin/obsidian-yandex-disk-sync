import assert from "node:assert/strict";
import test from "node:test";
import {
	MemoryDisk,
	bytes,
	codecFor,
	managedDevices,
	type SavedDevice,
} from "./helpers/sync-flow";

test("interrupted folder cleanup does not delete excluded physical files", async (t) => {
	const make = managedDevices(t),
		disk = new MemoryDisk(),
		a = make(disk, "a", null);
	a.settings.syncHiddenFiles = true;
	const p = "mixed/.aux/f";
	a.vault.put(p, bytes("keep"));
	await a.full();
	a.vault.remove("mixed");
	const context = a.engine.getWatcherCausalContext();
	disk.beforeRequest = async (method, _endpoint, path) => {
		if (method === "DELETE" && path === "vault/" + p) {
			throw Error("interrupted");
		}
	};
	const outcome = await a.engine.deleteFolder("mixed", context);
	assert.ok(outcome.mutationId);
	assert.equal(outcome.unresolved, 1);
	assert.ok(a.index.getPendingPhysicalActions().length);
	disk.beforeRequest = undefined;
	a.settings.syncHiddenFiles = false;
	await a.engine.deleteFolder("mixed", {
		...context,
		mutationId: outcome.mutationId,
		mutationSeq: outcome.mutationSeq,
	});
	assert.ok(disk.files.has("vault/" + p));
	assert.ok(a.index.getPendingPhysicalActions().length);
});
test("a folder deletion on a device with hidden sync off keeps excluded descendants", async (t) => {
	const make = managedDevices(t);
	const disk = new MemoryDisk();
	const a = make(disk, "a", null),
		b = make(disk, "b", null);
	a.settings.syncHiddenFiles = true;
	a.vault.put("group/.prefs", bytes("keep"));
	a.vault.put("group/file.md", bytes("remove"));
	await a.full();
	await b.full();
	b.start();
	b.vault.remove("group");
	await b.drain();
	await b.full();
	await a.full();
	a.assertLocal("group/.prefs", "keep");
	a.assertLocal("group/file.md");
});
for (const encrypted of [false, true]) {
	const mode = encrypted ? "encrypted" : "plaintext";
	test(`${mode} recreated descendants retain deletes across restart and ignore old notifications`, async (t) => {
		const make = managedDevices(t);
		const disk = new MemoryDisk();
		const codec = await codecFor(encrypted);
		let a = make(disk, "device-a", codec);
		const b = make(disk, "device-b", await codecFor(encrypted));
		const paths = ["Folder/note.md", "Folder/Moved/note.md"];
		for (const path of paths) {
			a.vault.put(path, bytes("old"));
		}
		a.vault.put("Incoming/note.md", bytes("moved"));
		await a.full();
		await b.full();
		b.vault.put("Offline.md", bytes("offline"));
		// Keep the suppression window open through crypto, restart and explicit drains.
		a.settings.debounceDelay = 60_000;
		a.start();
		const oldFiles = paths.map((path) => a.vault.entries.get(path)!);
		a.vault.remove("Folder");
		await a.drain();
		a.vault.put(paths[0]!, bytes("created"));
		a.vault.rename("Incoming", "Folder/Moved");
		await a.drain();
		for (const file of oldFiles) {
			a.vault.emit("delete", file);
		}
		await a.drain();
		await a.assertSettled({
			"Folder/note.md": "created",
			"Folder/Moved/note.md": "moved",
		});

		const before = (await a.canonical()).appliedMutationSeq["device-a"]!;
		for (const path of paths) {
			a.vault.remove(path);
		}
		const deletes = a.watcher.getDeferredEvents();
		assert.deepEqual(
			deletes.map(({ action, path }) => ({ action, path })),
			paths.map((path) => ({ action: "delete", path })),
		);
		await a.stop();
		const saved = await a.saved();
		a = make(disk, "device-a", codec, a.vault, saved);
		assert.deepEqual(a.watcher.getDeferredEvents(), deletes);
		await a.index.loadRemoteIndex();
		a.start();
		await a.drain();
		const canonical = await a.canonical();
		assert.equal(canonical.appliedMutationSeq["device-a"], before + 2);
		for (const path of paths) {
			assert.equal(canonical.files[path]?.deleted, true);
			assert.equal(
				disk.files.has(await a.client.getPhysicalPath(`vault/${path}`)),
				false,
			);
		}
		await a.assertSettled({});
		await b.full();
		await a.full();
		await b.assertSettled({ "Offline.md": "offline" });
		await a.assertSettled({ "Offline.md": "offline" });
	});
}

test("ordinary sync prunes only physically empty local folders after receiving deletions", async (t) => {
	const make = managedDevices(t);
	const disk = new MemoryDisk();
	const a = make(disk, "source", null);
	const b = make(disk, "receiver", null);
	const folders = ["hidden", "late", "empty", "refused"];
	for (const folder of folders) {
		a.vault.put(`${folder}/note.md`, bytes("synced"));
	}
	await a.full();
	await b.full();

	b.vault.files.set("hidden/.keep", bytes("original"));
	const rmdir = b.vault.adapter.rmdir;
	b.vault.adapter.rmdir = async (path, recursive) => {
		if (path === "refused" && !recursive) {
			throw Object.assign(new Error("Is a directory"), {
				code: "ERR_FS_EISDIR",
			});
		}
		if (path === "late") {
			b.vault.files.set("late/.keep", bytes("arrived during sync"));
		}
		await rmdir(path, recursive);
	};
	for (const folder of folders) {
		a.vault.remove(`${folder}/note.md`);
	}
	await a.full();
	await b.full();

	for (const folder of folders) {
		b.assertLocal(`${folder}/note.md`);
	}
	b.assertLocal("hidden/.keep", "original");
	b.assertLocal("late/.keep", "arrived during sync");
	assert.ok(b.vault.getAbstractFileByPath("hidden"));
	assert.ok(b.vault.getAbstractFileByPath("late"));
	assert.ok(b.vault.getAbstractFileByPath("refused"));
	assert.equal(b.vault.getAbstractFileByPath("empty"), null);
	await b.assertSettled({});
});

test("folder watcher ACK failure cannot publish a successful exchange", async (t) => {
	for (const action of ["delete", "rename"] as const) {
		let failAck = false;
		let failed = false;
		const a = managedDevices(t)(
			new MemoryDisk(),
			`folder-${action}`,
			null,
			undefined,
			undefined,
			{},
			(snapshot) => {
				if (failAck && snapshot.pendingWatcherEvents.length === 0) {
					failAck = false;
					failed = true;
					throw new Error("Synthetic folder ACK save failure");
				}
			},
		);
		a.vault.put("Folder/A.md", bytes("base"));
		await a.full();
		const lastSuccess = a.engine.getState().lastSyncTime;
		a.start();
		failAck = true;
		if (action === "delete") {
			a.vault.remove("Folder");
		} else {
			a.vault.rename("Folder", "Moved");
		}
		try {
			await a.drain();
		} catch (error) {
			assert.match(String(error), /Synthetic folder ACK save failure/);
		}
		failAck = false;
		assert.equal(failed, true, action);
		assert.equal(a.engine.getState().status, "error", action);
		assert.equal(a.engine.getState().lastOutcome, "error", action);
		assert.equal(a.engine.getState().lastSyncTime, lastSuccess, action);
		await a.full();
		await a.assertSettled(
			action === "delete" ? {} : { "Moved/A.md": "base" },
		);
		await a.stop();
	}
});

test("watcher folder deletion preserves concurrent children across restart", async (t) => {
	const make = managedDevices(t);
	for (const encrypted of [false, true]) {
		for (const mixed of [true, false]) {
			const disk = new MemoryDisk(),
				codec = await codecFor(encrypted),
				a = make(disk, "a", codec);
			let b = make(disk, "b", codec);
			a.settings.syncHiddenFiles = true;
			const live = "dir/live.md",
				remove = "dir/remove.md",
				hidden = "dir/.aux/x";
			a.vault.put(live, bytes("old"));
			a.vault.put(remove, bytes("remove"));
			await a.full();
			await b.full();
			b.settings.debounceDelay = 60000;
			b.start();
			b.vault.remove("dir");

			await b.saved();
			let beforeAck: SavedDevice | undefined;
			b = make(disk, "b", codec, b.vault, b.crash(), {}, (snapshot) => {
				if (
					snapshot.pendingWatcherEvents.some(
						(e) => e.action === "delete-folder" && e.mutationId,
					) &&
					!snapshot.pendingMutations.length &&
					!snapshot.pendingPhysicalActions.length
				) {
					beforeAck = structuredClone(snapshot);
				}
			});
			a.vault.put(live, bytes("new"));
			a.vault.put("dir/new.md", bytes("created"));
			if (mixed) {
				a.vault.put(hidden, bytes("keep"));
			}
			await a.full();
			await b.drain();
			const published = await b.canonical();
			assert.ok(beforeAck);
			b.crash();
			b = make(disk, "b", codec, b.vault, beforeAck);
			await b.full();
			assert.equal(
				(await b.canonical()).appliedMutationSeq.b,
				published.appliedMutationSeq.b,
			);
			await a.full();
			a.assertLocal(live, "new");
			b.assertLocal(live, "new");
			b.assertLocal("dir/new.md", "created");
			const index = await b.canonical();
			if (mixed) {
				a.assertLocal(hidden, "keep");
				assert.equal(index.folderTombstones.dir, undefined);
			}
			assert.equal(index.files[remove]?.deletedByFolder, "dir");
			assert.deepEqual(b.watcher.getDeferredEvents(), []);
			assert.equal(
				disk.files.has(
					await a.client.getPhysicalPath("vault/" + remove),
				),
				false,
			);
			assert.deepEqual(b.index.getPendingMutations(), []);
			await b.full();
			await a.full();
			assert.equal((await a.canonical()).revision, index.revision);
		}
	}
});

test("folder deletion respects excluded history and local baselines with and without restart", async (t) => {
	const make = managedDevices(t);
	for (const encrypted of [false, true]) {
		const codec = await codecFor(encrypted);
		for (const restart of [false, true]) {
			const disk = new MemoryDisk(),
				a = make(disk, "a", codec);
			let b = make(disk, "b", codec);
			a.settings.syncHiddenFiles = true;
			const history = "history/.old",
				local = "local/.prefs";
			a.vault.put(history, bytes("old"));
			for (const dir of ["history", "local"]) {
				a.vault.put(dir + "/note.md", bytes("base"));
			}
			await a.full();
			a.vault.remove(history);
			await a.full();
			await b.full();
			const exact = (await b.canonical()).files[history];
			assert.ok(exact?.deleted && !exact.deletedByFolder);
			b.index.updateLocalFile(local, {
				...b.index.getLocalIndex().files["local/note.md"]!,
				path: local,
			});
			await a.client.uploadFile("vault/" + local, bytes("excluded"));
			for (const dir of ["history", "local"]) {
				b.vault.remove(dir);
				const context = b.engine.getWatcherCausalContext();
				let seq: number | undefined;
				if (restart) {
					await assert.rejects(
						b.engine.deleteFolder(
							dir,
							context,
							async (prepared) => {
								seq = prepared.mutationSeq;
								await b.saved();
								throw new Error("stop after prepare");
							},
						),
						/stop after prepare/,
					);
					b = make(disk, "b", codec, b.vault, b.crash());
				} else {
					seq = (await b.engine.deleteFolder(dir, context))
						.mutationSeq;
				}
				await b.full();
				const index = await b.canonical();
				assert.ok(seq);
				assert.equal(index.folderTombstones[dir], undefined);
				assert.deepEqual(index.files[history], exact);
				assert.equal(index.files[local], undefined);
				assert.deepEqual(
					await a.client.downloadFile("vault/" + local),
					bytes("excluded"),
				);
				const note = dir + "/note.md";
				assert.equal(index.files[note]?.deletedByFolder, dir);
				assert.equal(index.files[note]?.mutationSeq, seq);
				assert.equal(
					await a.client.getLogicalResource("vault/" + note),
					null,
				);
				assert.deepEqual(b.index.getPendingMutations(), []);
			}
		}
	}
});

test("watcher folder cleanup yields a changed physical child to full reconciliation", async (t) => {
	const make = managedDevices(t);
	for (const encrypted of [false, true]) {
		const disk = new MemoryDisk(),
			codec = await codecFor(encrypted),
			a = make(disk, "a", codec),
			b = make(disk, "b", codec);
		const path = "dir/live.md";
		a.settings.syncHiddenFiles = true;
		a.vault.put(path, bytes("old"));
		a.vault.put("dir/remove.md", bytes("remove"));
		a.vault.put("dir/.aux/x", bytes("keep"));
		await a.full();
		await b.full();
		b.settings.debounceDelay = 60000;
		b.start();
		b.vault.remove("dir");
		await b.saved();
		await a.client.uploadFile("vault/" + path, bytes("external"));
		let requests = 0;
		const done = new Promise<void>((resolve, reject) => {
			b.watcher.setFullSyncRequestCallback(async () => {
				requests++;
				await b.full().then(() => resolve(), reject);
			});
		});
		await b.drain();
		assert.equal(b.engine.getState().lastOutcome, "deferred");
		assert.equal(b.lastSaved().pendingWatcherEvents.length, 1);
		await done;
		assert.equal(requests, 1);
		await a.full();
		for (const d of [a, b]) {
			d.assertLocal(path, "external");
			d.assertLocal("dir/remove.md");
		}
		a.assertLocal("dir/.aux/x", "keep");
		assert.deepEqual(b.watcher.getDeferredEvents(), []);
		assert.deepEqual(b.index.getPendingPhysicalActions(), []);
	}
});
