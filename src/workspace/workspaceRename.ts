/*
 * Workspace-scoped extension data is keyed by the workspace root URI string.
 * A rename changes that URI, so move the known keys/records to the new URI
 * before reloading to keep history, node profiles, chats and patch undo data.
 */

import { openDB } from "../util/db.js";
import { CHAT_STORE, dataverseDB, TERMINAL_HISTORY_STORE } from "../util/dataverseDb.js";
import { copyWorkspaceStateDatabase } from "./workspaceStorage.js";

const PATCH_HISTORY_DB = "dataverse-ide-patch";
const PATCH_HISTORY_STORE = "history";
const NODE_PROFILE_PREFIX = "node-profile:";

async function migrateDataverseDb(oldKey: string, newKey: string): Promise<void> {
  const db = await dataverseDB();

  try {
    const entries = await db.getAllEntries(TERMINAL_HISTORY_STORE);
    const oldProfilePrefix = `${NODE_PROFILE_PREFIX}${oldKey}:`;
    const newProfilePrefix = `${NODE_PROFILE_PREFIX}${newKey}:`;

    for (const [key, value] of entries) {
      if (typeof key !== "string") {
        continue;
      }

      if (key === oldKey) {
        await db.put(TERMINAL_HISTORY_STORE, value, newKey);
        await db.delete(TERMINAL_HISTORY_STORE, key);
        continue;
      }

      if (key.startsWith(oldProfilePrefix)) {
        const newProfileKey = `${newProfilePrefix}${key.slice(oldProfilePrefix.length)}`;
        await db.put(TERMINAL_HISTORY_STORE, value, newProfileKey);
        await db.delete(TERMINAL_HISTORY_STORE, key);
      }
    }

    const chats = await db.getAll(CHAT_STORE);

    for (const record of chats) {
      if (record == null || typeof record !== "object") {
        continue;
      }

      const session = record as { id?: unknown; workspace?: unknown };

      if (typeof session.id !== "string" || session.workspace !== oldKey) {
        continue;
      }

      await db.put(
        CHAT_STORE,
        { ...(record as Record<string, unknown>), workspace: newKey },
        session.id,
      );
    }
  } finally {
    db.close();
  }
}

async function migratePatchHistory(oldKey: string, newKey: string): Promise<void> {
  if (typeof indexedDB.databases === "function") {
    const databases = await indexedDB.databases();

    if (!databases.some((database) => database.name === PATCH_HISTORY_DB)) {
      return;
    }
  }

  const db = await openDB(PATCH_HISTORY_DB, 1, [PATCH_HISTORY_STORE]);

  try {
    const existing = await db.get(PATCH_HISTORY_STORE, oldKey);

    if (existing != null) {
      await db.put(PATCH_HISTORY_STORE, existing, newKey);
      await db.delete(PATCH_HISTORY_STORE, oldKey);
    }
  } finally {
    db.close();
  }
}

export async function migrateWorkspaceData(oldRootUri: string, newRootUri: string): Promise<void> {
  if (oldRootUri === newRootUri) {
    return;
  }

  const migrations: Array<[string, () => Promise<void>]> = [
    ["workspace database data", () => migrateDataverseDb(oldRootUri, newRootUri)],
    ["patch history", () => migratePatchHistory(oldRootUri, newRootUri)],
    ["workspace UI state", () => copyWorkspaceStateDatabase(oldRootUri, newRootUri)],
  ];

  for (const [label, migrate] of migrations) {
    try {
      await migrate();
    } catch (error) {
      console.warn(`[Dataverse IDE] Could not migrate ${label} during workspace rename.`, error);
    }
  }
}
