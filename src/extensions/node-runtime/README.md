# Node runtime

Run JavaScript and TypeScript files against the workspace filesystem, directly in the
browser. The runtime resolves only the modules the entry actually reaches, transpiles
TypeScript/JSX to CommonJS with esbuild-wasm, and provides Node built-ins through browser
shims.

Use it for build scripts, small CLIs, data transforms and quick experiments that read or
write workspace files.

## Before you start

- Open a workspace (local folder or browser workspace). Paths are relative to the workspace
  root.
- Install any npm packages the entry imports with the npm extension (`npm: Install All
Dependencies`). The runtime does not download packages on demand.
- Decide on a permission level. `trusted` is the default; use `read-only` or `workspace` for
  code you do not fully trust.

## Quick start

1. Open a `.ts`, `.tsx`, `.js`, `.jsx`, `.mjs` or `.cjs` file.
2. Click **Run** above the file, or run `Node: Run Active File`, or use `Node: Run File` to
   pick from the workspace.
3. Read the result in **Output → Dataverse IDE: node-runtime**.
4. To set arguments, a working directory or environment variables, run
   `Node: Run with Options…` (or click **Run with options…** above the file).
5. For a one-off different permission level, run `Node: Run Active File with Permissions…`
   and pick the level.

The status bar shows the current permission level and whether a run is active. Click it for
run/status actions. A non-zero exit code is reported with an error notification; the output
channel keeps the full log.

File CodeLens is entrypoint-aware by default. `dataverseIde.nodeRuntime.codeLens` controls it:

- `auto` (default) — `Run` on likely Node scripts: `scripts/`, `tools/`, `bin/`, `cli/`,
  `tasks/`, `jobs/`, `migrations/`, and root-level files that use Node APIs. Front-end
  `.tsx`/`.jsx` and `src/` modules are skipped.
- `always` — every runnable file gets `Run` and `Run with options…`.
- `off` — no file CodeLens; `package.json` script lenses stay.

`Run with options…` remains in the command palette and the editor context menu.

## Run options

`Node: Run with Options…` prompts for:

- arguments passed to `process.argv.slice(2)`;
- a workspace-relative working directory (defaults to the file's directory);
- comma-separated `KEY=VALUE` environment variables.

The options are remembered per file and reused by later **Run** invocations. `Node: Run Last
File Again` reruns the last entry with its saved options.

## Errors

Failures are classified:

- **Missing package** — offers **Install and rerun** using the npm extension.
- **Permission/network denied** — offers **Run with Trusted**.
- **Native add-on or stubbed Node API** — explains the browser-runtime limit and links to the
  output channel.

Stack traces for workspace TypeScript/JSX files are source-mapped back to
`file:line:column`; click the location in the output channel or terminal to open it.

## Commands

| Command                                   | What it does                                               |
| ----------------------------------------- | ---------------------------------------------------------- |
| `Node: Run File`                          | Quick-picks an entry from the workspace and runs it.       |
| `Node: Run Active File`                   | Runs the file in the active editor when it is runnable.    |
| `Node: Run with Options…`                 | Runs the active/file picked entry with args, cwd and env.  |
| `Node: Run Last File Again`               | Reruns the last entry with its saved options.              |
| `Node: Run File with Permissions…`        | Same as Run File, but asks for the permission level first. |
| `Node: Run Active File with Permissions…` | Same as Run Active File, with a permission prompt.         |
| `Node: Show Runtime Status`               | Status/quick actions from the status bar.                  |

`Run File` scans `*`, `src/*` and `scripts/*`, excluding `node_modules`, `.git`, `_git`,
`.ide-build` and `dist`, and shows up to 500 candidates.

## Permissions

`dataverseIde.nodeRuntime.permissions` sets the default for the non-prompting commands. The
`… with Permissions…` commands override it for that run only.

| Level               | Filesystem                      | Network                       |
| ------------------- | ------------------------------- | ----------------------------- |
| `read-only`         | Read workspace files.           | Blocked.                      |
| `workspace`         | Read and write workspace files. | Blocked.                      |
| `trusted` (default) | Read and write workspace files. | Same-origin requests allowed. |

Filesystem rules apply to sync and async operations, including delete, rename, copy and flush.
Network blocking temporarily replaces `fetch`, `XMLHttpRequest`, `WebSocket`, `EventSource`
and `navigator.sendBeacon`.

The blocking is a guardrail, not a security boundary: runtime code shares the extension-host
worker globals. Treat `trusted` as "I wrote this code" rather than a sandbox.

### Proxy

Set `dataverseIde.proxy.proxyUrl` and enable `dataverseIde.proxy.useForNodeRuntime` to route
the runtime's network requests through the shared pass-through proxy. This covers user-code
`fetch` and the Node `http`/`https` shims, which also power common libraries.

The proxy applies only at the `trusted` level (network allowed). Same-origin and non-HTTP URLs
stay direct, the proxy transport itself is never proxied again, and the opt-in can be enabled
per workspace. WebSockets, `XMLHttpRequest` and multipart/streaming request bodies are not
proxied.

## Sync fs cache

Synchronous `fs` calls (`readFileSync`, `statSync`, `existsSync`, `readdirSync`) are served
from an in-memory cache. By default the cache is **lazy**: an uncached path throws a typed
miss, the runtime reads just that path through `vscode.workspace.fs`, and the run retries.

Set `dataverseIde.nodeRuntime.fsCache` to `eager` to preload workspace files before the run.
This avoids repeated retry restarts for scripts that read many files. The eager scan:

- skips `node_modules`, `.git`, `_git`, `dist` and `.ide-build`
- stops after 5000 paths or 64 MB of file contents
- leaves anything beyond those caps lazy

From the shell, `node --eager <file>` enables it for one run and `node --lazy <file>` forces
the default. Writes still use the overlay and flush after the run.

## How it runs

- The loader walks imports and `require()` calls and reads files through
  `vscode.workspace.fs`. By default there is no workspace-wide virtual filesystem copy;
  eager mode preloads workspace files into the sync cache.
- TypeScript, JSX and ESM sources are transpiled to CommonJS with esbuild-wasm.
- Node built-ins come from almostnode's browser shims plus local fallbacks (`path`,
  `process`, `events`, `stream`, `http`, and an `fs` shim).
