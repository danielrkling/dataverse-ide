/*
 * Small File System Access helpers shared by mirror sync and the mirrored
 * provider. Every path is relative to a directory handle root.
 */

import { normalizeMirrorPath, type FileFingerprint } from "./mirrorModel.js";

function isMissingError(error: unknown): boolean {
  if (error instanceof DOMException) {
    return (
      error.name === "NotFoundError" ||
      error.name === "TypeMismatchError" ||
      error.name === "InvalidModificationError"
    );
  }

  const name = (error as { name?: unknown } | null)?.name;

  return name === "NotFoundError" || name === "TypeMismatchError";
}

function segmentsOf(relativePath: string): string[] {
  const normalized = normalizeMirrorPath(relativePath);

  return normalized.length === 0 ? [] : normalized.split("/");
}

export type HandleEntry =
  | { kind: "file"; handle: FileSystemFileHandle }
  | { kind: "directory"; handle: FileSystemDirectoryHandle };

export async function lookupHandleEntry(
  root: FileSystemDirectoryHandle,
  relativePath: string,
): Promise<HandleEntry | undefined> {
  const segments = segmentsOf(relativePath);

  if (segments.length === 0) {
    return { kind: "directory", handle: root };
  }

  let current: FileSystemDirectoryHandle = root;

  for (let index = 0; index < segments.length - 1; index += 1) {
    try {
      current = await current.getDirectoryHandle(segments[index]);
    } catch (error) {
      if (isMissingError(error)) {
        return undefined;
      }

      throw error;
    }
  }

  const name = segments[segments.length - 1];

  try {
    return { kind: "directory", handle: await current.getDirectoryHandle(name) };
  } catch (error) {
    if (!isMissingError(error)) {
      throw error;
    }
  }

  try {
    return { kind: "file", handle: await current.getFileHandle(name) };
  } catch (error) {
    if (isMissingError(error)) {
      return undefined;
    }

    throw error;
  }
}

export async function ensureHandleDirectory(
  root: FileSystemDirectoryHandle,
  relativePath: string,
): Promise<FileSystemDirectoryHandle> {
  let current = root;

  for (const segment of segmentsOf(relativePath)) {
    try {
      current = await current.getDirectoryHandle(segment, { create: true });
    } catch (error) {
      if (!isMissingError(error)) {
        throw error;
      }

      /*
       * A file occupies the directory name (common when replacing a file
       * with a directory); remove it and retry.
       */
      try {
        await current.removeEntry(segment, { recursive: true });
      } catch {
        /* Fall through to the retry, which reports the real error. */
      }

      current = await current.getDirectoryHandle(segment, { create: true });
    }
  }

  return current;
}

export async function readHandleFile(
  root: FileSystemDirectoryHandle,
  relativePath: string,
): Promise<Uint8Array | undefined> {
  const entry = await lookupHandleEntry(root, relativePath);

  if (entry?.kind !== "file") {
    return undefined;
  }

  const file = await entry.handle.getFile();

  return new Uint8Array(await file.arrayBuffer());
}

export async function getHandleFileFingerprint(
  root: FileSystemDirectoryHandle,
  relativePath: string,
): Promise<FileFingerprint | undefined> {
  const entry = await lookupHandleEntry(root, relativePath);

  if (entry?.kind !== "file") {
    return undefined;
  }

  const file = await entry.handle.getFile();

  return { size: file.size, mtime: file.lastModified };
}

export async function writeHandleFile(
  root: FileSystemDirectoryHandle,
  relativePath: string,
  content: Uint8Array,
): Promise<FileFingerprint> {
  const normalized = normalizeMirrorPath(relativePath);

  if (normalized.length === 0) {
    throw new Error("Cannot write to the workspace root.");
  }

  const segments = normalized.split("/");
  const fileName = segments[segments.length - 1];
  const parentPath = segments.slice(0, -1).join("/");
  const parent = await ensureHandleDirectory(root, parentPath);

  let handle: FileSystemFileHandle;

  try {
    handle = await parent.getFileHandle(fileName, { create: true });
  } catch (error) {
    if (!isMissingError(error)) {
      throw error;
    }

    try {
      await parent.removeEntry(fileName, { recursive: true });
    } catch {
      /* Retry surfaces the real error. */
    }

    handle = await parent.getFileHandle(fileName, { create: true });
  }

  const writable = await handle.createWritable();

  try {
    await writable.write(content as unknown as BufferSource);
    await writable.close();
  } catch (error) {
    try {
      await writable.abort();
    } catch {
      /* Ignore abort errors; keep the original failure. */
    }

    throw error;
  }

  const file = await handle.getFile();

  return { size: file.size, mtime: file.lastModified };
}

