import { buildPatchPrompt, type PatchReplyFormat } from "../patch/prompt.js";

/*
 * One instruction block for the external chat: patch format plus a read
 * request format. The user copies this once, then the chat can either send a
 * patch or ask for files with the same clipboard loop.
 */

export const READ_INSTRUCTIONS = `When you need more context, reply with a READ block, wrapped in one four-backtick markdown block:

\`\`\`\`markdown
=== READ ===
src/app.ts
src/lib/store.ts:1-80
node_modules/@scope/pkg/README.md
=== END READ ===
\`\`\`\`

READ rules:

* One workspace-relative path or glob per line. Add :start-end for a line range.
* A bare package name (\`solid-js\` or \`@scope/pkg\`) reads its README from node_modules.
* Use the outer four-backtick block; do not add another fence inside it.
* Do not combine a context request with a patch in the same reply. I answer the context first; after you see the files, send the patch.
* Prose around the block is fine; I only parse the block.

You can also ask for a directory tree, a text search, or the current Git diff with the same wrapped block style:

\`\`\`\`markdown
=== LIST ===
src/routes
recursive: true
=== END LIST ===
\`\`\`\`

\`\`\`\`markdown
=== SEARCH ===
query: createRecord
include: src/**/*.ts
exclude: **/*.test.ts
=== END SEARCH ===
\`\`\`\`

\`\`\`\`markdown
=== GIT DIFF ===
path: src/**
=== END GIT DIFF ===
\`\`\`\`

SEARCH options: \`query\`, repeatable \`include\`/\`exclude\`, \`regex\`, \`case\`, and \`max\`.
LIST options: \`path\` and \`recursive\`. GIT DIFF takes optional \`path\` entries and shows the
working tree against HEAD.`;

export function buildBridgeInstructions(format: PatchReplyFormat): string {
  return `${buildPatchPrompt(format)}

${READ_INSTRUCTIONS}`;
}
