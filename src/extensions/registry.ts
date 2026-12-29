import type * as vscodeType from "vscode";

import type { IdeExtension } from "./api.js";
import { extensionDefinitions } from "./definitions.js";
import { ExtensionKernel, type ActivateExtensionsOptions } from "./kernel.js";
import { extensionId, type ExtensionManifestIdentity } from "./manifest.js";
import { extensionReadmes } from "./readmes.js";

export { extensionDefinitions };
export { extensionId, type ExtensionManifestIdentity };
export type { ActivateExtensionsOptions };

/*
 * Compatibility view of the extension definitions. New code should use
 * `extensionDefinitions` / the kernel directly; these maps remain for callers
 * that only need metadata (the welcome page, VSIX installer) or lazy loaders.
 */
export const extensionManifests: Record<string, ExtensionManifestIdentity> = Object.fromEntries(
  extensionDefinitions.map((definition) => [
    definition.id,
    {
      publisher: definition.publisher,
      name: definition.name,
      displayName: definition.displayName,
      description: definition.description,
    },
  ]),
);

export const extensionModules: Record<string, () => Promise<{ default: IdeExtension }>> =
  Object.fromEntries(extensionDefinitions.map((definition) => [definition.id, definition.load]));

/** Full `<publisher>.<name>` id for a registry key. */
export function extensionManifestId(key: string): string {
  const identity = extensionManifests[key];

  return identity == null ? key : extensionId(identity);
}

export const extensionKernel = new ExtensionKernel({
  definitions: extensionDefinitions,
  readmes: extensionReadmes,
});

/*
 * Register a minimal manifest for every extension before the workbench
 * initializes. The full manifest replaces the placeholder during activation.
 */
export function registerExtensionPlaceholders(): void {
  extensionKernel.registerPlaceholders();
}

export function activateExtensions(
  options: ActivateExtensionsOptions,
): Promise<vscodeType.Disposable> {
  return extensionKernel.activateAll(options);
}
