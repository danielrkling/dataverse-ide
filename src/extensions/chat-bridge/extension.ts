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

const commands = SUB_MANIFESTS.flatMap((manifest) => manifest.commands);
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
