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

const READ_START = /^\s*={3,}\s*READ\s*={3,}\s*$/i;
const READ_END = /^\s*={3,}\s*END\s+READ\s*={3,}\s*$/i;

const PATCH_MARKERS = [
  /^\s*#{1,6}\s+(?:file|path)\s*:/im,
  /^\s*<{5,9}\s*(?:SEARCH|OLD|BEFORE|CURRENT)\b/im,
  /^\s*diff --git\s+/im,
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
