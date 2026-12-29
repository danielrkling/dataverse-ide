import type * as vscodeType from "vscode";

import { contributeCommandManifest } from "../extensions/api.js";
import { ensurePermission } from "./handleFs.js";
import {
  addMountToActiveMirror,
  getActiveMirrorSession,
  type MirrorSession,
} from "./mirrorRuntime.js";
import {
  normalizeBrowserOnlyDirs,
  normalizePathMappings,
  normalizeVirtualPath,
  type PathMapping,
} from "./mirrorModel.js";
import type { MirrorSyncSummary } from "./mirrorSync.js";

const COMMAND_PULL = "dataverseIde.mirror.pull";
const COMMAND_PUSH = "dataverseIde.mirror.push";
const COMMAND_ADD_FOLDER = "dataverseIde.mirror.addFolder";
const COMMAND_REMOVE_FOLDER = "dataverseIde.mirror.removeFolder";
const COMMAND_REPLACE_FOLDER = "dataverseIde.mirror.replaceFolder";
const COMMAND_RESOLVE_CONFLICTS = "dataverseIde.mirror.resolveConflicts";
const COMMAND_SHOW_STATUS = "dataverseIde.mirror.showStatus";

const CONFIG_SECTION = "dataverseIde.mirroredWorkspace";
const BACKGROUND_WRITE_BACK_KEY = "backgroundWriteBack";
const EXCLUDE_DIRS_KEY = "excludeDirs";
const PATH_MAPPINGS_KEY = "pathMappings";

export function readMirrorBackgroundWriteBack(
  vscode: typeof vscodeType,
  rootUri?: vscodeType.Uri,
): boolean {
  try {
    return vscode.workspace
      .getConfiguration(CONFIG_SECTION, rootUri ?? null)
      .get<boolean>(BACKGROUND_WRITE_BACK_KEY, true);
  } catch {
    return true;
  }
}

export function readMirrorExcludeDirs(
  vscode: typeof vscodeType,
  rootUri?: vscodeType.Uri,
): string[] {
  try {
    return normalizeBrowserOnlyDirs(
      vscode.workspace
        .getConfiguration(CONFIG_SECTION, rootUri ?? null)
        .get<unknown>(EXCLUDE_DIRS_KEY, ["node_modules"]),
    );
  } catch {
    return ["node_modules"];
  }
}

export function readMirrorPathMappings(
  vscode: typeof vscodeType,
  rootUri?: vscodeType.Uri,
): PathMapping[] {
  try {
    return normalizePathMappings(
      vscode.workspace
        .getConfiguration(CONFIG_SECTION, rootUri ?? null)
        .get<unknown>(PATH_MAPPINGS_KEY, [{ local: "_git", opfs: ".git" }]),
    );
  } catch {
    return [{ local: "_git", opfs: ".git" }];
  }
}

function describeVirtualPath(virtualPath: string): string {
  return virtualPath === "/" ? "root folder (/)" : virtualPath;
}

function describeMount(mount: { virtualPath: string; label: string }): string {
  return `${describeVirtualPath(mount.virtualPath)} ↔ ${mount.label}`;
}

function plural(count: number, singular: string, pluralForm = `${singular}s`): string {
  return `${count} ${count === 1 ? singular : pluralForm}`;
}

function formatSummary(verb: string, summary: MirrorSyncSummary): string {
  const parts: string[] = [];

  if (summary.changed > 0) {
    parts.push(`${plural(summary.changed, "file")} ${verb}`);
  }

  if (summary.deleted > 0) {
    parts.push(`${plural(summary.deleted, "deletion")}`);
  }

  if (summary.conflicts > 0) {
    parts.push(plural(summary.conflicts, "conflict"));
  }

  if (parts.length === 0) {
    parts.push("already up to date");
  }

  return parts.join(", ");
}

async function notifyGitRefresh(
  vscode: typeof vscodeType,
  changedPaths: readonly string[],
): Promise<void> {
  if (changedPaths.length === 0) {
    return;
  }

  try {
    await vscode.commands.executeCommand("dataverseGit.refreshPaths", [...changedPaths]);
  } catch {
    /* Git may be disabled or the workspace may not be a repository. */
  }
}

