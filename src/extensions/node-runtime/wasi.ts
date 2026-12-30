/*
 * Minimal Node-compatible `wasi` module backed by the workspace RuntimeFs.
 *
 * WASI Preview 1 imports are synchronous, which fits fsShim's synchronous
 * cache (and the SAB broker). Preopened directories are mapped onto the
 * workspace root; writes respect the runtime's writable setting. This is
 * enough for wasm32-wasi compilers/scanners that read and write workspace
 * files through Rust std / Emscripten-style libc.
 */

import type { Process } from "almostnode";
import type { RuntimeFs } from "./fsShim.js";

type FsShim = Record<string, any>;

type WasiOptions = {
  version?: "preview1" | "snapshot" | "unstable";
  args?: string[];
  env?: Record<string, string | undefined>;
  preopens?: Record<string, string>;
  returnOnExit?: boolean;
  stdin?: number;
  stdout?: number;
  stderr?: number;
};

type FdEntry =
  | { kind: "stdin" | "stdout" | "stderr" }
  | { kind: "preopen"; guestPath: string }
  | { kind: "dir"; guestPath: string; hostPath: string }
  | {
      kind: "file";
      guestPath: string;
      hostPath: string;
      fsFd: number;
      offset: number;
      flags: number;
      append: boolean;
    };

class WasiExitError extends Error {
  constructor(readonly code: number) {
    super(`WASI exit with code ${code}`);
    this.name = "WasiExitError";
  }
}

const ERRNO = {
  SUCCESS: 0,
  ACCES: 2,
  BADF: 8,
  EXIST: 20,
  FAULT: 21,
  FBIG: 22,
  INVAL: 28,
  IO: 29,
  ISDIR: 31,
  MFILE: 33,
  NAMETOOLONG: 37,
  NFILE: 41,
  NOENT: 44,
  NOMEM: 48,
  NOSPC: 51,
  NOSYS: 52,
  NOTDIR: 54,
  NOTEMPTY: 55,
  NOTSUP: 58,
  PERM: 63,
  PIPE: 64,
  ROFS: 69,
  NOTCAPABLE: 76,
} as const;

const FILETYPE = {
  UNKNOWN: 0,
  BLOCK_DEVICE: 1,
  CHARACTER_DEVICE: 2,
  DIRECTORY: 3,
  REGULAR_FILE: 4,
  SOCKET_DGRAM: 5,
  SOCKET_STREAM: 6,
  SYMBOLIC_LINK: 7,
} as const;

const RIGHTS_ALL = 0x1fffffff;

function normalizePath(value: string): string {
  const segments: string[] = [];

  for (const segment of value.replaceAll("\\", "/").split("/")) {
    if (segment.length === 0 || segment === ".") {
      continue;
    }

    if (segment === "..") {
      segments.pop();
      continue;
    }

    segments.push(segment);
  }

  return segments.join("/");
}

function dirname(path: string): string {
  const normalized = normalizePath(path);
  const index = normalized.lastIndexOf("/");

  return index < 0 ? "" : normalized.slice(0, index);
}

function joinPath(base: string, relative: string): string {
  return normalizePath(base.length === 0 ? relative : `${base}/${relative}`);
}

function errnoForError(error: unknown): number {
  const code =
    error != null && typeof error === "object"
      ? String((error as { code?: unknown }).code ?? "")
      : "";

  switch (code) {
    case "ENOENT":
      return ERRNO.NOENT;
    case "EACCES":
    case "EPERM":
      return ERRNO.ACCES;
    case "EEXIST":
      return ERRNO.EXIST;
    case "ENOTDIR":
      return ERRNO.NOTDIR;
    case "EISDIR":
      return ERRNO.ISDIR;
    case "ENOTEMPTY":
      return ERRNO.NOTEMPTY;
    case "EBADF":
      return ERRNO.BADF;
    case "EINVAL":
      return ERRNO.INVAL;
    case "ENOSPC":
      return ERRNO.NOSPC;
    case "ENAMETOOLONG":
      return ERRNO.NAMETOOLONG;
    case "EROFS":
      return ERRNO.ROFS;
    case "EPIPE":
      return ERRNO.PIPE;
    case "ENOSYS":
      return ERRNO.NOSYS;
    default:
      break;
  }

  const message = error instanceof Error ? error.message : String(error);

  if (/ENOENT|no such file/i.test(message)) return ERRNO.NOENT;
  if (/EACCES|EPERM|permission denied/i.test(message)) return ERRNO.ACCES;
  if (/EISDIR|is a directory/i.test(message)) return ERRNO.ISDIR;
  if (/ENOTDIR|not a directory/i.test(message)) return ERRNO.NOTDIR;
  if (/EEXIST|already exists/i.test(message)) return ERRNO.EXIST;
  if (/ENOTEMPTY|not empty/i.test(message)) return ERRNO.NOTEMPTY;

  return ERRNO.IO;
}

