import assert from "node:assert/strict";
import test from "node:test";
import { isDeepStrictEqual } from "node:util";
import {
	applyForceReplacement,
	prepareForceReplacement,
} from "../../src/sync/workflows/force-replacement";
import { ForceRecoveryPendingError } from "../../src/sync/workflows/force-state";
import { findErrorCause } from "../../src/utils/error-utils";
import { isRootIndexLockPath, toLocalPath } from "../../src/utils/path-utils";
import { deferred } from "../helpers/deferred";
import {
	bytes,
	type device,
	managedDevices,
	MemoryDisk,
} from "../helpers/sync-flow";

const indexPath = "vault/.obsidian-sync-index.json";
const manifestPath = "vault/.obsidian-encrypt.json";
const notePath = "vault/note.md";
const folder = "vault/Tree";
const password = "synthetic-password";

type Device = ReturnType<typeof device>;

/** Keep the Force outcome separate from the bytes that actually reached storage. */
async function replace(owner: Device) {
	const deps = {
		...owner,
		persist: async () => {},
		password: async () => password,
	};
	const plan = await prepareForceReplacement(deps, "from_local");
	if (!plan) {
		throw new Error("Missing synthetic Force plan");
	}
	const result = await applyForceReplacement(deps, plan, "without-backup");
	return {
		success: result.completed,
		errors: result.errors,
		epoch: plan.recovery.epoch,
		salt: plan.recovery.target.salt,
	};
}

function physicalFiles(files: MemoryDisk["files"]) {
	return new Map(
		[...files].filter(
			([path]) => path !== indexPath && path !== manifestPath,
		),
	);
}

