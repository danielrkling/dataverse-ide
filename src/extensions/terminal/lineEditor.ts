/*
 * Pure line-editing primitives for the Dataverse shell.
 *
 * The shell is a line-oriented pseudoterminal, so it owns echo and cursor
 * movement itself. Keeping the buffer logic here makes the key handling in
 * pty.ts small and lets the editor be tested without a terminal.
 */

export class LineBuffer {
  private characters: string[] = [];

  private position = 0;

  get text(): string {
    return this.characters.join("");
  }

  set text(value: string) {
    this.characters = Array.from(value);
    this.position = this.characters.length;
  }

  get cursor(): number {
    return this.position;
  }

  set cursor(value: number) {
    this.position = Math.max(0, Math.min(this.characters.length, value));
  }

  get length(): number {
    return this.characters.length;
  }

  get beforeCursor(): string {
    return this.characters.slice(0, this.position).join("");
  }

  get afterCursor(): string {
    return this.characters.slice(this.position).join("");
  }

  clear(): void {
    this.characters = [];
    this.position = 0;
  }

  insert(value: string): void {
    const inserted = Array.from(value);

    if (inserted.length === 0) {
      return;
    }

    this.characters.splice(this.position, 0, ...inserted);
    this.position += inserted.length;
  }

  backspace(): boolean {
    if (this.position === 0) {
      return false;
    }

    this.characters.splice(this.position - 1, 1);
    this.position -= 1;

    return true;
  }

  deleteForward(): boolean {
    if (this.position >= this.characters.length) {
      return false;
    }

    this.characters.splice(this.position, 1);

    return true;
  }

  moveLeft(count = 1): boolean {
    const next = Math.max(0, this.position - count);
    const moved = next !== this.position;

    this.position = next;

    return moved;
  }

  moveRight(count = 1): boolean {
    const next = Math.min(this.characters.length, this.position + count);
    const moved = next !== this.position;

    this.position = next;

    return moved;
  }

  moveHome(): boolean {
    return this.setPosition(0);
  }

  moveEnd(): boolean {
    return this.setPosition(this.characters.length);
  }

  deleteToStart(): boolean {
    if (this.position === 0) {
      return false;
    }

    this.characters.splice(0, this.position);
    this.position = 0;

    return true;
  }

  deleteToEnd(): boolean {
    if (this.position >= this.characters.length) {
      return false;
    }

    this.characters.splice(this.position);

    return true;
  }

  deleteWordBefore(): boolean {
    const start = wordStartBefore(this.characters, this.position);

    if (start === this.position) {
      return false;
    }

    this.characters.splice(start, this.position - start);
    this.position = start;

    return true;
  }

  deleteWordAfter(): boolean {
    const end = wordEndAfter(this.characters, this.position);

    if (end === this.position) {
      return false;
    }

    this.characters.splice(this.position, end - this.position);

    return true;
  }

  moveWordLeft(): boolean {
    return this.setPosition(wordStartBefore(this.characters, this.position));
  }

  moveWordRight(): boolean {
    return this.setPosition(wordEndAfter(this.characters, this.position));
  }

  private setPosition(next: number): boolean {
    const clamped = Math.max(0, Math.min(this.characters.length, next));
    const moved = clamped !== this.position;

    this.position = clamped;

    return moved;
  }
}

function isWordCharacter(value: string | undefined): boolean {
  return value != null && /[A-Za-z0-9_$./@-]/.test(value);
}

function wordStartBefore(characters: string[], position: number): number {
  let index = position;

  while (index > 0 && !isWordCharacter(characters[index - 1])) {
    index -= 1;
  }

  while (index > 0 && isWordCharacter(characters[index - 1])) {
    index -= 1;
  }

  return index;
}

function wordEndAfter(characters: string[], position: number): number {
  let index = position;

  while (index < characters.length && !isWordCharacter(characters[index])) {
    index += 1;
  }

  while (index < characters.length && isWordCharacter(characters[index])) {
    index += 1;
  }

  return index;
}

export type CompletionToken = {
  /** Index of the first character of the token. */
  start: number;
  /** Token text from start to the cursor. */
  token: string;
  /** Text before the token, used to decide what is being completed. */
  before: string;
  /** True when the token begins a command (the first word of the line). */
  command: boolean;
};

const TOKEN_BREAK = /[\s|&;<>()]/;

/*
 * Finds the word being completed. This is intentionally a simple shell-word
 * splitter: quoted paths with spaces are left alone, and operators end a
 * token just like whitespace.
 */
export function findCompletionToken(line: string, cursor: number): CompletionToken {
  let start = cursor;

  while (start > 0 && !TOKEN_BREAK.test(line[start - 1] ?? "")) {
    start -= 1;
  }

  const before = line.slice(0, start);

  return {
    start,
    token: line.slice(start, cursor),
    before,
    command: before.trim().length === 0,
  };
}

export function longestCommonPrefix(values: readonly string[]): string {
  if (values.length === 0) {
    return "";
  }

  let prefix = values[0] ?? "";

  for (const value of values.slice(1)) {
    let index = 0;

    while (index < prefix.length && index < value.length && prefix[index] === value[index]) {
      index += 1;
    }

    prefix = prefix.slice(0, index);

    if (prefix.length === 0) {
      break;
    }
  }

  return prefix;
}

export type CompletionMatch = {
  /** Text to insert in place of the token. */
  value: string;
  /** Suffix to append when this is the only match (`/` for dirs, space otherwise). */
  suffix?: string;
};

export type CompletionResolution = {
  token: CompletionToken;
  matches: CompletionMatch[];
};

/*
 * Applies a completion to the line. A single match is inserted with its
 * suffix; multiple matches insert only their shared prefix. Returns the new
 * line/cursor and the candidates, so the caller can print them.
 */
export function applyCompletion(
  line: string,
  cursor: number,
  resolution: CompletionResolution,
): { line: string; cursor: number; candidates: string[] } | undefined {
  const { token, matches } = resolution;

  if (matches.length === 0) {
    return undefined;
  }

  const values = matches.map((match) => match.value);
  const common = matches.length === 1 ? (matches[0]?.value ?? "") : longestCommonPrefix(values);

  if (common.length === 0) {
    return { line, cursor, candidates: values };
  }

  const suffix = matches.length === 1 ? (matches[0]?.suffix ?? "") : "";
  const replacement = common + suffix;
  const nextLine = line.slice(0, token.start) + replacement + line.slice(cursor);

  return {
    line: nextLine,
    cursor: token.start + replacement.length,
    candidates: values,
  };
}

export const COMMON_SHELL_COMMANDS = [
  "alias",
  "awk",
  "basename",
  "bash",
  "cat",
  "cd",
  "chmod",
  "clear",
  "cp",
  "curl",
  "cut",
  "date",
  "dirname",
  "du",
  "echo",
  "env",
  "exit",
  "export",
  "false",
  "find",
  "grep",
  "head",
  "help",
  "history",
  "ls",
  "mkdir",
  "mv",
  "node",
  "npm",
  "npx",
  "pwd",
  "read",
  "rm",
  "rmdir",
  "sed",
  "seq",
  "sh",
  "sleep",
  "sort",
  "tail",
  "tee",
  "touch",
  "tr",
  "true",
  "unalias",
  "uniq",
  "wc",
  "which",
  "whoami",
  "yes",
] as const;
