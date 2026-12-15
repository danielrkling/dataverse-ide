/*
 * Sanity checks for the chat bridge clipboard protocol and combined prompt.
 *
 * Run: npx tsx tests/bridge.sanity.mts
 */
import { strict as assert } from "node:assert";

import {
  clearKnownFiles,
  forgetKnownFile,
  hasExternalChange,
  recordKnownFile,
} from "../src/extensions/chat-bridge/freshness.ts";

import { buildBridgeInstructions } from "../src/extensions/chat-bridge/bridge/instructions.ts";
import {
  containsContextRequest,
  containsReadRequest,
  looksLikePatchText,
  parseContextRequests,
  parseReadRequests,
} from "../src/extensions/chat-bridge/bridge/protocol.ts";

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

// LIST / SEARCH / GIT DIFF requests.
{
  const context = parseContextRequests(`=== READ ===
src/app.ts
=== END READ ===

=== LIST ===
src
recursive: true
=== END LIST ===

=== SEARCH ===
query: createRecord
include: src/**/*.ts
exclude: **/*.test.ts
regex: false
case: false
max: 50
=== END SEARCH ===

=== GIT DIFF ===
path: src/**
=== END GIT DIFF ===`);

  assert.equal(context.requests.length, 1);
  assert.equal(context.lists.length, 1);
  assert.equal(context.lists[0].path, "src");
  assert.equal(context.lists[0].recursive, true);
  assert.equal(context.searches.length, 1);
  assert.equal(context.searches[0].query, "createRecord");
  assert.deepEqual(context.searches[0].include, ["src/**/*.ts"]);
  assert.deepEqual(context.searches[0].exclude, ["**/*.test.ts"]);
  assert.equal(context.searches[0].maxResults, 50);
  assert.equal(context.gitDiffs.length, 1);
  assert.deepEqual(context.gitDiffs[0].paths, ["src/**"]);
}

// Smart-paste routing.
{
  assert.equal(containsReadRequest(`=== READ ===\nsrc/app.ts\n=== END READ ===`), true);
  assert.equal(containsReadRequest("only prose"), false);
  assert.equal(containsContextRequest(`=== LIST ===\nsrc\n=== END LIST ===`), true);
  assert.equal(containsContextRequest("only prose"), false);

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
  assert.ok(instructions.includes("\n@@\n-old line\n+new line"));
  assert.ok(instructions.includes("### Delete File: path/to/obsolete-file.ts"));
  assert.ok(instructions.includes("=== READ ==="));
  assert.ok(instructions.includes("=== END READ ==="));
  assert.ok(instructions.includes("node_modules/@scope/pkg/README.md"));
  assert.ok(instructions.includes("Do not combine a context request with a patch"));
  assert.ok(instructions.includes("=== LIST ==="));
  assert.ok(instructions.includes("=== SEARCH ==="));
  assert.ok(instructions.includes("=== GIT DIFF ==="));
}

// Freshness guard only reports changes after a baseline exists, and applying
// the new content updates the baseline (so multi-round chat edits are quiet).
{
  clearKnownFiles();
  assert.equal(hasExternalChange("src/a.ts", "one"), false);

  recordKnownFile("src/a.ts", "one");
  assert.equal(hasExternalChange("src/a.ts", "one"), false);
  assert.equal(hasExternalChange("src/a.ts", "two"), true);

  recordKnownFile("src/a.ts", "two");
  assert.equal(hasExternalChange("src/a.ts", "two"), false);

  forgetKnownFile("src/a.ts");
  assert.equal(hasExternalChange("src/a.ts", "three"), false);
}

console.log("bridge sanity checks passed.");
