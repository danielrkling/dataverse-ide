/*
 * Filesystem broker core.
 *
 * This runs in its own dedicated worker. The Node runtime worker sends framed
 * requests through shared memory and blocks in Atomics.wait; the broker wakes,
 * performs the corresponding async OPFS operation, writes the response frame
 * and notifies the runtime worker.
 *
 * All workspace content access is owned by the broker while broker mode is
 * active, avoiding conflicting SyncAccessHandle locks between the runtime and
 * the broker. Changed paths are accumulated here and drained by the runtime at
 * the end of a run so the host can journal and sync them.
 */

import {
  createBrokerControl,
  createBrokerDataView,
  readBrokerRequestFrame,
  serializeBrokerError,
  writeBrokerResponseFrame,
  BROKER_IDX_RESPONSE_HEADER_LENGTH,
  BROKER_IDX_RESPONSE_LENGTH,
  BROKER_IDX_STATUS,
  BROKER_READDIR_PAGE,
  BROKER_STATUS_ERROR,
  BROKER_STATUS_IDLE,
  BROKER_STATUS_REQUEST,
  BROKER_STATUS_RESPONSE,
  type FsBrokerChange,
  type FsBrokerDirectoryEntry,
  type FsBrokerResponseHeader,
  type FsBrokerStat,
} from "./fsBrokerProtocol.js";
import { ensureHandleDirectory, lookupHandleEntry } from "../../workspace/handleFs.js";
import { createOpfsWorkspaceFs } from "./opfsWorkspace.js";
import { basename, dirname, normalizePath } from "./workspace.js";

type ReadToken = {
  kind: "read";
  path: string;
  size: number;
  sync?: FileSystemSyncAccessHandle;
  content?: Uint8Array;
};

type WriteToken = {
  kind: "write";
  path: string;
  handle: FileSystemFileHandle;
  sync?: FileSystemSyncAccessHandle;
  content?: Uint8Array;
};

type DirectoryToken = {
  kind: "directory";
  path: string;
  entries: FsBrokerDirectoryEntry[];
};

type BrokerToken = ReadToken | WriteToken | DirectoryToken;

const EMPTY = new Uint8Array(0);

const ERROR_DESCRIPTIONS: Record<string, string> = {
  ENOENT: "no such file or directory",
  ENOTDIR: "not a directory",
  EISDIR: "is a directory",
  EEXIST: "file already exists",
  ENOTEMPTY: "directory not empty",
  EACCES: "permission denied",
  EBADF: "bad file descriptor",
  EPERM: "operation not permitted",
  ENOSPC: "no space left on device",
};

const ERROR_ERRNO: Record<string, number> = {
  ENOENT: -2,
  ENOTDIR: -20,
  EISDIR: -21,
  EEXIST: -17,
  ENOTEMPTY: -39,
  EACCES: -13,
  EBADF: -9,
  EPERM: -1,
  ENOSPC: -28,
};

function fsError(code: string, syscall: string, path: string): Error {
  const error = new Error(
    `${code}: ${ERROR_DESCRIPTIONS[code] ?? "filesystem error"}, ${syscall} '${path}'`,
  ) as Error & {
    code: string;
    errno: number;
    syscall: string;
    path: string;
  };

  error.code = code;
  error.errno = ERROR_ERRNO[code] ?? -1;
  error.syscall = syscall;
  error.path = path;

  return error;
}

function mapDomError(error: unknown, syscall: string, path: string): Error {
  if (error instanceof Error && typeof (error as { code?: unknown }).code === "string") {
    return error;
  }

  const name = (error as { name?: unknown } | null)?.name;

  switch (name) {
    case "NotFoundError":
      return fsError("ENOENT", syscall, path);
    case "TypeMismatchError":
      return fsError("ENOTDIR", syscall, path);
    case "InvalidModificationError":
      return fsError("ENOTEMPTY", syscall, path);
    case "NoModificationAllowedError":
    case "NotAllowedError":
    case "PermissionDeniedError":
    case "SecurityError":
      return fsError("EACCES", syscall, path);
    default:
      return error instanceof Error ? error : new Error(String(error));
  }
}

