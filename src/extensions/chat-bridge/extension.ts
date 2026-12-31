import { getService } from "@codingame/monaco-vscode-api";
import { StatusbarAlignment } from "@codingame/monaco-vscode-api/vscode/vs/workbench/services/statusbar/browser/statusbar";
import { IStatusbarService } from "@codingame/monaco-vscode-api/vscode/vs/workbench/services/statusbar/browser/statusbar.service";
import type * as vscodeType from "vscode";

import { contributeExtensionManifest } from "../api.js";

import flattenExtension, { MANIFEST as FLATTEN_MANIFEST } from "./flatten/extension.js";
import patchExtension, { MANIFEST as PATCH_MANIFEST } from "./patch/extension.js";
import bridgeExtension, { MANIFEST as BRIDGE_MANIFEST } from "./bridge/extension.js";

import type { ExtensionContext, IdeExtension } from "../api.js";

/*
 * One user-facing extension for the external-chat workflow:
 *
 * - flatten: turn workspace files into context
 * - patch: apply wrapped full files / diffs / deletions
 * - bridge: smart-paste routing and READ requests
 *
 * The three implementations still live in their own folders, but they activate
 * under one manifest, one README, one command list and one settings section
 * tree. The sub-extensions skip their own manifest contributions.
 */

type ManifestInput = Parameters<typeof contributeExtensionManifest>[0];

type ActivatablePart = {
  activate(
    context: ExtensionContext,
    options?: { skipManifest?: boolean },
  ): Promise<vscodeType.Disposable | void>;
};

const SUB_MANIFESTS: ManifestInput[] = [FLATTEN_MANIFEST, PATCH_MANIFEST, BRIDGE_MANIFEST];

const COMMAND_SHOW_ACTIONS = "dataverseIde.chatBridge.showActions";

const COMMAND_SMART_PASTE = "dataverseIde.bridge.smartPaste";
const COMMAND_FLATTEN_CONFIGURED = "dataverseIde.flatten.configured";
const COMMAND_COPY_CONFIGURED = "dataverseIde.flatten.copyConfigured";
const COMMAND_EDIT_CONFIGURED = "dataverseIde.flatten.editConfigured";

const commands = [
  {
    command: COMMAND_SHOW_ACTIONS,
    title: "Chat Bridge: Show Actions",
  },
  ...SUB_MANIFESTS.flatMap((manifest) => manifest.commands),
];
const keybindings = SUB_MANIFESTS.flatMap((manifest) => manifest.keybindings ?? []);
const menus = SUB_MANIFESTS.flatMap((manifest) => manifest.menus ?? []);
const properties = Object.assign(
  {},
  ...SUB_MANIFESTS.map((manifest) => manifest.configuration?.properties ?? {}),
);

