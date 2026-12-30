import type { RuntimeIssue } from "./errorInfo.js";
import type { NodeFsCacheMode } from "./fsCache.js";
import type { NodePermissionLevel } from "./permissions.js";

export type NodeWorkerRunMessage = {
  type: "run";
  runId: number;
  mirrorRoot: FileSystemDirectoryHandle;
  /** Present when the host started the SharedArrayBuffer filesystem broker. */
  fsBrokerSab?: SharedArrayBuffer;
  entryPath: string;
  cwd?: string;
  argv?: string[];
  env?: Record<string, string>;
  level: NodePermissionLevel;
  fsCache: NodeFsCacheMode;
  /** IDE document URL used to resolve relative fetch() paths in the worker. */
  baseUrl?: string;
  proxyUrl?: string;
  consoleToOutputChannel: boolean;
  prefixConsole?: boolean;
};

export type NodeWasiWorkerRunMessage = {
  type: "runWasi";
  runId: number;
  mirrorRoot: FileSystemDirectoryHandle;
  fsBrokerSab?: SharedArrayBuffer;
  modulePath: string;
  cwd?: string;
  argv?: string[];
  env?: Record<string, string>;
  level: NodePermissionLevel;
};

export type NodeWorkerCancelMessage = {
  type: "cancel";
  runId: number;
};

export type NodeWorkerIncoming =
  NodeWorkerRunMessage | NodeWasiWorkerRunMessage | NodeWorkerCancelMessage;

export type NodeWorkerOutgoing =
  | { type: "stdout"; runId: number; data: string }
  | { type: "stderr"; runId: number; data: string }
  | { type: "log"; runId: number; line: string }
  | { type: "issue"; runId: number; issue: RuntimeIssue }
  | {
      type: "exit";
      runId: number;
      exitCode: number;
      changedPaths: string[];
      changes?: Array<{ path: string; kind: "write" | "delete" }>;
    };
