# Plan: mirrored workspace (OPFS workspace + manual sync + folder mounts)

Status: **mirror-only** now implemented. All workspaces are OPFS mirror workspaces; legacy local-folder and browser-OPFS records are migrated on open (see "Implemented so far" below).

### Implemented so far

- **Single workspace kind `mirror`** (`mirror:<uuid>`), backed by an OPFS mirror directory and a `MirrorWorkspaceFileSystemProvider`; `workspaceDirectoryHandle` points at the mirror so Git and other extensions work on the working tree.
- Legacy workspace code removed: `opfsOverlay.ts` (OPFS overlay provider) and `workspaceFileSystemProvider.ts` (prefix router) are gone; local/OPFS recent creation helpers and hashes are legacy-read-only for migration.
- **Migration path**:
  - Legacy `local` recents / hashes: opening migrates by creating a mirror workspace with the folder mounted at `/`, importing source files, recording `migratedFrom: "local:<id>"`, removing the legacy recent record, and deleting the legacy `local:<folder>` OPFS overlay. `node_modules` is never copied; if `package.json` declares dependencies, the IDE shows a one-time prompt to run `npm install`.
  - Legacy `opfs` recents / hashes: opening migrates by copying the old OPFS workspace tree into a new mirror workspace (skipping `node_modules` directories and its `opfs:<name>` overlay), recording `migratedFrom: "opfs:<name>"`, cleaning up the old OPFS directories, removing the legacy record, and showing the same dependency reinstall prompt when needed.
  - Migrations are idempotent via `migratedFrom`; legacy records remain visible in recents until opened.
- **Browser-only workspaces**: `New Browser Workspace…` creates an empty mirror workspace with zero mounts; `Mirrored Workspace: Add Local Folder…` can attach local folders later.
- Initial import on creation + one or more local folder mounts attached at virtual paths, including nested mounts (`/.git` under `/`). `Mirrored Workspace: Add Local Folder…` adds further mounts.
- Explicit commands: `Mirrored Workspace: Pull from Local Folders` and `Mirrored Workspace: Push to Local Folders`.
- Optional background write-back (`dataverseIde.mirroredWorkspace.backgroundWriteBack`, **default true**): debounced push-only write-back after mirror mutations; local-folder external changes are conflict-checked before overwriting. Pending writes are flushed before workspace switches.
- Status bar indicator: synced / N unsynced files / N conflicts / syncing / sync issue, with click actions.
- Per-file conflicts are recorded instead of overwriting, and `Mirrored Workspace: Resolve Conflicts…` lets the user keep the mirror or local version.
- `dataverseIde.mirroredWorkspace.excludeDirs` (default `["node_modules"]`) controls mirror-only dirs that are never synced; applied live.
- `Mirrored Workspace: Replace Linked Folder…` and `Remove Linked Folder…` (keep files as detached workspace-only paths, or delete them); adding/replacing a mount imports it authoritatively for its virtual prefix.
- Git in mirrored workspaces uses a normal `.git` directory in OPFS and writes through the workspace provider (journaled, background-synced, change events fired), with blocked-name remapping disabled. The mirror sync engine maps mirror `.git/...` ↔ local `_git/...` (legacy local `.git` is read as a fallback but writes always target `_git`).
- First-slice limitations: empty directories are not synced; no background local-change scanning (pull remains explicit); `.git` conflicts are not mergeable (resolve per-file); direct raw-handle writes need to be converted to the provider path (Git/GitLab are converted; terminal directory-handle fallback is read-only).

Core idea:

- The workspace files live in an OPFS mirror tree; `file://` mounts that mirror.
- One or more local folders ("mounts") are attached to virtual paths in the mirror.
- Files are imported into the mirror on creation; afterwards sync happens only through explicit commands.
- A status bar item tracks unsynced changes in the mirror and sync health.
- Because the working tree is all OPFS, every worker gets one OPFS root handle and `SyncAccessHandle` works for every file.

Existing local-folder workspaces remain unchanged (real folder + `node_modules` OPFS overlay); the two kinds coexist behind the same FS backend interface described in `docs/worker-runtime-plan.md`.

---

## 1. Data model

### Workspace record

Stored in the shared `dataverse-ide` IndexedDB database (like recent workspaces):

