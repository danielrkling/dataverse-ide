/*
 * Worker-safe workspace filesystem backed directly by the OPFS mirror root.
 *
 * Metadata operations use the async FileSystemDirectoryHandle API. File
 * content reads/writes use FileSystemSyncAccessHandle when available (the
 * worker is the only place the browser exposes it), falling back to the async
 * file API if a handle cannot be opened (for example while locked elsewhere).
 */

import {
  deleteHandlePath,
  ensureHandleDirectory,
  lookupHandleEntry,
} from "../../workspace/handleFs.js";
import { basename, dirname, normalizePath, type WorkspaceFs } from "./workspace.js";

function fileStatError(): Error {
  const error = new Error("File is not a directory") as Error & { code: string };
  error.code = "ENOTDIR";
  return error;
}

type SyncFileHandle = FileSystemSyncAccessHandle;

async function withSyncHandle<T>(
  handle: FileSystemFileHandle,
  action: (sync: SyncFileHandle) => T,
): Promise<T> {
  const sync = await handle.createSyncAccessHandle();

  try {
    return action(sync);
  } finally {
    try {
      sync.close();
    } catch {
      /* Ignore close failures. */
    }
  }
}

async function readFileBytes(handle: FileSystemFileHandle): Promise<Uint8Array> {
  try {
    if (typeof handle.createSyncAccessHandle === "function") {
      return await withSyncHandle(handle, (sync) => {
        const size = sync.getSize();
        const bytes = new Uint8Array(size);

        if (size > 0) {
          sync.read(bytes, { at: 0 });
        }

        return bytes;
      });
    }
  } catch {
    /* Fall back to the async file API. */
  }

  const file = await handle.getFile();

  return new Uint8Array(await file.arrayBuffer());
}

async function writeFileBytes(handle: FileSystemFileHandle, content: Uint8Array): Promise<void> {
  try {
    if (typeof handle.createSyncAccessHandle === "function") {
      await withSyncHandle(handle, (sync) => {
        sync.truncate(0);
        sync.write(content, { at: 0 });
        sync.flush();
      });

      return;
    }
  } catch {
    /* Fall back to the async file API. */
  }

  const writable = await handle.createWritable();

  try {
    await writable.write(content as unknown as BufferSource);
    await writable.close();
  } catch (error) {
    try {
      await writable.abort();
    } catch {
      /* Keep original error. */
    }

    throw error;
  }
}

async function copyPathRecursive(
  root: FileSystemDirectoryHandle,
  from: string,
  to: string,
): Promise<void> {
  const entry = await lookupHandleEntry(root, from);

  if (entry == null) {
    const error = new Error(`ENOENT: no such file or directory, copyfile '${from}'`) as Error & {
      code: string;
    };
    error.code = "ENOENT";
    throw error;
  }

  if (entry.kind === "file") {
    const bytes = await readFileBytes(entry.handle);
    await writeWorkspaceFile(root, to, bytes);
    return;
  }

  for await (const child of entry.handle.values()) {
    await copyPathRecursive(
      root,
      from.length === 0 ? child.name : `${from}/${child.name}`,
      to.length === 0 ? child.name : `${to}/${child.name}`,
    );
  }
}

async function writeWorkspaceFile(
  root: FileSystemDirectoryHandle,
  path: string,
  content: Uint8Array,
): Promise<void> {
  const normalized = normalizePath(path);

  if (normalized.length === 0) {
    throw new Error("Cannot write to the workspace root.");
  }

  const parentPath = dirname(normalized);
  const parent = await ensureHandleDirectory(root, parentPath);
  const name = basename(normalized);
  let handle: FileSystemFileHandle;

  try {
    handle = await parent.getFileHandle(name, { create: true });
  } catch (error) {
    if (!(error instanceof DOMException && error.name === "TypeMismatchError")) {
      throw error;
    }

    await parent.removeEntry(name, { recursive: true }).catch(() => {});
    handle = await parent.getFileHandle(name, { create: true });
  }

  await writeFileBytes(handle, content);
}

export function createOpfsWorkspaceFs(
  root: FileSystemDirectoryHandle,
  options: { writable?: boolean } = {},
): WorkspaceFs {
  const writable = options.writable ?? true;

  function assertWritable(path: string, syscall: string): void {
    if (writable) {
      return;
    }

    const error = new Error(`EACCES: permission denied, ${syscall} '${path}'`) as Error & {
      code: string;
      errno: number;
      syscall: string;
      path: string;
    };
    error.code = "EACCES";
    error.errno = -13;
    error.syscall = syscall;
    error.path = path;
    throw error;
  }

  return {
    async readText(path) {
      const bytes = await this.readBytes(path);

      return bytes == null ? undefined : new TextDecoder().decode(bytes);
    },

    async readBytes(path) {
      try {
        const entry = await lookupHandleEntry(root, normalizePath(path));

        if (entry?.kind !== "file") {
          return undefined;
        }

        return await readFileBytes(entry.handle);
      } catch {
        return undefined;
      }
    },

    async stat(path) {
      try {
        const entry = await lookupHandleEntry(root, normalizePath(path));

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
      } catch {
        return undefined;
      }
    },

    async readDirectory(path) {
      try {
        const normalized = normalizePath(path);
        const entry =
          normalized.length === 0
            ? ({ kind: "directory", handle: root } as const)
            : await lookupHandleEntry(root, normalized);

        if (entry?.kind !== "directory") {
          return undefined;
        }

        const entries: Array<[string, 1 | 2]> = [];

        for await (const child of entry.handle.values()) {
          entries.push([child.name, child.kind === "directory" ? 2 : 1]);
        }

        return entries;
      } catch {
        return undefined;
      }
    },

    async writeFile(path, content) {
      assertWritable(path, "open");
      await writeWorkspaceFile(root, path, content);
    },

    async createDirectory(path) {
      assertWritable(path, "mkdir");
      const normalized = normalizePath(path);

      if (normalized.length === 0) {
        return;
      }

      await ensureHandleDirectory(root, normalized);
    },

    async deletePath(path, recursive) {
      assertWritable(path, "delete");
      await deleteHandlePath(root, normalizePath(path), recursive);
    },

    async rename(from, to) {
      assertWritable(to, "rename");
      const normalizedFrom = normalizePath(from);
      const normalizedTo = normalizePath(to);

      if (normalizedFrom === normalizedTo) {
        return;
      }

      await copyPathRecursive(root, normalizedFrom, normalizedTo);
      await deleteHandlePath(root, normalizedFrom, true);
    },

    async copy(from, to) {
      assertWritable(to, "copyfile");
      await copyPathRecursive(root, normalizePath(from), normalizePath(to));
    },
  };
}
