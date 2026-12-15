/*
 * Sanity checks for the chat patch parser and text editor.
 *
 * Run: npx tsx tests/patch.sanity.mts
 */
import { strict as assert } from "node:assert";

import {
  applyEditsToText,
  stripLineNumberPrefixes,
} from "../src/extensions/chat-bridge/patch/apply.ts";
import {
  analyzeFullFileReplacement,
  countFileLines,
} from "../src/extensions/chat-bridge/patch/guard.ts";
import { parsePatchDocument } from "../src/extensions/chat-bridge/patch/parse.ts";
import {
  buildPatchPrompt,
  DEFAULT_REPLY_FORMAT,
  normalizeReplyFormat,
  PATCH_REPLY_FORMATS,
} from "../src/extensions/chat-bridge/patch/prompt.ts";

const options = {
  fuzzy: true,
  allowAmbiguous: false,
  stripLineNumbers: true,
};

function firstEdit(text: string) {
  const parsed = parsePatchDocument(text);

  assert.equal(parsed.edits.length, 1, "expected exactly one edit");

  return { parsed, edit: parsed.edits[0] };
}

// SEARCH/REPLACE under an explicit file marker.
{
  const { parsed, edit } = firstEdit(`### File: src/app.ts
<<<<<<< SEARCH
const answer = 41;
=======
const answer = 42;
>>>>>>> REPLACE`);

  assert.equal(parsed.warnings.length, 0);
  assert.equal(edit.kind, "searchReplace");

  if (edit.kind !== "searchReplace") {
    throw new Error("expected a search/replace edit");
  }

  assert.equal(edit.path, "src/app.ts");
  assert.equal(edit.search, "const answer = 41;");

  const applied = applyEditsToText("const answer = 41;\nconsole.log(answer);\n", [edit], options);

  assert.equal(applied.ok, true);

  if (applied.ok) {
    assert.equal(applied.text, "const answer = 42;\nconsole.log(answer);\n");
    assert.equal(applied.fuzzy, false);
  }
}

// Aider-style bare path on the line above the marker (no heading) works.
{
  const { edit } = firstEdit(`src/app.ts
<<<<<<< SEARCH
alpha
=======
beta
>>>>>>> REPLACE`);

  assert.equal(edit.kind, "searchReplace");

  if (edit.kind === "searchReplace") {
    assert.equal(edit.path, "src/app.ts");
  }
}

// Multiple blocks under one heading are applied in order to the same file.
{
  const parsed = parsePatchDocument(`## src/app.ts
<<<<<<< SEARCH
alpha
=======
ALPHA
>>>>>>> REPLACE
<<<<<<< SEARCH
beta
=======
BETA
>>>>>>> REPLACE`);

  assert.equal(parsed.edits.length, 2);

  const applied = applyEditsToText("alpha\nbeta\n", parsed.edits, options);

  assert.equal(applied.ok, true);

  if (applied.ok) {
    assert.equal(applied.text, "ALPHA\nBETA\n");
    assert.equal(applied.replacements, 2);
  }
}

// A fenced unified diff is recognized and applied.
{
  const { edit } = firstEdit(`### File: src/app.ts
\`\`\`diff
--- a/src/app.ts
+++ b/src/app.ts
@@ -1,2 +1,2 @@
-const answer = 41;
+const answer = 42;
 console.log(answer);
\`\`\``);

  assert.equal(edit.kind, "unifiedDiff");

  const applied = applyEditsToText("const answer = 41;\nconsole.log(answer);\n", [edit], options);

  assert.equal(applied.ok, true);

  if (applied.ok) {
    assert.ok(applied.text.includes("const answer = 42;"));
  }
}

// Chat clients often strip the leading space from blank context lines. The
// normalizer restores it so the diff still applies.
{
  const { edit } = firstEdit(`\`\`\`diff
--- a/src/app.ts
+++ b/src/app.ts
@@ -1,3 +1,3 @@
 a

-b
+B
\`\`\``);

  assert.equal(edit.kind, "unifiedDiff");

  const applied = applyEditsToText("a\n\nb\n", [edit], options);

  assert.equal(applied.ok, true);

  if (applied.ok) {
    assert.equal(applied.text, "a\n\nB\n");
  }
}

