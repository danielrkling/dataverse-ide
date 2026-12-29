/*
 * Manual pull/push sync engine for mirrored workspaces.
 *
 * The mirror (OPFS) is the working tree. Local folder mounts are sync sources
 * and targets:
 *
 * - pull: local changes (against the last baseline) are copied into the mirror
 * - push: mirror changes (journaled by the file provider or detected by a
 *   mirror scan) are written back to the owning local folder
 * - both sides changed since the baseline => conflict, never silently overwrite
 *
 * There is no background pull. Background write-back (push only) is optional
 * and can be debounced; explicit push/pull commands use full reconciliation.
 */

import {
  collectHandleFiles,
  deleteHandlePath,
  ensurePermission,
  getHandleFileFingerprint,
  lookupHandleEntry,
  readHandleFile,
  readJsonFileHandle,
  writeHandleFile,
  writeJsonFileHandle,
} from "./handleFs.js";
import {
  DEFAULT_BROWSER_ONLY_DIRS,
  DEFAULT_PATH_MAPPINGS,
  findMountOwner,
  fingerprintsEqual,
  isBrowserOnlyPath,
  isDetachedPath,
  isPathOwnedByMount,
  localToMirrorRelativePath,
  mirrorPathForMount,
  mirrorToLocalRelativePath,
  normalizeBrowserOnlyDirs,
  normalizeMirrorPath,
  normalizePathMappings,
  normalizeVirtualPath,
  nowIso,
  type FileFingerprint,
  type MirrorMount,
  type MirroredWorkspaceRecord,
  type PathMapping,
} from "./mirrorModel.js";

const META_ROOT_DIR = "dataverse-ide-mirror-meta";

export type BaselineEntry = {
  local: FileFingerprint | null;
  mirror: FileFingerprint | null;
};

export type MirrorDirtyEntry = {
  kind: "write" | "delete";
  at: number;
};

export type MirrorSyncState = {
  version: 1;
  /** Keyed by mount id, then mount-relative path. */
  baseline: Record<string, Record<string, BaselineEntry>>;
  /** Keyed by workspace-relative mirror path. */
  dirty: Record<string, MirrorDirtyEntry>;
  /** Unresolved conflicts keyed by workspace-relative mirror path. */
  conflicts: Record<string, string>;
  lastSyncedAt?: string;
};

export type MirrorSyncSummary = {
  changed: number;
  deleted: number;
  conflicts: number;
  errors: string[];
  changedPaths: string[];
  deletedPaths: string[];
};

export type MirrorSyncStatus = {
  dirtyCount: number;
  dirtyPaths: string[];
  conflictCount: number;
  conflicts: Record<string, string>;
  syncing: boolean;
  lastError?: string;
  lastSyncedAt?: string;
};

export type MirrorSyncEngineOptions = {
  record: MirroredWorkspaceRecord;
  mirrorRoot: FileSystemDirectoryHandle;
  saveRecord: (record: MirroredWorkspaceRecord) => Promise<void>;
  notifyMirrorFilesChanged?: (paths: string[], kind: "add" | "change" | "delete") => void;
  log?: (line: string) => void;
  backgroundWriteBack?: boolean;
  pathMappings?: readonly PathMapping[];
};

type PullOptions = {
  requestPermissions?: boolean;
  mountIds?: string[];
  onProgress?: (message: string) => void;
};

type PushOptions = {
  requestPermissions?: boolean;
  /** Limit push to these mirror paths (used by background write-back). */
  paths?: readonly string[];
  mountIds?: string[];
  background?: boolean;
  onProgress?: (message: string) => void;
};

const EMPTY_SUMMARY = (): MirrorSyncSummary => ({
  changed: 0,
  deleted: 0,
  conflicts: 0,
  errors: [],
  changedPaths: [],
  deletedPaths: [],
});

function emptyState(): MirrorSyncState {
  return { version: 1, baseline: {}, dirty: {}, conflicts: {} };
}

function metaPathFor(opfsDirectoryName: string): string {
  return `${opfsDirectoryName}.json`;
}

function bytesEqual(left: Uint8Array, right: Uint8Array): boolean {
  if (left.length !== right.length) {
    return false;
  }

  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) {
      return false;
    }
  }

  return true;
}

export class MirrorSyncEngine {
  private readonly record: MirroredWorkspaceRecord;
  private readonly mirrorRoot: FileSystemDirectoryHandle;
  private readonly saveRecord: (record: MirroredWorkspaceRecord) => Promise<void>;
  private readonly log: (line: string) => void;
  private readonly statusListeners = new Set<() => void>();

  private state: MirrorSyncState = emptyState();
  private loaded = false;
  private disposed = false;
  private syncing = false;
  private lastError: string | undefined;
  private backgroundWriteBack: boolean;
  private pathMappings: PathMapping[];
  private notifyMirrorFilesChanged:
    ((paths: string[], kind: "add" | "change" | "delete") => void) | undefined;

  private operationQueue: Promise<unknown> = Promise.resolve();
  private stateSaveTimer: ReturnType<typeof setTimeout> | undefined;
  private autoPushTimer: ReturnType<typeof setTimeout> | undefined;
  private autoPushRunning = false;
  private autoPushPending = false;
  private metaRootPromise: Promise<FileSystemDirectoryHandle> | undefined;

  constructor(options: MirrorSyncEngineOptions) {
    this.record = options.record;
    this.mirrorRoot = options.mirrorRoot;
    this.saveRecord = options.saveRecord;
    this.log = options.log ?? (() => {});
    this.backgroundWriteBack = options.backgroundWriteBack ?? true;
    this.pathMappings = normalizePathMappings(options.pathMappings ?? DEFAULT_PATH_MAPPINGS);
    this.notifyMirrorFilesChanged = options.notifyMirrorFilesChanged;
  }

