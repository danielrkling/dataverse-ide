import type * as vscodeType from "vscode";

import { contributeExtensionManifest } from "../api.js";

import { applyEditsToText, type ApplyOptions } from "./apply.js";

import {
  parsePatchDocument,
  type ParsedPatchDocument,
  type PatchEdit,
  type PatchWarning,
} from "./parse.js";

import { PATCH_PROMPT } from "./prompt.js";

import { ensureWorkspaceDirectory } from "../../workspace/workspaceFs.js";

import type { ExtensionContext, IdeExtension } from "../api.js";

/*
 * Patch extension: the inbound half of the external-chat workflow.
 *
 * flatten (and the chat itself) produce full files or targeted changes. This
 * extension reads that text from the clipboard or the active editor, applies
 * the blocks to the workspace, and produces a report that can be pasted back
 * into the chat when something did not match.
 */

const CONFIG_SECTION = "dataverseIde.patch";

const SETTING_CONFIRM = "confirmApply";
const SETTING_FUZZY = "fuzzyMatch";
const SETTING_ALLOW_AMBIGUOUS = "allowAmbiguous";
const SETTING_STRIP_LINE_NUMBERS = "stripLineNumbers";
const SETTING_SAVE_AFTER_APPLY = "saveAfterApply";

const COMMAND_APPLY_CLIPBOARD = "dataverseIde.patch.applyClipboard";
const COMMAND_APPLY_EDITOR = "dataverseIde.patch.applyEditor";
const COMMAND_PREVIEW_CLIPBOARD = "dataverseIde.patch.previewClipboard";
const COMMAND_COPY_PROMPT = "dataverseIde.patch.copyPrompt";
const COMMAND_COPY_REPORT = "dataverseIde.patch.copyReport";
const COMMAND_UNDO = "dataverseIde.patch.undo";
const COMMAND_NEW_BUFFER = "dataverseIde.patch.newBuffer";

type PatchConfiguration = {
  confirmApply: boolean;
  fuzzyMatch: boolean;
  allowAmbiguous: boolean;
  stripLineNumbers: boolean;
  saveAfterApply: boolean;
};

type AppliedFile = {
  uri: vscodeType.Uri;
  path: string;
  before: string | undefined;
  after: string | undefined;
  replacements: number;
  fuzzy: boolean;
  summary: string;
  warnings: string[];
};

type PatchFailure = {
  path?: string;
  reason: string;
  raw?: string;
};

type ApplyOutcome = {
  applied: AppliedFile[];
  failures: PatchFailure[];
  replacements: number;
  parseWarnings: PatchWarning[];
};

function readConfiguration(vscode: typeof vscodeType, rootUri: vscodeType.Uri): PatchConfiguration {
  const config = vscode.workspace.getConfiguration(CONFIG_SECTION, rootUri);

  return {
    confirmApply: config.get<boolean>(SETTING_CONFIRM, false),
    fuzzyMatch: config.get<boolean>(SETTING_FUZZY, true),
    allowAmbiguous: config.get<boolean>(SETTING_ALLOW_AMBIGUOUS, false),
    stripLineNumbers: config.get<boolean>(SETTING_STRIP_LINE_NUMBERS, true),
    saveAfterApply: config.get<boolean>(SETTING_SAVE_AFTER_APPLY, true),
  };
}

function applyOptions(configuration: PatchConfiguration): ApplyOptions {
  return {
    fuzzy: configuration.fuzzyMatch,
    allowAmbiguous: configuration.allowAmbiguous,
    stripLineNumbers: configuration.stripLineNumbers,
  };
}

function pathSegments(path: string): string[] | undefined {
  const normalized = path.trim().replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+/, "");

  const segments = normalized.split("/").filter((segment) => segment !== "" && segment !== ".");

  if (segments.length === 0 || segments.some((segment) => segment === "..")) {
    return undefined;
  }

  return segments;
}

