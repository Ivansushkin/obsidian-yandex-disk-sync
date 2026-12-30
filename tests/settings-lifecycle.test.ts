import assert from "node:assert/strict";
import { getActiveLanguage, setLanguagePreference } from "../src/i18n";
import type { UserSettingsPatch } from "../src/settings-workflow";
import type { PluginData } from "../src/plugin-persistence";
import test, { type TestContext } from "node:test";
import { persistenceHarness } from "./helpers/lifecycle-fixtures";
import { UploadRefused, MemoryDisk, bytes, device } from "./helpers/sync-flow";
import { deferred } from "./helpers/deferred";
import { afterTest } from "./helpers/test-context";
import { encryptionFlow, startupFlow } from "./helpers/encryption-flow";
import { transition } from "./helpers/encryption-scenarios";

import {
	prepareForceReplacement,
	confirmForceReplacementPlan,
} from "../src/sync/workflows/force-replacement";
import { UploadJournal } from "../src/sync/local/pending-uploads";
import { computeSha256 } from "../src/utils/hash-utils";
import { settingsHost } from "./helpers/settings-host";

test("host disposal prevents a late full from restarting automation", async (t) => {
	const cleanups: (() => void | Promise<void>)[] = [];
	const host = await settingsHost({
		after: (cleanup: () => void | Promise<void>) => cleanups.push(cleanup),
	} as unknown as TestContext);
	const { plugin, a, disk, scheduler, persistence } = host;
	const entered = deferred();
	const release = deferred();
	const full = a.engine.fullSync.bind(a.engine);
	let requests = 0;
	disk.afterRequest = async () => {
		requests++;
	};
	plugin["regularSyncStarted"] = false;
	plugin["automationReady"] = false;
	a.engine.fullSync = async (...args) => {
		const result = await full(...args);
		entered.resolve();
		await release.promise;
		return result;
	};
	const pending = plugin.runFullSync({ trigger: "manual" }, false);
	afterTest(t, async () => {
		release.resolve();
		try {
			await pending;
		} finally {
			scheduler.stop();
			await a.stop();
		}
	});
	await entered.promise;
	const requestsBeforeDisposal = requests;
	let restarts = 0;
	const startWatcher = a.watcher.start.bind(a.watcher);
	const startScheduler = scheduler.start.bind(scheduler);
	a.watcher.start = () => {
		restarts++;
		startWatcher();
	};
	scheduler.start = () => {
		restarts++;
		startScheduler();
	};
	const closing = cleanups[0]!();
	assert.equal(plugin["unloaded"], true);
	assert.equal(a.watcher["isEnabled"], false);
	assert.equal(scheduler["isRunning"], false);
	release.resolve();
	await Promise.all([closing, pending]);
	await persistence.idle();
	assert.equal(a.watcher["isEnabled"], false);
	assert.equal(scheduler["isRunning"], false);
	assert.equal(plugin.isFullSyncInProgress(), false);
	assert.equal(a.engine.hasPendingWork(), false);
	assert.equal(requests, requestsBeforeDisposal);
	assert.equal(restarts, 0);
	assert.equal(host.dispose(), closing);
});

test("toggle command restarts watcher and scheduler after a paused full sync", async (t) => {
	const { plugin, a, scheduler } = await settingsHost(t);
	let toggle: (() => Promise<void>) | undefined;
	Object.assign(plugin, {
		addCommand: (command: {
			id: string;
			callback?: () => Promise<void>;
		}) => {
			if (command.id === "toggle-sync") {
				toggle = command.callback;
			}
			return command;
		},
	});
	plugin["registerCommands"]();
	assert.ok(toggle);
	assert.equal(a.watcher["isEnabled"], true);
	assert.equal(scheduler["isRunning"], true);

	await toggle();
	assert.equal(a.engine.isSyncPaused(), true);
	assert.equal(a.watcher["isEnabled"], false);
	assert.equal(scheduler["isRunning"], false);

	await toggle();
	assert.equal(a.engine.isSyncPaused(), false);
	assert.equal(a.watcher["isEnabled"], true);
	assert.equal(scheduler["isRunning"], true);
});

test("intentional pause during full remains paused until resume", async (t) => {
	const { plugin, a, disk, scheduler } = await settingsHost(t);
	const entered = deferred();
	const release = deferred();
	let held = false;
	disk.beforeRequest = async () => {
		if (!held) {
			held = true;
			entered.resolve();
			await release.promise;
		}
	};
	const full = plugin.runFullSync();
	await entered.promise;
	try {
		assert.equal(plugin.isFullSyncInProgress(), true);
		assert.equal(plugin["getSyncIndicatorContext"]().pauseEnabled, true);
		await plugin["toggleSync"]();
		assert.equal(a.engine.isSyncPaused(), true);
		assert.equal(a.watcher["isEnabled"], false);
		assert.equal(scheduler["isRunning"], false);
	} finally {
		release.resolve();
	}
	await full;
	assert.equal(a.engine.isSyncPaused(), true);
	assert.equal(plugin["getSyncIndicatorContext"]().paused, true);
	assert.equal(plugin["getSyncIndicatorContext"]().pauseEnabled, false);
	disk.beforeRequest = undefined;
	await plugin["toggleSync"]();
	assert.equal(a.engine.isSyncPaused(), false);
	assert.equal(plugin["getSyncIndicatorContext"]().pauseEnabled, false);
	assert.equal(a.watcher["isEnabled"], true);
	assert.equal(scheduler["isRunning"], true);
});

test("failed resume keeps synchronization paused for a later retry", async (t) => {
	const { plugin, a, scheduler } = await settingsHost(t);
	plugin["syncEngine"].pause();
	plugin["stopRegularSync"]();
	Object.assign(plugin, {
		runFullSync: async () => ({ success: false }),
	});
	assert.equal(await plugin["resumeSyncIfReady"](), false);
	assert.equal(a.engine.isSyncPaused(), true);
	assert.equal(a.watcher["isEnabled"], false);
	assert.equal(scheduler["isRunning"], false);
});

