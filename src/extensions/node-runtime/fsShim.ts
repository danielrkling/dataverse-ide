/*
 * Node-style fs implementation for the direct-fs runtime.
 *
 * Sync calls are served from an in-memory cache populated by the loader
 * (module reads) and by the async fs API. A cache miss throws
 * MissingPathError; the engine hydrates the path through
 * vscode.workspace.fs and retries the run. That keeps CJS `require` and
 * `readFileSync` working without a full workspace mirror.
 *
 * Async calls go straight to vscode.workspace.fs.
 *
 * Sync writes are recorded in an overlay and flushed to the workspace when
 * the run finishes, so `fs.writeFileSync(...)` persists like Node.
 */

import { Buffer } from "buffer";

import type * as vscodeType from "vscode";

import type { WorkspaceFs } from "./workspace.js";
import { basename, dirname, normalizePath } from "./workspace.js";
import type { FsBrokerClient } from "./fsBrokerClient.js";

type PathLike = string | URL | Uint8Array;

type Operation = "read" | "stat" | "readdir";

export class MissingPathError extends Error {
  constructor(
    readonly path: string,
    readonly operation: Operation,
  ) {
    super(
      `Path "${path}" is not cached yet (${operation}). ` +
        "The runtime will hydrate it and retry.",
    );
    this.name = "MissingPathError";
  }
}

type FileStat = vscodeType.FileStat;

type DirEntries = Set<string>;

type OverlayOperation =
  | { kind: "write"; path: string; bytes: Uint8Array }
  | { kind: "mkdir"; path: string }
  | { kind: "delete"; path: string; recursive: boolean }
  | { kind: "rename"; from: string; to: string };

export type FlushResult = {
  applied: number;
  errors: string[];
  /** Workspace-relative paths mutated during the run. */
  changed: string[];
  /** Optional per-path mutation kinds (broker mode reports deletes too). */
  changes?: Array<{ path: string; kind: "write" | "delete" }>;
};

export type PreloadOptions = {
  /** Stop loading file contents once this many bytes are cached. */
  maxBytes?: number;
};

export type PreloadResult = {
  files: number;
  bytes: number;
  skipped: number;
};

export type RuntimeFs = {
  fs: Record<string, unknown>;
  promises: Record<string, unknown>;
  hydrate: (path: string, operation: Operation) => Promise<boolean>;
  /**
   * Sync operations that missed the cache and may have been caught by package
   * code (for example `fs.existsSync` optional probes). The loader hydrates
   * these and retries so try/catch around a probe cannot silently select the
   * wrong fallback branch in lazy mode.
   */
  takePendingProbes: () => Array<{ path: string; operation: Operation }>;
  /** Eagerly populate the sync-fs cache for the given workspace paths. */
  preload: (paths: string[], options?: PreloadOptions) => Promise<PreloadResult>;
  waitForIdle: () => Promise<void>;
  flush: () => Promise<FlushResult>;
  /**
   * Drop cached file/directory state so the next sync call re-hydrates from
   * the current WorkspaceFs reader. Used by persistent hosts (build plugins)
   * whose reader can change between runs.
   */
  reset: () => void;
};

const DIRECTORY = 2;

function pathError(code: string, syscall: string, path: string): Error {
  const errno: Record<string, number> = {
    ENOENT: -2,
    ENOTDIR: -20,
    EISDIR: -21,
    EEXIST: -17,
    ENOTEMPTY: -39,
    EACCES: -13,
  };

  const description: Record<string, string> = {
    ENOENT: "no such file or directory",
    ENOTDIR: "not a directory",
    EISDIR: "is a directory",
    EEXIST: "file already exists",
    ENOTEMPTY: "directory not empty",
    EACCES: "permission denied",
  };

  const error = new Error(
    `${code}: ${description[code] ?? "filesystem error"}, ${syscall} '${path}'`,
  ) as Error & { code: string; errno: number; syscall: string; path: string };

  error.code = code;
  error.errno = errno[code] ?? -1;
  error.syscall = syscall;
  error.path = path;

  return error;
}

function notFound(path: string, syscall = "stat"): Error {
  return pathError("ENOENT", syscall, path);
}

function toPath(pathLike: PathLike, cwd: string): string {
  let value: string;

  if (typeof pathLike === "string") {
    value = pathLike;
  } else if (pathLike instanceof URL) {
    if (pathLike.protocol !== "file:") {
      throw new Error(`Unsupported URL protocol: ${pathLike.protocol}`);
    }

    value = decodeURIComponent(pathLike.pathname);
  } else if (pathLike instanceof Uint8Array) {
    value = Buffer.from(pathLike).toString("utf8");
  } else {
    value = String(pathLike);
  }

  value = value.replaceAll("\\", "/");

  if (!value.startsWith("/")) {
    const base = cwd.endsWith("/") ? cwd : `${cwd}/`;
    value = `${base}${value}`;
  }

  return normalizePath(value);
}

function encodingOf(options?: string | { encoding?: string | null } | null): string | undefined {
  if (typeof options === "string") {
    return options === "buffer" ? undefined : options;
  }

  return options?.encoding === "buffer" ? undefined : (options?.encoding ?? undefined);
}

function encodeData(data: string | Uint8Array, encoding?: string): Uint8Array {
  if (typeof data === "string") {
    return Buffer.from(data, encoding ?? "utf8");
  }

  return new Uint8Array(data);
}

function toBuffer(bytes: Uint8Array): Buffer {
  return Buffer.from(bytes);
}

class RuntimeStats {
  readonly mode: number;
  readonly size: number;
  readonly mtime: Date;
  readonly atime: Date;
  readonly ctime: Date;
  readonly birthtime: Date;
  readonly mtimeMs: number;
  readonly atimeMs: number;
  readonly ctimeMs: number;
  readonly birthtimeMs: number;
  readonly nlink = 1;
  readonly uid = 0;
  readonly gid = 0;
  readonly dev = 0;
  readonly ino = 0;
  readonly rdev = 0;
  readonly blksize = 4096;
  readonly blocks: number;

  constructor(
    private readonly directory: boolean,
    stat?: FileStat,
    size?: number,
  ) {
    const now = Date.now();
    const mtime = stat?.mtime ?? now;
    const ctime = stat?.ctime ?? mtime;

    this.mode = directory ? 0o755 : 0o644;
    this.size = size ?? stat?.size ?? 0;
    this.mtime = new Date(mtime);
    this.atime = new Date(mtime);
    this.ctime = new Date(ctime);
    this.birthtime = new Date(ctime);
    this.mtimeMs = mtime;
    this.atimeMs = mtime;
    this.ctimeMs = ctime;
    this.birthtimeMs = ctime;
    this.blocks = Math.ceil(this.size / 512);
  }

