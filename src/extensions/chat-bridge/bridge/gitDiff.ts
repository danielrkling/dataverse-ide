import type * as vscodeType from "vscode";

import { createTwoFilesPatch } from "diff";

import { getGitRepositorySnapshot, getHeadCommit, readBlobAt } from "../../git/service.js";

import { createGlobMatcher, isGlobPattern } from "../../shared/glob.js";

/*
 * Working-tree Git diff for a context request. Diffs the current files against
 * HEAD and returns one unified diff section. Staged-only diffs are not exposed
 * by the git service; the working tree view includes staged and unstaged work.
 */

export type GitDiffResult = {
  text: string;
  files: number;
  notes: string[];
  truncated: boolean;
};

const MAX_DIFF_BYTES = 300_000;
const MAX_DIFF_FILES = 60;

const SECRET_PATTERNS = [
  /(?:^|\/)\.env(?:$|\.)/i,
  /\.pem$/i,
  /\.key$/i,
  /(?:^|\/)id_rsa/i,
  /(?:^|\/)secrets?\./i,
  /(?:^|\/)\.npmrc$/i,
];

function isSecretPath(path: string): boolean {
  return SECRET_PATTERNS.some((pattern) => pattern.test(path));
}

function decode(bytes: Uint8Array): string {
  return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
}

function looksBinary(bytes: Uint8Array): boolean {
  return bytes.subarray(0, Math.min(bytes.length, 8192)).includes(0);
}

async function readCurrentText(
  vscode: typeof vscodeType,
  rootUri: vscodeType.Uri,
  path: string,
): Promise<{ bytes: Uint8Array; text: string } | undefined> {
  const uri = vscode.Uri.joinPath(rootUri, ...path.split("/"));

  let bytes: Uint8Array;

  try {
    bytes = await vscode.workspace.fs.readFile(uri);
  } catch {
    return undefined;
  }

  const open = vscode.workspace.textDocuments.find(
    (document) => document.uri.toString() === uri.toString(),
  );

  return { bytes, text: open?.getText() ?? decode(bytes) };
}

function pathMatches(path: string, matchers: ((path: string) => boolean)[]): boolean {
  return matchers.length === 0 || matchers.some((matcher) => matcher(path));
}

export async function buildGitDiff(
  vscode: typeof vscodeType,
  rootUri: vscodeType.Uri,
  workspaceHandle: FileSystemDirectoryHandle | undefined,
  paths: string[],
  allowSecrets: boolean,
): Promise<GitDiffResult> {
  const notes: string[] = [];

  if (workspaceHandle == null) {
    return {
      text: "",
      files: 0,
      notes: ["Git diff requires a local folder workspace."],
      truncated: false,
    };
  }

  let snapshot;

  try {
    snapshot = await getGitRepositorySnapshot(workspaceHandle);
  } catch (error) {
    return {
      text: "",
      files: 0,
      notes: [
        `Could not read the Git repository: ${
          error instanceof Error ? error.message : String(error)
        }`,
      ],
      truncated: false,
    };
  }

  if (!snapshot.isRepository) {
    return {
      text: "",
      files: 0,
      notes: ["This workspace is not a Git repository."],
      truncated: false,
    };
  }

  const matchers = paths.map((path) =>
    isGlobPattern(path)
      ? createGlobMatcher(path)
      : (candidate: string) => candidate === path || candidate.startsWith(`${path}/`),
  );

  const entries = snapshot.entries.filter((entry) => pathMatches(entry.path, matchers));

  if (entries.length === 0) {
    return {
      text: "",
      files: 0,
      notes: [
        paths.length > 0
          ? `No changed files matched: ${paths.join(", ")}.`
          : "No changed files in the working tree.",
      ],
      truncated: false,
    };
  }

  const head = snapshot.head ?? (await getHeadCommit(workspaceHandle));
  const diffs: string[] = [];
  let totalBytes = 0;
  let files = 0;
  let truncated = false;

  for (const entry of entries) {
    if (files >= MAX_DIFF_FILES || totalBytes >= MAX_DIFF_BYTES) {
      truncated = true;
      break;
    }

    if (!allowSecrets && isSecretPath(entry.path)) {
      notes.push(`Skipped secret-like Git change: \`${entry.path}\`.`);
      continue;
    }

    const current = await readCurrentText(vscode, rootUri, entry.path);
    const baseBytes =
      head != null ? await readBlobAt(workspaceHandle, head, entry.path) : undefined;

    if (current != null && looksBinary(current.bytes)) {
      notes.push(`Skipped binary file in Git diff: \`${entry.path}\`.`);
      continue;
    }

    if (baseBytes != null && looksBinary(baseBytes)) {
      notes.push(`Skipped binary file in Git diff: \`${entry.path}\`.`);
      continue;
    }

    const baseText = baseBytes != null ? decode(baseBytes) : "";
    const currentText = current?.text ?? "";

    let diff = createTwoFilesPatch(
      `a/${entry.path}`,
      `b/${entry.path}`,
      baseText,
      currentText,
      "",
      "",
      { context: 3 },
    ).trimEnd();

    if (diff === "") {
      continue;
    }

    if (totalBytes + diff.length > MAX_DIFF_BYTES) {
      const remaining = MAX_DIFF_BYTES - totalBytes;
      diff = diff.slice(0, Math.max(0, remaining)) + "\n... (diff truncated)";
      truncated = true;
    }

    diffs.push(diff);
    totalBytes += diff.length;
    files += 1;
  }

  if (diffs.length === 0) {
    return {
      text: "",
      files: 0,
      notes: [...notes, "No textual changes to show."],
      truncated,
    };
  }

  if (truncated) {
    notes.push("Git diff was truncated; request a narrower path.");
  }

  const combined = diffs.join("\n");
  const longestRun =
    combined.match(/`+/g)?.reduce((longest, run) => Math.max(longest, run.length), 0) ?? 0;
  const fence = "`".repeat(Math.max(3, longestRun + 1));

  return {
    text: `## Git diff\n\n${fence}diff\n${combined}\n${fence}`,
    files,
    notes,
    truncated,
  };
}
