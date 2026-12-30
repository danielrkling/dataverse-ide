import assert from "node:assert/strict";

import { toJsonSchema } from "@valibot/to-json-schema";
import * as v from "valibot";

import {
  ESBUILD_CONFIG_SCHEMA,
  ESBUILD_DEFAULT_CONFIG,
  isEsbuildScriptConfigPath,
  parseEsbuildConfigObject,
} from "../src/extensions/esbuild/config.js";

const defaults = v.parse(ESBUILD_CONFIG_SCHEMA, {});

assert.deepEqual(defaults, ESBUILD_DEFAULT_CONFIG);
assert.deepEqual(defaults.entryPoints, ["src/app.ts"]);

const fromRecord = v.parse(ESBUILD_CONFIG_SCHEMA, {
  entryPoints: {
    app: "src/app.ts",
    "workers/sync": "./src/workers/sync.ts",
    " spaced ": " src/spaced.ts ",
  },
});

assert.deepEqual(fromRecord.entryPoints, [
  { in: "src/app.ts", out: "app" },
  { in: "src/workers/sync.ts", out: "workers/sync" },
  { in: "src/spaced.ts", out: "spaced" },
]);

const fromMixedArray = v.parse(ESBUILD_CONFIG_SCHEMA, {
  entryPoints: ["src/main.ts", { in: "src/admin.ts", out: "pages/admin" }],
});

assert.deepEqual(fromMixedArray.entryPoints, [
  "src/main.ts",
  { in: "src/admin.ts", out: "pages/admin" },
]);

const fromRecordWithInKey = v.parse(ESBUILD_CONFIG_SCHEMA, {
  entryPoints: { in: "src/in.ts", app: "src/app.ts" },
});

assert.deepEqual(fromRecordWithInKey.entryPoints, [
  { in: "src/in.ts", out: "in" },
  { in: "src/app.ts", out: "app" },
]);

const invalidRecord = v.parse(ESBUILD_CONFIG_SCHEMA, {
  entryPoints: { app: "" },
});

assert.deepEqual(invalidRecord.entryPoints, ["src/app.ts"]);

const withPlugins = v.parse(ESBUILD_CONFIG_SCHEMA, {
  plugins: [
    "some-esbuild-plugin",
    { from: "./build/plugin.ts", options: { feature: true } },
    "  ",
    { from: "" },
    42,
  ],
});

assert.deepEqual(withPlugins.plugins, [
  "some-esbuild-plugin",
  { from: "./build/plugin.ts", options: { feature: true } },
]);

assert.equal(withPlugins.entryPoints[0], "src/app.ts");
assert.deepEqual(ESBUILD_DEFAULT_CONFIG.plugins, []);

assert.equal(isEsbuildScriptConfigPath("esbuild.config.ts"), true);
assert.equal(isEsbuildScriptConfigPath("config/build.mjs"), true);
assert.equal(isEsbuildScriptConfigPath("esbuild.config.json"), false);

const parsedObject = parseEsbuildConfigObject(
  { entryPoints: ["src/main.ts"], outdir: "build", plugins: [{ from: "./p.js" }] },
  "esbuild.config.ts",
);

assert.deepEqual(parsedObject.entryPoints, ["src/main.ts"]);
assert.equal(parsedObject.outdir, "build");
assert.deepEqual(parsedObject.plugins, [{ from: "./p.js" }]);
assert.throws(
  () => parseEsbuildConfigObject(null, "esbuild.config.ts"),
  /not a valid esbuild config/,
);

const jsonSchema = toJsonSchema(ESBUILD_CONFIG_SCHEMA, { errorMode: "ignore" });

assert.ok(jsonSchema.properties != null, "config produces a JSON schema");
assert.ok(
  JSON.stringify(jsonSchema.properties.entryPoints).includes('"additionalProperties"'),
  "entryPoints schema documents the { out: in } map",
);

console.log("esbuildConfig.sanity: all assertions passed");
