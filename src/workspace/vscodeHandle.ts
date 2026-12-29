import type * as vscodeType from "vscode";

/*
 * FileSystemDirectoryHandle-compatible adapter over `vscode.workspace.fs`.
 *
 * Mirrored workspaces route Git through the workspace provider so every write
 * is journaled by the mirror sync engine (background write-back, status bar,
 * change events). Git code only needs the small subset of the FSA handle API
 * implemented here.
 */

const VSCODE_FS_HANDLE = Symbol.for("dataverse-ide.vscode-fs-handle");

function domError(
  name:
    | "NotFoundError"
    | "TypeMismatchError"
    | "InvalidModificationError"
    | "NoModificationAllowedError",
  message: string,
): Error {
  try {
    return new DOMException(message, name);
  } catch {
    const error = new Error(message);
    error.name = name;
    return error;
  }
}

function isDirectoryType(type: number): boolean {
  return (type & 2) !== 0;
}

function toBytes(data: unknown): Uint8Array {
  if (typeof data === "string") {
    return new TextEncoder().encode(data);
  }

  if (data instanceof ArrayBuffer) {
    return new Uint8Array(data.slice(0));
  }

  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength));
  }

  if (typeof data === "object" && data != null && "arrayBuffer" in data) {
    // Blob-like values are handled asynchronously in the writable below.
    throw new Error("Blob writes must be converted before toBytes().");
  }

  return new TextEncoder().encode(String(data));
}

async function toBytesAsync(data: unknown): Promise<Uint8Array> {
  if (typeof data === "object" && data != null && "arrayBuffer" in data) {
    const arrayBuffer = (data as { arrayBuffer(): Promise<ArrayBuffer> }).arrayBuffer;

    if (typeof arrayBuffer === "function") {
      return new Uint8Array((await arrayBuffer.call(data)).slice(0));
    }
  }

  return toBytes(data);
}

export function isVscodeFsHandle(handle: unknown): boolean {
  return (
    typeof handle === "object" &&
    handle != null &&
    (handle as Record<symbol, unknown>)[VSCODE_FS_HANDLE] === true
  );
}

