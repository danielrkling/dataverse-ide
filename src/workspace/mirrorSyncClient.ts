
import { createModuleWorker } from "../util/moduleWorker.js";
import { ensurePermission } from "./handleFs.js";
import type { MirrorMount, MirroredWorkspaceRecord, PathMapping } from "./mirrorModel.js";
import type { MirrorSyncStatus, MirrorSyncSummary } from "./mirrorSync.js";
import type { MirrorSyncWorkerIncoming, MirrorSyncWorkerOutgoing } from "./mirrorSyncProtocol.js";

type PendingRpc = {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  onProgress?: (message: string) => void;
};

function emptyStatus(): MirrorSyncStatus {
  return {
    dirtyCount: 0,
    dirtyPaths: [],
    conflictCount: 0,
    conflicts: {},
    syncing: false,
  };
}

/*
 * Host-side facade for the mirrored workspace sync engine. The engine runs in
 * a dedicated worker; this client keeps a cached status snapshot for the
 * status bar and forwards mutations/progress/change notifications.
 */
export class MirrorSyncClient {
  private readonly record: MirroredWorkspaceRecord;
  private readonly mirrorRoot: FileSystemDirectoryHandle;
  private pathMappings: readonly PathMapping[];
  private worker: Worker | undefined;
  private readonly pending = new Map<number, PendingRpc>();
  private readonly statusListeners = new Set<() => void>();
  private nextRpcId = 1;
  private status: MirrorSyncStatus = emptyStatus();
  private backgroundWriteBack: boolean;
  private notifier: ((paths: string[], kind: "add" | "change" | "delete") => void) | undefined;
  private disposed = false;
  private initPromise: Promise<void> | undefined;
  private readyResolve: (() => void) | undefined;
  private readyReject: ((error: Error) => void) | undefined;

  constructor(options: {
    record: MirroredWorkspaceRecord;
    mirrorRoot: FileSystemDirectoryHandle;
    backgroundWriteBack?: boolean;
    pathMappings?: readonly PathMapping[];
  }) {
    this.record = options.record;
    this.mirrorRoot = options.mirrorRoot;
    this.backgroundWriteBack = options.backgroundWriteBack ?? true;
    this.pathMappings = options.pathMappings ?? [{ local: "_git", opfs: ".git" }];
  }

  private ensureWorker(): Promise<void> {
    this.initPromise ??= this.startWorker();
    return this.initPromise;
  }

  private async startWorker(): Promise<void> {
    if (this.disposed) {
      throw new Error("Mirror sync client is disposed.");
    }

    const { default: workerUrl } = await import("./mirrorSyncWorker.ts?worker&url");

    if (this.disposed) {
      throw new Error("Mirror sync client is disposed.");
    }

    const worker = createModuleWorker(workerUrl, {
      name: "dataverse-mirror-sync",
    });
    this.worker = worker;

    const readyPromise = new Promise<void>((resolve, reject) => {
      this.readyResolve = resolve;
      this.readyReject = reject;
    });

    worker.addEventListener("message", (event: MessageEvent<MirrorSyncWorkerOutgoing>) => {
      this.handleMessage(event.data);
    });

    worker.addEventListener("error", (event) => {
      this.readyReject?.(new Error(event.message || "Mirror sync worker failed to start."));
    });

    const init: MirrorSyncWorkerIncoming = {
      type: "init",
      record: this.record,
      mirrorRoot: this.mirrorRoot,
      backgroundWriteBack: this.backgroundWriteBack,
      pathMappings: this.pathMappings,
    };

    worker.postMessage(init);
    await readyPromise;
  }

  private handleMessage(message: MirrorSyncWorkerOutgoing): void {
    switch (message.type) {
      case "ready":
        this.readyResolve?.();
        break;

      case "status":
        this.status = message.status;
        this.emitStatus();
        break;

      case "record":
        Object.assign(this.record, message.record);
        break;

      case "mirrorChanged":
        this.notifier?.(message.paths, message.kind);
        break;

      case "progress": {
        const pending = this.pending.get(message.id);
        pending?.onProgress?.(message.message);
        break;
      }

      case "response": {
        if (message.id === -1) {
          this.readyReject?.(
            new Error(
              message.ok ? "Mirror sync worker failed to initialize." : message.error.message,
            ),
          );
          break;
        }

        const pending = this.pending.get(message.id);
        this.pending.delete(message.id);

        if (pending == null) {
          break;
        }

        if (message.ok) {
          pending.resolve(message.result);
        } else {
          const error = new Error(message.error.message);
          error.name = message.error.name ?? "Error";
          pending.reject(error);
        }
        break;
      }
    }
  }

  private emitStatus(): void {
    for (const listener of [...this.statusListeners]) {
      try {
        listener();
      } catch {
        /* Status listeners must not break sync. */
      }
    }
  }

  private request<T>(
    method: string,
    args: unknown[] = [],
    options?: { onProgress?: (message: string) => void },
  ): Promise<T> {
    if (this.disposed) {
      return Promise.reject(new Error("Mirror sync client is disposed."));
    }

    const worker = this.worker;

    if (worker == null) {
      return Promise.reject(new Error("Mirror sync worker is not initialized."));
    }

    const id = this.nextRpcId++;

    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, {
        resolve: resolve as (value: unknown) => void,
        reject,
        onProgress: options?.onProgress,
      });

