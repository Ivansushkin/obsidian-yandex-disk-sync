import type { StartupReadSession } from "../sync/canonical/manager";
import { UploadPendingError } from "../errors";
import { ForceRecoveryPendingError } from "../sync/workflows/force-state";
import { t } from "../i18n/index";
import type { IndexMaintenance, RemoteEncryptionManifest } from "../types";
import { logger } from "../utils/logger";
import { computeSha256 } from "../utils/hash-utils";
import { sameIndexValue } from "../sync/canonical/transaction-rules";
import { joinPath, toLocalPath } from "../utils/path-utils";
import {
	isHiddenUserFile,
	isPreservedRawPath,
	isReplacementPath,
} from "./replacement";
import { UnreadableRemoteIndexError } from "../sync/canonical/errors";
import type { EncryptionContext } from "./context";
import { type EncryptionCodec } from "./encryption";
import type { EncryptionTransitionController } from "./encryption-transition";
import {
	decideEncryptionRecovery,
	verifyTransitionTargetObject,
	type LocalEncryptionSnapshot,
	type LocalEncryptionTransition,
} from "./encryption-transition";
import type { EncryptionMaintenance } from "./maintenance";
type RecoveryWorkflow = Pick<
	EncryptionMaintenance,
	| "applyEncryptionSnapshot"
	| "createEncryptionManifest"
	| "getEncryptionTransitionLogContext"
	| "hasPendingGuardedCleanup"
	| "requireCanonicalMaintenanceCleanupComplete"
>;

/** Resumes source rollback or committed target cleanup without selecting a new archive. */
export class EncryptionRecovery {
	constructor(
		private readonly context: EncryptionContext,
		private readonly workflow: RecoveryWorkflow,
		private readonly controller: EncryptionTransitionController,
		private readonly connectForSync: (
			password: string,
			manifest?: RemoteEncryptionManifest,
		) => Promise<void>,
	) {}

	/** Resume post-commit cleanup using only the target password. */
	async recoverRemoteEncryptedTargetTransition(
		manifest: RemoteEncryptionManifest,
		service: EncryptionCodec,
		password: string,
	): Promise<void> {
		if (!manifest.transition) {
			throw new Error(t("notice.encryption_remote_busy"));
		}
		const candidateCanonical =
			await this.context.index.readCanonicalIndexWithCodec(service);
		this.controller.createRemoteTargetRecoveryPlan(
			manifest,
			candidateCanonical.maintenance,
		);
		await this.context.index.runTargetMaintenanceRecovery(
			manifest.transition.id,
			async () => {
				await this.context.index.loadRemoteIndexWithTargetCodec(
					service,
				);
				const maintenance = await this.context.manager.acceptCandidate({
					service,
					verifier: manifest.verifier,
					validateAuthority: async () =>
						this.controller.createRemoteTargetRecoveryPlan(
							manifest,
							this.context.index.getMaintenance(),
						).maintenance,
					persist: async () => {
						await this.workflow.applyEncryptionSnapshot(
							{
								enabled: true,
								salt: manifest.salt,
								password,
								revision: manifest.revision,
								profileId: "hardened",
							},
							service,
						);
					},
				});
				if (!maintenance) {
					throw new Error(t("notice.encryption_remote_busy"));
				}
				await this.controller.completeRemoteTarget(
					maintenance,
					async () =>
						this.context.index.uploadEncryptionManifest(
							await this.workflow.createEncryptionManifest(
								service,
								manifest.salt,
								"enabled",
								manifest.revision,
							),
						),
					() =>
						this.workflow.requireCanonicalMaintenanceCleanupComplete(),
				);
			},
		);
		this.context.ui.setBlock(null);
	}

