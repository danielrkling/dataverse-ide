/*
 * node-runtime sanity harness (manual, like the other *.sanity.*).
 *
 * Run (from the repo root):
 *
 *   npx esbuild tests/nodeRuntime.sanity.mts --bundle --platform=node \
 *     --format=esm --external:almostnode --external:esbuild \
 *     --external:@babel/core --external:@babel/plugin-transform-modules-commonjs \
 *     --alias:esbuild-wasm=./tests/esbuildNativeShim.mjs \
 *     --alias:virtual:esbuild-wasm-gzip-url=./tests/esbuildWasmBinaryMock.mjs \
 *     --outfile=.tmp-node-v2-sanity.mjs
 *   node .tmp-node-v2-sanity.mjs
 *   rm .tmp-node-v2-sanity.mjs
 *
 * Exercises the async loader + sync require cache against a scratch
 * workspace: TS transpilation, ".js" -> ".ts" sibling imports, JSON
 * modules, dynamic require miss/retry, sync fs read miss/retry, and
 * write-behind flush through the workspace reader.
 */
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { createProcess } from "almostnode";

import { createRuntimeFs } from "../src/extensions/node-runtime/fsShim.ts";
import { createModuleLoader } from "../src/extensions/node-runtime/loader.ts";
import { formatStack, registerSourceMap } from "../src/extensions/node-runtime/sourceMaps.ts";
import {
  rewriteDynamicImports,
  transpileModule,
} from "../src/extensions/node-runtime/transpile.ts";
import type { WorkspaceFs } from "../src/extensions/node-runtime/workspace.ts";

function createNodeReader(root: string): WorkspaceFs {
  const full = (path: string) => join(root, ...path.split("/"));

  return {
    async readText(path) {
      try {
        return await readFile(full(path), "utf8");
      } catch {
        return undefined;
      }
    },
    async readBytes(path) {
      try {
        return new Uint8Array(await readFile(full(path)));
      } catch {
        return undefined;
      }
    },
    async stat(path) {
      try {
        const stat = await import("node:fs/promises").then((fs) => fs.stat(full(path)));

        return {
          type: stat.isDirectory() ? 2 : 1,
          ctime: stat.ctimeMs,
          mtime: stat.mtimeMs,
          size: stat.size,
        };
      } catch {
        return undefined;
      }
    },
    async readDirectory(path) {
      try {
        const fs = await import("node:fs/promises");
        const entries = await fs.readdir(full(path), { withFileTypes: true });

        return entries.map((entry) => [entry.name, entry.isDirectory() ? 2 : 1]) as Array<
          [string, 1 | 2]
        >;
      } catch {
        return undefined;
      }
    },
    async writeFile(path, content) {
      await mkdir(dirname(full(path)), { recursive: true });
      await writeFile(full(path), content);
    },
    async createDirectory(path) {
      await mkdir(full(path), { recursive: true });
    },
    async deletePath(path, recursive) {
      await rm(full(path), { recursive, force: true });
    },
    async rename(from, to) {
      const fs = await import("node:fs/promises");
      await fs.rename(full(from), full(to));
    },
    async copy(from, to) {
      const fs = await import("node:fs/promises");
      await fs.copyFile(full(from), full(to));
    },
  };
}

const root = await mkdtemp(join(tmpdir(), "dv-node-v2-"));

await mkdir(join(root, "src"), { recursive: true });

await writeFile(
  join(root, "src", "main.ts"),
  [
    'import { readFileSync, writeFileSync, promises as fsp } from "node:fs";',
    'import { greet } from "./greet.js";',
    'import data from "./data.json";',
    "",
    'const dynamicName = "./extra.js";',
    "const extra = require(dynamicName);",
    "",
    'const note = readFileSync("src/note.txt", "utf8").trim();',
    'console.log(greet("world"), data.value, note);',
    'console.log("dynamic", extra.value);',
    'console.log("meta", import.meta.url.endsWith("src/main.ts"), typeof fetch);',
    "",
    'writeFileSync("out/written.txt", "flushed");',
    'writeFileSync("out/mixed.txt", "sync-then-async");',
    "",
    "export const finished = (async () => {",
    '  const mixed = await fsp.readFile("out/mixed.txt", "utf8");',
    '  await fsp.writeFile("out/async.txt", "async-ok");',
    '  const back = await fsp.readFile("out/async.txt", "utf8");',
    '  console.log("mixed", mixed);',
    '  console.log("async", back);',
    "})();",
    "",
    "export const done = true;",
  ].join("\n"),
);

