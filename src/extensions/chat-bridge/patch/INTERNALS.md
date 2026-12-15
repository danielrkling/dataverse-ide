# Patch from chat

The inbound half of the external-chat workflow. `flatten` turns the workspace into context
for a chat; **Patch** turns the chat's reply back into file edits.

Copy the chat response to the clipboard, run **Chat Bridge: Apply from Clipboard** (or the
routing **Chat Bridge: Smart Paste**, `Ctrl+Alt+V` / `Cmd+Alt+V`), and the extension applies
full files, unified diffs, SEARCH/REPLACE blocks, or Codex-style patches. The direct patch-only
shortcut is `Ctrl+Alt+Shift+V` / `Cmd+Alt+Shift+V`. When something does not match, it produces
a report you can paste straight back into the chat.

## Quick start

1. Flatten or otherwise give the chat the context it needs.
2. Run **Chat Bridge: Copy Instructions** and paste the combined patch + context instructions
   into the chat once.
3. Ask for the change. The default preset asks for one wrapped reply containing full files or
   per-file diffs; use the outer code block's Copy button (see below).
4. Copy the whole reply.
5. Press `Ctrl+Alt+V` / `Cmd+Alt+V` for **Smart Paste**, or `Ctrl+Alt+Shift+V` /
   `Cmd+Alt+Shift+V` for patch-only apply.
6. If some edits fail, choose **Copy Report** and paste that into the chat.

For a risky reply, run **Preview Clipboard** first, or use **Apply Selected Files from
Clipboard** to exclude files you did not mean to change.

The report contains the failed blocks, the reason, and the current-match diagnostics. Ask the
chat for complete replacements (or a diff for very large files) of only the failed paths; you
do not need to resend the whole project.

## Accepted reply formats

The default instructions ask for one wrapped reply. Each changed file is either a **complete
file** or a **per-file unified diff**. Prefer complete files when making more than a few
changes — that avoids paying for old code as diff context — and use a diff when the file is too
large to reproduce reliably or a small change is clearly cheaper.
SEARCH/REPLACE and the other formats below are still supported when a chat uses them.

The default preset wraps the whole patch in one outer **four-backtick block**. That gives you a
single code-block Copy target across chat clients; copy the block’s content and the inner
`### File:` headings plus per-file fences come with it. The parser also unwraps the outer block
if you copy the whole response. Per-file four-backtick fences are available as **Full files
(per-file fences)**. If the app strips every fence, choose **Full files, no code fences**, or
use unified diff / SEARCH/REPLACE — those do not depend on fences.

### Full file (per-file fences)

`````text
### File: src/new-file.ts

````ts
export const created = true;
````
`````

A path heading followed by one fenced code block replaces the whole file, or creates it if it
does not exist. The block must contain the complete file: no `...`, no skipped sections, no
placeholders. This is also the shape produced by `flatten`, so you can paste selected sections
of a bundle back.

Four-backtick fences keep inner triple-backtick content intact. If the file itself contains a
four-backtick run, use five. An outer fence wrapped around the entire response is unwrapped
automatically, so each file inside it is still applied.

Only changed files should be included; unchanged files should not be repeated.

### Wrapped files (full or diff, default)

This is the default preset. It asks the chat to wrap the entire patch in a single four-backtick
block; use that code block's **Copy** button. Inside the wrapper, a normal fenced block is a
complete file and a `diff`-tagged fenced block is a per-file unified diff:

`````text
````markdown
### File: src/a.ts
```ts
const a = 1;
```

### File: src/large.ts
```diff
--- a/src/large.ts
+++ b/src/large.ts
@@ -10,1 +10,1 @@
-old line
+new line
```

### File: src/unsure-lines.ts
```diff
--- a/src/unsure-lines.ts
+++ b/src/unsure-lines.ts
@@
-old line
+new line
```

### Delete File: src/obsolete.ts
````
`````

The code-block Copy button gives you the inner Markdown, including the `### File:` headings and
the three-backtick file fences. If you copy the whole response instead and the outer four-tick
block survives, the parser unwraps it and applies the files inside. This works the same way in
ChatGPT, Gemini, and Claude, which is why it is the default.

Each heading is paired with exactly one block, so a reply can mix complete replacements and
diffs without separate copy targets. Prose outside the wrapper is fine; only the fenced block
is parsed. Older per-file fence formats still work.

### Full file, no code fences (Gemini-safe)

Some chat apps strip Markdown code fences when you copy the whole response. Use explicit
markers instead; they are plain text and survive the copy:

```text
=== FILE: src/app.ts ===
const answer = 41;
=== END FILE ===
```

`=== FILE: path ===` opens the block and `=== END FILE ===` closes it. The content between
them is the complete replacement file. This is available as the **Full files, no code fences**
reply preset; it works in ChatGPT too.

### Delete file

