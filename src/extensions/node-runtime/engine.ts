/*
 * Node runtime engine client.
 *
 * Each run executes in a dedicated worker against the active OPFS mirror root
 * handle. The worker owns module loading, transpilation, fs shims, network
 * policy and user code; the host only supplies configuration, forwards output
 * and reports changed paths back to the workspace provider / sync engine.
 */

import { createModuleWorker } from "../../util/moduleWorker.js";
import nodeWorkerUrl from "./worker.ts?worker&url";
import type * as vscodeType from "vscode";

import { DEFAULT_NODE_FS_CACHE, type NodeFsCacheMode } from "./fsCache.js";
import { DEFAULT_NODE_FS_MODE, getNodeFsMode, type NodeFsMode } from "./fsMode.js";
import { canUseFsBroker, startFsBroker, type FsBrokerHandle } from "./fsBrokerHost.js";
import type { RuntimeIssue } from "./errorInfo.js";
import type { NodePermissionLevel } from "./permissions.js";
import { isProxyConfigured, readProxySettings } from "../proxy/settings.js";
import { permissionsForLevel } from "./permissions.js";
import { getActiveMirrorSession } from "../../workspace/mirrorRuntime.js";
import type { NodeWorkerIncoming, NodeWorkerOutgoing } from "./workerProtocol.js";

export type DirectNodeRunOptions = {
  /** Workspace-relative cwd used for relative entry paths and process.cwd(). */
  cwd?: string;
  /** Arguments after the script path (process.argv.slice(2)). */
  argv?: string[];
  /** Extra environment variables for process.env. */
  env?: Record<string, string>;
  /** Abort a run before it starts or while it is waiting for async work. */
  signal?: AbortSignal;
  level?: NodePermissionLevel;
  /** `lazy` hydrates on demand; `eager` preloads workspace files first. */
  fsCache?: NodeFsCacheMode;
  /** Filesystem backend: auto chooses broker when cross-origin isolated. */
  fsMode?: NodeFsMode;
  stdout?: (data: string) => void;
  stderr?: (data: string) => void;
  /** Runtime status lines (start/finish/retry). Defaults to the output channel. */
  log?: (line: string) => void;
  /** Classified failure, for install/permission quick actions. */
  onIssue?: (issue: RuntimeIssue) => void;
  /** Prefix console output with `[node:<method>]` (default true). */
  prefixConsole?: boolean;
};

export type DirectNodeEngine = {
  runFile: (
    path: string,
    level?: NodePermissionLevel,
    options?: { fsCache?: NodeFsCacheMode },
  ) => Promise<number>;
  runProgram: (path: string, options?: DirectNodeRunOptions) => Promise<number>;
  runWasiFile: (path: string, options?: DirectNodeRunOptions) => Promise<number>;
  dispose: () => void;
};

function isSignalAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