  setMirrorChangeNotifier(
    notifier: (paths: string[], kind: "add" | "change" | "delete") => void,
  ): void {
    this.notifyMirrorFilesChanged = notifier;
  }

  setBackgroundWriteBack(enabled: boolean): void {
    this.backgroundWriteBack = enabled;

    if (enabled && Object.keys(this.state.dirty).length > 0) {
      this.scheduleAutoPush();
    }
  }

  isBackgroundWriteBackEnabled(): boolean {
    return this.backgroundWriteBack;
  }

  setPathMappings(mappings: readonly PathMapping[]): void {
    const normalized = normalizePathMappings([...mappings]);
    const unchanged =
      normalized.length === this.pathMappings.length &&
      normalized.every(
        (entry, index) =>
          entry.local === this.pathMappings[index]?.local &&
          entry.opfs === this.pathMappings[index]?.opfs,
      );

    if (unchanged) {
      return;
    }

    this.pathMappings = normalized;
    this.emitStatus();
  }

  /*
   * Keep mirror-only directory names in sync with the workspace setting
   * (`dataverseIde.mirroredWorkspace.excludeDirs`). Pending status entries for
   * newly excluded paths are dropped so the status bar stays accurate.
   */
  async setExcludedDirs(dirs: readonly string[]): Promise<void> {
    const normalized = normalizeBrowserOnlyDirs([...dirs]);
    const current = this.record.browserOnlyDirs;
    const unchanged =
      normalized.length === current.length &&
      normalized.every((entry, index) => entry === current[index]);

    if (unchanged) {
      return;
    }

    this.record.browserOnlyDirs = normalized;

    for (const mount of this.record.mounts) {
      const baseline = this.state.baseline[mount.id];

      if (baseline == null) {
        continue;
      }

      for (const relativePath of Object.keys(baseline)) {
        if (isBrowserOnlyPath(mirrorPathForMount(mount, relativePath), normalized)) {
          delete baseline[relativePath];
        }
      }
    }

    for (const mirrorPath of Object.keys(this.state.dirty)) {
      if (isBrowserOnlyPath(mirrorPath, normalized)) {
        delete this.state.dirty[mirrorPath];
      }
    }

    for (const mirrorPath of Object.keys(this.state.conflicts)) {
      if (isBrowserOnlyPath(mirrorPath, normalized)) {
        delete this.state.conflicts[mirrorPath];
      }
    }

    await this.saveRecord(this.record);
    await this.saveStateNow();
    this.emitStatus();
  }

