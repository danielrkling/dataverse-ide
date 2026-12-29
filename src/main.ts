import "./util/browserPolyfills.js";
import "vscode/localExtensionHost";

// Built-in language support
import "@codingame/monaco-vscode-theme-defaults-default-extension";
import "@codingame/monaco-vscode-theme-modern-icons-default-extension";
import "@codingame/monaco-vscode-theme-seti-default-extension";

import "@codingame/monaco-vscode-typescript-basics-default-extension";
import "@codingame/monaco-vscode-javascript-default-extension";
import "@codingame/monaco-vscode-json-default-extension";
import "@codingame/monaco-vscode-html-default-extension";
import "@codingame/monaco-vscode-css-default-extension";
import "@codingame/monaco-vscode-markdown-basics-default-extension";

import "@codingame/monaco-vscode-configuration-editing-default-extension";
import "@codingame/monaco-vscode-log-default-extension";
import "@codingame/monaco-vscode-npm-default-extension";

import "@codingame/monaco-vscode-xml-default-extension";
import "@codingame/monaco-vscode-less-default-extension";
import "@codingame/monaco-vscode-scss-default-extension";
import "@codingame/monaco-vscode-pug-default-extension";

import "@codingame/monaco-vscode-typescript-language-features-default-extension";
import "@codingame/monaco-vscode-json-language-features-default-extension";
import "@codingame/monaco-vscode-html-language-features-default-extension";
import "@codingame/monaco-vscode-css-language-features-default-extension";
import "@codingame/monaco-vscode-markdown-language-features-default-extension";

import "@codingame/monaco-vscode-emmet-default-extension";
import "@codingame/monaco-vscode-references-view-default-extension";
import "@codingame/monaco-vscode-search-result-default-extension";
import "@codingame/monaco-vscode-merge-conflict-default-extension";
import "@codingame/monaco-vscode-media-preview-default-extension";

import "./style.css";

import {
  ensureWorkspacePermission,
  openMirroredWorkspace as mountMirroredWorkspace,
} from "./workspace/fsProvider.js";

import {
  getMirroredWorkspace,
  listRecentWorkspaces,
  removeRecentWorkspace,
  supportsOpfs,
  type LocalWorkspaceRecent,
  type OpfsWorkspaceRecent,
  type RecentWorkspace,
} from "./workspace/recentWorkspaces.js";

import {
  createBrowserOnlyMirroredWorkspace,
  createMirroredWorkspace,
  deleteMirroredWorkspaceStorage,
  migrateLegacyLocalWorkspace,
  migrateLegacyOpfsWorkspace,
  openMirroredWorkspace as openMirrorSession,
  type MirrorSession,
} from "./workspace/mirrorRuntime.js";

import {
  localWorkspaceHash,
  mirrorWorkspaceHash,
  opfsWorkspaceHash,
  parseWorkspaceHash,
  setWorkspaceHash,
  setWorkspaceTarget,
} from "./workspace/workspaceHash.js";
import {
  addFavoriteWorkspace,
  listFavoriteWorkspaces,
  removeFavoriteWorkspace,
} from "./workspace/favorites.js";
import { consumeDependenciesNotMigrated } from "./workspace/migrationNotice.js";

import * as vscode from "vscode";
import { startWorkbench } from "./workbench.js";

const splash = document.getElementById("splash")!;
const container = document.getElementById("workbench-container")!;
const status = document.getElementById("splashStatus")!;

const chooseFolderButton = document.getElementById("chooseFolderBtn") as HTMLButtonElement;

const newOpfsWorkspaceButton = document.getElementById("newOpfsWorkspaceBtn") as HTMLButtonElement;

const refreshRecentWorkspacesButton = document.getElementById(
  "refreshRecentWorkspacesBtn",
) as HTMLButtonElement;

const recentWorkspacesList = document.getElementById("recentWorkspacesList") as HTMLUListElement;

const recentWorkspacesEmpty = document.getElementById(
  "recentWorkspacesEmpty",
) as HTMLParagraphElement;

