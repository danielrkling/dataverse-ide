import { applyPatch } from "diff";

import type { PatchEdit, UnifiedDiffEdit } from "./parse.js";

/*
 * Pure text editing for the patch extension.
 *
 * Every edit is applied to an in-memory string first. The extension only
 * writes a file after all edits for that file have succeeded, so one bad
 * SEARCH block cannot leave a half-edited file behind.
 */

export type ApplyOptions = {
  fuzzy: boolean;
  allowAmbiguous: boolean;
  stripLineNumbers: boolean;
};

export type ApplyResult =
  | {
      ok: true;
      text: string;
      replacements: number;
      fuzzy: boolean;
      warnings: string[];
    }
  | {
      ok: false;
      error: string;
      warnings: string[];
    };

const LINE_NUMBER_PREFIX = /^(\s*)\d+\s*\|\s?(.*)$/;

/**
 * flatten's `lineNumbers` option renders `12 | const x = 1`. Strip those
 * prefixes when every non-empty line carries one, so a model can cite line
 * numbers without making the search text unmatchable.
 */
export function stripLineNumberPrefixes(text: string): { text: string; stripped: boolean } {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text.split(/\r\n|\n/);
  const nonEmpty = lines.filter((line) => line.trim() !== "");

  if (nonEmpty.length === 0 || !nonEmpty.every((line) => LINE_NUMBER_PREFIX.test(line))) {
    return { text, stripped: false };
  }

  return {
    text: lines
      .map((line) => {
        const match = LINE_NUMBER_PREFIX.exec(line);

        return match == null ? line : `${match[1]}${match[2]}`;
      })
      .join(eol),
    stripped: true,
  };
}

function countOccurrences(source: string, search: string): number {
  let count = 0;
  let index = source.indexOf(search);

  while (index !== -1) {
    count += 1;
    index = source.indexOf(search, index + search.length);
  }

  return count;
}

function lineNumberAt(source: string, index: number): number {
  let line = 1;

  for (let cursor = 0; cursor < index; cursor += 1) {
    if (source[cursor] === "\n") {
      line += 1;
    }
  }

  return line;
}

function matchLines(source: string, positions: number[]): string {
  return positions.map((position) => lineNumberAt(source, position)).join(", ");
}

function normalizeLineForFuzzyMatch(line: string): string {
  return line.trim().replace(/\s+/g, " ");
}

function fuzzyLineMatches(
  sourceLines: string[],
  searchLines: string[],
  startLine: number,
): boolean {
  if (startLine + searchLines.length > sourceLines.length) {
    return false;
  }

  for (let offset = 0; offset < searchLines.length; offset += 1) {
    if (
      normalizeLineForFuzzyMatch(sourceLines[startLine + offset]) !==
      normalizeLineForFuzzyMatch(searchLines[offset])
    ) {
      return false;
    }
  }

  return true;
}