// The same blank-context handling works for a raw diff that is not fenced.
{
  const { edit } = firstEdit(`--- a/src/app.ts
+++ b/src/app.ts
@@ -1,3 +1,3 @@
 a

-b
+B`);

  assert.equal(edit.kind, "unifiedDiff");

  const applied = applyEditsToText("a\n\nb\n", [edit], options);

  assert.equal(applied.ok, true);

  if (applied.ok) {
    assert.equal(applied.text, "a\n\nB\n");
  }
}

// A hunk whose @@ counts disagree with its body is adjusted instead of
// rejected, so slightly inconsistent chat diffs still apply.
{
  const parsed = parsePatchDocument(`\`\`\`diff
--- a/src/app.ts
+++ b/src/app.ts
@@ -1,5 +1,5 @@
 a
-b
+B
\`\`\``);

  assert.equal(parsed.edits.length, 1);
  assert.ok(parsed.warnings.some((warning) => warning.message.includes("Adjusted the hunk")));

  const applied = applyEditsToText("a\nb\nc\n", parsed.edits, options);

  assert.equal(applied.ok, true);

  if (applied.ok) {
    assert.equal(applied.text, "a\nB\nc\n");
  }
}

// An over-counted hunk followed by another file does not swallow the next
// file's ---/+++ header as diff content.
{
  const parsed = parsePatchDocument(`\`\`\`diff
--- a/src/one.ts
+++ b/src/one.ts
@@ -1,4 +1,4 @@
 a
-b
+B
--- a/src/two.ts
+++ b/src/two.ts
@@ -1,2 +1,2 @@
 x
-y
+Y
\`\`\``);

  assert.equal(parsed.edits.length, 2);
  assert.deepEqual(
    parsed.edits.map((edit) => edit.path),
    ["src/one.ts", "src/two.ts"],
  );
  assert.ok(parsed.warnings.some((warning) => warning.message.includes("Adjusted the hunk")));
}

// Wrong @@ start line numbers are tolerated: the hunk is located by its
// content rather than trusting the header.
{
  const { edit } = firstEdit(`\`\`\`diff
--- a/src/app.ts
+++ b/src/app.ts
@@ -90,3 +90,3 @@
 alpha
-beta
+BETA
 gamma
\`\`\``);

  const applied = applyEditsToText("alpha\nbeta\ngamma\n", [edit], options);

  assert.equal(applied.ok, true);

  if (applied.ok) {
    assert.equal(applied.text, "alpha\nBETA\ngamma\n");
    assert.ok(applied.warnings.some((warning) => warning.includes("line numbers")));
  }
}

// Multiple hunks with out-of-order / inconsistent line numbers are matched by
// content and applied in file order, not wherever the later @@ claim they go.
{
  const source = Array.from({ length: 20 }, (_, index) => `line ${index + 1}`).join("\n") + "\n";
  const { edit } = firstEdit(`\`\`\`diff
--- a/src/app.ts
+++ b/src/app.ts
@@ -17,3 +17,3 @@
 line 16
-line 17
+LINE 17
 line 18
@@ -2,3 +2,3 @@
 line 1
-line 2
+LINE 2
 line 3
\`\`\``);

  const applied = applyEditsToText(source, [edit], options);

  assert.equal(applied.ok, true);

  if (applied.ok) {
    const lines = applied.text.split("\n");

    assert.equal(lines[1], "LINE 2");
    assert.equal(lines[16], "LINE 17");
    assert.equal(lines.length, 21);
  }
}

// Bare @@ hunk headers (without numeric ranges) are accepted under a file
// heading.
{
  const { edit } = firstEdit(`### File: src/app.ts
\`\`\`diff
--- a/src/app.ts
+++ b/src/app.ts
@@
-a
+A
\`\`\``);

  assert.equal(edit.kind, "unifiedDiff");

  const applied = applyEditsToText("a\nb\n", [edit], options);

  assert.equal(applied.ok, true);

  if (applied.ok) {
    assert.equal(applied.text, "A\nb\n");
  }
}

