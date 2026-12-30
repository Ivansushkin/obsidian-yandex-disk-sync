# Direct Force replacement

A confirmed Force copies the selected physical source to final paths, including
empty folders, and rebuilds the canonical index in a fresh epoch. Previous
index history, tombstones and queues cannot choose the winner. A verified empty
selection can clear the selected destination after explicit confirmation.
Missing roots, incomplete reads and authentication errors cannot authorize that.

**Avoid concurrent replacements.** Force requires no peer shutdown and provides
no server fencing. A request already dispatched by another device can land
after verification. Local guards, exclusive creation and signed URLs cannot
prevent that loss. Force creates no remote staging, leases, locks, MOVE operations
or protective/conflict copies. Remote deletion is permanent. Local deletion
uses Obsidian's preference, which can also be permanent.

## Prepare and confirm

[ForceSyncController](../src/sync/workflows/force-controller.ts) owns one dialog
and reservation from read-only preparation through result. Duplicate clicks
share it. Password retry, direction, paths, count, encryption, filters, preserved
exceptions and any empty-source warning precede destructive confirmation.
Only a confirmed plan for this direction can enter the engine.

[Archive](BACKUP.md) defaults off. If selected, verify the previous destination
before reset, including user files outside the replacement filters. Failure
offers retry, uncheck or cancel in the dialog. Closing during preparation or
archiving cancels replacement and waits for admitted work. Once replacement
starts, closing only hides progress. Unload or connection revocation stops new
writes, including retries. The indicator tracks the operation through persistence.

[prepareForceReplacement and scanSource](../src/sync/workflows/force-replacement.ts)
validate the source independently of ordinary startup admission.

|          | Device → Disk (`from_local`)                                                                                                                                                                                            | Disk → device (`from_remote`)                                                                                                                                                                                                                  |
| -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Source   | Read selected local files. A physical listing that omits a selected Vault entry fails. A missing destination root can be created.                                                                                       | Require a readable remote root. Check names and portable collisions before contents. Authenticate selected files. Keep remote user bytes and install plaintext locally.                                                                        |
| Manifest | Authenticate old encrypted names even with a corrupt index. Output follows local settings. Reuse an existing codec and salt when keeping encryption. Only a new encrypted destination gets fresh `hardened` parameters. | A valid manifest determines the codec. Preserve stable settings. Confirmed absence selects plaintext names and bytes even with stale local encryption settings. Lost parameters cannot be reconstructed.                                       |
| Blockers | Refuse codec removal that strands excluded ciphertext. Use the dedicated [encryption workflow](E2E_ENCRYPTION.md) to change modes.                                                                                      | Preserve objects outside the Vault tree. A raw-only directory can accept children. An existing raw-only file requires identical SHA-256. Conflicting types, names or bytes stop preparation. Restart Obsidian to apply replaced configuration. |

Both directions reject corrupt, unsupported or unreadable manifests, including
a 404 after observing manifest metadata. Stop if retained bytes need an earlier
encryption receipt or retired encrypted trash cannot be classified safely.

- Freeze configuration directory, include/exclude patterns and hidden rules on
  both sides. With `hiddenPatternMode: "explicit"`, explicit hidden includes
  override the switch and exclusions win. Older snapshots keep their original
  meaning. Traversing an ancestor grants no right to remove it.
- [Shared path rules](../src/utils/path-utils.ts) protect both roots, root
  `.trash` including case variants, `.backup`, plugin storage and service paths.
  Only root lock **files** with a nonempty suffix qualify for lock cleanup,
  including on retry. Nested names, directories and the bare prefix do not.
- Skip protected and excluded raw paths before decoding, then apply logical
  filters. Skip an undecodable directory on Disk only when a complete unfiltered
  raw traversal proves it has no file descendants. Repeat before purge.
- Recheck source mode around the confirmed scan. Changed bytes at the same path
  can enter the plan. **Losing a confirmed file or directory before reset stops
  the run.** A smaller or empty selection requires new confirmation. Reads do
  not freeze the source for the rest of the operation.

## Reset once, resume individual actions

[force-state.ts](../src/sync/workflows/force-state.ts) validates the local
`direct-v1` checkpoint. [applyForceReplacement](../src/sync/workflows/force-replacement.ts)
persists the operation ID, epoch, source digest, directories, remaining actions
and `force-safety-v1` before destructive work. Safety binds the selection,
original manifest hash, installation and narrowing flags, and observed targets
by side, logical/raw path, type and file SHA-256. Download old raw bytes if Disk
omits the hash, even without an archive. When archiving, compare deletion targets
with the verified snapshot before saving the plan.

1. **Reset.** A saved `originalCanonicalFingerprint` may authorize one initial
   reset. Verify device, operation, epoch, root, source digest and directories,
   selection, requested archive, manifest, locks and original index hash or
   vacant slot. Persist consumption **before** dispatch. Create the first marker
   exclusively. A crash after consumption requires the matching marker even if
   the request never arrived. Never repeat the reset.
2. **Purging.** Verify root, manifest, epoch, device and own Force marker before
   continuing. Expand subtree removal into original descendants, check file
   type and hash before DELETE, and remove empty directories bottom up.
   Confirmed absence retires a delete. Changed remote targets, type changes
   and failed reads retain affected actions. Late local work narrows deletions
   to unaffected strict descendants. Preserve nonempty parents.
3. **Copying.** Defer mkdir and copy where a pending deletion intersects.
   Recheck vacancy, ancestors and portable aliases, including raw-only objects.
   Never remove a new blocker implicitly. A hidden local creation uses a
   verified temporary file in the plugin's incoming directory. Preserve late
   local edits for ordinary sync, using verified source metadata as baseline.
   Save verified outcomes before counting them or publishing partial progress.
   A failed save leaves the path pending even if bytes arrived.
