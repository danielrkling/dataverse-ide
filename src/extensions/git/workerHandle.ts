import type { WorkspaceFs } from "../node-runtime/workspace.js";

export type TrackedChange = {
  path: string;
  kind: "write" | "delete";
};

function domError(name: string, message: string): Error {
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

  return new TextEncoder().encode(String(data));
}

async function toBytesAsync(data: unknown): Promise<Uint8Array> {
  if (typeof data === "object" && data != null && "arrayBuffer" in data) {
    const method = (data as { arrayBuffer?: unknown }).arrayBuffer;

    if (typeof method === "function") {
      return new Uint8Array(await (method as () => Promise<ArrayBuffer>).call(data));
    }
  }

  return toBytes(data);
}

export function createTrackedWorkspaceHandle(
  fs: WorkspaceFs,
  changes: Map<string, "write" | "delete">,
): FileSystemDirectoryHandle {
  function mark(path: string, kind: "write" | "delete"): void {
    changes.set(path, kind);
  }

  function createFileHandle(relativePath: string, name: string): FileSystemFileHandle {
    const handle = {
      kind: "file" as const,
      name,

      async getFile(): Promise<File> {
        const stat = await fs.stat(relativePath);

        if (stat == null || isDirectoryType(stat.type)) {
          throw domError("NotFoundError", `File not found: ${relativePath}`);
        }

        const bytes = await fs.readBytes(relativePath);

        if (bytes == null) {
          throw domError("NotFoundError", `File not found: ${relativePath}`);
        }

        return {
          name,
          size: bytes.byteLength,
          lastModified: stat.mtime,
          type: "",
          webkitRelativePath: "",
          async arrayBuffer() {
            return bytes.slice().buffer;
          },
          async text() {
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

            await fs.writeFile(relativePath, merged);
            mark(relativePath, "write");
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
        let stat;

        try {
          stat = await fs.stat(childPath);
        } catch {
          stat = undefined;
        }

        if (stat != null) {
          if (!isDirectoryType(stat.type)) {
            throw domError("TypeMismatchError", `${childPath} is not a directory.`);
          }

          return createDirectoryHandle(childPath, child);
        }

        if (options?.create !== true) {
          throw domError("NotFoundError", `Directory not found: ${childPath}`);
        }

        await fs.createDirectory(childPath);
        return createDirectoryHandle(childPath, child);
      },

      async getFileHandle(
        child: string,
        options?: FileSystemGetFileOptions,
      ): Promise<FileSystemFileHandle> {
        const childPath = joinChild(child);
        let stat;

        try {
          stat = await fs.stat(childPath);
        } catch {
          stat = undefined;
        }

        if (stat != null) {
          if (isDirectoryType(stat.type)) {
            throw domError("TypeMismatchError", `${childPath} is a directory.`);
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
        let stat;

        try {
          stat = await fs.stat(childPath);
        } catch {
          stat = undefined;
        }

        if (stat == null) {
          throw domError("NotFoundError", `Entry not found: ${childPath}`);
        }

        if (isDirectoryType(stat.type) && options?.recursive !== true) {
          const entries = (await fs.readDirectory(childPath)) ?? [];

          if (entries.length > 0) {
            throw domError("InvalidModificationError", `Directory not empty: ${childPath}`);
          }
        }

        await fs.deletePath(childPath, options?.recursive === true);
        mark(childPath, "delete");
      },

      async *entries(): AsyncIterableIterator<[string, FileSystemHandle]> {
        const entries = (await fs.readDirectory(relativePath)) ?? [];

        for (const [childName, type] of [...entries].sort((a, b) => a[0].localeCompare(b[0]))) {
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
    };

    return handle as unknown as FileSystemDirectoryHandle;
  }

  return createDirectoryHandle("", "workspace");
}
