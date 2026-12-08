import type * as vscodeType from "vscode";

import { createGlobMatcher, globBaseSegments, isGlobPattern } from "../../shared/glob.js";

import { recordKnownFile } from "../freshness.js";

import { buildGitDiff } from "./gitDiff.js";

import type {
  GitDiffRequest,
  ListRequest,
  ParsedContextRequests,
  ParsedReadRequests,
  ReadRequest,
  SearchRequest,
} from "./protocol.js";

/*
 * Workspace reader for chat READ requests.
 *
 * Unlike flatten, this intentionally does not skip node_modules or dist: the
 * chat may need a package README or a generated type definition. Runaway globs
 * are controlled with per-file/total limits and visited-directory caps instead.
 */

const DEFAULT_EXCLUDE = [".git/**", "_git/**", ".ide-build/**"];

const EXCLUDED_DIRECTORY_NAMES = new Set([".git", "_git", ".ide-build"]);

const MAX_VISITED_DIRECTORIES = 5000;
const MAX_CANDIDATES = 2000;
const MAX_READ_BYTES = 20_000_000;

const SECRET_PATTERNS = [
  /(?:^|\/)\.env(?:$|\.)/i,
  /\.pem$/i,
  /\.key$/i,
  /(?:^|\/)id_rsa/i,
  /(?:^|\/)secrets?\./i,
  /(?:^|\/)\.npmrc$/i,
];

const LANGUAGE_ALIASES: Record<string, string> = {
  cjs: "javascript",
  config: "xml",
  cts: "typescript",
  htm: "html",
  json5: "json",
  jsonc: "json",
  jsx: "javascript",
  markdown: "markdown",
  md: "markdown",
  mjs: "javascript",
  mts: "typescript",
  resx: "xml",
  ts: "typescript",
  tsx: "tsx",
  yml: "yaml",
};

export type ReadOptions = {
  maxFiles: number;
  maxTotalBytes: number;
  maxFileBytes: number;
  maxSearchResults: number;
  allowSecrets: boolean;
  exclude: string[];
  workspaceHandle?: FileSystemDirectoryHandle;
};

export type ReadResult = {
  content: string;
  fileCount: number;
  listCount: number;
  searchCount: number;
  diffCount: number;
  bytes: number;
  warnings: string[];
  truncated: boolean;
};

type ContextRequests = ParsedReadRequests &
  Partial<Pick<ParsedContextRequests, "lists" | "searches" | "gitDiffs">>;

type ResolvedEntry = {
  uri: vscodeType.Uri;
  path: string;
  type: "file" | "directory";
};

type Candidate = {
  path: string;
  startLine?: number;
  endLine?: number;
};

export function formatBytes(bytes: number): string {
  if (bytes < 1024) {
    return `${bytes} bytes`;
  }

  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }

  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function safeSegments(path: string): string[] | undefined {
  const normalized = path.trim().replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+/, "");

  const segments = normalized.split("/").filter((segment) => segment !== "" && segment !== ".");

  if (segments.length === 0 || segments.some((segment) => segment === "..")) {
    return undefined;
  }

  return segments;
}

async function statOrUndefined(
  vscode: typeof vscodeType,
  uri: vscodeType.Uri,
): Promise<vscodeType.FileStat | undefined> {
  try {
    return await vscode.workspace.fs.stat(uri);
  } catch {
    return undefined;
  }
}

async function resolveCaseInsensitive(
  vscode: typeof vscodeType,
  rootUri: vscodeType.Uri,
  segments: string[],
): Promise<ResolvedEntry | undefined> {
  let current = rootUri;
  const actual: string[] = [];

  for (const segment of segments) {
    let entries: Array<[string, vscodeType.FileType]>;

    try {
      entries = await vscode.workspace.fs.readDirectory(current);
    } catch {
      return undefined;
    }

    const match =
      entries.find(([name]) => name === segment) ??
      entries.find(([name]) => name.toLowerCase() === segment.toLowerCase());

    if (match == null) {
      return undefined;
    }

    actual.push(match[0]);
    current = vscode.Uri.joinPath(current, match[0]);
  }

  const stat = await statOrUndefined(vscode, current);

  if (stat == null) {
    return undefined;
  }

  return {
    uri: current,
    path: actual.join("/"),
    type: (stat.type & vscode.FileType.Directory) !== 0 ? "directory" : "file",
  };
}

