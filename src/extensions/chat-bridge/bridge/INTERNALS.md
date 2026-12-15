# Chat bridge

The clipboard control layer for an external chat. It routes a pasted reply to the right tool:

- a **patch** goes to the `patch` extension
- a **READ request** is answered with the requested files copied back to the clipboard
- one **combined instruction block** teaches the chat both formats

Use the external chat as usual; the bridge only moves text between the clipboard and the
workspace.

## Smart paste

**`Chat Bridge: Smart Paste from Clipboard`** (`Ctrl+Alt+V` / `Cmd+Alt+V`) reads the clipboard and
decides:

| Clipboard contains | Action                                                                 |
| ------------------ | ---------------------------------------------------------------------- |
| only a READ block  | Read the requested files, open the response, copy it to the clipboard. |
| only a patch       | Run `Chat Bridge: Apply from Clipboard`.                               |
| both               | Ask whether to answer the READ request first or apply the patch.       |
| neither            | Offer to copy the combined instructions.                               |

When both are present, answering the READ request first is the safe default: the patch was
probably written before the chat saw the current files.

The direct commands remain available:

- **`Chat Bridge: Apply from Clipboard`** (`Ctrl+Alt+Shift+V`) — always treat the clipboard as a patch.
- **`Chat Bridge: Answer READ Request from Clipboard`** (`Ctrl+Alt+R`) — always treat it as a READ request.
- **`Chat Bridge: Answer READ Request from Active Editor`** — use the current editor buffer.

**`Chat Bridge: Choose Reply Format`** changes the patch preset and immediately copies the
combined instructions for it.

## READ requests

Ask the chat to reply with:

```text
=== READ ===
src/routes/projects/ProjectsPage.tsx
src/lib/store.ts:1-80
node_modules/@scope/pkg/README.md
node_modules/**/*.d.ts
=== END READ ===
```

- Paths are workspace-relative.
- Add `:start-end` for a line range; `:10-` means “from line 10 to the end.”
- Globs use picomatch syntax (`*`, `**`, `?`, `{a,b}`, `[...]`).
- Directories expand to their readable text files.
- `node_modules` and `dist` are **not** skipped automatically. Package READMEs and generated
  types are valid context.
- `.git`, `_git`, and `.ide-build` are always skipped.

The response is flatten-style Markdown:

````markdown
## `src/app.ts`

```ts
…
```

## `src/lib/store.ts` (lines 1-80 of 240)

```ts
…
```
````

It is copied to the clipboard. Paste it back into the chat. The optional
`dataverseIde.bridge.openResponseInEditor` setting (off by default) also opens the response in an
untitled editor.

## Limits and safety

| Setting                                    | Default   | Purpose                                                     |
| ------------------------------------------ | --------- | ----------------------------------------------------------- |
| `dataverseIde.bridge.maxFiles`             | `40`      | Maximum files in one READ response.                         |
| `dataverseIde.bridge.maxTotalBytes`        | `1000000` | Maximum total content bytes.                                |
| `dataverseIde.bridge.maxFileBytes`         | `400000`  | Larger files are skipped; request a line range.             |
| `dataverseIde.bridge.allowSecrets`         | `false`   | Include `.env`, `*.pem`, `*.key`, `id_rsa*`, `.npmrc`, etc. |
| `dataverseIde.bridge.exclude`              | `[]`      | Extra glob patterns excluded from READ responses.           |
| `dataverseIde.bridge.openResponseInEditor` | `false`   | Also open the response in an untitled editor.               |

- Binary files are skipped with a note.
- When a limit stops the response, the chat gets a note naming the limit and can refine the
  request.
- Secret-like files are skipped by default and listed in the response notes. Turn on
  `allowSecrets` only if you intentionally want them sent to the chat.
- Opening a file in an editor reads the current unsaved buffer, not the older disk copy.

## Combined instructions

**`Chat Bridge: Copy Instructions`** copies one block containing:

1. the current patch format (the preset selected by `Chat Bridge: Choose Reply Format`)
2. the READ request format above

Paste it into the chat once. After that the chat can either send a patch or ask for files, and
you use the same clipboard loop for both.

The combined instructions tell the chat **not** to combine a READ block and a patch in one
reply. If it does, Smart Paste asks which action to take.

## Output channel

Each READ writes a one-line summary and its notes to **Output → Dataverse IDE: chat-bridge**
(with a `[bridge]` prefix):

```text
[bridge] clipboard: 3 request(s) -> 2 file(s), 12.4 KB, 1 note(s)
[bridge]   - Skipped 1 secret-like file(s): `.env`
```

## Recommended workflow

1. **Chat Bridge: Copy Instructions** once.
2. Ask for a change.
3. If the chat asks for context, use the READ block response and paste it back.
4. When it sends the patch, copy the outer code block and press `Ctrl+Alt+V`.
5. Preview or apply selected files if the change is risky; undo history is available in the
   patch extension.
