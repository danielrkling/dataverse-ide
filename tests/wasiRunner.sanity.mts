/*
 * Workspace WASI CLI runner sanity checks.
 *
 * Run: npx tsx tests/wasiRunner.sanity.mts
 */
import assert from "node:assert/strict";

import { runWasiProgramInCore } from "../src/extensions/node-runtime/wasiRunnerCore.ts";

/* Minimal wasm module exporting an empty `_start` function. */
const emptyStartModule = new Uint8Array([
  0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0x01, 0x04, 0x01, 0x60, 0x00, 0x00, 0x03, 0x02,
  0x01, 0x00, 0x07, 0x0a, 0x01, 0x06, 0x5f, 0x73, 0x74, 0x61, 0x72, 0x74, 0x00, 0x00, 0x0a, 0x04,
  0x01, 0x02, 0x00, 0x0b,
]);

function notFound(): Error {
  const error = new Error("not found");
  error.name = "NotFoundError";
  return error;
}

function createFakeRoot(files: Record<string, Uint8Array>): FileSystemDirectoryHandle {
  return {
    kind: "directory",
    name: "root",
    async getFileHandle(name: string) {
      const bytes = files[name];
      if (bytes == null) {
        throw notFound();
      }

      return {
        kind: "file",
        name,
        async getFile() {
          return {
            async arrayBuffer() {
              return bytes.slice().buffer;
            },
          };
        },
      };
    },
    async getDirectoryHandle() {
      throw notFound();
    },
    async *values() {
      /* no subdirectories in this fixture */
    },
  } as unknown as FileSystemDirectoryHandle;
}

const mirrorRoot = createFakeRoot({ "hello.wasm": emptyStartModule });

const result = await runWasiProgramInCore({
  mirrorRoot,
  modulePath: "hello.wasm",
  argv: [],
  env: { TEST_VAR: "1" },
  level: "read-only",
});

assert.equal(result.exitCode, 0);
assert.deepEqual(result.changedPaths, []);

await assert.rejects(
  runWasiProgramInCore({
    mirrorRoot,
    modulePath: "missing.wasm",
    level: "read-only",
  }),
  /Cannot find wasm module/,
);

console.log("wasiRunner.sanity: all assertions passed");
process.exit(0);
