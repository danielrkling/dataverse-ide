import type * as vscodeType from "vscode";

import {
  ExtensionHostKind,
  registerExtension,
  type IExtensionManifest,
  type RegisterLocalProcessExtensionResult,
} from "@codingame/monaco-vscode-api/extensions";
import { getService } from "@codingame/monaco-vscode-api";
import { IExtensionService } from "@codingame/monaco-vscode-api/vscode/vs/workbench/services/extensions/common/extensions.service";

import { registerExtensionIcon, withExtensionIcon } from "./icons.js";
import { registerFileUrlOnce } from "./shared/fileUrls.js";
import { EXTENSION_README_PATH, registerExtensionReadme } from "./shared/readme.js";

export type ExtensionManifestIdentity = {
  publisher: string;
  name: string;
  displayName: string;
  description: string;
};

export function extensionId(identity: ExtensionManifestIdentity): string {
  return `${identity.publisher}.${identity.name}`.toLowerCase();
}

export type ConfigurationContribution = {
  title: string;
  properties: Record<string, unknown>;
};

export type MenuContribution =
  | {
      /** Menu id, e.g. "explorer/context". */
      menu: string;
      command: string;
      /** e.g. "navigation@60". */
      group?: string;
      /** Optional clause, e.g. "resourceExtname == .html". */
      when?: string;
    }
  | {
      /** Menu id, e.g. "view/item/context". */
      menu: string;
      submenu: string;
      group?: string;
      when?: string;
    };

export type SubmenuContribution = {
  id: string;
  label: string;
  icon?: string;
};

export type KeybindingContribution = {
  command: string;
  key: string;
  mac?: string;
  linux?: string;
  win?: string;
  when?: string;
};

export type LanguageModelChatProviderContribution = {
  vendor: string;
  displayName: string;
  configuration?: unknown;
  when?: string;
};

export type ViewContribution = {
  containerId: string;
  containerTitle: string;
  icon?: string;
  views: { id: string; name: string }[];
};

export type ExtensionManifestInput = {
  id: string;
  displayName: string;
  description: string;
  commands: {
    command: string;
    title: string;
    icon?: string;
  }[];
  keybindings?: KeybindingContribution[];
  views?: ViewContribution;
  configuration?: ConfigurationContribution;
  menus?: MenuContribution[];
  submenus?: SubmenuContribution[];
  languageModelChatProviders?: LanguageModelChatProviderContribution[];
  /** Advertise the extension's README.md in the Extensions view. */
  readme?: boolean;
};

/*
 * Activity bar icons are rendered as CSS masks (alpha channel only, tinted
 * with the theme foreground color), so the default icon must be a
 * glyph-only SVG with a transparent background - an opaque tile renders as
 * a solid block with no visible glyph.
 */
const DEFAULT_ACTIVITYBAR_ICON =
  "data:image/svg+xml;base64," +
  btoa(
    '<svg width="24" height="24" viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg">' +
      '<path d="M4 7h16v13H4V7Z" fill="none" stroke="#fff" stroke-width="1.8"/>' +
      '<path d="M4 7l3-3h10l3 3" fill="none" stroke="#fff" stroke-width="1.8"/>' +
      "</svg>",
  );

/*
 * Manifest icon strings are resolved as paths relative to the extension
 * location (extension-file://…/extension/<icon>). A data: URI appended to
 * that scheme is blocked by the browser (CORS: unknown scheme), so the
 * manifest references a relative path and the actual URL — here the data
 * URI itself, which fetch() supports — is registered via registerFileUrl.
 *
 * The registered path must be relative (no leading slash): joinPath() with
 * an absolute fragment would replace the extension location's path and
 * diverge from the path the views extension point computes.
 */
export function activitybarIconPath(id: string): string {
  return `${id}-icon.svg`;
}

function buildContributes(input: ExtensionManifestInput): Record<string, unknown> {
  const contributes: Record<string, unknown> = {
    commands: input.commands,
  };

  if (input.keybindings != null && input.keybindings.length > 0) {
    contributes.keybindings = input.keybindings;
  }

  if (input.configuration != null) {
    contributes.configuration = input.configuration;
  }

  if (input.menus != null && input.menus.length > 0) {
    const menus: Record<string, unknown[]> = {};

    for (const entry of input.menus) {
      const placement: Record<string, unknown> =
        "command" in entry
          ? {
              command: entry.command,
            }
          : {
              submenu: entry.submenu,
            };

      if (entry.group != null) {
        placement.group = entry.group;
      }

      if (entry.when != null) {
        placement.when = entry.when;
      }

      (menus[entry.menu] ??= []).push(placement);
    }

    contributes.menus = menus;
  }

  if (input.submenus != null && input.submenus.length > 0) {
    contributes.submenus = input.submenus;
  }

  if (input.languageModelChatProviders != null && input.languageModelChatProviders.length > 0) {
    contributes.languageModelChatProviders = input.languageModelChatProviders;
  }

  if (input.views != null) {
    contributes.viewsContainers = {
      activitybar: [
        {
          id: input.views.containerId,
          title: input.views.containerTitle,
          icon: activitybarIconPath(input.id),
        },
      ],
    };

    contributes.views = {
      [input.views.containerId]: input.views.views.map((view) => ({
        ...view,
        type: "tree",
      })),
    };
  }

  return contributes;
}

