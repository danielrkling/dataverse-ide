# Plan: move terminal + node-runtime into workers

Status: proposal (no code changes yet). Scope: get shell execution (just-bash), Node module loading/transpilation/execution, and their filesystem work off the extension-host main thread, using direct `FileSystemDirectoryHandle` access and `FileSystemSyncAccessHandle` where the browser allows it.

---

## 1. The SyncAccessHandle constraint (read this first)

`FileSystemFileHandle.createSyncAccessHandle()` is only available in dedicated workers, and in Chromium it only works on **OPFS** files — not on handles returned by `showDirectoryPicker()`. So there are two different workspace cases:

| Workspace                                | Non-overlay files (`src/…`, `.git/…`)                                                           | Overlay files (`node_modules/…`)            |
| ---------------------------------------- | ----------------------------------------------------------------------------------------------- | ------------------------------------------- |
| **Browser (OPFS) workspace**             | `SyncAccessHandle` available                                                                    | same OPFS root                              |
| **Local folder** (`showDirectoryPicker`) | async handle API only (`getFileHandle`, `getFile`, `createWritable`); **no** `SyncAccessHandle` | OPFS overlay → `SyncAccessHandle` available |

Implications:

- **We cannot make `SyncAccessHandle` the one FS mechanism.** For local folders, synchronous Node APIs still need the current model: async hydration into an in-memory sync cache + retry loop, and sync writes queued and flushed asynchronously. That model already exists (`fsShim.ts`) and works fine when moved into a worker.
- **What we gain for free:** the worker owns the handles directly, so every FS operation is a direct browser call (no per-read postMessage protocol), and all JS execution/transpilation/bundling work is off the main thread.
- **Where SyncAccessHandle shines:** the OPFS `node_modules` overlay (the hottest path for bundling/Node tooling), the OPFS workspace case, and true synchronous writes without the flush overlay.
- **`SyncAccessHandle` is an exclusive per-file lock** (it can conflict with editor writes via `createWritable`). Do not hold handles open for the whole lifetime of a run. Open → use → close, or keep a short-lived cache keyed by path + mtime, and use `navigator.locks` around writes if multiple workers can touch the same file.
- **Fallback plan for local folders:** keep cache/hydrate/retry for reads, overlay+flush for sync writes. A SharedArrayBuffer/`Atomics.wait` broker to get real sync calls for local handles is a later option only if `crossOriginIsolated` is confirmed inside the Dataverse iframe (see `docs/browser-node-runtime-options.md` — not guaranteed yet).

A Phase 0 capability probe in the real host environment settles this before we commit to anything.

---

## 2. Target shape

```
Main thread (extension host)
  commands / CodeLens / output channels / status bar / dialogs / Git refresh
  DataverseShellPty (input, line editor, history, prompt, terminal UX)
  RuntimeCoordinator
    - workspace handle bundle + overlay config
    - spawns NodeRunWorker per run and ShellWorker per terminal
    - routes UI requests (dialogs, open file, install, contributed commands)
    - forwards fs-change notifications to the workspace provider + Git
        │  postMessage: cloned FileSystemDirectoryHandle(s) + small control messages
        ▼
  ShellWorker (one per terminal)
    just-bash Bash + ShellSession + WorkerShellFs + scratch InMemoryFs
    path index (built from handles; updated by host watcher events)
    builtin custom commands:
      - node/npx -> RuntimeCoordinator.runNode(...)
      - npm run -> execute in-shell or runNode(...)
      - npm install / npx install -> host RPC to existing installer
      - open/code -> host RPC
      - contributed commands (esbuild/dataverse/tailwind/flatten) -> host RPC
    completion queries served from its own ShellFs (no host round-trip)
        ▲
        │  control messages (port)
        ▼
  NodeRunWorker (one per run, or pooled)
    almostnode builtins + loader + fsShim + WorkerWorkspaceFs
    esbuild-wasm transpiler + source maps
    network gate / proxy fetch (now scoped to this worker)
    stdout/stderr/console/issue events, exit code, changed paths
```

Key idea: **workers get handles, not filesystem RPC.** Handles are structured-cloneable via `postMessage`; the main thread keeps using `vscode.workspace.fs`. Only small control/event messages cross the boundary.

---

## 3. Filesystem layer shared by both workers

### 3.1 Workspace handle bundle

Add a small provider (e.g. `src/workspace/workspaceHandles.ts`) that exposes what a worker needs:

```ts
type WorkspaceHandleBundle = {
  kind: "local" | "opfs";
  workspace: FileSystemDirectoryHandle;
  /** Resolved root for the OPFS overlay (…/dataverse-ide-overlay/<workspace-key>). */
  overlayRoot?: FileSystemDirectoryHandle;
  overlayDirs: string[]; // e.g. ["node_modules"]
};

async function getWorkspaceHandleBundle(): Promise<WorkspaceHandleBundle>;
```

This reuses the existing overlay root resolution in `opfsOverlay.ts` (`OpfsWorkspace.root` resolves `navigator.storage.getDirectory()/dataverse-ide-overlay/<local:name|opfs:name>`). Export that resolved handle instead of recomputing the key in the worker.

### 3.2 Shared path router

Extract the routing rules from `WorkspaceFileSystemProvider` / `OpfsOverlayProvider` into a pure module (`src/workspace/pathRouter.ts`) used by both main and workers:

- path normalization and workspace-relative checks;
- `isOverlay(path)` → `{ delegate: "overlay" | "workspace", relativePath }`;
- overlay read fallback to the real handle (legacy content), skipped when the real top-level dir does not exist;
- root `readdir` merges workspace root + OPFS-only overlay dirs;
- delete both sides; cross-boundary rename = copy + delete.

### 3.3 `WorkerWorkspaceFs`

A handle-backed implementation of the existing `WorkspaceFs` shape (`node-runtime/workspace.ts`), also usable as the `just-bash` `IFileSystem` backend via the existing `shellFs` adapter:

- **Async methods:** direct handle calls (`getFileHandle`, `getFile`, `createWritable`, `removeEntry`, `entries()`). Works in all workspaces.
- **Sync methods** (Node runtime `fs.readFileSync` etc.):
  - If routed path is in OPFS and `SyncAccessHandle` is available: open sync handle, `getSize`/`read`/`write`/`truncate`/`flush`, close. Writes are immediately visible.
  - Else: existing cache + `MissingPathError` → `hydrate()` → retry, and sync-write overlay flushed via async handle writes at idle/end.
- **Stat/shape types:** stop carrying `vscode.FileStat` / `vscode.FileType` into `fsShim.ts`, `workspace.ts`, `loader.ts`, `shared/workspaceResolver.ts`. Introduce a tiny neutral `FileStat = { type: "file" | "directory"; size; mtime; ctime }` / `ReadDirEntry` and map `vscode.workspace.fs` results to it in the host adapter. This is required to make the runtime modules importable in a worker at all (they currently have `import type * as vscodeType from "vscode"` plus copy `vscode.FileStat` shapes).
- **Eager cache:** worker-scanned handle walk (same excludes/caps as `fsCache.ts`) instead of `vscode.workspace.findFiles`. No main-thread scan.

### 3.4 Change propagation

Direct handle writes bypass `vscode.workspace.fs` and therefore bypass `WorkspaceFileSystemProvider`'s change events. Workers must report mutations:

```ts
// worker -> host, batched/debounced
{ type: "fsChanged", changes: [{ path, kind: "created" | "changed" | "deleted" }] }
```

Host side:

- add a method to `WorkspaceFileSystemProvider` to fire `onDidChangeFile` for these paths (so explorer/search/SCM/watchers update);
- keep calling `dataverseGit.refreshPaths` (as node-runtime does today);
- forward host watcher events (editor saves, external changes) to shell workers so their path indexes stay current.

---

## 4. Node runtime in a worker

### 4.1 Module split

`src/extensions/node-runtime/` becomes:

| New/changed                                                                                                         | Purpose                                                                                                                                        |
| ------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `worker.ts`                                                                                                         | worker entry: receives handles + run options, runs core, posts events                                                                          |
| `workerClient.ts` / `protocol.ts`                                                                                   | host adapter implementing `DirectNodeEngine` (spawn, stdout/stderr/log/issue callbacks, cancel, exit code)                                     |
| `engineCore.ts`                                                                                                     | the current `runProgram` body minus `vscode`: takes `WorkspaceFs`, config, callbacks                                                           |
| `engine.ts`                                                                                                         | keeps `createDirectNodeEngine` signature; becomes a thin host wrapper selecting worker (and maybe a main-thread fallback flag for one release) |
| `workspace.ts`, `fsShim.ts`, `loader.ts`                                                                            | remove VS Code type/API dependencies; use neutral FS types + handle-backed reader                                                              |
| `transpile.ts`, `sourceMaps.ts`, `builtins.ts`, `errorInfo.ts`, `networkGate.ts`, `proxyFetch.ts`, `permissions.ts` | mostly unchanged; already worker-safe (verify `window`/`document` usage)                                                                       |