export function createVscodeHandle(
  vscode: typeof vscodeType,
  rootUri: vscodeType.Uri,
  rootName: string,
): FileSystemDirectoryHandle {
  const uriFor = (relativePath: string): vscodeType.Uri => {
    const segments = relativePath.split("/").filter((segment) => segment.length > 0);

    return segments.length === 0 ? rootUri : vscode.Uri.joinPath(rootUri, ...segments);
  };

  async function statOf(relativePath: string) {
    try {
      return await vscode.workspace.fs.stat(uriFor(relativePath));
    } catch {
      return undefined;
    }
  }

  async function ensureDirectory(relativePath: string): Promise<void> {
    let current = "";

    for (const segment of relativePath.split("/").filter((part) => part.length > 0)) {
      current = current.length === 0 ? segment : `${current}/${segment}`;

      const stat = await statOf(current);

      if (stat == null) {
        try {
          await vscode.workspace.fs.createDirectory(uriFor(current));
        } catch {
          // A concurrent operation may have created it.
          if ((await statOf(current)) == null) {
            throw domError("NotFoundError", `Could not create directory ${current}.`);
          }
        }
      } else if (!isDirectoryType(stat.type)) {
        throw domError("TypeMismatchError", `Entry ${current} exists and is not a directory.`);
      }
    }
  }

  function createFileHandle(relativePath: string, name: string): FileSystemFileHandle {
    const handle = {
      kind: "file" as const,
      name,

      async getFile(): Promise<File> {
        const stat = await statOf(relativePath);

        if (stat == null || isDirectoryType(stat.type)) {
          throw domError("NotFoundError", `File not found: ${relativePath}`);
        }

        const bytes = await vscode.workspace.fs.readFile(uriFor(relativePath));

        return {
          name,
          size: bytes.byteLength,
          lastModified: stat.mtime,
          type: "",
          webkitRelativePath: "",
          async arrayBuffer(): Promise<ArrayBuffer> {
            return bytes.slice().buffer;
          },
          async text(): Promise<string> {
            return new TextDecoder().decode(bytes);
          },
          slice() {
            return new Blob([bytes as unknown as BlobPart]).slice();
          },
        } as unknown as File;
      },

      async createWritable(): Promise<FileSystemWritableFileStream> {
        const chunks: Uint8Array[] = [];
        let closed = false;

        const writable = {
          async write(data: unknown): Promise<void> {
            chunks.push(await toBytesAsync(data));
          },

          async close(): Promise<void> {
            if (closed) {
              return;
            }

            closed = true;

            const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
            const merged = new Uint8Array(total);
            let offset = 0;

            for (const chunk of chunks) {
              merged.set(chunk, offset);
              offset += chunk.byteLength;
            }

            const slash = relativePath.lastIndexOf("/");
            const parent = slash < 0 ? "" : relativePath.slice(0, slash);

            if (parent.length > 0) {
              await ensureDirectory(parent);
            }

            await vscode.workspace.fs.writeFile(uriFor(relativePath), merged);
          },

          async abort(): Promise<void> {
            closed = true;
            chunks.length = 0;
          },
        };

        return writable as unknown as FileSystemWritableFileStream;
      },

      async isSameEntry(other: FileSystemHandle): Promise<boolean> {
        return other === (handle as unknown);
      },

      async queryPermission(): Promise<PermissionState> {
        return "granted";
      },

      async requestPermission(): Promise<PermissionState> {
        return "granted";
      },

      [VSCODE_FS_HANDLE]: true,
    };

    return handle as unknown as FileSystemFileHandle;
  }

  function createDirectoryHandle(relativePath: string, name: string): FileSystemDirectoryHandle {
    const joinChild = (child: string): string =>
      relativePath.length === 0 ? child : `${relativePath}/${child}`;

    const handle = {
      kind: "directory" as const,
      name,

      async getDirectoryHandle(
        child: string,
        options?: FileSystemGetDirectoryOptions,
      ): Promise<FileSystemDirectoryHandle> {
        const childPath = joinChild(child);
        const stat = await statOf(childPath);

        if (stat != null) {
          if (!isDirectoryType(stat.type)) {
            throw domError("TypeMismatchError", `${childPath} exists and is not a directory.`);
          }

          return createDirectoryHandle(childPath, child);
        }

        if (options?.create !== true) {
          throw domError("NotFoundError", `Directory not found: ${childPath}`);
        }

        await ensureDirectory(childPath);

        return createDirectoryHandle(childPath, child);
      },

      async getFileHandle(
        child: string,
        options?: FileSystemGetFileOptions,
      ): Promise<FileSystemFileHandle> {
        const childPath = joinChild(child);
        const stat = await statOf(childPath);

        if (stat != null) {
          if (isDirectoryType(stat.type)) {
            throw domError("TypeMismatchError", `${childPath} exists and is a directory.`);
          }

          return createFileHandle(childPath, child);
        }

        if (options?.create !== true) {
          throw domError("NotFoundError", `File not found: ${childPath}`);
        }

        return createFileHandle(childPath, child);
      },

      async removeEntry(child: string, options?: FileSystemRemoveOptions): Promise<void> {
        const childPath = joinChild(child);
        const stat = await statOf(childPath);

        if (stat == null) {
          throw domError("NotFoundError", `Entry not found: ${childPath}`);
        }

        if (isDirectoryType(stat.type)) {
          if (options?.recursive !== true) {
            const entries = await vscode.workspace.fs.readDirectory(uriFor(childPath));

            if (entries.length > 0) {
              throw domError("InvalidModificationError", `Directory not empty: ${childPath}`);
            }
          }
        }

        await vscode.workspace.fs.delete(uriFor(childPath), {
          recursive: options?.recursive === true,
          useTrash: false,
        });
      },

      async *entries(): AsyncIterableIterator<[string, FileSystemHandle]> {
        const entries = await vscode.workspace.fs.readDirectory(uriFor(relativePath));

        for (const [childName, type] of entries.sort((a, b) => a[0].localeCompare(b[0]))) {
          const childPath = joinChild(childName);

          yield [
            childName,
            isDirectoryType(type)
              ? createDirectoryHandle(childPath, childName)
              : createFileHandle(childPath, childName),
          ];
        }
      },

      async *keys(): AsyncIterableIterator<string> {
        for await (const [childName] of handle.entries()) {
          yield childName;
        }
      },

      async *values(): AsyncIterableIterator<FileSystemHandle> {
        for await (const [, child] of handle.entries()) {
          yield child;
        }
      },

      async isSameEntry(other: FileSystemHandle): Promise<boolean> {
        return other === (handle as unknown);
      },

      async queryPermission(): Promise<PermissionState> {
        return "granted";
      },

      async requestPermission(): Promise<PermissionState> {
        return "granted";
      },

      [VSCODE_FS_HANDLE]: true,
    };

    return handle as unknown as FileSystemDirectoryHandle;
  }

  return createDirectoryHandle("", rootName);
}
