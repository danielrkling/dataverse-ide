# Chat bridge

One extension for the external-chat clipboard loop:

- **Flatten** turns workspace files into context.
- **Context requests** let the chat ask for only the files, ranges, globs, listings, searches, or Git diff it needs.
- **Patch** applies wrapped full files, per-file diffs, deletions, SEARCH/REPLACE, or Codex patches.
- **Smart paste** routes a pasted reply to the right one.
- **Preview, selective apply, safety guard, and persisted undo/redo history** protect writes.

The chat never gets direct tool access; everything moves through the clipboard.

## Quick start

1. Run **Chat Bridge: Copy Instructions** once and paste the combined instructions into the chat.
2. Ask for a change.
3. If the chat needs files, it replies with a wrapped context block. Copy the code block and press
   `Ctrl+Alt+V` / `Cmd+Alt+V` (Smart Paste) or `Ctrl+Alt+R` / `Cmd+Alt+R` (context only).
4. Paste the context response back into the chat.
5. When the chat sends a wrapped patch, copy the outer code block and press `Ctrl+Alt+V`.
6. If blocks fail or are skipped, choose **Copy Report** and paste it back. When failed files exist,
   **Copy Report + Context** also appends their current workspace contents so the chat can rewrite
   the edits without another READ round trip.

## Combined instructions

**Chat Bridge: Copy Instructions** copies the current patch preset plus the context request format. The
default patch preset is **Wrapped files (full or diff)**. Use **Chat Bridge: Choose Reply
Format** to switch presets; the picker groups the recommended formats (`wrapped`, `full`) above
the advanced ones (`nofence`, `diff`, `search`). It updates the patch setting and copies the
matching combined instructions.

The instruction block asks for:

`````text
# Changing Files

When you change files, wrap the entire patch in one four-backtick markdown block. Inside it,
give each changed file a ### File heading followed by either the complete file or a per-file
unified diff:

````markdown
### File: path/to/file.ts
```ts
<the complete new contents of the file>
```

### File: path/to/large-file.ts
```diff
--- a/path/to/large-file.ts
+++ b/path/to/large-file.ts
@@ -10,1 +10,1 @@
-old line
+new line
```

### File: path/to/unsure-line-numbers.ts
```diff
--- a/path/to/unsure-line-numbers.ts
+++ b/path/to/unsure-line-numbers.ts
@@
-old line
+new line
```

### Delete File: path/to/obsolete-file.ts
````

When you need more context, reply with a READ block instead of guessing, wrapped in one
four-backtick markdown block:

````markdown
=== READ ===
src/app.ts
src/lib/store.ts:1-80
node_modules/@scope/pkg/README.md
=== END READ ===
````

Context request rules:
- One workspace-relative path or glob per line. Add :start-end for a line range.
- Use the outer four-backtick block; do not add another fence inside it.
- Do not combine a context request with a patch in the same reply. I answer the context first; after
  you see the files, send the patch.
- Prose around the block is fine; I only parse the block.
`````

The context block is wrapped so it has the same one-click copy target as the patch block. The
actual copied prompt also includes wrapped LIST, SEARCH and GIT DIFF examples.

## Smart Paste

**`Chat Bridge: Smart Paste from Clipboard`** — `Ctrl+Alt+V` / `Cmd+Alt+V`

| Clipboard contains     | Action                                                              |
| ---------------------- | ------------------------------------------------------------------- |
| only a context request | build the requested context and copy the response to the clipboard. |
| only a patch           | Run the patch pipeline.                                             |
| both                   | Ask whether to answer the context request first or apply the patch. |
| neither                | Offer to copy the combined instructions.                            |

Direct commands remain:

- **`Chat Bridge: Answer Context Request from Clipboard`** — `Ctrl+Alt+R` / `Cmd+Alt+R`
- **`Chat Bridge: Answer Context Request from Active Editor`**
- **`Chat Bridge: Apply Patch from Clipboard`** — `Ctrl+Alt+Shift+V` / `Cmd+Alt+Shift+V` (patch only)
- **`Chat Bridge: Apply Selected Patch Files`**
- **`Chat Bridge: Preview Patch`**
- **`Chat Bridge: Undo Last Apply`**, **`Redo Last Undo`**, **`Show Apply History`**

The status bar **Chat Bridge** control is a split button: **Smart Paste** runs directly, and the
adjacent dropdown arrow opens the quick actions menu: Smart Paste, Flatten Configured, Copy
Configured, and Edit Configured (opens the `dataverseIde.flatten` settings).

## Context requests

```text
=== READ ===
src/app.ts
src/lib/store.ts:10-40
src/**/*.tsx
node_modules/@scope/pkg/README.md
node_modules/**/*.d.ts
=== END READ ===
```

- Paths are workspace-relative.
- `:start-end` reads a line range; `:10-` reads from line 10 to the end.
- Globs use picomatch syntax. Directories expand recursively.
- A bare package name (`solid-js` or `@scope/pkg`) reads its README from `node_modules`; if the
  README is missing it falls back to `package.json`.
