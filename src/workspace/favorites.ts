/*
 * Favorite workspaces are promoted on the splash page and included as
 * best-effort PWA manifest shortcuts. Stored in localStorage so pwa.js can
 * synchronously read them while generating the manifest.
 */

export const FAVORITE_WORKSPACES_STORAGE_KEY = "dataverse-ide.favorite-workspaces";
export const MANIFEST_REFRESH_EVENT = "dataverse-manifest-refresh";

export type FavoriteWorkspace = {
  id: string;
  name: string;
  /** Workspace route, e.g. #/workspace/<uuid>. */
  hash: string;
};

function readFavorites(): FavoriteWorkspace[] {
  try {
    const raw = window.localStorage.getItem(FAVORITE_WORKSPACES_STORAGE_KEY);

    if (raw == null) {
      return [];
    }

    const parsed = JSON.parse(raw) as unknown;

    if (!Array.isArray(parsed)) {
      return [];
    }

    const seen = new Set<string>();
    const favorites: FavoriteWorkspace[] = [];

    for (const entry of parsed) {
      if (typeof entry !== "object" || entry == null) {
        continue;
      }

      const id = (entry as { id?: unknown }).id;
      const name = (entry as { name?: unknown }).name;
      const hash = (entry as { hash?: unknown }).hash;

      if (
        typeof id !== "string" ||
        id.length === 0 ||
        typeof name !== "string" ||
        name.length === 0 ||
        typeof hash !== "string" ||
        !hash.startsWith("#/") ||
        seen.has(id)
      ) {
        continue;
      }

      seen.add(id);
      favorites.push({ id, name, hash });
    }

    return favorites;
  } catch {
    return [];
  }
}

function writeFavorites(favorites: readonly FavoriteWorkspace[]): void {
  try {
    window.localStorage.setItem(FAVORITE_WORKSPACES_STORAGE_KEY, JSON.stringify(favorites));
  } catch {
    /* Storage may be unavailable; favorites still work for this page render. */
  }

  try {
    window.dispatchEvent(new Event(MANIFEST_REFRESH_EVENT));
  } catch {
    /* Manifest refresh is best effort. */
  }
}

export function listFavoriteWorkspaces(): FavoriteWorkspace[] {
  return readFavorites();
}

export function addFavoriteWorkspace(favorite: FavoriteWorkspace): void {
  const favorites = readFavorites().filter((entry) => entry.id !== favorite.id);

  favorites.unshift(favorite);
  writeFavorites(favorites);
}

export function removeFavoriteWorkspace(recordId: string): void {
  const favorites = readFavorites();
  const next = favorites.filter((entry) => entry.id !== recordId);

  if (next.length !== favorites.length) {
    writeFavorites(next);
  }
}

export function renameFavoriteWorkspace(recordId: string, name: string): void {
  const favorites = readFavorites();
  let changed = false;
  const next = favorites.map((entry) => {
    if (entry.id !== recordId || entry.name === name) {
      return entry;
    }

    changed = true;
    return { ...entry, name };
  });

  if (changed) {
    writeFavorites(next);
  }
}