async function isFile(vscode: typeof vscodeType, uri: vscodeType.Uri): Promise<boolean> {
  try {
    const stat = await vscode.workspace.fs.stat(uri);

    return (stat.type & vscode.FileType.File) !== 0;
  } catch {
    return false;
  }
}

async function resolveCaseInsensitivePath(
  vscode: typeof vscodeType,
  rootUri: vscodeType.Uri,
  segments: string[],
): Promise<{ uri: vscodeType.Uri; path: string } | undefined> {
  let current = rootUri;
  const actual: string[] = [];

  for (const segment of segments) {
    let entries: Array<[string, vscodeType.FileType]>;

    try {
      entries = await vscode.workspace.fs.readDirectory(current);
    } catch {
      return undefined;
    }

    const exact = entries.find(([name]) => name === segment);
    const match = exact ?? entries.find(([name]) => name.toLowerCase() === segment.toLowerCase());

    if (match == null) {
      return undefined;
    }

    actual.push(match[0]);
    current = vscode.Uri.joinPath(current, match[0]);
  }

  if (!(await isFile(vscode, current))) {
    return undefined;
  }

  return { uri: current, path: actual.join("/") };
}

type ResolvedPath = { uri: vscodeType.Uri; path: string; exists: boolean } | { error: string };

async function resolveWorkspacePath(
  vscode: typeof vscodeType,
  rootUri: vscodeType.Uri,
  rawPath: string,
  createMissing: boolean,
): Promise<ResolvedPath> {
  const segments = pathSegments(rawPath);

  if (segments == null) {
    return { error: `Invalid workspace path: ${rawPath}` };
  }

  const direct = vscode.Uri.joinPath(rootUri, ...segments);

  if (await isFile(vscode, direct)) {
    return { uri: direct, path: segments.join("/"), exists: true };
  }

  /*
   * A pasted bundle often prefixes paths with the workspace folder name
   * (`my-repo/src/app.ts`). Retry without it before falling back to a
   * case-insensitive walk.
   */
  const rootName = rootUri.path.split("/").filter(Boolean).at(-1);

  if (
    rootName != null &&
    segments.length > 1 &&
    segments[0].toLowerCase() === rootName.toLowerCase()
  ) {
    const stripped = vscode.Uri.joinPath(rootUri, ...segments.slice(1));

    if (await isFile(vscode, stripped)) {
      return { uri: stripped, path: segments.slice(1).join("/"), exists: true };
    }
  }

  const caseInsensitive = await resolveCaseInsensitivePath(vscode, rootUri, segments);

  if (caseInsensitive != null) {
    return { ...caseInsensitive, exists: true };
  }

  if (!createMissing) {
    return { error: `File not found: ${segments.join("/")}` };
  }

  return { uri: direct, path: segments.join("/"), exists: false };
}

async function readWorkspaceText(
  vscode: typeof vscodeType,
  uri: vscodeType.Uri,
): Promise<string | undefined> {
  try {
    const document = await vscode.workspace.openTextDocument(uri);

    return document.getText();
  } catch {
    try {
      const bytes = await vscode.workspace.fs.readFile(uri);

      return new TextDecoder().decode(bytes);
    } catch {
      return undefined;
    }
  }
}

function fullTextRange(vscode: typeof vscodeType, text: string): vscodeType.Range {
  const lines = text.split(/\r\n|\r|\n/);
  const lastLine = lines.length - 1;

  return new vscode.Range(
    new vscode.Position(0, 0),
    new vscode.Position(lastLine, lines[lastLine].length),
  );
}

function parentUri(vscode: typeof vscodeType, uri: vscodeType.Uri): vscodeType.Uri {
  return vscode.Uri.joinPath(uri, "..");
}

function isCreationDiff(edit: PatchEdit): boolean {
  if (edit.kind !== "unifiedDiff") {
    return false;
  }

  return (
    edit.patch.oldFileName === "/dev/null" || edit.patch.hunks.every((hunk) => hunk.oldLines === 0)
  );
}