	/** Recover a committed disable using the plaintext target canonical. */
	async recoverRemotePlaintextTargetTransition(
		manifest: RemoteEncryptionManifest | null,
		verifiedSourceService: EncryptionCodec | null,
	): Promise<void> {
		const canonical =
			await this.context.index.readCanonicalIndexWithCodecIfPresent(null);
		if (!canonical) {
			throw new Error(t("notice.encryption_remote_busy"));
		}
		const maintenance = canonical.maintenance;
		if (!maintenance) {
			throw new Error(t("notice.encryption_remote_busy"));
		}
		const plan = this.controller.createRemoteTargetRecoveryPlan(
			manifest,
			maintenance,
		);
		if (plan.kind !== "disable" || maintenance.target.enabled) {
			throw new Error(t("notice.encryption_remote_busy"));
		}
		if (
			manifest &&
			(!verifiedSourceService ||
				!maintenance.source.verifier ||
				!(await verifiedSourceService.verifyVerifier(
					maintenance.source.verifier,
				)))
		) {
			throw new Error(t("notice.encryption_wrong_password"));
		}

		await this.context.index.runTargetMaintenanceRecovery(
			maintenance.id,
			async () => {
				this.context.index.setIndexTransitionServices(null, null);
				try {
					await this.context.index.loadRemoteIndexWithTargetCodec(
						null,
					);
					const validateCurrent = async () =>
						this.controller.createRemoteTargetRecoveryPlan(
							manifest,
							this.context.index.getMaintenance(),
						).maintenance;
					let current: IndexMaintenance | null;
					if (manifest) {
						current = await this.context.manager.acceptCandidate({
							service: verifiedSourceService,
							verifier: manifest.verifier,
							validateAuthority: validateCurrent,
							persist: async () => {
								await this.workflow.applyEncryptionSnapshot({
									enabled: false,
									salt: null,
									password: null,
									revision: null,
									profileId: null,
								});
							},
						});
					} else {
						current = await validateCurrent();
						await this.workflow.applyEncryptionSnapshot({
							enabled: false,
							salt: null,
							password: null,
							revision: null,
							profileId: null,
						});
					}
					if (!current) {
						throw new Error(t("notice.encryption_wrong_password"));
					}
					await this.controller.completeRemoteTarget(
						current,
						async () => {
							if (manifest) {
								await this.context.index.deleteEncryptionManifest();
							}
						},
						() =>
							this.workflow.requireCanonicalMaintenanceCleanupComplete(),
					);
				} finally {
					this.context.index.clearIndexTransitionServices();
				}
			},
		);
		this.context.ui.setBlock(null);
		this.context.ui.stateChanged();
	}

	async tryRecoverRemoteTargetTransition(
		reads?: StartupReadSession,
		onMutationStart?: () => void,
	): Promise<boolean> {
		try {
			const manifest = reads
				? (await reads.manifest()).manifest
				: await this.context.index.downloadEncryptionManifest();
			if (!manifest) {
				const canonical = reads
					? await reads.readWithCodecIfPresent(null)
					: await this.context.index.readCanonicalIndexWithCodecIfPresent(
							null,
						);
				if (!canonical?.maintenance) {
					return false;
				}
				if (canonical.maintenance.kind === "force") {
					throw new ForceRecoveryPendingError();
				}
				this.controller.createRemoteTargetRecoveryPlan(
					null,
					canonical.maintenance,
				);
				reads?.close();
				onMutationStart?.();
				await this.context.engine.runExclusiveMaintenance(async () => {
					await this.recoverRemotePlaintextTargetTransition(
						null,
						null,
					);
				});
				return true;
			}
			const password = this.context.getSettings().encryptionPassword;
			if (
				!password ||
				!this.context.getSettings().enableEncryption ||
				this.context.getSettings().encryptionSalt !== manifest.salt ||
				this.context.getSettings().encryptionProfileId !== "hardened"
			) {
				return false;
			}
			const service = this.context.getService();
			if (
				reads &&
				manifest.state === "enabled" &&
				service &&
				(this.context.getSettings().encryptionRevision ?? 1) ===
					manifest.revision
			) {
				if (
					!(await this.context.manager.verifyCandidate(
						service,
						manifest.verifier,
					))
				) {
					throw new Error(t("notice.encryption_wrong_password"));
				}
				const canonical = await reads.readWithCodecIfPresent(service);
				if (!canonical) {
					throw new Error(t("notice.encryption_remote_busy"));
				}
				await this.controller.assertStableManifestTarget(
					manifest,
					canonical.maintenance,
					service,
				);
				reads.assertCurrent();
				if (!canonical.maintenance) {
					return false;
				}
			}
			// Recovery owns writes and never borrows pre-recovery service observations.
			reads?.close();
			onMutationStart?.();
			await this.connectForSync(password, manifest);
			return true;
		} catch (error) {
			logger.warn("Target encryption transition recovery is blocked", {
				error,
			});
			throw error;
		}
	}

