import type * as vscodeType from "vscode";

import { toolDefinition, type AnyTool } from "@tanstack/ai";
import { toStandardJsonSchema } from "@valibot/to-json-schema";
import { applyPatch } from "diff";
import ignore from "ignore";
import pLimit from "p-limit";
import { estimateTokenCount, sliceByTokens } from "tokenx";
import * as v from "valibot";

import { globToRegExp, isGlobPattern, matchesFindPattern } from "./globMatch.js";
import { MAX_TOOL_FILE_BYTES, type AiChatSettings } from "./settings.js";

/*
 * Workspace tools exposed to the model.
 *
 * Every path is validated to stay inside the workspace root, file reads are
 * size/binary capped, and destructive operations honour the "confirm file
 * writes" setting with a modal confirmation.
 *
 * Results are clipped by token budget, not just character count. A single
 * read_file/read_files call can otherwise fill the whole context window.
 */

export type ToolResult = {
  /** JSON string returned to the model as the tool message. */
  content: string;
  ok: boolean;
  /** Short outcome shown on the tool card in the chat transcript. */
  summary: string;
  declined?: boolean;
};

type ToolPayload = {
  ok: boolean;
  summary: string;
  declined?: boolean;
  error?: string;
  [key: string]: unknown;
};

type IgnoreMatcher = ReturnType<typeof ignore>;

const SEARCH_SKIP_DIRECTORIES = new Set([
  "node_modules",
  ".git",
  "_git",
  ".hg",
  ".svn",
  "dist",
  "build",
  "out",
  "coverage",
  ".next",
  ".nuxt",
  ".cache",
]);

/** An explicit path inside node_modules/dist/etc. should be searched, not skipped. */
function targetsIgnoredDirectory(path: string | undefined): boolean {
  const first = path
    ?.trim()
    .replace(/\\/g, "/")
    .split("/")
    .find((part) => part.length > 0);

  return first != null && SEARCH_SKIP_DIRECTORIES.has(first.toLowerCase());
}

const SEARCH_MAX_FILES = 4000;
const SEARCH_MAX_RESULTS = 500;
const SEARCH_MAX_PATH_MATCHES = 100;
const SEARCH_LINE_MAX_CHARACTERS = 240;
const SEARCH_MAX_TOKENS = 4000;
const FIND_MAX_RESULTS = 500;
const FIND_MAX_TOKENS = 3000;

const READ_FILE_MAX_TOKENS = 4000;
const READ_FILES_MAX_PATHS = 20;
const READ_FILES_TOTAL_TOKENS = 8000;

const LIST_DEFAULT_MAX_ENTRIES = 1000;
const LIST_HARD_MAX_ENTRIES = 10000;
const LIST_MAX_TOKENS = 4000;

const IGNORE_CACHE = new Map<string, { mtime: number; matcher: IgnoreMatcher | undefined }>();

function schema<T extends v.GenericSchema>(value: T) {
  return toStandardJsonSchema(value);
}

const PATH_SCHEMA = v.pipe(
  v.string(),
  v.description("Relative path from the workspace root, for example: src/index.ts"),
);

const LINE_SCHEMA = v.pipe(v.number(), v.integer(), v.minValue(1));

const readFileDef = toolDefinition({
  name: "read_file",
  description:
    "Read a UTF-8 text file from the workspace. Use startLine/endLine (1-based, inclusive) " +
    "to read only a relevant section of a large file. Returns the content plus line metadata. " +
    "Paths are relative to the workspace root.",
  inputSchema: schema(
    v.object({
      path: PATH_SCHEMA,
      startLine: v.optional(LINE_SCHEMA),
      endLine: v.optional(LINE_SCHEMA),
    }),
  ),
});

const readFilesDef = toolDefinition({
  name: "read_files",
  description:
    "Read several UTF-8 text files in one call. Prefer this over multiple read_file calls when " +
    "you already know which files you need. Optionally pass startLine/endLine to read the same " +
    "line range from every file. Paths are relative to the workspace root.",
  inputSchema: schema(
    v.object({
      paths: v.pipe(
        v.array(v.string()),
        v.description('Relative file paths, for example ["src/index.ts", "README.md"].'),
      ),
      startLine: v.optional(LINE_SCHEMA),
      endLine: v.optional(LINE_SCHEMA),
    }),
  ),
});

const writeFileDef = toolDefinition({
  name: "write_file",
  description:
    "Create or replace a UTF-8 text file in the workspace. Creates missing parent directories. " +
    "Prefer edit_file for small changes to an existing file; use write_file only for new files " +
    "or full rewrites. Paths are relative to the workspace root.",
  inputSchema: schema(
    v.object({
      path: PATH_SCHEMA,
      content: v.pipe(v.string(), v.description("Full UTF-8 text content to write.")),
    }),
  ),
});

const editFileDef = toolDefinition({
  name: "edit_file",
  description:
    "Replace an exact span of text in an existing workspace file. Prefer this over write_file " +
    "for small changes: pass the old text and the replacement text. If the exact text is not " +
    "found, a fuzzy match is attempted. Set replaceAll to replace every exact occurrence.",
  inputSchema: schema(
    v.object({
      path: PATH_SCHEMA,
      oldString: v.pipe(
        v.string(),
        v.minLength(1),
        v.description(
          "Exact text to find in the file. Include enough surrounding context to be unique.",
        ),
      ),
      newString: v.pipe(
        v.string(),
        v.description("Replacement text. Use an empty string to delete."),
      ),
      replaceAll: v.optional(
        v.pipe(v.boolean(), v.description("Replace every exact occurrence. Defaults to false.")),
      ),
    }),
  ),
});

