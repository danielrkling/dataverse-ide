import { createModuleWorker } from "../../util/moduleWorker.js";
import terminalWorkerUrl from "./worker.ts?worker&url";
import type * as vscodeType from "vscode";
import type { CommandContext, ExecResult } from "just-bash";

import type { ShellFs } from "./shellFs.js";
import type { ShellSession } from "./shell.js";
import { normalizePath } from "../node-runtime/workspace.js";
import {
  deserializeError,
  serializeError,
  type TerminalWorkerIncoming,
  type TerminalWorkerOutgoing,
} from "./workerProtocol.js";

type Pending<T> = {
  resolve: (value: T) => void;
  reject: (error: Error) => void;
};

function absolutePath(value: string): string {
  const normalized = normalizePath(value);

  return normalized.length === 0 ? "/" : `/${normalized}`;
}

function resolveShellPath(base: string, path: string): string {
  if (path.startsWith("/")) {
    return absolutePath(path);
  }

  const parent = absolutePath(base);
  const joined = parent === "/" ? `/${path}` : `${parent}/${path}`;

  return absolutePath(joined);
}

export type HostCommandHandler = (
  name: string,
  args: string[],
  ctx: CommandContext,
) => Promise<ExecResult>;

export class TerminalWorkerClient {
  private readonly worker: Worker;
  private readonly fsCalls = new Map<number, Pending<unknown>>();
  private readonly execCalls = new Map<number, Pending<unknown>>();
  private readonly nestedCalls = new Map<number, Pending<ExecResult>>();
  private nextRequestId = 1;
  private sessionCwd = "/";
  private sessionEnv: Record<string, string> = {};
  private hostCommandHandler: HostCommandHandler | undefined;
  private disposed = false;
  readonly ready: Promise<void>;
  readonly fs: ShellFs;
  readonly writable: boolean;

  constructor(options: {
    mirrorRoot: FileSystemDirectoryHandle;
    writable: boolean;
    commandNames: string[];
  }) {
    this.writable = options.writable;
    this.worker = createModuleWorker(terminalWorkerUrl, { name: "dataverse-terminal-shell" });

    let resolveReady!: () => void;
    let rejectReady!: (error: Error) => void;
    this.ready = new Promise<void>((resolve, reject) => {
      resolveReady = resolve;
      rejectReady = reject;
    });

    this.fs = this.createFsProxy();

    this.worker.addEventListener("message", (event: MessageEvent<TerminalWorkerOutgoing>) => {
      const message = event.data;

      switch (message.type) {
        case "ready":
          resolveReady();
          break;

        case "fsResult": {
          const pending = this.fsCalls.get(message.requestId);
          this.fsCalls.delete(message.requestId);

          if (pending != null) {
            if (message.error != null) {
              pending.reject(deserializeError(message.error));
            } else {
              pending.resolve(message.result);
            }
          }
          break;
        }

        case "execResult": {
          const pending = this.execCalls.get(message.requestId);
          this.execCalls.delete(message.requestId);
          this.sessionCwd = message.result.cwd;
          this.sessionEnv = message.result.env;
          pending?.resolve(message.result);
          break;
        }

        case "execError":
          if (message.requestId === -1) {
            rejectReady(deserializeError(message.error));
          } else {
            const pending = this.execCalls.get(message.requestId);
            this.execCalls.delete(message.requestId);
            pending?.reject(deserializeError(message.error));
          }
          break;

        case "nestedExecResult": {
          const pending = this.nestedCalls.get(message.requestId);
          this.nestedCalls.delete(message.requestId);

          if (pending != null) {
            if (message.error != null) {
              pending.reject(deserializeError(message.error));
            } else {
              pending.resolve(message.result as ExecResult);
            }
          }
          break;
        }

        case "runCommand": {
          const handler = this.hostCommandHandler;
          const requestId = message.requestId;

          void (async () => {
            try {
              if (handler == null) {
                throw new Error(`Shell command "${message.name}" is not available.`);
              }

              const result = await handler(message.name, message.args, {
                cwd: message.cwd,
                env: { ...message.env },
                exportedEnv: { ...message.env },
                fs: this.fs,
                exec: (
                  command: string,
                  execOptions?: { cwd?: string; env?: Record<string, string> },
                ) => this.nestedExec(command, execOptions),
              } as unknown as CommandContext);

              const response: TerminalWorkerIncoming = {
                type: "commandResult",
                requestId,
                result,
              };

              this.worker.postMessage(response);
            } catch (error) {
              const response: TerminalWorkerIncoming = {
                type: "commandResult",
                requestId,
                error: serializeError(error),
              };

              this.worker.postMessage(response);
            }
          })();
          break;
        }
      }
    });

    this.worker.addEventListener("error", (event) => {
      rejectReady(new Error(event.message || "Terminal worker failed to start."));
    });

    const init: TerminalWorkerIncoming = {
      type: "init",
      mirrorRoot: options.mirrorRoot,
      writable: options.writable,
      commandNames: options.commandNames,
    };

    this.worker.postMessage(init);
  }

