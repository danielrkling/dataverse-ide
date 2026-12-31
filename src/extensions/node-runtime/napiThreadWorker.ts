/// <reference lib="webworker" />

/*
 * Nested browser Worker runtime used by workspaceWorkers.ts.
 *
 * Package worker scripts (for example @tailwindcss/oxide-wasm32-wasi's
 * wasi-worker.mjs) expect Node's worker_threads + module loader. This entry
 * boots the workspace loader from a cloned OPFS directory handle and bridges
 * worker_threads.parentPort to the browser Worker message port.
 */

import { createProcess, worker_threads as workerThreadsShim } from "almostnode";

import { lookupHandleEntry } from "../../workspace/handleFs.js";
import { EAGER_FS_MAX_BYTES, EAGER_FS_MAX_FILES } from "./fsCache.js";
import { normalizePath, type WorkspaceFs } from "./workspace.js";
import { createRuntimeFs } from "./fsShim.js";
import { FsBrokerClient, createBrokerWorkspaceFs } from "./fsBrokerClient.js";
import { createModuleLoader } from "./loader.js";
import { decorateRuntimeProcess, installWorkspaceGlobals } from "./workspaceGlobals.js";

const scope = self as unknown as DedicatedWorkerGlobalScope;
const nativePostMessage = scope.postMessage.bind(scope);

type ParentIncoming =
  | {
      type: "init";
      filename: string;
      env: Record<string, string>;
      workerData?: unknown;
      rootHandle?: FileSystemDirectoryHandle;
      brokerSab?: SharedArrayBuffer;
      writable?: boolean;
    }
  | { type: "message"; data: unknown };

function postToParent(data: unknown): void {
  nativePostMessage({ __dataverseWorkerMessage: true, data });
}

function postInitError(error: unknown): void {
  const errorObject = error instanceof Error ? error : new Error(String(error));

  nativePostMessage({
    __dataverseWorkerError: true,
    message: errorObject.message,
    stack: errorObject.stack,
  });
}

