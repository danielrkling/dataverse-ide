import type { ISecretStorageProvider } from "@codingame/monaco-vscode-secret-storage-service-override/vscode/vs/platform/secrets/common/secrets";

import { dataverseDB, SECRET_STORE } from "./dataverseDb.js";

/*
 * The monaco-vscode secret storage override falls back to an in-memory store
 * when the embedder does not provide one, so every API key and access token
 * disappeared on reload. Persist secrets in the shared `dataverse-ide`
 * IndexedDB database instead.
 *
 * Browsers cannot encrypt data without a user-supplied secret, so values are
 * stored in plain text. That matches the exposure they already have while the
 * IDE is open; on shared machines, clear the keys before handing over the
 * browser.
 */

export function createSecretStorageProvider(): ISecretStorageProvider {
  return {
    type: "persisted",

    async get(key) {
      const value = await (await dataverseDB()).get(SECRET_STORE, key);

      return typeof value === "string" ? value : undefined;
    },

    async set(key, value) {
      await (await dataverseDB()).put(SECRET_STORE, value, key);
    },

    async delete(key) {
      await (await dataverseDB()).delete(SECRET_STORE, key);
    },

    async keys() {
      const entries = await (await dataverseDB()).getAllEntries(SECRET_STORE);

      return entries.map(([key]) => String(key));
    },
  };
}