	/** Only a decoded-content mismatch permits trying the other transition codec. */
	private async canReadCanonicalWith(
		snapshot: LocalEncryptionSnapshot,
	): Promise<boolean> {
		await this.workflow.applyEncryptionSnapshot(snapshot);
		try {
			await this.context.index.loadRemoteIndex();
			return true;
		} catch (error) {
			if (error instanceof UnreadableRemoteIndexError) {
				return false;
			}
			throw error;
		}
	}

	/** Retire only a stable source checkpoint, without acquiring remote cleanup authority. */
	private async assertCompletedSourceRollback(
		transition: LocalEncryptionTransition,
	): Promise<void> {
		const current = await this.context.index.readCanonicalIndex();
		if (
			current.maintenance ||
			current.epoch !== this.context.index.getObservedEpoch() ||
			current.revision < transition.sourceCanonicalRevision
		) {
			throw new Error(
				"Completed source rollback has no matching canonical authority",
			);
		}
		// Before target planning there was no file to roll back. A peer can
		// legitimately advance both the source revision and its physical tree.
		const unclaimed =
			transition.phase === "prepared" &&
			transition.replacement?.sourceEpoch === current.epoch &&
			transition.replacement.deletions.length === 0 &&
			Object.keys(transition.targetRawByLogicalPath).length === 0 &&
			Object.keys(transition.targetFingerprints).length === 0;
		if (!unclaimed) {
			await this.assertOriginalSourceFiles(transition);
		}
		const latest = await this.context.index.readCanonicalIndex();
		if (
			this.context.getTransition() !== transition ||
			latest.maintenance ||
			latest.epoch !== current.epoch ||
			latest.revision !== current.revision
		) {
			throw new Error("Completed source rollback authority changed");
		}
		await this.controller.assertLocalRecoveryCoherence({
			transition,
			manifest: await this.context.index.downloadEncryptionManifest(),
			maintenance: latest.maintenance,
			deviceId: this.context.getSettings().deviceId,
			authority: "source",
			authoritativeService: this.context.getService(),
		});
	}

	/** Verify every original object. An authenticated excluded arrival can itself have caused rollback. */
	private async assertOriginalSourceFiles(
		transition: LocalEncryptionTransition,
	): Promise<void> {
		const snapshots = await this.context.index.getRemoteRawFileSnapshots();
		const sourcePaths = new Set(transition.sourceRawPaths);
		const scope = transition.replacement?.scope;
		const source = transition.source.enabled && this.context.getService();
		for (const { path, fingerprint } of snapshots) {
			if (sourcePaths.delete(path)) {
				if (transition.sourceFingerprints[path] !== fingerprint) {
					throw new Error(
						"Completed source rollback physical tree changed",
					);
				}
				continue;
			}
			if (source && scope) {
				const logical =
					await this.context.client.decodePhysicalUserPath(
						path,
						source,
					);
				if (
					isHiddenUserFile(logical, scope) &&
					!isReplacementPath(logical, scope)
				) {
					const snapshot =
						await this.context.client.downloadStableRawFile(
							joinPath(
								this.context.getSettings().remotePath,
								path,
							),
						);
					if (snapshot) {
						await source.decrypt(snapshot.raw);
						continue;
					}
				}
			}
			throw new Error("Completed source rollback physical tree changed");
		}
		if (sourcePaths.size) {
			throw new Error("Completed source rollback physical tree changed");
		}
	}

