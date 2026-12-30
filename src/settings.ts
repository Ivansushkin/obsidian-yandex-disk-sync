import {
	prepareSettingsPatch,
	type SettingsSyncMode,
	type UserSettingsPatch,
} from "./settings-workflow";
/**
 * Yandex Disk Sync plugin settings
 */

import {
	App,
	type BaseComponent,
	ButtonComponent,
	Notice,
	PluginSettingTab,
	type Setting,
	type SettingDefinitionGroup,
	type SettingDefinitionItem,
	type SettingDefinitionRender,
	TextComponent,
	ToggleComponent,
	setIcon,
	setTooltip,
} from "obsidian";
import type YandexDiskSyncPlugin from "./main";
import {
	LANGUAGE_NAMES,
	normalizeLanguagePreference,
	getActiveLanguage,
	t,
} from "./i18n/index";
import { logger } from "./utils/logger";
import { isExplicitHiddenPattern, normalizePath } from "./utils/path-utils";
import {
	clearLogsWithConfirmation,
	copyLogTail,
	LOG_COPY_LIMIT,
	openLogFile,
} from "./ui/log-actions";
import { createSyncFailure, formatOperationFailure } from "./sync/errors";
import { BackupListModal } from "./ui/backup-list-modal";
import {
	ChangePasswordModal,
	ConnectEncryptedVaultModal,
	DisableEncryptionModal,
	EnableEncryptionModal,
	VerifyPasswordModal,
} from "./ui/encryption-modals";
import type { BackupInfo, RemoteEncryptionManifest } from "./types";
import { YandexApiError } from "./api/yandex-client";
import { UnsupportedHistoricalDataError } from "./compatibility-errors";
import {
	DecisionModal,
	confirmHiddenPatterns,
	confirmHiddenSync,
} from "./ui/decision-modal";
import type { ForceDirection } from "./sync/workflows/force-controller";

type PatternKey = "syncPatterns" | "excludePatterns";

export class YandexDiskSyncSettingTab extends PluginSettingTab {
	plugin: YandexDiskSyncPlugin;
	private backupStatusPromise: Promise<Date | null | undefined> | null = null;
	private lastBackupDate: Date | null | undefined;
	private activityUnsubscribers: (() => void)[] = [];
	private syncButton: ButtonComponent | null = null;
	private authorizationButton: ButtonComponent | null = null;
	private manualAuthorizationButton: ButtonComponent | null = null;
	private forceButtons: {
		button: ButtonComponent;
		direction: ForceDirection;
	}[] = [];
	private controlsEl: HTMLElement | null = null;
	private controls: {
		component: BaseComponent;
		availableWhileBusy: boolean;
		disabled: boolean;
		requiresAuthorization: boolean;
	}[] = [];
	private backupButton: ButtonComponent | null = null;
	private encryptionButton: ButtonComponent | null = null;
	private clearLogsButton: ButtonComponent | null = null;
	private clearingLogs = false;
	private copyLogsButton: ButtonComponent | null = null;
	private openLogsButton: ButtonComponent | null = null;
	private copyingLogs = false;
	private openingLogs = false;
	private encryptionToggle: ToggleComponent | null = null;
	private encryptionSpinner: HTMLElement | null = null;
	private pendingAction = false;
	private patternDraft: Partial<Record<PatternKey, string>> | null = null;
	private patternInputs: HTMLTextAreaElement[] = [];
	private refreshFilters?: () => void;
	private refreshRecovery?: () => void;
	private savingPatterns = false;
	private connectionMethod: "manual" | "oauth" | null = null;
	private renderGeneration = 0;
	private displayed = false;
	private refreshBackupOnRender = true;

	constructor(app: App, plugin: YandexDiskSyncPlugin) {
		super(app, plugin);
		this.plugin = plugin;
		this.plugin.register(() => {
			this.displayed = false;
			this.renderGeneration++;
			this.detachActivity();
		});
	}

	/** Reformat observed backup data locally when only the interface language changes. */
	private async getLastBackupText(refresh = true): Promise<string> {
		if (
			this.plugin.settings.manualSyncRequired ||
			this.plugin.isAuthorizationPending() ||
			!this.plugin.settings.yandexTokenSecret.trim()
		) {
			this.lastBackupDate = undefined;
			return t("settings.backup_unavailable");
		}
		if (refresh && !this.backupStatusPromise) {
			this.backupStatusPromise = this.loadLastBackupDate().finally(() => {
				this.backupStatusPromise = null;
			});
		}
		if (this.backupStatusPromise) {
			this.lastBackupDate = await this.backupStatusPromise;
		}
		return this.lastBackupDate === undefined
			? t("settings.backup_unavailable")
			: (this.lastBackupDate?.toLocaleString(getActiveLanguage()) ??
					t("settings.backup_never"));
	}

	private async loadLastBackupDate(): Promise<Date | null | undefined> {
		try {
			const backups: BackupInfo[] = await this.plugin
				.getBackupManager()
				.listBackups();
			return backups[0]?.created ?? null;
		} catch (error) {
			if (
				!(error instanceof YandexApiError) ||
				(error.status !== 401 && error.status !== 403)
			) {
				logger.debug("Passive backup status is unavailable", { error });
			}
			return undefined;
		}
	}

	hide(): void {
		this.displayed = false;
		this.plugin.setSettingsStatusVisible(false);
		this.detachActivity();
		this.controlsEl = null;
		this.renderGeneration++;
		this.plugin.encryptionStateChangeCallback = null;
		super.hide();
		this.savePatternsOnExit();
	}

	/** A background sync can start while the user is editing. Reopening cancels the wait. */
	private savePatternsOnExit(): void {
		if (
			this.displayed ||
			this.savingPatterns ||
			this.plugin.isPluginUnloaded() ||
			!this.patternDraft
		) {
			return;
		}
		if (
			this.plugin.isConfigurationBusy() ||
			this.plugin.isAuthorizationPending()
		) {
			if (!this.activityUnsubscribers.length) {
				const retry = () =>
					queueMicrotask(() => this.savePatternsOnExit());
				this.activityUnsubscribers = [
					this.plugin.onSyncActivityChange(retry),
					this.plugin.onAuthorizationStateChange(retry),
				];
			}
			return;
		}
		this.detachActivity();
		void this.savePatterns("automatic");
	}

	private explicitPatterns(includes: string[]): string[] {
		return includes
			.filter((rule) =>
				isExplicitHiddenPattern(rule, this.app.vault.configDir),
			)
			.map(normalizePath);
	}

	/** Keep previously declined rules inactive until the user accepts or replaces them. */
	private getPatternPatch(): UserSettingsPatch | null {
		const draft = this.patternDraft;
		if (!draft) {
			return null;
		}
		const patterns = (key: PatternKey) =>
			draft[key]
				?.split("\n")
				.map((line) => line.trim())
				.filter(Boolean) ?? this.plugin.settings[key];
		const patch = {
			syncPatterns: patterns("syncPatterns"),
			excludePatterns: patterns("excludePatterns"),
		};
		const settings = this.plugin.settings;
		if (!prepareSettingsPatch(settings, patch).hasChanges) {
			return null;
		}
		if (settings.hiddenPatternMode !== "explicit") {
			const before = new Set(
				this.explicitPatterns(settings.syncPatterns),
			);
			const after = this.explicitPatterns(patch.syncPatterns);
			if (
				(before.size || after.length) &&
				!after.some((rule) => before.has(rule))
			) {
				return { ...patch, hiddenPatternMode: "explicit" };
			}
		}
		return patch;
	}