await writeFile(
  join(root, "src", "greet.ts"),
  'export function greet(name: string): string { return "hello " + name; }\n',
);

await writeFile(join(root, "src", "data.json"), '{ "value": 42 }\n');
await writeFile(join(root, "src", "note.txt"), "note-ok\n");
await writeFile(join(root, "src", "extra.js"), 'exports.value = "dynamic-ok";\n');

const reader = createNodeReader(root);
const runtimeFs = createRuntimeFs({ reader, cwd: "/" });
const output: string[] = [];
const retries: string[] = [];

const runtimeProcess = createProcess({
  cwd: "/",
  onStdout: (data) => output.push(data),
  onStderr: (data) => output.push(data),
});

const loader = createModuleLoader({
  reader,
  runtimeFs,
  process: runtimeProcess,
  onConsole: (_method, args) => output.push(args.map(String).join(" ")),
  onRetry: (message) => retries.push(message),
});

const exportsValue = (await loader.run("src/main.ts")) as {
  done: boolean;
  finished: Promise<void>;
};

assert.equal(exportsValue.done, true);
await exportsValue.finished;

const flushed = await runtimeFs.flush();

assert.equal(flushed.errors.length, 0, flushed.errors.join("\n"));
assert.ok(flushed.changed.includes("out/written.txt"));
assert.ok(flushed.changed.includes("out/mixed.txt"));
assert.ok(flushed.changed.includes("out/async.txt"));
assert.equal(retries.length, 2, retries.join("\n"));
assert.deepEqual(
  output.filter((line) => line.trim().length > 0),
  [
    "hello world 42 note-ok",
    "dynamic dynamic-ok",
    "meta true function",
    "mixed sync-then-async",
    "async async-ok",
  ],
);

const written = await readFile(join(root, "out", "written.txt"), "utf8");
const mixed = await readFile(join(root, "out", "mixed.txt"), "utf8");
const asyncFile = await readFile(join(root, "out", "async.txt"), "utf8");

assert.equal(written, "flushed");
assert.equal(mixed, "sync-then-async");
assert.equal(asyncFile, "async-ok");

await writeFile(
  join(root, "src", "boom.ts"),
  ["export function boom(): void {", '  throw new Error("mapped");', "}"].join("\n"),
);

const boomModule = (await loader.run("src/boom.ts")) as { boom: () => void };

try {
  boomModule.boom();
  assert.fail("boom() should throw");
} catch (error) {
  const formatted = formatStack((error as Error).stack ?? "");

  assert.match(formatted, /src\/boom\.ts:\d+:\d+/);
  assert.doesNotMatch(formatted, /dataverse-node/);
}

/*
 * Eager fs cache: preload fills the sync maps, directory listings work, the
 * byte cap leaves paths lazy, and a preloaded sync read needs no retry.
 */
const eagerFs = createRuntimeFs({ reader, cwd: "/" });
const preloaded = await eagerFs.preload(["src/note.txt", "src/data.json"]);

assert.equal(preloaded.files, 2);
assert.ok(preloaded.bytes > 0);
assert.equal(
  (eagerFs.fs.readFileSync as (path: string, encoding: string) => string)("src/note.txt", "utf8"),
  "note-ok\n",
);
assert.ok((eagerFs.fs.readdirSync as (path: string) => string[])("src").includes("note.txt"));

const capped = await createRuntimeFs({ reader, cwd: "/" }).preload(["src/note.txt"], {
  maxBytes: 1,
});

assert.equal(capped.files, 0);
assert.equal(capped.skipped, 1);