	async recoverEncryptionTransition(): Promise<void> {
		const transition = this.context.getTransition();
		// In-session recovery can run before the next maintenance admission
		// has settled a delayed upload. No target may be retired in that gap.
		if (transition && this.context.index.uploadStore.hasPendingUploads()) {
			throw new UploadPendingError();
		}
		if (!transition?.replacement) {
			return this.recoverTransition();
		}
		const replacement = transition.replacement;
		let codec: EncryptionCodec | null = null;
		if (transition.target.enabled) {
			codec = await this.context.manager.createCodec(
				transition.target.profileId!,
				transition.target.salt!,
				transition.target.password!,
			);
		}
		let target;
		try {
			target =
				await this.context.index.readCanonicalIndexWithCodecIfPresent(
					codec,
				);
		} catch (error) {
			if (!(error instanceof UnreadableRemoteIndexError)) {
				throw error;
			}
		}
		if (target?.epoch === replacement.targetEpoch) {
			if (
				target.epochAdoption?.operationId !== transition.id ||
				target.epochAdoption.initiatedBy !==
					this.context.getSettings().deviceId ||
				(target.maintenance &&
					target.maintenance.replacement?.sourceEpoch !==
						replacement.sourceEpoch)
			) {
				throw new Error("Replacement target recovery identity changed");
			}
			this.context.index.beginEpochAdoption(target.epoch, false);
			try {
				if (target.maintenance) {
					await this.context.index.runTargetMaintenanceRecovery(
						transition.id,
						() => this.recoverTransition(),
					);
				} else {
					await this.recoverTransition();
				}
			} finally {
				this.context.index.endEpochAdoption();
			}
			return;
		}
		return this.recoverTransition();
	}