// Multiple files can share one diff block without `diff --git` headers.
{
  const parsed = parsePatchDocument(`\`\`\`diff
--- a/src/one.ts
+++ b/src/one.ts
@@ -1,2 +1,2 @@
 a
-b
+B
--- a/src/two.ts
+++ b/src/two.ts
@@ -1,2 +1,2 @@
 x
-y
+Y
\`\`\``);

  assert.equal(parsed.edits.length, 2);
  assert.deepEqual(
    parsed.edits.map((edit) => edit.path),
    ["src/one.ts", "src/two.ts"],
  );
}

// A bare hunk uses the preceding file heading, and diff paths accept a/ + b/.
{
  const parsed = parsePatchDocument(`### src/app.ts
\`\`\`diff
--- a/src/app.ts
+++ b/src/app.ts
@@ -1 +1 @@
-old
+new
\`\`\``);

  assert.equal(parsed.edits.length, 1);

  const edit = parsed.edits[0];

  assert.equal(edit.kind, "unifiedDiff");

  if (edit.kind !== "unifiedDiff") {
    throw new Error("expected a diff edit");
  }

  assert.equal(edit.path, "src/app.ts");
}

// A new-file diff applies against empty source (the extension uses the same
// path to decide that creating the file is allowed).
{
  const { edit } = firstEdit(`\`\`\`diff
diff --git a/src/new.ts b/src/new.ts
new file mode 100644
--- /dev/null
+++ b/src/new.ts
@@ -0,0 +1,2 @@
+export const created = true;
+export const also = true;
\`\`\``);

  assert.equal(edit.kind, "unifiedDiff");

  if (edit.kind !== "unifiedDiff") {
    throw new Error("expected a diff edit");
  }

  assert.equal(edit.path, "src/new.ts");
  assert.equal(edit.patch.oldFileName, "/dev/null");

  const applied = applyEditsToText("", [edit], options);

  assert.equal(applied.ok, true);

  if (applied.ok) {
    assert.equal(applied.text, "export const created = true;\nexport const also = true;\n");
  }
}

// Some chats collapse `>>>>>>> REPLACE` to a bare REPLACE line. Accept it when
// a ======= separator makes the block unambiguous.
{
  const { edit } = firstEdit(`### File: src/app.ts
<<<<<<< SEARCH
old
=======
new
REPLACE`);

  assert.equal(edit.kind, "searchReplace");

  if (edit.kind === "searchReplace") {
    assert.equal(edit.path, "src/app.ts");
    assert.equal(edit.search, "old");
    assert.equal(edit.replace, "new");
  }
}

// Blank lines around the old/new sections are chat formatting, not code.
{
  const { edit } = firstEdit(`### File: src/app.ts
<<<<<<< SEARCH


old
=======


new


REPLACE`);

  assert.equal(edit.kind, "searchReplace");

  if (edit.kind === "searchReplace") {
    assert.equal(edit.search, "old");
    assert.equal(edit.replace, "new");
  }
}

// A literal REPLACE line inside the replacement does not close the block when
// the standard closing marker is present later.
{
  const { edit } = firstEdit(`### File: src/app.ts
<<<<<<< SEARCH
old
=======
REPLACE
still replacement
>>>>>>> REPLACE`);

  assert.equal(edit.kind, "searchReplace");

  if (edit.kind === "searchReplace") {
    assert.equal(edit.replace, "REPLACE\nstill replacement");
  }
}

// A block that starts a new SEARCH before ending is reported as malformed
// instead of silently consuming the next block.
{
  const parsed = parsePatchDocument(`File: src/app.ts
<<<<<<< SEARCH
const before = 1;
REPLACE
<<<<<<< SEARCH
const after = 2;
REPLACE`);

  assert.equal(parsed.edits.length, 0);
  assert.ok(parsed.warnings.some((warning) => warning.message.includes("started before")));
}