function activeSessionOrError(vscode: typeof vscodeType): MirrorSession | undefined {
  const session = getActiveMirrorSession();

  if (session == null) {
    void vscode.window.showInformationMessage(
      "Workspace commands are only available in a workspace.",
    );
    return undefined;
  }

  return session;
}

async function runPull(vscode: typeof vscodeType, output: vscodeType.OutputChannel): Promise<void> {
  const session = activeSessionOrError(vscode);

  if (session == null) {
    return;
  }

  let summary: MirrorSyncSummary;

  try {
    summary = await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: "Workspace: Pulling from local folders…",
        cancellable: false,
      },
      (progress) =>
        session.engine.pull({
          requestPermissions: true,
          onProgress: (message) => progress.report({ message }),
        }),
    );
  } catch (error) {
    void vscode.window.showErrorMessage(
      `Pull failed: ${error instanceof Error ? error.message : String(error)}`,
    );
    return;
  }

  await notifyGitRefresh(vscode, summary.changedPaths);

  const message = `Pull: ${formatSummary("pulled", summary)}.`;

  output.appendLine(`[mirror] ${message}`);

  for (const error of summary.errors) {
    output.appendLine(`[mirror] ${error}`);
  }

  if (summary.errors.length > 0 || summary.conflicts > 0) {
    void vscode.window.showWarningMessage(message, "Show Output").then((choice) => {
      if (choice === "Show Output") {
        output.show(true);
      }
    });
  } else {
    void vscode.window.showInformationMessage(message);
  }
}

async function runPush(vscode: typeof vscodeType, output: vscodeType.OutputChannel): Promise<void> {
  const session = activeSessionOrError(vscode);

  if (session == null) {
    return;
  }

  let summary: MirrorSyncSummary;

  try {
    summary = await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: "Workspace: Pushing to local folders…",
        cancellable: false,
      },
      (progress) =>
        session.engine.push({
          requestPermissions: true,
          onProgress: (message) => progress.report({ message }),
        }),
    );
  } catch (error) {
    void vscode.window.showErrorMessage(
      `Push failed: ${error instanceof Error ? error.message : String(error)}`,
    );
    return;
  }

  const message = `Push: ${formatSummary("pushed", summary)}.`;

  output.appendLine(`[mirror] ${message}`);

  for (const error of summary.errors) {
    output.appendLine(`[mirror] ${error}`);
  }

  if (summary.errors.length > 0 || summary.conflicts > 0) {
    void vscode.window.showWarningMessage(message, "Show Output").then((choice) => {
      if (choice === "Show Output") {
        output.show(true);
      }
    });
  } else {
    void vscode.window.showInformationMessage(message);
  }
}

async function runAddFolder(
  vscode: typeof vscodeType,
  output: vscodeType.OutputChannel,
): Promise<void> {
  const session = activeSessionOrError(vscode);

  if (session == null) {
    return;
  }

  let handle: FileSystemDirectoryHandle;

  try {
    handle = await window.showDirectoryPicker({
      id: "dataverse-ide-mirror-mount",
      mode: "readwrite",
    });
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") {
      return;
    }

    throw error;
  }

  if (!(await ensurePermission(handle, true))) {
    void vscode.window.showErrorMessage(
      "Read/write permission was not granted for the selected folder.",
    );
    return;
  }

  const defaultPath = normalizeVirtualPath(`/${handle.name}`);
  const virtualPathInput = await vscode.window.showInputBox({
    title: "Mount Local Folder",
    prompt:
      "Virtual path inside the workspace. Nested mounts are allowed (for example /repo or /.git).",
    value: defaultPath,
    ignoreFocusOut: true,
    validateInput: (value) => {
      if (value.trim().length === 0) {
        return "Enter a virtual path such as /repo or /.git.";
      }

      return undefined;
    },
  });

  if (virtualPathInput == null) {
    return;
  }

  const virtualPath = normalizeVirtualPath(virtualPathInput);

  let summary: MirrorSyncSummary;

  try {
    summary = await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: `Workspace: Adding ${handle.name}…`,
        cancellable: false,
      },
      (progress) =>
        addMountToActiveMirror({
          virtualPath,
          handle,
          onProgress: (message) => progress.report({ message }),
        }).then((result) => result.summary),
    );
  } catch (error) {
    void vscode.window.showErrorMessage(
      `Could not add folder: ${error instanceof Error ? error.message : String(error)}`,
    );
    return;
  }

  await notifyGitRefresh(vscode, summary.changedPaths);

  const message = `Mounted ${handle.name} at ${describeVirtualPath(virtualPath)}: ${formatSummary("pulled", summary)}.`;

  output.appendLine(`[mirror] ${message}`);

  for (const error of summary.errors) {
    output.appendLine(`[mirror] ${error}`);
  }

  void vscode.window.showInformationMessage(message);
}

