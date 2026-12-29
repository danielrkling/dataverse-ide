/*
 * Pure data model and path rules for mirrored workspaces.
 *
 * A mirrored workspace is an OPFS working tree plus one or more local folder
 * mounts attached at virtual paths. Each mirror path belongs to the mount with
 * the longest matching virtual prefix (like Linux bind mounts), which allows
 * nested mounts such as the working tree at "/" and a separate ".git" folder
 * at "/.git".
 */

export type MirrorMount = {
  id: string;
  label: string;
  /** Virtual mount root: "/" or "/repo" or "/.git". */
  virtualPath: string;
  handle: FileSystemDirectoryHandle;
};

export type MirroredWorkspaceRecord = {
  id: string;
  kind: "mirror";
  name: string;
  /** Unique directory name under the OPFS mirror root. */
  opfsDirectoryName: string;
  mounts: MirrorMount[];
  /** Directory names that stay mirror-only (never pulled or pushed). */
  browserOnlyDirs: string[];
  /** Prefixes left in the mirror without a local owner after a mount removal. */
  detachedPaths?: string[];
  createdAt: string;
  lastOpenedAt: string;
  lastSyncedAt?: string;
  /** Legacy workspace identifier this mirror was migrated from, if any. */
  migratedFrom?: string;
};

export const DEFAULT_BROWSER_ONLY_DIRS = ["node_modules"];

export function normalizeBrowserOnlyDirs(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [...DEFAULT_BROWSER_ONLY_DIRS];
  }

  const result: string[] = [];

  for (const entry of value) {
    if (typeof entry !== "string") {
      continue;
    }

    const normalized = entry.trim();

    if (
      normalized.length === 0 ||
      normalized === "." ||
      normalized === ".." ||
      normalized.includes("/") ||
      normalized.includes("\\")
    ) {
      continue;
    }

    if (!result.some((existing) => existing.toLowerCase() === normalized.toLowerCase())) {
      result.push(normalized);
    }
  }

  return result;
}

export function nowIso(): string {
  return new Date().toISOString();
}

/** Normalize a workspace-relative mirror path (no leading slash). */
export function normalizeMirrorPath(value: string): string {
  const segments: string[] = [];

  for (const segment of value.replaceAll("\\", "/").split("/")) {
    if (segment.length === 0 || segment === ".") {
      continue;
    }

    if (segment === "..") {
      segments.pop();
      continue;
    }

    segments.push(segment);
  }

  return segments.join("/");
}

/** Normalize a mount virtual path; "" and "/" both become "/". */
export function normalizeVirtualPath(value: string): string {
  const normalized = normalizeMirrorPath(value.trim());

  return normalized.length === 0 ? "/" : `/${normalized}`;
}

/** Virtual paths are "/" or "/a/b"; this returns "a/b" style segments. */
export function virtualPathSegments(virtualPath: string): string[] {
  const normalized = normalizeVirtualPath(virtualPath);

  return normalized === "/" ? [] : normalized.slice(1).split("/");
}

/*
 * Directory-segment renames between linked local folders and the OPFS mirror.
 *
 * Default: local `_git` <-> mirror `.git`. The mirror keeps standard `.git`
 * layout so isomorphic-git works normally and OPFS avoids Chromium's local
 * File System Access `.git` write blocklist; local folders use the safe name.
 *
 * Matching is per path segment at any depth and is applied in a single pass
 * (no chained translations).
 */
export type PathMapping = {
  local: string;
  opfs: string;
};

export const DEFAULT_PATH_MAPPINGS: readonly PathMapping[] = [{ local: "_git", opfs: ".git" }];

function isValidMappingSegment(value: string): boolean {
  return (
    value.length > 0 &&
    value !== "." &&
    value !== ".." &&
    !value.includes("/") &&
    !value.includes("\\")
  );
}

export function normalizePathMappings(value: unknown): PathMapping[] {
  if (!Array.isArray(value)) {
    return DEFAULT_PATH_MAPPINGS.map((mapping) => ({ ...mapping }));
  }

  const result: PathMapping[] = [];
  const localSeen = new Set<string>();
  const opfsSeen = new Set<string>();

  for (const entry of value) {
    if (typeof entry !== "object" || entry == null) {
      continue;
    }

    const local = (entry as { local?: unknown }).local;
    const opfs = (entry as { opfs?: unknown }).opfs;

    if (typeof local !== "string" || typeof opfs !== "string") {
      continue;
    }

    const trimmedLocal = local.trim();
    const trimmedOpfs = opfs.trim();

    if (!isValidMappingSegment(trimmedLocal) || !isValidMappingSegment(trimmedOpfs)) {
      continue;
    }

    if (localSeen.has(trimmedLocal) || opfsSeen.has(trimmedOpfs)) {
      continue;
    }

    localSeen.add(trimmedLocal);
    opfsSeen.add(trimmedOpfs);
    result.push({ local: trimmedLocal, opfs: trimmedOpfs });
  }

  return result;
}

function buildSegmentMap(
  mappings: readonly PathMapping[],
  direction: "local-to-mirror" | "mirror-to-local",
): Map<string, string> {
  const map = new Map<string, string>();

  for (const mapping of mappings) {
    if (direction === "local-to-mirror") {
      map.set(mapping.local, mapping.opfs);
    } else {
      map.set(mapping.opfs, mapping.local);
    }
  }

  return map;
}

