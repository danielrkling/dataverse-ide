/// <reference lib="webworker" />

import type {
  NodeWasiWorkerRunMessage,
  NodeWorkerIncoming,
  NodeWorkerOutgoing,
  NodeWorkerRunMessage,
} from "./workerProtocol.js";
import { runProgramInCore } from "./engineCore.js";
import { runWasiProgramInCore } from "./wasiRunnerCore.js";

const scope = self as unknown as DedicatedWorkerGlobalScope;

let activeRunId: number | undefined;
let activeController: AbortController | undefined;

function post(message: NodeWorkerOutgoing): void {
  scope.postMessage(message);
}

async function run(message: NodeWorkerRunMessage): Promise<void> {
  activeRunId = message.runId;
  const controller = new AbortController();
  activeController = controller;
  const runId = message.runId;

  try {
    const result = await runProgramInCore({
      mirrorRoot: message.mirrorRoot,
      fsBrokerSab: message.fsBrokerSab,
      entryPath: message.entryPath,
      cwd: message.cwd,
      argv: message.argv,
      env: message.env,
      level: message.level,
      fsCache: message.fsCache,
      baseUrl: message.baseUrl,
      proxyUrl: message.proxyUrl,
      signal: controller.signal,
      stdout: (data) => post({ type: "stdout", runId, data }),
      stderr: (data) => post({ type: "stderr", runId, data }),
      log: (line) => post({ type: "log", runId, line }),
      onIssue: (issue) => post({ type: "issue", runId, issue }),
      consoleToOutputChannel: message.consoleToOutputChannel,
      prefixConsole: message.prefixConsole,
    });

    post({
      type: "exit",
      runId,
      exitCode: result.exitCode,
      changedPaths: result.changedPaths,
      changes: result.changes,
    });
  } catch (error) {
    post({
      type: "stderr",
      runId,
      data: `[node] Worker failed: ${error instanceof Error ? error.message : String(error)}\n`,
    });
    post({ type: "exit", runId, exitCode: 1, changedPaths: [] });
  } finally {
    if (activeRunId === runId) {
      activeRunId = undefined;
      activeController = undefined;
    }
  }
}

async function runWasi(message: NodeWasiWorkerRunMessage): Promise<void> {
  activeRunId = message.runId;
  const controller = new AbortController();
  activeController = controller;
  const runId = message.runId;

  try {
    const result = await runWasiProgramInCore({
      mirrorRoot: message.mirrorRoot,
      fsBrokerSab: message.fsBrokerSab,
      modulePath: message.modulePath,
      cwd: message.cwd,
      argv: message.argv,
      env: message.env,
      level: message.level,
      signal: controller.signal,
      stdout: (data) => post({ type: "stdout", runId, data }),
      stderr: (data) => post({ type: "stderr", runId, data }),
      log: (line) => post({ type: "log", runId, line }),
    });

    post({
      type: "exit",
      runId,
      exitCode: result.exitCode,
      changedPaths: result.changedPaths,
      changes: result.changes,
    });
  } catch (error) {
    post({
      type: "stderr",
      runId,
      data: `[wasm] ${error instanceof Error ? error.message : String(error)}\n`,
    });
    post({ type: "exit", runId, exitCode: 1, changedPaths: [] });
  } finally {
    if (activeRunId === runId) {
      activeRunId = undefined;
      activeController = undefined;
    }
  }
}

scope.addEventListener("message", (event: MessageEvent<NodeWorkerIncoming>) => {
  const message = event.data;

  if (message.type === "cancel") {
    if (activeRunId === message.runId) {
      activeController?.abort();
    }

    return;
  }

  if (message.type === "run") {
    void run(message);
  }

  if (message.type === "runWasi") {
    void runWasi(message);
  }
});
