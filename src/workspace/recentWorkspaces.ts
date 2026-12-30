import { dataverseDB, WORKSPACE_STORE } from "../util/dataverseDb.js";
import type { MirroredWorkspaceRecord } from "./mirrorModel.js";

const STORE = WORKSPACE_STORE;

export type MirroredWorkspaceRecent = MirroredWorkspaceRecord;

/*
 * Legacy workspace record shapes. Kept only so existing recents can be
 * detected and migrated to mirrored workspaces; new workspaces are always
 * kind "mirror".
 */
export type LocalWorkspaceRecent = {
  id: string;
  kind: "local";
  name: string;
  handle: FileSystemDirectoryHandle;
  createdAt: string;
  lastOpenedAt: string;
};

export type OpfsWorkspaceRecent = {
  id: string;
  kind: "opfs";
  name: string;
  opfsDirectoryName: string;
  createdAt: string;
  lastOpenedAt: string;
};

export type RecentWorkspace = LocalWorkspaceRecent | OpfsWorkspaceRecent | MirroredWorkspaceRecent;

export async function listRecentWorkspaces(): Promise<RecentWorkspace[]> {
  const db = await dataverseDB();

  const records = (await db.getAll(STORE)) as RecentWorkspace[];

  return records.sort((left, right) => right.lastOpenedAt.localeCompare(left.lastOpenedAt));
}

export async function removeRecentWorkspace(id: string): Promise<void> {
  const db = await dataverseDB();

  await db.delete(STORE, id);
}

export async function putMirroredWorkspace(record: MirroredWorkspaceRecord): Promise<void> {
  const db = await dataverseDB();

  await db.put(STORE, record, record.id);
}

export async function getMirroredWorkspace(
  id: string,
): Promise<MirroredWorkspaceRecent | undefined> {
  const db = await dataverseDB();
  const value = await db.get(STORE, id);

  if (value == null || (value as { kind?: unknown }).kind !== "mirror") {
    return undefined;
  }

  return value as MirroredWorkspaceRecent;
}

function formatOpenedAt(timestamp: string): string {
  try {
    return new Intl.DateTimeFormat(undefined, {
      dateStyle: "medium",
      timeStyle: "short",
    }).format(new Date(timestamp));
  } catch {
    return timestamp;
  }
}

/*
 * Shared description shown on the splash screen recent-workspace list and
 * the "Choose Recent Workspace" quick pick.
 */
export function describeRecentWorkspace(record: RecentWorkspace): string {
  const rootLinked =
    record.kind === "local" ||
    (record.kind === "mirror" && record.mounts.some((mount) => mount.virtualPath === "/"));
  const parts = [rootLinked ? "Local Folder Root" : "Browser Root"];

  if (record.kind === "mirror") {
    const subfolderPaths = record.mounts
      .map((mount) => mount.virtualPath)
      .filter((virtualPath) => virtualPath !== "/");

    parts.push(...subfolderPaths.slice(0, 2));

    if (subfolderPaths.length > 2) {
      parts.push(`+${subfolderPaths.length - 2}`);
    }
  }

  if (record.kind !== "mirror") {
    parts.push("converts on open");
  }

  parts.push(`Opened ${formatOpenedAt(record.lastOpenedAt)}`);

  return parts.join(" · ");
}

export function supportsOpfs(): boolean {
  return "storage" in navigator && typeof navigator.storage.getDirectory === "function";
}