// FORCE-DIRECT-015. Diagnostic preservation expectations exceed the direct Force contract.
for (const [operation, method, target, timing] of [
	["Force DELETE", "DELETE", notePath, "before-execution"],
	["Force DELETE", "DELETE", notePath, "accepted-async"],
	["ordinary PUT", "PUT", notePath, "before-execution"],
	["manifest PUT", "PUT", manifestPath, "before-execution"],
	["manifest DELETE", "DELETE", manifestPath, "before-execution"],
	["manifest DELETE", "DELETE", manifestPath, "accepted-async"],
	["first index PUT", "PUT", indexPath, "before-execution"],
	["final index PUT", "PUT", indexPath, "before-execution"],
	["nonempty folder DELETE", "DELETE", folder, "accepted-async"],
	["ordinary PUT", "PUT", notePath, "after-202"],
] as const) {
	test(`server fencing diagnostic preserves successor against old ${operation}: ${timing}`, async (context) => {
		const disk = new MemoryDisk();
		const make = managedDevices(context);
		const old = make(disk, "old", null),
			next = make(disk, "successor", null);
		const ordinary = operation === "ordinary PUT";
		const encrypted = target === manifestPath;
		const localPath = target === folder ? "Tree/note.md" : "note.md";
		if (ordinary) {
			old.vault.put(localPath, bytes("base"));
			await old.full();
			await next.full();
		} else if (target === notePath || target === folder) {
			disk.files.set("vault/" + localPath, bytes("initial"));
			if (target === folder) {
				disk.folders.add(folder);
			}
		} else if (operation === "manifest DELETE") {
			const seed = make(disk, "seed", null);
			seed.settings.enableEncryption = true;
			seed.settings.encryptionPassword = password;
			seed.vault.put(localPath, bytes("selected source"));
			assert.ok((await replace(seed)).success);
		}
		for (const owner of [old, next]) {
			owner.settings.syncHiddenFiles = true;
			owner.settings.excludePatterns = [];
			if (encrypted && (owner === next || operation === "manifest PUT")) {
				owner.settings.enableEncryption = true;
				owner.settings.encryptionPassword = password;
			}
		}
		old.vault.put(
			localPath,
			bytes(ordinary ? "late old write" : "old source"),
		);
		next.vault.put(localPath, bytes("winner"));

		let dispatched = false,
			attempts = 0;
		let successor: Awaited<ReturnType<typeof replace>> | undefined;
		let committed = new Map<string, ArrayBuffer>();
		const writes: string[] = [];
		let stoppedAt: number | undefined;
		let scopeFailure: ForceRecoveryPendingError | undefined;
		// A successor may already have committed without the previous client having observed it.
		const checkScope = old.index.assertRemoteScope.bind(old.index);
		old.index.assertRemoteScope = async (...args) => {
			try {
				await checkScope(...args);
			} catch (error) {
				if (successor && error instanceof ForceRecoveryPendingError) {
					stoppedAt ??= writes.length;
					scopeFailure ??= error;
				}
				throw error;
			}
		};

		const release = deferred(),
			finished = deferred();
		const publishSuccessor = async () => {
			successor = await replace(next);
			committed = structuredClone(disk.files);
		};
		const matches = (verb: string, endpoint: string, path: string) =>
			verb === method &&
			path === target &&
			(verb !== "PUT" || endpoint === "/upload");
		disk.beforeRequest = async (verb, endpoint, path) => {
			if (successor && verb !== "GET") {
				const kind =
					path === indexPath ||
					isRootIndexLockPath(toLocalPath(path, "vault"))
						? "index"
						: path === manifestPath
							? "manifest"
							: "physical";
				writes.push(verb + " " + kind);
			}
			if (dispatched || !matches(verb, endpoint, path)) {
				return;
			}
			attempts++;
			if (operation === "final index PUT" && attempts === 1) {
				return;
			}
			dispatched = true;
			if (timing === "before-execution") {
				await publishSuccessor();
			}
		};
		if (timing !== "before-execution") {
			let accepted = false;
			disk.asyncOperations = (verb, endpoint, path) => {
				if (accepted || !matches(verb, endpoint, path)) {
					return false;
				}
				accepted = true;
				return true;
			};
			disk.beforeOperation = async () => {
				if (timing === "after-202") {
					await release.promise;
				} else {
					await publishSuccessor();
				}
			};
		}
		const [outcome] = await Promise.allSettled([
			ordinary ? old.engine.fullSync() : replace(old),
		]);
		const pendingAfter202 =
			timing === "after-202"
				? old.index.uploadStore.getPendingUploads().length
				: undefined;
		if (timing === "after-202" && dispatched) {
			// Complete the accepted upload only after its caller has returned and the successor has committed.
			await publishSuccessor();
			disk.afterRequest = async (verb, endpoint, path) => {
				if (matches(verb, endpoint, path)) {
					finished.resolve();
				}
			};
			release.resolve();
			await finished.promise;
		}
		disk.beforeRequest = undefined;
		disk.afterRequest = undefined;
		disk.asyncOperations = undefined;
		disk.beforeOperation = undefined;

		// Read each layer before the next ordinary sync can reconcile (or conceal) damage.
		const [canonical, manifest, file] = await Promise.allSettled([
			next.canonical(),
			next.index.downloadEncryptionManifest(),
			next.client.downloadFile("vault/" + localPath),
		]);
		const finalIndex =
			canonical.status === "fulfilled" &&
			canonical.value.maintenance === undefined &&
			canonical.value.epoch === successor?.epoch;
		const sameSalt =
			manifest.status === "fulfilled" &&
			(encrypted
				? !!successor?.salt && manifest.value?.salt === successor.salt
				: !manifest.value);
		const sameIndex = isDeepStrictEqual(
			disk.files.get(indexPath),
			committed.get(indexPath),
		);
		const sameManifest = isDeepStrictEqual(
			disk.files.get(manifestPath),
			committed.get(manifestPath),
		);
		const sameFiles = isDeepStrictEqual(
			physicalFiles(disk.files),
			physicalFiles(committed),
		);
		const winner =
			file.status === "fulfilled" &&
			isDeepStrictEqual(file.value, bytes("winner"));
		const oldResult =
			outcome.status === "rejected"
				? "rejected"
				: outcome.value.success
					? "success"
					: "incomplete";
		const writesAfterRejection =
			stoppedAt === undefined ? null : writes.length - stoppedAt;
		// A pending result alone also covers unreadable state. Match the actual
		// scope failure after a verified successor committed its own generation.
		const ownerChanged = Boolean(
			successor?.success && finalIndex && sameIndex && scopeFailure,
		);
		const matchesScopeFailure = (cause: Error) => cause === scopeFailure;
		const rejectedAsSuperseded =
			ownerChanged &&
			outcome.status === "rejected" &&
			!!findErrorCause(outcome.reason, matchesScopeFailure);
		const incompleteAsSuperseded =
			ownerChanged &&
			outcome.status === "fulfilled" &&
			!outcome.value.success &&
			"epoch" in outcome.value &&
			outcome.value.epoch !== successor?.epoch &&
			outcome.value.errors.some(
				(error) =>
					error.code === "force-recovery-pending" &&
					findErrorCause(error.failureCause, matchesScopeFailure),
			);
		const followUp = ordinary
			? await next.engine.fullSync().catch(() => null)
			: undefined;
		const retained = ordinary
			? {
					full: followUp?.success === true,
					local: isDeepStrictEqual(
						next.vault.files.get(localPath),
						bytes("winner"),
					),
					remote: isDeepStrictEqual(
						disk.files.get(notePath),
						bytes("winner"),
					),
				}
			: undefined;
		context.diagnostic(
			JSON.stringify({
				operation,
				timing,
				dispatched,
				oldResult,
				errors:
					outcome.status === "fulfilled"
						? outcome.value.errors.length
						: undefined,
				rejectedAsSuperseded,
				incompleteAsSuperseded,
				pendingAfter202,
				writesAfterRejection,
				successor: successor?.success ?? false,
				writes,
				finalIndex,
				sameIndex,
				sameSalt,
				sameManifest,
				sameFiles,
				winner,
				retained,
			}),
		);
		assert.ok(
			dispatched && successor?.success,
			"The delayed request must span a completed successor",
		);
		if (timing === "after-202") {
			assert.equal(pendingAfter202, 1);
		}
		if (writesAfterRejection !== null) {
			assert.equal(writesAfterRejection, 0);
		}
		assert.deepEqual(
			{
				finalIndex,
				sameIndex,
				sameSalt,
				sameManifest,
				sameFiles,
				winner,
			},
			{
				finalIndex: true,
				sameIndex: true,
				sameSalt: true,
				sameManifest: true,
				sameFiles: true,
				winner: true,
			},
		);
		if (ordinary) {
			assert.deepEqual(retained, {
				full: true,
				local: true,
				remote: true,
			});
		}
		assert.deepEqual(writes, []);
		assert.notEqual(oldResult, "success");
		if (
			!ordinary &&
			(target === notePath || encrypted || target === folder)
		) {
			assert.ok(
				rejectedAsSuperseded || incompleteAsSuperseded,
				"Old Force must stop on the verified change of owner",
			);
		}
	});
}
