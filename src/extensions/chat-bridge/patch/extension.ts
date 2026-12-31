import type * as vscodeType from "vscode";

import { createTwoFilesPatch, diffLines } from "diff";

import { contributeExtensionManifest } from "../../api.js";

import { applyEditsToText, type ApplyOptions } from "./apply.js";

import { analyzeFullFileReplacement, countFileLines } from "./guard.js";

import {
  cleanPathCandidate,
  parsePatchDocument,
  type ParsedPatchDocument,
  type PatchEdit,
  type PatchWarning,
} from "./parse.js";

import {
  DEFAULT_REPLY_FORMAT,
  normalizeReplyFormat,
  PATCH_REPLY_FORMATS,
  type PatchReplyFormat,
} from "./prompt.js";

import { buildBridgeInstructions } from "../bridge/instructions.js";

import { ensureWorkspaceDirectory } from "../../../workspace/workspaceFs.js";
import { openDB } from "../../../util/db.js";

import { forgetKnownFile, hasExternalChange, recordKnownFile } from "../freshness.js";

import type { ExtensionContext, IdeExtension } from "../../api.js";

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
const SETTING_REPLY_FORMAT = "replyFormat";
const SETTING_GUARD_FULL_FILES = "guardFullFiles";
const SETTING_GUARD_SHRINK_PERCENT = "guardShrinkPercent";
const SETTING_EXTERNAL_CHANGE_GUARD = "externalChangeGuard";

const COMMAND_APPLY_CLIPBOARD = "dataverseIde.patch.applyClipboard";
const COMMAND_APPLY_SELECTED = "dataverseIde.patch.applySelected";
const COMMAND_APPLY_EDITOR = "dataverseIde.patch.applyEditor";
const COMMAND_PREVIEW_CLIPBOARD = "dataverseIde.patch.previewClipboard";
const COMMAND_COPY_REPORT = "dataverseIde.patch.copyReport";
const COMMAND_UNDO = "dataverseIde.patch.undo";
const COMMAND_REDO = "dataverseIde.patch.redo";
const COMMAND_HISTORY = "dataverseIde.patch.history";
const COMMAND_NEW_BUFFER = "dataverseIde.patch.newBuffer";

const MAX_HISTORY_BATCHES = 20;
const MAX_HISTORY_SERIALIZED = 4_000_000;
const MAX_PREVIEW_DIFF_LINES = 600;

const PATCH_HISTORY_DB = "dataverse-ide-patch";
const PATCH_HISTORY_STORE = "history";