  setHostCommandHandler(handler: HostCommandHandler): void {
    this.hostCommandHandler = handler;
  }

  applyPathChanges(changes: { added: string[]; deleted: string[] }): void {
    if (this.disposed) {
      return;
    }

    const message: TerminalWorkerIncoming = {
      type: "pathChanges",
      added: changes.added,
      deleted: changes.deleted,
    };
    this.worker.postMessage(message);
  }

  private createFsProxy(): ShellFs {
    const client = this;

    return new Proxy({} as ShellFs, {
      get(_target, property) {
        if (property === "writable") {
          return client.writable;
        }

        if (property === "resolvePath") {
          return (base: string, path: string) => resolveShellPath(base, path);
        }

        if (property === "writeFileSync") {
          return () => {
            throw new Error("EACCES: workspace writes must be async");
          };
        }

        if (property === "getAllPaths") {
          return () => [];
        }

        if (property === "dispose") {
          return () => {
            client.dispose();
          };
        }

        if (typeof property === "string") {
          return (...args: unknown[]) => client.fsCall(property, args);
        }

        return undefined;
      },
    });
  }

  private fsCall(method: string, args: unknown[]): Promise<unknown> {
    if (this.disposed) {
      return Promise.reject(new Error("Terminal session is closed."));
    }

    const requestId = this.nextRequestId++;

    return new Promise<unknown>((resolve, reject) => {
      this.fsCalls.set(requestId, { resolve, reject });

      const message: TerminalWorkerIncoming = {
        type: "fsCall",
        requestId,
        method,
        args,
      };

      this.worker.postMessage(message);
    });
  }

  private nestedExec(
    command: string,
    options?: { cwd?: string; env?: Record<string, string> },
  ): Promise<ExecResult> {
    const requestId = this.nextRequestId++;

    return new Promise<ExecResult>((resolve, reject) => {
      this.nestedCalls.set(requestId, { resolve, reject });

      const message: TerminalWorkerIncoming = {
        type: "nestedExec",
        requestId,
        command,
        options,
      };

      this.worker.postMessage(message);
    });
  }

  private exec(
    command: string,
    signal?: AbortSignal,
  ): Promise<{
    stdout: string;
    stderr: string;
    exitCode?: number;
    cwd: string;
    env: Record<string, string>;
  }> {
    if (signal?.aborted) {
      return Promise.reject(new DOMException("Aborted", "AbortError"));
    }

    const requestId = this.nextRequestId++;

    return new Promise((resolve, reject) => {
      this.execCalls.set(requestId, {
        resolve: resolve as (value: unknown) => void,
        reject,
      });

      const onAbort = (): void => {
        const cancel: TerminalWorkerIncoming = { type: "cancel", requestId };
        this.worker.postMessage(cancel);
      };

      signal?.addEventListener("abort", onAbort, { once: true });

      const cleanup = (): void => {
        signal?.removeEventListener("abort", onAbort);
      };

      const originalResolve = resolve;
      const originalReject = reject;

      this.execCalls.set(requestId, {
        resolve: (value) => {
          cleanup();
          originalResolve(value as never);
        },
        reject: (error) => {
          cleanup();
          originalReject(error);
        },
      });

      const message: TerminalWorkerIncoming = { type: "exec", requestId, command };
      this.worker.postMessage(message);
    });
  }

  createSession(): ShellSession {
    const client = this;

    return {
      get cwd() {
        return client.sessionCwd;
      },

      get env() {
        return client.sessionEnv;
      },

      async exec(command: string, signal?: AbortSignal) {
        const result = await client.exec(command, signal);

        return {
          stdout: result.stdout,
          stderr: result.stderr,
          exitCode: result.exitCode ?? 0,
          env: result.env,
        };
      },

      setDimensions(columns: number, rows: number): void {
        const message: TerminalWorkerIncoming = { type: "setDimensions", columns, rows };
        client.worker.postMessage(message);
      },

      dispose(): void {
        client.dispose();
      },
    };
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }

    this.disposed = true;
    this.worker.terminate();

    for (const pending of [
      ...this.fsCalls.values(),
      ...this.execCalls.values(),
      ...this.nestedCalls.values(),
    ]) {
      pending.reject(new Error("Terminal session closed."));
    }

    this.fsCalls.clear();
    this.execCalls.clear();
    this.nestedCalls.clear();
  }
}
