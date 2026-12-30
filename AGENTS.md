# Yandex Disk Sync agent rules

## Start here

- Reply in Russian. Keep this file and non-trivial JSDoc in concise English.
  No emoji. Do not copy release numbers or release history into this file.
- Check branch, upstream, worktree and index before edits. Preserve unrelated work.
  Use a dedicated branch based on the latest available `origin/master` (fetch when
  possible). Never track `origin/master` from a task branch. Leave upstream unset
  until publication, then track the branch's own remote. Work on `master` only if
  explicitly requested. Never create, amend or rewrite commits without a direct request.
- Start at the [task map](docs/README.md). Read the relevant sections of
  [architecture](docs/ARCHITECTURE.md), the owning document and the
  [behavior catalogue](docs/SYNC_USER_SCENARIOS.md). Run
  `npm run --silent check:scenarios -- MOVE-009` with a scenario ID or family.
  The command validates references and locates test files. It does not execute tests.

## Editing and verification

- Use npm only. `npm install` prepares Husky. Keep hooks enabled. lint-staged runs
  ESLint fixes before Prettier on staged files while preserving unstaged hunks.
- Use braces for every control-flow body. Avoid deep nesting and redundant comments.
  Reuse stores, coordinators, transactions and utilities. A new abstraction needs
  two independent callers and must not duplicate a domain model.
- Keep lifecycle and UI composition in `src/main.ts`. Put domain logic in focused
  sync, index, watcher, backup or encryption modules. Register and clean up listeners
  and intervals through Obsidian's plugin lifecycle.
- Use browser-compatible Obsidian APIs. Node/Electron runtime dependencies require
  an explicit `isDesktopOnly` change and documented justification. No telemetry or
  remote code execution. Keep `manifest.json.id` stable.
- After edits run `npm run lint:fix` then `npm run format`. Check the resulting diff.
  After code changes run `npm test`, `npm run lint`, `npm run build`,
  `npm run format:check` and `git diff --check`. Use `CI=true npm run build`
  to keep output in `build/` without deploying to a vault.
