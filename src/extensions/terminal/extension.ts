import type * as vscodeType from "vscode";

import { contributeExtensionManifest } from "../api.js";

import type { ExtensionContext, IdeExtension } from "../api.js";
import type { DirectNodeEngine } from "../node-runtime/engine.js";
import { NODE_PERMISSION_LEVELS, type NodePermissionLevel } from "../node-runtime/permissions.js";

import { createShellCommands } from "./commands.js";
import { createWorkspaceShellHistory, type ShellHistory } from "./history.js";
import { createShellOutput } from "./output.js";
import { DataverseShellPty } from "./pty.js";
import type { ShellFs } from "./shellFs.js";
import { getTerminalCommandContributions } from "./registry.js";
import { TerminalWorkerClient } from "./workerClient.js";
import { getActiveMirrorSession } from "../../workspace/mirrorRuntime.js";

const COMMAND_NEW = "dataverseIde.terminal.new";
const COMMAND_RUN = "dataverseIde.terminal.run";

const CONFIG_SECTION = "dataverseIde.terminal";
const PERMISSIONS_KEY = "permissions";
const AUTO_START_KEY = "autoStart";
const DEFAULT_TERMINAL_PERMISSION_LEVEL: NodePermissionLevel = "workspace";

const PERMISSION_DESCRIPTIONS: Record<NodePermissionLevel, string> = {
  "read-only": "Read workspace files; shell writes are rejected.",
  workspace: "Read and write workspace files.",
  trusted: "Read and write workspace files; reserved for future network access.",
};

type TerminalResources = {
  fs: ShellFs;
  client: TerminalWorkerClient;
  watcher?: vscodeType.Disposable;
  history?: ShellHistory;
  pty: DataverseShellPty;
};

function isPermissionLevel(value: unknown): value is NodePermissionLevel {
  return typeof value === "string" && (NODE_PERMISSION_LEVELS as readonly string[]).includes(value);
}

function getPermissionLevel(
  vscode: typeof vscodeType,
  rootUri: vscodeType.Uri,
): NodePermissionLevel {
  const value = vscode.workspace
    .getConfiguration(CONFIG_SECTION, rootUri)
    .get<string>(PERMISSIONS_KEY, DEFAULT_TERMINAL_PERMISSION_LEVEL);

  return isPermissionLevel(value) ? value : DEFAULT_TERMINAL_PERMISSION_LEVEL;
}

function isHistoryEnabled(vscode: typeof vscodeType, rootUri: vscodeType.Uri): boolean {
  return vscode.workspace.getConfiguration(CONFIG_SECTION, rootUri).get<boolean>("history", true);
}

function isAutoStartEnabled(vscode: typeof vscodeType, rootUri: vscodeType.Uri): boolean {
  return vscode.workspace
    .getConfiguration(CONFIG_SECTION, rootUri)
    .get<boolean>(AUTO_START_KEY, true);
}