export function buildExtensionManifest(input: ExtensionManifestInput): IExtensionManifest {
  return withExtensionIcon(
    {
      name: `dataverse-ide-${input.id}`,
      publisher: "dataverse-ide",
      version: "0.1.0",
      engines: {
        vscode: "*",
      },
      displayName: input.displayName,
      description: input.description,
      contributes: buildContributes(input) as IExtensionManifest["contributes"],
    },
    input.id,
  );
}

export type LocalExtensionApiHandle = {
  getApi(): Promise<typeof vscodeType>;
};

type ExtensionServiceWithDelta = IExtensionService & {
  deltaExtensions?: (toAdd: readonly unknown[], toRemove: readonly string[]) => Promise<void>;
};

async function removeExtensionFromRegistry(id: string): Promise<void> {
  const extensionService = (await getService(IExtensionService)) as ExtensionServiceWithDelta;

  if (extensionService.deltaExtensions != null) {
    await extensionService.deltaExtensions([], [id]);
  }
}

/*
 * Owns all extension manifest registration:
 *
 * - Minimal placeholder manifests registered before the workbench starts so
 *   the Extensions view can list and enable/disable in-house extensions.
 * - Replacing a placeholder with the full manifest once the extension
 *   activates (or registering a manifest that never had a placeholder).
 * - Serializing registrations so concurrent activation cannot interleave the
 *   remove/add deltas for different extensions.
 */
export class ManifestRegistry {
  private readonly pendingPlaceholderIds = new Set<string>();
  private readonly placeholderApiHandles = new Map<string, LocalExtensionApiHandle>();
  private registrationQueue: Promise<void> = Promise.resolve();

  markPlaceholder(id: string): void {
    this.pendingPlaceholderIds.add(id.toLowerCase());
  }

  consumePlaceholder(id: string): boolean {
    return this.pendingPlaceholderIds.delete(id.toLowerCase());
  }

  setPlaceholderApiHandle(key: string, handle: LocalExtensionApiHandle): void {
    this.placeholderApiHandles.set(key, handle);
  }

  getPlaceholderApiHandle(key: string): LocalExtensionApiHandle | undefined {
    return this.placeholderApiHandles.get(key);
  }

  registerPlaceholder(input: {
    key: string;
    identity: ExtensionManifestIdentity;
    readme?: string;
  }): RegisterLocalProcessExtensionResult {
    const manifest: IExtensionManifest = withExtensionIcon(
      {
        name: input.identity.name,
        publisher: input.identity.publisher,
        version: "0.1.0",
        engines: {
          vscode: "*",
        },
        displayName: input.identity.displayName,
        description: input.identity.description,
      },
      input.key,
    );

    this.markPlaceholder(extensionId(input.identity));

    const registered = registerExtension(manifest, ExtensionHostKind.LocalProcess, {
      readmePath: input.readme != null ? EXTENSION_README_PATH : undefined,
    });

    this.setPlaceholderApiHandle(input.key, registered);

    const { registerFileUrl } = registered;
    registerExtensionIcon(input.key, registerFileUrl);

    if (input.readme != null) {
      registerExtensionReadme(registerFileUrl, input.readme);
    }

    return registered;
  }

  private async enqueue<T>(task: () => Promise<T>): Promise<T> {
    const previous = this.registrationQueue;
    let release!: () => void;

    this.registrationQueue = new Promise<void>((resolve) => {
      release = resolve;
    });

    await previous;

    try {
      return await task();
    } finally {
      release();
    }
  }

  /*
   * Replace the minimal manifest registered at boot with the full one. Without
   * this the extension service would reject the second manifest because an
   * extension with the same id already exists.
   */
  async registerReplacingPlaceholder(
    manifest: IExtensionManifest,
    options?: { readmePath?: string },
  ): Promise<RegisterLocalProcessExtensionResult> {
    const id = `${manifest.publisher}.${manifest.name}`;

    return this.enqueue(async () => {
      if (this.consumePlaceholder(id)) {
        await removeExtensionFromRegistry(id);
      }

      return registerExtension(manifest, ExtensionHostKind.LocalProcess, options);
    });
  }

  async contribute(input: ExtensionManifestInput): Promise<void> {
    const manifest = buildExtensionManifest(input);

    const { getApi, registerFileUrl } = await this.registerReplacingPlaceholder(
      manifest,
      input.readme === true ? { readmePath: EXTENSION_README_PATH } : undefined,
    );

    if (input.views != null) {
      registerFileUrlOnce(
        registerFileUrl,
        activitybarIconPath(input.id),
        input.views.icon ?? DEFAULT_ACTIVITYBAR_ICON,
      );
    }

    registerExtensionIcon(input.id, registerFileUrl);

    // Force the extension api to initialize so contributions are picked up.
    await getApi();
  }
}

export const manifestRegistry = new ManifestRegistry();
