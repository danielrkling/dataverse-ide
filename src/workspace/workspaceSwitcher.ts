import * as vscode from "vscode";
import {
  MenuId,
  MenuRegistry,
} from "@codingame/monaco-vscode-api/vscode/vs/platform/actions/common/actions";
import { contributeCommandManifest } from "../extensions/api.js";
import { listRecentWorkspaces } from "./recentWorkspaces.js";
import {
  ensureWorkspacePermission,
  rootUri,
  workspaceRootUriForName,
} from "./fsProvider.js";
import {
  createBrowserOnlyMirroredWorkspace,
  createMirroredWorkspace,
  flushActiveMirroredWorkspace,
  getActiveMirrorSession,
  migrateLegacyLocalWorkspace,
  migrateLegacyOpfsWorkspace,
} from "./mirrorRuntime.js";
import { readMirrorExcludeDirs, readMirrorPathMappings } from "./mirroredWorkspaceCommands.js";
import { saveAllBeforeReload } from "./saveAll.js";
import { renameFavoriteWorkspace } from "./favorites.js";
import { migrateWorkspaceData } from "./workspaceRename.js";
import { mirrorWorkspaceHash, setWorkspaceHash } from "./workspaceHash.js";
import {
  deleteWorkspaceStateDatabase,
  listWorkspaceStateDatabases,
  workspaceStateDatabaseName,
  workspaceStateDatabaseNameForFolderName,
} from "./workspaceStorage.js";

/*
 * In-place workspace switching via URL hash + reload.
 *
 * The hash (#/workspace/<id>) persists the workspace identity across the
 * reload; main.ts resolves the record from IndexedDB and mounts the OPFS
 * mirror workspace.
 */

const COMMAND_OPEN_LOCAL = "dataverseIde.workspace.openLocalFolder";
const COMMAND_NEW_BROWSER = "dataverseIde.workspace.newBrowserWorkspace";
const COMMAND_NEW_MIRRORED = "dataverseIde.workspace.newMirroredWorkspace";
const COMMAND_CHOOSE_RECENT = "dataverseIde.workspace.chooseRecent";
const COMMAND_RENAME_WORKSPACE = "dataverseIde.workspace.rename";
const COMMAND_EXIT_WORKSPACE = "dataverseIde.workspace.exit";
const COMMAND_CLEAR_STATE = "dataverseIde.workspace.clearState";

async function switchTo(hash: string): Promise<void> {
  /*
   * Autosave is debounced; flush dirty editors before reloading so an edit
   * made just before switching workspaces is not lost.
   */
  if (!(await saveAllBeforeReload(vscode))) {
    return;
  }

  await flushActiveMirroredWorkspace();

  setWorkspaceHash(hash);

  window.location.reload();
}

async function exitWorkspace(): Promise<void> {
  if (!(await saveAllBeforeReload(vscode))) {
    return;
  }

  await flushActiveMirroredWorkspace();
  setWorkspaceHash(null);
  window.location.reload();
}

