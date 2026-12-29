/// <reference lib="webworker" />

import type { CommandContext, CustomCommand, ExecResult } from "just-bash";

import { createOpfsWorkspaceFs } from "../node-runtime/opfsWorkspace.js";
import { createShellFs, type ShellFs } from "./shellFs.js";
import { createShellSession, type ShellSession } from "./shell.js";
import {
  serializeError,
  type TerminalWorkerIncoming,
  type TerminalWorkerOutgoing,
} from "./workerProtocol.js";

const scope = self as unknown as DedicatedWorkerGlobalScope;
const EXCLUDED_SCAN_DIRS = new Set(["node_modules", ".git", "_git", ".ide-build", "dist"]);

let initPromise:
  | Promise<{
      fs: ShellFs;
      session: ShellSession;
      createBash: (
        cwd: string,
        env: Record<string, string>,
      ) => { exec: ShellSession["exec"]; dispose: () => void };
    }>
  | undefined;

let currentSession: ShellSession | undefined;
let activeCommand: { requestId: number; controller: AbortController } | undefined;

function post(message: TerminalWorkerOutgoing): void {
  scope.postMessage(message);
}

async function scanWorkspacePaths(root: FileSystemDirectoryHandle): Promise<string[]> {
  const paths: string[] = [];
  const limit = 20_000;

  async function visit(directory: FileSystemDirectoryHandle, prefix: string): Promise<void> {
    if (paths.length >= limit) {
      return;
    }

    for await (const child of directory.values()) {
      if (paths.length >= limit) {
        return;
      }

      const relative = prefix.length === 0 ? child.name : `${prefix}/${child.name}`;

      if (child.kind === "directory") {
        if (EXCLUDED_SCAN_DIRS.has(child.name)) {
          continue;
        }

        await visit(child as FileSystemDirectoryHandle, relative);
        continue;
      }

      paths.push(relative);
    }
  }

  await visit(root, "");
  return paths;
}

async function scanRootNames(root: FileSystemDirectoryHandle): Promise<string[]> {
  const names: string[] = [];

  for await (const child of root.values()) {
    names.push(child.name);
  }

  return names;
}

function createProxyCommands(
  commandNames: string[],
  defineCommand: (
    name: string,
    execute: (args: string[], ctx: CommandContext) => Promise<ExecResult>,
  ) => CustomCommand,
): CustomCommand[] {
  const pending = new Map<
    number,
    { resolve: (result: ExecResult) => void; reject: (error: Error) => void }
  >();
  let nextRequestId = 1;
  commandRequests = pending;

  return commandNames.map((name) =>
    defineCommand(name, async (args, ctx) => {
      const requestId = nextRequestId++;

      return new Promise<ExecResult>((resolve, reject) => {
        pending.set(requestId, { resolve, reject });
        post({
          type: "runCommand",
          requestId,
          name,
          args,
          cwd: ctx.cwd,
          env: ctx.exportedEnv ?? {},
        });
      });
    }),
  );
}

let commandRequests:
  | Map<number, { resolve: (result: ExecResult) => void; reject: (error: Error) => void }>
  | undefined;

async function initialize(message: Extract<TerminalWorkerIncoming, { type: "init" }>) {
  const { defineCommand } = await import("just-bash");
  const workspace = createOpfsWorkspaceFs(message.mirrorRoot, {
    writable: message.writable,
  });
  const fs = await createShellFs({
    vscode: undefined as never,
    rootUri: undefined as never,
    writable: message.writable,
    workspace,
    listWorkspacePaths: () => scanWorkspacePaths(message.mirrorRoot),
    watch: false,
    rootListing: () => scanRootNames(message.mirrorRoot),
  });
  const commands = createProxyCommands(message.commandNames, defineCommand);
  const session = createShellSession({ fs, commands });
  currentSession = session;

  return {
    fs,
    session,
    createBash(cwd: string, env: Record<string, string>) {
      const nested = createShellSession({ fs, cwd, env, commands });

      return {
        exec: nested.exec,
        dispose: () => nested.dispose(),
      };
    },
  };
}

function handleFsCall(fs: ShellFs, method: string, args: unknown[]): Promise<unknown> {
  const target = (fs as unknown as Record<string, unknown>)[method];

  if (typeof target !== "function") {
    throw new Error(`Unknown shell fs method: ${method}`);
  }

  return Promise.resolve((target as (...parameters: unknown[]) => unknown).apply(fs, args));
}

scope.addEventListener("message", (event: MessageEvent<TerminalWorkerIncoming>) => {
  const message = event.data;

  if (message.type === "init") {
    initPromise = initialize(message);
    void initPromise.then(
      () => post({ type: "ready" }),
      (error) => post({ type: "execError", requestId: -1, error: serializeError(error) }),
    );
    return;
  }

  if (message.type === "commandResult") {
    const pending = commandRequests?.get(message.requestId);

    if (pending == null) {
      return;
    }

    commandRequests?.delete(message.requestId);

    if (message.error != null) {
      pending.reject(new Error(message.error.message));
    } else {
      pending.resolve(message.result as ExecResult);
    }

    return;
  }

  void (async () => {
    const initialized = await initPromise;

    if (initialized == null) {
      return;
    }

    if (message.type === "cancel") {
      if (activeCommand?.requestId === message.requestId) {
        activeCommand.controller.abort();
      }

      return;
    }

    if (message.type === "setDimensions") {
      initialized.session.setDimensions(message.columns, message.rows);
      return;
    }

    if (message.type === "pathChanges") {
      initialized.fs.applyPathChanges?.({
        added: message.added,
        deleted: message.deleted,
      });
      return;
    }

    if (message.type === "fsCall") {
      try {
        const result = await handleFsCall(initialized.fs, message.method, message.args);
        post({ type: "fsResult", requestId: message.requestId, result });
      } catch (error) {
        post({
          type: "fsResult",
          requestId: message.requestId,
          error: serializeError(error),
        });
      }

      return;
    }

    if (message.type === "nestedExec") {
      try {
        const nested = initialized.createBash(
          message.options?.cwd ?? "/",
          message.options?.env ?? {},
        );

        try {
          const result = await nested.exec(message.command);
          post({
            type: "nestedExecResult",
            requestId: message.requestId,
            result: {
              stdout: result.stdout,
              stderr: result.stderr,
              exitCode: result.exitCode,
            },
          });
        } finally {
          nested.dispose();
        }
      } catch (error) {
        post({
          type: "nestedExecResult",
          requestId: message.requestId,
          error: serializeError(error),
        });
      }

      return;
    }

    if (message.type === "exec") {
      const controller = new AbortController();
      activeCommand = { requestId: message.requestId, controller };

      try {
        const result = await initialized.session.exec(message.command, controller.signal);

        post({
          type: "execResult",
          requestId: message.requestId,
          result: {
            stdout: result.stdout,
            stderr: result.stderr,
            exitCode: result.exitCode,
            cwd: initialized.session.cwd,
            env: { ...initialized.session.env },
          },
        });
      } catch (error) {
        post({
          type: "execError",
          requestId: message.requestId,
          error: serializeError(error),
        });
      } finally {
        if (activeCommand?.requestId === message.requestId) {
          activeCommand = undefined;
        }
      }
    }
  })();
});
