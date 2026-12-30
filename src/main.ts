import {
	normalizeAuthentication,
	type AuthenticationChange,
} from "./auth/authentication-state";
import {
	YandexAuthorization,
	AuthorizationError,
	type AuthorizationState,
	type AuthorizationAttempt,
} from "./auth/yandex-authorization";
import { SHARED_YANDEX_OAUTH } from "./auth/configuration";
import type { StartupReadSession } from "./sync/canonical/manager";
import type { RetryProgress } from "./errors";
import { SYNC_BUILD_ID } from "./build-info";
import type { StartupInvocation } from "./plugin-startup";
import type { RemoteAuthorityObservation } from "./sync/canonical/manager";
import type { OperationBackupChoice } from "./backup/operation-backup-choice";
import type { EncryptionReadyOptions } from "./crypto/admission";
import type { EncryptionPromptMode } from "./crypto/context";
import { restoreForceSelection } from "./crypto/replacement";
import { EncryptionWorkflow } from "./crypto/workflow";
import {
	applyUserSettingsPatch,
	applyAuthenticationUpdate,
	prepareSettingsPatch,
	type SettingsSyncMode,
	type UserSettingsPatch,
} from "./settings-workflow";
import { StorageBindingController } from "./sync/local/storage-binding";
import {
	StorageScopeError,
	readRemoteStorageScope,
} from "./sync/local/storage-scope";
import {
	confirmForceSuccessor,
	ensureForceRoot,
	forceSelectionChanged,
	prepareForceEpochConnection,
	prepareForceReplacement,
	type ForceReplacementDependencies,
	type PreparedForceReplacement,
} from "./sync/workflows/force-replacement";
import type { ForceRecovery } from "./sync/workflows/force-state";
import {
	DecisionModal,
	confirmHiddenSync,
	confirmHiddenPatterns,
} from "./ui/decision-modal";
import { OperationBackupModal } from "./ui/operation-backup-modal";
import { StorageBindingModal } from "./ui/storage-binding-modal";
/**
 * Yandex Disk Sync Plugin for Obsidian
 * File synchronization with Yandex Disk
 */

import {
	Notice,
	Platform,
	Plugin,
	requestUrl,
	type Command,
	setTooltip,
} from "obsidian";
import { VaultAdapter } from "./api/vault-adapter";
import { YandexDiskClient } from "./api/yandex-client";
import type { NativeRequestActivity } from "./api/read-transport";
import { BackupManager } from "./backup/backup-manager";
import {
	captureLogicalVaultDigest,
	captureRemoteRawDigest,
} from "./backup/backup-snapshot";
import { UnsupportedHistoricalDataError } from "./compatibility-errors";
import { type EncryptionCodec } from "./crypto/encryption";
import { EncryptionManager } from "./crypto/encryption-manager";
import {
	type LocalEncryptionSnapshot,
	type LocalEncryptionTransition,
} from "./crypto/encryption-transition";
import type { FailureSummary } from "./errors";
import {
	initI18n,
	normalizeLanguagePreference,
	setLanguagePreference,
	t,
} from "./i18n/index";
import {
	PLUGIN_DATA_FORMAT,
	initialHiddenPatternMode,
} from "./plugin-data-loader";
import { PluginPersistence, type PluginData } from "./plugin-persistence";
import {
	PluginStartup,
	type StartupBlockKind,
	type StartupState,
} from "./plugin-startup";
import { YandexDiskSyncSettingTab } from "./settings";
import { LegacyIndexFormatError } from "./sync/canonical/errors";
import {
	isOrdinaryFileUpload,
	UploadJournal,
} from "./sync/local/pending-uploads";
import { IndexManager } from "./sync/canonical/manager";
import { SyncEngine, type SyncRunOptions } from "./sync/engine";
import { createSyncFailure, formatOperationFailure } from "./sync/errors";
import { FileWatcher } from "./sync/realtime/watcher";
import { SyncScheduler } from "./sync/scheduler";
import {
	MobileSyncRecovery,
	mobileRecoveryOutcome,
	isMobileRetryableFailure,
} from "./sync/mobile-recovery";
import {
	ForceSyncController,
	type ForceDirection,
	type ForceFlowState,
	type ForcePreparationContext,
} from "./sync/workflows/force-controller";
import {
	DEFAULT_SETTINGS,
	RemoteEncryptionManifest,
	SyncResult,
	type SyncState,
	YandexDiskSyncSettings,
} from "./types";
import { ConnectEncryptedVaultModal } from "./ui/encryption-modals";
import { ForceSyncModal } from "./ui/force-sync-modal";
import { formatForceResult } from "./ui/force-sync-progress";
import { SyncIndicator } from "./ui/sync-indicator";
import {
	getSyncPresentation,
	type SyncIndicatorContext,
} from "./ui/sync-status-presentation";
import { SettingsStatusNotice } from "./ui/settings-status-notice";
import {
	logger,
	sanitizeDiagnosticMessage,
	shortenDiagnosticValue,
} from "./utils/logger";
import { generateDeviceId, isExplicitHiddenPattern } from "./utils/path-utils";

/** Progress carried only into the one replay of a rejected OAuth request. */
type AuthorizationRetry = Pick<FailureSummary, "receivedFiles">;

export default class YandexDiskSyncPlugin extends Plugin {
	settings: YandexDiskSyncSettings = DEFAULT_SETTINGS;

	private yandexClient!: YandexDiskClient;
	private vaultAdapter!: VaultAdapter;
	private indexManager!: IndexManager;
	private syncEngine!: SyncEngine;
	private fileWatcher!: FileWatcher;
	private syncScheduler!: SyncScheduler;
	private mobileRecovery: MobileSyncRecovery | null = null;
	private lastFullFailure?: FailureSummary;
	private lastNotifiedSyncFailure: string | null = null;
	private backupManager!: BackupManager;
	private syncIndicator: SyncIndicator | null = null;
	private sidebarButton: HTMLElement | null = null;
	private localizedCommands: { command: Command; key: string }[] = [];
	private settingsStatusNotice: SettingsStatusNotice | null = null;
	private settingsStatusUnsubscribe: (() => void) | null = null;
	private activeManualFullPromise: Promise<SyncResult | null> | null = null;
	private firstManualFullPromise: Promise<SyncResult | null> | null = null;
	private activeResumePromise: Promise<boolean> | null = null;
	private readonly manualActivityListeners = new Set<() => void>();
	private forceSyncController: ForceSyncController | null = null;
	private forceRecovery: ForceRecovery | null = null;
	private epochRecoveryTimer: number | null = null;
	private connectionGeneration = 0;
	private authorization: YandexAuthorization | null = null;
	private lastRefreshDecision: "temporary" | "cooldown" | null = null;
	private authorizationCandidate: YandexDiskClient | null = null;
	private authorizationUrl: string | null = null;
	private authorizationScopeGeneration = 0;
	private configuredAuthorizationScope: string | null = null;
	private operationIssue?: { code: string; message: string };
	private readonly persistence = new PluginPersistence({
		vault: () => this.app.vault,
		read: () => this.loadData(),
		save: (data) => this.saveData(data),
		snapshot: () => this.buildPluginData(),
		publish: (patch) => {
			this.settings = prepareSettingsPatch(this.settings, patch).settings;
			this.publishSettingsToComponents();
		},
		connectionActivated: () => {
			this.settings = { ...this.settings, manualSyncRequired: false };
			this.publishSettingsToComponents();
		},
		publishAuthentication: (
			authentication,
			clearEncryptionPassword,
			refresh,
		) => {
			if (
				this.settings.oauthAuthorization?.grantId !==
				authentication.oauthAuthorization?.grantId
			) {
				this.authorization?.resetRefreshState();
				this.yandexClient?.clearAuthenticationRejection();
			}
			this.settings = { ...this.settings, ...authentication };
			if (clearEncryptionPassword) {
				this.settings.encryptionPassword = null;
				this.encryptionService = null;
				this.yandexClient?.setEncryptionService(null);
				this.indexManager?.clearIndexTransitionServices();
			}
			if (refresh && this.mobileRecovery) {
				this.mobileRecovery.publishTokenRefresh(() =>
					this.publishSettingsToComponents(),
				);
			} else {
				this.publishSettingsToComponents();
			}
		},
		isUnloaded: () => this.unloaded,
		failed: (failure) => {
			this.stopRegularSync();
			this.remoteStateValidated = false;
			const reason = formatOperationFailure(failure);
			this.syncEngine?.setExternalBlock("persistence", reason, failure);
			this.presentOperationIssue("local-persistence", reason);
		},
	});
	private localStateRestored = false;
	private syncLifecycleRegistered = false;
	private syncLifecycleDisposers: (() => void)[] = [];
	private configuredToken: string | null = null;
	private configuredRemotePath: string | null = null;
	private migrationBlockReason: string | null = null;
	private historicalBlockReason: string | null = null;
	private authenticationBlockReason: string | null = null;
	private forceBlockReason: string | null = null;

	private regularSyncStarted = false;
	private automationReady = false;
	private awaitingFileUpload = false;
	private backupSweepScheduled = false;
	private readonly pluginLoadStartedAt = Date.now();
	private activeFullRuns = 0;
	private activeFullPromise: Promise<SyncResult | null> | null = null;
	private activeFullTrigger: SyncRunOptions["trigger"] | null = null;
	private readonly encryptionManager = new EncryptionManager();
	private encryptionService: EncryptionCodec | null = null;
	private encryptionWorkflow!: EncryptionWorkflow;
	private encryptionBlockReason: string | null = null;
	private encryptionTransition: LocalEncryptionTransition | null = null;
	/** Called whenever the encryption enabled/disabled state changes so UI can refresh. */
	encryptionStateChangeCallback: (() => void) | null = null;

	async onload(): Promise<void> {
		// Initialize i18n service
		initI18n();

		// Load settings before any component can start remote work.
		try {
			await this.loadSettings();
		} catch (error) {
			if (error instanceof UnsupportedHistoricalDataError) {
				new Notice(t("notice.unsupported_historical_data"), 0);
			}
			throw error;
		}
		if (this.unloaded) {
			return;
		}

		// Configure logger from settings
		logger.configure({
			app: this.app,
			minLevel: this.settings.enableDebugLogging ? "debug" : "info",
			consoleEnabled: true,
			fileEnabled: this.settings.logToFile,
			baseContext: {
				pluginVersion: this.manifest.version,
				buildId: SYNC_BUILD_ID,
			},
		});
		logger.info("Loading Yandex Disk Sync plugin...");

		const installationDeviceId = this.settings.deviceId;
		logger.configure({
			baseContext: {
				pluginVersion: this.manifest.version,
				buildId: SYNC_BUILD_ID,
				deviceId: shortenDiagnosticValue(installationDeviceId),
			},
		});

		// Initialize components
		this.initializeComponents();
		this.restoreLocalStateOnce();
		this.registerSyncLifecycleOnce();
		try {
			await this.vaultAdapter.cleanupIncomingFiles(() => {
				if (this.unloaded) {
					throw new Error("Plugin unloaded");
				}
			});
		} catch {
			if (!this.unloaded) {
				logger.warn("Incoming file cleanup deferred");
			}
		}
		if (this.unloaded) {
			return;
		}
		await this.initEncryption();
		if (this.unloaded) {
			return;
		}

		// Register settings tab
		this.addSettingTab(new YandexDiskSyncSettingTab(this.app, this));

		// Register commands
		this.registerCommands();

		// Create status disclosure and sidebar button
		this.createSyncIndicator();
		this.createSyncSidebarButton();

		this.initializeMobileRecovery();

		// Wait for layout ready to start synchronization
		this.app.workspace.onLayoutReady(() => {
			void this.onLayoutReady().then(async () => {
				try {
					const blocked = () =>
						this.unloaded ||
						this.encryptionTransition ||
						this.forceRecovery ||
						this.replacementSelection();
					if (blocked()) {
						return;
					}
					if (this.settings.hiddenSyncPromptPending) {
						const enabled = await confirmHiddenSync(this.app, true);
						if (
							blocked() ||
							!this.settings.hiddenSyncPromptPending
						) {
							return;
						}
						await this.applySettingsPatch({
							syncHiddenFiles: enabled,
							hiddenSyncPromptPending: false,
						});
					}
					if (
						this.settings.hiddenPatternMode === "pending" &&
						!blocked()
					) {
						const generation = this.authorizationScopeGeneration;
						const accepted = await confirmHiddenPatterns(this.app);
						if (
							!blocked() &&
							generation === this.authorizationScopeGeneration &&
							this.settings.hiddenPatternMode === "pending"
						) {
							await this.applySettingsPatch({
								hiddenPatternMode: accepted
									? "explicit"
									: "legacy",
							});
						}
					}
				} catch (error) {
					if (!this.unloaded) {
						this.showSettingsNotice(
							formatOperationFailure(
								createSyncFailure(error, {
									stage: "persisting",
									action: "local",
								}).summary,
							),
						);
					}
				}
			});
		});

		logger.info("Yandex Disk Sync plugin loaded");
	}

	onunload(): void {
		this.unloaded = true;
		// Seal before teardown can throw. The queued snapshot runs after synchronous cleanup.
		void this.persistence.saveOnUnload().catch(() => {
			logger.warn("Plugin snapshot could not be saved on unload");
		});
		this.authorization?.dispose();
		this.authorizationCandidate?.stopReads();
		this.mobileRecovery?.dispose();
		this.encryptionWorkflow?.admission.resetAutomaticPasswordRequests();
		this.setSettingsStatusVisible(false);
		this.yandexClient?.stopReads();
		this.forceSyncController?.dispose();
		logger.info("Unloading Yandex Disk Sync plugin...");

		// Stop components
		if (this.fileWatcher) {
			this.fileWatcher.stop();
		}
		if (this.syncScheduler) {
			this.syncScheduler.stop();
		}
		this.syncIndicator = null;
		if (this.sidebarButton) {
			this.sidebarButton.remove();
			this.sidebarButton = null;
		}
		this.disposeSyncLifecycle();
		if (this.epochRecoveryTimer !== null) {
			window.clearTimeout(this.epochRecoveryTimer);
			this.epochRecoveryTimer = null;
		}

		logger.info("Yandex Disk Sync plugin unloaded");
		void logger.flush().catch(() => undefined);
	}

