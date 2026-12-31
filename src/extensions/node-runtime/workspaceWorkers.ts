/*
 * Workspace-backed `worker_threads.Worker` implementation for the browser
 * runtime.
 *
 * NAPI-RS wasm32-wasip1-threads packages (for example Tailwind Oxide) spawn
 * real worker threads for parallel Rust work. almostnode's worker_threads shim
 * is a no-op stub, so any thread that actually waits on its worker deadlocks.
 * This class backs the package's `new Worker(script, options)` with a nested
 * browser Worker that boots the same workspace module loader in an isolated
 * realm, using the OPFS mirror handle for read access.
 */

import { worker_threads as workerThreadsShim } from "almostnode";

import { normalizePath } from "../shared/packageResolver.js";

type WorkerListener = (...args: unknown[]) => void;

export type WorkspaceWorkerOptions = {
  env?: Record<string, string | undefined>;
  execArgv?: string[];
  workerData?: unknown;
  name?: string;
};

export type WorkspaceWorkerThreadsOptions = {
  /** Warm idle browser workers during async runtime init (needed by wasm threads). */
  prewarm?: boolean;
  /** Shared SAB filesystem broker; enables synchronous fs in nested workers. */
  brokerSab?: SharedArrayBuffer;
  /** Whether nested worker filesystem writes should be allowed. */
  writable?: boolean;
};

type WorkerEnvelope =
  | { __dataverseWorkerMessage: true; data: unknown }
  | { __dataverseWorkerError: true; message: string; stack?: string };

let nextThreadId = 1;
const WORKER_POOL_SIZE = 2;
const idleWorkers: Worker[] = [];
let warmingWorkers = 0;

function takePrewarmedWorker(): Worker | undefined {
  return idleWorkers.shift();
}

function warmIdleWorker(): Promise<Worker> {
  return new Promise<Worker>((resolve, reject) => {
    const worker = new Worker(new URL("./napiThreadWorker.ts", import.meta.url), {
      type: "module",
      name: "dataverse-workspace-worker-pool",
    });

    const cleanup = (): void => {
      worker.removeEventListener("message", onMessage);
      worker.removeEventListener("error", onError);
    };
    const onMessage = (event: MessageEvent): void => {
      if (
        (event.data as { __dataverseWorkerReady?: boolean } | null)?.__dataverseWorkerReady === true
      ) {
        cleanup();
        idleWorkers.push(worker);
        resolve(worker);
      }
    };
    const onError = (event: ErrorEvent): void => {
      cleanup();
      worker.terminate();
      reject(new Error(event.message || "Workspace worker thread pool failed to start."));
    };

    worker.addEventListener("message", onMessage);
    worker.addEventListener("error", onError);
  });
}

async function ensureWorkerPool(): Promise<void> {
  while (idleWorkers.length + warmingWorkers < WORKER_POOL_SIZE) {
    warmingWorkers += 1;
    try {
      await warmIdleWorker();
    } finally {
      warmingWorkers -= 1;
    }
  }
}

class WorkspaceWorker {
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: ((error: unknown) => void) | null = null;
  onmessageerror: ((error: unknown) => void) | null = null;
  readonly threadId: number;

  private readonly child: Worker;
  private readonly listeners = new Map<string, Set<WorkerListener>>();
  private readonly browserListeners = new Map<
    string,
    Map<WorkerListener, (event: unknown) => void>
  >();
  private terminated = false;

  constructor(
    filename: string | URL,
    options: WorkspaceWorkerOptions | undefined,
    rootHandle: FileSystemDirectoryHandle | undefined,
    defaultEnv: Record<string, string | undefined>,
    threadOptions: WorkspaceWorkerThreadsOptions = {},
  ) {
    this.threadId = nextThreadId++;
    const prewarmed = takePrewarmedWorker();

    if (prewarmed != null) {
      this.child = prewarmed;
    } else {
      this.child = new Worker(new URL("./napiThreadWorker.ts", import.meta.url), {
        type: "module",
        name: options?.name ?? `dataverse-workspace-worker-${this.threadId}`,
      });
    }

    this.child.addEventListener("message", (event: MessageEvent<WorkerEnvelope>) => {
      this.handleEnvelope(event.data);
    });
    this.child.addEventListener("error", (event: ErrorEvent) => {
      const error = new Error(event.message || "Workspace worker thread failed.");
      this.emit("error", error);
    });
    this.child.addEventListener("messageerror", () => {
      this.emit("error", new Error("Workspace worker thread message could not be deserialized."));
    });

    const rawFilename = typeof filename === "string" ? filename : filename.pathname;
    const normalizedFilename = normalizePath(decodeURIComponent(rawFilename));

    this.child.postMessage({
      type: "init",
      filename: normalizedFilename,
      env: { ...defaultEnv, ...(options?.env ?? {}) },
      workerData: options?.workerData,
      rootHandle,
      brokerSab: threadOptions.brokerSab,
      writable: threadOptions.writable === true,
    });
  }

  private handleEnvelope(message: unknown): void {
    if (message == null || typeof message !== "object") {
      return;
    }

    const envelope = message as Record<string, unknown>;

    if (envelope.__dataverseWorkerMessage === true) {
      this.emit("message", envelope.data);
      return;
    }

    if (envelope.__dataverseWorkerError === true) {
      const error = new Error((message as { message: string }).message);
      const stack = (message as { stack?: string }).stack;

      if (stack != null) {
        error.stack = stack;
      }

      this.emit("error", error);
    }
  }