### 4.2 Host vs worker responsibilities

Worker:

- load `almostnode` builtins, `fsShim`, loader, transpiler;
- `esbuild-wasm` init inside the worker: **verify** `virtual:esbuild-wasm-gzip-url` resolves/fetches correctly in a worker bundle; if not, resolve the asset URL on the host and pass it in the init message. Preload `ensureEsbuildCompilerReady()` before installing the network guard, as today;
- install network guard/proxy on the worker's own globals (much safer than patching the shared extension-host globals; still note nested-worker/importScripts caveat);
- run user code, collect `stdout`/`stderr`/`console`/`issue` events and `changed` paths;
- wait for idle and flush queued writes in `finally` (OPFS sync writes already landed);
- return `cancel`-aware exit code 130.

Host:

- resolve settings/permissions/proxy/fsCache config and pass plain data;
- receive structured `issue` (kind/summary/packageName) and keep the existing UI (`Install and rerun`, `Run with Trusted`, `Show output`) in `terminal/commands.ts` / `node-runtime/extension.ts`;
- receive `changed` paths and notify the workspace provider + Git;
- stream output to output channel or terminal pty.

### 4.3 Worker lifecycle and cancellation

- Start with **one dedicated worker per run** (clean globals, clean module/source-map caches, easy termination, no state leaks between runs). If startup/wasm-compile cost is noticeable, move to a small reusable pool or keep one warm worker and only terminate on timeout/hard cancel.
- Cancellation: send `{ type: "cancel", runId }`; worker sets its `AbortController`/checks signal during async load/transpile; if still running after a grace period, `worker.terminate()`. On hard terminate, document that pending async-flushed sync writes may be lost for local-folder paths (OPFS sync writes are immediate).
- `DirectNodeEngine` interface stays the same, so `terminal/commands.ts` and `node-runtime/extension.ts` keep working; the terminal's `node`/`npm`/`npx` runs automatically go through the worker path.

---

## 5. Terminal in a worker

### 5.1 Boundary

Keep on the main thread:

- `DataverseShellPty` (VS Code `Pseudoterminal`, terminal input/output events, line editor, Ctrl-R history, completion rendering, exit-time line, startup auto-open);
- command history persistence (existing IndexedDB helper);
- all VS Code UI / contributed command execution / npm install dialogs.

Move to `ShellWorker`:

- `just-bash` `Bash` and `ShellSession`;
- `ShellFs` (workspace reads/writes, scratch `InMemoryFs`, path index, `getAllPaths`, glob support);
- built-in custom commands (`node`, `npm`, `npx`, `open`, `code`) in worker-safe form;
- completion candidate lookup (the pty asks the worker for completions for the current line/cwd; keeps the editor UI synchronous on the host while FS lookups happen in the worker).

`DataverseShellPty` gets a `ShellClient` interface instead of a direct `ShellFs`:

```ts
type ShellClient = {
  ready(): Promise<void>;
  exec(command: string, options: { signal?: AbortSignal }): Promise<BashExecResult>;
  complete(line: string, cursor: number): Promise<CompletionResolution | undefined>;
  setDimensions(cols: number, rows: number): void;
  dispose(): void;
};
```

`pty.ts` already has `session.cwd` / `session.exec`; replace `ShellSession` with the client proxy, and make completion call `client.complete(...)` instead of `fs.readdirWithFileTypes` / `fs.readFile`. One worker per terminal keeps shell state isolated and lets closing a terminal terminate its worker.

### 5.2 ShellFs changes

`shellFs.ts` already accepts `options.workspace` and `options.listWorkspacePaths`; extend that seam:

- worker builds `ShellFs` over `WorkerWorkspaceFs` (handle-backed; no `vscode` import);
- initial path index: worker scans handles (same excludes/limit) rather than `vscode.workspace.findFiles`;
- watcher: host terminal extension keeps a `vscode.workspace.createFileSystemWatcher("**/*")` and sends `fsChanged { add, delete }` messages; worker updates `paths` and can drop cached directory info;
- root `readdir` fallback uses the same shared routing logic instead of `directoryHandle` vscode plumbing.

### 5.3 Custom commands and host RPC

Some commands inherently need the host:

