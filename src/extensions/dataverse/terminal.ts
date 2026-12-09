/*
 * `dataverse` command for the Dataverse shell.
 *
 * Uploads, previews and schema operations delegate to the same command
 * handlers as the palette. Upload handlers return a small summary so the
 * shell can report counts and a failed exit code.
 */

import type * as vscodeType from "vscode";

import type { CommandContext, ExecResult } from "just-bash";

import { registerTerminalCommand, type TerminalCommandDisposable } from "../terminal/registry.js";
import { workspaceUriForShellPath } from "../terminal/workspaceUri.js";
import { openExtensionReadme } from "../shared/readme.js";

type UploadSummary = {
  files: number;
  uploaded: number;
  failures: string[];
};

const HELP = `usage: dataverse <command> [options]

Commands:
  dataverse upload [path...]   upload configured files, or the given paths
  dataverse upload-active      upload the active editor file
  dataverse preview [path...]  preview an HTML web resource
  dataverse watch              start watch upload
  dataverse stop               stop watch upload
  dataverse identity           refresh the signed-in user identity
  dataverse config             open dataverse/web-resources.json
  dataverse schema             open dataverse.schema.json
  dataverse schema preview     show the schema plan
  dataverse schema provision   create missing tables and columns
  dataverse schema publish     publish schema tables
  dataverse solution open      open dataverse.solution.json
  dataverse solution init      create/scaffold the configured solution
  dataverse solution select    choose a solution with a QuickPick
  dataverse solution list [--json]   list visible solutions
  dataverse solution pull [name] [--force]
  dataverse solution plan [--json]
  dataverse solution push [--yes] [--force] [path...]
  dataverse readme             open the Dataverse README in the Extensions view
`;

function ok(stdout = ""): ExecResult {
  return { stdout, stderr: "", exitCode: 0 };
}

function error(message: string, exitCode = 1): ExecResult {
  return { stdout: "", stderr: `dataverse: ${message}\n`, exitCode };
}

function uploadResult(summary: UploadSummary | undefined): ExecResult {
  if (summary == null) {
    return ok();
  }

  const line = `${summary.uploaded} of ${summary.files} web resource(s) uploaded.\n`;

  if (summary.failures.length > 0) {
    return {
      stdout: line,
      stderr:
        `dataverse: ${summary.failures.length} upload(s) failed ` +
        "(see the Dataverse output channel).\n",
      exitCode: 1,
    };
  }

  return ok(line);
}

