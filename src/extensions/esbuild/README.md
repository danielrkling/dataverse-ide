# esbuild

Bundle TypeScript, TSX and JSX with esbuild-wasm, entirely in the browser. The build reads
source files through the workspace filesystem and resolves bare imports from the workspace
`node_modules`, so the result is a deployable `.js` (or `.css`) file for a Dataverse web
resource or any static host.

Builds run in a persistent worker. Workspace esbuild plugins can be loaded from npm or
from local TypeScript/JavaScript files, and the config itself can be executable
`esbuild.config.ts` / `.js`.

Use this when you need to turn a source tree into one or more files that a browser can load
without a build server.

## Before you start

- Open a workspace: a local folder through the File System Access API, or a browser (OPFS)
  workspace.
- Install runtime dependencies first. If the entry imports a package, add or install it with
  the npm extension (`npm: Install All Dependencies (package.json)`). A missing package
  shows up as an unresolved-import build error, not as a silent external.
- Decide on an entry point. The default is `src/app.ts`; change it in
  `esbuild.config.json` if your app starts elsewhere.

## Quick start

1. Run `esbuild: Open esbuild.config.json`. If the file does not exist, the command scaffolds
   it with the defaults and opens it.
2. Point it at your entry and output folder:

   ```json
   {
     "entryPoints": ["src/app.ts"],
     "outdir": "dist"
   }
   ```

   You can also use an executable TypeScript/JavaScript config instead of JSON:
   `esbuild.config.ts`, `.mts`, `.cts`, `.js`, `.mjs` or `.cjs`. When
   `esbuild.config.json` is missing, these names are auto-detected (`.ts` first), or set
   `dataverseIde.esbuild.configPath` to the exact file.

3. Build one of three ways:
   - `esbuild: Build Current File` — builds the file in the active editor.
   - `esbuild: Build Workspace…` — picks a source file from a filtered workspace list.
   - `esbuild: Build Configured Entries` — builds every configured entry point in one pass, without a prompt.
4. Check the result in `dist/` and the log in **Output → Dataverse IDE: esbuild**.

From the Dataverse shell, the same build is available as `esbuild src/app.ts` (or just
`esbuild` for all configured entries), plus `esbuild watch`, `esbuild stop`, `esbuild config`
and `esbuild output`. Multiple positional entries are built together in one pass:

```sh
esbuild src/app.ts src/admin.ts
```

The terminal command also accepts esbuild CLI-style flags for one-off builds, for example:

```sh
esbuild src/app.ts --bundle --minify --sourcemap --outfile=dist/app.min.js
esbuild src/app.ts --format=cjs --target=es2020 --define:DEBUG=false
```

`esbuild.config.json` is still the base; CLI flags override scalars, append to lists, and
merge maps for that build only. `esbuild --help` lists the supported flags.

The output keeps the entry's base name (`src/app.ts` → `dist/app.js`). Set `entryNames`,
`chunkNames` and `outExtension` when you need a different naming scheme.

## Commands

| Command                                                | What it does                                                                                                                     |
| ------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------- |
| `esbuild: Build Current File`                          | Bundles the active editor's file. Alias: `esbuild: Build Active File…`.                                                          |
| `esbuild: Build Workspace…`                            | Quick-picks a `.ts/.tsx/.js/.jsx/.mts/.cts` file (up to 200, excluding `node_modules`, `.ide-build`, `.git`, `_git` and `dist`). |
| `esbuild: Build Configured Entries`                    | Builds every configured entry point in one pass.                                                                                 |
| `esbuild: Start Watch` / `Stop Watch` / `Toggle Watch` | Rebuilds when a file the build reaches is saved.                                                                                 |
| `esbuild: Open esbuild.config.json`                    | Creates the config on first use, then opens it.                                                                                  |
| `esbuild: Reload Config`                               | Re-reads the config without restarting the extension.                                                                            |
| `esbuild: Solid Compiler…`                             | Writes the `solid` mode (`off`, `v1`, `v2`).                                                                                     |
| `esbuild: Show Output`                                 | Opens the build log.                                                                                                             |