export async function deleteHandlePath(
  root: FileSystemDirectoryHandle,
  relativePath: string,
  recursive = true,
): Promise<boolean> {
  const segments = segmentsOf(relativePath);

  if (segments.length === 0) {
    return false;
  }

  const name = segments[segments.length - 1];
  let parent: FileSystemDirectoryHandle;

  try {
    parent = await ensureDirectoryReadOnly(root, segments.slice(0, -1));
  } catch (error) {
    if (isMissingError(error)) {
      return false;
    }

    throw error;
  }

  try {
    await parent.removeEntry(name, { recursive });
    return true;
  } catch (error) {
    if (isMissingError(error)) {
      return false;
    }

    throw error;
  }
}

async function ensureDirectoryReadOnly(
  root: FileSystemDirectoryHandle,
  segments: string[],
): Promise<FileSystemDirectoryHandle> {
  let current = root;

  for (const segment of segments) {
    current = await current.getDirectoryHandle(segment);
  }

  return current;
}

export type CollectHandleFilesOptions = {
  /** Skip a directory or file (return true to ignore it and its subtree). */
  skip?: (relativePath: string, kind: "file" | "directory") => boolean;
};

/** Recursively collect file fingerprints keyed by slash-normalized relative path. */
export async function collectHandleFiles(
  root: FileSystemDirectoryHandle,
  options: CollectHandleFilesOptions = {},
): Promise<Map<string, FileFingerprint>> {
  const files = new Map<string, FileFingerprint>();

  async function visit(directory: FileSystemDirectoryHandle, prefix: string): Promise<void> {
    for await (const child of directory.values()) {
      const relativePath = prefix.length === 0 ? child.name : `${prefix}/${child.name}`;
      const kind = child.kind === "directory" ? "directory" : "file";

      if (options.skip?.(relativePath, kind) === true) {
        continue;
      }

      if (child.kind === "directory") {
        await visit(child as FileSystemDirectoryHandle, relativePath);
        continue;
      }

      const file = await (child as FileSystemFileHandle).getFile();

      files.set(relativePath, { size: file.size, mtime: file.lastModified });
    }
  }

  await visit(root, "");

  return files;
}

export async function readJsonFileHandle<T>(
  root: FileSystemDirectoryHandle,
  relativePath: string,
): Promise<T | undefined> {
  const bytes = await readHandleFile(root, relativePath);

  if (bytes == null) {
    return undefined;
  }

  try {
    return JSON.parse(new TextDecoder().decode(bytes)) as T;
  } catch {
    return undefined;
  }
}

export async function writeJsonFileHandle(
  root: FileSystemDirectoryHandle,
  relativePath: string,
  value: unknown,
): Promise<FileFingerprint> {
  const bytes = new TextEncoder().encode(`${JSON.stringify(value, null, 2)}\n`);

  return writeHandleFile(root, relativePath, bytes);
}

export async function ensurePermission(
  handle: FileSystemDirectoryHandle,
  request: boolean,
): Promise<boolean> {
  const options: FileSystemHandlePermissionDescriptor = { mode: "readwrite" };

  try {
    if (typeof handle.queryPermission !== "function") {
      return true;
    }

    const current = await handle.queryPermission(options);

    if (current === "granted") {
      return true;
    }

    if (!request || typeof handle.requestPermission !== "function") {
      return false;
    }

    return (await handle.requestPermission(options)) === "granted";
  } catch {
    return false;
  }
}