	private async recoverTransition(): Promise<void> {
		const transition = this.context.getTransition();
		if (!transition) {
			return;
		}
		// Recovery may upload a stable manifest or resume cleanup, so reject
		// unsupported remote metadata before deciding either direction.
		const manifest = await this.context.index.downloadEncryptionManifest();
		const committedPhase =
			transition.phase === "index-committed" ||
			transition.phase === "stable" ||
			transition.phase === "cleanup";
		const targetReadable = committedPhase
			? false
			: await this.canReadCanonicalWith(transition.target);
		const sourceReadable =
			!committedPhase &&
			!targetReadable &&
			(await this.canReadCanonicalWith(transition.source));
		const decision = decideEncryptionRecovery(
			transition.phase,
			targetReadable,
			sourceReadable,
		);
		logger.warn("Recovering interrupted encryption transition", {
			...this.workflow.getEncryptionTransitionLogContext(transition),
			targetReadable,
			sourceReadable,
			recoveryDecision: decision,
		});
		if (decision === "blocked") {
			throw new Error(
				"Encryption transition recovery could not read the canonical index with either key",
			);
		}

		if (decision === "finish-target") {
			await this.workflow.applyEncryptionSnapshot(transition.target);
			await this.context.index.loadRemoteIndex();
			const maintenance = this.context.index.getMaintenance();
			await this.controller.assertLocalRecoveryCoherence({
				transition,
				manifest,
				maintenance,
				deviceId: this.context.getSettings().deviceId,
				authority: "target",
				authoritativeService: this.context.getService(),
			});
			if (!maintenance) {
				const previous = this.context.index.captureLocalCausalState();
				try {
					await this.retireCompletedTargetCleanup(transition);
					if (transition.replacement) {
						this.context.index.finishEncryptionReplacement();
					}
					this.context.setTransition(null);
					await this.context.persist();
				} catch (error) {
					this.context.index.restoreLocalCausalState(previous);
					this.context.setTransition(transition);
					throw error;
				}
				this.context.ui.setBlock(null);
				return;
			}
			await this.controller.completeTarget(transition);
			return;
		} else {
			await this.workflow.applyEncryptionSnapshot(transition.source);
			await this.context.index.loadRemoteIndex();
			const maintenance = this.context.index.getMaintenance();
			await this.controller.assertLocalRecoveryCoherence({
				transition,
				manifest,
				maintenance,
				deviceId: this.context.getSettings().deviceId,
				authority: "source",
				authoritativeService: this.context.getService(),
			});
			let targetService: EncryptionCodec | null = null;
			if (transition.target.enabled) {
				if (
					!transition.target.profileId ||
					!transition.target.salt ||
					!transition.target.password
				) {
					throw new Error(
						"Encrypted transition target is incomplete",
					);
				}
				targetService = await this.context.manager.createCodec(
					transition.target.profileId,
					transition.target.salt,
					transition.target.password,
				);
			}
			let targetPresent = false;
			for (const [logicalPath, rawPath] of Object.entries(
				transition.targetRawByLogicalPath,
			)) {
				// A plaintext name and matching content cannot prove that our
				// exclusive create won. Roll back only confirmed writes.
				if (
					transition.replacement &&
					!targetService &&
					!transition.targetFingerprints[rawPath]
				) {
					continue;
				}
				const metadata =
					transition.referenceFiles?.[logicalPath] ??
					this.context.index.getRemoteIndex().files[logicalPath];
				if (!metadata || metadata.deleted) {
					throw new Error(
						`Transition target has no authoritative logical metadata for ${logicalPath}`,
					);
				}
				const proof = await verifyTransitionTargetObject(
					{
						client: this.context.client,
						remotePath: this.context.getSettings().remotePath,
						persist: () => this.context.persist(),
					},
					transition,
					logicalPath,
					metadata.sha256,
					targetService,
					true,
				);
				targetPresent = targetPresent || Boolean(proof);
			}
			if (maintenance) {
				await this.controller.rollbackSourceTargets(transition, {
					deviceId: this.context.getSettings().deviceId,
					service: this.context.getService(),
					getTransition: () => this.context.getTransition(),
				});
			} else if (targetPresent) {
				throw new Error("Rollback cleanup has no canonical authority");
			} else if (this.workflow.hasPendingGuardedCleanup()) {
				throw new Error("Encryption rollback cleanup is incomplete");
			} else {
				await this.assertCompletedSourceRollback(transition);
			}
		}

		if (this.context.getTransition() !== transition) {
			throw new Error("Local encryption recovery authority changed");
		}
		this.context.setTransition(null);
		try {
			await this.context.persist();
		} catch (error) {
			this.context.setTransition(transition);
			throw error;
		}
		this.context.ui.setBlock(null);
	}
	/** Retire local receipts after foreign completion, without acquiring DELETE authority. */
	private async retireCompletedTargetCleanup(
		transition: LocalEncryptionTransition,
	): Promise<void> {
		if (transition.replacement) {
			const reader = this.context.index.createCanonicalReadSession(
				this.context.engine.createReadLifetimeGuard(),
				true,
			);
			try {
				const current = await reader();
				if (
					current.epoch !== transition.replacement.targetEpoch ||
					current.maintenance ||
					current.epochAdoption?.operationId !== transition.id ||
					current.epochAdoption.initiatedBy !==
						this.context.getSettings().deviceId ||
					!sameIndexValue(
						Object.keys(current.files).sort(),
						Object.keys(transition.referenceFiles ?? {}).sort(),
					)
				) {
					throw new Error(
						"Completed replacement has no stable reference authority",
					);
				}
				for (const [path, file] of Object.entries(current.files)) {
					if (
						file.deleted ||
						file.sha256 !==
							transition.referenceFiles?.[path]?.sha256
					) {
						throw new Error(
							"Completed replacement reference changed",
						);
					}
					const raw = await this.context.client.getPhysicalPath(
						joinPath(this.context.getSettings().remotePath, path),
					);
					const snapshot =
						await this.context.client.downloadStableRawFile(raw);
					const content =
						snapshot &&
						(this.context.getService()
							? await this.context
									.getService()!
									.decrypt(snapshot.raw)
							: snapshot.raw);
					if (
						!content ||
						(await computeSha256(content)) !== file.sha256
					) {
						throw new Error(
							"Completed replacement target is unverified",
						);
					}
				}
				const root = this.context.getSettings().remotePath;
				const preserved = current.epochAdoption.preservedRawPaths;
				for (const action of transition.replacement.deletions) {
					if (isPreservedRawPath(action.path, preserved)) {
						continue;
					}
					const raw = joinPath(root, action.path);
					const resource = await this.context.client.getResource(
						raw,
						1,
						0,
						true,
					);
					if (!resource) {
						continue;
					}
					if (
						action.kind === "dir" &&
						resource.type === "dir" &&
						preserved.some((path) =>
							path.startsWith(`${action.path}/`),
						)
					) {
						const files =
							await this.context.client.getResourcesRecursive(
								raw,
								true,
								4,
								false,
								() => true,
								false,
							);
						if (
							files.every((file) =>
								isPreservedRawPath(
									toLocalPath(file.path, root),
									preserved,
								),
							)
						) {
							continue;
						}
					}
					throw new Error(
						"Completed replacement retains a source subtree",
					);
				}
				if (
					!sameIndexValue(current, await reader()) ||
					this.context.getTransition() !== transition
				) {
					throw new Error(
						"Completed replacement changed during retirement",
					);
				}
				reader.assertCurrent();
			} finally {
				reader.close();
			}
			return;
		}
		if (!this.workflow.hasPendingGuardedCleanup()) {
			return;
		}
		const epoch = this.context.index.getRemoteIndex().epoch;
		const pending = this.context.index
			.getPendingPhysicalActions()
			.filter(
				(action) =>
					action.epoch === epoch &&
					action.origin === "encryption-cleanup" &&
					action.type === "guarded-cleanup",
			);
		const reader = this.context.index.createCanonicalReadSession(
			this.context.engine.createReadLifetimeGuard(),
			true,
		);
		try {
			const current = await reader();
			if (
				current.epoch !== this.context.index.getObservedEpoch() ||
				current.maintenance ||
				current.revision <= transition.sourceCanonicalRevision
			) {
				throw new Error(
					"Completed target cleanup has no stable canonical authority",
				);
			}
			for (const action of pending) {
				if (
					!transition.sourceFingerprints[action.path] ||
					action.expectedFingerprint !==
						transition.sourceFingerprints[action.path]
				) {
					throw new Error(
						"Completed target cleanup has an unrelated local action",
					);
				}
				if (
					isPreservedRawPath(
						action.path,
						current.epochAdoption?.preservedRawPaths ?? [],
					)
				) {
					continue;
				}
				if (
					await this.context.client.getResource(
						joinPath(
							this.context.getSettings().remotePath,
							action.path,
						),
						1,
						0,
						true,
					)
				) {
					throw new Error(
						"Completed target cleanup still has a physical source",
					);
				}
			}
			const latest = await reader();
			if (
				!sameIndexValue(latest, current) ||
				this.context.getTransition() !== transition
			) {
				throw new Error("Completed target cleanup authority changed");
			}
			await this.controller.assertLocalRecoveryCoherence({
				transition,
				manifest: await this.context.index.downloadEncryptionManifest(),
				maintenance: undefined,
				deviceId: this.context.getSettings().deviceId,
				authority: "target",
				authoritativeService: this.context.getService(),
			});
			reader.assertCurrent();
			for (const action of pending) {
				this.context.index.completePhysicalAction(action.id);
			}
		} finally {
			reader.close();
		}
	}
}