// Path headings followed by a plain fence are full-file replacements.
{
  const { parsed, edit } = firstEdit(`## src/new-file.ts

\`\`\`ts
export const created = true;
\`\`\``);

  assert.equal(parsed.warnings.length, 0);
  assert.equal(edit.kind, "writeFile");

  if (edit.kind !== "writeFile") {
    throw new Error("expected a write edit");
  }

  assert.equal(edit.path, "src/new-file.ts");
  assert.equal(edit.content, "export const created = true;\n");
}

// Line numbers are stripped from full-file blocks too.
{
  const { edit } = firstEdit(`## src/app.ts

\`\`\`ts
1 | const a = 1;
2 | const b = 2;
\`\`\``);

  const applied = applyEditsToText("", [edit], options);

  assert.equal(applied.ok, true);

  if (applied.ok) {
    assert.equal(applied.text, "const a = 1;\nconst b = 2;\n");
    assert.ok(applied.warnings.some((warning) => warning.includes("line-number prefixes")));
  }
}

// Four-backtick full-file fences are valid and keep inner triple-backtick
// content (for example, a Markdown file) intact.
{
  const { edit } = firstEdit(`### File: README.md
\`\`\`\`md
# Example

\`\`\`ts
const a = 1;
\`\`\`
\`\`\`\``);

  assert.equal(edit.kind, "writeFile");

  if (edit.kind === "writeFile") {
    assert.equal(edit.path, "README.md");
    assert.ok(edit.content.includes("```ts"));
    assert.ok(edit.content.endsWith("\n"));
  }
}

// An outer four-backtick wrapper around a whole response is unwrapped and
// each inner file block is applied.
{
  const parsed = parsePatchDocument(`\`\`\`\`markdown
### File: src/a.ts
\`\`\`ts
const a = 1;
\`\`\`

### File: src/b.ts
\`\`\`ts
const b = 2;
\`\`\`
\`\`\`\``);

  assert.equal(parsed.edits.length, 2);
  assert.deepEqual(
    parsed.edits.map((edit) => edit.path),
    ["src/a.ts", "src/b.ts"],
  );
}

// A diff whose header path disagrees with its file heading is skipped instead
// of editing the path from the header.
{
  const parsed = parsePatchDocument(`### File: src/expected.ts
\`\`\`diff
--- a/src/other.ts
+++ b/src/other.ts
@@ -1,2 +1,2 @@
 a
-b
+B
\`\`\``);

  assert.equal(parsed.edits.length, 0);
  assert.ok(parsed.warnings.some((warning) => warning.message.includes("Diff path mismatch")));
}

// One wrapped reply can mix full files and per-file diffs.
{
  const parsed = parsePatchDocument(`\`\`\`\`markdown
### File: src/full.ts
\`\`\`ts
const a = 1;
\`\`\`

### File: src/large.ts
\`\`\`diff
--- a/src/large.ts
+++ b/src/large.ts
@@ -1,2 +1,2 @@
 a
-b
+B
\`\`\`
\`\`\`\``);

  assert.equal(parsed.edits.length, 2);
  assert.equal(parsed.edits[0].kind, "writeFile");
  assert.equal(parsed.edits[1].kind, "unifiedDiff");
  assert.deepEqual(
    parsed.edits.map((edit) => edit.path),
    ["src/full.ts", "src/large.ts"],
  );
}

// The exact full-file shape requested by PATCH_PROMPT.
{
  const { edit } = firstEdit(`### File: src/created.ts
\`\`\`\`ts
export const created = true;
\`\`\`\``);

  assert.equal(edit.kind, "writeFile");

  if (edit.kind === "writeFile") {
    assert.equal(edit.path, "src/created.ts");
    assert.equal(edit.content, "export const created = true;\n");
  }
}

