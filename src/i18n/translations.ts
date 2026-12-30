/**
 * Translation dictionaries for Yandex Disk Sync plugin
 */

import kk from "./kk.json";
import be from "./be.json";
import uz from "./uz.json";

export type Language = "en" | "ru" | "kk" | "be" | "uz";

export const translations: Record<Language, Record<string, string>> = {
	kk,
	be,
	uz,
	en: {
		"uploads.processing": "Disk is processing the upload.",
		"uploads.unavailable": "Disk is temporarily unavailable.",
		"uploads.concurrent": "Another device is updating the sync index.",
		"uploads.automatic": "The plugin will check again automatically.",
		"uploads.waiting":
			"Disk has not confirmed {count} uploads. Full sync will check them automatically.",
		"failure.reason.remote-file-changed":
			"The file on Disk is missing or differs from the published version. Download stopped.",
		"force.storage_changed":
			"This replacement belongs to a different Disk folder or Obsidian configuration folder. Check the connection and folder settings.",
		"uploads.received": "New files received — {count}.",
		"failure.reason.local-folder-blocks-file":
			"A local folder occupies the file path. Check its contents and move it to receive the file.",
		"settings.auth_method": "Sign-in method",
		"settings.auth_oauth": "Sign in with Yandex",
		"settings.auth_manual": "Manual token (advanced)",
		"settings.auth_description":
			"Sign in to Yandex to synchronize your folder.",
		"settings.auth_unavailable":
			"Yandex sign-in is not configured for this build yet. You can connect using a manual token.",
		"settings.auth_sign_in": "Sign in",
		"settings.auth_logout": "Sign out",
		"modal.logout_title": "Sign out?",
		"modal.logout_description":
			"Saved access tokens and the encryption password (if present) will be removed from this device. To sync again, you will need to sign in and enter the password if needed. Files and sync history will stay. The app's access in Yandex will not be revoked.",
		"settings.auth_cancel": "Cancel sign-in",
		"settings.auth_open_browser": "Open the sign-in page",
		"settings.auth_waiting":
			"Allow access in your browser, then return to Obsidian.",
		"settings.auth_waiting_idle":
			"Waiting for the current operation to finish…",
		"settings.auth_working": "Connecting to Yandex…",
		"settings.auth_connected": "Yandex access is saved.",
		"settings.auth_failed":
			"Sign-in could not finish. Check your connection and start sign-in again.",
		"settings.auth_root_mismatch":
			"This sign-in does not match the previously connected Disk folder. Your sync history is preserved. Check the Yandex account and folder.",
		"settings.auth_root_unavailable":
			"The Disk folder could not be verified. Check the connection and folder access.",
		"settings.auth_storage_failed":
			"The connection could not be saved. Restore local storage access and try signing in again.",
		"settings.auth_sync_failed":
			"Yandex access is saved, but synchronization has not finished. Resolve the reported issue and click Synchronize.",
		"settings.auth_denied":
			"Access was not granted. Sign in again or enter a manual token.",
		"settings.auth_expired":
			"This sign-in attempt expired. Start sign-in again.",
		"status.mobile.waiting_native":
			"Waiting for a sent network request to finish. Its result is not yet known; synchronization will continue after it finishes.",
		"status.mobile.recovery_backoff":
			"Synchronization will retry after a short wait while the application is visible.",
		"failure.details": "Technical details: {message}",
		"failure.reason.mandatory-backup-failed":
			"A required protective copy could not be saved. Local replacement was blocked.",
		"failure.reason.watcher-rename-unresolved":
			"A local rename could not be resolved safely. Run full synchronization.",
		"failure.reason.epoch-decision-required":
			"Choose how to handle your offline edits before accepting the replaced remote storage.",
		"failure.reason.folder-delete-causality-unresolved":
			"The folder deletion could not be confirmed safely. Synchronization must check its current state.",
		"failure.reason.pending-physical-action-unresolved":
			"A pending file operation could not be confirmed. Its recovery remains unfinished.",
		"settings.language": "Interface language",
		"settings.language_desc":
			"Follow Obsidian’s language or choose a language for this plugin. Changes apply immediately.",
		"settings.language_system": "System default",
		"settings.show_sync_indicator":
			"Show synchronization status and quick actions over notes",
		"units.byte": "B",
		"units.kilobyte": "KB",
		"units.megabyte": "MB",
		"units.gigabyte": "GB",
		"failure.stage.unknown": "operation",
		"failure.stage.sync": "synchronization",
		"failure.stage.transport": "network request",
		"failure.stage.canonical-initialize": "index initialization",
		"failure.stage.acquired": "index lock acquired",
		"failure.stage.written": "index write",
		"failure.stage.verified": "index verification",
		"failure.stage.move-attempted": "index publication",
		"failure.stage.committed": "index committed",
		"failure.reason.sync-interrupted":
			"Synchronization was interrupted because its operation context changed.",
		"failure.reason.local-file-changed":
			"The local file changed while it was being read. Its new contents have been preserved.",
		"failure.reason.epoch-replaced-during-sync":
			"The remote storage was replaced during synchronization. Read its new state before continuing.",
		"failure.reason.remote-maintenance":
			"Remote maintenance is in progress. Wait for it to finish.",
		"failure.reason.portable-path-collision":
			"File paths collide after Unicode normalization or case folding. Rename the conflicting files.",
		"failure.reason.index-content-mismatch":
			"The remote index changed or its contents could not be verified. Publication was stopped.",
		"failure.reason.remote-index-locked":
			"The remote index is locked by another operation. Wait and retry synchronization.",
		"failure.reason.canonical-concurrent":
			"Another device changed the remote index. Synchronization must read the current version before retrying.",
		"failure.reason.canonical-rolled-back":
			"The index transaction was rolled back. Check the reported outcome before retrying synchronization.",
		"failure.reason.canonical-ambiguous":
			"The index transaction outcome could not be confirmed. Verify the remote state before further changes.",
		"failure.reason.canonical-committed":
			"The index was committed, but the operation did not finish. Continue normal synchronization to complete recovery.",
		"failure.reason.remote-read-timeout":
			"The remote read timed out. Its result was not accepted.",
		"failure.reason.network":
			"The network request failed. Check your connection.",
		"settings.operation_in_progress": "In progress…",
		"modal.create_backup_title": "Create a backup?",
		"modal.create_backup_description":
			"Create an archive of the local vault files selected by your sync filters, including configuration when enabled. Save to: {path}. Format: {mode}.",
		"modal.backup_mode_encrypted":
			"encrypted archive using the current vault password",
		"modal.backup_mode_plaintext": "unencrypted ZIP archive",
		"modal.clear_logs_title": "Clear logs?",
		"modal.clear_logs_description":
			"Delete the current plugin log. New events will continue to be recorded when file logging is enabled.",

		"force.scope_conflict":
			"Replacement would affect excluded or protected destination data",
		"failure.next.force-scope-conflict":
			"Resolve the file/folder collision or change encryption in its settings first. Excluded data is preserved.",
		"force.source_format_error":
			"The encrypted source contains names or file contents that do not match its encryption format",
		"failure.next.force-source-format":
			"Check for ordinary folders, damaged files, or an unfinished encryption transition on Disk. This is not a password-entry error.",
		"force.paths": "{source} → {target}",
		"force.source_checking":
			"Checking the source. Destination files are not being changed.",
		"force.source_progress":
			"Source objects verified: {completed} of {total}. Destination files are not being changed.",
		"force.source_password":
			"Enter the encryption password to read the files on Disk.",
		"force.check_password": "Verify password",
		"force.preparation_failed":
			"The source could not be verified. Replacement has not started.",
		"force.local_source_details":
			"Files to copy: {count}. On Disk: {mode}.",
		"force.remote_source_details":
			"Files to copy: {count}. On Disk: {mode}. Local copies will be decrypted.",
		"force.archive_local":
			"Archive the full local vault on Disk before replacement",
		"force.archive_remote": "Archive files on Disk",
		"force.archive_destination": "Save to: {path}",
		"force.preserved_remote": "The .backup folder is kept.",
		"force.preserved_local":
			"Local .backup and this sync plugin are kept. Restart Obsidian afterwards.",
		"force.filters_applied":
			"Uses your include/exclude filters and the hidden files setting. Excluded and protected files are kept.",
		"force.optional_archive": "Create an archive before replacement",
		"force.replace_remote": "Replace on Disk",
		"force.replace_local": "Replace locally",
		"force.archive_retry_inline":
			"The archive could not be created. Retry, turn off the archive option, or cancel. Replacement has not started.",
		"force.partial_result":
			"Replacement partially completed: {successful} actions completed, {failed} errors.",
		"force.not_started": "Replacement has not started.",
		"force.legacy_recovery":
			"The file selection for this replacement cannot be verified. Review the source and confirm a new replacement to proceed.",
		"force.restart_required":
			"Obsidian configuration was replaced. Restart Obsidian to apply it.",
		"storage.replacement": "Connect the recreated Force storage",
		"storage.replacement_description":
			"The folder at this path was recreated. A verified new canonical generation can be connected while preserving offline edits; transferring them requires a separate explicit choice.",
		"force.password_create": "Create encrypted destination",
		"force.password_description":
			"Enter the password for the selected Force operation. Cancel leaves the destination unchanged.",
		"force.plaintext": "unencrypted",
		"force.encrypted": "encrypted",
		"force.backup_failed_title": "The archive could not be verified",
		"force.backup_failed_description":
			"Retry, explicitly continue without any protective copies, or cancel.",
		"force.retry": "Retry",
		"force.continue_recovery": "Continue saved operation",
		"force.new_replacement": "Prepare a new replacement",
		"force.recovery_title": "Unfinished Force sync",
		"force.recovery_choice":
			"Continue the saved direction, encryption mode and backup choice, or confirm a new replacement separately. Cancel keeps recovery unchanged.",
		"force.resume_on_sync":
			"The next full sync will check whether the replacement can continue.",
		"force.remaining": "{direction}. Remaining actions: {count}.",
		"force.selection_changed":
			"The file selection changed. Restore the previous filters and hidden file setting, or prepare a new replacement.",
		"force.restore": "Restore filters",
		"force.restore_confirm":
			"Restore the filters and hidden files setting saved for this replacement? Sync will check whether it can continue.",
		"force.retire": "Check for a newer replacement",
		"force.retire_confirm":
			"If another replacement has finished, clear only this local task and start normal sync. Local edits and queued changes will be kept. Continue?",
		"failure.reason.upload-pending":
			"Disk has not confirmed the upload. The next full sync will check it automatically.",
		"force.recovery_pending":
			"A replacement is still pending. Normal sync will check it before merging changes.",
		"force.empty_source":
			"The source is empty. All synchronized files in the destination will be deleted.",
		"force.epoch_title": "The remote storage was replaced",
		"force.epoch_description":
			"Your offline edits are preserved. Choose whether to accept the new remote state, transfer your edits, or decide later. Nothing is uploaded before this choice.",
		"force.epoch_accept": "Accept remote state",
		"force.epoch_preserve": "Transfer my edits",
		"force.epoch_later": "Decide later",
		"status.mobile.expand": "Expand synchronization details",
		"status.mobile.collapse": "Collapse synchronization details",
		"status.actions.copy_logs": "Copy logs",
		"status.actions.logs_copied": "Logs copied to clipboard",
		"status.actions.logs_empty": "No log entries to copy",
		"status.actions.copy_failed": "Could not copy logs to clipboard",
		"status.actions.sync_failed": "Could not start synchronization",
		"status.actions.pause_sync": "Pause synchronization",
		"status.actions.resume_sync": "Resume synchronization",
		"status.actions.toggle_failed":
			"Could not change synchronization state",
		"failure.stage.upload-verification": "upload result verification",
		"failure.stage.preflight": "preflight",
		"failure.stage.confirming": "confirmation",
		"failure.stage.protected-snapshot": "protected snapshot",
		"failure.stage.storage-admission": "storage verification",
		"failure.stage.startup": "startup verification",
		"failure.stage.download": "download",
		"failure.stage.upload": "upload",
		"failure.stage.delete_local": "local deletion",
		"failure.stage.delete_remote": "remote deletion",
		"failure.stage.conflict": "conflict resolution",
		"failure.stage.creating-backup": "backup creation",
		"failure.stage.uploading-backup": "backup upload",
		"failure.stage.verifying-backup": "backup verification",
		"failure.stage.protective-backup": "mandatory protective copy",
		"failure.stage.persisting": "local state persistence",
		"failure.stage.watcher-persistence": "watcher state persistence",
		"failure.stage.reconciling": "final reconciliation",
		"failure.stage.encryption": "encryption",
		"failure.stage.encryption-validation": "encryption verification",
		"failure.stage.encryption-rewrite": "encryption rewrite",
		"failure.stage.encryption-recovery": "encryption recovery",
		"failure.stage.physical-recovery": "pending physical actions",
		"failure.stage.backup": "backup",
		"failure.retry": "Retry {attempt}/{maxAttempts}",
		"failure.category.unavailable": "Remote temporarily unavailable",
		"failure.category.access": "Access denied",
		"failure.category.safety": "Safety condition failed",
		"failure.category.local": "Local operation failed",
		"failure.category.unknown": "Operation failed",
		"failure.stage": "Stage: {stage}",
		"failure.outcome.stopped-before-write":
			"Stopped before replacing synchronized files.",
		"failure.outcome.partial":
			"Partially completed; finalization is pending.",
		"failure.outcome.write-unconfirmed":
			"The write result needs verification.",
		"failure.outcome.unknown":
			"The operation did not complete; previous changes may have been applied.",
		"failure.next.unavailable":
			"Check the connection, then run normal synchronization.",
		"failure.next.access": "Check the token and folder permissions.",
		"failure.next.safety":
			"Check plugin status and resolve the safety block before retrying.",
		"failure.next.local":
			"Check local storage and backup access before retrying.",
		"failure.next.local-persistence":
			"Check local storage access and save settings again before synchronizing.",
		"failure.next.unknown":
			"Check plugin status and diagnostics before retrying.",
		"notice.force_phase_protected-snapshot": "Reading protected snapshot…",
		"storage.title": "Confirm synchronization storage",
		"storage.confirm_previous":
			"Is {path} your previous remote storage? Keeping history allows previous deletions to be applied to this folder. Confirm only if this is the same storage.",
		"storage.confirm_new":
			"The remote folder {path} differs from the folder associated with this synchronization history. Connect it as a new storage only after pending work has been resolved.",
		"storage.same": "This is the previous storage",
		"storage.new": "Connect different storage",
		"storage.blocked":
			"Synchronization is stopped. Check the remote folder and confirm its connection with manual synchronization. Pending operations must remain in their original storage.",
		"notice.configuration_busy":
			"The operation cannot start while synchronization, backup, or recovery work is pending.",
		"notice.logout_recovery_pending":
			"Finish encryption or Force recovery before signing out.",
		"notice.force_busy": "Force synchronization is already in progress.",
		"notice.force_phase_preflight": "Checking before synchronization…",
		"notice.force_phase_confirming":
			"Waiting for Force synchronization confirmation…",
		"notice.force_phase_creating-backup": "Creating backup…",
		"notice.force_phase_uploading-backup": "Uploading backup…",
		"notice.force_phase_verifying-backup": "Verifying backup…",
		"notice.force_phase_syncing": "Force synchronization",
		"notice.force_phase_persisting": "Saving synchronization state…",
		"notice.force_phase_reconciling": "Final synchronization check",
		"notice.force_migration_completed":
			"Upgrade completed. Synchronization finished.",
		"notice.force_backup_failed":
			"Backup could not be verified. Force synchronization was not started.",
		"notice.force_finalization_pending":
			"The new snapshot is saved. The next full sync will check finalization. There is no need to repeat the replacement.",
		"notice.force_resume_pending":
			"Replacement is incomplete. Check its status in the Force sync settings.",
		"notice.force_flow_failed":
			"Force synchronization was interrupted. Check the connection and plugin status before starting a new attempt. Files already transferred may have changed.",
		// Commands
		"command.sync_now": "Sync with Yandex Disk now",
		"command.toggle_sync": "Pause/Resume synchronization",

		// Status bar
		"status.syncing": "Syncing...",
		"status.error": "Error",
		"status.paused": "Paused",
		"status.offline": "Offline",
		"status.initializing": "Initializing...",
		"status.checking_connection": "Checking connection...",
		"status.encryption_required": "YD: Encryption password required",
		"status.migration_required": "YD: Migration required",
		"status.last_sync": "YD: Last successful exchange {time}",
		"status.ready_full": "YD: Ready",
		"status.pending_changes": "Changes remain to be synchronized",
		"status.mobile.ready": "YD: Ready to synchronize",
		"status.mobile.last_sync": "YD: Last successful exchange",
		"status.mobile.paused": "Synchronization paused",
		"status.mobile.error": "Synchronization error",
		"status.mobile.encryption": "Encryption operation...",
		"status.mobile.backup": "Creating backup...",

		// Status bar tooltips
		"status.tooltip.idle": "Status: Ready for synchronization",
		"status.tooltip.syncing": "Status: Synchronizing...",
		"status.tooltip.syncing_current": "Operation: {operation}",
		"status.tooltip.session": "Session: {session}",
		"status.tooltip.progress": "Progress: {completed}/{total}",
		"status.tooltip.started": "Started: {datetime}",
		"status.tooltip.error": "Status: Error",
		"status.tooltip.error_details": "Error: {message}",
		"status.tooltip.paused": "Status: Paused",
		"status.tooltip.offline": "Status: No connection",
		"status.tooltip.initializing": "Status: Initializing...",
		"status.tooltip.encryption_required":
			"Status: Synchronization is blocked until encryption password is entered",
		"status.tooltip.migration_required":
			"Status: Stable 1.1 data requires a verified Force migration",
		"status.tooltip.last_sync": "Last successful exchange: {datetime}",
		"status.session.full": "Full sync",
		"status.session.force": "Force sync",
		"status.session.realtime": "Realtime sync",
		"status.session.maintenance": "Encryption maintenance",

		// Operation statuses
		"status.op.preparing_local": "Preparing local changes...",
		"status.op.queued": "Waiting for synchronization queue...",
		"status.op.validating": "Checking synchronization state...",
		"status.op.checking_remote_folder": "Checking remote folder...",
		"status.op.loading_remote_index": "Loading remote index...",
		"status.op.scanning_local_files": "Scanning local files...",
		"status.op.getting_remote_files": "Getting remote files list...",
		"status.op.analyzing_changes": "Analyzing changes...",
		"status.op.creating_folders": "Creating folders...",
		"status.op.uploading_files": "Uploading files...",
		"status.op.downloading_files": "Downloading files...",
		"status.op.receiving_initial_files": "Checking and receiving files...",
		"status.op.deleting_files": "Deleting files...",
		"status.op.deleting_remote_files": "Deleting remote files...",
		"status.op.deleting_local_files": "Deleting local files...",
		"status.op.resolving_conflicts": "Resolving conflicts...",
		"status.op.saving_indexes": "Saving indexes...",
		"status.op.applying_changes": "Applying changes...",
		"status.op.applying_realtime": "Synchronizing local changes...",
		"status.op.renaming_file": "Moving file...",
		"status.op.reencoding_files": "Re-encoding files...",
		"status.op.cleanup": "Cleaning up old data...",
		"status.op.finalizing": "Finalizing synchronization...",
		"status.error_count": "Errors: {errors}",
		"status.op.conflict": "Conflict: {path}",

		// Notices
		"notice.sync_started": "Synchronization started...",
		"notice.sync_progress": "Synchronization: {operation}",
		"notice.sync_no_changes": "Synchronization completed: no changes",
		"notice.sync_exception": "Synchronization failed: {message}",
		"notice.force_sync_exception": "Force sync failed: {message}",
		"notice.force_backup_stale":
			"Force sync stopped because the canonical or protected data changed after preflight. Start a new attempt and choose the archive option again.",
		"notice.force_source_changed":
			"Force sync stopped because the selected source changed during the operation. Start a new attempt and choose the archive option again.",
		"notice.force_cleanup_pending":
			"The replacement snapshot is committed. Cleanup is incomplete and will resume during normal synchronization; do not repeat Force sync.",
		"notice.local_persistence_failed":
			"Local synchronization state could not be saved. Check local storage access and save settings again before synchronizing.",
		"notice.sync_interrupted":
			"Synchronization stopped because the plugin was unloaded.",
		"notice.remote_state_check_failed":
			"Remote state could not be checked. Synchronization remains blocked without remote changes.",
		"settings.migration_features_locked":
			"Encryption and current-only settings stay locked until the stable 1.1 migration has completed.",
		"notice.legacy_plugin_data_exposure":
			"Stable 1.1 may have copied this plugin's local settings to Yandex Disk. Remove the remote plugin directory and replace the OAuth token before migration.",
		"notice.legacy_token_rotation_required":
			"The exposed remote plugin directory is no longer present, but migration remains blocked until the OAuth token is replaced in settings.",
		"notice.legacy_service_collision":
			"A stable 1.1 user path conflicts with a current service name or path rule. Rename it before migration.",
		"notice.unsupported_historical_data":
			"Synchronization is blocked because unsupported historical data was detected. Use a clean remote path or reset the old data manually after creating an independent backup.",
		"notice.encryption_transition_error":
			"Encryption operation failed: {message}",
		"notice.legacy_index_blocked":
			"This plugin version detected a stable 1.x synchronization index. Update every device, choose the archive option and run Force sync once on the authoritative device to create the current canonical index.",
		"notice.unreadable_index_blocked":
			"The remote sync index cannot be decoded. Normal sync is blocked to protect your data. Use Force sync and choose the archive option to select the authoritative side.",
		"notice.invalid_index_blocked":
			"The current remote sync index has an invalid structure. Normal sync is blocked without changing remote data. Use Force sync and choose the archive option to select the authoritative side.",
		"notice.epoch_adopted":
			"The new remote snapshot was accepted and local changes were merged.",
		"notice.epoch_adopted_conflicts":
			"The new remote snapshot was accepted; local changes were merged with {conflicts} conflict copies.",
		"notice.ambiguous_index_blocked":
			"Several index locks were found. Normal sync is blocked; use Force sync and choose the archive option to choose the authoritative side.",
		"notice.sync_completed":
			"Synchronization completed! ({successful} operations)",
		"notice.sync_error": "Synchronization completed with errors: {errors}",
		"notice.sync_paused": "Synchronization paused",
		"notice.sync_resumed": "Synchronization resumed",
		"notice.token_invalid": "Error: invalid Yandex Disk token",
		"notice.token_missing":
			"Please configure Yandex Disk token in plugin settings",
		"notice.backup_started": "Creating backup...",
		"notice.backup_completed": "Backup created: {name}",

		// Modal titles

		// Modal descriptions
		"modal.operation_backup_title": "Backup before encryption change",
		"modal.operation_backup_description":
			"Create an optional full archive before continuing. Existing file conflict protection remains active.",
		"modal.continue_without_backup": "Continue without backup",
		"modal.cancel_button": "Cancel",
		"modal.force_sync_legacy_devices_title":
			"All stable 1.1 clients are stopped",
		"modal.force_sync_legacy_devices_desc":
			"Confirm that Obsidian with plugin 1.1 is disabled on every other device before Force migration.",
		"modal.close_button": "Close",

		// Settings
		"settings.connection_section": "Connection",
		"settings.oauth_instruction_1":
			"1. Choose a folder on Yandex Disk for synchronization",
		"status.manual_sync_required": "Click Synchronize to connect",
		"status.authorization_required": "Sign in or enter a token to connect",
		"settings.oauth_instruction_2": "2. Click 'Manage clients'",
		"settings.oauth_instruction_3":
			"3. Create and open a new Yandex OAuth app. Grant read and write access to Disk and access to the app folder on Disk",
		"settings.oauth_instruction_4":
			"4. Copy Client ID from the app settings",
		"settings.oauth_instruction_5": "5. Paste Client ID in the input below",
		"settings.oauth_instruction_6": "6. Click 'Get token'",
		"settings.oauth_instruction_7":
			"7. Copy the received token and paste it in the input below",
		"settings.oauth_instruction_8": "8. Click 'Synchronize'",
		"settings.manage_clients": "Manage clients",
		"settings.get_token": "Get token",
		"settings.client_id": "Client ID",
		"settings.client_id_placeholder": "Enter Client ID",
		"settings.oauth_token": "OAuth token",
		"settings.oauth_token_placeholder": "Enter token",
		"settings.remote_path": "Remote path",
		"settings.remote_path_placeholder": "obsidian-sync/my-vault",
		"settings.automatic_sync_section": "Automatic sync",
		"settings.realtime_sync": "Real-time sync",
		"settings.realtime_sync_desc":
			"Automatically sync files when they are created, modified, or deleted",
		"settings.full_sync_interval": "Full sync interval (minutes)",
		"settings.full_sync_interval_desc":
			"How often to perform full sync. 0 = manual only",
		"settings.sync_delay": "Sync delay (ms)",
		"settings.sync_delay_desc":
			"Time to wait after last change before uploading file",
		"settings.max_concurrency": "Max concurrent operations",
		"settings.max_concurrency_desc":
			"Concurrent file operations and independent metadata reads during ordinary sync (1-40, default 20). Higher values increase API load",
		"settings.file_filters_section": "File filters",
		"notice.hidden_encryption_late":
			"An excluded hidden file arrived under the previous key. Cleanup paused. Keep this device connected and secure the original file outside the sync folder before retrying.",
		"notice.hidden_encryption_excluded":
			"Encrypted hidden files are excluded. Enable hidden file sync and include them in your filters before changing or disabling encryption.",
		"notice.conflict_filtered":
			"Sync filters exclude every conflict copy name. Allow a copy before retrying.",
		"settings.sync_hidden": "Sync other hidden files and folders",
		"settings.sync_hidden_desc":
			"Includes names starting with a dot and the Obsidian settings folder. Exclusions always win. Turning this off keeps existing copies.",
		"settings.hidden_pattern_title": "Hidden paths in saved patterns",
		"settings.hidden_pattern_warning":
			"Your saved patterns can now sync hidden folders and their contents even when the switch is off. They may contain private data or plugin code. Exclusions still apply. You can change this choice later in File filters.",
		"settings.hidden_pattern_keep": "Keep previous rules",
		"settings.hidden_pattern_apply": "Use new rules",
		"settings.hidden_pattern_legacy":
			"Previous rules still apply. To let patterns like {pattern} select hidden paths independently of the switch, use the new rules.",
		"settings.hidden_pattern_active":
			"With the switch off, “{pattern}” can still include hidden paths. Exclusions take priority.",
		"settings.hidden_pattern_broad":
			"This pattern can include every hidden folder at the vault root.",
		"settings.hidden_migration":
			"Obsidian settings sync is paused on this device. Turning it back on also syncs other hidden files and folders allowed by your filters.",
		"settings.hidden_warning":
			"Hidden folders can contain private data and third-party plugin code. Only sync trusted vaults. To exclude files, add patterns such as .git/** or {configDir}/workspace.json before enabling. Some changes require restarting Obsidian.",
		"settings.hidden_enable": "Enable hidden file sync",
		"settings.hidden_decline": "Keep off",
		"settings.filters_action_blocked":
			"File filters have changed. Reopen settings and try again.",
		"settings.include_patterns": "Include patterns",
		"settings.include_patterns_desc":
			"One pattern per line. ** includes regular files at any depth. To also include Obsidian settings, keep ** and add {configDir} on a new line.",
		"settings.include_patterns_placeholder": "**/*",
		"settings.exclude_patterns": "Exclude patterns",
		"settings.exclude_patterns_desc":
			"One path or pattern per line, relative to the vault root. To skip a folder and its contents, use .git/**, for example.",
		"settings.exclude_patterns_placeholder": "workspace*",
		"settings.logging_section": "Logging",
		"settings.enable_debug_logging": "Enable debug logging",
		"settings.enable_debug_logging_desc":
			"Log detailed debug information to console and file",
		"settings.log_to_file": "Write logs to file",
		"settings.log_to_file_desc":
			"Save logs to the plugin data folder for troubleshooting",
		"settings.copy_logs_button": "Copy logs",
		"settings.copy_logs_desc":
			"Will copy {count} characters — latest entries, up to {limit}",
		"settings.logs_loading": "Reading log size…",
		"settings.logs_unavailable":
			"Log size unavailable. You can retry copying.",
		"notice.logs_copied_count":
			"Copied {count} log characters to clipboard",
		"settings.open_logs_button": "Open log file",
		"settings.log_file_missing": "The log file has not been created yet",
		"settings.open_logs_failed": "Could not open the log file",
		"settings.clear_logs_button": "Clear log file",
		"settings.information_section": "Information",
		"settings.device_id": "Device ID",
		"settings.device_id_desc": "Unique identifier for this device",
		"settings.sync_button": "Synchronize",
		"settings.backup_section": "Backup",
		"settings.backup_desc":
			"Backup will be saved as a ZIP archive in the .backup folder on disk",
		"settings.backup_never": "Never",
		"settings.backup_unavailable": "Backup status unavailable",
		"settings.backup_button": "Create backup",
		"settings.backup_show_all": "Show all backups",
		"settings.backup_in_progress": "Creating...",
		"settings.backup_success": "Backup created!",
		"settings.backup_error": "Backup failed",

		// Backup list modal
		"backup_list.title": "Available backups",
		"backup_list.loading": "Loading backups...",
		"backup_list.no_backups": "No backups found",
		"backup_list.date": "Date",
		"backup_list.size": "Size",
		"backup_list.actions": "Actions",
		"backup_list.download": "Download",

		// Backup download notices
		"notice.backup_download_started": "Downloading backup...",
		"notice.backup_download_completed": "Backup downloaded: {name}",
		"notice.backup_download_failed": "Failed to download backup",
		"notice.backup_list_load_failed": "Failed to load backup list",
		"notice.logs_cleared": "Logs cleared",

		// Generic strings
		// Encryption
		"settings.encryption_section": "Encryption",
		"settings.encryption_desc":
			"Enable end-to-end encryption for files on Yandex Disk",
		"settings.encryption_status_active": "Encryption active",
		"settings.encryption_change_password": "Change password",
		"modal.encryption_enable_title": "Enable encryption",
		"modal.encryption_enable_warning":
			"Enabling encryption will overwrite ALL files on Yandex Disk with encrypted versions. If you lose your password, access to your data will be permanently lost.",
		"modal.encryption_password_label": "Password",
		"modal.encryption_confirm_label": "Confirm password",
		"modal.encryption_password_mismatch": "Passwords do not match",
		"modal.encryption_password_length":
			"Password must contain between {min} and {max} characters.",
		"modal.encryption_enter_password": "Enter encryption password",
		"modal.encryption_disable_title": "Disable encryption",
		"modal.encryption_change_password_title": "Change encryption password",
		"modal.encryption_enter_current_password":
			"Enter current encryption password",
		"modal.encryption_change_password_button": "Change password",
		"modal.encryption_disable_warning":
			"Disabling encryption will re-upload all files to Yandex Disk as plaintext and remove the remote encryption marker.",
		"modal.encryption_connect_title": "Connect encrypted vault",
		"modal.encryption_connect_desc":
			"Encryption was enabled on another device. Enter the same encryption password to connect this device. Synchronization is stopped until the password is entered.",
		"modal.encryption_rotated_title": "Encryption password changed",
		"modal.encryption_rotated_desc":
			"The encryption password was changed on another device. Enter the new password to continue synchronization on this device.",
		"modal.encryption_recovery_title": "Complete encryption maintenance",
		"modal.encryption_recovery_desc":
			"Another device committed an encryption change. Enter the password for the transitional manifest to verify it and finish guarded recovery.",
		"modal.encryption_connect_button": "Connect",
		"modal.backup_password_title": "Open encrypted backup",
		"modal.backup_password_desc":
			"Enter the password used when this backup was created.",
		"modal.backup_password_button": "Open backup",
		"modal.encryption_connect_privacy":
			"The password is stored only on this device and is never sent to Yandex Disk.",
		"notice.encryption_enabled":
			"Encryption enabled. All files encrypted and synced.",
		"settings.encryption_info_title": "About encryption",
		"settings.encryption_info_how":
			"Hardened encryption uses PBKDF2 (600,000 iterations), HKDF-separated keys, AES-256-GCM file content, and deterministic AES-SIV filenames.",
		"settings.encryption_info_warning":
			"Warning: If you lose your password, encrypted files cannot be decrypted. There is no password recovery mechanism.",
		"settings.encryption_info_password":
			"The password is stored locally in plugin settings and is never sent to remote storage.",
		"notice.encryption_reference_received":
			"Received the encryption initiator's vault reference. Previous-generation local changes will not be uploaded.",
		"notice.encryption_replacement_warning":
			"Do not edit this vault on this or any other device until the operation finishes. This device is the reference; concurrent changes on other devices will be overwritten.",
		"notice.encryption_syncing":
			"Enabling encryption. Re-uploading files...",
		"notice.encryption_disabling":
			"Disabling encryption. Re-uploading files as plaintext...",
		"notice.encryption_disabled": "Encryption disabled",
		"notice.encryption_disabled_remotely":
			"Encryption was disabled on another device. Switched to plaintext mode.",
		"notice.encryption_wrong_password":
			"Wrong password. Files may appear corrupted.",
		"notice.encryption_password_required":
			"Encrypted vault detected. Enter the encryption password on this device to continue synchronization.",
		"notice.encryption_remote_busy":
			"Encryption setup is running on another device. Wait until it finishes and try again.",
		"notice.encryption_remote_missing":
			"Remote encryption marker is missing. Synchronization is blocked to prevent data corruption.",
		"notice.encryption_password_changed_remote":
			"Encryption password was changed on another device. Enter the new password to continue synchronization.",
		"notice.encryption_state_check_failed":
			"Failed to check remote encryption state: {error}",
		"notice.encryption_state_changed":
			"Remote encryption state changed during synchronization. The current session was stopped safely.",
		"notice.encryption_sync_failed":
			"Encryption sync failed with {errors} errors",
		"notice.encryption_disable_partial":
			"Encryption transition is incomplete. Do not edit this vault on any device. Run synchronization again to resume recovery.",
		"notice.encryption_connected":
			"Encrypted vault connected on this device",
		"notice.encryption_password_rotating":
			"Changing encryption password. Re-uploading encrypted files...",
		"notice.encryption_password_changed":
			"Encryption password changed. Other devices will ask for the new password.",
		"modal.encryption_enable_with_backup": "Continue",

		"generic.yes": "Yes",
		"generic.confirm": "Confirm",

		// Force sync
		"settings.force_sync_section": "Force Sync",
		"settings.force_sync_desc":
			"Force synchronization ignores all conditions (timestamps, file hashes, indexes). Creates an exact copy in the specified direction.",
		"settings.force_sync_from_local_button": "Sync from local → remote",
		"settings.force_sync_from_remote_button": "Sync from remote → local",
		"modal.force_sync_title": "Force synchronization",
		"modal.force_sync_from_local_text":
			"Selected files on Disk will be replaced with local versions. Selected Disk-only files will be permanently deleted.",
		"modal.force_sync_from_remote_text":
			"Selected local files will be replaced with versions from Disk. Local deletion follows the Obsidian setting.",
		"modal.force_sync_warning": "This cannot be undone.",
		"modal.force_sync_recommend_backup":
			"Choose a full archive or continue without one. Snapshot and file protection checks remain active.",
		"modal.force_sync_backup_button": "Create backup and proceed",
		"notice.force_sync_from_local_started":
			"Forcing sync from local to remote...",
		"notice.force_sync_from_remote_started":
			"Forcing sync from remote to local...",
		"notice.force_sync_completed":
			"Force sync completed! ({successful} operations)",
	},
	ru: {
		"uploads.processing": "Диск обрабатывает отправку.",
		"uploads.unavailable": "Диск временно недоступен.",
		"uploads.concurrent":
			"Другое устройство обновляет индекс синхронизации.",
		"uploads.automatic": "Проверим автоматически.",
		"uploads.waiting":
			"Диск ещё не подтвердил отправку файлов ({count}). Плагин проверит их при следующей полной синхронизации.",
		"failure.reason.remote-file-changed":
			"Файл на Диске отсутствует или отличается от опубликованной версии. Скачивание остановлено.",
		"force.storage_changed":
			"Задача относится к другой папке Диска или каталогу настроек Obsidian. Проверьте подключение и пути к папкам.",
		"uploads.received": "Новых файлов получено — {count}.",
		"failure.reason.local-folder-blocks-file":
			"Путь к файлу занят локальной папкой. Проверьте содержимое папки и переместите её, чтобы принять файл.",
		"settings.auth_method": "Способ авторизации",
		"settings.auth_oauth": "Войти через Яндекс",
		"settings.auth_manual": "Войти через свое приложение и токен",
		"settings.auth_description":
			"Войдите в Яндекс, чтобы синхронизировать папку.",
		"settings.auth_unavailable":
			"Вход через Яндекс ещё не настроен для этой сборки. Можно подключиться с помощью ручного токена.",
		"settings.auth_sign_in": "Войти",
		"settings.auth_logout": "Выйти",
		"modal.logout_title": "Выйти?",
		"modal.logout_description":
			"Сохранённые на этом устройстве токены доступа и пароль шифрования (если есть) будут удалены. Чтобы снова синхронизировать файлы, потребуется войти и при необходимости ввести пароль. Файлы и история синхронизации сохранятся. Доступ приложения на стороне Яндекса не отзывается.",
		"settings.auth_cancel": "Отменить вход",
		"settings.auth_open_browser": "Открыть страницу входа",
		"settings.auth_waiting":
			"Разрешите доступ в браузере, затем вернитесь в Obsidian.",
		"settings.auth_waiting_idle": "Ожидаем завершения текущей операции…",
		"settings.auth_working": "Подключение к Яндексу…",
		"settings.auth_connected": "Авторизация выполнена",
		"settings.auth_failed":
			"Не удалось завершить вход. Проверьте соединение и начните вход заново.",
		"settings.auth_root_mismatch":
			"Этот вход не совпадает с ранее подключённой папкой на Диске. История синхронизации сохранена. Проверьте аккаунт Яндекса и папку.",
		"settings.auth_root_unavailable":
			"Не удалось проверить папку на Диске. Проверьте соединение и доступ к папке.",
		"settings.auth_storage_failed":
			"Не удалось сохранить подключение. Восстановите доступ к локальному хранилищу и повторите вход.",
		"settings.auth_sync_failed":
			"Доступ к Яндексу сохранён, но синхронизация не завершена. Устраните указанную ошибку и нажмите «Синхронизировать».",
		"settings.auth_denied":
			"Доступ не предоставлен. Повторите вход или укажите ручной токен.",
		"settings.auth_expired":
			"Время ожидания входа истекло. Начните вход заново.",
		"status.mobile.waiting_native":
			"Ожидаем завершения отправленного сетевого запроса. Его результат пока неизвестен; синхронизация продолжится после его завершения.",
		"status.mobile.recovery_backoff":
			"Синхронизация повторится после небольшой паузы, пока приложение открыто.",
		"failure.details": "Технические подробности: {message}",
		"failure.reason.mandatory-backup-failed":
			"Не удалось сохранить обязательную защитную копию. Локальная замена заблокирована.",
		"failure.reason.watcher-rename-unresolved":
			"Не удалось безопасно обработать локальное переименование. Запустите полную синхронизацию.",
		"failure.reason.epoch-decision-required":
			"Перед принятием заменённого удалённого хранилища выберите, что делать с офлайн-изменениями.",
		"failure.reason.folder-delete-causality-unresolved":
			"Безопасность удаления папки не подтверждена. Синхронизация должна проверить её актуальное состояние.",
		"failure.reason.pending-physical-action-unresolved":
			"Результат отложенной файловой операции не подтверждён. Её восстановление остаётся незавершённым.",
		"settings.language": "Язык интерфейса",
		"settings.language_desc":
			"Следовать языку Obsidian или выбрать язык плагина. Изменение применяется сразу.",
		"settings.language_system": "Системный",
		"settings.show_sync_indicator":
			"Показывать плашку со статусом синхронизации и быстрыми действиями поверх заметок",
		"units.byte": "Б",
		"units.kilobyte": "КБ",
		"units.megabyte": "МБ",
		"units.gigabyte": "ГБ",
		"failure.stage.unknown": "операция",
		"failure.stage.sync": "синхронизация",
		"failure.stage.transport": "сетевой запрос",
		"failure.stage.canonical-initialize": "инициализация индекса",
		"failure.stage.acquired": "получение блокировки индекса",
		"failure.stage.written": "запись индекса",
		"failure.stage.verified": "проверка индекса",
		"failure.stage.move-attempted": "публикация индекса",
		"failure.stage.committed": "индекс опубликован",
		"failure.reason.sync-interrupted":
			"Синхронизация прервана из-за изменения контекста операции.",
		"failure.reason.local-file-changed":
			"Локальный файл изменился во время чтения. Его новое содержимое сохранено.",
		"failure.reason.epoch-replaced-during-sync":
			"Удалённое хранилище заменено во время синхронизации. Перед продолжением необходимо прочитать новое состояние.",
		"failure.reason.remote-maintenance":
			"В удалённом хранилище выполняется обслуживание. Дождитесь завершения.",
		"failure.reason.portable-path-collision":
			"Пути файлов совпадают после нормализации Unicode или без учёта регистра. Переименуйте конфликтующие файлы.",
		"failure.reason.index-content-mismatch":
			"Удалённый индекс изменился или его содержимое не удалось проверить. Публикация остановлена.",
		"failure.reason.remote-index-locked":
			"Удалённый индекс заблокирован другой операцией. Подождите и повторите синхронизацию.",
		"failure.reason.canonical-concurrent":
			"Другое устройство изменило удалённый индекс. Перед повтором синхронизации необходимо прочитать актуальную версию.",
		"failure.reason.canonical-rolled-back":
			"Транзакция индекса отменена. Перед повтором синхронизации проверьте указанный результат операции.",
		"failure.reason.canonical-ambiguous":
			"Результат транзакции индекса не подтверждён. Перед дальнейшими изменениями необходимо проверить удалённое состояние.",
		"failure.reason.canonical-committed":
			"Индекс опубликован, но операция не завершена. Продолжите обычную синхронизацию для завершения восстановления.",
		"failure.reason.remote-read-timeout":
			"Превышено время ожидания удалённого чтения. Его результат не принят.",
		"failure.reason.network":
			"Сетевой запрос не выполнен. Проверьте подключение.",
		"settings.operation_in_progress": "Выполняется…",
		"modal.create_backup_title": "Создать резервную копию?",
		"modal.create_backup_description":
			"Создать архив локальных файлов хранилища, выбранных фильтрами синхронизации, включая конфигурацию, если её синхронизация включена. Сохранить в: {path}. Формат: {mode}.",
		"modal.backup_mode_encrypted":
			"зашифрованный архив с текущим паролем хранилища",
		"modal.backup_mode_plaintext": "ZIP-архив без шифрования",
		"modal.clear_logs_title": "Очистить журнал?",
		"modal.clear_logs_description":
			"Удалить текущий журнал плагина. Новые события продолжат записываться, если включена запись логов в файл.",

		"force.scope_conflict":
			"Замена затронет исключённые или защищённые данные назначения",
		"failure.next.force-scope-conflict":
			"Устраните конфликт файла и папки или сначала измените шифрование через его настройки. Исключённые данные сохраняются.",
		"force.source_format_error":
			"В зашифрованном источнике найдены имена или содержимое файлов, не соответствующие его формату шифрования",
		"failure.next.force-source-format":
			"Проверьте обычные папки, повреждённые файлы и незавершённый переход шифрования на Диске. Это не ошибка ввода пароля.",
		"force.paths": "{source} → {target}",
		"force.source_checking":
			"Проверяем источник. Файлы назначения ещё не изменяются.",
		"force.source_progress":
			"Проверено объектов источника: {completed} из {total}. Файлы назначения ещё не изменяются.",
		"force.source_password":
			"Введите пароль шифрования для чтения файлов на Диске.",
		"force.check_password": "Проверить пароль",
		"force.preparation_failed":
			"Не удалось проверить источник. Замена не начата.",
		"force.local_source_details":
			"Файлов для копирования: {count}. На Диске — {mode}.",
		"force.remote_source_details":
			"Файлов для копирования: {count}. На Диске — {mode}, локально — без шифрования.",
		"force.archive_local":
			"Сохранить полный локальный vault в архив на Диске перед заменой",
		"force.archive_remote": "Архив файлов на Диске",
		"force.archive_destination": "Сохранить в: {path}",
		"force.preserved_remote": "Папка .backup сохранится.",
		"force.preserved_local":
			"Папка .backup и этот плагин сохранятся. После замены перезапустите Obsidian.",
		"force.filters_applied":
			"Учитываются включения, исключения и настройка синхронизации скрытых файлов. Исключённые и защищённые файлы сохраняются.",
		"force.optional_archive": "Создать архив перед заменой",
		"force.replace_remote": "Заменить на Диске",
		"force.replace_local": "Заменить локально",
		"force.archive_retry_inline":
			"Архив не создан. Повторите попытку, отключите архив или отмените. Замена не начата.",
		"force.partial_result":
			"Замена выполнена частично: завершено действий — {successful}, ошибок — {failed}.",
		"force.not_started": "Замена не начата.",
		"force.legacy_recovery":
			"Не удалось подтвердить состав файлов для замены. Чтобы продолжить, проверьте источник и подтвердите новую замену.",
		"force.restart_required":
			"Конфигурация Obsidian заменена. Перезапустите Obsidian, чтобы применить её.",
		"storage.replacement": "Подключить пересозданное Force-хранилище",
		"storage.replacement_description":
			"Папка по этому пути пересоздана. Проверенное новое поколение можно подключить с сохранением офлайн-правок; их отправка потребует отдельного явного выбора.",
		"force.password_create": "Создание зашифрованного назначения",
		"force.password_description":
			"Введите пароль для выбранной операции Force. Отмена сохраняет назначение без изменений.",
		"force.plaintext": "без шифрования",
		"force.encrypted": "с шифрованием",
		"force.backup_failed_title": "Архив не прошёл проверку",
		"force.backup_failed_description":
			"Повторите попытку, явно продолжите без любых защитных копий или отмените операцию.",
		"force.retry": "Повторить",
		"force.continue_recovery": "Продолжить сохранённую операцию",
		"force.new_replacement": "Подготовить новую замену",
		"force.recovery_title": "Незавершённый Force sync",
		"force.recovery_choice":
			"Продолжить сохранённое направление, режим шифрования и выбор архива либо отдельно подтвердить новую замену. Отмена сохраняет recovery.",
		"force.resume_on_sync":
			"При следующей полной синхронизации плагин проверит, можно ли продолжить замену.",
		"force.remaining": "{direction}. Осталось действий — {count}.",
		"force.selection_changed":
			"Отбор файлов изменился. Верните прежние фильтры и настройку скрытых файлов или подготовьте новую замену.",
		"force.restore": "Вернуть прежний отбор",
		"force.restore_confirm":
			"Вернуть фильтры и настройку скрытых файлов, сохранённые при запуске замены? Плагин проверит, можно ли её продолжить.",
		"force.retire": "Проверить новую замену",
		"force.retire_confirm":
			"Если другое устройство завершило замену, снять эту задачу и запустить обычную синхронизацию? Локальные правки и очередь сохранятся.",
		"failure.reason.upload-pending":
			"Диск ещё не подтвердил загрузку. Плагин проверит её при следующей полной синхронизации.",
		"force.recovery_pending":
			"Осталась незавершённая замена. Перед объединением изменений плагин проверит её состояние.",
		"force.empty_source":
			"Источник пуст. Назначение будет очищено, кроме явно сохраняемых путей.",
		"force.epoch_title": "Хранилище на Диске заменено",
		"force.epoch_description":
			"Ваши офлайн-правки сохранены. Выберите: принять новое состояние Диска, перенести свои правки или решить позже. До выбора ничего не отправляется.",
		"force.epoch_accept": "Принять состояние Диска",
		"force.epoch_preserve": "Перенести мои правки",
		"force.epoch_later": "Решить позже",
		"status.mobile.expand": "Развернуть подробности синхронизации",
		"status.mobile.collapse": "Свернуть подробности синхронизации",
		"status.actions.copy_logs": "Копировать логи",
		"status.actions.logs_copied": "Логи скопированы в буфер обмена",
		"status.actions.logs_empty": "Нет записей для копирования",
		"status.actions.copy_failed":
			"Не удалось скопировать логи в буфер обмена",
		"status.actions.sync_failed": "Не удалось запустить синхронизацию",
		"status.actions.pause_sync": "Приостановить синхронизацию",
		"status.actions.resume_sync": "Продолжить синхронизацию",
		"status.actions.toggle_failed":
			"Не удалось изменить состояние синхронизации",
		"failure.stage.upload-verification": "проверка результата загрузки",
		"failure.stage.preflight": "предварительная проверка",
		"failure.stage.confirming": "подтверждение",
		"failure.stage.protected-snapshot": "защищаемый снимок",
		"failure.stage.storage-admission": "проверка хранилища",
		"failure.stage.startup": "проверка при запуске",
		"failure.stage.download": "скачивание",
		"failure.stage.upload": "загрузка на Диск",
		"failure.stage.delete_local": "локальное удаление",
		"failure.stage.delete_remote": "удаление на Диске",
		"failure.stage.conflict": "разрешение конфликта",
		"failure.stage.creating-backup": "создание резервной копии",
		"failure.stage.uploading-backup": "загрузка резервной копии",
		"failure.stage.verifying-backup": "проверка резервной копии",
		"failure.stage.protective-backup": "обязательная защитная копия",
		"failure.stage.persisting": "сохранение локального состояния",
		"failure.stage.watcher-persistence": "сохранение событий файлов",
		"failure.stage.reconciling": "финальная сверка",
		"failure.stage.encryption": "шифрование",
		"failure.stage.encryption-validation": "проверка шифрования",
		"failure.stage.encryption-rewrite": "перекодирование",
		"failure.stage.encryption-recovery": "восстановление шифрования",
		"failure.stage.physical-recovery": "незавершённые физические операции",
		"failure.stage.backup": "резервная копия",
		"failure.retry": "Повтор {attempt}/{maxAttempts}",
		"failure.category.unavailable":
			"Удалённое хранилище временно недоступно",
		"failure.category.access": "Доступ запрещён",
		"failure.category.safety": "Не выполнено условие безопасности",
		"failure.category.local": "Ошибка локальной операции",
		"failure.category.unknown": "Ошибка операции",
		"failure.stage": "Этап: {stage}",
		"failure.outcome.stopped-before-write":
			"Остановлено до перезаписи синхронизируемых файлов.",
		"failure.outcome.partial":
			"Частично выполнено; требуется завершение операции.",
		"failure.outcome.write-unconfirmed":
			"Результат записи требует проверки.",
		"failure.outcome.unknown":
			"Операция не завершена; предыдущие изменения могли примениться.",
		"failure.next.unavailable":
			"Проверьте соединение и запустите обычную синхронизацию.",
		"failure.next.access": "Проверьте токен и права доступа к папке.",
		"failure.next.safety":
			"Проверьте статус плагина и устраните блокировку перед повтором.",
		"failure.next.local":
			"Проверьте локальное хранилище и доступ к резервным копиям.",
		"failure.next.local-persistence":
			"Проверьте доступ к локальному хранилищу и повторно сохраните настройки перед синхронизацией.",
		"failure.next.unknown":
			"Проверьте статус плагина и диагностику перед повтором.",
		"notice.force_phase_protected-snapshot": "Чтение защищаемого снимка…",
		"storage.title": "Подтвердите хранилище синхронизации",
		"storage.confirm_previous":
			"{path} — ваше прежнее удалённое хранилище? Сохранение истории разрешит применение прежних удалений к этой папке. Подтверждайте только для того же хранилища.",
		"storage.confirm_new":
			"Удалённая папка {path} отличается от папки, связанной с историей синхронизации. Подключить её как новое хранилище можно после завершения ожидающих операций.",
		"storage.same": "Это прежнее хранилище",
		"storage.new": "Подключаю другое хранилище",
		"storage.blocked":
			"Синхронизация остановлена. Проверьте удалённую папку и подтвердите подключение ручной синхронизацией. Ожидающие операции должны оставаться в исходном хранилище.",
		"notice.configuration_busy":
			"Операция недоступна, пока не завершены синхронизация, архивирование или восстановление.",
		"notice.logout_recovery_pending":
			"Завершите восстановление шифрования или Force перед выходом.",
		"notice.force_busy": "Принудительная синхронизация уже выполняется.",
		"notice.force_phase_preflight": "Проверка перед синхронизацией…",
		"notice.force_phase_confirming":
			"Ожидание подтверждения принудительной синхронизации…",
		"notice.force_phase_creating-backup": "Создание резервной копии…",
		"notice.force_phase_uploading-backup": "Загрузка резервной копии…",
		"notice.force_phase_verifying-backup": "Проверка резервной копии…",
		"notice.force_phase_syncing": "Принудительная синхронизация",
		"notice.force_phase_persisting": "Сохранение состояния синхронизации…",
		"notice.force_phase_reconciling": "Завершающая проверка синхронизации",
		"notice.force_migration_completed":
			"Переход на новую версию завершён. Синхронизация выполнена.",
		"notice.force_backup_failed":
			"Резервная копия не подтверждена. Принудительная синхронизация не запущена.",
		"notice.force_finalization_pending":
			"Новый снимок сохранён. При следующей полной синхронизации плагин проверит завершение операции. Повторять замену не нужно.",
		"notice.force_resume_pending":
			"Замена не завершена. Её состояние доступно в настройках принудительной синхронизации.",
		"notice.force_flow_failed":
			"Принудительная синхронизация прервана. Проверьте соединение и статус плагина перед новым запуском. Уже переданные файлы могли измениться.",
		// Commands
		"command.sync_now": "Синхронизировать с Яндекс Диском сейчас",
		"command.toggle_sync": "Приостановить/возобновить синхронизацию",

		// Status bar
		"status.syncing": "Синхронизация...",
		"status.error": "Ошибка",
		"status.paused": "Пауза",
		"status.offline": "Офлайн",
		"status.initializing": "Инициализация...",
		"status.checking_connection": "Проверка подключения...",
		"status.encryption_required": "YD: Требуется пароль шифрования",
		"status.migration_required": "YD: Требуется миграция",
		"status.last_sync": "YD: Последний успешный обмен {time}",
		"status.ready_full": "YD: Готов",
		"status.pending_changes": "Остались изменения для синхронизации",
		"status.mobile.ready": "YD: Готов к синхронизации",
		"status.mobile.last_sync": "YD: Последний успешный обмен",
		"status.mobile.paused": "Синхронизация приостановлена",
		"status.mobile.error": "Ошибка синхронизации",
		"status.mobile.encryption": "Операция шифрования...",
		"status.mobile.backup": "Создание резервной копии...",

		// Status bar tooltips
		"status.tooltip.idle": "Статус: Готов к синхронизации",
		"status.tooltip.syncing": "Статус: Синхронизация...",
		"status.tooltip.syncing_current": "Операция: {operation}",
		"status.tooltip.session": "Сессия: {session}",
		"status.tooltip.progress": "Прогресс: {completed}/{total}",
		"status.tooltip.started": "Начало: {datetime}",
		"status.tooltip.error": "Статус: Ошибка",
		"status.tooltip.error_details": "Ошибка: {message}",
		"status.tooltip.paused": "Статус: Приостановлено",
		"status.tooltip.offline": "Статус: Нет подключения",
		"status.tooltip.initializing": "Статус: Инициализация...",
		"status.tooltip.encryption_required":
			"Статус: Синхронизация заблокирована до ввода пароля шифрования",
		"status.tooltip.migration_required":
			"Статус: Данные stable 1.1 требуют подтверждённой Force-миграции",
		"status.tooltip.last_sync": "Последний успешный обмен: {datetime}",
		"status.session.full": "Полная синхронизация",
		"status.session.force": "Принудительная синхронизация",
		"status.session.realtime": "Синхронизация изменений",
		"status.session.maintenance": "Обслуживание шифрования",

		// Operation statuses
		"status.op.preparing_local": "Подготовка локальных изменений...",
		"status.op.queued": "Ожидание очереди синхронизации...",
		"status.op.validating": "Проверка состояния синхронизации...",
		"status.op.checking_remote_folder": "Проверка удалённой папки...",
		"status.op.loading_remote_index": "Загрузка удалённого индекса...",
		"status.op.scanning_local_files": "Сканирование локальных файлов...",
		"status.op.getting_remote_files":
			"Получение списка удалённых файлов...",
		"status.op.analyzing_changes": "Анализ изменений...",
		"status.op.creating_folders": "Создание папок...",
		"status.op.uploading_files": "Загрузка файлов...",
		"status.op.downloading_files": "Скачивание файлов...",
		"status.op.receiving_initial_files": "Проверка и получение файлов...",
		"status.op.deleting_files": "Удаление файлов...",
		"status.op.deleting_remote_files": "Удаление удалённых файлов...",
		"status.op.deleting_local_files": "Удаление локальных файлов...",
		"status.op.resolving_conflicts": "Разрешение конфликтов...",
		"status.op.saving_indexes": "Сохранение индексов...",
		"status.op.applying_changes": "Применение изменений...",
		"status.op.applying_realtime": "Синхронизация локальных изменений...",
		"status.op.renaming_file": "Перемещение файла...",
		"status.op.reencoding_files": "Перекодирование файлов...",
		"status.op.cleanup": "Очистка старых данных...",
		"status.op.finalizing": "Завершение синхронизации...",
		"status.error_count": "Ошибок: {errors}",
		"status.op.conflict": "Конфликт: {path}",

		// Notices
		"notice.sync_started": "Запуск синхронизации...",
		"notice.sync_progress": "Синхронизация: {operation}",
		"notice.sync_no_changes": "Синхронизация завершена: изменений нет",
		"notice.sync_exception": "Ошибка синхронизации: {message}",
		"notice.force_sync_exception":
			"Ошибка принудительной синхронизации: {message}",
		"notice.force_backup_stale":
			"Force sync остановлен: canonical или защищаемые данные изменились после предварительной проверки. Запустите новую попытку и снова выберите вариант архива.",
		"notice.force_source_changed":
			"Force sync остановлен: выбранный источник изменился во время операции. Запустите новую попытку и снова выберите вариант архива.",
		"notice.force_cleanup_pending":
			"Новое состояние уже зафиксировано. Очистка не завершена и продолжится обычной синхронизацией; не повторяйте Force sync.",
		"notice.local_persistence_failed":
			"Не удалось сохранить локальное состояние синхронизации. Проверьте доступ к локальному хранилищу и повторно сохраните настройки перед синхронизацией.",
		"notice.sync_interrupted":
			"Синхронизация остановлена из-за выгрузки плагина.",
		"notice.remote_state_check_failed":
			"Удалённое состояние не удалось проверить. Синхронизация остаётся заблокированной без изменений на диске.",
		"settings.migration_features_locked":
			"Шифрование и настройки только для текущего формата заблокированы до завершения миграции stable 1.1.",
		"notice.legacy_plugin_data_exposure":
			"Stable 1.1 могла скопировать локальные настройки плагина на Яндекс Диск. Удалите удалённую директорию плагина и замените OAuth-токен до миграции.",
		"notice.legacy_token_rotation_required":
			"Удалённой директории плагина больше нет, но миграция остаётся заблокированной, пока OAuth-токен не будет заменён в настройках.",
		"notice.legacy_service_collision":
			"Пользовательский путь stable 1.1 конфликтует с текущим служебным именем или правилом пути. Переименуйте его до миграции.",
		"notice.unsupported_historical_data":
			"Синхронизация заблокирована: обнаружены неподдерживаемые исторические данные. Выберите чистый удалённый каталог или вручную сбросьте старые данные после создания независимого бекапа.",
		"notice.encryption_transition_error":
			"Ошибка операции шифрования: {message}",
		"notice.legacy_index_blocked":
			"Текущая версия плагина обнаружила индекс синхронизации stable 1.x. Обновите все устройства, выберите вариант архива и один раз выполните Force sync на авторитетном устройстве, чтобы создать текущий canonical index.",
		"notice.unreadable_index_blocked":
			"Удалённый индекс синхронизации не удалось декодировать. Обычная синхронизация заблокирована для защиты данных. Создайте резервную копию и выберите авторитетную сторону через Force sync.",
		"notice.invalid_index_blocked":
			"Текущий удалённый индекс синхронизации имеет недопустимую структуру. Обычная синхронизация заблокирована без изменения удалённых данных. Создайте резервную копию и выберите авторитетную сторону через Force sync.",
		"notice.epoch_adopted":
			"Новое удалённое состояние принято, локальные изменения объединены.",
		"notice.epoch_adopted_conflicts":
			"Новое удалённое состояние принято; локальные изменения объединены, создано конфликтных копий: {conflicts}.",
		"notice.ambiguous_index_blocked":
			"Обнаружено несколько lock-файлов индекса. Обычная синхронизация заблокирована; выберите авторитетную сторону и вариант архива через Force sync.",
		"notice.sync_completed":
			"Синхронизация завершена! ({successful} операций)",
		"notice.sync_error": "Синхронизация завершена с ошибками: {errors}",
		"notice.sync_paused": "Синхронизация приостановлена",
		"notice.sync_resumed": "Синхронизация возобновлена",
		"notice.token_invalid": "Ошибка: неверный токен Яндекс Диска",
		"notice.token_missing":
			"Настройте токен Яндекс Диска в настройках плагина",
		"notice.backup_started": "Создание бекапа...",
		"notice.backup_completed": "Бекап создан: {name}",

		// Modal titles

		// Modal descriptions
		"modal.operation_backup_title": "Архив перед изменением шифрования",
		"modal.operation_backup_description":
			"Можно создать полный архив перед продолжением. Существующая защита файлов при конфликтах остаётся включённой.",
		"modal.continue_without_backup": "Продолжить без архива",
		"modal.cancel_button": "Отмена",
		"modal.force_sync_legacy_devices_title":
			"Все клиенты stable 1.1 остановлены",
		"modal.force_sync_legacy_devices_desc":
			"Подтвердите, что Obsidian с плагином 1.1 отключён на всех остальных устройствах до Force-миграции.",
		"modal.close_button": "Закрыть",

		// Settings
		"settings.connection_section": "Подключение",
		"settings.oauth_instruction_1":
			"1. Выберите папку на Яндекс Диске для синхронизации",
		"status.manual_sync_required":
			"Нажмите «Синхронизировать» для подключения",
		"status.authorization_required":
			"Войдите или укажите токен для подключения",
		"settings.oauth_instruction_2": "2. Нажмите 'Управление клиентами'",
		"settings.oauth_instruction_3":
			"3. Создайте и откройте новое приложение Яндекс OAuth. Выдайте ему права на чтение и редактирование Диска, а также «Доступ к папке приложения на Диске»",
		"settings.oauth_instruction_4":
			"4. Скопируйте Client ID из настроек приложения",
		"settings.oauth_instruction_5": "5. Вставьте Client ID в инпут ниже",
		"settings.oauth_instruction_6": "6. Нажмите 'Получить токен'",
		"settings.oauth_instruction_7":
			"7. Скопируйте полученный токен и вставьте его в инпут ниже",
		"settings.oauth_instruction_8": "8. Нажмите на Синхронизировать",
		"settings.manage_clients": "Управление клиентами",
		"settings.get_token": "Получить токен",
		"settings.client_id": "Client ID",
		"settings.client_id_placeholder": "Введите Client ID",
		"settings.oauth_token": "OAuth токен",
		"settings.oauth_token_placeholder": "Введите токен",
		"settings.remote_path": "Путь на диске",
		"settings.remote_path_placeholder": "obsidian-sync/my-vault",
		"settings.automatic_sync_section": "Автоматическая синхронизация",
		"settings.realtime_sync": "Реал-тайм синхронизация",
		"settings.realtime_sync_desc":
			"Автоматическая синхронизация файлов при их создании, изменении или удалении",
		"settings.full_sync_interval": "Интервал полной синхронизации (минуты)",
		"settings.full_sync_interval_desc":
			"Как часто выполнять полную синхронизацию. 0 = только вручную",
		"settings.sync_delay": "Задержка синхронизации (мс)",
		"settings.sync_delay_desc":
			"Время ожидания после последнего изменения перед загрузкой файла",
		"settings.max_concurrency": "Макс. параллельных операций",
		"settings.max_concurrency_desc":
			"Параллельные файловые операции и независимые чтения метаданных обычной синхронизации (1-40, по умолчанию 20). Больше — выше нагрузка на API",
		"settings.file_filters_section": "Фильтры файлов",
		"notice.hidden_encryption_late":
			"Скрытый файл вне фильтров пришёл со старым ключом. Очистка приостановлена. Сохраните исходный файл за пределами папки синхронизации и повторите на этом устройстве.",
		"notice.hidden_encryption_excluded":
			"Зашифрованные скрытые файлы исключены. Перед сменой пароля или отключением шифрования включите синхронизацию скрытых файлов и разрешите их в фильтрах.",
		"notice.conflict_filtered":
			"Фильтры запрещают все имена конфликтной копии. Разрешите создание копии и повторите синхронизацию.",
		"settings.sync_hidden":
			"Синхронизировать остальные скрытые файлы и папки",
		"settings.sync_hidden_desc":
			"Файлы и папки с точкой в начале имени, включая настройки Obsidian. Исключения действуют всегда. При отключении копии сохранятся.",
		"settings.hidden_pattern_title": "Скрытые пути в сохранённых паттернах",
		"settings.hidden_pattern_warning":
			"По новым правилам сохранённые паттерны могут включить скрытые папки со всем содержимым даже при выключенном переключателе. В них могут быть личные данные и код плагинов. Исключения действуют всегда. Изменить выбор можно в разделе «Фильтры файлов».",
		"settings.hidden_pattern_keep": "Оставить прежние правила",
		"settings.hidden_pattern_apply": "Применить новые правила",
		"settings.hidden_pattern_legacy":
			"Действуют прежние правила. Чтобы паттерны вроде «{pattern}» включали скрытые пути независимо от переключателя, примените новые правила.",
		"settings.hidden_pattern_active":
			"При выключенном переключателе правило «{pattern}» может включить скрытые пути. Исключения имеют приоритет.",
		"settings.hidden_pattern_broad":
			"Такое правило может охватить все скрытые папки в корне хранилища.",
		"settings.hidden_migration":
			"Синхронизация настроек Obsidian на этом устройстве приостановлена. Если её возобновить, плагин будет синхронизировать и другие скрытые файлы и папки, разрешённые фильтрами.",
		"settings.hidden_warning":
			"В скрытых папках могут быть личные данные и код сторонних плагинов. Синхронизируйте только доверенные хранилища. До включения можно добавить исключения, например .git/** или {configDir}/workspace.json. Для применения некоторых настроек потребуется перезапуск Obsidian.",
		"settings.hidden_enable": "Включить синхронизацию скрытых файлов",
		"settings.hidden_decline": "Оставить выключенной",
		"settings.filters_action_blocked":
			"Фильтры файлов изменились. Откройте настройки заново и повторите действие.",
		"settings.include_patterns": "Паттерны включения",
		"settings.include_patterns_desc":
			"Один паттерн на строку. ** включает обычные файлы на любой глубине. Чтобы добавить настройки Obsidian, оставьте ** и впишите {configDir} на следующей строке.",
		"settings.include_patterns_placeholder": "**/*",
		"settings.exclude_patterns": "Паттерны исключения",
		"settings.exclude_patterns_desc":
			"По одному пути или паттерну на строку от корня хранилища. Например, .git/** исключает папку .git со всем содержимым.",
		"settings.exclude_patterns_placeholder": "workspace*",
		"settings.logging_section": "Логирование",
		"settings.enable_debug_logging": "Включить отладочное логирование",
		"settings.enable_debug_logging_desc":
			"Записывать подробную отладочную информацию в консоль и файл",
		"settings.log_to_file": "Писать логи в файл",
		"settings.log_to_file_desc":
			"Сохранять логи в папку данных плагина для диагностики",
		"settings.copy_logs_button": "Копировать логи",
		"settings.copy_logs_desc":
			"Будет скопировано {count} символов — последние записи, максимум {limit}",
		"settings.logs_loading": "Читаем размер журнала…",
		"settings.logs_unavailable":
			"Размер журнала недоступен. Можно повторить копирование.",
		"notice.logs_copied_count":
			"В буфер скопировано {count} символов журнала",
		"settings.open_logs_button": "Открыть файл логов",
		"settings.log_file_missing": "Файл логов пока не создан",
		"settings.open_logs_failed": "Не удалось открыть файл логов",
		"settings.clear_logs_button": "Очистить файл логов",
		"settings.information_section": "Информация",
		"settings.device_id": "ID устройства",
		"settings.device_id_desc": "Уникальный идентификатор этого устройства",
		"settings.sync_button": "Синхронизировать",
		"settings.backup_section": "Резервное копирование",
		"settings.backup_desc":
			"Бекап будет сохранен как zip архив в папку .backup на диске",
		"settings.backup_never": "Не создавался",
		"settings.backup_unavailable": "Статус резервных копий недоступен",
		"settings.backup_button": "Сделать бекап",
		"settings.backup_show_all": "Показать все бекапы",
		"settings.backup_in_progress": "Создание...",
		"settings.backup_success": "Бекап создан!",
		"settings.backup_error": "Ошибка бекапа",

		// Backup list modal
		"backup_list.title": "Доступные бекапы",
		"backup_list.loading": "Загрузка бекапов...",
		"backup_list.no_backups": "Бекапы не найдены",
		"backup_list.date": "Дата",
		"backup_list.size": "Размер",
		"backup_list.actions": "Действия",
		"backup_list.download": "Скачать",

		// Backup download notices
		"notice.backup_download_started": "Скачивание бекапа...",
		"notice.backup_download_completed": "Бекап скачан: {name}",
		"notice.backup_download_failed": "Ошибка скачивания бекапа",
		"notice.backup_list_load_failed": "Ошибка загрузки списка бекапов",
		"notice.logs_cleared": "Логи очищены",

		// Generic strings
		// Encryption
		"settings.encryption_section": "Шифрование",
		"settings.encryption_desc":
			"Включить сквозное шифрование для файлов на Яндекс.Диске",
		"settings.encryption_status_active": "Шифрование активно",
		"settings.encryption_change_password": "Сменить пароль",
		"modal.encryption_enable_title": "Включение шифрования",
		"modal.encryption_enable_warning":
			"Включение шифрования перезапишет ВСЕ файлы на Яндекс.Диске зашифрованными версиями. Если вы забудете пароль, доступ к данным будет безвозвратно утерян.",
		"modal.encryption_password_label": "Пароль",
		"modal.encryption_confirm_label": "Подтверждение пароля",
		"modal.encryption_password_mismatch": "Пароли не совпадают",
		"modal.encryption_password_length":
			"Пароль должен содержать от {min} до {max} символов.",
		"modal.encryption_enter_password": "Введите пароль шифрования",
		"modal.encryption_disable_title": "Отключение шифрования",
		"modal.encryption_change_password_title": "Смена пароля шифрования",
		"modal.encryption_enter_current_password":
			"Введите текущий пароль шифрования",
		"modal.encryption_change_password_button": "Сменить пароль",
		"modal.encryption_disable_warning":
			"Отключение шифрования заново загрузит все файлы на Яндекс.Диск в открытом виде и удалит удалённый маркер шифрования.",
		"modal.encryption_connect_title": "Подключить зашифрованное хранилище",
		"modal.encryption_connect_desc":
			"Шифрование было включено на другом устройстве. Введите тот же пароль шифрования, чтобы подключить это устройство. До ввода пароля синхронизация остановлена.",
		"modal.encryption_rotated_title": "Пароль шифрования изменён",
		"modal.encryption_rotated_desc":
			"Пароль шифрования был изменён на другом устройстве. Введите новый пароль, чтобы продолжить синхронизацию на этом устройстве.",
		"modal.encryption_recovery_title": "Завершить изменение шифрования",
		"modal.encryption_recovery_desc":
			"Другое устройство зафиксировало изменение шифрования. Введите пароль transition manifest, чтобы проверить его и безопасно завершить восстановление.",
		"modal.encryption_connect_button": "Подключить",
		"modal.backup_password_title": "Открыть зашифрованный backup",
		"modal.backup_password_desc":
			"Введите пароль, с которым был создан этот backup.",
		"modal.backup_password_button": "Открыть backup",
		"modal.encryption_connect_privacy":
			"Пароль хранится только на этом устройстве и никогда не отправляется на Яндекс.Диск.",
		"notice.encryption_enabled":
			"Шифрование включено. Все файлы зашифрованы и синхронизированы.",
		"settings.encryption_info_title": "О шифровании",
		"settings.encryption_info_how":
			"Усиленное шифрование использует PBKDF2 (600 000 итераций), разделённые HKDF-ключи, AES-256-GCM для содержимого и детерминированный AES-SIV для имён.",
		"settings.encryption_info_warning":
			"Предупреждение: При утере пароля зашифрованные файлы невозможно расшифровать. Механизма восстановления пароля нет.",
		"settings.encryption_info_password":
			"Пароль хранится локально в настройках плагина и никогда не отправляется в удалённое хранилище.",
		"notice.encryption_reference_received":
			"Получен эталон хранилища с устройства, изменившего шифрование. Локальные изменения прежнего поколения не будут отправлены.",
		"notice.encryption_replacement_warning":
			"Нельзя менять хранилище здесь и на других устройствах до завершения операции. Это устройство — эталон; одновременные изменения других устройств будут перезаписаны.",
		"notice.encryption_syncing":
			"Включение шифрования. Перезапись файлов...",
		"notice.encryption_disabling":
			"Шифрование отключается. Перезапись файлов в открытом виде...",
		"notice.encryption_disabled": "Шифрование отключено",
		"notice.encryption_disabled_remotely":
			"Шифрование было отключено на другом устройстве. Переключено в режим без шифрования.",
		"notice.encryption_wrong_password":
			"Неверный пароль. Файлы могут отображаться как повреждённые.",
		"notice.encryption_password_required":
			"Обнаружено зашифрованное хранилище. Введите пароль шифрования на этом устройстве, чтобы продолжить синхронизацию.",
		"notice.encryption_remote_busy":
			"Настройка шифрования выполняется на другом устройстве. Дождитесь завершения и повторите попытку.",
		"notice.encryption_remote_missing":
			"Удалённый маркер шифрования отсутствует. Синхронизация заблокирована, чтобы не повредить данные.",
		"notice.encryption_password_changed_remote":
			"Пароль шифрования был изменён на другом устройстве. Введите новый пароль, чтобы продолжить синхронизацию.",
		"notice.encryption_state_check_failed":
			"Не удалось проверить состояние шифрования на диске: {error}",
		"notice.encryption_state_changed":
			"Состояние шифрования на диске изменилось во время синхронизации. Текущая сессия безопасно остановлена.",
		"notice.encryption_sync_failed":
			"Синхронизация шифрования завершилась с ошибками: {errors}",
		"notice.encryption_disable_partial":
			"Переход шифрования не завершён. Не меняйте хранилище ни на одном устройстве. Повторите синхронизацию для продолжения восстановления.",
		"notice.encryption_connected":
			"Зашифрованное хранилище подключено на этом устройстве",
		"notice.encryption_password_rotating":
			"Смена пароля шифрования. Перезапись зашифрованных файлов...",
		"notice.encryption_password_changed":
			"Пароль шифрования изменён. Другие устройства запросят новый пароль.",
		"modal.encryption_enable_with_backup": "Продолжить",

		"generic.yes": "Да",
		"generic.confirm": "Подтвердить",

		// Force sync
		"settings.force_sync_section": "Принудительная синхронизация",
		"settings.force_sync_desc":
			"Принудительная синхронизация игнорирует все условия (даты, хеши файлов, индексы). Создаёт точную копию в указанном направлении.",
		"settings.force_sync_from_local_button": "Синхр. локальное → удалённое",
		"settings.force_sync_from_remote_button":
			"Синхр. удалённое → локальное",
		"modal.force_sync_title": "Принудительная синхронизация",
		"modal.force_sync_from_local_text":
			"Выбранные фильтрами файлы на Диске будут заменены локальными, а выбранные файлы, отсутствующие локально, — удалены навсегда.",
		"modal.force_sync_from_remote_text":
			"Выбранные фильтрами локальные файлы будут заменены версиями с Диска. Удаление учитывает настройку Obsidian.",
		"modal.force_sync_warning": "Отменить замену нельзя.",
		"modal.force_sync_recommend_backup":
			"Архив необязателен. Без него защитные и конфликтные копии не создаются.",
		"modal.force_sync_backup_button": "Создать бекап и продолжить",
		"notice.force_sync_from_local_started":
			"Принудительная синхронизация из локального в удалённое...",
		"notice.force_sync_from_remote_started":
			"Принудительная синхронизация из удалённого в локальное...",
		"notice.force_sync_completed":
			"Принудительная синхронизация завершена! ({successful} операций)",
	},
};