await writeFile(
  join(root, "src", "eager.ts"),
  [
    'import { readFileSync } from "node:fs";',
    'console.log("eager", readFileSync("src/note.txt", "utf8").trim());',
  ].join("\n"),
);

const eagerOutput: string[] = [];
const eagerRetries: string[] = [];
const eagerRuntimeFs = createRuntimeFs({ reader, cwd: "/" });

await eagerRuntimeFs.preload(["src/note.txt"]);

const eagerLoader = createModuleLoader({
  reader,
  runtimeFs: eagerRuntimeFs,
  process: createProcess({
    cwd: "/",
    onStdout: (data) => eagerOutput.push(data),
    onStderr: (data) => eagerOutput.push(data),
  }),
  onConsole: (_method, args) => eagerOutput.push(args.map(String).join(" ")),
  onRetry: (message) => eagerRetries.push(message),
});

await eagerLoader.run("src/eager.ts");

assert.deepEqual(
  eagerOutput.filter((line) => line.trim().length > 0),
  ["eager note-ok"],
);
assert.deepEqual(eagerRetries, []);

/*
 * Dynamic-import rewriting must ignore string literals (prettier uses
 * `new Function("module", "return import(module)")`) and the loader must bind
 * that idiom to the module-local resolver.
 */
assert.equal(
  rewriteDynamicImports('const f = new Function("m", "return import(m)");'),
  'const f = new Function("m", "return import(m)");',
);
assert.equal(
  rewriteDynamicImports('const x = import("./a.js");'),
  'const x = __dynamicImport("./a.js");',
);
assert.equal(
  rewriteDynamicImports('const t = `keep import("./no") ${import("./yes")}`;'),
  'const t = `keep import("./no") ${__dynamicImport("./yes")}`;',
);

const dynamicModule = await transpileModule(
  "src/dynamic.js",
  'export const load = () => import("./target.js");',
);

