/// <reference lib="webworker" />

import "../../util/browserPolyfills.js";
import * as serviceCore from "./serviceCore.js";
import { createOpfsWorkspaceFs } from "../node-runtime/opfsWorkspace.js";
import { createTrackedWorkspaceHandle } from "./workerHandle.js";
import { createProxyHttp } from "../proxy/http.js";

type Incoming =
  | {
      type: "init";
      mirrorRoot: FileSystemDirectoryHandle;
      metadataDirectoryName: string;
      proxyUrl?: string;
    }
  | { type: "config"; metadataDirectoryName: string; proxyUrl?: string }
  | { type: "rpc"; id: number; method: string; args: unknown[] }
  | {
      type: "hostCallResult";
      id: number;
      callId: number;
      ok: boolean;
      result?: unknown;
      error?: { message: string };
    };

type Outgoing =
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

const scope = self as unknown as DedicatedWorkerGlobalScope;

let workspaceHandle: FileSystemDirectoryHandle | undefined;
let changes = new Map<string, "write" | "delete">();
let nextCallId = 1;
const pendingHostCalls = new Map<
  number,
  { resolve: (value: unknown) => void; reject: (error: Error) => void }
>();

function post(message: Outgoing): void {
  scope.postMessage(message);
}

function serializeError(error: unknown): { name?: string; message: string } {
  return error instanceof Error
    ? { name: error.name, message: error.message }
    : { message: String(error) };
}

function configure(message: { metadataDirectoryName: string; proxyUrl?: string }): void {
  serviceCore.configureGitMetadataDirectoryName(message.metadataDirectoryName);
  serviceCore.configureGitHttpClient(
    message.proxyUrl != null && message.proxyUrl.trim().length > 0
      ? createProxyHttp(message.proxyUrl)
      : undefined,
  );
}

function hostCall(
  rpcId: number,
  callback: "credentials" | "getAuthor",
  args: unknown[],
): Promise<unknown> {
  const callId = nextCallId++;

  return new Promise((resolve, reject) => {
    pendingHostCalls.set(callId, { resolve, reject });
    post({ type: "hostCall", id: rpcId, callId, callback, args });
  });
}

scope.addEventListener("message", (event: MessageEvent<Incoming>) => {
  const message = event.data;

  if (message.type === "init") {
    const fs = createOpfsWorkspaceFs(message.mirrorRoot, { writable: true });
    changes = new Map();
    workspaceHandle = createTrackedWorkspaceHandle(fs, changes);
    configure(message);
    return;
  }

  if (message.type === "config") {
    configure(message);
    return;
  }

  if (message.type === "hostCallResult") {
    const pending = pendingHostCalls.get(message.callId);

    if (pending == null) {
      return;
    }

    pendingHostCalls.delete(message.callId);

    if (message.ok) {
      pending.resolve(message.result);
    } else {
      pending.reject(new Error(message.error?.message ?? "Host callback failed."));
    }

    return;
  }

  if (message.type !== "rpc") {
    return;
  }

  void (async () => {
    const handle = workspaceHandle;

    if (handle == null) {
      post({
        type: "response",
        id: message.id,
        ok: false,
        error: { message: "Git worker is not initialized." },
        changes: [],
      });
      return;
    }

    try {
      const fn = (serviceCore as unknown as Record<string, unknown>)[message.method];

      if (typeof fn !== "function") {
        throw new Error(`Unknown git service method: ${message.method}`);
      }

      const args = [...message.args];
      const remote = new Set(["cloneRepository", "fetchRemote", "pullRemote", "pushRemote"]);

      if (remote.has(message.method) && args[1] != null && typeof args[1] === "object") {
        const options = { ...(args[1] as Record<string, unknown>) };
        const hasCredentials = options.hasCredentialsProvider === true;
        const hasAuthor = options.hasGetAuthor === true;
        delete options.hasCredentialsProvider;
        delete options.hasGetAuthor;
        delete options.credentialsProvider;
        delete options.getAuthor;

        if (hasCredentials) {
          options.credentialsProvider = async (url: string) =>
            (await hostCall(message.id, "credentials", [url])) as never;
        }

        if (hasAuthor) {
          options.getAuthor = async () => (await hostCall(message.id, "getAuthor", [])) as never;
        }

        args[1] = options;
      }

      const result = await (fn as (...parameters: unknown[]) => Promise<unknown>).apply(
        serviceCore,
        [handle, ...args],
      );

      const responseChanges = [...changes.entries()].map(([path, kind]) => ({ path, kind }));
      changes.clear();

      post({
        type: "response",
        id: message.id,
        ok: true,
        result,
        changes: responseChanges,
      });
    } catch (error) {
      const responseChanges = [...changes.entries()].map(([path, kind]) => ({ path, kind }));
      changes.clear();

      post({
        type: "response",
        id: message.id,
        ok: false,
        error: serializeError(error),
        changes: responseChanges,
      });
    }
  })();
});
