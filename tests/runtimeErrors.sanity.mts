/*
 * Error classification sanity harness.
 *
 *   npx esbuild tests/runtimeErrors.sanity.mts --bundle --platform=node \
 *     --format=esm --outfile=.tmp-runtime-errors.mjs
 *   node .tmp-runtime-errors.mjs
 */

import assert from "node:assert/strict";

import { classifyRuntimeError } from "../src/extensions/node-runtime/errorInfo.ts";

assert.deepEqual(pick(classifyRuntimeError(new Error("Cannot find module 'lodash/fp'"))), {
  kind: "missing-module",
  packageName: "lodash",
});

assert.deepEqual(pick(classifyRuntimeError(new Error("Cannot find module '@scope/pkg/sub'"))), {
  kind: "missing-module",
  packageName: "@scope/pkg",
});

assert.deepEqual(pick(classifyRuntimeError(new Error("Cannot find module 'fs'"))), {
  kind: "missing-module",
  packageName: undefined,
});

assert.equal(
  classifyRuntimeError(new Error("EACCES: workspace access denied, open 'x'")).kind,
  "permission",
);

assert.equal(
  classifyRuntimeError(new Error("fetch failed: network access denied (fetch)")).kind,
  "network",
);

assert.equal(
  classifyRuntimeError(new Error("Native addon 'x.node' cannot be loaded in the browser.")).kind,
  "native",
);

assert.equal(
  classifyRuntimeError(new Error("child_process.spawn is not a function")).kind,
  "unsupported",
);

function pick(issue: ReturnType<typeof classifyRuntimeError>) {
  return { kind: issue.kind, packageName: issue.packageName };
}

console.log("runtime error classification sanity: ok");