	/**
	 * Initialize components
	 */
	private initializeComponents(): void {
		// Create API client
		this.yandexClient = new YandexDiskClient({
			token: this.settings.yandexTokenSecret,
			maxConcurrency: this.settings.maxConcurrency,
		});
		this.yandexClient.setRemotePath(this.settings.remotePath);
		this.configuredToken = this.settings.yandexTokenSecret;
		this.configuredRemotePath = this.settings.remotePath;

		// Create vault adapter
		this.vaultAdapter = new VaultAdapter(this.app, this.settings);

		// Create index manager
		this.indexManager = new IndexManager(
			this.yandexClient,
			this.vaultAdapter,
			this.settings,
		);
		if (this.persistence.current?.localState) {
			this.indexManager.loadLocalIndexFromData(
				this.persistence.current.localState,
			);
		}
		this.indexManager.loadPendingMutations(
			this.persistence.current?.pendingMutations,
		);
		this.indexManager.loadPendingPhysicalActions(
			this.persistence.current?.pendingPhysicalActions,
		);

		for (const value of this.persistence.current?.pendingUploads ?? []) {
			this.indexManager.uploadStore.stageUpload(value);
		}
		this.yandexClient.setUploadJournal(
			new UploadJournal(
				this.yandexClient,
				this.indexManager,
				() => this.persistence.persist(),
				() => this.forceRecovery ?? this.encryptionTransition,
				(upload) =>
					confirmForceSuccessor(
						this.forceReplacementDependencies(),
						upload,
					),
			),
		);

		// Create sync engine
		this.syncEngine = new SyncEngine(
			this.yandexClient,
			this.vaultAdapter,
			this.indexManager,
			this.settings,
			() => this.unloaded || this.persistence.failed,
		);
		this.yandexClient.setRetryCallback((progress) => {
			this.syncEngine.reportRetry(progress);
			this.connectionRetry = progress;
			this.notifyManualActivity();
		});
		this.register(() => this.yandexClient.setRetryCallback());

		this.encryptionWorkflow = new EncryptionWorkflow({
			readLocalFile: (path) => this.vaultAdapter.readFile(path),
			client: this.yandexClient,
			index: this.indexManager,
			engine: this.syncEngine,
			getLocalSnapshotDigest: async () =>
				await captureLogicalVaultDigest(this.vaultAdapter),
			backup: {
				createTransitionBackup: (...args) =>
					this.backupManager.createTransitionBackup(...args),
			},
			manager: this.encryptionManager,
			getSettings: () => this.settings,
			getService: () => this.encryptionService,
			setService: (service) => {
				this.encryptionService = service;
			},
			getTransition: () => this.encryptionTransition,
			setTransition: (transition) => {
				this.encryptionTransition = transition;
			},
			persist: () => this.saveSettings(),
			isCancelled: () => this.unloaded,
			assertConnectionAllowed: () => {
				if (this.unloaded) {
					throw new Error("Plugin was unloaded");
				}
				if (this.migrationBlockReason) {
					throw new LegacyIndexFormatError();
				}
			},
			ui: {
				setBlock: (reason, showNotice) =>
					this.setEncryptionBlock(reason, showNotice),
				setHistoricalBlock: (reason) => this.setHistoricalBlock(reason),
				requestPassword: (_manifest, mode) =>
					this.requestEncryptionPassword(mode),
				connected: () => this.updateSettingsStatusNotice(),
				disabledRemotely: () => this.updateSettingsStatusNotice(),
				stateChanged: () => this.encryptionStateChangeCallback?.(),
			},
		});

		this.storageBinding = new StorageBindingController({
			client: this.yandexClient,
			index: this.indexManager,
			getSettings: () => this.settings,
			hasPendingWork: () => this.hasDurableConfigurationWork(),
			hasTransition: () => this.encryptionTransition !== null,
			isUnloaded: () => this.unloaded,
			persist: () => this.persistPluginData(),
			verifyReplacement: async () => {
				const proof = await prepareForceEpochConnection(
					this.forceReplacementDependencies(),
				);
				const previous = this.encryptionManager.captureSnapshot(
					this.settings,
				);
				const apply = async (snapshot: LocalEncryptionSnapshot) => {
					const codec = await this.encryptionManager.applySnapshot(
						this.settings,
						snapshot,
					);
					this.encryptionService = codec;
					this.yandexClient.setEncryptionService(codec);
				};
				return {
					epoch: proof.epoch,
					apply: () => apply(proof.snapshot),
					rollback: () => apply(previous),
				};
			},
			confirm: (path, keep, replacement) =>
				new Promise((resolve) =>
					new StorageBindingModal(
						this.app,
						path,
						keep,
						resolve,
						replacement,
					).open(),
				),
		});

		// Set callback for saving local index after auto-sync operations
		this.yandexClient.setWriteGuard(() => {
			if (this.unloaded) {
				throw new Error("Plugin unloaded before remote mutation");
			}
			return this.indexManager.assertRemoteScope();
		});
		this.syncEngine.setEpochAdoptionDecisionCallback(
			() =>
				new Promise((resolve) =>
					new DecisionModal<"accept" | "preserve" | null>(
						this.app,
						t("force.epoch_title"),
						t("force.epoch_description"),
						[
							{ label: t("force.epoch_accept"), value: "accept" },
							{
								label: t("force.epoch_preserve"),
								value: "preserve",
							},
							{ label: t("force.epoch_later"), value: null },
						],
						null,
						resolve,
					).open(),
				),
		);
		this.syncEngine.setIndexSaveCallback((observation) =>
			this.persistence.persist(undefined, observation),
		);
		this.syncEngine.setSyncGuardCallback(
			async (validationToken, observation, knownManifest) => {
				const hostBlock = () => {
					if (this.unloaded) {
						return {
							blockReason: t("notice.sync_interrupted"),
							blockCode: "sync-interrupted",
							blockStatus: "error" as const,
						};
					}
					if (this.persistence.failed) {
						const failure = this.persistence.failure;
						return {
							blockReason: failure
								? formatOperationFailure(failure)
								: t("notice.local_persistence_failed"),
							blockCode: "local-persistence",
							blockStatus: "error" as const,
							failure,
						};
					}
					return null;
				};
				const initialBlock = hostBlock();
				if (initialBlock) {
					return initialBlock;
				}
				if (this.forceRecovery) {
					return {
						blockReason: t("force.recovery_pending"),
						blockCode: "force-recovery-pending",
					};
				}
				if (!(await this.ensureStorageBinding(false, observation))) {
					return {
						blockReason: t("storage.blocked"),
						blockCode: "local-state-blocked",
						blockStatus: "error",
					};
				}
				const lateBlock = hostBlock();
				if (lateBlock) {
					return lateBlock;
				}
				if (!this.settings.yandexTokenSecret) {
					return { blockReason: null };
				}
				if (validationToken !== undefined) {
					const unchanged =
						await this.indexManager.isEncryptionManifestTokenCurrent(
							validationToken,
							observation,
						);
					return {
						blockReason: unchanged
							? null
							: t("notice.encryption_state_changed"),
						validationToken,
					};
				}
				const manifestRead =
					knownManifest ??
					(await this.indexManager.downloadEncryptionManifestForGuard());
				const ready = await this.ensureEncryptionReady(
					{ prompt: false },
					manifestRead,
				);
				return {
					blockReason: ready
						? null
						: (this.encryptionBlockReason ??
							t("notice.encryption_password_required")),
					validationToken: manifestRead.validationToken,
				};
			},
		);

		// Create file watcher
		this.fileWatcher = new FileWatcher(
			this.app,
			this.syncEngine,
			this.settings,
		);
		this.fileWatcher.setPersistCallback(async () => {
			await this.persistPluginData();
		});
		this.fileWatcher.setFullSyncRequestCallback(async () => {
			await this.runFullSync({ trigger: "automatic" }, false);
		});
		this.fileWatcher.setAuthorizationPreflight(() =>
			this.ensureFreshAuthorization(),
		);
		this.fileWatcher.setAuthorizationRecovery(async () =>
			this.yandexClient.hasAuthenticationRejection()
				? await this.ensureFreshAuthorization(true)
				: false,
		);

		// Create sync scheduler
		this.syncScheduler = new SyncScheduler(
			this.syncEngine,
			this.settings,
			() => this.runFullSync({ trigger: "automatic" }, false),
		);

		// Create backup manager
		this.backupManager = new BackupManager(
			this.yandexClient,
			this.vaultAdapter,
			this.settings,
			this.manifest.version,
		);
		this.initializeAuthorization();
		this.register(this.bindAutomaticPasswordRequests());
	}

	/** Compose credential acquisition with the existing configuration and full-sync owners. */
	private initializeAuthorization(): void {
		this.authorization = new YandexAuthorization({
			clientId: SHARED_YANDEX_OAUTH.clientId,
			clientSecret: SHARED_YANDEX_OAUTH.clientSecret,
			vaultName: () => this.app.vault.getName(),
			deviceId: () => this.settings.deviceId,
			request: async (body) => {
				const response = await requestUrl({
					url: "https://oauth.yandex.ru/token",
					method: "POST",
					contentType: "application/x-www-form-urlencoded",
					body: body.toString(),
					throw: false,
				});
				let json: unknown = null;
				try {
					json = response.json;
				} catch {
					/* A non-JSON provider response is not a credential bundle. */
				}
				return { status: response.status, json };
			},
			captureContext: () => {
				const connection = this.connectionGeneration;
				const scope = this.authorizationScopeGeneration;
				const reads = this.yandexClient.getReadConfigurationVersion();
				const lifetime = this.syncEngine.createReadLifetimeGuard();
				return {
					assertCurrent: () => {
						lifetime();
						if (
							this.unloaded ||
							connection !== this.connectionGeneration ||
							scope !== this.authorizationScopeGeneration ||
							reads !==
								this.yandexClient.getReadConfigurationVersion()
						) {
							throw new AuthorizationError("revoked");
						}
					},
				};
			},
			adopt: (update, attempt) =>
				this.updateAuthentication(update, attempt),
		});
		this.register(
			this.authorization.subscribe(() => {
				if (!this.authorization?.blocksOperations) {
					this.authorizationUrl = null;
					this.authorizationCandidate?.stopReads();
				}
				this.fileWatcher.notifyAutomaticAdmissionChanged();
				this.mobileRecovery?.notifyActivityChanged();
				this.notifyManualActivity();
			}),
		);
		this.register(
			this.authorization.onNativeActivityChange(() =>
				this.mobileRecovery?.notifyActivityChanged(),
			),
		);
		this.registerObsidianProtocolHandler(
			"yandex-disk-sync-auth",
			(params) => {
				if (
					this.getAuthorizationState().phase === "idle" &&
					params.state
				) {
					if (this.settingsStatusNotice?.element.isConnected) {
						this.settingsStatusNotice.show(
							t("settings.auth_expired"),
						);
					} else {
						new Notice(t("settings.auth_expired"));
					}
					return;
				}
				void this.authorization?.acceptCallback(params).catch(() => {});
			},
		);
		this.register(() => this.authorization?.dispose());
		const canStartAutomatic = () =>
			!this.settings.manualSyncRequired &&
			!this.firstManualFullPromise &&
			!this.configurationUpdatePending &&
			!this.authorization?.blocksOperations &&
			(this.mobileRecovery?.canStartAutomatic() ?? true);
		this.fileWatcher.setAutomaticAdmission(canStartAutomatic);
		this.fileWatcher.setRecoveryFailureObserver((failure) => {
			this.lastFullFailure = failure;
			this.mobileRecovery?.request("failure");
		});
		this.syncScheduler.setAutomaticAdmission(canStartAutomatic, () => {
			if (!this.authorization?.blocksOperations) {
				this.mobileRecovery?.request("schedule");
			}
		});
	}

	/** Confirm a saved manual token against the current remote root without syncing. */
	async confirmManualAuthorization(): Promise<void> {
		const settings = this.settings;
		if (
			settings.authMethod !== "manual" ||
			!settings.yandexTokenSecret.trim()
		) {
			throw new AuthorizationError("unavailable");
		}
		await this.updateAuthentication(
			{ kind: "manual-confirmation" },
			{
				assertCurrent: () => {
					if (this.unloaded || this.settings !== settings) {
						throw new AuthorizationError("revoked");
					}
				},
				accept: () => {},
				phase: () => {},
			},
		);
	}

	/** Share the existing authentication reservation and snapshot owner for sign-in and logout. */
	private async updateAuthentication(
		update: AuthenticationChange,
		attempt: AuthorizationAttempt,
	): Promise<void> {
		await applyAuthenticationUpdate(
			{
				getSettings: () => this.settings,
				getExpectedScope: () =>
					this.indexManager.getLocalIndex().remoteScope,
				hasHistory: () =>
					this.indexManager.getLocalIndex().observedEpoch !== null ||
					this.hasDurableConfigurationWork() ||
					this.encryptionTransition !== null ||
					Object.keys(this.indexManager.getLocalIndex().files)
						.length > 0,
				hasSensitiveRecovery: () =>
					this.encryptionTransition !== null ||
					this.forceRecovery !== null,
				isBusy: () => this.isConfigurationBusy(),
				isUnloaded: () => this.unloaded,
				nativeWrites: () =>
					this.yandexClient.getNativeRequestActivity().writes,
				subscribeActivity: (listener) => {
					const activity = this.onSyncActivityChange(listener);
					const native =
						this.yandexClient.onNativeActivityChange(listener);
					const authorization =
						this.authorization?.subscribe(listener);
					return () => {
						activity();
						native();
						authorization?.();
					};
				},
				setUpdating: (updating) => {
					this.configurationUpdatePending = updating;
					this.notifyManualActivity();
				},
				waitForWatcherPersistence: () =>
					this.fileWatcher.waitForPendingPersistence(),
				readCandidateRoot: async (token, path) => {
					const candidate = new YandexDiskClient({ token });
					this.authorizationCandidate = candidate;
					candidate.setRemotePath(path);
					try {
						return await readRemoteStorageScope(candidate, path);
					} finally {
						candidate.stopReads();
						if (this.authorizationCandidate === candidate) {
							this.authorizationCandidate = null;
						}
					}
				},
				persist: (credentials, guard) =>
					this.persistence.persistAuthentication(credentials, guard),
			},
			update,
			attempt,
		);
	}

	private canRefreshRejectedAuthorization(): boolean {
		return Boolean(
			this.yandexClient?.hasAuthenticationRejection() &&
			this.settings.authMethod === "oauth" &&
			this.settings.oauthAuthorization?.refreshToken,
		);
	}

