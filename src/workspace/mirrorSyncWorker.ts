import type { MirrorMount, MirroredWorkspaceRecord, PathMapping } from "./mirrorModel.js";
import { MirrorSyncEngine } from "./mirrorSync.js";
import { putMirroredWorkspace } from "./recentWorkspaces.js";
import type {
  MirrorSyncWorkerIncoming as MirrorSyncIncomingMessage,
  MirrorSyncWorkerOutgoing as MirrorSyncOutgoingMessage,
} from "./mirrorSyncProtocol.js";

const scope = self as unknown as DedicatedWorkerGlobalScope;

let engine: MirrorSyncEngine | undefined;
let initPromise: Promise<void> | undefined;

function post(message: MirrorSyncOutgoingMessage): void {
  scope.postMessage(message);
}

function serializeError(error: unknown): { name?: string; message: string } {
  if (error instanceof Error) {
    return { name: error.name, message: error.message };
  }

  return { message: String(error) };
}

function postStatus(): void {
  if (engine != null) {
    post({ type: "status", status: engine.getStatus() });
  }
}

async function initialize(
  message: Extract<MirrorSyncIncomingMessage, { type: "init" }>,
): Promise<void> {
  engine = new MirrorSyncEngine({
    record: message.record,
    mirrorRoot: message.mirrorRoot,
    saveRecord: async (record) => {
      await putMirroredWorkspace(record);
      post({ type: "record", record });
    },
    backgroundWriteBack: message.backgroundWriteBack,
    pathMappings: message.pathMappings,
  });

  engine.setMirrorChangeNotifier((paths, kind) => {
    post({ type: "mirrorChanged", paths, kind });
  });
  engine.onDidChangeStatus(() => postStatus());

  await engine.init();
  post({ type: "ready" });
  postStatus();
}

async function runRpc(message: Extract<MirrorSyncIncomingMessage, { type: "rpc" }>): Promise<void> {
  if (engine == null) {
    await initPromise;
  }

  if (engine == null) {
    post({
      type: "response",
      id: message.id,
      ok: false,
      error: { message: "Sync engine is not initialized." },
    });
    return;
  }

  try {
    let result: unknown;

    switch (message.method) {
      case "pull": {
        const options = (message.args[0] ?? {}) as {
          requestPermissions?: boolean;
          mountIds?: string[];
          onProgress?: (message: string) => void;
        };

        result = await engine.pull({
          ...options,
          onProgress: (text) => {
            post({ type: "progress", id: message.id, message: text });
            options.onProgress?.(text);
          },
        });
        break;
      }

      case "push": {
        const options = (message.args[0] ?? {}) as {
          requestPermissions?: boolean;
          paths?: readonly string[];
          mountIds?: string[];
          background?: boolean;
          onProgress?: (message: string) => void;
        };

        result = await engine.push({
          ...options,
          onProgress: (text) => {
            post({ type: "progress", id: message.id, message: text });
            options.onProgress?.(text);
          },
        });
        break;
      }

      case "addMount":
        result = await engine.addMount(message.args[0] as MirrorMount);
        break;
      case "removeMount":
        result = await engine.removeMount(
          message.args[0] as string,
          message.args[1] as { deleteMirrorFiles?: boolean } | undefined,
        );
        break;
      case "replaceMount":
        result = await engine.replaceMount(
          message.args[0] as string,
          message.args[1] as FileSystemDirectoryHandle,
        );
        break;
      case "resolveConflict":
        await engine.resolveConflict(
          message.args[0] as string,
          message.args[1] as "local" | "mirror",
        );
        break;
      case "renameWorkspace":
        await engine.renameWorkspace(message.args[0] as string);
        break;
      case "saveStateNow":
        await engine.saveStateNow();
        break;
      case "flush":
        await engine.flush();
        break;
      default:
        throw new Error(`Unknown sync RPC method: ${message.method}`);
    }

    post({ type: "response", id: message.id, ok: true, result });
  } catch (error) {
    post({
      type: "response",
      id: message.id,
      ok: false,
      error: serializeError(error),
    });
  }
}

scope.addEventListener("message", (event: MessageEvent<MirrorSyncIncomingMessage>) => {
  const message = event.data;

  if (message.type === "init") {
    initPromise = initialize(message);
    void initPromise.catch((error) => {
      post({
        type: "response",
        id: -1,
        ok: false,
        error: serializeError(error),
      });
    });
    return;
  }

  void (async () => {
    if (initPromise != null) {
      await initPromise;
    }

    if (engine == null) {
      return;
    }

    if (message.type === "mutation") {
      engine.recordMirrorMutations(message.paths, message.kind);
      return;
    }

    if (message.type === "external") {
      engine.notifyExternalMirrorChanges(message.paths, message.kind);
      return;
    }

    if (message.type === "background") {
      engine.setBackgroundWriteBack(message.enabled);
      return;
    }

    if (message.type === "excludes") {
      await engine.setExcludedDirs(message.dirs).catch(() => {});
      postStatus();
      return;
    }

    if (message.type === "mappings") {
      engine.setPathMappings(message.mappings);
      return;
    }

    if (message.type === "rpc") {
      await runRpc(message);
    }
  })();
});
