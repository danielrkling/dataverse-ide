# Flatten files

Combine selected files or folders into one markdown bundle: each file becomes a heading with
its workspace-relative path and a fenced code block tagged with the file's language.

Use it to prepare LLM context, review a feature across many files, or capture a snapshot of a
folder without zip files.

## Before you start

- Open a workspace.
- Select one or more files or folders in the explorer. The command is also available from the
  explorer context menu (right-click → **Combine Selected Files into Markdown**).
- Be aware of size: the bundle includes the full text of every selected text file.

## Quick start

1. Select files or folders in the explorer.
2. Right-click and choose `Flatten: Combine Selected Files into Markdown`.
3. The bundle opens in the editor and is written to the workspace root as
   `#<folders>#<n>.md` (unless `dataverseIde.flatten.selectionName` is set).

Examples:

- Selecting `src/extensions` creates `#src-extensions#1.md`.
- Selecting a single file `src/app.ts` creates `#src#1.md`.
- If the derived name is too long or empty, the bundle is `#1.md`.

The number auto-increments from the highest existing bundle, so repeated runs never overwrite
an earlier one.

## Flatten a configured set of files

`Flatten: Combine Configured Files into Markdown` reads the workspace settings below. The
selected-files command uses the same settings except for `name` and `include`, and adds
`selectionName`/`selectionExtension` for its own output path.

| Setting                                     | Default   | Purpose                                                                      |
| ------------------------------------------- | --------- | ---------------------------------------------------------------------------- |
| `dataverseIde.flatten.name`                 | `flatten` | Output path relative to `outputDirectory`; `.md` appended if no extension.   |
| `dataverseIde.flatten.include`              | `[]`      | Workspace-relative files, folders and glob patterns.                         |
| `dataverseIde.flatten.exclude`              | `[]`      | Glob patterns skipped while expanding folders and globs.                     |
| `dataverseIde.flatten.maxFileBytes`         | `400000`  | Larger files become a short note instead of their full text.                 |
| `dataverseIde.flatten.outputDirectory`      | `""`      | Workspace-relative output folder; empty means workspace root.                |
| `dataverseIde.flatten.includeHidden`        | `true`    | Include dotfiles/dot-folders during folder and glob expansion.               |
| `dataverseIde.flatten.header`               | `true`    | Write the generated title and timestamp.                                     |
| `dataverseIde.flatten.lineNumbers`          | `false`   | Prefix each bundled line with its line number.                               |
| `dataverseIde.flatten.manifest`             | `false`   | Add a `## Files` summary with line counts and sizes.                         |
| `dataverseIde.flatten.configurations`       | `{}`      | Named configurations keyed by name; each entry overrides the defaults.       |
| `dataverseIde.flatten.defaultConfiguration` | `""`      | Configuration used by `flatten --configured` and other non-interactive runs. |
| `dataverseIde.flatten.selectionName`        | `""`      | Output name template for the selected-files command.                         |
| `dataverseIde.flatten.selectionExtension`   | `md`      | Extension used by `${ext}` in `selectionName`.                               |

```json
"dataverseIde.flatten.name": "context/llm-context.txt",
"dataverseIde.flatten.include": ["src", "node_modules/**/*.{md,d.ts}", "package.json"],
"dataverseIde.flatten.exclude": ["**/*.map", "**/*.min.*", "**/package-lock.json"],
"dataverseIde.flatten.outputDirectory": ".flatten",
"dataverseIde.flatten.header": false,
"dataverseIde.flatten.manifest": true
```

`name` is a path relative to `outputDirectory`. Missing folders are created, and the
extension is kept as written; `.md` is appended only when the name has no extension. The
example above writes `.flatten/context/llm-context.txt`. The content is still the Markdown
bundle described below, regardless of the file extension.

### Named configurations

Add reusable variants under `dataverseIde.flatten.configurations`. Each key is a
configuration name, and each entry overrides the matching top-level setting:

```json
"dataverseIde.flatten.configurations": {
  "context": {
    "name": "context/src.txt",
    "include": ["src", "package.json"],
    "exclude": ["**/*.test.ts"],
    "header": false,
    "manifest": true
  },
  "review": {
    "name": "review/components.md",
    "include": ["src/components"]
  }
},
"dataverseIde.flatten.defaultConfiguration": "context"
```

- Omitted keys inherit the top-level value. `include` and `exclude` replace the top-level
  lists when present.
- A configuration without `name` writes `<configuration-name>.md` below `outputDirectory`.
- `Flatten: Combine Configured Files into Markdown` shows a picker when more than one
  configuration is available. The top-level settings appear as `default` when `include` is
  non-empty.
- `defaultConfiguration` is used by `flatten --configured`; the command palette still lets
  you choose when multiple configurations exist.