type PatchConfiguration = {
  confirmApply: boolean;
  fuzzyMatch: boolean;
  allowAmbiguous: boolean;
  stripLineNumbers: boolean;
  saveAfterApply: boolean;
  replyFormat: PatchReplyFormat;
  guardFullFiles: boolean;
  guardShrinkPercent: number;
  externalChangeGuard: boolean;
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
    replyFormat: normalizeReplyFormat(
      config.get<unknown>(SETTING_REPLY_FORMAT, DEFAULT_REPLY_FORMAT),
    ),
    guardFullFiles: config.get<boolean>(SETTING_GUARD_FULL_FILES, true),
    guardShrinkPercent: config.get<number>(SETTING_GUARD_SHRINK_PERCENT, 20),
    externalChangeGuard: config.get<boolean>(SETTING_EXTERNAL_CHANGE_GUARD, false),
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

type ApplyPlan = {
  pending: AppliedFile[];
  failures: PatchFailure[];
  warnings: PatchWarning[];
};

/**
 * Resolve paths, read the current files, and apply every edit in memory. No
 * workspace files are changed here; the plan is used by the guard, preview,
 * file picker, and commit step.
 */
async function buildApplyPlan(
  vscode: typeof vscodeType,
  rootUri: vscodeType.Uri,
  parsed: ParsedPatchDocument,
  configuration: PatchConfiguration,
): Promise<ApplyPlan> {
  const groups = new Map<string, PatchEdit[]>();

  for (const edit of parsed.edits) {
    const group = groups.get(edit.path);

    if (group == null) {
      groups.set(edit.path, [edit]);
    } else {
      group.push(edit);
    }
  }

  const plan: ApplyPlan = {
    pending: [],
    failures: [],
    warnings: [...parsed.warnings],
  };

  for (const [rawPath, edits] of groups) {
    const deletes = edits.filter((edit) => edit.kind === "deleteFile").length;

    if (deletes > 0 && edits.length > 1) {
      plan.failures.push({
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
      plan.failures.push({
        path: rawPath,
        reason: resolved.error,
        raw: rawForFailure(edits),
      });
      continue;
    }

    const before = resolved.exists ? await readWorkspaceText(vscode, resolved.uri) : undefined;

    if (resolved.exists && before === undefined) {
      plan.failures.push({
        path: resolved.path,
        reason: "The file exists but could not be read as text; refusing to overwrite it.",
        raw: rawForFailure(edits),
      });
      continue;
    }

    if (
      configuration.externalChangeGuard &&
      before != null &&
      hasExternalChange(resolved.path, before)
    ) {
      plan.warnings.push({
        message:
          `${resolved.path} changed outside Chat Bridge since it was last fully read or applied; ` +
          "the chat may be working from an older version.",
      });
    }

    const isDelete = deletes > 0;

    if (isDelete) {
      if (before == null) {
        plan.failures.push({
          path: resolved.path,
          reason: "Cannot delete a file that does not exist.",
          raw: rawForFailure(edits),
        });
        continue;
      }

      plan.pending.push({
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
      plan.failures.push({
        path: resolved.path,
        reason: result.error,
        raw: rawForFailure(edits),
      });
      continue;
    }

    if (before != null && result.text === before) {
      plan.warnings.push({
        message: `${resolved.path} was already up to date; nothing was written.`,
        kind: "info",
      });
      continue;
    }

    plan.pending.push({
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

  return plan;
}

/**
 * Write a previously built plan. Files are re-checked first so a preview or
 * file picker cannot commit edits against content that has since changed.
 */
async function commitApplyPlan(
  vscode: typeof vscodeType,
  plan: ApplyPlan,
  configuration: PatchConfiguration,
): Promise<ApplyOutcome> {
  const outcome: ApplyOutcome = {
    applied: [],
    failures: [...plan.failures],
    replacements: 0,
    parseWarnings: [...plan.warnings],
  };

  const pending: AppliedFile[] = [];

  for (const file of plan.pending) {
    const current = await readWorkspaceText(vscode, file.uri);

    if (file.before === undefined) {
      if (current !== undefined) {
        outcome.failures.push({
          path: file.path,
          reason: "The file was created after the preview; re-run the patch to include it.",
        });
        continue;
      }
    } else if (current !== file.before) {
      outcome.failures.push({
        path: file.path,
        reason: "The file changed after the preview; re-run the patch against the current content.",
      });
      continue;
    }

    pending.push(file);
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
      recordKnownFile(file.path, file.after ?? "");
    }
  }

  for (const file of created) {
    try {
      await ensureWorkspaceDirectory(vscode, parentUri(vscode, file.uri));
      await vscode.workspace.fs.writeFile(file.uri, new TextEncoder().encode(file.after ?? ""));

      outcome.applied.push(file);
      outcome.replacements += file.replacements;
      recordKnownFile(file.path, file.after ?? "");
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
      forgetKnownFile(file.path);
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

function planForFiles(plan: ApplyPlan, files: AppliedFile[]): ApplyPlan {
  return { ...plan, pending: files };
}

function lineStats(
  before: string | undefined,
  after: string | undefined,
): { added: number; removed: number } {
  let added = 0;
  let removed = 0;

  for (const change of diffLines(before ?? "", after ?? "")) {
    if (change.added) {
      added += change.count;
    } else if (change.removed) {
      removed += change.count;
    }
  }

  return { added, removed };
}

const MAX_NOTIFICATION_FILES = 8;

/*
 * Workbench notifications flatten newlines to spaces before rendering, so
 * `\n` cannot create file rows in the toast. Legacy notification links are
 * rendered as anchors; a zero-width command link styled as a block element in
 * src/style.css gives us a reliable line break without changing the message
 * text shown to the user.
 */
const NOTIFICATION_LINE_BREAK = "[\u200b](command:dataverseIde.chatBridge.notificationLineBreak)";

function formatNotificationFiles(files: AppliedFile[]): string {
  if (files.length === 0) {
    return "";
  }

  const lines = files.slice(0, MAX_NOTIFICATION_FILES).map((file) => {
    const kind = file.before === undefined ? "A" : file.after === undefined ? "D" : "M";
    const stats = lineStats(file.before, file.after);

    return `${kind} ${file.path} (+${stats.added} −${stats.removed})`;
  });

  if (files.length > MAX_NOTIFICATION_FILES) {
    lines.push(`… and ${files.length - MAX_NOTIFICATION_FILES} more file(s)`);
  }

  return lines.join(NOTIFICATION_LINE_BREAK);
}

function formatNotificationTotals(files: AppliedFile[]): string {
  let added = 0;
  let removed = 0;

  for (const file of files) {
    const stats = lineStats(file.before, file.after);
    added += stats.added;
    removed += stats.removed;
  }

  return `+${added} −${removed}`;
}

type GuardFinding = {
  file: AppliedFile;
  oldLines: number;
  newLines: number;
  retainedPercent?: number;
  reasons: string[];
};

function guardFindings(files: AppliedFile[], configuration: PatchConfiguration): GuardFinding[] {
  if (!configuration.guardFullFiles) {
    return [];
  }

  const findings: GuardFinding[] = [];

  for (const file of files) {
    if (file.summary !== "full file") {
      continue;
    }

    const analysis = analyzeFullFileReplacement(
      file.before,
      file.after ?? "",
      configuration.guardShrinkPercent,
    );

    if (analysis.reasons.length > 0) {
      findings.push({ file, ...analysis });
    }
  }

  return findings;
}

function formatGuardFindings(findings: GuardFinding[]): string {
  return findings
    .map((finding) => {
      const size =
        finding.oldLines === 0
          ? `${finding.newLines} new lines`
          : `${finding.oldLines} → ${finding.newLines} lines`;

      return `- \`${finding.file.path}\` (${size}): ${finding.reasons.join("; ")}`;
    })
    .join("\n");
}

async function confirmGuardedFiles(
  vscode: typeof vscodeType,
  findings: GuardFinding[],
): Promise<"apply" | "preview" | "cancel"> {
  if (findings.length === 0) {
    return "apply";
  }

  const choice = await vscode.window.showWarningMessage(
    "Chat Bridge: full-file safety check\n\n" +
      formatGuardFindings(findings) +
      "\n\nThese are complete-file replacements. Apply them anyway?",
    { modal: true },
    "Apply Anyway",
    "Preview Changes",
  );

  if (choice === "Apply Anyway") {
    return "apply";
  }

  if (choice === "Preview Changes") {
    return "preview";
  }

  return "cancel";
}

function previewMode(file: AppliedFile): "new file" | "deleted" | "modified" {
  if (file.before === undefined) {
    return "new file";
  }

  if (file.after === undefined) {
    return "deleted";
  }

  return "modified";
}

function buildPreviewDocument(plan: ApplyPlan, findings: GuardFinding[]): string {
  const lines: string[] = [
    "# Chat patch preview",
    "",
    "Preview only — no workspace files were written.",
    "",
  ];

  let totalAdded = 0;
  let totalRemoved = 0;

  for (const file of plan.pending) {
    const stats = lineStats(file.before, file.after);
    totalAdded += stats.added;
    totalRemoved += stats.removed;
  }

  lines.push(
    `${plan.pending.length} file(s) · +${totalAdded} −${totalRemoved} line(s)` +
      (plan.failures.length > 0 ? ` · ${plan.failures.length} failed` : ""),
    "",
  );

  if (findings.length > 0) {
    lines.push("## Safety warnings", "", formatGuardFindings(findings), "");
  }

  for (const file of plan.pending) {
    const stats = lineStats(file.before, file.after);
    const oldLines = file.before === undefined ? 0 : countFileLines(file.before);
    const newLines = file.after === undefined ? 0 : countFileLines(file.after);
    const size = oldLines === 0 ? `${newLines} lines` : `${oldLines} → ${newLines} lines`;

    lines.push(
      `## \`${file.path}\` — ${previewMode(file)} · ${size} · +${stats.added} −${stats.removed}`,
      "",
    );

    let diff = createTwoFilesPatch(
      `a/${file.path}`,
      `b/${file.path}`,
      file.before ?? "",
      file.after ?? "",
      "",
      "",
      { context: 3 },
    ).trimEnd();
    const diffLinesArray = diff.split("\n");

    if (diffLinesArray.length > MAX_PREVIEW_DIFF_LINES) {
      const remaining = diffLinesArray.length - MAX_PREVIEW_DIFF_LINES;
      diff =
        diffLinesArray.slice(0, MAX_PREVIEW_DIFF_LINES).join("\n") +
        `\n... (${remaining} diff line(s) omitted; apply the patch or open the file for the rest)`;
    }

    lines.push(fencedBlock("diff", diff), "");
  }

  if (plan.failures.length > 0) {
    lines.push("## Failed", "");

    for (const failure of plan.failures) {
      lines.push(`### \`${failure.path ?? "(unknown file)"}\``, "", failure.reason);

      if (failure.raw != null && failure.raw.trim() !== "") {
        lines.push("", fencedBlock("text", failure.raw));
      }

      lines.push("");
    }
  }

  if (plan.warnings.length > 0) {
    lines.push("## Warnings", "");

    for (const warning of plan.warnings) {
      lines.push(`- ${warning.message}`);
    }

    lines.push("");
  }

  lines.push(
    "## Next",
    "",
    "- Apply everything: `Chat Bridge: Apply from Clipboard`.",
    "- Apply a subset: `Chat Bridge: Apply Selected Files from Clipboard`.",
  );

  return `${lines.join("\n")}\n`;
}

async function showPreview(
  vscode: typeof vscodeType,
  plan: ApplyPlan,
  findings: GuardFinding[],
): Promise<void> {
  const document = await vscode.workspace.openTextDocument({
    content: buildPreviewDocument(plan, findings),
    language: "markdown",
  });

  await vscode.window.showTextDocument(document, { preview: true });
}

type PlannedPick = vscodeType.QuickPickItem & {
  file: AppliedFile;
};

async function selectPlannedFiles(
  vscode: typeof vscodeType,
  plan: ApplyPlan,
  configuration: PatchConfiguration,
): Promise<AppliedFile[] | undefined> {
  const findings = new Map(
    guardFindings(plan.pending, configuration).map((finding) => [
      finding.file.path,
      finding.reasons.join("; "),
    ]),
  );

  const items: PlannedPick[] = plan.pending.map((file) => {
    const stats = lineStats(file.before, file.after);
    const guard = findings.get(file.path);

    return {
      label: file.path,
      description: `${previewMode(file)} · +${stats.added} −${stats.removed}`,
      detail: guard != null ? `⚠ ${guard}` : descriptionFor(file),
      file,
      picked: true,
    };
  });

  const picked = await vscode.window.showQuickPick(items, {
    canPickMany: true,
    title: "Chat Bridge: choose files to apply",
    placeHolder: "Uncheck any file you do not want to write.",
  });

  return picked?.map((item) => item.file);
}

function fencedBlock(language: string, content: string): string {
  const longestRun =
    content.match(/`+/g)?.reduce((longest, run) => Math.max(longest, run.length), 0) ?? 0;
  const fence = "`".repeat(Math.max(3, longestRun + 1));

  return `${fence}${language}\n${content.replace(/\s+$/, "")}\n${fence}`;
}

function normalizeFailedFilePath(
  raw: string | undefined,
  stripDiffPrefix = false,
): string | undefined {
  if (raw == null) {
    return undefined;
  }

  let value = raw
    .trim()
    .replace(/\t.*$/, "")
    .replace(/^["']|["']$/g, "");

  if (value === "" || value === "/dev/null") {
    return undefined;
  }

  if (stripDiffPrefix) {
    value = value.replace(/^[ab]\//, "");
  }

  const path = cleanPathCandidate(value, true);

  return path == null || path === "/dev/null" ? undefined : path;
}

/*
 * Best-effort path extraction from raw patch fragments in parse warnings, so
 * "Copy Report + Context" can include the current file contents even when no
 * edit was produced.
 */
function extractPathsFromWarnings(warnings: PatchWarning[]): string[] {
  const paths: string[] = [];
  const seen = new Set<string>();
  const add = (raw: string | undefined, stripDiffPrefix = false): void => {
    const path = normalizeFailedFilePath(raw, stripDiffPrefix);

    if (path == null) {
      return;
    }

    const key = path.toLowerCase();

    if (!seen.has(key)) {
      seen.add(key);
      paths.push(path);
    }
  };

  for (const warning of warnings) {
    if (warning.raw == null) {
      continue;
    }

    for (const line of warning.raw.split(/\r?\n/)) {
      const gitHeader = /^\s*diff --git\s+a\/(\S+)\s+b\/(\S+)/.exec(line);

      if (gitHeader != null) {
        add(gitHeader[1]);
        add(gitHeader[2]);
        continue;
      }

      const oldFile = /^\s*---\s+(.+)$/.exec(line);

      if (oldFile != null) {
        add(oldFile[1], true);
        continue;
      }

      const newFile = /^\s*\+\+\+\s+(.+)$/.exec(line);

      if (newFile != null) {
        add(newFile[1], true);
        continue;
      }

      const marker =
        /^\s*(?:#{1,6}\s+)?(?:\*\*|__)?(?:delete\s+file|file(?:\s*name)?|path)(?:\*\*|__)?\s*:\s*(.+?)\s*$/i.exec(
          line,
        );

      if (marker != null) {
        add(marker[1]);
        continue;
      }

      const banner = /^\s*={3,}\s*FILE\s*:\s*(.+?)\s*={3,}\s*$/i.exec(line);

      if (banner != null) {
        add(banner[1]);
        continue;
      }

      const codex = /^\s*\*\*\*\s+(?:Add|Update|Delete)\s+File:\s*(.+?)\s*$/i.exec(line);

      if (codex != null) {
        add(codex[1]);
        continue;
      }

      const xml = /<file_path>\s*([^<]*?)\s*<\/file_path>/i.exec(line);

      if (xml != null) {
        add(xml[1]);
      }
    }
  }

  return paths;
}

function failedPathsFromOutcome(outcome: ApplyOutcome): string[] {
  const paths: string[] = [];
  const seen = new Set<string>();
  const add = (path: string | undefined): void => {
    if (path == null || path.trim() === "") {
      return;
    }

    const key = path.toLowerCase();

    if (!seen.has(key)) {
      seen.add(key);
      paths.push(path);
    }
  };

  for (const failure of outcome.failures) {
    add(failure.path);

    for (const path of extractPathsFromWarnings([{ message: failure.reason, raw: failure.raw }])) {
      add(path);
    }
  }

  return paths;
}

function formatReport(outcome: ApplyOutcome): string {
  const lines: string[] = ["# Chat patch report", ""];
  const appliedCount = outcome.applied.length;
  const hasParseIssues = outcome.parseWarnings.length > 0;

  if (appliedCount === 0 && outcome.failures.length === 0) {
    lines.push(
      hasParseIssues
        ? `No edits were applied; ${outcome.parseWarnings.length} patch issue(s) found while parsing.`
        : "No edits were found in the pasted text.",
    );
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

  if (outcome.parseWarnings.length > 0) {
    const heading =
      appliedCount === 0 && outcome.failures.length === 0 && hasParseIssues
        ? "## Errors"
        : "## Warnings";

    lines.push("", heading);

    for (const warning of outcome.parseWarnings) {
      lines.push(`- ${warning.message}`);

      if (warning.raw != null && warning.raw.trim() !== "") {
        lines.push("", fencedBlock("text", warning.raw));
      }
    }
  }

  const appliedWarnings = outcome.applied.flatMap((file) =>
    file.warnings.map((warning) => `\`${file.path}\`: ${warning}`),
  );

  if (appliedWarnings.length > 0) {
    if (outcome.parseWarnings.length === 0) {
      lines.push("", "## Warnings");
    }

    for (const warning of appliedWarnings) {
      lines.push(`- ${warning}`);
    }
  }

  if (appliedCount === 0 && outcome.failures.length === 0) {
    lines.push(
      "",
      hasParseIssues
        ? "Fix the issue(s) above and resend the patch, or ask the chat to resend the change " +
            "as complete files (or a unified diff for files too large to reproduce)."
        : "No block was applied. Ask the chat to resend the change as complete files (or a " +
            "unified diff for files too large to reproduce), or run " +
            "`Chat Bridge: Copy Chat Instructions` and paste the instructions before asking again.",
    );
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
      "Re-read the current file(s) above and reply with complete replacement files (or a " +
        "unified diff when a file is too large to reproduce) only for the failed paths.",
    );
  }

  return `${lines.join("\n")}\n`;
}

/**
 * Restore a batch of applied files to their "before" state (undo) or "after"
 * state (redo).
 */
async function restoreAppliedFiles(
  vscode: typeof vscodeType,
  files: AppliedFile[],
  target: "before" | "after",
): Promise<boolean> {
  const replacements: Array<{ file: AppliedFile; current: string; content: string }> = [];
  const creates: Array<{ file: AppliedFile; content: string }> = [];
  const deletes: AppliedFile[] = [];

  for (const file of files) {
    const content = target === "before" ? file.before : file.after;
    const current = await readWorkspaceText(vscode, file.uri);

    if (content === undefined) {
      if (current !== undefined) {
        deletes.push(file);
      }

      continue;
    }

    if (current === undefined) {
      creates.push({ file, content });
    } else {
      replacements.push({ file, current, content });
    }
  }

  if (replacements.length > 0) {
    const edit = new vscode.WorkspaceEdit();

    for (const { file, current, content } of replacements) {
      edit.replace(file.uri, fullTextRange(vscode, current), content);
    }

    let applied = false;

    try {
      applied = await vscode.workspace.applyEdit(edit);
    } catch (error) {
      void vscode.window.showErrorMessage(
        `Chat Bridge: could not restore files: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );

      return false;
    }

    if (!applied) {
      void vscode.window.showErrorMessage(
        "Chat Bridge: the workspace rejected the restore edit. No files were changed.",
      );

      return false;
    }

    for (const { file } of replacements) {
      try {
        await vscode.workspace.save(file.uri);
      } catch {
        // Saving is best effort; the buffer still has the restored content.
      }
    }
  }

  for (const { file, content } of creates) {
    try {
      await ensureWorkspaceDirectory(vscode, parentUri(vscode, file.uri));
      await vscode.workspace.fs.writeFile(file.uri, new TextEncoder().encode(content));
    } catch (error) {
      void vscode.window.showErrorMessage(
        `Chat Bridge: could not restore ${file.path}: ${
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
        `Chat Bridge: could not remove ${file.path}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );

      return false;
    }
  }

  for (const file of files) {
    const content = target === "before" ? file.before : file.after;

    if (content === undefined) {
      forgetKnownFile(file.path);
    } else {
      recordKnownFile(file.path, content);
    }
  }

  return true;
}

type AppliedBatch = {
  id: number;
  timestamp: number;
  files: AppliedFile[];
  report: string;
  summary: string;
};

type StoredAppliedFile = Omit<AppliedFile, "uri">;

type StoredBatch = Omit<AppliedBatch, "files"> & {
  files: StoredAppliedFile[];
};

type StoredHistory = {
  history: StoredBatch[];
  redo: StoredBatch[];
};

function serializeBatch(batch: AppliedBatch): StoredBatch {
  return {
    ...batch,
    files: batch.files.map(({ uri: _uri, ...file }) => file),
  };
}

function deserializeBatch(
  vscode: typeof vscodeType,
  rootUri: vscodeType.Uri,
  batch: StoredBatch,
): AppliedBatch {
  return {
    ...batch,
    files: batch.files.map((file) => ({
      ...file,
      uri: vscode.Uri.joinPath(rootUri, ...file.path.split("/")),
    })),
  };
}

function formatBatchSummary(files: AppliedFile[], replacements: number): string {
  let added = 0;
  let removed = 0;

  for (const file of files) {
    const stats = lineStats(file.before, file.after);
    added += stats.added;
    removed += stats.removed;
  }

  return `${files.length} file(s), ${replacements} edit(s), +${added} −${removed}`;
}

function formatHistoryDocument(history: AppliedBatch[], redo: AppliedBatch[]): string {
  const lines: string[] = [
    "# Chat patch history",
    "",
    "Newest apply first. History and undo snapshots are stored in this workspace's browser database.",
    "",
  ];

  if (history.length === 0) {
    lines.push("No applied patches in this session yet.", "");
  } else {
    lines.push("## Applied", "");

    for (const batch of [...history].reverse()) {
      lines.push(
        `### ${batch.id}. ${new Date(batch.timestamp).toLocaleString()} — ${batch.summary}`,
        "",
      );

      for (const file of batch.files) {
        lines.push(`- \`${file.path}\` — ${descriptionFor(file)}`);
      }

      lines.push("");
    }
  }

  if (redo.length > 0) {
    lines.push("## Available to redo", "");

    for (const batch of [...redo].reverse()) {
      lines.push(
        `### ${batch.id}. ${new Date(batch.timestamp).toLocaleString()} — ${batch.summary}`,
        "",
      );

      for (const file of batch.files) {
        lines.push(`- \`${file.path}\` — ${descriptionFor(file)}`);
      }

      lines.push("");
    }
  }

  return `${lines.join("\n")}\n`;
}

export const MANIFEST = {
  id: "patch",
  displayName: "Dataverse IDE Patch",
  description:
    "Apply full-file, diff, or targeted SEARCH/REPLACE edits pasted from an external chat.",
  commands: [
    {
      command: COMMAND_APPLY_CLIPBOARD,
      title: "Chat Bridge: Apply Patch from Clipboard",
    },
    {
      command: COMMAND_APPLY_SELECTED,
      title: "Chat Bridge: Apply Selected Patch Files",
    },
    {
      command: COMMAND_APPLY_EDITOR,
      title: "Chat Bridge: Apply Patch from Active Editor",
    },
    {
      command: COMMAND_PREVIEW_CLIPBOARD,
      title: "Chat Bridge: Preview Patch",
    },
    {
      command: COMMAND_COPY_REPORT,
      title: "Chat Bridge: Copy Last Report",
    },
    {
      command: COMMAND_UNDO,
      title: "Chat Bridge: Undo Last Apply",
    },
    {
      command: COMMAND_REDO,
      title: "Chat Bridge: Redo Last Undo",
    },
    {
      command: COMMAND_HISTORY,
      title: "Chat Bridge: Show Apply History",
    },
    {
      command: COMMAND_NEW_BUFFER,
      title: "Chat Bridge: New Patch Buffer",
    },
  ],
  keybindings: [
    {
      command: COMMAND_APPLY_CLIPBOARD,
      key: "ctrl+alt+shift+v",
      mac: "cmd+alt+shift+v",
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
          "clipboard workflow; `Chat Bridge: Undo Last Apply` is the safety net.",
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
          "**Advanced:** When SEARCH text matches more than one place, apply the first match " +
          "instead of failing. Off by default so a too-short search block cannot edit the " +
          "wrong spot.",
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
      [`${CONFIG_SECTION}.${SETTING_REPLY_FORMAT}`]: {
        type: "string",
        enum: PATCH_REPLY_FORMATS.map((format) => format.id),
        enumDescriptions: PATCH_REPLY_FORMATS.map((format) => format.description),
        default: DEFAULT_REPLY_FORMAT,
        scope: "window",
        markdownDescription:
          "Response format requested by `Chat Bridge: Copy Chat Instructions`. Recommended " +
          "formats are `wrapped` (the default: one outer four-backtick block with each file " +
          "as a complete file or per-file diff) and `full` (per-file fences). Advanced " +
          "formats are `nofence` (explicit === FILE === markers for apps that strip code " +
          "fences), `diff` (unified diff), and `search` (SEARCH/REPLACE blocks).",
      },
      [`${CONFIG_SECTION}.${SETTING_GUARD_FULL_FILES}`]: {
        type: "boolean",
        default: true,
        scope: "window",
        markdownDescription:
          "Before writing a full-file replacement, check for placeholder lines (`...`, " +
          "`// rest of file`) and suspiciously large shrink. A confirmation lists the " +
          "files so a truncated chat reply cannot silently replace a file.",
      },
      [`${CONFIG_SECTION}.${SETTING_GUARD_SHRINK_PERCENT}`]: {
        type: "number",
        default: 20,
        minimum: 0,
        maximum: 100,
        scope: "window",
        markdownDescription:
          "**Advanced:** Warn when a full-file replacement keeps fewer than this percentage " +
          "of the original lines (for files with at least 20 lines). Set `0` to disable " +
          "the shrink check; placeholder checks still run.",
      },
      [`${CONFIG_SECTION}.${SETTING_EXTERNAL_CHANGE_GUARD}`]: {
        type: "boolean",
        default: false,
        scope: "window",
        markdownDescription:
          "**Advanced:** Add an advisory warning when a file changed outside the Chat Bridge " +
          "loop since it was last fully read or successfully patched. Multi-round chat edits " +
          "update the baseline, so they do not trigger this. Off by default.",
      },
    },
  },
} satisfies Parameters<typeof contributeExtensionManifest>[0];

export default {
  id: "patch",

  async activate(
    context: ExtensionContext,
    options: { skipManifest?: boolean } = {},
  ): Promise<vscodeType.Disposable | void> {
    const { vscode, outputChannel, workspaceRootUri } = context;

    let lastReport: string | undefined;
    let applying = false;
    let history: AppliedBatch[] = [];
    let redoStack: AppliedBatch[] = [];
    let nextBatchId = 1;
    let patchDbPromise: ReturnType<typeof openDB> | undefined;
    const historyKey = workspaceRootUri.toString();

    function patchDb(): ReturnType<typeof openDB> {
      patchDbPromise ??= openDB(PATCH_HISTORY_DB, 1, [PATCH_HISTORY_STORE]);

      return patchDbPromise;
    }

    async function loadHistory(): Promise<void> {
      try {
        const db = await patchDb();
        const stored = (await db.get(PATCH_HISTORY_STORE, historyKey)) as StoredHistory | undefined;

        if (stored == null) {
          return;
        }

        history = (stored.history ?? []).map((batch) =>
          deserializeBatch(vscode, workspaceRootUri, batch),
        );
        redoStack = (stored.redo ?? []).map((batch) =>
          deserializeBatch(vscode, workspaceRootUri, batch),
        );

        const highestId = Math.max(
          0,
          ...history.map((batch) => batch.id),
          ...redoStack.map((batch) => batch.id),
        );

        nextBatchId = highestId + 1;
        lastReport = history[history.length - 1]?.report;
      } catch (error) {
        outputChannel.appendLine(
          `[patch] could not load history: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    }

    async function saveHistory(): Promise<void> {
      try {
        while (history.length > MAX_HISTORY_BATCHES) {
          history.shift();
        }

        while (redoStack.length > MAX_HISTORY_BATCHES) {
          redoStack.shift();
        }

        let stored: StoredHistory = {
          history: history.map(serializeBatch),
          redo: redoStack.map(serializeBatch),
        };
        let serialized = JSON.stringify(stored);

        while (
          serialized.length > MAX_HISTORY_SERIALIZED &&
          (history.length > 0 || redoStack.length > 0)
        ) {
          if (redoStack.length > 0) {
            redoStack.shift();
          } else if (history.length > 1) {
            history.shift();
          } else {
            break;
          }

          stored = {
            history: history.map(serializeBatch),
            redo: redoStack.map(serializeBatch),
          };
          serialized = JSON.stringify(stored);
        }

        if (serialized.length > MAX_HISTORY_SERIALIZED) {
          outputChannel.appendLine(
            "[patch] history is too large to persist; keeping it in memory for this session.",
          );

          return;
        }

        const db = await patchDb();
        await db.put(PATCH_HISTORY_STORE, stored, historyKey);
      } catch (error) {
        outputChannel.appendLine(
          `[patch] could not save history: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    }

    let historySaveQueue: Promise<void> = Promise.resolve();

    function scheduleHistorySave(): void {
      historySaveQueue = historySaveQueue.then(saveHistory, saveHistory);
    }

    const historyLoaded = loadHistory();

    function recordAppliedBatch(outcome: ApplyOutcome, report: string): AppliedBatch | undefined {
      if (outcome.applied.length === 0) {
        return undefined;
      }

      const batch: AppliedBatch = {
        id: nextBatchId,
        timestamp: Date.now(),
        files: outcome.applied,
        report,
        summary: formatBatchSummary(outcome.applied, outcome.replacements),
      };

      nextBatchId += 1;
      history.push(batch);
      redoStack = [];

      while (history.length > MAX_HISTORY_BATCHES) {
        history.shift();
      }

      scheduleHistorySave();

      return batch;
    }

    async function changedFiles(
      files: AppliedFile[],
      expected: "before" | "after",
    ): Promise<string[]> {
      const changed: string[] = [];

      for (const file of files) {
        const wanted = expected === "before" ? file.before : file.after;
        const current = await readWorkspaceText(vscode, file.uri);

        if (wanted === undefined ? current !== undefined : current !== wanted) {
          changed.push(file.path);
        }
      }

      return changed;
    }

    if (!options?.skipManifest) {
      await contributeExtensionManifest(MANIFEST);
    }

    async function copyReport(): Promise<void> {
      await historyLoaded;

      if (lastReport == null) {
        void vscode.window.showInformationMessage(
          "Chat Bridge: there is no report yet. Apply a patch first.",
        );

        return;
      }

      await vscode.env.clipboard.writeText(lastReport);
      void vscode.window.showInformationMessage(
        "Chat Bridge: report copied. Paste it into the chat to fix failed edits.",
      );
    }

    async function copyReportWithContext(report: string, rawPaths: string[]): Promise<void> {
      const paths: string[] = [];
      const seen = new Set<string>();

      for (const rawPath of rawPaths) {
        const path = rawPath.trim();

        if (path === "" || path === "/dev/null") {
          continue;
        }

        const key = path.toLowerCase();

        if (!seen.has(key)) {
          seen.add(key);
          paths.push(path);
        }
      }

      const sections: string[] = [];
      let included = 0;

      for (const path of paths) {
        const resolved = await resolveWorkspacePath(vscode, workspaceRootUri, path, false);

        if ("error" in resolved) {
          sections.push(`### \`${path}\`\n\n_${resolved.error}_`);
          continue;
        }

        const content = await readWorkspaceText(vscode, resolved.uri);

        if (content === undefined) {
          sections.push(`### \`${resolved.path}\`\n\n_Could not read this file as text._`);
          continue;
        }

        included += 1;
        sections.push(`### \`${resolved.path}\`\n\n${fencedBlock("text", content.trimEnd())}`);
      }

      const context =
        sections.length === 0
          ? "## Failed file context\n\nNo failed file contents were available."
          : "## Failed file context\n\nCurrent workspace contents for the files mentioned " +
            "in the failed edits:\n\n" +
            sections.join("\n\n");
      const text = `${report.replace(/\s+$/, "")}\n\n${context}\n`;

      try {
        await vscode.env.clipboard.writeText(text);
      } catch (error) {
        void vscode.window.showErrorMessage(
          `Chat Bridge: could not write the report to the clipboard (${
            error instanceof Error ? error.message : String(error)
          }).`,
        );

        return;
      }

      void vscode.window.showInformationMessage(
        included > 0
          ? `Chat Bridge: report copied with ${included} failed file(s) of context. ` +
              "Paste it into the chat to fix the failed edits."
          : "Chat Bridge: report copied. Paste it into the chat to fix failed edits.",
      );
    }

    async function undoLastApply(): Promise<void> {
      if (applying) {
        void vscode.window.showWarningMessage("Chat Bridge: an apply is still in progress.");

        return;
      }

      await historyLoaded;

      const batch = history[history.length - 1];

      if (batch == null) {
        void vscode.window.showInformationMessage(
          "Chat Bridge: there is no applied patch to undo.",
        );

        return;
      }

      const changedSince = await changedFiles(batch.files, "after");

      if (changedSince.length > 0) {
        const choice = await vscode.window.showWarningMessage(
          `Chat Bridge: these files changed after that apply:\n\n${changedSince.join("\n")}` +
            "\n\nUndo anyway?",
          { modal: true },
          "Undo Anyway",
        );

        if (choice !== "Undo Anyway") {
          return;
        }
      }

      if (!(await restoreAppliedFiles(vscode, batch.files, "before"))) {
        return;
      }

      history.pop();
      redoStack.push(batch);
      scheduleHistorySave();
      outputChannel.appendLine(`[patch] undo apply ${batch.id}: ${batch.summary}`);

      void vscode.window.showInformationMessage(
        `Chat Bridge: reverted ${batch.files.length} file(s). ` +
          `${history.length} older apply(ies) remain available to undo.`,
      );
    }

    async function redoLastUndo(): Promise<void> {
      if (applying) {
        void vscode.window.showWarningMessage("Chat Bridge: an apply is still in progress.");

        return;
      }

      await historyLoaded;

      const batch = redoStack[redoStack.length - 1];

      if (batch == null) {
        void vscode.window.showInformationMessage("Chat Bridge: there is no undone patch to redo.");

        return;
      }

      const changedSince = await changedFiles(batch.files, "before");

      if (changedSince.length > 0) {
        const choice = await vscode.window.showWarningMessage(
          `Chat Bridge: these files changed after the undo:\n\n${changedSince.join("\n")}` +
            "\n\nRedo anyway?",
          { modal: true },
          "Redo Anyway",
        );

        if (choice !== "Redo Anyway") {
          return;
        }
      }

      if (!(await restoreAppliedFiles(vscode, batch.files, "after"))) {
        return;
      }

      redoStack.pop();
      history.push(batch);
      scheduleHistorySave();
      outputChannel.appendLine(`[patch] redo apply ${batch.id}: ${batch.summary}`);

      void vscode.window.showInformationMessage(
        `Chat Bridge: re-applied ${batch.files.length} file(s).`,
      );
    }

    async function showApplyHistory(): Promise<void> {
      await historyLoaded;

      if (history.length === 0 && redoStack.length === 0) {
        void vscode.window.showInformationMessage(
          "Chat Bridge: no applied patches in this workspace yet.",
        );

        return;
      }

      const document = await vscode.workspace.openTextDocument({
        content: formatHistoryDocument(history, redoStack),
        language: "markdown",
      });

      await vscode.window.showTextDocument(document, { preview: true });
    }

    type ApplyTextOptions = {
      chooseFiles?: boolean;
    };

    function logApplySummary(outcome: ApplyOutcome, sourceLabel: string): void {
      let added = 0;
      let removed = 0;

      for (const file of outcome.applied) {
        const stats = lineStats(file.before, file.after);
        added += stats.added;
        removed += stats.removed;
      }

      outputChannel.appendLine("[patch] ────────────────────────────────────────");
      outputChannel.appendLine(`[patch] ${new Date().toISOString()} · ${sourceLabel}`);
      outputChannel.appendLine(
        `[patch] applied ${outcome.applied.length} file(s), ${outcome.replacements} edit(s), ` +
          `+${added} −${removed}`,
      );

      for (const file of outcome.applied) {
        const kind = file.before === undefined ? "A" : file.after === undefined ? "D" : "M";
        const stats = lineStats(file.before, file.after);

        outputChannel.appendLine(
          `[patch]   ${kind} ${file.path} — ${descriptionFor(file)}, ` +
            `+${stats.added} −${stats.removed}`,
        );
      }

      for (const failure of outcome.failures) {
        outputChannel.appendLine(
          `[patch]   ! ${failure.path ?? "(unknown file)"} — ${failure.reason}`,
        );
      }

      const actionableWarnings = outcome.parseWarnings.filter((warning) => warning.kind !== "info");
      const infoWarnings = outcome.parseWarnings.filter((warning) => warning.kind === "info");

      if (actionableWarnings.length > 0) {
        outputChannel.appendLine(`[patch] warnings (${actionableWarnings.length}):`);

        for (const warning of actionableWarnings) {
          outputChannel.appendLine(`[patch]   - ${warning.message}`);
        }
      }

      if (infoWarnings.length > 0) {
        outputChannel.appendLine(`[patch] info (${infoWarnings.length}):`);

        for (const warning of infoWarnings) {
          outputChannel.appendLine(`[patch]   - ${warning.message}`);
        }
      }

      outputChannel.appendLine("[patch] ────────────────────────────────────────");
    }

    async function applyText(
      text: string,
      sourceLabel: string,
      options: ApplyTextOptions = {},
    ): Promise<void> {
      if (applying) {
        void vscode.window.showWarningMessage("Chat Bridge: another patch is still being applied.");

        return;
      }

      applying = true;
      /*
       * The guard is released before the result notification is shown so a
       * lingering notification cannot block the next apply. `guardOwned`
       * keeps this run's finally from clearing a newer run's guard.
       */
      let guardOwned = true;

      try {
        await historyLoaded;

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

          /*
           * Nothing is being written, so the next clipboard apply must not be
           * blocked while this notification waits for a click.
           */
          applying = false;
          guardOwned = false;

          if (parsed.warnings.length > 0) {
            const firstIssue = parsed.warnings[0].message.split("\n")[0];
            const issueSummary =
              parsed.warnings.length === 1
                ? firstIssue
                : `${firstIssue} (+${parsed.warnings.length - 1} more issue(s))`;
            const failedPaths = extractPathsFromWarnings(parsed.warnings);
            const parseActions = ["Copy Report", "Copy Instructions"];

            if (failedPaths.length > 0) {
              parseActions.push("Copy Report + Context");
            }

            const choice = await vscode.window.showWarningMessage(
              `Chat Bridge: patch could not be applied — ${issueSummary} Choose Copy Report ` +
                "to see the details and paste them back to the chat.",
              ...parseActions,
            );

            if (choice === "Copy Report") {
              await copyReport();
            } else if (choice === "Copy Report + Context") {
              await copyReportWithContext(lastReport, failedPaths);
            } else if (choice === "Copy Instructions") {
              await vscode.env.clipboard.writeText(
                buildBridgeInstructions(configuration.replyFormat),
              );
            }

            return;
          }

          const choice = await vscode.window.showWarningMessage(
            "Chat Bridge: no patch blocks found. Ask the chat for complete files using " +
              "`### File: path` plus a fenced block, or a unified diff for files too large to " +
              "reproduce.",
            "Copy Instructions",
          );

          if (choice === "Copy Instructions") {
            await vscode.env.clipboard.writeText(
              buildBridgeInstructions(configuration.replyFormat),
            );
          }

          return;
        }

        if (configuration.confirmApply) {
          const paths = new Set(parsed.edits.map((edit) => edit.path));
          const choice = await vscode.window.showWarningMessage(
            `Chat Bridge: apply ${parsed.edits.length} edit(s) to ${paths.size} file(s)?`,
            { modal: true },
            "Apply",
          );

          if (choice !== "Apply") {
            return;
          }
        }

        const plan = await buildApplyPlan(vscode, workspaceRootUri, parsed, configuration);
        let files = plan.pending;

        if (options.chooseFiles && files.length > 0) {
          const selected = await selectPlannedFiles(vscode, plan, configuration);

          if (selected == null) {
            return;
          }

          if (selected.length === 0) {
            void vscode.window.showInformationMessage(
              "Chat Bridge: no files were selected; nothing was written.",
            );

            return;
          }

          files = selected;
        }

        const findings = guardFindings(files, configuration);
        const guard = await confirmGuardedFiles(vscode, findings);

        if (guard === "cancel") {
          return;
        }

        if (guard === "preview") {
          await showPreview(vscode, planForFiles(plan, files), findings);

          return;
        }

        const outcome = await commitApplyPlan(vscode, planForFiles(plan, files), configuration);
        const report = formatReport(outcome);
        lastReport = report;

        logApplySummary(outcome, sourceLabel);

        const batch = recordAppliedBatch(outcome, report);
        const batchId = batch?.id;
        const actions: string[] = [];
        const actionableWarnings = outcome.parseWarnings.filter(
          (warning) => warning.kind !== "info",
        );
        const failurePaths = failedPathsFromOutcome(outcome);

        if (batch != null) {
          actions.push("Undo");
        }

        if (
          outcome.failures.length > 0 ||
          outcome.applied.length > 0 ||
          outcome.parseWarnings.length > 0
        ) {
          actions.push("Copy Report");
        }

        if (outcome.failures.length > 0) {
          actions.push("Copy Report + Context");
        }

        /*
         * The write is finished. Release the guard before awaiting the
         * notification, otherwise a failure notification left on screen makes
         * every later apply report "another patch is still being applied".
         */
        applying = false;
        guardOwned = false;

        let choice: string | undefined;
        const notificationFiles = formatNotificationFiles(outcome.applied);
        const notificationList =
          notificationFiles === "" ? "" : `${NOTIFICATION_LINE_BREAK}${notificationFiles}`;
        const notificationTotals = formatNotificationTotals(outcome.applied);

        if (outcome.failures.length > 0) {
          const warningPart =
            actionableWarnings.length > 0
              ? `; ${actionableWarnings.length} warning(s) need attention`
              : "";
          const appliedPart =
            outcome.applied.length > 0
              ? `applied ${outcome.applied.length} file(s) (${notificationTotals})`
              : "applied 0 file(s)";

          choice = await vscode.window.showWarningMessage(
            `Chat Bridge: ${appliedPart}; ` +
              `${outcome.failures.length} failed${warningPart}.${notificationList}`,
            ...actions,
          );
        } else if (outcome.applied.length === 0) {
          choice = await vscode.window.showWarningMessage(
            "Chat Bridge: nothing was applied (the files were already up to date or no edits matched).",
            ...actions,
          );
        } else if (actionableWarnings.length > 0) {
          choice = await vscode.window.showWarningMessage(
            `Chat Bridge: applied ${outcome.applied.length} file(s) (${notificationTotals}); ` +
              `${actionableWarnings.length} warning(s) need attention. ` +
              `Choose Copy Report for details.${notificationList}`,
            ...actions,
          );
        } else {
          choice = await vscode.window.showInformationMessage(
            `Chat Bridge: applied ${outcome.replacements} edit(s) to ${outcome.applied.length} file(s) (${notificationTotals}).` +
              notificationList,
            ...actions,
          );
        }

        if (choice === "Undo") {
          const latest = history[history.length - 1];

          if (batchId == null || latest?.id !== batchId) {
            void vscode.window.showInformationMessage(
              "Chat Bridge: a newer patch was applied after this notification appeared, so " +
                "this Undo was ignored. Use `Chat Bridge: Undo Last Apply` for the latest one.",
            );
          } else {
            await undoLastApply();
          }
        } else if (choice === "Copy Report") {
          await copyReport();
        } else if (choice === "Copy Report + Context") {
          await copyReportWithContext(report, failurePaths);
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);

        outputChannel.appendLine(`[patch] ${sourceLabel} failed: ${message}`);
        void vscode.window.showErrorMessage(`Chat Bridge: ${message}`);
      } finally {
        if (guardOwned) {
          applying = false;
        }
      }
    }

    async function readClipboardText(): Promise<string | undefined> {
      let text: string;

      try {
        text = await vscode.env.clipboard.readText();
      } catch (error) {
        const choice = await vscode.window.showWarningMessage(
          `Chat Bridge: could not read the clipboard (${
            error instanceof Error ? error.message : String(error)
          }). Paste the reply into an editor instead.`,
          "New Patch Buffer",
        );

        if (choice === "New Patch Buffer") {
          await vscode.commands.executeCommand(COMMAND_NEW_BUFFER);
        }

        return undefined;
      }

      if (text.trim() === "") {
        const choice = await vscode.window.showWarningMessage(
          "Chat Bridge: the clipboard is empty, or the browser denied clipboard access. " +
            "Paste the reply into an editor and use `Chat Bridge: Apply from Active Editor`.",
          "New Patch Buffer",
        );

        if (choice === "New Patch Buffer") {
          await vscode.commands.executeCommand(COMMAND_NEW_BUFFER);
        }

        return undefined;
      }

      return text;
    }

    async function applyFromClipboard(): Promise<void> {
      const text = await readClipboardText();

      if (text != null) {
        await applyText(text, "clipboard");
      }
    }

    async function applySelectedFromClipboard(): Promise<void> {
      const text = await readClipboardText();

      if (text != null) {
        await applyText(text, "clipboard selection", { chooseFiles: true });
      }
    }

    async function previewFromClipboard(): Promise<void> {
      const text = await readClipboardText();

      if (text == null) {
        return;
      }

      const parsed = parsePatchDocument(text);

      if (parsed.edits.length === 0 && parsed.warnings.length === 0) {
        void vscode.window.showWarningMessage(
          "Chat Bridge: no patch blocks found in the clipboard.",
        );

        return;
      }

      const configuration = readConfiguration(vscode, workspaceRootUri);
      const plan = await buildApplyPlan(vscode, workspaceRootUri, parsed, configuration);
      const findings = guardFindings(plan.pending, configuration);

      await showPreview(vscode, plan, findings);
    }

    async function applyFromEditor(): Promise<void> {
      const editor = vscode.window.activeTextEditor;

      if (editor == null) {
        void vscode.window.showWarningMessage(
          "Chat Bridge: open or paste the chat reply into an editor first.",
        );

        return;
      }

      const text = editor.document.getText();

      if (text.trim() === "") {
        void vscode.window.showWarningMessage("Chat Bridge: the active editor is empty.");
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
      vscode.commands.registerCommand(
        "dataverseIde.chatBridge.notificationLineBreak",
        () => undefined,
      ),
      vscode.commands.registerCommand(COMMAND_APPLY_CLIPBOARD, applyFromClipboard),
      vscode.commands.registerCommand(COMMAND_APPLY_SELECTED, applySelectedFromClipboard),
      vscode.commands.registerCommand(COMMAND_APPLY_EDITOR, applyFromEditor),
      vscode.commands.registerCommand(COMMAND_PREVIEW_CLIPBOARD, previewFromClipboard),
      vscode.commands.registerCommand(COMMAND_COPY_REPORT, copyReport),
      vscode.commands.registerCommand(COMMAND_UNDO, undoLastApply),
      vscode.commands.registerCommand(COMMAND_REDO, redoLastUndo),
      vscode.commands.registerCommand(COMMAND_HISTORY, showApplyHistory),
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
