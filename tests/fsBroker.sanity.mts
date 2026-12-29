/*
 * End-to-end SharedArrayBuffer filesystem broker sanity test.
 *
 * Runs the broker in one worker_thread and a runtime fs client in another so
 * Atomics.wait is allowed on both sides. The broker talks to an in-memory
 * FileSystemDirectoryHandle fake; the client exercises the real broker
 * protocol, chunked file transfers and the fs shim's broker branches.
 *
 * Run: npx tsx tests/fsBroker.sanity.mts
 */

import assert from "node:assert/strict";
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";

const BROKER_SAB_BYTES = 64 + 4 * 1024 * 1024;

if (isMainThread) {
  const sab = new SharedArrayBuffer(BROKER_SAB_BYTES);
  const server = new Worker(new URL(import.meta.url), {
    execArgv: ["--import", "tsx"],
    workerData: { role: "server", sab },
  });

  await new Promise<void>((resolve, reject) => {
    server.once("message", (message) => {
      if (message === "server-ready") {
        resolve();
      } else {
        reject(new Error(`Unexpected server message: ${String(message)}`));
      }
    });
    server.once("error", reject);
  });

  const client = new Worker(new URL(import.meta.url), {
    execArgv: ["--import", "tsx"],
    workerData: { role: "client", sab },
  });

  await new Promise<void>((resolve, reject) => {
    client.once("message", (message) => {
      if (message === "client-ok") {
        resolve();
      } else {
        reject(new Error(`Client failed: ${String(message)}`));
      }
    });
    client.once("error", reject);
    client.once("exit", (code) => {
      if (code !== 0) {
        reject(new Error(`Client worker exited with code ${code}`));
      }
    });
  });

  await client.terminate();
  await server.terminate();
  console.log("fs broker sanity: ok");
} else if (workerData.role === "server") {
  const sab = workerData.sab as SharedArrayBuffer;
  const root = createFakeRootHandle();

  parentPort?.postMessage("server-ready");

  const { serveFsBroker } = await import("../src/extensions/node-runtime/fsBrokerCore.ts");

  await serveFsBroker({ root, sab, writable: true });
} else if (workerData.role === "client") {
  try {
    const { FsBrokerClient, createBrokerWorkspaceFs } =
      await import("../src/extensions/node-runtime/fsBrokerClient.ts");
    const { createRuntimeFs } = await import("../src/extensions/node-runtime/fsShim.ts");
    const broker = new FsBrokerClient(workerData.sab as SharedArrayBuffer);
    const runtimeFs = createRuntimeFs({
      reader: createBrokerWorkspaceFs(broker),
      cwd: "/",
      writable: true,
      broker,
    });

    const syncFs = runtimeFs.fs as {
      readFileSync: (path: string, encoding?: string) => string | Uint8Array;
      writeFileSync: (path: string, data: string | Uint8Array) => void;
      mkdirSync: (path: string, options?: { recursive?: boolean }) => void;
      readdirSync: (
        path: string,
        options?: { withFileTypes?: boolean },
      ) => string[] | Array<{ name: string; isDirectory: () => boolean }>;
      statSync: (path: string) => {
        isDirectory: () => boolean;
        isFile: () => boolean;
        size: number;
      };
      existsSync: (path: string) => boolean;
      unlinkSync: (path: string) => void;
      rmdirSync: (path: string) => void;
      rmSync: (path: string, options?: { recursive?: boolean; force?: boolean }) => void;
      renameSync: (from: string, to: string) => void;
      copyFileSync: (from: string, to: string) => void;
      openSync: (path: string, flags: string) => number;
      closeSync: (fd: number) => void;
      readSync: (
        fd: number,
        buffer: Uint8Array,
        offset: number,
        length: number,
        position: number | null,
      ) => number;
      writeSync: (
        fd: number,
        data: Uint8Array | string,
        offset?: number,
        length?: number,
        position?: number | null,
      ) => number;
    };

    /*
     * A fresh path is readable synchronously immediately after writing it:
     * no hydration or retry loop is involved.
     */
    syncFs.writeFileSync("src/hello.txt", "hello broker");
    assert.equal(syncFs.readFileSync("src/hello.txt", "utf8"), "hello broker");
    assert.equal(syncFs.existsSync("src/hello.txt"), true);
    assert.equal(syncFs.statSync("src/hello.txt").isFile(), true);
    assert.equal(syncFs.statSync("src").isDirectory(), true);

    syncFs.mkdirSync("src/nested", { recursive: true });
    syncFs.writeFileSync("src/nested/a.txt", "a");
    syncFs.writeFileSync("src/nested/b.txt", "b");

    const dirents = syncFs.readdirSync("src/nested", { withFileTypes: true }) as Array<{
      name: string;
      isDirectory: () => boolean;
    }>;

    assert.deepEqual(
      dirents.map((entry) => entry.name),
      ["a.txt", "b.txt"],
    );

    /*
     * Large files travel through fixed-size SAB chunks instead of one giant
     * shared buffer.
     */
    const large = new Uint8Array(2 * 1024 * 1024 + 137);
    for (let index = 0; index < large.length; index += 1) {
      large[index] = index % 251;
    }

    syncFs.writeFileSync("src/large.bin", large);
    const roundTrip = syncFs.readFileSync("src/large.bin") as Uint8Array;
    assert.equal(roundTrip.byteLength, large.byteLength);
    assert.deepEqual(Buffer.from(roundTrip), Buffer.from(large));

    /*
     * File descriptors read and write through the broker on close.
     */
    const fd = syncFs.openSync("src/hello.txt", "r+");
    const buffer = new Uint8Array(5);
    assert.equal(syncFs.readSync(fd, buffer, 0, 5, 0), 5);
    assert.equal(new TextDecoder().decode(buffer), "hello");
    syncFs.writeSync(fd, new TextEncoder().encode("HELLO"), 0, 5, 0);
    syncFs.closeSync(fd);
    assert.equal(syncFs.readFileSync("src/hello.txt", "utf8"), "HELLO broker");

    syncFs.copyFileSync("src/hello.txt", "src/copy.txt");
    assert.equal(syncFs.readFileSync("src/copy.txt", "utf8"), "HELLO broker");

    syncFs.renameSync("src/nested", "src/moved");
    assert.equal(syncFs.existsSync("src/nested"), false);
    assert.equal(syncFs.readFileSync("src/moved/a.txt", "utf8"), "a");

    assert.throws(
      () => syncFs.readFileSync("src/missing.txt"),
      (error: { code?: string }) => error.code === "ENOENT",
    );
    assert.throws(
      () => syncFs.readFileSync("src"),
      (error: { code?: string }) => error.code === "EISDIR",
    );
    syncFs.unlinkSync("src/moved/a.txt");
    assert.equal(syncFs.existsSync("src/moved/a.txt"), false);
    syncFs.rmSync("src/moved", { recursive: true });
    assert.equal(syncFs.existsSync("src/moved"), false);

    /* Async fs.promises also routes through the broker, not a second handle. */
    const promises = runtimeFs.promises as {
      writeFile: (path: string, data: string) => Promise<void>;
      readFile: (path: string, encoding: string) => Promise<string>;
      appendFile: (path: string, data: string) => Promise<void>;
      readdir: (path: string) => Promise<string[]>;
      stat: (path: string) => Promise<{ isFile: () => boolean }>;
    };

    await promises.writeFile("async/created.txt", "created");
    await promises.appendFile("async/created.txt", "+appended");
    assert.equal(await promises.readFile("async/created.txt", "utf8"), "created+appended");
    assert.equal((await promises.stat("async/created.txt")).isFile(), true);
    assert.deepEqual(await promises.readdir("async"), ["created.txt"]);

    const flushed = await runtimeFs.flush();

    assert.equal(flushed.errors.length, 0);
    assert.ok(flushed.changed.includes("src/hello.txt"));
    assert.ok(flushed.changed.includes("src/large.bin"));
    assert.ok(flushed.changed.includes("async/created.txt"));

    const changeKinds = new Map(
      (flushed.changes ?? []).map((change) => [change.path, change.kind]),
    );

    assert.equal(changeKinds.get("src/hello.txt"), "write");
    assert.equal(changeKinds.get("src/moved"), "delete");

    parentPort?.postMessage("client-ok");
  } catch (error) {
    parentPort?.postMessage(
      error instanceof Error ? `${error.stack ?? error.message}` : String(error),
    );
    process.exitCode = 1;
  }
}

