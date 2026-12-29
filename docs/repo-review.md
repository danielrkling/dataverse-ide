# Repository review — issues, cleanups, rearchitecture, and feature ideas

Scope: reviewed `src/` (~71k lines of TypeScript across 16 in-house extensions), build/deploy tooling, tests, and docs. `npx tsc --noEmit` passes; `npm run test:chat-bridge` passes. No source changes were made.

Priorities: **P0** = correctness/security worth fixing next; **P1** = meaningful maintenance or reliability cost; **P2** = nice-to-have.

---

## 1. Potential issues

### ~~P0 — Suspected bug: Tailwind and GitLab never replace their placeholder manifests~~ — fixed

> Fixed: `contributeCommandManifest` now delegates to `contributeExtensionManifest`, which
> routes through `registerExtensionReplacingPlaceholder`, so placeholder manifests are
> consumed consistently for all extensions.

Boot registers a minimal placeholder manifest for every extension (`src/extensions/registry.ts` → `registerExtensionPlaceholders`). Most extensions then call `contributeExtensionManifest`, which routes through `registerExtensionReplacingPlaceholder` (`src/extensions/api.ts:121`) to remove the placeholder first, because the underlying `registerExtension` silently ignores a duplicate id (`canAddExtension(...)` in `node_modules/@codingame/monaco-vscode-api/extensions.js`).

`contributeCommandManifest` (`src/extensions/api.ts:65`) bypasses this and calls `registerExtension` directly. Tailwind (`src/extensions/tailwind/extension.ts:254`) and GitLab (`src/extensions/gitlab/extension.ts:226`) are the only extensions using it even though both are in `extensionManifests` and have placeholders. Likely symptoms: their contributed commands/configuration never make it into the palette/contribution registry, and their README link/icon stays on the placeholder version. It also makes the call order dangerous: it runs _before_ the commands are registered in both extensions, so if it ever throws, the entire extension activation fails.

Fix: make `contributeCommandManifest` use `registerExtensionReplacingPlaceholder` (and deduplicate the two manifest builders in `api.ts`). Add a small sanity test for manifest registration.

### P0 — npm installs do not verify tarball integrity

Registry metadata already exposes `dist.integrity` / `dist.shasum` (`src/extensions/npm/registry.ts:18-23`), but:

- `Registry.downloadTarball` (`registry.ts:112`) and `extractTarballToWorkspace` (`src/extensions/npm/directInstaller.ts:207`) fetch and extract the tarball without checking any hash or signature.
- The written `node_modules/.package-lock.json` records only `{ version, resolved }` (`directInstaller.ts:284-292`), so future runs have nothing to verify against either.
- Tarball URLs come directly from the registry response and may be `http:` or arbitrary hosts; extraction does guard against `..`, which is good, but integrity is the missing piece.

Recommendation: verify `sha512-<base64>` (or `sha1` fallback) with WebCrypto before ungzip; persist `integrity` in the lockfile; consider honoring existing `package-lock.json` and rejecting non-HTTPS tarball URLs by default.

### P0 — AI chat workspace tools have no secret-file protection

The chat bridge explicitly protects secrets (`dataverseIde.bridge.allowSecrets`, `isSecretPath` guards in `src/extensions/chat-bridge/bridge/read.ts` and `gitDiff.ts`). The AI chat agent tools do not: `read_file`, `read_files`, search and active-editor context can read `.env`, key files, credential dumps, etc., and send them to a remote model endpoint. `.gitignore` is only respected for search/find unless `includeIgnored` is requested; an explicit file path bypasses it.

Recommendation: add a shared `isSecretPath` helper, block/confirm reads of sensitive files (`.env*`, `*.pem`, `.npmrc`, `.git-credentials`, `id_rsa*`, `secrets.*`, etc.), honor `.gitignore` by default for reads too (with explicit override), and surface a first-run warning that workspace content leaves the machine. Consider a per-endpoint privacy indicator.

### P0 — Extension installs and secrets are broad trust boundaries

