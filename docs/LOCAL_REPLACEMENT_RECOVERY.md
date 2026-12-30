# Local replacement reception recovery

Identify the owner before changing a checkpoint. All local records below share
one [plugin snapshot](../src/plugin-persistence.ts). Keep file contents, signed
URLs and passwords out of receipts, safety evidence and the upload journal.
Force can retain its codec password separately in local recovery state. Keep `plugin-data` and
the FIFO schema intact. Older readers can reject optional fields. Finish work
on a compatible build before moving a profile. Downgrade with these records is
unsupported.

| Record                          | Decision it supports                                                    | Owner                                                                  |
| ------------------------------- | ----------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| `localState.replacementReceive` | Which local originals can still be replaced during encryption adoption? | [encryption-adoption.ts](../src/sync/workflows/encryption-adoption.ts) |
| `forceRecovery.direct`          | Which confirmed deletes, copies and publication steps remain?           | [Force recovery](FORCE_SYNC.md)                                        |
| `pendingUploads`                | Can a dispatched body be accounted for?                                 | [UploadJournal](../src/sync/local/pending-uploads.ts)                  |
| `localState.uploadRetirements`  | Can this device retire an exact canonical overwrite reservation?        | [UploadAttempts](../src/sync/local/upload-attempts.ts)                 |

[Startup](../src/main.ts) checks installation identity before saving. An idle
copy with an accessible empty installation cache gets a fresh device ID and
sequence starting at 1. Unfinished work retains its author when that cache
is empty. An unavailable cache preserves the persisted ID. A known different
ID blocks loading unfinished work, including pending receipts or retirement
entries. [The loader](../src/plugin-data-loader.ts) rejects malformed, foreign
or duplicate dispatch records. Empty upload lists are omitted.

## Receiving an encryption replacement

Before destructive reception, save operation ID, epoch, frozen selection,
initial plaintext hashes and watcher IDs with signatures. Persist applied
hashes after each target. Retry keeps the original boundary. A superseding
generation inherits both original and applied hashes. Recapturing the current
tree as disposable would lose edits made during an interrupted download.

Only unchanged originals may be removed or overwritten. Verify remote targets
even when local edits prevent writing. Preserve late creations, moves and edits
to applied files for ordinary sync. For changed file/directory blockers, reserve
conflict copies outside the blocked tree. Recheck originals, copies, descendants
and watcher generation before each removal. New descendants defer it and
excluded descendants block it.

Final persistence installs the target baseline, retires the receipt and settles
only unchanged covered watcher signatures. Failure retains recovery and the
previous causal state. Ordinary full publishes retained work after adoption.
For a [Force epoch](FORCE_SYNC.md), follow the separate epoch decision.

## Dispatch and retirement

1. Before an ordinary overwrite, persist the exact reservation for the device,
   remote path, physical root and epoch. Its ID, path, SHA-256, sequence and
   revision must match the canonical `uploadIntents` entry. A compacted summary
   with a null hash can share the ID and must survive.
2. Before sending the body, remove the reservation from the retirement list
   and save its ID in `pendingUploads` in the same snapshot. Failure blocks
   dispatch. Each entry binds device, root, epoch, operation, kind, physical
   path and raw SHA-256. A matching queued put also records logical path, size,
   plaintext hash and predecessor hash.
3. Unused or definitely refused reservations can return without a flag.
   Unambiguous success returns `written: true` locally. Only a locked merge
   accepting that live hash can retire a written reservation. Missing flags
   remain valid, `false` and extra fields are invalid. After restart these
   records permit cleanup only. A 202 or lost response gives no retirement
   right even if the expected bytes are already visible.

## Inspecting unresolved PUTs

[UploadJournal.inspect](../src/sync/local/pending-uploads.ts) checks device,
root and exact physical bytes. A matching queued version needs a stable
logical read and compatible canonical predecessor to update its baseline.
The FIFO still owns publication. A failed save restores pending evidence.