function createFakeRootHandle(): FileSystemDirectoryHandle {
  const files = new Map<string, Uint8Array>();
  const directories = new Set<string>([""]);
  const openSync = new Set<string>();

  function requireParent(path: string): string {
    const index = path.lastIndexOf("/");
    const parent = index < 0 ? "" : path.slice(0, index);

    if (!directories.has(parent)) {
      throw new DOMException(`Parent not found: ${parent}`, "NotFoundError");
    }

    return parent;
  }

  function childPaths(path: string): string[] {
    const prefix = path.length === 0 ? "" : `${path}/`;
    const result: string[] = [];

    for (const directory of directories) {
      if (directory === path || !directory.startsWith(prefix)) {
        continue;
      }

      const rest = directory.slice(prefix.length);

      if (rest.length > 0 && !rest.includes("/")) {
        result.push(directory);
      }
    }

    for (const file of files.keys()) {
      if (!file.startsWith(prefix)) {
        continue;
      }

      const rest = file.slice(prefix.length);

      if (rest.length > 0 && !rest.includes("/")) {
        result.push(file);
      }
    }

    return result.sort();
  }

  function nameOf(path: string): string {
    const index = path.lastIndexOf("/");
    return index < 0 ? path : path.slice(index + 1);
  }

  function fileHandle(path: string, name = nameOf(path)): FileSystemFileHandle {
    const handle = {
      kind: "file" as const,
      name,

      async getFile() {
        const bytes = files.get(path);

        if (bytes == null) {
          throw new DOMException(`File not found: ${path}`, "NotFoundError");
        }

        return {
          name,
          size: bytes.byteLength,
          lastModified: Date.now(),
          type: "",
          async arrayBuffer() {
            return bytes.slice().buffer;
          },
          async text() {
            return new TextDecoder().decode(bytes);
          },
        } as unknown as File;
      },

      async createWritable() {
        const chunks: Uint8Array[] = [];
        let closed = false;

        return {
          async write(data: unknown) {
            if (typeof data === "string") {
              chunks.push(new TextEncoder().encode(data));
            } else if (data instanceof Uint8Array) {
              chunks.push(data.slice());
            } else if (data instanceof ArrayBuffer) {
              chunks.push(new Uint8Array(data.slice(0)));
            }
          },
          async close() {
            if (closed) return;
            closed = true;
            const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
            const merged = new Uint8Array(total);
            let offset = 0;

            for (const chunk of chunks) {
              merged.set(chunk, offset);
              offset += chunk.byteLength;
            }

            files.set(path, merged);
          },
          async abort() {
            closed = true;
            chunks.length = 0;
          },
        } as unknown as FileSystemWritableFileStream;
      },

      async createSyncAccessHandle() {
        if (openSync.has(path)) {
          throw new DOMException("File is locked.", "NoModificationAllowedError");
        }

        openSync.add(path);

        if (!files.has(path)) {
          files.set(path, new Uint8Array(0));
        }

        return {
          getSize() {
            return files.get(path)?.byteLength ?? 0;
          },
          read(buffer: Uint8Array, options?: { at?: number }) {
            const source = files.get(path) ?? new Uint8Array(0);
            const at = options?.at ?? 0;
            const available = Math.max(0, source.byteLength - at);
            const count = Math.min(buffer.byteLength, available);

            if (count > 0) {
              buffer.set(source.subarray(at, at + count));
            }

            return count;
          },
          write(data: Uint8Array, options?: { at?: number }) {
            const at = options?.at ?? 0;
            const current = files.get(path) ?? new Uint8Array(0);
            const end = at + data.byteLength;

            if (end > current.byteLength) {
              const next = new Uint8Array(end);
              next.set(current);
              files.set(path, next);
            }

            const target = files.get(path) as Uint8Array;
            target.set(data, at);

            return data.byteLength;
          },
          truncate(size: number) {
            const current = files.get(path) ?? new Uint8Array(0);
            const next = new Uint8Array(size);
            next.set(current.subarray(0, Math.min(size, current.byteLength)));
            files.set(path, next);
          },
          flush() {},
          close() {
            openSync.delete(path);
          },
        } as unknown as FileSystemSyncAccessHandle;
      },

      async isSameEntry(other: FileSystemHandle) {
        return other === (handle as unknown);
      },
    };

    return handle as unknown as FileSystemFileHandle;
  }

  function directoryHandle(
    path: string,
    name = path.length === 0 ? "root" : nameOf(path),
  ): FileSystemDirectoryHandle {
    const handle = {
      kind: "directory" as const,
      name,

      async getDirectoryHandle(child: string, options?: { create?: boolean }) {
        const childPath = path.length === 0 ? child : `${path}/${child}`;

        if (files.has(childPath)) {
          throw new DOMException("Is a file.", "TypeMismatchError");
        }

        if (!directories.has(childPath)) {
          if (options?.create !== true) {
            throw new DOMException(`Directory not found: ${childPath}`, "NotFoundError");
          }

          requireParent(childPath);
          directories.add(childPath);
        }

        return directoryHandle(childPath, child);
      },

      async getFileHandle(child: string, options?: { create?: boolean }) {
        const childPath = path.length === 0 ? child : `${path}/${child}`;

        if (directories.has(childPath)) {
          throw new DOMException("Is a directory.", "TypeMismatchError");
        }

        if (!files.has(childPath)) {
          if (options?.create !== true) {
            throw new DOMException(`File not found: ${childPath}`, "NotFoundError");
          }

          requireParent(childPath);
          files.set(childPath, new Uint8Array(0));
        }

        return fileHandle(childPath, child);
      },

      async removeEntry(child: string, options?: { recursive?: boolean }) {
        const childPath = path.length === 0 ? child : `${path}/${child}`;
        const isDirectory = directories.has(childPath);

        if (!isDirectory && !files.has(childPath)) {
          throw new DOMException(`Entry not found: ${childPath}`, "NotFoundError");
        }

        if (isDirectory) {
          const children = childPaths(childPath);

          if (children.length > 0 && options?.recursive !== true) {
            throw new DOMException("Directory not empty.", "InvalidModificationError");
          }

          const prefix = `${childPath}/`;

          for (const file of [...files.keys()]) {
            if (file === childPath || file.startsWith(prefix)) {
              files.delete(file);
            }
          }

          for (const directory of [...directories]) {
            if (directory === childPath || directory.startsWith(prefix)) {
              directories.delete(directory);
            }
          }
        } else {
          files.delete(childPath);
        }
      },

      async *values() {
        for (const childPath of childPaths(path)) {
          yield directories.has(childPath)
            ? directoryHandle(childPath, nameOf(childPath))
            : fileHandle(childPath, nameOf(childPath));
        }
      },

      async *entries() {
        for (const childPath of childPaths(path)) {
          yield [
            nameOf(childPath),
            directories.has(childPath)
              ? directoryHandle(childPath, nameOf(childPath))
              : fileHandle(childPath, nameOf(childPath)),
          ] as [string, FileSystemHandle];
        }
      },

      async *keys() {
        for (const childPath of childPaths(path)) {
          yield nameOf(childPath);
        }
      },

      async isSameEntry(other: FileSystemHandle) {
        return other === (handle as unknown);
      },
    };

    return handle as unknown as FileSystemDirectoryHandle;
  }

  return directoryHandle("");
}
