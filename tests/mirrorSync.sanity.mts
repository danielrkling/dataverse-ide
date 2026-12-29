/*
 * Mirror path model + sync engine sanity harness.
 *
 * Run: npx tsx tests/mirrorSync.sanity.mts
 */

import assert from "node:assert/strict";

import {
  findMountOwner,
  isBrowserOnlyPath,
  localToMirrorRelativePath,
  mirrorPathForMount,
  mirrorToLocalRelativePath,
  normalizePathMappings,
  normalizeVirtualPath,
  type MirroredWorkspaceRecord,
} from "../src/workspace/mirrorModel.ts";
import { MirrorSyncEngine } from "../src/workspace/mirrorSync.ts";

let mtimeCounter = 1;

function notFound(name = "NotFoundError"): Error {
  const error = new Error(name);

  error.name = name;

  return error;
}

class FakeFileHandle {
  readonly kind = "file";

  constructor(
    readonly name: string,
    private readonly owner: FakeDirectoryHandle,
    private content: Uint8Array,
    private mtime: number,
  ) {}

  async getFile(): Promise<File> {
    const content = this.content;

    return {
      name: this.name,
      size: content.length,
      lastModified: this.mtime,
      async arrayBuffer() {
        return content.slice().buffer;
      },
      async text() {
        return new TextDecoder().decode(content);
      },
    } as unknown as File;
  }

  async createWritable() {
    const self = this;
    let next = new Uint8Array(0);

    return {
      async write(data: unknown) {
        if (data instanceof Uint8Array) {
          next = data.slice();
        } else if (data instanceof ArrayBuffer) {
          next = new Uint8Array(data.slice(0));
        } else if (ArrayBuffer.isView(data)) {
          next = new Uint8Array(
            data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength),
          );
        } else {
          next = new TextEncoder().encode(String(data));
        }
      },
      async close() {
        self.content = next;
        self.mtime = mtimeCounter++;
        self.owner.recordWrite();
      },
      async abort() {},
    };
  }

  setContentFromTest(bytes: Uint8Array): void {
    this.content = bytes;
    this.mtime = mtimeCounter++;
  }
}

class FakeDirectoryHandle {
  readonly kind = "directory";
  readonly dirs = new Map<string, FakeDirectoryHandle>();
  readonly files = new Map<string, FakeFileHandle>();
  writes = 0;

  constructor(readonly name: string) {}

  recordWrite(): void {
    this.writes += 1;
  }

  async getDirectoryHandle(
    name: string,
    options?: FileSystemGetDirectoryOptions,
  ): Promise<FileSystemDirectoryHandle> {
    const existing = this.dirs.get(name);

    if (existing != null) {
      return existing as unknown as FileSystemDirectoryHandle;
    }

    if (this.files.has(name)) {
      throw notFound("TypeMismatchError");
    }

    if (options?.create !== true) {
      throw notFound();
    }

    const dir = new FakeDirectoryHandle(name);

    this.dirs.set(name, dir);

    return dir as unknown as FileSystemDirectoryHandle;
  }

  async getFileHandle(
    name: string,
    options?: FileSystemGetFileOptions,
  ): Promise<FileSystemFileHandle> {
    const existing = this.files.get(name);

    if (existing != null) {
      return existing as unknown as FileSystemFileHandle;
    }

    if (this.dirs.has(name)) {
      throw notFound("TypeMismatchError");
    }

    if (options?.create !== true) {
      throw notFound();
    }

    const file = new FakeFileHandle(name, this, new Uint8Array(0), mtimeCounter++);

    this.files.set(name, file);

    return file as unknown as FileSystemFileHandle;
  }

  async removeEntry(name: string, options?: FileSystemRemoveOptions): Promise<void> {
    if (this.files.delete(name)) {
      return;
    }

    const dir = this.dirs.get(name);

    if (dir == null) {
      throw notFound();
    }

    if (!options?.recursive && (dir.dirs.size > 0 || dir.files.size > 0)) {
      throw notFound("InvalidModificationError");
    }

    this.dirs.delete(name);
  }

  async *values(): AsyncIterableIterator<FileSystemHandle> {
    for (const dir of this.dirs.values()) {
      yield dir as unknown as FileSystemHandle;
    }

    for (const file of this.files.values()) {
      yield file as unknown as FileSystemHandle;
    }
  }

  // Test helpers ---------------------------------------------------------