	/** Never start a replacement or expose hidden files with stale exclusions. */
	private hasUnappliedPatterns(): boolean {
		if (!this.getPatternPatch()) {
			return false;
		}
		this.plugin.showSettingsNotice(t("settings.patterns_apply_hint"));
		return true;
	}

	/** Resolve both lists first, then publish the final selection in a single save. */
	private async savePatterns(
		mode: SettingsSyncMode,
		change?: Pick<
			UserSettingsPatch,
			"syncHiddenFiles" | "hiddenSyncPromptPending" | "hiddenPatternMode"
		>,
	): Promise<boolean> {
		const patterns = this.getPatternPatch();
		if (!patterns && !change) {
			this.patternDraft = null;
			return true;
		}
		const patch = { ...patterns, ...change };
		const draft = this.patternDraft;
		this.savingPatterns = true;
		try {
			if (this.displayed) {
				this.updateActivity();
			}
			await this.plugin.applySettingsPatch(patch, mode);
			if (this.patternDraft === draft) {
				this.patternDraft = null;
			}
			return !this.plugin.isPluginUnloaded();
		} catch (error) {
			if (this.plugin.isPluginUnloaded()) {
				return false;
			}
			if (prepareSettingsPatch(this.plugin.settings, patch).hasChanges) {
				this.showSaveFailure(error);
			} else if (this.patternDraft === draft) {
				// The automatic sync failed after publication. Its status owns the error.
				this.patternDraft = null;
			}
			return false;
		} finally {
			this.savingPatterns = false;
			if (this.displayed && !this.plugin.isPluginUnloaded()) {
				this.updateActivity();
			}
		}
	}

	private detachActivity(): void {
		this.refreshRecovery = undefined;
		this.refreshFilters = undefined;
		this.patternInputs = [];
		for (const unsubscribe of this.activityUnsubscribers) {
			unsubscribe();
		}
		this.activityUnsubscribers = [];
	}

	/** Retain each control's own admission restrictions while applying activity locks. */
	private trackControl(
		component: BaseComponent,
		availableWhileBusy = false,
		requiresAuthorization = false,
	): void {
		this.controls.push({
			component,
			availableWhileBusy,
			disabled: component.disabled,
			requiresAuthorization,
		});
		this.updateActivity();
	}

	private isActionUnavailable(): boolean {
		return (
			this.savingPatterns ||
			this.pendingAction ||
			this.plugin.isAuthorizationPending() ||
			this.plugin.isConfigurationBusy() ||
			this.plugin.isPluginUnloaded()
		);
	}

	private isRemoteActionUnavailable(): boolean {
		return (
			this.isActionUnavailable() ||
			!this.plugin.settings.yandexTokenSecret.trim()
		);
	}

	/** Update an operation button's label and accessible running state. */
	private setButtonActivity(
		button: ButtonComponent | null,
		active: boolean,
		label: string,
	): void {
		if (!button) {
			return;
		}
		button.setButtonText(label);
		button.buttonEl.setAttribute("aria-busy", String(active));
		button.buttonEl.toggleClass("sync-button-active", active);
	}

	/** Update controls in place so progress never replaces focused settings. */
	private updateActivity(): void {
		const busy = this.isActionUnavailable();
		if (!busy) {
			this.refreshRecovery?.();
		}
		this.refreshFilters?.();
		// Native disabled fields lose focus when a background sync starts.
		for (const input of this.patternInputs) {
			input.readOnly = busy;
		}
		this.controlsEl?.setAttribute("aria-busy", String(busy));
		const manualAuthorized =
			this.plugin.settings.authMethod === "manual" &&
			Boolean(this.plugin.settings.yandexTokenSecret.trim()) &&
			this.plugin.settings.manualAuthorizationConfirmed;
		this.manualAuthorizationButton?.setButtonText(
			t(
				manualAuthorized
					? "settings.auth_logout"
					: "settings.auth_sign_in",
			),
		);
		this.manualAuthorizationButton?.setDisabled(
			busy ||
				this.plugin.settings.authMethod !== "manual" ||
				!this.plugin.settings.yandexTokenSecret.trim(),
		);
		this.authorizationButton?.setDisabled(
			busy ||
				(!(
					this.plugin.settings.authMethod === "oauth" &&
					this.plugin.settings.yandexTokenSecret.trim()
				) &&
					!this.plugin.isAuthorizationAvailable()),
		);
		for (const {
			component,
			availableWhileBusy,
			disabled,
			requiresAuthorization,
		} of this.controls) {
			component.setDisabled(
				disabled ||
					this.plugin.isPluginUnloaded() ||
					(requiresAuthorization &&
						!this.plugin.settings.yandexTokenSecret.trim()) ||
					(!availableWhileBusy && busy),
			);
		}
		const state = this.plugin.getForceSyncController().getState();
		const foreground = this.plugin.getForegroundOperation();
		const checkingConnection = Boolean(this.plugin.getConnectionActivity());
		const fullActive =
			(this.plugin.isFullSyncInProgress() || checkingConnection) &&
			!state?.active &&
			!foreground;
		if (this.syncButton) {
			this.syncButton.setDisabled(
				busy || !this.plugin.settings.yandexTokenSecret.trim(),
			);
			this.syncButton.buttonEl.setAttribute(
				"aria-busy",
				String(fullActive),
			);
			this.syncButton.buttonEl.toggleClass(
				"sync-button-active",
				fullActive,
			);
		}
		for (const { button, direction } of this.forceButtons) {
			const active =
				state?.active === true && state.direction === direction;
			button.setDisabled(busy || this.plugin.isForceSyncUnavailable());
			this.setButtonActivity(
				button,
				active,
				t(
					active
						? "settings.operation_in_progress"
						: direction === "from_local"
							? "settings.force_sync_from_local_button"
							: "settings.force_sync_from_remote_button",
				),
			);
		}
		const passwordChange =
			this.plugin.isEncryptionPasswordChangeInProgress();
		this.encryptionToggle?.toggleEl.setAttribute(
			"aria-busy",
			String(foreground === "encryption" && !passwordChange),
		);
		if (this.encryptionSpinner) {
			this.encryptionSpinner.hidden =
				foreground !== "encryption" || passwordChange;
		}
		this.setButtonActivity(
			this.backupButton,
			foreground === "backup",
			t(
				foreground === "backup"
					? "settings.backup_in_progress"
					: "settings.backup_button",
			),
		);
		this.setButtonActivity(
			this.encryptionButton,
			passwordChange,
			t(
				passwordChange
					? "settings.operation_in_progress"
					: "settings.encryption_change_password",
			),
		);
		for (const [button, active] of [
			[this.clearLogsButton, this.clearingLogs],
			[this.copyLogsButton, this.copyingLogs],
			[this.openLogsButton, this.openingLogs],
		] as const) {
			button?.setDisabled(active || this.plugin.isPluginUnloaded());
		}
	}

	/** Keep one settings flow alive across its dialogs; recheck context after each prompt. */
	private async runSettingsAction(
		action: (isCurrent: () => boolean) => Promise<void>,
	): Promise<void> {
		if (this.isActionUnavailable()) {
			return;
		}
		const generation = this.renderGeneration;
		const configuration = this.plugin
			.getBackupManager()
			.getConfigurationGeneration();
		this.pendingAction = true;
		this.updateActivity();
		const isCurrent = () =>
			this.displayed &&
			generation === this.renderGeneration &&
			!this.plugin.isPluginUnloaded() &&
			!this.plugin.isConfigurationBusy() &&
			configuration ===
				this.plugin.getBackupManager().getConfigurationGeneration();
		try {
			await action(isCurrent);
		} catch (error) {
			if (
				this.displayed &&
				generation === this.renderGeneration &&
				!this.plugin.isPluginUnloaded()
			) {
				this.plugin.showSettingsNotice(
					formatOperationFailure(
						createSyncFailure(error, {
							stage: "preflight",
							action: "local",
						}).summary,
					),
				);
			}
		} finally {
			this.pendingAction = false;
			this.updateActivity();
		}
	}

