/*
 * `flatten` command for the Dataverse shell.
 *
 * Selected paths are converted to workspace URIs and handed to the same
 * command the explorer context menu uses. With no paths (or `--configured`)
 * the default configured sources are used; `--config <name>` runs a named
 * configuration from settings, and `--copy` puts the configured text on the
 * clipboard instead of writing a file.
 */

import type * as vscodeType from "vscode";

import type { CommandContext, ExecResult } from "just-bash";

import { CONFIG_SECTION } from "./config.js";

import {
  registerTerminalCommand,
  type TerminalCommandDisposable,
} from "../../terminal/registry.js";
import { workspaceUriForShellPath } from "../../terminal/workspaceUri.js";

const HELP = `usage: flatten [path...] [options]

Combine files into a markdown bundle written to the workspace.

  flatten                   use the default configured files
  flatten <path...>         combine the given files or folders
  flatten --configured      use the default configuration from settings
  flatten --config <name>   use a named configuration
  flatten --copy            copy the configured bundle to the clipboard
  flatten --list            list named configurations
  flatten --help            show this help
`;

function ok(stdout = ""): ExecResult {
  return { stdout, stderr: "", exitCode: 0 };
}

function error(message: string, exitCode = 1): ExecResult {
  return { stdout: "", stderr: `flatten: ${message}\n`, exitCode };
}

function result(fileName: string | undefined): ExecResult {
  return fileName == null
    ? error("no bundle was written (see the flatten output channel).")
    : ok(`flatten: wrote ${fileName}.\n`);
}

function configurationNames(vscode: typeof vscodeType, rootUri: vscodeType.Uri): string[] {
  const raw = vscode.workspace
    .getConfiguration(CONFIG_SECTION, rootUri)
    .get<unknown>("configurations", {});

  if (typeof raw !== "object" || raw == null || Array.isArray(raw)) {
    return [];
  }

  return [
    ...new Set(
      Object.keys(raw)
        .map((name) => name.trim())
        .filter((name) => name !== ""),
    ),
  ];
}

function listConfigurations(vscode: typeof vscodeType, rootUri: vscodeType.Uri): ExecResult {
  const config = vscode.workspace.getConfiguration(CONFIG_SECTION, rootUri);
  const names = configurationNames(vscode, rootUri);
  const defaultName = config.get<unknown>("defaultConfiguration", "");
  const lines = ["flatten: configurations:"];

  if (names.length === 0) {
    lines.push("  (none; using top-level dataverseIde.flatten.* settings)");
  } else {
    for (const name of names) {
      lines.push(`  ${name}`);
    }
  }

  if (typeof defaultName === "string" && defaultName.trim() !== "") {
    lines.push(`default: ${defaultName.trim()}`);
  }

  return ok(`${lines.join("\n")}\n`);
}

export function registerFlattenTerminalCommands(
  vscode: typeof vscodeType,
  rootUri: vscodeType.Uri,
): TerminalCommandDisposable {
  return registerTerminalCommand({
    name: "flatten",
    description: "Combine workspace files into a markdown bundle.",

    async execute(args, ctx: CommandContext): Promise<ExecResult> {
      try {
        if (args.some((arg) => arg === "help" || arg === "--help" || arg === "-h")) {
          return ok(HELP);
        }

        let configured = false;
        let copy = false;
        let list = false;
        let configName: string | undefined;
        const paths: string[] = [];

        for (let index = 0; index < args.length; index++) {
          const arg = args[index];

          if (arg === "--configured" || arg === "-c") {
            configured = true;
            continue;
          }

          if (arg === "--copy") {
            copy = true;
            continue;
          }

          if (arg === "--list" || arg === "-l") {
            list = true;
            continue;
          }

          if (arg === "--config") {
            const value = args[index + 1];

            if (value == null || value.startsWith("-")) {
              return error("--config requires a configuration name.");
            }

            configName = value;
            index++;
            continue;
          }

          if (arg.startsWith("--config=")) {
            const value = arg.slice("--config=".length);

            if (value.trim() === "") {
              return error("--config requires a configuration name.");
            }

            configName = value.trim();
            continue;
          }

          if (arg === "--") {
            paths.push(...args.slice(index + 1));
            break;
          }

          if (arg.startsWith("-")) {
            return error(`unknown option "${arg}". Try \`flatten --help\`.`);
          }

          paths.push(arg);
        }

        if (list) {
          return listConfigurations(vscode, rootUri);
        }

        if (copy) {
          if (paths.length > 0) {
            return error("--copy does not accept paths; use --config <name> to choose a bundle.");
          }

          const files = await vscode.commands.executeCommand<number>(
            "dataverseIde.flatten.copyConfigured",
            configName != null
              ? { configuration: configName, interactive: false }
              : { interactive: false },
          );

          return files == null
            ? error("no bundle was copied (see the flatten output channel).")
            : ok(`flatten: copied ${files} file(s) to the clipboard.\n`);
        }

        if (configName != null || configured || paths.length === 0) {
          const fileName = await vscode.commands.executeCommand<string>(
            "dataverseIde.flatten.configured",
            configName != null
              ? { configuration: configName, interactive: false }
              : { interactive: false },
          );

          return result(fileName);
        }

        const uris = paths.map((path) => workspaceUriForShellPath(vscode, rootUri, ctx, path));
        const fileName = await vscode.commands.executeCommand<string>(
          "dataverseIde.flatten.selected",
          uris,
        );

        return result(fileName);
      } catch (flattenError) {
        return error(flattenError instanceof Error ? flattenError.message : String(flattenError));
      }
    },
  });
}