From the Dataverse shell, combine explicit paths, the default configuration, or a named
configuration:

```sh
flatten                       # default configured files
flatten src/app.ts src/extensions
flatten --configured
flatten --config context
flatten --list
```

Paths resolve against the shell's current directory. The command prints the bundle file name,
including any output folders.

### Copy to clipboard

`Flatten: Copy Configured Files to Clipboard` runs the same configuration and file collection
as the configured-files command, but writes the bundle text to the clipboard instead of
creating or replacing a file. It uses the same configuration picker and honours
`defaultConfiguration`.

```sh
flatten --copy
flatten --copy --config context
```

`--copy` does not accept paths; use `flatten <path...>` when you want a written bundle.

- Paths are relative to the workspace root. Absolute paths are not used.
- Folders are expanded recursively with the same exclusions and 500-file cap as selected
  folders.
- Glob entries match workspace-relative file paths using [picomatch](https://github.com/micromatch/picomatch)
  syntax: `*` matches inside one folder, `**` matches any number of folders, `?` matches
  one character, `{md,d.ts}` lists alternatives, and character classes (`[ab]`) and
  extglobs (`@(a|b)`) also work. Matching is case-insensitive.
- If an entry exists as a literal file or folder, it is treated as a path even when its name
  contains glob characters, so folders like `src/app/[slug]` still work.
- `dataverseIde.flatten.exclude` drops matching files from expanded folders and globs.
  Explicitly selected or explicitly included files are still bundled.
- With `dataverseIde.flatten.includeHidden` set to `false`, dotfiles and dot-folders are
  skipped during expansion. Explicit paths such as `.env` are still included.
- Files larger than `dataverseIde.flatten.maxFileBytes` are replaced by a note with their
  size. Set it to `0` to embed everything.
- A glob may start inside a normally excluded folder (`node_modules`, `dist`, `.git`, `_git`,
  `.ide-build`) because traversal begins at the pattern's literal prefix. When it does, the
  default exclusions are disabled below that prefix, so package `dist` type definitions are
  included. Globs rooted elsewhere keep the normal exclusions. Each glob is capped at 10,000
  matched files and 20,000 visited folders.
- The output path is `dataverseIde.flatten.outputDirectory` plus
  `dataverseIde.flatten.name` (the workspace root and `flatten.md` by default). It is
  replaced on each run; use the selected-files command, or put `${n}` in `selectionName`,
  when you need numbered, non-overwriting bundles.
- Run the command from the command palette or the welcome page. If the include list is empty
  or contains no readable files, a warning explains what to fix.

### Selected-files output names

By default the selected-files command keeps the numbered `#<folders>#<n>.md` names. Set
`dataverseIde.flatten.selectionName` to use your own path and extension:

```json
"dataverseIde.flatten.selectionName": "context/${slug}-${n}.${ext}",
"dataverseIde.flatten.selectionExtension": "txt"
```

Tokens:

| Token     | Value                                                                 |
| --------- | --------------------------------------------------------------------- |
| `${slug}` | Short slug built from the selected folders, or `flatten` when empty.  |
| `${n}`    | Next number in the target folder. Omit it to overwrite the same file. |
| `${date}` | Current UTC date as `YYYY-MM-DD`.                                     |
| `${ext}`  | `dataverseIde.flatten.selectionExtension` without the dot.            |

The path is relative to `outputDirectory`, may contain folders, and keeps its literal
extension; `.md` is appended when the resolved name has no extension. `${n}` must appear in
the file name, not in a folder segment.

## What goes into the bundle

````
# Flattened workspace files

Generated 2026-11-02T10:14:00.000Z — 3 file(s)

## src/app.ts

```ts
…
```

## src/styles.css

```css
…
```
````

- Files appear in selection order; folders are expanded recursively.
- Each section starts with `## <workspace-relative path>`.
- The fence is lengthened when a file contains backtick runs, so nested code blocks do not
  break the bundle.
- Binary or unsupported files appear as a short placeholder note instead of their content.
- Unreadable files are skipped and counted in the header.
- `dataverseIde.flatten.header` toggles the generated title and timestamp; disable it for
  output that stays identical between runs.
- `dataverseIde.flatten.manifest` adds a `## Files` list before the sections:
  `- src/app.ts (42 lines, 1.2 KB)`.
- `dataverseIde.flatten.lineNumbers` renders each line as `12 | const x = 1`. This makes
  line references unambiguous for a chat model, but the numbers are inside the code block,
  so leave it off when the model should reproduce code exactly.

## Folder and glob rules

- Folder selections recurse up to **500 files** per folder.
- `.git`, `_git`, `node_modules`, `.ide-build` and `dist` are excluded from folder recursion.
- Files matching `dataverseIde.flatten.exclude` are dropped from folder and glob expansion.
- With `dataverseIde.flatten.includeHidden` set to `false`, dotfiles and dot-folders are
  skipped during expansion.
- Glob includes start at their literal prefix, so `node_modules/**/*.md` can read Markdown
  from `node_modules`. If that prefix is inside a normally excluded folder, exclusions are
  disabled for the rest of that glob's subtree.
- Each glob is capped at **10,000 matched files** and **20,000 visited folders**.
- Previous flatten bundles (`#…#n.md`, plus legacy `~…#n.md`) are skipped, so flattening a
  folder twice does not fold an earlier bundle into the new one. The configured command also
  skips its own resolved output path, including custom names such as `context/src.txt`.
- Place bundles in `dataverseIde.flatten.outputDirectory` to keep them out of the source tree.

## Recipes

### Build LLM context for one feature

Select `src/extensions/esbuild` and flatten it. The resulting markdown has every source file
with its path and language, ready to paste into a chat.

### Feed a chat that has no file access

Configure a reusable context bundle:

```json
"dataverseIde.flatten.include": ["src", "package.json", "README.md"],
"dataverseIde.flatten.exclude": ["**/*.map", "**/*.min.*", "**/*.test.ts"],
"dataverseIde.flatten.maxFileBytes": 400000,
"dataverseIde.flatten.manifest": true,
"dataverseIde.flatten.header": false,
"dataverseIde.flatten.outputDirectory": ".flatten"
```

Then run `flatten --configured`. The `## Files` manifest tells the model what is present and
how large each file is, `maxFileBytes` keeps generated files from crowding out source, and
turning the header off makes repeat bundles diff cleanly. Enable
`dataverseIde.flatten.lineNumbers` only when you want the model to cite exact line numbers.

### Review a change set

Select several modified files (Ctrl/Cmd-click in the explorer) and flatten them into one
document. The relative paths make it easy to trace each block.

### Snapshot a folder before refactoring

Flatten the folder, keep the generated `#…md` file, and refactor. The bundle is a plain
markdown file, so it diffs and commits like any other.

## Troubleshooting

| Symptom                                          | Cause and fix                                                                                                                                                                                     |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `select one or more files in the explorer first` | The command was run from the palette with no selection. Select files in the explorer or pass them from the context menu.                                                                          |
| `no readable text files in the selection`        | Everything selected was unreadable. Check permissions and that the paths exist.                                                                                                                   |
| `set "dataverseIde.flatten.include" …`           | The configured command has no include paths. Add workspace-relative files, folders or globs to the setting, or to `configurations.<name>.include`.                                                |
| `multiple configurations; use flatten --config`  | More than one named configuration exists and no default is set. Run `flatten --config <name>` or set `dataverseIde.flatten.defaultConfiguration`.                                                 |
| `unknown configuration "…"`                      | The requested name is not a key in `dataverseIde.flatten.configurations`. Run `flatten --list` to see the names.                                                                                  |
| `selectionName may use ${n} only once`           | Remove the extra `${n}` token from `dataverseIde.flatten.selectionName`, or drop it to overwrite the same file.                                                                                   |
| A file appears as a placeholder                  | Its extension is not in the known text list (for example an image or a binary), it could not be read, or it is larger than `dataverseIde.flatten.maxFileBytes`. Raise the limit or set it to `0`. |
| Folder output is incomplete                      | Folder selections cap at 500 files and exclude `node_modules`, `dist`, `.git`, `_git` and `.ide-build`. Check `dataverseIde.flatten.exclude` and `includeHidden`.                                 |
| Glob output is incomplete                        | Globs cap at 10,000 matched files and 20,000 visited folders. Check `dataverseIde.flatten.exclude` and `includeHidden`.                                                                           |
| Bundle is huge                                   | Lower `dataverseIde.flatten.maxFileBytes`, add `exclude` patterns, or select fewer files; there is no automatic total size cap.                                                                   |
| Bundle changes on every run                      | Set `dataverseIde.flatten.header` to `false` to drop the generated timestamp.                                                                                                                     |

## Limits

- Text formats only; binary content is not embedded.
- 500-file cap per folder selection; 10,000-file cap per glob.
- `maxFileBytes` defaults to 400,000 bytes per file; `0` disables the per-file limit.
- Output is written below `outputDirectory` (workspace root by default), not to the selected
  folder. `name`/`selectionName` may add folders below it.
- The output extension is preserved as written. The bundle content is always Markdown, so a
  `.txt` file still contains `## path` headings and fenced blocks.
- Globs use picomatch syntax but do not support negation (`!`); a leading `!` is treated
  literally. Use `exclude` or separate include entries to choose what to bundle.

```

```
