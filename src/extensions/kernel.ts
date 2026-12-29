import type * as vscodeType from "vscode";

import { getService } from "@codingame/monaco-vscode-api";
import { getBuiltinExtensions } from "@codingame/monaco-vscode-api/extensions";
import { servicesInitialized } from "@codingame/monaco-vscode-api/lifecycle";
import { IExtensionService } from "@codingame/monaco-vscode-api/vscode/vs/workbench/services/extensions/common/extensions.service";
import { IWorkbenchExtensionEnablementService } from "@codingame/monaco-vscode-api/vscode/vs/workbench/services/extensionManagement/common/extensionManagement.service";
import { IExtensionsWorkbenchService } from "@codingame/monaco-vscode-api/vscode/vs/workbench/contrib/extensions/common/extensions.service";
import { ISecretStorageService } from "@codingame/monaco-vscode-api/vscode/vs/platform/secrets/common/secrets.service";
import type { ILocalExtension } from "@codingame/monaco-vscode-api/vscode/vs/platform/extensionManagement/common/extensionManagement";
import { URI } from "@codingame/monaco-vscode-api/vscode/vs/base/common/uri";
import {
  ExtensionType,
  TargetPlatform,
} from "@codingame/monaco-vscode-api/vscode/vs/platform/extensions/common/extensions";
import type { IExtension } from "@codingame/monaco-vscode-api/vscode/vs/platform/extensions/common/extensions";

import type {
  ExtensionContext,
  IdeExtension,
  IdeExtensionHttp,
  IdeExtensionSecretStore,
} from "./api.js";
import {
  extensionId,
  manifestRegistry,
  type ExtensionManifestIdentity,
  type LocalExtensionApiHandle,
} from "./manifest.js";
import { withExtensionIcon } from "./icons.js";
import { EXTENSION_README_PATH } from "./shared/readme.js";
import { createProxiedFetch } from "./proxy/service.js";
import { isProxyConfigured, readProxySettings } from "./proxy/settings.js";
import { saveAllBeforeReload } from "../workspace/saveAll.js";

export type ExtensionDefinition = ExtensionManifestIdentity & {
  /** Registry key; also the extension module's `id`. */
  id: string;

  /** Lazily import the extension module. */
  load: () => Promise<{ default: IdeExtension }>;

  /** Advertise the bundled README in the Extensions view. */
  readme?: boolean;

  /** Per-extension activation timeout in milliseconds (0 disables). */
  activationTimeoutMs?: number;
};

export type ExtensionKernelOptions = {
  definitions: readonly ExtensionDefinition[];
  readmes?: Record<string, string>;
  /** Default timeout for a single extension's activate() call (0 disables). */
  defaultActivationTimeoutMs?: number;
};

export type ActivateExtensionsOptions = {
  vscode: typeof vscodeType;
  workspaceRootUri: vscodeType.Uri;
  workspaceDirectoryHandle?: FileSystemDirectoryHandle;
};

export type ExtensionActivationStatus = "activated" | "disabled" | "failed" | "timed-out";

export type ExtensionActivationResult = {
  key: string;
  fullId: string;
  status: ExtensionActivationStatus;
  durationMs: number;
  error?: string;
};

const DEFAULT_ACTIVATION_TIMEOUT_MS = 30_000;
const ACTIVATION_TIMED_OUT = Symbol("activation-timed-out");

function identityOf(definition: ExtensionDefinition): ExtensionManifestIdentity {
  return {
    publisher: definition.publisher,
    name: definition.name,
    displayName: definition.displayName,
    description: definition.description,
  };
}

/*
 * Minimal local-extension shape for enablement checks. We deliberately do not
 * wait for the management service to scan installed extensions: that scan can
 * be slow (or never complete in some sandboxed environments), and enablement
 * only needs the identifier, manifest, location and type.
 */
