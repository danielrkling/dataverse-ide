/*
 * Git handle adapter + standard `.git` naming sanity harness.
 *
 * Run: npx tsx tests/gitVscodeHandle.sanity.mts
 */

import assert from "node:assert/strict";

import { createFileSystemAccessGitFs } from "../src/extensions/git/gitFs.ts";
import { createVscodeHandle, isVscodeFsHandle } from "../src/workspace/vscodeHandle.ts";

const files = new Map<string, Uint8Array>();
const dirs = new Set<string>(["/mirror"]);

function parentOf(path: string): string {
  const index = path.lastIndexOf("/");

  return index <= 0 ? "/" : path.slice(0, index);
}

const fakeVscode = {
  FileType: { Unknown: 0, File: 1, Directory: 2, SymbolicLink: 64 },
  Uri: {
    joinPath(base: { scheme: string; path: string }, ...parts: string[]) {
      const suffix = parts.filter(Boolean).join("/");

      return {
        scheme: base.scheme,
        path: base.path.endsWith("/") ? `${base.path}${suffix}` : `${base.path}/${suffix}`,
      };
    },
  },
  workspace: {
    fs: {
      async stat(uri: { path: string }) {
        if (files.has(uri.path)) {
          const bytes = files.get(uri.path)!;

          return { type: 1, size: bytes.length, mtime: 1, ctime: 1 };
        }

        if (dirs.has(uri.path)) {
          return { type: 2, size: 0, mtime: 1, ctime: 1 };
        }

        throw Object.assign(new Error(`NotFound: ${uri.path}`), { code: "FileNotFound" });
      },
      async readFile(uri: { path: string }) {
        const bytes = files.get(uri.path);

        if (bytes == null) {
          throw Object.assign(new Error(`NotFound: ${uri.path}`), { code: "FileNotFound" });
        }

        return bytes.slice();
      },
      async writeFile(uri: { path: string }, content: Uint8Array) {
        if (!dirs.has(parentOf(uri.path))) {
          throw Object.assign(new Error(`No parent: ${uri.path}`), { code: "FileNotFound" });
        }

        files.set(uri.path, content.slice());
      },
      async createDirectory(uri: { path: string }) {
        if (!dirs.has(parentOf(uri.path))) {
          throw Object.assign(new Error(`No parent: ${uri.path}`), { code: "FileNotFound" });
        }

        dirs.add(uri.path);
      },
      async readDirectory(uri: { path: string }) {
        const prefix = uri.path.endsWith("/") ? uri.path : `${uri.path}/`;
        const entries = new Map<string, number>();

        for (const file of files.keys()) {
          if (file.startsWith(prefix)) {
            const rest = file.slice(prefix.length);
            const slash = rest.indexOf("/");
            const name = slash < 0 ? rest : rest.slice(0, slash);
            entries.set(name, slash < 0 ? 1 : 2);
          }
        }

        for (const dir of dirs) {
          if (dir.startsWith(prefix)) {
            const rest = dir.slice(prefix.length);
            const slash = rest.indexOf("/");
            const name = slash < 0 ? rest : rest.slice(0, slash);

            if (name.length > 0 && !entries.has(name)) {
              entries.set(name, 2);
            }
          }
        }

        return [...entries.entries()];
      },
      async delete(uri: { path: string }, options?: { recursive?: boolean }) {
        if (files.delete(uri.path)) {
          return;
        }

        if (!dirs.has(uri.path)) {
          throw Object.assign(new Error(`NotFound: ${uri.path}`), { code: "FileNotFound" });
        }

        const prefix = `${uri.path}/`;
        const children =
          [...files.keys()].some((path) => path.startsWith(prefix)) ||
          [...dirs].some((path) => path !== uri.path && path.startsWith(prefix));

        if (children && options?.recursive !== true) {
          throw new DOMException("Directory not empty", "InvalidModificationError");
        }

        dirs.delete(uri.path);

        for (const path of [...files.keys()]) {
          if (path.startsWith(prefix)) files.delete(path);
        }

        for (const path of [...dirs]) {
          if (path.startsWith(prefix)) dirs.delete(path);
        }
      },
    },
  },
};

const rootUri = { scheme: "file", path: "/mirror" };
const handle = createVscodeHandle(fakeVscode as never, rootUri as never, "mirror");

assert.equal(isVscodeFsHandle(handle), true);

const fs = createFileSystemAccessGitFs(handle, {
  metadataDirectoryName: ".git",
  remapBlockedEntries: false,
});

await fs.promises.mkdir("/.git");
await fs.promises.mkdir("/src");
await fs.promises.writeFile("/.git/config", "[core]\n");
await fs.promises.writeFile("/src/index.ts", "export const x = 1;\n");

assert.equal(files.has("/mirror/.git/config"), true);
assert.equal(files.has("/mirror/.git/_config"), false);
assert.equal(await fs.promises.readFile("/.git/config", "utf8"), "[core]\n");
assert.deepEqual(await fs.promises.readdir("/"), [".git", "src"]);
assert.equal((await fs.promises.stat("/src/index.ts")).size, 20);
assert.equal((await fs.promises.stat("/src")).isDirectory(), true);

await fs.promises.unlink("/.git/config");
assert.equal(files.has("/mirror/.git/config"), false);

console.log("git vscode handle sanity: ok");