test("pause command does not interrupt an active Force replacement", async (t) => {
	const { plugin, a, scheduler } = await settingsHost(t);
	Object.assign(plugin, {
		forceSyncController: { isBusy: () => true, dispose: () => {} },
	});
	await plugin["toggleSync"]();
	assert.equal(a.engine.isSyncPaused(), false);
	assert.equal(a.watcher["isEnabled"], true);
	assert.equal(scheduler["isRunning"], true);
});

test(
	"host activity opens a rotated password after full settlement and revokes an open prompt on save failure",
	{ timeout: 10_000 },
	async (t) => {
		const { plugin, a, disk, flow, persistence, scheduler } =
			await settingsHost(t, true);
		const source = device(disk, "rotating-source", null);
		afterTest(t, () => source.stop());
		const remote = encryptionFlow(source);
		await remote.workflow.connectForSync("synthetic-password");
		await source.full();
		flow.context.getSettings = () => plugin.settings;
		flow.context.persist = () => plugin.saveSettings();
		flow.context.ui.setBlock = (reason, notice) =>
			plugin["setEncryptionBlock"](reason, notice);
		const install = flow.context.setService.bind(flow.context);
		flow.context.setService = (service) => {
			install(service);
			plugin["encryptionService"] = service;
		};
		startupFlow(a, flow);
		afterTest(t, plugin["bindAutomaticPasswordRequests"]());
		let shown = 0;
		let fulls = 0;
		const full = a.engine.fullSync.bind(a.engine);
		a.engine.fullSync = (...args) => {
			fulls++;
			return full(...args);
		};
		let answer = deferred<string>();
		let entered = deferred();
		flow.context.ui.requestPassword = () => {
			assert.equal(a.engine.hasPendingWork(), false);
			assert.equal(plugin.isFullSyncInProgress(), false);
			assert.equal(plugin.isEncryptionPasswordChangeInProgress(), true);
			shown++;
			entered.resolve();
			return answer.promise;
		};
		const oldWindow = globalThis.window;
		Object.assign(globalThis, { window: globalThis });
		try {
			await transition(source, remote, "rotate", "new-password");
			assert.equal(
				(await plugin.runFullSync({ trigger: "automatic" }, false))
					?.success,
				false,
			);
			await entered.promise;
			assert.equal(shown, 1);
			assert.equal(fulls, 1);
			answer.resolve("new-password");
			await Promise.all([
				flow.workflow.admission.flushAutomaticPasswordRequest(),
				flow.workflow.admission.flushAutomaticPasswordRequest(),
			]);
			assert.equal(shown, 1);
			assert.equal(fulls, 2);
			assert.equal(plugin.isEncryptionPasswordChangeInProgress(), false);
			assert.equal(plugin.settings.encryptionPassword, "new-password");
			assert.equal(scheduler["isRunning"], true);
			await a.assertSettled({ "note.md": "unchanged" });

			answer = deferred<string>();
			entered = deferred();
			await transition(source, remote, "rotate", "next-password");
			await plugin.runFullSync({ trigger: "automatic" }, false);
			await entered.promise;
			assert.equal(shown, 2);
			plugin.saveData = async () => {
				throw new Error("synthetic save failure");
			};
			await assert.rejects(
				plugin.saveSettings(),
				/synthetic save failure/,
			);
			assert.equal(persistence.failed, true);
			answer.resolve("next-password");
			await flow.workflow.admission.flushAutomaticPasswordRequest();
			assert.equal(plugin.settings.encryptionPassword, "new-password");
			assert.equal(fulls, 3);
			assert.equal(scheduler["isRunning"], false);
		} finally {
			answer.resolve("next-password");
			await flow.workflow.admission.flushAutomaticPasswordRequest();
			Object.assign(globalThis, { window: oldWindow });
		}
	},
);