  async putText(path: string, text: string): Promise<void> {
    await this.putBytes(path, new TextEncoder().encode(text));
  }

  async putBytes(path: string, bytes: Uint8Array): Promise<void> {
    const parts = path.split("/");
    let current: FakeDirectoryHandle = this;

    for (const part of parts.slice(0, -1)) {
      current =
        current.dirs.get(part) ??
        (() => {
          const next = new FakeDirectoryHandle(part);

          current.dirs.set(part, next);
          return next;
        })();
    }

    const name = parts[parts.length - 1];
    let file = current.files.get(name);

    if (file == null) {
      file = new FakeFileHandle(name, current, new Uint8Array(0), mtimeCounter++);
      current.files.set(name, file);
    }

    file.setContentFromTest(bytes.slice());
  }

  readTextSync(path: string): string | undefined {
    const parts = path.split("/");
    let current: FakeDirectoryHandle = this;

    for (const part of parts.slice(0, -1)) {
      const next = current.dirs.get(part);

      if (next == null) {
        return undefined;
      }

      current = next;
    }

    const file = current.files.get(parts[parts.length - 1]);

    if (file == null) {
      return undefined;
    }

    // Access private content through getFile asynchronously is awkward in
    // sync helper; tests use readText instead.
    throw new Error("use readText");
  }

  async readText(path: string): Promise<string | undefined> {
    const parts = path.split("/");
    let current: FakeDirectoryHandle = this;

    for (const part of parts.slice(0, -1)) {
      const next = current.dirs.get(part);

      if (next == null) {
        return undefined;
      }

      current = next;
    }

    const file = current.files.get(parts[parts.length - 1]);

    if (file == null) {
      return undefined;
    }

    return (await file.getFile()).text();
  }

  async deleteFromTest(path: string): Promise<void> {
    const parts = path.split("/");
    let current: FakeDirectoryHandle = this;

    for (const part of parts.slice(0, -1)) {
      const next = current.dirs.get(part);

      if (next == null) {
        return;
      }

      current = next;
    }

    current.files.delete(parts[parts.length - 1]);
  }
}

// 1. Pure path model -------------------------------------------------------

const mounts = [
  { id: "root", label: "root", virtualPath: "/", handle: {} as FileSystemDirectoryHandle },
  { id: "git", label: "git", virtualPath: "/.git", handle: {} as FileSystemDirectoryHandle },
];

assert.equal(normalizeVirtualPath("repo/"), "/repo");
assert.equal(mirrorPathForMount({ virtualPath: "/" }, "src/a.ts"), "src/a.ts");
assert.equal(mirrorPathForMount({ virtualPath: "/repo" }, "src/a.ts"), "repo/src/a.ts");
assert.equal(findMountOwner(mounts, ".git/HEAD")?.mount.id, "git");
assert.equal(findMountOwner(mounts, ".git/HEAD")?.relativePath, "HEAD");
assert.equal(findMountOwner(mounts, "src/a.ts")?.mount.id, "root");
assert.equal(isBrowserOnlyPath("node_modules/pkg/index.js", ["node_modules"]), true);
assert.equal(isBrowserOnlyPath("app/node_modules/pkg/index.js", ["node_modules"]), true);
assert.equal(isBrowserOnlyPath("src/index.ts", ["node_modules"]), false);
assert.equal(localToMirrorRelativePath("_git/HEAD"), ".git/HEAD");
assert.equal(localToMirrorRelativePath("sub/_git/HEAD"), "sub/.git/HEAD");
assert.equal(mirrorToLocalRelativePath(".git/HEAD"), "_git/HEAD");
assert.equal(
  localToMirrorRelativePath("_meta/HEAD", [{ local: "_meta", opfs: ".git" }]),
  ".git/HEAD",
);
assert.deepEqual(
  normalizePathMappings([
    { local: "a/b", opfs: "c" },
    { local: "_meta", opfs: ".git" },
  ]),
  [{ local: "_meta", opfs: ".git" }],
);

// 2. Engine pull / push / nested mounts / conflicts ------------------------

const opfsRoot = new FakeDirectoryHandle("");
const localRoot = new FakeDirectoryHandle("local-root");
const gitRoot = new FakeDirectoryHandle("git-dir");
const mirrorRoot = new FakeDirectoryHandle("mirror");