	private async renewRejectedAuthorization(
		allowPausedResume = false,
	): Promise<AuthorizationRetry | undefined> {
		if (!this.canRefreshRejectedAuthorization()) {
			return;
		}
		const { receivedFiles } = this.syncEngine.getState().failure ?? {};
		return (await this.ensureFreshAuthorization(true, allowPausedResume))
			? { receivedFiles }
			: undefined;
	}

	/** Bind OAuth renewal to the current plugin lifetime and durable auth snapshot. */
	private async ensureFreshAuthorization(
		force = false,
		allowPausedResume = false,
	): Promise<boolean> {
		const authorization = this.settings.oauthAuthorization;
		if (
			this.settings.authMethod !== "oauth" ||
			!authorization?.refreshToken
		) {
			return true;
		}
		const controller = this.authorization;
		const rejected =
			this.yandexClient?.hasAuthenticationRejection() ?? false;
		if (!controller) {
			return false;
		}
		if (!controller.needsRefresh(authorization, force || rejected)) {
			return true;
		}
		if (
			this.syncEngine.hasPendingWork() ||
			this.yandexClient.getNativeRequestActivity().writes > 0
		) {
			return false;
		}
		const token = this.settings.yandexTokenSecret;
		const expectedRefresh = authorization.refreshToken;
		const connection = this.connectionGeneration;
		const scope = this.authorizationScopeGeneration;
		const pauseLifetime = allowPausedResume
			? this.syncEngine.createReadLifetimeGuard()
			: null;
		const assertCurrent = () => {
			if (
				this.unloaded ||
				this.isAuthorizationPending() ||
				this.configurationUpdatePending ||
				(allowPausedResume
					? !this.syncEngine.isSyncPaused()
					: this.syncEngine.isSyncPaused()) ||
				this.connectionGeneration !== connection ||
				this.authorizationScopeGeneration !== scope ||
				this.settings.authMethod !== "oauth" ||
				this.settings.yandexTokenSecret !== token ||
				this.settings.oauthAuthorization?.grantId !==
					authorization.grantId ||
				this.settings.oauthAuthorization.refreshToken !==
					expectedRefresh
			) {
				throw new AuthorizationError("revoked");
			}
			try {
				pauseLifetime?.();
			} catch {
				throw new AuthorizationError("revoked");
			}
		};
		const decision = await controller.ensureFresh(
			{ token, authorization },
			force || rejected,
			assertCurrent,
			(update, guard) =>
				this.persistence.persistAuthentication(update, guard),
		);
		if (decision === "fresh" || decision === "refreshed") {
			this.lastRefreshDecision = null;
			if (decision === "refreshed") {
				this.yandexClient.clearAuthenticationRejection();
				if (rejected) {
					this.invalidateRemoteStateClassification();
				}
				if (this.authenticationBlockReason || rejected) {
					this.setAuthenticationBlock(null);
				}
			}
			return true;
		}
		if (decision === "reauthorize") {
			const count = rejected
				? this.syncEngine.getState().failure?.receivedFiles
				: undefined;
			this.setAuthenticationBlock(
				(count ? t("uploads.received", { count }) + " " : "") +
					t("notice.token_invalid"),
			);
		} else if (decision === "temporary" || decision === "cooldown") {
			this.lastRefreshDecision = decision;
			this.mobileRecovery?.request("schedule");
		} else if (typeof decision === "object") {
			this.setAuthenticationBlock(
				decision.reason === "storage"
					? t("settings.auth_storage_failed")
					: t("settings.auth_failed"),
			);
		}
		return false;
	}

	getAuthorizationState(): AuthorizationState {
		return this.authorization?.getState() ?? { phase: "idle" };
	}
	isAuthorizationAvailable(): boolean {
		return this.authorization?.available ?? false;
	}
	isAuthorizationPending(): boolean {
		return this.authorization?.blocksOperations ?? false;
	}
	canCancelAuthorization(): boolean {
		return this.authorization?.canCancel ?? false;
	}
	getAuthorizationUrl(): string | null {
		return this.getAuthorizationState().phase === "waiting-browser"
			? this.authorizationUrl
			: null;
	}
	onAuthorizationStateChange(listener: () => void): () => void {
		return this.authorization?.subscribe(listener) ?? (() => {});
	}

	/** Preserve normal explicit binding for older local histories before starting a migration. */
	async beginAuthorization(): Promise<void> {
		if (!this.authorization?.available) {
			throw new AuthorizationError("unavailable");
		}
		if (this.isConfigurationBusy() || this.unloaded) {
			throw new AuthorizationError("revoked");
		}
		if (this.persistence.failed) {
			await this.applySettingsPatch({});
		}
		if (
			this.settings.yandexTokenSecret &&
			!this.indexManager.getLocalIndex().remoteScope &&
			!(await this.ensureStorageBinding(true))
		) {
			throw new AuthorizationError("root-unavailable");
		}
		if (
			this.settings.authMethod === "manual" &&
			(this.settings.clientId || this.settings.yandexTokenSecret)
		) {
			await this.clearAuthentication("oauth", true);
		}
		this.authorizationUrl = await this.authorization.begin();
		this.notifyManualActivity();
		window.open(this.authorizationUrl, "_blank");
	}

	cancelAuthorization(): void {
		this.authorization?.cancel();
	}

	/** Remove local credentials durably while retaining the vault's synchronization history. */
	async logoutAuthorization(): Promise<void> {
		if (
			this.isAuthorizationPending() ||
			this.isConfigurationBusy() ||
			this.unloaded
		) {
			throw new AuthorizationError("revoked");
		}
		if (this.encryptionTransition || this.forceRecovery) {
			throw new Error(t("notice.logout_recovery_pending"));
		}
		this.stopRegularSync();
		await this.clearAuthentication(this.settings.authMethod);
		this.authorization?.cancel();
	}

	/** Clear both manual fields through the guarded queue, retaining watcher observation during sign-in. */
	private async clearAuthentication(
		method: "manual" | "oauth",
		preserveEncryptionPassword = false,
	): Promise<void> {
		const connection = this.connectionGeneration;
		await this.updateAuthentication(
			{ kind: "logout", method, preserveEncryptionPassword },
			{
				assertCurrent: () => {
					if (
						this.unloaded ||
						connection !== this.connectionGeneration
					) {
						throw new AuthorizationError("revoked");
					}
				},
				accept: () => {},
				phase: () => {},
			},
		);
	}

	/** Wire browser lifecycle hints to the existing full-sync and activity owners. */
	private initializeMobileRecovery(): void {
		const doc = this.app.workspace.containerEl.ownerDocument;
		const win = doc.defaultView ?? window;
		this.mobileRecovery = new MobileSyncRecovery({
			read: () => ({
				generation:
					this.connectionGeneration +
					this.authorizationScopeGeneration +
					this.yandexClient.getReadConfigurationVersion(),
				manualAllowed: Boolean(
					!this.unloaded &&
					!this.persistence.failed &&
					!this.syncEngine.isSyncPaused(),
				),
				mobile: Platform.isMobileApp,
				cooldownUntil: this.authorization?.getRefreshRetryAt() ?? 0,
				enabled: Boolean(
					!this.unloaded &&
					!this.persistence.failed &&
					!this.settings.manualSyncRequired &&
					this.settings.yandexTokenSecret &&
					this.app.workspace.layoutReady &&
					!this.syncEngine.isSyncPaused() &&
					(this.settings.enableRealtimeSync ||
						this.settings.syncInterval > 0),
				),
				visible: doc.visibilityState === "visible",
				busy:
					this.isAuthorizationPending() ||
					this.isConfigurationBusy() ||
					this.syncEngine.hasPendingWork() ||
					this.activeFullPromise !== null ||
					this.activeManualFullPromise !== null,
				blocked: Boolean(
					this.migrationBlockReason ||
					this.historicalBlockReason ||
					this.encryptionBlockReason ||
					(this.forceBlockReason && !this.forceRecovery?.direct) ||
					(this.authenticationBlockReason &&
						!isMobileRetryableFailure(
							this.syncEngine.getState().failure,
						)),
				),
				native: this.getRecoveryNativeActivity(),
			}),
			run: async () => {
				this.lastRefreshDecision = null;
				const result = await this.runFullSync(
					{ trigger: "automatic" },
					false,
					false,
					undefined,
					true,
				);
				if (
					result === null &&
					(this.lastRefreshDecision === "cooldown" ||
						this.isConfigurationBusy() ||
						this.syncEngine.hasPendingWork() ||
						this.getRecoveryNativeActivity().writes > 0)
				) {
					return "deferred";
				}
				if (
					result === null &&
					this.lastRefreshDecision === "temporary"
				) {
					return "retryable";
				}
				return mobileRecoveryOutcome(result, this.lastFullFailure);
			},
			probe: async () => {
				try {
					await this.yandexClient.getResource(
						this.settings.remotePath,
						1,
						0,
						true,
					);
					return "success";
				} catch (error) {
					const failure = createSyncFailure(error, {
						stage: "recovery-probe",
						action: "read",
					}).summary;
					if (
						failure.httpStatus === 401 &&
						this.settings.authMethod === "oauth" &&
						this.settings.oauthAuthorization?.refreshToken
					) {
						this.lastRefreshDecision = null;
						return (await this.ensureFreshAuthorization(true))
							? "success"
							: this.lastRefreshDecision === "temporary"
								? "retryable"
								: this.lastRefreshDecision === "cooldown" ||
									  this.isConfigurationBusy()
									? "deferred"
									: "blocked";
					}
					return isMobileRetryableFailure(failure)
						? "retryable"
						: "blocked";
				}
			},
			runManual: () => this.runFullSync({ trigger: "manual" }),
			changed: () => {
				this.fileWatcher.notifyAutomaticAdmissionChanged();
				this.notifyManualActivity();
				this.updateSettingsStatusNotice();
			},
		});
		this.registerDomEvent(doc, "visibilitychange", () =>
			this.mobileRecovery?.notifyActivityChanged(),
		);
		this.registerDomEvent(win, "online", () =>
			this.mobileRecovery?.request("online"),
		);
		this.registerDomEvent(win, "focus", () =>
			this.mobileRecovery?.request("focus"),
		);
		this.registerDomEvent(win, "pageshow", (event) => {
			if (event.persisted) {
				this.mobileRecovery?.request("pageshow");
			}
		});
		for (const event of ["freeze", "resume"] as const) {
			const listener = () => this.mobileRecovery?.request(event);
			doc.addEventListener(event, listener);
			this.register(() => doc.removeEventListener(event, listener));
		}
		this.register(
			this.syncEngine.onStateChange(() =>
				this.mobileRecovery?.notifyActivityChanged(),
			),
		);
		this.register(
			this.yandexClient.onNativeActivityChange(() =>
				this.mobileRecovery?.notifyActivityChanged(),
			),
		);
		this.register(() => this.mobileRecovery?.dispose());
		this.mobileRecovery.notifyActivityChanged();
	}

	/** Combine Disk and OAuth native occupancy without exposing request data. */
	private getRecoveryNativeActivity(): NativeRequestActivity {
		const disk = this.yandexClient?.getNativeRequestActivity() ?? {
			reads: 0,
			writes: 0,
			oldestStartedAt: null,
		};
		const authStartedAt = this.authorization?.getNativeStartedAt() ?? null;
		return {
			reads: disk.reads,
			writes: disk.writes + Number(authStartedAt !== null),
			oldestStartedAt:
				authStartedAt === null
					? disk.oldestStartedAt
					: disk.oldestStartedAt === null
						? authStartedAt
						: Math.min(disk.oldestStartedAt, authStartedAt),
		};
	}

	/** Wire settled host activity to admission without holding a sync session. */
	private bindAutomaticPasswordRequests(): () => void {
		this.encryptionWorkflow.admission.configureAutomaticPasswordRequests({
			isAllowed: () =>
				Boolean(
					(!Platform.isMobileApp ||
						this.app.workspace.containerEl.ownerDocument
							.visibilityState === "visible") &&
					!this.unloaded &&
					!this.persistence.failed &&
					!this.settings.manualSyncRequired &&
					this.app.workspace.layoutReady &&
					!this.syncEngine.isSyncPaused() &&
					!this.forceRecovery &&
					!this.encryptionTransition &&
					!this.migrationBlockReason &&
					!this.historicalBlockReason &&
					!this.authenticationBlockReason,
				),
			isBusy: () =>
				this.isAuthorizationPending() || this.isConfigurationBusy(),
			runExclusive: (action) =>
				this.withForegroundOperation("encryption-password", action),
			resume: async () => {
				await this.runFullSync({ trigger: "automatic" }, false);
			},
		});
		return this.onSyncActivityChange(() => {
			void this.encryptionWorkflow.admission.flushAutomaticPasswordRequest();
		});
	}

	/** Mount one shared disclosure with the existing manual sync and diagnostic actions. */
	private createSyncIndicator(): void {
		const indicator = this.addChild(
			new SyncIndicator(
				this.app,
				() => this.getSyncIndicatorContext(),
				Platform.isMobile ? "top" : "bottom",
				{
					synchronize: async () => {
						if (!this.isConfigurationBusy()) {
							await this.runFullSync();
						}
					},
					toggleSync: async () => await this.toggleSync(),
					toggleFailed: () =>
						this.presentOperationIssue(
							"sync",
							t("status.actions.toggle_failed"),
						),
					readLogs: async () =>
						sanitizeDiagnosticMessage(
							await logger.getLogContents(),
						),
				},
			),
		);
		this.syncIndicator = indicator;
		indicator.setVisible(this.settings.showSyncIndicator);
		this.register(
			this.syncEngine.onStateChange((state) => {
				if (!state.sessionId && state.lastOutcome === "success") {
					this.lastNotifiedSyncFailure = null;
				} else if (
					!state.sessionId &&
					state.lastOutcome === "error" &&
					!state.failure?.receiptCheck &&
					!(
						state.failure?.code === "authentication" &&
						this.canRefreshRejectedAuthorization() &&
						this.activeFullRuns
					)
				) {
					const message = state.failure
						? formatOperationFailure(state.failure)
						: state.errorMessage;
					if (message) {
						this.notifySyncFailure(message);
					}
				}
				if (state.status === "syncing") {
					this.operationIssue = undefined;
				}
				indicator.update();
			}),
		);
	}

