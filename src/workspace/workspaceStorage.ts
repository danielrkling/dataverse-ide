import { hash } from "@codingame/monaco-vscode-api/vscode/vs/base/common/hash";
import { URI } from "@codingame/monaco-vscode-api/vscode/vs/base/common/uri";
import type * as vscode from "vscode";

import { deleteDB } from "../util/db.js";

/*
 * VS Code stores per-workspace state in an IndexedDB database named
 * `vscode-web-state-db-<id>`, where the id is a hash of the workspace root
 * URI. Our workspace roots are `file:///<folder-name>`, so each distinct
 * workspace folder name gets its own database.
 */

const WORKSPACE_STATE_DB_PREFIX = "vscode-web-state-db-";

export function workspaceStateDatabaseName(folderUri: vscode.Uri | string): string {
  const uri = typeof folderUri === "string" ? URI.parse(folderUri) : folderUri;

  return `${WORKSPACE_STATE_DB_PREFIX}${hash(uri.toString()).toString(16)}`;
}

export function workspaceStateDatabaseNameForFolderName(name: string): string {
  return workspaceStateDatabaseName(
    URI.from({
      scheme: "file",
      path: `/${name}`,
    }),
  );
}

export async function listWorkspaceStateDatabases(): Promise<string[]> {
  if (typeof indexedDB.databases !== "function") {
    throw new Error("This browser cannot enumerate IndexedDB databases.");
  }

  const databases = await indexedDB.databases();

  return databases
    .map((database) => database.name)
    .filter(
      (name): name is string =>
        typeof name === "string" && name.startsWith(WORKSPACE_STATE_DB_PREFIX),
    )
    .sort();
}

export async function deleteWorkspaceStateDatabase(name: string): Promise<void> {
  if (!name.startsWith(WORKSPACE_STATE_DB_PREFIX)) {
    throw new Error(`Refusing to delete unexpected database "${name}".`);
  }

  await deleteDB(name);
}

function openRawDatabase(
  name: string,
  version?: number,
  createStore?: string,
): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request =
      version == null ? indexedDB.open(name) : indexedDB.open(name, version);

    request.onupgradeneeded = () => {
      if (
        createStore != null &&
        !request.result.objectStoreNames.contains(createStore)
      ) {
        request.result.createObjectStore(createStore);
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error(`Could not open ${name}.`));
    request.onblocked = () =>
      reject(new Error(`IndexedDB "${name}" is blocked by another open tab.`));
  });
}

/*
 * Preserve per-workspace UI state (layout, open editors, workspace settings)
 * across a workspace rename by copying the old state database to the new
 * workspace root URI key.
 */
export async function copyWorkspaceStateDatabase(
  sourceFolderUri: string,
  targetFolderUri: string,
): Promise<void> {
  const sourceName = workspaceStateDatabaseName(sourceFolderUri);
  const targetName = workspaceStateDatabaseName(targetFolderUri);

  if (sourceName === targetName) {
    return;
  }

  if (typeof indexedDB.databases === "function") {
    const databases = await indexedDB.databases();

    if (!databases.some((database) => database.name === sourceName)) {
      return;
    }
  }

  const source = await openRawDatabase(sourceName);

  try {
    const storeName = source.objectStoreNames.contains("ItemTable")
      ? "ItemTable"
      : source.objectStoreNames.item(0);

    if (storeName == null) {
      return;
    }

    const entries = await new Promise<[IDBValidKey, unknown][]>((resolve, reject) => {
      const tx = source.transaction(storeName, "readonly");
      const request = tx.objectStore(storeName).openCursor();
      const collected: [IDBValidKey, unknown][] = [];

      request.onsuccess = () => {
        const cursor = request.result;

        if (cursor == null) {
          resolve(collected);

          return;
        }

        collected.push([cursor.key, cursor.value]);
        cursor.continue();
      };
      request.onerror = () => reject(request.error);
      tx.onerror = () => reject(tx.error);
    });
    const version = Math.max(source.version, 1);

    source.close();

    if (typeof indexedDB.databases === "function") {
      const databases = await indexedDB.databases();

      if (databases.some((database) => database.name === targetName)) {
        await deleteDB(targetName);
      }
    }

    const target = await openRawDatabase(targetName, version, storeName);

    try {
      await new Promise<void>((resolve, reject) => {
        const tx = target.transaction(storeName, "readwrite");
        const store = tx.objectStore(storeName);

        for (const [key, value] of entries) {
          store.put(value, key);
        }

        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error);
      });
    } finally {
      target.close();
    }
  } finally {
    try {
      source.close();
    } catch {
      /* Already closed. */
    }
  }
}
