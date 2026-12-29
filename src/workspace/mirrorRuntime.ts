/*
 * Session lifecycle for workspaces: OPFS mirror directories,
 * workspace records, and the active sync engine.
 */

import { ensurePermission } from "./handleFs.js";
import {
  DEFAULT_BROWSER_ONLY_DIRS,
  normalizeBrowserOnlyDirs,
  nowIso,
  type MirrorMount,
  type MirroredWorkspaceRecord,
  type PathMapping,
} from "./mirrorModel.js";
import { MirrorSyncClient } from "./mirrorSyncClient.js";
import type { MirrorSyncSummary } from "./mirrorSync.js";
import {
  listRecentWorkspaces,
  putMirroredWorkspace,
  removeRecentWorkspace,
  type LocalWorkspaceRecent,
  type OpfsWorkspaceRecent,
} from "./recentWorkspaces.js";
import { readHandleFile, writeHandleFile } from "./handleFs.js";
import { markDependenciesNotMigrated } from "./migrationNotice.js";

const MIRRORS_ROOT_DIR = "dataverse-ide-mirrors";
const META_ROOT_DIR = "dataverse-ide-mirror-meta";

export type MirrorSession = {
  record: MirroredWorkspaceRecord;
  mirrorHandle: FileSystemDirectoryHandle;
  engine: MirrorSyncClient;
};

let activeSession: MirrorSession | undefined;

export function getActiveMirrorSession(): MirrorSession | undefined {
  return activeSession;
}

export function setActiveMirrorSession(session: MirrorSession | undefined): void {
  activeSession = session;
}