## Workspace plugins and script config

Use `plugins` in `esbuild.config.json` to load esbuild plugins (or unplugin packages,
which expose an `.esbuild()` adapter) from the workspace `node_modules`:

```json
{
  "entryPoints": ["src/app.tsx"],
  "outdir": "dist",
  "plugins": [
    "some-npm-esbuild-plugin",
    { "from": "./build/custom.ts", "options": { "feature": true } }
  ]
}
```

A plugin module can export an esbuild plugin object, a factory function, an array of
plugins, or an unplugin object. `from` paths starting with `./` resolve relative to the
config file's directory; bare names resolve from `node_modules`. Plugin code runs in the
compiler worker with the same module loader and workspace fs shims as the Node runtime.
Updating a plugin package or local plugin file: click **Reload Config**
(`esbuild: Reload Config`) or edit the config to restart the plugin runtime.

For full control, use an executable config file. It can import plugin packages directly
and pass live plugin objects/factories (including options that JSON cannot represent):

```ts
// esbuild.config.ts
import { readFileSync } from "node:fs";
import { transformSync } from "@babel/core";
import solid from "@solidjs/babel-plugin";
import presetTs from "@babel/preset-typescript";

export default {
  entryPoints: ["src/app.tsx"],
  outdir: "dist",
  format: "esm",
  external: ["@solidjs/web"],
  plugins: [
    {
      name: "workspace-solid",
      setup(build) {
        build.onLoad({ filter: /\.tsx$/, namespace: "workspace" }, (args) => {
          const source = readFileSync(args.path, "utf8");
          const result = transformSync(source, {
            filename: args.path,
            configFile: false,
            babelrc: false,
            // Babel 8 detects TSX by extension. On Babel 7 pass
            // { isTSX: true, allExtensions: true } to preset-typescript.
            presets: [presetTs],
            plugins: [[solid, { moduleName: "@solidjs/web", generate: "dom" }]],
          });
          return { contents: result.code ?? "", loader: "js" };
        });
      },
    },
  ],
};
```

The config can `export default` an object or a function returning one. Static and dynamic
imports resolve from the workspace, including nested `node_modules` dependencies. Build
plugins run read-only against workspace files (`fs.readFileSync` works); they cannot write
to the workspace directly. The built-in `solid` option still uses the IDE-bundled Babel
packages; use a script config like the one above (or a workspace esbuild Solid plugin) when
you want the workspace-installed/updated compiler to be used.

### Workspace wasm packages

Executable configs and workspace plugins can also load npm-installed WebAssembly packages
from the workspace `node_modules`:

- `.wasm` files read with `fs.readFileSync(...)`, `require.resolve(...)` or
  `import.meta.resolve(...)` can be passed to `WebAssembly.Module`/`Instance`.
- Emscripten packages such as `sql.js` use the workspace `fetch` bridge and shared
  `process`/`Buffer`/`global` globals.
- NAPI-RS `wasm32-wasip1` packages such as `@solidjs/compiler-wasm32-wasi` and
  `@tailwindcss/oxide-wasm32-wasi` get a `node:wasi` preview 1 shim backed by the workspace
  filesystem. Packages that spawn worker threads (for example Tailwind Oxide parsing a
  real source file) use prewarmed workspace worker threads with read-only workspace access.

