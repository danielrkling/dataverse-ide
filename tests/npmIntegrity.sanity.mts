/*
 * npm tarball integrity sanity checks.
 *
 * Run: npx tsx tests/npmIntegrity.sanity.mts
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";

import {
  isTarballIntegrityError,
  verifyTarballIntegrity,
} from "../src/extensions/npm/integrity.ts";

const payload = new TextEncoder().encode("hello wasm tarball");
const sha512 = createHash("sha512").update(payload).digest("base64");
const sha1Hex = createHash("sha1").update(payload).digest("hex");

await verifyTarballIntegrity(payload, { integrity: `sha512-${sha512}` });
await verifyTarballIntegrity(payload, { shasum: sha1Hex });
await verifyTarballIntegrity(payload, {
  integrity: `sha256-${createHash("sha256").update(payload).digest("base64")} sha512-${sha512}`,
});

await assert.rejects(
  verifyTarballIntegrity(payload, { integrity: `sha512-${"A".repeat(86)}==` }),
  (error) => isTarballIntegrityError(error),
);
await assert.rejects(verifyTarballIntegrity(payload, { shasum: "0".repeat(40) }), (error) =>
  isTarballIntegrityError(error),
);

console.log("npmIntegrity.sanity: all assertions passed");