assert.match(dynamicModule.code, /require\("\.\/target\.js"\)/);
assert.doesNotMatch(dynamicModule.code, /(?<![.$\w])import\s*\(/);
assert.ok(dynamicModule.map != null, "workspace modules should carry a source map");

registerSourceMap("src/dynamic.js", dynamicModule.map, 0);
const formatted = formatStack("Error: boom\n    at run (dataverse-node:///src/dynamic.js:1:1)");
assert.match(formatted, /src\/dynamic\.js:\d+:\d+/);
assert.doesNotMatch(formatted, /dataverse-node/);

await writeFile(join(root, "src", "legacy-target.mjs"), 'export const value = "legacy-ok";\n');
await writeFile(
  join(root, "src", "legacy.ts"),
  [
    'const dynamicImport = new Function("module", "return import(module)") as (',
    "  specifier: string,",
    ") => Promise<{ value: string }>;",
    'export const loaded = dynamicImport("./legacy-target.mjs");',
  ].join("\n"),
);

const legacyRuntimeFs = createRuntimeFs({ reader, cwd: "/" });
const legacyLoader = createModuleLoader({
  reader,
  runtimeFs: legacyRuntimeFs,
  process: createProcess({ cwd: "/", onStdout: () => {}, onStderr: () => {} }),
  onConsole: () => {},
});

const legacyExports = (await legacyLoader.run("src/legacy.ts")) as {
  loaded: Promise<{ value: string }>;
};

assert.equal((await legacyExports.loaded).value, "legacy-ok");

/*
 * Package worker scripts (for example napi-rs wasi-worker.mjs) use top-level
 * await. The loader executes such entries through an async wrapper.
 */
await writeFile(
  join(root, "src", "tla-entry.mjs"),
  'const value = await Promise.resolve("tla-ok");\nexport const result = value;\n',
);

const tlaLoader = createModuleLoader({
  reader,
  runtimeFs: createRuntimeFs({ reader, cwd: "/" }),
  process: createProcess({ cwd: "/", onStdout: () => {}, onStderr: () => {} }),
  onConsole: () => {},
});
const tlaExports = (await tlaLoader.run("src/tla-entry.mjs")) as { result: string };
assert.equal(tlaExports.result, "tla-ok");

/*
 * Optional fs probes caught by package try/catch still hydrate and retry, and
 * beforeRetry runs between attempts (used to replenish wasm worker pools).
 */
await writeFile(join(root, "src", "probe.txt"), "probe-ok\n");
await writeFile(
  join(root, "src", "probe.ts"),
  [
    'import { existsSync } from "node:fs";',
    'let found = "caught";',
    'try { found = existsSync("src/probe.txt") ? "yes" : "no"; } catch { found = "caught"; }',
    'console.log("probe", found);',
  ].join("\n"),
);

const probeOutput: string[] = [];
const probeRetries: string[] = [];
let beforeRetryCount = 0;
const probeLoader = createModuleLoader({
  reader,
  runtimeFs: createRuntimeFs({ reader, cwd: "/" }),
  process: createProcess({
    cwd: "/",
    onStdout: (data) => probeOutput.push(data),
    onStderr: (data) => probeOutput.push(data),
  }),
  onConsole: (_method, args) => probeOutput.push(args.map(String).join(" ")),
  onRetry: (message) => probeRetries.push(message),
  beforeRetry: () => {
    beforeRetryCount += 1;
  },
});

await probeLoader.run("src/probe.ts");

const probeLines = probeOutput.filter((line) => line.trim().length > 0);

assert.equal(probeLines.at(-1), "probe yes");
assert.ok(probeLines.includes("probe caught"));
assert.ok(probeRetries.some((message) => message.includes("src/probe.txt")));
assert.ok(beforeRetryCount > 0);

/* statSync/lstatSync resolve absolute and relative paths like the async API. */
await writeFile(
  join(root, "src", "stat-sync.ts"),
  [
    'import { statSync } from "node:fs";',
    'console.log("stat", statSync("/src/probe.txt").isFile());',
  ].join("\n"),
);

const statOutput: string[] = [];
const statLoader = createModuleLoader({
  reader,
  runtimeFs: createRuntimeFs({ reader, cwd: "/" }),
  process: createProcess({
    cwd: "/",
    onStdout: (data) => statOutput.push(data),
    onStderr: (data) => statOutput.push(data),
  }),
  onConsole: (_method, args) => statOutput.push(args.map(String).join(" ")),
});

await statLoader.run("src/stat-sync.ts");

assert.deepEqual(
  statOutput.filter((line) => line.trim().length > 0),
  ["stat true"],
);

/*
 * A directory learned only through one child must hydrate its full listing
 * before readdirSync returns, or workspace scanners miss sibling files.
 */
await mkdir(join(root, "src", "listing"), { recursive: true });
await writeFile(join(root, "src", "listing", "a.txt"), "a-ok\n");
await writeFile(join(root, "src", "listing", "b.txt"), "b-ok\n");
await writeFile(
  join(root, "src", "listing.ts"),
  [
    'import { readFileSync, readdirSync } from "node:fs";',
    'const content = readFileSync("src/listing/a.txt", "utf8").trim();',
    'console.log("listing", content, readdirSync("src/listing").sort().join(","));',
  ].join("\n"),
);

const listingOutput: string[] = [];
const listingRetries: string[] = [];
const listingLoader = createModuleLoader({
  reader,
  runtimeFs: createRuntimeFs({ reader, cwd: "/" }),
  process: createProcess({
    cwd: "/",
    onStdout: (data) => listingOutput.push(data),
    onStderr: (data) => listingOutput.push(data),
  }),
  onConsole: (_method, args) => listingOutput.push(args.map(String).join(" ")),
  onRetry: (message) => listingRetries.push(message),
});

await listingLoader.run("src/listing.ts");

assert.deepEqual(
  listingOutput.filter((line) => line.trim().length > 0),
  ["listing a-ok a.txt,b.txt"],
);
assert.ok(listingRetries.some((message) => message.includes("src/listing")));

await rm(root, { recursive: true, force: true });

console.log("OK - node-runtime loader, fs shim and flush behave as expected.");

/*
 * almostnode's shims keep module-level timers/handles alive in Node; exit
 * explicitly so the sanity run terminates.
 */
process.exit(0);
