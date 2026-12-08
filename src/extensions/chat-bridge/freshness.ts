/*
 * Loop-aware external-change tracking for patches.
 *
 * A naive "context is stale" hash would warn after every successful patch.
 * Instead, every READ/flatten and every successful apply records the file's
 * last-known content. The next patch only warns when the current file differs
 * from that baseline, which means it changed outside the Chat Bridge loop.
 *
 * In-memory only: the guard is advisory and opt-in.
 */

const known = new Map<string, string>();

function hashText(text: string): string {
  let first = 0x811c9dc5;
  let second = 0x9e3779b9;

  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    first ^= code;
    first = Math.imul(first, 0x01000193);
    second ^= code + index;
    second = Math.imul(second, 0x85ebca6b);
  }

  return `${(first >>> 0).toString(16)}${(second >>> 0).toString(16)}`;
}

export function recordKnownFile(path: string, text: string): void {
  known.set(path, hashText(text));
}

export function forgetKnownFile(path: string): void {
  known.delete(path);
}

/** True when the file has a baseline and now differs from it. */
export function hasExternalChange(path: string, text: string): boolean {
  const previous = known.get(path);

  return previous != null && previous !== hashText(text);
}

export function clearKnownFiles(): void {
  known.clear();
}