- **VSIX from URL** accepts `http:` and follows redirects with no hash/signature check (`src/extensions/vsix/extension.ts:32-40, 220-242`); the Open VSX gallery path is likewise unpinned. A VSIX runs arbitrary code in the extension host. At minimum require HTTPS, show the final origin, and optionally accept an expected SHA-256.
- **Secret storage is plaintext IndexedDB** (`src/util/secretStorage.ts`, explicitly documented). Combined with the optional HTTP proxy forwarding request headers (`src/extensions/proxy/service.ts`, used for AI chat and Git), PATs and API keys are exposed to anything with access to the browser profile, same-origin Dataverse scripts, or a configured proxy. Consider optional passphrase-based WebCrypto encryption, clear “secrets are stored unencrypted” UI, and explicit warnings when `useForGit`/`useForAiChat` route auth headers through a third-party proxy.
- **Node runtime permissions are best-effort, not a boundary.** `DEFAULT_NODE_PERMISSION_LEVEL` is `trusted` (`src/extensions/node-runtime/permissions.ts:21`) and the network gate only wraps globals (`src/extensions/node-runtime/networkGate.ts`). The README says trusted is the default; the TODO notes network blocking is best-effort. For untrusted code, real isolation needs a dedicated worker/sandbox; until then document clearly and consider defaulting to `workspace` like the terminal.

### P1 — Workspace identity collides for same-named folders

`file:///<folder-name>` is used as the workspace URI (VS Code web state DB is keyed by hash of that URI, `src/workspace/workspaceStorage.ts`). Two different local folders named `project` therefore share settings/working-copy/state storage, and “Clear Workspace State” can treat one as the other (`workspaceStateDatabaseNameForFolderName`). Consider including a stable per-workspace id (recents record id or handle hash) in the URI or state DB key, and migrating existing state.

### P1 — Build config has brittle, undeclared dependencies

- `vite.config.ts` is ~24k lines and string-patches vendored packages at build time (`patchWebviewShell`, `patchWebviewServiceWorker`, brotli wasm inliner). The patches throw when upstream text changes, which is good, but they are untested in CI and tightly coupled to exact `@codingame` versions.
- `vite.config.ts:456-486` depends on `node_modules/brotli-wasm` while `brotli-wasm` is **not** a declared dependency (it only happens to be hoisted via `almostnode`). A transitive dependency change will break the build. Declare it directly or remove the handling if unused.
- `scripts/unify-rolldown.cjs` is dead code left over after rolldown/rollup were removed (and there is no `postinstall` hook in `package.json` anymore). `@codingame` packages are also mixed caret/pinned versions (e.g. `extension-gallery-service-override: 38.0.4`, `working-copy-service-override: 38.0.4`, everything else `^38.0.4`), which risks drift.
- README says the web workbench has a lean subset of service overrides and lists terminal/SCM as “not wired”, which is stale; the architecture section still references `src/fsProvider.ts` and `src/db.ts` (now `src/workspace/fsProvider.ts`, `src/util/db.ts`), and the extension table omits `ai-chat`.

Recommendation: split `vite.config.ts` into `vite/` plugin modules, add a `verify:build` smoke test (build + assert expected files/headers/no `.wasm`), pin all `@codingame` packages to the same exact version, remove the rolldown script, and update README/architecture docs.

### P1 — Test suite is mostly ad-hoc and not wired up

There are 34 `*.sanity.mts` tests, but only ~13 are referenced by `package.json` scripts; there is no aggregate `npm test`, no CI workflow, and 16 files are never run by any script (`tests/nodeRuntime`, `tests/terminalShell`, `tests/esbuildSolid`, `tests/htmlBundler`, `tests/directInstaller`, `tests/permissions`, `tests/prune`, `tests/resolver`, `tests/semver`, `tests/workspaceFs`, etc.). Runs mix `tsx` and `node --experimental-strip-types` (requires newer Node). `tests/resolver.sanity.mts` hits live `registry.npmjs.org`, so it is flaky/offline-hostile. Tests are console-print + throw rather than a runner with summaries and exit codes.

Recommendation: adopt `node:test` or Vitest, add a `test` script that runs everything, separate offline unit tests from network integration tests, add a GitHub Actions workflow running `tsc`, unit tests, and the production build smoke test. Add `"engines": { "node": ">=22" }` to make the strip-types requirement explicit and typecheck `tests/` with a second tsconfig.

### P1 — Extension activation is sequential with no timeout

`activateExtensions` (`src/extensions/registry.ts:392`) awaits each extension one by one. Any extension whose `activate()` hangs (e.g. a pending quick pick, network call, or dialog) blocks all later extensions (ai-chat, vsix, etc.); failures are only logged to the console, with no user-facing indicator. There are already `withTimeout` helpers used only for diagnostics.

