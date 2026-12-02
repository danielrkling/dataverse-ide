/*
 * Sanity checks for the chat patch parser and text editor.
 *
 * Run: npx tsx tests/patch.sanity.mts
 */
import { strict as assert } from "node:assert";

import { applyEditsToText, stripLineNumberPrefixes } from "../src/extensions/patch/apply.ts";
import { parsePatchDocument } from "../src/extensions/patch/parse.ts";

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

console.log("patch sanity checks passed.");