```ts
// esbuild.config.ts
import { readFileSync } from "node:fs";
import { transform as solidTransform } from "@solidjs/compiler-wasm32-wasi";
import * as oxide from "@tailwindcss/oxide-wasm32-wasi";

export default {
  entryPoints: ["src/app.tsx"],
  outdir: "dist",
  bundle: true,
  external: ["@solidjs/web"],
  plugins: [
    {
      name: "solid-tailwind-wasm",
      setup(build) {
        build.onStart(() => {
          const source = readFileSync("src/app.tsx", "utf8");
          const candidates = new oxide.Scanner({ sources: [] }).scanFiles([
            { content: source, extension: "tsx" },
          ]);
          console.log("Tailwind candidates:", candidates);
        });

        build.onLoad({ filter: /\.tsx$/, namespace: "workspace" }, (args) => {
          const source = readFileSync(args.path, "utf8");
          const result = solidTransform(source, { filename: args.path });
          // The Solid wasm compiler transforms JSX but leaves TypeScript
          // syntax; use loader "ts" (or "js" for .jsx) so esbuild strips it.
          return { contents: result.code ?? "", loader: "ts" };
        });
      },
    },
  ],
};
```

Both `Scanner.scanFiles([{ content, extension }])` and glob-based `Scanner.scan()` work:
the plugin host prewarms nested browser workers and shares the SAB filesystem broker with
them, so wasm threads can perform synchronous read-only workspace filesystem calls.
Rolldown is also covered: installing `rolldown` in the browser installs its optional
`@rolldown/binding-wasm32-wasi` package (native bindings are skipped), and its wasi worker
script (which uses top-level await) runs through the nested workspace worker runtime.
For Oxc formatting in the browser, use `@wasm-fmt/oxc_fmt`; `oxfmt` itself currently ships
native bindings only (no wasm target), so it cannot run in the browser yet.
General `node:worker_threads` scripts (including `workerData`, `parentPort`, `onmessage`
and EventEmitter-style `.on("message")` listeners) also run in nested workspace workers.
Worker threads are read-only against the workspace mirror and are reclaimed when the build
worker exits.

## Configuration

`esbuild.config.json` lives at the workspace root. Point elsewhere with
`dataverseIde.esbuild.configPath` (workspace-relative). The file is validated by a JSON
Schema, so the editor completes keys and shows descriptions inline. Script configs use
the same option names and defaults; unknown keys are ignored and invalid values fall back
to the matching defaults. Errors thrown while loading the config (syntax errors, missing
imports, non-object exports) fail the build with the original message.

| Key                 | Default          | Notes                                                                                                       |
| ------------------- | ---------------- | ----------------------------------------------------------------------------------------------------------- |
| `entryPoints`       | `["src/app.ts"]` | Strings, `{ in, out }` objects, or an `{ out: in }` object map; all entries are built together in one pass. |
| `outdir`            | `"dist"`         | Workspace-relative output folder.                                                                           |
| `outfile`           | —                | Single output file; mutually exclusive with multiple entry points.                                          |
| `format`            | `"esm"`          | `esm`, `iife` or `cjs`.                                                                                     |
| `platform`          | `"browser"`      | `browser`, `node` or `neutral`. Resolution and builtin handling follow this.                                |
| `target`            | `"esnext"`       | esbuild target (for example `es2020`).                                                                      |
| `bundle`            | `true`           | Follow imports and inline them.                                                                             |
| `splitting`         | `false`          | Code splitting; requires `format: "esm"`.                                                                   |
| `minify`            | `false`          | Minify the output. Granular flags are supported too.                                                        |
| `sourcemap`         | `false`          | `true`, `"linked"`, `"inline"`, `"external"` or `"both"`.                                                   |
| `external`          | `[]`             | Import specifiers to leave unresolved; supports `*` wildcards.                                              |
| `alias`             | `{}`             | Substitute one package or path for another.                                                                 |
| `define`            | `{}`             | Compile-time replacements, for example `{ "process.env.NODE_ENV": "\"production\"" }`.                      |
| `tsconfig`          | auto             | Uses workspace `tsconfig.json`/`jsconfig.json` (paths, baseUrl, JSX/decorators).                            |
| `conditions`        | platform default | Additional package.json export conditions.                                                                  |
| `mainFields`        | platform default | package.json entry fields, in order.                                                                        |
| `resolveExtensions` | esbuild default  | Implicit extension order (`.tsx`, `.ts`, `.jsx`, `.js`, `.css`, `.json`).                                   |
| `jsx`               | tsconfig/esbuild | `transform`, `preserve` or `automatic`.                                                                     |
| `jsxImportSource`   | —                | For automatic JSX, for example `solid-js` or `react`.                                                       |
| `solid`             | `"off"`          | `v1` or `v2` compiles workspace JSX/TSX with the matching Solid Babel plugin.                               |

