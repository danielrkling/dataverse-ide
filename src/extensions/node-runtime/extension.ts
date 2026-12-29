import type * as vscodeType from "vscode";

import { contributeExtensionManifest } from "../api.js";

import type { ExtensionContext, IdeExtension } from "../api.js";

import { createDirectNodeEngine } from "./engine.js";
import type { RuntimeIssue } from "./errorInfo.js";
import { DEFAULT_NODE_FS_CACHE, getNodeFsCacheMode, NODE_FS_CACHE_MODES } from "./fsCache.js";
import { DEFAULT_NODE_FS_MODE, getNodeFsMode, NODE_FS_MODES } from "./fsMode.js";
import {
  DEFAULT_NODE_PERMISSION_LEVEL,
  getDefaultNodePermissionLevel,
  NODE_PERMISSION_LEVELS,
  type NodePermissionLevel,
} from "./permissions.js";
import { dataverseDB, TERMINAL_HISTORY_STORE } from "../../util/dataverseDb.js";

const COMMAND_RUN_FILE = "dataverseIde.nodeRuntime.runFile";
const COMMAND_RUN_FILE_WITH_PERMISSIONS = "dataverseIde.nodeRuntime.runFileWithPermissions";
const COMMAND_RUN_ENTRY = "dataverseIde.nodeRuntime.runEntry";
const COMMAND_RUN_ENTRY_WITH_PERMISSIONS = "dataverseIde.nodeRuntime.runEntryWithPermissions";
const COMMAND_RUN_WITH_OPTIONS = "dataverseIde.nodeRuntime.runWithOptions";
const COMMAND_RUN_LAST = "dataverseIde.nodeRuntime.runLast";
const COMMAND_SHOW_STATUS = "dataverseIde.nodeRuntime.showStatus";

const RUNNABLE_FILE = /\.(ts|tsx|js|jsx|mjs|cjs)$/i;

const CODE_LENS_MODES = ["auto", "always", "off"] as const;
type CodeLensMode = (typeof CODE_LENS_MODES)[number];
const DEFAULT_CODE_LENS_MODE: CodeLensMode = "auto";

const ENTRY_DIRS = new Set(["bin", "cli", "jobs", "migrations", "scripts", "tasks", "tools"]);

/*
 * Signals that a file is a Node script rather than a front-end module. The
 * heuristic is intentionally conservative: a false negative only hides the
 * lens (the command palette still runs the file).
 */
const NODE_ENTRY_SIGNAL =
  /#!.*\bnode\b|\bprocess\.(?:argv|exit|cwd|env)\b|\brequire\.main\b|\bimport\.meta\.(?:url|dirname)\b|\bfrom\s+["']node:|\brequire\(\s*["']node:|\bfrom\s+["'](?:fs|path|child_process|os|http|https|stream|zlib|crypto|net|dns|tls)["']|\breadFileSync\b|\bwriteFileSync\b|\bcreateServer\b|\bexecSync\b|\bspawnSync\b/;

function looksLikeNodeEntry(relativePath: string, text: string): boolean {
  if (/\.(tsx|jsx)$/i.test(relativePath)) {
    return false;
  }

  const segments = relativePath.split("/").filter(Boolean);
  const directorySegments = segments.slice(0, -1);
  const inEntryDirectory = directorySegments.some((segment) =>
    ENTRY_DIRS.has(segment.toLowerCase()),
  );

  if (inEntryDirectory) {
    return true;
  }

  if (segments.length === 1) {
    return NODE_ENTRY_SIGNAL.test(text);
  }

  return false;
}

type PermissionQuickPick = vscodeType.QuickPickItem & { level: NodePermissionLevel };

type RunProfile = {
  args: string[];
  env: Record<string, string>;
  cwd?: string;
};

const EMPTY_PROFILE: RunProfile = { args: [], env: {} };

const PERMISSION_DESCRIPTIONS: Record<NodePermissionLevel, string> = {
  "read-only": "Read workspace files; block writes and network access.",
  workspace: "Read and write workspace files; block network access.",
  trusted: "Read and write workspace files and allow same-origin network access.",
};