	/** Read the same live activity sources for both status surfaces. */
	private getSyncIndicatorContext(): SyncIndicatorContext {
		const sync = this.syncEngine.getState();
		const fullSyncInProgress = this.isFullSyncInProgress();
		const renewing =
			sync.failure?.code === "authentication" &&
			!this.operationIssue &&
			!this.lastRefreshDecision &&
			this.canRefreshRejectedAuthorization();
		return {
			sync,
			force: this.forceSyncController?.getState() ?? null,
			foreground: this.getForegroundOperation(),
			fullSyncInProgress,
			paused: this.syncEngine.isSyncPaused(),
			pauseEnabled:
				!this.isPauseUnavailable() &&
				(fullSyncInProgress ||
					(sync.status === "syncing" &&
						sync.sessionKind === "realtime")),
			connection: renewing ? {} : this.getConnectionActivity(),
			syncUnavailable:
				this.isConfigurationBusy() ||
				this.isAuthorizationPending() ||
				!this.settings.yandexTokenSecret.trim(),
			hasAuthorization: Boolean(this.settings.yandexTokenSecret.trim()),
			manualSyncRequired: this.settings.manualSyncRequired,
			receiptScheduled: this.awaitingFileUpload
				? this.syncScheduler.isRunning
				: undefined,
			operationError: this.operationIssue?.message,
			mobileRecovery: this.mobileRecovery?.getPresentation(),
		};
	}

	/** Scope mirrored status to the open plugin settings, including modal operations. */
	setSettingsStatusVisible(visible: boolean, container?: HTMLElement): void {
		this.settingsStatusUnsubscribe?.();
		this.settingsStatusUnsubscribe = null;
		this.settingsStatusNotice?.hide();
		this.settingsStatusNotice = null;
		if (!visible || this.unloaded || !container) {
			return;
		}
		this.settingsStatusNotice = new SettingsStatusNotice(container);
		this.settingsStatusUnsubscribe = this.onSyncActivityChange(() =>
			this.updateSettingsStatusNotice(),
		);
		this.updateSettingsStatusNotice();
	}

	/** Anchor notices outside the scrolling content when Obsidian provides a tab frame. */
	attachSettingsNotices(container: HTMLElement): void {
		const element = this.settingsStatusNotice?.element;
		if (!element) {
			return;
		}
		const frame = container.parentElement;
		const framed = frame?.matches(
			".setting-tab-screen, .vertical-tab-content-container",
		);
		element.classList.toggle("yd-settings-notices-framed", Boolean(framed));
		if (frame && framed) {
			if (element.parentElement !== frame) {
				frame.appendChild(element);
			}
		} else {
			container.prepend(element);
		}
	}

	/** Show a transient action result only while its settings context exists. */
	showSettingsNotice(message: string): void {
		this.settingsStatusNotice?.show(message);
	}

	private updateSettingsStatusNotice(): void {
		this.settingsStatusNotice?.update(
			getSyncPresentation(this.getSyncIndicatorContext()),
		);
	}

	/**
	 * Add manual sync trigger button to sidebar
	 */
	private createSyncSidebarButton(): void {
		const button = this.addRibbonIcon(
			"refresh-cw",
			t("command.sync_now"),
			() => {
				void this.runFullSync();
			},
		);
		button.addClass("yandex-sync-sidebar-button");
		this.sidebarButton = button;
	}

	/**
	 * Register commands
	 */
	private registerCommands(): void {
		// Sync now
		this.localizedCommands.push({
			key: "command.sync_now",
			command: this.addCommand({
				id: "sync-now",
				name: t("command.sync_now"),
				callback: async () => {
					await this.runFullSync();
				},
			}),
		});

		// Toggle sync
		this.localizedCommands.push({
			key: "command.toggle_sync",
			command: this.addCommand({
				id: "toggle-sync",
				name: t("command.toggle_sync"),
				callback: async () => await this.toggleSync(),
			}),
		});
	}

	/** Use one pause transition for the command and the shared indicator. */
	private async toggleSync(): Promise<void> {
		if (this.syncEngine.isSyncPaused()) {
			await this.resumeSyncIfReady();
		} else if (!this.isPauseUnavailable()) {
			this.syncEngine.pause();
			this.stopRegularSync();
		}
	}

	/** Keep pause out of workflows that do not use the regular sync guards. */
	private isPauseUnavailable(): boolean {
		return Boolean(
			this.unloaded ||
			this.persistence.failed ||
			!this.settings.yandexTokenSecret.trim() ||
			this.isAuthorizationPending() ||
			this.isForceSyncBusy() ||
			this.foregroundOperation ||
			this.configurationUpdatePending,
		);
	}

	/** Resume automation only after a fresh startup-state classification. */
	private async resumeSyncIfReady(
		invocation?: StartupInvocation,
		refreshRetry?: AuthorizationRetry,
	): Promise<boolean> {
		if (!invocation) {
			if (this.activeResumePromise) {
				return await this.activeResumePromise;
			}
			const run = async (): Promise<boolean> => {
				if (!(await this.ensureFreshAuthorization(false, true))) {
					return false;
				}
				const resume = (retry?: AuthorizationRetry) =>
					this.getStartup().runInvocation((owned) =>
						this.resumeSyncIfReady(owned, retry),
					);
				if (await resume()) {
					return true;
				}
				const retry = await this.renewRejectedAuthorization(true);
				return retry ? await resume(retry) : false;
			};
			const promise = run().finally(() => {
				if (this.activeResumePromise === promise) {
					this.activeResumePromise = null;
				}
			});
			this.activeResumePromise = promise;
			return await promise;
		}
		if (
			this.isAuthorizationPending() ||
			this.isConfigurationBusy() ||
			this.persistence.failed ||
			this.unloaded
		) {
			return false;
		}
		this.beginConnectionCheck();
		this.activeFullRuns = (this.activeFullRuns ?? 0) + 1;
		this.notifyManualActivity();
		let resumed = false;
		let ready = false;
		try {
			if (
				(await this.refreshRemoteStartupState(
					true,
					true,
					invocation,
				)) !== "ready"
			) {
				return false;
			}
			if (this.unloaded) {
				return false;
			}
			this.syncEngine.resume();
			resumed = true;
			let result = await this.runFullSync(
				undefined,
				false,
				false,
				invocation,
				false,
				refreshRetry,
			);
			// A receipt arrived between the watcher barrier and the full session.
			// Drain its skipped events before deciding whether resume succeeded.
			if (
				result?.retryAfterReceipt &&
				!this.unloaded &&
				!this.syncEngine.isSyncPaused()
			) {
				invocation.invalidate();
				result = await this.runFullSync(
					{ epochRetry: true },
					false,
					false,
					invocation,
					false,
					refreshRetry,
				);
			}
			if (this.unloaded || this.syncEngine.isSyncPaused()) {
				return false;
			}
			// Resume accepted the user's intent. Only a settled full may start the watcher.
			if (result?.awaitingUpload && this.awaitingFileUpload) {
				ready = true;
				return true;
			}
			if (!result?.success) {
				return false;
			}
			this.automationReady = true;
			this.startAutomationIfReady();
			ready = true;
			return true;
		} finally {
			if (
				resumed &&
				!ready &&
				!this.unloaded &&
				!this.syncEngine.isSyncPaused()
			) {
				this.syncEngine.pause();
			}
			this.activeFullRuns--;
			this.startAutomationIfReady();
			this.notifyManualActivity();
		}
	}

	/**
	 * Callback when layout is ready
	 */
	private async onLayoutReady(
		invocation?: StartupInvocation,
		refreshRetry?: AuthorizationRetry,
	): Promise<void> {
		if (this.mobileRecovery && !this.mobileRecovery.canStartAutomatic()) {
			this.mobileRecovery.request("schedule");
			return;
		}
		if (!invocation) {
			logger.info("Startup layout ready", {
				elapsedSincePluginLoadMs: Date.now() - this.pluginLoadStartedAt,
			});
			if (
				this.unloaded ||
				this.isConfigurationBusy() ||
				this.settings.manualSyncRequired
			) {
				return;
			}
			if (!(await this.ensureFreshAuthorization())) {
				return;
			}
			await this.getStartup().runInvocation((owned) =>
				this.onLayoutReady(owned, refreshRetry),
			);
			const retry =
				!refreshRetry && (await this.renewRejectedAuthorization());
			if (retry) {
				await this.onLayoutReady(undefined, retry);
			}
			return;
		}
		if (
			this.unloaded ||
			this.isConfigurationBusy() ||
			this.settings.manualSyncRequired ||
			this.firstManualFullPromise
		) {
			return;
		}
		this.beginConnectionCheck();
		this.activeFullRuns = (this.activeFullRuns ?? 0) + 1;
		this.notifyManualActivity();
		try {
			this.restoreLocalStateOnce();
			this.registerSyncLifecycleOnce();
			if (this.forceRecovery?.direct) {
				this.forceReplacementDependencies();
				await this.runFullSync({ startup: true }, false);
				return;
			}
			if (this.forceRecovery) {
				this.presentStartupBlock("force", t("force.legacy_recovery"));
				return;
			}
			if (
				(await this.refreshRemoteStartupState(
					true,
					true,
					invocation,
				)) !== "ready" ||
				this.unloaded
			) {
				return;
			}
		} catch (error) {
			this.stopRegularSync();
			if (this.forceRecovery) {
				this.forceBlockReason = t("force.recovery_pending");
				this.presentStartupBlock("force", this.forceBlockReason);
			}
			logger.warn("Startup recovery remains pending", { error });
			return;
		} finally {
			this.activeFullRuns--;
			this.notifyManualActivity();
			this.startAutomationIfReady();
		}

		await this.startSync(true, true, invocation, refreshRetry);
	}

	private async ensureStorageBinding(
		prompt: boolean,
		observation?: RemoteAuthorityObservation,
	): Promise<boolean> {
		let ready = false;
		try {
			ready = await this.storageBinding.ensure(prompt, observation);
		} catch (error) {
			if (!(error instanceof StorageScopeError)) {
				throw error;
			}
			const failure = createSyncFailure(error, {
				stage: "storage-admission",
				action: "read",
				outcome: "stopped-before-write",
			});
			const message = formatOperationFailure(failure.summary);
			this.syncEngine.setExternalBlock(
				"local-state",
				message,
				failure.summary,
			);
			this.stopRegularSync();
			this.presentOperationIssue("local-state", message);
			return false;
		}
		this.syncEngine.setExternalBlock(
			"local-state",
			ready ? null : t("storage.blocked"),
		);
		if (!ready) {
			this.stopRegularSync();
			this.presentOperationIssue("local-state", t("storage.blocked"));
		} else {
			this.clearOperationIssue("local-state");
		}
		return ready;
	}

	/** Restore persisted causal queues before token or remote checks. */
	private restoreLocalStateOnce(): void {
		if (this.localStateRestored) {
			return;
		}
		const data = this.persistence.current;
		if (data?.localState) {
			this.indexManager.loadLocalIndexFromData(data.localState);
		}
		this.indexManager.loadPendingMutations(data?.pendingMutations);
		this.indexManager.loadPendingPhysicalActions(
			data?.pendingPhysicalActions,
		);
		this.fileWatcher.loadDeferredEvents(data?.pendingWatcherEvents);
		this.localStateRestored = true;
	}

	/** Register watcher lifecycle exactly once, even when startup is blocked. */
	private registerSyncLifecycleOnce(): void {
		if (this.syncLifecycleRegistered) {
			return;
		}
		this.syncLifecycleDisposers.push(
			this.syncEngine.onSyncPrepare(
				async (context) =>
					await this.fileWatcher.prepareForSync(context),
			),
		);
		this.syncLifecycleDisposers.push(
			this.syncEngine.onSyncPause(
				async (context) => await this.fileWatcher.pauseForSync(context),
			),
		);
		this.syncLifecycleDisposers.push(
			this.syncEngine.onSyncFinalize(
				async (context, result) =>
					await this.fileWatcher.settleAfterReconciliation(
						context,
						result,
					),
			),
		);
		this.syncLifecycleDisposers.push(
			this.syncEngine.onSyncResume(
				async (outcome) =>
					await this.fileWatcher.resumeAfterSync(outcome),
			),
		);
		this.syncLifecycleRegistered = true;
	}

	/** Detach subscriptions after any admitted session has finalized its stopped watcher. */
	private disposeSyncLifecycle(): void {
		const dispose = () => {
			for (const unsubscribe of this.syncLifecycleDisposers) {
				unsubscribe();
			}
			this.syncLifecycleDisposers = [];
			this.syncLifecycleRegistered = false;
		};
		if (this.syncEngine?.hasPendingWork()) {
			const unsubscribe = this.syncEngine.onStateChange(() => {
				if (!this.syncEngine.hasPendingWork()) {
					unsubscribe();
					dispose();
				}
			});
		} else {
			dispose();
		}
	}

	/** Use the same startup oracle for layout, settings, resume and manual full. */
	private async refreshRemoteStartupState(
		prompt: boolean,
		allowRecovery = true,
		invocation?: StartupInvocation,
	): Promise<StartupState> {
		if (!invocation && !(await this.ensureFreshAuthorization())) {
			return "blocked";
		}
		// Resolve service writes before startup can interpret an old manifest or reclaim a mutable lock.
		const uploads = this.indexManager?.uploadStore?.getPendingUploads();
		if (
			allowRecovery &&
			uploads?.length &&
			(this.forceRecovery ||
				this.encryptionTransition ||
				!uploads.every(isOrdinaryFileUpload)) &&
			!this.syncEngine.hasPendingWork()
		) {
			try {
				await this.syncEngine.runExclusiveMaintenance(async () => {
					invocation?.invalidate();
				});
			} catch (error) {
				const failure = createSyncFailure(error, {
					stage: "upload",
					action: "put",
					outcome: "write-unconfirmed",
				}).summary;
				this.presentOperationIssue(
					failure.code,
					formatOperationFailure(failure),
				);
				this.lastFullFailure = failure;
				return { kind: "unavailable", failure };
			}
		}
		const state = await this.getStartup().refresh(
			prompt,
			allowRecovery,
			invocation,
		);
		if (typeof state === "object") {
			this.lastFullFailure = state.failure;
			this.mobileRecovery?.request("schedule");
		}
		return state;
	}

