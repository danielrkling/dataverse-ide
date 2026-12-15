/*
 * Clipboard protocol for the chat bridge.
 *
 * External chats cannot call tools directly, so they ask for context with a
 * plain-text READ block. This module is pure so the parser and smart-paste
 * routing can be tested without a VS Code host.
 */

export type ReadRequest = {
  path: string;
  startLine?: number;
  endLine?: number;
  raw: string;
};

export type ParsedReadRequests = {
  requests: ReadRequest[];
  warnings: string[];
};

export type ListRequest = {
  path: string;
  recursive: boolean;
  raw: string;
};

export type SearchRequest = {
  query: string;
  include: string[];
  exclude: string[];
  regex: boolean;
  caseSensitive: boolean;
  maxResults: number;
  raw: string;
};

export type GitDiffRequest = {
  paths: string[];
  raw: string;
};

export type ParsedContextRequests = ParsedReadRequests & {
  lists: ListRequest[];
  searches: SearchRequest[];
  gitDiffs: GitDiffRequest[];
};

const READ_START = /^\s*={3,}\s*READ\s*={3,}\s*$/i;
const READ_END = /^\s*={3,}\s*END\s+READ\s*={3,}\s*$/i;
const LIST_START = /^\s*={3,}\s*LIST\s*={3,}\s*$/i;
const LIST_END = /^\s*={3,}\s*END\s+LIST\s*={3,}\s*$/i;
const SEARCH_START = /^\s*={3,}\s*SEARCH\s*={3,}\s*$/i;
const SEARCH_END = /^\s*={3,}\s*END\s+SEARCH\s*={3,}\s*$/i;
const GIT_DIFF_START = /^\s*={3,}\s*GIT\s+DIFF\s*={3,}\s*$/i;
const GIT_DIFF_END = /^\s*={3,}\s*END\s+GIT\s+DIFF\s*={3,}\s*$/i;

type BlockKind = "read" | "list" | "search" | "gitDiff";

type BlockMarker = {
  kind: BlockKind;
  start: RegExp;
  end: RegExp;
};

const BLOCK_MARKERS: BlockMarker[] = [
  { kind: "read", start: READ_START, end: READ_END },
  { kind: "list", start: LIST_START, end: LIST_END },
  { kind: "search", start: SEARCH_START, end: SEARCH_END },
  { kind: "gitDiff", start: GIT_DIFF_START, end: GIT_DIFF_END },
];

