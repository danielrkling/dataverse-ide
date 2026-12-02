/*
 * Line editor / completion sanity harness.
 *
 * Run (from the repo root):
 *
 *   npx esbuild tests/terminalLineEditor.sanity.mts --bundle --platform=node \
 *     --format=esm --outfile=.tmp-line-editor.mjs
 *   node .tmp-line-editor.mjs
 *
 * The pty itself needs a VS Code host; this covers the pure editing and
 * completion primitives it delegates to.
 */

import assert from "node:assert/strict";

import {
  applyCompletion,
  findCompletionToken,
  LineBuffer,
  longestCommonPrefix,
} from "../src/extensions/terminal/lineEditor.ts";

const buffer = new LineBuffer();

buffer.insert("hello world");
assert.equal(buffer.text, "hello world");
assert.equal(buffer.cursor, 11);

buffer.moveLeft(5);
assert.equal(buffer.beforeCursor, "hello ");
assert.equal(buffer.afterCursor, "world");

buffer.insert("big ");
assert.equal(buffer.text, "hello big world");

buffer.backspace();
assert.equal(buffer.text, "hello bigworld");

buffer.moveHome();
assert.equal(buffer.deleteWordAfter(), true);
assert.equal(buffer.text, " bigworld");

buffer.text = "one two three";
buffer.moveEnd();
assert.equal(buffer.deleteWordBefore(), true);
assert.equal(buffer.text, "one two ");

buffer.text = "abc";
buffer.moveHome();
buffer.deleteForward();
assert.equal(buffer.text, "bc");

const token = findCompletionToken("npm run bu", 10);
assert.equal(token.token, "bu");
assert.equal(token.before, "npm run ");
assert.equal(token.command, false);

assert.equal(longestCommonPrefix(["build", "bundle", "burn"]), "bu");
assert.equal(longestCommonPrefix(["alpha", "beta"]), "");

const applied = applyCompletion("npm run bu", 10, {
  token,
  matches: [{ value: "build", suffix: " " }],
});

assert.deepEqual(applied, {
  line: "npm run build ",
  cursor: 14,
  candidates: ["build"],
});

const multi = applyCompletion("src/", 4, {
  token: { start: 0, token: "src/", before: "", command: true },
  matches: [
    { value: "src/app.ts", suffix: " " },
    { value: "src/asset.ts", suffix: " " },
  ],
});

assert.equal(multi?.line, "src/a");
assert.equal(multi?.cursor, 5);

const commandToken = findCompletionToken("  np", 4);
assert.equal(commandToken.command, true);
assert.equal(commandToken.token, "np");

console.log("terminal line editor sanity: ok");