function canCreateMissingFile(edits: PatchEdit[]): boolean {
  return edits.every((edit) => edit.kind === "writeFile" || isCreationDiff(edit));
}

function summarizeEdits(edits: PatchEdit[], replacements: number): string {
  if (edits.some((edit) => edit.kind === "writeFile")) {
    return "full file";
  }

  if (edits.some((edit) => edit.kind === "unifiedDiff")) {
    return "unified diff";
  }

  return `${replacements} replacement${replacements === 1 ? "" : "s"}`;
}

function rawForFailure(edits: PatchEdit[]): string {
  return edits
    .map((edit) => {
      if (edit.kind === "deleteFile") {
        return `Delete File: ${edit.path}`;
      }

      return edit.raw;
    })
    .filter((raw) => raw.trim() !== "")
    .join("\n\n");
}

async function applyParsedEdits(
  vscode: typeof vscodeType,
  rootUri: vscodeType.Uri,
  parsed: ParsedPatchDocument,
  configuration: PatchConfiguration,
): Promise<ApplyOutcome> {
  const groups = new Map<string, PatchEdit[]>();

  for (const edit of parsed.edits) {
    const group = groups.get(edit.path);

    if (group == null) {
      groups.set(edit.path, [edit]);
    } else {
      group.push(edit);
    }
  }

  const outcome: ApplyOutcome = {
    applied: [],
    failures: [],
    replacements: 0,
    parseWarnings: parsed.warnings,
  };

  const pending: AppliedFile[] = [];

  for (const [rawPath, edits] of groups) {
    const deletes = edits.filter((edit) => edit.kind === "deleteFile").length;

    if (deletes > 0 && edits.length > 1) {
      outcome.failures.push({
        path: rawPath,
        reason:
          "A delete block was combined with text edits for the same file. Use either a delete or edits, not both.",
        raw: rawForFailure(edits),
      });
      continue;
    }

    const resolved = await resolveWorkspacePath(
      vscode,
      rootUri,
      rawPath,
      deletes === 0 && canCreateMissingFile(edits),
    );

    if ("error" in resolved) {
      outcome.failures.push({
        path: rawPath,
        reason: resolved.error,
        raw: rawForFailure(edits),
      });
      continue;
    }

    const before = resolved.exists ? await readWorkspaceText(vscode, resolved.uri) : undefined;

    if (resolved.exists && before === undefined) {
      outcome.failures.push({
        path: resolved.path,
        reason: "The file exists but could not be read as text; refusing to overwrite it.",
        raw: rawForFailure(edits),
      });
      continue;
    }

    const isDelete = deletes > 0;

    if (isDelete) {
      if (before == null) {
        outcome.failures.push({
          path: resolved.path,
          reason: "Cannot delete a file that does not exist.",
          raw: rawForFailure(edits),
        });
        continue;
      }

      pending.push({
        uri: resolved.uri,
        path: resolved.path,
        before,
        after: undefined,
        replacements: 1,
        fuzzy: false,
        summary: "deleted",
        warnings: [],
      });

      continue;
    }

    const result = applyEditsToText(before ?? "", edits, applyOptions(configuration));

    if (!result.ok) {
      outcome.failures.push({
        path: resolved.path,
        reason: result.error,
        raw: rawForFailure(edits),
      });
      continue;
    }

    if (before != null && result.text === before) {
      outcome.parseWarnings.push({
        message: `${resolved.path} was already up to date; nothing was written.`,
      });
      continue;
    }

    pending.push({
      uri: resolved.uri,
      path: resolved.path,
      before,
      after: result.text,
      replacements: result.replacements,
      fuzzy: result.fuzzy,
      summary: summarizeEdits(edits, result.replacements),
      warnings: result.warnings,
    });
  }

  if (pending.length === 0) {
    return outcome;
  }

  const modified = pending.filter((file) => file.before !== undefined && file.after !== undefined);
  const created = pending.filter((file) => file.before === undefined);
  const deleted = pending.filter((file) => file.after === undefined);

  if (modified.length > 0) {
    const edit = new vscode.WorkspaceEdit();

    for (const file of modified) {
      edit.replace(file.uri, fullTextRange(vscode, file.before!), file.after!);
    }

    let applied = false;

    try {
      applied = await vscode.workspace.applyEdit(edit);
    } catch (error) {
      outcome.failures.push({
        path: undefined,
        reason: `Could not apply workspace edits: ${
          error instanceof Error ? error.message : String(error)
        }`,
      });
    }

    if (!applied) {
      if (!outcome.failures.some((failure) => failure.reason.startsWith("Could not apply"))) {
        outcome.failures.push({
          path: undefined,
          reason: "The workspace rejected the edit set. No files were written.",
        });
      }

      return outcome;
    }

    if (configuration.saveAfterApply) {
      for (const file of modified) {
        try {
          await vscode.workspace.save(file.uri);
        } catch (error) {
          outcome.parseWarnings.push({
            message: `Applied ${file.path} but could not save it: ${
              error instanceof Error ? error.message : String(error)
            }`,
          });
        }
      }
    }

    for (const file of modified) {
      outcome.applied.push(file);
      outcome.replacements += file.replacements;
    }
  }

  for (const file of created) {
    try {
      await ensureWorkspaceDirectory(vscode, parentUri(vscode, file.uri));
      await vscode.workspace.fs.writeFile(file.uri, new TextEncoder().encode(file.after ?? ""));

      outcome.applied.push(file);
      outcome.replacements += file.replacements;
    } catch (error) {
      outcome.failures.push({
        path: file.path,
        reason: `Could not create the file: ${
          error instanceof Error ? error.message : String(error)
        }`,
      });
    }
  }

  for (const file of deleted) {
    try {
      await vscode.workspace.fs.delete(file.uri, { recursive: false, useTrash: false });

      outcome.applied.push(file);
      outcome.replacements += file.replacements;
    } catch (error) {
      outcome.failures.push({
        path: file.path,
        reason: `Could not delete the file: ${
          error instanceof Error ? error.message : String(error)
        }`,
      });
    }
  }

  return outcome;
}