```ts
type MirroredWorkspaceRecord = {
  id: string; // "mirror:<uuid>"
  kind: "mirror";
  name: string;
  createdAt: string;
  lastSyncedAt?: string;
  lastCheckedAt?: string;
  /** Top-level dirs present only in the mirror; never synced to local folders. */
  browserOnlyDirs: string[]; // default ["node_modules"]
  mounts: FolderMount[];
};

type FolderMount = {
  id: string;
  label: string; // display name, e.g. "Main repo", "Git dir"
  virtualPath: string; // "/" or "/repo" or "/.git" (normalized)
  handle: FileSystemDirectoryHandle;
  readonly?: boolean; // optional later: import once, never write back
};
```

The mirror's OPFS directory is keyed by the workspace `id` (not the folder name), which also fixes the same-name workspace state collision issue.

### Path ownership

Every mirror path belongs to the mount with the **longest matching virtual path prefix**:

```text
mounts: / -> folder A, /.git -> folder B
/.git/objects/ab/cd -> owned by mount B, relative "objects/ab/cd"
src/index.ts        -> owned by mount A, relative "src/index.ts"
```

- Parent mount ignores children shadowed by nested mounts. Deleting `/` on mount A does not delete `/.git` on mount B.
- Sync operations are planned per mount using its owned paths.
- Mounts may be disjoint (`/repo`, `/shared`) or nested (`/`, `/.git`) — required for the separate-git-folder use case.
- Disallow two mounts with the same virtual path; warn if two mounts resolve to the same local folder (`isSameEntry`).

### Sync metadata

Persist per mount in IndexedDB (or a hidden metadata area in OPFS):

- **Baseline** (`path -> { size, mtime, hash? }`) captured after the last successful sync; stores deleted tombstones for a grace period or until the next sync.
- **Mirror journal**: ordered set of pending operations recorded since baseline (write/delete/rename/mkdir), used for the status-bar dirty count and to build the sync plan without a full mirror scan.
- **Conflict records** (if any) so unresolved conflicts survive reloads and keep the status bar in a conflict state.

---

## 2. Creation and initial import

Command: `Workspace: New Mirrored Workspace…` (splash button + command palette).

Flow:

1. Ask for workspace name.
2. Add one or more local folders one at a time (`showDirectoryPicker`) and assign each a virtual path (default `/` for the first, then e.g. `/repo`, `/shared`, `/.git`).
3. Create the OPFS mirror directory and its metadata record.
4. Initial sync = **pull** from each mount into the mirror (respecting `browserOnlyDirs` — e.g. do not copy local `node_modules` unless explicitly requested). Show cancellable progress; handle permission loss, large files, and name collisions at mount boundaries.
5. Build the baseline and open the workspace through the normal workbench boot path.

Optional later: "Convert local workspace to mirrored workspace" (import current folder into a mirror, keep original folder as the mount).

Switch flow: URL hash becomes `#/workspace/<id>` (legacy `#/workspace/mirror/<id>`, `#/workspace/local/<id>`, and `#/workspace/opfs/<name>` URLs remain parseable) and `workspaceHash.ts` / splash recent list gain the third target kind.

---

## 3. Manual sync semantics

No background auto-sync. Sync is a user/CD command, run in a dedicated sync worker (or through the runtime worker pool), with progress and cancel.

### Commands

- `Mirrored Workspace: Sync All Folders` — bidirectional reconcile per mount.
- `Mirrored Workspace: Sync Folder…` — single mount.
- `Mirrored Workspace: Check Local Folders` — scan local folders against baseline and update the status bar without writing (optional; local checks otherwise happen at sync time).
- `Mirrored Workspace: Show Unsynced Changes` — list/quick-pick changed paths (from journal; optionally grouped by mount).
- `Mirrored Workspace: Manage Folders…` — add/remove/relink/change path.
- `Mirrored Workspace: Resolve Conflicts…` — when conflicts exist.

Possibly split "Push to folders" / "Pull from folders" later if users want one-way operations; start with one Sync command plus conflicts so normal use is simple.

### Sync algorithm (per mount)