const applyPatchDef = toolDefinition({
  name: "apply_patch",
  description:
    "Apply a unified diff patch to an existing workspace file. Use this for multi-hunk edits. " +
    "The patch must apply cleanly (a small fuzz factor is allowed). Paths are relative to the " +
    "workspace root.",
  inputSchema: schema(
    v.object({
      path: PATH_SCHEMA,
      patch: v.pipe(
        v.string(),
        v.minLength(1),
        v.description("Unified diff text with @@ hunks, as produced by git diff."),
      ),
    }),
  ),
});

const listDirectoryDef = toolDefinition({
  name: "list_directory",
  description:
    "List files and subdirectories in a workspace directory. Set recursive to true to list every " +
    "nested file in one call. Use '.' for the workspace root. Respects .gitignore unless " +
    "includeIgnored is true.",
  inputSchema: schema(
    v.object({
      path: v.optional(
        v.pipe(v.string(), v.description("Optional relative directory path. Defaults to '.'.")),
      ),
      recursive: v.optional(
        v.pipe(
          v.boolean(),
          v.description(
            "Walk all nested directories and return a flat list of paths. Defaults to false.",
          ),
        ),
      ),
      includeIgnored: v.optional(
        v.pipe(
          v.boolean(),
          v.description(
            "When recursive, also descend into node_modules, .git, _git, dist, and similar folders. Defaults to false.",
          ),
        ),
      ),
      maxEntries: v.optional(
        v.pipe(
          v.number(),
          v.integer(),
          v.minValue(1),
          v.description(
            `Maximum number of entries to return when recursive (default ${LIST_DEFAULT_MAX_ENTRIES}, maximum ${LIST_HARD_MAX_ENTRIES}).`,
          ),
        ),
      ),
    }),
  ),
});

const createDirectoryDef = toolDefinition({
  name: "create_directory",
  description:
    "Create a directory (and any missing parents) in the workspace. Paths are relative to the workspace root.",
  inputSchema: schema(v.object({ path: PATH_SCHEMA })),
});

const deleteFileDef = toolDefinition({
  name: "delete_file",
  description:
    "Delete a file, or a directory when recursive is true. Paths are relative to the workspace root.",
  inputSchema: schema(
    v.object({
      path: PATH_SCHEMA,
      recursive: v.optional(
        v.pipe(
          v.boolean(),
          v.description("Delete a directory and everything inside it. Defaults to false."),
        ),
      ),
    }),
  ),
});

const moveFileDef = toolDefinition({
  name: "move_file",
  description:
    "Move or rename a file or directory inside the workspace. Creates missing parent directories for the destination.",
  inputSchema: schema(
    v.object({
      from: PATH_SCHEMA,
      to: v.pipe(v.string(), v.description("Destination path relative to the workspace root.")),
    }),
  ),
});

const getFileInfoDef = toolDefinition({
  name: "get_file_info",
  description:
    "Return metadata (type, size, modified time) for a file or directory in the workspace.",
  inputSchema: schema(v.object({ path: PATH_SCHEMA })),
});

const findFilesDef = toolDefinition({
  name: "find_files",
  description:
    "Find files and folders by name or glob pattern (for example App.tsx, *.css, **/*.tsx, src/**). " +
    "Returns matching paths. Use this instead of search_files when you are looking for a filename. " +
    "Respects .gitignore unless includeIgnored is true.",
  inputSchema: schema(
    v.object({
      pattern: v.pipe(
        v.string(),
        v.description("Filename substring or glob pattern. Glob supports *, ?, and **."),
      ),
      path: v.optional(
        v.pipe(
          v.string(),
          v.description("Optional relative directory to search. Defaults to the workspace root."),
        ),
      ),
      includeIgnored: v.optional(
        v.pipe(
          v.boolean(),
          v.description(
            "Also search node_modules, .git, _git, dist, and similar folders. Defaults to false.",
          ),
        ),
      ),
      maxResults: v.optional(
        v.pipe(
          v.number(),
          v.integer(),
          v.minValue(1),
          v.description(
            `Maximum number of matches to return (default 100, maximum ${FIND_MAX_RESULTS}).`,
          ),
        ),
      ),
    }),
  ),
});

const searchFilesDef = toolDefinition({
  name: "search_files",
  description:
    "Search text files in the workspace for a string or regular expression. Returns matching paths, " +
    "line numbers, and line text. Plain-text queries also match file paths. For filenames use " +
    "find_files. Respects .gitignore unless includeIgnored is true.",
  inputSchema: schema(
    v.object({
      query: v.pipe(
        v.string(),
        v.description("Text to search for (or a regular expression when isRegex is true)."),
      ),
      path: v.optional(
        v.pipe(
          v.string(),
          v.description("Optional relative directory to search. Defaults to the workspace root."),
        ),
      ),
      isRegex: v.optional(
        v.pipe(
          v.boolean(),
          v.description("Treat query as a JavaScript regular expression. Defaults to false."),
        ),
      ),
      includeIgnored: v.optional(
        v.pipe(
          v.boolean(),
          v.description(
            "Also search node_modules, .git, _git, dist, and similar folders. Defaults to false.",
          ),
        ),
      ),
      maxResults: v.optional(
        v.pipe(
          v.number(),
          v.integer(),
          v.minValue(1),
          v.description(
            `Maximum number of matches to return (default 100, maximum ${SEARCH_MAX_RESULTS}).`,
          ),
        ),
      ),
    }),
  ),
});