function sanitizeDirectoryBase(name: string): string {
  const normalized = name
    .trim()
    .replace(/[\\/:*?"<>|]+/g, "-")
    .replace(/^\.+$/, "")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "");

  return normalized.length === 0 ? "workspace" : normalized.slice(0, 60);
}

async function ensureOpfsDirectory(
  root: FileSystemDirectoryHandle,
  name: string,
): Promise<FileSystemDirectoryHandle> {
  return root.getDirectoryHandle(name, { create: true });
}

async function allocateMirrorDirectoryName(
  baseName: string,
  recents: readonly { kind: string; opfsDirectoryName?: string }[],
): Promise<string> {
  const opfsRoot = await navigator.storage.getDirectory();
  const mirrorsRoot = await ensureOpfsDirectory(opfsRoot, MIRRORS_ROOT_DIR);
  const base = sanitizeDirectoryBase(baseName);
  const usedNames = new Set(
    recents
      .filter((record) => record.kind === "mirror" && record.opfsDirectoryName != null)
      .map((record) => record.opfsDirectoryName as string),
  );
  const candidates = [base];

  for (let attempt = 0; attempt < 20; attempt += 1) {
    candidates.push(`${base}-${crypto.randomUUID().slice(0, 8)}`);
  }

  for (const candidate of candidates) {
    if (usedNames.has(candidate)) {
      continue;
    }

    try {
      await mirrorsRoot.getDirectoryHandle(candidate);

      // Already exists in OPFS; try the next candidate.
      continue;
    } catch {
      return candidate;
    }
  }

  return `${base}-${crypto.randomUUID()}`;
}

export async function openMirrorDirectory(
  opfsDirectoryName: string,
  options: { create?: boolean } = {},
): Promise<FileSystemDirectoryHandle> {
  if (!("storage" in navigator) || typeof navigator.storage.getDirectory !== "function") {
    throw new Error("This browser does not support OPFS workspaces.");
  }

  const opfsRoot = await navigator.storage.getDirectory();
  const mirrorsRoot = await ensureOpfsDirectory(opfsRoot, MIRRORS_ROOT_DIR);

  return mirrorsRoot.getDirectoryHandle(opfsDirectoryName, {
    create: options.create ?? false,
  });
}

export async function openMirroredWorkspace(
  record: MirroredWorkspaceRecord,
): Promise<MirrorSession> {
  const mirrorHandle = await openMirrorDirectory(record.opfsDirectoryName);
  const engine = new MirrorSyncClient({
    record,
    mirrorRoot: mirrorHandle,
  });

  await engine.init();

  record.lastOpenedAt = nowIso();
  await putMirroredWorkspace(record);

  const session: MirrorSession = { record, mirrorHandle, engine };

  setActiveMirrorSession(session);

  return session;
}

export async function createMirroredWorkspace(input: {
  name: string;
  folderHandle: FileSystemDirectoryHandle;
  excludeDirs?: readonly string[];
  pathMappings?: readonly PathMapping[];
  migratedFrom?: string;
  onProgress?: (message: string) => void;
}): Promise<MirrorSession> {
  const name = input.name.trim();

  if (name.length === 0) {
    throw new Error("A workspace name is required.");
  }

  if (!(await ensurePermission(input.folderHandle, true))) {
    throw new Error("Read/write permission to the selected folder was not granted.");
  }

  const recents = await listRecentWorkspaces();
  const opfsDirectoryName = await allocateMirrorDirectoryName(name, recents);
  const mirrorHandle = await openMirrorDirectory(opfsDirectoryName, { create: true });
  const timestamp = nowIso();
  const mount: MirrorMount = {
    id: `mount:${crypto.randomUUID()}`,
    label: input.folderHandle.name,
    virtualPath: "/",
    handle: input.folderHandle,
  };
  const record: MirroredWorkspaceRecord = {
    id: `mirror:${crypto.randomUUID()}`,
    kind: "mirror",
    name,
    opfsDirectoryName,
    mounts: [mount],
    browserOnlyDirs:
      input.excludeDirs == null
        ? [...DEFAULT_BROWSER_ONLY_DIRS]
        : normalizeBrowserOnlyDirs([...input.excludeDirs]),
    createdAt: timestamp,
    lastOpenedAt: timestamp,
    ...(input.migratedFrom == null ? {} : { migratedFrom: input.migratedFrom }),
  };
  const engine = new MirrorSyncClient({
    record,
    mirrorRoot: mirrorHandle,
    pathMappings: input.pathMappings,
  });

  await engine.init();
  await putMirroredWorkspace(record);

  input.onProgress?.(`Importing ${mount.label} into the workspace…`);

  try {
    const summary = await engine.pull({
      requestPermissions: true,
      onProgress: input.onProgress,
    });

    if (summary.errors.length > 0) {
      throw new Error(summary.errors.join("; "));
    }
  } catch (error) {
    engine.dispose();
    await removeRecentWorkspace(record.id).catch(() => {});
    await deleteMirroredWorkspaceStorage(record).catch(() => {});
    throw error;
  }

  await putMirroredWorkspace(record);
  await engine.saveStateNow();

  const session: MirrorSession = { record, mirrorHandle, engine };

  setActiveMirrorSession(session);

  return session;
}

/*
 * Browser-only workspace: an empty OPFS mirror with no local mounts. A local
 * folder can be attached later with "Workspace: Add Local Folder…".
 */
export async function createBrowserOnlyMirroredWorkspace(input: {
  name: string;
  excludeDirs?: readonly string[];
  pathMappings?: readonly PathMapping[];
}): Promise<MirrorSession> {
  const name = input.name.trim();

  if (name.length === 0) {
    throw new Error("A workspace name is required.");
  }

  const recents = await listRecentWorkspaces();
  const opfsDirectoryName = await allocateMirrorDirectoryName(name, recents);
  const mirrorHandle = await openMirrorDirectory(opfsDirectoryName, { create: true });
  const timestamp = nowIso();
  const record: MirroredWorkspaceRecord = {
    id: `mirror:${crypto.randomUUID()}`,
    kind: "mirror",
    name,
    opfsDirectoryName,
    mounts: [],
    browserOnlyDirs:
      input.excludeDirs == null
        ? [...DEFAULT_BROWSER_ONLY_DIRS]
        : normalizeBrowserOnlyDirs([...input.excludeDirs]),
    createdAt: timestamp,
    lastOpenedAt: timestamp,
  };
  const engine = new MirrorSyncClient({
    record,
    mirrorRoot: mirrorHandle,
    pathMappings: input.pathMappings,
  });

  await engine.init();
  await putMirroredWorkspace(record);
  await engine.saveStateNow();

  const session: MirrorSession = { record, mirrorHandle, engine };

  setActiveMirrorSession(session);

  return session;
}

async function copyHandleTree(
  source: FileSystemDirectoryHandle,
  target: FileSystemDirectoryHandle,
  prefix: string,
  onProgress?: (message: string) => void,
): Promise<void> {
  for await (const child of source.values()) {
    const relativePath = prefix.length === 0 ? child.name : `${prefix}/${child.name}`;

    if (child.kind === "directory") {
      if (child.name === "node_modules") {
        /* Dependencies are reinstalled after migration instead of copied. */
        continue;
      }

      await copyHandleTree(child as FileSystemDirectoryHandle, target, relativePath, onProgress);
      continue;
    }

    const bytes = await readHandleFile(source, child.name);

    if (bytes == null) {
      continue;
    }

    onProgress?.(`Migrating ${relativePath}…`);
    await writeHandleFile(target, relativePath, bytes);
  }
}

async function workspaceHasDependencies(mirrorHandle: FileSystemDirectoryHandle): Promise<boolean> {
  try {
    const bytes = await readHandleFile(mirrorHandle, "package.json");

    if (bytes == null) {
      return false;
    }

    const packageJson = JSON.parse(new TextDecoder().decode(bytes)) as {
      dependencies?: Record<string, unknown>;
      devDependencies?: Record<string, unknown>;
    };
    const hasEntries = (value: Record<string, unknown> | undefined): boolean =>
      value != null && typeof value === "object" && Object.keys(value).length > 0;

    return hasEntries(packageJson.dependencies) || hasEntries(packageJson.devDependencies);
  } catch {
    return false;
  }
}

function migrationExcludeDirs(configured: readonly string[] | undefined): string[] {
  return normalizeBrowserOnlyDirs([...(configured ?? DEFAULT_BROWSER_ONLY_DIRS), "node_modules"]);
}

async function findMigratedMirrorSession(legacyKey: string): Promise<MirrorSession | undefined> {
  const records = await listRecentWorkspaces();

  for (const record of records) {
    if (record.kind !== "mirror" || record.migratedFrom !== legacyKey) {
      continue;
    }

    return openMirroredWorkspace(record);
  }

  return undefined;
}

export async function migrateLegacyLocalWorkspace(
  legacy: LocalWorkspaceRecent,
  options?: {
    excludeDirs?: readonly string[];
    pathMappings?: readonly PathMapping[];
    onProgress?: (message: string) => void;
  },
): Promise<MirrorSession> {
  const legacyKey = `local:${legacy.id}`;
  const existing = await findMigratedMirrorSession(legacyKey);

  if (existing != null) {
    await removeRecentWorkspace(legacy.id).catch(() => {});
    return existing;
  }

  const session = await createMirroredWorkspace({
    name: legacy.name,
    folderHandle: legacy.handle,
    excludeDirs: migrationExcludeDirs(options?.excludeDirs),
    pathMappings: options?.pathMappings,
    migratedFrom: legacyKey,
    onProgress: options?.onProgress,
  });

  /*
   * Dependencies are not migrated: delete the legacy node_modules overlay so
   * it does not leak storage. The user reinstalls into the new mirror.
   */
  try {
    const opfsRoot = await navigator.storage.getDirectory();
    const overlayRoot = await opfsRoot.getDirectoryHandle("dataverse-ide-overlay");
    await overlayRoot
      .removeEntry(`local:${legacy.handle.name}`, { recursive: true })
      .catch(() => {});
  } catch {
    /* No legacy overlay. */
  }

  await putMirroredWorkspace(session.record);
  await removeRecentWorkspace(legacy.id).catch(() => {});

  if (await workspaceHasDependencies(session.mirrorHandle)) {
    markDependenciesNotMigrated(session.record.id);
  }

  return session;
}

export async function migrateLegacyOpfsWorkspace(
  legacy: OpfsWorkspaceRecent,
  options?: {
    excludeDirs?: readonly string[];
    pathMappings?: readonly PathMapping[];
    onProgress?: (message: string) => void;
  },
): Promise<MirrorSession> {
  const legacyKey = `opfs:${legacy.opfsDirectoryName}`;
  const existing = await findMigratedMirrorSession(legacyKey);

  if (existing != null) {
    await removeRecentWorkspace(legacy.id).catch(() => {});
    return existing;
  }

  const opfsRoot = await navigator.storage.getDirectory();
  let legacyHandle: FileSystemDirectoryHandle;

  try {
    legacyHandle = await opfsRoot.getDirectoryHandle(legacy.opfsDirectoryName);
  } catch {
    throw new Error(`The legacy browser workspace "${legacy.name}" is no longer in OPFS.`);
  }

  const recents = await listRecentWorkspaces();
  const opfsDirectoryName = await allocateMirrorDirectoryName(legacy.name, recents);
  const mirrorHandle = await openMirrorDirectory(opfsDirectoryName, { create: true });
  const timestamp = nowIso();
  const record: MirroredWorkspaceRecord = {
    id: `mirror:${crypto.randomUUID()}`,
    kind: "mirror",
    name: legacy.name,
    opfsDirectoryName,
    mounts: [],
    browserOnlyDirs: migrationExcludeDirs(options?.excludeDirs),
    createdAt: timestamp,
    lastOpenedAt: timestamp,
    migratedFrom: legacyKey,
  };
  const engine = new MirrorSyncClient({
    record,
    mirrorRoot: mirrorHandle,
    pathMappings: options?.pathMappings,
  });

  await engine.init();

  try {
    options?.onProgress?.(`Migrating browser workspace "${legacy.name}" (skipping node_modules)…`);
    await copyHandleTree(legacyHandle, mirrorHandle, "", options?.onProgress);

    await putMirroredWorkspace(record);
    await engine.saveStateNow();

    if (await workspaceHasDependencies(mirrorHandle)) {
      markDependenciesNotMigrated(record.id);
    }

    // Best-effort cleanup of the legacy OPFS workspace after a successful copy.
    try {
      await opfsRoot.removeEntry(legacy.opfsDirectoryName, { recursive: true });
    } catch {
      /* Leave old data if it cannot be removed. */
    }

    try {
      const overlayRoot = await opfsRoot.getDirectoryHandle("dataverse-ide-overlay");
      await overlayRoot.removeEntry(`opfs:${legacy.opfsDirectoryName}`, {
        recursive: true,
      });
    } catch {
      /* Ignore missing overlay. */
    }

    await removeRecentWorkspace(legacy.id).catch(() => {});
  } catch (error) {
    engine.dispose();
    await deleteMirroredWorkspaceStorage(record).catch(() => {});
    throw error;
  }

  const session: MirrorSession = { record, mirrorHandle, engine };

  setActiveMirrorSession(session);

  return session;
}

export async function addMountToActiveMirror(input: {
  label?: string;
  virtualPath: string;
  handle: FileSystemDirectoryHandle;
  onProgress?: (message: string) => void;
}): Promise<{ mount: MirrorMount; summary: MirrorSyncSummary }> {
  const session = activeSession;

  if (session == null) {
    throw new Error("No workspace is open.");
  }

  if (!(await ensurePermission(input.handle, true))) {
    throw new Error("Read/write permission to the selected folder was not granted.");
  }

  const mount: MirrorMount = {
    id: `mount:${crypto.randomUUID()}`,
    label: (input.label ?? input.handle.name).trim() || input.handle.name,
    virtualPath: input.virtualPath,
    handle: input.handle,
  };

  const summary = await session.engine.addMount(mount);

  input.onProgress?.(`Mounted ${mount.label} at ${mount.virtualPath}.`);

  return { mount, summary };
}

export async function flushActiveMirroredWorkspace(): Promise<void> {
  const session = activeSession;

  if (session == null) {
    return;
  }

  if (session.engine.isBackgroundWriteBackEnabled() && session.engine.getStatus().dirtyCount > 0) {
    try {
      await session.engine.push({
        requestPermissions: false,
        background: true,
      });
    } catch {
      /* Best effort before reload; pending changes stay in the mirror. */
    }
  }

  await session.engine.flush();
}

export async function deleteMirroredWorkspaceStorage(
  record: MirroredWorkspaceRecord,
): Promise<void> {
  const opfsRoot = await navigator.storage.getDirectory();

  try {
    const mirrorsRoot = await opfsRoot.getDirectoryHandle(MIRRORS_ROOT_DIR);
    await mirrorsRoot.removeEntry(record.opfsDirectoryName, { recursive: true });
  } catch {
    /* Already gone. */
  }

  try {
    const metaRoot = await opfsRoot.getDirectoryHandle(META_ROOT_DIR);
    await metaRoot.removeEntry(`${record.opfsDirectoryName}.json`);
  } catch {
    /* Already gone. */
  }

  if (activeSession?.record.id === record.id) {
    activeSession = undefined;
  }
}