- `node_modules` and `dist` are **not** skipped automatically.
- `.git`, `_git`, and `.ide-build` are skipped.
- Secret-like files are skipped by default and listed in the response notes.
- Binary files are skipped with a note.
- Limits: `maxFiles`, `maxTotalBytes`, `maxFileBytes`; a line-range request can read from a
  larger file. Truncation is reported in the response and the output channel.

The response is flatten-style Markdown and is copied to the clipboard. Set
`dataverseIde.bridge.openResponseInEditor` to also open it in an untitled editor (off by default):

````markdown
## `src/app.ts`

```ts
…
```

## `src/lib/store.ts` (lines 10-40 of 240)

```ts
…
```
````

### LIST, SEARCH and GIT DIFF

The same wrapped block style works for structure and search:

```text
=== LIST ===
src/routes
recursive: true
=== END LIST ===
```

```text
=== SEARCH ===
query: createRecord
include: src/**/*.ts
exclude: **/*.test.ts
regex: false
case: false
max: 100
=== END SEARCH ===
```

```text
=== GIT DIFF ===
path: src/**
=== END GIT DIFF ===
```

- LIST returns immediate entries by default, or a recursive file list with `recursive: true`.
- SEARCH supports `query`, repeatable `include`/`exclude`, `regex`, `case` and `max`.
- GIT DIFF shows the working tree against HEAD; `path` entries are optional.
- All requests share the `maxTotalBytes` cap and report truncation in the response notes.

## Patch formats

### Wrapped files (default)

One outer four-backtick block containing a `### File:` heading per changed file:

- a normal fenced block = complete file replacement
- a `diff` fenced block = per-file unified diff, with either `@@ -start,count +start,count @@` or a bare `@@` hunk
- `### Delete File: path` = delete the file

This gives one code-block Copy target in ChatGPT, Gemini, and Claude. If the whole response is
copied instead, the parser unwraps the outer block.

### Full file (per-file fences)

A path heading followed by one fenced block replaces the whole file, or creates it if missing.
The block must contain the complete file: no `...`, no skipped sections, no placeholders. The
full-file preset uses four-backtick fences.

### Delete file

```text
### Delete File: src/old-file.ts
```

A `delete` fence under a normal file heading, a unified diff with `+++ /dev/null`, and Codex
`*** Delete File:` are also supported.

### Unified diff

A `diff` fence with `--- a/path`, `+++ b/path`, and `@@` hunks. Git-style `diff --git` headers,
bare `@@` hunks under a file heading, and out-of-order or slightly miscounted `@@` headers work
too: hunks are matched by their context and removed lines, with `@@` line numbers treated as
hints. Stripped blank context lines are restored.

````text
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

A bare `REPLACE` closing line is accepted when a `=======` separator is present. Missing
separators are reported, not guessed.

### Claude XML and Codex patches

`<file_path>`, `<old_string>`, `<new_string>`, and `*** Begin Patch` blocks are accepted.

## Safety and history

- **Full-file guard** checks complete-file replacements for placeholder lines and drastic
  shrink. It can preview, apply anyway, or cancel.
- **Preview Clipboard** computes real diffs without writing.
- **Apply Selected** lets you exclude files the chat touched.
- A per-file diff must use the same path in its heading and `---`/`+++` headers; mismatches
  are skipped.
- **Undo/Redo** is multi-step and persisted per workspace; a new apply clears redo.
- The optional **external-change guard** (`externalChangeGuard`, off by default) warns when a
  file changed outside the Chat Bridge since it was last fully read or successfully patched. Normal
  multi-round chat edits update the baseline and do not trigger it. Baselines are session-local.
- Unclosed fences and mismatched hunks are reported in the notification and report. Parse failures
  offer **Copy Report** instead of disappearing behind a "no patch blocks found" message.
- Patch notifications list the changed files with their `+`/`−` line counts; the output channel has
  the detailed per-file breakdown.

## Flatten

Flatten combines selected or configured files into one Markdown bundle, with each file as a
heading and fenced block. It is still the fastest way to give the chat a broad starting context.

- **`Flatten: Combine Selected Files into Markdown`** — explorer context menu or palette.
- **`Flatten: Combine Configured Files into Markdown`** — uses `dataverseIde.flatten.*`.
- **`Flatten: Copy Configured Files to Clipboard`** — same but copies instead of writing.
- **`Chat Bridge: Edit Flatten Configuration`** — opens the `dataverseIde.flatten` settings.
- Shell command: `flatten [path...]`, `flatten --configured`, `flatten --config <name>`,
  `flatten --list`.

Detailed flatten settings live under `dataverseIde.flatten.*`:
`include`, `exclude`, `maxFileBytes`, `outputDirectory`, `includeHidden`, `header`,
`lineNumbers`, `manifest`, `configurations`, `defaultConfiguration`, `selectionName`, and
`selectionExtension`.