	private async applyDraft(patch: UserSettingsPatch): Promise<void> {
		const generation = this.renderGeneration;
		try {
			await this.plugin.applySettingsPatch(patch);
		} catch (error) {
			if (
				this.plugin.isPluginUnloaded() ||
				!this.displayed ||
				generation !== this.renderGeneration
			) {
				return;
			}
			this.showSaveFailure(error);
			this.renderSettings(patch.language === undefined);
		}
	}

	/** A filter save can fail after Obsidian has removed the settings notice. */
	private showSaveFailure(error: unknown): void {
		const message = formatOperationFailure(
			createSyncFailure(error, {
				stage: "persisting",
				action: "local",
			}).summary,
		);
		if (this.displayed) {
			this.plugin.showSettingsNotice(message);
		} else {
			new Notice(message);
		}
	}

	private async enableEncryptionFlow(
		isCurrent: () => boolean,
	): Promise<void> {
		let remoteManifest: RemoteEncryptionManifest | null = null;
		try {
			remoteManifest = await this.plugin.getRemoteEncryptionManifest();
		} catch (error) {
			if (!isCurrent()) {
				return;
			}
			this.plugin.showSettingsNotice(
				error instanceof UnsupportedHistoricalDataError
					? t("notice.unsupported_historical_data")
					: formatOperationFailure(
							createSyncFailure(error, {
								stage: "preflight",
								action: "read",
							}).summary,
						),
			);
			return;
		}

		if (!isCurrent()) {
			return;
		}
		if (remoteManifest) {
			const password = await this.promptConnectEncryptionPassword();
			if (!password || !isCurrent()) {
				return;
			}

			try {
				await this.plugin.connectToRemoteEncryption(
					password,
					remoteManifest,
				);
			} catch {
				// The shared status owns operation progress and errors.
			}
			return;
		}

		const password = await this.promptNewEncryptionPassword();
		if (!password || !isCurrent()) {
			return;
		}

		try {
			await this.plugin.enableEncryption(password);
		} catch {
			// The shared status owns operation progress and errors.
		}
	}

	private async disableEncryptionFlow(
		isCurrent: () => boolean,
	): Promise<void> {
		const currentPassword = await this.promptCurrentEncryptionPassword();
		if (!currentPassword || !isCurrent()) {
			return;
		}

		const confirmed = await new Promise<boolean>((resolve) => {
			new DisableEncryptionModal(this.app, resolve).open();
		});
		if (!confirmed || !isCurrent()) {
			return;
		}

		try {
			await this.plugin.disableEncryption({ reuploadPlaintext: true });
		} catch {
			// The shared status owns operation progress and errors.
		}
	}

	private async promptNewEncryptionPassword(): Promise<string | null> {
		return await new Promise<string | null>((resolve) => {
			new EnableEncryptionModal(this.app, resolve).open();
		});
	}

	private async promptConnectEncryptionPassword(): Promise<string | null> {
		return await new Promise<string | null>((resolve) => {
			new ConnectEncryptedVaultModal(
				this.app,
				resolve,
				t("modal.encryption_connect_title"),
				t("modal.encryption_connect_desc"),
				t("modal.encryption_connect_button"),
			).open();
		});
	}

	private async promptCurrentEncryptionPassword(): Promise<string | null> {
		return await new Promise<string | null>((resolve) => {
			new VerifyPasswordModal(this.app, resolve, async (pw) =>
				this.plugin.verifyEncryptionPassword(pw),
			).open();
		});
	}

	/** Render local log actions and read their copy count only on hover or focus. */
	private renderLogActions(logActions: Setting, generation: number): void {
		const isLogActionCurrent = () =>
			this.displayed &&
			generation === this.renderGeneration &&
			!this.plugin.isPluginUnloaded();
		logActions.setClass("sync-log-actions");
		const updateCopyTooltip = (details: string) => {
			if (this.copyLogsButton && isLogActionCurrent()) {
				setTooltip(
					this.copyLogsButton.buttonEl,
					`${t("settings.copy_logs_button")}: ${details}`,
					{ placement: "top" },
				);
			}
		};
		let tooltipGeneration = 0;
		const updateCopyCount = (count: number) => {
			updateCopyTooltip(
				t("settings.copy_logs_desc", { count, limit: LOG_COPY_LIMIT }),
			);
		};
		logActions.addButton((button) => {
			this.copyLogsButton = button.setButtonText(
				t("settings.copy_logs_button"),
			);
			setTooltip(button.buttonEl, t("settings.copy_logs_button"), {
				placement: "top",
			});
			this.trackControl(button, true);
			button.onClick(async () => {
				if (this.copyingLogs || !isLogActionCurrent()) {
					return;
				}
				this.copyingLogs = true;
				this.updateActivity();
				try {
					const win =
						logActions.settingEl.ownerDocument.defaultView ??
						window;
					const count = await copyLogTail(
						win,
						() => logger.getLogContents(),
						isLogActionCurrent,
					);
					if (count !== null && isLogActionCurrent()) {
						tooltipGeneration++;
						updateCopyCount(count);
						this.plugin.showSettingsNotice(
							count === 0
								? t("status.actions.logs_empty")
								: t("notice.logs_copied_count", { count }),
						);
					}
				} catch {
					if (isLogActionCurrent()) {
						this.plugin.showSettingsNotice(
							t("status.actions.copy_failed"),
						);
					}
				} finally {
					this.copyingLogs = false;
					if (!this.plugin.isPluginUnloaded()) {
						this.updateActivity();
					}
				}
			});
		});
		let countRead: Promise<void> | null = null;
		const refreshLogCount = () => {
			if (!isLogActionCurrent() || countRead) {
				return;
			}
			const currentTooltip = tooltipGeneration;
			updateCopyTooltip(t("settings.logs_loading"));
			countRead = logger
				.getLogContents()
				.then(
					(content) => {
						if (currentTooltip === tooltipGeneration) {
							updateCopyCount(
								content.trim()
									? Math.min(content.length, LOG_COPY_LIMIT)
									: 0,
							);
						}
					},
					() => {
						if (currentTooltip === tooltipGeneration) {
							updateCopyTooltip(t("settings.logs_unavailable"));
						}
					},
				)
				.finally(() => {
					countRead = null;
				});
		};
		this.copyLogsButton?.buttonEl.addEventListener(
			"mouseenter",
			refreshLogCount,
		);
		this.copyLogsButton?.buttonEl.addEventListener(
			"focus",
			refreshLogCount,
		);

		logActions.addButton((button) => {
			this.openLogsButton = button.setButtonText(
				t("settings.open_logs_button"),
			);
			this.trackControl(button, true);
			button.onClick(async () => {
				if (this.openingLogs || !isLogActionCurrent()) {
					return;
				}
				this.openingLogs = true;
				this.updateActivity();
				try {
					await openLogFile(this.app, isLogActionCurrent, (message) =>
						this.plugin.showSettingsNotice(message),
					);
				} finally {
					this.openingLogs = false;
					if (!this.plugin.isPluginUnloaded()) {
						this.updateActivity();
					}
				}
			});
		});

		logActions.addButton((button) =>
			button
				.setButtonText(t("settings.clear_logs_button"))
				.setDestructive()
				.setCta()
				.then((control) => {
					this.clearLogsButton = control;
					this.trackControl(control, true);
				})
				.onClick(async () => {
					if (this.clearingLogs || !isLogActionCurrent()) {
						return;
					}
					this.clearingLogs = true;
					this.updateActivity();
					try {
						const cleared = await clearLogsWithConfirmation(
							this.app,
							isLogActionCurrent,
							(message) =>
								this.plugin.showSettingsNotice(message),
						);
						if (cleared && isLogActionCurrent()) {
							tooltipGeneration++;
							updateCopyCount(0);
						}
					} finally {
						this.clearingLogs = false;
						if (!this.plugin.isPluginUnloaded()) {
							this.updateActivity();
						}
					}
				}),
		);

		for (const [button, icon] of [
			[this.copyLogsButton, "copy"],
			[this.openLogsButton, "external-link"],
			[this.clearLogsButton, "trash-2"],
		] as const) {
			if (!button) {
				continue;
			}
			const label = button.buttonEl.textContent ?? "";
			button.buttonEl.empty();
			const iconEl = button.buttonEl.createSpan({
				cls: "sync-log-button-icon",
				attr: { "aria-hidden": "true" },
			});
			setIcon(iconEl, icon);
			button.buttonEl.createSpan({
				text: label,
			});
		}
	}