export function registerDataverseTerminalCommands(
  vscode: typeof vscodeType,
  rootUri: vscodeType.Uri,
  extensionId: string,
): TerminalCommandDisposable {
  return registerTerminalCommand({
    name: "dataverse",
    description: "Upload web resources and manage Dataverse schema files.",

    async execute(args, ctx: CommandContext): Promise<ExecResult> {
      const [subcommand, ...rest] = args;

      try {
        if (subcommand === "help" || subcommand === "--help" || subcommand === "-h") {
          return ok(HELP);
        }

        if (
          subcommand == null ||
          subcommand === "upload" ||
          subcommand === "upload-all" ||
          subcommand === "upload-configured"
        ) {
          if (subcommand === "upload" && rest.length > 0) {
            const uris = rest.map((path) => workspaceUriForShellPath(vscode, rootUri, ctx, path));

            return uploadResult(
              await vscode.commands.executeCommand<UploadSummary | undefined>(
                "dataverseIde.dataverse.uploadSelection",
                uris,
              ),
            );
          }

          return uploadResult(
            await vscode.commands.executeCommand<UploadSummary | undefined>(
              "dataverseIde.dataverse.uploadConfiguredFiles",
            ),
          );
        }

        if (subcommand === "upload-active" || subcommand === "uploadActive") {
          return uploadResult(
            await vscode.commands.executeCommand<UploadSummary | undefined>(
              "dataverseIde.dataverse.uploadActiveFile",
            ),
          );
        }

        if (subcommand === "preview") {
          const uris = rest.map((path) => workspaceUriForShellPath(vscode, rootUri, ctx, path));

          await vscode.commands.executeCommand("dataverseIde.dataverse.previewSelection", uris);

          return ok("dataverse: preview opened.\n");
        }

        if (subcommand === "watch" || subcommand === "start") {
          await vscode.commands.executeCommand("dataverseIde.dataverse.startWatch");

          return ok("dataverse: watch upload started.\n");
        }

        if (subcommand === "stop") {
          await vscode.commands.executeCommand("dataverseIde.dataverse.stopWatch");

          return ok("dataverse: watch upload stopped.\n");
        }

        if (subcommand === "identity" || subcommand === "load-identity") {
          await vscode.commands.executeCommand("dataverseIde.dataverse.loadUserIdentity");

          return ok("dataverse: identity refreshed.\n");
        }

        if (subcommand === "config") {
          await vscode.commands.executeCommand("dataverseIde.dataverse.openConfig");

          return ok();
        }

        if (subcommand === "schema") {
          const [schemaAction] = rest;

          if (schemaAction == null || schemaAction === "open") {
            await vscode.commands.executeCommand("dataverseIde.dataverse.openSchema");

            return ok();
          }

          if (schemaAction === "preview") {
            await vscode.commands.executeCommand("dataverseIde.dataverse.previewSchema");

            return ok("dataverse: schema plan opened.\n");
          }

          if (schemaAction === "provision") {
            await vscode.commands.executeCommand("dataverseIde.dataverse.provisionSchema");

            return ok("dataverse: schema provisioning finished.\n");
          }

          if (schemaAction === "publish") {
            await vscode.commands.executeCommand("dataverseIde.dataverse.publishSchema");

            return ok("dataverse: schema publish finished.\n");
          }

          return error(`unknown schema action "${schemaAction}". Try \`dataverse --help\`.`);
        }

        if (subcommand === "solution") {
          const [solutionAction, ...solutionArgs] = rest;

          if (solutionAction == null || solutionAction === "open") {
            await vscode.commands.executeCommand("dataverseIde.dataverse.openSolution");

            return ok();
          }

          if (solutionAction === "init") {
            await vscode.commands.executeCommand("dataverseIde.dataverse.initializeSolution");

            return ok("dataverse: solution initialization started.\n");
          }

          if (solutionAction === "select") {
            await vscode.commands.executeCommand("dataverseIde.dataverse.selectSolution");

            return ok("dataverse: solution picker opened.\n");
          }

          if (solutionAction === "list") {
            const solutions = await vscode.commands.executeCommand<
              Array<{
                uniquename: string;
                friendlyname?: string;
                version?: string;
                ismanaged?: boolean;
              }>
            >("dataverseIde.dataverse.listSolutions");

            if (solutionArgs.includes("--json")) {
              return ok(`${JSON.stringify(solutions ?? [], null, 2)}\n`);
            }

            const lines = (solutions ?? []).map(
              (solution) =>
                `${solution.uniquename}\t${solution.friendlyname ?? ""}\t${solution.version ?? ""}\t${solution.ismanaged === true ? "managed" : "unmanaged"}`,
            );

            return ok(`${lines.join("\n")}${lines.length > 0 ? "\n" : ""}`);
          }

          if (solutionAction === "pull") {
            const force = solutionArgs.includes("--force");
            const name = solutionArgs.find((arg) => !arg.startsWith("--"));
            await vscode.commands.executeCommand("dataverseIde.dataverse.pullSolution", {
              name,
              force,
            });

            return ok("dataverse: solution pull finished.\n");
          }

          if (solutionAction === "plan") {
            if (solutionArgs.includes("--json")) {
              const plan = await vscode.commands.executeCommand<unknown>(
                "dataverseIde.dataverse.planSolutionJson",
              );

              return ok(`${JSON.stringify(plan, null, 2)}\n`);
            }

            await vscode.commands.executeCommand("dataverseIde.dataverse.planSolution");

            return ok("dataverse: solution plan opened.\n");
          }

          if (solutionAction === "push") {
            const yes = solutionArgs.includes("--yes");

            if (yes) {
              const paths = solutionArgs.filter((arg) => !arg.startsWith("--"));
              const result = await vscode.commands.executeCommand<{
                apply?: {
                  created: string[];
                  updated: string[];
                  skipped: string[];
                  failures: { item: string; message: string }[];
                };
              }>("dataverseIde.dataverse.pushSolutionDirect", {
                paths,
                force: solutionArgs.includes("--force"),
              });
              const failures = result?.apply?.failures.length ?? 0;

              if (failures > 0) {
                return {
                  stdout: `dataverse: solution push finished with ${failures} failure(s).\n`,
                  stderr: `${(result?.apply?.failures ?? [])
                    .map((failure) => `${failure.item}: ${failure.message}`)
                    .join("\n")}\n`,
                  exitCode: 1,
                };
              }

              return ok(
                `dataverse: solution push finished (${result?.apply?.created.length ?? 0} created, ${result?.apply?.updated.length ?? 0} updated).\n`,
              );
            }

            await vscode.commands.executeCommand("dataverseIde.dataverse.pushSolution");

            return ok("dataverse: solution push finished.\n");
          }

          return error(`unknown solution action "${solutionAction}". Try \`dataverse --help\`.`);
        }

        if (subcommand === "readme" || subcommand === "guide") {
          await openExtensionReadme(vscode, extensionId);

          return ok();
        }

        return error(`unknown command "${subcommand}". Try \`dataverse --help\`.`);
      } catch (dataverseError) {
        return error(
          dataverseError instanceof Error ? dataverseError.message : String(dataverseError),
        );
      }
    },
  });
}