Most remaining esbuild build options are supported (`outbase`, `entryNames`, `chunkNames`,
`assetNames`, `publicPath`, `outExtension`, `allowOverwrite`, `charset`, `treeShaking`,
`ignoreAnnotations`, `keepNames`, `legalComments`, `banner`, `footer`, `pure`, `drop`,
`dropLabels`, `lineLimit`, `mangleProps`, `reserveProps`, `supported`, `globalName`,
`sourceRoot`, `sourcesContent`, `loader`, `inject`, `nodePaths`, `packages`, `minify*`) — see
the JSON Schema completions. Unresolved imports fail the build like normal esbuild; use
`external`, `alias`, or `packages: "external"` for intentional runtime dependencies.

## Recipes

### Solid app

1. Install the Solid runtime (Solid 2: `@solidjs/web` and `solid-js`; Solid 1: `solid-js`) with
   the npm extension.
2. Run `esbuild: Solid Compiler…` and pick `v2` (Solid 2.0) or `v1` (Solid 1.x).
3. Build normally. Workspace `.jsx`/`.tsx` files are compiled with `@solidjs/babel-plugin`
   (`v2`) or `babel-preset-solid` (`v1`) before esbuild sees them; files in `node_modules`
   are left untouched.

### Minified IIFE for a single web resource

```json
{
  "entryPoints": ["src/main.ts"],
  "outdir": "dist",
  "format": "iife",
  "minify": true,
  "sourcemap": false
}
```

### Watch while editing

Set `dataverseIde.esbuild.autoStartWatch` to `true` to start watch at activation, or run
`esbuild: Start Watch`. Watch rebuilds only when a file reached by the dependency graph is
saved. The debounce is fixed; there is no per-workspace setting for it.

## Troubleshooting

| Symptom                                         | Cause and fix                                                                                                                           |
| ----------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `Could not resolve "…"`                         | The package is not installed. Run `npm: Install All Dependencies` or add the dependency, then rebuild.                                  |
| Build succeeds but the output is empty or stale | Check **Output → Dataverse IDE: esbuild** and `outdir`; the build writes to the workspace, so confirm the file appears in the explorer. |
| `splitting` error                               | `splitting: true` requires `format: "esm"`.                                                                                             |
| JSX stays in the output                         | Set `jsx: "automatic"` with `jsxImportSource`, or enable the Solid compiler for Solid projects.                                         |
| Command does nothing                            | The esbuild extension may be disabled in the Extensions view; enable it and reload.                                                     |

## Limits

- Runs esbuild-wasm: no native esbuild plugins (plugins that ship/require `.node` addons
  or spawn native binaries cannot work); pure-JS Babel/esbuild/unplugin tools can.
- Plugin code runs inside the compiler worker. Builds/transforms time out after
  `dataverseIde.esbuild.timeoutMs` (default 120 s); a timed-out compiler worker is
  terminated and restarted automatically on the next build. Config loads time out after at
  most 20 s.
- Plugin filesystem access is read-only; workspace writes must go through esbuild outputs
  or the IDE's own tools.
- The build runs in a worker, so large graphs no longer block the UI. Very large graphs
  can still take noticeable time in the worker.
- `node_modules` must be visible to the workspace filesystem. Packages installed into a
  separate overlay folder can still resolve, but files outside the workspace cannot.
- Source maps are written next to the output; inline maps are also supported.