- Static imports are prefetched. A dynamic `require()` or an uncached synchronous `fs` read
  throws a typed miss; the engine hydrates that path and retries. Retries re-execute module
  side effects, which are logged to the output channel.
- Dynamic `import()` is lowered to `require()` by esbuild (dynamic-import is
  marked unsupported), so literal dynamic imports are prefetched and missing
  optional packages stay lazy. `new Function("module", "return import(module)")`
  is bound to the module-local resolver through a `Function` shim.
- The `stream` shim's `PassThrough` honors a user-assigned `_write` and emits
  `end`; glob-based CLIs such as prettier rely on this.
- `writeFileSync` and friends are recorded in an overlay and flushed to the workspace after
  the run. Async `fs/promises` writes go straight through.
- After a run, the engine notifies the Git extension of every written, deleted or renamed
  path (`dataverseGit.refreshPaths`), so SCM status updates even though
  `vscode.workspace.fs` does not fire `onDidSaveTextDocument`.
- Each run starts with a fresh module graph.

## Wasm packages

The runtime loads npm-installed WebAssembly packages from the workspace `node_modules`:

- **Fs-loaded wasm** (for example `@swc/wasm`) can read its `.wasm` with `fs.readFileSync`
  or `require.resolve`/`import.meta.resolve` and instantiate it with `WebAssembly`.
- **Emscripten packages** (for example `sql.js`) get the workspace `fetch` bridge and
  worker-global `process`/`Buffer`/`global` shims, so they choose Node-style startup and
  resolve their `.wasm` from the workspace.
- **NAPI-RS wasm32-wasi packages** (for example `@solidjs/compiler-wasm32-wasi`,
  `@tailwindcss/oxide-wasm32-wasi` and `rolldown`'s
  `@rolldown/binding-wasm32-wasi`) use a `node:wasi` preview 1 shim backed by `runtimeFs`.
  The esbuild workspace plugin host also supports `wasm32-wasip1-threads` packages by
  prewarming real browser worker threads; they mount the workspace through the shared
  read-only SAB broker. Entry scripts that use top-level await (such as napi-rs's
  `wasi-worker.mjs`) are executed asynchronously; a synchronous `require()` of such a
  module throws.
- `worker_threads.Worker` runs workspace scripts in nested browser workers (with
  `workerData`/`parentPort` messaging, plus both `onmessage` and `.on("message")`
  listeners).
- The shell command `wasm <file> [args...]` runs `wasm32-wasip1` command/reactor modules
  against the workspace using the same WASI shim.

## Recipes

### Run a build script

1. Put the script at `scripts/build.ts` so it appears in the default quick pick.
2. Install its dependencies.
3. Run `Node: Run File`, pick `scripts/build.ts`, and choose `workspace` if it should write
   files but not call the network.

### Read a config, write a generated file

```ts
import { readFileSync, writeFileSync } from "node:fs";

const source = JSON.parse(readFileSync("dataverse.config.json", "utf8")) as {
  prefix: string;
};

writeFileSync("generated/prefix.txt", `${source.prefix}\n`);
```

Use `workspace` or `trusted`; `read-only` rejects the write.

### Block network access for untrusted code

Set `dataverseIde.nodeRuntime.permissions` to `workspace` (or `read-only`) before running, or
use `Node: Run File with Permissions…` and pick that level for one run.

## Troubleshooting

| Symptom                                                            | Cause and fix                                                                                                                                                                                                                                                 |
| ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Cannot find module "…"`                                           | The package is not installed in the workspace. Install it with npm, then run again.                                                                                                                                                                           |
| A file written by the script is missing                            | Writes are buffered and flushed after the run. Check the output channel for a flush error or a permission denial.                                                                                                                                             |
| `EACCES` / permission error                                        | The selected level is `read-only` or the path is outside the workspace.                                                                                                                                                                                       |
| `fetch is not defined` or a blocked request                        | Network access is disabled at `read-only`/`workspace`. Use `trusted` for same-origin requests.                                                                                                                                                                |
| Script seems to run twice                                          | Dynamic requires and uncached sync reads retry after hydration, which re-executes module side effects. Log work from module top level is expected to repeat. Use `dataverseIde.nodeRuntime.fsCache` = `eager` (or `node --eager`) to preload workspace files. |
| `crypto.createHash`, `child_process` or native `.node` addons fail | These are stubs in the browser runtime.                                                                                                                                                                                                                       |

## Limits

- No child processes, native addons or real sockets. `worker_threads` supports browser
  workspace workers, not OS threads; `cluster` and MessagePort transfer are still stubs.
- WASI preview 1 implements filesystem/stdio/clock/random/poll_oneoff basics; symlinks,
  sockets and WASI preview 2 components are not supported.
- `crypto.createHash`, `child_process` and `.node` binaries are stubs.
- `v8` startup-snapshot probes and `readline` cursor helpers are stubs; `readline` has no
  interactive input. Bundled CLIs that only use them for optional features still run.
- Network blocking is best-effort; runtime code shares the extension-host worker globals.
- Runs on the page/worker thread; long CPU-bound scripts block other work.