function createRootReader(root: FileSystemDirectoryHandle): WorkspaceFs {
  const fileCache = new Map<string, Promise<Uint8Array | undefined>>();
  const textCache = new Map<string, Promise<string | undefined>>();
  const directoryCache = new Map<string, Promise<Map<string, "file" | "directory"> | undefined>>();

  function readBytes(path: string): Promise<Uint8Array | undefined> {
    const normalized = normalizePath(path);

    if (normalized.length === 0) {
      return Promise.resolve(undefined);
    }

    const existing = fileCache.get(normalized);

    if (existing != null) {
      return existing;
    }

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

  function readDirectoryListing(
    path: string,
  ): Promise<Map<string, "file" | "directory"> | undefined> {
    const normalized = normalizePath(path);
    const existing = directoryCache.get(normalized);

    if (existing != null) {
      return existing;
    }

    const pending = (async () => {
      try {
        const entry = await lookupHandleEntry(root, normalized);

        if (entry?.kind !== "directory") {
          return undefined;
        }

        const listing = new Map<string, "file" | "directory">();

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
  }

  return {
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

    async readDirectory(path: string) {
      const listing = await readDirectoryListing(path);

      if (listing == null) {
        return undefined;
      }

      return [...listing.entries()].map(
        ([name, kind]) => [name, kind === "directory" ? 2 : 1] as [string, 1 | 2],
      );
    },

    async stat(path: string) {
      const normalized = normalizePath(path);

      if (normalized.length === 0) {
        return { type: 2, ctime: 0, mtime: 0, size: 0 };
      }

      try {
        const entry = await lookupHandleEntry(root, normalized);

        if (entry == null) {
          return undefined;
        }

        if (entry.kind === "directory") {
          return { type: 2, ctime: 0, mtime: 0, size: 0 };
        }

        const file = await entry.handle.getFile();
        return { type: 1, ctime: file.lastModified, mtime: file.lastModified, size: file.size };
      } catch {
        return undefined;
      }
    },

    async writeFile() {
      throw new Error("Workspace worker threads cannot write to the workspace.");
    },

    async createDirectory() {
      throw new Error("Workspace worker threads cannot write to the workspace.");
    },

    async deletePath() {
      throw new Error("Workspace worker threads cannot write to the workspace.");
    },

    async rename() {
      throw new Error("Workspace worker threads cannot write to the workspace.");
    },

    async copy() {
      throw new Error("Workspace worker threads cannot write to the workspace.");
    },
  };
}

const PRELOAD_EXCLUDED_DIRECTORIES = new Set([
  "node_modules",
  ".git",
  "_git",
  ".ide-build",
  "dist",
]);

async function collectPreloadPaths(root: FileSystemDirectoryHandle): Promise<string[]> {
  const paths: string[] = [];

  async function visit(directory: FileSystemDirectoryHandle, prefix: string): Promise<void> {
    if (paths.length >= EAGER_FS_MAX_FILES) {
      return;
    }

    for await (const child of directory.values()) {
      if (paths.length >= EAGER_FS_MAX_FILES) {
        return;
      }

      const relativePath = prefix.length === 0 ? child.name : `${prefix}/${child.name}`;

      if (child.kind === "directory") {
        if (PRELOAD_EXCLUDED_DIRECTORIES.has(child.name)) {
          continue;
        }

        await visit(child as FileSystemDirectoryHandle, relativePath);
        continue;
      }

      paths.push(relativePath);
    }
  }

  await visit(root, "");
  return paths;
}

let runtimeReady = false;
const queuedMessages: unknown[] = [];
let messageListeners: Array<(data: unknown) => void> = [];

function dispatchParentMessage(data: unknown): void {
  for (const listener of [...messageListeners]) {
    try {
      listener(data);
    } catch (error) {
      console.error("[worker] parentPort message listener threw:", error);
    }
  }
}

const parentPort = {
  on(event: string, listener: (...args: unknown[]) => void) {
    if (event === "message") {
      messageListeners.push((data) => listener(data));
    }

    return parentPort;
  },
  addListener(event: string, listener: (...args: unknown[]) => void) {
    return parentPort.on(event, listener);
  },
  prependListener(event: string, listener: (...args: unknown[]) => void) {
    if (event === "message") {
      messageListeners.unshift((data) => listener(data));
    }

    return parentPort;
  },
  once(event: string, listener: (...args: unknown[]) => void) {
    if (event === "message") {
      const wrapper = (data: unknown) => {
        messageListeners = messageListeners.filter((entry) => entry !== wrapper);
        listener(data);
      };
      messageListeners.push(wrapper);
    }

    return parentPort;
  },
  prependOnceListener(event: string, listener: (...args: unknown[]) => void) {
    if (event === "message") {
      const wrapper = (data: unknown) => {
        messageListeners = messageListeners.filter((entry) => entry !== wrapper);
        listener(data);
      };
      messageListeners.unshift(wrapper);
    }

    return parentPort;
  },
  off(event: string, listener: (...args: unknown[]) => void) {
    if (event === "message") {
      messageListeners = messageListeners.filter((entry) => entry !== listener);
    }

    return parentPort;
  },
  removeListener(event: string, listener: (...args: unknown[]) => void) {
    return parentPort.off(event, listener);
  },
  removeAllListeners(event?: string) {
    if (event == null || event === "message") {
      messageListeners = [];
    }

    return parentPort;
  },
  listenerCount(event: string) {
    return event === "message" ? messageListeners.length : 0;
  },
  postMessage(message: unknown) {
    postToParent(message);
  },
  start() {},
  close() {},
  ref() {},
  unref() {},
};

function createWorkerGlobalProxy(): typeof globalThis {
  const overrides = new Map<PropertyKey, unknown>();

  return new Proxy(globalThis, {
    get(target, property) {
      if (overrides.has(property)) {
        return overrides.get(property);
      }

      return Reflect.get(target, property, target);
    },
    set(target, property, value) {
      if (property === "self") {
        overrides.set(property, value);
        return true;
      }

      try {
        if (Reflect.set(target, property, value, target)) {
          return true;
        }
      } catch {
        /* Fall through to the overlay. */
      }

      overrides.set(property, value);
      return true;
    },
    has(target, property) {
      return overrides.has(property) || Reflect.has(target, property);
    },
  }) as unknown as typeof globalThis;
}

async function initialize(message: Extract<ParentIncoming, { type: "init" }>): Promise<void> {
  try {
    const broker = message.brokerSab != null ? new FsBrokerClient(message.brokerSab) : undefined;
    const reader: WorkspaceFs =
      broker != null
        ? createBrokerWorkspaceFs(broker)
        : createRootReader(message.rootHandle as FileSystemDirectoryHandle);
    const runtimeFs = createRuntimeFs({
      reader,
      cwd: "/",
      writable: message.writable === true,
      ...(broker != null ? { broker } : {}),
    });

    if (broker == null && message.rootHandle != null) {
      /*
       * WASI code running on a wasm worker thread calls sync fs directly and
       * cannot trigger the parent loader's hydrate-and-retry loop. Preload the
       * workspace source tree (the same set eager mode caches) so scanners and
       * compiler threads can read it synchronously.
       */
      try {
        const paths = await collectPreloadPaths(message.rootHandle);
        await runtimeFs.preload(paths, { maxBytes: EAGER_FS_MAX_BYTES });
      } catch {
        /* Preload is best-effort; module loading still uses the async reader. */
      }
    }

    const runtimeProcess = decorateRuntimeProcess(
      createProcess({
        cwd: "/",
        env: message.env ?? {},
      }),
    );

    installWorkspaceGlobals(runtimeProcess);

    const baseWorkerThreads = workerThreadsShim as unknown as Record<string, unknown>;
    const workerThreads = {
      ...baseWorkerThreads,
      parentPort,
      workerData: message.workerData ?? null,
      isMainThread: false,
      threadId: 1,
    };
    const loader = createModuleLoader({
      reader,
      runtimeFs,
      process: runtimeProcess,
      workerThreads,
      globalObject: createWorkerGlobalProxy(),
      onConsole: (method, args) => {
        const target = (console as unknown as Record<string, unknown>)[method];

        if (typeof target === "function") {
          (target as (...values: unknown[]) => void).apply(console, args);
        }
      },
    });

    await loader.run(normalizePath(message.filename));
    runtimeReady = true;
    const pending = queuedMessages.splice(0, queuedMessages.length);

    for (const data of pending) {
      dispatchParentMessage(data);
    }
  } catch (error) {
    postInitError(error);
  }
}

scope.addEventListener("message", (event: MessageEvent<ParentIncoming>) => {
  const message = event.data;

  if (message == null || typeof message !== "object") {
    return;
  }

  if (message.type === "init") {
    void initialize(message);
    return;
  }

  if (message.type === "message") {
    if (!runtimeReady) {
      queuedMessages.push(message.data);
      return;
    }

    dispatchParentMessage(message.data);
  }
});

nativePostMessage({ __dataverseWorkerReady: true });