const PATCH_MARKERS = [
  /^\s*#{1,6}\s+(?:file|path)\s*:/im,
  /^\s*<{5,9}\s*(?:SEARCH|OLD|BEFORE|CURRENT)\b/im,
  /^\s*diff --git\s+/im,
  /^\s*@@\s*-\s*\d/m,
  /^\s*(?:```|~~~)\s*diff\b/im,
  /^\s*---\s+\S/m,
  /^\s*\+\+\+\s+\S/m,
  /^\s*\*\*\*\s+(?:Begin Patch|Add File|Update File|Delete File)\b/im,
  /^\s*<(?:old_string|old_str|file_path|filepath|path)>/im,
  /^\s*={3,}\s*FILE\s*:/im,
  /^\s*#{0,6}\s*(?:\*\*|__)?Delete\s+File(?:\*\*|__)?\s*:/im,
];

/**
 * True when the reply contains a READ block marker, even if the block is
 * malformed. Smart paste uses this to stop and report instead of applying a
 * patch that might have been mixed into the same reply.
 */
export function containsReadRequest(text: string): boolean {
  return text.split(/\r?\n/).some((line) => READ_START.test(line));
}

/** True when any context request block (READ/LIST/SEARCH/GIT DIFF) is present. */
export function containsContextRequest(text: string): boolean {
  return text
    .split(/\r?\n/)
    .some((line) => BLOCK_MARKERS.some((marker) => marker.start.test(line)));
}

/**
 * True when the reply looks like it contains patch content. The actual patch
 * parser is still the authority; this is only used for smart-paste routing and
 * to let malformed patches reach the patch extension's detailed report.
 */
export function looksLikePatchText(text: string): boolean {
  return PATCH_MARKERS.some((pattern) => pattern.test(text));
}

function normalizeRequestPath(raw: string): string | undefined {
  const absolute = raw.trim().replace(/\\/g, "/");

  if (absolute.startsWith("/") || /^[A-Za-z]:\//.test(absolute) || absolute.includes("://")) {
    return undefined;
  }

  const path = absolute.replace(/^\.\//, "").replace(/\/+$/, "");

  if (path === "" || path === "." || path === "..") {
    return undefined;
  }

  if (/(?:^|\/)\.\.(?:\/|$)/.test(path)) {
    return undefined;
  }

  return path;
}

function parseReadEntry(line: string): ReadRequest | string | undefined {
  let value = line.trim();

  if (value === "" || value.startsWith("```") || value.startsWith("~~~")) {
    return undefined;
  }

  if (/^[=\-_*]{3,}$/.test(value)) {
    return undefined;
  }

  if (/^#\s/.test(value) || /^\/\/\s/.test(value)) {
    return undefined;
  }

  value = value.replace(/^[-*+]\s+/, "");
  value = value.replace(/^`+/, "").replace(/`+$/, "");
  value = value.replace(/^["']|["']$/g, "").trim();

  if (value === "" || READ_START.test(value) || READ_END.test(value)) {
    return undefined;
  }

  let startLine: number | undefined;
  let endLine: number | undefined;
  const range = /^(.*?):(\d+)(?:-(\d*))?$/.exec(value);

  if (range != null && !/^[A-Za-z]:$/.test(range[1])) {
    value = range[1];
    startLine = Number(range[2]);
    endLine = range[3] == null ? startLine : range[3] === "" ? undefined : Number(range[3]);

    if (startLine < 1) {
      return `Ignored an invalid line range in "${line.trim()}".`;
    }

    if (endLine != null && endLine < startLine) {
      [startLine, endLine] = [endLine, startLine];
    }
  }

  const path = normalizeRequestPath(value);

  if (path == null) {
    return `Ignored an invalid workspace path in "${line.trim()}".`;
  }

  return {
    path,
    startLine,
    endLine,
    raw: line.trim(),
  };
}

/**
 * Parse every READ block in a reply. Multiple blocks are combined; malformed
 * entries and unclosed blocks become warnings instead of throwing.
 */
export function parseReadRequests(text: string): ParsedReadRequests {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const requests: ReadRequest[] = [];
  const warnings: string[] = [];
  let inside = false;
  let startLine = 0;
  let sawReadStart = false;

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];

    if (!inside) {
      if (READ_START.test(line)) {
        inside = true;
        sawReadStart = true;
        startLine = index + 1;
      }

      continue;
    }

    if (READ_END.test(line)) {
      inside = false;
      continue;
    }

    if (READ_START.test(line)) {
      warnings.push(
        `A new READ block started at line ${index + 1} before the previous one closed.`,
      );
      startLine = index + 1;
      continue;
    }

    const entry = parseReadEntry(line);

    if (typeof entry === "string") {
      warnings.push(entry);
    } else if (entry != null) {
      requests.push(entry);
    }
  }

  if (inside) {
    warnings.push(
      `The READ block starting at line ${startLine} was not closed with "=== END READ ===".`,
    );
  }

  if (sawReadStart && requests.length === 0 && warnings.length === 0) {
    warnings.push("The READ block contained no workspace-relative paths.");
  }

  return { requests, warnings };
}

function parseBoolean(value: string): boolean | undefined {
  if (/^(?:true|yes|1)$/i.test(value)) {
    return true;
  }

  if (/^(?:false|no|0)$/i.test(value)) {
    return false;
  }

  return undefined;
}