	/** Describe native groups and rows without creating controls or starting I/O. */
	getSettingDefinitions(): SettingDefinitionItem[] {
		const group = (
			heading: string | undefined,
			items: SettingDefinitionRender[],
			cls = "",
		): SettingDefinitionGroup => ({
			type: "group",
			heading: heading ? t(heading) : undefined,
			cls: ["yds-settings-group", cls].filter(Boolean).join(" "),
			items,
		});

		return [
			group(undefined, this.getPresentationSettings()),
			group(
				"settings.connection_section",
				this.getConnectionSettings(),
				"sync-connection-group",
			),
			group(
				"settings.automatic_sync_section",
				this.getAutomaticSyncSettings(),
			),
			group("settings.force_sync_section", [
				this.defineSetting(
					"settings.force_sync_section",
					(setting) => this.renderForceSettings(setting),
					[
						"settings.force_sync_from_local_button",
						"settings.force_sync_from_remote_button",
					],
				),
			]),
			group("settings.encryption_section", this.getEncryptionSettings()),
			group("settings.file_filters_section", this.getFilterSettings()),
			group(
				"settings.logging_section",
				this.getLoggingSettings(),
				"sync-diagnostic-controls",
			),
			group("settings.backup_section", [
				this.defineSetting(
					"settings.backup_section",
					(setting) => {
						void this.renderBackupSettings(
							setting,
							this.renderGeneration,
							this.refreshBackupOnRender,
						);
					},
					["settings.backup_button", "settings.backup_show_all"],
				),
			]),
			group("settings.information_section", [
				this.defineSetting(
					"settings.device_id",
					(setting) => this.renderInformationSettings(setting),
					["settings.information_section"],
				),
			]),
		];
	}

	private defineSetting(
		name: string,
		render: (setting: Setting) => void,
		aliases: string[] = [],
	): SettingDefinitionRender {
		return {
			name: t(name),
			aliases: aliases.map((alias) => t(alias)),
			render,
		};
	}

	private renderSettings(refreshBackup = true): void {
		if (!this.displayed) {
			return;
		}
		this.refreshBackupOnRender = refreshBackup;
		try {
			this.update();
		} finally {
			this.refreshBackupOnRender = true;
		}
	}

	/** Reset live control references before Obsidian renders the settings sections. */
	private prepareSettingsRender(): void {
		const wasDisplayed = this.displayed;
		this.displayed = true;
		this.detachActivity();
		this.renderGeneration++;
		this.syncButton = null;
		this.authorizationButton = null;
		this.manualAuthorizationButton = null;
		this.backupButton = null;
		this.encryptionButton = null;
		this.clearLogsButton = null;
		this.copyLogsButton = null;
		this.openLogsButton = null;
		this.encryptionToggle = null;
		this.encryptionSpinner = null;
		this.controls = [];
		this.forceButtons = [];
		this.plugin.encryptionStateChangeCallback = () => {
			this.renderSettings();
		};
		const { containerEl } = this;
		this.controlsEl = containerEl;
		if (!wasDisplayed) {
			this.plugin.setSettingsStatusVisible(true, containerEl);
		}
		const generation = this.renderGeneration;
		// Obsidian reconciles the tab's direct children after the row callbacks.
		queueMicrotask(() => {
			if (this.displayed && generation === this.renderGeneration) {
				this.plugin.attachSettingsNotices(containerEl);
			}
		});
		// Guard stale native/custom events as well as disabling each Obsidian component.
		const events = ["click", "keydown", "input", "change"];
		const guard = (event: Event) => {
			const target = event.target as Node | null;
			if (
				!this.isActionUnavailable() ||
				!target?.instanceOf(Element) ||
				!target.closest(".yds-settings-group") ||
				target.closest(
					".sync-diagnostic-controls, .sync-auth-controls, .sync-presentation-controls",
				)
			) {
				return;
			}
			if (
				event.type === "keydown" &&
				(event as KeyboardEvent).key === "Tab"
			) {
				return;
			}
			event.preventDefault();
			event.stopImmediatePropagation();
		};
		for (const event of events) {
			containerEl.addEventListener(event, guard, true);
		}
		this.activityUnsubscribers = [
			() => {
				for (const event of events) {
					containerEl.removeEventListener(event, guard, true);
				}
			},
			this.plugin.onSyncActivityChange(() => this.updateActivity()),
			this.plugin.onAuthorizationStateChange(() =>
				this.renderSettings(false),
			),
		];
		this.updateActivity();
	}

	private getPresentationSettings(): SettingDefinitionRender[] {
		return [
			this.defineSetting("settings.language", (setting) => {
				this.prepareSettingsRender();
				setting
					.setDesc(t("settings.language_desc"))
					.addDropdown((dropdown) => {
						dropdown.addOption(
							"system",
							t("settings.language_system"),
						);
						for (const [code, label] of Object.entries(
							LANGUAGE_NAMES,
						)) {
							dropdown.addOption(code, label);
						}
						dropdown.setValue(this.plugin.settings.language);
						this.trackControl(dropdown);
						dropdown.onChange(async (value) => {
							if (this.isActionUnavailable()) {
								return;
							}
							await this.applyDraft({
								language: normalizeLanguagePreference(value),
							});
							if (!this.plugin.isPluginUnloaded()) {
								this.renderSettings(false);
							}
						});
					});
			}),
			this.defineSetting("settings.show_sync_indicator", (setting) => {
				const migrationPending = this.plugin.isStableMigrationPending();
				setting.addToggle((toggle) =>
					toggle
						.setValue(this.plugin.settings.showSyncIndicator)
						.setDisabled(migrationPending)
						.then((control) => this.trackControl(control, true))
						.onChange(async (value) => {
							if (this.plugin.isPluginUnloaded()) {
								return;
							}
							await this.applyDraft({ showSyncIndicator: value });
						}),
				);
				setting.settingEl.addClass("sync-presentation-controls");
			}),
		];
	}

