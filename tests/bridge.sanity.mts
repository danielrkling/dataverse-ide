/*
 * Sanity checks for the chat bridge clipboard protocol and combined prompt.
 *
 * Run: npx tsx tests/bridge.sanity.mts
 */
import { strict as assert } from "node:assert";

import { buildBridgeInstructions } from "../src/extensions/bridge/instructions.ts";
import {
  containsReadRequest,
  looksLikePatchText,
  parseReadRequests,
} from "../src/extensions/bridge/protocol.ts";

const parsed = parseReadRequests(`Here is what I need:

=== READ ===
src/app.ts
src/lib/store.ts:10-40
node_modules/@scope/pkg/README.md
node_modules/**/*.d.ts
- \`src/components/Button.tsx\`
# a comment
=== END READ ===
`);

assert.deepEqual(parsed.warnings, []);
assert.equal(parsed.requests.length, 5);
assert.deepEqual(
  parsed.requests.map((request) => [request.path, request.startLine, request.endLine]),
  [
    ["src/app.ts", undefined, undefined],
    ["src/lib/store.ts", 10, 40],
    ["node_modules/@scope/pkg/README.md", undefined, undefined],
    ["node_modules/**/*.d.ts", undefined, undefined],
    ["src/components/Button.tsx", undefined, undefined],
  ],
);

// Multiple READ blocks are combined, and an unclosed block is reported.
{
  const result = parseReadRequests(`=== READ ===
src/a.ts
=== END READ ===

more prose

=== READ ===
src/b.ts:5-
`);

  assert.equal(result.requests.length, 2);
  assert.equal(result.requests[1].startLine, 5);
  assert.equal(result.requests[1].endLine, undefined);
  assert.ok(result.warnings.some((warning) => warning.includes("not closed")));
}

// An empty READ block is reported instead of silently doing nothing.
{
  const result = parseReadRequests("=== READ ===\n=== END READ ===");

  assert.equal(result.requests.length, 0);
  assert.ok(result.warnings.some((warning) => warning.includes("no workspace-relative paths")));
}

// Invalid paths are warnings, not requests.
{
  const result = parseReadRequests(`=== READ ===
../outside.ts
/absolute.ts
C:/windows.ts
===
=== END READ ===`);

  assert.equal(result.requests.length, 0);
  assert.equal(result.warnings.length, 3);
}

// Smart-paste routing.
{
  assert.equal(containsReadRequest(`=== READ ===\nsrc/app.ts\n=== END READ ===`), true);
  assert.equal(containsReadRequest("only prose"), false);

  const wrappedPatch = `\`\`\`\`markdown
### File: src/app.ts
\`\`\`ts
const a = 1;
\`\`\`\`
\`\`\`\``;

  assert.equal(looksLikePatchText(wrappedPatch), true);
  assert.equal(
    looksLikePatchText(`--- a/src/app.ts
+++ b/src/app.ts
@@ -1 +1 @@
-a
+b`),
    true,
  );
  assert.equal(
    looksLikePatchText(`### File: src/app.ts
<<<<<<< SEARCH
a
=======
b
>>>>>>> REPLACE`),
    true,
  );
  assert.equal(looksLikePatchText(`=== READ ===\nsrc/app.ts\n=== END READ ===`), false);
  assert.equal(looksLikePatchText("### Delete File: src/old.ts"), true);
  assert.equal(looksLikePatchText("just a normal answer"), false);
}

// One combined instruction block covers both patches and reads.
{
  const instructions = buildBridgeInstructions("wrapped");

  assert.ok(instructions.includes("````markdown"));
  assert.ok(instructions.includes("### File: path/to/file.ts"));
  assert.ok(instructions.includes("=== READ ==="));
  assert.ok(instructions.includes("=== END READ ==="));
  assert.ok(instructions.includes("node_modules/@scope/pkg/README.md"));
  assert.ok(instructions.includes("Do not combine a READ block with a patch"));
}

console.log("bridge sanity checks passed.");
