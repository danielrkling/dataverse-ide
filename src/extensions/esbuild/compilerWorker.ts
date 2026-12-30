/// <reference lib="webworker" />

import {
  EsbuildBuildSession,
  runTransform,
  withVirtualFiles,
  type BuildResponse,
  type WorkspaceReader,
  type WorkspaceEntryKind,
  type WorkspaceReaderStats,
} from "./compiler.js";
import type { BuildRequestInput, TransformRequestInput } from "./buildRunner.js";
import { lookupHandleEntry } from "../../workspace/handleFs.js";
import { normalizePath } from "../shared/packageResolver.js";

type CompilerWorkerIncoming =
  | {
      type: "init";
      mirrorRoot: FileSystemDirectoryHandle;
      fsBrokerSab?: SharedArrayBuffer;
    }
  | {
      type: "build";
      id: number;
      input: BuildRequestInput;
    }
  | {
      type: "transform";
      id: number;
      input: TransformRequestInput;
    }
  | {
      type: "loadConfig";
      id: number;
      path: string;
      virtualFiles?: Record<string, string>;
      force?: boolean;
    };

type CompilerWorkerOutgoing =
  | {
      type: "response";
      id: number;
      ok: true;
      response: BuildResponse;
      stats?: WorkspaceReaderStats;
    }
  | {
      type: "response";
      id: number;
      ok: false;
      error: string;
    }
  | {
      type: "configResponse";
      id: number;
      ok: true;
      token: string;
      config: Record<string, unknown>;
      pluginNames: string[];
    }
  | {
      type: "configResponse";
      id: number;
      ok: false;
      error: string;
    };

const scope = self as unknown as DedicatedWorkerGlobalScope;

let mirrorRoot: FileSystemDirectoryHandle | undefined;
let fsBrokerSab: SharedArrayBuffer | undefined;
const buildSession = new EsbuildBuildSession();

function post(message: CompilerWorkerOutgoing): void {
  scope.postMessage(message);
}

function createHandleWorkspaceReader(root: FileSystemDirectoryHandle): WorkspaceReader {
  const fileCache = new Map<string, Promise<Uint8Array | undefined>>();
  const textCache = new Map<string, Promise<string | undefined>>();
  const directoryCache = new Map<string, Promise<Map<string, WorkspaceEntryKind> | undefined>>();
  const stats: WorkspaceReaderStats = {
    fileReads: 0,
    fileReadCacheHits: 0,
    directoryReads: 0,
    directoryReadCacheHits: 0,
  };

  async function readBytes(path: string): Promise<Uint8Array | undefined> {
    const normalized = normalizePath(path);

    if (normalized.length === 0) {
      return undefined;
    }

    const existing = fileCache.get(normalized);

    if (existing != null) {
      stats.fileReadCacheHits++;
      return existing;
    }

    stats.fileReads++;
    const pending = (async () => {
      try {
        const entry = await lookupHandleEntry(root, normalized);

        if (entry?.kind !== "file") {
          return undefined;
        }

        const file = await entry.handle.getFile();

        return new Uint8Array(await file.arrayBuffer());
      } catch {
        return undefined;
      }
    })();

    fileCache.set(normalized, pending);
    return pending;
  }

  return {
    stats,
    rootHandle: root,

    readBytes,

    readText(path: string): Promise<string | undefined> {
      const normalized = normalizePath(path);

      if (normalized.length === 0) {
        return Promise.resolve(undefined);
      }

      const existing = textCache.get(normalized);

      if (existing != null) {
        return existing;
      }

      const pending = readBytes(normalized).then((bytes) =>
        bytes == null ? undefined : new TextDecoder().decode(bytes),
      );

      textCache.set(normalized, pending);
      return pending;
    },

    async readDir(path: string): Promise<Map<string, WorkspaceEntryKind> | undefined> {
      const normalized = normalizePath(path);
      const existing = directoryCache.get(normalized);

      if (existing != null) {
        stats.directoryReadCacheHits++;
        return existing;
      }

      stats.directoryReads++;
      const pending = (async () => {
        try {
          const entry =
            normalized.length === 0
              ? ({ kind: "directory", handle: root } as const)
              : await lookupHandleEntry(root, normalized);

          if (entry?.kind !== "directory") {
            return undefined;
          }

          const listing = new Map<string, WorkspaceEntryKind>();

          for await (const child of entry.handle.values()) {
            listing.set(child.name, child.kind === "directory" ? "directory" : "file");
          }

          return listing;
        } catch {
          return undefined;
        }
      })();

      directoryCache.set(normalized, pending);
      return pending;
    },
  };
}

scope.addEventListener("message", (event: MessageEvent<CompilerWorkerIncoming>) => {
  const message = event.data;

  if (message.type === "init") {
    mirrorRoot = message.mirrorRoot;
    fsBrokerSab = message.fsBrokerSab;
    return;
  }

  void (async () => {
    if (mirrorRoot == null) {
      if (message.type === "loadConfig") {
        post({
          type: "configResponse",
          id: message.id,
          ok: false,
          error: "Compiler worker not initialized.",
        });
      } else {
        post({
          type: "response",
          id: message.id,
          ok: false,
          error: "Compiler worker not initialized.",
        });
      }
      return;
    }

    try {
      if (message.type === "loadConfig") {
        const workspace = withVirtualFiles(
          createHandleWorkspaceReader(mirrorRoot),
          message.virtualFiles,
        );
        const pluginsModule = await import("./workspacePlugins.js");

        pluginsModule.setWorkspacePluginBrokerSab(fsBrokerSab);

        const result = await pluginsModule.loadWorkspaceScriptConfig(message.path, workspace, {
          force: message.force === true,
        });

        post({
          type: "configResponse",
          id: message.id,
          ok: true,
          token: result.token,
          config: result.config,
          pluginNames: result.pluginNames,
        });
        return;
      }

      if (message.type === "build") {
        if (message.input.plugins != null || message.input.scriptConfigToken != null) {
          const pluginsModule = await import("./workspacePlugins.js");

          pluginsModule.setWorkspacePluginBrokerSab(fsBrokerSab);
        }

        const workspace = createHandleWorkspaceReader(mirrorRoot);
        const response = await buildSession.build({
          id: message.id,
          type: "build",
          ...message.input,
          workspace,
        });

        post({
          type: "response",
          id: message.id,
          ok: true,
          response,
          stats: workspace.stats,
        });
        return;
      }

      if (message.type === "transform") {
        const response = await runTransform({
          id: message.id,
          type: "transform",
          ...message.input,
        });

        post({ type: "response", id: message.id, ok: true, response });
      }
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);

      if (message.type === "loadConfig") {
        post({
          type: "configResponse",
          id: message.id,
          ok: false,
          error: errorMessage,
        });
      } else {
        post({
          type: "response",
          id: message.id,
          ok: false,
          error: errorMessage,
        });
      }
    }
  })();
});