      const message: MirrorSyncWorkerIncoming = { type: "rpc", id, method, args };
      worker.postMessage(message);
    });
  }

  private postMutation(
    paths: readonly string[],
    kind: "write" | "delete" | "mkdir" | "rename",
  ): void {
    if (this.disposed || paths.length === 0) {
      return;
    }

    const message: MirrorSyncWorkerIncoming = { type: "mutation", paths, kind };
    this.worker?.postMessage(message);
  }

  private async ensureMountPermissions(mountIds?: readonly string[]): Promise<void> {
    for (const mount of this.record.mounts) {
      if (mountIds != null && !mountIds.includes(mount.id)) {
        continue;
      }

      await ensurePermission(mount.handle, true);
    }
  }

  async init(): Promise<void> {
    await this.ensureWorker();
  }

  getStatus(): MirrorSyncStatus {
    return {
      ...this.status,
      dirtyPaths: [...this.status.dirtyPaths],
      conflicts: { ...this.status.conflicts },
    };
  }

  onDidChangeStatus(listener: () => void): { dispose(): void } {
    this.statusListeners.add(listener);

    return {
      dispose: () => {
        this.statusListeners.delete(listener);
      },
    };
  }

  isBackgroundWriteBackEnabled(): boolean {
    return this.backgroundWriteBack;
  }

  setBackgroundWriteBack(enabled: boolean): void {
    if (this.backgroundWriteBack === enabled) {
      return;
    }

    this.backgroundWriteBack = enabled;
    const message: MirrorSyncWorkerIncoming = { type: "background", enabled };
    this.worker?.postMessage(message);
  }

  setExcludedDirs(dirs: readonly string[]): Promise<void> {
    const message: MirrorSyncWorkerIncoming = { type: "excludes", dirs };
    this.worker?.postMessage(message);
    return Promise.resolve();
  }

  setPathMappings(mappings: readonly PathMapping[]): void {
    this.pathMappings = mappings;
    const message: MirrorSyncWorkerIncoming = { type: "mappings", mappings };
    this.worker?.postMessage(message);
  }

  setMirrorChangeNotifier(
    notifier: (paths: string[], kind: "add" | "change" | "delete") => void,
  ): void {
    this.notifier = notifier;
  }

  recordMirrorMutation(mirrorPath: string, kind: "write" | "delete" | "mkdir" | "rename"): void {
    this.postMutation([mirrorPath], kind);
  }

  recordMirrorMutations(
    mirrorPaths: readonly string[],
    kind: "write" | "delete" | "mkdir" | "rename",
  ): void {
    this.postMutation(mirrorPaths, kind);
  }

  notifyExternalMirrorChanges(
    mirrorPaths: readonly string[],
    kind: "write" | "delete" = "write",
  ): void {
    if (this.disposed || mirrorPaths.length === 0) {
      return;
    }

    const message: MirrorSyncWorkerIncoming = {
      type: "external",
      paths: mirrorPaths,
      kind,
    };
    this.worker?.postMessage(message);
  }

  async pull(
    options: {
      requestPermissions?: boolean;
      mountIds?: string[];
      onProgress?: (message: string) => void;
    } = {},
  ): Promise<MirrorSyncSummary> {
    await this.ensureWorker();

    if (options.requestPermissions === true) {
      await this.ensureMountPermissions(options.mountIds);
    }

    return this.request<MirrorSyncSummary>(
      "pull",
      [
        {
          requestPermissions: false,
          mountIds: options.mountIds,
        },
      ],
      { onProgress: options.onProgress },
    );
  }

  async push(
    options: {
      requestPermissions?: boolean;
      paths?: readonly string[];
      mountIds?: string[];
      background?: boolean;
      onProgress?: (message: string) => void;
    } = {},
  ): Promise<MirrorSyncSummary> {
    await this.ensureWorker();

    if (options.requestPermissions === true) {
      await this.ensureMountPermissions(options.mountIds);
    }

    return this.request<MirrorSyncSummary>(
      "push",
      [
        {
          requestPermissions: false,
          paths: options.paths,
          mountIds: options.mountIds,
          background: options.background,
        },
      ],
      { onProgress: options.onProgress },
    );
  }

  async addMount(mount: MirrorMount): Promise<MirrorSyncSummary> {
    await this.ensureWorker();
    await ensurePermission(mount.handle, true);
    return this.request<MirrorSyncSummary>("addMount", [mount]);
  }

  async removeMount(
    mountId: string,
    options: { deleteMirrorFiles?: boolean } = {},
  ): Promise<MirrorSyncSummary> {
    await this.ensureWorker();
    return this.request<MirrorSyncSummary>("removeMount", [mountId, options]);
  }

  async replaceMount(
    mountId: string,
    handle: FileSystemDirectoryHandle,
  ): Promise<MirrorSyncSummary> {
    await this.ensureWorker();
    await ensurePermission(handle, true);
    return this.request<MirrorSyncSummary>("replaceMount", [mountId, handle]);
  }

  async resolveConflict(mirrorPath: string, choice: "local" | "mirror"): Promise<void> {
    await this.ensureWorker();
    await this.ensureMountPermissions();
    await this.request<void>("resolveConflict", [mirrorPath, choice]);
  }

  async renameWorkspace(name: string): Promise<void> {
    const trimmed = name.trim();

    if (trimmed.length === 0) {
      throw new Error("A workspace name is required.");
    }

    await this.ensureWorker();
    await this.request<void>("renameWorkspace", [trimmed]);
    this.record.name = trimmed;
  }

  async saveStateNow(): Promise<void> {
    await this.ensureWorker();
    await this.request<void>("saveStateNow");
  }

  async flush(): Promise<void> {
    if (this.disposed) {
      return;
    }

    await this.ensureWorker();
    await this.request<void>("flush");
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }

    this.disposed = true;
    this.worker?.terminate();

    for (const pending of this.pending.values()) {
      pending.reject(new Error("Mirror sync worker disposed."));
    }

    this.pending.clear();
    this.statusListeners.clear();
  }
}