function setStatus(message: string): void {
  status.textContent = message;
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

function setButtonsDisabled(disabled: boolean): void {
  chooseFolderButton.disabled = disabled || !supportsOpfs();
  newOpfsWorkspaceButton.disabled = disabled || !supportsOpfs();
  refreshRecentWorkspacesButton.disabled = disabled;
}

async function bootMirroredWorkspaceSession(session: MirrorSession): Promise<void> {
  setWorkspaceTarget({ kind: "mirror", id: session.record.id });
  setStatus(
    session.record.mounts.length === 0 ? "Mounting browser workspace…" : "Mounting workspace…",
  );
  await mountMirroredWorkspace(session);
  splash.remove();
  container.hidden = false;
  await startWorkbench(container);

  if (consumeDependenciesNotMigrated(session.record.id)) {
    void vscode.window
      .showInformationMessage(
        "Dependencies were not migrated to this workspace. Run npm install to restore node_modules.",
        "Install Dependencies",
      )
      .then((choice) => {
        if (choice === "Install Dependencies") {
          void Promise.resolve(vscode.commands.executeCommand("dataverseIde.npm.installAll")).catch(
            () => {},
          );
        }
      });
  }
}

async function openWorkspaceRecord(record: RecentWorkspace): Promise<void> {
  setButtonsDisabled(true);

  try {
    let session: MirrorSession;

    if (record.kind === "mirror") {
      setStatus("Opening workspace…");
      session = await openMirrorSession(record);
    } else if (record.kind === "local") {
      setStatus("Converting local folder workspace to a workspace…");
      session = await migrateLegacyLocalWorkspace(record, {
        onProgress: setStatus,
      });
    } else {
      setStatus("Converting browser workspace…");
      session = await migrateLegacyOpfsWorkspace(record, {
        onProgress: setStatus,
      });
    }

    await bootMirroredWorkspaceSession(session);
  } catch (error) {
    setButtonsDisabled(false);
    throw error;
  }
}

async function openLocalFolder(): Promise<void> {
  try {
    const directoryHandle = await window.showDirectoryPicker({
      id: "dataverse-ide-workspace",
      mode: "readwrite",
    });

    if (!(await ensureWorkspacePermission(directoryHandle))) {
      setStatus("Read/write permission was not granted for the selected folder.");
      return;
    }

    const requestedName = window.prompt("Name for the workspace:", directoryHandle.name);

    if (requestedName == null) {
      setStatus("Workspace creation cancelled.");
      return;
    }

    setButtonsDisabled(true);
    setStatus("Creating workspace…");

    const session = await createMirroredWorkspace({
      name: requestedName,
      folderHandle: directoryHandle,
      onProgress: setStatus,
    });

    await bootMirroredWorkspaceSession(session);
  } catch (error) {
    setButtonsDisabled(false);

    if (error instanceof DOMException && error.name === "AbortError") {
      setStatus("Folder selection cancelled.");
      return;
    }

    setStatus(error instanceof Error ? error.message : String(error));
  }
}

async function createBrowserWorkspace(): Promise<void> {
  if (!supportsOpfs()) {
    setStatus("Origin Private File System workspaces are not supported by this browser.");

    return;
  }

  const requestedName = window.prompt(
    "Name for the new browser workspace:",
    "dataverse-ide-workspace",
  );

  if (requestedName == null) {
    setStatus("New browser workspace cancelled.");
    return;
  }

  try {
    setButtonsDisabled(true);
    setStatus("Creating browser workspace…");

    const session = await createBrowserOnlyMirroredWorkspace({
      name: requestedName,
    });

    await bootMirroredWorkspaceSession(session);
  } catch (error) {
    setButtonsDisabled(false);
    setStatus(error instanceof Error ? error.message : String(error));
  }
}

async function openRecentWorkspace(record: RecentWorkspace): Promise<void> {
  try {
    await openWorkspaceRecord(record);
  } catch (error) {
    setStatus(error instanceof Error ? error.message : String(error));
  }
}

async function deleteLegacyOpfsWorkspace(record: OpfsWorkspaceRecent): Promise<void> {
  try {
    const root = await navigator.storage.getDirectory();

    try {
      await root.removeEntry(record.opfsDirectoryName, { recursive: true });
    } catch {
      /* Already gone. */
    }

    try {
      const overlayRoot = await root.getDirectoryHandle("dataverse-ide-overlay");
      await overlayRoot.removeEntry(`opfs:${record.opfsDirectoryName}`, {
        recursive: true,
      });
    } catch {
      /* No overlay directory. */
    }
  } catch {
    /* Best effort. */
  }
}

function isNewBrowserSplashAction(hash: string = window.location.hash): boolean {
  return hash === "#/new-browser";
}

async function runSplashAction(): Promise<boolean> {
  if (!isNewBrowserSplashAction()) {
    return false;
  }

  // Consume the action hash so reload does not replay it.
  setWorkspaceHash(null);
  void renderRecentWorkspaces();
  void createBrowserWorkspace();
  return true;
}

/**
 * Attempt to boot directly into the workspace identified by the URL hash,
 * skipping the folder picker (used when switching workspaces reloads the
 * page). Legacy workspace hashes are migrated to workspaces.
 */
async function bootFromHash(): Promise<boolean> {
  const target = parseWorkspaceHash();

  if (target == null) {
    return false;
  }

  if (!supportsOpfs()) {
    setStatus(
      "The workspace in the URL cannot be opened: this browser does not support browser workspaces (OPFS).",
    );

    return false;
  }

  try {
    if (target.kind === "mirror") {
      const record = await getMirroredWorkspace(target.id);

      if (record == null) {
        setStatus("The workspace in the URL is no longer in the recent-workspaces list.");

        return false;
      }

      await openWorkspaceRecord(record);
      return true;
    }

    const records = await listRecentWorkspaces();

    if (target.kind === "local") {
      const record = records.find(
        (entry): entry is LocalWorkspaceRecent => entry.kind === "local" && entry.id === target.id,
      );

      if (record == null) {
        setStatus("The folder in the URL is no longer in the recent-workspaces list.");

        return false;
      }

      await openWorkspaceRecord(record);
      return true;
    }

    const legacyOpfs = records.find(
      (entry): entry is OpfsWorkspaceRecent =>
        entry.kind === "opfs" && entry.opfsDirectoryName === target.name,
    );

    if (legacyOpfs == null) {
      setStatus("The workspace in the URL is no longer available.");
      return false;
    }

    await openWorkspaceRecord(legacyOpfs);
    return true;
  } catch (error) {
    setStatus(error instanceof Error ? error.message : "Reopening the workspace failed.");
    return false;
  }
}

const DATABASE_ICON = `
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <ellipse cx="12" cy="5" rx="8" ry="3"></ellipse>
    <path d="M4 5v6c0 1.7 3.6 3 8 3s8-1.3 8-3V5"></path>
    <path d="M4 11v6c0 1.7 3.6 3 8 3s8-1.3 8-3v-6"></path>
  </svg>`;

const FOLDER_ICON = `
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <path d="M3 6.5A1.5 1.5 0 0 1 4.5 5H9l2 2h8.5A1.5 1.5 0 0 1 21 8.5v9A1.5 1.5 0 0 1 19.5 19h-15A1.5 1.5 0 0 1 3 17.5z"></path>
  </svg>`;

const MULTI_FOLDER_ICON = `
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <path d="M7 7V6.5A1.5 1.5 0 0 1 8.5 5H12l2 2h5.5A1.5 1.5 0 0 1 21 8.5V15"></path>
    <path d="M3 9.5A1.5 1.5 0 0 1 4.5 8H9l2 2h7.5A1.5 1.5 0 0 1 20 11.5v7A1.5 1.5 0 0 1 18.5 20h-14A1.5 1.5 0 0 1 3 18.5z"></path>
  </svg>`;

const FAVORITE_ICON = `
  <svg viewBox="0 0 24 24" aria-hidden="true">
    <path d="M12 3.5l2.65 5.37 5.93.86-4.29 4.18 1.01 5.9L12 17l-5.3 2.81 1.01-5.9-4.29-4.18 5.93-.86z"></path>
  </svg>`;

function linkedFolderCount(record: RecentWorkspace): number {
  if (record.kind === "mirror") {
    return record.mounts.length;
  }

  return record.kind === "local" ? 1 : 0;
}

function recentWorkspaceIcon(count: number): string {
  if (count === 0) {
    return DATABASE_ICON;
  }

  return count === 1 ? FOLDER_ICON : MULTI_FOLDER_ICON;
}

function workspaceHashForRecord(record: RecentWorkspace): string {
  if (record.kind === "mirror") {
    return mirrorWorkspaceHash(record.id);
  }

  if (record.kind === "local") {
    return localWorkspaceHash(record.id);
  }

  return opfsWorkspaceHash(record.opfsDirectoryName);
}

async function renderRecentWorkspaces(): Promise<void> {
  recentWorkspacesList.replaceChildren();

  const records = await listRecentWorkspaces();
  const favoriteIds = new Set(listFavoriteWorkspaces().map((entry) => entry.id));

  records.sort(
    (left, right) =>
      Number(favoriteIds.has(right.id)) - Number(favoriteIds.has(left.id)),
  );

  recentWorkspacesEmpty.hidden = records.length > 0;

  for (const record of records) {
    const item = document.createElement("li");
    const favorited = favoriteIds.has(record.id);
    item.className = `recent-workspace-item${favorited ? " is-favorite" : ""}`;

    const openButton = document.createElement("button");
    openButton.className = "recent-workspace-open";
    openButton.type = "button";

    const folderCount = linkedFolderCount(record);
    const icon = document.createElement("span");
    icon.className = "recent-workspace-icon";
    icon.innerHTML = recentWorkspaceIcon(folderCount);

    const content = document.createElement("span");
    content.className = "recent-workspace-content";

    const name = document.createElement("span");
    name.className = "recent-workspace-name";
    name.textContent = record.name;

    const meta = document.createElement("span");
    meta.className = "recent-workspace-meta";
    const rootLinked =
      record.kind === "local" ||
      (record.kind === "mirror" && record.mounts.some((mount) => mount.virtualPath === "/"));
    const metaParts = [rootLinked ? "Local Folder Root" : "Browser Root"];

    if (record.kind === "mirror") {
      const subfolderPaths = record.mounts
        .map((mount) => mount.virtualPath)
        .filter((virtualPath) => virtualPath !== "/");

      metaParts.push(...subfolderPaths.slice(0, 2));

      if (subfolderPaths.length > 2) {
        metaParts.push(`+${subfolderPaths.length - 2}`);
      }
    }

    if (record.kind !== "mirror") {
      metaParts.push("converts on open");
    }

    metaParts.push(`Opened ${formatOpenedAt(record.lastOpenedAt)}`);
    meta.textContent = metaParts.join(" · ");

    content.append(name, meta);
    openButton.append(icon, content);

    openButton.addEventListener("click", () => {
      void openRecentWorkspace(record);
    });

    const favoriteButton = document.createElement("button");
    favoriteButton.className = `recent-workspace-favorite${favorited ? " is-favorite" : ""}`;
    favoriteButton.type = "button";
    favoriteButton.setAttribute("aria-pressed", String(favorited));
    favoriteButton.title = favorited
      ? `Remove ${record.name} from favorites`
      : `Add ${record.name} to favorites`;
    favoriteButton.setAttribute("aria-label", favoriteButton.title);
    favoriteButton.innerHTML = FAVORITE_ICON;

    favoriteButton.addEventListener("click", (event) => {
      event.stopPropagation();

      if (favorited) {
        removeFavoriteWorkspace(record.id);
        setStatus(`Removed "${record.name}" from favorites.`);
      } else {
        addFavoriteWorkspace({
          id: record.id,
          name: record.name,
          hash: workspaceHashForRecord(record),
        });
        setStatus(`Added "${record.name}" to favorites.`);
      }

      void renderRecentWorkspaces();
    });

    const removeButton = document.createElement("button");
    removeButton.className = "recent-workspace-remove";
    removeButton.type = "button";
    removeButton.title = `Remove ${record.name} from recent workspaces`;
    removeButton.setAttribute("aria-label", `Remove ${record.name} from recent workspaces`);
    removeButton.textContent = "Remove";

    removeButton.addEventListener("click", (event) => {
      event.stopPropagation();

      void (async () => {
        if (record.kind === "mirror") {
          if (
            !window.confirm(
              `Remove "${record.name}" and delete its browser copy? Unsynced changes stored only in the mirror will be lost.`,
            )
          ) {
            return;
          }

          await removeRecentWorkspace(record.id);
          await deleteMirroredWorkspaceStorage(record);
        } else if (record.kind === "opfs") {
          if (
            !window.confirm(
              `Remove legacy browser workspace "${record.name}" and delete its browser copy?`,
            )
          ) {
            return;
          }

          await removeRecentWorkspace(record.id);
          await deleteLegacyOpfsWorkspace(record);
        } else {
          await removeRecentWorkspace(record.id);
        }

        removeFavoriteWorkspace(record.id);
        await renderRecentWorkspaces();
        setStatus(`"${record.name}" was removed from recent workspaces.`);
      })();
    });

    item.append(openButton, favoriteButton, removeButton);

    recentWorkspacesList.append(item);
  }
}

if (!supportsOpfs()) {
  chooseFolderButton.disabled = true;
  chooseFolderButton.title = "This browser does not support Origin Private File System workspaces.";
  newOpfsWorkspaceButton.disabled = true;
  newOpfsWorkspaceButton.title =
    "This browser does not support Origin Private File System workspaces.";
}

chooseFolderButton.addEventListener("click", () => {
  void openLocalFolder();
});

newOpfsWorkspaceButton.addEventListener("click", () => {
  void createBrowserWorkspace();
});

refreshRecentWorkspacesButton.addEventListener("click", () => {
  void renderRecentWorkspaces();
});

setStatus("Choose a workspace to begin.");

void (async () => {
  if (await runSplashAction()) {
    return;
  }

  await renderRecentWorkspaces();

  const booted = await bootFromHash();

  if (!booted) {
    if (parseWorkspaceHash() != null) {
      setStatus("Choose a workspace to continue.");
    }
  }
})().catch((error) => {
  console.error("[Dataverse IDE] Hash-based workspace boot failed:", error);
  void renderRecentWorkspaces();
  setStatus("Choose a workspace to begin.");
});
