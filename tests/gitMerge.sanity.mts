/*
 * End-to-end sanity harness for the Git extension's branch/merge service.
 *
 * isomorphic-git expects a browser FileSystemDirectoryHandle, so this test
 * provides a small Node fs shim and exercises the same service functions the
 * extension and shell use.
 *
 * Run: npx tsx tests/gitMerge.sanity.mts
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import * as git from "isomorphic-git";

import {
  abortMerge,
  applyStash,
  clearStashes,
  createBranch,
  createStash,
  createBranchFrom,
  createCommit,
  dropStash,
  getGitRepositorySnapshot,
  getHeadCommit,
  getMergeState,
  getRecentCommits,
  initializeRepository,
  listLocalBranches,
  listStashes,
  mergeBranch,
  resolveConflict,
  stagePaths,
  switchBranch,
} from "../src/extensions/git/service.ts";

const author = {
  name: "Test Author",
  email: "test@example.com",
};

function domError(name: string, message: string): DOMException {
  return new DOMException(message, name);
}

class NodeFileHandle {
  readonly kind = "file";

  constructor(
    readonly filepath: string,
    readonly name: string,
  ) {}

  async getFile() {
    const stats = fs.statSync(this.filepath);
    const filepath = this.filepath;

    return {
      name: this.name,
      size: stats.size,
      lastModified: stats.mtimeMs,
      async arrayBuffer() {
        const buffer = fs.readFileSync(filepath);

        return buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength);
      },
      async text() {
        return fs.readFileSync(filepath, "utf8");
      },
    };
  }

  async createWritable() {
    const chunks: Buffer[] = [];
    const filepath = this.filepath;

    return {
      async write(data: string | ArrayBuffer | ArrayBufferView) {
        if (typeof data === "string") {
          chunks.push(Buffer.from(data));
        } else if (data instanceof ArrayBuffer) {
          chunks.push(Buffer.from(new Uint8Array(data)));
        } else {
          chunks.push(Buffer.from(new Uint8Array(data.buffer, data.byteOffset, data.byteLength)));
        }
      },
      async close() {
        fs.writeFileSync(filepath, Buffer.concat(chunks));
      },
      async abort() {
        /* nothing buffered on disk */
      },
    };
  }
}

class NodeDirectoryHandle {
  readonly kind = "directory";

  constructor(
    readonly directory: string,
    readonly name: string,
  ) {}

  async getDirectoryHandle(
    name: string,
    options?: { create?: boolean },
  ): Promise<NodeDirectoryHandle> {
    const child = path.join(this.directory, name);

    if (fs.existsSync(child)) {
      if (!fs.statSync(child).isDirectory()) {
        throw domError("TypeMismatchError", `${name} is not a directory`);
      }

      return new NodeDirectoryHandle(child, name);
    }

    if (options?.create) {
      fs.mkdirSync(child, { recursive: true });

      return new NodeDirectoryHandle(child, name);
    }

    throw domError("NotFoundError", `${name} does not exist`);
  }

  async getFileHandle(name: string, options?: { create?: boolean }): Promise<NodeFileHandle> {
    const child = path.join(this.directory, name);

    if (fs.existsSync(child)) {
      if (!fs.statSync(child).isFile()) {
        throw domError("TypeMismatchError", `${name} is not a file`);
      }

      return new NodeFileHandle(child, name);
    }

    if (options?.create) {
      fs.writeFileSync(child, new Uint8Array());

      return new NodeFileHandle(child, name);
    }

    throw domError("NotFoundError", `${name} does not exist`);
  }

  async *entries(): AsyncGenerator<[string, NodeDirectoryHandle | NodeFileHandle]> {
    for (const entry of fs.readdirSync(this.directory, { withFileTypes: true })) {
      const child = path.join(this.directory, entry.name);

      yield [
        entry.name,
        entry.isDirectory()
          ? new NodeDirectoryHandle(child, entry.name)
          : new NodeFileHandle(child, entry.name),
      ];
    }
  }

  async removeEntry(name: string, options?: { recursive?: boolean }) {
    const child = path.join(this.directory, name);

    try {
      fs.rmSync(child, {
        recursive: options?.recursive ?? false,
        force: false,
      });
    } catch (error) {
      if (
        error instanceof Error &&
        "code" in error &&
        (error.code === "ENOTEMPTY" || error.code === "EPERM")
      ) {
        throw domError("InvalidModificationError", `${name} is not empty`);
      }

      throw error;
    }
  }
}

function createWorkspace(): {
  root: string;
  handle: FileSystemDirectoryHandle;
  write(relativePath: string, content: string): void;
  read(relativePath: string): string;
  exists(relativePath: string): boolean;
} {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dataverse-git-"));

  return {
    root,
    handle: new NodeDirectoryHandle(
      root,
      path.basename(root),
    ) as unknown as FileSystemDirectoryHandle,
    write(relativePath, content) {
      const target = path.join(root, relativePath);

      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, content);
    },
    read(relativePath) {
      return fs.readFileSync(path.join(root, relativePath), "utf8");
    },
    exists(relativePath) {
      return fs.existsSync(path.join(root, relativePath));
    },
  };
}

