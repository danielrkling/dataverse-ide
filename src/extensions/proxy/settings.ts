import type * as vscodeType from "vscode";

/*
 * Settings for the pass-through HTTP proxy (Power Automate, Azure Functions,
 * and similar endpoints). Kept in its own section so every extension that
 * makes cross-origin requests can share one configuration.
 */

export const CONFIG_SECTION = "dataverseIde.proxy";

/*
 * The proxy used to live in the AI chat section. Continue reading that value
 * when no proxy extension setting is present so existing workspaces keep
 * working after the move.
 */
const LEGACY_AI_CHAT_CONFIG_SECTION = "dataverseIde.ai-chat";

export type ProxySettings = {
  /** Browser-facing endpoint that forwards `{ url, method, headers, body }`. */
  proxyUrl: string;
  /** Opt in for the AI chat extension. */
  useForAiChat: boolean;
  /** Opt in for the Git extension (clone/fetch/pull/push). */
  useForGit: boolean;
  /** Opt in for ExtensionContext.http (GitLab REST and future consumers). */
  useForExtensions: boolean;
  /** Opt in for user-code fetch/http/https inside the Node runtime. */
  useForNodeRuntime: boolean;
};

function stringSetting(
  vscode: typeof vscodeType,
  section: string,
  key: string,
  workspaceRootUri?: vscodeType.Uri,
): string {
  const config = vscode.workspace.getConfiguration(section, workspaceRootUri ?? null);
  const value = config.get<string>(key, "");

  return typeof value === "string" ? value.trim() : "";
}

function booleanSetting(
  vscode: typeof vscodeType,
  section: string,
  key: string,
  fallback: boolean,
  workspaceRootUri?: vscodeType.Uri,
): boolean {
  const config = vscode.workspace.getConfiguration(section, workspaceRootUri ?? null);
  const value = config.get<boolean>(key, fallback);

  return typeof value === "boolean" ? value : fallback;
}

export function readProxySettings(
  vscode: typeof vscodeType,
  workspaceRootUri?: vscodeType.Uri,
): ProxySettings {
  const configured = stringSetting(vscode, CONFIG_SECTION, "proxyUrl", workspaceRootUri);

  return {
    proxyUrl:
      configured.length > 0
        ? configured
        : stringSetting(vscode, LEGACY_AI_CHAT_CONFIG_SECTION, "proxyUrl", workspaceRootUri),
    useForAiChat: booleanSetting(vscode, CONFIG_SECTION, "useForAiChat", false, workspaceRootUri),
    useForGit: booleanSetting(vscode, CONFIG_SECTION, "useForGit", false, workspaceRootUri),
    useForExtensions: booleanSetting(
      vscode,
      CONFIG_SECTION,
      "useForExtensions",
      false,
      workspaceRootUri,
    ),
    useForNodeRuntime: booleanSetting(
      vscode,
      CONFIG_SECTION,
      "useForNodeRuntime",
      false,
      workspaceRootUri,
    ),
  };
}

export function isProxyConfigured(proxyUrl: string | undefined | null): boolean {
  return (proxyUrl ?? "").trim().length > 0;
}