	private startup: PluginStartup | null = null;
	private getStartup(): PluginStartup {
		if (!this.startup) {
			this.startup = new PluginStartup({
				index: this.indexManager,
				engine: this.syncEngine,
				getSettings: () => this.settings,
				getBlocks: () => ({
					force: this.forceBlockReason,
					migration: this.migrationBlockReason,
					historical: this.historicalBlockReason,
					authentication: this.authenticationBlockReason,
					encryption: this.encryptionBlockReason,
				}),
				hasTransition: () => this.encryptionTransition !== null,
				hasForceRecovery: () => this.forceRecovery !== null,
				isStopped: () => this.unloaded || this.persistence.failed,
				setBlock: (kind, reason, failure, showNotice) => {
					switch (kind) {
						case "force":
							this.forceBlockReason = reason;
							this.presentStartupBlock(
								kind,
								reason,
								failure,
								showNotice,
							);
							break;
						case "migration":
							this.setMigrationBlock(reason);
							break;
						case "historical":
							this.setHistoricalBlock(reason);
							break;
						case "authentication":
							this.setAuthenticationBlock(reason, failure);
							break;
						case "encryption":
							this.setEncryptionBlock(reason, showNotice);
							break;
					}
				},
				ensureStorageBinding: (prompt) =>
					this.ensureStorageBinding(prompt),
				recoverEncryptionTransition: () =>
					this.recoverEncryptionTransition(),
				tryRecoverRemoteTargetTransition: (reads, onMutationStart) =>
					this.tryRecoverRemoteTargetTransition(
						reads,
						onMutationStart,
					),
				ensureEncryptionReady: (options, read) =>
					this.ensureEncryptionReady(options, read),
			});
		}
		return this.startup;
	}

	private get remoteStateValidated(): boolean {
		return this.startup?.validated ?? false;
	}
	private set remoteStateValidated(value: boolean) {
		if (value) {
			this.getStartup().validated = true;
		} else if (this.startup) {
			this.startup.validated = false;
		}
	}

	/**
	 * Run full synchronization
	 */
	async runFullSync(
		options?: SyncRunOptions,
		showProgressNotice = !options?.startup,
		forceFinalization = false,
		invocation?: StartupInvocation,
		mobileRecovery = false,
		refreshRetry?: AuthorizationRetry,
		admission = false,
	): Promise<SyncResult | null> {
		const requestedTrigger =
			options?.trigger ?? (options?.startup ? "automatic" : "manual");
		if (this.firstManualFullPromise && !admission) {
			return requestedTrigger === "manual"
				? this.firstManualFullPromise
				: null;
		}
		if (
			requestedTrigger === "manual" &&
			this.settings.manualSyncRequired &&
			!admission
		) {
			if (
				this.isForceSyncUnavailable() ||
				(!invocation && this.isConfigurationBusy()) ||
				this.syncEngine.isSyncPaused()
			) {
				return null;
			}
			const first = this.persistence
				.completeManualSync(this.syncEngine.createReadLifetimeGuard())
				.then(
					() =>
						this.runFullSync(
							options,
							showProgressNotice,
							forceFinalization,
							invocation,
							mobileRecovery,
							refreshRetry,
							true,
						),
					() => null,
				)
				.finally(() => {
					this.firstManualFullPromise = null;
					this.startAutomationIfReady();
					this.notifyManualActivity();
				});
			this.firstManualFullPromise = first;
			return first;
		}
		if (
			!invocation &&
			requestedTrigger === "manual" &&
			this.activeFullTrigger === "manual" &&
			this.activeFullPromise
		) {
			return await this.activeFullPromise;
		}
		if (
			!invocation &&
			!forceFinalization &&
			requestedTrigger === "manual" &&
			(this.getRecoveryNativeActivity().writes > 0 ||
				(this.authorization?.getRefreshRetryAt() ?? 0) > Date.now())
		) {
			// Resume the admitted request itself. A new click would join its own promise.
			return (
				(await this.mobileRecovery?.requestManual(() =>
					this.runFullSync(
						options,
						showProgressNotice,
						forceFinalization,
						undefined,
						true,
						refreshRetry,
						admission,
					),
				)) ?? null
			);
		}
		if (!invocation && this.activeFullPromise) {
			return await this.activeFullPromise;
		}
		if (this.isAuthorizationPending()) {
			return null;
		}
		if (!invocation) {
			const trigger =
				options?.trigger ?? (options?.startup ? "automatic" : "manual");
			if (
				trigger === "automatic" &&
				!mobileRecovery &&
				this.mobileRecovery &&
				!this.mobileRecovery.canStartAutomatic()
			) {
				this.mobileRecovery.request("schedule");
				return null;
			}
			if (!(await this.ensureFreshAuthorization())) {
				return null;
			}
			const result = await this.getStartup().runInvocation((owned) =>
				this.runFullSync(
					options,
					showProgressNotice,
					forceFinalization,
					owned,
					mobileRecovery,
					refreshRetry,
					admission,
				),
			);
			const retry =
				!refreshRetry && (await this.renewRejectedAuthorization());
			if (retry) {
				return await this.runFullSync(
					options,
					showProgressNotice,
					forceFinalization,
					undefined,
					mobileRecovery,
					retry,
					admission,
				);
			}
			return result;
		}
		const trigger =
			options?.trigger ?? (options?.startup ? "automatic" : "manual");
		if (
			trigger === "automatic" &&
			!mobileRecovery &&
			this.mobileRecovery &&
			!this.mobileRecovery.canStartAutomatic()
		) {
			this.mobileRecovery.request("schedule");
			return null;
		}
		if (this.settings.manualSyncRequired && trigger === "automatic") {
			return null;
		}
		if (
			(this.isForceSyncBusy() ||
				this.configurationUpdatePending ||
				this.foregroundOperation ||
				this.unloaded ||
				this.persistence.failed) &&
			!forceFinalization
		) {
			return null;
		}
		if (this.activeFullPromise) {
			return await this.activeFullPromise;
		}
		if (showProgressNotice && this.activeManualFullPromise) {
			return await this.activeManualFullPromise;
		}
		const recoveryTicket = this.mobileRecovery?.beginFull();
		let fullSucceeded = false;
		let ownFullAdmitted = false;
		const fullOptions = this.mobileRecovery
			? {
					...options,
					onActivity: (state: SyncState) => {
						ownFullAdmitted = true;
						options?.onActivity?.(state);
					},
				}
			: options;
		this.lastFullFailure = undefined;
		this.beginConnectionCheck();
		this.activeFullRuns = (this.activeFullRuns ?? 0) + 1;
		this.notifyManualActivity();
		const run = async (): Promise<SyncResult | null> => {
			try {
				if (!this.settings.yandexTokenSecret) {
					this.setAuthenticationBlock(t("notice.token_missing"));
					return null;
				}
				this.restoreLocalStateOnce();
				this.registerSyncLifecycleOnce();
				if (this.forceRecovery?.direct) {
					this.forceReplacementDependencies();
				}
				const startupState = this.forceRecovery?.direct
					? "ready"
					: await this.refreshRemoteStartupState(
							trigger === "manual",
							true,
							invocation,
						);
				if (startupState !== "ready" || this.unloaded) {
					this.lastFullFailure =
						typeof startupState === "object"
							? startupState.failure
							: this.syncEngine.getState().failure;
					return null;
				}
				const recoveryGeneration = this.persistence.recoveryGeneration;
				const result = await this.syncEngine.fullSync(
					refreshRetry?.receivedFiles
						? {
								...fullOptions,
								receivedBeforeRefresh:
									refreshRetry.receivedFiles,
							}
						: fullOptions,
					this.forceRecovery?.direct ? undefined : invocation.reads,
				);

				if (
					this.persistence.failed &&
					result.failure?.code === "local-persistence"
				) {
					// A failed baseline save already blocked persistence. Keep its partial result.
					this.presentOperationIssue(
						"local-persistence",
						formatOperationFailure(result.failure),
					);
					return result;
				}
				await this.persistPluginData();
				if (result.success && recoveryGeneration !== undefined) {
					this.persistence.completeRecovery(recoveryGeneration);
				}
				if (
					!options?.epochRetry &&
					!(result.retryAfterReceipt && this.activeResumePromise) &&
					(result.deferred ||
						result.errors.some(
							(error) =>
								error.code === "epoch-replaced-during-sync",
						))
				) {
					this.queueEpochRecoveryFull({ ...options, trigger });
				}

				if (
					this.handleBlockingSyncResult(result, Boolean(refreshRetry))
				) {
					return result;
				}
				if (result.success) {
					this.awaitingFileUpload = false;
					fullSucceeded = ownFullAdmitted;
					this.automationReady = true;
					this.clearOperationIssue();
				} else if (
					result.awaitingUpload &&
					!this.forceRecovery &&
					!this.encryptionTransition
				) {
					this.awaitingFileUpload = true;
				} else if (
					this.awaitingFileUpload &&
					!result.deferred &&
					result.failure?.category !== "unavailable"
				) {
					this.awaitingFileUpload = false;
					if (
						!this.automationReady &&
						!this.forceRecovery &&
						!this.encryptionTransition
					) {
						this.syncScheduler.stop();
					}
				}
				return result;
			} catch (e) {
				logger.error("Sync error:", { error: e });
				const failure = createSyncFailure(e, {
					stage: "sync",
					action: "unknown",
				}).summary;
				this.lastFullFailure = failure;
				this.presentOperationIssue(
					"sync",
					formatOperationFailure(failure),
				);
				return null;
			}
		};

		const promise = run().finally(() => {
			if (this.activeFullPromise === promise) {
				this.activeFullPromise = null;
				this.activeFullTrigger = null;
			}
			if (recoveryTicket) {
				this.mobileRecovery?.completeFull(
					recoveryTicket,
					fullSucceeded,
				);
			}
			this.activeFullRuns--;
			this.startAutomationIfReady();
			this.notifyManualActivity();
		});
		this.activeFullPromise = promise;
		this.activeFullTrigger = trigger;
		if (!showProgressNotice) {
			return await promise;
		}
		this.activeManualFullPromise = promise.finally(() => {
			if (this.activeManualFullPromise === trackedPromise) {
				this.activeManualFullPromise = null;
				this.startAutomationIfReady();
				this.notifyManualActivity();
			}
		});
		const trackedPromise = this.activeManualFullPromise;
		this.notifyManualActivity();
		return await trackedPromise;
	}

	private queueEpochRecoveryFull(options?: SyncRunOptions): void {
		if (this.epochRecoveryTimer !== null) {
			return;
		}
		const connectionGeneration = this.connectionGeneration;
		this.epochRecoveryTimer = window.setTimeout(() => {
			if (connectionGeneration !== this.connectionGeneration) {
				return;
			}
			this.epochRecoveryTimer = null;
			if (this.unloaded) {
				return;
			}
			void this.runFullSync(
				{ ...options, startup: false, epochRetry: true },
				false,
			);
		}, 0);
	}

	/** Clear presentation-only errors without changing synchronization admission. */
	private clearOperationIssue(code?: string): void {
		const previous = this.operationIssue;
		if (!code || this.connectionIssue?.kind === code) {
			this.connectionIssue = undefined;
		}
		if (!code || this.operationIssue?.code === code) {
			this.operationIssue = undefined;
		}
		if (previous !== this.operationIssue) {
			this.notifyManualActivity();
		}
	}

	/** Report a settled failure once until synchronization succeeds. */
	private notifySyncFailure(message: string): void {
		const safeMessage = sanitizeDiagnosticMessage(message);
		if (this.unloaded || this.lastNotifiedSyncFailure === safeMessage) {
			return;
		}
		this.lastNotifiedSyncFailure = safeMessage;
		const settingsNotice = this.settingsStatusNotice?.element;
		if (
			!settingsNotice?.isConnected ||
			settingsNotice.getClientRects().length === 0
		) {
			new Notice(safeMessage);
		}
	}

	/** Keep failures visible on the indicator and the optional settings mirror. */
	private presentOperationIssue(code: string, message: string): void {
		if (this.unloaded) {
			return;
		}
		this.operationIssue = { code, message };
		if (code === "sync") {
			this.notifySyncFailure(message);
		}
		if (this.getConnectionActivity()) {
			this.connectionIssue = { kind: code, message };
		}
		this.notifyManualActivity();
	}

	private handleBlockingSyncResult(
		result: SyncResult,
		refreshRetry: boolean,
	): boolean {
		const blockingError = result.errors.find((error) =>
			[
				"unsupported-historical",
				"legacy-index",
				"migration-required",
				"unreadable-index",
				"invalid-index",
				"ambiguous-index-lock",
				"remote-maintenance",
				"force-recovery-pending",
				"encryption-blocked",
				"local-state-blocked",
				"authentication",
			].includes(error.code ?? ""),
		);
		if (!blockingError) {
			return false;
		}
		const refreshable =
			blockingError.code === "authentication" &&
			this.canRefreshRejectedAuthorization();
		if (refreshable && !refreshRetry) {
			return true;
		}
		this.stopRegularSync();
		const noticeKey = {
			"force-recovery-pending": "force.recovery_pending",
			"local-state-blocked": "storage.blocked",
			"unsupported-historical": "notice.unsupported_historical_data",
			"legacy-index": "notice.legacy_index_blocked",
			"migration-required": "notice.legacy_index_blocked",
			"unreadable-index": "notice.unreadable_index_blocked",
			"invalid-index": "notice.invalid_index_blocked",
			"ambiguous-index-lock": "notice.ambiguous_index_blocked",
			"remote-maintenance": "notice.encryption_remote_busy",
			"encryption-blocked": null,
			authentication: "notice.token_invalid",
		}[blockingError.code ?? ""];
		const count = blockingError.failure?.receivedFiles;
		const message =
			(count ? t("uploads.received", { count }) + " " : "") +
			(noticeKey ? t(noticeKey) : blockingError.message);
		this.presentOperationIssue(blockingError.code ?? "unknown", message);
		if (refreshable) {
			this.notifySyncFailure(message);
		}
		logger.warn("Synchronization blocked", {
			code: blockingError.code,
		});
		return true;
	}

