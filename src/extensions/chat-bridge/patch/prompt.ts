/*
 * Instruction blocks copied into an external chat. Kept short: the chat already
 * has the flattened context; this only tells it how to hand changes back in a
 * form the patch extension can apply deterministically.
 *
 * Full-file replacements are the default because they avoid paying for the old
 * code that a diff repeats as removed lines and context. The default preset
 * wraps all file blocks in one outer fence: copying that block gives raw inner
 * Markdown across chat clients, and copying the whole response is unwrapped by
 * the parser. Unified diff and SEARCH/REPLACE remain available as opt-in
 * presets.
 */

export type PatchReplyFormat = "full" | "wrapped" | "nofence" | "diff" | "search";

export type PatchReplyFormatInfo = {
  id: PatchReplyFormat;
  label: string;
  description: string;
  group: "recommended" | "advanced";
};

export const PATCH_REPLY_FORMATS: PatchReplyFormatInfo[] = [
  {
    id: "wrapped",
    label: "Wrapped files (full or diff, default)",
    description: "One outer four-backtick block; each file is a complete file or a per-file diff.",
    group: "recommended",
  },
  {
    id: "full",
    label: "Full files (per-file fences)",
    description: "One complete replacement file per changed file; diff only for huge files.",
    group: "recommended",
  },
  {
    id: "nofence",
    label: "Full files, no code fences",
    description:
      "Explicit === FILE === / === END FILE === markers for apps that strip code fences.",
    group: "advanced",
  },
  {
    id: "diff",
    label: "Unified diff",
    description: "One diff per file; best when the chat produces diffs reliably.",
    group: "advanced",
  },
  {
    id: "search",
    label: "SEARCH / REPLACE",
    description: "Targeted old/new blocks; best for tiny, whitespace-sensitive edits.",
    group: "advanced",
  },
];

export const DEFAULT_REPLY_FORMAT: PatchReplyFormat = "wrapped";

export function normalizeReplyFormat(value: unknown): PatchReplyFormat {
  return value === "diff" ||
    value === "search" ||
    value === "full" ||
    value === "wrapped" ||
    value === "nofence"
    ? value
    : DEFAULT_REPLY_FORMAT;
}

const FULL_FILE_EXAMPLE = `### File: path/to/file.ts
\`\`\`\`ts
<the complete new contents of the file>
\`\`\`\``;

const DIFF_EXAMPLE = `\`\`\`diff
--- a/path/to/file.ts
+++ b/path/to/file.ts
@@ -10,1 +10,1 @@
-old line
+new line
\`\`\``;

const BARE_HUNK_EXAMPLE = `\`\`\`diff
--- a/path/to/file.ts
+++ b/path/to/file.ts
@@
-old line
+new line
\`\`\``;

const DELETE_EXAMPLE = `### Delete File: path/to/obsolete-file.ts`;

const SEARCH_MARKER = "<".repeat(7);
const SEPARATOR_MARKER = "=".repeat(7);
const REPLACE_MARKER = ">".repeat(7);

const SEARCH_EXAMPLE = `### File: path/to/file.ts
${SEARCH_MARKER} SEARCH
exact current lines, including indentation
${SEPARATOR_MARKER}
replacement lines
${REPLACE_MARKER} REPLACE`;