function cleanBlockLine(line: string): string | undefined {
  let value = line.trim();

  if (value === "" || value.startsWith("```") || value.startsWith("~~~")) {
    return undefined;
  }

  if (/^#\s/.test(value) || /^\/\/\s/.test(value)) {
    return undefined;
  }

  if (/^[=\-_*]{3,}$/.test(value)) {
    return undefined;
  }

  value = value.replace(/^[-*+]\s+/, "");
  value = value.replace(/^`+/, "").replace(/`+$/, "");
  value = value.replace(/^["']|["']$/g, "").trim();

  return value === "" ? undefined : value;
}

function normalizePattern(value: string): string | undefined {
  const normalized = value.trim().replace(/\\/g, "/").replace(/^\.\//, "");

  if (normalized === "" || normalized.startsWith("/")) {
    return undefined;
  }

  if (/(?:^|\/)\.\.(?:\/|$)/.test(normalized)) {
    return undefined;
  }

  return normalized;
}

function parseListBlock(lines: string[]): { requests: ListRequest[]; warnings: string[] } {
  const requests: ListRequest[] = [];
  const warnings: string[] = [];
  let recursive = false;
  const paths: string[] = [];

  for (const line of lines) {
    const value = cleanBlockLine(line);

    if (value == null) {
      continue;
    }

    const recursiveMatch = /^recursive\s*:\s*(.+)$/i.exec(value);

    if (recursiveMatch != null) {
      const parsed = parseBoolean(recursiveMatch[1]);

      if (parsed == null) {
        warnings.push(`Ignored an invalid recursive value in LIST: "${value}".`);
      } else {
        recursive = parsed;
      }

      continue;
    }

    const pathMatch = /^path\s*:\s*(.+)$/i.exec(value);
    const path = normalizeRequestPath(pathMatch?.[1] ?? value);

    if (path == null) {
      warnings.push(`Ignored an invalid LIST path: "${value}".`);
    } else {
      paths.push(path);
    }
  }

  if (paths.length === 0) {
    paths.push(".");
  }

  for (const path of paths) {
    requests.push({ path, recursive, raw: lines.join("\n") });
  }

  return { requests, warnings };
}

function parseSearchBlock(lines: string[]): { request?: SearchRequest; warnings: string[] } {
  const warnings: string[] = [];
  let query = "";
  let regex = false;
  let caseSensitive = false;
  let maxResults = 200;
  const include: string[] = [];
  const exclude: string[] = [];

  for (const line of lines) {
    const value = cleanBlockLine(line);

    if (value == null) {
      continue;
    }

    const match = /^([A-Za-z][A-Za-z0-9_-]*)\s*:\s*(.*)$/.exec(value);

    if (match != null) {
      const key = match[1].toLowerCase();
      const argument = match[2].trim();

      if (key === "query") {
        query = argument;
        continue;
      }

      if (key === "include" || key === "exclude") {
        const pattern = normalizePattern(argument);

        if (pattern == null) {
          warnings.push(`Ignored an invalid SEARCH ${key} pattern: "${argument}".`);
        } else if (key === "include") {
          include.push(pattern);
        } else {
          exclude.push(pattern);
        }

        continue;
      }

      if (key === "regex") {
        const parsed = parseBoolean(argument);

        if (parsed != null) {
          regex = parsed;
        } else {
          warnings.push(`Ignored an invalid regex value in SEARCH: "${argument}".`);
        }

        continue;
      }

      if (key === "case" || key === "casesensitive") {
        const parsed = parseBoolean(argument);

        if (parsed != null) {
          caseSensitive = parsed;
        } else {
          warnings.push(`Ignored an invalid case value in SEARCH: "${argument}".`);
        }

        continue;
      }

      if (key === "max" || key === "maxresults") {
        const parsed = Number(argument);

        if (Number.isFinite(parsed) && parsed > 0) {
          maxResults = Math.min(1000, Math.floor(parsed));
        } else {
          warnings.push(`Ignored an invalid max value in SEARCH: "${argument}".`);
        }

        continue;
      }

      warnings.push(`Ignored an unknown SEARCH option: "${value}".`);
      continue;
    }

    if (query === "") {
      query = value;
    } else {
      warnings.push(`Ignored an extra SEARCH line: "${value}". Use "query:" for the search text.`);
    }
  }

  if (query.trim() === "") {
    warnings.push("The SEARCH block has no query.");

    return { warnings };
  }

  return {
    request: {
      query,
      include,
      exclude,
      regex,
      caseSensitive,
      maxResults,
      raw: lines.join("\n"),
    },
    warnings,
  };
}

function parseGitDiffBlock(lines: string[]): { request: GitDiffRequest; warnings: string[] } {
  const warnings: string[] = [];
  const paths: string[] = [];

  for (const line of lines) {
    const value = cleanBlockLine(line);

    if (value == null) {
      continue;
    }

    const staged = /^staged\s*:\s*(.+)$/i.exec(value);

    if (staged != null) {
      warnings.push(
        "Staged-only GIT DIFF is not supported; showing the working tree against HEAD.",
      );
      continue;
    }

    const pathMatch = /^path\s*:\s*(.+)$/i.exec(value);
    const path = normalizePattern(pathMatch?.[1] ?? value);

    if (path == null) {
      warnings.push(`Ignored an invalid GIT DIFF path: "${value}".`);
    } else {
      paths.push(path);
    }
  }

  return {
    request: { paths, raw: lines.join("\n") },
    warnings,
  };
}

/**
 * Parse every context block in one reply. READ/LIST/SEARCH/GIT DIFF blocks are
 * combined; malformed or unclosed blocks become warnings.
 */
export function parseContextRequests(text: string): ParsedContextRequests {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const result: ParsedContextRequests = {
    requests: [],
    warnings: [],
    lists: [],
    searches: [],
    gitDiffs: [],
  };
  let current: { marker: BlockMarker; startLine: number; lines: string[] } | undefined;

  const commit = (block: { marker: BlockMarker; lines: string[] }): void => {
    if (block.marker.kind === "read") {
      let sawEntry = false;

      for (const line of block.lines) {
        const entry = parseReadEntry(line);

        if (typeof entry === "string") {
          result.warnings.push(entry);
        } else if (entry != null) {
          result.requests.push(entry);
          sawEntry = true;
        }
      }

      if (!sawEntry) {
        result.warnings.push("The READ block contained no workspace-relative paths.");
      }

      return;
    }

    if (block.marker.kind === "list") {
      const parsed = parseListBlock(block.lines);
      result.lists.push(...parsed.requests);
      result.warnings.push(...parsed.warnings);

      return;
    }

    if (block.marker.kind === "search") {
      const parsed = parseSearchBlock(block.lines);

      if (parsed.request != null) {
        result.searches.push(parsed.request);
      }

      result.warnings.push(...parsed.warnings);

      return;
    }

    const parsed = parseGitDiffBlock(block.lines);
    result.gitDiffs.push(parsed.request);
    result.warnings.push(...parsed.warnings);
  };

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];

    if (current == null) {
      const marker = BLOCK_MARKERS.find((candidate) => candidate.start.test(line));

      if (marker != null) {
        current = { marker, startLine: index + 1, lines: [] };
      }

      continue;
    }

    if (current.marker.end.test(line)) {
      commit(current);
      current = undefined;
      continue;
    }

    const nextMarker = BLOCK_MARKERS.find((candidate) => candidate.start.test(line));

    if (nextMarker != null) {
      result.warnings.push(
        `A new ${nextMarker.kind} block started at line ${index + 1} before the previous ` +
          `${current.marker.kind} block closed.`,
      );
      current = { marker: nextMarker, startLine: index + 1, lines: [] };
      continue;
    }

    current.lines.push(line);
  }

  if (current != null) {
    result.warnings.push(
      `The ${current.marker.kind} block starting at line ${current.startLine} was not closed.`,
    );
  }

  return result;
}