Object.defineProperty(globalThis, "navigator", {
  configurable: true,
  value: {
    storage: {
      async getDirectory() {
        return opfsRoot as unknown as FileSystemDirectoryHandle;
      },
    },
  },
});

const record: MirroredWorkspaceRecord = {
  id: "mirror:test",
  kind: "mirror",
  name: "Test",
  opfsDirectoryName: "test",
  mounts: [
    {
      id: "root",
      label: "local-root",
      virtualPath: "/",
      handle: localRoot as unknown as FileSystemDirectoryHandle,
    },
  ],
  browserOnlyDirs: ["node_modules"],
  createdAt: new Date().toISOString(),
  lastOpenedAt: new Date().toISOString(),
};

const savedRecords: MirroredWorkspaceRecord[] = [];
const engine = new MirrorSyncEngine({
  record,
  mirrorRoot: mirrorRoot as unknown as FileSystemDirectoryHandle,
  saveRecord: async (next) => {
    savedRecords.push(next);
  },
  backgroundWriteBack: false,
});

await engine.init();

await localRoot.putText("src/a.ts", "hello");
await localRoot.putText("node_modules/pkg/index.js", "ignored");
await localRoot.putText(".git/ignored", "from-root-before-mount");

const initialPull = await engine.pull({ requestPermissions: true });

assert.equal(initialPull.changed, 2);
assert.equal(initialPull.conflicts, 0);
assert.equal(await mirrorRoot.readText("src/a.ts"), "hello");
assert.equal(await mirrorRoot.readText("node_modules/pkg/index.js"), undefined);
assert.equal(await mirrorRoot.readText(".git/ignored"), "from-root-before-mount");

// Mirror edit -> push writes back to local.
await mirrorRoot.putText("src/a.ts", "hello2");
engine.recordMirrorMutation("src/a.ts", "write");
assert.equal(engine.getStatus().dirtyCount, 1);

const pushed = await engine.push({ requestPermissions: true });

assert.equal(pushed.changed, 1);
assert.equal(await localRoot.readText("src/a.ts"), "hello2");
assert.equal(engine.getStatus().dirtyCount, 0);

// Nested mount: /.git comes from gitRoot, replacing the parent mount's /.git.
await gitRoot.putText("config", "[core]");

const addMountResult = await engine.addMount({
  id: "git",
  label: "git-dir",
  virtualPath: "/.git",
  handle: gitRoot as unknown as FileSystemDirectoryHandle,
});

assert.equal(addMountResult.conflicts, 0);
assert.equal(addMountResult.deleted, 1);
assert.equal(await mirrorRoot.readText(".git/config"), "[core]");
assert.equal(await mirrorRoot.readText(".git/ignored"), undefined);

// Nested mount pull/push works independently of its virtual prefix.
await gitRoot.putText("HEAD", "ref: refs/heads/main");

const nestedPull = await engine.pull({ requestPermissions: true });

assert.equal(nestedPull.changed, 1);
assert.equal(await mirrorRoot.readText(".git/HEAD"), "ref: refs/heads/main");

await mirrorRoot.putText(".git/HEAD", "ref: refs/heads/feature");
engine.recordMirrorMutation(".git/HEAD", "write");
await engine.push({ requestPermissions: true });

assert.equal(await gitRoot.readText("HEAD"), "ref: refs/heads/feature");
assert.equal(await localRoot.readText(".git/HEAD"), undefined);

// Local change pulled into mirror.
await localRoot.putText("src/b.ts", "from-local");

const secondPull = await engine.pull({ requestPermissions: true });

assert.equal(secondPull.changed, 1);
assert.equal(await mirrorRoot.readText("src/b.ts"), "from-local");

// Both sides changed -> conflict, no overwrite.
await localRoot.putText("src/a.ts", "local-edit");
await mirrorRoot.putText("src/a.ts", "mirror-edit");
engine.recordMirrorMutation("src/a.ts", "write");

const conflictPush = await engine.push({ requestPermissions: true });

assert.equal(conflictPush.conflicts, 1);
assert.equal(await localRoot.readText("src/a.ts"), "local-edit");
assert.equal(engine.getStatus().conflictCount, 1);

// Conflict resolution: keep local version overwrites mirror and clears conflict.
await engine.resolveConflict("src/a.ts", "local");

assert.equal(await mirrorRoot.readText("src/a.ts"), "local-edit");
assert.equal(engine.getStatus().conflictCount, 0);
assert.equal(engine.getStatus().dirtyCount, 0);

