import type * as vscodeType from "vscode";

import { contributeExtensionManifest } from "../../api.js";

import { buildBridgeInstructions } from "./instructions.js";

import { containsContextRequest, looksLikePatchText, parseContextRequests } from "./protocol.js";

import { buildReadResponse, formatBytes, type ReadOptions } from "./read.js";

import {
  DEFAULT_REPLY_FORMAT,
  normalizeReplyFormat,
  PATCH_REPLY_FORMATS,
  type PatchReplyFormat,
} from "../patch/prompt.js";

import type { ExtensionContext, IdeExtension } from "../../api.js";
import { createVscodeHandle } from "../../../workspace/vscodeHandle.js";

/*
 * Chat bridge: the clipboard loop for an external chat.
 *
 * - Smart Paste routes a reply to either the patch extension or the context
 *   request reader (READ/LIST/SEARCH/GIT DIFF).
 * - Context requests pull only the files/ranges the chat asked for, instead of
 *   flattening the whole project.
 * - One combined instruction block covers both patches and context requests.
 */

const CONFIG_SECTION = "dataverseIde.bridge";

const SETTING_MAX_FILES = "maxFiles";
const SETTING_MAX_TOTAL_BYTES = "maxTotalBytes";
const SETTING_MAX_FILE_BYTES = "maxFileBytes";
const SETTING_SEARCH_MAX_RESULTS = "searchMaxResults";
const SETTING_ALLOW_SECRETS = "allowSecrets";
const SETTING_EXCLUDE = "exclude";
const SETTING_OPEN_RESPONSE = "openResponseInEditor";

const PATCH_CONFIG_SECTION = "dataverseIde.patch";
const SETTING_PATCH_FORMAT = "replyFormat";

const PATCH_APPLY_COMMAND = "dataverseIde.patch.applyClipboard";

const COMMAND_SMART_PASTE = "dataverseIde.bridge.smartPaste";
const COMMAND_ANSWER_CLIPBOARD = "dataverseIde.bridge.answerClipboard";
const COMMAND_ANSWER_EDITOR = "dataverseIde.bridge.answerEditor";
const COMMAND_COPY_INSTRUCTIONS = "dataverseIde.bridge.copyInstructions";
const COMMAND_CHOOSE_FORMAT = "dataverseIde.bridge.chooseFormat";

type BridgeConfiguration = ReadOptions & {
  openResponseInEditor: boolean;
};

function readConfiguration(
  vscode: typeof vscodeType,
  rootUri: vscodeType.Uri,
  workspaceHandle: FileSystemDirectoryHandle | undefined,
): BridgeConfiguration {
  const config = vscode.workspace.getConfiguration(CONFIG_SECTION, rootUri);
  const maxFiles = config.get<number>(SETTING_MAX_FILES, 40);
  const maxTotalBytes = config.get<number>(SETTING_MAX_TOTAL_BYTES, 1_000_000);
  const maxFileBytes = config.get<number>(SETTING_MAX_FILE_BYTES, 400_000);
  const maxSearchResults = config.get<number>(SETTING_SEARCH_MAX_RESULTS, 200);
  const exclude = config.get<unknown>(SETTING_EXCLUDE, []);

  return {
    maxFiles: Math.max(1, Math.floor(maxFiles)),
    maxTotalBytes: Math.max(1, Math.floor(maxTotalBytes)),
    maxFileBytes: Math.max(1, Math.floor(maxFileBytes)),
    maxSearchResults: Math.max(1, Math.floor(maxSearchResults)),
    allowSecrets: config.get<boolean>(SETTING_ALLOW_SECRETS, false),
    exclude: Array.isArray(exclude)
      ? exclude.filter((entry): entry is string => typeof entry === "string")
      : [],
    workspaceHandle,
    openResponseInEditor: config.get<boolean>(SETTING_OPEN_RESPONSE, false),
  };
}