export default {
  id: "chat-bridge",

  async activate(context: ExtensionContext): Promise<vscodeType.Disposable | void> {
    const disposables: vscodeType.Disposable[] = [];

    async function activatePart(label: string, part: ActivatablePart): Promise<void> {
      try {
        const disposable = await part.activate(context, { skipManifest: true });

        if (disposable != null) {
          disposables.push(disposable);
        }

        context.outputChannel.appendLine(`[chat-bridge] ${label} activated.`);
      } catch (error) {
        context.outputChannel.appendLine(
          `[chat-bridge] ${label} failed to activate: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    }

    await contributeExtensionManifest({
      id: "chat-bridge",
      displayName: "Dataverse IDE Chat Bridge",
      description:
        "One clipboard workflow for external chat: build context, request files, and apply full-file, diff, or delete patches.",
      commands,
      keybindings,
      menus,
      configuration: {
        title: "Dataverse IDE Chat Bridge",
        properties,
      },
      readme: true,
    });

    await activatePart("flatten", flattenExtension);
    await activatePart("patch", patchExtension);
    await activatePart("bridge", bridgeExtension);

    const showActionsCommand = context.vscode.commands.registerCommand(
      COMMAND_SHOW_ACTIONS,
      async () => {
        const picked = await context.vscode.window.showQuickPick(
          [
            {
              label: "$(clippy) Smart Paste",
              description: "Route the clipboard to a context request or patch",
              command: COMMAND_SMART_PASTE,
            },
            {
              label: "$(file-text) Flatten Configured",
              description: "Write the configured flatten bundle",
              command: COMMAND_FLATTEN_CONFIGURED,
            },
            {
              label: "$(clippy) Copy Configured",
              description: "Copy the configured flatten bundle to the clipboard",
              command: COMMAND_COPY_CONFIGURED,
            },
            {
              label: "$(settings-gear) Edit Configured",
              description: "Open the flatten configuration settings",
              command: COMMAND_EDIT_CONFIGURED,
            },
          ],
          {
            title: "Chat Bridge",
            placeHolder: "Choose an action.",
          },
        );

        if (picked != null) {
          await context.vscode.commands.executeCommand(picked.command);
        }
      },
    );

    /*
     * Use compact status bar entries, the same mechanism as the Git/SCM
     * status bar commands, to render a joined split button: the main Smart
     * Paste action followed by a narrow dropdown button for more actions.
     * The public createStatusBarItem API only supports numeric priorities,
     * which cannot produce compact/joined entries.
     */
    const smartPasteId = "dataverseIde.chatBridge.smartPaste";
    const moreActionsId = "dataverseIde.chatBridge.moreActions";
    let statusEntries: vscodeType.Disposable[] = [];

    try {
      const statusBarService = await getService(IStatusbarService);

      const smartPasteEntry = statusBarService.addEntry(
        {
          name: "Chat Bridge Smart Paste",
          text: "$(clippy) Smart Paste",
          ariaLabel: "Chat Bridge Smart Paste",
          tooltip: "Smart Paste from the clipboard (Ctrl+Alt+V / Cmd+Alt+V)",
          command: COMMAND_SMART_PASTE,
        },
        smartPasteId,
        StatusbarAlignment.RIGHT,
        100,
      );

      const moreActionsEntry = statusBarService.addEntry(
        {
          name: "Chat Bridge More Actions",
          text: "$(chevron-down)",
          ariaLabel: "More Chat Bridge actions",
          tooltip: "More Chat Bridge actions",
          command: COMMAND_SHOW_ACTIONS,
        },
        moreActionsId,
        StatusbarAlignment.RIGHT,
        {
          location: { id: smartPasteId, priority: 100 },
          alignment: StatusbarAlignment.RIGHT,
          compact: true,
        },
      );

      statusEntries = [smartPasteEntry, moreActionsEntry];
    } catch (error) {
      context.outputChannel.appendLine(
        `[chat-bridge] Could not create compact status bar entries: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );

      const statusBar = context.vscode.window.createStatusBarItem(
        "dataverseIde.chatBridge.status",
        context.vscode.StatusBarAlignment.Right,
        100,
      );

      statusBar.name = "Chat Bridge";
      statusBar.text = "$(clippy) Smart Paste";
      statusBar.tooltip =
        "Chat Bridge actions: Smart Paste, Flatten Configured, Copy Configured, Edit Configured";
      statusBar.command = COMMAND_SHOW_ACTIONS;
      statusBar.show();
      statusEntries = [statusBar];
    }

    disposables.push(showActionsCommand, ...statusEntries);

    context.outputChannel.appendLine("[chat-bridge] extension activated.");

    return {
      dispose() {
        for (const disposable of disposables.reverse()) {
          try {
            disposable.dispose();
          } catch (error) {
            context.outputChannel.appendLine(
              `[chat-bridge] dispose failed: ${
                error instanceof Error ? error.message : String(error)
              }`,
            );
          }
        }
      },
    };
  },
} satisfies IdeExtension;
