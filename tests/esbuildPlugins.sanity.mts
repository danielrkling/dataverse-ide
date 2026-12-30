/*
 * Workspace esbuild plugins + script config sanity harness (manual).
 *
 * Run:
 *   npx esbuild tests/esbuildPlugins.sanity.mts --bundle --platform=node \
 *     --format=esm \
 *     --alias:esbuild-wasm=./tests/esbuildNativeShim.mjs \
 *     --alias:virtual:esbuild-wasm-gzip-url=./tests/esbuildWasmBinaryMock.mjs \
 *     --external:esbuild --external:almostnode --external:just-bash \
 *     --outfile=tmp-esbuild-plugins-sanity.mjs
 *   node tmp-esbuild-plugins-sanity.mjs
 *
 * Covers:
 *   1. esbuild.config.ts loading through the workspace plugin host
 *   2. local TS plugin factory imported by the config
 *   3. workspace .mjs plugin object (sync fs read + hydrate retry)
 *   4. rebuild with changed workspace file and cached runtime
 *   5. JSON-style plugin spec descriptors
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as path from "node:path";

import { runBuild, type WorkspaceReader } from "../src/extensions/esbuild/compiler.ts";
import { loadWorkspaceScriptConfig } from "../src/extensions/esbuild/workspacePlugins.ts";
import { parseEsbuildConfigObject } from "../src/extensions/esbuild/config.ts";

const files = new Map<string, string>([
  [
    "esbuild.config.ts",
    [
      'import { markerPlugin } from "./build/plugin";',
      "export default {",
      '  entryPoints: ["src/entry.ts"],',
      '  outdir: "dist",',
      '  format: "esm",',
      '  plugins: [markerPlugin({ label: "from-config" }), "./build/raw.mjs"],',
      "};",
    ].join("\n"),
  ],
  [
    "build/plugin.ts",
    [
      'import { readFileSync } from "node:fs";',
      "export function markerPlugin(options: { label: string }) {",
      "  return {",
      '    name: "marker",',
      "    setup(build: any) {",
      "      build.onResolve({ filter: /^virtual:greeting$/ }, (args: any) => ({",
      "        path: args.path,",
      '        namespace: "marker",',
      "      }));",
      '      build.onLoad({ filter: /.*/, namespace: "marker" }, () => {',
      '        const note = readFileSync("src/note.txt", "utf8").trim();',
      "        return {",
      '          contents: `export const greeting = ${JSON.stringify(options.label + ":" + note)};`,',
      '          loader: "js",',
      "        };",
      "      });",
      "    },",
      "  };",
      "}",
    ].join("\n"),
  ],
  [
    "build/raw.mjs",
    [
      'import { readFileSync } from "node:fs";',
      "export default {",
      '  name: "raw-plugin",',
      "  setup(build) {",
      '    build.onLoad({ filter: /src\\/(?:entry|plain)\\.ts$/, namespace: "workspace" }, (args) => {',
      '      const source = readFileSync(args.path, "utf8");',
      "      return {",
      '        contents: source.replace("__PLACEHOLDER__", "raw-plugin"),',
      '        loader: "ts",',
      "      };",
      "    });",
      "  },",
      "};",
    ].join("\n"),
  ],
  [
    "src/entry.ts",
    [
      'import { greeting } from "virtual:greeting";',
      'export const raw = "__PLACEHOLDER__";',
      "export { greeting };",
    ].join("\n"),
  ],
  ["src/note.txt", "note-data\n"],
]);

function readDiskText(relativePath: string): string | undefined {
  // Only the repo's node_modules is exposed to the fixture, so workspace
  // packages such as Babel resolve from real installed packages.
  if (!relativePath.startsWith("node_modules/")) {
    return undefined;
  }

  const fullPath = path.resolve(process.cwd(), ...relativePath.split("/"));

  try {
    return readFileSync(fullPath, "utf8");
  } catch {
    return undefined;
  }
}

function createReader(): WorkspaceReader {
  return {
    async readBytes(path: string) {
      const normalized = path.replace(/^\/+/, "");
      const text = files.get(normalized) ?? readDiskText(normalized);

      return text == null ? undefined : new TextEncoder().encode(text);
    },
    async readText(path: string) {
      const normalized = path.replace(/^\/+/, "");

      return files.get(normalized) ?? readDiskText(normalized);
    },
    async readDir(path: string) {
      const normalized = path.replace(/^\/+/, "");
      const prefix = normalized.length > 0 ? `${normalized}/` : "";
      const listing = new Map<string, "file" | "directory">();

      for (const key of files.keys()) {
        if (!key.startsWith(prefix)) {
          continue;
        }

        const rest = key.slice(prefix.length);
        const slash = rest.indexOf("/");
        const name = slash === -1 ? rest : rest.slice(0, slash);

        if (name.length > 0) {
          listing.set(name, slash === -1 ? "file" : "directory");
        }
      }

      return listing;
    },
  };
}

const loaded = await loadWorkspaceScriptConfig("esbuild.config.ts", createReader());
const config = parseEsbuildConfigObject({ ...loaded.config, plugins: [] }, "esbuild.config.ts");