	private getConnectionSettings(): SettingDefinitionRender[] {
		return [
			this.defineSetting(
				"settings.remote_path",
				(setting) => {
					setting.addText((control) => {
						control
							.setPlaceholder(
								t("settings.remote_path_placeholder"),
							)
							.setValue(this.plugin.settings.remotePath);
						control.inputEl.setAttribute(
							"aria-label",
							t("settings.remote_path"),
						);
						this.trackControl(control);
						control.onChange(async (value) => {
							if (this.isActionUnavailable()) {
								return;
							}
							await this.applyDraft({ remotePath: value });
						});
					});
				},
				["settings.connection_section"],
			),
			this.defineSetting("settings.auth_method", (setting) => {
				const connectionMethod =
					this.connectionMethod ?? this.plugin.settings.authMethod;
				setting.addDropdown((control) => {
					control.addOption("oauth", t("settings.auth_oauth"));
					control.addOption("manual", t("settings.auth_manual"));
					control.setValue(connectionMethod);
					this.trackControl(control);
					control.onChange((value) => {
						if (this.isActionUnavailable()) {
							return;
						}
						this.connectionMethod =
							value === "manual" ? "manual" : "oauth";
						this.renderSettings(false);
					});
				});
			}),
			this.defineSetting(
				"settings.auth_sign_in",
				(setting) => {
					setting.setName("");
					this.renderConnectionAuthorization(setting);
				},
				[
					"settings.auth_logout",
					"settings.client_id",
					"settings.oauth_token",
				],
			),
			this.defineSetting("settings.sync_button", (setting) => {
				setting.setName("");
				this.renderSyncButton(setting);
			}),
		];
	}

	/** Render the selected authorization form without changing the surrounding row layout. */
	private renderConnectionAuthorization(oauthSetting: Setting): void {
		const connectionMethod =
			this.connectionMethod ?? this.plugin.settings.authMethod;
		oauthSetting.setClass("sync-connection-actions");
		oauthSetting.settingEl.toggleClass(
			"sync-manual-auth-row",
			connectionMethod === "manual",
		);
		const descEl = oauthSetting.descEl;
		descEl.empty();
		if (connectionMethod === "manual") {
			const instructionDiv = descEl.createDiv({
				cls: "oauth-instruction",
			});
			instructionDiv.createDiv({
				text: t("settings.oauth_instruction_1"),
			});
			instructionDiv.createDiv({
				text: t("settings.oauth_instruction_2"),
			});
			instructionDiv.createDiv({
				text: t("settings.oauth_instruction_3"),
			});
			instructionDiv.createDiv({
				text: t("settings.oauth_instruction_4"),
			});
			instructionDiv.createDiv({
				text: t("settings.oauth_instruction_5"),
			});
			instructionDiv.createDiv({
				text: t("settings.oauth_instruction_6"),
			});
			instructionDiv.createDiv({
				text: t("settings.oauth_instruction_7"),
			});
			instructionDiv.createDiv({
				text: t("settings.oauth_instruction_8"),
			});
		}

		const controlEl = oauthSetting.controlEl;

		if (connectionMethod === "oauth") {
			this.renderOAuthConnection(oauthSetting);
		} else {
			new ButtonComponent(controlEl)
				.setButtonText(t("settings.manage_clients"))
				.setCta()
				.then((control) => this.trackControl(control))
				.onClick(() => {
					if (this.isActionUnavailable()) {
						return;
					}
					controlEl.win.open("https://oauth.yandex.ru/", "_blank");
				});

			controlEl.createEl("label", { text: t("settings.client_id") });
			new TextComponent(controlEl)
				.setPlaceholder(t("settings.client_id_placeholder"))
				.setValue(this.plugin.settings.clientId)
				.then((control) => this.trackControl(control))
				.onChange(async (value) => {
					if (this.isActionUnavailable()) {
						return;
					}
					await this.applyDraft({ clientId: value });
					this.renderSettings();
				});

			new ButtonComponent(controlEl)
				.setButtonText(t("settings.get_token"))
				.setDisabled(!this.plugin.settings.clientId?.trim())
				.then((control) => this.trackControl(control))
				.onClick(() => {
					if (this.isActionUnavailable()) {
						return;
					}
					const clientId = this.plugin.settings.clientId?.trim();
					if (clientId) {
						const authUrl = `https://oauth.yandex.ru/authorize?response_type=token&client_id=${encodeURIComponent(clientId)}`;
						controlEl.win.open(authUrl, "_blank");
					}
				});

			controlEl.createEl("label", { text: t("settings.oauth_token") });
			new TextComponent(controlEl)
				.then((control) => {
					control.inputEl.type = "password";
					control.inputEl.autocomplete = "off";
					control.inputEl.spellcheck = false;
					control.inputEl.setAttribute("autocapitalize", "off");
					control.inputEl.setAttribute("autocorrect", "off");
				})
				.setPlaceholder(t("settings.oauth_token_placeholder"))
				.setValue(
					this.plugin.settings.authMethod === "manual"
						? this.plugin.settings.yandexTokenSecret
						: "",
				)
				.then((control) => this.trackControl(control))
				.onChange(async (value) => {
					if (this.isActionUnavailable()) {
						return;
					}
					await this.applyDraft({ yandexTokenSecret: value });
					this.updateActivity();
				});
			this.manualAuthorizationButton = new ButtonComponent(
				controlEl,
			).onClick(async () => {
				if (
					this.plugin.settings.authMethod !== "manual" ||
					this.isRemoteActionUnavailable()
				) {
					return;
				}
				if (!this.plugin.settings.manualAuthorizationConfirmed) {
					await this.runSettingsAction(() =>
						this.plugin.confirmManualAuthorization(),
					);
				} else {
					await this.signOut();
				}
			});
			this.updateActivity();
		}
	}

	private renderSyncButton(syncSetting: Setting): void {
		syncSetting.setClass("sync-connection-actions");
		syncSetting.settingEl.toggleClass(
			"authorization-pending-hidden",
			this.isAuthorizationFlowActive(),
		);
		this.syncButton = new ButtonComponent(syncSetting.controlEl).setCta();
		this.syncButton.buttonEl.addClass("connection-sync-button");
		this.syncButton.buttonEl.setAttribute(
			"aria-label",
			t("settings.sync_button"),
		);
		this.syncButton.buttonEl.createSpan({
			cls: "connection-sync-button-label",
			text: t("settings.sync_button"),
		});
		this.trackControl(this.syncButton);
		this.syncButton.onClick(() => {
			void this.runFullSyncFromSettings();
		});
		this.updateActivity();
	}