  private emit(event: string, ...args: unknown[]): void {
    if (event === "message" && this.onmessage != null) {
      try {
        this.onmessage({ data: args[0] });
      } catch (error) {
        console.error("[worker] message handler threw:", error);
      }
    } else if (event === "error" && this.onerror != null) {
      try {
        this.onerror(args[0]);
      } catch (error) {
        console.error("[worker] error handler threw:", error);
      }
    } else if (event === "messageerror" && this.onmessageerror != null) {
      try {
        this.onmessageerror(args[0]);
      } catch (error) {
        console.error("[worker] messageerror handler threw:", error);
      }
    }

    const listeners = this.listeners.get(event);

    if (listeners != null) {
      for (const listener of [...listeners]) {
        try {
          listener(...args);
        } catch (error) {
          console.error(`[worker] ${event} listener threw:`, error);
        }
      }
    }
  }

  on(event: string, listener: WorkerListener): this {
    const listeners = this.listeners.get(event) ?? new Set<WorkerListener>();
    listeners.add(listener);
    this.listeners.set(event, listeners);
    return this;
  }

  addListener(event: string, listener: WorkerListener): this {
    return this.on(event, listener);
  }

  prependListener(event: string, listener: WorkerListener): this {
    return this.on(event, listener);
  }

  once(event: string, listener: WorkerListener): this {
    const wrapped: WorkerListener = (...args) => {
      this.removeListener(event, wrapped);
      listener(...args);
    };

    return this.on(event, wrapped);
  }

  prependOnceListener(event: string, listener: WorkerListener): this {
    return this.once(event, listener);
  }

  off(event: string, listener: WorkerListener): this {
    return this.removeListener(event, listener);
  }

  removeListener(event: string, listener: WorkerListener): this {
    const listeners = this.listeners.get(event);

    if (listeners != null) {
      listeners.delete(listener);

      if (listeners.size === 0) {
        this.listeners.delete(event);
      }
    }

    return this;
  }

  removeAllListeners(event?: string): this {
    if (event == null) {
      this.listeners.clear();
    } else {
      this.listeners.delete(event);
    }

    return this;
  }

  listenerCount(event: string): number {
    return this.listeners.get(event)?.size ?? 0;
  }

  addEventListener(type: string, listener: WorkerListener): void {
    const wrapped =
      type === "message"
        ? (data: unknown) => listener({ data })
        : (data: unknown) => listener(data);
    const byType = this.browserListeners.get(type) ?? new Map();
    byType.set(listener, wrapped);
    this.browserListeners.set(type, byType);
    this.on(type, wrapped);
  }

  removeEventListener(type: string, listener: WorkerListener): void {
    const byType = this.browserListeners.get(type);
    const wrapped = byType?.get(listener);

    if (wrapped != null) {
      byType!.delete(listener);
      this.removeListener(type, wrapped);
    }
  }

  postMessage(value: unknown, transferList?: unknown[]): void {
    if (this.terminated) {
      return;
    }

    this.child.postMessage(
      { type: "message", data: value },
      (transferList ?? []) as Transferable[],
    );
  }

  terminate(): Promise<number> {
    if (!this.terminated) {
      this.terminated = true;
      this.child.terminate();
      this.emit("exit", 0);
    }

    return Promise.resolve(0);
  }

  ref(): void {}
  unref(): void {}
}

export async function createWorkspaceWorkerThreads(
  rootHandle: FileSystemDirectoryHandle | undefined,
  env: Record<string, string | undefined>,
  options: WorkspaceWorkerThreadsOptions = {},
): Promise<Record<string, unknown> | undefined> {
  if (
    (rootHandle == null && options.brokerSab == null) ||
    typeof Worker !== "function" ||
    typeof SharedArrayBuffer !== "function" ||
    typeof WebAssembly !== "object"
  ) {
    return undefined;
  }

  if (options.prewarm !== false) {
    try {
      /*
       * Browser workers created while the parent worker is synchronously
       * blocked in wasm atomics do not start until the parent yields. Warm up
       * idle worker realms during async plugin-host initialization so later
       * wasm thread spawns only post messages to an already-running worker.
       */
      await ensureWorkerPool();
    } catch (error) {
      console.warn("[workspace-worker] Could not prewarm worker thread pool:", error);
    }
  }

  const handle = rootHandle;
  const threadOptions = options;
  const liveWorkers = new Set<WorkspaceWorker>();

  class BoundWorkspaceWorker extends WorkspaceWorker {
    constructor(filename: string | URL, options?: WorkspaceWorkerOptions) {
      super(filename, options, handle, env, threadOptions);
      liveWorkers.add(this);
    }

    override terminate(): Promise<number> {
      liveWorkers.delete(this);
      return super.terminate();
    }
  }

  async function resetWorkers(): Promise<void> {
    const stale = [...liveWorkers];
    liveWorkers.clear();

    for (const worker of stale) {
      try {
        await worker.terminate();
      } catch {
        /* Worker may already be terminated. */
      }
    }

    /*
     * A retry re-executes the module graph from scratch. Terminate workers
     * spawned by the failed attempt and refill the prewarmed pool asynchronously
     * before the next attempt can block inside wasm.
     */
    try {
      await ensureWorkerPool();
    } catch (error) {
      console.warn("[workspace-worker] Could not replenish worker thread pool:", error);
    }
  }

  const base = workerThreadsShim as unknown as Record<string, unknown>;
  const baseDefault =
    base.default != null && typeof base.default === "object"
      ? (base.default as Record<string, unknown>)
      : undefined;

  return {
    ...base,
    Worker: BoundWorkspaceWorker,
    __dataverseResetWorkers: resetWorkers,
    ...(baseDefault != null ? { default: { ...baseDefault, Worker: BoundWorkspaceWorker } } : {}),
  };
}