| Command                                                                        | Where it runs                                                                                                                                                                                                                                               |
| ------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `node`, `npx`, `npm run` (single-command scripts)                              | Worker asks host `RuntimeCoordinator.runNode(...)`; host spawns `NodeRunWorker`; output streams back to pty/result                                                                                                                                          |
| `npm install` / `npx` auto-install / issue "Install and rerun"                 | Host RPC to existing `directInstall(vscode, rootUri, ...)` (phase 1/2); later port installer to worker FS as a separate project                                                                                                                             |
| `open` / `code`                                                                | Host RPC → `vscode.open`                                                                                                                                                                                                                                    |
| Runtime issue dialogs (`Install and rerun`, `Run with Trusted`, `Show output`) | Host RPC, same UI code                                                                                                                                                                                                                                      |
| Contributed commands (`esbuild`, `dataverse`, `tailwind`, `flatten`)           | Host RPC: `TerminalCommandContribution.execute(args, ctx, terminalContext)` stays host-side and uses existing `vscode.commands.executeCommand`; worker's just-bash command is a proxy that forwards args+cwd+env and returns `{ stdout, stderr, exitCode }` |
| Simple `npm run`/shell builtins                                                | Stay inside worker shell (just-bash execution)                                                                                                                                                                                                              |

For `TerminalCommandContext`, contributions today mostly use `vscode` / `commands`, not `fs`; either provide a host-side `ShellFs` proxy over the worker for any future contribution that needs it, or make `fs` optional and audit the three/four contributors. Keep `registerTerminalCommand` API stable so extensions do not change.

### 5.4 History / streaming

- History stays host-side: pty already owns `history` and `ShellHistory`; pass nothing to worker.
- Terminal streaming (`output.bind`, `setStreaming`) remains a host concept: pty decides streaming for `node`/`npm` commands as today; worker/host RPC streams `node` output through the same path. Non-streaming shell commands return stdout/stderr normally.

---

## 6. Message protocol sketch

Shared small RPC helper (request id + response/transfer):

```ts
// host -> shell worker
{ type: "init", handles: WorkerWorkspaceHandles, config: { cwd, env, permission } }
{ type: "exec", id, command, cwd, env, cols, rows }
{ type: "complete", id, line, cursor }
{ type: "cancel", id }
{ type: "fsChanged", changes: [{ path, kind: "add" | "delete" | "change" }] }
{ type: "hostResponse", id, ok, result?, error? }

// shell worker -> host
{ type: "ready" }
{ type: "hostCall", id, method, args }   // openFile, contributedCommand, runNode, install, showIssue...
{ type: "result", id, stdout, stderr, exitCode, cwd, env }
{ type: "error", id, message }

// host <-> node worker
{ type: "run", runId, entry, cwd, argv, env, level, fsCache, proxyUrl? }
{ type: "cancel", runId }
{ type: "event", runId, kind: "stdout" | "stderr" | "console" | "log" | "issue", payload }
{ type: "exit", runId, exitCode, changed: string[] }
```

Notes:

- Keep per-operation messages coarse: shell `exec` returns buffered output for non-streaming commands; `node` runs stream chunks; FS operations stay inside workers via handles. No per-read/postMessage FS protocol.
- `Uint8Array`/`ArrayBuffer` results can use transferables where large; most messages are small strings/JSON.
- Use a single `MessagePort` per worker; `RuntimeCoordinator` owns worker start/stop and host RPC handlers.

---

## 7. Vite / packaging considerations

- Emit workers with Vite's `new Worker(new URL("./worker.ts", import.meta.url), { type: "module" })` or `?worker&url`; production must reference a real deployed same-origin script, not a blob URL (Dataverse CSP / same-origin constraints, same issue as the extension host worker).
- `worker.format: "es"` is already configured in `vite.config.ts`; verify the virtual esbuild wasm asset (`virtual:esbuild-wasm-gzip-url`) resolves correctly inside the worker bundle and that `document.baseURI` is not used in worker code.
- `just-bash` and `almostnode` shims become lazy worker chunks; main boot stays light.
- Keep CSP-safe script loading; no eval-dependent assumptions beyond what `almostnode`/`just-bash` already require (workers still have `new Function` semantics, which current code already relies on).

---

## 8. Phased delivery

### Phase 0 — Capability spike (short)

In standalone and embedded Dataverse iframe (Chrome/Edge):

- probe `typeof FileSystemFileHandle.prototype.createSyncAccessHandle` and `self.crossOriginIsolated` / `SharedArrayBuffer`;
- post a picked `FileSystemDirectoryHandle` + OPFS root to a dedicated worker; test async read/write/readdir in worker;
- test `createSyncAccessHandle` on an OPFS overlay file and on an OPFS workspace; confirm behavior on a local-picked handle (expected: not available);
- measure: worker spawn latency, wasm compile time, handle read/write throughput vs current main-thread path.