test("connection settings wait across restart for manual plaintext or encrypted full sync", async (t) => {
	for (const outcome of [
		"plaintext",
		"connect",
		"path",
		"cancel",
		"wrong",
		"save-failure",
		"paused",
	] as const) {
		const disk = new MemoryDisk();
		const source = device(disk, "source", null);
		afterTest(t, () => source.stop());
		source.vault.put("remote.md", bytes("remote content"));
		await source.full();
		if (outcome !== "plaintext") {
			await transition(
				source,
				encryptionFlow(source),
				"enable",
				"password",
			);
		}
		const { plugin, a, flow, update, scheduler, dispose } =
			await settingsHost(t, false, disk);
		flow.context.getSettings = () => plugin.settings;
		flow.context.persist = () => plugin.saveSettings();
		flow.context.ui.setBlock = (reason, notice) =>
			plugin["setEncryptionBlock"](reason, notice);
		const install = flow.context.setService.bind(flow.context);
		flow.context.setService = (service) => {
			install(service);
			plugin["encryptionService"] = service;
		};
		a.vault.put("offline.md", bytes("offline addition"));
		const local = a.index.captureLocalCausalState();
		const remote = structuredClone(disk.files);
		let prompts = 0;
		flow.context.ui.requestPassword = async () => {
			prompts++;
			assert.equal(plugin.isConfigurationBusy(), true);
			await assert.rejects(update({ yandexTokenSecret: "second-token" }));
			return outcome === "cancel" || (outcome === "wrong" && prompts > 1)
				? null
				: outcome === "wrong"
					? "wrong"
					: "password";
		};
		if (outcome === "paused") {
			a.engine.pause();
		}
		if (outcome === "save-failure") {
			plugin.saveData = async () => {
				throw new Error("synthetic save failure");
			};
			await assert.rejects(
				update({ yandexTokenSecret: "new-token" }),
				/save failure/,
			);
			assert.equal(plugin.settings.yandexTokenSecret, "");
		} else if (outcome === "path") {
			plugin.settings.remotePath = "previous-vault";
			plugin.settings.yandexTokenSecret = "new-token";
			await plugin.saveSettings();
			await update({ remotePath: "vault" });
		} else {
			await update({ yandexTokenSecret: "new-token" });
		}
		assert.equal(prompts, 0, outcome);
		assert.equal(plugin.isConfigurationBusy(), false);
		assert.equal(scheduler["isRunning"], false, outcome);
		assert.equal(a.watcher["isEnabled"], false, outcome);
		assert.deepEqual(disk.files, remote);
		assert.deepEqual(a.index.captureLocalCausalState(), local);
		if (outcome === "save-failure") {
			continue;
		}
		assert.equal(plugin.settings.manualSyncRequired, true);
		await update({ excludePatterns: ["ignored/**"] });
		await plugin.confirmManualAuthorization();
		assert.equal(prompts, 0);
		const saved = structuredClone(plugin["persistence"].current);
		plugin.loadData = async () => saved;
		await plugin.loadSettings();
		assert.equal(plugin.settings.manualSyncRequired, true);
		assert.equal(plugin.settings.manualAuthorizationConfirmed, true);
		let automaticReads = 0;
		disk.beforeRequest = async () => {
			automaticReads++;
			throw new Error("Remote access before manual synchronization");
		};
		await plugin["onLayoutReady"]();
		await plugin["startSync"](true);
		assert.equal(
			await plugin.runFullSync({ trigger: "automatic" }, false),
			null,
		);
		plugin["startAutomationIfReady"](true);
		assert.equal(scheduler["isRunning"], false);
		assert.equal(a.watcher["isEnabled"], false);
		assert.equal(prompts, 0);
		assert.equal(automaticReads, 0);
		assert.deepEqual(disk.files, remote);
		disk.beforeRequest = undefined;
		const oldWindow = globalThis.window;
		Object.assign(globalThis, { window: globalThis });
		try {
			if (outcome === "paused") {
				assert.equal(a.engine.isSyncPaused(), true);
				assert.equal(await plugin["resumeSyncIfReady"](), true);
			}
			const result = await plugin.runFullSync(undefined, false);
			assert.equal(
				result?.success === true,
				outcome !== "cancel" && outcome !== "wrong",
			);
		} finally {
			Object.assign(globalThis, { window: oldWindow });
		}
		assert.equal(
			prompts,
			outcome === "plaintext" ? 0 : outcome === "wrong" ? 2 : 1,
		);
		const connected =
			outcome === "connect" ||
			outcome === "path" ||
			outcome === "plaintext" ||
			outcome === "paused";
		assert.equal(plugin.settings.manualSyncRequired, false);
		assert.equal(
			plugin["persistence"].current?.settings.manualSyncRequired,
			false,
		);
		assert.equal(scheduler["isRunning"], connected, outcome);
		assert.equal(a.watcher["isEnabled"], connected, outcome);
		if (connected) {
			assert.equal(
				plugin.settings.enableEncryption,
				outcome !== "plaintext",
			);
			assert.equal(plugin["encryptionBlockReason"], null);
			await a.assertSettled({
				"remote.md": "remote content",
				"offline.md": "offline addition",
			});
			if (outcome === "plaintext" || outcome === "connect") {
				const snapshot = await a.saved();
				// Only the restarted device should observe the next edit to this Vault.
				await dispose();
				const restarted = device(
					disk,
					"settings-device",
					null,
					a.vault,
					snapshot,
				);
				afterTest(t, () => restarted.stop());
				Object.assign(restarted.settings, plugin.settings);
				await encryptionFlow(restarted).workflow.initEncryption();
				restarted.vault.put(
					"offline.md",
					bytes("offline after restart"),
				);
				await restarted.full();
				await restarted.assertSettled({
					"remote.md": "remote content",
					"offline.md": "offline after restart",
				});
			}
		} else {
			assert.equal(flow.context.getService(), null);
			assert.equal(Boolean(plugin.settings.encryptionPassword), false);
			assert.deepEqual(disk.files, remote);
			assert.deepEqual(a.index.captureLocalCausalState(), local);
			assert.equal(
				a.vault.getAbstractFileByPath("remote.md") !== null,
				false,
			);
			if (outcome === "cancel" || outcome === "wrong") {
				await update({ maxConcurrency: 7 });
				await update({ excludePatterns: ["ignored/**"] });
				await update({ yandexTokenSecret: "new-token" });
				assert.equal(prompts, outcome === "wrong" ? 2 : 1);
				assert.deepEqual(disk.files, remote);
				flow.context.ui.requestPassword = async () => {
					prompts++;
					return "password";
				};
				const oldWindow = globalThis.window;
				Object.assign(globalThis, { window: globalThis });
				try {
					assert.equal((await plugin.runFullSync())?.success, true);
				} finally {
					Object.assign(globalThis, { window: oldWindow });
				}
				assert.equal(prompts, outcome === "wrong" ? 3 : 2);
				await a.assertSettled({
					"remote.md": "remote content",
					"offline.md": "offline addition",
				});
			}
		}
	}
});

test("runtime settings preserve admitted storage and durable state without remote reclassification", async (t) => {
	for (const encrypted of [false, true]) {
		const { plugin, a, disk, scheduler, update } = await settingsHost(
			t,
			encrypted,
		);
		const remote = structuredClone(disk.files);
		const local = a.index.captureLocalCausalState();
		const timer = scheduler["intervalId"];
		disk.beforeRequest = async () => {
			throw new Error("Unexpected remote check for runtime settings");
		};
		for (const patch of [
			{ maxConcurrency: 7 },
			{ debounceDelay: 4000 },
			{ clientId: "new-client" },
		]) {
			await update(patch);
			assert.equal(plugin["remoteStateValidated"], true);
			assert.equal(plugin["authenticationBlockReason"], null);
			assert.equal(a.watcher["isEnabled"], true);
			assert.equal(scheduler["intervalId"], timer);
			assert.equal(a.engine.getState().status, "idle");
		}

		assert.equal(plugin.settings.maxConcurrency, 7);
		assert.deepEqual(disk.files, remote);
		assert.deepEqual(a.index.captureLocalCausalState(), local);
		disk.beforeRequest = undefined;
		const entered = deferred();
		const release = deferred();
		disk.beforeRequest = async () => {
			entered.resolve();
			await release.promise;
		};
		const syncing = a.full();
		await entered.promise;
		try {
			assert.equal(plugin.isConfigurationBusy(), true);
			await update({ enableDebugLogging: true });
			assert.equal(scheduler["intervalId"], timer);
		} finally {
			disk.beforeRequest = undefined;
			release.resolve();
		}
		await syncing;
		assert.equal(plugin.settings.enableDebugLogging, true);
		plugin["setHistoricalBlock"]("synthetic existing block");
		await update({ maxConcurrency: 8 });
		assert.equal(
			plugin["historicalBlockReason"],
			"synthetic existing block",
		);
		assert.equal(a.watcher["isEnabled"], false);
		assert.equal(scheduler["isRunning"], false);
	}
});