Recommendation: isolate activation per extension (don’t let one block others), add a timeout with a user-visible status in an “Extension Activation” output channel / notifications, and track disposal of output channels and manifest/command disposables (created output channels are never disposed).

### P1 — Main-thread heavy work

The terminal shell, node runtime, esbuild-wasm bundling/transpile, HTML bundler, Tailwind compiler, and chat markdown rendering all run on the main thread. Large builds/installs/scripts will jank or freeze the workbench. TODO already notes moving the terminal shell to a worker. A shared worker-hosted execution layer (with a `workspace.fs` bridge or OPFS access) would improve responsiveness and make “Stop” reliable for runaway scripts/bundles.

### P1 — Oversized modules and duplicated patterns

Several files concentrate unrelated responsibilities and are hard to test/review:

- `src/extensions/git/extension.ts` (3,997 lines)
- `src/extensions/dataverse/extension.ts` (2,969)
- `src/extensions/esbuild/compiler.ts` (2,603)
- `src/extensions/chat-bridge/patch/extension.ts` (2,297)
- `src/extensions/chat-bridge/patch/parse.ts` (1,670)
- `src/extensions/node-runtime/fsShim.ts` (1,646)

There are also repeated patterns worth extracting: manifest/command contribution boilerplate (`contributeCommandManifest` vs `contributeExtensionManifest`), build/watch session lifecycle across esbuild/html/tailwind, config file read/update/validate helpers, JSON config schemas, and path-safety utilities (the chat-bridge and AI-chat tools each implement their own).

### P2 — Miscellaneous

- `README.md`/`TODO.md` are large and contain completed, reverted, and superseded notes; hard to tell what is current. Move open items to issues, keep a short `CHANGELOG.md`, and trim TODO.
- `package.json` version is `0.1.0` while release artifacts are at `1.3.3.0`; `tools/package-solution.mjs` defaults to `1.0.0.0` unless `--version` is passed. Consider a single source of truth (e.g., read `package.json` or `git describe`) and document the solution version pipeline.
- `artifacts/` and `dist/` are git-ignored but present locally; verify the intended distribution path so stale artifacts aren’t shipped accidentally.
- Browser support is Chromium-only (File System Access API). The splash currently only reports failure; a capability check with an explanation and a graceful “browser workspace” fallback would help.
- `console.info` logging is fairly chatty on boot/worker setup; consider a debug flag (`dataverseIde.debug`) to keep production console clean.

---

## 2. Rearchitecture / cleanup proposals

1. **Extract a shared extension-kernel layer** _(initial kernel implemented: `kernel.ts`, `manifest.ts`, `definitions.ts`)_
   - One manifest builder (id/name/publisher/README/icon/config/commands) with placeholder replacement baked in.
   - Activation runner with per-extension timeout, status reporting, error boundary, and disposal tracking.
   - Shared command registration helper that mirrors VS Code contributions and avoids the two divergent paths in `api.ts`.

2. **Separate pure logic from the VS Code API**
   - The best-tested modules (`patch`, `bridge`, `flatten`, `gitMerge`, `resolver`, `config`) are the pure ones. Continue moving parsers, plan builders, path guards, and diff/apply logic into dependency-free modules under `src/core/` or per-feature `*.core.ts`, with `extension.ts` as a thin adapter. That makes unit tests fast and unlocks worker reuse.
   - Unify path safety into `src/shared/paths.ts` (workspace-relative resolution, secret detection, glob matching) and reuse across chat-bridge, ai-chat, npm, vsix, and config backends.

3. **Centralize build/watch orchestration**
   - esbuild, html, tailwind, and dataverse each implement config load, changed-file watching, debounce, build session cancellation, output channel reporting, and terminal command wiring. Extract a `BuildSession` abstraction (start/stop/rebuild, dirty tracking, watcher subscription, status item) to reduce ~2–3k lines of near-duplicate lifecycle code and make behavior consistent.

4. **Workspace filesystem abstraction**
   - `vscode.workspace.fs` is the common path today, but several extensions reach around it (directory handle, OPFS overlay, path index, git handle, workspace mirror/sync). Define a single `WorkspaceFs` service interface (read/write/stat/readdir/watch/root identity/overlay awareness) and inject it into extensions; this is a prerequisite for worker-hosted extensions and for fixing same-name workspace collisions.

