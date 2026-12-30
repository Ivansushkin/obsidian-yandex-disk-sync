# Yandex Disk Sync for Obsidian

[Русский](README_RU.md)

Synchronize your Obsidian vault between computers, phones and tablets through
Yandex Disk. The plugin works on Windows, macOS, Linux, iOS and Android.

> [!WARNING]
> **Use this plugin at your own risk. It does not guarantee the safety or
> preservation of your data. The author is not responsible for the safety or
> preservation of your data.** Errors or synchronization failures may cause data
> loss. Keep an independent backup of important files before using the plugin.
> Deletions propagate to other devices, and Force sync replaces destination files.
> Synchronization does not replace a backup.

**Privacy:** The plugin collects no metrics, usage analytics or telemetry. It does
not send your files, OAuth token or encryption password to the author. The author
has no access to your vault through the plugin.

**Interface languages:** English · Русский · Қазақша · Беларуская · O‘zbekcha.
The interface follows Obsidian's language. You can choose another language in
the plugin settings.

## Features

- Two-way synchronization, automatic uploads when files change and periodic full sync.
- Synchronization of deletions, with copies of displaced local content and conflict handling.
- Include/exclude filters and optional synchronization of Obsidian settings.
- ZIP backups stored on Yandex Disk.
- Force synchronization from a selected device or from the cloud.
- Optional end-to-end encryption of file contents and names.

## Installation

### Manual installation