// A bare path line directly above a fence, and a wrapped path line, both work
// as file labels.
{
  const bare = parsePatchDocument(`src/app.ts

\`\`\`ts
const a = 1;
\`\`\``);

  assert.equal(bare.edits.length, 1);
  assert.equal(bare.edits[0].kind, "writeFile");

  if (bare.edits[0].kind === "writeFile") {
    assert.equal(bare.edits[0].path, "src/app.ts");
  }

  const wrapped = firstEdit(`**src/other.ts**

\`\`\`ts
const b = 2;
\`\`\``);

  assert.equal(wrapped.edit.kind, "writeFile");

  if (wrapped.edit.kind === "writeFile") {
    assert.equal(wrapped.edit.path, "src/other.ts");
  }
}

// Fence-free full-file blocks, for chat apps that strip Markdown code fences.
{
  const { edit } = firstEdit(`=== FILE: src/app.ts ===
const a = 1;
const b = 2;
=== END FILE ===`);

  assert.equal(edit.kind, "writeFile");

  if (edit.kind === "writeFile") {
    assert.equal(edit.path, "src/app.ts");
    assert.equal(edit.content, "const a = 1;\nconst b = 2;\n");
  }
}

// Code fences inside a fence-free block are file content, not delimiters.
{
  const { edit } = firstEdit(`=== FILE: README.md ===
# Example

\`\`\`ts
const a = 1;
\`\`\`
=== END FILE ===`);

  assert.equal(edit.kind, "writeFile");

  if (edit.kind === "writeFile") {
    assert.ok(edit.content.includes("```ts"));
    assert.ok(edit.content.endsWith("\n"));
  }
}

// A `=== FILE: ... ===` line without an END marker is still just a path marker
// for a following SEARCH/REPLACE or diff block.
{
  const { edit } = firstEdit(`=== FILE: src/app.ts ===
<<<<<<< SEARCH
a
=======
b
>>>>>>> REPLACE`);

  assert.equal(edit.kind, "searchReplace");

  if (edit.kind === "searchReplace") {
    assert.equal(edit.path, "src/app.ts");
  }
}

// An unclosed fence is reported instead of silently disappearing. This is the
// common "truncated reply" failure for the last block.
{
  const parsed = parsePatchDocument(`### File: src/app.ts
\`\`\`ts
const a = 1;`);

  assert.equal(parsed.edits.length, 0);
  assert.ok(parsed.warnings.some((warning) => warning.message.includes("unclosed")));
}

// A complete first file still applies while an unclosed second block is
// reported, matching the common mixed full-file + truncated-diff case.
{
  const parsed = parsePatchDocument(`### File: src/a.ts
\`\`\`ts
const a = 1;
\`\`\`

### File: src/b.ts
\`\`\`diff
--- a/src/b.ts
+++ b/src/b.ts
@@ -1 +1 @@
-a
+b`);

  assert.equal(parsed.edits.length, 1);
  assert.equal(parsed.edits[0].kind, "writeFile");
  assert.ok(parsed.warnings.some((warning) => warning.message.includes("unclosed")));
}

// Delete-file syntaxes: marker, delete fence, and wrapped marker.
{
  const marker = firstEdit("### Delete File: src/old.ts").edit;

  assert.equal(marker.kind, "deleteFile");

  if (marker.kind === "deleteFile") {
    assert.equal(marker.path, "src/old.ts");
  }

  const fence = firstEdit(`### File: src/old.ts
\`\`\`delete
\`\`\``).edit;

  assert.equal(fence.kind, "deleteFile");

  const wrapped = parsePatchDocument(`\`\`\`\`markdown
### Delete File: src/old.ts
\`\`\`\``);

  assert.equal(wrapped.edits.length, 1);
  assert.equal(wrapped.edits[0].kind, "deleteFile");
}

// A generic fenced code block with no path is ignored.
{
  const parsed = parsePatchDocument(`Here is an example:

\`\`\`ts
const example = true;
\`\`\``);

  assert.equal(parsed.edits.length, 0);
  assert.equal(parsed.warnings.length, 0);
}