function placeholderExtension(identity: ExtensionManifestIdentity, id: string): ILocalExtension {
  const extensionFullId = extensionId(identity);
  const manifest = withExtensionIcon(
    {
      name: identity.name,
      publisher: identity.publisher,
      version: "0.1.0",
      engines: {
        vscode: "*",
      },
      displayName: identity.displayName,
      description: identity.description,
    },
    id,
  );

  return {
    identifier: { id: extensionFullId },
    manifest,
    location: URI.from({
      scheme: "extension-file",
      authority: extensionFullId,
      path: "/extension",
    }),
    type: ExtensionType.User,
    isBuiltin: true,
    isValid: true,
    validations: [],
  } as unknown as ILocalExtension;
}

/*
 * Minimal scan entry for the extension management service.
 *
 * `isBuiltin: false` is deliberate: the default "Installed" view hides
 * built-in extensions unless the extension host is running them. Our in-house
 * extensions are activated manually, so a built-in entry would never appear
 * in that list.
 */
function placeholderScanEntry(identity: ExtensionManifestIdentity, id: string): IExtension {
  const extensionFullId = extensionId(identity);
  const location = URI.from({
    scheme: "extension-file",
    authority: extensionFullId,
    path: "/extension",
  });
  const manifest = withExtensionIcon(
    {
      name: identity.name,
      publisher: identity.publisher,
      version: "0.1.0",
      engines: {
        vscode: "*",
      },
      displayName: identity.displayName,
      description: identity.description,
    },
    id,
  );

  return {
    manifest,
    type: ExtensionType.User,
    isBuiltin: false,
    identifier: { id: extensionFullId },
    location,
    readmeUrl: URI.joinPath(location, EXTENSION_README_PATH),
    targetPlatform: TargetPlatform.WEB,
    isValid: true,
    validations: [],
    preRelease: false,
  } as unknown as IExtension;
}

function createHttpProxy(
  vscode: typeof vscodeType,
  workspaceRootUri: vscodeType.Uri,
): IdeExtensionHttp {
  /*
   * ExtensionHost fetch facade. Auth injection can land here later; for now
   * it optionally routes cross-origin requests through the shared proxy.
   */
  return (input, init) => {
    const { proxyUrl, useForExtensions } = readProxySettings(vscode, workspaceRootUri);

    if (!useForExtensions || !isProxyConfigured(proxyUrl)) {
      return fetch(input, init);
    }

    return createProxiedFetch(proxyUrl)(input, init);
  };
}

/*
 * The kernel runs after the local extension host is initialized, where the
 * secret storage service override provides `ISecretStorageService`. In-house
 * extensions get a small namespaced facade over it; `vscode.secrets` is not
 * part of the public API (only `ExtensionContext.secrets` is), so resolve the
 * service directly instead of reading it off the `vscode` namespace.
 */
