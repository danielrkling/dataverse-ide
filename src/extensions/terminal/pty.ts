/*
 * Extension-owned pseudoterminal for the Dataverse shell.
 *
 * The terminal service in VS Code expects a pty host, but extension-owned
 * pseudoterminals bypass that and give us input/output directly. This is a
 * line-oriented editor (no job control / full-screen apps - just-bash is not
 * a real PTY). The editor owns echo, cursor movement, completion and history
 * search; just-bash owns parsing and execution.
 */

import type * as vscodeType from "vscode";

import type { CustomCommand } from "just-bash";

import type { ShellFs } from "./shellFs.js";
import type { ShellHistory } from "./history.js";
import type { ShellOutput } from "./output.js";
import type { ShellSession } from "./shell.js";
import {
  applyCompletion,
  COMMON_SHELL_COMMANDS,
  findCompletionToken,
  LineBuffer,
  type CompletionMatch,
} from "./lineEditor.js";

const BANNER = [
  "Dataverse shell - workspace-backed just-bash",
  "Commands run against the real workspace filesystem. Type `help` for shell commands,",
  "`node <file>` to run a file, or `npm run <script>`.",
  "Tab completes commands and paths; Ctrl-R searches history.",
  "",
].join("\r\n");

const PROMPT_COLOR = "\x1b[1;32m";
const PROMPT_RESET = "\x1b[0m";
const DIM = "\x1b[2m";
const RESET = "\x1b[0m";
const ERROR_COLOR = "\x1b[31m";

type PtyOptions = {
  vscode: typeof vscodeType;
  fs: ShellFs;
  output: ShellOutput;
  history?: ShellHistory;
  commands: CustomCommand[];
  createSession?: () => Promise<ShellSession>;
};

type SearchState = {
  active: boolean;
  query: string;
  index: number;
  savedLine: string;
  savedCursor: number;
  match: string | undefined;
};

/*
 * Stream top-level `node` commands straight to the pty. Pipelines and
 * redirects must keep their output buffered so the shell can route it.
 */
function shouldStreamCommand(commandLine: string): boolean {
  const trimmed = commandLine.trim();

  if (/[|<>]/.test(trimmed)) {
    return false;
  }

  return (
    /(?:^|[\s;&])(?:node|npx)(?:\s|$)/.test(trimmed) ||
    /^npm\s+(?:run|run-script|test|start|install|i|add)\b/.test(trimmed)
  );
}

export class DataverseShellPty implements vscodeType.Pseudoterminal {
  private readonly writeEmitter: vscodeType.EventEmitter<string>;
  private readonly closeEmitter: vscodeType.EventEmitter<void | number>;

  readonly onDidWrite: vscodeType.Event<string>;
  readonly onDidClose: vscodeType.Event<void | number>;

  private session: ShellSession | undefined;
  private readonly buffer = new LineBuffer();
  private history: string[] = [];
  private historyIndex = 0;
  private busy = false;
  private disposed = false;
  private pendingInput = "";
  private controller: AbortController | undefined;
  private dimensions: vscodeType.TerminalDimensions | undefined;
  private completionPending = false;
  private readonly search: SearchState = {
    active: false,
    query: "",
    index: 0,
    savedLine: "",
    savedCursor: 0,
    match: undefined,
  };
  private lastExitCode = 0;
  private lastDurationMs = 0;

  constructor(private readonly options: PtyOptions) {
    this.writeEmitter = new options.vscode.EventEmitter<string>();
    this.closeEmitter = new options.vscode.EventEmitter<void | number>();
    this.onDidWrite = this.writeEmitter.event;
    this.onDidClose = this.closeEmitter.event;
    options.output.bind((data) => this.write(data));
  }

  open(initialDimensions: vscodeType.TerminalDimensions | undefined): void {
    this.dimensions = initialDimensions;
    this.write(BANNER);
    void this.initialize();
  }

  close(): void {
    this.disposed = true;
    this.controller?.abort();
    this.session?.dispose();
    this.session = undefined;
    void this.options.history?.flush();
    this.writeEmitter.dispose();
    this.closeEmitter.dispose();
  }