const openFileDef = toolDefinition({
  name: "open_file",
  description:
    "Open a workspace file in the editor and optionally jump to a 1-based line number. Use this to show the user a relevant file.",
  inputSchema: schema(
    v.object({
      path: PATH_SCHEMA,
      line: v.optional(
        v.pipe(
          v.number(),
          v.integer(),
          v.minValue(1),
          v.description("Optional 1-based line number to reveal."),
        ),
      ),
    }),
  ),
});

export const WORKSPACE_TOOL_PROMPT =
  "You can inspect and modify the current workspace using tools: read_file, read_files, " +
  "write_file, edit_file, apply_patch, list_directory, create_directory, delete_file, move_file, " +
  "get_file_info, find_files, search_files, and open_file. All paths are relative to the workspace " +
  "root. Before reading a large file, use search_files with path set to that file and read only " +
  "the matching lines. If read_file reports truncated or gives nextStartLine, continue from that " +
  "line and never request the same range again. Use read_file with startLine/endLine to inspect a " +
  "large file without reading all of it, and read_files when you need several files. Set " +
  "isRegex: true when a query contains |, *, or other regular-expression syntax. To inspect an " +
  "installed dependency, pass path: node_modules/<package>; an explicit path inside node_modules " +
  "is searched even though it is normally ignored. Prefer edit_file " +
  "for small changes and apply_patch for multi-hunk edits; use write_file only for new files or " +
  "full rewrites. Use find_files for filenames or glob patterns, and search_files for file " +
  "contents. Use list_directory, find_files, search_files, and read_file before writing, and never " +
  "attempt to access paths outside the workspace. Batch independent reads with read_files and " +
  "avoid reading the same file twice. Never repeat an identical tool call: if a result did not " +
  "help, change the arguments, search instead, or answer with what you have. After each tool " +
  "result, either call another tool or give the final answer; do not end the turn after a tool " +
  "call. After using tools, summarize what changed.";

function workspaceToolUri(
  vscode: typeof vscodeType,
  workspaceRootUri: vscodeType.Uri,
  relativePath: string,
): { uri: vscodeType.Uri; segments: string[]; path: string } {
  const normalized = relativePath.trim().replace(/\\/g, "/");

  if (normalized.length === 0) {
    throw new Error("Path must be a non-empty relative workspace path.");
  }

  if (normalized.startsWith("/") || /^[a-zA-Z]:/.test(normalized)) {
    throw new Error("Path must be relative to the workspace root.");
  }

  const segments = normalized.split("/").filter((segment) => segment.length > 0 && segment !== ".");

  if (segments.length === 0) {
    if (normalized === ".") {
      return { uri: workspaceRootUri, segments: [], path: "." };
    }

    throw new Error("Path must be a non-empty relative workspace path.");
  }

  if (segments.some((segment) => segment === "..")) {
    throw new Error("Path must remain inside the authorized workspace.");
  }

  const uri = vscode.Uri.joinPath(workspaceRootUri, ...segments);
  const rootPath = workspaceRootUri.path.replace(/\/+$/, "");
  const uriPath = uri.path.replace(/\/+$/, "");

  if (uriPath !== rootPath && !uriPath.startsWith(`${rootPath}/`)) {
    throw new Error("Path must remain inside the authorized workspace.");
  }

  return { uri, segments, path: segments.join("/") };
}

function parentSegments(segments: string[]): string[] {
  return segments.slice(0, -1);
}

async function ensureWorkspaceDirectory(
  vscode: typeof vscodeType,
  workspaceRootUri: vscodeType.Uri,
  segments: string[],
): Promise<void> {
  for (let index = 1; index <= segments.length; index += 1) {
    const uri = vscode.Uri.joinPath(workspaceRootUri, ...segments.slice(0, index));

    try {
      await vscode.workspace.fs.stat(uri);
    } catch {
      await vscode.workspace.fs.createDirectory(uri);
    }
  }
}

function isDirectoryType(type: vscodeType.FileType): boolean {
  // FileType.Directory === 2. Keep this numeric so the helper stays free of a
  // runtime `vscode` import.
  return (type & 2) !== 0;
}