async function commit(handle: FileSystemDirectoryHandle, message: string, paths: string[]) {
  await stagePaths(handle, paths);

  return createCommit(handle, {
    message,
    author,
  });
}

async function assertClean(handle: FileSystemDirectoryHandle) {
  const snapshot = await getGitRepositorySnapshot(handle);

  assert.deepEqual(
    snapshot.entries.map((entry) => `${entry.status} ${entry.path}`),
    [],
    "working tree should be clean after the operation",
  );
}

async function logEntries(handle: FileSystemDirectoryHandle) {
  const workspace = handle as unknown as { directory: string };

  return git.log({
    fs,
    dir: workspace.directory,
    ref: "HEAD",
    depth: 20,
  });
}

async function scenarioBranchCheckoutAppliesTree() {
  const workspace = createWorkspace();
  const { handle } = workspace;

  await initializeRepository(handle, "main");

  workspace.write("a.txt", "base\n");

  const baseOid = await commit(handle, "base", ["a.txt"]);

  workspace.write("feature.txt", "feature\n");

  await commit(handle, "feature", ["feature.txt"]);

  assert.ok(workspace.exists("feature.txt"));

  /*
   * Creating a branch from an older commit and checking it out must restore
   * that commit's tree. isomorphic-git's branch({checkout:true}) only repoints
   * HEAD, which left the newer working tree in place before this fix.
   */
  await createBranchFrom(handle, "older", baseOid, { checkout: true });

  assert.equal((await listLocalBranches(handle)).find((branch) => branch.current)?.name, "older");
  assert.equal(workspace.exists("feature.txt"), false);
  assert.equal(workspace.read("a.txt"), "base\n");
  await assertClean(handle);

  await switchBranch(handle, "main");

  assert.equal(workspace.exists("feature.txt"), true);
}

async function scenarioFastForwardMerge() {
  const workspace = createWorkspace();
  const { handle } = workspace;

  await initializeRepository(handle, "main");

  workspace.write("a.txt", "base\n");

  await commit(handle, "base", ["a.txt"]);
  await createBranch(handle, "feature", { checkout: true });

  workspace.write("feature.txt", "feature\n");

  await commit(handle, "feature", ["feature.txt"]);

  await switchBranch(handle, "main");

  assert.equal(workspace.exists("feature.txt"), false);

  const result = await mergeBranch(handle, "feature", { author });

  assert.equal(result.kind, "fast-forward");
  assert.equal(workspace.exists("feature.txt"), true);
  assert.equal(workspace.read("feature.txt"), "feature\n");
  await assertClean(handle);

  const heads = await Promise.all(
    ["main", "feature"].map((branch) =>
      git.resolveRef({
        fs,
        dir: workspace.root,
        ref: `refs/heads/${branch}`,
      }),
    ),
  );

  assert.equal(heads[0], heads[1], "fast-forward should move both refs");
}

async function scenarioThreeWayMerge() {
  const workspace = createWorkspace();
  const { handle } = workspace;

  await initializeRepository(handle, "main");

  workspace.write("base.txt", "base\n");

  await commit(handle, "base", ["base.txt"]);

  await createBranch(handle, "feature", { checkout: true });

  workspace.write("feature.txt", "feature\n");

  await commit(handle, "feature", ["feature.txt"]);

  await switchBranch(handle, "main");

  workspace.write("main.txt", "main\n");

  await commit(handle, "main", ["main.txt"]);

  const result = await mergeBranch(handle, "feature", { author });

  assert.equal(result.kind, "merge-commit");
  assert.equal(workspace.exists("feature.txt"), true);
  assert.equal(workspace.exists("main.txt"), true);
  await assertClean(handle);

  const [head] = await logEntries(handle);

  assert.equal(head.commit.parent.length, 2, "merge should have two parents");
}

async function scenarioConflictAndComplete() {
  const workspace = createWorkspace();
  const { handle } = workspace;

  await initializeRepository(handle, "main");

  workspace.write("shared.txt", "base\n");

  await commit(handle, "base", ["shared.txt"]);
  await createBranch(handle, "feature", { checkout: true });

  workspace.write("shared.txt", "feature\n");

  await commit(handle, "feature", ["shared.txt"]);

  await switchBranch(handle, "main");

  workspace.write("shared.txt", "main\n");

  await commit(handle, "main", ["shared.txt"]);

  const result = await mergeBranch(handle, "feature", { author });

  assert.equal(result.kind, "conflict");
  assert.deepEqual(result.files, ["shared.txt"]);
  assert.match(workspace.read("shared.txt"), /<<<<<<< main/);
  assert.equal((await getMergeState(handle)).inProgress, true);

  workspace.write("shared.txt", "resolved\n");

  await resolveConflict(handle, "shared.txt", "resolved");

  await createCommit(handle, {
    message: "merge feature",
    author,
  });

  assert.equal((await getMergeState(handle)).inProgress, false);
  await assertClean(handle);

  const [head] = await logEntries(handle);

  assert.equal(head.commit.message.trim(), "merge feature");
  assert.equal(head.commit.parent.length, 2, "conflict resolution should be a merge commit");
}