const PROFILE_STORAGE_PREFIX = "node-profile:";

type StoredProfile = {
  profile?: Partial<RunProfile>;
};

function profileKey(workspaceKey: string, entry: string): string {
  return `${PROFILE_STORAGE_PREFIX}${workspaceKey}:${entry}`;
}

async function loadProfile(workspaceKey: string, entry: string): Promise<RunProfile> {
  try {
    const db = await dataverseDB();
    const value = (await db.get(TERMINAL_HISTORY_STORE, profileKey(workspaceKey, entry))) as
      StoredProfile | undefined;
    const parsed = value?.profile;

    if (parsed == null) {
      return EMPTY_PROFILE;
    }

    return {
      args: Array.isArray(parsed.args) ? parsed.args.filter((arg) => typeof arg === "string") : [],
      env:
        parsed.env != null && typeof parsed.env === "object"
          ? Object.fromEntries(
              Object.entries(parsed.env).filter(
                (pair): pair is [string, string] => typeof pair[1] === "string",
              ),
            )
          : {},
      cwd: typeof parsed.cwd === "string" && parsed.cwd.length > 0 ? parsed.cwd : undefined,
    };
  } catch {
    return EMPTY_PROFILE;
  }
}

async function saveProfile(
  workspaceKey: string,
  entry: string,
  profile: RunProfile,
): Promise<void> {
  try {
    const db = await dataverseDB();

    await db.put(
      TERMINAL_HISTORY_STORE,
      { profile, updatedAt: Date.now() },
      profileKey(workspaceKey, entry),
    );
  } catch {
    /* Storage may be unavailable; running still works. */
  }
}

function splitArguments(value: string): string[] {
  const result: string[] = [];
  let current = "";
  let quote: "'" | '"' | undefined;

  for (let index = 0; index < value.length; index += 1) {
    const char = value[index];

    if (quote != null) {
      if (char === quote) {
        quote = undefined;
      } else if (char === "\\" && quote === '"' && index + 1 < value.length) {
        index += 1;
        current += value[index];
      } else {
        current += char;
      }

      continue;
    }

    if (char === "'" || char === '"') {
      quote = char;
      continue;
    }

    if (char === "\\" && index + 1 < value.length) {
      index += 1;
      current += value[index];
      continue;
    }

    if (/\s/.test(char)) {
      if (current.length > 0) {
        result.push(current);
        current = "";
      }

      continue;
    }

    current += char;
  }

  if (current.length > 0) {
    result.push(current);
  }

  return result;
}

function parseEnv(value: string): Record<string, string> {
  const env: Record<string, string> = {};

  for (const part of value.split(/[,;\n]/)) {
    const trimmed = part.trim();

    if (trimmed.length === 0) {
      continue;
    }

    const equals = trimmed.indexOf("=");

    if (equals <= 0) {
      continue;
    }

    env[trimmed.slice(0, equals).trim()] = trimmed.slice(equals + 1).trim();
  }

  return env;
}

function formatEnv(env: Record<string, string>): string {
  return Object.entries(env)
    .map(([key, value]) => `${key}=${value}`)
    .join(", ");
}

function dirname(path: string): string {
  const normalized = path.replaceAll("\\", "/").replace(/\/+$/, "");
  const index = normalized.lastIndexOf("/");

  return index <= 0 ? "" : normalized.slice(0, index);
}