// Conflict resolution: keep mirror version overwrites local.
await localRoot.putText("src/a.ts", "local-again");
await mirrorRoot.putText("src/a.ts", "mirror-again");
engine.recordMirrorMutation("src/a.ts", "write");
assert.equal((await engine.push({ requestPermissions: true })).conflicts, 1);
await engine.resolveConflict("src/a.ts", "mirror");
assert.equal(await localRoot.readText("src/a.ts"), "mirror-again");
assert.equal(engine.getStatus().conflictCount, 0);

// Replace linked folder replaces mirror contents under the mount path.
const newGitRoot = new FakeDirectoryHandle("new-git-dir");
await newGitRoot.putText("config", "[core]\n\tbare = false");

const replaceSummary = await engine.replaceMount(
  "git",
  newGitRoot as unknown as FileSystemDirectoryHandle,
);

assert.equal(replaceSummary.conflicts, 0);
assert.equal(await mirrorRoot.readText(".git/config"), "[core]\n\tbare = false");
assert.equal(await mirrorRoot.readText(".git/HEAD"), undefined);
assert.equal(await gitRoot.readText("HEAD"), "ref: refs/heads/feature");

// Removing a link with keep-files detaches its paths from parent sync.
const removeSummary = await engine.removeMount("git", { deleteMirrorFiles: false });

assert.equal(removeSummary.deleted, 0);
assert.equal(await mirrorRoot.readText(".git/config"), "[core]\n\tbare = false");
engine.recordMirrorMutation(".git/config", "write");
assert.equal(engine.getStatus().dirtyCount, 0);

// Exclude dirs setting skips matching paths on pull (at any depth).
await engine.setExcludedDirs(["node_modules", "dist"]);
await localRoot.putText("dist/out.js", "generated");
await engine.pull({ requestPermissions: true });
assert.equal(await mirrorRoot.readText("dist/out.js"), undefined);
await engine.setExcludedDirs(["node_modules"]);
await engine.pull({ requestPermissions: true });
assert.equal(await mirrorRoot.readText("dist/out.js"), "generated");

// Delete in mirror -> push removes local file.
await mirrorRoot.deleteFromTest("src/b.ts");
engine.recordMirrorMutation("src/b.ts", "delete");
await engine.push({ requestPermissions: true });

assert.equal(await localRoot.readText("src/b.ts"), undefined);

// Background write-back default on pushes mirror edits automatically.
const autoLocal = new FakeDirectoryHandle("auto-local");
const autoMirror = new FakeDirectoryHandle("auto-mirror");
const autoRecord: MirroredWorkspaceRecord = {
  ...record,
  id: "mirror:auto",
  opfsDirectoryName: "auto",
  mounts: [
    {
      id: "auto-root",
      label: "auto-local",
      virtualPath: "/",
      handle: autoLocal as unknown as FileSystemDirectoryHandle,
    },
  ],
};
await autoLocal.putText("file.txt", "v1");

const autoEngine = new MirrorSyncEngine({
  record: autoRecord,
  mirrorRoot: autoMirror as unknown as FileSystemDirectoryHandle,
  saveRecord: async () => {},
});

await autoEngine.init();
await autoEngine.pull({ requestPermissions: true });

// Git metadata mapping: local `_git` <-> mirror `.git`.
await autoLocal.putText("_git/HEAD", "ref: refs/heads/main");
await autoEngine.pull({ requestPermissions: true });
assert.equal(await autoMirror.readText(".git/HEAD"), "ref: refs/heads/main");
assert.equal(await autoMirror.readText("_git/HEAD"), undefined);

await autoMirror.putText(".git/HEAD", "ref: refs/heads/feature");
autoEngine.recordMirrorMutation(".git/HEAD", "write");
await autoEngine.push({ requestPermissions: true });
assert.equal(await autoLocal.readText("_git/HEAD"), "ref: refs/heads/feature");
assert.equal(await autoLocal.readText(".git/HEAD"), undefined);

await autoMirror.putText("file.txt", "v2");
autoEngine.recordMirrorMutation("file.txt", "write");

await new Promise((resolve) => setTimeout(resolve, 900));

assert.equal(await autoLocal.readText("file.txt"), "v2");
assert.equal(autoEngine.getStatus().dirtyCount, 0);

autoEngine.dispose();
engine.dispose();

console.log("mirror sync sanity: ok");