async function createSecretStore(id: string): Promise<IdeExtensionSecretStore> {
  const secrets = await getService(ISecretStorageService);

  return {
    get: (key) => secrets.get(`${id}.${key}`),

    set: async (key, value) => {
      await secrets.set(`${id}.${key}`, value);
    },

    remove: (key) => secrets.delete(`${id}.${key}`),
  };
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  if (ms <= 0) {
    return promise;
  }

  return new Promise<T>((resolve, reject) => {
    const timer = window.setTimeout(() => reject(new Error(`${label} timed out`)), ms);

    promise.then(
      (value) => {
        window.clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        window.clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function safeDispose(disposable: { dispose(): unknown } | undefined): void {
  if (disposable == null) {
    return;
  }

  try {
    disposable.dispose();
  } catch (error) {
    console.error("[Dataverse IDE] Extension dispose failed:", error);
  }
}

/*
 * Owns the in-house extension lifecycle:
 *
 * - register minimal placeholder manifests before the workbench starts
 * - check enablement and lazily load/activate each extension in order
 * - bound activation with a timeout and isolate failures so one extension
 *   cannot block or break the others
 * - report failures in a dedicated output channel and a single notification
 * - dispose extension resources, output channels and listeners together
 */
export class ExtensionKernel {
  private readonly definitions: readonly ExtensionDefinition[];
  private readonly readmes: Record<string, string>;
  private readonly defaultActivationTimeoutMs: number;
  private readonly results: ExtensionActivationResult[] = [];
  private readonly disposables: Array<{ dispose(): unknown }> = [];
  private readonly extensionOutputChannels: vscodeType.OutputChannel[] = [];
  private hostOutputChannel: vscodeType.OutputChannel | undefined;
  private disposed = false;
  private activatedOptions: ActivateExtensionsOptions | undefined;

  constructor(options: ExtensionKernelOptions) {
    this.definitions = options.definitions;
    this.readmes = options.readmes ?? {};
    this.defaultActivationTimeoutMs =
      options.defaultActivationTimeoutMs ?? DEFAULT_ACTIVATION_TIMEOUT_MS;
  }

  getStatuses(): readonly ExtensionActivationResult[] {
    return this.results;
  }

  private log(line: string): void {
    this.hostOutputChannel?.appendLine(line);
  }

  private appendFailure(error: unknown): void {
    if (error instanceof Error) {
      this.log(`    ${error.message}`);

      if (error.stack != null) {
        this.log(error.stack);
      }
    } else {
      this.log(`    ${String(error)}`);
    }
  }

  /*
   * Register a minimal manifest for every extension before the workbench
   * initializes. `registerExtension` only adds to the built-in extension list
   * in that phase, which is what the Extensions view scans. The real manifest
   * replaces the placeholder when the extension activates.
   */
  registerPlaceholders(): void {
    const builtinsBefore = getBuiltinExtensions().length;

    console.info(
      "[Dataverse IDE] Built-in extensions before placeholders:",
      builtinsBefore,
      "servicesInitialized:",
      servicesInitialized,
    );

    for (const definition of this.definitions) {
      const identity = identityOf(definition);
      const key = definition.id;
      const readme = this.readmes[key];

      manifestRegistry.registerPlaceholder({
        key,
        identity,
        readme: definition.readme === false ? undefined : readme,
      });

      const id = extensionId(identity);
      const builtins = getBuiltinExtensions();
      const entry = builtins.find((extension) => extension.identifier.id.toLowerCase() === id);

      if (entry != null) {
        const mutable = entry as unknown as {
          isBuiltin: boolean;
          type: ExtensionType;
        };

        mutable.isBuiltin = false;
        mutable.type = ExtensionType.User;
      } else {
        builtins.push(placeholderScanEntry(identity, key));
      }
    }

    console.info(
      "[Dataverse IDE] Built-in extensions after placeholders:",
      getBuiltinExtensions().length,
    );
  }

  private reportRegistryDiagnostics(vscode: typeof vscodeType): void {
    /*
     * Diagnostic only: the built-in Extensions view can render empty when the
     * management service scan never settles. Do not block activation on it.
     */
    void (async () => {
      try {
        const extensionService = await getService(IExtensionService);
        await withTimeout(extensionService.whenInstalledExtensionsRegistered(), 5000, "registry");
        console.info(
          "[Dataverse IDE] Extension registry ready:",
          extensionService.extensions.length,
        );
      } catch (error) {
        console.warn("[Dataverse IDE] Extension registry did not become ready:", error);
      }
    })();

    void (async () => {
      try {
        const extensionsWorkbench = await getService(IExtensionsWorkbenchService);
        await withTimeout(extensionsWorkbench.whenInitialized, 5000, "view initialization");
        console.info(
          "[Dataverse IDE] Extensions view entries:",
          extensionsWorkbench.local.map(
            (extension) =>
              `${extension.identifier.id}${extension.local?.isBuiltin ? " (built-in)" : ""}`,
          ),
        );
      } catch (error) {
        console.warn("[Dataverse IDE] Extensions view initialization failed:", error);

        try {
          const extensionsWorkbench = await getService(IExtensionsWorkbenchService);
          const local = await withTimeout(extensionsWorkbench.queryLocal(), 5000, "view retry");

          console.info(
            "[Dataverse IDE] Extensions view retry entries:",
            local.map((extension) => extension.identifier.id),
          );
        } catch (retryError) {
          console.warn("[Dataverse IDE] Extensions view retry failed:", retryError);
        }
      }
    })();
  }

  private record(
    definition: ExtensionDefinition,
    status: ExtensionActivationStatus,
    durationMs: number,
    error?: unknown,
  ): void {
    const identity = identityOf(definition);
    const result: ExtensionActivationResult = {
      key: definition.id,
      fullId: extensionId(identity),
      status,
      durationMs,
      ...(error === undefined ? {} : { error: errorMessage(error) }),
    };

    this.results.push(result);

    const suffix = error === undefined ? "" : `: ${errorMessage(error)}`;

    this.log(`[extension-host] ${definition.id}: ${status} (${Math.round(durationMs)}ms)${suffix}`);
  }

  private async activateOne(
    definition: ExtensionDefinition,
    options: ActivateExtensionsOptions,
  ): Promise<{ disposable?: { dispose(): unknown } }> {
    const identity = identityOf(definition);
    const outputChannel = options.vscode.window.createOutputChannel(
      `Dataverse IDE: ${definition.id}`,
    );

    this.extensionOutputChannels.push(outputChannel);

    const module = await definition.load();
    let extensionVscode = options.vscode;
    const apiHandle: LocalExtensionApiHandle | undefined = manifestRegistry.getPlaceholderApiHandle(
      definition.id,
    );

    if (apiHandle != null) {
      try {
        extensionVscode = await apiHandle.getApi();
      } catch (error) {
        console.warn(
          `[Dataverse IDE] Could not create the extension API for "${definition.id}"; using the shared API.`,
          error,
        );
      }
    }

    const context: ExtensionContext = {
      id: definition.id,
      fullId: extensionId(identity),
      vscode: extensionVscode,
      workspaceRootUri: options.workspaceRootUri,
      workspaceDirectoryHandle: options.workspaceDirectoryHandle,
      outputChannel,
      secrets: await createSecretStore(definition.id),
      http: createHttpProxy(options.vscode, options.workspaceRootUri),
    };

    const disposable = await module.default.activate(context);

    return disposable == null ? {} : { disposable };
  }

  private async activateWithTimeout(
    definition: ExtensionDefinition,
    options: ActivateExtensionsOptions,
    timeoutMs: number,
  ): Promise<{ disposable?: { dispose(): unknown } } | typeof ACTIVATION_TIMED_OUT> {
    if (timeoutMs <= 0) {
      return this.activateOne(definition, options);
    }

    let timedOut = false;
    let settled = false;

    return new Promise((resolve, reject) => {
      const timer = window.setTimeout(() => {
        timedOut = true;
        settled = true;
        resolve(ACTIVATION_TIMED_OUT);
      }, timeoutMs);

      this.activateOne(definition, options).then(
        (result) => {
          if (timedOut) {
            /*
             * The extension kept running after we reported the timeout.
             * Dispose any late result so it does not leak when the kernel
             * goes away.
             */
            safeDispose(result.disposable);
            this.log(
              `[extension-host] ${definition.id}: activation finished after timeout; result disposed.`,
            );
            return;
          }

          if (settled) {
            return;
          }

          settled = true;
          window.clearTimeout(timer);
          resolve(result);
        },
        (error) => {
          if (timedOut) {
            this.log(
              `[extension-host] ${definition.id}: activation failed after timeout: ${errorMessage(error)}`,
            );
            return;
          }

          if (settled) {
            return;
          }

          settled = true;
          window.clearTimeout(timer);
          reject(error);
        },
      );
    });
  }

  async activateAll(options: ActivateExtensionsOptions): Promise<vscodeType.Disposable> {
    if (this.activatedOptions != null) {
      throw new Error("Extension kernel has already been activated.");
    }

    this.activatedOptions = options;
    this.hostOutputChannel = options.vscode.window.createOutputChannel(
      "Dataverse IDE: Extension Host",
    );

    console.info("[Dataverse IDE] Resolving extension enablement.");

    let enablementService: IWorkbenchExtensionEnablementService | undefined;

    try {
      enablementService = await getService(IWorkbenchExtensionEnablementService);
    } catch (error) {
      /*
       * Extension enablement is optional: if it is unavailable, keep the old
       * behavior and activate everything.
       */
      console.warn(
        "[Dataverse IDE] Extension enablement is unavailable; activating all extensions.",
        error,
      );
    }

    const inHouseExtensionIds = new Set(
      this.definitions.map((definition) => extensionId(identityOf(definition))),
    );

    this.reportRegistryDiagnostics(options.vscode);

    console.info("[Dataverse IDE] Activating extensions.");
    this.log(`[extension-host] activating ${this.definitions.length} extension(s).`);

    for (const definition of this.definitions) {
      if (this.disposed) {
        break;
      }

      const key = definition.id;
      const identity = identityOf(definition);

      if (enablementService != null) {
        try {
          if (!enablementService.isEnabled(placeholderExtension(identity, key))) {
            console.info(`[Dataverse IDE] Extension "${key}" is disabled.`);
            this.record(definition, "disabled", 0);
            continue;
          }
        } catch (error) {
          console.warn(
            `[Dataverse IDE] Could not read enablement for extension "${key}"; activating it.`,
            error,
          );
        }
      }

      const started = performance.now();
      const timeoutMs = definition.activationTimeoutMs ?? this.defaultActivationTimeoutMs;

      try {
        const outcome = await this.activateWithTimeout(definition, options, timeoutMs);

        if (outcome === ACTIVATION_TIMED_OUT) {
          const error = new Error(`activation timed out after ${Math.round(timeoutMs)}ms`);

          this.record(definition, "timed-out", performance.now() - started, error);
          console.error(`[Dataverse IDE] Extension "${key}" activation timed out.`);
          continue;
        }

        if (outcome.disposable != null) {
          this.disposables.push(outcome.disposable);
        }

        this.record(definition, "activated", performance.now() - started);
        console.info(`[Dataverse IDE] Extension "${key}" activated.`);
      } catch (error) {
        console.error(`[Dataverse IDE] Extension "${key}" failed to activate:`, error);
        this.record(definition, "failed", performance.now() - started, error);
        this.appendFailure(error);
      }
    }

    if (enablementService != null) {
      /*
       * The built-in manager updates VS Code's enablement state, not our
       * manual activation loop. Prompt a reload so the new state takes effect.
       */
      this.disposables.push(
        enablementService.onEnablementChanged((extensions) => {
          const changed = extensions.some((extension) =>
            inHouseExtensionIds.has(extension.identifier.id.toLowerCase()),
          );

          if (!changed) {
            return;
          }

          void options.vscode.window
            .showInformationMessage("Reload to apply extension changes.", "Reload")
            .then(async (choice) => {
              if (choice === "Reload" && (await saveAllBeforeReload(options.vscode))) {
                location.reload();
              }
            });
        }),
      );
    }

    const failed = this.results.filter(
      (result) => result.status === "failed" || result.status === "timed-out",
    );

    if (failed.length > 0 && !this.disposed) {
      const names = failed.map((result) => result.key).join(", ");

      this.log(`[extension-host] ${failed.length} extension(s) did not activate: ${names}.`);

      void options.vscode.window
        .showWarningMessage(
          `${failed.length} extension${failed.length === 1 ? "" : "s"} failed to activate: ${names}.`,
          "Show Output",
        )
        .then((choice) => {
          if (choice === "Show Output") {
            this.hostOutputChannel?.show(true);
          }
        });
    }

    return {
      dispose: () => this.dispose(),
    };
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }

    this.disposed = true;

    for (const disposable of this.disposables.splice(0).reverse()) {
      safeDispose(disposable);
    }

    for (const channel of this.extensionOutputChannels.splice(0)) {
      safeDispose(channel);
    }

    safeDispose(this.hostOutputChannel);
    this.hostOutputChannel = undefined;
  }
}
