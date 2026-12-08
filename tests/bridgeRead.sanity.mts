/*
 * READ response checks against an in-memory workspace.
 *
 * Run: npx tsx tests/bridgeRead.sanity.mts
 */
import { strict as assert } from "node:assert";

import {
  parseContextRequests,
  parseReadRequests,
} from "../src/extensions/chat-bridge/bridge/protocol.ts";
import { buildReadResponse } from "../src/extensions/chat-bridge/bridge/read.ts";

type MockUri = {
  path: string;
  toString: () => string;
};

const root: MockUri = {
  path: "/root",
  toString: () => "file:///root",
};

const files = new Map<string, string>([
  ["/root/src/app.ts", "line 1\nline 2\nline 3\n"],
  ["/root/src/other.ts", "other\n"],
  ["/root/src/secret.pem", "private key\n"],
  ["/root/node_modules/pkg/README.md", "# Package\n\nDocs.\n"],
  ["/root/node_modules/solid-js/README.md", "# solid-js\n"],
  ["/root/.env", "TOKEN=secret\n"],
  ["/root/.git/config", "[core]\n"],
]);

const directories = new Set([
  "/root",
  "/root/src",
  "/root/node_modules",
  "/root/node_modules/pkg",
  "/root/node_modules/solid-js",
  "/root/.git",
]);

function parentOf(path: string): string {
  const index = path.lastIndexOf("/");

  return index <= 0 ? "/" : path.slice(0, index);
}

function nameOf(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}

function childrenOf(path: string): Array<[string, number]> {
  const children = new Map<string, number>();

  for (const file of files.keys()) {
    if (parentOf(file) === path) {
      children.set(nameOf(file), 1);
    }
  }

  for (const directory of directories) {
    if (directory !== path && parentOf(directory) === path) {
      children.set(nameOf(directory), 2);
    }
  }

  return [...children.entries()].sort(([left], [right]) => left.localeCompare(right));
}

const vscodeMock = {
  Uri: {
    joinPath(base: MockUri, ...parts: string[]): MockUri {
      const path = `${base.path}/${parts.join("/")}`.replace(/\/+/g, "/").replace(/\/$/, "");

      return {
        path,
        toString: () => `file://${path}`,
      };
    },
  },
  FileType: {
    Unknown: 0,
    File: 1,
    Directory: 2,
    SymbolicLink: 64,
  },
  workspace: {
    fs: {
      async stat(uri: MockUri) {
        if (directories.has(uri.path)) {
          return { type: 2, size: 0, ctime: 0, mtime: 0 };
        }

        const content = files.get(uri.path);

        if (content == null) {
          throw new Error(`not found: ${uri.path}`);
        }

        return {
          type: 1,
          size: new TextEncoder().encode(content).byteLength,
          ctime: 0,
          mtime: 0,
        };
      },

      async readFile(uri: MockUri) {
        const content = files.get(uri.path);

        if (content == null) {
          throw new Error(`not found: ${uri.path}`);
        }

        return new TextEncoder().encode(content);
      },

      async readDirectory(uri: MockUri) {
        if (!directories.has(uri.path)) {
          throw new Error(`not a directory: ${uri.path}`);
        }

        return childrenOf(uri.path);
      },
    },
    textDocuments: [],
  },
};

const vscode = vscodeMock as unknown as Parameters<typeof buildReadResponse>[0];
const rootUri = root as unknown as Parameters<typeof buildReadResponse>[1];
const options = {
  maxFiles: 10,
  maxTotalBytes: 100_000,
  maxFileBytes: 10_000,
  maxSearchResults: 200,
  allowSecrets: false,
  exclude: [],
  workspaceHandle: undefined,
};

// Exact file + line range + node_modules README + secret skips + .git exclusion.
{
  const parsed = parseReadRequests(`=== READ ===
src/app.ts:2-3
node_modules/pkg/README.md
.env
src/secret.pem
.git/config
=== END READ ===`);

  const result = await buildReadResponse(vscode, rootUri, parsed, options);

  assert.ok(result.content.includes("## `src/app.ts` (lines 2-3 of 3)"));
  assert.ok(result.content.includes("line 2\nline 3"));
  assert.ok(result.content.includes("node_modules/pkg/README.md"));
  assert.ok(result.content.includes("# Package"));
  assert.ok(result.content.includes("secret-like"));
  assert.ok(result.content.includes("Excluded by the configured read exclude list"));
  assert.equal(result.fileCount, 2);
}

// Globs and directory expansion work, including node_modules.
{
  const parsed = parseReadRequests(`=== READ ===
src/*.ts
node_modules/**/*.md
=== END READ ===`);

  const result = await buildReadResponse(vscode, rootUri, parsed, options);

  assert.ok(result.content.includes("## `src/app.ts`"));
  assert.ok(result.content.includes("## `src/other.ts`"));
  assert.ok(result.content.includes("## `node_modules/pkg/README.md`"));
  assert.ok(result.content.includes("## `node_modules/solid-js/README.md`"));
  assert.equal(result.fileCount, 4);
}

// A line-range request can read a file larger than the full-file limit.
{
  const bigText = `${"x".repeat(20)}\nsecond\n`;
  files.set("/root/src/big.ts", bigText);

  const parsed = parseReadRequests(`=== READ ===
src/big.ts:2-2
=== END READ ===`);

  const result = await buildReadResponse(vscode, rootUri, parsed, {
    ...options,
    maxFileBytes: 10,
  });

  assert.ok(result.content.includes("second"));
  assert.equal(result.fileCount, 1);
}

// A bare package name resolves its node_modules README.
{
  const parsed = parseContextRequests(`=== READ ===
solid-js
=== END READ ===`);

  const result = await buildReadResponse(vscode, rootUri, parsed, options);

  assert.ok(result.content.includes("## `node_modules/solid-js/README.md`"));
  assert.ok(result.content.includes("# solid-js"));
  assert.equal(result.fileCount, 1);
}

// LIST and SEARCH blocks are added to the same context response.
{
  const parsed = parseContextRequests(`=== LIST ===
src
=== END LIST ===

=== SEARCH ===
query: line
include: src/**/*.ts
=== END SEARCH ===`);

  const result = await buildReadResponse(vscode, rootUri, parsed, options);

  assert.ok(result.content.includes("## Directory `src`"));
  assert.ok(result.content.includes("app.ts"));
  assert.ok(result.content.includes("## Search `line`"));
  assert.ok(result.content.includes("src/app.ts:1"));
  assert.equal(result.listCount, 1);
  assert.equal(result.searchCount, 1);
}

console.log("bridge read sanity checks passed.");