	/** Compose source validation and local recovery persistence without reading destination canonical. */
	private forceReplacementDependencies(): ForceReplacementDependencies {
		const getSettings = () => this.settings;
		const dependencies: ForceReplacementDependencies = {
			client: this.yandexClient,
			isCancelled: () => this.unloaded,
			getRecovery: () => this.forceRecovery,
			adapter: this.vaultAdapter,
			index: this.indexManager,
			get settings() {
				return getSettings();
			},
			persist: async (state) => {
				const previous = this.forceRecovery;
				const previousTransition = this.encryptionTransition;
				this.forceRecovery = state;
				if (state) {
					this.encryptionTransition = null;
				}
				try {
					await this.persistPluginData();
				} catch (error) {
					this.forceRecovery = previous;
					this.encryptionTransition = previousTransition;
					throw error;
				}
				this.forceBlockReason =
					state && !state.direct ? t("force.recovery_pending") : null;
				this.presentStartupBlock(
					"force",
					this.forceBlockReason,
					undefined,
					false,
				);
				if (!state) {
					await this.initEncryption();
					this.setMigrationBlock(null);
					this.setHistoricalBlock(null);
					this.setAuthenticationBlock(null);
					this.setEncryptionBlock(null);
				}
			},
			password: (create) =>
				new Promise((resolve) =>
					new ConnectEncryptedVaultModal(
						this.app,
						resolve,
						t(
							create
								? "force.password_create"
								: "modal.encryption_connect_title",
						),
						t("force.password_description"),
						t("modal.encryption_connect_button"),
						create,
					).open(),
				),
			watcherCutoff: () =>
				this.fileWatcher
					.getDeferredEvents()
					.flatMap((event) => (event.id ? [event.id] : [])),
			watcherBoundary: () => this.fileWatcher.getEventBoundary(),
			hasLocalChanges: (path, boundary) =>
				this.fileWatcher.hasLocalChanges(path, boundary),
			retireWatcherEvents: (cutoff, boundary) =>
				this.fileWatcher.settleForceReplacement(cutoff, boundary),
		};
		this.syncEngine.setForceReplacementPorts(dependencies);
		return dependencies;
	}

	/** Prepare only the selected readable source; stale destination state cannot veto Force. */
	private async prepareForceSync(
		direction: ForceDirection,
		preparation: ForcePreparationContext,
	): Promise<PreparedForceReplacement | null> {
		if (!(await this.ensureFreshAuthorization())) {
			return null;
		}
		if (!this.settings.yandexTokenSecret) {
			throw new Error(t("notice.token_missing"));
		}
		this.restoreLocalStateOnce();
		this.registerSyncLifecycleOnce();
		const dependencies = this.forceReplacementDependencies();
		return await prepareForceReplacement(
			{
				...dependencies,
				password: (create, invalid) =>
					preparation.password(create, invalid),
				isCancelled: () => this.unloaded || preparation.isCancelled(),
				sourceProgress: (completed, total) =>
					preparation.progress(completed, total),
			},
			direction,
			true,
		);
	}

	private async captureForceSnapshot(
		direction: ForceDirection,
	): Promise<string> {
		return direction === "from_local"
			? await captureRemoteRawDigest(
					this.yandexClient,
					this.settings.remotePath,
					this.vaultAdapter.vault.configDir,
				)
			: await captureLogicalVaultDigest(this.vaultAdapter, true);
	}

	/** Open presentation before the controller starts read-only preparation. */
	private openForceSyncModal(direction: ForceDirection): ForceSyncModal {
		const modal = new ForceSyncModal(
			this.app,
			direction,
			this.settings.remotePath,
			() => {
				this.forceSyncController?.cancel();
			},
		);
		modal.open();
		return modal;
	}

	/** Compose the shared Force workflow; the controller owns its lifetime. */
	getForceSyncController(): ForceSyncController {
		if (!this.forceSyncController) {
			let modal: ForceSyncModal | null = null;
			this.forceSyncController = new ForceSyncController({
				open: (direction) => {
					modal?.close();
					modal = this.openForceSyncModal(direction);
				},
				close: () => modal?.close(),
				password: (create, invalid) =>
					modal?.requestPassword(create, invalid) ??
					Promise.resolve(null),
				retryPreparation: (failure) =>
					modal?.retryPreparation(failure) ?? Promise.resolve(false),
				isSyncBusy: () => this.isForceSyncUnavailable(),
				preflight: (direction, preparation) =>
					this.prepareForceSync(direction, preparation),
				confirm: (plan, prepareArchive) =>
					modal?.confirm(plan, prepareArchive) ??
					Promise.resolve("cancel"),
				captureProtectedSnapshot: (direction) =>
					this.captureForceSnapshot(direction),
				readyForBackup: async (plan) => {
					await ensureForceRoot(
						this.forceReplacementDependencies(),
						plan,
					);
					return true;
				},
				backup: async (direction, progress, plan) =>
					await this.indexManager.withForceScope(plan.recovery, () =>
						direction === "from_local"
							? this.backupManager.createRemoteSnapshotBackup(
									plan.password ?? undefined,
									progress,
									true,
								)
							: this.backupManager.createBackup(
									plan.password ?? undefined,
									progress,
									true,
								),
					),
				run: (direction, options) =>
					direction === "from_local"
						? this.syncEngine.forceSyncFromLocal(options)
						: this.syncEngine.forceSyncFromRemote(options),
				persist: async () => {
					await this.persistPluginData();
				},
				replacementCommitted: () => {
					this.setMigrationBlock(null);
					this.setEncryptionBlock(null);
					this.setHistoricalBlock(null);
					this.setAuthenticationBlock(null);
					this.automationReady = true;
					this.remoteStateValidated = false;
				},
				hasPendingRecovery: () => this.forceRecovery !== null,
				reportError: (error) =>
					logger.error("Force workflow failed", { error }),
			});
			this.forceSyncController.subscribe((state) => {
				const recovery =
					!state.active &&
					state.outcome === "recovery-pending" &&
					state.replacementId &&
					state.replacementId === this.forceRecovery?.id
						? this.getRecoveryStatus()?.message
						: undefined;
				const result =
					state.active || state.outcome === "cancelled"
						? undefined
						: formatForceResult(state, recovery);
				modal?.render(state, result);
				this.renderForceProgress(state, result);
				this.startAutomationIfReady();
			});
		}
		return this.forceSyncController;
	}

	isForceSyncBusy(): boolean {
		return this.forceSyncController?.isBusy() ?? false;
	}

	/** Show only the actions that require a decision about a saved replacement. */
	getRecoveryStatus() {
		const state = this.forceRecovery;
		const direct = state?.direct;
		if (!state) {
			return null;
		}
		const blocked = (message: string) => ({
			message,
			restoreId: null,
			id: null,
		});
		if (!direct || state.phase === "prepared") {
			return blocked(t("force.legacy_recovery"));
		}
		if (
			state.remotePath !== this.settings.remotePath ||
			direct.configDir !== this.vaultAdapter.vault.configDir
		) {
			return blocked(t("force.storage_changed"));
		}
		const uploadCount =
			this.indexManager.uploadStore.getPendingUploads().length;
		const waitingForUpload = uploadCount > 0;
		const direction = t(
			state.direction === "from_local"
				? "force.replace_remote"
				: "force.replace_local",
		);
		const count =
			direct.pendingDeletes.length +
			direct.pendingFiles.length +
			direct.pendingDirectories.length;
		const remaining = t("force.remaining", {
			direction,
			count: String(count),
		});
		if (waitingForUpload) {
			return blocked(
				remaining + " " + t("uploads.waiting", { count: uploadCount }),
			);
		}
		const restoreId =
			direct.safety &&
			!state.completion &&
			forceSelectionChanged(
				state,
				this.settings,
				this.vaultAdapter.vault.configDir,
			)
				? state.id
				: null;
		const message = state.completion
			? t("notice.force_finalization_pending")
			: !direct.safety
				? t("force.legacy_recovery")
				: restoreId
					? t("force.selection_changed")
					: t("force.resume_on_sync");
		return {
			message: remaining + " " + message,
			restoreId,
			id: direct.canonicalReset ? state.id : null,
		};
	}

	/** The same opt-in and durable settings checks apply to restoring a selection. */
	async restorePendingForceSelection(
		id: string,
		isCurrent: () => boolean,
	): Promise<void> {
		const state = this.forceRecovery;
		if (
			!state?.direct?.safety ||
			state.id !== id ||
			this.getRecoveryStatus()?.restoreId !== id
		) {
			return;
		}
		const generation = this.authorizationScopeGeneration;
		const patch = restoreForceSelection(state.direct.safety.selection);
		if (
			patch.hiddenPatternMode === "explicit" &&
			this.settings.hiddenPatternMode !== "explicit" &&
			patch.syncPatterns.some((pattern) =>
				isExplicitHiddenPattern(pattern, this.app.vault.configDir),
			) &&
			!(await confirmHiddenPatterns(this.app))
		) {
			return;
		}
		if (
			patch.syncHiddenFiles &&
			!this.settings.syncHiddenFiles &&
			!(await confirmHiddenSync(this.app, false))
		) {
			return;
		}
		if (
			isCurrent() &&
			!this.isAuthorizationPending() &&
			generation === this.authorizationScopeGeneration &&
			this.forceRecovery === state &&
			this.getRecoveryStatus()?.restoreId === id
		) {
			await this.applySettingsPatch(patch);
		}
	}

	/** Explicitly retire an obsolete local checkpoint only after verifying a completed successor. */
	async retireSupersededForce(
		id: string,
		isViewCurrent: () => boolean,
	): Promise<void> {
		const state = this.forceRecovery;
		if (!state || state.id !== id || this.isConfigurationBusy()) {
			return;
		}
		const version = this.yandexClient.getReadConfigurationVersion();
		const token = this.settings.yandexTokenSecret;
		const method = this.settings.authMethod;
		const grant =
			method === "oauth"
				? this.settings.oauthAuthorization?.grantId
				: undefined;
		const scope = this.authorizationScopeGeneration;
		const codec = this.encryptionService;
		const current = () =>
			!this.unloaded &&
			isViewCurrent() &&
			!this.isAuthorizationPending() &&
			this.forceRecovery === state &&
			this.getRecoveryStatus()?.id === id &&
			this.authorizationScopeGeneration === scope &&
			this.encryptionService === codec &&
			this.settings.authMethod === method &&
			(method !== "oauth" ||
				this.settings.oauthAuthorization?.grantId === grant) &&
			this.yandexClient.getReadConfigurationVersion() ===
				(grant && this.settings.yandexTokenSecret !== token
					? version + 1
					: version);
		if (
			!current() ||
			!(await this.ensureFreshAuthorization()) ||
			this.isConfigurationBusy() ||
			!current()
		) {
			return;
		}
		this.configurationUpdatePending = true;
		try {
			await this.syncEngine.runExclusiveMaintenance(async () => {
				if (!current()) {
					return;
				}
				const deps = this.forceReplacementDependencies();
				await prepareForceEpochConnection(deps, state);
				if (!current()) {
					return;
				}
				await deps.persist(null);
				this.remoteStateValidated = false;
			});
		} finally {
			this.configurationUpdatePending = false;
			this.notifyManualActivity();
		}
		if (!this.forceRecovery && !this.unloaded) {
			await this.runFullSync({ trigger: "manual" }, false);
		}
	}

	isForceSyncUnavailable(): boolean {
		return Boolean(
			!this.settings.yandexTokenSecret.trim() ||
			this.isAuthorizationPending() ||
			this.configurationUpdatePending ||
			this.isForceSyncBusy() ||
			this.foregroundOperation ||
			this.persistence.failed ||
			this.unloaded,
		);
	}

	/** Subscribe without exposing synchronization internals to settings. */
	onSyncActivityChange(callback: () => void): () => void {
		this.manualActivityListeners.add(callback);
		const unsubscribe = this.syncEngine.onStateChange(callback);
		const unsubscribeForce =
			this.getForceSyncController().subscribe(callback);
		return () => {
			unsubscribe();
			unsubscribeForce();
			this.manualActivityListeners.delete(callback);
		};
	}

	private notifyManualActivity(): void {
		this.mobileRecovery?.notifyActivityChanged();
		this.syncIndicator?.update();
		for (const callback of this.manualActivityListeners ?? []) {
			try {
				callback();
			} catch (error) {
				logger.warn("Manual activity presentation failed", { error });
			}
		}
	}

	/** Refresh shared status without creating operation-specific notifications. */
	private renderForceProgress(state: ForceFlowState, result?: string): void {
		if (
			state.active ||
			state.outcome === "success" ||
			state.outcome === "cancelled"
		) {
			this.clearOperationIssue();
		} else if (state.outcome && result) {
			this.presentOperationIssue("force", result);
		}
		this.syncIndicator?.update();
		this.updateSettingsStatusNotice();
	}

	/** Run the local-to-remote Force flow once. */
	async runForceSyncFromLocal(): Promise<void> {
		await this.getForceSyncController().run("from_local");
	}

	/** Run the remote-to-local Force flow once. */
	async runForceSyncFromRemote(): Promise<void> {
		await this.getForceSyncController().run("from_remote");
	}

	/**
	 * Start regular synchronization
	 */
	private async startSync(
		startup = false,
		remoteReady = false,
		invocation?: StartupInvocation,
		refreshRetry?: AuthorizationRetry,
	): Promise<void> {
		if (this.mobileRecovery && !this.mobileRecovery.canStartAutomatic()) {
			this.mobileRecovery.request("schedule");
			return;
		}
		if (!invocation) {
			return await this.getStartup().runInvocation((owned) =>
				this.startSync(startup, remoteReady, owned, refreshRetry),
			);
		}
		if (
			this.settings.manualSyncRequired ||
			this.firstManualFullPromise ||
			this.isConfigurationBusy() ||
			this.unloaded ||
			this.persistence.failed ||
			this.syncEngine.isSyncPaused()
		) {
			return;
		}
		if (this.regularSyncStarted) {
			logger.debug("[Main] Regular synchronization already started");
			return;
		}
		if (
			!remoteReady &&
			(await this.refreshRemoteStartupState(true, true, invocation)) !==
				"ready"
		) {
			return;
		}
		if (
			this.unloaded ||
			this.isConfigurationBusy() ||
			this.syncEngine.isSyncPaused()
		) {
			return;
		}
		const result = await this.runFullSync(
			{ startup, trigger: "automatic" },
			false,
			false,
			invocation,
			false,
			refreshRetry,
		);
		if (
			!result?.success ||
			this.unloaded ||
			this.syncEngine.isSyncPaused()
		) {
			return;
		}
		if (startup) {
			const maintenance = this.indexManager.getMaintenance();
			const hasGuardedCleanup = this.indexManager
				.getPendingPhysicalActions()
				.some((action) => action.type === "guarded-cleanup");
			if (maintenance?.phase === "cleanup" || hasGuardedCleanup) {
				await this.syncEngine.runExclusiveMaintenance(async () => {
					await this.requireCanonicalMaintenanceCleanupComplete();
				});
			}
		}
		if (
			this.unloaded ||
			this.isConfigurationBusy() ||
			this.syncEngine.isSyncPaused()
		) {
			return;
		}
		this.automationReady = true;
		this.startAutomationIfReady();
		logger.info("[Main] Synchronization started");
		if (!this.backupSweepScheduled) {
			this.backupSweepScheduled = true;
			void this.syncEngine
				.runExclusiveMaintenance(async () => {
					if (!this.unloaded && !this.syncEngine.isSyncPaused()) {
						const lifetime =
							this.indexManager.createCanonicalReadSession(
								this.syncEngine.createReadLifetimeGuard(),
							);
						await this.vaultAdapter.cleanupOldBackups(30, () =>
							lifetime.assertCurrent(),
						);
					}
				})
				.catch((error) =>
					logger.warn("Overwritten-file backup cleanup failed:", {
						error,
					}),
				);
		}
	}