test("language preference is durable without activating a pending connection or publishing a failed save", async (t) => {
	const { plugin, persistence, a, disk, update } = await settingsHost(t);
	plugin.settings.manualSyncRequired = true;
	const remote = structuredClone(disk.files);
	const local = a.index.captureLocalCausalState();
	disk.beforeRequest = async () => {
		throw new Error("Language change must not access Disk");
	};
	afterTest(t, () => {
		setLanguagePreference("system");
	});
	await assert.rejects(
		update({ language: "unsupported" } as unknown as UserSettingsPatch),
		/Invalid language/,
	);
	await update({ language: "kk" });
	assert.equal(getActiveLanguage(), "kk");
	assert.equal(plugin.settings.language, "kk");
	assert.equal(plugin.settings.manualSyncRequired, true);
	assert.deepEqual(disk.files, remote);
	assert.deepEqual(a.index.captureLocalCausalState(), local);
	const restored = persistenceHarness(persistence.current);
	await restored.plugin.loadSettings();
	assert.equal(restored.plugin.settings.language, "kk");
	assert.equal(restored.plugin.settings.manualSyncRequired, true);
	const previous = plugin.settings;
	plugin.saveData = async () => {
		throw new Error("synthetic language save failure");
	};
	await assert.rejects(update({ language: "be" }), /language save failure/);
	assert.equal(plugin.settings, previous);
	assert.equal(getActiveLanguage(), "kk");
	assert.equal(persistence.current!.settings.language, "kk");
});

test("saving filters before manual sync leaves remote work to the manual run", async (t) => {
	const { plugin, a, disk, update, persistence } = await settingsHost(t);
	a.vault.put("new.md", bytes("included"), false);
	a.vault.put("private.md", bytes("excluded"), false);
	const remote = structuredClone(disk.files);
	await update(
		{ syncPatterns: ["*.md"], excludePatterns: ["private.md"] },
		"before-manual-sync",
	);
	assert.deepEqual(persistence.current?.settings.excludePatterns, [
		"private.md",
	]);
	assert.deepEqual(disk.files, remote);
	assert.equal((await plugin.runFullSync())?.success, true);
	assert.deepEqual(disk.files.get("vault/new.md"), bytes("included"));
	assert.equal(disk.files.has("vault/private.md"), false);
});

test("hidden rules wait for a local decision and remain inactive across a declined migration", async (t) => {
	const { persistence } = await settingsHost(t);
	const saved = structuredClone(persistence.current!);
	const { hiddenPatternMode, ...previous } = saved.settings;
	assert.equal(hiddenPatternMode, "explicit");
	const profile = {
		...saved,
		settings: {
			...previous,
			syncPatterns: ["**", ".prefs"],
			syncHiddenFiles: false,
		},
	};
	const { plugin, persistence: migrated } = persistenceHarness(profile);
	await plugin.loadSettings();
	assert.equal(migrated.current!.settings.hiddenPatternMode, "pending");
	await plugin.applySettingsPatch({ hiddenPatternMode: "legacy" });
	const restored = persistenceHarness(migrated.current);
	await restored.plugin.loadSettings();
	assert.equal(restored.plugin.settings.hiddenPatternMode, "legacy");
	restored.plugin.saveData = async () => {
		throw new Error("synthetic write failure");
	};
	await assert.rejects(
		restored.plugin.applySettingsPatch({ hiddenPatternMode: "explicit" }),
		/synthetic write failure/,
	);
	assert.equal(restored.plugin.settings.hiddenPatternMode, "legacy");
});

test("switching hidden sync publishes both filters before a single automatic pass", async (t) => {
	const { plugin, a, disk, update, persistence } = await settingsHost(t);
	const full = a.engine.fullSync.bind(a.engine);
	const observed: boolean[] = [];
	a.engine.fullSync = async (...args) => {
		const settings = persistence.current!.settings;
		assert.deepEqual(settings.syncPatterns, plugin.settings.syncPatterns);
		assert.deepEqual(
			settings.excludePatterns,
			plugin.settings.excludePatterns,
		);
		assert.equal(settings.syncHiddenFiles, plugin.settings.syncHiddenFiles);
		observed.push(settings.syncHiddenFiles);
		return full(...args);
	};
	a.vault.put(".profile/keep", bytes("first"), false);
	a.vault.put(".profile/cache/file", bytes("private"), false);
	a.vault.put(".other/file", bytes("initial"), false);
	await update({
		syncPatterns: ["**", ".profile"],
		excludePatterns: [".profile/cache/**"],
		syncHiddenFiles: true,
	});
	assert.deepEqual(disk.files.get("vault/.other/file"), bytes("initial"));
	assert.equal(disk.files.has("vault/.profile/cache/file"), false);
	a.vault.put(".other/file", bytes("local only"), false);
	a.vault.put(".profile/keep", bytes("second"), false);
	a.vault.put(".profile/skip", bytes("private"), false);
	await update({
		syncPatterns: ["**", ".profile"],
		excludePatterns: [".profile/cache", ".profile/skip"],
		syncHiddenFiles: false,
	});
	assert.deepEqual(observed, [true, false]);
	assert.deepEqual(disk.files.get("vault/.other/file"), bytes("initial"));
	assert.deepEqual(disk.files.get("vault/.profile/keep"), bytes("second"));
	assert.equal(disk.files.has("vault/.profile/skip"), false);
});

test("clearing includes cannot drop a hidden grant with a queued upload", async (t) => {
	const { plugin, a, update } = await settingsHost(t);
	await update({ syncPatterns: ["**", ".profile"], debounceDelay: 60000 });
	a.vault.put(".profile/file.md", bytes("unsent"), false);
	a.watcher["scheduleSync"](".profile/file.md", "upload");
	await a.watcher.waitForPendingPersistence();
	assert.ok(a.watcher.getDeferredEvents().length);
	await assert.rejects(update({ syncPatterns: [] }));
	assert.deepEqual(plugin.settings.syncPatterns, ["**", ".profile"]);
});