	private getAutomaticSyncSettings(): SettingDefinitionRender[] {
		return [
			this.defineSetting(
				"settings.realtime_sync",
				(setting) => {
					setting
						.setDesc(t("settings.realtime_sync_desc"))
						.addToggle((toggle) =>
							toggle
								.setValue(
									this.plugin.settings.enableRealtimeSync,
								)
								.then((control) => this.trackControl(control))
								.onChange(async (value) => {
									if (this.isActionUnavailable()) {
										return;
									}
									await this.applyDraft({
										enableRealtimeSync: value,
									});
								}),
						);
				},
				["settings.automatic_sync_section"],
			),
			this.defineSetting("settings.full_sync_interval", (setting) => {
				setting
					.setDesc(t("settings.full_sync_interval_desc"))
					.addSlider((slider) =>
						slider
							.setLimits(0, 60, 1)
							.setValue(this.plugin.settings.syncInterval)
							.then((control) => this.trackControl(control))
							.onChange(async (value) => {
								if (this.isActionUnavailable()) {
									return;
								}
								await this.applyDraft({ syncInterval: value });
							}),
					);
			}),
			this.defineSetting("settings.sync_delay", (setting) => {
				setting
					.setDesc(t("settings.sync_delay_desc"))
					.addSlider((slider) =>
						slider
							.setLimits(500, 10000, 500)
							.setValue(this.plugin.settings.debounceDelay)
							.then((control) => this.trackControl(control))
							.onChange(async (value) => {
								if (this.isActionUnavailable()) {
									return;
								}
								await this.applyDraft({ debounceDelay: value });
							}),
					);
			}),
			this.defineSetting("settings.max_concurrency", (setting) => {
				setting
					.setDesc(t("settings.max_concurrency_desc"))
					.addSlider((slider) =>
						slider
							.setLimits(1, 40, 1)
							.setValue(this.plugin.settings.maxConcurrency)
							.then((control) => this.trackControl(control))
							.onChange(async (value) => {
								if (this.isActionUnavailable()) {
									return;
								}
								await this.applyDraft({
									maxConcurrency: value,
								});
							}),
					);
			}),
		];
	}

	private renderForceSettings(setting: Setting): void {
		setting
			.setName("")
			.setClass("sync-stacked-actions")
			.setDesc(t("settings.force_sync_desc"))
			.addButton((button) => {
				this.forceButtons.push({ button, direction: "from_local" });
				return button
					.setButtonText(t("settings.force_sync_from_local_button"))
					.setCta()
					.then((control) => this.trackControl(control))
					.onClick(() => {
						if (
							this.isRemoteActionUnavailable() ||
							this.hasUnappliedPatterns()
						) {
							return;
						}
						void this.plugin.runForceSyncFromLocal();
					});
			})
			.addButton((button) => {
				this.forceButtons.push({ button, direction: "from_remote" });
				return button
					.setButtonText(t("settings.force_sync_from_remote_button"))
					.setCta()
					.then((control) => this.trackControl(control))
					.onClick(() => {
						if (
							this.isRemoteActionUnavailable() ||
							this.hasUnappliedPatterns()
						) {
							return;
						}
						void this.plugin.runForceSyncFromRemote();
					});
			});
		this.updateActivity();
	}

	private getEncryptionSettings(): SettingDefinitionRender[] {
		return [
			this.defineSetting(
				"settings.encryption_info_title",
				(setting) => {
					setting.setDesc(t("settings.encryption_info_how"));

					setting.descEl.createEl("p", {
						text: t("settings.encryption_info_warning"),
						cls: "encryption-info-warning",
					});

					setting.descEl.createEl("p", {
						text: t("settings.encryption_info_password"),
					});
					if (this.plugin.isStableMigrationPending()) {
						setting.descEl.createEl("p", {
							text: t("settings.migration_features_locked"),
							cls: "encryption-info-warning",
						});
					}
				},
				["settings.encryption_section"],
			),
			this.defineSetting("settings.encryption_desc", (setting) => {
				const migrationPending = this.plugin.isStableMigrationPending();
				setting.addToggle((toggle) => {
					this.encryptionToggle = toggle;
					this.encryptionSpinner =
						toggle.toggleEl.parentElement!.createSpan({
							cls: "encryption-toggle-spinner",
						});
					this.encryptionSpinner.hidden = true;
					return toggle
						.setValue(this.plugin.settings.enableEncryption)
						.setDisabled(migrationPending)
						.then((control) =>
							this.trackControl(control, false, true),
						)
						.onChange(async (value) => {
							toggle.setValue(
								this.plugin.settings.enableEncryption,
							);
							if (
								this.isRemoteActionUnavailable() ||
								this.hasUnappliedPatterns()
							) {
								return;
							}
							await this.runSettingsAction(async (isCurrent) => {
								try {
									if (
										value &&
										!this.plugin.settings.enableEncryption
									) {
										await this.enableEncryptionFlow(
											isCurrent,
										);
									} else if (
										!value &&
										this.plugin.settings.enableEncryption
									) {
										await this.disableEncryptionFlow(
											isCurrent,
										);
									}
								} finally {
									toggle.setValue(
										this.plugin.settings.enableEncryption,
									);
								}
							});
						});
				});
			}),
			{
				...this.defineSetting(
					"settings.encryption_change_password",
					(setting) => {
						setting
							.setName("")
							.setClass("sync-settings-button-row")
							.setDesc(t("settings.encryption_status_active"))
							.addButton((button) =>
								button
									.setButtonText(
										t(
											"settings.encryption_change_password",
										),
									)
									.then((control) => {
										this.encryptionButton = control;
										this.trackControl(control, false, true);
									})
									.onClick(async () => {
										if (
											this.isRemoteActionUnavailable() ||
											this.hasUnappliedPatterns()
										) {
											return;
										}
										await this.runSettingsAction(
											async (isCurrent) => {
												const currentPassword =
													await this.promptCurrentEncryptionPassword();
												if (
													!currentPassword ||
													!isCurrent()
												) {
													return;
												}
												const password =
													await new Promise<
														string | null
													>((resolve) =>
														new ChangePasswordModal(
															this.app,
															resolve,
														).open(),
													);
												if (!password || !isCurrent()) {
													return;
												}
												try {
													await this.plugin.rotateEncryptionPassword(
														password,
													);
												} catch {
													// The shared status owns operation progress and errors.
												}
											},
										);
									}),
							);
					},
				),
				visible: () => this.plugin.settings.enableEncryption,
			},
		];
	}

	private async confirmRecoveryAction(
		id: string,
		kind: "restore" | "retire",
	): Promise<void> {
		if (this.hasUnappliedPatterns()) {
			return;
		}
		const label = t(kind === "restore" ? "force.restore" : "force.retire");
		await this.runSettingsAction(async (current) => {
			const choice = await new Promise<"yes" | null>((resolve) =>
				new DecisionModal<"yes" | null>(
					this.app,
					label,
					t(
						kind === "restore"
							? "force.restore_confirm"
							: "force.retire_confirm",
					),
					[
						{ label, value: "yes", warning: true },
						{ label: t("force.epoch_later"), value: null },
					],
					null,
					resolve,
				).open(),
			);
			if (!choice || !current()) {
				return;
			}
			if (kind === "restore") {
				const previous = this.plugin.settings;
				await this.plugin.restorePendingForceSelection(id, current);
				if (this.plugin.settings !== previous) {
					// Whitespace-only edits still describe the old selection.
					this.patternDraft = null;
					this.renderSettings(false);
				}
			} else {
				await this.plugin.retireSupersededForce(id);
			}
		});
	}

