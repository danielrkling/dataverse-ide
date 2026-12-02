import { parsePatch } from "diff";
import type { StructuredPatch } from "diff";

/*
 * Parser for patch text pasted from an external chat.
 *
 * The format is deliberately forgiving because chat models drift between
 * conventions. Supported inputs:
 *
 * - Aider-style SEARCH/REPLACE blocks:
 *
 *     ### File: src/app.ts
 *     <<<<<<< SEARCH
 *     old text
 *     =======
 *     new text
 *     >>>>>>> REPLACE
 *
 * - Claude-style XML blocks: <file_path>, <old_string>, <new_string>.
 * - Unified diffs (```diff fences, git diffs, or bare @@ hunks).
 * - OpenAI/Codex `*** Begin Patch` blocks.
 * - Whole-file replacements: a path heading/file marker followed by a fenced
 *   code block, which is also the shape flatten produces.
 *
 * Paths are always workspace-relative. This module is pure so the parser and
 * editor can be tested without a VS Code host.
 */

export type SearchReplaceEdit = {
  kind: "searchReplace";
  path: string;
  search: string;
  replace: string;
  replaceAll: boolean;
  raw: string;
};

export type WriteFileEdit = {
  kind: "writeFile";
  path: string;
  content: string;
  raw: string;
};

export type DeleteFileEdit = {
  kind: "deleteFile";
  path: string;
  raw: string;
};

export type UnifiedDiffEdit = {
  kind: "unifiedDiff";
  path: string;
  patch: StructuredPatch;
  raw: string;
};

export type PatchEdit = SearchReplaceEdit | WriteFileEdit | DeleteFileEdit | UnifiedDiffEdit;

export type PatchWarning = {
  message: string;
  raw?: string;
};

export type ParsedPatchDocument = {
  edits: PatchEdit[];
  warnings: PatchWarning[];
};

type Fence = {
  marker: string;
  info: string;
  infoPath?: string;
  lines: string[];
};

const KNOWN_FILE_NAMES = new Set([
  "authors",
  "changelog",
  "copying",
  "dockerfile",
  "gemfile",
  "license",
  "makefile",
  "procfile",
  "rakefile",
  "readme",
]);

const SEARCH_START = /^\s*<{5,9}\s*(.*?)\s*$/;
const SEARCH_SEPARATOR = /^\s*={5,9}\s*$/;
const SEARCH_END = /^\s*>{5,9}\s*(?:REPLACE|NEW|AFTER|END)?\s*$/i;
const HEADING = /^\s{0,3}#{1,6}\s+(.*?)\s*#*\s*$/;
const FILE_MARKER =
  /^\s*(?:[-*+]\s+)?(?:\*\*|__)?(?:file(?:\s*name)?|path)(?:\*\*|__)?\s*[:=]\s*(.+?)\s*$/i;
const FILE_BANNER =
  /^\s*(?:=+|-+|\*+)\s*(?:file(?:\s*name)?|path)\s*[:=]\s*(.+?)\s*(?:=+|-+|\*+)\s*$/i;
const XML_PATH = /<(file_path|filepath|path|file)>\s*([^<]*?)\s*<\/\1>/i;
const XML_OLD = /<(old_string|old_str)>/i;
const XML_NEW = /<(new_string|new_str)>/i;
const CODEX_DIRECTIVE = /^\*\*\*\s+(Add|Update|Delete)\s+File:\s*(.+?)\s*$/i;
const DIFF_HEADER = /^\s*diff --git\s+/;
const HUNK_HEADER = /^@@\s+-\d/;

function normalizeNewlines(text: string): string {
  return text.replace(/\r\n?/g, "\n");
}

export function looksLikeFilePath(value: string): boolean {
  if (value.length === 0 || value.length > 400) {
    return false;
  }

  if (value.includes("\n") || value.includes("\0")) {
    return false;
  }

  if (value.endsWith("/") || value.endsWith("\\")) {
    return false;
  }

  const base = value.slice(value.lastIndexOf("/") + 1);

  if (base === "" || base === "." || base === "..") {
    return false;
  }

  const lower = base.toLowerCase();

  if (KNOWN_FILE_NAMES.has(lower)) {
    return true;
  }

  if (base.startsWith(".") && base.length > 1) {
    return true;
  }

  const dot = base.lastIndexOf(".");

  if (dot <= 0 || dot === base.length - 1) {
    return false;
  }

  const extension = base.slice(dot + 1);

  return /^[A-Za-z0-9]+$/.test(extension) && extension.length <= 12;
}