test("hidden opt-in can recover queued work but narrowing the selection waits", async (t) => {
	const { plugin, a, update } = await settingsHost(t);
	await update({ debounceDelay: 10000 });
	a.vault.put("note.md", bytes("edit"));
	a.watcher["scheduleSync"]("note.md", "upload");
	await a.watcher.waitForPendingPersistence();
	assert.ok(a.watcher.getDeferredEvents().length);
	await update({ syncHiddenFiles: true, hiddenSyncPromptPending: false });
	assert.equal(plugin.settings.syncHiddenFiles, true);
	a.watcher["scheduleSync"]("note.md", "upload");
	await a.watcher.waitForPendingPersistence();
	await assert.rejects(update({ syncHiddenFiles: false }));
	assert.equal(plugin.settings.syncHiddenFiles, true);
});
test("realtime settings retain queued events across disable and restart without stopping the scheduler", async (t) => {
	const { a, scheduler, disk, update } = await settingsHost(t);
	await update({ debounceDelay: 10000 });
	a.vault.put("note.md", bytes("offline edit"));
	a.watcher["scheduleSync"]("note.md", "upload");
	await a.watcher.waitForPendingPersistence();
	const events = a.watcher.getDeferredEvents();
	const timer = scheduler["intervalId"];
	await update({ enableRealtimeSync: false });
	assert.equal(a.watcher["isEnabled"], false);
	assert.equal(scheduler["intervalId"], timer);
	assert.deepEqual(a.watcher.getDeferredEvents(), events);
	const saved = await a.saved();
	const restarted = device(disk, "settings-device", null, a.vault, saved);
	afterTest(t, () => restarted.stop());
	restarted.start();
	await new Promise((resolve) => setTimeout(resolve, 150));
	await restarted.watcher.waitForPendingPersistence();
	assert.deepEqual(disk.files.get("vault/note.md"), bytes("offline edit"));
	await restarted.full();
	await restarted.assertSettled({ "note.md": "offline edit" });
});

test("scheduler reconfiguration disables zero intervals and ignores retired timer callbacks", async (t) => {
	const { scheduler, a, update } = await settingsHost(t);
	const originalSet = globalThis.setInterval;
	const originalClear = globalThis.clearInterval;
	const callbacks: (() => void)[] = [];
	const active = new Set<number>();
	afterTest(t, () => {
		scheduler.stop();
		Object.assign(globalThis, {
			setInterval: originalSet,
			clearInterval: originalClear,
		});
	});
	scheduler.stop();
	Object.assign(globalThis, {
		setInterval: (callback: () => void) => {
			callbacks.push(callback);
			active.add(callbacks.length);
			return callbacks.length;
		},
		clearInterval: (id: number) => {
			active.delete(id);
		},
	});
	scheduler.start();
	await update({ syncInterval: 0 });
	assert.equal(active.size, 0);
	callbacks[0]!();
	assert.equal(a.engine.hasPendingWork(), false);
	await update({ syncInterval: 2 });
	assert.equal(active.size, 1);
	const current = scheduler["intervalId"];
	await update({ syncInterval: 2 });
	assert.equal(scheduler["intervalId"], current);
	callbacks[0]!();
	assert.equal(a.engine.hasPendingWork(), false);
	assert.equal(a.watcher["isEnabled"], true);
});

test("local save failures retain their cause until explicit persistence repair and reconciliation", async (t) => {
	const { plugin, a, persistence, scheduler, update } = await settingsHost(t);
	const previous = plugin.settings;
	const save = plugin.saveData.bind(plugin);
	plugin.saveData = async () => {
		throw new Error("synthetic disk unavailable");
	};
	await assert.rejects(
		update({ enableDebugLogging: true }),
		/disk unavailable/,
	);
	assert.equal(plugin.settings, previous);
	assert.equal(persistence.failed, true);
	assert.equal(a.engine.getState().failure?.code, "local-persistence");
	assert.equal(a.engine.getState().failure?.category, "local");
	assert.match(a.engine.getState().failure!.message, /disk unavailable/);
	assert.equal(plugin["authenticationBlockReason"], null);
	assert.equal(await plugin["refreshRemoteStartupState"](false), "blocked");
	assert.equal(a.engine.getState().failure?.code, "local-persistence");
	plugin.saveData = save;
	Object.assign(plugin, { storageBinding: { ensure: async () => true } });
	await update({ enableDebugLogging: false });
	assert.equal(persistence.failed, false);
	assert.equal(a.engine.getState().failure, undefined);
	assert.equal(a.watcher["isEnabled"], true);
	assert.equal(scheduler["isRunning"], true);
	await a.assertSettled({ "note.md": "unchanged" });
	a.watcher.setPersistCallback(() => plugin.saveSettings());
	plugin.saveData = async () => {
		throw new Error("synthetic watcher save failure");
	};
	a.watcher["scheduleSync"]("note.md", "upload");
	await assert.rejects(
		a.watcher.waitForPendingPersistence(),
		/watcher save failure/,
	);
	const pending = a.watcher.getDeferredEvents();
	plugin.saveData = save;
	await update({ maxConcurrency: plugin.settings.maxConcurrency });
	assert.equal(persistence.failed, false);
	assert.equal(plugin["authenticationBlockReason"], null);
	assert.equal(a.engine.getState().failure, undefined);
	assert.ok(pending.length > 0);
	await a.assertSettled({ "note.md": "unchanged" });
});