Exit: written note deciding whether local-folder sync stays cache/retry (likely) and whether SAB broker is worth a later phase.

### Phase 1 — FS primitives (no behavior change)

- Add `workspaceHandles.ts`, `pathRouter.ts`, neutral FS types in `workspace.ts`.
- Decouple `node-runtime` core modules from `vscode` types; make `createWorkspaceFs` a thin host adapter over the neutral interface.
- Refactor `shellFs.ts` to consume injected WorkspaceFs/list/watch fully.
- Add tests: path router matrix (overlay/local/root/rename/delete), handle-backed FS with fake handles, existing shell/node sanity tests stay green.

### Phase 2 — Node runtime worker

- Add `node-runtime/worker.ts` + client + protocol; implement `WorkerNodeEngine` behind `DirectNodeEngine`.
- Host computes config; worker scans eager paths / runs; returns issues + changed paths; host refreshes provider watchers + Git.
- Keep main-thread engine behind a temporary setting (`dataverseIde.nodeRuntime.execution: "worker" | "main"`) until verified, then default worker and remove fallback later.
- Verify: TS/JS run, source maps, sync/async fs, eager/lazy cache, write flush, cancellation/timeout terminate, proxy, read-only/workspace/trusted permissions, `node`/`npx` from terminal (which still uses host engine adapter initially), explorer/Git refresh after writes.
- Exit: node runtime no longer runs user code/transpilation on main thread.

### Phase 3 — Terminal shell worker

- Split `pty.ts` to `ShellClient`; move `shellCore` (Bash + ShellFs + path index + builtins) into `terminal/worker.ts`.
- Host RPCs: open file, contributed commands, node/npm/npx runs, npm install, issue dialogs; watcher events to worker.
- Keep history and line editor host-side.
- Verify: `ls/cat/cd/globs/redirects/pipes`, completion + Ctrl-R, multiple terminals, Ctrl-C, close terminal disposes worker, `node` streaming output + issue actions, `npm install` then `npm run`, contributed commands, explorer refresh after shell writes, OPFS + local workspaces.
- Exit: shell execution and FS lookups off main thread.

### Phase 4 — Follow-ups (optional)

- If Phase 0 confirms embedded `crossOriginIsolated`, prototype local-folder SAB FsBroker for sync access; otherwise keep cache/retry.
- Port `npm/directInstaller.ts` and other file-heavy operations to `WorkspaceFs` and optionally run installs in a worker.
- Worker pool / shared compiled wasm module to cut per-run startup; move esbuild compiler/bundlers into the same runtime worker infrastructure if desired.
- Consider moving pty line editor into worker only if main-thread profiling shows it matters (it is small/cheap now).

---

## 9. Risks / decisions to confirm

1. **Local folders get no SyncAccessHandle** — accepted fallback is cache/hydrate/retry (reads) + overlay/flush (sync writes), already in `fsShim.ts`. Confirm this is acceptable; SAB broker is extra complexity and depends on isolation headers.
2. **File locking**: short-lived SyncAccessHandles / Web Locks; avoid editor write conflicts.
3. **Worker overhead**: per-run vs pooled workers; wasm compile cost; `almostnode` shims memory. Measure in Phase 0/2.
4. **Change events**: direct-handle writes must notify `WorkspaceFileSystemProvider` and Git or explorer/search/SCM go stale; design the notifier carefully and avoid duplicate events from local-folder watchers.
5. **Host RPC surface**: contributed terminal commands and npm installer still need `vscode`; keep them host-side rather than porting VS Code APIs into workers. Later move installer only after it is FS-agnostic.
6. **Hard cancellation and write durability**: worker termination can drop buffered local-folder sync writes; document, flush cooperatively, and prefer immediate writes for OPFS.
7. **Permissions are still not a hard security boundary**: worker separation improves termination and stops patching main globals, but user code in the worker still shares worker globals (nested workers/importScripts). Real network isolation needs a brokered worker setup; out of scope for this move.

---

## 10. Option B: full OPFS mirror + background sync

An alternative to the two-lane (local handle + OPFS overlay) design is to make a complete OPFS copy of the workspace the working filesystem, and sync it asynchronously with the picked local folder.

### What it simplifies