async function scenarioAbortMerge() {
  const workspace = createWorkspace();
  const { handle } = workspace;

  await initializeRepository(handle, "main");

  workspace.write("shared.txt", "base\n");

  await commit(handle, "base", ["shared.txt"]);
  await createBranch(handle, "feature", { checkout: true });

  workspace.write("shared.txt", "feature\n");

  await commit(handle, "feature", ["shared.txt"]);

  await switchBranch(handle, "main");

  workspace.write("shared.txt", "main\n");

  await commit(handle, "main", ["shared.txt"]);

  assert.equal((await mergeBranch(handle, "feature", { author })).kind, "conflict");
  assert.match(workspace.read("shared.txt"), /<<<<<<< main/);

  await abortMerge(handle);

  assert.equal(workspace.read("shared.txt"), "main\n");
  assert.equal((await getMergeState(handle)).inProgress, false);
  await assertClean(handle);

  const head = await getHeadCommit(handle);
  const [latest] = await getRecentCommits(handle, 1);

  assert.equal(head, latest.oid);
}


async function createConflictedWorkspace() {
  const workspace = createWorkspace();
  const { handle } = workspace;

  await initializeRepository(handle, "main");

  workspace.write("shared.txt", "base\n");

  await commit(handle, "base", ["shared.txt"]);
  await createBranch(handle, "feature", { checkout: true });

  workspace.write("shared.txt", "feature\n");

  await commit(handle, "feature", ["shared.txt"]);

  await switchBranch(handle, "main");

  workspace.write("shared.txt", "main\n");

  await commit(handle, "main", ["shared.txt"]);

  assert.equal((await mergeBranch(handle, "feature", { author })).kind, "conflict");

  const snapshot = await getGitRepositorySnapshot(handle);

  assert.equal(
    snapshot.entries.find((entry) => entry.path === "shared.txt")?.status,
    "conflicted",
  );

  return workspace;
}

async function scenarioAcceptConflictSides() {
  {
    const workspace = await createConflictedWorkspace();

    await resolveConflict(workspace.handle, "shared.txt", "current");

    assert.equal(workspace.read("shared.txt"), "main\n");
    assert.deepEqual((await getMergeState(workspace.handle)).conflicts, []);
    assert.equal((await getMergeState(workspace.handle)).inProgress, true);

    await createCommit(workspace.handle, {
      message: "merge feature (ours)",
      author,
    });

    assert.equal((await getMergeState(workspace.handle)).inProgress, false);
  }

  {
    const workspace = await createConflictedWorkspace();

    await resolveConflict(workspace.handle, "shared.txt", "incoming");

    assert.equal(workspace.read("shared.txt"), "feature\n");
    assert.deepEqual((await getMergeState(workspace.handle)).conflicts, []);

    await createCommit(workspace.handle, {
      message: "merge feature (theirs)",
      author,
    });

    assert.equal((await getMergeState(workspace.handle)).inProgress, false);
  }
}

async function scenarioStash() {
  const workspace = createWorkspace();
  const { handle } = workspace;

  await initializeRepository(handle, "main");

  workspace.write("a.txt", "base\n");

  await commit(handle, "base", ["a.txt"]);

  workspace.write("a.txt", "changed\n");

  await createStash(handle, {
    author,
    message: "work in progress",
  });

  assert.equal(workspace.read("a.txt"), "base\n");
  await assertClean(handle);

  let stashes = await listStashes(handle);

  assert.equal(stashes.length, 1);
  assert.match(stashes[0].label, /work in progress/);

  // apply keeps the entry
  await applyStash(handle, 0);

  assert.equal(workspace.read("a.txt"), "changed\n");
  assert.equal((await listStashes(handle)).length, 1);

  workspace.write("a.txt", "base\n");
  await clearStashes(handle);

  assert.equal((await listStashes(handle)).length, 0);

  // pop applies and drops the entry
  workspace.write("a.txt", "second\n");

  await createStash(handle, {
    author,
    message: "pop me",
  });
  await applyStash(handle, 0, { pop: true });

  assert.equal(workspace.read("a.txt"), "second\n");
  assert.equal((await listStashes(handle)).length, 0);

  // drop removes without touching the working tree
  workspace.write("a.txt", "third\n");

  await createStash(handle, {
    author,
    message: "drop me",
  });
  await dropStash(handle, 0);

  assert.equal(workspace.read("a.txt"), "base\n");
  assert.equal((await listStashes(handle)).length, 0);
}

async function main() {
  await scenarioBranchCheckoutAppliesTree();
  await scenarioFastForwardMerge();
  await scenarioThreeWayMerge();
  await scenarioConflictAndComplete();
  await scenarioAcceptConflictSides();
  await scenarioAbortMerge();
  await scenarioStash();

  console.log("gitMerge.sanity: all scenarios passed");
}

await main();
