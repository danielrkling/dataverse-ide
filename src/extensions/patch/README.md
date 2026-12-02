# Patch from chat

The inbound half of the external-chat workflow. `flatten` turns the workspace into context
for a chat; **Patch** turns the chat's reply back into file edits.

Copy the chat response to the clipboard, run **Chat Patch: Apply from Clipboard**
(`Ctrl+Alt+V` / `Cmd+Alt+V`), and the extension applies full files, SEARCH/REPLACE blocks,
unified diffs, or Codex-style patches. When something does not match, it produces a report
you can paste straight back into the chat.

## Quick start

1. Flatten or otherwise give the chat the context it needs.
2. Run **Chat Patch: Copy Chat Instructions** and paste the instructions into the chat once.
3. Ask for the change. The chat replies with patch blocks (see below).
4. Copy the whole reply.
5. Press `Ctrl+Alt+V` / `Cmd+Alt+V` (or run **Chat Patch: Apply from Clipboard**).
6. If some edits fail, choose **Copy Report** and paste that into the chat.

The report contains the failed blocks, the reason, and the current-match diagnostics. Ask the
chat to correct only those blocks; you do not need to resend the whole project.

## Accepted reply formats

### SEARCH / REPLACE (recommended)

```markdown
### File: src/app.ts

<<<<<<< SEARCH
const answer = 41;
=======

const answer = 42;

> > > > > > > REPLACE
```

- Repeat the block under one file heading for multiple changes.
- Use `<<<<<<< SEARCH ALL` to replace every exact match.
- An empty replacement deletes the matched lines.
- The `### File: path` heading can also be `File: path`, `` `src/app.ts` ``, a bare
  `## src/app.ts` heading, or `ts src/app.ts` in a fence info string.
- Paths are workspace-relative. Leading `./`, `a/`, `b/`, and a leading workspace-folder
  name are tolerated.

### Full file

````markdown
### File: src/new-file.ts

```ts
export const created = true;
```
````

A path heading followed by one fenced code block replaces the whole file, or creates it if it
does not exist. This is also the shape produced by `flatten`, so you can paste selected
sections of a bundle back.

### Unified diff

````markdown
```diff
--- a/src/app.ts
+++ b/src/app.ts
@@ -10,3 +10,3 @@
-const answer = 41;
+const answer = 42;
```
````

Git-style `diff --git` headers and bare `@@` hunks under a file heading also work.

### Claude-style XML blocks

```xml
<file_path>src/app.ts</file_path>
<old_string>const answer = 41;</old_string>
<new_string>const answer = 42;</new_string>
```

`<old_str>` / `<new_str>` are accepted too.

### Codex / OpenAI `*** Begin Patch`

```text
*** Begin Patch
*** Update File: src/app.ts
@@
-const answer = 41;
+const answer = 42;
*** End Patch
```

`*** Add File:` and `*** Delete File:` are supported. Move directives are reported as
unsupported.

## Commands

| Command                                | Purpose                                                            |
| -------------------------------------- | ------------------------------------------------------------------ |
| `Chat Patch: Apply from Clipboard`     | Parse and apply the clipboard content.                             |
| `Chat Patch: Apply from Active Editor` | Use the active editor buffer instead (clipboard fallback).         |
| `Chat Patch: Preview Clipboard`        | Show the parsed blocks without changing files.                     |
| `Chat Patch: Copy Chat Instructions`   | Copy the response-format instructions into the clipboard.          |
| `Chat Patch: Copy Last Report`         | Copy the latest apply report, including failed blocks and reasons. |
| `Chat Patch: Undo Last Apply`          | Revert every file changed by the last apply.                       |
| `Chat Patch: New Patch Buffer`         | Open an empty untitled editor for pasting a reply.                 |

## Settings

| Setting                               | Default | Purpose                                                           |
| ------------------------------------- | ------- | ----------------------------------------------------------------- |
| `dataverseIde.patch.confirmApply`     | `false` | Ask before applying. Leave off for the fast clipboard loop.       |
| `dataverseIde.patch.fuzzyMatch`       | `true`  | Retry a missing SEARCH with whitespace-insensitive line matching. |
| `dataverseIde.patch.allowAmbiguous`   | `false` | Apply the first match when SEARCH matches several places.         |
| `dataverseIde.patch.stripLineNumbers` | `true`  | Remove `12                                                        | code` prefixes from SEARCH/REPLACE blocks. |
| `dataverseIde.patch.saveAfterApply`   | `true`  | Save changed files immediately.                                   |

## Matching rules

- Exact SEARCH matches are preferred. The search text must be unique unless SEARCH ALL is
  used; otherwise the apply fails and tells you the matching line numbers.
- With fuzzy matching enabled, whole lines are compared after trimming indentation and
  collapsing repeated spaces. A fuzzy match must still be unique.
- Line endings are preserved. A CRLF file edited with an LF patch stays CRLF.
- Edits for one file are applied atomically: if one block fails, that file is left untouched.
  Other files in the same reply can still be applied.
- Files are resolved case-insensitively when an exact path is missing, and several common
  chat path prefixes are stripped.
- A plain code fence with no file heading is ignored, so prose examples are not written to
  disk.

## The failure loop

When a block fails, the **Copy Report** action copies a Markdown report like this:

````markdown
## Failed

### `src/app.ts`

SEARCH text matches 3 places (lines 12, 40, 88). Add surrounding context so the block is unique.

```text
<<<<<<< SEARCH
return value;
=======
return result;
>>>>>>> REPLACE
```

Re-read the current file(s) above and reply with corrected SEARCH/REPLACE blocks only for the failed paths.
````

Paste that into the chat. Because the report includes the failed block and the reason, the
chat can correct just that block without the token cost of another full-project paste.

## Safety

- Applied edits are normal workspace edits. `Chat Patch: Undo Last Apply` restores the files
  from the last apply in one step.
- If a file changed after the apply, undo asks before overwriting those newer changes.
- With `allowAmbiguous` off, a short SEARCH that appears more than once fails instead of
  silently editing the first occurrence.
- Full-file blocks are intentionally powerful. Use `Chat Patch: Preview Clipboard` first when
  the chat might be showing a snippet rather than a complete file.

## Limits

- Text files only. Binary content is not decoded meaningfully.
- The reply must contain block markers. A chat that only describes changes in prose produces
  no edits; use **Copy Chat Instructions** to set the expected format.
- Very large replies are parsed synchronously. Keep the pasted reply scoped to the files being
  changed; use `flatten` with a narrower selection rather than pasting the whole project back.