## Commands

| Command                                                                                        | Purpose                                                 |
| ---------------------------------------------------------------------------------------------- | ------------------------------------------------------- |
| `Chat Bridge: Copy Instructions`                                                               | Copy the combined patch + context request instructions. |
| `Chat Bridge: Choose Reply Format`                                                             | Pick the patch preset and copy matching instructions.   |
| `Chat Bridge: Smart Paste from Clipboard`                                                      | Route a pasted reply to context or patch.               |
| `Chat Bridge: Answer Context Request from Clipboard`                                           | Build the requested context and copy the response.      |
| `Chat Bridge: Answer Context Request from Active Editor`                                       | Same, using the active editor buffer.                   |
| `Chat Bridge: Apply Patch from Clipboard`                                                      | Patch-only apply.                                       |
| `Chat Bridge: Apply Selected Patch Files`                                                      | Choose which planned files to write.                    |
| `Chat Bridge: Preview Patch`                                                                   | Computed diff preview; no writes.                       |
| `Chat Bridge: Copy Last Report`                                                                | Copy the latest failure/warning report.                 |
| `Chat Bridge: Undo Last Apply` / `Redo Last Undo` / `Show Apply History`                       | History controls.                                       |
| `Chat Bridge: New Patch Buffer`                                                                | Open an empty editor for a pasted reply.                |
| `Chat Bridge: Flatten Selected Files` / `Flatten Configured Files` / `Copy Configured Flatten` | Build and copy context bundles.                         |
| `Chat Bridge: Edit Flatten Configuration`                                                      | Open the flatten settings in the Settings editor.       |
| `Chat Bridge: Show Actions`                                                                    | Open the Chat Bridge status bar action picker.          |

## Settings

### Bridge

| Setting                                    | Default   | Purpose                                                                                          |
| ------------------------------------------ | --------- | ------------------------------------------------------------------------------------------------ |
| `dataverseIde.bridge.maxFiles`             | `40`      | Maximum files in one context response.                                                           |
| `dataverseIde.bridge.maxTotalBytes`        | `1000000` | Maximum content bytes in one context response.                                                   |
| `dataverseIde.bridge.maxFileBytes`         | `400000`  | Larger files are skipped unless a line range is requested.                                       |
| `dataverseIde.bridge.searchMaxResults`     | `200`     | Maximum matching lines in one SEARCH request.                                                    |
| `dataverseIde.bridge.allowSecrets`         | `false`   | Include `.env`, `*.pem`, `*.key`, `id_rsa*`, `.npmrc`, etc.                                      |
| `dataverseIde.bridge.exclude`              | `[]`      | Extra read exclusions; `node_modules`/`dist` are allowed.                                        |
| `dataverseIde.bridge.openResponseInEditor` | `false`   | Also open the context response in an editor after copying it. Off by default for clipboard-only. |

### Patch

| Setting                                  | Default   | Purpose                                                                                   |
| ---------------------------------------- | --------- | ----------------------------------------------------------------------------------------- |
| `dataverseIde.patch.replyFormat`         | `wrapped` | `wrapped`, `full`, `nofence`, `diff`, or `search`.                                        |
| `dataverseIde.patch.confirmApply`        | `false`   | Confirm before applying.                                                                  |
| `dataverseIde.patch.guardFullFiles`      | `true`    | Full-file placeholder/shrink checks.                                                      |
| `dataverseIde.patch.guardShrinkPercent`  | `20`      | **Advanced:** shrink threshold for full-file replacements.                                |
| `dataverseIde.patch.fuzzyMatch`          | `true`    | Whitespace-insensitive SEARCH fallback.                                                   |
| `dataverseIde.patch.allowAmbiguous`      | `false`   | **Advanced:** apply the first ambiguous SEARCH match.                                     |
| `dataverseIde.patch.stripLineNumbers`    | `true`    | Remove `12 \| code` prefixes.                                                             |
| `dataverseIde.patch.externalChangeGuard` | `false`   | **Advanced:** warn when a file changed outside the bridge since it was last read/applied. |
| `dataverseIde.patch.saveAfterApply`      | `true`    | Save changed files immediately.                                                           |

### Flatten

See the flatten settings above. They are contributed by the same extension and validated by the
config schemas.

## Output channel

Every apply writes a summary to **Output → Dataverse IDE: chat-bridge**:

```text
[chat-bridge] patch activated.
[patch] ────────────────────────────────────────
[patch] 2026-12-08T10:20:00.000Z · clipboard
[patch] applied 2 file(s), 4 edit(s), +30 −8
[patch]   M src/app.ts — full file, +12 −4
[patch]   D src/old.ts — deleted, +0 −4
[patch] ────────────────────────────────────────
```

Context requests log a one-line summary and their notes to the same channel.