  handleInput(data: string): void {
    if (this.disposed) {
      return;
    }

    /*
     * While a command is running the shell has no stdin streaming, so the
     * only useful key is Ctrl-C. just-bash's abort signal stops the
     * interpreter at the next statement boundary.
     */
    if (this.busy) {
      if (data.includes("\x03")) {
        this.controller?.abort();
      }

      return;
    }

    if (this.search.active) {
      this.handleSearchInput(data);

      return;
    }

    if (this.session == null) {
      /*
       * The terminal can receive input (for example `terminal.sendText`)
       * before the async initialization finishes. Hold it until the prompt
       * exists instead of dropping it.
       */
      this.pendingInput += data;

      return;
    }

    const chars = [...data];

    for (let index = 0; index < chars.length; index += 1) {
      const char = chars[index];

      if (char === "\x1b") {
        index = this.handleEscape(chars, index);
        continue;
      }

      if (char === "\t") {
        void this.complete();
        break;
      }

      if (char === "\r" || char === "\n") {
        const command = this.buffer.text;

        this.buffer.clear();
        this.write("\r\n");
        this.submit(command);

        /*
         * A paste can contain multiple lines. Keep the rest of the batch for
         * after the current command instead of starting concurrent commands.
         */
        if (this.busy) {
          this.pendingInput += chars.slice(index + 1).join("");
          break;
        }

        continue;
      }

      if (char === "\x7f" || char === "\b") {
        if (!this.buffer.backspace()) {
          this.write("\x07");
        }

        this.redrawLine();
        continue;
      }

      if (char === "\x03") {
        this.buffer.clear();
        this.write("^C\r\n");
        this.prompt();
        continue;
      }

      if (char === "\x04") {
        if (this.buffer.length === 0) {
          this.closeEmitter.fire(0);
        } else {
          this.buffer.deleteForward();
          this.redrawLine();
        }

        continue;
      }

      if (char === "\x01") {
        this.buffer.moveHome();
        this.redrawLine();
        continue;
      }

      if (char === "\x05") {
        this.buffer.moveEnd();
        this.redrawLine();
        continue;
      }

      if (char === "\x02") {
        this.buffer.moveLeft();
        this.redrawLine();
        continue;
      }

      if (char === "\x06") {
        this.buffer.moveRight();
        this.redrawLine();
        continue;
      }

      if (char === "\x0b") {
        this.buffer.deleteToEnd();
        this.redrawLine();
        continue;
      }

      if (char === "\x15") {
        this.buffer.deleteToStart();
        this.redrawLine();
        continue;
      }

      if (char === "\x17") {
        this.buffer.deleteWordBefore();
        this.redrawLine();
        continue;
      }

      if (char === "\x12") {
        this.beginSearch();
        continue;
      }

      if (char === "\x10") {
        this.historyPrevious();
        continue;
      }

      if (char === "\x0e") {
        this.historyNext();
        continue;
      }

      if (char === "\x0c") {
        this.write("\x1b[2J\x1b[H");
        this.redrawLine();
        continue;
      }

      if (char < " ") {
        continue;
      }

      this.buffer.insert(char);
      this.redrawLine();
    }
  }

  setDimensions(dimensions: vscodeType.TerminalDimensions): void {
    this.dimensions = dimensions;
    this.session?.setDimensions(dimensions.columns, dimensions.rows);
  }

  private async initialize(): Promise<void> {
    try {
      await this.options.fs.ready();
    } catch {
      /* A stale path index only affects globs; continue with the shell. */
    }

    if (this.disposed || this.session != null) {
      return;
    }

    try {
      if (this.options.createSession != null) {
        this.session = await this.options.createSession();
      } else {
        /*
         * Load just-bash on first terminal use instead of extension activation.
         */
        const { createShellSession } = await import("./shell.js");

        this.session = createShellSession({
          fs: this.options.fs,
          cwd: "/",
          commands: this.options.commands,
        });
      }

      if (this.dimensions != null) {
        this.session.setDimensions(this.dimensions.columns, this.dimensions.rows);
      }

      if (this.options.history != null) {
        try {
          this.history = await this.options.history.load();
          this.historyIndex = this.history.length;
        } catch {
          /* History is optional. */
        }
      }

      this.prompt();

      const pending = this.pendingInput;

      this.pendingInput = "";

      if (pending.length > 0) {
        this.handleInput(pending);
      }
    } catch (error) {
      this.write(
        `\r\nCould not start the shell: ${
          error instanceof Error ? error.message : String(error)
        }\r\n`,
      );
    }
  }

