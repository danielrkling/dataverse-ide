# Dataverse IDE Markdown

DOM-based Markdown preview and PDF export that do not require webviews or
service workers.

## Preview

Renders Markdown to sanitized HTML with `marked` and `DOMPurify`, then mounts it
inside a shadow root in a regular editor pane. Relative images are read through
`vscode.workspace.fs` and inlined as data URLs, so they work for OPFS / File
System Access workspaces too.

Commands:

- `Markdown: Open Preview (DOM)`
- `Markdown: Open Preview to the Side (DOM)`
- `Markdown: Show Source (DOM)`
- `Markdown: Toggle Preview (DOM)` — `Ctrl+Shift+V` / `Shift+Cmd+V` in the editor

The extension overrides the built-in `markdown.showPreview`,
`markdown.showPreviewToSide`, `markdown.showLockedPreviewToSide`,
`markdown.reopenAsPreview`, `markdown.togglePreview`, `markdown.showSource`
and `markdown.preview.refresh` commands after the built-in markdown extension
activates.

## Export to PDF

`Markdown: Print / Save as PDF (DOM)` renders the active Markdown document with
the same sanitization and image inlining pipeline, adds a standalone light-theme
print stylesheet (`@page` margins, page-break rules for headings, tables and
images, wrapped code blocks) and opens the browser print dialog from a hidden
same-origin iframe. Choose **Save as PDF** (or any installed PDF printer) as the
destination.

This keeps PDF export dependency-free and produces vector text with selectable
text and links. The trade-off is that the final save step goes through the
browser's print dialog rather than writing a `.pdf` file directly into the
workspace. Local images are inlined eagerly before printing; remote images are
given up to 10 seconds to load.

The command is available from the command palette, from the editor title of
Markdown files and the DOM preview, and from the explorer context menu for
`.md` / `.markdown` files.