export default {
  id: "terminal",

  async activate(context: ExtensionContext): Promise<vscodeType.Disposable | void> {
    const { vscode, outputChannel } = context;

    await contributeExtensionManifest({
      id: "terminal",
      displayName: "Dataverse IDE Terminal",
      description: "Browser shell backed by just-bash and the workspace filesystem.",
      commands: [
        {
          command: COMMAND_NEW,
          title: "Terminal: New Dataverse Shell",
        },
        {
          command: COMMAND_RUN,
          title: "Terminal: Run Command…",
        },
      ],
      configuration: {
        title: "Terminal",
        properties: {
          [`${CONFIG_SECTION}.${PERMISSIONS_KEY}`]: {
            type: "string",
            enum: [...NODE_PERMISSION_LEVELS],
            enumDescriptions: NODE_PERMISSION_LEVELS.map((level) => PERMISSION_DESCRIPTIONS[level]),
            default: DEFAULT_TERMINAL_PERMISSION_LEVEL,
            scope: "window",
            description:
              "Filesystem access for the Dataverse shell. Applies to shell commands and to `node` runs started from the terminal.",
          },
          [`${CONFIG_SECTION}.history`]: {
            type: "boolean",
            default: true,
            scope: "window",
            description:
              "Persist shell command history in browser storage so it survives reloads and new terminals.",
          },
          [`${CONFIG_SECTION}.${AUTO_START_KEY}`]: {
            type: "boolean",
            default: true,
            scope: "window",
            description:
              "Open a Dataverse shell when the workbench starts, unless a terminal is already open.",
          },
        },
      },
      readme: true,
    });

    const resources = new Map<vscodeType.Terminal, TerminalResources>();
    const allResources = new Set<TerminalResources>();
    let enginePromise: Promise<DirectNodeEngine> | undefined;

    function getEngine(): Promise<DirectNodeEngine> {
      enginePromise ??= import("../node-runtime/engine.js").then(({ createDirectNodeEngine }) =>
        createDirectNodeEngine(vscode, context.workspaceRootUri, outputChannel),
      );

      return enginePromise;
    }

    async function createTerminal(): Promise<vscodeType.Terminal> {
      const level = getPermissionLevel(vscode, context.workspaceRootUri);
      const session = getActiveMirrorSession();

      if (session == null) {
        throw new Error("No active workspace is available.");
      }

      const commandNames = [
        ...new Set([
          "open",
          "code",
          "node",
          "wasm",
          "npm",
          "npx",
          ...getTerminalCommandContributions().map((command) => command.name),
        ]),
      ];
      const client = new TerminalWorkerClient({
        mirrorRoot: session.mirrorHandle,
        writable: level !== "read-only",
        commandNames,
      });
      const fs = client.fs;
      let watcher: vscodeType.Disposable | undefined;

      try {
        const output = createShellOutput();
        const history = isHistoryEnabled(vscode, context.workspaceRootUri)
          ? createWorkspaceShellHistory(context.workspaceRootUri.toString())
          : undefined;
        const commands = await createShellCommands({
          vscode,
          rootUri: context.workspaceRootUri,
          fs,
          level,
          output,
          engine: getEngine,
        });
        const commandMap = new Map(commands.map((command) => [command.name, command]));

        client.setHostCommandHandler(async (name, args, ctx) => {
          const command = commandMap.get(name) as
            | {
                execute?: (
                  args: string[],
                  context: unknown,
                ) => Promise<{
                  stdout: string;
                  stderr: string;
                  exitCode: number;
                }>;
                load?: () => Promise<{
                  execute: (
                    args: string[],
                    context: unknown,
                  ) => Promise<{
                    stdout: string;
                    stderr: string;
                    exitCode: number;
                  }>;
                }>;
              }
            | undefined;

          if (command == null) {
            return { stdout: "", stderr: `command not found: ${name}\n`, exitCode: 127 };
          }

          const executable =
            typeof command.execute === "function" ? command : await command.load?.();

          if (executable == null || typeof executable.execute !== "function") {
            return { stdout: "", stderr: `command not found: ${name}\n`, exitCode: 127 };
          }

          return executable.execute(args, ctx);
        });

        const workspaceWatcher = vscode.workspace.createFileSystemWatcher("**/*");
        const pendingAdded: string[] = [];
        const pendingDeleted: string[] = [];
        let changeTimer: ReturnType<typeof setTimeout> | undefined;
        const flushPathChanges = (): void => {
          changeTimer = undefined;

          if (pendingAdded.length === 0 && pendingDeleted.length === 0) {
            return;
          }

          const added = pendingAdded.splice(0);
          const deleted = pendingDeleted.splice(0);

          client.applyPathChanges({ added, deleted });
        };
        const queuePathChange = (uri: vscodeType.Uri, bucket: string[]): void => {
          const relative = vscode.workspace.asRelativePath(uri, false).replaceAll("\\", "/");

          if (relative.length === 0 || relative.startsWith("..")) {
            return;
          }

          bucket.push(relative);

          if (changeTimer == null) {
            changeTimer = setTimeout(flushPathChanges, 100);
          }
        };

        workspaceWatcher.onDidCreate((uri) => queuePathChange(uri, pendingAdded));
        workspaceWatcher.onDidDelete((uri) => queuePathChange(uri, pendingDeleted));
        watcher = workspaceWatcher;

        const pty = new DataverseShellPty({
          vscode,
          fs,
          output,
          history,
          commands: [],
          createSession: async () => {
            await client.ready;
            return client.createSession();
          },
        });
        const terminal = vscode.window.createTerminal({
          name: "Dataverse Shell",
          pty,
        });
        const entry: TerminalResources = { fs, client, watcher, history, pty };

        resources.set(terminal, entry);
        allResources.add(entry);

        return terminal;
      } catch (error) {
        watcher?.dispose();
        client.dispose();
        throw error;
      }
    }

    const closeListener = vscode.window.onDidCloseTerminal((terminal) => {
      const entry = resources.get(terminal);

      if (entry == null) {
        return;
      }

      resources.delete(terminal);
      allResources.delete(entry);
      entry.watcher?.dispose();
      entry.client.dispose();
      void entry.history?.flush();
    });

    const newCommand = vscode.commands.registerCommand(COMMAND_NEW, async () => {
      try {
        const terminal = await createTerminal();

        terminal.show();
      } catch (error) {
        void vscode.window.showErrorMessage(
          `Could not start the Dataverse shell: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    });

    const runCommand = vscode.commands.registerCommand(COMMAND_RUN, async (arg?: unknown) => {
      /*
       * Other extensions (for example the npm script play button) can pass
       * a command directly; from the palette the argument is absent and we
       * prompt for one.
       */
      const command =
        typeof arg === "string" && arg.trim().length > 0
          ? arg
          : await vscode.window.showInputBox({
              title: "Terminal: Run Command",
              prompt: "Command to run in a new Dataverse shell.",
              placeHolder: "ls src",
            });

      if (command == null || command.trim().length === 0) {
        return;
      }

      try {
        const terminal = await createTerminal();

        terminal.show();
        terminal.sendText(command, true);
      } catch (error) {
        void vscode.window.showErrorMessage(
          `Could not start the Dataverse shell: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    });

    let startupTimer: number | undefined;

    if (isAutoStartEnabled(vscode, context.workspaceRootUri)) {
      /*
       * Let the workbench finish its first layout before opening the panel.
       * If the terminal service restored a terminal already, do not add a
       * second one.
       */
      startupTimer = window.setTimeout(() => {
        if (vscode.window.terminals.length > 0) {
          return;
        }

        void createTerminal()
          .then((terminal) => {
            terminal.show(true);
          })
          .catch((error: unknown) => {
            outputChannel.appendLine(
              `[terminal] Could not auto-start the shell: ${
                error instanceof Error ? error.message : String(error)
              }`,
            );
          });
      }, 250);
    }

    outputChannel.appendLine(
      "[terminal] extension activated (just-bash over the workspace filesystem).",
    );

    return {
      dispose() {
        if (startupTimer != null) {
          window.clearTimeout(startupTimer);
        }

        newCommand.dispose();
        runCommand.dispose();
        closeListener.dispose();

        for (const entry of allResources) {
          entry.watcher?.dispose();
          entry.client.dispose();
          void entry.history?.flush();
        }

        allResources.clear();
        resources.clear();
        void enginePromise?.then((engine) => engine.dispose());
      },
    };
  },
} satisfies IdeExtension;