test("settings drain errors preserve the rejected draft and allow a normal full retry", async (t) => {
	const { plugin, a, disk, update } = await settingsHost(t);
	const previous = plugin.settings;
	const remote = structuredClone(disk.files);
	const wait = a.watcher.waitForPendingPersistence.bind(a.watcher);
	const failure = new Error("synthetic watcher drain failure");
	a.watcher.waitForPendingPersistence = async () => {
		throw failure;
	};
	await assert.rejects(
		update({ yandexTokenSecret: "synthetic-replacement" }),
		(error) => error === failure,
	);
	assert.equal(plugin.settings, previous);
	assert.equal(plugin["authenticationBlockReason"], null);
	assert.equal(plugin["operationIssue"]?.code, "settings-update");
	assert.match(
		plugin["getSyncIndicatorContext"]().operationError ?? "",
		/synthetic watcher drain failure/,
	);
	assert.deepEqual(disk.files, remote);
	a.watcher.waitForPendingPersistence = wait;
	assert.equal((await plugin.runFullSync(undefined, false))?.success, true);
	assert.equal(plugin["operationIssue"], undefined);
	const failures: string[] = [];
	const unsubscribe = a.engine.onStateChange((state) => {
		if (state.status === "error") {
			failures.push(state.errorMessage ?? "");
		}
	});
	afterTest(t, unsubscribe);
	plugin["setAuthenticationBlock"]("synthetic missing token");
	assert.equal(a.engine.getState().status, "error");
	assert.equal(a.engine.getState().errorMessage, "synthetic missing token");
	const entered = deferred();
	const release = deferred();
	afterTest(t, release.resolve);
	disk.beforeRequest = async () => {
		entered.resolve();
		await release.promise;
	};
	await update({ yandexTokenSecret: "synthetic-replacement" });
	assert.equal(plugin.getConnectionActivity(), undefined);
	const reconnecting = plugin.runFullSync(undefined, false);
	await entered.promise;
	try {
		assert.ok(plugin.getConnectionActivity());
		assert.equal(plugin.getConnectionActivity()?.errorMessage, undefined);
		assert.equal(plugin.isFullSyncInProgress(), true);
		assert.equal(plugin["authenticationBlockReason"], null);
		assert.equal(plugin["operationIssue"], undefined);
		assert.equal(a.watcher["isEnabled"], false);
		await assert.rejects(
			update({ remotePath: "another-vault" }),
			/pending/,
		);
	} finally {
		disk.beforeRequest = undefined;
		release.resolve();
		await reconnecting;
	}
	assert.equal(plugin.getConnectionActivity(), undefined);
	assert.deepEqual(
		failures.filter((message) => message !== "synthetic missing token"),
		[],
	);
	assert.equal(plugin["remoteStateValidated"], true);
	assert.equal(plugin["operationIssue"], undefined);
	assert.equal(a.watcher["isEnabled"], true);
});

test("unload rejects a late settings publication without recreating notices or automation", async (t) => {
	const { promise: gate, resolve: release } = deferred();
	const { promise: waiting, resolve: entered } = deferred();
	afterTest(t, release);
	const { plugin, a, persistence, scheduler, update } = await settingsHost(t);
	const previous = plugin.settings;
	plugin.saveData = async () => {
		entered();
		await gate;
	};
	const rejected = assert.rejects(update({ maxConcurrency: 7 }), /unloaded/);
	await waiting;
	plugin.onunload();
	release();
	await rejected;
	await persistence.idle();
	assert.equal(plugin.settings, previous);
	assert.equal(plugin["operationIssue"], undefined);
	assert.equal(a.watcher["isEnabled"], false);
	assert.equal(scheduler["isRunning"], false);
});

test("a settings save queued before an internal failure still completes persistence recovery", async (t) => {
	const { promise: gate, resolve: release } = deferred();
	const { promise: waiting, resolve: entered } = deferred();
	afterTest(t, release);
	const { plugin, a, persistence, scheduler, update } = await settingsHost(t);
	const save = plugin.saveData.bind(plugin);
	let attempts = 0;
	plugin.saveData = async (value) => {
		attempts++;
		if (attempts === 1) {
			entered();
			await gate;
			throw new Error("synthetic queued internal save failure");
		}
		await save(value);
	};
	const internal = assert.rejects(
		plugin.saveSettings(),
		/queued internal save failure/,
	);
	await waiting;
	const accepted = update({ enableDebugLogging: true });
	release();
	await internal;
	await accepted;
	assert.equal(persistence.failed, false);
	assert.equal(a.engine["externalBlocks"].has("persistence"), false);
	assert.equal(a.watcher["isEnabled"], true);
	assert.equal(scheduler["isRunning"], true);
	const saved = attempts;
	await update({ maxConcurrency: plugin.settings.maxConcurrency });
	assert.equal(attempts, saved);
	await a.assertSettled({ "note.md": "unchanged" });
});

test("manual connection activation remains pending after failed save or pause", async (t) => {
	for (const failure of ["save", "pause"] as const) {
		const { plugin, a, persistence, scheduler, update } =
			await settingsHost(t);
		await update({ yandexTokenSecret: "replacement" });
		const save = plugin.saveData.bind(plugin);
		plugin.saveData = async (data: PluginData) => {
			if (!data.settings.manualSyncRequired) {
				if (failure === "save") {
					throw new Error("synthetic activation save failure");
				}
				a.engine.pause();
			}
			await save(data);
		};
		assert.equal(await plugin.runFullSync(undefined, false), null);
		assert.equal(plugin.settings.manualSyncRequired, true);
		assert.equal(persistence.current?.settings.manualSyncRequired, true);
		assert.equal(persistence.failed, failure === "save");
		assert.equal(a.watcher["isEnabled"], false);
		assert.equal(scheduler["isRunning"], false);
		const saved = structuredClone(persistence.current);
		assert.equal(saved?.settings.manualSyncRequired, true);
		plugin.saveData = save;
		await update({ yandexTokenSecret: "replacement" });
		assert.equal(plugin.settings.manualSyncRequired, true);
		assert.equal(scheduler["isRunning"], false);
		a.engine.resume();
		assert.equal(
			(await plugin.runFullSync(undefined, false))?.success,
			true,
		);
		assert.equal(plugin.settings.manualSyncRequired, false);
		assert.equal(persistence.current?.settings.manualSyncRequired, false);
		await a.assertSettled({ "note.md": "unchanged" });
	}
});

