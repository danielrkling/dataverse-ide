import type * as vscodeType from "vscode";

import {
  manifestRegistry,
  type ConfigurationContribution,
  type ExtensionManifestInput,
} from "./manifest.js";
import type {
  IExtensionManifest,
  RegisterLocalProcessExtensionResult,
} from "@codingame/monaco-vscode-api/extensions";

export type IdeExtensionSecretStore = {
  get: (key: string) => Promise<string | undefined>;
  set: (key: string, value: string) => Promise<void>;
  remove: (key: string) => Promise<void>;
};

export type IdeExtensionHttp = {
  (input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
};

export type ExtensionContext = {
  /** Registry key, e.g. "node-runtime". */
  id: string;

  /** Full manifest id, e.g. "dataverse-ide.dataverse-ide-node-runtime". */
  fullId: string;

  vscode: typeof vscodeType;

  workspaceRootUri: vscodeType.Uri;

  /*
   * Available for local (File System Access API) workspaces; OPFS
   * workspaces may expose a different handle type, so this is optional.
   */
  workspaceDirectoryHandle?: FileSystemDirectoryHandle;

  outputChannel: vscodeType.OutputChannel;

  secrets: IdeExtensionSecretStore;

  http: IdeExtensionHttp;
};

export type IdeExtension = {
  id: string;

  activate(context: ExtensionContext): Promise<vscodeType.Disposable | void>;
};

export type {
  ConfigurationContribution,
  ExtensionManifestIdentity,
  ExtensionManifestInput,
  KeybindingContribution,
  LanguageModelChatProviderContribution,
  MenuContribution,
  SubmenuContribution,
  ViewContribution,
} from "./manifest.js";
export { activitybarIconPath } from "./manifest.js";

/*
 * Contribute command palette entries for an extension.
 *
 * vscode.commands.registerCommand() alone makes a command executable by
 * exact id, but only commands declared via contributes.commands show up in
 * the command palette. This wraps monaco-vscode registerExtension with the
 * contribution manifest.
 */
export async function contributeCommandManifest(input: {
  id: string;
  displayName: string;
  description: string;
  commands: { command: string; title: string }[];
  configuration?: ConfigurationContribution;
  /** Advertise the extension's README.md in the Extensions view. */
  readme?: boolean;
}): Promise<void> {
  /*
   * Delegate to the full manifest contribution path so a placeholder
   * registered at boot is replaced instead of silently blocking the second
   * registration (Tailwind and GitLab both boot with placeholders).
   */
  await contributeExtensionManifest(input);
}

export function contributeExtensionManifest(input: ExtensionManifestInput): Promise<void> {
  return manifestRegistry.contribute(input);
}

export function registerExtensionReplacingPlaceholder(
  manifest: IExtensionManifest,
  options?: { readmePath?: string },
): Promise<RegisterLocalProcessExtensionResult> {
  return manifestRegistry.registerReplacingPlaceholder(manifest, options);
}
