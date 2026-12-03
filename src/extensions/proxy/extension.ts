import type * as vscodeType from "vscode";

import { contributeExtensionManifest } from "../api.js";

import { readProxySettings, CONFIG_SECTION } from "./settings.js";
import { proxyRequest, readProxyResponseBody } from "./service.js";

import type { ExtensionContext, IdeExtension } from "../api.js";

/*
 * Shared pass-through proxy extension.
 *
 * The proxy used to live inside AI chat, but Git and other extensions need the
 * same envelope. This extension owns the `dataverseIde.proxy` settings and
 * contributes the configuration UI; the actual transport lives in
 * service.ts/fetch.ts/http.ts and is imported directly by consumers.
 */

const EXTENSION_ID = "proxy";
const COMMAND_TEST = "dataverseIde.proxy.test";

export default {
  id: EXTENSION_ID,

  async activate(context: ExtensionContext): Promise<vscodeType.Disposable | void> {
    const { vscode, workspaceRootUri, outputChannel } = context;

    outputChannel.appendLine("[proxy] activating.");

    await contributeExtensionManifest({
      id: EXTENSION_ID,
      displayName: "Dataverse IDE Proxy",
      description:
        "Pass-through HTTP proxy for AI chat, Git, and other extensions (Power Automate, Azure Functions, and similar endpoints).",
      commands: [
        {
          command: COMMAND_TEST,
          title: "Proxy: Test Endpoint",
        },
      ],
      configuration: {
        title: "Dataverse IDE Proxy",
        properties: {
          [`${CONFIG_SECTION}.proxyUrl`]: {
            type: "string",
            default: "",
            scope: "window",
            markdownDescription:
              "Optional pass-through proxy URL, for example a Power Automate HTTP flow or Azure Function. " +
              "Requests are sent as `{ url, method, headers, body }` and the proxy must return the " +
              "upstream response. This only configures the endpoint; enable the consumers below that " +
              "should use it. The legacy `dataverseIde.ai-chat.proxyUrl` is read when this is empty.",
          },
          [`${CONFIG_SECTION}.useForAiChat`]: {
            type: "boolean",
            default: false,
            scope: "window",
            markdownDescription:
              "Route AI chat requests through the proxy. When enabled, responses are non-streaming.",
          },
          [`${CONFIG_SECTION}.useForGit`]: {
            type: "boolean",
            default: false,
            scope: "window",
            markdownDescription:
              "Route Git clone/fetch/pull/push and `Git: Sync` through the proxy, including the " +
              "smart HTTP protocol and remote credentials.",
          },
          [`${CONFIG_SECTION}.useForExtensions`]: {
            type: "boolean",
            default: false,
            scope: "window",
            markdownDescription:
              "Route `ExtensionContext.http` through the proxy. This currently covers the GitLab " +
              "REST client (clone already uses the Git transport) and any future extension that " +
              "uses the shared `http` helper. Same-origin requests stay direct.",
          },
          [`${CONFIG_SECTION}.useForNodeRuntime`]: {
            type: "boolean",
            default: false,
            scope: "window",
            markdownDescription:
              "Route user-code `fetch` and the Node `http`/`https` shims through the proxy while " +
              "running files in the Node runtime. Requires the `trusted` permission level; same-origin " +
              "and non-HTTP URLs stay direct.",
          },
        },
      },
      readme: true,
    });

    const testCommand = vscode.commands.registerCommand(COMMAND_TEST, async () => {
      const { proxyUrl } = readProxySettings(vscode, workspaceRootUri);

      if (proxyUrl.length === 0) {
        await vscode.window.showWarningMessage(
          "No proxy URL configured. Set dataverseIde.proxy.proxyUrl first.",
        );
        return;
      }

      const target = await vscode.window.showInputBox({
        title: "Proxy: Test Endpoint",
        prompt: "URL to request through the configured proxy.",
        value: "https://api.github.com/zen",
        ignoreFocusOut: true,
      });

      if (target == null || target.trim().length === 0) {
        return;
      }

      try {
        const response = await proxyRequest(proxyUrl, target.trim(), {
          method: "GET",
          headers: { Accept: "text/plain, application/json" },
        });
        const result = await readProxyResponseBody(response);
        const preview = new TextDecoder().decode(result.body).trim().slice(0, 200);

        outputChannel.appendLine(
          `[proxy] Test ${target.trim()} -> HTTP ${result.status} (${result.body.byteLength} bytes).`,
        );

        await vscode.window.showInformationMessage(
          `Proxy test: HTTP ${result.status}${preview.length > 0 ? ` — ${preview}` : ""}`,
        );
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);

        outputChannel.appendLine(`[proxy] Test failed: ${message}`);
        await vscode.window.showErrorMessage(`Proxy test failed: ${message}`);
      }
    });

    outputChannel.appendLine("[proxy] extension activated.");

    return {
      dispose() {
        testCommand.dispose();
      },
    };
  },
} satisfies IdeExtension;
