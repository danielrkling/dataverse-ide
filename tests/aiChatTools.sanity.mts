/*
 * Sanity checks for the token-efficient workspace tool helpers.
 *
 * Run: npx tsx tests/aiChatTools.sanity.mts
 */
import { strict as assert } from "node:assert";

import { applyStringEdit, WORKSPACE_TOOL_PROMPT } from "../src/extensions/ai-chat/tools.ts";

const source = "const answer = 41;\nconsole.log(answer);\n";

const exact = applyStringEdit(source, "41", "42", false);
assert.equal(exact.text, "const answer = 42;\nconsole.log(answer);\n");
assert.equal(exact.replacements, 1);
assert.equal(exact.fuzzy, false);

const all = applyStringEdit("a\na\n", "a", "b", true);
assert.equal(all.text, "b\nb\n");
assert.equal(all.replacements, 2);

// Fuzzy matching tolerates small whitespace differences.
const fuzzy = applyStringEdit(source, "const answer  = 41;", "const answer = 42;", false);
assert.equal(fuzzy.fuzzy, true);
assert.ok(fuzzy.text.includes("const answer = 42;"));

assert.throws(() => applyStringEdit(source, "missing", "replacement", false));
assert.throws(() => applyStringEdit("", "a", "b", true));
assert.throws(() => applyStringEdit(source, "41 ", "42", true));
assert.ok(WORKSPACE_TOOL_PROMPT.includes("edit_file"));
assert.ok(WORKSPACE_TOOL_PROMPT.includes("apply_patch"));
assert.ok(WORKSPACE_TOOL_PROMPT.includes("startLine"));

console.log("aiChatTools sanity checks passed.");