export function buildPatchPrompt(format: PatchReplyFormat): string {
  switch (format) {
    case "diff":
      return `When you change files, prefer a unified diff in one fenced diff block:

${DIFF_EXAMPLE}

If you are unsure of the line numbers, a bare @@ hunk works too:

${BARE_HUNK_EXAMPLE}

To delete a file, use:

${DELETE_EXAMPLE}

Rules:
- Only include files that actually change. Do not repeat unchanged files.
- Paths are workspace-relative, with a/ and b/ prefixes.
- Include 3 lines of context. @@ line numbers are only hints; keep the hunk line counts consistent with the lines you include. Add one diff per file.
- Put nothing else in the fence; I paste your reply back unchanged.

If a diff is not practical, complete replacement files also work:

${FULL_FILE_EXAMPLE}`;

    case "wrapped":
      return `# Changing Files

When you change files, wrap the entire patch in one four-backtick markdown block. Inside it, give each changed file a ### File heading followed by either the complete file or a per-file unified diff:

\`\`\`\`markdown
### File: path/to/file.ts
\`\`\`ts
<the complete new contents of the file>
\`\`\`

### File: path/to/large-file.ts
\`\`\`diff
--- a/path/to/large-file.ts
+++ b/path/to/large-file.ts
@@ -10,1 +10,1 @@
-old line
+new line
\`\`\`

### File: path/to/unsure-line-numbers.ts
\`\`\`diff
--- a/path/to/unsure-line-numbers.ts
+++ b/path/to/unsure-line-numbers.ts
@@
-old line
+new line
\`\`\`

### Delete File: path/to/obsolete-file.ts
\`\`\`\`

Rules:

* Prefer a complete file when making more than a few changes. Use a diff when the file is too large to reproduce reliably, or when a small change makes the diff clearly cheaper.
* Only include files that actually change. Do not repeat unchanged files.
* A full-file block must contain the complete file: no "...", no skipped sections, no placeholders.
* A diff block must use the same workspace-relative path in the heading and in the ---/+++ headers.
* A diff hunk can use exact \`@@ -start,count +start,count @@\` line ranges or a bare \`@@\` when line numbers are uncertain.
* Diffs are matched mainly by their context and removed lines, so focus on exact context and changed lines; @@ line numbers are only hints.
* Use three-backtick fences inside the outer four-backtick block.
* To delete a file, put "### Delete File: path/to/file.ts" inside the outer block instead of a fenced block.
* I copy it with the code block's Copy button.`;

    case "nofence":
      return `When you change files, output each changed file between explicit file markers, without Markdown code fences:

=== FILE: path/to/file.ts ===
<the complete new contents of the file>
=== END FILE ===

Rules:
- Only include files that actually change. Do not repeat unchanged files.
- The content between the markers must be the complete file. No "...", no skipped sections, no placeholders.
- Keep the === FILE: ... === and === END FILE === lines exactly as shown; they survive chat apps that strip code fences.
- Put nothing else between the markers; I paste your reply back unchanged.
- Do not show the old code and the new code in the same block.

If a file is too large to reproduce completely and reliably, use a unified diff instead:

${DIFF_EXAMPLE}

A bare @@ hunk without line numbers works too:

${BARE_HUNK_EXAMPLE}

To delete a file, use:

${DELETE_EXAMPLE}`;

    case "search":
      return `When you change files, use SEARCH/REPLACE blocks:

${SEARCH_EXAMPLE}

Rules:
- Only include files that actually change. Do not repeat unchanged files.
- SEARCH must match the current file exactly, including indentation. Do not add line numbers.
- Include enough context that SEARCH is unique.
- Do not omit the \`=======\` line or the closing \`>>>>>>> REPLACE\`.
- Do not put the old and new text in the same section.

If a larger rewrite is needed, complete replacement files also work:

${FULL_FILE_EXAMPLE}

To delete a file, use:

${DELETE_EXAMPLE}`;

    case "full":
    default:
      return `When you change files, output each changed file as a complete replacement, not a diff:

${FULL_FILE_EXAMPLE}

Rules:
- Only include files that actually change. Do not repeat unchanged files.
- The fenced block must contain the complete file. No "...", no skipped sections, no placeholders.
- Use one heading and one fenced block per file. Keep the workspace-relative path exactly as given.
- Use four backticks for the fence; if the file itself contains a four-backtick run, use five.
- Put nothing else in the fence; I paste your reply back unchanged.
- Do not show the old code and the new code in the same block.
- To delete a file, use "### Delete File: path/to/file.ts" instead of a block.

If a file is too large to reproduce completely and reliably, use a unified diff instead:

${DIFF_EXAMPLE}

A bare @@ hunk without line numbers works too:

${BARE_HUNK_EXAMPLE}`;
  }
}

/** Backwards-compatible default prompt. */
export const PATCH_PROMPT = buildPatchPrompt(DEFAULT_REPLY_FORMAT);