	/**
	 * Load settings
	 */
	async loadSettings(): Promise<void> {
		await this.persistence.load((loaded) => {
			const data = loaded.data;
			this.settings = Object.assign({}, DEFAULT_SETTINGS, data?.settings);
			Object.assign(
				this.settings,
				normalizeAuthentication(data?.settings ?? {}),
			);
			this.settings.language = normalizeLanguagePreference(
				this.settings.language,
			);
			setLanguagePreference(this.settings.language);
			if (loaded.source === "empty") {
				this.settings.manualSyncRequired = true;
			}
			this.encryptionTransition = data?.encryptionTransition ?? null;
			this.forceRecovery = data?.forceRecovery ?? null;
			if (data && data.settings.hiddenPatternMode === undefined) {
				this.settings.hiddenPatternMode = initialHiddenPatternMode(
					this.settings,
					this.app.vault.configDir,
					Boolean(
						data.forceRecovery ||
						data.encryptionTransition ||
						data.localState?.replacementReceive,
					),
				);
			}

			if (loaded.source !== "stable-1x" && !data?.settings.remotePath) {
				this.settings.remotePath = `${DEFAULT_SETTINGS.remotePath}/${this.app.vault.getName()}`;
			}
			const unfinished = Boolean(
				data &&
				(data.pendingMutations.length ||
					data.pendingPhysicalActions.length ||
					data.pendingUploads?.length ||
					data.pendingWatcherEvents.length ||
					data.encryptionTransition ||
					data.forceRecovery ||
					data.localState?.replacementReceive ||
					data.localState?.uploadRetirements?.entries.length),
			);
			this.settings.deviceId = this.getInstallationDeviceId(
				data?.localState?.deviceId,
				unfinished,
			);
			if (
				data?.localState &&
				data.localState.deviceId !== this.settings.deviceId
			) {
				if (unfinished) {
					throw new StorageScopeError(
						"Unfinished state belongs to another installation",
					);
				}
				data.localState = {
					...data.localState,
					deviceId: this.settings.deviceId,
					nextMutationSeq: 1,
				};
				delete data.localState.uploadRetirements;
			}
		});
		try {
			window.localStorage?.setItem(
				`yandex-disk-sync:device-id:${this.getVaultStorageScope()}`,
				this.settings.deviceId,
			);
		} catch {
			// Plugin data remains the durable causal snapshot.
		}
	}

	/**
	 * Return a stable installation-scoped device ID stored outside the vault.
	 * Desktop vaults use their absolute adapter path as a local-only namespace;
	 * mobile adapters fall back to the vault name inside the app profile.
	 */
	private getInstallationDeviceId(
		persistedDeviceId: string | undefined,
		unfinished: boolean,
	): string {
		const key = `yandex-disk-sync:device-id:${this.getVaultStorageScope()}`;
		try {
			if (persistedDeviceId && window.localStorage) {
				// A copied idle profile can start a new sequence. Pending work must keep its author.
				return (
					window.localStorage.getItem(key) ||
					(unfinished ? persistedDeviceId : generateDeviceId())
				);
			}
		} catch {
			// A restricted storage API does not prove a change of installation.
		}
		return persistedDeviceId ?? generateDeviceId();
	}

	private getVaultStorageScope(): string {
		const adapter = this.app.vault.adapter as unknown as {
			getBasePath?: () => string;
		};
		return adapter?.getBasePath?.() || this.app.vault.getName();
	}

	private configurationUpdatePending = false;
	private connectionIssue?: { kind: string; message: string };
	private connectionPreviousFailure?: FailureSummary;
	private connectionRetry?: RetryProgress;
	private foregroundOperation:
		"encryption" | "encryption-password" | "backup" | null = null;
	private unloaded = false;
	private storageBinding!: StorageBindingController;

	/** Suppress presentation after the plugin lifecycle has ended. */
	isPluginUnloaded(): boolean {
		return this.unloaded;
	}

	/** Preserve the receipt during both the initial save and final publication. */
	private replacementSelection() {
		return (
			this.indexManager?.getLocalIndex?.().replacementReceive ??
			this.persistence.current?.localState?.replacementReceive
		)?.scope;
	}

	/** Save user drafts through the same persistence owner as internal transitions. */
	async applySettingsPatch(
		patch: UserSettingsPatch,
		mode: SettingsSyncMode = "automatic",
	): Promise<void> {
		if (
			this.isAuthorizationPending() &&
			Object.keys(patch).some(
				(key) =>
					![
						"language",
						"showSyncIndicator",
						"enableDebugLogging",
						"logToFile",
					].includes(key),
			)
		) {
			throw new Error(t("notice.configuration_busy"));
		}
		await applyUserSettingsPatch(
			{
				configDir: this.app.vault.configDir,
				getSettings: () => this.settings,
				persistenceFailed: () => this.persistence.failed,
				persistenceRecoveryGeneration: () =>
					this.persistence.recoveryGeneration,
				isConfigurationBusy: () => this.isConfigurationBusy(),
				hasTransition: () => this.encryptionTransition !== null,
				getForceRecoveryId: () => this.forceRecovery?.id,
				getReplacementSelection: () => this.replacementSelection(),
				hasDurableConfigurationWork: (
					allowPendingForce,
					allowWatcherUploads,
				) =>
					this.hasDurableConfigurationWork(
						allowPendingForce,
						allowWatcherUploads,
					),
				isUnloaded: () => this.isPluginUnloaded(),
				isLayoutReady: () => this.app.workspace.layoutReady,
				setUpdating: (updating) => {
					this.configurationUpdatePending = updating;
					this.notifyManualActivity();
				},
				stopRegularSync: () => this.stopRegularSync(),
				refreshAutomation: () => {
					this.startAutomationIfReady(true);
					this.notifyManualActivity();
				},
				settingsSaveRejected: (error, stage) => {
					this.remoteStateValidated = false;
					if (!this.persistence.failed) {
						const failure = createSyncFailure(error, {
							stage,
							action: "unknown",
						}).summary;
						this.presentOperationIssue(
							"settings-update",
							formatOperationFailure(failure),
						);
					}
				},
				persistPluginData: async (draft) => {
					await this.persistPluginData(draft);
					if (draft.yandexTokenSecret && !this.unloaded) {
						this.clearOperationIssue("authentication");
					}
				},
				reconcile: () =>
					this.runFullSync({ trigger: "automatic" }, false),
				watcher: this.fileWatcher,
				engine: this.syncEngine,
			},
			patch,
			mode,
		);
	}

	private hasDurableConfigurationWork(
		allowPendingForce = false,
		allowWatcherUploads = false,
	): boolean {
		return Boolean(
			this.indexManager?.getPendingMutations().length ||
			this.indexManager?.getPendingPhysicalActions().length ||
			this.indexManager?.uploadStore
				?.getPendingUploads()
				.some(
					(upload) =>
						!allowPendingForce ||
						!this.forceRecovery?.direct ||
						upload.operationId !== this.forceRecovery.id,
				) ||
			this.fileWatcher
				?.getDeferredEvents()
				.some(
					(event) =>
						!allowWatcherUploads || event.action !== "upload",
				),
		);
	}

	/** Include full-sync validation and persistence as well as scheduled engine sessions. */
	isFullSyncInProgress(): boolean {
		return Boolean(
			this.activeFullRuns ||
			this.syncEngine?.getState().sessionKind === "full",
		);
	}

	private beginConnectionCheck(): void {
		this.clearOperationIssue();
		this.connectionRetry = undefined;
		this.connectionPreviousFailure = this.syncEngine?.getState?.().failure;
	}

	/** Present this invocation's admission, without clearing any owning safety block. */
	getConnectionActivity():
		{ errorMessage?: string; retry?: RetryProgress } | undefined {
		const state = this.syncEngine?.getState?.();
		if (
			this.unloaded ||
			!this.activeFullRuns ||
			state?.status === "paused" ||
			state?.sessionKind ||
			state?.status === "syncing"
		) {
			return undefined;
		}
		return {
			errorMessage:
				this.connectionIssue?.message ??
				(state?.failure &&
				state.failure !== this.connectionPreviousFailure
					? state.errorMessage
					: undefined),
			retry: this.connectionRetry,
		};
	}

	isConfigurationBusy(): boolean {
		return Boolean(
			this.configurationUpdatePending ||
			this.foregroundOperation ||
			this.isForceSyncBusy() ||
			this.activeManualFullPromise ||
			this.activeFullRuns ||
			this.syncEngine?.hasPendingWork(),
		);
	}

	/** Expose the existing foreground owner for settings progress presentation. */
	getForegroundOperation(): "encryption" | "backup" | null {
		return this.foregroundOperation === "encryption-password"
			? "encryption"
			: this.foregroundOperation;
	}

	/** Identify the initiating encryption control when settings are reopened. */
	isEncryptionPasswordChangeInProgress(): boolean {
		return this.foregroundOperation === "encryption-password";
	}

	/** Reserve manual preflight through completion without nesting coordinator sessions. */
	private async withForegroundOperation<T>(
		kind: "encryption" | "encryption-password" | "backup",
		operation: () => Promise<T>,
	): Promise<T> {
		this.assertForceIdle();
		if (
			this.isAuthorizationPending() ||
			this.isConfigurationBusy() ||
			this.unloaded ||
			this.persistence.failed
		) {
			throw new Error(t("notice.configuration_busy"));
		}
		this.clearOperationIssue();
		this.foregroundOperation = kind;
		this.notifyManualActivity();
		try {
			if (!(await this.ensureFreshAuthorization())) {
				throw new AuthorizationError("unavailable");
			}
			if (!(await this.ensureStorageBinding(true))) {
				throw new StorageScopeError(t("storage.blocked"));
			}
			return await operation();
		} catch (error) {
			if (this.canRefreshRejectedAuthorization()) {
				await this.ensureFreshAuthorization(true);
			}
			this.presentOperationIssue(
				kind,
				formatOperationFailure(
					createSyncFailure(error, {
						stage: kind === "backup" ? "backup" : "encryption",
						action: "unknown",
					}).summary,
				),
			);
			throw error;
		} finally {
			this.foregroundOperation = null;
			this.notifyManualActivity();
			this.startAutomationIfReady();
		}
	}

	async saveSettings(): Promise<void> {
		this.persistence.requireLoaded();
		this.publishSettingsToComponents();
		await this.persistPluginData();
	}

	/** Refresh existing UI objects without re-registering commands or notices. */
	private refreshLocalizedUi(): void {
		for (const { command, key } of this.localizedCommands) {
			command.name = `${this.manifest.name}: ${t(key)}`;
		}
		if (this.sidebarButton) {
			setTooltip(this.sidebarButton, t("command.sync_now"), {
				placement: "right",
			});
			this.sidebarButton.setAttribute(
				"aria-label",
				t("command.sync_now"),
			);
		}
		this.syncIndicator?.update();
		if (this.syncEngine) {
			this.updateSettingsStatusNotice();
		}
	}

	private publishSettingsToComponents(): void {
		this.syncIndicator?.setVisible(this.settings.showSyncIndicator);
		const authorizationScope = JSON.stringify([
			this.settings.syncPatterns,
			this.settings.excludePatterns,
			this.settings.syncHiddenFiles,
			this.settings.hiddenPatternMode,
		]);
		if (
			this.configuredAuthorizationScope !== null &&
			this.configuredAuthorizationScope !== authorizationScope
		) {
			this.authorizationScopeGeneration++;
		}
		this.configuredAuthorizationScope = authorizationScope;
		if (setLanguagePreference(this.settings.language)) {
			this.refreshLocalizedUi();
		}
		const remoteConfigurationChanged =
			this.configuredToken !== null &&
			(this.configuredToken !== this.settings.yandexTokenSecret ||
				this.configuredRemotePath !== this.settings.remotePath);
		// Update logger configuration
		logger.configure({
			app: this.app,
			minLevel: this.settings.enableDebugLogging ? "debug" : "info",
			consoleEnabled: true,
			fileEnabled: this.settings.logToFile,
			baseContext: {
				pluginVersion: this.manifest.version,
				buildId: SYNC_BUILD_ID,
				deviceId: shortenDiagnosticValue(this.settings.deviceId),
			},
		});

		// Update components
		if (this.yandexClient) {
			this.yandexClient.setReadConcurrency(this.settings.maxConcurrency);
			this.yandexClient.setToken(this.settings.yandexTokenSecret);
			this.yandexClient.setRemotePath(this.settings.remotePath);
		}
		if (this.vaultAdapter) {
			this.vaultAdapter.updateSettings(this.settings);
		}
		if (this.indexManager) {
			this.indexManager.updateSettings(this.settings);
		}
		if (this.syncEngine) {
			this.syncEngine.updateSettings(this.settings);
		}
		if (this.fileWatcher) {
			this.fileWatcher.updateSettings(this.settings);
		}
		if (this.syncScheduler) {
			this.syncScheduler.updateSettings(this.settings);
		}
		if (this.backupManager) {
			this.backupManager.updateSettings(this.settings);
		}
		if (remoteConfigurationChanged) {
			this.encryptionWorkflow?.admission.resetAutomaticPasswordRequests();
			this.setAuthenticationBlock(null);
			this.connectionGeneration++;
			if (this.epochRecoveryTimer !== null) {
				window.clearTimeout(this.epochRecoveryTimer);
				this.epochRecoveryTimer = null;
			}
			this.invalidateRemoteStateClassification();
		}
		this.mobileRecovery?.notifyActivityChanged();
		if (this.yandexClient) {
			this.configuredToken = this.settings.yandexTokenSecret;
			this.configuredRemotePath = this.settings.remotePath;
		}
	}