	/** Keep the row mounted so a new or resolved receipt never rebuilds the tab. */
	private renderRecoverySettings(setting: Setting): void {
		let pending: ReturnType<YandexDiskSyncPlugin["getRecoveryStatus"]>;
		const review = async (receive: boolean) => {
			if (receive && this.hasUnappliedPatterns()) {
				return;
			}
			await this.runSettingsAction(() =>
				this.plugin.reviewPendingUploads(receive),
			);
		};
		const action = (label: string, click: () => Promise<void>) => {
			const button = new ButtonComponent(setting.controlEl)
				.setButtonText(t(label))
				.onClick(click);
			this.trackControl(button, false, true);
			return button.buttonEl;
		};
		action("force.check_again", async () => {
			if (pending?.uploadCount) {
				await review(false);
			} else if (pending) {
				await this.runFullSyncFromSettings();
			}
		});
		const receive = action("uploads.receive", async () => {
			if (pending?.canReceiveNew) {
				await review(true);
			}
		});
		const restore = action("force.restore", async () => {
			if (pending?.restoreId) {
				await this.confirmRecoveryAction(pending.restoreId, "restore");
			}
		});
		const retire = action("force.retire", async () => {
			if (pending?.id) {
				await this.confirmRecoveryAction(pending.id, "retire");
			}
		});
		this.refreshRecovery = () => {
			const previous = pending;
			pending = this.plugin.getRecoveryStatus();
			setting.settingEl.toggle(Boolean(pending));
			if (pending && pending.message !== previous?.message) {
				setting.setDesc(pending.message);
			}
			receive.toggle(Boolean(pending?.canReceiveNew));
			restore.toggle(Boolean(pending?.restoreId));
			retire.toggle(Boolean(pending?.id));
		};
		this.refreshRecovery();
	}

	private getFilterSettings(): SettingDefinitionRender[] {
		return [
			this.defineSetting("force.check_again", (setting) =>
				this.renderRecoverySettings(setting),
			),
			this.defineSetting("settings.include_patterns", (setting) => {
				setting.setDesc(t("settings.include_patterns_desc"));
				this.renderPatternField(
					setting,
					"syncPatterns",
					t("settings.include_patterns_placeholder"),
				);
			}),
			this.defineSetting("settings.exclude_patterns", (setting) => {
				setting.setDesc(t("settings.exclude_patterns_desc"));
				setting.descEl.createEl("p", {
					text: t("settings.patterns_apply_hint"),
				});
				this.renderPatternField(
					setting,
					"excludePatterns",
					t("settings.exclude_patterns_placeholder"),
				);
			}),
			this.defineSetting(
				"settings.sync_hidden",
				(setting) => this.renderHiddenFilter(setting),
				["settings.file_filters_section"],
			),
		];
	}

	/** Explain the effect of the draft without inspecting vault contents. */
	private renderHiddenFilter(setting: Setting): void {
		const generation = this.renderGeneration;
		setting.setDesc(t("settings.sync_hidden_desc"));
		setting.descEl.addClass("yd-hidden-filter");
		const pending = setting.descEl.createDiv({
			attr: { role: "status" },
		});
		const summary = setting.descEl.createDiv();
		const activate = new ButtonComponent(setting.descEl)
			.setButtonText(t("settings.hidden_pattern_apply"))
			.onClick(async () => {
				if (!this.displayed || generation !== this.renderGeneration) {
					return;
				}
				await this.runSettingsAction(async (current) => {
					const draft = this.patternDraft;
					if (
						(await confirmHiddenPatterns(this.app)) &&
						current() &&
						!this.plugin.isAuthorizationPending() &&
						draft === this.patternDraft
					) {
						await this.savePatterns("automatic", {
							hiddenPatternMode: "explicit",
						});
					}
				});
			});
		this.trackControl(activate);
		setting.addToggle((toggle) => {
			// Publication may precede a long sync. Refresh on publication, not every progress event.
			let lastSettings: typeof this.plugin.settings | undefined;
			let lastDraft: typeof this.patternDraft;
			this.refreshFilters = () => {
				const settings = this.plugin.settings;
				if (
					lastSettings === settings &&
					lastDraft === this.patternDraft
				) {
					return;
				}
				lastSettings = settings;
				lastDraft = this.patternDraft;
				toggle.setValue(settings.syncHiddenFiles);
				const patch = this.getPatternPatch();
				if (Boolean(patch) !== Boolean(pending.textContent)) {
					pending.setText(
						patch ? t("settings.patterns_unsaved") : "",
					);
				}
				const rules = this.explicitPatterns(
					patch?.syncPatterns ?? settings.syncPatterns,
				);
				const legacy =
					(patch?.hiddenPatternMode ?? settings.hiddenPatternMode) !==
					"explicit";
				activate.buttonEl.toggle(legacy && rules.length > 0);
				const first = rules[0];
				if (!first) {
					summary.empty();
					return;
				}
				const pattern =
					first.length > 36 ? first.slice(0, 35) + "…" : first;
				const label =
					rules.length > 1
						? pattern + " (+" + (rules.length - 1) + ")"
						: pattern;
				const key = legacy
					? "settings.hidden_pattern_legacy"
					: patch
						? "settings.hidden_pattern_draft"
						: "settings.hidden_pattern_active";
				const broad = rules.some(
					(rule) => rule === ".*/**" || rule === ".*",
				);
				summary.setText(
					t(key, { pattern: label }) +
						(broad && !legacy
							? " " + t("settings.hidden_pattern_broad")
							: ""),
				);
			};
			this.refreshFilters();
			this.trackControl(toggle);
			toggle.onChange(async (value) => {
				toggle.setValue(this.plugin.settings.syncHiddenFiles);
				if (!this.displayed || generation !== this.renderGeneration) {
					return;
				}
				await this.runSettingsAction(async (current) => {
					const draft = this.patternDraft;
					if (
						value &&
						!(await confirmHiddenSync(
							this.app,
							false,
							Boolean(this.getPatternPatch()),
						))
					) {
						return;
					}
					if (
						current() &&
						!this.plugin.isAuthorizationPending() &&
						draft === this.patternDraft
					) {
						await this.savePatterns("automatic", {
							syncHiddenFiles: value,
							hiddenSyncPromptPending: false,
						});
					}
				});
			});
		});
	}

	/** Keep raw text across settings renders without exposing partial globs to sync. */
	private renderPatternField(
		setting: Setting,
		key: PatternKey,
		placeholder: string,
	): void {
		const generation = this.renderGeneration;
		setting.addTextArea((control) => {
			control
				.setPlaceholder(placeholder)
				.setValue(
					this.patternDraft?.[key] ??
						this.plugin.settings[key].join("\n"),
				)
				.onChange((value) => {
					if (
						this.displayed &&
						generation === this.renderGeneration &&
						!this.isActionUnavailable()
					) {
						this.patternDraft = {
							...this.patternDraft,
							[key]: value,
						};
						this.refreshFilters?.();
					}
				});
			control.inputEl.rows = 4;
			control.inputEl.cols = 30;
			this.patternInputs.push(control.inputEl);
			control.inputEl.readOnly = this.isActionUnavailable();
		});
	}

	private getLoggingSettings(): SettingDefinitionRender[] {
		return [
			this.defineSetting(
				"settings.enable_debug_logging",
				(setting) => {
					const migrationPending =
						this.plugin.isStableMigrationPending();
					setting
						.setDesc(t("settings.enable_debug_logging_desc"))
						.addToggle((toggle) =>
							toggle
								.setValue(
									this.plugin.settings.enableDebugLogging,
								)
								.setDisabled(migrationPending)
								.then((control) =>
									this.trackControl(control, true),
								)
								.onChange(async (value) => {
									if (this.plugin.isPluginUnloaded()) {
										return;
									}
									await this.applyDraft({
										enableDebugLogging: value,
									});
								}),
						);
				},
				["settings.logging_section"],
			),
			this.defineSetting("settings.log_to_file", (setting) => {
				const migrationPending = this.plugin.isStableMigrationPending();
				setting
					.setDesc(t("settings.log_to_file_desc"))
					.addToggle((toggle) =>
						toggle
							.setValue(this.plugin.settings.logToFile)
							.setDisabled(migrationPending)
							.then((control) => this.trackControl(control, true))
							.onChange(async (value) => {
								if (this.plugin.isPluginUnloaded()) {
									return;
								}
								await this.applyDraft({ logToFile: value });
							}),
					);
			}),
			this.defineSetting(
				"settings.copy_logs_button",
				(setting) => {
					setting.setName("");
					this.renderLogActions(setting, this.renderGeneration);
				},
				["settings.open_logs_button", "settings.clear_logs_button"],
			),
		];
	}