| Observation                                                        | Recovery                                                                                                                                                                                                                                                |
| ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Ordinary file, no recorded acceptance, target missing or different | Only reconciliation can discard the interrupted transport entry, including a conflict copy sent before its FIFO entry. Full compares current versions before replaying edits, renames or deletes. No receipt or revision advance.                       |
| Ordinary file, explicit 202                                        | Persist `accepted: true` before verification. Wait for matching bytes across restart. Full may also verify a later repair through the canonical intent, newer live winner and matching published conflict copy on Disk. Revision alone is insufficient. |
| Uncertain service or replacement write                             | Keep blocked until proven, possibly indefinitely. Only the single final [Force canonical PUT](FORCE_SYNC.md) allows a strictly later ordinary revision in the same verified epoch as evidence.                                                          |
| Abandoned exclusive [archive](BACKUP.md)                           | A standalone entry for a unique generated backup name can retire in the same device and root without an active replacement. It cannot authorize a purge.                                                                                                |

Manual and automatic full sync check pending uploads under the coordinator.
They may save later matching receipts while earlier ordinary PUTs remain
unresolved. In that case the same session attempts an
[independent receive](../src/sync/workflows/pending-receive.ts). It
requires owned ordinary puts, an established baseline, matching root, epoch
and codec, and no active replacement. Skip history, pending paths, collisions
and watcher overlaps. Save each creation's baseline without acknowledging
the revision or retrying the pending write. The session reports the download
count and remains unsuccessful until all uploads are resolved. It never
settles the watcher queue or advances the FIFO on a partial receive.

If a pending receipt prevents the watcher from draining renames or deletes,
preparation limits that full to independent receives. Recheck the journal
under the full session. If the last receipt arrived in between, defer and
prepare again before merging. Never acknowledge the skipped events.
During resume, the command itself owns this one follow-up so that a timer
cannot race a restored pause. A failed follow-up keeps the usual safeguards.
Receipt checks and file selection share a read-only canonical session within
one pass. Reuse requires a fresh unlocked root listing and a matching stable
hash. Close the session on every exit. Revoking the selection, configuration
folder, device, encryption context or connection interrupts the receive.
Publishing indicator or logging preferences keeps the same scope. Count a
file only after persisting its verified baseline. If the user pauses during
an admitted create, finish that check and save under the same session and
scope. Start no further writes while paused.

An accepted ordinary file can keep the configured timer running across
startup and resume. Every failure must describe pending confirmation,
an interrupted receipt read, a single writer holding the index or a changed
snapshot in the same epoch. A lost PUT response alone, an absent index
without a writer, multiple locks or a failed save cannot grant this permission.
Only a successful full sync can start the watcher. Without a periodic
interval, the next manual full sync performs the check.
If access expires mid-receive, include files saved before renewal in the
outcome of that action. A rejected renewal keeps the partial count visible.

Older validated `providerOperationId` values are accepted but never queried or
written. Offline classification uses `node scripts/probe-transfer-conditions.mjs --dry-run`.
Live probes require a disposable `YANDEX_DISK_PROBE_PATH` and externally supplied
`YANDEX_DISK_TOKEN`. Explicit `--live` retains a new subfolder. `--wait-expiry`
adds a delayed observation. A timeout cannot establish delivery.

## Checks

- [Scenarios](SYNC_USER_SCENARIOS.md) `STATE-005`, `MULTI-010`, `SAFE-022` —
  [plugin-load-safety](../tests/plugin-load-safety.test.ts), [plugin-data-loader](../tests/plugin-data-loader.test.ts).
- `TRANS-058`, `CONCURRENT-003/009/010` — [concurrent-sync](../tests/concurrent-sync.test.ts),
  [encryption-replacement](../tests/encryption-replacement.test.ts),
  [settings-lifecycle](../tests/settings-lifecycle.test.ts).
- `SAFE-021/024`, `SYNC-076…079/082/085…087/089/090`, `FORCE-DIRECT-049` —
  [sync-user-flows](../tests/sync-user-flows.test.ts),
  [settings-lifecycle](../tests/settings-lifecycle.test.ts). [Manual](SMOKE_TESTS.md)
  `TC-09`, `TC-CONCURRENT-01`, `TC-RECEIPTS-01`.
