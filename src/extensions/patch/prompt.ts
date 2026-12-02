/*
 * The instruction block copied into an external chat. Kept short: the chat
 * already has the flattened context; this only tells it how to hand changes
 * back in a form the patch extension can apply deterministically.
 */

export const PATCH_PROMPT = `When you change files, reply with patch blocks in this exact format.

For a targeted change:

### File: path/to/file.ts
<<<<<<< SEARCH
exact current lines, including indentation
=======
replacement lines
>>>>>>> REPLACE

For several changes in one file, repeat the SEARCH/REPLACE block under the same heading.
For a new file, put a fenced code block with the full content after the File heading.
For a complete rewrite, do the same with the whole file.

Rules:
- SEARCH must match the current file exactly, including whitespace. Do not add line numbers.
- Include enough surrounding lines that SEARCH is unique, but do not include unrelated code.
- Use an empty replacement to delete lines.
- Do not wrap the SEARCH/REPLACE markers in code fences.
- Do not describe the change outside the patch blocks; I only paste your reply back.

A unified diff also works if you prefer it, in a fenced \`\`\`diff block.`;