	private async renderBackupSettings(
		setting: Setting,
		generation: number,
		refreshBackup: boolean,
	): Promise<void> {
		setting
			.setClass("sync-stacked-actions")
			.setName("")
			.setDesc(t("settings.backup_desc"));

		// Combined backup status and button
		const lastBackupText = await this.getLastBackupText(refreshBackup);
		if (generation !== this.renderGeneration) {
			return;
		}

		setting
			.setName(lastBackupText)
			.addButton((button) =>
				button
					.setButtonText(t("settings.backup_button"))
					.then((control) => {
						this.backupButton = control;
						this.trackControl(control, false, true);
					})
					.onClick(async () => {
						if (
							this.isRemoteActionUnavailable() ||
							this.hasUnappliedPatterns()
						) {
							return;
						}
						await this.runSettingsAction(async (isCurrent) => {
							const confirmed = await new Promise<boolean>(
								(resolve) =>
									new DecisionModal(
										this.app,
										t("modal.create_backup_title"),
										t("modal.create_backup_description", {
											path: `${this.plugin.settings.remotePath}/.backup`,
											mode: t(
												this.plugin.settings
													.enableEncryption
													? "modal.backup_mode_encrypted"
													: "modal.backup_mode_plaintext",
											),
										}),
										[
											{
												label: t("modal.cancel_button"),
												value: "cancel",
											},
											{
												label: t(
													"settings.backup_button",
												),
												value: "create",
												cta: true,
											},
										],
										"cancel",
										(choice) =>
											resolve(choice === "create"),
									).open(),
							);
							if (!confirmed || !isCurrent()) {
								return;
							}
							const result = await this.plugin.createBackup();
							if (
								!this.displayed ||
								this.plugin.isPluginUnloaded()
							) {
								return;
							}
							if (result.success) {
								this.renderSettings();
							}
						});
					}),
			)
			.addButton((button) =>
				button
					.setButtonText(t("settings.backup_show_all"))
					.then((control) => this.trackControl(control, false, true))
					.onClick(() => {
						if (this.isRemoteActionUnavailable()) {
							return;
						}
						new BackupListModal(
							this.app,
							this.plugin.getBackupManager(),
							{
								isUnavailable: () =>
									this.isRemoteActionUnavailable(),
								isCurrent: () =>
									this.displayed &&
									!this.plugin.isPluginUnloaded(),
								subscribe: (update) =>
									this.plugin.onSyncActivityChange(update),
							},
						).open();
					}),
			);
	}

	private renderInformationSettings(setting: Setting): void {
		setting
			.setDesc(t("settings.device_id_desc"))
			.addText((text) =>
				text.setValue(this.plugin.settings.deviceId).setDisabled(true),
			);

		this.updateActivity();
	}

	/** Use the same guarded logout for both authorization forms. */
	private async signOut(): Promise<void> {
		let signedOut = false;
		await this.runSettingsAction(async (isCurrent) => {
			const confirmed = await new Promise<boolean>((resolve) => {
				const modal = new DecisionModal(
					this.app,
					t("modal.logout_title"),
					t("modal.logout_description"),
					[
						{ label: t("modal.cancel_button"), value: "cancel" },
						{
							label: t("settings.auth_logout"),
							value: "logout",
							warning: true,
						},
					],
					"cancel",
					(choice) => resolve(choice === "logout"),
				);
				modal.modalEl.addClass("logout-confirm-modal");
				modal.open();
			});
			if (!confirmed || !isCurrent()) {
				return;
			}
			await this.plugin.logoutAuthorization();
			signedOut = true;
		});
		if (signedOut) {
			this.renderSettings(false);
		}
	}

	/** Both manual connection actions use the same guarded full synchronization. */
	private async runFullSyncFromSettings(): Promise<void> {
		if (this.isRemoteActionUnavailable()) {
			return;
		}
		try {
			if (
				!this.patternDraft ||
				(await this.savePatterns("before-manual-sync"))
			) {
				await this.plugin.runFullSync();
			}
		} catch {
			// The shared status owns synchronization errors.
		} finally {
			if (this.displayed && !this.plugin.isPluginUnloaded()) {
				this.updateActivity();
			}
		}
	}

	/** Show one sign-in message beside the controls without implying synchronization success. */
	private renderOAuthConnection(setting: Setting): void {
		const controls = setting.controlEl.createDiv({
			cls: "sync-auth-controls",
		});
		const state = this.plugin.getAuthorizationState();
		const authorized =
			this.plugin.settings.authMethod === "oauth" &&
			Boolean(this.plugin.settings.yandexTokenSecret.trim());
		setting.setDesc(
			t(
				authorized
					? "settings.auth_connected"
					: "settings.auth_description",
			),
		);
		if (state.failure) {
			const messages = {
				"root-mismatch": t("settings.auth_root_mismatch"),
				"root-unavailable": t("settings.auth_root_unavailable"),
				storage: t("settings.auth_storage_failed"),
				sync: t("settings.auth_sync_failed"),
				denied: t("settings.auth_denied"),
				expired: t("settings.auth_expired"),
				timeout: t("settings.auth_expired"),
				unavailable: t("settings.auth_unavailable"),
			};
			setting.setDesc(
				messages[state.failure as keyof typeof messages] ??
					t("settings.auth_failed"),
			);
		} else if (!authorized && !this.plugin.isAuthorizationAvailable()) {
			setting.setDesc(t("settings.auth_unavailable"));
		} else if (state.phase === "waiting-browser") {
			setting.setDesc(t("settings.auth_waiting"));
		} else if (this.plugin.isAuthorizationPending()) {
			setting.setDesc(
				t(
					state.phase === "waiting-idle"
						? "settings.auth_waiting_idle"
						: "settings.auth_working",
				),
			);
		}
		if (!this.isAuthorizationFlowActive()) {
			this.authorizationButton = new ButtonComponent(
				controls,
			).setButtonText(
				t(
					authorized
						? "settings.auth_logout"
						: "settings.auth_sign_in",
				),
			);
			if (!authorized) {
				this.authorizationButton.setCta();
			}
			this.updateActivity();
			this.authorizationButton.onClick(async () => {
				if (this.isActionUnavailable()) {
					return;
				}
				if (authorized) {
					await this.signOut();
					return;
				}
				try {
					await this.plugin.beginAuthorization();
				} catch {
					if (this.plugin.getAuthorizationState().phase === "idle") {
						this.plugin.showSettingsNotice(
							t("settings.auth_failed"),
						);
					}
				}
				this.renderSettings(false);
			});
		}
		const url = this.plugin.getAuthorizationUrl();
		if (url) {
			controls.createEl("a", {
				text: t("settings.auth_open_browser"),
				href: url,
				attr: { target: "_blank", rel: "noopener noreferrer" },
			});
		}
		if (this.plugin.canCancelAuthorization()) {
			new ButtonComponent(controls)
				.setButtonText(t("settings.auth_cancel"))
				.onClick(() => {
					this.plugin.cancelAuthorization();
				});
		}
	}

	private isAuthorizationFlowActive(): boolean {
		return !["idle", "connected", "error"].includes(
			this.plugin.getAuthorizationState().phase,
		);
	}
}