test("connection changes revoke queued manual epoch retries across token ABA", async (t) => {
	const { plugin, disk, scheduler, update } = await settingsHost(t);
	const originalSetTimeout = window.setTimeout;
	let retry = () => {};
	try {
		Object.assign(window, {
			setTimeout: (callback: () => void) => {
				retry = callback;
				return -1;
			},
		});
		plugin["queueEpochRecoveryFull"]({ trigger: "manual" });
	} finally {
		Object.assign(window, { setTimeout: originalSetTimeout });
	}
	await update({ yandexTokenSecret: "replacement" });
	await update({ yandexTokenSecret: "synthetic" });
	let reads = 0;
	disk.beforeRequest = async () => {
		reads++;
	};
	retry();
	await plugin["activeFullPromise"];
	assert.equal(reads, 0);
	assert.equal(plugin.settings.manualSyncRequired, true);
	assert.equal(scheduler["isRunning"], false);
});

test("an interrupted replacement keeps its destination and compatible selection", async (t) => {
	const { plugin, a, update, persistence } = await settingsHost(t);
	const state = a.index.getLocalIndex();
	const scope = a.index.getEncryptionReplacementScope();
	plugin.app.vault.configDir = scope.configDir;
	state.replacementReceive = {
		epoch: state.observedEpoch!,
		operationId: "replacement",
		scope,
		initial: {},
		applied: {},
		watcherBoundary: {},
	};
	await persistence.persist();
	const previous = structuredClone(persistence.current);
	await assert.rejects(update({ remotePath: "elsewhere" }));
	await assert.rejects(update({ syncPatterns: ["notes/**"] }));
	await assert.rejects(update({ syncHiddenFiles: true }));
	await assert.rejects(
		persistence.persist({ excludePatterns: ["notes/**"] }),
	);
	assert.deepEqual(persistence.current, previous);
	await update({ showSyncIndicator: false });
	assert.deepEqual(
		persistence.current?.localState?.replacementReceive,
		state.replacementReceive,
	);
});

test("startup routes a lost conflict copy PUT to full but preserves an accepted PUT", async (t) => {
	const { plugin, a, persistence, disk } = await settingsHost(t);
	const journal = new UploadJournal(a.client, a.index, () =>
		persistence.persist(),
	);
	a.client.setUploadJournal(journal);
	const content = bytes("a");
	const sha = await computeSha256(content);
	for (const accepted of [false, true]) {
		const path = "vault/note (conflict).md";
		const value = await journal.begin(
			{ kind: "file", remotePath: "vault", path, rawSha256: sha },
			path,
			sha,
			1,
		);
		if (accepted) {
			await journal.recordAcceptance(value);
		}
		await journal.release(value.id, true, true, "unknown");
		const result = await plugin.runFullSync(undefined, false);
		assert.equal(result?.success === true, !accepted);
		assert.equal(
			persistence.current?.pendingUploads?.length ?? 0,
			Number(accepted),
		);
		assert.equal(
			a.index.getLocalIndex().files["note (conflict).md"],
			undefined,
		);
	}
	const [accepted] = a.index.uploadStore.getPendingUploads();
	a.index.uploadStore.retireUpload(accepted!.id);
	const path = "vault/pending.md";
	a.vault.put("pending.md", content);
	a.index.enqueueMutation("put", "pending.md", { sha256: sha });
	const lost = await journal.begin(
		{ kind: "file", remotePath: "vault", path, rawSha256: sha },
		path,
		sha,
		1,
	);
	await journal.release(lost.id, true, true, "unknown");
	a.index.uploadStore.stageUpload(accepted!);
	disk.files.set(accepted!.path, content);
	assert.equal((await plugin.runFullSync(undefined, false))?.success, true);
	assert.equal(persistence.current?.pendingUploads, undefined);
	assert.deepEqual(disk.files.get(path), content);
});

for (const unknown of [false, true]) {
	test(`hidden opt-out pauses pending Force before automatic reconciliation${unknown ? " with an unknown PUT" : ""}`, async (t) => {
		const { plugin, a, disk, update, persistence } = await settingsHost(t);
		a.client.setUploadJournal(
			new UploadJournal(
				a.client,
				a.index,
				() => persistence.persist(),
				() => plugin["forceRecovery"] ?? plugin["encryptionTransition"],
			),
		);
		await update({
			syncHiddenFiles: true,
			hiddenSyncPromptPending: false,
			excludePatterns: [],
		});
		for (let i = 0; i < 5; i++) {
			a.vault.put(".hidden/" + i + ".md", bytes("offline"), false);
		}
		const plan = await prepareForceReplacement(
			plugin["forceReplacementDependencies"](),
			"from_local",
		);
		assert.ok(plan);
		confirmForceReplacementPlan(plan);
		disk.beforeRequest = async (method, _endpoint, path) => {
			if (method === "PUT" && path.startsWith("vault/.hidden/")) {
				throw unknown
					? new Error("offline")
					: new UploadRefused("offline");
			}
		};
		const result = await a.engine.forceSyncFromLocal({
			forceReplacement: { plan, backupMode: "without-backup" },
		});
		assert.equal(result.success, false);
		const pending = structuredClone(
			plugin["forceRecovery"]?.direct?.pendingFiles,
		);
		assert.equal(pending?.length, unknown ? 6 : 5);
		const uploads = a.index.uploadStore.getPendingUploads();
		assert.equal(uploads.length > 0, unknown);
		for (const upload of uploads) {
			assert.equal(upload.operationId, plugin["forceRecovery"]?.id);
		}
		const before = structuredClone(disk.files);
		let writes = 0;
		disk.beforeRequest = async (method) => {
			if (method !== "GET") {
				writes++;
			}
		};
		await update({
			syncHiddenFiles: false,
			hiddenSyncPromptPending: false,
		});
		assert.equal(plugin.settings.syncHiddenFiles, false);
		assert.equal((await a.engine.fullSync()).success, false);
		assert.deepEqual(
			plugin["forceRecovery"]?.direct?.pendingFiles,
			pending,
		);
		if (unknown) {
			const id = plugin["forceRecovery"]?.id;
			assert.ok(id);
			await plugin.restorePendingForceSelection(id, () => true);
			await assert.rejects(update({ syncHiddenFiles: true }));
			assert.equal(plugin.settings.syncHiddenFiles, false);
			await plugin.reviewPendingUploads(false);
			assert.equal(
				plugin.getRecoveryStatus()?.uploadCount,
				uploads.length,
			);
			assert.equal(plugin.getRecoveryStatus()?.canReceiveNew, false);
			assert.equal(plugin.getRecoveryStatus()?.id, null);
			assert.equal(plugin["forceRecovery"]?.id, id);
		}
		assert.deepEqual(a.index.uploadStore.getPendingUploads(), uploads);
		assert.deepEqual(disk.files, before);
		assert.equal(writes, 0);
	});
}