- **Every file is in OPFS**, so `SyncAccessHandle` is available everywhere (local or browser workspaces). The local-folder fallback disappears: no cache/hydrate/retry for sync reads, no sync-write overlay/flush, no local-vs-OPFS branching in `WorkerWorkspaceFs`, no dual-handle path router for reads/writes.
- **Workers become simpler**: they receive one OPFS mirror root handle; all reads/writes go to OPFS. Node runtime sync `fs` can be real sync I/O; shell writes are immediately visible; OPFS locks/atomicity are the only FS concurrency concern.
- **Editor and workers share one fast backing store**; `vscode.workspace.fs` mounts the mirror provider instead of the real folder + overlay router. External disk latency (OneDrive, network drives) no longer sits in the editing path.
- **Existing overlay semantics can be preserved**: `node_modules` (and other `overlayDirs`) stay OPFS-only and are excluded from sync-back if desired. `.git` is a decision point: either mirror+sync it (many small files, conflict risk with external git) or keep it pass-through to the local handle.
- Bonus possibilities: offline editing/continuity across reloads, unified cache/index for shell + node + bundlers, snapshots/undo, and no permission prompt needed just to view cached content (until syncing).

### What it adds (the hard part)

A new **Workspace Sync Engine** (ideally its own worker) becomes the source of truth coordinator:

1. **Metadata/journal**: track per-path last-synced state (size/mtime/hash), pending operations, tombstones for deletes, and conflict copies. Must be durable (OPFS/IndexedDB) so a reload/crash can resume; otherwise un-synced edits can be lost.
2. **Change capture**: all writers — host `vscode.workspace.fs` provider writes, `NodeRunWorker`/`ShellWorker` direct OPFS writes, git extension, npm installer — must report mutations to the sync engine. Direct `SyncAccessHandle` writes do not emit events; workers need an explicit `fsChanged`/journal channel, and the provider needs instrumentation. A periodic reconcile scan is the safety net.
3. **External change detection**: File System Access API has no reliable recursive watch API, so detect changes made outside the IDE (OneDrive sync, desktop editors, CLI git) by periodic scanning the local folder (metadata/stat; full hashes only when needed). This costs time on large trees and is the main source of complexity.
4. **Conflict resolution**: define behavior when both mirror and local folder changed since last sync (edit both sides, delete vs edit, rename). Minimal safe v1: never silently overwrite; write a conflict copy (`file (conflict).ext`) or prompt host-side via RPC. Deterministic, user-visible policy is essential.
5. **Durability/ordering**: background writes are async and can lag behind what the user sees. Need a visible sync status (synced / N pending / failed), retry/backoff, flush-before-reload/workspace-switch, and startup reconciliation. A tab closed mid-sync must recover from the journal on next open.
6. **Storage/quota/eviction**: mirror duplicates workspace storage. Need `navigator.storage.persist()`, estimate/usage UI, cleanup for removed workspaces, size caps/excludes, and handling of `QuotaExceededError` (npm install can blow quota). Eviction of an un-synced mirror risks data loss.
7. **Security/privacy**: a persistent OPFS copy of the workspace (including `.env`, keys) lives on the origin even when the folder isn't open. Needs clear/unmount cleanup, "delete browser copy" control, and documentation of the exposure.
8. **Multi-tab coordination**: add a Web Locks / BroadcastChannel claim so only one IDE tab syncs a given workspace; otherwise two tabs clobber each other and the local folder.
9. **No per-file postMessage FS RPC still holds**: workers get OPFS handles directly; only journal/change/status/conflict messages cross boundaries. This is the strongest fit with the worker plan.

### How it fits with the worker migration

- The worker migration should target an internal `WorkspaceFs`/handle-bundle interface with two possible backends:
  - **Now**: `handle-router` backend (local workspace handle + OPFS overlay root; SyncAccessHandle for overlay/OPFS paths, cache/hydrate/fallback for local paths) — the plan in sections 1–8.
  - **Later (Option B)**: `opfs-mirror` backend — one OPFS root handle for all workers; sync engine handles the local folder in the background.
- Changing backends later mostly affects the FS adapter and provider mount, not extension logic, `NodeRunWorker`, or `ShellWorker` protocols (both already treat paths as workspace-relative and report changes).
- Full mirroring is a larger, riskier project (sync correctness/conflicts/recovery/security) than moving runtime code into workers. Recommended sequencing: ship worker runtime with the handle-router backend first, keep the FS interface backend-agnostic, then build the sync engine as a separate project and flip the backend when conflict/recovery tests pass. If full mirroring is a hard product goal, develop the sync engine in parallel behind a feature flag rather than gating the worker move on it.
