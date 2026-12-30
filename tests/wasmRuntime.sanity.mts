/*
 * Workspace wasm runtime sanity harness (manual).
 *
 * Run:
 *   npx esbuild tests/wasmRuntime.sanity.mts --bundle --platform=node \
 *     --format=esm \
 *     --alias:esbuild-wasm=./tests/esbuildNativeShim.mjs \
 *     --alias:virtual:esbuild-wasm-gzip-url=./tests/esbuildWasmBinaryMock.mjs \
 *     --external:esbuild --external:almostnode --external:just-bash \
 *     --outfile=tmp-wasm-runtime-sanity.mjs
 *   node tmp-wasm-runtime-sanity.mjs
 *
 * Exercises real npm-installed wasm packages through the workspace plugin
 * runtime/loader:
 *   - @swc/wasm (fs.readFileSync + WebAssembly.Module at module load)
 *   - sql.js (Emscripten loader using globalThis.process + fs + WASM)
 *   - @solidjs/compiler-wasm32-wasi via node:wasi (if installed in the
 *     workspace/root node_modules)
 *   - @tailwindcss/oxide-wasm32-wasi via node:wasi (if installed)
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as path from "node:path";

import type { WorkspaceReader } from "../src/extensions/esbuild/compiler.ts";
import { loadWorkspaceScriptConfig } from "../src/extensions/esbuild/workspacePlugins.ts";

const files = new Map<string, string>([
  [
    "wasm.config.ts",
    `
import * as swc from "@swc/wasm";
import { promises as fs } from "node:fs";
import initSqlJs from "sql.js";

export default async function () {
  const swcOutput = swc.transformSync("const value: number = 41 + 1;", {
    jsc: { parser: { syntax: "typescript" } },
  });

  // In broker mode this is an immediate sync read; in hydrate-fallback hosts
  // preloading the binary lets Emscripten's async init do its sync read.
  await fs.readFile("node_modules/sql.js/dist/sql-wasm.wasm");
  const SQL = await initSqlJs();
  const db = new SQL.Database();
  db.run("CREATE TABLE items (id INTEGER, name TEXT); INSERT INTO items VALUES (1, 'sql-ok');");
  const rows = db.exec("SELECT id, name FROM items;");
  db.close();

  return {
    entryPoints: ["src/entry.ts"],
    swcCode: swcOutput.code,
    sqlRows: rows,
  };
}
`,
  ],
]);

let diskRoot = process.cwd();

function diskPath(relativePath: string): string {
  return path.resolve(diskRoot, ...relativePath.split("/"));
}

function readDiskBytes(relativePath: string): Uint8Array | undefined {
  try {
    return new Uint8Array(readFileSync(diskPath(relativePath)));
  } catch {
    return undefined;
  }
}

function readDiskText(relativePath: string): string | undefined {
  const bytes = readDiskBytes(relativePath);

  return bytes == null ? undefined : new TextDecoder().decode(bytes);
}

function createReader(): WorkspaceReader {
  return {
    async readBytes(relativePath: string) {
      const normalized = relativePath.replace(/^\/+/, "");

      return files.has(normalized)
        ? new TextEncoder().encode(files.get(normalized))
        : readDiskBytes(normalized);
    },
    async readText(relativePath: string) {
      const normalized = relativePath.replace(/^\/+/, "");

      return files.get(normalized) ?? readDiskText(normalized);
    },
    async readDir(relativePath: string) {
      const normalized = relativePath.replace(/^\/+/, "").replace(/\/+$/, "");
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

      return listing.size > 0 ? listing : undefined;
    },
  };
}

const loaded = await loadWorkspaceScriptConfig("wasm.config.ts", createReader());
const config = loaded.config as {
  swcCode?: string;
  sqlRows?: Array<{ columns: string[]; values: unknown[][] }>;
};

assert.equal(typeof config.swcCode, "string", "swc produced code");
assert.match(config.swcCode!, /var value = 41 \+ 1;|const value = 41 \+ 1;|let value = 41 \+ 1;/);
assert.ok(!config.swcCode!.includes(": number"), "swc stripped TypeScript annotation");

assert.deepEqual(config.sqlRows?.[0]?.columns, ["id", "name"]);
assert.deepEqual(config.sqlRows?.[0]?.values, [[1, "sql-ok"]]);

console.log("1. @swc/wasm fs-loaded wasm OK");
console.log("2. sql.js Emscripten wasm OK");

/*
 * Optional NAPI-RS wasm32-wasi packages. Run this harness with a root/disk
 * fixture that has the packages installed (set WASM_SANITY_DISK_ROOT).
 */
if (process.env.WASM_NAPI_SANITY === "1") {
  files.set(
    "napi-wasi.config.ts",
    `
import { transform as solidTransform } from "@solidjs/compiler-wasm32-wasi";
import * as oxide from "@tailwindcss/oxide-wasm32-wasi";

export default function () {
  const solidOut = solidTransform("const view = <div>Hello</div>;", {
    filename: "App.jsx",
  });

  const tailwindInline = new oxide.Scanner({ sources: [] }).scanFiles([
    { content: '<div class="bg-sky-700 font-bold">Hi</div>', extension: "html" },
  ]);

  return {
    entryPoints: ["src/entry.ts"],
    solidCode: solidOut.code,
    tailwindInline,
  };
}
`,
  );

  if (process.env.WASM_SANITY_DISK_ROOT != null) {
    diskRoot = process.env.WASM_SANITY_DISK_ROOT;
  }

  const napi = await loadWorkspaceScriptConfig("napi-wasi.config.ts", createReader());
  const napiConfig = napi.config as {
    solidCode?: string;
    tailwindInline?: string[];
  };

  assert.match(String(napiConfig.solidCode), /template|createComponent/);
  assert.ok(
    napiConfig.tailwindInline?.includes("bg-sky-700"),
    `tailwind inline candidates: ${JSON.stringify(napiConfig.tailwindInline)}`,
  );
  console.log("3. @solidjs/compiler-wasm32-wasi OK");
  console.log("4. @tailwindcss/oxide-wasm32-wasi Scanner.scanFiles OK");
}

console.log("wasmRuntime.sanity: all assertions passed");
process.exit(0);