  onDidChangeStatus(listener: () => void): { dispose(): void } {
    this.statusListeners.add(listener);

    return {
      dispose: () => {
        this.statusListeners.delete(listener);
      },
    };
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

  getStatus(): MirrorSyncStatus {
    const dirtyPaths = Object.keys(this.state.dirty).sort();

    return {
      dirtyCount: dirtyPaths.length,
      dirtyPaths,
      conflictCount: Object.keys(this.state.conflicts).length,
      conflicts: { ...this.state.conflicts },
      syncing: this.syncing,
      lastError: this.lastError,
      lastSyncedAt: this.state.lastSyncedAt ?? this.record.lastSyncedAt,
    };
  }

  private async getMetaRoot(): Promise<FileSystemDirectoryHandle> {
    this.metaRootPromise ??= (async () => {
      const opfsRoot = await navigator.storage.getDirectory();
      const metaRoot = await opfsRoot.getDirectoryHandle(META_ROOT_DIR, {
        create: true,
      });

      return metaRoot;
    })();

    return this.metaRootPromise;
  }

  async init(): Promise<void> {
    if (this.loaded) {
      return;
    }

    try {
      const metaRoot = await this.getMetaRoot();
      const loaded = await readJsonFileHandle<MirrorSyncState>(
        metaRoot,
        metaPathFor(this.record.opfsDirectoryName),
      );

      if (loaded != null && loaded.version === 1) {
        this.state = {
          version: 1,
          baseline: loaded.baseline ?? {},
          dirty: loaded.dirty ?? {},
          conflicts: loaded.conflicts ?? {},
          lastSyncedAt: loaded.lastSyncedAt,
        };
      }
    } catch (error) {
      this.log(
        `[mirror] Could not load sync metadata; starting with an empty baseline: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }

    this.loaded = true;
  }

  private scheduleSaveState(): void {
    if (this.disposed) {
      return;
    }

    if (this.stateSaveTimer != null) {
      return;
    }

    this.stateSaveTimer = setTimeout(() => {
      this.stateSaveTimer = undefined;
      void this.saveStateNow().catch((error) => {
        this.log(
          `[mirror] Failed to persist sync metadata: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      });
    }, 200);
  }

  async saveStateNow(): Promise<void> {
    if (this.stateSaveTimer != null) {
      clearTimeout(this.stateSaveTimer);
      this.stateSaveTimer = undefined;
    }

    const metaRoot = await this.getMetaRoot();

    await writeJsonFileHandle(metaRoot, metaPathFor(this.record.opfsDirectoryName), this.state);
  }

  async renameWorkspace(name: string): Promise<void> {
    const trimmed = name.trim();

    if (trimmed.length === 0) {
      throw new Error("A workspace name is required.");
    }

    await this.init();

    return this.enqueue(async () => {
      if (this.record.name === trimmed) {
        return;
      }

      this.record.name = trimmed;
      await this.saveRecord(this.record);
      this.emitStatus();
    });
  }

  async flush(): Promise<void> {
    await this.saveStateNow();

    if (this.autoPushTimer != null) {
      clearTimeout(this.autoPushTimer);
      this.autoPushTimer = undefined;
    }
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.operationQueue.then(task, task);

    this.operationQueue = run.then(
      () => undefined,
      () => undefined,
    );

    return run;
  }

  private baselineFor(mountId: string): Record<string, BaselineEntry> {
    return (this.state.baseline[mountId] ??= {});
  }

  /*
   * Called by the file provider for mirror mutations. Marks the path dirty
   * immediately for the status bar and schedules background write-back when
   * enabled.
   */
  recordMirrorMutation(mirrorPath: string, kind: "write" | "delete" | "mkdir" | "rename"): void {
    this.recordMirrorMutations([mirrorPath], kind);
  }

  recordMirrorMutations(
    mirrorPaths: readonly string[],
    kind: "write" | "delete" | "mkdir" | "rename",
  ): void {
    if (kind === "mkdir") {
      return;
    }

    let changed = false;

    for (const mirrorPath of mirrorPaths) {
      const normalized = normalizeMirrorPath(mirrorPath);

      if (normalized.length === 0) {
        continue;
      }

      if (isBrowserOnlyPath(normalized, this.record.browserOnlyDirs)) {
        continue;
      }

      if (isDetachedPath(this.record, normalized)) {
        continue;
      }

      const owner = findMountOwner(this.record.mounts, normalized);

      if (owner == null) {
        continue;
      }

      this.state.dirty[normalized] = {
        kind: kind === "delete" ? "delete" : "write",
        at: Date.now(),
      };
      delete this.state.conflicts[normalized];
      changed = true;
    }

    if (!changed) {
      return;
    }

    this.scheduleSaveState();
    this.emitStatus();
    this.scheduleAutoPush();
  }

  /*
   * Called when a worker writes directly to the OPFS mirror (node runtime):
   * journal the changed paths and notify the workspace provider so explorer,
   * Git and background write-back see them.
   */
  notifyExternalMirrorChanges(
    mirrorPaths: readonly string[],
    kind: "write" | "delete" = "write",
  ): void {
    if (mirrorPaths.length === 0) {
      return;
    }

    this.recordMirrorMutations(mirrorPaths, kind);
    this.notifyMirrorFilesChanged?.([...mirrorPaths], kind === "delete" ? "delete" : "change");
  }

  private scheduleAutoPush(): void {
    if (!this.backgroundWriteBack || this.disposed) {
      return;
    }

    if (this.autoPushRunning) {
      this.autoPushPending = true;
      return;
    }

    if (this.autoPushTimer != null) {
      clearTimeout(this.autoPushTimer);
    }

    this.autoPushTimer = setTimeout(() => {
      this.autoPushTimer = undefined;
      void this.runAutoPush();
    }, 600);
  }

  private async runAutoPush(): Promise<void> {
    if (this.autoPushRunning || this.disposed) {
      return;
    }

    const dirtyPaths = Object.keys(this.state.dirty);

    if (dirtyPaths.length === 0) {
      return;
    }

    this.autoPushRunning = true;

    try {
      await this.push({
        paths: dirtyPaths,
        background: true,
        requestPermissions: false,
      });
    } catch (error) {
      this.lastError = error instanceof Error ? error.message : String(error);
      this.log(`[mirror] Background write-back failed: ${this.lastError}`);
      this.emitStatus();
    } finally {
      this.autoPushRunning = false;

      if (this.autoPushPending && !this.disposed) {
        this.autoPushPending = false;
        this.scheduleAutoPush();
      }
    }
  }

  private markSynced(record = this.record): void {
    const now = nowIso();

    this.state.lastSyncedAt = now;
    record.lastSyncedAt = now;
  }

  private async applyChangesToMirror(
    changedPaths: string[],
    deletedPaths: string[],
  ): Promise<void> {
    if (this.notifyMirrorFilesChanged == null) {
      return;
    }

    if (changedPaths.length > 0) {
      this.notifyMirrorFilesChanged(changedPaths, "change");
    }

    if (deletedPaths.length > 0) {
      this.notifyMirrorFilesChanged(deletedPaths, "delete");
    }
  }

  /*
   * Import a newly attached mount as authoritative for its virtual prefix.
   * This intentionally overwrites (and removes) any mirror files that were
   * previously imported under that prefix by a parent mount — for example
   * adding a separate `/.git` folder after `/` was already imported.
   */
  private clearDetachedPathsForMount(mount: MirrorMount): void {
    const mountPrefix = normalizeMirrorPath(normalizeVirtualPath(mount.virtualPath));
    const detached = this.record.detachedPaths ?? [];

    if (detached.length === 0) {
      return;
    }

    this.record.detachedPaths = detached.filter((value) => {
      const prefix = normalizeMirrorPath(value);

      if (prefix.length === 0) {
        return false;
      }

      if (mountPrefix.length === 0) {
        return false;
      }

      return !(
        prefix === mountPrefix ||
        prefix.startsWith(`${mountPrefix}/`) ||
        mountPrefix.startsWith(`${prefix}/`)
      );
    });
  }

  private async importNewMountLocked(mount: MirrorMount): Promise<MirrorSyncSummary> {
    const summary = EMPTY_SUMMARY();
    const baseline = this.baselineFor(mount.id);

    this.syncing = true;
    this.emitStatus();

    try {
      if (!(await ensurePermission(mount.handle, true))) {
        summary.errors.push(`${mount.label}: permission to the local folder is not granted.`);
        return summary;
      }

      this.clearDetachedPathsForMount(mount);

      const ownedByMount = (mirrorPath: string): boolean =>
        isPathOwnedByMount(this.record, mount, mirrorPath);

      const localMap = await this.collectMountLocalFiles(mount);

      /*
       * Parent mount baselines no longer own paths shadowed by the new
       * mount; drop stale entries and pending changes for those paths.
       */
      for (const other of this.record.mounts) {
        if (other.id === mount.id) {
          continue;
        }

        const otherBaseline = this.baselineFor(other.id);

        for (const relativePath of Object.keys(otherBaseline)) {
          const mirrorPath = mirrorPathForMount(other, relativePath);

          if (!isPathOwnedByMount(this.record, other, mirrorPath)) {
            delete otherBaseline[relativePath];
          }
        }
      }

      for (const mirrorPath of Object.keys(this.state.dirty)) {
        if (ownedByMount(mirrorPath)) {
          delete this.state.dirty[mirrorPath];
        }
      }

      for (const mirrorPath of Object.keys(this.state.conflicts)) {
        if (ownedByMount(mirrorPath)) {
          delete this.state.conflicts[mirrorPath];
        }
      }

      const mirrorMap = await collectHandleFiles(this.mirrorRoot, {
        skip: (mirrorPath) => !ownedByMount(mirrorPath),
      });
      const localMirrorPaths = new Map<string, [string, FileFingerprint]>();

      for (const [relativePath, localFp] of localMap) {
        localMirrorPaths.set(mirrorPathForMount(mount, relativePath), [relativePath, localFp]);
      }

      for (const mirrorPath of [...mirrorMap.keys()].sort()) {
        if (localMirrorPaths.has(mirrorPath)) {
          continue;
        }

        await deleteHandlePath(this.mirrorRoot, mirrorPath, false);
        summary.deleted += 1;
        summary.deletedPaths.push(mirrorPath);
      }

      for (const [mirrorPath, [relativePath, localFp]] of [...localMirrorPaths.entries()].sort(
        (a, b) => a[0].localeCompare(b[0]),
      )) {
        const bytes = await this.readMountLocalFile(mount, relativePath);

        if (bytes == null) {
          continue;
        }

        const mirrorFp = await writeHandleFile(this.mirrorRoot, mirrorPath, bytes);

        baseline[relativePath] = { local: localFp, mirror: mirrorFp };
        summary.changed += 1;
        summary.changedPaths.push(mirrorPath);
      }

      this.markSynced();
      await this.saveStateNow();
      await this.saveRecord(this.record);
      await this.applyChangesToMirror(summary.changedPaths, summary.deletedPaths);

      return summary;
    } finally {
      this.syncing = false;
      this.emitStatus();
    }
  }

  async addMount(mount: MirrorMount): Promise<MirrorSyncSummary> {
    await this.init();

    return this.enqueue(async () => {
      if (
        this.record.mounts.some(
          (entry) => entry.virtualPath.toLowerCase() === mount.virtualPath.toLowerCase(),
        )
      ) {
        throw new Error(`A folder is already mounted at "${mount.virtualPath}".`);
      }

      this.record.mounts.push(mount);
      this.state.baseline[mount.id] = {};
      await this.saveRecord(this.record);

      try {
        return await this.importNewMountLocked(mount);
      } catch (error) {
        this.record.mounts = this.record.mounts.filter((entry) => entry.id !== mount.id);
        delete this.state.baseline[mount.id];
        await this.saveRecord(this.record);
        throw error;
      }
    });
  }

  /*
   * Replace a linked folder while keeping its id/virtual path. Mirror files
   * under that prefix are replaced with the new folder's contents.
   */
  async replaceMount(
    mountId: string,
    handle: FileSystemDirectoryHandle,
  ): Promise<MirrorSyncSummary> {
    await this.init();

    return this.enqueue(async () => {
      const mount = this.record.mounts.find((entry) => entry.id === mountId);

      if (mount == null) {
        throw new Error(`No linked folder found for mount "${mountId}".`);
      }

      if (!(await ensurePermission(handle, true))) {
        throw new Error("Read/write permission to the selected folder was not granted.");
      }

      const previousHandle = mount.handle;
      const previousLabel = mount.label;

      mount.handle = handle;
      mount.label = handle.name || previousLabel;
      delete this.state.baseline[mount.id];

      try {
        return await this.importNewMountLocked(mount);
      } catch (error) {
        mount.handle = previousHandle;
        mount.label = previousLabel;
        await this.saveRecord(this.record);
        throw error;
      }
    });
  }

  /*
   * Remove a linked folder. With deleteMirrorFiles=false, files stay in the
   * workspace as detached (workspace-only) paths that no mount syncs.
   */
  async removeMount(
    mountId: string,
    options: { deleteMirrorFiles?: boolean } = {},
  ): Promise<MirrorSyncSummary> {
    await this.init();

    return this.enqueue(async () => {
      const summary = EMPTY_SUMMARY();
      const mount = this.record.mounts.find((entry) => entry.id === mountId);

      if (mount == null) {
        throw new Error(`No linked folder found for mount "${mountId}".`);
      }

      const ownedBefore = (mirrorPath: string): boolean =>
        isPathOwnedByMount(this.record, mount, mirrorPath);

      const mirrorMap = await collectHandleFiles(this.mirrorRoot, {
        skip: (mirrorPath) => !ownedBefore(mirrorPath),
      });
      const ownedPaths = [...mirrorMap.keys()].sort();

      this.syncing = true;
      this.emitStatus();

      try {
        const deleteMirrorFiles = options.deleteMirrorFiles === true;

        if (deleteMirrorFiles) {
          for (const mirrorPath of ownedPaths) {
            if (await deleteHandlePath(this.mirrorRoot, mirrorPath, false)) {
              summary.deleted += 1;
              summary.deletedPaths.push(mirrorPath);
            }
          }
        } else {
          const detached = new Set(this.record.detachedPaths ?? []);

          for (const mirrorPath of ownedPaths) {
            detached.add(mirrorPath);
          }

          this.record.detachedPaths = [...detached];
        }

        const baseline = this.state.baseline[mount.id];

        if (baseline != null) {
          this.state.baseline[mount.id] = {};
        }

        const removedMirrorPaths = new Set(ownedPaths);

        for (const mirrorPath of Object.keys(this.state.dirty)) {
          if (removedMirrorPaths.has(mirrorPath) || ownedBefore(mirrorPath)) {
            delete this.state.dirty[mirrorPath];
          }
        }

        for (const mirrorPath of Object.keys(this.state.conflicts)) {
          if (removedMirrorPaths.has(mirrorPath) || ownedBefore(mirrorPath)) {
            delete this.state.conflicts[mirrorPath];
          }
        }

        this.record.mounts = this.record.mounts.filter((entry) => entry.id !== mountId);

        await this.saveStateNow();
        await this.saveRecord(this.record);
        await this.applyChangesToMirror([], summary.deletedPaths);

        return summary;
      } finally {
        this.syncing = false;
        this.emitStatus();
      }
    });
  }

  async pull(options: PullOptions = {}): Promise<MirrorSyncSummary> {
    await this.init();

    return this.enqueue(async () => {
      const summary = EMPTY_SUMMARY();
      const requestPermissions = options.requestPermissions ?? false;
      const mountIds = options.mountIds;
      const onProgress = options.onProgress ?? (() => {});

      this.syncing = true;
      this.lastError = undefined;
      this.emitStatus();

      try {
        for (const mount of this.record.mounts) {
          if (mountIds != null && !mountIds.includes(mount.id)) {
            continue;
          }

          onProgress(`Scanning ${mount.label}…`);

          if (!(await ensurePermission(mount.handle, requestPermissions))) {
            summary.errors.push(`${mount.label}: permission to the local folder is not granted.`);
            continue;
          }

          const mountSummary = await this.pullMount(mount, onProgress);
          summary.changed += mountSummary.changed;
          summary.deleted += mountSummary.deleted;
          summary.conflicts += mountSummary.conflicts;
          summary.errors.push(...mountSummary.errors);
          summary.changedPaths.push(...mountSummary.changedPaths);
          summary.deletedPaths.push(...mountSummary.deletedPaths);
        }

        if (summary.errors.length === 0 && summary.conflicts === 0) {
          this.markSynced();
        }

        await this.saveStateNow();
        await this.saveRecord(this.record);
        await this.applyChangesToMirror(summary.changedPaths, summary.deletedPaths);
        this.emitStatus();

        return summary;
      } finally {
        this.syncing = false;
        this.emitStatus();
      }
    });
  }

  private async pullMount(
    mount: MirrorMount,
    onProgress: (message: string) => void,
  ): Promise<MirrorSyncSummary> {
    const summary = EMPTY_SUMMARY();
    const baseline = this.baselineFor(mount.id);
    const stateDirty = this.state.dirty;
    const record = this.record;

    const skipMirrorPath = (mirrorPath: string): boolean => {
      if (isBrowserOnlyPath(mirrorPath, record.browserOnlyDirs)) {
        return true;
      }

      return !isPathOwnedByMount(record, mount, mirrorPath);
    };

    onProgress(`Reading local folder ${mount.label}…`);
    const localMap = await this.collectMountLocalFiles(mount);

    onProgress(`Scanning mirror for ${mount.label}…`);
    const mirrorMap = await this.collectMountMirrorFiles(mount, skipMirrorPath);

    const keys = new Set<string>([
      ...Object.keys(baseline),
      ...localMap.keys(),
      ...mirrorMap.keys(),
    ]);

    for (const relativePath of [...keys].sort()) {
      const mirrorPath = mirrorPathForMount(mount, relativePath);

      if (mirrorPath.length === 0) {
        continue;
      }

      if (!isPathOwnedByMount(record, mount, mirrorPath)) {
        continue;
      }

      const localFp = localMap.get(relativePath) ?? null;
      const mirrorFp = mirrorMap.get(relativePath) ?? null;
      const base = baseline[relativePath];
      const baseLocal = base?.local ?? null;
      const baseMirror = base?.mirror ?? null;
      const dirtyEntry = stateDirty[mirrorPath];
      const mirrorChanged = dirtyEntry != null || !fingerprintsEqual(mirrorFp, baseMirror);
      const localChanged = !fingerprintsEqual(localFp, baseLocal);

      if (!localChanged && !mirrorChanged) {
        if (localFp == null && mirrorFp == null) {
          delete baseline[relativePath];
        }

        continue;
      }

      if (localChanged) {
        if (localFp == null) {
          if (mirrorChanged && mirrorFp != null) {
            this.recordConflict(
              mirrorPath,
              `deleted locally but changed in the workspace (${mount.label})`,
            );
            summary.conflicts += 1;
            continue;
          }

          if (mirrorFp != null) {
            await deleteHandlePath(this.mirrorRoot, mirrorPath, false);
            summary.deleted += 1;
            summary.deletedPaths.push(mirrorPath);
          }

          delete baseline[relativePath];
          delete stateDirty[mirrorPath];
          delete this.state.conflicts[mirrorPath];
          continue;
        }

        if (mirrorChanged && mirrorFp != null) {
          if (!fingerprintsEqual(localFp, mirrorFp)) {
            if (await this.sameContent(mount, relativePath, mirrorPath)) {
              baseline[relativePath] = { local: localFp, mirror: mirrorFp };
              delete stateDirty[mirrorPath];
              delete this.state.conflicts[mirrorPath];
              continue;
            }

            this.recordConflict(
              mirrorPath,
              `changed both locally and in the workspace (${mount.label})`,
            );
            summary.conflicts += 1;
            continue;
          }

          baseline[relativePath] = { local: localFp, mirror: mirrorFp };
          delete stateDirty[mirrorPath];
          delete this.state.conflicts[mirrorPath];
          continue;
        }

        if (mirrorChanged && mirrorFp == null) {
          this.recordConflict(
            mirrorPath,
            `deleted in the workspace but changed locally (${mount.label})`,
          );
          summary.conflicts += 1;
          continue;
        }

        const bytes = await this.readMountLocalFile(mount, relativePath);

        if (bytes == null) {
          continue;
        }

        onProgress(
          `Copying ${mount.label}/${mirrorToLocalRelativePath(relativePath, this.pathMappings)} to mirror…`,
        );
        const newMirrorFp = await writeHandleFile(this.mirrorRoot, mirrorPath, bytes);

        baseline[relativePath] = { local: localFp, mirror: newMirrorFp };
        delete stateDirty[mirrorPath];
        delete this.state.conflicts[mirrorPath];
        summary.changed += 1;
        summary.changedPaths.push(mirrorPath);
        continue;
      }

      /*
       * Mirror-only change: leave it for push (and keep the dirty journal /
       * baseline difference intact).
       */
    }

    return summary;
  }

  private recordConflict(mirrorPath: string, reason: string): void {
    this.state.conflicts[mirrorPath] = reason;
  }

  async push(options: PushOptions = {}): Promise<MirrorSyncSummary> {
    await this.init();

    return this.enqueue(async () => {
      const summary = EMPTY_SUMMARY();
      const requestPermissions = options.requestPermissions ?? false;
      const scopedPaths =
        options.paths == null
          ? undefined
          : new Set(options.paths.map((path) => normalizeMirrorPath(path)));
      const mountIds = options.mountIds;
      const onProgress = options.onProgress ?? (() => {});

      this.syncing = true;
      this.lastError = undefined;
      this.emitStatus();

      try {
        for (const mount of this.record.mounts) {
          if (mountIds != null && !mountIds.includes(mount.id)) {
            continue;
          }

          onProgress(`Syncing ${mount.label}…`);

          if (!(await ensurePermission(mount.handle, requestPermissions))) {
            summary.errors.push(`${mount.label}: permission to the local folder is not granted.`);
            continue;
          }

          const mountSummary = await this.pushMount(mount, scopedPaths, onProgress);
          summary.changed += mountSummary.changed;
          summary.deleted += mountSummary.deleted;
          summary.conflicts += mountSummary.conflicts;
          summary.errors.push(...mountSummary.errors);
          summary.deletedPaths.push(...mountSummary.deletedPaths);
        }

        if (summary.errors.length === 0 && summary.conflicts === 0) {
          this.markSynced();
        }

        await this.saveStateNow();
        await this.saveRecord(this.record);
        this.lastError = summary.errors.length > 0 ? summary.errors.join("; ") : undefined;
        this.emitStatus();

        return summary;
      } finally {
        this.syncing = false;
        this.emitStatus();
      }
    });
  }

  private async pushMount(
    mount: MirrorMount,
    scopedPaths: Set<string> | undefined,
    onProgress: (message: string) => void,
  ): Promise<MirrorSyncSummary> {
    const summary = EMPTY_SUMMARY();
    const baseline = this.baselineFor(mount.id);
    const record = this.record;

    const skipMirrorPath = (mirrorPath: string): boolean => {
      if (isBrowserOnlyPath(mirrorPath, record.browserOnlyDirs)) {
        return true;
      }

      return !isPathOwnedByMount(record, mount, mirrorPath);
    };

    const findMirrorOwner = (mirrorPath: string): boolean => {
      const owner = findMountOwner(record.mounts, mirrorPath);

      return owner?.mount.id === mount.id;
    };

    let localMap: Map<string, FileFingerprint> | undefined;
    let mirrorMap: Map<string, FileFingerprint> | undefined;

    const getLocalMap = async (): Promise<Map<string, FileFingerprint>> => {
      localMap ??= await this.collectMountLocalFiles(mount);
      return localMap;
    };

    const getMirrorMap = async (): Promise<Map<string, FileFingerprint>> => {
      mirrorMap ??= await this.collectMountMirrorFiles(mount, skipMirrorPath);
      return mirrorMap;
    };

    const keys = new Set<string>();

    if (scopedPaths == null) {
      onProgress(`Scanning mirror for ${mount.label}…`);
      const mirrorFiles = await getMirrorMap();
      const localFiles = await getLocalMap();

      for (const key of Object.keys(baseline)) keys.add(key);
      for (const key of mirrorFiles.keys()) keys.add(key);
      for (const key of localFiles.keys()) keys.add(key);
      for (const mirrorPath of Object.keys(this.state.dirty)) {
        if (findMirrorOwner(mirrorPath)) {
          const owner = findMountOwner(record.mounts, mirrorPath);
          if (owner != null) keys.add(owner.relativePath);
        }
      }
    } else {
      for (const mirrorPath of scopedPaths) {
        if (!findMirrorOwner(mirrorPath)) {
          continue;
        }

        const owner = findMountOwner(record.mounts, mirrorPath);
        if (owner == null) {
          continue;
        }

        keys.add(owner.relativePath);

        const dirty = this.state.dirty[mirrorPath];

        if (dirty?.kind === "delete") {
          for (const baseKey of Object.keys(baseline)) {
            if (baseKey === owner.relativePath || baseKey.startsWith(`${owner.relativePath}/`)) {
              keys.add(baseKey);
            }
          }
        }
      }
    }

    for (const relativePath of [...keys].sort()) {
      const mirrorPath = mirrorPathForMount(mount, relativePath);

      if (mirrorPath.length === 0) {
        continue;
      }

      if (!isPathOwnedByMount(record, mount, mirrorPath)) {
        continue;
      }

      const dirtyEntry = this.state.dirty[mirrorPath];
      const base = baseline[relativePath];
      const baseLocal = base?.local ?? null;
      const baseMirror = base?.mirror ?? null;

      const localFp =
        localMap != null
          ? (localMap.get(relativePath) ?? null)
          : await this.lookupMountLocalFingerprint(mount, relativePath);
      const mirrorFp =
        mirrorMap != null
          ? (mirrorMap.get(relativePath) ?? null)
          : await this.lookupFingerprint(this.mirrorRoot, mirrorPath);

      const mirrorChanged = dirtyEntry != null || !fingerprintsEqual(mirrorFp, baseMirror);

      if (!mirrorChanged) {
        continue;
      }

      const localChanged = !fingerprintsEqual(localFp, baseLocal);

      if (mirrorFp == null) {
        if (localFp != null && localChanged) {
          this.recordConflict(
            mirrorPath,
            `deleted in the workspace but changed locally (${mount.label})`,
          );
          summary.conflicts += 1;
          continue;
        }

        if (localFp != null) {
          await deleteHandlePath(
            mount.handle,
            mirrorToLocalRelativePath(relativePath, this.pathMappings),
            false,
          );
          summary.deleted += 1;
        }

        delete baseline[relativePath];
        delete this.state.dirty[mirrorPath];
        delete this.state.conflicts[mirrorPath];
        continue;
      }

      if (localChanged && !fingerprintsEqual(localFp, mirrorFp)) {
        if (localFp != null && (await this.sameContent(mount, relativePath, mirrorPath))) {
          baseline[relativePath] = { local: localFp, mirror: mirrorFp };
          delete this.state.dirty[mirrorPath];
          delete this.state.conflicts[mirrorPath];
          continue;
        }

        this.recordConflict(mirrorPath, `changed locally outside the IDE (${mount.label})`);
        summary.conflicts += 1;
        continue;
      }

      if (localFp != null && fingerprintsEqual(localFp, mirrorFp)) {
        baseline[relativePath] = { local: localFp, mirror: mirrorFp };
        delete this.state.dirty[mirrorPath];
        delete this.state.conflicts[mirrorPath];
        continue;
      }

      const bytes = await readHandleFile(this.mirrorRoot, mirrorPath);

      if (bytes == null) {
        continue;
      }

      const localRelativePath = mirrorToLocalRelativePath(relativePath, this.pathMappings);

      onProgress(`Writing ${mount.label}/${localRelativePath}…`);
      await writeHandleFile(mount.handle, localRelativePath, bytes);
      const newLocalFp =
        (await getHandleFileFingerprint(mount.handle, localRelativePath)) ?? mirrorFp;

      baseline[relativePath] = { local: newLocalFp, mirror: mirrorFp };
      delete this.state.dirty[mirrorPath];
      delete this.state.conflicts[mirrorPath];
      summary.changed += 1;
    }

    return summary;
  }

  /*
   * Local folder scans canonicalize `_git` (and legacy `.git`) segments to
   * mirror-style `.git` keys. When both exist, the FSA-safe `_git` copy wins.
   */
  private async collectMountLocalFiles(mount: MirrorMount): Promise<Map<string, FileFingerprint>> {
    const raw = await collectHandleFiles(mount.handle, {
      skip: (localRelativePath) => {
        const canonical = localToMirrorRelativePath(localRelativePath, this.pathMappings);
        const mirrorPath = mirrorPathForMount(mount, canonical);

        if (isBrowserOnlyPath(mirrorPath, this.record.browserOnlyDirs)) {
          return true;
        }

        return !isPathOwnedByMount(this.record, mount, mirrorPath);
      },
    });
    const mapped = new Map<string, FileFingerprint>();
    const preferred = new Set<string>();

    for (const [localRelativePath, fingerprint] of raw) {
      const canonical = localToMirrorRelativePath(localRelativePath, this.pathMappings);
      const fromSafeGitName = localRelativePath.split("/").some((segment) => segment === "_git");

      if (!mapped.has(canonical) || (fromSafeGitName && !preferred.has(canonical))) {
        mapped.set(canonical, fingerprint);

        if (fromSafeGitName) {
          preferred.add(canonical);
        }
      }
    }

    return mapped;
  }

  private async readMountLocalFile(
    mount: MirrorMount,
    canonicalRelativePath: string,
  ): Promise<Uint8Array | undefined> {
    const localRelativePath = mirrorToLocalRelativePath(canonicalRelativePath, this.pathMappings);
    const bytes = await readHandleFile(mount.handle, localRelativePath);

    if (bytes != null) {
      return bytes;
    }

    if (localRelativePath !== canonicalRelativePath) {
      // Legacy workspace where the local repo still uses `.git` names.
      return readHandleFile(mount.handle, canonicalRelativePath);
    }

    return undefined;
  }

  private async lookupMountLocalFingerprint(
    mount: MirrorMount,
    canonicalRelativePath: string,
  ): Promise<FileFingerprint | null> {
    const localRelativePath = mirrorToLocalRelativePath(canonicalRelativePath, this.pathMappings);
    const primary = await this.lookupFingerprint(mount.handle, localRelativePath);

    if (primary != null || localRelativePath === canonicalRelativePath) {
      return primary;
    }

    return this.lookupFingerprint(mount.handle, canonicalRelativePath);
  }

  private async collectMountMirrorFiles(
    mount: MirrorMount,
    skipMirrorPath: (mirrorPath: string) => boolean,
  ): Promise<Map<string, FileFingerprint>> {
    const raw = await collectHandleFiles(this.mirrorRoot, {
      skip: (mirrorPath) => skipMirrorPath(mirrorPath),
    });
    const mapped = new Map<string, FileFingerprint>();

    for (const [mirrorPath, fingerprint] of raw) {
      const owner = findMountOwner(this.record.mounts, mirrorPath);

      if (owner?.mount.id === mount.id && owner.relativePath.length > 0) {
        mapped.set(owner.relativePath, fingerprint);
      }
    }

    return mapped;
  }

  private async sameContent(
    mount: MirrorMount,
    canonicalRelativePath: string,
    mirrorPath: string,
  ): Promise<boolean> {
    try {
      const [localBytes, mirrorBytes] = await Promise.all([
        this.readMountLocalFile(mount, canonicalRelativePath),
        readHandleFile(this.mirrorRoot, mirrorPath),
      ]);

      if (localBytes == null || mirrorBytes == null) {
        return localBytes == null && mirrorBytes == null;
      }

      return bytesEqual(localBytes, mirrorBytes);
    } catch {
      return false;
    }
  }

  async resolveConflict(mirrorPath: string, choice: "local" | "mirror"): Promise<void> {
    await this.init();

    return this.enqueue(async () => {
      const normalized = normalizeMirrorPath(mirrorPath);
      const owner = findMountOwner(this.record.mounts, normalized);

      if (owner == null) {
        throw new Error(`No local folder owns ${mirrorPath}.`);
      }

      const { mount, relativePath } = owner;

      if (relativePath.length === 0) {
        throw new Error(`Cannot resolve a conflict at a mount root: ${mirrorPath}.`);
      }

      if (!(await ensurePermission(mount.handle, true))) {
        throw new Error(`${mount.label}: permission to the local folder is not granted.`);
      }

      const baseline = this.baselineFor(mount.id);
      const localFp = await this.lookupMountLocalFingerprint(mount, relativePath);
      const mirrorFp = await this.lookupFingerprint(this.mirrorRoot, normalized);
      const localRelativePath = mirrorToLocalRelativePath(relativePath, this.pathMappings);

      if (choice === "local") {
        if (localFp == null) {
          await deleteHandlePath(this.mirrorRoot, normalized, false);
          delete baseline[relativePath];
          this.notifyMirrorFilesChanged?.([normalized], "delete");
        } else {
          const bytes = await this.readMountLocalFile(mount, relativePath);

          if (bytes == null) {
            throw new Error(`Could not read ${mount.label}/${localRelativePath}.`);
          }

          const newMirrorFp = await writeHandleFile(this.mirrorRoot, normalized, bytes);

          baseline[relativePath] = { local: localFp, mirror: newMirrorFp };
          this.notifyMirrorFilesChanged?.([normalized], "change");
        }
      } else {
        if (mirrorFp == null) {
          await deleteHandlePath(mount.handle, localRelativePath, false);
          delete baseline[relativePath];
        } else {
          const bytes = await readHandleFile(this.mirrorRoot, normalized);

          if (bytes == null) {
            throw new Error(`Could not read mirror file ${normalized}.`);
          }

          await writeHandleFile(mount.handle, localRelativePath, bytes);
          const newLocalFp =
            (await getHandleFileFingerprint(mount.handle, localRelativePath)) ??
            localFp ??
            mirrorFp;

          baseline[relativePath] = { local: newLocalFp, mirror: mirrorFp };
        }
      }

      delete this.state.dirty[normalized];
      delete this.state.conflicts[normalized];
      this.markSynced();
      await this.saveStateNow();
      await this.saveRecord(this.record);
      this.emitStatus();
    });
  }

  private async lookupFingerprint(
    root: FileSystemDirectoryHandle,
    relativePath: string,
  ): Promise<FileFingerprint | null> {
    try {
      const entry = await lookupHandleEntry(root, relativePath);

      if (entry?.kind !== "file") {
        return null;
      }

      const file = await entry.handle.getFile();

      return { size: file.size, mtime: file.lastModified };
    } catch {
      return null;
    }
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }

    this.disposed = true;

    if (this.stateSaveTimer != null) {
      clearTimeout(this.stateSaveTimer);
      this.stateSaveTimer = undefined;
    }

    if (this.autoPushTimer != null) {
      clearTimeout(this.autoPushTimer);
      this.autoPushTimer = undefined;
    }

    this.statusListeners.clear();
  }
}

export function defaultMirrorRecordPaths(): { browserOnlyDirs: string[] } {
  return { browserOnlyDirs: [...DEFAULT_BROWSER_ONLY_DIRS] };
}

export function mirrorMetaDirectoryName(): string {
  return META_ROOT_DIR;
}
