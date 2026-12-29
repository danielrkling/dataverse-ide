/*
 * Legacy workspace migration skips node_modules (dependencies are derived and
 * copying them is slow). Remember that we owe the user a reinstall hint across
 * the workspace-switch reload, then consume it once the workbench is ready.
 */

const KEY_PREFIX = "dataverse-ide.dependencies-not-migrated:";

function keyFor(recordId: string): string {
  return `${KEY_PREFIX}${recordId}`;
}

export function markDependenciesNotMigrated(recordId: string): void {
  try {
    window.localStorage.setItem(keyFor(recordId), "1");
  } catch {
    /* Storage may be unavailable (private mode/quota); the hint is optional. */
  }
}

export function consumeDependenciesNotMigrated(recordId: string): boolean {
  try {
    const key = keyFor(recordId);
    const marked = window.localStorage.getItem(key) === "1";

    if (marked) {
      window.localStorage.removeItem(key);
    }

    return marked;
  } catch {
    return false;
  }
}