  isFile(): boolean {
    return !this.directory;
  }

  isDirectory(): boolean {
    return this.directory;
  }

  isSymbolicLink(): boolean {
    return false;
  }

  isBlockDevice(): boolean {
    return false;
  }

  isCharacterDevice(): boolean {
    return false;
  }

  isFIFO(): boolean {
    return false;
  }

  isSocket(): boolean {
    return false;
  }
}

class RuntimeDirent {
  constructor(
    readonly name: string,
    private readonly directory: boolean,
    private readonly file: boolean,
  ) {}

  isDirectory(): boolean {
    return this.directory;
  }

  isFile(): boolean {
    return this.file;
  }

  isSymbolicLink(): boolean {
    return false;
  }

  isBlockDevice(): boolean {
    return false;
  }

  isCharacterDevice(): boolean {
    return false;
  }

  isFIFO(): boolean {
    return false;
  }

  isSocket(): boolean {
    return false;
  }
}

type FileDescriptor = {
  path: string;
  position: number;
  flags: string;
  content: Uint8Array;
};

export function createRuntimeFs(options: {
  reader: WorkspaceFs;
  cwd?: string;
  writable?: boolean;
  /** SharedArrayBuffer broker backend; when present sync fs is served directly. */
  broker?: FsBrokerClient;
}): RuntimeFs {
  const cwd = options.cwd ?? "/";
  const writable = options.writable ?? true;
  const broker = options.broker;
  let pendingOperations = 0;
  const pendingProbes = new Map<string, Operation>();

  function missingPath(path: string, operation: Operation): MissingPathError {
    if (broker == null) {
      pendingProbes.set(path, operation);
    }

    return new MissingPathError(path, operation);
  }

  /*
   * Track in-flight workspace operations so the engine can wait for async
   * top-level work (`void main()`, top-level await, fs/promises chains)
   * before it flushes and reports completion.
   */
  const reader = new Proxy(options.reader, {
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver) as unknown;

      if (typeof value !== "function") {
        return value;
      }

      return (...args: unknown[]) => {
        pendingOperations += 1;

        try {
          const result = (value as (...parameters: unknown[]) => unknown).apply(target, args);

          return Promise.resolve(result).finally(() => {
            pendingOperations -= 1;
          });
        } catch (error) {
          pendingOperations -= 1;
          throw error;
        }
      };
    },
  }) as WorkspaceFs;

  const files = new Map<string, Uint8Array>();
  const stats = new Map<string, FileStat>();
  const directories = new Map<string, DirEntries>();
  const hydratedDirectories = new Set<string>();
  const absent = new Set<string>();
  const deleted = new Set<string>();
  const overlay: OverlayOperation[] = [];
  const changedPaths = new Set<string>();

  function markChanged(...paths: string[]): void {
    for (const path of paths) {
      changedPaths.add(path);
    }
  }

  const descriptors = new Map<number, FileDescriptor>();
  let nextDescriptor = 3;

  const constants = {
    F_OK: 0,
    R_OK: 4,
    W_OK: 2,
    X_OK: 1,
  };

  function resolvePath(pathLike: PathLike): string {
    return toPath(pathLike, cwd);
  }

  function assertWritable(path: string, syscall: string): void {
    if (!writable) {
      throw pathError("EACCES", syscall, path);
    }
  }

  function ensureDirectory(path: string): void {
    const normalized = normalizePath(path);
    const parts = normalized.length === 0 ? [] : normalized.split("/");
    let current = "";

    if (!directories.has("")) {
      directories.set("", new Set());
    }

    for (const part of parts) {
      const parent = current;
      current = current.length === 0 ? part : `${current}/${part}`;

      if (!directories.has(current)) {
        directories.set(current, new Set());
        if (!stats.has(current)) {
          stats.set(current, {
            type: DIRECTORY,
            ctime: Date.now(),
            mtime: Date.now(),
            size: 0,
          });
        }
      }

      directories.get(parent)?.add(part);
    }
  }

  function unlinkFromParent(path: string): void {
    const parent = dirname(path);
    directories.get(parent)?.delete(basename(path));
  }

  function removeSubtree(path: string): void {
    const prefix = path.length === 0 ? "" : `${path}/`;

    for (const key of [...files.keys()]) {
      if (key === path || key.startsWith(prefix)) {
        files.delete(key);
      }
    }

    for (const key of [...stats.keys()]) {
      if (key === path || key.startsWith(prefix)) {
        stats.delete(key);
      }
    }

    for (const key of [...directories.keys()]) {
      if (key === path || key.startsWith(prefix)) {
        directories.delete(key);
      }
    }

    hydratedDirectories.delete(path);
    unlinkFromParent(path);
  }

  function learnFile(path: string, bytes: Uint8Array, stat?: FileStat): void {
    const normalized = normalizePath(path);

    files.set(normalized, bytes);
    deleted.delete(normalized);
    absent.delete(normalized);

    if (stat != null) {
      stats.set(normalized, stat);
    } else if (!stats.has(normalized)) {
      stats.set(normalized, {
        type: 1,
        ctime: Date.now(),
        mtime: Date.now(),
        size: bytes.length,
      });
    }

    ensureDirectory(dirname(normalized));

    /*
     * Keep the parent directory listing in sync. Without this, a file created
     * through writeFileSync/openSync (or preloaded for eager mode) would not
     * appear in a later readdirSync of its parent until that directory was
     * hydrated asynchronously.
     */
    directories.get(dirname(normalized))?.add(basename(normalized));
  }

  function learnDirectory(path: string, entries: Array<[string, vscodeType.FileType]>): void {
    const normalized = normalizePath(path);

    ensureDirectory(normalized);

    const set = directories.get(normalized) ?? new Set<string>();
    directories.set(normalized, set);
    hydratedDirectories.add(normalized);

    for (const [name, type] of entries) {
      set.add(name);

      const child = normalized.length === 0 ? name : `${normalized}/${name}`;

      if ((type & DIRECTORY) !== 0) {
        ensureDirectory(child);
      }
    }
  }

  /*
   * Drop queued sync writes/deletes for a path before an async operation
   * writes through to the workspace directly. Otherwise replaying the
   * overlay at flush time could undo the async result.
   */
  function discardOverlayFor(...paths: string[]): void {
    for (let index = overlay.length - 1; index >= 0; index -= 1) {
      const operation = overlay[index];
      const touched =
        operation.kind === "rename"
          ? paths.includes(operation.from) || paths.includes(operation.to)
          : paths.includes(operation.path);

      if (touched) {
        overlay.splice(index, 1);
      }
    }
  }

  async function hydrate(path: string, operation: Operation): Promise<boolean> {
    const normalized = normalizePath(path);

    pendingProbes.delete(normalized);

    if (deleted.has(normalized) || absent.has(normalized)) {
      return false;
    }

    const stat = await reader.stat(normalized);

    if (stat == null) {
      /*
       * Directories created only in the sync overlay (for example by
       * writeFileSync("new-dir/file.txt")) do not exist in the workspace yet
       * but are already known to the runtime; treat their listing as complete
       * instead of caching them as absent.
       */
      if (directories.has(normalized)) {
        hydratedDirectories.add(normalized);
        return true;
      }

      absent.add(normalized);
      return false;
    }

    absent.delete(normalized);
    stats.set(normalized, stat);

    if ((stat.type & DIRECTORY) !== 0) {
      ensureDirectory(normalized);

      if (operation === "readdir" && !hydratedDirectories.has(normalized)) {
        const entries = (await reader.readDirectory(normalized)) ?? [];
        learnDirectory(normalized, entries);
      }

      return true;
    }

    if (operation === "read" && !files.has(normalized)) {
      const bytes = await reader.readBytes(normalized);

      if (bytes == null) {
        absent.add(normalized);
        return false;
      }

      files.set(normalized, bytes);
    }

    return true;
  }

  /*
   * Eager cache load for `node --eager` / dataverseIde.nodeRuntime.fsCache.
   *
   * Paths are workspace-relative files (the engine supplies them from
   * vscode.workspace.findFiles). Directories are learned from the paths so
   * readdirSync works for every preloaded parent. Binary files count toward
   * maxBytes the same way source files do; once the cap is reached the
   * remaining paths stay lazy and hydrate on demand.
   */
  async function preload(paths: string[], options: PreloadOptions = {}): Promise<PreloadResult> {
    if (broker != null) {
      return { files: 0, bytes: 0, skipped: 0 };
    }

    const maxBytes = options.maxBytes ?? Number.POSITIVE_INFINITY;
    let loaded = 0;
    let bytesLoaded = 0;
    let skipped = 0;

    for (const path of paths) {
      const normalized = normalizePath(path);

      if (normalized.length === 0 || files.has(normalized)) {
        continue;
      }

      const stat = await reader.stat(normalized);

      if (stat == null) {
        absent.add(normalized);
        continue;
      }

      stats.set(normalized, stat);
      absent.delete(normalized);

      if ((stat.type & DIRECTORY) !== 0) {
        ensureDirectory(normalized);

        if (!hydratedDirectories.has(normalized)) {
          const entries = (await reader.readDirectory(normalized)) ?? [];

          learnDirectory(normalized, entries);
        }

        continue;
      }

      if (bytesLoaded + stat.size > maxBytes) {
        skipped += 1;
        continue;
      }

      const bytes = await reader.readBytes(normalized);

      if (bytes == null) {
        absent.add(normalized);
        continue;
      }

      learnFile(normalized, bytes, stat);
      loaded += 1;
      bytesLoaded += bytes.length;
    }

    /*
     * Eager preload intentionally snapshots the listed paths; treat the
     * directories it created as ready for sync listings instead of requiring
     * a later readdir hydration that would duplicate the eager load.
     */
    for (const directory of directories.keys()) {
      hydratedDirectories.add(directory);
    }

    return { files: loaded, bytes: bytesLoaded, skipped };
  }

  function listDirectory(path: string): string[] {
    const entries = directories.get(path);

    if (entries == null) {
      if (absent.has(path) || deleted.has(path)) {
        throw notFound(path, "scandir");
      }

      throw missingPath(path, "readdir");
    }

    /*
     * A directory may exist in the map only because a child path was learned
     * (for example ensureDirectory() while hydrating a file). Its listing is
     * partial until readdir hydration completes; returning it would hide
     * sibling files from workspace tools such as Tailwind's scanner.
     */
    if (!hydratedDirectories.has(path)) {
      throw missingPath(path, "readdir");
    }

    return [...entries].sort();
  }

  function statOf(path: string): RuntimeStats {
    if (broker != null) {
      const stat = broker.stat(path);

      if (stat == null) {
        throw notFound(path);
      }

      return new RuntimeStats((stat.type & DIRECTORY) !== 0, stat);
    }

    const stat = stats.get(path);

    if (stat != null) {
      return new RuntimeStats((stat.type & DIRECTORY) !== 0, stat);
    }

    if (files.has(path)) {
      return new RuntimeStats(false, undefined, files.get(path)?.length ?? 0);
    }

    if (directories.has(path)) {
      return new RuntimeStats(true);
    }

    if (absent.has(path) || deleted.has(path)) {
      throw notFound(path);
    }

    throw missingPath(path, "stat");
  }

  function statSync(pathLike: PathLike): RuntimeStats {
    return statOf(resolvePath(pathLike));
  }

  function readFileSync(
    pathLike: PathLike,
    options?: string | { encoding?: string | null } | null,
  ): string | Buffer {
    const path = resolvePath(pathLike);

    if (broker != null) {
      const bytes = broker.readFile(path);
      const encoding = encodingOf(options);

      return encoding == null ? toBuffer(bytes) : toBuffer(bytes).toString(encoding);
    }

    const bytes = files.get(path);

    if (bytes == null) {
      if (absent.has(path) || deleted.has(path) || directories.has(path)) {
        throw pathError(directories.has(path) ? "EISDIR" : "ENOENT", "open", path);
      }

      throw missingPath(path, "read");
    }

    const encoding = encodingOf(options);

    return encoding == null ? toBuffer(bytes) : toBuffer(bytes).toString(encoding);
  }

  function writeFileSync(
    pathLike: PathLike,
    data: string | Uint8Array,
    options?: string | { encoding?: string | null } | null,
  ): void {
    const path = resolvePath(pathLike);
    assertWritable(path, "open");
    const encoding = encodingOf(options);
    const bytes = encodeData(data, encoding);

    if (broker != null) {
      broker.writeFile(path, bytes);
      return;
    }

    learnFile(path, bytes);
    deleted.delete(path);
    overlay.push({ kind: "write", path, bytes });
    markChanged(path);
  }

  function existsSync(pathLike: PathLike): boolean {
    const path = resolvePath(pathLike);

    if (broker != null) {
      try {
        return broker.stat(path) != null;
      } catch {
        return false;
      }
    }

    if (deleted.has(path) || absent.has(path)) {
      return false;
    }

    if (files.has(path) || stats.has(path) || directories.has(path)) {
      return true;
    }

    throw missingPath(path, "stat");
  }

  function mkdirSync(
    pathLike: PathLike,
    options?: { recursive?: boolean; mode?: number } | number,
  ): void {
    const path = resolvePath(pathLike);
    assertWritable(path, "mkdir");
    const recursive = typeof options === "object" && options?.recursive === true;

    if (broker != null) {
      broker.createDirectory(path, recursive);
      return;
    }

    if (files.has(path)) {
      throw pathError("EEXIST", "mkdir", path);
    }

    if (recursive) {
      ensureDirectory(path);
      hydratedDirectories.add(path);
      overlay.push({ kind: "mkdir", path });
      return;
    }

    const parent = dirname(path);

    if (parent.length > 0 && !directories.has(parent)) {
      if (absent.has(parent) || deleted.has(parent)) {
        throw notFound(parent, "mkdir");
      }

      throw missingPath(parent, "stat");
    }

    if (directories.has(path)) {
      throw pathError("EEXIST", "mkdir", path);
    }

    ensureDirectory(path);
    hydratedDirectories.add(path);
    overlay.push({ kind: "mkdir", path });
  }

  function readdirSync(
    pathLike: PathLike,
    options?: { withFileTypes?: boolean; encoding?: string } | string,
  ): string[] | RuntimeDirent[] {
    const path = resolvePath(pathLike);

    if (broker != null) {
      const entries = broker.readDirectory(path);

      if (typeof options === "object" && options?.withFileTypes === true) {
        return entries.map(
          ([name, type]) => new RuntimeDirent(name, type === DIRECTORY, type !== DIRECTORY),
        );
      }

      return entries.map(([name]) => name);
    }

    const stat = stats.get(path);

    if (stat != null && (stat.type & DIRECTORY) === 0) {
      throw pathError("ENOTDIR", "scandir", path);
    }

    const names = listDirectory(path);

    if (typeof options === "object" && options?.withFileTypes === true) {
      return names.map((name) => {
        const child = path.length === 0 ? name : `${path}/${name}`;
        const stat = stats.get(child);
        const directory = (stat?.type ?? 0) === DIRECTORY;

        return new RuntimeDirent(name, directory, !directory);
      });
    }

    return names;
  }

  function unlinkSync(pathLike: PathLike): void {
    const path = resolvePath(pathLike);
    assertWritable(path, "unlink");

    if (broker != null) {
      broker.deletePath(path, false, "unlink", false);
      return;
    }

    if (directories.has(path)) {
      throw pathError("EISDIR", "unlink", path);
    }

    if (!files.has(path)) {
      if (absent.has(path) || deleted.has(path)) {
        throw notFound(path, "unlink");
      }

      throw missingPath(path, "read");
    }

    files.delete(path);
    stats.delete(path);
    deleted.add(path);
    unlinkFromParent(path);
    overlay.push({ kind: "delete", path, recursive: false });
    markChanged(path);
  }

  function rmdirSync(pathLike: PathLike): void {
    const path = resolvePath(pathLike);
    assertWritable(path, "rmdir");

    if (broker != null) {
      broker.deletePath(path, false, "rmdir", false);
      return;
    }

    if (!directories.has(path)) {
      if (absent.has(path) || deleted.has(path)) {
        throw notFound(path, "rmdir");
      }

      throw missingPath(path, "readdir");
    }

    if ((directories.get(path)?.size ?? 0) > 0) {
      throw pathError("ENOTEMPTY", "rmdir", path);
    }

    directories.delete(path);
    stats.delete(path);
    deleted.add(path);
    unlinkFromParent(path);
    overlay.push({ kind: "delete", path, recursive: false });
    markChanged(path);
  }

  function rmSync(pathLike: PathLike, options?: { recursive?: boolean; force?: boolean }): void {
    const path = resolvePath(pathLike);
    assertWritable(path, "rm");

    if (broker != null) {
      broker.deletePath(path, options?.recursive === true, "rm", options?.force === true);
      return;
    }

    if (files.has(path)) {
      unlinkSync(path);
      return;
    }

    if (directories.has(path)) {
      if (!options?.recursive && (directories.get(path)?.size ?? 0) > 0) {
        throw pathError("ENOTEMPTY", "rm", path);
      }

      removeSubtree(path);
      deleted.add(path);
      overlay.push({
        kind: "delete",
        path,
        recursive: options?.recursive === true,
      });
      markChanged(path);
      return;
    }

    if (absent.has(path) || deleted.has(path)) {
      if (options?.force) {
        return;
      }

      throw notFound(path, "rm");
    }

    throw missingPath(path, "read");
  }

  function renameSync(fromLike: PathLike, toLike: PathLike): void {
    const from = resolvePath(fromLike);
    const to = resolvePath(toLike);
    assertWritable(to, "rename");

    if (broker != null) {
      broker.rename(from, to);
      return;
    }

    const bytes = files.get(from);

    if (bytes != null) {
      learnFile(to, bytes, stats.get(from));
      files.delete(from);
      stats.delete(from);
      unlinkFromParent(from);
      overlay.push({ kind: "rename", from, to });
      markChanged(from, to);
      return;
    }

    if (directories.has(from)) {
      directories.set(to, directories.get(from) ?? new Set());
      directories.delete(from);
      unlinkFromParent(from);
      ensureDirectory(dirname(to));
      overlay.push({ kind: "rename", from, to });
      markChanged(from, to);
      return;
    }

    if (absent.has(from) || deleted.has(from)) {
      throw notFound(from, "rename");
    }

    throw missingPath(from, "read");
  }

  function copyFileSync(fromLike: PathLike, toLike: PathLike): void {
    const from = resolvePath(fromLike);
    const to = resolvePath(toLike);
    assertWritable(to, "copyfile");

    if (broker != null) {
      broker.copy(from, to);
      return;
    }

    const bytes = files.get(from);

    if (bytes == null) {
      if (absent.has(from) || deleted.has(from)) {
        throw notFound(from, "copyfile");
      }

      throw missingPath(from, "read");
    }

    writeFileSync(to, new Uint8Array(bytes));
  }

  function realpathSync(pathLike: PathLike): string {
    const path = resolvePath(pathLike);

    if (broker != null) {
      if (broker.stat(path) == null) {
        throw notFound(path, "realpath");
      }

      return path;
    }

    if (!files.has(path) && !directories.has(path)) {
      if (absent.has(path) || deleted.has(path)) {
        throw notFound(path, "realpath");
      }

      throw missingPath(path, "stat");
    }

    return path;
  }

  function accessSync(pathLike: PathLike, mode = constants.F_OK): void {
    const path = resolvePath(pathLike);

    if (!writable && (mode & (constants.W_OK | constants.X_OK)) !== 0) {
      throw pathError("EACCES", "access", path);
    }

    if (broker != null) {
      if (broker.stat(path) == null) {
        throw notFound(path, "access");
      }

      return;
    }

    if (files.has(path) || directories.has(path)) {
      return;
    }

    if (absent.has(path) || deleted.has(path)) {
      throw notFound(path, "access");
    }

    throw missingPath(path, "stat");
  }

  function mkdtempSync(prefixLike: PathLike): string {
    const prefix = resolvePath(prefixLike);
    assertWritable(prefix, "mkdtemp");

    if (broker != null) {
      for (let attempt = 0; attempt < 16; attempt += 1) {
        const suffix = Math.random().toString(36).slice(2, 8);
        const path = `${prefix}${suffix}`;

        try {
          broker.createDirectory(path, false);
          return path;
        } catch (error) {
          if ((error as { code?: unknown }).code === "EEXIST") {
            continue;
          }

          throw error;
        }
      }

      throw pathError("EEXIST", "mkdtemp", prefix);
    }

    const suffix = Math.random().toString(36).slice(2, 8);
    const path = `${prefix}${suffix}`;

    ensureDirectory(path);
    overlay.push({ kind: "mkdir", path });

    return path;
  }

  function openSync(pathLike: PathLike, flags: string | number, _mode?: number): number {
    const path = resolvePath(pathLike);
    const flag = typeof flags === "number" ? "r" : flags;
    const writing = /[wa]/.test(flag) || flag.includes("+");
    const appending = flag.includes("a");

    if (writing) {
      assertWritable(path, "open");
    }

    if (broker != null) {
      const stat = broker.stat(path);

      if (stat != null && (stat.type & DIRECTORY) !== 0) {
        throw pathError("EISDIR", "open", path);
      }

      if (stat == null && !writing) {
        throw notFound(path, "open");
      }

      const truncating = writing && /w/.test(flag);
      const content =
        stat != null && !truncating ? new Uint8Array(broker.readFile(path)) : new Uint8Array(0);

      if (truncating) {
        broker.writeFile(path, new Uint8Array(0));
      }

      const descriptor = nextDescriptor++;

      descriptors.set(descriptor, {
        path,
        position: appending ? content.length : 0,
        flags: flag,
        content,
      });

      return descriptor;
    }

    const exists = files.has(path) || directories.has(path);

    if (!exists && !writing) {
      if (absent.has(path) || deleted.has(path)) {
        throw notFound(path, "open");
      }

      throw missingPath(path, "read");
    }

    if (directories.has(path)) {
      throw pathError("EISDIR", "open", path);
    }

    const content = exists ? new Uint8Array(files.get(path) ?? []) : new Uint8Array(0);
    const descriptor = nextDescriptor++;

    descriptors.set(descriptor, {
      path,
      position: appending ? content.length : 0,
      flags: flag,
      content: new Uint8Array(content),
    });

    return descriptor;
  }

  function closeSync(fd: number): void {
    const entry = descriptors.get(fd);

    if (entry == null) {
      return;
    }

    if (/[wa+]/.test(entry.flags)) {
      writeFileSync(entry.path, entry.content);
    }

    descriptors.delete(fd);
  }

  function readSync(
    fd: number,
    buffer: Uint8Array,
    offset: number,
    length: number,
    position: number | null,
  ): number {
    const entry = descriptors.get(fd);

    if (entry == null) {
      throw new Error("EBADF: bad file descriptor, read");
    }

    const start = position ?? entry.position;
    const count = Math.min(length, entry.content.length - start);

    if (count <= 0) {
      return 0;
    }

    buffer.set(entry.content.subarray(start, start + count), offset);

    if (position == null) {
      entry.position += count;
    }

    return count;
  }

  function writeSync(
    fd: number,
    buffer: Uint8Array | string,
    offset?: number,
    length?: number,
    position?: number | null,
  ): number {
    const entry = descriptors.get(fd);

    if (entry == null) {
      throw new Error("EBADF: bad file descriptor, write");
    }

    assertWritable(entry.path, "write");

    const data = typeof buffer === "string" ? encodeData(buffer) : buffer;
    const start = typeof buffer === "string" ? 0 : (offset ?? 0);
    const count = typeof buffer === "string" ? data.length : (length ?? data.length - start);
    const at = position ?? entry.position;
    const end = at + count;

    if (end > entry.content.length) {
      const next = new Uint8Array(end);
      next.set(entry.content);
      entry.content = next;
    }

    entry.content.set(data.subarray(start, start + count), at);

    if (position == null) {
      entry.position = end;
    }

    return count;
  }

  function ftruncateSync(fd: number, length = 0): void {
    const entry = descriptors.get(fd);

    if (entry == null) {
      throw new Error("EBADF: bad file descriptor, ftruncate");
    }

    assertWritable(entry.path, "ftruncate");

    const next = new Uint8Array(length);
    next.set(entry.content.subarray(0, Math.min(length, entry.content.length)));
    entry.content = next;
  }

  function fstatSync(fd: number): RuntimeStats {
    const entry = descriptors.get(fd);

    if (entry == null) {
      throw new Error("EBADF: bad file descriptor, fstat");
    }

    if (broker != null) {
      return new RuntimeStats(false, broker.stat(entry.path), entry.content.length);
    }

    return new RuntimeStats(false, stats.get(entry.path), entry.content.length);
  }

  function createReadStream(pathLike: PathLike): unknown {
    const path = resolvePath(pathLike);
    let bytes: Uint8Array | undefined;

    if (broker != null) {
      bytes = broker.readFile(path);
    } else {
      bytes = files.get(path);

      if (bytes == null) {
        if (absent.has(path) || deleted.has(path)) {
          throw notFound(path, "open");
        }

        throw missingPath(path, "read");
      }
    }

    let offset = 0;

    const stream = {
      on(event: string, listener: (...args: unknown[]) => void) {
        if (event === "data") {
          while (offset < bytes.length) {
            listener(toBuffer(bytes.subarray(offset, offset + 65536)));
            offset += 65536;
          }
        }

        if (event === "end") {
          listener();
        }

        return stream;
      },
      once(event: string, listener: (...args: unknown[]) => void) {
        return stream.on(event, listener);
      },
      pipe(destination: { write: (chunk: Uint8Array) => void }) {
        destination.write(bytes);
        return destination;
      },
      destroy() {},
      close() {},
    };

    return stream;
  }

  function createWriteStream(pathLike: PathLike): unknown {
    const path = resolvePath(pathLike);
    assertWritable(path, "open");
    const chunks: Uint8Array[] = [];

    const stream = {
      write(chunk: string | Uint8Array) {
        chunks.push(encodeData(chunk));
        return true;
      },
      end(chunk?: string | Uint8Array) {
        if (chunk != null) {
          chunks.push(encodeData(chunk));
        }

        writeFileSync(path, Buffer.concat(chunks.map((item) => toBuffer(item))));
      },
      on() {
        return stream;
      },
      once() {
        return stream;
      },
      emit() {
        return false;
      },
      destroy() {},
      close() {},
    };

    return stream;
  }

  const promises = {
    async readFile(
      pathLike: PathLike,
      options?: string | { encoding?: string | null } | null,
    ): Promise<string | Buffer> {
      const path = resolvePath(pathLike);

      if (broker != null) {
        const bytes = broker.readFile(path);
        const encoding = encodingOf(options);

        return encoding == null ? toBuffer(bytes) : toBuffer(bytes).toString(encoding);
      }

      const cached = files.get(path);
      const bytes = cached ?? (await reader.readBytes(path));

      if (bytes == null) {
        throw notFound(path, "open");
      }

      if (cached == null) {
        learnFile(path, bytes);
      }

      const encoding = encodingOf(options);

      return encoding == null ? toBuffer(bytes) : toBuffer(bytes).toString(encoding);
    },

    async writeFile(
      pathLike: PathLike,
      data: string | Uint8Array,
      options?: string | { encoding?: string | null } | null,
    ): Promise<void> {
      const path = resolvePath(pathLike);
      assertWritable(path, "open");
      const bytes = encodeData(data, encodingOf(options));

      if (broker != null) {
        broker.writeFile(path, bytes);
        return;
      }

      discardOverlayFor(path);
      await reader.writeFile(path, bytes);
      learnFile(path, bytes);
      markChanged(path);
    },

    async appendFile(
      pathLike: PathLike,
      data: string | Uint8Array,
      options?: string | { encoding?: string | null } | null,
    ): Promise<void> {
      const path = resolvePath(pathLike);
      assertWritable(path, "open");
      const next = encodeData(data, encodingOf(options));

      if (broker != null) {
        let existing: Uint8Array | undefined;

        try {
          existing = broker.readFile(path);
        } catch (error) {
          if ((error as { code?: unknown }).code !== "ENOENT") {
            throw error;
          }
        }

        const joined = new Uint8Array((existing?.length ?? 0) + next.length);

        if (existing != null) {
          joined.set(existing);
        }

        joined.set(next, existing?.length ?? 0);
        broker.writeFile(path, joined);
        return;
      }

      const existing = files.get(path) ?? (await reader.readBytes(path));

      const joined = new Uint8Array((existing?.length ?? 0) + next.length);
      if (existing != null) {
        joined.set(existing);
      }
      joined.set(next, existing?.length ?? 0);

      discardOverlayFor(path);
      await reader.writeFile(path, joined);
      learnFile(path, joined);
      markChanged(path);
    },

    async stat(pathLike: PathLike): Promise<RuntimeStats> {
      const path = resolvePath(pathLike);

      if (broker != null) {
        const stat = broker.stat(path);

        if (stat == null) {
          throw notFound(path);
        }

        return new RuntimeStats((stat.type & DIRECTORY) !== 0, stat);
      }

      if (files.has(path) || stats.has(path) || directories.has(path)) {
        return statOf(path);
      }

      const stat = await reader.stat(path);

      if (stat == null) {
        throw notFound(path);
      }

      stats.set(path, stat);

      if ((stat.type & DIRECTORY) !== 0) {
        ensureDirectory(path);
      }

      return new RuntimeStats((stat.type & DIRECTORY) !== 0, stat);
    },

    async lstat(pathLike: PathLike): Promise<RuntimeStats> {
      /*
       * Do not use `this`: callback adapters pass this method unbound.
       */
      return promises.stat(pathLike);
    },

    async readdir(
      pathLike: PathLike,
      options?: { withFileTypes?: boolean } | string,
    ): Promise<string[] | RuntimeDirent[]> {
      const path = resolvePath(pathLike);

      if (broker != null) {
        return readdirSync(path, options);
      }

      if (!hydratedDirectories.has(path)) {
        const entries = await reader.readDirectory(path);

        if (entries == null) {
          /*
           * The directory may exist only in the unflushed sync overlay
           * (for example after writeFileSync("new-dir/file.txt")).
           */
          if (!directories.has(path)) {
            throw notFound(path, "scandir");
          }

          hydratedDirectories.add(path);
        } else {
          learnDirectory(path, entries);
        }
      }

      return readdirSync(path, options);
    },

    async mkdir(pathLike: PathLike, options?: { recursive?: boolean } | number): Promise<void> {
      const path = resolvePath(pathLike);
      assertWritable(path, "mkdir");

      if (broker != null) {
        broker.createDirectory(path, typeof options === "object" && options?.recursive === true);
        return;
      }

      discardOverlayFor(path);
      await reader.createDirectory(path);
      ensureDirectory(path);
      hydratedDirectories.add(path);
    },

    async unlink(pathLike: PathLike): Promise<void> {
      const path = resolvePath(pathLike);
      assertWritable(path, "unlink");

      if (broker != null) {
        broker.deletePath(path, false, "unlink", false);
        return;
      }

      discardOverlayFor(path);
      await reader.deletePath(path, false);
      files.delete(path);
      stats.delete(path);
      unlinkFromParent(path);
      markChanged(path);
    },

    async rmdir(pathLike: PathLike): Promise<void> {
      const path = resolvePath(pathLike);
      assertWritable(path, "rmdir");

      if (broker != null) {
        broker.deletePath(path, false, "rmdir", false);
        return;
      }

      discardOverlayFor(path);
      await reader.deletePath(path, false);
      removeSubtree(path);
      markChanged(path);
    },

    async rm(
      pathLike: PathLike,
      options?: { recursive?: boolean; force?: boolean },
    ): Promise<void> {
      const path = resolvePath(pathLike);
      assertWritable(path, "rm");

      if (broker != null) {
        broker.deletePath(path, options?.recursive === true, "rm", options?.force === true);
        return;
      }

      discardOverlayFor(path);

      try {
        await reader.deletePath(path, options?.recursive === true);
      } catch (error) {
        if (options?.force !== true) {
          throw error;
        }
      }

      removeSubtree(path);
      markChanged(path);
    },

    async rename(fromLike: PathLike, toLike: PathLike): Promise<void> {
      const from = resolvePath(fromLike);
      const to = resolvePath(toLike);
      assertWritable(to, "rename");

      if (broker != null) {
        broker.rename(from, to);
        return;
      }

      const cached = files.get(from);

      /*
       * A file written earlier in this run may not be on disk yet.
       */
      if (cached != null) {
        discardOverlayFor(from, to);
        await reader.writeFile(from, cached);
        await reader.rename(from, to);
        learnFile(to, cached, stats.get(from));
        files.delete(from);
        stats.delete(from);
        unlinkFromParent(from);
        markChanged(from, to);
        return;
      }

      discardOverlayFor(from, to);
      await reader.rename(from, to);
      markChanged(from, to);
    },

    async copyFile(fromLike: PathLike, toLike: PathLike): Promise<void> {
      const from = resolvePath(fromLike);
      const to = resolvePath(toLike);
      assertWritable(to, "copyfile");

      if (broker != null) {
        broker.copy(from, to);
        return;
      }

      const cached = files.get(from);

      if (cached != null) {
        discardOverlayFor(from, to);
        await reader.writeFile(from, cached);
        await reader.copy(from, to);
        learnFile(to, cached, stats.get(from));
        markChanged(to);
        return;
      }

      discardOverlayFor(to);
      await reader.copy(from, to);
      const bytes = await reader.readBytes(to);

      if (bytes != null) {
        learnFile(to, bytes);
      }

      markChanged(to);
    },

    async access(pathLike: PathLike, mode = constants.F_OK): Promise<void> {
      const path = resolvePath(pathLike);

      if (!writable && (mode & (constants.W_OK | constants.X_OK)) !== 0) {
        throw pathError("EACCES", "access", path);
      }

      if (broker != null) {
        if (broker.stat(path) == null) {
          throw notFound(path, "access");
        }

        return;
      }

      if (files.has(path) || directories.has(path)) {
        return;
      }

      const stat = await reader.stat(path);

      if (stat == null) {
        throw notFound(path, "access");
      }
    },

    async realpath(pathLike: PathLike): Promise<string> {
      const path = resolvePath(pathLike);

      if (broker != null) {
        if (broker.stat(path) == null) {
          throw notFound(path, "realpath");
        }

        return path;
      }

      if (files.has(path) || directories.has(path)) {
        return path;
      }

      const stat = await reader.stat(path);

      if (stat == null) {
        throw notFound(path, "realpath");
      }

      return path;
    },

    async exists(pathLike: PathLike): Promise<boolean> {
      const path = resolvePath(pathLike);

      if (broker != null) {
        try {
          return broker.stat(path) != null;
        } catch {
          return false;
        }
      }

      if (files.has(path) || directories.has(path) || stats.has(path)) {
        return true;
      }

      return (await reader.stat(path)) != null;
    },
  };

  function callback(
    fn: (...args: any[]) => Promise<unknown>,
    args: any[],
    callbackFn: (error: Error | null, result?: any) => void,
  ): void {
    fn(...args).then(
      (result) => queueMicrotask(() => callbackFn(null, result)),
      (error: Error) => queueMicrotask(() => callbackFn(error)),
    );
  }

  const fs: Record<string, unknown> = {
    constants,
    readFileSync,
    writeFileSync,
    existsSync,
    mkdirSync,
    readdirSync,
    statSync,
    lstatSync: statSync,
    unlinkSync,
    rmdirSync,
    rmSync,
    renameSync,
    copyFileSync,
    realpathSync,
    accessSync,
    mkdtempSync,
    openSync,
    closeSync,
    readSync,
    writeSync,
    ftruncateSync,
    fstatSync,
    fsyncSync() {},
    fdatasyncSync() {},
    createReadStream,
    createWriteStream,
    promises,
    readFile(
      pathLike: PathLike,
      optionsOrCallback:
        | string
        | { encoding?: string | null }
        | ((error: Error | null, data?: string | Buffer) => void),
      maybeCallback?: (error: Error | null, data?: string | Buffer) => void,
    ) {
      const callbackFn =
        typeof optionsOrCallback === "function" ? optionsOrCallback : maybeCallback;
      const options = typeof optionsOrCallback === "function" ? undefined : optionsOrCallback;

      callback(
        promises.readFile,
        [pathLike, options],
        callbackFn as (error: Error | null, result?: unknown) => void,
      );
    },
    writeFile(
      pathLike: PathLike,
      data: string | Uint8Array,
      optionsOrCallback: string | { encoding?: string | null } | ((error: Error | null) => void),
      maybeCallback?: (error: Error | null) => void,
    ) {
      const callbackFn =
        typeof optionsOrCallback === "function" ? optionsOrCallback : maybeCallback;
      const options = typeof optionsOrCallback === "function" ? undefined : optionsOrCallback;

      callback(
        promises.writeFile,
        [pathLike, data, options],
        callbackFn as (error: Error | null, result?: unknown) => void,
      );
    },
    stat(pathLike: PathLike, callbackFn: (error: Error | null, stat?: RuntimeStats) => void) {
      callback(promises.stat, [pathLike], callbackFn);
    },
    lstat(pathLike: PathLike, callbackFn: (error: Error | null, stat?: RuntimeStats) => void) {
      callback(promises.lstat, [pathLike], callbackFn);
    },
    readdir(
      pathLike: PathLike,
      optionsOrCallback:
        { withFileTypes?: boolean } | ((error: Error | null, files?: string[]) => void),
      maybeCallback?: (error: Error | null, files?: string[]) => void,
    ) {
      const callbackFn =
        typeof optionsOrCallback === "function" ? optionsOrCallback : maybeCallback;
      const options = typeof optionsOrCallback === "function" ? undefined : optionsOrCallback;

      callback(
        promises.readdir,
        [pathLike, options],
        callbackFn as (error: Error | null, result?: unknown) => void,
      );
    },
    mkdir(
      pathLike: PathLike,
      optionsOrCallback: { recursive?: boolean } | ((error: Error | null) => void),
      maybeCallback?: (error: Error | null) => void,
    ) {
      const callbackFn =
        typeof optionsOrCallback === "function" ? optionsOrCallback : maybeCallback;
      const options = typeof optionsOrCallback === "function" ? undefined : optionsOrCallback;

      callback(
        promises.mkdir,
        [pathLike, options],
        callbackFn as (error: Error | null, result?: unknown) => void,
      );
    },
    unlink(pathLike: PathLike, callbackFn: (error: Error | null) => void) {
      callback(promises.unlink, [pathLike], callbackFn);
    },
    rm(
      pathLike: PathLike,
      optionsOrCallback: { recursive?: boolean; force?: boolean } | ((error: Error | null) => void),
      maybeCallback?: (error: Error | null) => void,
    ) {
      const callbackFn =
        typeof optionsOrCallback === "function" ? optionsOrCallback : maybeCallback;
      const options = typeof optionsOrCallback === "function" ? undefined : optionsOrCallback;

      callback(
        promises.rm,
        [pathLike, options],
        callbackFn as (error: Error | null, result?: unknown) => void,
      );
    },
    rename(from: PathLike, to: PathLike, callbackFn: (error: Error | null) => void) {
      callback(promises.rename, [from, to], callbackFn);
    },
    copyFile(from: PathLike, to: PathLike, callbackFn: (error: Error | null) => void) {
      callback(promises.copyFile, [from, to], callbackFn);
    },
    access(
      pathLike: PathLike,
      modeOrCallback: number | ((error: Error | null) => void),
      maybeCallback?: (error: Error | null) => void,
    ) {
      const callbackFn = typeof modeOrCallback === "function" ? modeOrCallback : maybeCallback;

      callback(
        promises.access,
        [pathLike, typeof modeOrCallback === "number" ? modeOrCallback : constants.F_OK],
        callbackFn as (error: Error | null, result?: unknown) => void,
      );
    },
    realpath(pathLike: PathLike, callbackFn: (error: Error | null, resolved?: string) => void) {
      callback(promises.realpath, [pathLike], callbackFn);
    },
    exists(pathLike: PathLike, callbackFn: (exists: boolean) => void) {
      try {
        queueMicrotask(() => callbackFn(existsSync(pathLike)));
      } catch {
        queueMicrotask(() => callbackFn(false));
      }
    },
    watch(_pathLike: PathLike, _options?: unknown, _listener?: unknown) {
      return {
        close() {},
        ref() {
          return this;
        },
        unref() {
          return this;
        },
        on() {
          return this;
        },
        once() {
          return this;
        },
      };
    },
  };

  /*
   * Wait until in-flight workspace operations have settled and the
   * continuation microtasks they queued have run. This is a heuristic, not a
   * full event-loop drain: timers and network requests started by user code
   * are not tracked. It covers the common `void main()` + fs/promises shape.
   */
  async function waitForIdle(): Promise<void> {
    const deadline = Date.now() + 10_000;
    let idleTurns = 0;

    while (Date.now() < deadline) {
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 0);
      });
      await Promise.resolve();

      if (pendingOperations > 0) {
        idleTurns = 0;
        continue;
      }

      idleTurns += 1;

      if (idleTurns >= 2) {
        return;
      }
    }
  }

  async function flush(): Promise<FlushResult> {
    if (broker != null) {
      if (!writable) {
        broker.drainChanges();
        return { applied: 0, errors: [], changed: [] };
      }

      try {
        const drained = broker.drainChanges();
        const byPath = new Map<string, "write" | "delete">();

        for (const change of drained) {
          byPath.set(change.path, change.kind);
        }

        return {
          applied: drained.length,
          errors: [],
          changed: [...byPath.keys()],
          changes: [...byPath.entries()].map(([path, kind]) => ({ path, kind })),
        };
      } catch (error) {
        return {
          applied: 0,
          errors: [error instanceof Error ? error.message : String(error)],
          changed: [],
        };
      }
    }

    if (!writable) {
      overlay.length = 0;
      changedPaths.clear();

      return { applied: 0, errors: [], changed: [] };
    }

    const errors: string[] = [];
    let applied = 0;

    for (const operation of overlay) {
      try {
        if (operation.kind === "write") {
          await reader.writeFile(operation.path, operation.bytes);
        } else if (operation.kind === "mkdir") {
          await reader.createDirectory(operation.path);
        } else if (operation.kind === "delete") {
          await reader.deletePath(operation.path, operation.recursive);
        } else {
          await reader.rename(operation.from, operation.to);
        }

        applied += 1;
      } catch (error) {
        errors.push(
          `${operation.kind} ${"path" in operation ? operation.path : `${operation.from} -> ${operation.to}`}: ` +
            (error instanceof Error ? error.message : String(error)),
        );
      }
    }

    overlay.length = 0;

    const changed = [...changedPaths];

    changedPaths.clear();

    return { applied, errors, changed };
  }

  function takePendingProbes(): Array<{ path: string; operation: Operation }> {
    const probes = [...pendingProbes.entries()].map(([path, operation]) => ({
      path,
      operation,
    }));

    pendingProbes.clear();

    return probes;
  }

  function reset(): void {
    files.clear();
    stats.clear();
    directories.clear();
    hydratedDirectories.clear();
    absent.clear();
    deleted.clear();
    overlay.length = 0;
    changedPaths.clear();
    descriptors.clear();
    pendingProbes.clear();
  }

  return {
    fs,
    promises,
    hydrate,
    takePendingProbes,
    preload,
    waitForIdle,
    flush,
    reset,
  };
}
