/*
 * Full-file replacement checks.
 *
 * A complete-file reply is the preferred format, but it is also the easiest
 * one for a chat to truncate accidentally. These checks are pure so they can
 * be tested without a VS Code host and reused by the preview.
 */

export type FullFileAnalysis = {
  oldLines: number;
  newLines: number;
  /** Percentage of the original lines that remain, or undefined for a new file. */
  retainedPercent?: number;
  placeholders: string[];
  reasons: string[];
};

const PLACEHOLDER_LINE_PATTERNS = [
  /^\s*(?:\/\/|#|--|<!--)?\s*(?:\.\.\.|…)\s*(?:\/\/|#|-->)?\s*$/,
  /^\s*(?:\/\/|#|--|<!--)\s*(?:rest of|remaining|unchanged|existing|omitted|same as before|code continues|more code)\b.*$/i,
  /^\s*<\s*(?:snip|truncated|rest|remaining|omitted)\s*>\s*$/i,
  /^\s*<[^>]*\b(?:contents|rest of file|remaining code|truncated)\b[^>]*>\s*$/i,
  /^\s*\/\*\s*(?:\.\.\.|rest of|unchanged|omitted|code continues)\b.*\*\/\s*$/i,
];

export function countFileLines(text: string): number {
  if (text === "") {
    return 0;
  }

  const lines = text.replace(/\r\n?/g, "\n").split("\n");

  if (lines[lines.length - 1] === "") {
    lines.pop();
  }

  return lines.length;
}

function findPlaceholders(text: string): string[] {
  const found: string[] = [];

  for (const line of text.replace(/\r\n?/g, "\n").split("\n")) {
    if (PLACEHOLDER_LINE_PATTERNS.some((pattern) => pattern.test(line))) {
      found.push(line.trim());
    }
  }

  return [...new Set(found)];
}

/**
 * Analyze a full-file replacement.
 *
 * `shrinkPercent` is the minimum percentage of the original line count that
 * must remain. A value of 0 disables the shrink check. Placeholder checks are
 * always on; the caller decides whether to enforce them.
 */
export function analyzeFullFileReplacement(
  before: string | undefined,
  after: string,
  shrinkPercent = 20,
): FullFileAnalysis {
  const oldLines = before == null ? 0 : countFileLines(before);
  const newLines = countFileLines(after);
  const placeholders = findPlaceholders(after);
  const reasons: string[] = [];
  const retainedPercent =
    before == null || oldLines === 0 ? undefined : Math.round((newLines / oldLines) * 100);

  if (before != null && after.trim() === "" && before.trim() !== "") {
    reasons.push("replaces the file with empty content");
  }

  if (placeholders.length > 0) {
    const shown = placeholders
      .slice(0, 3)
      .map((line) => `"${line}"`)
      .join(", ");

    reasons.push(
      `contains ${placeholders.length === 1 ? "a placeholder line" : "placeholder lines"}: ${shown}` +
        (placeholders.length > 3 ? ` (+${placeholders.length - 3} more)` : ""),
    );
  }

  if (
    before != null &&
    oldLines >= 20 &&
    shrinkPercent > 0 &&
    newLines < oldLines * (shrinkPercent / 100)
  ) {
    reasons.push(
      `replaces ${oldLines} lines with ${newLines} (${retainedPercent ?? 0}% of the original; ` +
        `the guard threshold is ${shrinkPercent}%)`,
    );
  }

  return { oldLines, newLines, retainedPercent, placeholders, reasons };
}