function applySearchReplace(
  source: string,
  search: string,
  replace: string,
  replaceAll: boolean,
  options: ApplyOptions,
): ApplyResult {
  const warnings: string[] = [];
  const eol = source.includes("\r\n") ? "\r\n" : "\n";
  const normalizedSource = source.replace(/\r\n?/g, "\n");
  let normalizedSearch = search.replace(/\r\n?/g, "\n");
  let normalizedReplace = replace.replace(/\r\n?/g, "\n");

  if (options.stripLineNumbers) {
    const strippedSearch = stripLineNumberPrefixes(normalizedSearch);

    if (strippedSearch.stripped) {
      normalizedSearch = strippedSearch.text;
      warnings.push("Removed flatten line-number prefixes from the SEARCH text.");
    }

    const strippedReplace = stripLineNumberPrefixes(normalizedReplace);

    if (strippedReplace.stripped) {
      normalizedReplace = strippedReplace.text;
    }
  }

  if (normalizedSearch === "") {
    return { ok: false, error: "SEARCH text is empty.", warnings };
  }

  if (normalizedSearch === normalizedReplace) {
    return { ok: false, error: "SEARCH and REPLACE text are identical.", warnings };
  }

  const occurrences = countOccurrences(normalizedSource, normalizedSearch);

  if (occurrences > 0) {
    if (occurrences > 1 && !replaceAll) {
      if (!options.allowAmbiguous) {
        const positions: number[] = [];
        let index = normalizedSource.indexOf(normalizedSearch);

        while (index !== -1 && positions.length < 8) {
          positions.push(index);
          index = normalizedSource.indexOf(normalizedSearch, index + normalizedSearch.length);
        }

        return {
          ok: false,
          error:
            `SEARCH text matches ${occurrences} places (lines ${matchLines(normalizedSource, positions)}). ` +
            "Add surrounding context so the block is unique, or use `<<<<<<< SEARCH ALL` to replace every match.",
          warnings,
        };
      }

      warnings.push(
        `SEARCH text matched ${occurrences} places; replaced the first one because ` +
          "`dataverseIde.patch.allowAmbiguous` is enabled.",
      );
    }

    const text = replaceAll
      ? normalizedSource.split(normalizedSearch).join(normalizedReplace)
      : normalizedSource.slice(0, normalizedSource.indexOf(normalizedSearch)) +
        normalizedReplace +
        normalizedSource.slice(
          normalizedSource.indexOf(normalizedSearch) + normalizedSearch.length,
        );

    return {
      ok: true,
      text: eol === "\n" ? text : text.replace(/\n/g, eol),
      replacements: replaceAll ? occurrences : 1,
      fuzzy: false,
      warnings,
    };
  }

  if (replaceAll) {
    return {
      ok: false,
      error: "SEARCH ALL requires an exact match, but the SEARCH text was not found.",
      warnings,
    };
  }

  if (!options.fuzzy) {
    return {
      ok: false,
      error:
        "SEARCH text was not found. Re-read the file and copy the exact current lines, " +
        "including indentation.",
      warnings,
    };
  }

  const sourceLines = normalizedSource.split("\n");
  const searchLines = normalizedSearch.split("\n");
  const matches: number[] = [];

  for (let startLine = 0; startLine + searchLines.length <= sourceLines.length; startLine += 1) {
    if (fuzzyLineMatches(sourceLines, searchLines, startLine)) {
      matches.push(startLine);
    }
  }

  if (matches.length === 0) {
    return {
      ok: false,
      error:
        "SEARCH text was not found (fuzzy matching ignored whitespace differences, but no lines " +
        "matched). Re-read the file and copy the exact current lines, including indentation.",
      warnings,
    };
  }

  if (matches.length > 1) {
    return {
      ok: false,
      error:
        `SEARCH text fuzzy-matches ${matches.length} places ` +
        `(lines ${matches.map((line) => line + 1).join(", ")}). Add surrounding context so the ` +
        "block is unique.",
      warnings,
    };
  }

  const startLine = matches[0];
  const replacementLines = normalizedReplace.split("\n");
  const text = [
    ...sourceLines.slice(0, startLine),
    ...replacementLines,
    ...sourceLines.slice(startLine + searchLines.length),
  ].join("\n");

  warnings.push("SEARCH text matched after ignoring whitespace differences (fuzzy match).");

  return {
    ok: true,
    text: eol === "\n" ? text : text.replace(/\n/g, eol),
    replacements: 1,
    fuzzy: true,
    warnings,
  };
}

function applyUnifiedDiff(source: string, edit: UnifiedDiffEdit): ApplyResult {
  let patched: string | false;

  try {
    patched = applyPatch(source, edit.patch, { fuzzFactor: 2 });
  } catch (error) {
    return {
      ok: false,
      error: `Unified diff failed: ${error instanceof Error ? error.message : String(error)}`,
      warnings: [],
    };
  }

  if (patched === false) {
    return {
      ok: false,
      error:
        "The unified diff did not apply. Its context or line numbers do not match the current file. " +
        "Re-read the file and generate a diff against the current content.",
      warnings: [],
    };
  }

  return {
    ok: true,
    text: patched,
    replacements: Math.max(1, edit.patch.hunks.length),
    fuzzy: false,
    warnings: [],
  };
}

export function applyEditToText(
  source: string,
  edit: PatchEdit,
  options: ApplyOptions,
): ApplyResult {
  switch (edit.kind) {
    case "searchReplace":
      return applySearchReplace(source, edit.search, edit.replace, edit.replaceAll, options);

    case "writeFile": {
      const warnings: string[] = [];
      let content = edit.content;

      if (options.stripLineNumbers) {
        const stripped = stripLineNumberPrefixes(content);

        if (stripped.stripped) {
          content = stripped.text;
          warnings.push("Removed flatten line-number prefixes from the full-file block.");
        }
      }

      return {
        ok: true,
        text: content,
        replacements: 1,
        fuzzy: false,
        warnings,
      };
    }

    case "unifiedDiff":
      return applyUnifiedDiff(source, edit);

    case "deleteFile":
      return {
        ok: false,
        error: "A delete edit must be applied on its own, not mixed with text edits.",
        warnings: [],
      };
  }
}

/**
 * Apply every edit for one file in order. The result is only returned when all
 * edits succeeded, which keeps file writes atomic per file.
 */
export function applyEditsToText(
  source: string,
  edits: PatchEdit[],
  options: ApplyOptions,
): ApplyResult {
  let text = source;
  let replacements = 0;
  let fuzzy = false;
  const warnings: string[] = [];

  for (let index = 0; index < edits.length; index += 1) {
    const edit = edits[index];
    const result = applyEditToText(text, edit, options);

    if (!result.ok) {
      return {
        ok: false,
        error:
          edits.length > 1
            ? `Block ${index + 1} of ${edits.length} failed: ${result.error}`
            : result.error,
        warnings: [...warnings, ...result.warnings],
      };
    }

    text = result.text;
    replacements += result.replacements;
    fuzzy = fuzzy || result.fuzzy;
    warnings.push(...result.warnings);
  }

  return {
    ok: true,
    text,
    replacements,
    fuzzy,
    warnings: [...new Set(warnings)],
  };
}