export default {
  id: "node-runtime",

  async activate(context: ExtensionContext): Promise<vscodeType.Disposable | void> {
    const { vscode, outputChannel } = context;

    await contributeExtensionManifest({
      id: "node-runtime",
      displayName: "Dataverse IDE Node Runtime",
      description: "Run JavaScript/TypeScript files against the workspace filesystem directly.",
      commands: [
        {
          command: COMMAND_RUN_FILE,
          title: "Node: Run File",
          icon: "$(play)",
        },
        {
          command: COMMAND_RUN_ENTRY,
          title: "Node: Run Active File",
          icon: "$(play)",
        },
        {
          command: COMMAND_RUN_WITH_OPTIONS,
          title: "Node: Run with Options…",
        },
        {
          command: COMMAND_RUN_LAST,
          title: "Node: Run Last File Again",
        },
        {
          command: COMMAND_RUN_FILE_WITH_PERMISSIONS,
          title: "Node: Run File with Permissions…",
        },
        {
          command: COMMAND_RUN_ENTRY_WITH_PERMISSIONS,
          title: "Node: Run Active File with Permissions…",
        },
        {
          command: COMMAND_SHOW_STATUS,
          title: "Node: Show Runtime Status",
        },
      ],
      configuration: {
        title: "Node Runtime",
        properties: {
          "dataverseIde.nodeRuntime.permissions": {
            type: "string",
            enum: [...NODE_PERMISSION_LEVELS],
            enumDescriptions: NODE_PERMISSION_LEVELS.map((level) => PERMISSION_DESCRIPTIONS[level]),
            default: DEFAULT_NODE_PERMISSION_LEVEL,
            scope: "window",
            description:
              "Default permission level for Node: Run File and Node: Run Active File. The per-run commands let you override it.",
          },
          "dataverseIde.nodeRuntime.fsCache": {
            type: "string",
            enum: [...NODE_FS_CACHE_MODES],
            enumDescriptions: [
              "Hydrate each path on its first synchronous fs access (default).",
              "Preload workspace files before the run; node_modules, .git, _git, dist and .ide-build are skipped.",
            ],
            default: DEFAULT_NODE_FS_CACHE,
            scope: "window",
            description:
              "Synchronous fs cache strategy. Eager loading avoids retry restarts for scripts that read many files, at the cost of startup time and memory.",
          },
          "dataverseIde.nodeRuntime.fsMode": {
            type: "string",
            enum: [...NODE_FS_MODES],
            enumDescriptions: [
              "Use the SharedArrayBuffer filesystem broker when the page is cross-origin isolated; otherwise use hydrate/retry.",
              "Prefer the SharedArrayBuffer filesystem broker for true synchronous fs access (falls back if unavailable).",
              "Always use the hydrate/retry cache backend from fsCache.",
            ],
            default: DEFAULT_NODE_FS_MODE,
            scope: "window",
            description:
              "Filesystem backend for synchronous Node fs calls. Broker mode requires cross-origin isolation (SharedArrayBuffer) and SyncAccessHandle.",
          },
          "dataverseIde.nodeRuntime.codeLens": {
            type: "string",
            enum: [...CODE_LENS_MODES],
            enumDescriptions: [
              "Show Run only on likely Node entrypoints (root files with Node APIs, scripts/, tools/, bin/, cli/, tasks/).",
              "Show Run on every .ts/.tsx/.js/.jsx/.mjs/.cjs file.",
              "Hide the file CodeLens; package.json script lenses stay.",
            ],
            default: DEFAULT_CODE_LENS_MODE,
            scope: "window",
            description:
              "Controls the Run CodeLens on source files. Use auto for mixed front-end/Node workspaces.",
          },
        },
      },
      menus: [
        {
          menu: "editor/context",
          command: COMMAND_RUN_FILE,
          group: "navigation@1",
          when: "resourceExtname =~ /\\.(ts|tsx|js|jsx|mjs|cjs)$/",
        },
        {
          menu: "editor/context",
          command: COMMAND_RUN_WITH_OPTIONS,
          group: "navigation@2",
          when: "resourceExtname =~ /\\.(ts|tsx|js|jsx|mjs|cjs)$/",
        },
      ],
      readme: true,
    });

    const engine = createDirectNodeEngine(vscode, context.workspaceRootUri, outputChannel);
    const workspaceKey = context.workspaceRootUri.toString();

    let lastEntry: string | undefined;
    let running = 0;

    const statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
    const codeLensChanged = new vscode.EventEmitter<void>();

    statusBar.command = COMMAND_SHOW_STATUS;
    statusBar.name = "Dataverse Node";
    statusBar.show();

    function defaultPermissionLevel(): NodePermissionLevel {
      return getDefaultNodePermissionLevel(vscode, context.workspaceRootUri);
    }

    function currentCodeLensMode(): CodeLensMode {
      const value = vscode.workspace
        .getConfiguration("dataverseIde.nodeRuntime", context.workspaceRootUri)
        .get<string>("codeLens", DEFAULT_CODE_LENS_MODE);

      return (CODE_LENS_MODES as readonly string[]).includes(value)
        ? (value as CodeLensMode)
        : DEFAULT_CODE_LENS_MODE;
    }

    function updateStatusBar(): void {
      const level = defaultPermissionLevel();

      statusBar.text = running > 0 ? "$(sync~spin) Node: running" : `$(play) Node: ${level}`;
      statusBar.tooltip =
        running > 0
          ? "A Node script is running. Click for runtime actions."
          : `Browser Node runtime (${level}). Click for runtime actions.`;
    }

    async function pickPermissionLevel(
      defaultLevel: NodePermissionLevel,
    ): Promise<NodePermissionLevel | undefined> {
      const items: PermissionQuickPick[] = NODE_PERMISSION_LEVELS.map((level) => ({
        label:
          level === "read-only" ? "Read only" : level === "workspace" ? "Workspace" : "Trusted",
        description:
          level === defaultLevel
            ? `${PERMISSION_DESCRIPTIONS[level]} Current default.`
            : PERMISSION_DESCRIPTIONS[level],
        level,
      }));

      const picked = await vscode.window.showQuickPick(items, {
        title: "Node: Run with Permissions",
        placeHolder: `Select a permission level (default: ${defaultLevel}).`,
        ignoreFocusOut: true,
      });

      return picked?.level;
    }

    async function resolveEntry(): Promise<string | undefined> {
      const activeEditor = vscode.window.activeTextEditor;

      if (activeEditor != null && activeEditor.document.uri.scheme === "file") {
        const relative = vscode.workspace
          .asRelativePath(activeEditor.document.uri, false)
          .replaceAll("\\", "/");

        if (RUNNABLE_FILE.test(relative) && !relative.startsWith("..")) {
          return relative;
        }
      }

      const quick = await vscode.window.showQuickPick(
        (
          await vscode.workspace.findFiles(
            "{*,src/*,scripts/*}",
            "{node_modules,.git,_git,.ide-build,dist}/**",
            500,
          )
        )
          .filter((uri) => RUNNABLE_FILE.test(uri.path))
          .map((uri) => ({
            label: vscode.workspace.asRelativePath(uri, false),
            path: vscode.workspace.asRelativePath(uri, false).replaceAll("\\", "/"),
          })),
        {
          title: "Node: Run File",
          placeHolder: "Select an entry file to run.",
          ignoreFocusOut: true,
        },
      );

      return quick?.path;
    }

    async function promptForProfile(
      workspaceKey: string,
      entry: string,
    ): Promise<RunProfile | undefined> {
      const existing = await loadProfile(workspaceKey, entry);
      const args = await vscode.window.showInputBox({
        title: `Node: Arguments for ${entry}`,
        prompt: "Arguments passed to process.argv.slice(2). Quote values containing spaces.",
        value: existing.args.join(" "),
        ignoreFocusOut: true,
      });

      if (args == null) {
        return undefined;
      }

      const cwd = await vscode.window.showInputBox({
        title: `Node: Working directory for ${entry}`,
        prompt: "Workspace-relative directory. Leave empty for the workspace root.",
        value: existing.cwd ?? dirname(entry),
        ignoreFocusOut: true,
      });

      if (cwd == null) {
        return undefined;
      }

      const env = await vscode.window.showInputBox({
        title: `Node: Environment for ${entry}`,
        prompt: "Comma-separated KEY=VALUE pairs.",
        value: formatEnv(existing.env),
        ignoreFocusOut: true,
      });

      if (env == null) {
        return undefined;
      }

      const profile: RunProfile = {
        args: splitArguments(args),
        env: parseEnv(env),
        cwd: cwd.trim().length > 0 ? cwd.trim().replaceAll("\\", "/") : undefined,
      };

      await saveProfile(workspaceKey, entry, profile);

      return profile;
    }

    async function handleRuntimeIssue(
      issue: RuntimeIssue,
      entry: string,
      level: NodePermissionLevel,
      profile: RunProfile,
      allowRerun: boolean,
    ): Promise<void> {
      if (issue.kind === "missing-module" && issue.packageName != null) {
        const action = await vscode.window.showWarningMessage(
          `[node] ${issue.summary} Install it and try again?`,
          "Install and rerun",
          "Install only",
          "Show output",
        );

        if (action === "Show output") {
          outputChannel.show(true);
          return;
        }

        if (action === "Install and rerun" || action === "Install only") {
          try {
            await vscode.window.withProgress(
              {
                location: vscode.ProgressLocation.Notification,
                title: `npm: installing ${issue.packageName}…`,
                cancellable: false,
              },
              async () => {
                const { directInstall } = await import("../npm/directInstaller.js");

                await directInstall(
                  vscode,
                  context.workspaceRootUri,
                  {
                    specs: [issue.packageName as string],
                    save: true,
                    onProgress: (message) => outputChannel.appendLine(`[npm] ${message}`),
                  },
                  "dependencies",
                );
              },
            );
          } catch (error) {
            void vscode.window.showErrorMessage(
              `npm install failed: ${error instanceof Error ? error.message : String(error)}`,
            );
            return;
          }

          if (action === "Install and rerun" && allowRerun) {
            await execute(entry, level, profile, false);
          }
        }

        return;
      }

      if (issue.kind === "permission" || issue.kind === "network") {
        if (level !== "trusted" && allowRerun) {
          const action = await vscode.window.showWarningMessage(
            `[node] ${issue.summary}`,
            "Run with Trusted",
            "Show output",
          );

          if (action === "Run with Trusted") {
            await execute(entry, "trusted", profile, false);
          } else if (action === "Show output") {
            outputChannel.show(true);
          }
        }

        return;
      }

      if (issue.kind === "native" || issue.kind === "unsupported") {
        const action = await vscode.window.showWarningMessage(
          `[node] ${issue.summary}`,
          "Show output",
        );

        if (action === "Show output") {
          outputChannel.show(true);
        }

        return;
      }

      const action = await vscode.window.showErrorMessage(`[node] ${issue.summary}`, "Show output");

      if (action === "Show output") {
        outputChannel.show(true);
      }
    }

    async function execute(
      entry: string,
      level: NodePermissionLevel,
      profile: RunProfile = EMPTY_PROFILE,
      allowIssueActions = true,
    ): Promise<void> {
      outputChannel.show(true);
      lastEntry = entry;

      const controller = new AbortController();
      const issues: RuntimeIssue[] = [];

      running += 1;
      updateStatusBar();

      try {
        await vscode.window.withProgress(
          {
            location: vscode.ProgressLocation.Notification,
            title: `[node] Running ${entry} (${level})…`,
            cancellable: true,
          },
          async (_progress, token) => {
            token.onCancellationRequested(() => controller.abort());

            const exitCode = await engine.runProgram(entry, {
              cwd: profile.cwd,
              argv: profile.args,
              env: profile.env,
              level,
              signal: controller.signal,
              fsCache: getNodeFsCacheMode(vscode, context.workspaceRootUri),
              fsMode: getNodeFsMode(vscode, context.workspaceRootUri),
              onIssue: (issue) => issues.push(issue),
            });

            if (exitCode !== 0 && controller.signal.aborted) {
              outputChannel.appendLine(`[node] Cancelled ${entry}.`);
            } else if (exitCode !== 0 && issues.length === 0) {
              await vscode.window.showErrorMessage(`[node] ${entry} exited with code ${exitCode}.`);
            }
          },
        );
      } finally {
        running = Math.max(0, running - 1);
        updateStatusBar();
      }

      const issue = issues[0];

      if (issue != null && allowIssueActions) {
        await handleRuntimeIssue(issue, entry, level, profile, true);
      }
    }

    async function runFile(
      argument: unknown,
      choosePermissions: boolean,
      withOptions = false,
    ): Promise<void> {
      const entry =
        typeof argument === "string" ? argument.replaceAll("\\", "/") : await resolveEntry();

      if (entry == null) {
        await vscode.window.showWarningMessage("No file selected to run.");

        return;
      }

      const level = choosePermissions
        ? await pickPermissionLevel(defaultPermissionLevel())
        : defaultPermissionLevel();

      if (level == null) {
        return;
      }

      const profile = withOptions
        ? await promptForProfile(workspaceKey, entry)
        : await loadProfile(workspaceKey, entry);

      if (profile == null) {
        return;
      }

      await execute(entry, level, profile);
    }

    const runFileCommand = vscode.commands.registerCommand(COMMAND_RUN_FILE, (argument?: unknown) =>
      runFile(argument, false),
    );

    const runFileWithPermissionsCommand = vscode.commands.registerCommand(
      COMMAND_RUN_FILE_WITH_PERMISSIONS,
      (argument?: unknown) => runFile(argument, true),
    );

    const runEntryCommand = vscode.commands.registerCommand(COMMAND_RUN_ENTRY, async () => {
      await vscode.commands.executeCommand(COMMAND_RUN_FILE);
    });

    const runEntryWithPermissionsCommand = vscode.commands.registerCommand(
      COMMAND_RUN_ENTRY_WITH_PERMISSIONS,
      async () => {
        await vscode.commands.executeCommand(COMMAND_RUN_FILE_WITH_PERMISSIONS);
      },
    );

    const runWithOptionsCommand = vscode.commands.registerCommand(
      COMMAND_RUN_WITH_OPTIONS,
      (argument?: unknown) => runFile(argument, false, true),
    );

    const runLastCommand = vscode.commands.registerCommand(COMMAND_RUN_LAST, async () => {
      if (lastEntry == null) {
        await vscode.window.showInformationMessage("Node: no previous run in this session.");
        return;
      }

      await execute(
        lastEntry,
        defaultPermissionLevel(),
        await loadProfile(workspaceKey, lastEntry),
      );
    });

    const showStatusCommand = vscode.commands.registerCommand(COMMAND_SHOW_STATUS, async () => {
      const picked = await vscode.window.showQuickPick(
        [
          { label: "$(play) Run Active File", command: COMMAND_RUN_ENTRY },
          { label: "$(gear) Run with Options…", command: COMMAND_RUN_WITH_OPTIONS },
          { label: "$(history) Run Last File Again", command: COMMAND_RUN_LAST },
          { label: "$(output) Show Output", command: undefined },
          { label: "$(shield) Change Default Permissions…", command: undefined },
        ],
        {
          title: `Node runtime (${defaultPermissionLevel()})`,
          placeHolder: "Select an action.",
          ignoreFocusOut: true,
        },
      );

      if (picked == null) {
        return;
      }

      if (picked.label.includes("Show Output")) {
        outputChannel.show(true);
        return;
      }

      if (picked.label.includes("Change Default Permissions")) {
        const level = await pickPermissionLevel(defaultPermissionLevel());

        if (level != null) {
          try {
            await vscode.workspace
              .getConfiguration("dataverseIde.nodeRuntime", context.workspaceRootUri)
              .update("permissions", level, vscode.ConfigurationTarget.Workspace);
          } catch (error) {
            void vscode.window.showErrorMessage(
              `Could not update the permission setting: ${
                error instanceof Error ? error.message : String(error)
              }`,
            );
          }

          updateStatusBar();
        }

        return;
      }

      if (picked.command != null) {
        await vscode.commands.executeCommand(picked.command);
      }
    });

    const runnableCodeLens = vscode.languages.registerCodeLensProvider(
      { scheme: "file", pattern: "**/*.{ts,tsx,js,jsx,mjs,cjs}" },
      {
        onDidChangeCodeLenses: codeLensChanged.event,
        provideCodeLenses(document) {
          const mode = currentCodeLensMode();

          if (mode === "off") {
            return [];
          }

          const relative = vscode.workspace
            .asRelativePath(document.uri, false)
            .replaceAll("\\", "/");

          if (
            relative.startsWith("..") ||
            relative.includes("node_modules/") ||
            relative.includes(".ide-build/") ||
            relative.includes("dist/") ||
            !RUNNABLE_FILE.test(relative)
          ) {
            return [];
          }

          if (mode === "auto" && !looksLikeNodeEntry(relative, document.getText())) {
            return [];
          }

          const range = new vscode.Range(0, 0, 0, 0);
          const lenses = [
            new vscode.CodeLens(range, {
              title: "$(play) Run",
              command: COMMAND_RUN_FILE,
              arguments: [relative],
              tooltip: "Run this file with the browser Node runtime",
            }),
          ];

          /*
           * Keep auto mode to a single lens: front-end files are already
           * filtered out, and entry scripts rarely need two separate actions
           * in the editor. The options command stays in the palette and the
           * editor context menu.
           */
          if (mode === "always") {
            lenses.push(
              new vscode.CodeLens(range, {
                title: "Run with options…",
                command: COMMAND_RUN_WITH_OPTIONS,
                arguments: [relative],
                tooltip: "Set command-line arguments, cwd and environment variables",
              }),
            );
          }

          return lenses;
        },
      },
    );

    const packageScriptCodeLens = vscode.languages.registerCodeLensProvider(
      { scheme: "file", pattern: "**/package.json" },
      {
        provideCodeLenses(document) {
          const relative = vscode.workspace
            .asRelativePath(document.uri, false)
            .replaceAll("\\", "/");

          if (
            relative.startsWith("..") ||
            relative.includes("node_modules/") ||
            relative.includes(".ide-build/")
          ) {
            return [];
          }

          const text = document.getText();
          const lens: vscodeType.CodeLens[] = [];
          const lines = text.split(/\r?\n/);
          let inScripts = false;
          let depth = 0;

          for (let index = 0; index < lines.length; index += 1) {
            const line = lines[index] ?? "";

            if (!inScripts) {
              if (/^\s*"scripts"\s*:\s*\{/.test(line)) {
                inScripts = true;
                depth = 1;
              }

              continue;
            }

            depth += (line.replace(/"(?:\\.|[^"\\])*"/g, '""').match(/\{/g) ?? []).length;
            depth -= (line.replace(/"(?:\\.|[^"\\])*"/g, '""').match(/\}/g) ?? []).length;

            if (depth <= 0) {
              inScripts = false;
              continue;
            }

            const match = /^\s*"((?:\\.|[^"\\])+)"\s*:\s*"((?:\\.|[^"\\])*)"\s*,?\s*$/.exec(line);

            if (match == null) {
              continue;
            }

            let name: string;
            let command: string;

            try {
              name = JSON.parse(`"${match[1]}"`) as string;
              command = JSON.parse(`"${match[2]}"`) as string;
            } catch {
              continue;
            }

            lens.push(
              new vscode.CodeLens(new vscode.Range(index, 0, index, 0), {
                title: `$(play) Run ${name}`,
                command: "dataverseIde.npm.runScript",
                arguments: [{ name, command }],
                tooltip: command,
              }),
            );
          }

          return lens;
        },
      },
    );

    const configurationListener = vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration("dataverseIde.nodeRuntime.permissions")) {
        updateStatusBar();
      }

      if (event.affectsConfiguration("dataverseIde.nodeRuntime.codeLens")) {
        codeLensChanged.fire();
      }
    });

    updateStatusBar();

    outputChannel.appendLine(
      "[node-runtime] extension activated (direct workspace fs, async loader).",
    );

    return {
      dispose() {
        runFileCommand.dispose();
        runFileWithPermissionsCommand.dispose();
        runEntryCommand.dispose();
        runEntryWithPermissionsCommand.dispose();
        runWithOptionsCommand.dispose();
        runLastCommand.dispose();
        showStatusCommand.dispose();
        runnableCodeLens.dispose();
        packageScriptCodeLens.dispose();
        configurationListener.dispose();
        codeLensChanged.dispose();
        statusBar.dispose();
        engine.dispose();
      },
    };
  },
} satisfies IdeExtension;
