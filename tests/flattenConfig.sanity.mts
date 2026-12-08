/*
 * Flatten configuration sanity harness.
 *
 * Run:
 *   npx tsx tests/flattenConfig.sanity.mts
 */

import assert from "node:assert/strict";

import {
  applyFlattenProfile,
  resolveOutputTarget,
  type FlattenSettings,
} from "../src/extensions/chat-bridge/flatten/config.ts";

const base: FlattenSettings = {
  include: ["src"],
  name: "flatten",
  excludePatterns: ["**/*.map"],
  exclude: [],
  maxFileBytes: 400_000,
  outputSegments: [],
  includeHidden: true,
  header: true,
  lineNumbers: false,
  manifest: false,
  selectionName: "",
  selectionExtension: "md",
};

assert.deepEqual(resolveOutputTarget([], "context/src.txt", "flatten"), {
  directorySegments: ["context"],
  fileName: "src.txt",
  relativePath: "context/src.txt",
});

assert.deepEqual(resolveOutputTarget([".flatten"], "context/src.txt", "flatten"), {
  directorySegments: [".flatten", "context"],
  fileName: "src.txt",
  relativePath: ".flatten/context/src.txt",
});

assert.deepEqual(resolveOutputTarget([], "flatten", "flatten"), {
  directorySegments: [],
  fileName: "flatten.md",
  relativePath: "flatten.md",
});

assert.deepEqual(resolveOutputTarget([], "context/", "flatten"), {
  directorySegments: ["context"],
  fileName: "flatten.md",
  relativePath: "context/flatten.md",
});

assert.deepEqual(resolveOutputTarget([], "../evil.txt", "flatten"), {
  directorySegments: [],
  fileName: "evil.txt",
  relativePath: "evil.txt",
});

assert.deepEqual(resolveOutputTarget([], "/abs/path.txt", "flatten"), {
  directorySegments: ["abs"],
  fileName: "path.txt",
  relativePath: "abs/path.txt",
});

assert.deepEqual(resolveOutputTarget([], "..", "flatten"), {
  directorySegments: [],
  fileName: "flatten.md",
  relativePath: "flatten.md",
});

const inherited = applyFlattenProfile(base, "context", {
  name: "context/src.txt",
  header: false,
});

assert.equal(inherited.configuration.key, "context");
assert.equal(inherited.configuration.settings.name, "context/src.txt");
assert.deepEqual(inherited.configuration.settings.include, ["src"]);
assert.deepEqual(inherited.configuration.settings.excludePatterns, ["**/*.map"]);
assert.equal(inherited.configuration.settings.header, false);
assert.deepEqual(inherited.problems, []);

const replaced = applyFlattenProfile(base, "docs", {
  include: ["docs", "README.md"],
  exclude: ["**/*.tmp"],
  outputDirectory: "out",
  lineNumbers: true,
});

assert.deepEqual(replaced.configuration.settings.include, ["docs", "README.md"]);
assert.deepEqual(replaced.configuration.settings.excludePatterns, ["**/*.tmp"]);
assert.deepEqual(replaced.configuration.settings.outputSegments, ["out"]);
assert.equal(replaced.configuration.settings.lineNumbers, true);
assert.equal(replaced.configuration.settings.name, "docs");

const unnamed = applyFlattenProfile(base, "review", {});
assert.equal(unnamed.configuration.settings.name, "review");
assert.deepEqual(unnamed.configuration.settings.include, ["src"]);

const invalid = applyFlattenProfile(base, "bad", {
  include: "src",
  header: "yes",
  maxFileBytes: -1,
});

assert.deepEqual(invalid.configuration.settings.include, ["src"]);
assert.equal(invalid.configuration.settings.header, true);
assert.equal(invalid.configuration.settings.maxFileBytes, 400_000);
assert.equal(invalid.problems.length, 3);

console.log("flatten config sanity: ok");