4. **Publishing.** When no actions remain, install the matching manifest or
   verify absence for plaintext. Skip DELETE for an absent manifest and
   check again. Save `stage: "publishing"` before the final index PUT.

A definite per-path failure allows independent transfers to continue. An
unresolved PUT or loss of ownership stops new writes. Partial publication
retains `maintenance.kind: "force"` with empty `cleanup`. The local checkpoint
owns the remaining work. No failure or deferral grants success or epoch ACK.

### Source disappears during copying

`confirmForceSourceAbsent` requires repeated observations of a missing file or
directory at the exact path, with a readable local root or the same remote
root ID. Invalid metadata, read drift or decryption failure keeps the action
pending. Save confirmed absence by removing the obsolete transfer and updating
the digest. For device → Disk, first inspect any existing upload. If the local
source vanished, accept only remote bytes matching the saved source hash and
include them in canonical. A mismatch or unverified write remains pending.

## Publication and recovery

[IndexManager](../src/sync/canonical/manager.ts) delegates to
[ForcePublication](../src/sync/canonical/force-publication.ts), which validates, encodes,
directly replaces and verifies the final raw canonical path. This bypasses
ordinary exclusive MOVE. Carry forward applicable overwrite intents only for
included files. Device → Disk may drop exact unused or refused reservations
from this device in the same root and prior epoch. Keep ambiguous and compacted
evidence.

Manual, startup and scheduled full resume before ordinary merge. Realtime waits.
Resume with the same operation and epoch, without another archive or completed
purge. Verify the saved digest, codec, root, selection and authority again.

Choosing a direction prepares a **new** replacement. The result dialog can
show recovery guidance only for the matching confirmed operation ID. The
Force section shows the current checkpoint. Outstanding uploads block both
restoring filters and retiring a task. A changed root or configuration folder
blocks these actions as well. A committed result awaiting finalization must
never suggest restarting the purge.

Renewing the same OAuth grant during a confirmed check for a completed
successor keeps that decision valid for the same task and settings view.
Recheck task identity, connection, selection and codec after renewal and
before retiring the old task. Closing the view or editing filters cancels
the check. Retirement never starts a new replacement.

| Restart observation                                                          | Permitted action                                                                                                                                                                     |
| ---------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Old scoped operation, unconfirmed `prepared` state or newly protected action | Require a new confirmed plan. Never widen old actions. Without safety evidence, only local completion of a proven publication is possible. Restore a changed selection or reconfirm. |
| [Pending PUT](LOCAL_REPLACEMENT_RECOVERY.md)                                 | First check the exact physical bytes. Only one outstanding final canonical PUT may use the successor rule below.                                                                     |
| No outstanding PUT, own maintenance                                          | Resume remaining work or finish publication.                                                                                                                                         |
| Verified final index or later ordinary revision in the same epoch            | Finish locally using the files copied by Force. A resuming full can then receive the later revision.                                                                                 |
| Foreign epoch, active successor or ambiguous observation                     | Pause. After verifying a completed foreign generation, the user may explicitly retire the suspended task, keeping offline edits and queues for ordinary full.                        |

`confirmForceSuccessor` requires `direct-v1`, phase `cleanup`, stage `publishing`,
completed reset, no actions or completion receipt, and matching device, task,
path, root and epoch. Check source digest, codec, manifest and absence of locks.
Only a strictly later revision without maintenance proves advancement beyond
the final PUT. Different bytes at the same revision or an active marker do
not. This retires only that transport entry.

Successful persistence installs the baseline, clears pre-Force work and the
checkpoint, and acknowledges only unchanged covered watcher signatures
(legacy cutoff IDs remain readable). Preserve later events and explicit pause.
No extra full is required for Force success. Missing legacy completion loads
as null. Downgrade during recovery is unsupported.

## Receiving a completed Force on another device

[Ordinary full](../src/sync/workflows/full.ts) checks the new epoch and
encryption before replay. When offline decisions are required, accept receives
Disk with ordinary protection, preserve applies the offline delta, and later
leaves work unacknowledged. Replan saved `force-reset` removals before touching
late edits. Removing a stale local file must never publish a tombstone against
a recreation on Disk. Excluded files stay outside replacement.

## Checks

Use [scenario IDs](SYNC_USER_SCENARIOS.md) with the following entry points.

- [direct-force](../tests/direct-force.test.ts) — `FORCE-DIRECT-001…011`,
  `FORCE-DIRECT-017…019`, `FORCE-DIRECT-021…040`, `FORCE-DIRECT-041…045`.
  For bounded read windows see
  [parallelism](PARALLELIZATION.md) and `FORCE-DIRECT-031/032`.
- [backup-manager](../tests/backup-manager.test.ts), [direct-force](../tests/direct-force.test.ts)
  and [sync-user-flows](../tests/sync-user-flows.test.ts) — `FORCE-DIRECT-046…049`.
- [force-replacement](../tests/force-replacement.test.ts) and
  [concurrent-sync](../tests/concurrent-sync.test.ts) — `MULTI-012`,
  `FORCE-DIRECT-008/012/017/050`, `CONCURRENT-005/008`.
- [force-sync-controller](../tests/force-sync-controller.test.ts) —
  `FORCE-DIRECT-016/019/022/023`. [Manual checks](SMOKE_TESTS.md) require
  `TC-07` and `TC-FORCE-REPLACE-01` on two actual Obsidian profiles and a
  disposable Disk root in plaintext and encrypted modes. The fencing suite
  diagnoses concurrency limits and is outside this acceptance contract.