async function openFileForWrite(
  root: FileSystemDirectoryHandle,
  path: string,
): Promise<FileSystemFileHandle> {
  const normalized = normalizePath(path);

  if (normalized.length === 0) {
    throw fsError("EISDIR", "open", normalized);
  }

  const parent = await ensureHandleDirectory(root, dirname(normalized));
  const name = basename(normalized);

  try {
    return await parent.getFileHandle(name, { create: true });
  } catch (error) {
    if ((error as { name?: unknown } | null)?.name !== "TypeMismatchError") {
      throw mapDomError(error, "open", normalized);
    }

    try {
      await parent.removeEntry(name, { recursive: true });
    } catch {
      /* Retry below reports the real failure. */
    }

    try {
      return await parent.getFileHandle(name, { create: true });
    } catch (retryError) {
      throw mapDomError(retryError, "open", normalized);
    }
  }
}

async function writeHandleContent(
  handle: FileSystemFileHandle,
  content: Uint8Array,
): Promise<void> {
  const writable = await handle.createWritable();

  try {
    await writable.write(content as unknown as BufferSource);
    await writable.close();
  } catch (error) {
    try {
      await writable.abort();
    } catch {
      /* Preserve the write error. */
    }

    throw error;
  }
}

async function collectFilePaths(root: FileSystemDirectoryHandle, path: string): Promise<string[]> {
  const normalized = normalizePath(path);
  const entry = await lookupHandleEntry(root, normalized);

  if (entry == null) {
    return [];
  }

  if (entry.kind === "file") {
    return [normalized];
  }

  const paths: string[] = [];

  async function visit(directory: FileSystemDirectoryHandle, prefix: string): Promise<void> {
    for await (const child of directory.values()) {
      const childPath = prefix.length === 0 ? child.name : `${prefix}/${child.name}`;

      if (child.kind === "directory") {
        await visit(child as FileSystemDirectoryHandle, childPath);
      } else {
        paths.push(childPath);
      }
    }
  }

  await visit(entry.handle, normalized);

  return paths;
}

