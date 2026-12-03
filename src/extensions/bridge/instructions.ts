import { buildPatchPrompt, type PatchReplyFormat } from "../patch/prompt.js";

/*
 * One instruction block for the external chat: patch format plus a read
 * request format. The user copies this once, then the chat can either send a
 * patch or ask for files with the same clipboard loop.
 */

export const READ_INSTRUCTIONS = `When you need more context, reply with a READ block instead of guessing:

=== READ ===
src/app.ts
src/lib/store.ts:1-80
node_modules/@scope/pkg/README.md
=== END READ ===

READ rules:
- One workspace-relative path or glob per line. Add :start-end for a line range.
- Do not wrap the READ block in code fences.
- Do not combine a READ block with a patch in the same reply. I answer the read first; after you see the files, send the patch.
- Prose around the READ block is fine; I only parse the block.`;

export function buildBridgeInstructions(format: PatchReplyFormat): string {
  return `${buildPatchPrompt(format)}

${READ_INSTRUCTIONS}`;
}