async function confirmMutation(
  vscode: typeof vscodeType,
  settings: AiChatSettings,
  message: string,
  action: string,
): Promise<boolean> {
  if (!settings.confirmWrites) {
    return true;
  }

  const choice = await vscode.window.showWarningMessage(message, { modal: true }, action);

  return choice === action;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function success(summary: string, data: Record<string, unknown> = {}): ToolPayload {
  return { ok: true, summary, ...data };
}

function failure(error: unknown): ToolPayload {
  const message = errorText(error);

  return { ok: false, summary: message, error: message };
}

function decline(reason: string): ToolPayload {
  return { ok: false, declined: true, summary: reason, error: reason };
}

async function readTextFile(
  vscode: typeof vscodeType,
  uri: vscodeType.Uri,
  path: string,
): Promise<string> {
  const stat = await vscode.workspace.fs.stat(uri);

  if (isDirectoryType(stat.type)) {
    throw new Error(`Not a file: ${path}`);
  }

  if (stat.size > MAX_TOOL_FILE_BYTES) {
    throw new Error(
      `File is too large to read (${stat.size} bytes; limit ${MAX_TOOL_FILE_BYTES}). ` +
        "Use read_file with startLine/endLine on a smaller file, or search first.",
    );
  }

  const bytes = await vscode.workspace.fs.readFile(uri);

  if (bytes.byteLength > MAX_TOOL_FILE_BYTES) {
    throw new Error(
      `File is too large to read (${bytes.byteLength} bytes; limit ${MAX_TOOL_FILE_BYTES}).`,
    );
  }

  const content = new TextDecoder().decode(bytes);

  if (content.includes("\u0000")) {
    throw new Error(`Not a UTF-8 text file: ${path}`);
  }

  return content;
}

function selectLines(
  content: string,
  startLine?: number,
  endLine?: number,
): { content: string; startLine: number; endLine: number; totalLines: number } {
  const lines = content.split(/\r?\n/);
  const totalLines = lines.length;
  const start = Math.min(Math.max(1, startLine ?? 1), totalLines);
  const end = Math.min(Math.max(start, endLine ?? totalLines), totalLines);

  return {
    content: lines.slice(start - 1, end).join("\n"),
    startLine: start,
    endLine: end,
    totalLines,
  };
}

function clipTextToTokens(
  text: string,
  maxTokens: number,
): { text: string; tokens: number; truncated: boolean; lines: number } {
  const tokens = estimateTokenCount(text);
  const countLines = (value: string) => (value.length === 0 ? 0 : value.split(/\r?\n/).length);

  if (tokens <= maxTokens) {
    return { text, tokens, truncated: false, lines: countLines(text) };
  }

  const clipped = sliceByTokens(text, 0, maxTokens);

  return {
    text: `${clipped}\n… (truncated)`,
    tokens: maxTokens,
    truncated: true,
    lines: countLines(clipped),
  };
}

function trimItemsByTokens<T>(
  items: readonly T[],
  maxTokens: number,
): { items: T[]; truncated: boolean } {
  const result: T[] = [];
  let total = 0;

  for (const item of items) {
    const itemTokens = estimateTokenCount(JSON.stringify(item));

    if (result.length > 0 && total + itemTokens > maxTokens) {
      return { items: result, truncated: true };
    }

    total += itemTokens;
    result.push(item);
  }

  return { items: result, truncated: false };
}

async function loadWorkspaceIgnore(
  vscode: typeof vscodeType,
  workspaceRootUri: vscodeType.Uri,
): Promise<IgnoreMatcher | undefined> {
  const key = workspaceRootUri.toString();
  const gitignoreUri = vscode.Uri.joinPath(workspaceRootUri, ".gitignore");
  let mtime = -1;

  try {
    mtime = (await vscode.workspace.fs.stat(gitignoreUri)).mtime;
  } catch {
    // No .gitignore; the cache entry still avoids a stat on every call.
  }

  const cached = IGNORE_CACHE.get(key);

  if (cached != null && cached.mtime === mtime) {
    return cached.matcher;
  }

  let matcher: IgnoreMatcher | undefined;

  if (mtime >= 0) {
    try {
      const text = new TextDecoder().decode(await vscode.workspace.fs.readFile(gitignoreUri));
      const trimmed = text.trim();

      if (trimmed.length > 0) {
        matcher = ignore().add(trimmed);
      }
    } catch {
      matcher = undefined;
    }
  }

  IGNORE_CACHE.set(key, { mtime, matcher });

  return matcher;
}

function isIgnored(matcher: IgnoreMatcher | undefined, path: string, directory: boolean): boolean {
  if (matcher == null || path.length === 0 || path === ".") {
    return false;
  }

  try {
    return matcher.ignores(directory ? `${path}/` : path);
  } catch {
    return false;
  }
}

type SearchMatch = {
  path: string;
  line: number;
  text: string;
};

async function searchWorkspace(
  vscode: typeof vscodeType,
  root: { uri: vscodeType.Uri; path: string },
  query: string,
  isRegex: boolean,
  maxResults: number,
  includeIgnored: boolean,
  ignoreMatcher: IgnoreMatcher | undefined,
): Promise<{
  matches: SearchMatch[];
  pathMatches: string[];
  files: number;
  truncated: boolean;
}> {
  const matcher = isRegex
    ? new RegExp(query, "i")
    : {
        test(line: string) {
          return line.toLowerCase().includes(query.toLowerCase());
        },
      };

  const matches: SearchMatch[] = [];
  const pathMatches: string[] = [];
  const queue: { uri: vscodeType.Uri; path: string }[] = [root];
  const lowerQuery = query.toLowerCase();
  let files = 0;
  let truncated = false;

  while (queue.length > 0 && !truncated) {
    const current = queue.shift()!;
    let entries: [string, vscodeType.FileType][];

    try {
      entries = await vscode.workspace.fs.readDirectory(current.uri);
    } catch {
      continue;
    }

    for (const [name, type] of entries) {
      const childPath = current.path === "." ? name : `${current.path}/${name}`;
      const childUri = vscode.Uri.joinPath(current.uri, name);
      const directory = isDirectoryType(type);

      if (
        directory &&
        ((!includeIgnored && SEARCH_SKIP_DIRECTORIES.has(name.toLowerCase())) ||
          (!includeIgnored && isIgnored(ignoreMatcher, childPath, true)))
      ) {
        continue;
      }

      if (directory) {
        queue.push({ uri: childUri, path: childPath });
        continue;
      }

      if (!includeIgnored && isIgnored(ignoreMatcher, childPath, false)) {
        continue;
      }

      files += 1;

      if (files > SEARCH_MAX_FILES) {
        truncated = true;
        break;
      }

      if (
        !isRegex &&
        pathMatches.length < SEARCH_MAX_PATH_MATCHES &&
        childPath.toLowerCase().includes(lowerQuery)
      ) {
        pathMatches.push(childPath);
      }

      let content: string;

      try {
        content = await readTextFile(vscode, childUri, childPath);
      } catch {
        continue;
      }

      const lines = content.split(/\r?\n/);

      for (let index = 0; index < lines.length; index += 1) {
        const line = lines[index];

        if (!matcher.test(line)) {
          continue;
        }

        matches.push({
          path: childPath,
          line: index + 1,
          text:
            line.length > SEARCH_LINE_MAX_CHARACTERS
              ? `${line.slice(0, SEARCH_LINE_MAX_CHARACTERS)}…`
              : line,
        });

        if (matches.length >= maxResults) {
          truncated = true;
          break;
        }
      }

      if (truncated) {
        break;
      }
    }
  }

  return { matches, pathMatches, files, truncated };
}

type ListedEntry = {
  path: string;
  type: "file" | "directory";
};

async function listWorkspaceTree(
  vscode: typeof vscodeType,
  root: { uri: vscodeType.Uri; path: string },
  includeIgnored: boolean,
  maxEntries: number,
  ignoreMatcher: IgnoreMatcher | undefined,
): Promise<{ entries: ListedEntry[]; truncated: boolean }> {
  const entries: ListedEntry[] = [];
  const queue: { uri: vscodeType.Uri; path: string }[] = [root];
  let truncated = false;

  while (queue.length > 0 && !truncated) {
    const current = queue.shift()!;
    let children: [string, vscodeType.FileType][];

    try {
      children = await vscode.workspace.fs.readDirectory(current.uri);
    } catch {
      continue;
    }

    for (const [name, type] of children) {
      const childPath =
        current.path === "." || current.path.length === 0 ? name : `${current.path}/${name}`;
      const directory = isDirectoryType(type);

      if (
        !includeIgnored &&
        (SEARCH_SKIP_DIRECTORIES.has(name.toLowerCase()) ||
          isIgnored(ignoreMatcher, childPath, directory))
      ) {
        continue;
      }

      entries.push({
        path: childPath,
        type: directory ? "directory" : "file",
      });

      if (entries.length >= maxEntries) {
        truncated = true;
        break;
      }

      if (directory) {
        queue.push({ uri: vscode.Uri.joinPath(current.uri, name), path: childPath });
      }
    }
  }

  entries.sort((left, right) => left.path.localeCompare(right.path));

  return { entries, truncated };
}

export type StringEditResult = {
  text: string;
  replacements: number;
  fuzzy: boolean;
};

/**
 * Apply an exact replace, or a fuzzy diff-match-patch replace when the exact
 * old text is not present. Exported for tests.
 */
export function applyStringEdit(
  source: string,
  oldString: string,
  newString: string,
  replaceAll: boolean,
): StringEditResult {
  if (oldString.length === 0) {
    throw new Error("oldString must not be empty.");
  }

  if (oldString === newString) {
    throw new Error("oldString and newString are identical.");
  }

  if (source.includes(oldString)) {
    const replacements = replaceAll ? source.split(oldString).length - 1 : 1;
    const text = replaceAll
      ? source.split(oldString).join(newString)
      : source.slice(0, source.indexOf(oldString)) +
        newString +
        source.slice(source.indexOf(oldString) + oldString.length);

    return { text, replacements, fuzzy: false };
  }

  if (replaceAll) {
    throw new Error("replaceAll requires an exact match, but oldString was not found.");
  }

  /*
   * Fuzzy fallback: compare whole lines with indentation and repeated spaces
   * collapsed. This handles the common "the model reproduced the line with
   * slightly different whitespace" case without the corruption risk of a
   * character-level patch applied at the wrong offset.
   */
  const eol = source.includes("\r\n") ? "\r\n" : "\n";
  const sourceLines = source.split(/\r?\n/);
  const oldLines = oldString.split(/\r?\n/);
  const normalizedOld = oldLines.map(normalizeLineForFuzzyMatch);

  for (let index = 0; index + oldLines.length <= sourceLines.length; index += 1) {
    let matches = true;

    for (let offset = 0; offset < oldLines.length; offset += 1) {
      if (normalizeLineForFuzzyMatch(sourceLines[index + offset]) !== normalizedOld[offset]) {
        matches = false;
        break;
      }
    }

    if (!matches) {
      continue;
    }

    const replacementLines = newString.split(/\r?\n/);
    const text = [
      ...sourceLines.slice(0, index),
      ...replacementLines,
      ...sourceLines.slice(index + oldLines.length),
    ].join(eol);

    return { text, replacements: 1, fuzzy: true };
  }

  throw new Error(
    "Could not find oldString in the file. Read the file again and pass the exact text " +
      "(including indentation); fuzzy matching only ignores whitespace differences.",
  );
}

function normalizeLineForFuzzyMatch(line: string): string {
  return line.trim().replace(/\s+/g, " ");
}

export type WorkspaceToolContext = {
  vscode: typeof vscodeType;
  workspaceRootUri: vscodeType.Uri;
  settings: AiChatSettings;
};

/**
 * Build the tool set for one request. The execute closures capture the
 * workspace root and settings, so the tools never need a global vscode import.
 */
export function createWorkspaceTools(context: WorkspaceToolContext): AnyTool[] {
  const { vscode, workspaceRootUri, settings } = context;

  return [
    readFileDef.server(async (args) => {
      try {
        const target = workspaceToolUri(vscode, workspaceRootUri, args.path);
        const content = await readTextFile(vscode, target.uri, target.path);
        const selected = selectLines(content, args.startLine, args.endLine);
        const clipped = clipTextToTokens(selected.content, READ_FILE_MAX_TOKENS);
        const includedEnd = clipped.truncated
          ? selected.startLine + Math.max(0, clipped.lines - 1)
          : selected.endLine;
        const nextStartLine = includedEnd < selected.totalLines ? includedEnd + 1 : undefined;
        const notes = [
          clipped.truncated ? "truncated" : "",
          nextStartLine != null ? `continue at line ${nextStartLine}` : "",
        ]
          .filter((note) => note.length > 0)
          .join(", ");

        return success(
          `Read ${target.path} (lines ${selected.startLine}-${includedEnd} of ${selected.totalLines})` +
            (notes.length > 0 ? ` — ${notes}` : ""),
          {
            path: target.path,
            content: clipped.text,
            startLine: selected.startLine,
            endLine: includedEnd,
            requestedEndLine: selected.endLine,
            nextStartLine,
            totalLines: selected.totalLines,
            truncated: clipped.truncated,
            tokens: clipped.tokens,
          },
        );
      } catch (error) {
        return failure(error);
      }
    }),

    readFilesDef.server(async (args) => {
      try {
        if (args.paths.length === 0) {
          throw new Error("paths must contain at least one file path.");
        }

        const requested = args.paths.slice(0, READ_FILES_MAX_PATHS);
        const skipped = args.paths.slice(READ_FILES_MAX_PATHS);
        const limit = pLimit(4);
        const results = await Promise.all(
          requested.map((rawPath) =>
            limit(async () => {
              try {
                const target = workspaceToolUri(vscode, workspaceRootUri, rawPath);
                const content = await readTextFile(vscode, target.uri, target.path);
                const selected = selectLines(content, args.startLine, args.endLine);
                const clipped = clipTextToTokens(selected.content, READ_FILE_MAX_TOKENS);
                const includedEnd = clipped.truncated
                  ? selected.startLine + Math.max(0, clipped.lines - 1)
                  : selected.endLine;
                const nextStartLine =
                  includedEnd < selected.totalLines ? includedEnd + 1 : undefined;

                return {
                  ok: true as const,
                  file: {
                    path: target.path,
                    content: clipped.text,
                    startLine: selected.startLine,
                    endLine: includedEnd,
                    requestedEndLine: selected.endLine,
                    nextStartLine,
                    totalLines: selected.totalLines,
                    truncated: clipped.truncated,
                    tokens: clipped.tokens,
                  },
                };
              } catch (error) {
                return {
                  ok: false as const,
                  error: { path: rawPath, error: errorText(error) },
                };
              }
            }),
          ),
        );

        const files: {
          path: string;
          content: string;
          startLine: number;
          endLine: number;
          requestedEndLine: number;
          nextStartLine?: number;
          totalLines: number;
          truncated: boolean;
          tokens: number;
        }[] = [];
        const errors: { path: string; error: string }[] = [];
        const overBudget: string[] = [];
        let remaining = READ_FILES_TOTAL_TOKENS;

        for (const result of results) {
          if (!result.ok) {
            errors.push(result.error);
            continue;
          }

          if (result.file.tokens > remaining) {
            overBudget.push(result.file.path);
            continue;
          }

          remaining -= result.file.tokens;
          files.push(result.file);
        }

        const payload = success(
          files.length > 0
            ? `Read ${files.length} file${files.length === 1 ? "" : "s"}` +
                (errors.length > 0
                  ? ` (${errors.length} error${errors.length === 1 ? "" : "s"})`
                  : "") +
                (overBudget.length > 0 ? ` (${overBudget.length} over budget)` : "")
            : `No files read (${errors.length} error${errors.length === 1 ? "" : "s"})`,
          {
            files,
            errors,
            ...(skipped.length > 0 ? { skipped } : {}),
            ...(overBudget.length > 0 ? { overBudget } : {}),
          },
        );

        if (files.length === 0) {
          payload.ok = false;
          payload.error = "No files could be read.";
        }

        return payload;
      } catch (error) {
        return failure(error);
      }
    }),

    writeFileDef.server(async (args) => {
      try {
        const target = workspaceToolUri(vscode, workspaceRootUri, args.path);
        const bytes = new TextEncoder().encode(args.content);

        if (bytes.byteLength > MAX_TOOL_FILE_BYTES) {
          throw new Error(
            `Content is too large to write (${bytes.byteLength} bytes; limit ${MAX_TOOL_FILE_BYTES}).`,
          );
        }

        const confirmed = await confirmMutation(
          vscode,
          settings,
          `Dataverse AI wants to write \`${target.path}\` (${bytes.byteLength} bytes).`,
          "Write",
        );

        if (!confirmed) {
          return decline(`The user declined writing ${target.path}.`);
        }

        await ensureWorkspaceDirectory(vscode, workspaceRootUri, parentSegments(target.segments));
        await vscode.workspace.fs.writeFile(target.uri, bytes);

        return success(`Wrote ${target.path} (${bytes.byteLength} bytes)`, {
          path: target.path,
          bytesWritten: bytes.byteLength,
        });
      } catch (error) {
        return failure(error);
      }
    }),

    editFileDef.server(async (args) => {
      try {
        const target = workspaceToolUri(vscode, workspaceRootUri, args.path);
        const original = await readTextFile(vscode, target.uri, target.path);
        const edit = applyStringEdit(
          original,
          args.oldString,
          args.newString,
          args.replaceAll ?? false,
        );
        const bytes = new TextEncoder().encode(edit.text);

        if (bytes.byteLength > MAX_TOOL_FILE_BYTES) {
          throw new Error(
            `Edited content is too large to write (${bytes.byteLength} bytes; limit ${MAX_TOOL_FILE_BYTES}).`,
          );
        }

        const confirmed = await confirmMutation(
          vscode,
          settings,
          `Dataverse AI wants to edit \`${target.path}\` (${edit.replacements} replacement${
            edit.replacements === 1 ? "" : "s"
          }${edit.fuzzy ? ", fuzzy match" : ""}).`,
          "Edit",
        );

        if (!confirmed) {
          return decline(`The user declined editing ${target.path}.`);
        }

        await vscode.workspace.fs.writeFile(target.uri, bytes);

        return success(
          `Edited ${target.path} (${edit.replacements} replacement${
            edit.replacements === 1 ? "" : "s"
          }${edit.fuzzy ? ", fuzzy match" : ""})`,
          {
            path: target.path,
            replacements: edit.replacements,
            fuzzy: edit.fuzzy,
            bytesWritten: bytes.byteLength,
          },
        );
      } catch (error) {
        return failure(error);
      }
    }),

    applyPatchDef.server(async (args) => {
      try {
        const target = workspaceToolUri(vscode, workspaceRootUri, args.path);
        const original = await readTextFile(vscode, target.uri, target.path);
        const patched = applyPatch(original, args.patch, { fuzzFactor: 2 });

        if (patched === false) {
          throw new Error(
            "The patch did not apply cleanly. Read the file again and produce a patch whose " +
              "context lines match the current file.",
          );
        }

        const bytes = new TextEncoder().encode(patched);
        const confirmed = await confirmMutation(
          vscode,
          settings,
          `Dataverse AI wants to apply a patch to \`${target.path}\` (${bytes.byteLength} bytes).`,
          "Apply patch",
        );

        if (!confirmed) {
          return decline(`The user declined applying a patch to ${target.path}.`);
        }

        await vscode.workspace.fs.writeFile(target.uri, bytes);

        return success(`Patched ${target.path} (${bytes.byteLength} bytes)`, {
          path: target.path,
          bytesWritten: bytes.byteLength,
        });
      } catch (error) {
        return failure(error);
      }
    }),

    listDirectoryDef.server(async (args) => {
      try {
        const rawPath = args.path;
        const target = workspaceToolUri(
          vscode,
          workspaceRootUri,
          rawPath == null || rawPath.trim().length === 0 ? "." : rawPath,
        );
        const recursive = args.recursive ?? false;
        const includeIgnored = args.includeIgnored ?? false;
        const matcher = includeIgnored
          ? undefined
          : await loadWorkspaceIgnore(vscode, workspaceRootUri);

        if (!recursive) {
          const entries = await vscode.workspace.fs.readDirectory(target.uri);
          const visible = entries
            .map(([name, type]) => {
              const childPath = target.path === "." ? name : `${target.path}/${name}`;
              const directory = isDirectoryType(type);

              return { name, type: directory ? "directory" : "file", path: childPath, directory };
            })
            .filter((entry) => includeIgnored || !isIgnored(matcher, entry.path, entry.directory))
            .map(({ name, type }) => ({ name, type }))
            .sort((left, right) => left.name.localeCompare(right.name));
          const trimmed = trimItemsByTokens(visible, LIST_MAX_TOKENS);

          return success(
            `Listed ${target.path} (${trimmed.items.length} entries${trimmed.truncated ? ", truncated" : ""})`,
            {
              path: target.path,
              entries: trimmed.items,
              truncated: trimmed.truncated,
            },
          );
        }

        const requested = Math.round(args.maxEntries ?? LIST_DEFAULT_MAX_ENTRIES);
        const maxEntries = Math.min(LIST_HARD_MAX_ENTRIES, Math.max(1, requested));
        const listed = await listWorkspaceTree(vscode, target, includeIgnored, maxEntries, matcher);
        const trimmed = trimItemsByTokens(listed.entries, LIST_MAX_TOKENS);

        return success(
          `Listed ${target.path} (${trimmed.items.length} entries, recursive${
            listed.truncated || trimmed.truncated ? ", truncated" : ""
          })`,
          {
            path: target.path,
            recursive: true,
            entries: trimmed.items,
            truncated: listed.truncated || trimmed.truncated,
          },
        );
      } catch (error) {
        return failure(error);
      }
    }),

    createDirectoryDef.server(async (args) => {
      try {
        const target = workspaceToolUri(vscode, workspaceRootUri, args.path);

        await ensureWorkspaceDirectory(vscode, workspaceRootUri, target.segments);

        return success(`Created ${target.path}`, { path: target.path });
      } catch (error) {
        return failure(error);
      }
    }),

    deleteFileDef.server(async (args) => {
      try {
        const target = workspaceToolUri(vscode, workspaceRootUri, args.path);
        const recursive = args.recursive ?? false;

        if (target.segments.length === 0) {
          throw new Error("Refusing to delete the workspace root.");
        }

        const confirmed = await confirmMutation(
          vscode,
          settings,
          `Dataverse AI wants to delete \`${target.path}\`${recursive ? " and everything inside it" : ""}.`,
          "Delete",
        );

        if (!confirmed) {
          return decline(`The user declined deleting ${target.path}.`);
        }

        await vscode.workspace.fs.delete(target.uri, { recursive, useTrash: false });

        return success(`Deleted ${target.path}${recursive ? " (recursive)" : ""}`, {
          path: target.path,
          recursive,
        });
      } catch (error) {
        return failure(error);
      }
    }),

    moveFileDef.server(async (args) => {
      try {
        const from = workspaceToolUri(vscode, workspaceRootUri, args.from);
        const to = workspaceToolUri(vscode, workspaceRootUri, args.to);

        if (from.segments.length === 0 || to.segments.length === 0) {
          throw new Error("Refusing to move the workspace root.");
        }

        const confirmed = await confirmMutation(
          vscode,
          settings,
          `Dataverse AI wants to move \`${from.path}\` to \`${to.path}\`.`,
          "Move",
        );

        if (!confirmed) {
          return decline(`The user declined moving ${from.path}.`);
        }

        await ensureWorkspaceDirectory(vscode, workspaceRootUri, parentSegments(to.segments));
        await vscode.workspace.fs.rename(from.uri, to.uri, { overwrite: false });

        return success(`Moved ${from.path} → ${to.path}`, { from: from.path, to: to.path });
      } catch (error) {
        return failure(error);
      }
    }),

    getFileInfoDef.server(async (args) => {
      try {
        const target = workspaceToolUri(vscode, workspaceRootUri, args.path);
        const stat = await vscode.workspace.fs.stat(target.uri);
        const type = isDirectoryType(stat.type) ? "directory" : "file";

        return success(`${target.path}: ${type}, ${stat.size.toLocaleString()} bytes`, {
          path: target.path,
          type,
          size: stat.size,
          mtime: stat.mtime,
        });
      } catch (error) {
        return failure(error);
      }
    }),

    findFilesDef.server(async (args) => {
      try {
        const pattern = args.pattern.trim();

        if (pattern.length === 0) {
          throw new Error("Find pattern must not be empty.");
        }

        const rawPath = args.path;
        const root = workspaceToolUri(
          vscode,
          workspaceRootUri,
          rawPath == null || rawPath.trim().length === 0 ? "." : rawPath,
        );
        const includeIgnored = args.includeIgnored ?? targetsIgnoredDirectory(rawPath);
        const requested = Math.round(args.maxResults ?? 100);
        const maxResults = Math.min(FIND_MAX_RESULTS, Math.max(1, requested));
        const matcher = includeIgnored
          ? undefined
          : await loadWorkspaceIgnore(vscode, workspaceRootUri);
        const scanned = await listWorkspaceTree(
          vscode,
          root,
          includeIgnored,
          LIST_HARD_MAX_ENTRIES,
          matcher,
        );
        const patternMatcher = isGlobPattern(pattern) ? globToRegExp(pattern) : undefined;
        const matches: ListedEntry[] = [];

        for (const entry of scanned.entries) {
          if (!matchesFindPattern(patternMatcher, pattern, entry.path)) {
            continue;
          }

          matches.push(entry);

          if (matches.length >= maxResults) {
            break;
          }
        }

        const trimmed = trimItemsByTokens(matches, FIND_MAX_TOKENS);

        return success(
          trimmed.items.length === 0
            ? `No files matching “${pattern}”`
            : `${trimmed.items.length} file${trimmed.items.length === 1 ? "" : "s"} matching “${pattern}”`,
          {
            pattern,
            path: root.path,
            matches: trimmed.items,
            truncated: scanned.truncated || matches.length >= maxResults || trimmed.truncated,
          },
        );
      } catch (error) {
        return failure(error);
      }
    }),

    searchFilesDef.server(async (args) => {
      try {
        const query = args.query;

        if (query.length === 0) {
          throw new Error("Search query must not be empty.");
        }

        const rawPath = args.path;
        const root = workspaceToolUri(
          vscode,
          workspaceRootUri,
          rawPath == null || rawPath.trim().length === 0 ? "." : rawPath,
        );
        const isRegex = args.isRegex ?? false;
        const includeIgnored = args.includeIgnored ?? targetsIgnoredDirectory(rawPath);
        const requested = Math.round(args.maxResults ?? 100);
        const maxResults = Math.min(SEARCH_MAX_RESULTS, Math.max(1, requested));
        const matcher = includeIgnored
          ? undefined
          : await loadWorkspaceIgnore(vscode, workspaceRootUri);
        const result = await searchWorkspace(
          vscode,
          root,
          query,
          isRegex,
          maxResults,
          includeIgnored,
          matcher,
        );
        const trimmed = trimItemsByTokens(result.matches, SEARCH_MAX_TOKENS);
        const literalLooksLikeRegex = !isRegex && /[|()[\]{}^$\\*+?]/.test(query);
        const hint =
          literalLooksLikeRegex && trimmed.items.length === 0 && result.pathMatches.length === 0
            ? " If you meant a regular expression (for example alternation with |), set isRegex: true."
            : "";

        return success(
          trimmed.items.length === 0 && result.pathMatches.length === 0
            ? `No matches for “${query}”.${hint}`
            : `${trimmed.items.length} content match${
                trimmed.items.length === 1 ? "" : "es"
              }, ${result.pathMatches.length} path match${
                result.pathMatches.length === 1 ? "" : "es"
              } for “${query}”`,
          {
            query,
            path: root.path,
            matches: trimmed.items,
            pathMatches: result.pathMatches,
            truncated: result.truncated || trimmed.truncated,
            filesScanned: result.files,
          },
        );
      } catch (error) {
        return failure(error);
      }
    }),

    openFileDef.server(async (args) => {
      try {
        const target = workspaceToolUri(vscode, workspaceRootUri, args.path);
        const document = await vscode.workspace.openTextDocument(target.uri);
        const line = args.line ?? 1;
        const position = new vscode.Position(Math.min(line - 1, document.lineCount - 1), 0);

        await vscode.window.showTextDocument(document, {
          preview: false,
          selection: new vscode.Range(position, position),
        });

        return success(`Opened ${target.path}${args.line != null ? ` at line ${line}` : ""}`, {
          path: target.path,
          line,
        });
      } catch (error) {
        return failure(error);
      }
    }),
  ];
}