async function resolveEntry(
  vscode: typeof vscodeType,
  rootUri: vscodeType.Uri,
  rawPath: string,
): Promise<ResolvedEntry | undefined> {
  const segments = safeSegments(rawPath);

  if (segments == null) {
    return undefined;
  }

  const direct = vscode.Uri.joinPath(rootUri, ...segments);
  const directStat = await statOrUndefined(vscode, direct);

  if (directStat != null) {
    return {
      uri: direct,
      path: segments.join("/"),
      type: (directStat.type & vscode.FileType.Directory) !== 0 ? "directory" : "file",
    };
  }

  const rootName = rootUri.path.split("/").filter(Boolean).at(-1);

  if (
    rootName != null &&
    segments.length > 1 &&
    segments[0].toLowerCase() === rootName.toLowerCase()
  ) {
    const stripped = vscode.Uri.joinPath(rootUri, ...segments.slice(1));
    const strippedStat = await statOrUndefined(vscode, stripped);

    if (strippedStat != null) {
      return {
        uri: stripped,
        path: segments.slice(1).join("/"),
        type: (strippedStat.type & vscode.FileType.Directory) !== 0 ? "directory" : "file",
      };
    }
  }

  return resolveCaseInsensitive(vscode, rootUri, segments);
}

function isSecretPath(path: string): boolean {
  return SECRET_PATTERNS.some((pattern) => pattern.test(path));
}

function directoryPriority(name: string): number {
  if (name === "node_modules") {
    return 2;
  }

  if (name === "dist" || name === "build" || name === "out") {
    return 1;
  }

  return 0;
}

type WalkState = {
  files: string[];
  secretPaths: Set<string>;
  visitedDirectories: number;
  truncated: boolean;
};

async function walkForFiles(
  vscode: typeof vscodeType,
  startUri: vscodeType.Uri,
  startPath: string,
  matches: ((path: string) => boolean) | undefined,
  options: ReadOptions,
  state: WalkState,
): Promise<void> {
  const pending: Array<{ uri: vscodeType.Uri; path: string }> = [
    { uri: startUri, path: startPath },
  ];

  while (pending.length > 0 && state.files.length < MAX_CANDIDATES) {
    if (state.visitedDirectories >= MAX_VISITED_DIRECTORIES) {
      state.truncated = true;
      break;
    }

    const current = pending.shift()!;
    state.visitedDirectories += 1;

    let entries: Array<[string, vscodeType.FileType]>;

    try {
      entries = await vscode.workspace.fs.readDirectory(current.uri);
    } catch {
      continue;
    }

    entries.sort(([left], [right]) => {
      const priority = directoryPriority(left) - directoryPriority(right);
      return priority !== 0 ? priority : left.localeCompare(right);
    });

    for (const [name, type] of entries) {
      const childPath = current.path === "" ? name : `${current.path}/${name}`;
      const childUri = vscode.Uri.joinPath(current.uri, name);

      if ((type & vscode.FileType.Directory) !== 0) {
        if (!EXCLUDED_DIRECTORY_NAMES.has(name.toLowerCase())) {
          pending.push({ uri: childUri, path: childPath });
        }

        continue;
      }

      if ((type & vscode.FileType.File) === 0) {
        continue;
      }

      if (matches != null && !matches(childPath)) {
        continue;
      }

      if (isSecretPath(childPath) && !options.allowSecrets) {
        state.secretPaths.add(childPath);
        continue;
      }

      state.files.push(childPath);

      if (state.files.length >= MAX_CANDIDATES) {
        state.truncated = true;
        break;
      }
    }
  }
}

function languageForPath(path: string): string {
  const name = path.split("/").at(-1) ?? "";
  const extension = name.includes(".") ? name.split(".").at(-1)!.toLowerCase() : "";

  return LANGUAGE_ALIASES[extension] ?? extension;
}