```text
### Delete File: src/old-file.ts
```

The heading alone is enough. A delete fence under a normal file heading also works:

````text
### File: src/old-file.ts
```delete
```
````

Unified diff deletion (`+++ /dev/null`) and Codex `*** Delete File:` are supported too.

### Unified diff (fallback)

````markdown
```diff
--- a/src/app.ts
+++ b/src/app.ts
@@ -10,1 +10,1 @@
-const answer = 41;
+const answer = 42;
```
````

Use this when a file is too large to reproduce completely. Git-style `diff --git` headers and
bare `@@` hunks under a file heading also work:

````markdown
```diff
--- a/src/app.ts
+++ b/src/app.ts
@@
-const answer = 41;
+const answer = 42;
```
````

### SEARCH / REPLACE

```text
### File: src/app.ts
<<<<<<< SEARCH
const answer = 41;
=======
const answer = 42;
>>>>>>> REPLACE
```

- Repeat the block under one file heading for multiple changes.
- Use `<<<<<<< SEARCH ALL` to replace every exact match.
- An empty replacement deletes the matched lines.
- The `### File: path` heading can also be `File: path`, `` `src/app.ts` ``, a bare
  `## src/app.ts` heading, or `ts src/app.ts` in a fence info string.
- A bare `REPLACE` line is accepted as the closing marker when a `=======` separator is
  present (some chats collapse `>>>>>>> REPLACE`). Missing separators are reported, not
  guessed: old and new text concatenated in one SEARCH section cannot be applied safely.
- Paths are workspace-relative. Leading `./`, `a/`, `b/`, and a leading workspace-folder
  name are tolerated.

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

## Chat app notes

| App                             | Recommendation                                                                                                                          |
| ------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| ChatGPT web                     | Use **Wrapped files (default)** and copy the outer code block; per-file fences also work.                                               |
| Gemini web                      | Use **Wrapped files (default)** and copy the outer code block's content; fall back to **Full files, no code fences** or a unified diff. |
| Any app that strips fences      | Use the no-fence full-file preset, or a unified diff / SEARCH/REPLACE reply, which need no fences.                                      |
| App that strips fences and tags | Use the app's per-block **Copy** button or export/download the response, then apply from the editor.                                    |

The no-fence format uses plain text markers (`=== FILE: path ===` and `=== END FILE ===`) that
survive copy operations which remove Markdown syntax.

## Commands

| Command                                            | Purpose                                                            |
| -------------------------------------------------- | ------------------------------------------------------------------ |
| `Chat Bridge: Apply from Clipboard`                | Parse and apply the clipboard content.                             |
| `Chat Bridge: Apply Selected Files from Clipboard` | Build the changes, then pick which files to write.                 |
| `Chat Bridge: Apply from Active Editor`            | Use the active editor buffer instead (clipboard fallback).         |
| `Chat Bridge: Preview Clipboard`                   | Compute the actual diffs and show them without writing files.      |
| `Chat Bridge: Copy Last Report`                    | Copy the latest apply report, including failed blocks and reasons. |
| `Chat Bridge: Undo Last Apply`                     | Revert the most recent apply; repeat for older applies.            |
| `Chat Bridge: Redo Last Undo`                      | Re-apply the most recently undone batch.                           |
| `Chat Bridge: Show Apply History`                  | Open a summary of applied and redoable batches for this workspace. |
| `Chat Bridge: New Patch Buffer`                    | Open an empty untitled editor for pasting a reply.                 |

## Settings

| Setting                                 | Default   | Purpose                                                                  |
| --------------------------------------- | --------- | ------------------------------------------------------------------------ |
| `dataverseIde.patch.confirmApply`       | `false`   | Ask before applying. Leave off for the fast clipboard loop.              |
| `dataverseIde.patch.fuzzyMatch`         | `true`    | Retry a missing SEARCH with whitespace-insensitive line matching.        |
| `dataverseIde.patch.allowAmbiguous`     | `false`   | **Advanced:** apply the first match when SEARCH matches several places.  |
| `dataverseIde.patch.stripLineNumbers`   | `true`    | Remove `12 \| code` prefixes from SEARCH/REPLACE blocks.                 |
| `dataverseIde.patch.saveAfterApply`     | `true`    | Save changed files immediately.                                          |
| `dataverseIde.patch.replyFormat`        | `wrapped` | Preset: `wrapped`, `full`, `nofence`, `diff`, or `search`.               |
| `dataverseIde.patch.guardFullFiles`     | `true`    | Check full-file replacements for placeholders and suspicious shrink.     |
| `dataverseIde.patch.guardShrinkPercent` | `20`      | Warn when a full-file replacement keeps less than this percent of lines. |

## Full-file safety guard

Complete files are the preferred format, so a truncated reply is the most important failure to
catch. Before writing a full-file replacement, the extension checks for:

- placeholder lines such as `...`, `// ...`, `// rest of file`, `// unchanged`, or `<snip>`
- a replacement that keeps less than `guardShrinkPercent` of the original line count
  (files with at least 20 lines)

When a check fires, a modal lists every affected file and its line change, and offers
**Preview Changes**, **Apply Anyway**, or cancel. This is separate from `confirmApply`; the
guard only runs for complete-file blocks.

## Preview and selective apply

`Chat Bridge: Preview Clipboard` reads the current files, applies the parsed edits in memory, and
opens a Markdown preview with a real unified diff for each file (`+`/`-` counts included). No
files are written.

`Chat Bridge: Apply Selected Files from Clipboard` builds the same plan, then shows a multi-select
list of files. Uncheck anything the chat touched that you do not want to write. The list also
shows the guard warning for each file. The plan is re-checked against the current file contents
before writing, so a file edited while the picker was open fails instead of being overwritten.

## History and multi-step undo

Each successful apply is recorded as a batch with its before/after snapshots, report, and file
summary. Undo walks backward through those batches; redo walks forward again.

- History and redo state are stored in a per-workspace browser database, so they survive a
  reload.
- The last 20 batches are kept, with a size cap; older batches are dropped first.
- A new apply clears the redo stack.
- If files changed after the apply, undo/redo asks before overwriting the newer content.
- **Show Apply History** opens a summary; **Copy Last Report** still copies the latest report.

## Matching rules

- Exact SEARCH matches are preferred. The search text must be unique unless SEARCH ALL is
  used; otherwise the apply fails and tells you the matching line numbers.
- With fuzzy matching enabled, whole lines are compared after trimming indentation and
  collapsing repeated spaces. A fuzzy match must still be unique.
- Blank context lines whose leading space was stripped by the chat client are restored before
  parsing. Unified diff hunks are matched by their context and removed lines, so wrong or
  out-of-order `@@` line numbers still apply. If a hunk's `@@` counts disagree with its body,
  the parser corrects the counts and notes the adjustment in the report. Bare `@@` headers are
  supported under a file heading.
- A diff hunk that cannot be matched against the file fails with the specific hunk line and a
  report you can paste back to the chat.
- Line endings are preserved. A CRLF file edited with an LF patch stays CRLF.
- Edits for one file are applied atomically: if one block fails, that file is left untouched.
  Other files in the same reply can still be applied.
- Files are resolved case-insensitively when an exact path is missing, and several common
  chat path prefixes are stripped.
- A per-file diff must use the same path in its `### File:` heading and its `---`/`+++` headers.
  A mismatch is reported and skipped instead of editing the header path.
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

## Output channel summary

Every apply writes a structured block to **Output → Dataverse IDE: chat-bridge** (with a
`[patch]` prefix):

````text
[patch] ────────────────────────────────────────
[patch] 2026-12-03T12:34:56.000Z · clipboard
[patch] applied 2 file(s), 5 edit(s), +42 −10
[patch]   M src/app.ts — full file, +12 −4
[patch]   A src/new.ts — full file, +30 −6
[patch] warnings (1):
[patch]   - Ignored an unclosed code fence (` ```diff `). The reply may have been truncated.
[patch] ────────────────────────────────────────
````

Failures appear as `! path — reason`. Undo and redo also log a one-line batch summary.
Notifications include a quick list of changed files with `+`/`−` line counts. Parse failures
offer **Copy Report** so malformed or unappliable diffs can be sent back to the chat.
Use **Copy Report** for the full failure blocks and raw patch text. When failed files are known,
**Copy Report + Context** appends a `## Failed file context` section containing each failed
file's current workspace contents, closing the failure → re-read loop in one paste.

## Safety

- Applied edits are normal workspace edits. `Chat Bridge: Undo Last Apply` restores the most
  recent batch; repeat it to walk further back, and use `Chat Bridge: Redo Last Undo` to go
  forward again.
- The full-file guard catches placeholder lines and drastic shrink before writing. Use
  `Chat Bridge: Preview Clipboard` when you want to inspect the computed diff first.
- `Chat Bridge: Apply Selected Files from Clipboard` lets you exclude files the chat touched
  unnecessarily.
- If a file changed after the apply, undo/redo asks before overwriting the newer changes.
- With `allowAmbiguous` off, a short SEARCH that appears more than once fails instead of
  silently editing the first occurrence.
- Full-file blocks are intentionally powerful. The guard and preview are the first line of
  defense; the undo history is the second.

## Limits

- Text files only. Binary content is not decoded meaningfully.
- The reply must contain block markers. A chat that only describes changes in prose produces
  no edits; use **Copy Chat Instructions** to set the expected format.
- Very large replies are parsed synchronously. Keep the pasted reply scoped to the files being
  changed; use `flatten` with a narrower selection rather than pasting the whole project back.