export function cleanPathCandidate(raw: string, allowSpaces: boolean): string | undefined {
  let value = raw.trim();

  value = value.replace(/^\d+[.)]\s+/, "");
  value = value.replace(/^[-*+]\s+/, "");
  value = value.replace(/^`+/, "").replace(/`+$/, "").trim();
  value = value.replace(/^\*\*(.*)\*\*$/, "$1").trim();
  value = value.replace(/^__(.*)__$/, "$1").trim();
  value = value.replace(/^["']|["']$/g, "").trim();
  value = value.replace(/^file(?:\s*name)?\s*[:=]\s*/i, "");
  value = value.replace(/^path\s*[:=]\s*/i, "");

  /*
   * flatten manifests add `(42 lines, 1.2 KB)` after a path. Strip those
   * annotations before the file-name check so a heading copied from a bundle
   * still resolves to the real path.
   */
  value = value.replace(/\s+\((?:[^()]*(?:lines?|bytes?|kb|mb)[^()]*)\)\s*$/i, "");
  value = value.replace(/\s+[-–—]\s+\d+\s*(?:lines?|bytes?|kb|mb)\s*$/i, "");
  value = value.replace(/\s*[=#]{3,}\s*$/, "").trim();
  value = value.replace(/:\d+(?:-\d+)?$/, "");

  value = value.replace(/^\.\//, "").replace(/^\/+/, "");
  value = value.replace(/\\/g, "/");

  if (value === "" || value === "." || value === "..") {
    return undefined;
  }

  if (/(?:^|\/)\.\.(?:\/|$)/.test(value)) {
    return undefined;
  }

  if (value.includes("://") || value.endsWith(":")) {
    return undefined;
  }

  if (value.startsWith("<") || value.endsWith(">")) {
    return undefined;
  }

  if (!allowSpaces && /\s/.test(value)) {
    return undefined;
  }

  return looksLikeFilePath(value) ? value : undefined;
}

/*
 * A bare path immediately above a fence (`src/app.ts` with no heading) is a
 * common full-file label. Only accept it when the line has no spaces, so
 * prose such as `the file src/app.ts` does not become a path marker.
 */
function pathOnPreviousLine(lines: string[], lineIndex: number): string | undefined {
  let index = lineIndex - 1;

  while (index >= 0 && lines[index].trim() === "") {
    index -= 1;
  }

  if (index < 0) {
    return undefined;
  }

  return cleanPathCandidate(lines[index].trim(), false);
}

function headingPath(line: string): string | undefined {
  const match = HEADING.exec(line);

  if (match == null) {
    return undefined;
  }

  const content = match[1].trim();
  const explicit = /^(?:file(?:\s*name)?|path)\s*[:=]\s*(.*)$/i.exec(content);

  if (explicit != null) {
    return cleanPathCandidate(explicit[1], true);
  }

  return cleanPathCandidate(content, false);
}

function explicitMarkerPath(line: string): string | undefined {
  const wrapped = /^\s*(?:\*\*|__)([^*_]+)(?:\*\*|__)\s*$/.exec(line);
  const code = /^\s*(`+)([^`]+)\1\s*$/.exec(line);

  if (wrapped != null) {
    const path = cleanPathCandidate(wrapped[1], true);

    if (path != null) {
      return path;
    }
  }

  if (code != null) {
    const path = cleanPathCandidate(code[2], true);

    if (path != null) {
      return path;
    }
  }

  const marker = FILE_MARKER.exec(line);

  if (marker != null) {
    const path = cleanPathCandidate(marker[1], true);

    if (path != null) {
      return path;
    }
  }

  const banner = FILE_BANNER.exec(line);

  if (banner != null) {
    return cleanPathCandidate(banner[1], true);
  }

  const xml = XML_PATH.exec(line);

  if (xml != null) {
    return cleanPathCandidate(xml[2], true);
  }

  return undefined;
}

function pathFromFenceInfo(info: string): string | undefined {
  const tokens = info
    .trim()
    .split(/\s+/)
    .filter((token) => token.length > 0);

  for (const token of tokens) {
    const assignment = /^(?:file|filename|path|title)=(.+)$/i.exec(token);

    if (assignment != null) {
      const path = cleanPathCandidate(assignment[1].replace(/^["']|["']$/g, ""), true);

      if (path != null) {
        return path;
      }
    }
  }

  /*
   * Also accept the common shorthand ```ts src/app.ts. The language token
   * comes first, so only inspect the trailing token.
   */
  if (tokens.length >= 2) {
    const candidate = cleanPathCandidate(tokens[tokens.length - 1], true);

    if (candidate != null) {
      return candidate;
    }
  }

  return undefined;
}

function normalizeDiffPath(value: string | undefined): string | undefined {
  if (value == null) {
    return undefined;
  }

  let path = value.trim();

  if (path === "" || path === "/dev/null") {
    return path === "/dev/null" ? path : undefined;
  }

  path = path.replace(/^["']|["']$/g, "");
  path = path.replace(/\t.*$/, "");

  if (/^[ab]\//.test(path)) {
    path = path.slice(2);
  }

  path = path.replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+/, "");

  return path === "" ? undefined : path;
}

function trimBlockPadding(lines: string[]): string {
  let start = 0;
  let end = lines.length;

  if (start < end && lines[start].trim() === "") {
    start += 1;
  }

  if (end > start && lines[end - 1].trim() === "") {
    end -= 1;
  }

  return lines.slice(start, end).join("\n");
}

type SearchStart = {
  path?: string;
  replaceAll: boolean;
};

function parseSearchStart(line: string): SearchStart | undefined {
  const match = SEARCH_START.exec(line);

  if (match == null) {
    return undefined;
  }

  const rest = match[1].trim();

  if (rest === "") {
    return { replaceAll: false };
  }

  const keyword = rest.split(/[\s:=-]+/, 1)[0]?.toUpperCase();

  if (keyword !== "SEARCH" && keyword !== "OLD" && keyword !== "BEFORE" && keyword !== "CURRENT") {
    /*
     * `<<<<<<< HEAD` is a merge conflict, not a chat edit. A direct path on
     * the marker line (`<<<<<<< src/app.ts`) is still accepted.
     */
    const directPath = cleanPathCandidate(rest, true);

    return directPath == null ? undefined : { path: directPath, replaceAll: false };
  }

  let remainder = rest.slice(keyword.length).trim();
  let replaceAll = false;

  if (/^ALL\b/i.test(remainder)) {
    replaceAll = true;
    remainder = remainder.slice(3).trim();
  }

  remainder = remainder.replace(/^[:=]\s*/, "").trim();

  const path = remainder === "" ? undefined : cleanPathCandidate(remainder, true);

  return { path, replaceAll };
}

function readSearchBlock(
  lines: string[],
  startIndex: number,
  fallbackPath: string | undefined,
  start: SearchStart,
): { edit?: SearchReplaceEdit; nextIndex: number; warning?: PatchWarning } {
  let separator = -1;
  let end = -1;

  for (let index = startIndex + 1; index < lines.length; index += 1) {
    if (separator === -1) {
      if (SEARCH_SEPARATOR.test(lines[index])) {
        separator = index;
      }

      continue;
    }

    if (SEARCH_END.test(lines[index])) {
      end = index;
      break;
    }
  }

  if (separator === -1 || end === -1) {
    return {
      nextIndex: startIndex + 1,
      warning: {
        message: "Ignored an unterminated SEARCH/REPLACE block (missing ======= or >>>>>>>).",
        raw: lines.slice(startIndex, Math.min(lines.length, startIndex + 20)).join("\n"),
      },
    };
  }

  const search = trimBlockPadding(lines.slice(startIndex + 1, separator));
  const replace = trimBlockPadding(lines.slice(separator + 1, end));
  const raw = lines.slice(startIndex, end + 1).join("\n");
  const path = start.path ?? fallbackPath;

  if (path == null) {
    return {
      nextIndex: end + 1,
      warning: {
        message:
          "Ignored a SEARCH/REPLACE block with no file path. Put a `### File: path` heading or a `File: path` line before it.",
        raw,
      },
    };
  }

  if (search === "") {
    return {
      nextIndex: end + 1,
      warning: {
        message: `Ignored a SEARCH/REPLACE block for ${path} with an empty SEARCH section.`,
        raw,
      },
    };
  }

  if (search === replace) {
    return {
      nextIndex: end + 1,
      warning: {
        message: `Ignored a SEARCH/REPLACE block for ${path} whose SEARCH and REPLACE text are identical.`,
        raw,
      },
    };
  }

  return {
    nextIndex: end + 1,
    edit: {
      kind: "searchReplace",
      path,
      search,
      replace,
      replaceAll: start.replaceAll,
      raw,
    },
  };
}

function parseSearchBlocks(
  lines: string[],
  fallbackPath: string | undefined,
  edits: PatchEdit[],
  warnings: PatchWarning[],
): void {
  for (let index = 0; index < lines.length; index += 1) {
    const start = parseSearchStart(lines[index]);

    if (start == null) {
      continue;
    }

    const result = readSearchBlock(lines, index, fallbackPath, start);

    if (result.edit != null) {
      edits.push(result.edit);
    }

    if (result.warning != null) {
      warnings.push(result.warning);
    }

    index = result.nextIndex - 1;
  }
}

type TaggedContent = {
  content: string;
  nextIndex: number;
};

function readTaggedContent(
  lines: string[],
  startIndex: number,
  tagPattern: RegExp,
): TaggedContent | undefined {
  const first = lines[startIndex];
  const open = tagPattern.exec(first);

  if (open == null) {
    return undefined;
  }

  const tag = open[1];
  const bodyStart = open.index + open[0].length;
  const restOfFirst = first.slice(bodyStart);
  const closeSameLine = new RegExp(`</${tag}>`, "i").exec(restOfFirst);

  if (closeSameLine != null) {
    return {
      content: restOfFirst.slice(0, closeSameLine.index),
      nextIndex: startIndex + 1,
    };
  }

  const collected: string[] = [restOfFirst];

  for (let index = startIndex + 1; index < lines.length; index += 1) {
    const close = new RegExp(`</${tag}>`, "i").exec(lines[index]);

    if (close != null) {
      collected.push(lines[index].slice(0, close.index));

      return {
        content: trimBlockPadding(collected),
        nextIndex: index + 1,
      };
    }

    collected.push(lines[index]);
  }

  return undefined;
}

type XmlEditRead = {
  edit?: SearchReplaceEdit;
  warning?: PatchWarning;
  nextIndex: number;
};

function readXmlEdit(
  lines: string[],
  startIndex: number,
  fallbackPath: string | undefined,
): XmlEditRead | undefined {
  const oldBlock = readTaggedContent(lines, startIndex, XML_OLD);

  if (oldBlock == null) {
    return undefined;
  }

  let newIndex = oldBlock.nextIndex;
  let newBlock: TaggedContent | undefined;

  for (; newIndex < lines.length; newIndex += 1) {
    newBlock = readTaggedContent(lines, newIndex, XML_NEW);

    if (newBlock != null) {
      break;
    }

    if (
      XML_OLD.test(lines[newIndex]) ||
      explicitMarkerPath(lines[newIndex]) != null ||
      headingPath(lines[newIndex]) != null
    ) {
      break;
    }
  }

  if (newBlock == null) {
    return {
      nextIndex: oldBlock.nextIndex,
      warning: {
        message: "Ignored an <old_string> block without a following <new_string> block.",
        raw: lines.slice(startIndex, oldBlock.nextIndex).join("\n"),
      },
    };
  }

  const raw = lines.slice(startIndex, newBlock.nextIndex).join("\n");

  if (fallbackPath == null) {
    return {
      nextIndex: newBlock.nextIndex,
      warning: {
        message:
          "Ignored an <old_string>/<new_string> block with no file path. Add <file_path>path</file_path> before it.",
        raw,
      },
    };
  }

  if (oldBlock.content === "") {
    return {
      nextIndex: newBlock.nextIndex,
      warning: {
        message: `Ignored an empty <old_string> block for ${fallbackPath}.`,
        raw,
      },
    };
  }

  return {
    nextIndex: newBlock.nextIndex,
    edit: {
      kind: "searchReplace",
      path: fallbackPath,
      search: oldBlock.content,
      replace: newBlock.content,
      replaceAll: false,
      raw,
    },
  };
}

function parseXmlBlocks(
  lines: string[],
  fallbackPath: string | undefined,
  edits: PatchEdit[],
  warnings: PatchWarning[],
): void {
  for (let index = 0; index < lines.length; index += 1) {
    if (!XML_OLD.test(lines[index])) {
      continue;
    }

    const result = readXmlEdit(lines, index, fallbackPath);

    if (result == null) {
      continue;
    }

    if (result.edit != null) {
      edits.push(result.edit);
    }

    if (result.warning != null) {
      warnings.push(result.warning);
    }

    index = result.nextIndex - 1;
  }
}

function parseCodexBlock(
  lines: string[],
  fallbackPath: string | undefined,
  edits: PatchEdit[],
  warnings: PatchWarning[],
): void {
  let index = 0;

  while (index < lines.length) {
    const line = lines[index];
    const directive = CODEX_DIRECTIVE.exec(line);

    if (directive == null) {
      if (/^\*\*\*\s+Move to:/i.test(line)) {
        warnings.push({
          message: "Ignored a Codex move directive; move the file manually and re-apply the edit.",
          raw: line,
        });
      }

      index += 1;
      continue;
    }

    const operation = directive[1].toLowerCase();
    const path = cleanPathCandidate(directive[2], true) ?? fallbackPath;
    const directiveIndex = index;

    index += 1;

    if (path == null) {
      warnings.push({
        message: `Ignored a Codex ${operation} directive with no usable file path.`,
        raw: line,
      });

      continue;
    }

    if (operation === "delete") {
      edits.push({
        kind: "deleteFile",
        path,
        raw: `*** Delete File: ${path}`,
      });

      continue;
    }

    if (operation === "add") {
      const content: string[] = [];

      while (index < lines.length && !/^\*\*\*\s+/.test(lines[index])) {
        const body = lines[index];

        if (body.startsWith("+")) {
          content.push(body.slice(1));
        } else if (body.trim() === "") {
          content.push("");
        } else if (!body.startsWith("\\")) {
          content.push(body);
        }

        index += 1;
      }

      const text = content.join("\n") + (content.length > 0 ? "\n" : "");

      edits.push({
        kind: "writeFile",
        path,
        content: text,
        raw: lines.slice(directiveIndex, index).join("\n"),
      });

      continue;
    }

    /*
     * Codex update hunks do not carry line numbers. Convert each hunk into a
     * SEARCH/REPLACE pair, which has the same semantics and works against the
     * already-modified text when several hunks target one file.
     */
    while (index < lines.length && !/^\*\*\*\s+/.test(lines[index])) {
      if (!lines[index].startsWith("@@")) {
        index += 1;
        continue;
      }

      const search: string[] = [];
      const replace: string[] = [];
      const rawLines: string[] = [lines[index]];

      index += 1;

      while (index < lines.length && !/^\*\*\*\s+/.test(lines[index])) {
        const body = lines[index];

        if (body.startsWith("@@")) {
          break;
        }

        rawLines.push(body);

        if (body.startsWith("\\")) {
          index += 1;
          continue;
        }

        if (body.startsWith("+")) {
          replace.push(body.slice(1));
        } else if (body.startsWith("-")) {
          search.push(body.slice(1));
        } else if (body.startsWith(" ")) {
          const context = body.slice(1);
          search.push(context);
          replace.push(context);
        } else if (body.trim() === "") {
          search.push("");
          replace.push("");
        } else {
          search.push(body);
          replace.push(body);
        }

        index += 1;
      }

      if (search.length === 0) {
        warnings.push({
          message: `Ignored a Codex update hunk for ${path} with no context or removed lines.`,
          raw: rawLines.join("\n"),
        });

        continue;
      }

      edits.push({
        kind: "searchReplace",
        path,
        search: search.join("\n"),
        replace: replace.join("\n"),
        replaceAll: false,
        raw: rawLines.join("\n"),
      });
    }
  }
}

function isDiffLine(line: string): boolean {
  return (
    DIFF_HEADER.test(line) ||
    /^(?:index |--- |\+\+\+ |@@ |new file mode |deleted file mode |old mode |new mode |similarity index |dissimilarity index |rename from |rename to |copy from |copy to |Binary files |GIT binary patch|\\ No newline)/.test(
      line,
    ) ||
    /^[ +\-]/.test(line)
  );
}

function isDiffStart(lines: string[], index: number, fallbackPath: string | undefined): boolean {
  const line = lines[index];

  if (DIFF_HEADER.test(line)) {
    return true;
  }

  if (
    /^\s*---\s+\S/.test(line) &&
    /^\s*\+\+\+\s+\S/.test(lines[index + 1] ?? "") &&
    lines.slice(index + 2, index + 8).some((candidate) => /^@@\s/.test(candidate))
  ) {
    return true;
  }

  return fallbackPath != null && HUNK_HEADER.test(line);
}

function collectDiffLines(lines: string[], startIndex: number): { raw: string; nextIndex: number } {
  let index = startIndex;
  let sawHunk = false;

  while (index < lines.length) {
    const line = lines[index];

    if (index > startIndex && DIFF_HEADER.test(line)) {
      break;
    }

    if (/^\s*`{3,}|^\s*~{3,}/.test(line)) {
      break;
    }

    if (/^@@\s/.test(line)) {
      sawHunk = true;
    }

    if (line === "") {
      if (sawHunk) {
        break;
      }

      index += 1;
      continue;
    }

    if (!isDiffLine(line)) {
      break;
    }

    index += 1;
  }

  return {
    raw: lines.slice(startIndex, index).join("\n"),
    nextIndex: index,
  };
}

function parseDiffText(
  raw: string,
  fallbackPath: string | undefined,
  edits: PatchEdit[],
  warnings: PatchWarning[],
): void {
  let patches: StructuredPatch[];

  try {
    patches = parsePatch(raw);
  } catch (error) {
    warnings.push({
      message: `Could not parse the unified diff: ${error instanceof Error ? error.message : String(error)}`,
      raw,
    });

    return;
  }

  if (patches.length === 0) {
    warnings.push({ message: "Could not find a usable hunk in the unified diff.", raw });

    return;
  }

  for (const patch of patches) {
    const oldPath = normalizeDiffPath(patch.oldFileName);
    const newPath = normalizeDiffPath(patch.newFileName);

    if (newPath === "/dev/null" && oldPath != null) {
      edits.push({ kind: "deleteFile", path: oldPath, raw });
      continue;
    }

    const path = newPath ?? oldPath ?? fallbackPath;

    if (path == null || path === "/dev/null") {
      warnings.push({
        message:
          "Ignored a unified diff with no file name. Put a `### File: path` heading before it.",
        raw,
      });

      continue;
    }

    edits.push({ kind: "unifiedDiff", path, patch, raw });
  }
}

function looksLikeUnifiedDiff(content: string, fallbackPath: string | undefined): boolean {
  const lines = content.split("\n");
  const first = lines.find((line) => line.trim() !== "");

  if (first == null) {
    return false;
  }

  if (DIFF_HEADER.test(first) || /^---\s+\S/.test(first)) {
    return true;
  }

  return fallbackPath != null && HUNK_HEADER.test(first);
}

function processFence(
  fence: Fence,
  currentPath: string | undefined,
  edits: PatchEdit[],
  warnings: PatchWarning[],
): void {
  const content = fence.lines.join("\n");
  const fallbackPath = fence.infoPath ?? currentPath;
  const trimmed = content.trimStart();

  if (
    trimmed.startsWith("*** Begin Patch") ||
    /^\*\*\*\s+(?:Add|Update|Delete)\s+File:/i.test(trimmed)
  ) {
    const inner = content.split("\n");

    parseCodexBlock(
      inner.filter((line) => !/^\*\*\*\s+(?:Begin|End) Patch\s*$/.test(line)),
      fallbackPath,
      edits,
      warnings,
    );

    return;
  }

  if (parseSearchStart(trimmed.split("\n", 1)[0] ?? "") != null) {
    parseSearchBlocks(content.split("\n"), fallbackPath, edits, warnings);

    return;
  }

  if (XML_OLD.test(trimmed)) {
    parseXmlBlocks(content.split("\n"), fallbackPath, edits, warnings);

    return;
  }

  if (looksLikeUnifiedDiff(content, fallbackPath)) {
    parseDiffText(content, fallbackPath, edits, warnings);

    return;
  }

  const language = fence.info.trim().split(/\s+/, 1)[0]?.toLowerCase() ?? "";

  if (language === "diff" || language === "patch") {
    parseDiffText(content, fallbackPath, edits, warnings);

    return;
  }

  if (fallbackPath == null) {
    /*
     * A plain code fence with no file marker is almost always an example in
     * prose, not an edit. Ignore it instead of guessing.
     */
    return;
  }

  const text = content.endsWith("\n") ? content : `${content}\n`;

  edits.push({
    kind: "writeFile",
    path: fallbackPath,
    content: text,
    raw: content,
  });
}

function dedupeWholeFileEdits(edits: PatchEdit[], warnings: PatchWarning[]): PatchEdit[] {
  const indexes = new Map<string, number>();
  const result: PatchEdit[] = [];

  for (const edit of edits) {
    if (edit.kind !== "writeFile") {
      result.push(edit);
      continue;
    }

    const existing = indexes.get(edit.path);

    if (existing == null) {
      indexes.set(edit.path, result.length);
      result.push(edit);
      continue;
    }

    warnings.push({
      message:
        `Found ${edit.path} as a full-file block more than once; only the last block is used. ` +
        "Use SEARCH/REPLACE blocks if the file needs several separate changes.",
      raw: edit.raw,
    });

    result[existing] = edit;
  }

  return result;
}

/**
 * Parse a pasted chat response into file edits. Unsupported or ambiguous
 * fragments are reported as warnings instead of silently changing a file.
 */
export function parsePatchDocument(text: string): ParsedPatchDocument {
  const lines = normalizeNewlines(text).split("\n");
  const edits: PatchEdit[] = [];
  const warnings: PatchWarning[] = [];
  let currentPath: string | undefined;
  let fence: Fence | undefined;

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];

    if (fence != null) {
      const closing = /^\s{0,3}(`{3,}|~{3,})\s*$/.exec(line);

      if (
        closing != null &&
        closing[1][0] === fence.marker[0] &&
        closing[1].length >= fence.marker.length
      ) {
        processFence(fence, currentPath, edits, warnings);
        fence = undefined;
      } else {
        fence.lines.push(line);
      }

      continue;
    }

    const opening = /^\s{0,3}(`{3,}|~{3,})(.*)$/.exec(line);

    if (opening != null) {
      const info = opening[2].trim();
      const infoPath = pathFromFenceInfo(info) ?? pathOnPreviousLine(lines, index);

      if (infoPath != null) {
        currentPath = infoPath;
      }

      fence = {
        marker: opening[1],
        info,
        infoPath,
        lines: [],
      };

      continue;
    }

    if (/^\*\*\*\s+Begin Patch\s*$/i.test(line)) {
      let end = index + 1;

      while (end < lines.length && !/^\*\*\*\s+End Patch\s*$/i.test(lines[end])) {
        end += 1;
      }

      parseCodexBlock(lines.slice(index + 1, end), currentPath, edits, warnings);

      index = end;
      continue;
    }

    const markerPath = explicitMarkerPath(line) ?? headingPath(line);

    if (markerPath != null) {
      currentPath = markerPath;

      /*
       * A heading can carry a path and still be followed by a diff or a
       * SEARCH block on the same scan. Do not `continue` when the line also
       * starts XML content.
       */
      if (!XML_OLD.test(line)) {
        continue;
      }
    }

    if (XML_OLD.test(line)) {
      const result = readXmlEdit(lines, index, currentPath);

      if (result != null) {
        if (result.edit != null) {
          edits.push(result.edit);
        }

        if (result.warning != null) {
          warnings.push(result.warning);
        }

        index = result.nextIndex - 1;
        continue;
      }
    }

    const searchStart = parseSearchStart(line);

    if (searchStart != null) {
      /*
       * Aider and similar tools often put the bare path on the line directly
       * above the first SEARCH marker instead of using a heading.
       */
      if (searchStart.path == null) {
        const previousPath = pathOnPreviousLine(lines, index);

        if (previousPath != null) {
          currentPath = previousPath;
        }
      }

      const result = readSearchBlock(lines, index, currentPath, searchStart);

      if (result.edit != null) {
        edits.push(result.edit);
      }

      if (result.warning != null) {
        warnings.push(result.warning);
      }

      index = result.nextIndex - 1;
      continue;
    }

    if (isDiffStart(lines, index, currentPath)) {
      const collected = collectDiffLines(lines, index);

      parseDiffText(collected.raw, currentPath, edits, warnings);
      index = collected.nextIndex - 1;
    }
  }

  return {
    edits: dedupeWholeFileEdits(edits, warnings),
    warnings,
  };
}