function fencedBlock(language: string, content: string): string {
  const longestRun =
    content.match(/`+/g)?.reduce((longest, run) => Math.max(longest, run.length), 0) ?? 0;
  const fence = "`".repeat(Math.max(3, longestRun + 1));
  const body = content.endsWith("\n") || content === "" ? content : `${content}\n`;

  return `${fence}${language}\n${body}${fence}`;
}

function dedupeRequests(requests: ReadRequest[]): ReadRequest[] {
  const seen = new Set<string>();
  const result: ReadRequest[] = [];

  for (const request of requests) {
    const key = `${request.path}|${request.startLine ?? ""}|${request.endLine ?? ""}`;

    if (!seen.has(key)) {
      seen.add(key);
      result.push(request);
    }
  }

  return result;
}

async function readTextFile(
  vscode: typeof vscodeType,
  uri: vscodeType.Uri,
): Promise<{ bytes: Uint8Array; text?: string } | undefined> {
  let bytes: Uint8Array;

  try {
    bytes = await vscode.workspace.fs.readFile(uri);
  } catch {
    return undefined;
  }

  /*
   * Prefer the open buffer when the file is already open, so unsaved edits are
   * visible to the chat. Fall back to the bytes on disk otherwise.
   */
  const open = vscode.workspace.textDocuments.find(
    (document) => document.uri.toString() === uri.toString(),
  );

  if (open != null) {
    return { bytes, text: open.getText() };
  }

  try {
    return { bytes, text: new TextDecoder("utf-8", { fatal: false }).decode(bytes) };
  } catch {
    return { bytes };
  }
}

function looksBinary(bytes: Uint8Array): boolean {
  const sample = bytes.subarray(0, Math.min(bytes.length, 8192));

  return sample.includes(0);
}

function lineRange(
  text: string,
  startLine: number | undefined,
  endLine: number | undefined,
): { text: string; start: number; end: number; total: number } {
  const normalized = text.replace(/\r\n?/g, "\n");
  const lines = normalized === "" ? [] : normalized.split("\n");

  if (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }

  const total = lines.length;
  const start = Math.max(1, Math.min(startLine ?? 1, total || 1));
  const end = Math.max(start, Math.min(endLine ?? total, total || 1));

  return {
    text: lines.slice(start - 1, end).join("\n"),
    start,
    end,
    total,
  };
}

async function resolveRootOrEntry(
  vscode: typeof vscodeType,
  rootUri: vscodeType.Uri,
  path: string,
): Promise<ResolvedEntry | undefined> {
  if (path === "." || path === "") {
    return { uri: rootUri, path: "", type: "directory" };
  }

  return resolveEntry(vscode, rootUri, path);
}

function packageNameCandidate(path: string): boolean {
  return /^@[a-z0-9._-]+\/[a-z0-9._-]+$/i.test(path) || /^[a-z0-9][a-z0-9._-]*$/i.test(path);
}

async function resolvePackageReadme(
  vscode: typeof vscodeType,
  rootUri: vscodeType.Uri,
  path: string,
): Promise<ResolvedEntry | undefined> {
  if (!packageNameCandidate(path)) {
    return undefined;
  }

  for (const candidate of [
    `node_modules/${path}/README.md`,
    `node_modules/${path}/readme.md`,
    `node_modules/${path}/package.json`,
  ]) {
    const resolved = await resolveEntry(vscode, rootUri, candidate);

    if (resolved?.type === "file") {
      return resolved;
    }
  }

  return undefined;
}

async function buildListSection(
  vscode: typeof vscodeType,
  rootUri: vscodeType.Uri,
  request: ListRequest,
  options: ReadOptions,
  isExcluded: (path: string) => boolean,
  notes: string[],
): Promise<{ section?: string; truncated: boolean }> {
  const resolved = await resolveRootOrEntry(vscode, rootUri, request.path);

  if (resolved == null) {
    notes.push(`LIST path not found: \`${request.path}\`.`);

    return { truncated: false };
  }

  if (resolved.type !== "directory") {
    notes.push(`LIST path is not a directory: \`${request.path}\`.`);

    return { truncated: false };
  }

  const entries: string[] = [];
  let truncated = false;

  if (request.recursive) {
    const state: WalkState = {
      files: [],
      secretPaths: new Set(),
      visitedDirectories: 0,
      truncated: false,
    };

    await walkForFiles(
      vscode,
      resolved.uri,
      resolved.path,
      (path) => !isExcluded(path),
      options,
      state,
    );

    truncated = state.truncated;
    entries.push(...state.files.slice(0, 500));

    if (state.files.length > 500) {
      truncated = true;
      notes.push(`LIST stopped at 500 entries; request a narrower directory.`);
    }
  } else {
    let directoryEntries: Array<[string, vscodeType.FileType]>;

    try {
      directoryEntries = await vscode.workspace.fs.readDirectory(resolved.uri);
    } catch {
      notes.push(`Could not list directory: \`${request.path}\`.`);

      return { truncated: false };
    }

    directoryEntries.sort(([left], [right]) => left.localeCompare(right));

    for (const [name, type] of directoryEntries) {
      const isDirectory = (type & vscode.FileType.Directory) !== 0;
      const childPath = resolved.path === "" ? name : `${resolved.path}/${name}`;

      if (isDirectory && EXCLUDED_DIRECTORY_NAMES.has(name.toLowerCase())) {
        continue;
      }

      if (isExcluded(childPath) || (isDirectory && isExcluded(`${childPath}/`))) {
        continue;
      }

      entries.push(isDirectory ? `${name}/` : name);

      if (entries.length >= 500) {
        truncated = true;
        break;
      }
    }
  }

  if (entries.length === 0) {
    notes.push(`No entries under: \`${request.path}\`.`);

    return { truncated };
  }

  const heading = request.recursive
    ? `## Directory \`${request.path}\` (recursive)`
    : `## Directory \`${request.path}\``;

  return {
    section: `${heading}\n\n${fencedBlock("text", entries.join("\n"))}`,
    truncated,
  };
}

async function buildSearchSection(
  vscode: typeof vscodeType,
  rootUri: vscodeType.Uri,
  request: SearchRequest,
  options: ReadOptions,
  isExcluded: (path: string) => boolean,
  notes: string[],
): Promise<{ section?: string; truncated: boolean }> {
  const includeMatchers: Array<(path: string) => boolean> = [];

  for (const pattern of request.include) {
    try {
      includeMatchers.push(createGlobMatcher(pattern));
    } catch (error) {
      notes.push(
        `Ignored invalid SEARCH include \`${pattern}\`: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  const excludeMatchers: Array<(path: string) => boolean> = [];

  for (const pattern of request.exclude) {
    try {
      excludeMatchers.push(createGlobMatcher(pattern));
    } catch (error) {
      notes.push(
        `Ignored invalid SEARCH exclude \`${pattern}\`: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  let regex: RegExp | undefined;

  if (request.regex) {
    try {
      regex = new RegExp(request.query, request.caseSensitive ? "" : "i");
    } catch (error) {
      notes.push(`Invalid SEARCH regex: ${error instanceof Error ? error.message : String(error)}`);

      return { truncated: false };
    }
  }

  const state: WalkState = {
    files: [],
    secretPaths: new Set(),
    visitedDirectories: 0,
    truncated: false,
  };

  await walkForFiles(
    vscode,
    rootUri,
    "",
    (path) =>
      !isExcluded(path) &&
      (includeMatchers.length === 0 || includeMatchers.some((matcher) => matcher(path))) &&
      !excludeMatchers.some((matcher) => matcher(path)),
    options,
    state,
  );

  const maxResults = Math.max(1, Math.min(request.maxResults, options.maxSearchResults, 1000));
  const matches: string[] = [];
  let truncated = state.truncated;
  const normalizedQuery = request.caseSensitive ? request.query : request.query.toLowerCase();

  for (const path of state.files) {
    if (matches.length >= maxResults) {
      truncated = true;
      break;
    }

    const segments = safeSegments(path);

    if (segments == null) {
      continue;
    }

    const uri = vscode.Uri.joinPath(rootUri, ...segments);
    const stat = await statOrUndefined(vscode, uri);

    if (stat == null || (stat.type & vscode.FileType.File) === 0) {
      continue;
    }

    if (stat.size > options.maxFileBytes) {
      continue;
    }

    const read = await readTextFile(vscode, uri);

    if (read?.text == null || looksBinary(read.bytes)) {
      continue;
    }

    const lines = read.text.replace(/\r\n?/g, "\n").split("\n");

    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index];
      const hit =
        regex != null
          ? regex.test(line)
          : (request.caseSensitive ? line : line.toLowerCase()).includes(normalizedQuery);

      if (!hit) {
        continue;
      }

      matches.push(`- \`${path}:${index + 1}\`: ${line.trim().slice(0, 200)}`);

      if (matches.length >= maxResults) {
        truncated = true;
        break;
      }
    }
  }

  if (matches.length >= maxResults) {
    notes.push(`SEARCH stopped at ${maxResults} matching line(s); narrow the query or include.`);
  }

  if (matches.length === 0) {
    notes.push(`SEARCH found no matches for \`${request.query}\`.`);

    return { truncated };
  }

  return {
    section: `## Search \`${request.query}\`\n\n${matches.join("\n")}`,
    truncated,
  };
}

export async function buildReadResponse(
  vscode: typeof vscodeType,
  rootUri: vscodeType.Uri,
  parsed: ContextRequests,
  options: ReadOptions,
): Promise<ReadResult> {
  const notes = [...parsed.warnings];
  const lists = parsed.lists ?? [];
  const searches = parsed.searches ?? [];
  const gitDiffs = parsed.gitDiffs ?? [];
  const candidates: Candidate[] = [];
  const seenCandidates = new Set<string>();
  const secretPaths = new Set<string>();
  let truncated = false;

  const addCandidate = (candidate: Candidate): void => {
    const key = `${candidate.path}|${candidate.startLine ?? ""}|${candidate.endLine ?? ""}`;

    if (!seenCandidates.has(key)) {
      seenCandidates.add(key);
      candidates.push(candidate);
    }
  };

  const excludeMatchers: Array<(path: string) => boolean> = [];

  for (const pattern of [...DEFAULT_EXCLUDE, ...options.exclude]) {
    try {
      excludeMatchers.push(createGlobMatcher(pattern));
    } catch (error) {
      notes.push(
        `Ignored invalid exclude pattern \`${pattern}\`: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  const isExcluded = (path: string): boolean => excludeMatchers.some((matcher) => matcher(path));

  for (const request of dedupeRequests(parsed.requests)) {
    let requestPath = request.path;

    /*
     * A bare package name (`solid-js` or `@scope/pkg`) reads the package
     * README from node_modules. Prefer a real workspace path of the same name.
     */
    if (!isGlobPattern(requestPath)) {
      const direct = await resolveEntry(vscode, rootUri, requestPath);

      if (direct == null) {
        const packageReadme = await resolvePackageReadme(vscode, rootUri, requestPath);

        if (packageReadme != null) {
          addCandidate({
            path: packageReadme.path,
            startLine: request.startLine,
            endLine: request.endLine,
          });

          continue;
        }
      }
    }

    if (isGlobPattern(requestPath)) {
      /*
       * A real folder/file may contain glob syntax (`src/app/[slug]` or
       * `src/{draft}`). Check the literal path only for those ambiguous
       * bracket/brace forms; don't stat every `**` glob's literal spelling.
       */
      const literal =
        /[\[\]{}]/.test(requestPath) && !/[*?]/.test(requestPath)
          ? await resolveEntry(vscode, rootUri, requestPath)
          : undefined;

      if (literal == null) {
        let matcher: (path: string) => boolean;

        try {
          matcher = createGlobMatcher(requestPath);
        } catch (error) {
          notes.push(
            `Ignored invalid glob \`${request.path}\`: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
          continue;
        }

        const baseSegments = globBaseSegments(requestPath);
        const basePath = baseSegments.join("/");
        const base =
          basePath === ""
            ? { uri: rootUri, path: "", type: "directory" as const }
            : await resolveEntry(vscode, rootUri, basePath);

        if (base == null) {
          notes.push(`Glob base not found: \`${basePath || "."}\` (${request.raw}).`);
          continue;
        }

        if (base.type !== "directory") {
          notes.push(`Glob base is not a directory: \`${basePath}\` (${request.raw}).`);
          continue;
        }

        if (request.startLine != null) {
          notes.push(
            `Line range ignored for glob \`${request.path}\`; it applies to file paths only.`,
          );
        }

        const state: WalkState = {
          files: [],
          secretPaths,
          visitedDirectories: 0,
          truncated: false,
        };

        await walkForFiles(
          vscode,
          base.uri,
          base.path,
          (path) => !isExcluded(path) && matcher(path),
          options,
          state,
        );

        if (state.truncated) {
          truncated = true;
          notes.push(`Traversal stopped early for \`${request.path}\`; request a narrower glob.`);
        }

        if (state.files.length === 0) {
          notes.push(`Glob matched no readable files: \`${request.path}\`.`);
        }

        for (const path of state.files) {
          addCandidate({ path });
        }

        continue;
      }

      requestPath = literal.path;
    }

    const resolved = await resolveEntry(vscode, rootUri, requestPath);

    if (resolved == null) {
      notes.push(`Not found: \`${request.path}\`.`);
      continue;
    }

    if (resolved.type === "directory") {
      if (request.startLine != null) {
        notes.push(
          `Line range ignored for directory \`${resolved.path}\`; it applies to file paths only.`,
        );
      }

      const state: WalkState = {
        files: [],
        secretPaths,
        visitedDirectories: 0,
        truncated: false,
      };

      await walkForFiles(
        vscode,
        resolved.uri,
        resolved.path,
        (path) => !isExcluded(path),
        options,
        state,
      );

      if (state.truncated) {
        truncated = true;
        notes.push(
          `Traversal stopped early for \`${resolved.path}\`; request a narrower directory.`,
        );
      }

      if (state.files.length === 0) {
        notes.push(`No readable files under: \`${resolved.path}\`.`);
      }

      for (const path of state.files) {
        addCandidate({ path });
      }

      continue;
    }

    if (isExcluded(resolved.path)) {
      notes.push(`Excluded by the configured read exclude list: \`${resolved.path}\`.`);
      continue;
    }

    if (isSecretPath(resolved.path) && !options.allowSecrets) {
      secretPaths.add(resolved.path);
      continue;
    }

    addCandidate({
      path: resolved.path,
      startLine: request.startLine,
      endLine: request.endLine,
    });
  }

  const sections: string[] = [];
  let fileCount = 0;
  let totalBytes = 0;

  for (const candidate of candidates) {
    if (fileCount >= options.maxFiles) {
      truncated = true;
      notes.push(
        `Stopped after ${options.maxFiles} files. Request a narrower glob or line ranges.`,
      );
      break;
    }

    const segments = safeSegments(candidate.path);

    if (segments == null) {
      notes.push(`Invalid path: \`${candidate.path}\`.`);
      continue;
    }

    const uri = vscode.Uri.joinPath(rootUri, ...segments);
    const stat = await statOrUndefined(vscode, uri);

    if (stat == null || (stat.type & vscode.FileType.File) === 0) {
      notes.push(`Could not read: \`${candidate.path}\`.`);
      continue;
    }

    /*
     * A line-range request may target a large file. Allow reading the file as
     * long as the whole file is not pathologically large; the response only
     * includes the requested lines.
     */
    const fileLimit =
      candidate.startLine != null
        ? Math.max(options.maxFileBytes, MAX_READ_BYTES)
        : options.maxFileBytes;

    if (stat.size > fileLimit) {
      notes.push(
        `Skipped \`${candidate.path}\` (${formatBytes(stat.size)}); it is above the ` +
          `${formatBytes(fileLimit)} limit.` +
          (candidate.startLine == null ? " Request a line range to read part of it." : ""),
      );
      continue;
    }

    const read = await readTextFile(vscode, uri);

    if (read == null) {
      notes.push(`Could not read: \`${candidate.path}\`.`);
      continue;
    }

    if (read.bytes.byteLength > fileLimit) {
      notes.push(
        `Skipped \`${candidate.path}\` (${formatBytes(read.bytes.byteLength)}); it grew above the ` +
          `${formatBytes(fileLimit)} limit while reading.`,
      );
      continue;
    }

    if (looksBinary(read.bytes)) {
      notes.push(`Skipped \`${candidate.path}\`: binary file.`);
      continue;
    }

    if (read.text == null) {
      notes.push(`Skipped \`${candidate.path}\`: could not decode it as text.`);
      continue;
    }

    const range =
      candidate.startLine == null
        ? undefined
        : lineRange(read.text, candidate.startLine, candidate.endLine);
    const text = range?.text ?? read.text;
    const byteLength = new TextEncoder().encode(text).byteLength;

    if (totalBytes + byteLength > options.maxTotalBytes) {
      truncated = true;
      notes.push(
        `Stopped before \`${candidate.path}\` to stay under ${formatBytes(options.maxTotalBytes)}. ` +
          "Request a narrower set or line ranges.",
      );
      break;
    }

    const heading =
      range != null
        ? `## \`${candidate.path}\` (lines ${range.start}-${range.end} of ${range.total})`
        : `## \`${candidate.path}\``;

    if (range == null) {
      recordKnownFile(candidate.path, read.text);
    }

    sections.push(`${heading}\n\n${fencedBlock(languageForPath(candidate.path), text)}`);
    fileCount += 1;
    totalBytes += byteLength;
  }

  let listCount = 0;
  let searchCount = 0;
  let diffCount = 0;

  const addExtraSection = (section: string | undefined, kind: "list" | "search" | "diff"): void => {
    if (section == null) {
      return;
    }

    const size = new TextEncoder().encode(section).byteLength;

    if (totalBytes + size > options.maxTotalBytes) {
      truncated = true;
      notes.push(
        `Stopped before a ${kind} section to stay under ${formatBytes(options.maxTotalBytes)}.`,
      );

      return;
    }

    sections.push(section);
    totalBytes += size;

    if (kind === "list") {
      listCount += 1;
    } else if (kind === "search") {
      searchCount += 1;
    } else {
      diffCount += 1;
    }
  };

  for (const request of lists) {
    const result = await buildListSection(vscode, rootUri, request, options, isExcluded, notes);

    if (result.truncated) {
      truncated = true;
    }

    addExtraSection(result.section, "list");
  }

  for (const request of searches) {
    const result = await buildSearchSection(vscode, rootUri, request, options, isExcluded, notes);

    if (result.truncated) {
      truncated = true;
    }

    addExtraSection(result.section, "search");
  }

  for (const request of gitDiffs) {
    const result = await buildGitDiff(
      vscode,
      rootUri,
      options.workspaceHandle,
      request.paths,
      options.allowSecrets,
    );

    notes.push(...result.notes);

    if (result.truncated) {
      truncated = true;
    }

    if (result.text !== "") {
      addExtraSection(result.text, "diff");
    }
  }

  if (secretPaths.size > 0) {
    const shown = [...secretPaths]
      .slice(0, 5)
      .map((path) => `\`${path}\``)
      .join(", ");

    notes.push(
      `Skipped ${secretPaths.size} secret-like file(s): ${shown}` +
        (secretPaths.size > 5 ? ` (+${secretPaths.size - 5} more)` : "") +
        ". Set `dataverseIde.bridge.allowSecrets` to include them.",
    );
  }

  if (truncated) {
    notes.push(
      `Some content was omitted due to file, byte or traversal limits. ` +
        "Refine the request for the rest.",
    );
  }

  const counts = [`${fileCount} file(s)`];

  if (listCount > 0) {
    counts.push(`${listCount} listing(s)`);
  }

  if (searchCount > 0) {
    counts.push(`${searchCount} search(es)`);
  }

  if (diffCount > 0) {
    counts.push(`${diffCount} diff(s)`);
  }

  counts.push(formatBytes(totalBytes));

  const header = ["# Requested context", "", counts.join(" · ")];

  if (sections.length > 0) {
    header.push("", sections.join("\n\n"));
  }

  if (notes.length > 0) {
    header.push("", "## Notes", "", [...new Set(notes)].map((note) => `- ${note}`).join("\n"));
  }

  return {
    content: `${header.join("\n")}\n`,
    fileCount,
    listCount,
    searchCount,
    diffCount,
    bytes: totalBytes,
    warnings: [...new Set(notes)],
    truncated,
  };
}