  private submit(commandLine: string): void {
    if (this.busy) {
      return;
    }

    const command = commandLine.trim();

    if (command.length === 0) {
      this.prompt();

      return;
    }

    if (command === "exit" || command === "logout") {
      this.closeEmitter.fire(0);

      return;
    }

    if (command === "clear") {
      this.write("\x1b[2J\x1b[H");
      this.prompt();

      return;
    }

    if (this.history[this.history.length - 1] !== command) {
      this.history.push(command);
      this.options.history?.append(command);
    }

    this.historyIndex = this.history.length;
    void this.execute(command);
  }

  private async execute(command: string): Promise<void> {
    if (this.session == null) {
      return;
    }

    this.busy = true;
    this.controller = new AbortController();
    this.options.output.setStreaming(shouldStreamCommand(command));

    const started = Date.now();

    try {
      const result = await this.session.exec(command, this.controller.signal);

      if (result.stdout.length > 0) {
        this.write(result.stdout);
      }

      if (result.stderr.length > 0) {
        this.write(result.stderr);
      }

      const output = result.stdout + result.stderr;

      if (output.length > 0 && !output.endsWith("\n")) {
        this.write("\r\n");
      }

      this.lastExitCode = result.exitCode ?? 0;
    } catch (error) {
      if (this.controller.signal.aborted) {
        this.write("^C\r\n");
        this.lastExitCode = 130;
      } else {
        this.write(`\r\n${error instanceof Error ? error.message : String(error)}\r\n`);
        this.lastExitCode = 1;
      }
    } finally {
      this.lastDurationMs = Date.now() - started;
      this.busy = false;
      this.controller = undefined;
      this.options.output.setStreaming(false);

      if (!this.disposed) {
        if (this.lastExitCode !== 0 && this.lastExitCode !== 130) {
          this.write(`${ERROR_COLOR}[exit ${this.lastExitCode}]${RESET}\r\n`);
        } else if (this.lastExitCode === 0 && this.lastDurationMs >= 1000) {
          this.write(`${DIM}[${this.lastDurationMs}ms]${RESET}\r\n`);
        }

        this.prompt();

        const pending = this.pendingInput;

        this.pendingInput = "";

        if (pending.length > 0) {
          this.handleInput(pending);
        }
      }
    }
  }

  private prompt(): void {
    this.write(this.promptText());
  }

  private promptText(): string {
    return `${PROMPT_COLOR}${this.session?.cwd ?? "/"}${PROMPT_RESET}$ `;
  }

  private redrawLine(): void {
    const remainder = this.buffer.length - this.buffer.cursor;

    this.write(`\r\x1b[2K${this.promptText()}${this.buffer.text}`);

    if (remainder > 0) {
      this.write(`\x1b[${remainder}D`);
    }
  }

  private historyPrevious(): void {
    if (this.history.length === 0 || this.historyIndex <= 0) {
      return;
    }

    this.historyIndex -= 1;
    this.buffer.text = this.history[this.historyIndex] ?? "";
    this.redrawLine();
  }

  private historyNext(): void {
    if (this.history.length === 0) {
      return;
    }

    if (this.historyIndex < this.history.length - 1) {
      this.historyIndex += 1;
      this.buffer.text = this.history[this.historyIndex] ?? "";
    } else {
      this.historyIndex = this.history.length;
      this.buffer.clear();
    }

    this.redrawLine();
  }

  private handleEscape(chars: string[], index: number): number {
    const next = chars[index + 1];

    if (next === "[") {
      let end = index + 2;

      while (end < chars.length && !/[@-~]/.test(chars[end] ?? "")) {
        end += 1;
      }

      const sequence = chars.slice(index + 2, end).join("");
      const final = chars[end] ?? "";

      this.handleCsi(sequence, final);

      return end;
    }

    if (next === "O") {
      const final = chars[index + 2] ?? "";

      this.handleCsi("", final);

      return index + 2;
    }

    if (next === "b" || next === "B") {
      this.buffer.moveWordLeft();
      this.redrawLine();

      return index + 1;
    }

    if (next === "f" || next === "F") {
      this.buffer.moveWordRight();
      this.redrawLine();

      return index + 1;
    }

    return index;
  }