async function runRemoveFolder(
  vscode: typeof vscodeType,
  output: vscodeType.OutputChannel,
): Promise<void> {
  const session = activeSessionOrError(vscode);

  if (session == null) {
    return;
  }

  const mounts = session.record.mounts;

  if (mounts.length === 0) {
    void vscode.window.showInformationMessage(
      "This workspace has no linked local folders.",
    );
    return;
  }

  const picked = await vscode.window.showQuickPick(
    mounts.map((mount) => ({
      label: mount.label,
      description: describeMount(mount),
      mount,
    })),
    { title: "Remove Linked Folder" },
  );

  if (picked == null) {
    return;
  }

  const action = await vscode.window.showWarningMessage(
    `Remove the link to "${picked.mount.label}" at ${describeVirtualPath(picked.mount.virtualPath)}?`,
    {
      modal: true,
      detail:
        "Keep Files leaves the files in the workspace (browser-only, no longer synced). Delete Files removes the linked paths from the workspace.",
    },
    "Keep Files",
    "Delete Files",
  );

  if (action == null) {
    return;
  }

  try {
    const summary = await session.engine.removeMount(picked.mount.id, {
      deleteMirrorFiles: action === "Delete Files",
    });
    const message =
      action === "Delete Files"
        ? `Removed ${picked.mount.label}; ${plural(summary.deleted, "file")} deleted from the mirror.`
        : `Removed ${picked.mount.label}; files were kept in the workspace as browser-only.`;

    output.appendLine(`[mirror] ${message}`);
    void vscode.window.showInformationMessage(message);
  } catch (error) {
    void vscode.window.showErrorMessage(
      `Could not remove linked folder: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

async function runReplaceFolder(
  vscode: typeof vscodeType,
  output: vscodeType.OutputChannel,
): Promise<void> {
  const session = activeSessionOrError(vscode);

  if (session == null) {
    return;
  }

  if (session.record.mounts.length === 0) {
    void vscode.window.showInformationMessage(
      "This workspace has no linked local folders to replace.",
    );
    return;
  }

  let handle: FileSystemDirectoryHandle;

  try {
    handle = await window.showDirectoryPicker({
      id: "dataverse-ide-mirror-mount",
      mode: "readwrite",
    });
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") {
      return;
    }

    throw error;
  }

  if (!(await ensurePermission(handle, true))) {
    void vscode.window.showErrorMessage(
      "Read/write permission was not granted for the selected folder.",
    );
    return;
  }

  const picked = await vscode.window.showQuickPick(
    session.record.mounts.map((mount) => ({
      label: mount.label,
      description: describeMount(mount),
      mount,
    })),
    {
      title: `Replace Linked Folder with "${handle.name}"`,
    },
  );

  if (picked == null) {
    return;
  }

  const confirmed = await vscode.window.showWarningMessage(
    `Replace the link at ${describeVirtualPath(picked.mount.virtualPath)} with "${handle.name}"?`,
    {
      modal: true,
      detail: "Mirror files under that path will be replaced by the new folder's contents.",
    },
    "Replace",
  );

  if (confirmed !== "Replace") {
    return;
  }

  try {
    const summary = await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: `Replacing ${picked.mount.label} with ${handle.name}…`,
        cancellable: false,
      },
      () => session.engine.replaceMount(picked.mount.id, handle),
    );

    await notifyGitRefresh(vscode, [...summary.changedPaths, ...summary.deletedPaths]);

    const message = `Replaced ${describeVirtualPath(picked.mount.virtualPath)} with "${handle.name}" (${plural(
      summary.changed,
      "file",
    )} imported, ${plural(summary.deleted, "file")} removed).`;

    output.appendLine(`[mirror] ${message}`);
    void vscode.window.showInformationMessage(message);
  } catch (error) {
    void vscode.window.showErrorMessage(
      `Could not replace linked folder: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

async function runResolveConflicts(
  vscode: typeof vscodeType,
  output: vscodeType.OutputChannel,
): Promise<void> {
  const session = activeSessionOrError(vscode);

  if (session == null) {
    return;
  }

  const status = session.engine.getStatus();
  const conflictPaths = Object.keys(status.conflicts);

  if (conflictPaths.length === 0) {
    void vscode.window.showInformationMessage("There are no workspace conflicts.");
    return;
  }

  for (const mirrorPath of conflictPaths) {
    const reason = status.conflicts[mirrorPath];
    const picked = await vscode.window.showQuickPick(
      [
        {
          label: "$(cloud-upload) Keep mirror version",
          description: "Overwrite the local file with the workspace copy",
          choice: "mirror" as const,
        },
        {
          label: "$(folder) Keep local version",
          description: "Overwrite the workspace file with the local copy",
          choice: "local" as const,
        },
      ],
      {
        title: `Resolve conflict: ${mirrorPath}`,
        placeHolder: reason ?? "Choose which copy to keep",
      },
    );

    if (picked == null) {
      return;
    }

    try {
      await session.engine.resolveConflict(mirrorPath, picked.choice);
      output.appendLine(`[mirror] Resolved ${mirrorPath} (${picked.choice} wins).`);
    } catch (error) {
      void vscode.window.showErrorMessage(
        `Could not resolve ${mirrorPath}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return;
    }
  }

  const remaining = session.engine.getStatus().conflictCount;

  void vscode.window.showInformationMessage(
    remaining === 0
      ? "Workspace conflicts resolved."
      : `${plural(remaining, "conflict")} remaining.`,
  );
}

async function runShowStatus(
  vscode: typeof vscodeType,
  output: vscodeType.OutputChannel,
): Promise<void> {
  const session = activeSessionOrError(vscode);

  if (session == null) {
    return;
  }

  const status = session.engine.getStatus();
  const picks: Array<vscodeType.QuickPickItem & { action?: string }> = [
    {
      label: "$(cloud-download) Pull from Local Folders",
      description: "Copy local folder changes into the workspace",
      action: COMMAND_PULL,
    },
    {
      label: "$(cloud-upload) Push to Local Folders",
      description: "Write workspace changes back to local folders",
      action: COMMAND_PUSH,
    },
    {
      label: "$(folder-opened) Add Local Folder…",
      description: "Attach another local folder at a virtual path",
      action: COMMAND_ADD_FOLDER,
    },
    {
      label: "$(replace-all) Replace Linked Folder…",
      description: "Point an existing mount at a different local folder",
      action: COMMAND_REPLACE_FOLDER,
    },
    {
      label: "$(folder) Remove Linked Folder…",
      description: "Unlink a local folder (keep the files in the workspace or delete them)",
      action: COMMAND_REMOVE_FOLDER,
    },
  ];

  if (status.conflictCount > 0) {
    picks.push({
      label: "$(warning) Show conflicts",
      description: plural(status.conflictCount, "conflict"),
      action: "show-conflicts",
    });
  } else if (status.dirtyCount > 0) {
    picks.push({
      label: "$(list-unordered) Show unsynced files",
      description: plural(status.dirtyCount, "unsynced file"),
      action: "show-dirty",
    });
  }

  picks.push({
    label: "$(edit) Rename Workspace…",
    description: "Change the workspace display name",
    action: "rename-workspace",
  });

  picks.push({
    label: "$(gear) Workspace Settings",
    description: `Background write-back: ${
      session.engine.isBackgroundWriteBackEnabled() ? "on" : "off"
    }`,
    action: "open-settings",
  });

  picks.push({
    label: "$(sign-out) Exit Workspace",
    description: "Return to the workspace picker",
    action: "exit-workspace",
  });

  const picked = await vscode.window.showQuickPick(picks, {
    title: `Workspace: ${session.record.name}`,
  });

  if (picked == null) {
    return;
  }

  if (picked.action === COMMAND_PULL) {
    await runPull(vscode, output);
    return;
  }

  if (picked.action === COMMAND_PUSH) {
    await runPush(vscode, output);
    return;
  }

  if (picked.action === COMMAND_ADD_FOLDER) {
    await runAddFolder(vscode, output);
    return;
  }

  if (picked.action === COMMAND_REPLACE_FOLDER) {
    await runReplaceFolder(vscode, output);
    return;
  }

  if (picked.action === COMMAND_REMOVE_FOLDER) {
    await runRemoveFolder(vscode, output);
    return;
  }

  if (picked.action === "open-settings") {
    await vscode.commands.executeCommand("workbench.action.openSettings", CONFIG_SECTION);
    return;
  }

  if (picked.action === "rename-workspace") {
    await vscode.commands.executeCommand("dataverseIde.workspace.rename");
    return;
  }

  if (picked.action === "exit-workspace") {
    await vscode.commands.executeCommand("dataverseIde.workspace.exit");
    return;
  }

  if (picked.action === "show-conflicts") {
    await runResolveConflicts(vscode, output);
    return;
  }

  if (picked.action === "show-dirty") {
    output.show(true);

    for (const path of status.dirtyPaths) {
      output.appendLine(`[mirror] ${path}`);
    }
  }
}

/*
 * Register mirrored-workspace commands, the background write-back setting and
 * the status bar item. Called after the workbench initializes.
 */
export async function ensureMirroredWorkspaceSupport(
  vscode: typeof vscodeType,
): Promise<vscodeType.Disposable> {
  await contributeCommandManifest({
    id: "mirrored-workspace",
    displayName: "Dataverse IDE Workspace",
    description: "OPFS workspace with local folder mounts and manual pull/push sync.",
    commands: [
      {
        command: COMMAND_PULL,
        title: "Workspace: Pull from Local Folders",
      },
      {
        command: COMMAND_PUSH,
        title: "Workspace: Push to Local Folders",
      },
      {
        command: COMMAND_ADD_FOLDER,
        title: "Workspace: Add Local Folder…",
      },
      {
        command: COMMAND_REMOVE_FOLDER,
        title: "Workspace: Remove Linked Folder…",
      },
      {
        command: COMMAND_REPLACE_FOLDER,
        title: "Workspace: Replace Linked Folder…",
      },
      {
        command: COMMAND_RESOLVE_CONFLICTS,
        title: "Workspace: Resolve Conflicts…",
      },
      {
        command: COMMAND_SHOW_STATUS,
        title: "Workspace: Show Status",
      },
    ],
    configuration: {
      title: "Dataverse IDE Workspace",
      properties: {
        [`${CONFIG_SECTION}.${BACKGROUND_WRITE_BACK_KEY}`]: {
          type: "boolean",
          default: true,
          scope: "window",
          description:
            "Automatically write workspace edits back to their local source folders after a short delay. Pulling local changes into the workspace always remains manual.",
        },
        [`${CONFIG_SECTION}.${EXCLUDE_DIRS_KEY}`]: {
          type: "array",
          items: { type: "string" },
          default: ["node_modules"],
          scope: "window",
          description:
            "Directory names excluded from local-folder sync (they stay in the workspace and are never pulled from or pushed to local folders). Matches directory segments at any depth.",
        },
        [`${CONFIG_SECTION}.${PATH_MAPPINGS_KEY}`]: {
          type: "array",
          default: [{ local: "_git", opfs: ".git" }],
          scope: "window",
          description:
            "Directory-name mappings between linked local folders (`local`) and the browser workspace (`opfs`). Matched per path segment at any depth; applied in one pass. Default maps local `_git` to workspace `.git` so Chromium's local `.git` write blocklist is avoided while isomorphic-git sees a normal `.git`.",
          items: {
            type: "object",
            required: ["local", "opfs"],
            properties: {
              local: {
                type: "string",
                description: "Directory name in linked local folders, e.g. _git.",
              },
              opfs: {
                type: "string",
                description: "Directory name in the workspace (OPFS), e.g. .git.",
              },
            },
          },
        },
      },
    },
  });

  const output = vscode.window.createOutputChannel("Dataverse IDE: Workspace");
  const statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 500);
  statusBar.command = COMMAND_SHOW_STATUS;

  let lastSession: MirrorSession | undefined;
  let statusSubscription: { dispose(): void } | undefined;
  let lastLoggedError: string | undefined;

  function updateStatusBar(): void {
    const session = getActiveMirrorSession();

    if (session !== lastSession) {
      statusSubscription?.dispose();
      statusSubscription = undefined;
      lastLoggedError = undefined;
      lastSession = session;

      if (session != null) {
        session.engine.setBackgroundWriteBack(readMirrorBackgroundWriteBack(vscode));
        void session.engine.setExcludedDirs(readMirrorExcludeDirs(vscode));
        session.engine.setPathMappings(readMirrorPathMappings(vscode));
        statusSubscription = session.engine.onDidChangeStatus(() => {
          updateStatusBar();
        });
      }
    }

    if (session == null) {
      statusBar.hide();
      return;
    }

    const status = session.engine.getStatus();
    const background = session.engine.isBackgroundWriteBackEnabled();

    if (status.syncing) {
      statusBar.text = "$(sync~spin) Workspace: syncing…";
    } else if (status.conflictCount > 0) {
      statusBar.text = `$(warning) ${plural(status.conflictCount, "conflict")}`;
    } else if (status.dirtyCount > 0) {
      statusBar.text = `$(cloud-upload) ${plural(status.dirtyCount, "unsynced file")}`;
    } else if (status.lastError != null) {
      statusBar.text = "$(warning) Workspace: sync issue";
    } else {
      statusBar.text = "$(cloud) Workspace: synced";
    }

    statusBar.tooltip = [
      `Workspace: ${session.record.name}`,
      ...session.record.mounts.map((mount) => describeMount(mount)),
      `Unsynced files: ${status.dirtyCount}`,
      `Conflicts: ${status.conflictCount}`,
      `Excluded dirs: ${session.record.browserOnlyDirs.join(", ") || "(none)"}`,
      `Background write-back: ${background ? "on" : "off"}`,
      status.lastSyncedAt == null
        ? "Last sync: never"
        : `Last sync: ${new Date(status.lastSyncedAt).toLocaleString()}`,
      ...(status.lastError == null ? [] : [`Last error: ${status.lastError}`]),
      "",
      "Click for actions.",
    ].join("\n");

    statusBar.show();

    if (status.lastError != null && status.lastError !== lastLoggedError) {
      lastLoggedError = status.lastError;
      output.appendLine(`[mirror] ${status.lastError}`);
    }
  }

  const pullCommand = vscode.commands.registerCommand(COMMAND_PULL, () => runPull(vscode, output));
  const pushCommand = vscode.commands.registerCommand(COMMAND_PUSH, () => runPush(vscode, output));
  const addFolderCommand = vscode.commands.registerCommand(COMMAND_ADD_FOLDER, () =>
    runAddFolder(vscode, output),
  );
  const removeFolderCommand = vscode.commands.registerCommand(COMMAND_REMOVE_FOLDER, () =>
    runRemoveFolder(vscode, output),
  );
  const replaceFolderCommand = vscode.commands.registerCommand(COMMAND_REPLACE_FOLDER, () =>
    runReplaceFolder(vscode, output),
  );
  const resolveConflictsCommand = vscode.commands.registerCommand(COMMAND_RESOLVE_CONFLICTS, () =>
    runResolveConflicts(vscode, output),
  );
  const showStatusCommand = vscode.commands.registerCommand(COMMAND_SHOW_STATUS, () =>
    runShowStatus(vscode, output),
  );

  const configurationListener = vscode.workspace.onDidChangeConfiguration((event) => {
    if (event.affectsConfiguration(CONFIG_SECTION)) {
      const session = getActiveMirrorSession();

      if (session != null) {
        session.engine.setBackgroundWriteBack(readMirrorBackgroundWriteBack(vscode));
        void session.engine.setExcludedDirs(readMirrorExcludeDirs(vscode));
        session.engine.setPathMappings(readMirrorPathMappings(vscode));
      }

      updateStatusBar();
    }
  });

  updateStatusBar();

  return {
    dispose() {
      statusSubscription?.dispose();
      configurationListener.dispose();
      pullCommand.dispose();
      pushCommand.dispose();
      addFolderCommand.dispose();
      removeFolderCommand.dispose();
      replaceFolderCommand.dispose();
      resolveConflictsCommand.dispose();
      showStatusCommand.dispose();
      statusBar.dispose();
      output.dispose();
    },
  };
}