test("restoring Force expands includes only after all conflicting work settles", async (t) => {
	for (const syncPatterns of [["A/**", "B/**"], []]) {
		const { plugin, a, disk, update, persistence, dispose } =
			await settingsHost(t);
		const excludePatterns = ["B/private.md"];
		await update({ syncPatterns, excludePatterns });
		a.vault.put("B/note.md", bytes("selected"), false);
		a.vault.put("B/private.md", bytes("excluded"), false);
		const plan = await prepareForceReplacement(
			plugin["forceReplacementDependencies"](),
			"from_local",
		);
		assert.ok(plan);
		confirmForceReplacementPlan(plan);
		disk.beforeRequest = async (method, _endpoint, path) => {
			if (method === "PUT" && path === "vault/B/note.md") {
				throw new UploadRefused("offline");
			}
		};
		const result = await a.engine.forceSyncFromLocal({
			forceReplacement: { plan, backupMode: "without-backup" },
		});
		assert.equal(result.success, false);
		disk.beforeRequest = undefined;
		a.engine.pause();
		await update({ syncPatterns: ["A/**"] });
		const state = plugin["forceRecovery"];
		assert.ok(state);
		assert.equal(plugin.getRecoveryStatus()?.restoreId, state.id);
		const restore = () =>
			plugin.restorePendingForceSelection(state.id, () => true);
		const wait = a.watcher.waitForPendingPersistence.bind(a.watcher);
		const action = a.index.enqueuePhysicalAction(
			"delete-remote",
			"A/old.md",
		);
		await assert.rejects(restore());
		a.index.completePhysicalAction(action.id);
		a.watcher.waitForPendingPersistence = async () => {
			await wait();
			plugin["forceRecovery"] = { ...state, id: "another-force" };
		};
		await assert.rejects(restore());
		assert.equal(plugin["forceRecovery"]?.id, "another-force");
		plugin["forceRecovery"] = state;
		a.watcher.waitForPendingPersistence = async () => {
			a.watcher.loadDeferredEvents([
				{
					id: "late",
					action: "upload",
					path: "A/new.md",
					createdAt: Date.now(),
					...a.engine.getWatcherCausalContext(),
				},
			]);
			await wait();
		};
		await assert.rejects(restore());
		a.watcher.waitForPendingPersistence = wait;
		assert.equal(a.watcher.getDeferredEvents().length, 1);
		await assert.rejects(restore());
		a.watcher.loadDeferredEvents([]);
		assert.deepEqual(plugin.settings.syncPatterns, ["A/**"]);
		assert.equal(plugin["forceRecovery"], state);
		await restore();
		const saved = structuredClone(persistence.current);
		assert.deepEqual(saved?.settings.syncPatterns, syncPatterns);
		assert.deepEqual(saved?.settings.excludePatterns, excludePatterns);
		assert.equal(saved?.forceRecovery?.id, state.id);
		plugin.loadData = async () => saved;
		await plugin.loadSettings();
		assert.equal(plugin.getRecoveryStatus()?.restoreId, null);
		a.engine.resume();
		assert.equal((await plugin.runFullSync())?.success, true);
		assert.equal(plugin["forceRecovery"], null);
		assert.deepEqual(disk.files.get("vault/B/note.md"), bytes("selected"));
		assert.equal(disk.files.has("vault/B/private.md"), false);
		await dispose();
	}
});

test("a pending conflict allows widening the include list", async (t) => {
	for (const encrypted of [false, true]) {
		const { plugin, a, disk, update, dispose } = await settingsHost(
			t,
			encrypted,
		);
		const path = "note.md";
		await update({ syncPatterns: [path], debounceDelay: 60000 });
		const b = device(disk, "other", a.client["encryptionService"]);
		try {
			await b.full();
			a.vault.put(path, bytes("local"), false);
			a.watcher.loadDeferredEvents([
				{
					path,
					action: "upload",
					id: "saved",
					createdAt: Date.now(),
					...a.engine.getWatcherCausalContext(),
				},
			]);
			await a.saved();
			b.vault.put(path, bytes("remote"));
			await b.full();
			assert.equal((await a.engine.fullSync()).success, false);
			a.assertLocal(path, "local");
			assert.equal(a.watcher.getDeferredEvents().length, 1);
			await assert.rejects(update({ syncPatterns: ["other.md"] }));
			await assert.rejects(
				update({
					syncPatterns: [path, "*.md"],
					excludePatterns: ["skip/**"],
				}),
			);
			const mode = encrypted ? "before-manual-sync" : "automatic";
			await update(
				{
					syncPatterns: encrypted ? [] : [path, "note_conflict_*.md"],
					excludePatterns: [...plugin.settings.excludePatterns],
				},
				mode,
			);
			if (encrypted) {
				assert.equal(a.watcher.getDeferredEvents().length, 1);
				await plugin.runFullSync({ trigger: "manual" }, false);
			}
			assert.deepEqual(a.watcher.getDeferredEvents(), []);
			const copies = (await a.adapter.listSyncablePaths()).filter((p) =>
				p.startsWith("note_conflict_"),
			);
			assert.equal(copies.length, 1);
			await b.full();
			for (const d of [a, b]) {
				d.assertLocal(path, "remote");
				d.assertLocal(copies[0]!, "local");
			}
			await a.full();
			assert.deepEqual(
				(await a.adapter.listSyncablePaths()).filter((p) =>
					p.startsWith("note_conflict_"),
				),
				copies,
			);
			if (encrypted) {
				a.watcher.loadDeferredEvents([
					{
						path,
						action: "upload",
						id: "saved",
						createdAt: Date.now(),
						...a.engine.getWatcherCausalContext(),
					},
				]);
				await assert.rejects(update({ syncPatterns: [path] }));
			}
		} finally {
			await b.stop();
			await dispose();
		}
	}
});