  private handleCsi(sequence: string, final: string): void {
    if (final === "A") {
      this.historyPrevious();
      return;
    }

    if (final === "B") {
      this.historyNext();
      return;
    }

    if (final === "C") {
      this.buffer.moveRight();
      this.redrawLine();
      return;
    }

    if (final === "D") {
      const word = /(?:^|;)5(?:;|$)/.test(sequence) || /(?:^|;)2(?:;|$)/.test(sequence);

      if (word) {
        this.buffer.moveWordLeft();
      } else {
        this.buffer.moveLeft();
      }

      this.redrawLine();
      return;
    }

    if (final === "H") {
      this.buffer.moveHome();
      this.redrawLine();
      return;
    }

    if (final === "F") {
      this.buffer.moveEnd();
      this.redrawLine();
      return;
    }

    if (final === "~") {
      const code = sequence.replace(/;.*$/, "");

      if (code === "1" || code === "7") {
        this.buffer.moveHome();
      } else if (code === "4" || code === "8") {
        this.buffer.moveEnd();
      } else if (code === "3") {
        this.buffer.deleteForward();
      }

      this.redrawLine();
    }
  }

  private beginSearch(): void {
    this.search.active = true;
    this.search.query = "";
    this.search.index = this.history.length;
    this.search.savedLine = this.buffer.text;
    this.search.savedCursor = this.buffer.cursor;
    this.search.match = undefined;
    this.findSearchMatch(false);
    this.renderSearch();
  }

  private handleSearchInput(data: string): void {
    const chars = [...data];

    for (let index = 0; index < chars.length; index += 1) {
      const char = chars[index];

      if (char === "\x1b") {
        this.cancelSearch();
        return;
      }

      if (char === "\r" || char === "\n") {
        const match = this.search.match;

        this.endSearch();

        if (match != null) {
          this.buffer.text = match;
        }

        this.write("\r\n");
        this.submit(this.buffer.text);
        return;
      }

      if (char === "\x03" || char === "\x07") {
        this.cancelSearch();
        return;
      }

      if (char === "\x12") {
        this.findSearchMatch(true);
        this.renderSearch();
        continue;
      }

      if (char === "\x7f" || char === "\b") {
        this.search.query = this.search.query.slice(0, -1);
        this.search.index = this.history.length;
        this.findSearchMatch(false);
        this.renderSearch();
        continue;
      }

      if (char < " ") {
        continue;
      }

      this.search.query += char;
      this.search.index = this.history.length;
      this.findSearchMatch(false);
      this.renderSearch();
    }
  }

  private findSearchMatch(older: boolean): void {
    const query = this.search.query;
    let index = older ? Math.max(0, this.search.index - 1) : this.search.index - 1;

    for (; index >= 0; index -= 1) {
      const candidate = this.history[index] ?? "";

      if (query.length === 0 || candidate.includes(query)) {
        this.search.index = index;
        this.search.match = candidate;
        return;
      }
    }

    this.search.index = 0;
    this.search.match = undefined;
  }

  private endSearch(): void {
    this.search.active = false;
    this.search.query = "";
    this.search.match = undefined;
  }

  private cancelSearch(): void {
    this.endSearch();
    this.buffer.text = this.search.savedLine;
    this.buffer.cursor = this.search.savedCursor;
    this.redrawLine();
  }

  private renderSearch(): void {
    const match = this.search.match ?? "";

    this.write(`\r\x1b[2K${DIM}(reverse-i-search)\`${this.search.query}':${RESET} ${match}`);
  }

  private async complete(): Promise<void> {
    if (this.session == null || this.completionPending) {
      return;
    }

    this.completionPending = true;

    const line = this.buffer.text;
    const cursor = this.buffer.cursor;

    try {
      const resolution = await this.resolveCompletion(line, cursor);

      if (resolution == null) {
        this.write("\x07");
        return;
      }

      if (this.buffer.text !== line || this.buffer.cursor !== cursor) {
        return;
      }

      const applied = applyCompletion(line, cursor, resolution);

      if (applied == null) {
        this.write("\x07");
        return;
      }

      this.buffer.text = applied.line;
      this.buffer.cursor = applied.cursor;
      this.redrawLine();

      /*
       * Bash shows the candidates when completion cannot advance past the
       * shared prefix. Do the same, then redraw the prompt so the user keeps
       * their place.
       */
      if (resolution.matches.length > 1 && applied.line === line && applied.cursor === cursor) {
        this.printCandidates(applied.candidates);
      }
    } finally {
      this.completionPending = false;
    }
  }

