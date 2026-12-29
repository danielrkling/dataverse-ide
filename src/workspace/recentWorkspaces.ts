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

export function supportsOpfs(): boolean {
  return "storage" in navigator && typeof navigator.storage.getDirectory === "function";
}