export function localToMirrorRelativePath(
  localRelativePath: string,
  mappings: readonly PathMapping[] = DEFAULT_PATH_MAPPINGS,
): string {
  if (mappings.length === 0) {
    return normalizeMirrorPath(localRelativePath);
  }

  const map = buildSegmentMap(mappings, "local-to-mirror");

  return normalizeMirrorPath(localRelativePath)
    .split("/")
    .map((segment) => map.get(segment) ?? segment)
    .join("/");
}

export function mirrorToLocalRelativePath(
  mirrorRelativePath: string,
  mappings: readonly PathMapping[] = DEFAULT_PATH_MAPPINGS,
): string {
  if (mappings.length === 0) {
    return normalizeMirrorPath(mirrorRelativePath);
  }

  const map = buildSegmentMap(mappings, "mirror-to-local");

  return normalizeMirrorPath(mirrorRelativePath)
    .split("/")
    .map((segment) => map.get(segment) ?? segment)
    .join("/");
}

export function mirrorPathForMount(
  mount: Pick<MirrorMount, "virtualPath">,
  relativePath: string,
): string {
  const prefix = normalizeVirtualPath(mount.virtualPath);
  const relative = normalizeMirrorPath(relativePath);

  if (prefix === "/") {
    return relative;
  }

  const root = prefix.slice(1);

  return relative.length === 0 ? root : `${root}/${relative}`;
}

export function joinMirrorPath(...parts: string[]): string {
  return normalizeMirrorPath(parts.filter((part) => part.length > 0).join("/"));
}

export type MountMatch = {
  mount: MirrorMount;
  /** Path relative to the mount root; "" when the mirror path is the mount root. */
  relativePath: string;
};

/** The mount with the longest virtual path prefix owning a mirror path. */
export function findMountOwner(
  mounts: readonly MirrorMount[],
  mirrorPath: string,
): MountMatch | undefined {
  const normalized = normalizeMirrorPath(mirrorPath);
  let best: MirrorMount | undefined;
  let bestSegments = -1;

  for (const mount of mounts) {
    const segments = virtualPathSegments(mount.virtualPath);
    const prefix = segments.join("/");
    const matches =
      segments.length === 0 || normalized === prefix || normalized.startsWith(`${prefix}/`);

    if (!matches || segments.length <= bestSegments) {
      continue;
    }

    best = mount;
    bestSegments = segments.length;
  }

  if (best == null) {
    return undefined;
  }

  const prefix = virtualPathSegments(best.virtualPath).join("/");
  let relativePath = normalized;

  if (prefix.length > 0) {
    relativePath = normalized === prefix ? "" : normalized.slice(prefix.length + 1);
  }

  return { mount: best, relativePath };
}

/**
 * True when a mirror path contains a browser-only directory segment
 * (e.g. any `node_modules` anywhere in the tree).
 */
export function isBrowserOnlyPath(mirrorPath: string, browserOnlyDirs: readonly string[]): boolean {
  if (browserOnlyDirs.length === 0) {
    return false;
  }

  const ignored = new Set(browserOnlyDirs.map((name) => name.toLowerCase()));

  return normalizeMirrorPath(mirrorPath)
    .split("/")
    .some((segment) => ignored.has(segment.toLowerCase()));
}

/** True when a mirror path falls under a detached (workspace-only) prefix. */
export function isDetachedPath(
  record: Pick<MirroredWorkspaceRecord, "detachedPaths">,
  mirrorPath: string,
): boolean {
  const normalized = normalizeMirrorPath(mirrorPath);

  for (const detached of record.detachedPaths ?? []) {
    const prefix = normalizeMirrorPath(detached);

    if (prefix.length === 0) {
      continue;
    }

    if (normalized === prefix || normalized.startsWith(`${prefix}/`)) {
      return true;
    }
  }

  return false;
}

/** True when the path is owned by this mount and not shadowed by a nested mount. */
export function isPathOwnedByMount(
  record: Pick<MirroredWorkspaceRecord, "mounts" | "browserOnlyDirs" | "detachedPaths">,
  mount: MirrorMount,
  mirrorPath: string,
): boolean {
  if (isBrowserOnlyPath(mirrorPath, record.browserOnlyDirs)) {
    return false;
  }

  if (isDetachedPath(record, mirrorPath)) {
    return false;
  }

  const owner = findMountOwner(record.mounts, mirrorPath);

  return owner?.mount.id === mount.id;
}

/** Client-side path used by the mounted file:// provider (workspace-relative). */
export function relativeFromUriPath(rootPath: string, uriPath: string): string | undefined {
  const normalizedRoot = rootPath.replace(/\/+$/, "");

  if (uriPath === normalizedRoot) {
    return "";
  }

  if (!uriPath.startsWith(`${normalizedRoot}/`)) {
    return undefined;
  }

  return normalizeMirrorPath(uriPath.slice(normalizedRoot.length + 1));
}

export type FileFingerprint = {
  size: number;
  mtime: number;
};

export function fingerprintsEqual(
  left: FileFingerprint | null | undefined,
  right: FileFingerprint | null | undefined,
): boolean {
  if (left == null || right == null) {
    return left == null && right == null;
  }

  return left.size === right.size && left.mtime === right.mtime;
}