export function createDirectNodeEngine(
  vscode: typeof vscodeType,
  rootUri: vscodeType.Uri,
  outputChannel: vscodeType.OutputChannel,
): DirectNodeEngine {
  let nextRunId = 1;
  const activeWorkers = new Set<Worker>();

  async function notifyFilesChanged(paths: string[]): Promise<void> {
    if (paths.length === 0) {
      return;
    }

    try {
      await vscode.commands.executeCommand("dataverseGit.refreshPaths", paths);
    } catch {
      /* Git may be disabled or the workspace may not be a repository. */
    }
  }

  async function runProgram(
    entryPath: string,
    options: DirectNodeRunOptions = {},
  ): Promise<number> {
    if (options.signal?.aborted === true) {
      return 130;
    }

    const session = getActiveMirrorSession();

    if (session == null) {
      throw new Error("No active workspace is available for the Node runtime.");
    }

    const level = options.level ?? "trusted";
    const permissions = permissionsForLevel(level);
    const fsCache = options.fsCache ?? DEFAULT_NODE_FS_CACHE;
    const fsMode = options.fsMode ?? (getNodeFsMode(vscode, rootUri) || DEFAULT_NODE_FS_MODE);
    const proxySettings = readProxySettings(vscode, rootUri);
    const useProxy =
      permissions.network === "allowed" &&
      proxySettings.useForNodeRuntime &&
      isProxyConfigured(proxySettings.proxyUrl);
    const runId = nextRunId++;
    const log =
      options.log ??
      ((line: string) => {
        outputChannel.appendLine(line);
      });

    let broker: FsBrokerHandle | undefined;

    if (fsMode !== "hydrate") {
      if (!canUseFsBroker()) {
        if (fsMode === "broker") {
          log(
            "[node] SharedArrayBuffer filesystem broker is unavailable in this environment; using hydrate mode.",
          );
        }
      } else {
        try {
          broker = await startFsBroker(
            session.mirrorHandle,
            permissions.filesystem === "read-write",
            options.signal,
          );
        } catch (error) {
          if (error instanceof Error && error.name === "AbortError") {
            return 130;
          }

          log(
            `[node] Could not start filesystem broker: ${
              error instanceof Error ? error.message : String(error)
            }; using hydrate mode.`,
          );
        }
      }
    }

    if (isSignalAborted(options.signal)) {
      broker?.worker.terminate();
      return 130;
    }

    return new Promise<number>((resolve) => {
      const worker = createModuleWorker(nodeWorkerUrl, {
        name: `dataverse-node-${runId}`,
      });
      activeWorkers.add(worker);

      if (broker != null) {
        activeWorkers.add(broker.worker);
      }

      let settled = false;
      let cancelTimer: ReturnType<typeof setTimeout> | undefined;

      const cleanup = (): void => {
        if (cancelTimer != null) {
          clearTimeout(cancelTimer);
          cancelTimer = undefined;
        }

        options.signal?.removeEventListener("abort", onAbort);
        activeWorkers.delete(worker);
        worker.terminate();

        if (broker != null) {
          activeWorkers.delete(broker.worker);
          broker.worker.terminate();
        }
      };

      const finish = (exitCode: number): void => {
        if (settled) {
          return;
        }

        settled = true;
        cleanup();
        resolve(exitCode);
      };

      if (broker != null) {
        const brokerWorker = broker.worker;

        brokerWorker.addEventListener("error", (event) => {
          if (settled) {
            return;
          }

          (options.stderr ?? ((data: string) => outputChannel.append(data)))(
            `[node] Filesystem broker error: ${event.message || "unknown worker error"}\n`,
          );
          finish(1);
        });

        brokerWorker.addEventListener("messageerror", () => {
          if (settled) {
            return;
          }

          (options.stderr ?? ((data: string) => outputChannel.append(data)))(
            "[node] Filesystem broker message could not be deserialized.\n",
          );
          finish(1);
        });
      }

      const onAbort = (): void => {
        if (settled) {
          return;
        }

        try {
          const cancel: NodeWorkerIncoming = { type: "cancel", runId };
          worker.postMessage(cancel);
        } catch {
          /* Worker may already be shutting down. */
        }

        cancelTimer ??= setTimeout(() => finish(130), 750);
      };

      options.signal?.addEventListener("abort", onAbort, { once: true });

      worker.addEventListener("message", (event: MessageEvent<NodeWorkerOutgoing>) => {
        const message = event.data;

        if (message.runId !== runId) {
          return;
        }

        switch (message.type) {
          case "stdout":
            (options.stdout ?? ((data: string) => outputChannel.append(data)))(message.data);
            break;

          case "stderr":
            (options.stderr ?? ((data: string) => outputChannel.append(data)))(message.data);
            break;

          case "log":
            log(message.line);
            break;

          case "issue":
            options.onIssue?.(message.issue);
            break;

          case "exit": {
            if (message.changedPaths.length > 0) {
              if (message.changes != null && message.changes.length > 0) {
                const writes = message.changes
                  .filter((change) => change.kind !== "delete")
                  .map((change) => change.path);
                const deletes = message.changes
                  .filter((change) => change.kind === "delete")
                  .map((change) => change.path);

                if (writes.length > 0) {
                  session.engine.notifyExternalMirrorChanges(writes, "write");
                }

                if (deletes.length > 0) {
                  session.engine.notifyExternalMirrorChanges(deletes, "delete");
                }
              } else {
                session.engine.notifyExternalMirrorChanges(message.changedPaths, "write");
              }

              void notifyFilesChanged(message.changedPaths);
            }

            if (message.exitCode !== 0 && options.log == null) {
              outputChannel.show(true);
            }

            finish(message.exitCode);
            break;
          }
        }
      });

      worker.addEventListener("error", (event) => {
        const detail = event.message || "unknown worker error";

        (options.stderr ?? ((data: string) => outputChannel.append(data)))(
          `[node] Worker error: ${detail}\n`,
        );
        finish(1);
      });

      worker.addEventListener("messageerror", () => {
        (options.stderr ?? ((data: string) => outputChannel.append(data)))(
          "[node] Worker message could not be deserialized.\n",
        );
        finish(1);
      });

      try {
        const runMessage: NodeWorkerIncoming = {
          type: "run",
          runId,
          mirrorRoot: session.mirrorHandle,
          fsBrokerSab: broker?.sab,
          entryPath,
          cwd: options.cwd,
          argv: options.argv,
          env: options.env,
          level,
          fsCache,
          baseUrl: document.baseURI,
          proxyUrl: useProxy ? proxySettings.proxyUrl : undefined,
          consoleToOutputChannel: options.log == null,
          prefixConsole: options.prefixConsole,
        };

        worker.postMessage(runMessage);
      } catch (error) {
        (options.stderr ?? ((data: string) => outputChannel.append(data)))(
          `[node] Could not start worker: ${
            error instanceof Error ? error.message : String(error)
          }\n`,
        );
        finish(1);
      }
    });
  }

  async function runWasiFile(
    modulePath: string,
    options: DirectNodeRunOptions = {},
  ): Promise<number> {
    if (options.signal?.aborted === true) {
      return 130;
    }

    const session = getActiveMirrorSession();

    if (session == null) {
      throw new Error("No active workspace is available for the WASI runner.");
    }

    const level = options.level ?? "trusted";
    const permissions = permissionsForLevel(level);
    const fsMode = options.fsMode ?? (getNodeFsMode(vscode, rootUri) || DEFAULT_NODE_FS_MODE);
    const runId = nextRunId++;
    const log =
      options.log ??
      ((line: string) => {
        outputChannel.appendLine(line);
      });

    let broker: FsBrokerHandle | undefined;

    if (fsMode !== "hydrate" && canUseFsBroker()) {
      try {
        broker = await startFsBroker(
          session.mirrorHandle,
          permissions.filesystem === "read-write",
          options.signal,
        );
      } catch (error) {
        if (error instanceof Error && error.name === "AbortError") {
          return 130;
        }

        log(
          `[wasm] Could not start filesystem broker: ${
            error instanceof Error ? error.message : String(error)
          }; using hydrate mode.`,
        );
      }
    }

    if (isSignalAborted(options.signal)) {
      broker?.worker.terminate();
      return 130;
    }

    return new Promise<number>((resolve) => {
      const worker = createModuleWorker(nodeWorkerUrl, {
        name: `dataverse-wasi-${runId}`,
      });
      activeWorkers.add(worker);

      if (broker != null) {
        activeWorkers.add(broker.worker);
      }

      let settled = false;
      let cancelTimer: ReturnType<typeof setTimeout> | undefined;

      const cleanup = (): void => {
        if (cancelTimer != null) {
          clearTimeout(cancelTimer);
          cancelTimer = undefined;
        }

        options.signal?.removeEventListener("abort", onAbort);
        activeWorkers.delete(worker);
        worker.terminate();

        if (broker != null) {
          activeWorkers.delete(broker.worker);
          broker.worker.terminate();
        }
      };

      const finish = (exitCode: number): void => {
        if (settled) {
          return;
        }

        settled = true;
        cleanup();
        resolve(exitCode);
      };

      const onAbort = (): void => {
        if (settled) {
          return;
        }

        try {
          const cancel: NodeWorkerIncoming = { type: "cancel", runId };
          worker.postMessage(cancel);
        } catch {
          /* Worker may already be shutting down. */
        }

        cancelTimer ??= setTimeout(() => finish(130), 750);
      };

      options.signal?.addEventListener("abort", onAbort, { once: true });

      worker.addEventListener("message", (event: MessageEvent<NodeWorkerOutgoing>) => {
        const message = event.data;

        if (message.runId !== runId) {
          return;
        }

        switch (message.type) {
          case "stdout":
            (options.stdout ?? ((data: string) => outputChannel.append(data)))(message.data);
            break;

          case "stderr":
            (options.stderr ?? ((data: string) => outputChannel.append(data)))(message.data);
            break;

          case "log":
            log(message.line);
            break;

          case "exit": {
            if (message.changedPaths.length > 0) {
              if (message.changes != null && message.changes.length > 0) {
                const writes = message.changes
                  .filter((change) => change.kind !== "delete")
                  .map((change) => change.path);
                const deletes = message.changes
                  .filter((change) => change.kind === "delete")
                  .map((change) => change.path);

                if (writes.length > 0) {
                  session.engine.notifyExternalMirrorChanges(writes, "write");
                }

                if (deletes.length > 0) {
                  session.engine.notifyExternalMirrorChanges(deletes, "delete");
                }
              } else {
                session.engine.notifyExternalMirrorChanges(message.changedPaths, "write");
              }

              void notifyFilesChanged(message.changedPaths);
            }

            finish(message.exitCode);
            break;
          }
        }
      });

      worker.addEventListener("error", (event) => {
        const detail = event.message || "unknown worker error";

        (options.stderr ?? ((data: string) => outputChannel.append(data)))(
          `[wasm] Worker error: ${detail}\n`,
        );
        finish(1);
      });

      worker.addEventListener("messageerror", () => {
        (options.stderr ?? ((data: string) => outputChannel.append(data)))(
          "[wasm] Worker message could not be deserialized.\n",
        );
        finish(1);
      });

      try {
        worker.postMessage({
          type: "runWasi",
          runId,
          mirrorRoot: session.mirrorHandle,
          fsBrokerSab: broker?.sab,
          modulePath,
          cwd: options.cwd,
          argv: options.argv,
          env: options.env,
          level,
        } satisfies NodeWorkerIncoming);
      } catch (error) {
        (options.stderr ?? ((data: string) => outputChannel.append(data)))(
          `[wasm] Could not start worker: ${
            error instanceof Error ? error.message : String(error)
          }\n`,
        );
        finish(1);
      }
    });
  }

  return {
    runFile(
      entryPath: string,
      level: NodePermissionLevel = "trusted",
      options?: { fsCache?: NodeFsCacheMode },
    ): Promise<number> {
      return runProgram(entryPath, {
        level,
        fsCache: options?.fsCache,
      });
    },

    runProgram,

    runWasiFile,

    dispose() {
      for (const worker of [...activeWorkers]) {
        activeWorkers.delete(worker);
        worker.terminate();
      }
    },
  };
}