1. Download `main.js`, `manifest.json` and `styles.css` from the
   [latest release](https://github.com/Ivansushkin/obsidian-yandex-disk-sync/releases/latest).
2. Create `<Vault>/.obsidian/plugins/yandex-disk-sync/` in your vault.
3. Copy the three files into that folder.
4. Restart Obsidian.
5. Enable **Yandex Disk Sync** in **Settings → Community plugins**.

### Preview testing with BRAT

Install [BRAT](https://github.com/TfTHacker/obsidian42-brat) and add
`Ivansushkin/obsidian-yandex-disk-sync` as a repository. Use BRAT to check for updates.

## First connection

1. Back up the vault. Before upgrading, read the [release notes](CHANGELOG.md)
   and update **all devices**. Older versions cannot read an index containing
   pending overwrites.
2. In plugin settings, choose a separate Disk folder per vault, such as
   `obsidian-sync/my-vault`. Check the [file filters](#file-filters).
3. Choose **Sign in with Yandex** and click **Sign in**. Approve access in the
   browser and let it reopen the same vault. If Obsidian restarts or the attempt
   expires, start sign-in again.
4. Click **Synchronize** to start the first full sync. Repeat this step after
   manually changing the token or Disk folder. If a transfer fails, retry it
   without signing in again.

**Manual token (advanced)** is available if shared sign-in is unavailable or
you prefer your own app. Register it in [Yandex OAuth](https://oauth.yandex.ru/)
with Disk read and write access. Enter its Client ID, click **Get token**,
paste the token, then click **Sign in** and **Synchronize**. Existing manual
connections keep working. Starting shared sign-in clears the previous manual
Client ID and token even if you cancel. The plugin checks the folder identity
before accepting the new connection.

**On another device**, use the same account, Disk folder and encryption
password when prompted. An empty Disk folder receives local files. When
cloud files exist, the new device takes those versions first, saves differing
local versions under `.obsidian/plugins/yandex-disk-sync/overwritten/` by
default, then uploads local-only files.

## Everyday use

- **Real-time sync** uploads local edits after the configured delay. **Max
  concurrent operations** limits parallel transfers and metadata reads.
- **Full sync** checks both sides, including files Obsidian missed. Set the
  interval to zero to disable scheduled checks. Run **Synchronize** to fetch
  changes from other devices on demand.
- The command palette offers sync, pause/resume and backup. Open **YD** for
  progress, last success, errors, controls and logs. An idle indicator does
  not confirm that you have received other devices' changes.
- Full sync checks unconfirmed uploads automatically. While waiting, it can
  download new files that do not overlap your changes. If an old upload
  arrives late, full sync on a device with the published contents restores
  them under the original name and keeps different bytes in a conflict file.
  A device without those contents waits for another device to restore the file.
- Once Disk accepts a file, scheduled checks continue after a restart, a
  temporary connection loss or a change on another device. If you paused
  sync, press **Resume synchronization** once. The status shows when the plugin will
  check automatically. A zero interval leaves checks to the regular sync
  command. You do not need to upload the file again.

### File filters

**Sync other hidden files and folders** is off by default. If you synced
settings before upgrading, confirm the expanded selection on each device.
Turning it off leaves both copies in place. You can adopt the new rules
later in File filters.

- A leading dot at any depth counts, e.g. `Notes/.private/a.md`. The switch
  also covers the active Obsidian configuration folder. Extensions and OS
  attributes do not affect the rule.
- To add just one hidden folder to ordinary files, keep `**` and add
  `.obsidian3` on its own include line. This selects the entire folder even
  with the switch off. Exclusions always win, e.g. `.obsidian3/cache/**`
  or `.obsidian3/workspace.json` relative to the vault root.
- Both lists apply together when you leave settings, start manual sync there
  or change the switch. Hidden files use the same conflict rules as notes.
  Root `.trash`, service files, this plugin's own data and `.backup` stay excluded.

Enter one pattern per line. `*` matches within one path segment. `**` can
also match across folder boundaries.

| Include patterns     | Hidden files | Files selected                                     |
| -------------------- | ------------ | -------------------------------------------------- |
| Empty or `**`        | Off          | Regular files at any depth                         |
| `**` and `.obsidian` | Off          | Regular files and eligible contents of `.obsidian` |
| Only `.obsidian`     | Off          | Only eligible contents of `.obsidian`              |
| `**`                 | On           | Regular and hidden files at any depth              |

Exclusions apply to every row. `workspace.json` excludes the file at the
vault root. Use `.obsidian/workspace.json` for the file inside settings.

Review exclusions such as `.git/**` first. Hidden folders can contain private
data and executable plugin code. Sync only trusted vaults. Some settings
require an Obsidian restart.

### Conflicts and deletions

When both sides change a file, the plugin preserves a conflict copy. During
ordinary sync, a file deletion takes priority over a concurrent edit; displaced
local content is preserved before replacement or deletion. Review conflict and
protective copies before removing them.

If the include list prevents saving a conflict copy, keep the current patterns
and add one that matches the copy, or clear the include list to select all
files. Exclusions and the hidden files setting still apply.

If the connection drops while sending a file, run sync again. The plugin
checks Disk and compares both versions before sending any changes. If Disk
explicitly accepted the upload for processing, sync waits for confirmation.

For details, see [conflict handling](docs/CONFLICTS.md).

## Backups

Create a ZIP archive from the backup section in plugin settings or the command
palette. Archives contain files selected by the synchronization filters and are
stored in `.backup` inside the remote folder. The backup list is shared between
devices.

Encrypted archives require the password used when they were created. Downloading
one through the plugin decrypts it into a regular ZIP file. Keep independent
copies of important backups outside the synchronized storage.

See [backup documentation](docs/BACKUP.md).

## Force synchronization

Use Force only when you want to replace one side with the other:

- **Local → Disk:** replace selected cloud files with files from this device.
- **Disk → local:** replace selected local files with files from Yandex Disk.

Both directions respect include/exclude filters, the hidden files switch
and protected paths. Excluded files and the running sync plugin are preserved.

> **Force replaces destination files**
>
> Check the direction and source before confirming. The confirmation dialog
> offers an archive, disabled by default. Without it, Force creates no protective
> or conflict copies. An empty source at confirmation clears the selected destination.
> If a selected source disappears before clearing starts, Force stops.

An unreadable source blocks replacement. Full sync resumes only after checking
the replacement, filters and remaining targets. If the selection changed,
restore the previous filters and hidden files setting or confirm a new replacement.
The Force sync section shows the remaining work and lets you check for a
completed replacement on another device.

Let other devices finish uploading before starting Force. Requests already sent
can still change files or the index. Restart Obsidian after replacing its settings.

See [Force documentation](docs/FORCE_SYNC.md).

## Encryption

End-to-end encryption protects file contents and names on Yandex Disk. Local
vault files remain readable in Obsidian. File contents use AES-256-GCM and names
use AES-SIV.

To enable encryption, open the encryption section in plugin settings, enter and
confirm a password, then choose whether to create an archive before continuing.
Keep the password in a password manager: it cannot be recovered, and encrypted
cloud data cannot be read without it.

Enabling, disabling or changing the encryption password uses the initiating
device's local files as the reference within the sync filters. Cloud-only files
and older offline edits from other devices are not merged into that reference.
Save any needed copies separately, and do not edit the vault on any device until
the operation finishes.

See [encryption documentation](docs/E2E_ENCRYPTION.md).

## Security and limitations

- The OAuth token and encryption password are stored in plaintext in local plugin
  data. Do not share that directory or diagnostics containing secrets.
- The plugin sends synchronized data to Yandex Disk and collects no telemetry.
  The encryption password is never sent to Yandex Disk.
- Removing plugin data does not revoke the OAuth token; revoke unused tokens
  through Yandex OAuth.
- Ordinary sync does not transfer empty folders; Force does. Symlinks and special
  file attributes are not synchronized.
- Storage quotas, file-size limits and throttling depend on Yandex Disk.
- ZIP creation keeps archive files in memory; large vaults may exceed the memory
  available on a device.

For technical details and development instructions, see the
[documentation guide](docs/README.md).

## License

[MIT](LICENSE). This is a community plugin, not an official product of Obsidian
or Yandex.
