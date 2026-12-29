import type { MirroredWorkspaceRecord, PathMapping } from "./mirrorModel.js";
import type { MirrorSyncState, MirrorSyncStatus, MirrorSyncSummary } from "./mirrorSync.js";
import type { MirrorMount } from "./mirrorModel.js";

export type MirrorSyncInitMessage = {
  type: "init";
  record: MirroredWorkspaceRecord;
  mirrorRoot: FileSystemDirectoryHandle;
  backgroundWriteBack: boolean;
  pathMappings: readonly PathMapping[];
};

export type MirrorSyncRpcMessage = {
  type: "rpc";
  id: number;
  method: string;
  args: unknown[];
};

export type MirrorSyncWorkerIncoming =
  | MirrorSyncInitMessage
  | MirrorSyncRpcMessage
  | { type: "mutation"; paths: readonly string[]; kind: "write" | "delete" | "mkdir" | "rename" }
  | { type: "external"; paths: readonly string[]; kind: "write" | "delete" }
  | { type: "background"; enabled: boolean }
  | { type: "excludes"; dirs: readonly string[] }
  | { type: "mappings"; mappings: readonly PathMapping[] };

export type SerializedSyncError = {
  name?: string;
  message: string;
};

export type MirrorSyncWorkerOutgoing =
  | { type: "ready" }
  | { type: "status"; status: MirrorSyncStatus }
  | { type: "record"; record: MirroredWorkspaceRecord }
  | { type: "mirrorChanged"; paths: string[]; kind: "add" | "change" | "delete" }
  | { type: "progress"; id: number; message: string }
  | {
      type: "response";
      id: number;
      ok: true;
      result?: unknown;
    }
  | {
      type: "response";
      id: number;
      ok: false;
      error: SerializedSyncError;
    };

export type MirrorSyncRpcMethod =
  | "pull"
  | "push"
  | "addMount"
  | "removeMount"
  | "replaceMount"
  | "resolveConflict"
  | "renameWorkspace"
  | "saveStateNow"
  | "flush";

export type MirrorSyncStatePayload = MirrorSyncState;
export type MirrorSyncSummaryPayload = MirrorSyncSummary;
export type MirrorMountPayload = MirrorMount;