assert.deepEqual(
  [...loaded.pluginNames].sort(),
  ["marker", "raw-plugin"],
  `loaded plugins: ${loaded.pluginNames.join(", ")}`,
);
assert.deepEqual(config.entryPoints, ["src/entry.ts"]);

let result = await runBuild({
  id: 1,
  type: "build",
  entries: config.entryPoints,
  workspace: createReader(),
  format: config.format,
  bundle: true,
  target: "es2022",
  scriptConfigToken: loaded.token,
});

assert.equal(result.ok, true, result.ok ? "" : result.error);

if (!result.ok) {
  throw new Error(result.error);
}

assert.ok(result.outputs[0]!.text.includes("from-config:note-data"), result.outputs[0]!.text);
assert.ok(result.outputs[0]!.text.includes("raw-plugin"), result.outputs[0]!.text);

files.set("src/note.txt", "updated-note\n");

const reloaded = await loadWorkspaceScriptConfig("esbuild.config.ts", createReader());
assert.equal(reloaded.token, loaded.token, "unchanged config keeps the runtime token");

result = await runBuild({
  id: 2,
  type: "build",
  entries: config.entryPoints,
  workspace: createReader(),
  format: config.format,
  bundle: true,
  target: "es2022",
  scriptConfigToken: loaded.token,
});

assert.equal(result.ok, true, result.ok ? "" : result.error);

if (!result.ok) {
  throw new Error(result.error);
}

assert.ok(
  result.outputs[0]!.text.includes("from-config:updated-note"),
  "rebuild sees changed workspace file through hydrated sync fs",
);
console.log("1-4. script config + local plugins + rebuild OK");

/*
 * JSON-style descriptors resolve relative to the config directory (workspace
 * root here) and also load .mjs plugin objects.
 */
files.set("src/plain.ts", 'export const raw = "__PLACEHOLDER__";\n');

result = await runBuild({
  id: 4,
  type: "build",
  entries: ["src/plain.ts"],
  workspace: createReader(),
  format: "esm",
  bundle: true,
  target: "es2022",
  plugins: ["./build/raw.mjs"],
});

assert.equal(result.ok, true, result.ok ? "" : result.error);

if (!result.ok) {
  throw new Error(result.error);
}

assert.ok(result.outputs[0]!.text.includes("raw-plugin"), "descriptor plugin runs");

console.log("5. descriptor plugins OK");

/*
 * Workspace-installed compiler packages: a config imports @babel/core and
 * @solidjs/babel-plugin from workspace node_modules (the real installed
 * packages), proving updated npm build tools no longer require IDE changes.
 */
files.set(
  "esbuild.solid.config.ts",
  [
    'import { readFileSync } from "node:fs";',
    'import { transformSync } from "@babel/core";',
    'import solid from "@solidjs/babel-plugin";',
    'import presetTs from "@babel/preset-typescript";',
    "export default {",
    '  entryPoints: ["src/app.tsx"],',
    '  outdir: "dist",',
    '  format: "esm",',
    '  external: ["@solidjs/web"],',
    "  plugins: [{",
    '    name: "workspace-solid",',
    "    setup(build: any) {",
    '      build.onLoad({ filter: /\\.tsx$/, namespace: "workspace" }, (args: any) => {',
    '        const source = readFileSync(args.path, "utf8");',
    "        const result = transformSync(source, {",
    "          filename: args.path,",
    "          configFile: false,",
    "          babelrc: false,",
    "          browserslistConfigFile: false,",
    "          presets: [[presetTs, { isTSX: true, allExtensions: true }]],",
    '          plugins: [[solid, { moduleName: "@solidjs/web", generate: "dom" }]],',
    "        });",
    '        return { contents: result.code ?? "", loader: "js" };',
    "      });",
    "    },",
    "  }],",
    "};",
  ].join("\n"),
);
files.set(
  "src/app.tsx",
  'import { render } from "@solidjs/web";\ninterface Props { name: string }\nexport default function App(props: Props) { return <div class="app">Hello {props.name}</div>; }\nconsole.log(render(() => <App name="solid" />, document.body));\n',
);

const solidConfig = await loadWorkspaceScriptConfig("esbuild.solid.config.ts", createReader());
const parsedSolid = parseEsbuildConfigObject(
  { ...solidConfig.config, plugins: [] },
  "esbuild.solid.config.ts",
);
result = await runBuild({
  id: 5,
  type: "build",
  entries: parsedSolid.entryPoints,
  workspace: createReader(),
  format: parsedSolid.format,
  bundle: true,
  external: parsedSolid.external,
  target: "es2022",
  scriptConfigToken: solidConfig.token,
});

assert.equal(result.ok, true, result.ok ? "" : result.error);

if (!result.ok) {
  throw new Error(result.error);
}

assert.ok(
  result.outputs[0]!.text.includes("template("),
  "workspace Solid compiler emits a template",
);
assert.ok(!/jsxDEV|jsx\(/.test(result.outputs[0]!.text), "workspace Solid compiler removes JSX");
console.log("6. workspace-installed Babel/Solid compiler OK");
console.log("esbuildPlugins.sanity: all assertions passed");
process.exit(0);
