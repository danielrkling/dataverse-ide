/*
 * Filesystem backend selection for the direct Node runtime.
 *
 * auto (default): use the SharedArrayBuffer/Atomics broker when the page is
 * cross-origin isolated and SyncAccessHandle is available; otherwise use the
 * hydrate/retry cache backend.
 * broker: prefer the broker backend, falling back to hydrate if unavailable.
 * hydrate: always use the hydrate/retry cache backend.
 */

import type * as vscodeType from "vscode";

export const NODE_FS_MODES = ["auto", "broker", "hydrate"] as const;

export type NodeFsMode = (typeof NODE_FS_MODES)[number];

export const DEFAULT_NODE_FS_MODE: NodeFsMode = "auto";

const CONFIG_SECTION = "dataverseIde.nodeRuntime";
const FS_MODE_KEY = "fsMode";

export function isNodeFsMode(value: unknown): value is NodeFsMode {
  return typeof value === "string" && (NODE_FS_MODES as readonly string[]).includes(value);
}

export function getNodeFsMode(vscode: typeof vscodeType, rootUri: vscodeType.Uri): NodeFsMode {
  try {
    const value = vscode.workspace
      .getConfiguration(CONFIG_SECTION, rootUri)
      .get<string>(FS_MODE_KEY, DEFAULT_NODE_FS_MODE);

    return isNodeFsMode(value) ? value : DEFAULT_NODE_FS_MODE;
  } catch {
    return DEFAULT_NODE_FS_MODE;
  }
}