export const MANIFEST = {
  id: "bridge",
  displayName: "Dataverse IDE Chat Bridge",
  description:
    "Smart-paste routing for external-chat patches and context requests, plus a combined instruction block.",
  commands: [
    {
      command: COMMAND_SMART_PASTE,
      title: "Chat Bridge: Smart Paste from Clipboard",
    },
    {
      command: COMMAND_ANSWER_CLIPBOARD,
      title: "Chat Bridge: Answer Context Request from Clipboard",
    },
    {
      command: COMMAND_ANSWER_EDITOR,
      title: "Chat Bridge: Answer Context Request from Active Editor",
    },
    {
      command: COMMAND_COPY_INSTRUCTIONS,
      title: "Chat Bridge: Copy Instructions",
    },
    {
      command: COMMAND_CHOOSE_FORMAT,
      title: "Chat Bridge: Choose Reply Format",
    },
  ],
  keybindings: [
    {
      command: COMMAND_SMART_PASTE,
      key: "ctrl+alt+v",
      mac: "cmd+alt+v",
    },
    {
      command: COMMAND_ANSWER_CLIPBOARD,
      key: "ctrl+alt+r",
      mac: "cmd+alt+r",
    },
  ],
  configuration: {
    title: "Dataverse IDE Chat Bridge",
    properties: {
      [`${CONFIG_SECTION}.${SETTING_MAX_FILES}`]: {
        type: "number",
        default: 40,
        minimum: 1,
        scope: "window",
        markdownDescription:
          "Maximum files included in one context response. The response reports when it stops early.",
      },
      [`${CONFIG_SECTION}.${SETTING_MAX_TOTAL_BYTES}`]: {
        type: "number",
        default: 1_000_000,
        minimum: 1,
        scope: "window",
        markdownDescription:
          "Maximum total content bytes included in one context response. The response reports when it stops early.",
      },
      [`${CONFIG_SECTION}.${SETTING_MAX_FILE_BYTES}`]: {
        type: "number",
        default: 400_000,
        minimum: 1,
        scope: "window",
        markdownDescription:
          "Files larger than this are skipped with a note. Request a line range to read part of a large file.",
      },
      [`${CONFIG_SECTION}.${SETTING_SEARCH_MAX_RESULTS}`]: {
        type: "number",
        default: 200,
        minimum: 1,
        maximum: 1000,
        scope: "window",
        markdownDescription:
          "Maximum matching lines returned by one SEARCH request. The request can lower this with `max:`.",
      },
      [`${CONFIG_SECTION}.${SETTING_ALLOW_SECRETS}`]: {
        type: "boolean",
        default: false,
        scope: "window",
        markdownDescription:
          "Include secret-like files (`.env`, `*.pem`, `*.key`, `id_rsa*`, `.npmrc`) in context " +
          "responses. Off by default so a chat request cannot pull secrets into the conversation.",
      },
      [`${CONFIG_SECTION}.${SETTING_EXCLUDE}`]: {
        type: "array",
        items: { type: "string" },
        default: [],
        scope: "window",
        markdownDescription:
          "Additional glob patterns excluded from context responses, matched against " +
          "workspace-relative paths. `.git`, `_git` and `.ide-build` are always skipped; " +
          "`node_modules` and `dist` are readable when requested.",
      },
      [`${CONFIG_SECTION}.${SETTING_OPEN_RESPONSE}`]: {
        type: "boolean",
        default: false,
        scope: "window",
        markdownDescription:
          "Open the context response in an untitled editor in addition to copying it to the " +
          "clipboard. Off by default so answering a context request only updates the clipboard; " +
          "turn it on when you also want an editor tab with the response.",
      },
    },
  },
} satisfies Parameters<typeof contributeExtensionManifest>[0];