- Build output is `main.js`, `manifest.json`, `styles.css`. Never commit generated
  files, `build/`, root `main.js`, `node_modules/` or local configuration. For optional
  deployment set [`YANDEX_PLUGIN_PATHS`](docs/README.md#установка-в-несколько-хранилищ)
  in the local `.env` only. Fall back to `YANDEX_PLUGIN_PATH` for one destination.
  Use `npm run build -- --no-install` to skip installation. See [build requirements](docs/AUTHORIZATION.md).
- Passwords and OAuth tokens belong only in local plugin data. Never put them in
  the index, manifest or synced files. Never log secrets, keys, ciphertext, file
  contents or the full index. Use safe IDs, sizes and short SHA-256 values.

## Synchronization invariants

- One `SyncCoordinator` serializes full, realtime, Force and encryption work.
  Load local state and register lifecycle callbacks before token or remote checks.
  Startup blocks are typed and transient. Save baseline, pending mutations,
  uploads, physical actions and watcher events together through existing
  persistence. Keep operation identity and FIFO order within each epoch.
- `IndexManager` alone publishes `.obsidian-sync-index.json`. Ordinary transactions
  move it exclusively to a unique lock and back. A transient `CanonicalCommitProof`
  can save a download after a stable hash-matching root listing. It never grants
  write authority. Re-read canonical and revalidate encryption before corrective PUT.
- Compare local plaintext SHA-256. For remote drift use the server fingerprint,
  falling back to server mtime against baseline. Never compare client clocks.
  Service content identity uses SHA-256, MD5, then modified+size. Resource ID
  alone is insufficient. Shared physical matchers must accept persisted SHA-256,
  MD5, resource ID and modified values without queue migration.
- Use shared `path-utils` for selection, ancestors and deepest-first cleanup.
  Protect service paths, locks, `.backup`, root `.trash` and this plugin's data.
  Invalidate folder cache observations on delete/move and token, root or codec
  changes. Recover a missing cached parent only from 404, never an exclusive 409.
- Ordinary destructive remote actions need current authority and matching
  fingerprints. Commit deletion before removing bytes. Failed mandatory copies
  block local overwrite/delete. Exact deletion beats a stale edit. New or modified
  descendants survive folder deletion. First connection receives cloud versions
  with protective copies. Later files without baseline count as new.
- [Direct Force](docs/FORCE_SYNC.md) chooses the readable source independently of
  normal admission and destination history. An unreadable source never means
  empty. Both directions honor filters, hidden rules and protections, including
  during cleanup. Only Force transfers empty folders. Preserve raw-only local
  objects and their parents during deletion. Follow Obsidian's trash preference.
- Confirm once with archive off by default. Verify a selected archive before purge.
  Keep errors in the dialog. Persist intent first. Use no staging, leases, locks,
  MOVE, protective or conflict copies. Validate, recreate and verify the final
  index directly. Force has no server fencing or mandatory peer stop.
- Preserve or rebuild the manifest for authenticated output. Authenticate encrypted
  names before cleanup. Reuse the codec for retained encrypted output and reject
  removal that strands excluded ciphertext. Stop new writes on connection change
  or unload. Continue independent actions after errors. Verify output and save
  before success. Resume `direct-v1` before ordinary merge on manual, startup or
  scheduled full. Keep operation ID and epoch. Never repeat a completed broad
  purge or widen legacy scope. A new replacement requires confirmation.
- [Encryption transitions](docs/E2E_ENCRYPTION.md) use `EncryptionTransitionController`
  over `SyncEngine` and `IndexManager` with their own archive choice. Keep canonical,
  lock and manifest names raw. The manifest is raw. Encode canonical contents
  and user paths with the active codec. Always clear transition services in
  `finally` around physical re-encoding.
- Before index publication the source mode owns recovery. Afterwards rollback
  is forbidden. Retry cleanup only under current authority and lifetime after
  admitted writes settle. Guard rejection cannot acknowledge absence. Revocation
  cannot start recovery under a new configuration.
- New encryption replacements use the initiator's filtered local reference,
  frozen scope, durable descriptor and fresh epoch. Receive before merging.
  Preserve excluded/protected objects and verified targets. Legacy checkpoints
  retain fingerprint guards and epoch. Force recovery has a separate local
  checkpoint and canonical maintenance kind.

## Compatibility and versioning

- Preserve semantic markers `sync-index`, `encryption-manifest`, `plugin-data`.
  No numeric current wire versions. Changes to markers, `hardened`, epoch/revision,
  FIFO or physical-action schema need a separate migration design, scenarios and
  verification. Do not mix incompatible clients.
- Only documented stable plaintext legacy formats can migrate. Reject unsupported
  or encrypted historical data. Persist irreversible local migration once after
  installation identity initialization and before automation. Failed initial
  persistence blocks sync. Do not retry on unload.
- For a version bump update both package files, manifest, `versions.json`,
  `CHANGELOG.md`, architecture, translations and migration messages. Retain all
  stable compatibility entries and history. No development entries in `versions.json`.

## Documentation and testing

- Keep both READMEs focused on stable behavior and setup. Put release changes in
  the changelog and technical details in the owning document. Keep architecture,
  topic guides and scenarios consistent.
- For every sync algorithm change update the catalogue with a stable ID, expected
  local, canonical and physical outcome, and an automated or manual reference.
  Run `npm run check:scenarios`. Verify behavior separately.
- No bulk unit generation or coverage targets. Before adding a test identify a
  specific failure missed at that boundary. Only test complex algorithms and
  interactions involving causality, concurrency, transactions, recovery,
  transformation or preservation. Prefer focused functional checks for other fixes.
- Use real algorithms, compact fixtures, distinct outcomes and table-driven
  variants. No large UI mocks, trivial wrappers, wording, formatting, assignments
  or implementation-detail tests. Call counts alone prove little. Assert order
  only where correctness requires it.
- Cover ambiguous network outcomes, restart, idempotent replay and no false
  success reports. For multi-device changes use independent states, offline
  return, reordered events and both plaintext and encrypted modes.
- Release requires [manual acceptance](docs/SMOKE_TESTS.md) with two independent
  Obsidian profiles and real Yandex Disk. Automated tests cannot establish it.
