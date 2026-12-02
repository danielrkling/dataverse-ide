/*
 * Source map registry and stack formatter for the browser Node runtime.
 *
 * Modules are evaluated with `new Function`, so V8 stack frames point at the
 * generated wrapper. Each module gets a `//# sourceURL` plus an esbuild inline
 * map; this module rewrites frames back to workspace-relative file:line:col
 * that the terminal and output channel can link.
 */

import { originalPositionFor, TraceMap } from "@jridgewell/trace-mapping";

type MapEntry = {
  map: TraceMap;
  /** Lines added by the loader wrapper before the module body. */
  lineOffset: number;
};

const SOURCE_URL_PREFIX = "dataverse-node:///";

const sourceMaps = new Map<string, MapEntry>();

export function sourceUrlFor(path: string): string {
  return `${SOURCE_URL_PREFIX}${path.replaceAll("\\", "/").replace(/^\/+/, "")}`;
}

export function registerSourceMap(path: string, map: unknown, lineOffset: number): void {
  if (map == null || typeof map !== "object") {
    return;
  }

  try {
    sourceMaps.set(sourceUrlFor(path), {
      map: new TraceMap(map as ConstructorParameters<typeof TraceMap>[0]),
      lineOffset: Math.max(0, lineOffset),
    });
  } catch {
    /* A malformed map should never break a run. */
  }
}

export function clearSourceMaps(): void {
  sourceMaps.clear();
}

const FRAME_PATTERN = /(dataverse-node:\/\/\/[^\s():]+):(\d+):(\d+)/g;

export function formatStack(stack: string): string {
  return stack.replace(
    FRAME_PATTERN,
    (match, url: string, lineText: string, columnText: string) => {
      const entry = sourceMaps.get(url);
      const path = url.slice(SOURCE_URL_PREFIX.length);

      if (entry == null) {
        return `${path}:${lineText}:${columnText}`;
      }

      const generatedLine = Number(lineText) - entry.lineOffset;
      const generatedColumn = Math.max(0, Number(columnText) - 1);

      if (generatedLine < 1) {
        return `${path}:${lineText}:${columnText}`;
      }

      try {
        const original = originalPositionFor(entry.map, {
          line: generatedLine,
          column: generatedColumn,
        });

        if (original.source == null || original.line == null) {
          return `${path}:${lineText}:${columnText}`;
        }

        const source = original.source.replace(/^\.\//, "").replaceAll("\\", "/");

        return `${source}:${original.line}:${(original.column ?? 0) + 1}`;
      } catch {
        return `${path}:${lineText}:${columnText}`;
      }
    },
  );
}