function descriptionFor(file: AppliedFile): string {
  if (file.before === undefined) {
    return `created (${file.summary})`;
  }

  if (file.after === undefined) {
    return "deleted";
  }

  return file.fuzzy ? `${file.summary}, fuzzy match` : file.summary;
}

function fencedBlock(language: string, content: string): string {
  const longestRun =
    content.match(/`+/g)?.reduce((longest, run) => Math.max(longest, run.length), 0) ?? 0;
  const fence = "`".repeat(Math.max(3, longestRun + 1));

  return `${fence}${language}\n${content.replace(/\s+$/, "")}\n${fence}`;
}

function formatReport(outcome: ApplyOutcome): string {
  const lines: string[] = ["# Chat patch report", ""];
  const appliedCount = outcome.applied.length;

  if (appliedCount === 0 && outcome.failures.length === 0) {
    lines.push("No edits were found in the pasted text.");
  } else {
    lines.push(
      appliedCount > 0
        ? `Applied ${outcome.replacements} edit(s) to ${appliedCount} file(s)` +
            (outcome.failures.length > 0 ? `; ${outcome.failures.length} failed.` : ".")
        : `No edits were applied; ${outcome.failures.length} failed.`,
    );
  }

  if (outcome.applied.length > 0) {
    lines.push("", "## Applied");

    for (const file of outcome.applied) {
      lines.push(`- \`${file.path}\` — ${descriptionFor(file)}`);
    }
  }

  const warnings = [
    ...outcome.parseWarnings.map((warning) => warning.message),
    ...outcome.applied.flatMap((file) =>
      file.warnings.map((warning) => `${file.path}: ${warning}`),
    ),
  ];

  if (warnings.length > 0) {
    lines.push("", "## Warnings");

    for (const warning of warnings) {
      lines.push(`- ${warning}`);
    }
  }

  if (outcome.failures.length > 0) {
    lines.push("", "## Failed");

    for (const failure of outcome.failures) {
      lines.push("", `### \`${failure.path ?? "(unknown file)"}\``, "", failure.reason);

      if (failure.raw != null && failure.raw.trim() !== "") {
        lines.push("", fencedBlock("text", failure.raw));
      }
    }

    lines.push(
      "",
      "Re-read the current file(s) above and reply with corrected SEARCH/REPLACE blocks " +
        "only for the failed paths.",
    );
  }

  return `${lines.join("\n")}\n`;
}

function formatPreview(parsed: ParsedPatchDocument): string {
  const groups = new Map<string, PatchEdit[]>();

  for (const edit of parsed.edits) {
    const group = groups.get(edit.path);

    if (group == null) {
      groups.set(edit.path, [edit]);
    } else {
      group.push(edit);
    }
  }

  const lines = [
    "# Chat patch preview",
    "",
    `${parsed.edits.length} edit(s) across ${groups.size} file(s).`,
    "",
  ];

  for (const [path, edits] of groups) {
    const kinds = new Set(edits.map((edit) => edit.kind));
    const kind = kinds.has("writeFile")
      ? "full file"
      : kinds.has("unifiedDiff")
        ? "unified diff"
        : kinds.has("deleteFile")
          ? "delete"
          : "search/replace";

    lines.push(`## ${path}`, "", `${edits.length} block(s) · ${kind}`, "");

    for (const edit of edits) {
      lines.push(fencedBlock("text", edit.raw), "");
    }
  }

  if (parsed.warnings.length > 0) {
    lines.push("## Warnings", "");

    for (const warning of parsed.warnings) {
      lines.push(`- ${warning.message}`);
    }
  }

  return `${lines.join("\n")}\n`;
}

async function undoAppliedFiles(vscode: typeof vscodeType, files: AppliedFile[]): Promise<boolean> {
  const replacements: Array<{ file: AppliedFile; current: string }> = [];
  const creates: AppliedFile[] = [];
  const deletes: AppliedFile[] = [];

  for (const file of files) {
    if (file.before === undefined) {
      deletes.push(file);
      continue;
    }

    const current = await readWorkspaceText(vscode, file.uri);

    if (current === undefined) {
      creates.push(file);
    } else {
      replacements.push({ file, current });
    }
  }

  if (replacements.length > 0) {
    const edit = new vscode.WorkspaceEdit();

    for (const { file, current } of replacements) {
      edit.replace(file.uri, fullTextRange(vscode, current), file.before!);
    }

    let applied = false;

    try {
      applied = await vscode.workspace.applyEdit(edit);
    } catch (error) {
      void vscode.window.showErrorMessage(
        `Chat Patch: could not undo: ${error instanceof Error ? error.message : String(error)}`,
      );

      return false;
    }

    if (!applied) {
      void vscode.window.showErrorMessage(
        "Chat Patch: the workspace rejected the undo edit. No files were reverted.",
      );

      return false;
    }

    for (const { file } of replacements) {
      try {
        await vscode.workspace.save(file.uri);
      } catch {
        // Saving is best effort; the buffer still has the reverted content.
      }
    }
  }

  for (const file of creates) {
    try {
      await ensureWorkspaceDirectory(vscode, parentUri(vscode, file.uri));
      await vscode.workspace.fs.writeFile(file.uri, new TextEncoder().encode(file.before ?? ""));
    } catch (error) {
      void vscode.window.showErrorMessage(
        `Chat Patch: could not restore ${file.path}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );

      return false;
    }
  }

  for (const file of deletes) {
    try {
      await vscode.workspace.fs.delete(file.uri, { recursive: false, useTrash: false });
    } catch (error) {
      if (!(await isFile(vscode, file.uri))) {
        continue;
      }

      void vscode.window.showErrorMessage(
        `Chat Patch: could not remove ${file.path}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );

      return false;
    }
  }

  return true;
}

export default {
  id: "patch",

  async activate(context: ExtensionContext): Promise<vscodeType.Disposable | void> {
    const { vscode, outputChannel, workspaceRootUri } = context;

    let lastApplied: AppliedFile[] | undefined;
    let lastReport: string | undefined;
    let applying = false;

    await contributeExtensionManifest({
      id: "patch",
      displayName: "Dataverse IDE Patch",
      description:
        "Apply targeted SEARCH/REPLACE, diff, or full-file edits pasted from an external chat.",
      commands: [
        {
          command: COMMAND_APPLY_CLIPBOARD,
          title: "Chat Patch: Apply from Clipboard",
        },
        {
          command: COMMAND_APPLY_EDITOR,
          title: "Chat Patch: Apply from Active Editor",
        },
        {
          command: COMMAND_PREVIEW_CLIPBOARD,
          title: "Chat Patch: Preview Clipboard",
        },
        {
          command: COMMAND_COPY_PROMPT,
          title: "Chat Patch: Copy Chat Instructions",
        },
        {
          command: COMMAND_COPY_REPORT,
          title: "Chat Patch: Copy Last Report",
        },
        {
          command: COMMAND_UNDO,
          title: "Chat Patch: Undo Last Apply",
        },
        {
          command: COMMAND_NEW_BUFFER,
          title: "Chat Patch: New Patch Buffer",
        },
      ],
      keybindings: [
        {
          command: COMMAND_APPLY_CLIPBOARD,
          key: "ctrl+alt+v",
          mac: "cmd+alt+v",
        },
      ],
      configuration: {
        title: "Dataverse IDE Patch",
        properties: {
          [`${CONFIG_SECTION}.${SETTING_CONFIRM}`]: {
            type: "boolean",
            default: false,
            scope: "window",
            markdownDescription:
              "Show a confirmation dialog before applying a patch. Leave off for the fast " +
              "clipboard workflow; `Chat Patch: Undo Last Apply` is the safety net.",
          },
          [`${CONFIG_SECTION}.${SETTING_FUZZY}`]: {
            type: "boolean",
            default: true,
            scope: "window",
            markdownDescription:
              "If SEARCH text is not found exactly, retry with whitespace-insensitive matching. " +
              "Fuzzy matches are called out in the report.",
          },
          [`${CONFIG_SECTION}.${SETTING_ALLOW_AMBIGUOUS}`]: {
            type: "boolean",
            default: false,
            scope: "window",
            markdownDescription:
              "When SEARCH text matches more than one place, apply the first match instead of " +
              "failing. Off by default so a too-short search block cannot edit the wrong spot.",
          },
          [`${CONFIG_SECTION}.${SETTING_STRIP_LINE_NUMBERS}`]: {
            type: "boolean",
            default: true,
            scope: "window",
            markdownDescription:
              "Strip `12 | code` line-number prefixes from SEARCH/REPLACE blocks, so a bundle " +
              "flattened with `dataverseIde.flatten.lineNumbers` can still be patched.",
          },
          [`${CONFIG_SECTION}.${SETTING_SAVE_AFTER_APPLY}`]: {
            type: "boolean",
            default: true,
            scope: "window",
            markdownDescription:
              "Save changed files after applying so the edits are on disk immediately. " +
              "Edits are still undoable from the editor when this is off.",
          },
        },
      },
      readme: true,
    });

    async function copyReport(): Promise<void> {
      if (lastReport == null) {
        void vscode.window.showInformationMessage(
          "Chat Patch: there is no report yet. Apply a patch first.",
        );

        return;
      }

      await vscode.env.clipboard.writeText(lastReport);
      void vscode.window.showInformationMessage(
        "Chat Patch: report copied. Paste it into the chat to fix failed edits.",
      );
    }

    async function undoLastApply(): Promise<void> {
      if (lastApplied == null || lastApplied.length === 0) {
        void vscode.window.showInformationMessage("Chat Patch: there is no applied patch to undo.");

        return;
      }

      const changedSince: string[] = [];

      for (const file of lastApplied) {
        const current = await readWorkspaceText(vscode, file.uri);

        if (
          (file.after === undefined && current !== undefined) ||
          (file.after !== undefined && current !== file.after)
        ) {
          changedSince.push(file.path);
        }
      }

      if (changedSince.length > 0) {
        const choice = await vscode.window.showWarningMessage(
          `Chat Patch: these files changed after the patch was applied:\n\n${changedSince.join("\n")}` +
            "\n\nUndo anyway?",
          { modal: true },
          "Undo Anyway",
        );

        if (choice !== "Undo Anyway") {
          return;
        }
      }

      const filesToUndo = [...lastApplied];

      if (!(await undoAppliedFiles(vscode, filesToUndo))) {
        return;
      }

      lastApplied = undefined;
      outputChannel.appendLine(`[patch] reverted ${filesToUndo.length} file(s).`);

      void vscode.window.showInformationMessage(
        `Chat Patch: reverted ${filesToUndo.length} file(s).`,
      );
    }

    async function applyText(text: string, sourceLabel: string): Promise<void> {
      if (applying) {
        void vscode.window.showWarningMessage("Chat Patch: another patch is still being applied.");

        return;
      }

      applying = true;

      try {
        const configuration = readConfiguration(vscode, workspaceRootUri);
        const parsed = parsePatchDocument(text);

        for (const warning of parsed.warnings) {
          outputChannel.appendLine(`[patch] ${sourceLabel}: ${warning.message}`);
        }

        if (parsed.edits.length === 0) {
          lastReport = formatReport({
            applied: [],
            failures: [],
            replacements: 0,
            parseWarnings: parsed.warnings,
          });

          const choice = await vscode.window.showWarningMessage(
            "Chat Patch: no patch blocks found. Use `### File: path` plus SEARCH/REPLACE blocks, " +
              "a diff fence, or a full-file block.",
            "Copy Instructions",
          );

          if (choice === "Copy Instructions") {
            await vscode.env.clipboard.writeText(PATCH_PROMPT);
          }

          return;
        }

        if (configuration.confirmApply) {
          const paths = new Set(parsed.edits.map((edit) => edit.path));
          const choice = await vscode.window.showWarningMessage(
            `Chat Patch: apply ${parsed.edits.length} edit(s) to ${paths.size} file(s)?`,
            { modal: true },
            "Apply",
          );

          if (choice !== "Apply") {
            return;
          }
        }

        const outcome = await applyParsedEdits(vscode, workspaceRootUri, parsed, configuration);

        lastReport = formatReport(outcome);

        for (const file of outcome.applied) {
          outputChannel.appendLine(`[patch] ${file.path}: ${descriptionFor(file)}`);
        }

        for (const failure of outcome.failures) {
          outputChannel.appendLine(
            `[patch] failed ${failure.path ?? "(unknown file)"}: ${failure.reason}`,
          );
        }

        if (outcome.applied.length > 0) {
          lastApplied = outcome.applied;
        }

        const actions: string[] = [];

        if (outcome.applied.length > 0) {
          actions.push("Undo");
        }

        if (
          outcome.failures.length > 0 ||
          outcome.applied.length > 0 ||
          outcome.parseWarnings.length > 0
        ) {
          actions.push("Copy Report");
        }

        let choice: string | undefined;

        if (outcome.failures.length > 0) {
          choice = await vscode.window.showWarningMessage(
            `Chat Patch: applied ${outcome.applied.length} file(s); ${outcome.failures.length} failed.`,
            ...actions,
          );
        } else if (outcome.applied.length === 0) {
          choice = await vscode.window.showWarningMessage(
            "Chat Patch: nothing was applied (the files were already up to date or no edits matched).",
            ...actions,
          );
        } else {
          choice = await vscode.window.showInformationMessage(
            `Chat Patch: applied ${outcome.replacements} edit(s) to ${outcome.applied.length} file(s).`,
            ...actions,
          );
        }

        if (choice === "Undo") {
          await undoLastApply();
        } else if (choice === "Copy Report") {
          await copyReport();
        }
      } finally {
        applying = false;
      }
    }

    async function applyFromClipboard(): Promise<void> {
      let text: string;

      try {
        text = await vscode.env.clipboard.readText();
      } catch (error) {
        const choice = await vscode.window.showWarningMessage(
          `Chat Patch: could not read the clipboard (${
            error instanceof Error ? error.message : String(error)
          }). Paste the reply into an editor instead.`,
          "New Patch Buffer",
        );

        if (choice === "New Patch Buffer") {
          await vscode.commands.executeCommand(COMMAND_NEW_BUFFER);
        }

        return;
      }

      if (text.trim() === "") {
        const choice = await vscode.window.showWarningMessage(
          "Chat Patch: the clipboard is empty, or the browser denied clipboard access. " +
            "Paste the reply into an editor and use `Chat Patch: Apply from Active Editor`.",
          "New Patch Buffer",
        );

        if (choice === "New Patch Buffer") {
          await vscode.commands.executeCommand(COMMAND_NEW_BUFFER);
        }

        return;
      }

      await applyText(text, "clipboard");
    }

    async function previewFromClipboard(): Promise<void> {
      let text: string;

      try {
        text = await vscode.env.clipboard.readText();
      } catch (error) {
        void vscode.window.showWarningMessage(
          `Chat Patch: could not read the clipboard: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );

        return;
      }

      const parsed = parsePatchDocument(text);

      if (parsed.edits.length === 0) {
        void vscode.window.showWarningMessage(
          "Chat Patch: no patch blocks found in the clipboard.",
        );

        return;
      }

      const document = await vscode.workspace.openTextDocument({
        content: formatPreview(parsed),
        language: "markdown",
      });

      await vscode.window.showTextDocument(document, { preview: true });
    }

    async function applyFromEditor(): Promise<void> {
      const editor = vscode.window.activeTextEditor;

      if (editor == null) {
        void vscode.window.showWarningMessage(
          "Chat Patch: open or paste the chat reply into an editor first.",
        );

        return;
      }

      const text = editor.document.getText();

      if (text.trim() === "") {
        void vscode.window.showWarningMessage("Chat Patch: the active editor is empty.");
        return;
      }

      await applyText(
        text,
        `editor:${vscode.workspace.asRelativePath(editor.document.uri, false)}`,
      );
    }

    async function newPatchBuffer(): Promise<void> {
      const document = await vscode.workspace.openTextDocument({
        content: "",
        language: "markdown",
      });

      await vscode.window.showTextDocument(document);
    }

    const disposables: vscodeType.Disposable[] = [
      vscode.commands.registerCommand(COMMAND_APPLY_CLIPBOARD, applyFromClipboard),
      vscode.commands.registerCommand(COMMAND_APPLY_EDITOR, applyFromEditor),
      vscode.commands.registerCommand(COMMAND_PREVIEW_CLIPBOARD, previewFromClipboard),
      vscode.commands.registerCommand(COMMAND_COPY_PROMPT, async () => {
        await vscode.env.clipboard.writeText(PATCH_PROMPT);
        void vscode.window.showInformationMessage(
          "Chat Patch: instructions copied. Paste them into the chat before asking for changes.",
        );
      }),
      vscode.commands.registerCommand(COMMAND_COPY_REPORT, copyReport),
      vscode.commands.registerCommand(COMMAND_UNDO, undoLastApply),
      vscode.commands.registerCommand(COMMAND_NEW_BUFFER, newPatchBuffer),
    ];

    outputChannel.appendLine("[patch] extension activated.");

    return {
      dispose() {
        for (const disposable of disposables) {
          disposable.dispose();
        }
      },
    };
  },
} satisfies IdeExtension;