1. Verify permission (`queryPermission`; `requestPermission` during the user gesture).
2. Scan local folder metadata for owned paths (excluding shadowed mount subtrees and `browserOnlyDirs`; skip absent handles with a clear status).
3. Compare local scan to baseline → local changes, local deletes, new files.
4. Gather mirror journal/diff vs baseline → mirror changes, mirror deletes, renames if tracked.
5. Classify:
   - change only on mirror → push to local folder (write/delete/rename).
   - change only on local folder → pull into mirror (and record mirror fs-changed events for VS Code/Git).
   - changed both sides → conflict (do not silently overwrite).
   - delete one side, unchanged other → propagate delete (with confirmation if destructive batch is large).
   - delete one side, edited other → conflict.
6. Apply operations with atomic-ish writes (write temp handle/client then replace, or OPFS sync write + close) and bounded concurrency; collect failures.
7. Update baseline + clear journal for applied paths; store unresolved conflicts.
8. Notify host: refresh workspace provider/Git/search; show summary in output channel (and status bar state).

### Conflict policy (v1)

- Never silently overwrite.
- Default: create conflict copy next to whichever side is authoritative (e.g. `file (conflict 2026-…).ts`) or present a summary quick-pick: keep mirror / keep local / keep both, per file or for all.
- `.git` / binary files: never text-merge; offer replace/keep-both, and warn that syncing `.git` from two writers can corrupt repo state (recommend single-writer workflow).
- Conflict copies are ordinary files and show up in the next sync.

### Durability

- Mirror writes are immediate in OPFS; the journal is persisted, so unsynced changes survive reloads/tab close.
- Since sync is manual, there is no dirty queue flushed on unload; closing the tab just preserves unsynced state and the status bar shows it next open.
- Removing a mirrored workspace / clearing browser data must warn if unsynced changes exist; offer "Export to folder first" or "Delete mirror".
- Multi-tab: use `navigator.locks`/BroadcastChannel to prevent two tabs mutating/syncing the same mirror workspace (single-writer lock; second tab opens read-only or prompts).

---

## 4. Status bar

One status bar item for the active mirrored workspace (hidden for local-folder workspaces), e.g.:

| State                     | Icon / text                                 |
| ------------------------- | ------------------------------------------- |
| Clean                     | `$(cloud) Synced` (tooltip: last sync time) |
| Mirror changes pending    | `$(cloud-upload) 12 unsynced`               |
| Conflicts unresolved      | `$(warning) 2 conflicts`                    |
| Permission/missing folder | `$(folder) Needs attention`                 |
| Syncing                   | `$(sync~spin) Syncing…` with progress       |
| Never synced              | `$(cloud) Not synced yet`                   |

Clicking opens a quick pick: Sync now, Show unsynced changes, Resolve conflicts, Manage folders, Relink folder, Open sync output. Tooltip lists per-mount pending counts and last sync time.

Important: local folder changes made outside the IDE are only discovered on sync (or explicit Check Local Folders). The indicator represents mirror-side pending changes and known conflicts; the tooltip can show "Local changes detected on last check at …". Conflict detection always uses the baseline, so an unnoticed local edit is never overwritten silently.

---

## 5. Multiple local folders / separate git folder

This works naturally with longest-prefix mount ownership because the mirror is one OPFS tree:

- **Side-by-side repos/folders:** mount `repo` at `/repo`, shared library at `/lib`; the workspace sees both and each syncs independently.
- **Separate git dir:** mount the working tree at `/` (folder A) and a folder containing the `.git` directory at `/.git` (folder B). The mirror root has `.git` from B and source files from A. Git in the IDE points at the mirror OPFS root handle, so isomorphic-git works unchanged; manual sync pushes `/.git` changes to folder B and tree changes to folder A.
  - Caveats: `.git` contains many small files, so syncing is slower; external `git` CLI use requires manual sync before/after; conflicts inside `.git` cannot be merged and should be handled explicitly. This is fine for users who deliberately keep git metadata outside the working tree, but side-by-side mounting is the lower-risk default.
- **`node_modules`:** stays browser-only (`browserOnlyDirs`, default `["node_modules"]`) so dependency trees never sync to OneDrive/local folders. If two mounts both have a root-level `node_modules`/`package.json`, that is still a conflict at the mirror path level; use sub-mounts (`/app`, `/lib`) to keep separate package roots, or accept one shared root workspace.
- **Read-only mounts (optional):** import once and never push back (useful for vendor/baseline folders).