export default {
  id: "bridge",

  async activate(
    context: ExtensionContext,
    options: { skipManifest?: boolean } = {},
  ): Promise<vscodeType.Disposable | void> {
    const { vscode, outputChannel, workspaceRootUri } = context;

    /*
     * The patch format lives in `dataverseIde.patch.replyFormat`. Keep a
     * session fallback in case the workspace configuration is read-only.
     */
    let replyFormatOverride: PatchReplyFormat | undefined;

    function readPatchFormat(): PatchReplyFormat {
      if (replyFormatOverride != null) {
        return replyFormatOverride;
      }

      const config = vscode.workspace.getConfiguration(PATCH_CONFIG_SECTION, workspaceRootUri);

      return normalizeReplyFormat(config.get<unknown>(SETTING_PATCH_FORMAT, DEFAULT_REPLY_FORMAT));
    }

    if (!options?.skipManifest) {
      await contributeExtensionManifest(MANIFEST);
    }

    async function newBuffer(): Promise<void> {
      const document = await vscode.workspace.openTextDocument({
        content: "",
        language: "markdown",
      });

      await vscode.window.showTextDocument(document);
    }

    async function readClipboardText(): Promise<string | undefined> {
      let text: string;

      try {
        text = await vscode.env.clipboard.readText();
      } catch (error) {
        const choice = await vscode.window.showWarningMessage(
          `Chat Bridge: could not read the clipboard (${
            error instanceof Error ? error.message : String(error)
          }). Paste the reply into an editor instead.`,
          "New Patch Buffer",
        );

        if (choice === "New Patch Buffer") {
          await newBuffer();
        }

        return undefined;
      }

      if (text.trim() === "") {
        const choice = await vscode.window.showWarningMessage(
          "Chat Bridge: the clipboard is empty, or the browser denied clipboard access. " +
            "Paste the reply into an editor and use `Chat Bridge: Answer Context Request from Active Editor`.",
          "New Patch Buffer",
        );

        if (choice === "New Patch Buffer") {
          await newBuffer();
        }

        return undefined;
      }

      return text;
    }

    async function answerContextText(
      text: string,
      sourceLabel: string,
      deferredPatch = false,
    ): Promise<void> {
      const parsed = parseContextRequests(text);
      const rootName = workspaceRootUri.path.split("/").filter(Boolean).pop() ?? "workspace";
      const configuration = readConfiguration(
        vscode,
        workspaceRootUri,
        createVscodeHandle(vscode, workspaceRootUri, rootName),
      );

      for (const warning of parsed.warnings) {
        outputChannel.appendLine(`[bridge] ${sourceLabel}: ${warning}`);
      }

      const result = await buildReadResponse(vscode, workspaceRootUri, parsed, configuration).catch(
        (error: unknown) => {
          void vscode.window.showErrorMessage(
            `Chat Bridge: could not build the context response: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );

          return undefined;
        },
      );

      if (result == null) {
        return;
      }

      outputChannel.appendLine(
        `[bridge] ${sourceLabel}: ${parsed.requests.length} request(s) -> ` +
          `${result.fileCount} file(s), ${formatBytes(result.bytes)}, ` +
          `${result.warnings.length} note(s)`,
      );

      for (const warning of result.warnings) {
        outputChannel.appendLine(`[bridge]   - ${warning}`);
      }

      if (configuration.openResponseInEditor) {
        try {
          const document = await vscode.workspace.openTextDocument({
            content: result.content,
            language: "markdown",
          });

          await vscode.window.showTextDocument(document, { preview: true });
        } catch (error) {
          outputChannel.appendLine(
            `[bridge] could not open the response preview: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        }
      }

      try {
        await vscode.env.clipboard.writeText(result.content);
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        const location = configuration.openResponseInEditor
          ? "response opened in an editor, but the clipboard write failed"
          : "could not write the context response to the clipboard";

        void vscode.window.showWarningMessage(`Chat Bridge: ${location} (${detail}).`);

        return;
      }

      const summaryParts = [`${result.fileCount} file(s)`];

      if (result.listCount > 0) {
        summaryParts.push(`${result.listCount} listing(s)`);
      }

      if (result.searchCount > 0) {
        summaryParts.push(`${result.searchCount} search(es)`);
      }

      if (result.diffCount > 0) {
        summaryParts.push(`${result.diffCount} diff(s)`);
      }

      const summary = `Context: ${summaryParts.join(", ")} (${formatBytes(result.bytes)}).`;

      if (deferredPatch) {
        void vscode.window.showWarningMessage(
          `${summary} Copied to clipboard. A patch was also present, so it was not applied. ` +
            "Paste the context back, then smart paste the revised patch.",
        );

        return;
      }

      if (result.warnings.length > 0 || result.truncated || result.fileCount === 0) {
        void vscode.window.showWarningMessage(
          `${summary} Copied to clipboard. See the response notes for skipped or truncated files.`,
        );

        return;
      }

      void vscode.window.showInformationMessage(
        `${summary} Copied to clipboard. Paste it back into the chat.`,
      );
    }

    async function applyPatchClipboard(): Promise<void> {
      try {
        await vscode.commands.executeCommand(PATCH_APPLY_COMMAND);
      } catch (error) {
        void vscode.window.showErrorMessage(
          `Chat Bridge: the patch extension is unavailable or failed: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    }

    async function smartPaste(): Promise<void> {
      const text = await readClipboardText();

      if (text == null) {
        return;
      }

      const hasContext = containsContextRequest(text);
      const hasPatch = looksLikePatchText(text);

      if (hasContext && hasPatch) {
        const choice = await vscode.window.showQuickPick(
          [
            {
              label: "Answer context request",
              description: "Copy the requested files; leave the patch unapplied.",
              id: "read",
            },
            {
              label: "Apply patch",
              description: "Apply the patch; ignore the context request.",
              id: "patch",
            },
          ],
          {
            title: "Chat Bridge: both a context request and a patch were found",
            placeHolder: "Which one should I do first?",
          },
        );

        if (choice == null) {
          return;
        }

        if (choice.id === "read") {
          await answerContextText(text, "smart paste", true);
        } else {
          await applyPatchClipboard();
        }

        return;
      }

      if (hasContext) {
        await answerContextText(text, "smart paste");
        return;
      }

      if (hasPatch) {
        await applyPatchClipboard();
        return;
      }

      const choice = await vscode.window.showWarningMessage(
        "Chat Bridge: no context request or patch content found. Copy the combined instructions " +
          "into the chat first.",
        "Copy Instructions",
      );

      if (choice === "Copy Instructions") {
        await copyInstructions();
      }
    }

    async function answerFromEditor(): Promise<void> {
      const editor = vscode.window.activeTextEditor;

      if (editor == null) {
        void vscode.window.showWarningMessage(
          "Chat Bridge: open or paste the chat reply into an editor first.",
        );

        return;
      }

      const text = editor.document.getText();

      if (text.trim() === "") {
        void vscode.window.showWarningMessage("Chat Bridge: the active editor is empty.");
        return;
      }

      await answerContextText(
        text,
        `editor:${vscode.workspace.asRelativePath(editor.document.uri, false)}`,
      );
    }

    async function copyInstructionsFor(format: PatchReplyFormat): Promise<boolean> {
      try {
        await vscode.env.clipboard.writeText(buildBridgeInstructions(format));
      } catch (error) {
        void vscode.window.showErrorMessage(
          `Chat Bridge: could not write the instructions to the clipboard (${
            error instanceof Error ? error.message : String(error)
          }).`,
        );

        return false;
      }

      void vscode.window.showInformationMessage(
        `Chat Bridge: instructions copied (${format} patch format + context requests). ` +
          "Paste them into the chat once.",
      );

      return true;
    }

    async function copyInstructions(): Promise<void> {
      await copyInstructionsFor(readPatchFormat());
    }

    async function chooseFormat(): Promise<void> {
      const current = readPatchFormat();
      type FormatPick = vscodeType.QuickPickItem & { id?: PatchReplyFormat };
      const formatItem = (format: (typeof PATCH_REPLY_FORMATS)[number]): FormatPick => ({
        label: format.label,
        description: format.id === current ? `${format.description} (current)` : format.description,
        id: format.id,
      });
      const separator = (label: string): FormatPick => ({
        label,
        kind: vscode.QuickPickItemKind.Separator,
      });
      const items: FormatPick[] = [
        separator("Recommended"),
        ...PATCH_REPLY_FORMATS.filter((format) => format.group === "recommended").map(formatItem),
        separator("Advanced"),
        ...PATCH_REPLY_FORMATS.filter((format) => format.group === "advanced").map(formatItem),
      ];
      const picked = await vscode.window.showQuickPick(items, {
        title: "Chat Bridge: reply format",
        placeHolder: "Choose the patch format; context requests are always included.",
      });

      if (picked?.id == null) {
        return;
      }

      const formatId = picked.id;

      try {
        await vscode.workspace
          .getConfiguration(PATCH_CONFIG_SECTION, workspaceRootUri)
          .update(SETTING_PATCH_FORMAT, formatId, vscode.ConfigurationTarget.Workspace);
        replyFormatOverride = undefined;
      } catch (error) {
        replyFormatOverride = formatId;
        outputChannel.appendLine(
          `[bridge] could not save reply format: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }

      await copyInstructionsFor(formatId);
    }

    const disposables: vscodeType.Disposable[] = [
      vscode.commands.registerCommand(COMMAND_SMART_PASTE, smartPaste),
      vscode.commands.registerCommand(COMMAND_ANSWER_CLIPBOARD, async () => {
        const text = await readClipboardText();

        if (text != null) {
          await answerContextText(text, "clipboard");
        }
      }),
      vscode.commands.registerCommand(COMMAND_ANSWER_EDITOR, answerFromEditor),
      vscode.commands.registerCommand(COMMAND_COPY_INSTRUCTIONS, copyInstructions),
      vscode.commands.registerCommand(COMMAND_CHOOSE_FORMAT, chooseFormat),
    ];

    outputChannel.appendLine("[bridge] extension activated.");

    return {
      dispose() {
        for (const disposable of disposables) {
          disposable.dispose();
        }
      },
    };
  },
} satisfies IdeExtension;