function readCString(view: Uint8Array, pointer: number, length: number): string {
  /*
   * SharedArrayBuffer-backed views are rejected by TextDecoder in browsers
   * ("must not be shared"), so copy the slice before decoding.
   */
  return new TextDecoder().decode(view.slice(pointer, pointer + length));
}

export type WasiConstructor = new (options?: WasiOptions) => {
  wasiImport: Record<string, (...args: number[]) => number>;
  initialize: (instance: WebAssembly.Instance) => void;
  start: (instance: WebAssembly.Instance) => number;
};

export function createWasiModule(
  runtimeFs: RuntimeFs,
  process: Process,
): { WASI: WasiConstructor } {
  const fs = runtimeFs.fs as FsShim;

  class WorkspaceWASI {
    readonly wasiImport: Record<string, (...args: number[]) => number>;
    private readonly options: WasiOptions;
    private readonly fds = new Map<number, FdEntry>();
    private nextFd = 3;
    private memory: WebAssembly.Memory | undefined;
    private instance: WebAssembly.Instance | undefined;

    constructor(options: WasiOptions = {}) {
      this.options = options;
      this.fds.set(0, { kind: "stdin" });
      this.fds.set(1, { kind: "stdout" });
      this.fds.set(2, { kind: "stderr" });

      for (const guestPath of Object.keys(options.preopens ?? {})) {
        this.fds.set(this.nextFd++, {
          kind: "preopen",
          guestPath: guestPath.length === 0 ? "/" : guestPath,
        });
      }

      this.wasiImport = {
        args_get: this.args_get.bind(this),
        args_sizes_get: this.args_sizes_get.bind(this),
        environ_get: this.environ_get.bind(this),
        environ_sizes_get: this.environ_sizes_get.bind(this),
        clock_res_get: this.clock_res_get.bind(this),
        clock_time_get: this.clock_time_get.bind(this),
        fd_advise: this.fd_advise.bind(this),
        fd_allocate: this.fd_allocate.bind(this),
        fd_close: this.fd_close.bind(this),
        fd_datasync: this.fd_datasync.bind(this),
        fd_fdstat_get: this.fd_fdstat_get.bind(this),
        fd_fdstat_set_flags: this.fd_fdstat_set_flags.bind(this),
        fd_fdstat_set_rights: this.ok.bind(this),
        fd_filestat_get: this.fd_filestat_get.bind(this),
        fd_filestat_set_size: this.fd_filestat_set_size.bind(this),
        fd_filestat_set_times: this.ok.bind(this),
        fd_pread: this.fd_pread.bind(this),
        fd_prestat_dir_name: this.fd_prestat_dir_name.bind(this),
        fd_prestat_get: this.fd_prestat_get.bind(this),
        fd_pwrite: this.fd_pwrite.bind(this),
        fd_read: this.fd_read.bind(this),
        fd_readdir: this.fd_readdir.bind(this),
        fd_renumber: this.fd_renumber.bind(this),
        fd_seek: this.fd_seek.bind(this),
        fd_sync: this.fd_datasync.bind(this),
        fd_tell: this.fd_tell.bind(this),
        fd_write: this.fd_write.bind(this),
        path_create_directory: this.path_create_directory.bind(this),
        path_filestat_get: this.path_filestat_get.bind(this),
        path_filestat_set_times: this.ok.bind(this),
        path_link: this.unsupported.bind(this),
        path_open: this.path_open.bind(this),
        path_readlink: this.unsupported.bind(this),
        path_remove_directory: this.path_remove_directory.bind(this),
        path_rename: this.path_rename.bind(this),
        path_symlink: this.unsupported.bind(this),
        path_unlink_file: this.path_unlink_file.bind(this),
        poll_oneoff: this.poll_oneoff.bind(this),
        proc_exit: this.proc_exit.bind(this),
        proc_raise: this.unsupported.bind(this),
        random_get: this.random_get.bind(this),
        sched_yield: this.ok.bind(this),
        sock_accept: this.unsupported.bind(this),
        sock_recv: this.unsupported.bind(this),
        sock_send: this.unsupported.bind(this),
        sock_shutdown: this.unsupported.bind(this),
      } as unknown as Record<string, (...args: number[]) => number>;
    }

    initialize(instance: WebAssembly.Instance): void {
      this.instance = instance;
      this.memory = instance.exports.memory as WebAssembly.Memory;
      const initialize = (instance.exports as Record<string, unknown>)._initialize;

      if (typeof initialize === "function") {
        (initialize as () => void)();
      }
    }

    start(instance: WebAssembly.Instance): number {
      this.instance = instance;
      this.memory = instance.exports.memory as WebAssembly.Memory;
      const start = (instance.exports as Record<string, unknown>)._start;

      if (typeof start !== "function") {
        this.initialize(instance);
        return 0;
      }

      try {
        (start as () => void)();
        return 0;
      } catch (error) {
        if (error instanceof WasiExitError) {
          if (this.options.returnOnExit === true) {
            return error.code;
          }

          return error.code;
        }

        throw error;
      }
    }

    private ok(): number {
      return ERRNO.SUCCESS;
    }

    private unsupported(): number {
      return ERRNO.NOSYS;
    }

    private bytes(): Uint8Array {
      const memory = this.memory;

      if (memory == null) {
        throw new Error("WASI: wasm memory is not initialized.");
      }

      return new Uint8Array(memory.buffer);
    }

    private view(): DataView {
      return new DataView(this.bytes().buffer);
    }

    private writeU32(pointer: number, value: number): void {
      this.view().setUint32(pointer, value >>> 0, true);
    }

    private writeU64(pointer: number, value: number | bigint): void {
      const big = typeof value === "bigint" ? value : BigInt(Math.max(0, Math.trunc(value)));
      const view = this.view();

      view.setUint32(pointer, Number(big & 0xffffffffn), true);
      view.setUint32(pointer + 4, Number((big >> 32n) & 0xffffffffn), true);
    }

    private stdout(): void {
      const scope = globalThis as unknown as { console?: Console };
      void scope;
      void this;
    }

    private writeOutput(fd: 1 | 2, data: Uint8Array): void {
      /* Copy out of shared wasm memory; browsers reject TextDecoder on SAB views. */
      const text = new TextDecoder().decode(data.slice());

      if (fd === 1) {
        process.stdout.write(text);
      } else {
        process.stderr.write(text);
      }
    }

    private preopenForGuestPath(
      guestPath: string,
    ): { guestRoot: string; remainder: string } | undefined {
      const normalized = normalizePath(guestPath);
      let best: { guestRoot: string; remainder: string } | undefined;

      for (const entry of this.fds.values()) {
        if (entry.kind !== "preopen") {
          continue;
        }

        const root = normalizePath(entry.guestPath);

        if (root.length === 0) {
          best = { guestRoot: entry.guestPath, remainder: normalized };
          continue;
        }

        if (normalized === root || normalized.startsWith(`${root}/`)) {
          const remainder = normalized.slice(root.length).replace(/^\/+/, "");

          if (best == null || root.length > normalizePath(best.guestRoot).length) {
            best = { guestRoot: entry.guestPath, remainder };
          }
        }
      }

      return best;
    }

    private guestPathForFd(fd: number, path: string): string {
      if (path.startsWith("/")) {
        return normalizePath(path);
      }

      const entry = this.fds.get(fd);

      if (entry == null) {
        return normalizePath(path);
      }

      if (entry.kind === "preopen" || entry.kind === "dir") {
        return joinPath(entry.guestPath, path);
      }

      if (entry.kind === "file") {
        return joinPath(dirname(entry.guestPath), path);
      }

      return normalizePath(path);
    }

    private resolveGuestPath(fd: number, path: string): string {
      const guestPath = this.guestPathForFd(fd, path);
      const mapped = this.preopenForGuestPath(guestPath);

      if (mapped != null) {
        return normalizePath(mapped.remainder);
      }

      return normalizePath(guestPath);
    }

    private readPath(fd: number, pointer: number, length: number): { guest: string; host: string } {
      const bytes = this.bytes();
      const guest = readCString(bytes, pointer, length);
      const host = this.resolveGuestPath(fd, guest);

      return { guest: this.guestPathForFd(fd, guest), host };
    }

    private tryStat(path: string): any | undefined {
      try {
        return fs.statSync(path);
      } catch (error) {
        if (errnoForError(error) === ERRNO.NOENT || errnoForError(error) === ERRNO.NOTDIR) {
          return undefined;
        }

        throw error;
      }
    }

    private fdstat(fd: number): number {
      const entry = this.fds.get(fd);

      return entry == null ? ERRNO.BADF : ERRNO.SUCCESS;
    }

    args_sizes_get(argcPtr: number, bufSizePtr: number): number {
      try {
        const args = this.options.args ?? process.argv;
        let bytes = 0;

        for (const arg of args) {
          bytes += new TextEncoder().encode(arg).length + 1;
        }

        this.writeU32(argcPtr, args.length);
        this.writeU32(bufSizePtr, bytes);
        return ERRNO.SUCCESS;
      } catch (error) {
        return errnoForError(error);
      }
    }

    args_get(argvPtr: number, bufPtr: number): number {
      try {
        const args = this.options.args ?? process.argv;
        const memory = this.bytes();
        let stringPtr = bufPtr;

        for (let index = 0; index < args.length; index += 1) {
          const bytes = new TextEncoder().encode(args[index]);

          this.writeU32(argvPtr + index * 4, stringPtr);
          memory.set(bytes, stringPtr);
          memory[stringPtr + bytes.length] = 0;
          stringPtr += bytes.length + 1;
        }

        return ERRNO.SUCCESS;
      } catch (error) {
        return errnoForError(error);
      }
    }

    environ_sizes_get(countPtr: number, bufSizePtr: number): number {
      try {
        const entries = Object.entries(this.options.env ?? process.env).filter(
          (entry): entry is [string, string] => typeof entry[1] === "string",
        );
        let bytes = 0;

        for (const [key, value] of entries) {
          bytes += new TextEncoder().encode(`${key}=${value}`).length + 1;
        }

        this.writeU32(countPtr, entries.length);
        this.writeU32(bufSizePtr, bytes);
        return ERRNO.SUCCESS;
      } catch (error) {
        return errnoForError(error);
      }
    }

    environ_get(environPtr: number, bufPtr: number): number {
      try {
        const entries = Object.entries(this.options.env ?? process.env).filter(
          (entry): entry is [string, string] => typeof entry[1] === "string",
        );
        const memory = this.bytes();
        let stringPtr = bufPtr;

        for (let index = 0; index < entries.length; index += 1) {
          const bytes = new TextEncoder().encode(`${entries[index][0]}=${entries[index][1]}`);

          this.writeU32(environPtr + index * 4, stringPtr);
          memory.set(bytes, stringPtr);
          memory[stringPtr + bytes.length] = 0;
          stringPtr += bytes.length + 1;
        }

        return ERRNO.SUCCESS;
      } catch (error) {
        return errnoForError(error);
      }
    }

    clock_res_get(_clockId: number, resolutionPtr: number): number {
      try {
        this.writeU64(resolutionPtr, 1000000n);
        return ERRNO.SUCCESS;
      } catch (error) {
        return errnoForError(error);
      }
    }

    clock_time_get(_clockId: number, _precision: bigint, timePtr: number): number {
      try {
        this.writeU64(timePtr, BigInt(Math.floor(Date.now() * 1e6)));
        return ERRNO.SUCCESS;
      } catch (error) {
        return errnoForError(error);
      }
    }

    random_get(bufPtr: number, bufLen: number): number {
      try {
        const memory = this.bytes();
        /*
         * Web Crypto rejects SharedArrayBuffer-backed views in browsers, and
         * NAPI-RS wasm instances use shared memory. Fill a temporary buffer and
         * copy it into wasm memory.
         */
        let offset = 0;

        while (offset < bufLen) {
          const chunk = new Uint8Array(Math.min(bufLen - offset, 65536));
          crypto.getRandomValues(chunk);
          memory.set(chunk, bufPtr + offset);
          offset += chunk.length;
        }

        return ERRNO.SUCCESS;
      } catch (error) {
        return errnoForError(error);
      }
    }

    fd_write(fd: number, iovsPtr: number, iovsLen: number, nwrittenPtr: number): number {
      try {
        const entry = this.fds.get(fd);

        if (entry == null) {
          return ERRNO.BADF;
        }

        const memory = this.bytes();
        const view = this.view();
        let written = 0;

        for (let index = 0; index < iovsLen; index += 1) {
          const iov = iovsPtr + index * 8;
          const ptr = view.getUint32(iov, true);
          const len = view.getUint32(iov + 4, true);
          const chunk = memory.subarray(ptr, ptr + len);

          if (entry.kind === "stdout" || entry.kind === "stderr") {
            this.writeOutput(entry.kind === "stdout" ? 1 : 2, chunk);
            written += len;
            continue;
          }

          if (entry.kind === "file") {
            const count = fs.writeSync(
              entry.fsFd,
              memory,
              ptr,
              len,
              entry.append ? null : entry.offset,
            ) as number;

            entry.offset = entry.append
              ? (fs.fstatSync(entry.fsFd).size as number)
              : entry.offset + count;
            written += count;
            continue;
          }

          return ERRNO.BADF;
        }

        this.writeU32(nwrittenPtr, written);
        return ERRNO.SUCCESS;
      } catch (error) {
        return errnoForError(error);
      }
    }

    fd_read(fd: number, iovsPtr: number, iovsLen: number, nreadPtr: number): number {
      try {
        const entry = this.fds.get(fd);

        if (entry == null) {
          return ERRNO.BADF;
        }

        if (entry.kind === "stdin") {
          this.writeU32(nreadPtr, 0);
          return ERRNO.SUCCESS;
        }

        if (entry.kind !== "file") {
          return ERRNO.BADF;
        }

        const memory = this.bytes();
        const view = this.view();
        let read = 0;

        for (let index = 0; index < iovsLen; index += 1) {
          const iov = iovsPtr + index * 8;
          const ptr = view.getUint32(iov, true);
          const len = view.getUint32(iov + 4, true);
          const chunk = memory.subarray(ptr, ptr + len);
          const count = fs.readSync(entry.fsFd, chunk, 0, len, entry.offset) as number;

          entry.offset += count;
          read += count;

          if (count < len) {
            break;
          }
        }

        this.writeU32(nreadPtr, read);
        return ERRNO.SUCCESS;
      } catch (error) {
        return errnoForError(error);
      }
    }

    fd_pread(
      fd: number,
      iovsPtr: number,
      iovsLen: number,
      offset: bigint,
      nreadPtr: number,
    ): number {
      const entry = this.fds.get(fd);

      if (entry == null || entry.kind !== "file") {
        return ERRNO.BADF;
      }

      const previous = entry.offset;

      entry.offset = Number(offset);
      const result = this.fd_read(fd, iovsPtr, iovsLen, nreadPtr);

      entry.offset = previous;
      return result;
    }

    fd_pwrite(
      fd: number,
      iovsPtr: number,
      iovsLen: number,
      offset: bigint,
      nwrittenPtr: number,
    ): number {
      const entry = this.fds.get(fd);

      if (entry == null || entry.kind !== "file") {
        return ERRNO.BADF;
      }

      const previous = entry.offset;
      const append = entry.append;

      entry.offset = Number(offset);
      entry.append = false;
      const result = this.fd_write(fd, iovsPtr, iovsLen, nwrittenPtr);

      entry.offset = previous;
      entry.append = append;
      return result;
    }

    fd_close(fd: number): number {
      try {
        const entry = this.fds.get(fd);

        if (entry == null) {
          return ERRNO.BADF;
        }

        if (entry.kind === "file") {
          fs.closeSync(entry.fsFd);
        }

        this.fds.delete(fd);
        return ERRNO.SUCCESS;
      } catch (error) {
        return errnoForError(error);
      }
    }

    fd_seek(fd: number, offset: bigint, whence: number, newOffsetPtr: number): number {
      try {
        const entry = this.fds.get(fd);

        if (entry == null || entry.kind !== "file") {
          return ERRNO.BADF;
        }

        const delta = Number(offset);

        if (whence === 0) {
          entry.offset = delta;
        } else if (whence === 1) {
          entry.offset += delta;
        } else if (whence === 2) {
          entry.offset = (fs.fstatSync(entry.fsFd).size as number) + delta;
        } else {
          return ERRNO.INVAL;
        }

        if (entry.offset < 0) {
          entry.offset = 0;
          return ERRNO.INVAL;
        }

        this.writeU64(newOffsetPtr, entry.offset);
        return ERRNO.SUCCESS;
      } catch (error) {
        return errnoForError(error);
      }
    }

    fd_tell(fd: number, offsetPtr: number): number {
      try {
        const entry = this.fds.get(fd);

        if (entry == null) {
          return ERRNO.BADF;
        }

        this.writeU64(offsetPtr, entry.kind === "file" ? entry.offset : 0);
        return ERRNO.SUCCESS;
      } catch (error) {
        return errnoForError(error);
      }
    }

    fd_advise(): number {
      return ERRNO.SUCCESS;
    }

    fd_allocate(): number {
      return ERRNO.SUCCESS;
    }

    fd_datasync(fd: number): number {
      const entry = this.fds.get(fd);

      if (entry == null) {
        return ERRNO.BADF;
      }

      return ERRNO.SUCCESS;
    }

    fd_fdstat_get(fd: number, statPtr: number): number {
      try {
        const entry = this.fds.get(fd);

        if (entry == null) {
          return ERRNO.BADF;
        }

        const fileType =
          entry.kind === "stdin" || entry.kind === "stdout" || entry.kind === "stderr"
            ? FILETYPE.CHARACTER_DEVICE
            : entry.kind === "file"
              ? FILETYPE.REGULAR_FILE
              : FILETYPE.DIRECTORY;
        const view = this.view();

        view.setUint8(statPtr, fileType);
        view.setUint16(statPtr + 2, entry.kind === "file" ? entry.flags : 0, true);
        this.writeU64(statPtr + 8, RIGHTS_ALL);
        this.writeU64(statPtr + 16, RIGHTS_ALL);
        return ERRNO.SUCCESS;
      } catch (error) {
        return errnoForError(error);
      }
    }

    fd_fdstat_set_flags(fd: number, flags: number): number {
      const entry = this.fds.get(fd);

      if (entry == null) {
        return ERRNO.BADF;
      }

      if (entry.kind === "file") {
        entry.flags = flags;
        entry.append = (flags & 1) !== 0;
      }

      return ERRNO.SUCCESS;
    }

    private writeFilestat(pointer: number, stat: any, fileType: number): void {
      const view = this.view();
      const size = typeof stat?.size === "number" ? stat.size : 0;
      const mtime = typeof stat?.mtimeMs === "number" ? stat.mtimeMs : Date.now();
      const mtimeNs = BigInt(Math.floor(mtime)) * 1000000n;

      view.setBigUint64(pointer, 0n, true);
      view.setBigUint64(pointer + 8, 1n, true);
      view.setUint8(pointer + 16, fileType);
      view.setBigUint64(pointer + 24, 1n, true);
      view.setBigUint64(pointer + 32, BigInt(size), true);
      view.setBigUint64(pointer + 40, mtimeNs, true);
      view.setBigUint64(pointer + 48, mtimeNs, true);
      view.setBigUint64(pointer + 56, mtimeNs, true);
    }

    fd_filestat_get(fd: number, statPtr: number): number {
      try {
        const entry = this.fds.get(fd);

        if (entry == null) {
          return ERRNO.BADF;
        }

        if (entry.kind === "stdin" || entry.kind === "stdout" || entry.kind === "stderr") {
          this.writeFilestat(statPtr, undefined, FILETYPE.CHARACTER_DEVICE);
          return ERRNO.SUCCESS;
        }

        if (entry.kind === "file") {
          const stat = fs.fstatSync(entry.fsFd);
          this.writeFilestat(
            statPtr,
            { size: stat.size, mtimeMs: stat.mtimeMs },
            FILETYPE.REGULAR_FILE,
          );
          return ERRNO.SUCCESS;
        }

        const stat = this.tryStat(entry.kind === "dir" ? entry.hostPath : "");

        this.writeFilestat(statPtr, stat, FILETYPE.DIRECTORY);
        return ERRNO.SUCCESS;
      } catch (error) {
        return errnoForError(error);
      }
    }

    fd_filestat_set_size(fd: number, size: bigint): number {
      try {
        const entry = this.fds.get(fd);

        if (entry == null || entry.kind !== "file") {
          return ERRNO.BADF;
        }

        fs.ftruncateSync(entry.fsFd, Number(size));
        return ERRNO.SUCCESS;
      } catch (error) {
        return errnoForError(error);
      }
    }

    fd_prestat_get(fd: number, statPtr: number): number {
      try {
        const entry = this.fds.get(fd);

        if (entry == null || entry.kind !== "preopen") {
          return ERRNO.BADF;
        }

        const name = entry.guestPath.length > 0 ? entry.guestPath : "/";
        const nameBytes = new TextEncoder().encode(name);

        this.writeU32(statPtr, 0);
        this.writeU32(statPtr + 4, nameBytes.length);
        return ERRNO.SUCCESS;
      } catch (error) {
        return errnoForError(error);
      }
    }

    fd_prestat_dir_name(fd: number, pathPtr: number, pathLen: number): number {
      try {
        const entry = this.fds.get(fd);

        if (entry == null || entry.kind !== "preopen") {
          return ERRNO.BADF;
        }

        const name = entry.guestPath.length > 0 ? entry.guestPath : "/";
        const nameBytes = new TextEncoder().encode(name);
        const memory = this.bytes();
        const count = Math.min(pathLen, nameBytes.length);

        memory.set(nameBytes.subarray(0, count), pathPtr);
        return ERRNO.SUCCESS;
      } catch (error) {
        return errnoForError(error);
      }
    }

    fd_readdir(
      fd: number,
      bufPtr: number,
      bufLen: number,
      cookie: bigint,
      bufUsedPtr: number,
    ): number {
      try {
        const entry = this.fds.get(fd);

        if (entry == null || (entry.kind !== "dir" && entry.kind !== "preopen")) {
          return ERRNO.BADF;
        }

        const hostPath = entry.kind === "dir" ? entry.hostPath : "";
        const rawEntries = (fs.readdirSync(hostPath, { withFileTypes: true }) ?? []) as Array<{
          name: string;
          isDirectory: () => boolean;
        }>;

        const entries = [
          { name: ".", type: FILETYPE.DIRECTORY },
          { name: "..", type: FILETYPE.DIRECTORY },
          ...rawEntries.map((item) => ({
            name: item.name,
            type: item.isDirectory() ? FILETYPE.DIRECTORY : FILETYPE.REGULAR_FILE,
          })),
        ];
        const chunks: Uint8Array[] = [];
        let offset = 0;

        for (const item of entries) {
          const nameBytes = new TextEncoder().encode(item.name);
          const record = new Uint8Array(24 + nameBytes.length);
          const view = new DataView(record.buffer);

          offset += record.length;
          view.setBigUint64(0, BigInt(offset), true);
          view.setBigUint64(8, 1n, true);
          view.setUint32(16, nameBytes.length, true);
          view.setUint8(20, item.type);
          record.set(nameBytes, 24);
          chunks.push(record);
        }

        const memory = this.bytes();
        const start = Number(cookie);
        let write = 0;
        let cursor = 0;

        for (const chunk of chunks) {
          const chunkStart = cursor;
          const chunkEnd = cursor + chunk.length;

          cursor = chunkEnd;

          if (chunkEnd <= start) {
            continue;
          }

          const from = Math.max(0, start - chunkStart);
          const available = Math.min(chunk.length - from, bufLen - write);

          if (available <= 0) {
            break;
          }

          memory.set(chunk.subarray(from, from + available), bufPtr + write);
          write += available;

          if (write >= bufLen) {
            break;
          }
        }

        this.writeU32(bufUsedPtr, write);
        return ERRNO.SUCCESS;
      } catch (error) {
        return errnoForError(error);
      }
    }

    fd_renumber(from: number, to: number): number {
      const entry = this.fds.get(from);

      if (entry == null) {
        return ERRNO.BADF;
      }

      this.fds.delete(from);
      this.fds.set(to, entry);
      return ERRNO.SUCCESS;
    }

    path_open(
      dirFd: number,
      _dirFlags: number,
      pathPtr: number,
      pathLen: number,
      oflags: number,
      rightsBase: bigint,
      _rightsInheriting: bigint,
      fdflags: number,
      openedFdPtr: number,
    ): number {
      try {
        const { guest, host } = this.readPath(dirFd, pathPtr, pathLen);
        const stat = this.tryStat(host);
        const create = (oflags & 1) !== 0;
        const directory = (oflags & 2) !== 0;
        const exclusive = (oflags & 4) !== 0;
        const truncate = (oflags & 8) !== 0;
        const append = (fdflags & 1) !== 0;

        if (stat != null && exclusive && create) {
          return ERRNO.EXIST;
        }

        if (stat != null && stat.isDirectory()) {
          if (truncate) {
            return ERRNO.ISDIR;
          }

          const fd = this.nextFd++;

          this.fds.set(fd, { kind: "dir", guestPath: guest, hostPath: host });
          this.writeU32(openedFdPtr, fd);
          return ERRNO.SUCCESS;
        }

        if (stat == null && directory) {
          if (!create) {
            return ERRNO.NOENT;
          }

          fs.mkdirSync(host, { recursive: true });
          const fd = this.nextFd++;

          this.fds.set(fd, { kind: "dir", guestPath: guest, hostPath: host });
          this.writeU32(openedFdPtr, fd);
          return ERRNO.SUCCESS;
        }

        if (stat == null && !create) {
          return ERRNO.NOENT;
        }

        const readRight = (BigInt(rightsBase) & 2n) !== 0n;
        const writeRight = (BigInt(rightsBase) & 64n) !== 0n;
        let flag = "r";

        if (truncate || (stat == null && create)) {
          flag = writeRight ? (readRight ? "w+" : "w") : "r";
        } else if (append) {
          flag = writeRight ? (readRight ? "a+" : "a") : "r";
        } else if (writeRight) {
          flag = readRight ? "r+" : "r+";
        }

        const fsFd = fs.openSync(host, flag) as number;
        const fd = this.nextFd++;

        this.fds.set(fd, {
          kind: "file",
          guestPath: guest,
          hostPath: host,
          fsFd,
          offset: append ? (fs.fstatSync(fsFd).size as number) : 0,
          flags: fdflags,
          append,
        });
        this.writeU32(openedFdPtr, fd);
        return ERRNO.SUCCESS;
      } catch (error) {
        return errnoForError(error);
      }
    }

    path_filestat_get(
      dirFd: number,
      _flags: number,
      pathPtr: number,
      pathLen: number,
      statPtr: number,
    ): number {
      try {
        const { host } = this.readPath(dirFd, pathPtr, pathLen);
        const stat = this.tryStat(host);

        if (stat == null) {
          return ERRNO.NOENT;
        }

        this.writeFilestat(
          statPtr,
          stat,
          stat.isDirectory() ? FILETYPE.DIRECTORY : FILETYPE.REGULAR_FILE,
        );
        return ERRNO.SUCCESS;
      } catch (error) {
        return errnoForError(error);
      }
    }

    path_create_directory(dirFd: number, pathPtr: number, pathLen: number): number {
      try {
        const { host } = this.readPath(dirFd, pathPtr, pathLen);

        fs.mkdirSync(host, { recursive: false });
        return ERRNO.SUCCESS;
      } catch (error) {
        return errnoForError(error);
      }
    }

    path_remove_directory(dirFd: number, pathPtr: number, pathLen: number): number {
      try {
        const { host } = this.readPath(dirFd, pathPtr, pathLen);

        fs.rmdirSync(host);
        return ERRNO.SUCCESS;
      } catch (error) {
        return errnoForError(error);
      }
    }

    path_unlink_file(dirFd: number, pathPtr: number, pathLen: number): number {
      try {
        const { host } = this.readPath(dirFd, pathPtr, pathLen);

        fs.unlinkSync(host);
        return ERRNO.SUCCESS;
      } catch (error) {
        return errnoForError(error);
      }
    }

    path_rename(
      oldFd: number,
      oldPathPtr: number,
      oldPathLen: number,
      newFd: number,
      newPathPtr: number,
      newPathLen: number,
    ): number {
      try {
        const from = this.readPath(oldFd, oldPathPtr, oldPathLen).host;
        const to = this.readPath(newFd, newPathPtr, newPathLen).host;

        fs.renameSync(from, to);
        return ERRNO.SUCCESS;
      } catch (error) {
        return errnoForError(error);
      }
    }

    poll_oneoff(inPtr: number, outPtr: number, nsubscriptions: number, neventsPtr: number): number {
      try {
        if (inPtr === 0 || outPtr === 0 || nsubscriptions === 0 || neventsPtr === 0) {
          return ERRNO.INVAL;
        }

        const view = this.view();
        const CLOCK = 0;
        const FD_READ = 1;
        const FD_WRITE = 2;
        const SUBSCRIPTION_ABSTIME = 1 << 0;
        const nowNs = BigInt(Math.floor(Date.now())) * 1000000n;
        let hasTimer = false;
        let minTimeoutNs = 0n;
        let timerUserdata = 0n;
        const fdEvents: Array<{ userdata: bigint; type: number }> = [];

        for (let index = 0; index < nsubscriptions; index += 1) {
          const entry = inPtr + index * 48;
          const userdata = view.getBigUint64(entry, true);
          const kind = view.getUint8(entry + 8);
          const fdOrClock = view.getUint32(entry + 16, true);
          const timeout = view.getBigUint64(entry + 24, true);
          const flags = view.getUint16(entry + 40, true);

          if (kind === CLOCK) {
            let relative = timeout;

            if ((flags & SUBSCRIPTION_ABSTIME) !== 0) {
              relative = timeout > nowNs ? timeout - nowNs : 0n;
            }

            if (!hasTimer || relative < minTimeoutNs) {
              minTimeoutNs = relative;
              timerUserdata = userdata;
              hasTimer = true;
            }
          } else if (kind === FD_READ || kind === FD_WRITE) {
            if (!this.fds.has(fdOrClock)) {
              return ERRNO.BADF;
            }

            fdEvents.push({ userdata, type: kind });
          } else {
            return ERRNO.INVAL;
          }
        }

        if (fdEvents.length > 0) {
          for (let index = 0; index < fdEvents.length; index += 1) {
            const event = outPtr + index * 32;
            const item = fdEvents[index];
            view.setBigUint64(event, item.userdata, true);
            view.setUint16(event + 8, ERRNO.NOSYS, true);
            view.setUint8(event + 10, item.type);
            view.setBigUint64(event + 16, 0n, true);
            view.setUint16(event + 24, 0, true);
          }

          this.writeU32(neventsPtr, fdEvents.length);
          return ERRNO.SUCCESS;
        }

        if (hasTimer) {
          const waitMs = Number(minTimeoutNs / 1000000n);

          if (waitMs > 0) {
            /*
             * poll_oneoff is synchronous. Sleep with Atomics.wait on a short
             * throwaway SAB in dedicated workers; fall back to a busy wait in
             * hosts that disallow blocking Atomics.
             */
            try {
              Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, waitMs);
            } catch {
              const deadline = Date.now() + waitMs;

              while (Date.now() < deadline) {
                /* busy wait fallback */
              }
            }
          }

          const event = outPtr;
          view.setBigUint64(event, timerUserdata, true);
          view.setUint16(event + 8, ERRNO.SUCCESS, true);
          view.setUint8(event + 10, CLOCK);
          view.setBigUint64(event + 16, 0n, true);
          view.setUint16(event + 24, 0, true);
          this.writeU32(neventsPtr, 1);
          return ERRNO.SUCCESS;
        }

        this.writeU32(neventsPtr, 0);
        return ERRNO.SUCCESS;
      } catch (error) {
        return errnoForError(error);
      }
    }

    proc_exit(code: number): never {
      throw new WasiExitError(code);
    }
  }

  return { WASI: WorkspaceWASI };
}