---

## 6. How this integrates

### Filesystem / workspace layer

- `main.ts` / `recentWorkspaces.ts` / `workspaceHash.ts` / `workspaceSwitcher.ts`: add `mirror` workspace kind; recents list shows kind; workspace state DB keyed by mirror id.
- `fsProvider.ts` + a new `mirrorWorkspace.ts`:
  - mount a single OPFS mirror directory tree through a `file://` provider (no `WorkspaceFileSystemProvider` overlay router needed in mirror workspaces);
  - `workspaceDirectoryHandle` exposed to extensions should be the **mirror OPFS root handle**, so Git/isomorphic-git and anything else using the directory handle operate on the working tree; source folder handles live in the sync engine/mount registry instead;
  - wrap mutations in the provider to append to the mirror journal (path/op/type) and fire `onDidChangeFile` as today.
- Journal recording also comes from worker `fsChanged` events (node runtime/shell write directly via OPFS handles); the sync engine listens to the same journal. Periodic reconcile at sync time catches anything missed after a crash.

### Workers

- `NodeRunWorker` and `ShellWorker` receive just the mirror OPFS root handle (plus `browserOnlyDirs` if needed for tooling). All FS access uses OPFS + `SyncAccessHandle`; no local-handle fallback/cache/retry, no sync-write overlay/flush.
- The sync engine itself runs in a worker holding local mount handles + mirror root; it only needs handle-level FS ops.
- Existing local-folder workspaces keep the handle-router backend from `docs/worker-runtime-plan.md`; the FS adapter interface selects the backend from workspace kind.
- `esbuild`, `tailwind`, `dataverse`, `npm`, `chat-bridge`, AI tools, etc. already go through `vscode.workspace.fs` and need no changes — they see the mirror tree.

### Browser-only dirs / overlay

- The old overlay provider/router is not needed for mirrored workspaces.
- `browserOnlyDirs` replaces `overlayDirs` as a **sync exclusion** (mirror-only, never pushed/pulled). Default `["node_modules"]`.
- Existing local workspaces keep the overlay behavior unchanged.

---

## 7. Risks / decisions to confirm

1. **Quota/eviction**: mirror holds a full copy of workspace files (excluding browser-only dirs). Call `navigator.storage.persist()`, show usage, warn if unpersisted; cleanup on workspace removal. Initial import of large folders may hit quota — report clearly.
2. **Privacy**: persistent OPFS copy includes `.env`/keys; document and provide a clear "Delete browser copy"/workspace removal flow.
3. **Same-folder/duplicate mounts**: detect duplicate handles and overlapping mount roots; warn on stale handles / permission loss; relink command.
4. **Manual sync conflict UX** is the main product surface. A baseline + journal + conflict list should be solid before shipping; a simplistic "last write wins" is too easy to lose user work.
5. **Local external changes**: status bar only knows mirror dirty state until a check/sync. Ensure the UI wording ("12 unsynced — last synced …") doesn't imply local folders are known-clean; conflicts are always detected at sync.
6. **`.git` syncing**: supported by the mount model but should be labeled advanced/risky; `browserOnlyDirs` for `node_modules`; consider a warning if `.git` is on a mount with concurrent external git.
7. **Multi-tab and unsynced cleanup**: lock mirror workspaces to one writer tab; confirm before deleting workspaces with pending changes.
8. **No symlinks/mode bits/mtime setting**: FSA/OPFS don't expose POSIX metadata; document limits for git hooks/executable scripts; npm `.bin` is already handled by our own runner rather than symlinks.

---

## 8. Suggested delivery order

1. Mirror workspace record + OPFS mirror creation + splash/recent/hash support + mirror `file://` provider.
2. Folder mounts (flat + nested longest-prefix ownership), initial import, status bar + journal for unsynced count.
3. Manual sync worker: scan/plan/apply/push/pull, baseline, conflict detection + conflict copies, progress/cancel, output report.
4. Manage folders / relink / delete safety / storage settings.
5. Worker runtime `SyncAccessHandle` backend over the mirror (type selection: mirror → OPFS backend, local → handle-router backend).