	// ============================================================================
	// Encryption
	// ============================================================================

	/**
	 * Initialize encryption service from stored settings.
	 * Called during plugin load; silently returns if encryption is disabled or
	 * if password/salt is missing.
	 */
	private async initEncryption(): Promise<void> {
		return await this.encryptionWorkflow.initEncryption();
	}

	/**
	 * Enable encryption or connect to an already encrypted remote vault.
	 */
	async enableEncryption(password: string): Promise<void> {
		return await this.withForegroundOperation("encryption", async () => {
			this.assertForceIdle();
			if (this.migrationBlockReason) {
				throw new LegacyIndexFormatError();
			}
			const manifest =
				await this.indexManager.downloadEncryptionManifest();
			const choice = manifest
				? undefined
				: await this.confirmOperationBackup();
			if (choice === "cancel") {
				return;
			}
			if (this.unloaded) {
				throw new Error("Plugin was unloaded");
			}
			await this.syncEngine.runExclusiveMaintenance(async () => {
				await this.encryptionWorkflow.enableEncryptionNow(
					password,
					choice,
				);
			});
			await this.restoreAutomationAfterEncryption();
			this.clearOperationIssue();
		});
	}

	/**
	 * Disable encryption.
	 *
	 * When `reuploadPlaintext` is true, re-uploads all local files as plaintext
	 * and deletes old encrypted files from remote. This is used when the user
	 * explicitly turns off encryption (toggle OFF).
	 *
	 * When `reuploadPlaintext` is false, only clears local encryption settings.
	 */
	async disableEncryption(options?: {
		reuploadPlaintext?: boolean;
	}): Promise<{ hadErrors: boolean }> {
		return await this.withForegroundOperation("encryption", async () => {
			this.assertForceIdle();
			if (this.migrationBlockReason) {
				throw new LegacyIndexFormatError();
			}
			const choice = options?.reuploadPlaintext
				? await this.confirmOperationBackup()
				: undefined;
			if (choice === "cancel") {
				return { hadErrors: false };
			}
			if (this.unloaded) {
				throw new Error("Plugin was unloaded");
			}
			const result = await this.syncEngine.runExclusiveMaintenance(
				async () =>
					this.encryptionWorkflow.disableEncryptionNow(
						options,
						choice,
					),
			);
			if (result.hadErrors) {
				this.presentOperationIssue(
					"encryption",
					this.syncEngine.getState().errorMessage ??
						t("notice.encryption_disable_partial"),
				);
			} else {
				await this.restoreAutomationAfterEncryption();
			}
			return result;
		});
	}

	/**
	 * Rotate the encryption password and re-upload all files with a new key.
	 */
	async rotateEncryptionPassword(newPassword: string): Promise<void> {
		return await this.withForegroundOperation(
			"encryption-password",
			async () => {
				this.assertForceIdle();
				if (this.migrationBlockReason) {
					throw new LegacyIndexFormatError();
				}
				const choice = await this.confirmOperationBackup();
				if (choice === "cancel") {
					return;
				}
				if (this.unloaded) {
					throw new Error("Plugin was unloaded");
				}
				await this.syncEngine.runExclusiveMaintenance(async () => {
					await this.encryptionWorkflow.rotateEncryptionPasswordNow(
						newPassword,
						choice,
					);
				});
				await this.restoreAutomationAfterEncryption();
			},
		);
	}

	/**
	 * Download remote encryption manifest for UI decisions.
	 */
	async getRemoteEncryptionManifest(): Promise<RemoteEncryptionManifest | null> {
		return await this.indexManager.downloadEncryptionManifest();
	}

	/**
	 * Connect this device to an encrypted remote vault using the provided password.
	 */
	async connectToRemoteEncryption(
		password: string,
		manifest?: RemoteEncryptionManifest,
	): Promise<void> {
		await this.withForegroundOperation("encryption", async () => {
			await this.connectToRemoteEncryptionForSync(password, manifest);
			await this.restoreAutomationAfterEncryption();
		});
	}

	/** Reconcile before restarting automation stopped by an encryption block. */
	private async restoreAutomationAfterEncryption(): Promise<void> {
		if (
			this.regularSyncStarted ||
			this.unloaded ||
			this.encryptionTransition ||
			!this.app.workspace.layoutReady ||
			this.syncEngine.isSyncPaused()
		) {
			return;
		}
		const result = await this.runFullSync(
			{ trigger: "maintenance" },
			false,
			true,
		);
		if (
			!result?.success ||
			this.unloaded ||
			this.syncEngine.isSyncPaused()
		) {
			return;
		}
		this.automationReady = true;
		this.startAutomationIfReady();
	}

	private async connectToRemoteEncryptionForSync(
		password: string,
		manifest?: RemoteEncryptionManifest,
	): Promise<void> {
		return await this.encryptionWorkflow.connectForSync(password, manifest);
	}

	/** Return whether the remote still requires explicit migration. */
	isStableMigrationPending(): boolean {
		return Boolean(this.migrationBlockReason);
	}

	/** Ask for an existing vault password without changing domain state. */
	private requestEncryptionPassword(
		mode: EncryptionPromptMode,
	): Promise<string | null> {
		const title =
			mode === "connect"
				? t("modal.encryption_connect_title")
				: mode === "rotated"
					? t("modal.encryption_rotated_title")
					: t("modal.encryption_recovery_title");
		const body =
			mode === "connect"
				? t("modal.encryption_connect_desc")
				: mode === "rotated"
					? t("modal.encryption_rotated_desc")
					: t("modal.encryption_recovery_desc");
		return new Promise((resolve) => {
			new ConnectEncryptedVaultModal(
				this.app,
				resolve,
				title,
				body,
				t("modal.encryption_connect_button"),
			).open();
		});
	}

	private async tryRecoverRemoteTargetTransition(
		reads?: StartupReadSession,
		onMutationStart?: () => void,
	): Promise<boolean> {
		return await this.encryptionWorkflow.recovery.tryRecoverRemoteTargetTransition(
			reads,
			onMutationStart,
		);
	}

	private async ensureEncryptionReady(
		options: EncryptionReadyOptions,
		knownManifest?: { manifest: RemoteEncryptionManifest | null },
	): Promise<boolean> {
		return await this.encryptionWorkflow.admission.ensureEncryptionReady(
			options,
			knownManifest,
		);
	}

	/**
	 * Verify a candidate encryption password against the currently initialized
	 * encryption service. Returns false if encryption is not active or the
	 * password does not derive the same key.
	 */
	async verifyEncryptionPassword(password: string): Promise<boolean> {
		return await this.encryptionWorkflow.verifyEncryptionPassword(password);
	}

	private confirmOperationBackup(): Promise<OperationBackupChoice> {
		return new Promise((resolve) =>
			new OperationBackupModal(this.app, resolve).open(),
		);
	}

	private async recoverEncryptionTransition(): Promise<void> {
		return await this.encryptionWorkflow.recovery.recoverEncryptionTransition();
	}

	private setEncryptionBlock(reason: string | null, showNotice = true): void {
		const changed = this.encryptionBlockReason !== reason;
		this.encryptionBlockReason = reason;
		this.presentStartupBlock(
			"encryption",
			reason,
			undefined,
			showNotice &&
				(changed || this.operationIssue?.code !== "encryption-state"),
		);
	}
	private setMigrationBlock(reason: string | null): void {
		this.migrationBlockReason = reason;
		this.presentStartupBlock("migration", reason);
	}
	private setHistoricalBlock(reason: string | null): void {
		this.historicalBlockReason = reason;
		this.presentStartupBlock("historical", reason);
	}
	private setAuthenticationBlock(
		reason: string | null,
		failure?: FailureSummary,
	): void {
		this.authenticationBlockReason = reason;
		this.presentStartupBlock("authentication", reason, failure);
	}

	/** Present typed engine decisions without reimplementing their priority or admission. */
	private presentStartupBlock(
		kind: StartupBlockKind,
		reason: string | null,
		failure?: FailureSummary,
		showNotice = true,
	): void {
		if (this.activeFullRuns) {
			if (reason) {
				this.connectionIssue = { kind, message: reason };
			} else if (this.connectionIssue?.kind === kind) {
				this.connectionIssue = undefined;
			}
		}
		this.syncEngine?.setExternalBlock(kind, reason, failure);
		const codes: Record<StartupBlockKind, string> = {
			force: "force-recovery-pending",
			encryption: "encryption-state",
			migration: "migration-required",
			historical: "unsupported-historical",
			authentication: "authentication",
		};
		const code = codes[kind];
		if (reason) {
			this.stopRegularSync();
			if (showNotice) {
				this.presentOperationIssue(code, reason);
			}
		} else {
			this.clearOperationIssue(code);
		}
	}

	/** Start listeners only after durable reconciliation and all owning flows have settled. */
	private startAutomationIfReady(refresh = false): void {
		if (this.settings.manualSyncRequired || this.firstManualFullPromise) {
			return;
		}
		if (this.forceRecovery?.direct) {
			if (
				!this.unloaded &&
				!this.persistence.failed &&
				this.persistence.recoveryGeneration === undefined &&
				!this.isConfigurationBusy() &&
				this.app.workspace?.layoutReady &&
				!this.syncEngine.isSyncPaused() &&
				this.settings.yandexTokenSecret
			) {
				this.syncScheduler?.start();
			}
			return;
		}
		if (
			(!this.automationReady && !this.awaitingFileUpload) ||
			(this.regularSyncStarted && !refresh) ||
			this.unloaded ||
			this.persistence.failed ||
			this.persistence.recoveryGeneration !== undefined ||
			this.isConfigurationBusy() ||
			!this.app.workspace?.layoutReady ||
			this.syncEngine.isSyncPaused() ||
			this.forceRecovery ||
			this.encryptionTransition ||
			this.forceBlockReason ||
			this.migrationBlockReason ||
			this.historicalBlockReason ||
			this.authenticationBlockReason ||
			this.encryptionBlockReason
		) {
			return;
		}
		if (
			this.indexManager?.getMaintenance() ||
			this.indexManager
				?.getPendingPhysicalActions()
				.some((action) => action.type === "guarded-cleanup")
		) {
			return;
		}
		if (!this.automationReady) {
			if (
				this.settings.yandexTokenSecret &&
				this.yandexClient.canAwaitFileUploads()
			) {
				this.syncScheduler.start();
			}
			return;
		}
		this.fileWatcher.start();
		this.syncScheduler.start();
		this.regularSyncStarted = true;
	}

	private stopRegularSync(): void {
		this.awaitingFileUpload = false;
		this.automationReady = false;
		this.fileWatcher?.stop();
		this.syncScheduler?.stop();
		this.regularSyncStarted = false;
	}

	/** Token or remote-path changes invalidate every cached startup decision. */
	private invalidateRemoteStateClassification(): void {
		this.remoteStateValidated = false;
	}

	private async requireCanonicalMaintenanceCleanupComplete(): Promise<void> {
		return await this.encryptionWorkflow.maintenance.requireCanonicalMaintenanceCleanupComplete();
	}

	/**
	 * Create backup of synchronized files
	 */
	async createBackup(): Promise<{
		success: boolean;
		backupName?: string;
		error?: string;
	}> {
		const outcome = await this.withForegroundOperation(
			"backup",
			async () => {
				if (this.isForceSyncBusy()) {
					return { success: false, error: t("notice.force_busy") };
				}
				if (!this.settings.yandexTokenSecret) {
					return { success: false, error: t("notice.token_missing") };
				}

				try {
					if (!(await this.ensureEncryptionReady({ prompt: true }))) {
						return {
							success: false,
							error:
								this.encryptionBlockReason ??
								t("notice.unsupported_historical_data"),
						};
					}
					if (this.unloaded) {
						throw new Error("Plugin was unloaded");
					}
					const result =
						await this.syncEngine.runExclusiveMaintenance(() =>
							this.backupManager.createBackup(),
						);

					if (result.success && result.backupName) {
						return { success: true, backupName: result.backupName };
					} else {
						return {
							success: false,
							error: result.failure
								? formatOperationFailure(result.failure)
								: result.error,
							failure: result.failure,
						};
					}
				} catch (error) {
					const failure = createSyncFailure(error, {
						stage: "backup",
						action: "unknown",
					});
					logger.error("Backup creation failed:", { error: failure });
					return {
						success: false,
						error: formatOperationFailure(failure.summary),
						failure: failure.summary,
					};
				}
			},
		).catch((error: unknown) => ({
			success: false,
			error: formatOperationFailure(
				createSyncFailure(error, { stage: "backup", action: "unknown" })
					.summary,
			),
		}));
		if (!outcome.success && outcome.error) {
			this.presentOperationIssue("backup", outcome.error);
		}
		return outcome;
	}

	/**
	 * Get backup manager instance
	 */
	getBackupManager(): BackupManager {
		return this.backupManager;
	}

	/**
	 * Save local index to plugin data
	 */
	private buildPluginData(): PluginData {
		const pendingUploads =
			this.indexManager?.uploadStore?.getPendingUploads() ??
			this.persistence.current?.pendingUploads;
		const data: PluginData = {
			...(pendingUploads?.length ? { pendingUploads } : {}),
			format: PLUGIN_DATA_FORMAT,
			settings: this.settings,
			localState:
				this.indexManager?.getLocalIndexData() ??
				this.persistence.current?.localState ??
				null,
			pendingMutations:
				this.indexManager?.getPendingMutations() ??
				this.persistence.current?.pendingMutations ??
				[],
			pendingPhysicalActions:
				this.indexManager?.getPendingPhysicalActions() ??
				this.persistence.current?.pendingPhysicalActions ??
				[],
			pendingWatcherEvents:
				this.fileWatcher?.getDeferredEvents() ??
				this.persistence.current?.pendingWatcherEvents ??
				[],
			encryptionTransition: this.encryptionTransition,
			forceRecovery: this.forceRecovery,
		};
		return data;
	}

	/** Route every internal and user save through the same coherent queue. */
	private async persistPluginData(patch?: UserSettingsPatch): Promise<void> {
		await this.persistence.persist(patch);
	}

	private assertForceIdle(): void {
		if (this.isForceSyncBusy()) {
			throw new Error(t("notice.force_busy"));
		}
	}
}