5. **Worker-hosted execution**
   - One shared worker pool/service for node runtime, terminal shell, esbuild-wasm, HTML bundling, and Tailwind compiling, with a message-bridge filesystem and transferable results. Start with the node runtime/terminal per TODO; keep pure fallbacks for tests.

6. **Build tooling cleanup**
   - Split `vite.config.ts`, pin `@codingame` versions, remove `scripts/unify-rolldown.cjs`, declare or remove `brotli-wasm` handling, and add build-output assertions (no raw `.wasm`, expected `webview/` and `vscode-webview-runtime.js`, files under size limits).

7. **Unified config framework**
   - Config files (`esbuild.config.json`, `html.config.json`, `tailwind.config.json`, `dataverse/web-resources.json`, `solution.json`) all rely on Valibot + a JSON schema generator, but each has its own read/write/merge/scaffold code. Extract `defineConfig({ schema, defaults, pathSetting, scaffold, migrate })` to provide validation, diagnostics, schemas, and atomic updates consistently.

8. **Documentation hygiene**
   - Rewrite `README.md` architecture section to match `src/`; regenerate extension table from `registry.ts`/manifests; convert `TODO.md` open items into short-lived issue links; add architecture decision records for the WASM/service-worker isolation workarounds.

---

## 3. Possible new features (aligned with the current architecture)

- **Workspace portability**: export/import a workspace as a zip (OPFS or local folder), import from GitHub/GitLab clone, and “save browser workspace to local folder” (OPFS → File System Access). This addresses the biggest OPFS limitation.
- **Storage management**: request persistent storage (`navigator.storage.persist()`), show usage (`navigator.storage.estimate()`), warn on quota/eviction, and offer “clear node_modules overlay” / export secrets-free workspace backup.
- **Git upgrades**: SSH-over-WebSocket or Git LFS if feasible; interactive merge-conflict resolution UI; GitHub/GitLab OAuth device flow instead of PATs; signed commits; branch protection hints; CI status in status bar.
- **AI chat**: provider profiles and model picker, multi-conversation search, cost/token dashboard per session (usage.ts exists), MCP/OpenAI-compatible tool servers, workspace indexing/RAG for large repos, per-file secret protection, and an offline/“local endpoint only” mode.
- **Dataverse enhancements**: environment/organization picker with sign-in status, solution export (including managed via export-and-repack), solution diff/preview before push, web-resource dependency graph, Power Automate flow editing, deployment settings import, and retry/resume for long solution imports.
- **npm/tooling**: `.bin` resolution for `npm run` (`tsc`, `vite`, `eslint` — already an open TODO), `package-lock.json` read/write with integrity, registry configuration (private registries/auth), “Update all” with changelog preview, license/security audit view.
- **Extensions**: install dependencies for VSIX extensions, web-extension compatibility checks, configurable extension gallery URL (for air-gapped/enterprise environments), export/import extension enablement settings, checksum-verified VSIX install.
- **Editor polish**: Problems panel integration for `tsc`/`eslint`/bundler diagnostics, task runner built on build sessions, command palette “run recent build”, diff view for generated bundle outputs, and a workspace health check (permissions, storage, proxy, git auth, Dataverse connectivity).
- **Collaboration/sharing**: share a workspace snapshot via URL/OPFS? at least deterministic config templates and starter projects for Dataverse + Solid/Tailwind/esbuild.

---

## 4. Suggested order of work

1. **Quick wins (low risk)**: fix `contributeCommandManifest` to replace placeholders; add secret-path protection to AI chat; verify npm tarball integrity; declare/remove `brotli-wasm`; delete `scripts/unify-rolldown.cjs`; update README table/architecture.
2. **Engineering hygiene**: unified test runner + CI + build smoke test; wire the 16 untested scripts; add `engines`/test tsconfig; version source of truth; fix workspace state identity.
3. **Refactors**: extension kernel (manifest/activation/timeout/disposal), shared path/config utilities, build session abstraction, split `vite.config.ts` and the largest extension files (git/dataverse/esbuild/chat-bridge).
4. **Larger bets**: worker-hosted runtime/terminal/bundlers, workspace portability and storage management, Dataverse solution export/diff, Git/AI provider upgrades.
