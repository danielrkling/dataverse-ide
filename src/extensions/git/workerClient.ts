import { createModuleWorker } from "../../util/moduleWorker.js";
import type { GitCredentials, GitCredentialsProvider } from "./serviceCore.js";
import { getActiveMirrorSession } from "../../workspace/mirrorRuntime.js";

type Callbacks = {
  credentialsProvider?: GitCredentialsProvider;
  getAuthor?: () => Promise<{ name: string; email: string } | undefined>;
};

type Incoming =
  | {
      type: "response";
      id: number;
      ok: true;
      result?: unknown;
      changes: Array<{ path: string; kind: "write" | "delete" }>;
    }
  | {
      type: "response";
      id: number;
      ok: false;
      error: { name?: string; message: string };
      changes: Array<{ path: string; kind: "write" | "delete" }>;
    }
  | {
      type: "hostCall";
      id: number;
      callId: number;
      callback: "credentials" | "getAuthor";
      args: unknown[];
    };

let worker: Worker | undefined;
let readyPromise: Promise<void> | undefined;
let nextRpcId = 1;
let config: { metadataDirectoryName: string; proxyUrl?: string } = { metadataDirectoryName: ".git" };
const pending = new Map<
  number,
  {
    resolve: (value: unknown) => void;
    reject: (error: Error) => void;
    callbacks: Callbacks;
  }
>();

function postInit(target: Worker): void {
  const session = getActiveMirrorSession();

  if (session == null) {
    throw new Error("No active workspace is available for Git.");
  }

  target.postMessage({
    type: "init",
    mirrorRoot: session.mirrorHandle,
    metadataDirectoryName: config.metadataDirectoryName,
    proxyUrl: config.proxyUrl,
  });
}

async function ensureWorker(): Promise<void> {
  if (readyPromise != null) {
    return readyPromise;
  }

  const session = getActiveMirrorSession();

  if (session == null) {
    throw new Error("No active workspace is available for Git.");
  }

  const { default: workerUrl } = await import("./worker.ts?worker&url");
  const gitWorker = createModuleWorker(workerUrl, { name: "dataverse-git-worker" });
  worker = gitWorker;
  readyPromise = Promise.resolve();

  gitWorker.addEventListener("message", (event: MessageEvent<Incoming>) => {
    const message = event.data;

    if (message.type === "hostCall") {
      const entry = pending.get(message.id);
      const callback = message.callback;

      void (async () => {
        try {
          let result: unknown;

          if (callback === "credentials") {
            const provider = entry?.callbacks.credentialsProvider;

            if (provider == null) {
              throw new Error("Git remote credentials are not configured for this workspace.");
            }

            result = await provider(String(message.args[0] ?? ""));
          } else {
            result = await entry?.callbacks.getAuthor?.();
          }

          gitWorker.postMessage({
            type: "hostCallResult",
            id: message.id,
            callId: message.callId,
            ok: true,
            result,
          });
        } catch (error) {
          gitWorker.postMessage({
            type: "hostCallResult",
            id: message.id,
            callId: message.callId,
            ok: false,
            error: { message: error instanceof Error ? error.message : String(error) },
          });
        }
      })();
      return;
    }

    if (message.type !== "response") {
      return;
    }

    const entry = pending.get(message.id);
    pending.delete(message.id);

    if (message.changes.length > 0) {
      const sessionNow = getActiveMirrorSession();

      if (sessionNow != null) {
        const deletes = message.changes
          .filter((change) => change.kind === "delete")
          .map((change) => change.path);
        const writes = message.changes
          .filter((change) => change.kind !== "delete")
          .map((change) => change.path);

        if (writes.length > 0) {
          sessionNow.engine.notifyExternalMirrorChanges(writes, "write");
        }

        if (deletes.length > 0) {
          sessionNow.engine.notifyExternalMirrorChanges(deletes, "delete");
        }
      }
    }

    if (entry == null) {
      return;
    }

    if (message.ok) {
      entry.resolve(message.result);
    } else {
      const error = new Error(message.error.message);
      error.name = message.error.name ?? "Error";
      entry.reject(error);
    }
  });

  gitWorker.addEventListener("error", (event) => {
    const error = new Error(event.message || "Git worker failed.");

    for (const entry of pending.values()) {
      entry.reject(error);
    }

    pending.clear();
  });

  postInit(gitWorker);

  return readyPromise;
}

export function configureGitWorker(next: {
  metadataDirectoryName: string;
  proxyUrl?: string;
}): void {
  config = { ...next };

  if (worker != null) {
    worker.postMessage({
      type: "config",
      metadataDirectoryName: config.metadataDirectoryName,
      proxyUrl: config.proxyUrl,
    });
  }
}

export async function callGitService(
  method: string,
  args: unknown[],
  callbacks: Callbacks = {},
): Promise<unknown> {
  await ensureWorker();
  const gitWorker = worker;

  if (gitWorker == null) {
    throw new Error("Git worker is not available.");
  }

  const id = nextRpcId++;

  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject, callbacks });
    gitWorker.postMessage({ type: "rpc", id, method, args });
  });
}

export type { GitCredentials };