export async function serveFsBroker(options: {
  root: FileSystemDirectoryHandle;
  sab: SharedArrayBuffer;
  writable: boolean;
  onReady?: () => void;
}): Promise<void> {
  const { root, sab, writable } = options;
  const control = createBrokerControl(sab);
  const data = createBrokerDataView(sab);
  const tokens = new Map<number, BrokerToken>();
  const changes = new Map<string, "write" | "delete">();
  const opfs = createOpfsWorkspaceFs(root, { writable: true });
  let nextToken = 1;

  function markChange(path: string, kind: "write" | "delete"): void {
    const normalized = normalizePath(path);

    if (normalized.length > 0) {
      changes.set(normalized, kind);
    }
  }

  function assertWritable(path: string, syscall: string): void {
    if (!writable) {
      throw fsError("EACCES", syscall, path);
    }
  }

  function requireString(header: Record<string, unknown>, key: string): string {
    const value = header[key];

    if (typeof value !== "string") {
      throw new Error(`Filesystem broker request is missing string "${key}".`);
    }

    return value;
  }

  function requireNumber(header: Record<string, unknown>, key: string): number {
    const value = header[key];

    if (typeof value !== "number" || !Number.isFinite(value)) {
      throw new Error(`Filesystem broker request is missing number "${key}".`);
    }

    return value;
  }

  function requireToken(header: Record<string, unknown>): BrokerToken {
    const id = requireNumber(header, "token");
    const token = tokens.get(id);

    if (token == null) {
      throw fsError("EBADF", "open", String(header.path ?? ""));
    }

    return token;
  }

  function closeSyncToken(sync: FileSystemSyncAccessHandle | undefined): void {
    if (sync == null) {
      return;
    }

    try {
      sync.close();
    } catch {
      /* Closing an already-closed handle is harmless. */
    }
  }

  async function statPath(path: string): Promise<FsBrokerStat | undefined> {
    const normalized = normalizePath(path);
    const entry = await lookupHandleEntry(root, normalized);

    if (entry == null) {
      return undefined;
    }

    if (entry.kind === "directory") {
      return { type: 2, ctime: 0, mtime: 0, size: 0 };
    }

    const file = await entry.handle.getFile();

    return {
      type: 1,
      ctime: file.lastModified,
      mtime: file.lastModified,
      size: file.size,
    };
  }

  async function mkdir(path: string, recursive: boolean): Promise<void> {
    const normalized = normalizePath(path);

    assertWritable(normalized, "mkdir");

    if (normalized.length === 0) {
      if (recursive) {
        return;
      }

      throw fsError("EEXIST", "mkdir", normalized);
    }

    const existing = await lookupHandleEntry(root, normalized);

    if (existing != null) {
      if (existing.kind === "file") {
        throw fsError("EEXIST", "mkdir", normalized);
      }

      if (recursive) {
        return;
      }

      throw fsError("EEXIST", "mkdir", normalized);
    }

    if (recursive) {
      await ensureHandleDirectory(root, normalized);
      return;
    }

    const parentPath = dirname(normalized);

    if (parentPath.length > 0) {
      const parent = await lookupHandleEntry(root, parentPath);

      if (parent == null) {
        throw fsError("ENOENT", "mkdir", parentPath);
      }

      if (parent.kind !== "directory") {
        throw fsError("ENOTDIR", "mkdir", parentPath);
      }
    }

    const parent = await ensureHandleDirectory(root, parentPath);

    try {
      await parent.getDirectoryHandle(basename(normalized), { create: true });
    } catch (error) {
      throw mapDomError(error, "mkdir", normalized);
    }
  }

  async function deleteEntry(
    path: string,
    recursive: boolean,
    mode: "unlink" | "rmdir" | "rm",
    force: boolean,
  ): Promise<void> {
    const normalized = normalizePath(path);

    assertWritable(normalized, mode);

    if (normalized.length === 0) {
      throw fsError(mode === "unlink" ? "EISDIR" : "EPERM", mode, normalized);
    }

    const entry = await lookupHandleEntry(root, normalized);

    if (entry == null) {
      if (mode === "rm" && force) {
        return;
      }

      throw fsError("ENOENT", mode, normalized);
    }

    if (mode === "unlink" && entry.kind === "directory") {
      throw fsError("EISDIR", "unlink", normalized);
    }

    if (mode === "rmdir" && entry.kind === "file") {
      throw fsError("ENOTDIR", "rmdir", normalized);
    }

    if (entry.kind === "directory" && !recursive) {
      let hasChildren = false;

      for await (const _child of entry.handle.values()) {
        hasChildren = true;
        break;
      }

      if (hasChildren) {
        throw fsError("ENOTEMPTY", mode, normalized);
      }
    }

    const parentPath = dirname(normalized);
    const parent =
      parentPath.length === 0
        ? ({ kind: "directory", handle: root } as const)
        : await lookupHandleEntry(root, parentPath);

    if (parent?.kind !== "directory") {
      throw fsError("ENOENT", mode, normalized);
    }

    try {
      await parent.handle.removeEntry(basename(normalized), {
        recursive: recursive && entry.kind === "directory",
      });
    } catch (error) {
      throw mapDomError(error, mode, normalized);
    }

    markChange(normalized, "delete");
  }

  async function renamePath(fromRaw: string, toRaw: string): Promise<void> {
    const from = normalizePath(fromRaw);
    const to = normalizePath(toRaw);

    assertWritable(to, "rename");

    if (from.length === 0 || to.length === 0) {
      throw fsError("EPERM", "rename", from.length === 0 ? from : to);
    }

    if (from === to) {
      return;
    }

    const source = await lookupHandleEntry(root, from);

    if (source == null) {
      throw fsError("ENOENT", "rename", from);
    }

    const oldPaths = await collectFilePaths(root, from);

    try {
      await opfs.rename(from, to);
    } catch (error) {
      throw mapDomError(error, "rename", from);
    }

    const newPaths = await collectFilePaths(root, to);

    if (oldPaths.length === 0) {
      markChange(from, "delete");
    } else {
      for (const path of oldPaths) {
        markChange(path, "delete");
      }
    }

    if (newPaths.length === 0) {
      markChange(to, "write");
    } else {
      for (const path of newPaths) {
        markChange(path, "write");
      }
    }
  }

  async function copyPath(fromRaw: string, toRaw: string): Promise<void> {
    const from = normalizePath(fromRaw);
    const to = normalizePath(toRaw);

    assertWritable(to, "copyfile");

    if (from.length === 0 || to.length === 0) {
      throw fsError("EPERM", "copyfile", from.length === 0 ? from : to);
    }

    const source = await lookupHandleEntry(root, from);

    if (source == null) {
      throw fsError("ENOENT", "copyfile", from);
    }

    try {
      await opfs.copy(from, to);
    } catch (error) {
      throw mapDomError(error, "copyfile", from);
    }

    const newPaths = await collectFilePaths(root, to);

    if (newPaths.length === 0) {
      markChange(to, "write");
    } else {
      for (const path of newPaths) {
        markChange(path, "write");
      }
    }
  }

  async function handleRequest(
    header: Record<string, unknown>,
    payload: Uint8Array,
  ): Promise<{ header: Record<string, unknown>; payload: Uint8Array }> {
    const op = header.op;

    if (typeof op !== "string") {
      throw new Error("Filesystem broker request is missing an op.");
    }

    switch (op) {
      case "stat": {
        const path = normalizePath(requireString(header, "path"));
        return { header: { stat: await statPath(path) }, payload: EMPTY };
      }

      case "readOpen": {
        const path = normalizePath(requireString(header, "path"));
        const entry = await lookupHandleEntry(root, path);

        if (entry == null) {
          throw fsError("ENOENT", "open", path);
        }

        if (entry.kind === "directory") {
          throw fsError("EISDIR", "open", path);
        }

        let sync: FileSystemSyncAccessHandle | undefined;
        let content: Uint8Array | undefined;
        let size = 0;

        if (typeof entry.handle.createSyncAccessHandle === "function") {
          try {
            sync = await entry.handle.createSyncAccessHandle();
            size = sync.getSize();
          } catch {
            closeSyncToken(sync);
            sync = undefined;
          }
        }

        if (sync == null) {
          const file = await entry.handle.getFile();
          content = new Uint8Array(await file.arrayBuffer());
          size = content.byteLength;
        }

        const token = nextToken++;
        tokens.set(token, { kind: "read", path, size, sync, content });
        return { header: { token, size }, payload: EMPTY };
      }

      case "writeOpen": {
        const path = normalizePath(requireString(header, "path"));
        assertWritable(path, "open");

        if (path.length === 0) {
          throw fsError("EISDIR", "open", path);
        }

        const handle = await openFileForWrite(root, path);
        let sync: FileSystemSyncAccessHandle | undefined;
        let content: Uint8Array | undefined;

        if (typeof handle.createSyncAccessHandle === "function") {
          try {
            sync = await handle.createSyncAccessHandle();
            sync.truncate(0);
          } catch {
            closeSyncToken(sync);
            sync = undefined;
          }
        }

        if (sync == null) {
          content = new Uint8Array(0);
        }

        const token = nextToken++;
        tokens.set(token, { kind: "write", path, handle, sync, content });
        return { header: { token }, payload: EMPTY };
      }

      case "readChunk": {
        const token = requireToken(header);

        if (token.kind !== "read") {
          throw fsError("EBADF", "read", "");
        }

        const offset = Math.max(0, Math.floor(requireNumber(header, "offset")));
        const length = Math.max(
          0,
          Math.min(Math.floor(requireNumber(header, "length")), 1024 * 1024),
        );

        if (token.sync != null) {
          const available = Math.max(0, Math.min(length, token.size - offset));

          if (available === 0) {
            return { header: {}, payload: EMPTY };
          }

          const buffer = new Uint8Array(available);
          const read = token.sync.read(buffer, { at: offset });

          return {
            header: {},
            payload: read > 0 ? buffer.slice(0, read) : EMPTY,
          };
        }

        const content = token.content ?? EMPTY;
        const start = Math.min(offset, content.byteLength);
        const end = Math.min(start + length, content.byteLength);

        return { header: {}, payload: content.slice(start, end) };
      }

      case "writeChunk": {
        const token = requireToken(header);

        if (token.kind !== "write") {
          throw fsError("EBADF", "write", "");
        }

        const offset = Math.max(0, Math.floor(requireNumber(header, "offset")));

        if (token.sync != null) {
          token.sync.write(payload, { at: offset });
          return { header: {}, payload: EMPTY };
        }

        const end = offset + payload.byteLength;
        const current = token.content ?? EMPTY;

        if (end > current.byteLength) {
          const next = new Uint8Array(end);
          next.set(current);
          token.content = next;
        }

        token.content?.set(payload, offset);
        return { header: {}, payload: EMPTY };
      }

      case "closeToken": {
        const id = requireNumber(header, "token");
        const token = tokens.get(id);

        if (token == null) {
          return { header: {}, payload: EMPTY };
        }

        const flush = header.flush === true;
        tokens.delete(id);

        if (token.kind === "read") {
          closeSyncToken(token.sync);
          return { header: {}, payload: EMPTY };
        }

        if (token.kind === "directory") {
          return { header: {}, payload: EMPTY };
        }

        let syncClosed = false;

        try {
          if (token.sync != null) {
            if (flush) {
              token.sync.flush();
            }

            token.sync.close();
            syncClosed = true;
          } else if (flush) {
            await writeHandleContent(token.handle, token.content ?? EMPTY);
          }
        } catch (error) {
          if (!syncClosed) {
            closeSyncToken(token.sync);
          }

          throw mapDomError(error, "close", token.path);
        }

        if (flush) {
          markChange(token.path, "write");
        }

        return { header: {}, payload: EMPTY };
      }

      case "readdirOpen": {
        const path = normalizePath(requireString(header, "path"));
        const entry = await lookupHandleEntry(root, path);

        if (entry == null) {
          throw fsError("ENOENT", "scandir", path);
        }

        if (entry.kind !== "directory") {
          throw fsError("ENOTDIR", "scandir", path);
        }

        const entries: FsBrokerDirectoryEntry[] = [];

        for await (const child of entry.handle.values()) {
          entries.push([child.name, child.kind === "directory" ? 2 : 1]);
        }

        entries.sort((left, right) => left[0].localeCompare(right[0]));

        const token = nextToken++;
        tokens.set(token, { kind: "directory", path, entries });
        return { header: { token, count: entries.length }, payload: EMPTY };
      }

      case "readdirChunk": {
        const token = requireToken(header);

        if (token.kind !== "directory") {
          throw fsError("EBADF", "scandir", "");
        }

        const offset = Math.max(0, Math.floor(requireNumber(header, "offset")));
        const limit = Math.max(
          0,
          Math.min(Math.floor(requireNumber(header, "limit")), BROKER_READDIR_PAGE),
        );

        return {
          header: { entries: token.entries.slice(offset, offset + limit) },
          payload: EMPTY,
        };
      }

      case "mkdir": {
        await mkdir(requireString(header, "path"), header.recursive === true);
        return { header: {}, payload: EMPTY };
      }

      case "delete": {
        const mode = header.mode;
        const normalizedMode = mode === "unlink" || mode === "rmdir" || mode === "rm" ? mode : "rm";

        await deleteEntry(
          requireString(header, "path"),
          header.recursive === true,
          normalizedMode,
          header.force === true,
        );
        return { header: {}, payload: EMPTY };
      }

      case "rename": {
        await renamePath(requireString(header, "from"), requireString(header, "to"));
        return { header: {}, payload: EMPTY };
      }

      case "copy": {
        await copyPath(requireString(header, "from"), requireString(header, "to"));
        return { header: {}, payload: EMPTY };
      }

      case "drainChanges": {
        const drained: FsBrokerChange[] = [...changes.entries()].map(([path, kind]) => ({
          path,
          kind,
        }));

        changes.clear();
        return { header: { changes: drained }, payload: EMPTY };
      }

      default:
        throw new Error(`Unknown filesystem broker operation: ${op}`);
    }
  }

  options.onReady?.();

  for (;;) {
    let status = Atomics.load(control, BROKER_IDX_STATUS);

    while (status !== BROKER_STATUS_REQUEST) {
      Atomics.wait(control, BROKER_IDX_STATUS, status);
      status = Atomics.load(control, BROKER_IDX_STATUS);
    }

    let responseHeader: FsBrokerResponseHeader;
    let responsePayload: Uint8Array = EMPTY;

    try {
      const request = readBrokerRequestFrame(control, data);
      const result = await handleRequest(request.header, request.payload);
      responseHeader = { ok: true, ...result.header };
      responsePayload = result.payload;
    } catch (error) {
      responseHeader = { ok: false, error: serializeBrokerError(error) };
      responsePayload = EMPTY;
    }

    try {
      writeBrokerResponseFrame(control, data, responseHeader, responsePayload);
    } catch (frameError) {
      writeBrokerResponseFrame(control, data, {
        ok: false,
        error: serializeBrokerError(frameError),
      });
      responseHeader = { ok: false, error: serializeBrokerError(frameError) };
    }

    Atomics.store(
      control,
      BROKER_IDX_STATUS,
      responseHeader.ok ? BROKER_STATUS_RESPONSE : BROKER_STATUS_ERROR,
    );
    Atomics.notify(control, BROKER_IDX_STATUS);

    /*
     * Wait until the client has copied the response and released the buffer.
     * The client may immediately start the next request, in which case the
     * status is already REQUEST and the outer loop picks it up without waiting.
     */
    let current = Atomics.load(control, BROKER_IDX_STATUS);

    while (current !== BROKER_STATUS_IDLE && current !== BROKER_STATUS_REQUEST) {
      Atomics.wait(control, BROKER_IDX_STATUS, current);
      current = Atomics.load(control, BROKER_IDX_STATUS);
    }
  }
}