  private printCandidates(candidates: readonly string[]): void {
    const columns = this.dimensions?.columns ?? 80;
    const sorted = [...new Set(candidates)].sort();
    const lines: string[] = [];
    let current = "";

    for (const candidate of sorted) {
      const next = current.length === 0 ? candidate : `${current}  ${candidate}`;

      if (next.length > columns && current.length > 0) {
        lines.push(current);
        current = candidate;
      } else {
        current = next;
      }
    }

    if (current.length > 0) {
      lines.push(current);
    }

    this.write(`\r\n${lines.join("\r\n")}\r\n`);
    this.redrawLine();
  }

  private async resolveCompletion(
    line: string,
    cursor: number,
  ): Promise<
    { token: ReturnType<typeof findCompletionToken>; matches: CompletionMatch[] } | undefined
  > {
    const token = findCompletionToken(line, cursor);

    if (token.token.startsWith("-")) {
      return undefined;
    }

    const words = token.before.trim().split(/\s+/).filter(Boolean);
    const firstWord = words[0] ?? "";

    if (/^npm$/.test(firstWord) && words.length === 1) {
      return {
        token,
        matches: this.matchesFor(
          token,
          ["run", "run-script", "test", "start", "install", "help"],
          " ",
        ),
      };
    }

    if (/^npm$/.test(firstWord) && /^(run|run-script|test|start)$/.test(words[1] ?? "")) {
      const scripts = await this.readScriptNames();

      return { token, matches: this.matchesFor(token, scripts, " ") };
    }

    if (token.command) {
      const commands = new Set<string>([
        ...COMMON_SHELL_COMMANDS,
        ...this.options.commands.map((command) => command.name),
      ]);

      return { token, matches: this.matchesFor(token, [...commands], " ") };
    }

    const directoriesOnly = /^cd$/.test(firstWord);

    return this.pathMatches(token, directoriesOnly);
  }

  private matchesFor(
    token: ReturnType<typeof findCompletionToken>,
    candidates: readonly string[],
    suffix: string,
  ): CompletionMatch[] {
    const prefix = token.token.toLowerCase();

    return candidates
      .filter((candidate) => candidate.toLowerCase().startsWith(prefix))
      .map((candidate) => ({ value: candidate, suffix }));
  }

  private async pathMatches(
    token: ReturnType<typeof findCompletionToken>,
    directoriesOnly: boolean,
  ): Promise<
    { token: ReturnType<typeof findCompletionToken>; matches: CompletionMatch[] } | undefined
  > {
    if (this.session == null) {
      return undefined;
    }

    const slash = token.token.lastIndexOf("/");
    const base = slash >= 0 ? token.token.slice(0, slash + 1) : "";
    const partial = slash >= 0 ? token.token.slice(slash + 1) : token.token;
    const directory = this.options.fs.resolvePath(this.session.cwd, base.length > 0 ? base : ".");

    let entries: Array<{ name: string; isDirectory: boolean }>;

    try {
      if (this.options.fs.readdirWithFileTypes != null) {
        entries = await this.options.fs.readdirWithFileTypes(directory);
      } else {
        const names = await this.options.fs.readdir(directory);

        entries = await Promise.all(
          names.map(async (name) => {
            try {
              const stat = await this.options.fs.stat(this.options.fs.resolvePath(directory, name));

              return { name, isDirectory: stat.isDirectory };
            } catch {
              return { name, isDirectory: false };
            }
          }),
        );
      }
    } catch {
      return undefined;
    }

    const matches: CompletionMatch[] = [];

    for (const entry of entries) {
      if (entry.name === "." || entry.name === "..") {
        continue;
      }

      if (partial.length === 0 && entry.name.startsWith(".")) {
        continue;
      }

      if (partial.length > 0 && !entry.name.startsWith(partial)) {
        continue;
      }

      if (directoriesOnly && !entry.isDirectory) {
        continue;
      }

      const value = `${base}${entry.name}${entry.isDirectory ? "/" : ""}`;

      matches.push({
        value,
        suffix: entry.isDirectory ? "" : " ",
      });
    }

    return { token, matches };
  }

  private async readScriptNames(): Promise<string[]> {
    if (this.session == null) {
      return [];
    }

    try {
      const path = this.options.fs.resolvePath(this.session.cwd, "package.json");
      const text = await this.options.fs.readFile(path);
      const parsed = JSON.parse(text) as { scripts?: Record<string, unknown> };

      return Object.keys(parsed.scripts ?? {});
    } catch {
      return [];
    }
  }

  private write(data: string): void {
    if (this.disposed) {
      return;
    }

    this.writeEmitter.fire(data.replace(/\r?\n/g, "\r\n"));
  }
}

export type { PtyOptions };