async function renameActiveWorkspace(): Promise<void> {
  const session = getActiveMirrorSession();

  if (session == null) {
    void vscode.window.showInformationMessage("No workspace is open.");
    return;
  }

  const currentName = session.record.name;
  const requestedName = await vscode.window.showInputBox({
    title: "Rename Workspace",
    prompt: "New workspace name:",
    value: currentName,
    ignoreFocusOut: true,
    validateInput: (value) => {
      if (value.trim().length === 0) {
        return "A workspace name is required.";
      }

      return undefined;
    },
  });

  if (requestedName == null) {
    return;
  }

  const nextName = requestedName.trim();

  if (nextName === currentName) {
    return;
  }

  const records = await listRecentWorkspaces();
  const nextRootKey = workspaceRootUriForName(nextName).toString();

  if (
    records.some(
      (record) =>
        record.id !== session.record.id &&
        (record.name.trim().toLowerCase() === nextName.toLowerCase() ||
          (record.kind === "mirror" &&
            workspaceRootUriForName(record.name).toString() === nextRootKey)),
    )
  ) {
    void vscode.window.showErrorMessage(`A workspace named "${nextName}" already exists.`);
    return;
  }

  if (!(await saveAllBeforeReload(vscode))) {
    return;
  }

  await flushActiveMirroredWorkspace();

  const oldRootUri = rootUri.toString();
  const newRootUri = workspaceRootUriForName(nextName).toString();

  try {
    await session.engine.renameWorkspace(nextName);
    await migrateWorkspaceData(oldRootUri, newRootUri);
    renameFavoriteWorkspace(session.record.id, nextName);
  } catch (error) {
    void vscode.window.showErrorMessage(
      `Could not rename the workspace: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return;
  }

  window.location.reload();
}

async function runEnsureWorkspacePermission(handle: FileSystemDirectoryHandle): Promise<boolean> {
  try {
    return await ensureWorkspacePermission(handle);
  } catch {
    return false;
  }
}

async function createMirrorFromFolderCommand(): Promise<void> {
  let directoryHandle: FileSystemDirectoryHandle;

  try {
    directoryHandle = await window.showDirectoryPicker({
      id: "dataverse-ide-mirrored-workspace",
      mode: "readwrite",
    });
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") {
      return;
    }

    throw error;
  }

  if (!(await runEnsureWorkspacePermission(directoryHandle))) {
    void vscode.window.showErrorMessage(
      "Read/write permission was not granted for the selected folder.",
    );
    return;
  }

  const requestedName = await vscode.window.showInputBox({
    title: "New Workspace",
    prompt: "Name for the workspace:",
    value: directoryHandle.name,
    ignoreFocusOut: true,
  });

  if (requestedName == null || requestedName.trim().length === 0) {
    return;
  }

  try {
    await flushActiveMirroredWorkspace();
    const session = await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: "Creating workspace…",
        cancellable: false,
      },
      (progress) =>
        createMirroredWorkspace({
          name: requestedName.trim(),
          folderHandle: directoryHandle,
          excludeDirs: readMirrorExcludeDirs(vscode),
          pathMappings: readMirrorPathMappings(vscode),
          onProgress: (message) => progress.report({ message }),
        }),
    );

    await switchTo(mirrorWorkspaceHash(session.record.id));
  } catch (error) {
    void vscode.window.showErrorMessage(
      `Could not create the workspace: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
}

export async function ensureWorkspaceSwitcher(): Promise<void> {
  await contributeCommandManifest({
    id: "workspace-switcher",
    displayName: "Dataverse IDE Workspace Switcher",
    description:
      "Create and switch IDE workspaces. The choice is carried in the URL hash across a page reload.",
    commands: [
      {
        command: COMMAND_OPEN_LOCAL,
        title: "Dataverse IDE: New Workspace from Folder…",
      },
      {
        command: COMMAND_NEW_BROWSER,
        title: "Dataverse IDE: New Browser Workspace…",
      },
      {
        command: COMMAND_NEW_MIRRORED,
        title: "Dataverse IDE: New Workspace…",
      },
      {
        command: COMMAND_CHOOSE_RECENT,
        title: "Dataverse IDE: Choose Recent Workspace…",
      },
      {
        command: COMMAND_RENAME_WORKSPACE,
        title: "Dataverse IDE: Rename Workspace…",
      },
      {
        command: COMMAND_EXIT_WORKSPACE,
        title: "Dataverse IDE: Exit Workspace",
      },
      {
        command: COMMAND_CLEAR_STATE,
        title: "Dataverse IDE: Clear Workspace State…",
      },
    ],
  });

  vscode.commands.registerCommand(COMMAND_OPEN_LOCAL, () => createMirrorFromFolderCommand());
  vscode.commands.registerCommand(COMMAND_NEW_MIRRORED, () => createMirrorFromFolderCommand());

  vscode.commands.registerCommand(COMMAND_NEW_BROWSER, async () => {
    const requestedName = await vscode.window.showInputBox({
      prompt: "Name for the new browser workspace:",
      value: "dataverse-ide-workspace",
    });

    if (requestedName == null || requestedName.trim().length === 0) {
      return;
    }

    try {
      await flushActiveMirroredWorkspace();
      const session = await createBrowserOnlyMirroredWorkspace({
        name: requestedName.trim(),
        excludeDirs: readMirrorExcludeDirs(vscode),
        pathMappings: readMirrorPathMappings(vscode),
      });

      await switchTo(mirrorWorkspaceHash(session.record.id));
    } catch (error) {
      void vscode.window.showErrorMessage(
        `Could not create the browser workspace: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  });

  vscode.commands.registerCommand(COMMAND_CHOOSE_RECENT, async () => {
    const records = await listRecentWorkspaces();

    if (records.length === 0) {
      void vscode.window.showInformationMessage("No recent workspaces yet.");
      return;
    }

    const picks = records.map((record) => ({
      label:
        record.kind === "local"
          ? `$(folder) ${record.name}`
          : record.kind === "mirror"
            ? record.mounts.length === 0
              ? `$(cloud) ${record.name}`
              : `$(mirror) ${record.name}`
            : `$(cloud) ${record.name}`,
      description:
        record.kind === "local"
          ? "Local folder · converts on open"
          : record.kind === "mirror"
            ? record.mounts.length === 0
              ? "Browser workspace (OPFS)"
              : "Workspace (OPFS)"
            : "Browser workspace · converts on open",
      record,
    }));

    const choice = await vscode.window.showQuickPick(picks, {
      title: "Choose a workspace to reopen.",
    });

    if (choice == null) {
      return;
    }

    const record = choice.record;

    try {
      await flushActiveMirroredWorkspace();

      if (record.kind === "mirror") {
        await switchTo(mirrorWorkspaceHash(record.id));
        return;
      }

      if (record.kind === "local") {
        await runEnsureWorkspacePermission(record.handle);
        const session = await vscode.window.withProgress(
          {
            location: vscode.ProgressLocation.Notification,
            title: `Converting "${record.name}" to a workspace…`,
            cancellable: false,
          },
          (progress) =>
            migrateLegacyLocalWorkspace(record, {
              excludeDirs: readMirrorExcludeDirs(vscode),
              pathMappings: readMirrorPathMappings(vscode),
              onProgress: (message) => progress.report({ message }),
            }),
        );

        await switchTo(mirrorWorkspaceHash(session.record.id));
        return;
      }

      const session = await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: `Converting browser workspace "${record.name}"…`,
          cancellable: false,
        },
        (progress) =>
          migrateLegacyOpfsWorkspace(record, {
            excludeDirs: readMirrorExcludeDirs(vscode),
            pathMappings: readMirrorPathMappings(vscode),
            onProgress: (message) => progress.report({ message }),
          }),
      );

      await switchTo(mirrorWorkspaceHash(session.record.id));
    } catch (error) {
      void vscode.window.showErrorMessage(
        `Could not open the workspace: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  });

  vscode.commands.registerCommand(COMMAND_RENAME_WORKSPACE, () => renameActiveWorkspace());
  vscode.commands.registerCommand(COMMAND_EXIT_WORKSPACE, () => exitWorkspace());

  vscode.commands.registerCommand(COMMAND_CLEAR_STATE, async () => {
    try {
      const records = await listRecentWorkspaces();
      const current = workspaceStateDatabaseName(rootUri);
      const known = new Set([
        current,
        ...records.map((record) =>
          record.kind === "mirror"
            ? workspaceStateDatabaseName(workspaceRootUriForName(record.name))
            : workspaceStateDatabaseNameForFolderName(record.name),
        ),
      ]);

      const databases = await listWorkspaceStateDatabases();
      const orphaned = databases.filter((name) => !known.has(name));
      const allExceptCurrent = databases.filter((name) => name !== current);

      if (allExceptCurrent.length === 0) {
        void vscode.window.showInformationMessage("There is no workspace state to clear.");
        return;
      }

      const choice = await vscode.window.showQuickPick(
        [
          {
            label: "Orphaned workspaces",
            description: `${orphaned.length} database${orphaned.length === 1 ? "" : "s"}`,
            databases: orphaned,
          },
          {
            label: "All workspaces except the current one",
            description: `${allExceptCurrent.length} database${
              allExceptCurrent.length === 1 ? "" : "s"
            }`,
            databases: allExceptCurrent,
          },
        ],
        {
          title: "Clear Workspace State",
          placeHolder: "Choose the workspace state databases to delete",
        },
      );

      if (choice == null) {
        return;
      }

      if (choice.databases.length === 0) {
        void vscode.window.showInformationMessage("There is no orphaned workspace state to clear.");
        return;
      }

      const confirmed = await vscode.window.showWarningMessage(
        `Delete ${choice.databases.length} workspace state database${
          choice.databases.length === 1 ? "" : "s"
        }? This resets the affected workspaces' editor layout, open editors, and workspace settings.`,
        { modal: true },
        "Delete",
      );

      if (confirmed !== "Delete") {
        return;
      }

      let deleted = 0;
      let failed = 0;

      for (const name of choice.databases) {
        try {
          await deleteWorkspaceStateDatabase(name);
          deleted += 1;
        } catch (error) {
          failed += 1;
          console.warn(`[Dataverse IDE] Could not delete workspace state "${name}".`, error);
        }
      }

      if (failed > 0) {
        void vscode.window.showWarningMessage(
          `Cleared ${deleted} workspace state database${
            deleted === 1 ? "" : "s"
          }; ${failed} could not be deleted. Close other IDE tabs and try again.`,
        );
      } else {
        void vscode.window.showInformationMessage(
          `Cleared ${deleted} workspace state database${deleted === 1 ? "" : "s"}.`,
        );
      }
    } catch (error) {
      void vscode.window.showErrorMessage(
        `Could not clear workspace state: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  });

  /*
   * Surface the commands in the File menu. This build of vscode exposes no
   * `menubar/fileMenu` manifest contribution point (`menusExtensionPoint`
   * only accepts specific menubar slots like home/edit-copy/share), so the
   * items are appended to MenuId.MenubarFileMenu directly via the
   * MenuRegistry API.
   */
  const fileMenuEntries: { command: string; title: string; order: number }[] = [
    {
      command: COMMAND_CHOOSE_RECENT,
      title: "Open Recent Workspace…",
      order: 0,
    },
    {
      command: COMMAND_OPEN_LOCAL,
      title: "New Workspace from Folder…",
      order: 1,
    },
    {
      command: COMMAND_NEW_BROWSER,
      title: "New Browser Workspace…",
      order: 2,
    },
    {
      command: COMMAND_RENAME_WORKSPACE,
      title: "Rename Workspace…",
      order: 3,
    },
    {
      command: COMMAND_CLEAR_STATE,
      title: "Clear Workspace State…",
      order: 4,
    },
    {
      command: COMMAND_EXIT_WORKSPACE,
      title: "Exit Workspace",
      order: 5,
    },
  ];

  for (const entry of fileMenuEntries) {
    MenuRegistry.appendMenuItem(MenuId.MenubarFileMenu, {
      command: {
        id: entry.command,
        title: entry.title,
      },
      group: "1_workspace",
      order: entry.order,
    });
  }
}

export {
  COMMAND_OPEN_LOCAL as WORKSPACE_COMMAND_OPEN_LOCAL,
  COMMAND_NEW_BROWSER as WORKSPACE_COMMAND_NEW_BROWSER,
  COMMAND_NEW_MIRRORED as WORKSPACE_COMMAND_NEW_MIRRORED,
  COMMAND_CHOOSE_RECENT as WORKSPACE_COMMAND_CHOOSE_RECENT,
};