// Claude-style XML blocks.
{
  const { edit } = firstEdit(`<file_path>src/app.ts</file_path>
<old_string>const answer = 41;</old_string>
<new_string>const answer = 42;</new_string>`);

  assert.equal(edit.kind, "searchReplace");

  if (edit.kind !== "searchReplace") {
    throw new Error("expected a search/replace edit");
  }

  assert.equal(edit.path, "src/app.ts");
  assert.equal(edit.search, "const answer = 41;");
  assert.equal(edit.replace, "const answer = 42;");
}

// Codex updates become search/replace edits.
{
  const { edit } = firstEdit(`*** Begin Patch
*** Update File: src/app.ts
@@
 const answer = 41;
-console.log(answer);
+console.log("answer", answer);
*** End Patch`);

  assert.equal(edit.kind, "searchReplace");

  if (edit.kind !== "searchReplace") {
    throw new Error("expected a search/replace edit");
  }

  assert.equal(edit.path, "src/app.ts");
  assert.equal(edit.search, "const answer = 41;\nconsole.log(answer);");
  assert.equal(edit.replace, 'const answer = 41;\nconsole.log("answer", answer);');
}

// Codex add-file blocks create a whole file.
{
  const { edit } = firstEdit(`*** Begin Patch
*** Add File: src/created.ts
+export const created = true;
*** End Patch`);

  assert.equal(edit.kind, "writeFile");

  if (edit.kind !== "writeFile") {
    throw new Error("expected a write edit");
  }

  assert.equal(edit.path, "src/created.ts");
  assert.equal(edit.content, "export const created = true;\n");
}

// Ambiguous exact matches fail by default.
{
  const { edit } = firstEdit(`### File: src/app.ts
<<<<<<< SEARCH
return value;
=======
return result;
>>>>>>> REPLACE`);

  const applied = applyEditsToText(
    "function a() {\n  return value;\n}\nfunction b() {\n  return value;\n}\n",
    [edit],
    options,
  );

  assert.equal(applied.ok, false);

  if (!applied.ok) {
    assert.match(applied.error, /matches 2 places/);
    assert.match(applied.error, /lines 2, 5/);
  }
}

// allowAmbiguous applies the first match and reports the choice.
{
  const { edit } = firstEdit(`### File: src/app.ts
<<<<<<< SEARCH
return value;
=======
return result;
>>>>>>> REPLACE`);

  const applied = applyEditsToText(
    "function a() {\n  return value;\n}\nfunction b() {\n  return value;\n}\n",
    [edit],
    { ...options, allowAmbiguous: true },
  );

  assert.equal(applied.ok, true);

  if (applied.ok) {
    assert.ok(applied.text.startsWith("function a() {\n  return result;"));
    assert.ok(applied.warnings.some((warning) => warning.includes("matched 2 places")));
  }
}

// Fuzzy matching tolerates indentation and repeated-space differences.
{
  const { edit } = firstEdit(`### File: src/app.ts
<<<<<<< SEARCH
if (ready) {
  return value;
}
=======
if (ready) {
  return result;
}
>>>>>>> REPLACE`);

  const applied = applyEditsToText(
    "function run() {\n    if (ready) {\n        return value;\n    }\n}\n",
    [edit],
    options,
  );

  assert.equal(applied.ok, true);

  if (applied.ok) {
    assert.equal(applied.fuzzy, true);
    assert.ok(applied.text.includes("return result;"));
  }
}

// SEARCH ALL replaces every exact match.
{
  const { edit } = firstEdit(`### File: src/app.ts
<<<<<<< SEARCH ALL
old
=======
new
>>>>>>> REPLACE`);

  const applied = applyEditsToText("old\nkeep\nold\n", [edit], options);

  assert.equal(applied.ok, true);

  if (applied.ok) {
    assert.equal(applied.text, "new\nkeep\nnew\n");
    assert.equal(applied.replacements, 2);
  }
}

// flatten line-number prefixes are stripped from the search text.
{
  assert.deepEqual(stripLineNumberPrefixes("1 | const a = 1;\n2 | const b = 2;"), {
    text: "const a = 1;\nconst b = 2;",
    stripped: true,
  });

  const { edit } = firstEdit(`### File: src/app.ts
<<<<<<< SEARCH
1 | const answer = 41;
=======
const answer = 42;
>>>>>>> REPLACE`);

  const applied = applyEditsToText("const answer = 41;\n", [edit], options);

  assert.equal(applied.ok, true);
}

// CRLF files stay CRLF after a patch.
{
  const { edit } = firstEdit(`### File: src/app.ts
<<<<<<< SEARCH
a
=======
b
>>>>>>> REPLACE`);

  const applied = applyEditsToText("a\r\nc\r\n", [edit], options);

  assert.equal(applied.ok, true);

  if (applied.ok) {
    assert.equal(applied.text, "b\r\nc\r\n");
  }
}

// Unsupported prose still yields no edits, not a crash.
{
  const parsed = parsePatchDocument("I would change line 4 to return 42.");

  assert.equal(parsed.edits.length, 0);
}

// Full-file guard: placeholders and drastic shrink trigger, ordinary
// refactors do not.
{
  assert.equal(countFileLines("a\nb\n"), 2);
  assert.equal(countFileLines(""), 0);

  const clean = analyzeFullFileReplacement(undefined, "a\nb\n");

  assert.equal(clean.reasons.length, 0);

  const placeholder = analyzeFullFileReplacement(
    "const a = 1;\nconst b = 2;\n",
    "// ...\nconst a = 1;\n",
  );

  assert.ok(placeholder.reasons.some((reason) => reason.includes("placeholder")));

  const echoedPrompt = analyzeFullFileReplacement(
    "const a = 1;\n",
    "<the complete new contents of the file>\n",
  );

  assert.ok(echoedPrompt.reasons.some((reason) => reason.includes("placeholder")));

  const oldFile = Array.from({ length: 100 }, (_, index) => `line ${index}`).join("\n");
  const truncated = analyzeFullFileReplacement(oldFile, "line 0\nline 1\n");

  assert.ok(truncated.reasons.some((reason) => reason.includes("replaces 100 lines")));

  const refactor = analyzeFullFileReplacement(
    oldFile,
    Array.from({ length: 40 }, (_, index) => `new ${index}`).join("\n"),
  );

  assert.equal(refactor.reasons.length, 0);
}

// Reply-format presets generate the right instructions and reject unknown
// settings values.
{
  assert.ok(buildPatchPrompt("full").includes("complete replacement"));
  assert.ok(buildPatchPrompt("wrapped").includes("````markdown"));
  assert.ok(buildPatchPrompt("wrapped").includes("```diff"));
  assert.ok(buildPatchPrompt("wrapped").includes("\n@@\n-old line\n+new line"));
  assert.ok(buildPatchPrompt("wrapped").includes("### Delete File: path/to/obsolete-file.ts"));
  assert.ok(buildPatchPrompt("diff").includes("bare @@ hunk"));
  assert.ok(buildPatchPrompt("wrapped").includes("three-backtick fences"));
  assert.ok(buildPatchPrompt("wrapped").includes("more than a few changes"));
  assert.ok(buildPatchPrompt("nofence").includes("=== FILE:"));
  assert.ok(buildPatchPrompt("nofence").includes("=== END FILE ==="));
  assert.ok(buildPatchPrompt("diff").includes("unified diff"));
  assert.ok(buildPatchPrompt("search").includes("<<<<<<< SEARCH"));
  assert.equal(normalizeReplyFormat("compact"), "wrapped");
  assert.equal(DEFAULT_REPLY_FORMAT, "wrapped");
  assert.equal(normalizeReplyFormat("nope"), "wrapped");
  assert.equal(normalizeReplyFormat("diff"), "diff");
  assert.equal(normalizeReplyFormat("wrapped"), "wrapped");
  assert.deepEqual(
    PATCH_REPLY_FORMATS.filter((format) => format.group === "recommended").map(
      (format) => format.id,
    ),
    ["wrapped", "full"],
  );
  assert.deepEqual(
    PATCH_REPLY_FORMATS.filter((format) => format.group === "advanced").map((format) => format.id),
    ["nofence", "diff", "search"],
  );
}

console.log("patch sanity checks passed.");
