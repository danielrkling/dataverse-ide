import { ExtensionHostKind, registerExtension } from "@codingame/monaco-vscode-api/extensions";

import type * as vscodeType from "vscode";

import {
  configFilePath,
  ensureWebResourcesConfig,
  LEGACY_CONFIG_FILE_NAME,
  readResolvedDataverseConfig,
  updateDataverseConfig,
  type DataverseConfig,
} from "./config.js";

import { configFilePathFor, type ConfigPathOptions } from "../shared/configPath.js";

import { DataverseWebResourceClient, type DataverseWebResource } from "./webResourceClient.js";
import { DataverseMetadataClient } from "./metadataClient.js";
import {
  DATAVERSE_SCHEMA_FILE_NAME,
  DATAVERSE_SCHEMA_PATH_SETTING,
  normalizePrefix,
  parseDataverseSchema,
  resolveDataverseSchema,
  type ResolvedSchema,
} from "./schema.js";
import { buildSchemaPlan, formatSchemaPlan, type SchemaPlan } from "./schemaPlan.js";
import { applySchemaPlan } from "./provisioner.js";

import { DataverseSolutionClient } from "./solution/client.js";
import type { DataverseSolutionInfo, SolutionConfig } from "./solution/types.js";
import {
  readSolutionConfig,
  relativePathFromUri,
  solutionConfigPath,
  solutionFolderUri,
  SOLUTION_CONFIG_FILE_NAME,
  SOLUTION_LOCAL_FILE_NAME,
  SOLUTION_LOCAL_PATH_SETTING,
  SOLUTION_PATH_SETTING,
  updateSolutionConfig,
  writeSolutionConfig,
} from "./solution/config.js";
import { slugify } from "./solution/pure.js";
import {
  formatApplyResult,
  formatSolutionPlan,
  formatSolutionValidation,
  runSolution,
  solutionScaffoldConfig,
  validateSolutionInputs,
} from "./solution/orchestrator.js";
import { pullSolution } from "./solution/pull.js";
import { scaffoldSolution } from "./solution/scaffold.js";
import { readManifest } from "./solution/manifest.js";

import { createGlobMatcher, scanGlob } from "../shared/glob.js";

import { registerDataverseTerminalCommands } from "./terminal.js";

export type DataverseUploadController = {
  dispose: () => void;
};

type UploadSettings = DataverseConfig;

type UploadSummary = {
  files: number;
  uploaded: number;
  failures: string[];
};

const SCHEMA_PATH_OPTIONS: ConfigPathOptions = {
  section: "dataverseIde.dataverse",
  defaultPath: DATAVERSE_SCHEMA_FILE_NAME,
  settingKey: DATAVERSE_SCHEMA_PATH_SETTING,
};

const DEFAULT_INCLUDE_PATTERN = "**/*";

/*
 * `vscode.workspace.findFiles()` is backed by the browser search provider in
 * this build. Its file search ignores the include glob (and the search
 * folder), so it returns every cached workspace file regardless of the
 * dataverse/web-resources.json "files" option. Walk the upload root through
 * workspace.fs and apply the configured globs ourselves so uploads and watch
 * mode honour `files`/`exclude`.
 */
const MAX_SCANNED_DIRECTORIES = 20000;

/* VCS/internal folders are never web resources, even for the default pattern. */
const SKIPPED_DIRECTORY_NAMES = new Set([".git", "_git", ".ide-build"]);

function normalizeGlobPattern(pattern: string): string {
  const normalized = pattern
    .trim()
    .replaceAll("\\", "/")
    .replace(/^(?:\.\/)+/, "")
    .replace(/^\/+/, "");

  /* Upload globs are relative to uploadRoot; never let them escape it. */
  return normalized.split("/").includes("..") ? "" : normalized;
}

function configuredGlobPatterns(patterns: string[], fallback?: string): string[] {
  const normalized = patterns.map(normalizeGlobPattern).filter((pattern) => pattern.length > 0);

  if (normalized.length > 0) {
    return normalized;
  }

  return fallback == null ? [] : [fallback];
}

function createUploadPatternMatcher(settings: UploadSettings): (relativePath: string) => boolean {
  const includeMatchers = configuredGlobPatterns(settings.files, DEFAULT_INCLUDE_PATTERN).map(
    (pattern) => createGlobMatcher(pattern),
  );

  const excludeMatchers = configuredGlobPatterns(settings.exclude).map((pattern) =>
    createGlobMatcher(pattern),
  );

  return (relativePath: string): boolean =>
    includeMatchers.some((matches) => matches(relativePath)) &&
    !excludeMatchers.some((matches) => matches(relativePath));
}

// Longest literal directory prefix of a glob. Traversal starts there, so a
// pattern rooted at a subfolder only scans that subfolder.
function globTraversalBaseSegments(pattern: string): string[] {
  const scanned = scanGlob(pattern);
  const segments = (scanned.isGlob ? scanned.base : pattern.split("/").slice(0, -1).join("/"))
    .split("/")
    .filter((segment) => segment.length > 0);

  return segments;
}

async function getConfiguredUploadFiles(
  vscode: typeof vscodeType,
  workspaceRootUri: vscodeType.Uri,
  settings: UploadSettings,
): Promise<vscodeType.Uri[]> {
  const uploadRootUri =
    settings.uploadRoot.length === 0
      ? workspaceRootUri
      : vscode.Uri.joinPath(workspaceRootUri, ...settings.uploadRoot.split("/"));

  const includePatterns = configuredGlobPatterns(settings.files, DEFAULT_INCLUDE_PATTERN);

  /*
   * Dependencies are not web resources. Skip node_modules unless a configured
   * pattern names it explicitly.
   */
  const skipNodeModules = !includePatterns.some((pattern) =>
    pattern.split("/").includes("node_modules"),
  );

  const shouldSkipDirectory = (name: string): boolean => {
    const lowerName = name.toLowerCase();

    return (
      SKIPPED_DIRECTORY_NAMES.has(lowerName) || (lowerName === "node_modules" && skipNodeModules)
    );
  };

  const matchesConfiguredPatterns = createUploadPatternMatcher(settings);

  const matched = new Map<string, vscodeType.Uri>();
  const visitedDirectories = new Set<string>();
  let scannedDirectories = 0;

  for (const pattern of includePatterns) {
    const baseUri = vscode.Uri.joinPath(uploadRootUri, ...globTraversalBaseSegments(pattern));
    const pending: vscodeType.Uri[] = [baseUri];

    while (pending.length > 0 && scannedDirectories < MAX_SCANNED_DIRECTORIES) {
      const current = pending.pop()!;
      const key = current.toString();

      if (visitedDirectories.has(key)) {
        continue;
      }

      visitedDirectories.add(key);
      scannedDirectories++;

      let entries: Array<[string, vscodeType.FileType]>;

      try {
        entries = await vscode.workspace.fs.readDirectory(current);
      } catch {
        continue;
      }

      for (const [name, type] of entries) {
        const childUri = vscode.Uri.joinPath(current, name);

        if ((type & vscode.FileType.Directory) !== 0) {
          if (!shouldSkipDirectory(name)) {
            pending.push(childUri);
          }

          continue;
        }

        if ((type & vscode.FileType.File) === 0) {
          continue;
        }

        const relativePath = getRelativePath(uploadRootUri, childUri);

        if (matchesConfiguredPatterns(relativePath)) {
          matched.set(childUri.toString(), childUri);
        }
      }
    }
  }

  return [...matched.values()].sort((left, right) =>
    getRelativePath(uploadRootUri, left).localeCompare(getRelativePath(uploadRootUri, right)),
  );
}

async function getSettings(
  vscode: typeof vscodeType,
  workspaceRootUri: vscodeType.Uri,
): Promise<UploadSettings> {
  const settings = (await readResolvedDataverseConfig(vscode, workspaceRootUri)).config;

  const prefix = settings.prefix;

  if (prefix.length === 0) {
    throw new Error('Set "prefix" in dataverse/web-resources.json before uploading.');
  }

  if (prefix.length < 3 || prefix.indexOf("_") < 2 || prefix.endsWith("/")) {
    throw new Error(
      '"prefix" in dataverse/web-resources.json must contain an underscore somewhere after its first two characters. Example: new_.',
    );
  }

  if (
    settings.uploadRoot === ".." ||
    settings.uploadRoot.startsWith("../") ||
    settings.uploadRoot.includes("/../")
  ) {
    throw new Error(
      '"uploadRoot" in dataverse/web-resources.json cannot contain path traversal values.',
    );
  }

  return settings;
}

function buildWebResourceName(settings: UploadSettings, relativePath: string): string {
  const normalizedPath = relativePath.replaceAll("\\", "/").replace(/^\/+/, "");

  return `${settings.prefix}/${normalizedPath}`;
}

function getRelativePath(rootUri: vscodeType.Uri, resourceUri: vscodeType.Uri): string {
  const rootPath = rootUri.path.replace(/\/+$/, "");
  const resourcePath = resourceUri.path;

  if (!resourcePath.startsWith(`${rootPath}/`)) {
    throw new Error(`"${resourceUri.path}" is outside configured upload root "${rootUri.path}".`);
  }

  return resourcePath.slice(rootPath.length + 1);
}

async function collectFiles(
  vscode: typeof vscodeType,
  uri: vscodeType.Uri,
): Promise<vscodeType.Uri[]> {
  const stat = await vscode.workspace.fs.stat(uri);

  if ((stat.type & vscode.FileType.File) !== 0) {
    return [uri];
  }

  if ((stat.type & vscode.FileType.Directory) === 0) {
    return [];
  }

  const files: vscodeType.Uri[] = [];
  const entries = await vscode.workspace.fs.readDirectory(uri);

  for (const [name, type] of entries) {
    const childUri = vscode.Uri.joinPath(uri, name);

    if ((type & vscode.FileType.File) !== 0) {
      files.push(childUri);
      continue;
    }

    if ((type & vscode.FileType.Directory) !== 0) {
      files.push(...(await collectFiles(vscode, childUri)));
    }
  }

  return files;
}

function toUris(value: unknown): vscodeType.Uri[] {
  if (Array.isArray(value)) {
    return value.filter(
      (candidate): candidate is vscodeType.Uri =>
        typeof candidate === "object" &&
        candidate != null &&
        "scheme" in candidate &&
        "path" in candidate,
    );
  }

  if (typeof value === "object" && value != null && "scheme" in value && "path" in value) {
    return [value as vscodeType.Uri];
  }

  return [];
}

export async function installDataverseUploadExtension(
  workspaceRootUri: vscodeType.Uri,
  extensionId: string,
  outputChannel?: vscodeType.OutputChannel,
): Promise<DataverseUploadController> {
  const { getApi } = registerExtension(
    {
      name: "dataverse-web-resource-upload",
      publisher: "dataverse",
      version: "0.1.0",
      engines: {
        vscode: "*",
      },
      displayName: "Dataverse Web Resource Upload",
      description: "Uploads local workspace files to Dataverse web resources.",

      contributes: {
        configuration: {
          title: "Dataverse Web Resources",

          properties: {
            "dataverseIde.dataverse.configPath": {
              type: "string",
              default: "dataverse/web-resources.json",
              scope: "window",
              description:
                "Workspace-relative path of the optional Dataverse web resource upload settings file.",
            },

            "dataverseIde.dataverse.watchDebounceMs": {
              type: "number",
              default: 300,
              minimum: 100,
              scope: "window",
              description:
                "Milliseconds to wait before batching file changes for Dataverse watch upload.",
            },

            "dataverseIde.dataverse.schemaPath": {
              type: "string",
              default: DATAVERSE_SCHEMA_FILE_NAME,
              scope: "window",
              description:
                "Workspace-relative path of the Dataverse schema provisioning file. Example: config/dataverse.schema.json.",
            },

            "dataverseIde.dataverse.solutionPath": {
              type: "string",
              default: SOLUTION_CONFIG_FILE_NAME,
              scope: "window",
              description:
                "Workspace-relative path of the solution provisioning config. Example: solutions/acme/solution.json.",
            },

            "dataverseIde.dataverse.solutionLocalPath": {
              type: "string",
              default: SOLUTION_LOCAL_FILE_NAME,
              scope: "window",
              description:
                "Workspace-relative path of the local solution overrides file (connection bindings, secrets).",
            },

            "dataverseIde.user.name": {
              type: "string",
              default: "",
              description:
                "IDE user identity full name (populated automatically at startup and by Dataverse: Load User Identity).",
            },

            "dataverseIde.user.email": {
              type: "string",
              default: "",
              description:
                "IDE user identity email address (populated automatically at startup and by Dataverse: Load User Identity).",
            },
          },
        },

        commands: [
          {
            command: "dataverseIde.dataverse.uploadConfiguredFiles",
            title: "Dataverse: Upload Configured Web Resource Folder",
          },
          {
            command: "dataverseIde.dataverse.uploadSelection",
            title: "Dataverse: Upload Selected Files or Folders",
          },
          {
            command: "dataverseIde.dataverse.uploadActiveFile",
            title: "Dataverse: Upload Active File",
          },
          {
            command: "dataverseIde.dataverse.previewSelection",
            title: "Dataverse: Preview Selected HTML Web Resource",
          },
          {
            command: "dataverseIde.dataverse.startWatch",
            title: "Dataverse: Start Watch Upload",
          },
          {
            command: "dataverseIde.dataverse.stopWatch",
            title: "Dataverse: Stop Watch Upload",
          },
          {
            command: "dataverseIde.dataverse.loadUserIdentity",
            title: "Dataverse: Load User Identity",
          },
          {
            command: "dataverseIde.dataverse.openSchema",
            title: "Dataverse: Open Legacy Schema (dataverse.schema.json)",
          },
          {
            command: "dataverseIde.dataverse.previewSchema",
            title: "Dataverse: Preview Schema Plan",
          },
          {
            command: "dataverseIde.dataverse.provisionSchema",
            title: "Dataverse: Provision Schema (Create Only)",
          },
          {
            command: "dataverseIde.dataverse.publishSchema",
            title: "Dataverse: Publish Schema Tables",
          },
          {
            command: "dataverseIde.dataverse.openConfig",
            title: "Dataverse: Open dataverse/web-resources.json",
          },
          {
            command: "dataverseIde.dataverse.openSolution",
            title: "Dataverse: Open dataverse/solution.json",
          },
          {
            command: "dataverseIde.dataverse.initializeSolution",
            title: "Dataverse: Initialize Solution",
          },
          {
            command: "dataverseIde.dataverse.migrateLayout",
            title: "Dataverse: Move Files into dataverse/ Folder",
          },
          {
            command: "dataverseIde.dataverse.selectSolution",
            title: "Dataverse: Select Solution…",
          },
          {
            command: "dataverseIde.dataverse.pullSolution",
            title: "Dataverse: Pull Solution",
          },
          {
            command: "dataverseIde.dataverse.planSolution",
            title: "Dataverse: Plan Solution",
          },
          {
            command: "dataverseIde.dataverse.pushSolution",
            title: "Dataverse: Push Solution",
          },
          {
            command: "dataverseIde.dataverse.pushSolutionComponent",
            title: "Dataverse: Push Solution Component",
          },
          {
            command: "dataverseIde.dataverse.planSolutionComponent",
            title: "Dataverse: Plan Solution Component",
          },
          {
            command: "dataverseIde.dataverse.validateSolution",
            title: "Dataverse: Validate Solution",
          },
          {
            command: "dataverseIde.dataverse.addTable",
            title: "Dataverse: Add Table",
          },
          {
            command: "dataverseIde.dataverse.addRole",
            title: "Dataverse: Add Security Role",
          },
          {
            command: "dataverseIde.dataverse.addFlow",
            title: "Dataverse: Add Cloud Flow",
          },
        ],

        menus: {
          commandPalette: [
            {
              command: "dataverseIde.dataverse.uploadConfiguredFiles",
            },
            {
              command: "dataverseIde.dataverse.uploadSelection",
            },
            {
              command: "dataverseIde.dataverse.uploadActiveFile",
            },
            {
              command: "dataverseIde.dataverse.previewSelection",
            },
            {
              command: "dataverseIde.dataverse.startWatch",
            },
            {
              command: "dataverseIde.dataverse.stopWatch",
            },
            {
              command: "dataverseIde.dataverse.openSchema",
            },
            {
              command: "dataverseIde.dataverse.previewSchema",
            },
            {
              command: "dataverseIde.dataverse.provisionSchema",
            },
            {
              command: "dataverseIde.dataverse.publishSchema",
            },
            {
              command: "dataverseIde.dataverse.openConfig",
            },
            {
              command: "dataverseIde.dataverse.openSolution",
            },
            {
              command: "dataverseIde.dataverse.initializeSolution",
            },
            {
              command: "dataverseIde.dataverse.migrateLayout",
            },
            {
              command: "dataverseIde.dataverse.selectSolution",
            },
            {
              command: "dataverseIde.dataverse.pullSolution",
            },
            {
              command: "dataverseIde.dataverse.planSolution",
            },
            {
              command: "dataverseIde.dataverse.pushSolution",
            },
            {
              command: "dataverseIde.dataverse.pushSolutionComponent",
            },
            {
              command: "dataverseIde.dataverse.planSolutionComponent",
            },
            {
              command: "dataverseIde.dataverse.validateSolution",
            },
            {
              command: "dataverseIde.dataverse.addTable",
            },
            {
              command: "dataverseIde.dataverse.addRole",
            },
            {
              command: "dataverseIde.dataverse.addFlow",
            },
          ],

          "explorer/context": [
            {
              command: "dataverseIde.dataverse.uploadSelection",
              group: "navigation@50",
            },
            {
              command: "dataverseIde.dataverse.previewSelection",
              when: "resourceExtname == .html || resourceExtname == .htm",
              group: "navigation@51",
            },
            {
              command: "dataverseIde.dataverse.planSolutionComponent",
              when: "resourceExtname == .json && (resourcePath =~ /(tables|roles|flows)/ || resourcePath =~ /(environment-variables|connection-references)\\.json$/)",
              group: "navigation@51",
            },
            {
              command: "dataverseIde.dataverse.pushSolutionComponent",
              when: "resourceExtname == .json && (resourcePath =~ /(tables|roles|flows)/ || resourcePath =~ /(environment-variables|connection-references)\\.json$/)",
              group: "navigation@52",
            },
            {
              command: "dataverseIde.dataverse.addTable",
              when: "explorerResourceIsFolder && resourceFilename == tables",
              group: "navigation@53",
            },
            {
              command: "dataverseIde.dataverse.addRole",
              when: "explorerResourceIsFolder && resourceFilename == roles",
              group: "navigation@54",
            },
            {
              command: "dataverseIde.dataverse.addFlow",
              when: "explorerResourceIsFolder && resourceFilename == flows",
              group: "navigation@55",
            },
          ],

          "editor/title": [
            {
              command: "dataverseIde.dataverse.previewSelection",
              when: "resourceExtname == .html || resourceExtname == .htm",
              group: "navigation@50",
            },
          ],
        },
      },
    },
    ExtensionHostKind.LocalProcess,
  );

  const vscode = await getApi();

  /*
   * Reuse the registry-provided channel so the extension reports through the
   * existing "Dataverse IDE: dataverse" output channel instead of adding a
   * second "Dataverse" channel. The fallback keeps standalone callers working.
   */
  const output = outputChannel ?? vscode.window.createOutputChannel("Dataverse IDE: dataverse");

  let fileWatcher: vscodeType.FileSystemWatcher | undefined;
  let saveWatcher: vscodeType.Disposable | undefined;
  let watchTimer: number | undefined;
  let watchUploadInProgress = false;
  let watchRefreshQueued = false;

  /*
   * A Map preserves the URI associated with each changed file while preventing
   * duplicate upload requests during a rapid Vite build.
   */
  const pendingWatchFiles = new Map<string, vscodeType.Uri>();

  /*
   * Publishing is slow (often 20s+) and expensive on the Dataverse server.
   * Watch mode queues uploaded resources and coalesces bursts into one publish
   * after a short idle period instead of blocking every upload batch.
   */
  const PUBLISH_DEBOUNCE_MS = 1500;
  const pendingPublishResources = new Map<string, DataverseWebResource>();
  let publishTimer: number | undefined;
  let publishInProgress = false;
  let manualPublishInProgress = false;
  let publishQueued = false;
  let lastWatchDetail = "";

  const watchStatus = createWatchStatus(vscode, {
    id: "dataverse",
    label: "dataverse",
    busyLabel: () => (publishInProgress || manualPublishInProgress ? "Publishing…" : "Uploading…"),
    isRunning: () => fileWatcher != null,
    isBusy: () => watchUploadInProgress || publishInProgress || manualPublishInProgress,
    detail: () => lastWatchDetail,
    start: () => {
      startWatchUpload();
    },
    stop: () => {
      if (fileWatcher == null) {
        return;
      }

      stopWatchUpload();

      output.appendLine("[watch] Stopped (status bar).");
    },
    showOutput: () => {
      output.show(true);
    },
    openConfig: () => {
      void vscode.commands.executeCommand("dataverseIde.dataverse.openConfig");
    },
    extraItems: () => [
      {
        label: "$(cloud-upload) Upload configured files",
        run: () => {
          void vscode.commands.executeCommand("dataverseIde.dataverse.uploadConfiguredFiles");
        },
      },
    ],
  });

  function createWebResourceClient(settings: UploadSettings): DataverseWebResourceClient {
    return new DataverseWebResourceClient({
      apiBaseUrl: settings.apiBaseUrl,
      solutionUniqueName: settings.solution,
    });
  }

  function schemaFilePath(): vscodeType.Uri {
    return configFilePathFor(vscode, workspaceRootUri, SCHEMA_PATH_OPTIONS);
  }

  async function readSchema(): Promise<{ schema: ResolvedSchema; settings: DataverseConfig }> {
    const settings = (await readResolvedDataverseConfig(vscode, workspaceRootUri)).config;

    let text: string;

    try {
      text = new TextDecoder().decode(await vscode.workspace.fs.readFile(schemaFilePath()));
    } catch {
      throw new Error(
        `No ${DATAVERSE_SCHEMA_FILE_NAME} found. Run "Dataverse: Open dataverse.schema.json" to create one.`,
      );
    }

    const document = parseDataverseSchema(text);

    const schema = resolveDataverseSchema(document, {
      prefix: document.prefix?.trim() || settings.prefix,
      solution: document.solution?.trim() || settings.solution,
    });

    return { schema, settings };
  }

  function createMetadataClient(
    settings: DataverseConfig,
    schema: ResolvedSchema,
  ): DataverseMetadataClient {
    return new DataverseMetadataClient({
      apiBaseUrl: settings.apiBaseUrl,
      solutionUniqueName: schema.solution,
    });
  }

  function apiBaseUrl(settings: DataverseConfig): string {
    return settings.apiBaseUrl?.trim().replace(/\/+$/, "") || window.location.origin;
  }

  async function showSchemaPlan(
    plan: SchemaPlan,
    schema: ResolvedSchema,
    settings: DataverseConfig,
  ): Promise<void> {
    const content = formatSchemaPlan(plan, {
      apiBaseUrl: apiBaseUrl(settings),
      solution: schema.solution,
      prefix: schema.prefix,
    });

    output.appendLine("");
    output.appendLine(content);
    output.show(true);

    try {
      const document = await vscode.workspace.openTextDocument({
        content,
        language: "markdown",
      });

      await vscode.window.showTextDocument(document, { preview: true });
    } catch (error) {
      output.appendLine(
        `Unable to open the plan preview: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  async function publishResources(
    client: DataverseWebResourceClient,
    resources: DataverseWebResource[],
    label: string,
  ): Promise<number> {
    output.appendLine(`${label} ${resources.length} web resource(s)...`);

    const startedAt = Date.now();

    await client.publishWebResources(resources);

    const elapsedMs = Date.now() - startedAt;

    output.appendLine(`Publish completed in ${elapsedMs} ms.`);

    return elapsedMs;
  }

  function enqueueBackgroundPublish(resources: DataverseWebResource[]): void {
    for (const resource of resources) {
      pendingPublishResources.set(resource.webresourceid, resource);
    }

    if (pendingPublishResources.size === 0) {
      return;
    }

    if (publishTimer != null) {
      window.clearTimeout(publishTimer);
    }

    publishTimer = window.setTimeout(() => {
      publishTimer = undefined;

      void flushBackgroundPublish();
    }, PUBLISH_DEBOUNCE_MS);
  }

  async function flushBackgroundPublish(): Promise<void> {
    if (publishInProgress || manualPublishInProgress) {
      publishQueued = true;
      return;
    }

    if (pendingPublishResources.size === 0) {
      return;
    }

    publishInProgress = true;
    lastWatchDetail = `Publishing ${pendingPublishResources.size} web resource(s). Dataverse can take 20+ seconds…`;

    const resources = [...pendingPublishResources.values()];
    pendingPublishResources.clear();
    let failed = false;

    try {
      watchStatus.update();

      const settings = await getSettings(vscode, workspaceRootUri);

      if (!settings.publishAfterUpload) {
        output.appendLine("[watch] publishAfterUpload is disabled; skipping publish.");
        lastWatchDetail = "Publish skipped: publishAfterUpload is disabled.";

        return;
      }

      const elapsedMs = await publishResources(
        createWebResourceClient(settings),
        resources,
        "[watch] Publishing",
      );

      lastWatchDetail = `Published ${resources.length} web resource(s) in ${(
        elapsedMs / 1000
      ).toFixed(1)}s.`;
    } catch (error) {
      failed = true;

      const message = error instanceof Error ? error.message : String(error);

      lastWatchDetail = `Publish failed: ${message}`;

      output.appendLine(`[watch] Publish failed: ${message}`);

      void vscode.window.showErrorMessage(
        `Dataverse publish failed: ${message}. It will be retried with the next watch upload.`,
      );
    } finally {
      publishInProgress = false;
      watchStatus.update();

      /*
       * Keep failed resources for the next upload trigger instead of retrying
       * in a tight loop. New changes made during the publish are picked up by
       * the normal debounce path.
       */
      if (failed) {
        for (const resource of resources) {
          pendingPublishResources.set(resource.webresourceid, resource);
        }

        publishQueued = false;
      } else if (publishQueued || pendingPublishResources.size > 0) {
        publishQueued = false;

        enqueueBackgroundPublish([]);
      }
    }
  }

  async function uploadFiles(
    selectedUris: vscodeType.Uri[],
    options: {
      backgroundPublish?: boolean;
      clearOutput?: boolean;
      showProgress?: boolean;
      showOutput?: boolean;
      silent?: boolean;
    } = {},
  ): Promise<UploadSummary> {
    const settings = await getSettings(vscode, workspaceRootUri);

    const uploadRootUri =
      settings.uploadRoot.length === 0
        ? workspaceRootUri
        : vscode.Uri.joinPath(workspaceRootUri, ...settings.uploadRoot.split("/"));

    const files = [
      ...new Map(
        (await Promise.all(selectedUris.map((uri) => collectFiles(vscode, uri))))
          .flat()
          .map((uri) => [uri.toString(), uri]),
      ).values(),
    ];

    if (files.length === 0) {
      if (options.silent !== true) {
        void vscode.window.showWarningMessage("No files were selected for Dataverse upload.");
      }

      return { files: 0, uploaded: 0, failures: [] };
    }

    const client = createWebResourceClient(settings);

    const uploaded: DataverseWebResource[] = [];
    const failures: string[] = [];

    if (options.clearOutput !== false) {
      output.clear();
    }

    /*
     * Watch mode logs to the channel without revealing it, so background
     * uploads do not steal focus from the editor on every file change.
     */
    if (options.showOutput !== false) {
      output.show(true);
    }

    const uploadBatch = async (
      progress?: vscodeType.Progress<{ message?: string; increment?: number }>,
    ): Promise<void> => {
      for (let index = 0; index < files.length; index += 1) {
        const fileUri = files[index];

        try {
          const relativePath = getRelativePath(uploadRootUri, fileUri);

          const resourceName = buildWebResourceName(settings, relativePath);

          progress?.report({
            increment: 100 / files.length,
            message: `${index + 1}/${files.length}: ${relativePath}`,
          });

          output.appendLine(`Uploading ${relativePath} -> ${resourceName}`);

          const content = await vscode.workspace.fs.readFile(fileUri);

          const resource = await client.uploadWebResource(resourceName, content);

          uploaded.push(resource);

          output.appendLine(`  Success: ${resource.webresourceid}`);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);

          failures.push(`${fileUri.path}: ${message}`);

          output.appendLine(`  Failed: ${fileUri.path}`);
          output.appendLine(`  ${message}`);
        }
      }
    };

    if (options.showProgress === false) {
      await uploadBatch();
    } else {
      await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: "Uploading Dataverse web resources",
          cancellable: false,
        },
        uploadBatch,
      );
    }

    if (failures.length > 0) {
      void vscode.window.showErrorMessage(
        `${failures.length} of ${files.length} Dataverse web resource upload(s) failed. See Output for details.`,
      );

      return { files: files.length, uploaded: uploaded.length, failures };
    }

    let publishMessage = settings.publishAfterUpload
      ? " Uploaded and published."
      : " Uploaded but not published.";

    /*
     * Do not publish a partial deployment. The user can correct failed files
     * and retry the same operation.
     *
     * Watch mode queues the IDs and publishes once after a short idle period:
     * a build often saves several files in a burst, and one PublishXml call is
     * much cheaper than one publish per file/batch.
     */
    if (uploaded.length > 0 && settings.publishAfterUpload) {
      if (options.backgroundPublish === true) {
        enqueueBackgroundPublish(uploaded);

        output.appendLine(`Queued ${uploaded.length} web resource(s) for publishing.`);

        publishMessage = " Uploaded; publishing in the background.";
      } else {
        manualPublishInProgress = true;
        lastWatchDetail = `Publishing ${uploaded.length} web resource(s). Dataverse can take 20+ seconds…`;
        watchStatus.update();

        try {
          const elapsedMs = await publishResources(client, uploaded, "Publishing");

          lastWatchDetail = `Published ${uploaded.length} web resource(s) in ${(
            elapsedMs / 1000
          ).toFixed(1)}s.`;
        } catch (error) {
          lastWatchDetail = `Publish failed: ${
            error instanceof Error ? error.message : String(error)
          }`;

          throw error;
        } finally {
          manualPublishInProgress = false;
          watchStatus.update();

          if (publishQueued || pendingPublishResources.size > 0) {
            publishQueued = false;

            enqueueBackgroundPublish([]);
          }
        }
      }
    }

    if (options.silent !== true) {
      void vscode.window.showInformationMessage(
        `${uploaded.length} Dataverse web resource(s) uploaded.${publishMessage}`,
      );
    }

    return { files: files.length, uploaded: uploaded.length, failures };
  }

  function getUploadRootUri(settings: UploadSettings): vscodeType.Uri {
    if (settings.uploadRoot.length === 0) {
      return workspaceRootUri;
    }

    return vscode.Uri.joinPath(workspaceRootUri, ...settings.uploadRoot.split("/"));
  }

  function isWithinFolder(uri: vscodeType.Uri, folderUri: vscodeType.Uri): boolean {
    if (uri.scheme !== folderUri.scheme) {
      return false;
    }

    const folderPath = folderUri.path.replace(/\/+$/, "");

    return uri.path === folderPath || uri.path.startsWith(`${folderPath}/`);
  }

  /** Watch debounce is runtime tuning: extension setting, not the config file. */
  function getWatchDebounceMs(): number {
    const value = vscode.workspace
      .getConfiguration("dataverseIde.dataverse", workspaceRootUri)
      .get<number>("watchDebounceMs", 300);

    return Number.isFinite(value) ? Math.max(100, value) : 300;
  }

  function scheduleWatchUpload(uri: vscodeType.Uri): void {
    pendingWatchFiles.set(uri.toString(), uri);

    if (watchTimer != null) {
      window.clearTimeout(watchTimer);
    }

    watchTimer = window.setTimeout(() => {
      watchTimer = undefined;

      void flushWatchUpload();
    }, getWatchDebounceMs());
  }

  async function flushWatchUpload(): Promise<void> {
    if (watchUploadInProgress) {
      watchRefreshQueued = true;
      return;
    }

    if (pendingWatchFiles.size === 0) {
      return;
    }

    watchUploadInProgress = true;

    /*
     * Snapshot and clear first. File changes that occur during upload populate
     * a new batch and are processed afterward.
     */
    const changedFiles = new Map(pendingWatchFiles);
    pendingWatchFiles.clear();

    lastWatchDetail = `Uploading ${changedFiles.size} changed file(s)…`;

    try {
      watchStatus.update();

      output.appendLine(`[watch] Processing ${changedFiles.size} changed file(s).`);

      const settings = await getSettings(vscode, workspaceRootUri);

      /*
       * Match each changed URI directly against dataverse/web-resources.json
       * "files"/"exclude" instead of re-scanning the workspace and comparing
       * URI strings. The scan can race the file write and is much slower for
       * large build outputs.
       *
       * Deletions are removed from pendingWatchFiles by onDidDelete, which
       * intentionally matches the "do not delete remote resources"
       * requirement.
       */
      const uploadRootUri = getUploadRootUri(settings);
      const matchesConfiguredPatterns = createUploadPatternMatcher(settings);

      const filesToUpload = [...changedFiles.values()].filter((uri) => {
        if (!isWithinFolder(uri, uploadRootUri)) {
          return false;
        }

        try {
          return matchesConfiguredPatterns(getRelativePath(uploadRootUri, uri));
        } catch {
          return false;
        }
      });

      if (filesToUpload.length === 0) {
        const changedPaths = [...changedFiles.values()].slice(0, 10).map((uri) => {
          try {
            return getRelativePath(uploadRootUri, uri);
          } catch {
            return uri.path;
          }
        });

        output.appendLine(
          `[watch] No changed files matched configured upload patterns: ${changedPaths.join(", ")}`,
        );

        lastWatchDetail = `No changed files matched the configured upload patterns: ${changedPaths.join(", ")}`;

        return;
      }

      output.appendLine(`[watch] Uploading ${filesToUpload.length} changed file(s).`);

      lastWatchDetail = `Uploading ${filesToUpload.length} changed file(s)…`;

      await uploadFiles(filesToUpload, {
        backgroundPublish: true,
        clearOutput: false,
        showProgress: false,
        showOutput: false,
        silent: true,
      });

      output.appendLine(`[watch] Completed upload of ${filesToUpload.length} file(s).`);

      lastWatchDetail = `Uploaded ${filesToUpload.length} file(s).`;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);

      lastWatchDetail = `Watch upload failed: ${message}`;

      console.error("[Dataverse IDE] Watch upload failed.", error);

      output.appendLine(`[watch] Failed: ${message}`);

      void vscode.window.showErrorMessage(`Dataverse watch upload failed: ${message}`);
    } finally {
      watchUploadInProgress = false;
      watchStatus.update();

      /*
       * Process files changed while the previous batch was uploading.
       */
      if (watchRefreshQueued || pendingWatchFiles.size > 0) {
        watchRefreshQueued = false;

        void flushWatchUpload();
      }
    }
  }

  function stopWatchUpload(): void {
    if (watchTimer != null) {
      window.clearTimeout(watchTimer);
      watchTimer = undefined;
    }

    pendingWatchFiles.clear();

    saveWatcher?.dispose();
    saveWatcher = undefined;

    fileWatcher?.dispose();
    fileWatcher = undefined;

    lastWatchDetail = "Watch stopped.";

    watchStatus.update();
  }

  function startWatchUpload(): void {
    if (fileWatcher != null) {
      void vscode.window.showInformationMessage("Dataverse watch upload is already running.");

      return;
    }

    void (async () => {
      try {
        const settings = await getSettings(vscode, workspaceRootUri);

        const uploadRootUri = getUploadRootUri(settings);

        /*
         * Watch the configured upload root broadly. The flush operation applies
         * the configured include/exclude globs to each changed path.
         */
        fileWatcher = vscode.workspace.createFileSystemWatcher(
          new vscode.RelativePattern(uploadRootUri, "**/*"),
        );

        lastWatchDetail = `Watching ${uploadRootUri.path}.`;

        watchStatus.update();

        fileWatcher.onDidCreate((uri) => {
          output.appendLine(`[watch] Created: ${uri.path}`);
          void scheduleWatchUpload(uri);
        });

        fileWatcher.onDidChange((uri) => {
          output.appendLine(`[watch] Changed: ${uri.path}`);
          void scheduleWatchUpload(uri);
        });

        /*
         * Do not delete remote web resources. Remove any queued request for a file
         * that was deleted before its debounce period elapsed.
         */
        fileWatcher.onDidDelete((uri) => {
          output.appendLine(`[watch] Deleted locally; remote retained: ${uri.path}`);

          pendingWatchFiles.delete(uri.toString());
        });

        /*
         * Browser file watchers depend on the experimental FileSystemObserver
         * API. Fall back to save notifications (manual save and autosave) so
         * watch upload still works when the watcher is unavailable. The
         * pending map deduplicates when both paths report the same write.
         */
        saveWatcher = vscode.workspace.onDidSaveTextDocument((document) => {
          if (fileWatcher == null || !isWithinFolder(document.uri, uploadRootUri)) {
            return;
          }

          output.appendLine(`[watch] Saved: ${document.uri.path}`);
          void scheduleWatchUpload(document.uri);
        });

        output.appendLine(`[watch] Started for ${uploadRootUri.path}`);

        output.appendLine(
          `[watch] Patterns: files=[${settings.files.join(", ")}] exclude=[${settings.exclude.join(
            ", ",
          )}]`,
        );

        /*
         * Start-of-watch initial upload: run every configured file
         * through the normal debounced watch pipeline once, so the
         * remote state matches local at watch start.
         */
        const configuredFiles = await getConfiguredUploadFiles(vscode, workspaceRootUri, settings);

        output.appendLine(`[watch] Initial upload: ${configuredFiles.length} configured file(s).`);

        for (const uri of configuredFiles) {
          await scheduleWatchUpload(uri);
        }

        void vscode.window.showInformationMessage(
          `Dataverse watch upload started for "${settings.uploadRoot || "."}".`,
        );
      } catch (error) {
        stopWatchUpload();

        output.appendLine(
          `[watch] Failed to start: ${error instanceof Error ? error.message : String(error)}`,
        );

        await vscode.window.showErrorMessage(
          error instanceof Error
            ? `Unable to start Dataverse watch upload: ${error.message}`
            : "Unable to start Dataverse watch upload.",
        );
      }
    })();
  }

  const startWatchCommand = vscode.commands.registerCommand(
    "dataverseIde.dataverse.startWatch",
    async () => {
      try {
        startWatchUpload();
      } catch (error) {
        await vscode.window.showErrorMessage(
          error instanceof Error
            ? `Unable to start Dataverse watch upload: ${error.message}`
            : "Unable to start Dataverse watch upload.",
        );
      }
    },
  );

  const stopWatchCommand = vscode.commands.registerCommand(
    "dataverseIde.dataverse.stopWatch",
    async () => {
      if (fileWatcher == null) {
        await vscode.window.showInformationMessage("Dataverse watch upload is not running.");

        return;
      }

      stopWatchUpload();

      output.appendLine("[watch] Stopped.");

      await vscode.window.showInformationMessage("Dataverse watch upload stopped.");
    },
  );

  const openConfigCommand = vscode.commands.registerCommand(
    "dataverseIde.dataverse.openConfig",
    async () => {
      let uri = configFilePath(vscode, workspaceRootUri);

      try {
        await vscode.workspace.fs.stat(uri);
      } catch {
        const legacy = vscode.Uri.joinPath(workspaceRootUri, LEGACY_CONFIG_FILE_NAME);

        try {
          await vscode.workspace.fs.stat(legacy);
          uri = legacy;
        } catch {
          /*
           * Scaffold the file with the defaults on first open so the editor
           * shows something meaningful to edit.
           */
          await updateDataverseConfig(vscode, workspaceRootUri, {});
        }
      }

      await vscode.window.showTextDocument(uri);
    },
  );

  const openSchemaCommand = vscode.commands.registerCommand(
    "dataverseIde.dataverse.openSchema",
    async () => {
      const uri = schemaFilePath();

      try {
        await vscode.workspace.fs.stat(uri);
      } catch {
        /*
         * Scaffold an empty schema. It cannot create anything until the user
         * adds tables, so opening the file is always safe.
         */
        const template = `${JSON.stringify({ tables: [] }, null, 2)}\n`;

        await vscode.workspace.fs.writeFile(uri, new TextEncoder().encode(template));
      }

      await vscode.window.showTextDocument(uri);
    },
  );

  const previewSchemaCommand = vscode.commands.registerCommand(
    "dataverseIde.dataverse.previewSchema",
    async () => {
      try {
        const { schema, settings } = await readSchema();
        const client = createMetadataClient(settings, schema);

        const plan = await vscode.window.withProgress(
          {
            location: vscode.ProgressLocation.Notification,
            title: "Dataverse: reading schema metadata…",
            cancellable: false,
          },
          () => buildSchemaPlan(schema, client),
        );

        await showSchemaPlan(plan, schema, settings);

        if (plan.conflicts > 0) {
          await vscode.window.showWarningMessage(
            `Dataverse schema plan has ${plan.conflicts} conflict(s); provisioning is blocked until they are resolved.`,
          );
        }
      } catch (error) {
        await vscode.window.showErrorMessage(
          error instanceof Error
            ? `Dataverse schema plan failed: ${error.message}`
            : "Dataverse schema plan failed.",
        );
      }
    },
  );

  const provisionSchemaCommand = vscode.commands.registerCommand(
    "dataverseIde.dataverse.provisionSchema",
    async () => {
      try {
        const { schema, settings } = await readSchema();
        const client = createMetadataClient(settings, schema);

        const plan = await vscode.window.withProgress(
          {
            location: vscode.ProgressLocation.Notification,
            title: "Dataverse: reading schema metadata…",
            cancellable: false,
          },
          () => buildSchemaPlan(schema, client),
        );

        await showSchemaPlan(plan, schema, settings);

        if (plan.conflicts > 0) {
          await vscode.window.showErrorMessage(
            `Dataverse schema has ${plan.conflicts} conflict(s). Delete the existing table or column in Dataverse, or change dataverse.schema.json, then run provisioning again.`,
          );

          return;
        }

        const creates = plan.tableCreates + plan.columnCreates + plan.lookupCreates;

        if (creates === 0) {
          await vscode.window.showInformationMessage(
            "Dataverse schema is already up to date; nothing to create.",
          );

          return;
        }

        const confirmation = await vscode.window.showWarningMessage(
          `Create ${creates} new component(s) in ${apiBaseUrl(settings)}? This only creates; existing tables and columns are never updated or deleted.`,
          { modal: true },
          "Provision",
        );

        if (confirmation !== "Provision") {
          return;
        }

        const result = await vscode.window.withProgress(
          {
            location: vscode.ProgressLocation.Notification,
            title: "Dataverse: provisioning schema",
            cancellable: false,
          },
          async (progress) =>
            applySchemaPlan(client, schema, plan, (message) => {
              output.appendLine(message);
              progress.report({ message });
            }),
        );

        const created =
          result.createdTables.length +
          result.createdColumns.length +
          result.createdRelationships.length;

        if (result.failures.length > 0) {
          output.appendLine("");
          output.appendLine("Failures:");

          for (const failure of result.failures) {
            output.appendLine(`- ${failure.item}: ${failure.message}`);
          }

          await vscode.window.showErrorMessage(
            `Dataverse schema provisioning created ${created} component(s) but ${result.failures.length} item(s) failed. See Output. Re-run to finish; already-created items are skipped.`,
          );

          return;
        }

        if (created === 0) {
          await vscode.window.showInformationMessage(
            "Dataverse schema provisioning finished; nothing new was created.",
          );

          return;
        }

        const published = result.publishedEntities.length;
        const publishMessage =
          published > 0 ? ` Published ${published} table(s).` : " Nothing was published.";

        await vscode.window.showInformationMessage(
          `Dataverse schema provisioned: ${result.createdTables.length} table(s), ${result.createdColumns.length} column(s), ${result.createdRelationships.length} lookup(s).${publishMessage}`,
        );
      } catch (error) {
        await vscode.window.showErrorMessage(
          error instanceof Error
            ? `Dataverse schema provisioning failed: ${error.message}`
            : "Dataverse schema provisioning failed.",
        );
      }
    },
  );

  const publishSchemaCommand = vscode.commands.registerCommand(
    "dataverseIde.dataverse.publishSchema",
    async () => {
      try {
        const { schema, settings } = await readSchema();

        if (schema.tables.length === 0) {
          await vscode.window.showInformationMessage(
            "dataverse.schema.json declares no tables; nothing to publish.",
          );

          return;
        }

        const confirmation = await vscode.window.showWarningMessage(
          `Publish ${schema.tables.length} table(s) in ${apiBaseUrl(settings)}? Publishing can take 20+ seconds.`,
          { modal: true },
          "Publish",
        );

        if (confirmation !== "Publish") {
          return;
        }

        const client = createMetadataClient(settings, schema);
        const logicalNames = schema.tables.map((table) => table.logicalName);

        await vscode.window.withProgress(
          {
            location: vscode.ProgressLocation.Notification,
            title: "Dataverse: publishing schema tables",
            cancellable: false,
          },
          async (progress) => {
            progress.report({ message: "Dataverse can take 20+ seconds…" });
            await client.publishEntities(logicalNames);
          },
        );

        await vscode.window.showInformationMessage(
          `Published ${logicalNames.length} Dataverse table(s).`,
        );
      } catch (error) {
        await vscode.window.showErrorMessage(
          error instanceof Error
            ? `Dataverse schema publish failed: ${error.message}`
            : "Dataverse schema publish failed.",
        );
      }
    },
  );

  function solutionApiBaseUrl(config: { apiBaseUrl?: string }): string {
    return config.apiBaseUrl?.trim().replace(/\/+$/, "") || window.location.origin;
  }

  async function showSolutionPlan(content: string): Promise<void> {
    output.appendLine("");
    output.appendLine(content);
    output.show(true);

    try {
      const document = await vscode.workspace.openTextDocument({
        content,
        language: "markdown",
      });

      await vscode.window.showTextDocument(document, { preview: true });
    } catch (error) {
      output.appendLine(
        `Unable to open the plan preview: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  async function pickSolution(
    defaultSolution?: string,
  ): Promise<DataverseSolutionInfo | undefined> {
    const settings = (await readResolvedDataverseConfig(vscode, workspaceRootUri)).config;
    const client = new DataverseSolutionClient({ apiBaseUrl: settings.apiBaseUrl });
    const solutions = await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: "Dataverse: reading solutions…",
        cancellable: false,
      },
      () => client.listSolutions(),
    );

    if (solutions.length === 0) {
      void vscode.window.showWarningMessage(
        "No visible Dataverse solutions were found. Create one in the maker portal or run Dataverse: Initialize Solution.",
      );

      return undefined;
    }

    const ordered = [...solutions].sort((left, right) => {
      if (left.uniquename === defaultSolution) {
        return -1;
      }

      if (right.uniquename === defaultSolution) {
        return 1;
      }

      return (left.friendlyname ?? left.uniquename).localeCompare(
        right.friendlyname ?? right.uniquename,
      );
    });

    const picked = await vscode.window.showQuickPick(
      ordered.map((solution) => ({
        label: solution.friendlyname ?? solution.uniquename,
        description:
          solution.uniquename === defaultSolution
            ? `${solution.uniquename} · current`
            : solution.uniquename,
        detail: [
          solution.version == null ? undefined : `v${solution.version}`,
          solution.ismanaged === true ? "Managed — read-only" : "Unmanaged",
          solution.publisherPrefix == null ? undefined : `prefix ${solution.publisherPrefix}`,
        ]
          .filter((part) => part != null)
          .join(" · "),
        solution,
      })),
      {
        placeHolder: `Select a solution in ${solutionApiBaseUrl(settings)}`,
        matchOnDescription: true,
        matchOnDetail: true,
      },
    );

    return picked?.solution;
  }

  async function selectSolution(): Promise<SolutionConfig | undefined> {
    const current = (await readSolutionConfig(vscode, workspaceRootUri)).config;
    const picked = await pickSolution(current.solution);

    if (picked == null) {
      return undefined;
    }

    if (current.solution.length > 0 && current.solution !== picked.uniquename) {
      try {
        const manifest = await readManifest(
          vscode,
          solutionFolderUri(vscode, workspaceRootUri, current),
        );

        if (manifest != null && Object.keys(manifest.files).length > 0) {
          const confirmation = await vscode.window.showWarningMessage(
            `The solution folder currently contains "${manifest.solution.uniqueName}". Switch to "${picked.uniquename}"? Existing files will be replaced on the next pull.`,
            { modal: true },
            "Switch",
          );

          if (confirmation !== "Switch") {
            return undefined;
          }
        }
      } catch {
        // The current folder may not exist yet.
      }
    }

    return updateSolutionConfig(vscode, workspaceRootUri, {
      solution: picked.uniquename,
      publisher: {
        ...current.publisher,
        uniqueName: picked.publisherUniqueName ?? current.publisher.uniqueName,
        prefix: picked.publisherPrefix ?? current.publisher.prefix,
      },
    });
  }

  const openSolutionCommand = vscode.commands.registerCommand(
    "dataverseIde.dataverse.openSolution",
    async () => {
      const uri = solutionConfigPath(vscode, workspaceRootUri);
      const { config } = await readSolutionConfig(vscode, workspaceRootUri);

      await scaffoldSolution(vscode, workspaceRootUri, config);
      await vscode.window.showTextDocument(uri);
    },
  );

  async function pathExists(uri: vscodeType.Uri): Promise<boolean> {
    try {
      await vscode.workspace.fs.stat(uri);
      return true;
    } catch {
      return false;
    }
  }

  async function moveEntry(
    source: vscodeType.Uri,
    target: vscodeType.Uri,
    moved: string[],
    skipped: string[],
  ): Promise<void> {
    if (!(await pathExists(source))) {
      return;
    }

    if (!(await pathExists(target))) {
      await vscode.workspace.fs.rename(source, target, { overwrite: false });
      moved.push(relativePathFromUri(workspaceRootUri, target));
      return;
    }

    const stat = await vscode.workspace.fs.stat(source);

    if ((stat.type & vscode.FileType.Directory) === 0) {
      skipped.push(relativePathFromUri(workspaceRootUri, source));
      return;
    }

    for (const [name] of await vscode.workspace.fs.readDirectory(source)) {
      await moveEntry(
        vscode.Uri.joinPath(source, name),
        vscode.Uri.joinPath(target, name),
        moved,
        skipped,
      );
    }
  }

  const migrateLayoutCommand = vscode.commands.registerCommand(
    "dataverseIde.dataverse.migrateLayout",
    async () => {
      try {
        const confirmation = await vscode.window.showWarningMessage(
          "Move the Dataverse config, solution source and local overrides into the dataverse/ folder? Existing files are left in place if a target already exists.",
          { modal: true },
          "Move Files",
        );

        if (confirmation !== "Move Files") {
          return;
        }

        const dataverseUri = vscode.Uri.joinPath(workspaceRootUri, "dataverse");
        await vscode.workspace.fs.createDirectory(dataverseUri);

        const moved: string[] = [];
        const skipped: string[] = [];
        const moves: [string, string][] = [
          ["dataverse.config.json", "dataverse/web-resources.json"],
          ["dataverse.solution.json", "dataverse/solution.json"],
          ["solution.local.json", "dataverse/solution.local.json"],
        ];

        for (const [from, to] of moves) {
          await moveEntry(
            vscode.Uri.joinPath(workspaceRootUri, from),
            vscode.Uri.joinPath(workspaceRootUri, to),
            moved,
            skipped,
          );
        }

        const legacySolutionUri = vscode.Uri.joinPath(workspaceRootUri, "solution");

        if (await pathExists(legacySolutionUri)) {
          for (const [name] of await vscode.workspace.fs.readDirectory(legacySolutionUri)) {
            const targetName = name === ".dataverse" ? ".state" : name;

            await moveEntry(
              vscode.Uri.joinPath(legacySolutionUri, name),
              vscode.Uri.joinPath(dataverseUri, targetName),
              moved,
              skipped,
            );
          }
        }

        const legacySchemaUri = vscode.Uri.joinPath(workspaceRootUri, "dataverse.schema.json");
        let legacySchemaDocument: ReturnType<typeof parseDataverseSchema> | undefined;

        if (await pathExists(legacySchemaUri)) {
          try {
            const text = new TextDecoder().decode(
              await vscode.workspace.fs.readFile(legacySchemaUri),
            );
            const document = parseDataverseSchema(text);
            legacySchemaDocument = document;
            const tablesUri = vscode.Uri.joinPath(dataverseUri, "tables");
            await vscode.workspace.fs.createDirectory(tablesUri);

            for (const table of document.tables) {
              const tableUri = vscode.Uri.joinPath(tablesUri, `${slugify(table.name)}.json`);

              if (await pathExists(tableUri)) {
                skipped.push(relativePathFromUri(workspaceRootUri, tableUri));
                continue;
              }

              await vscode.workspace.fs.writeFile(
                tableUri,
                new TextEncoder().encode(`${JSON.stringify(table, null, 2)}\n`),
              );
              moved.push(relativePathFromUri(workspaceRootUri, tableUri));
            }

            await vscode.workspace.fs.delete(legacySchemaUri);
          } catch (error) {
            skipped.push(
              `dataverse.schema.json: ${error instanceof Error ? error.message : String(error)}`,
            );
          }
        }

        const solutionConfig = (await readSolutionConfig(vscode, workspaceRootUri)).config;

        const migratedConfig = {
          ...solutionConfig,
          folder: "dataverse",
          languageCode: legacySchemaDocument?.languageCode ?? solutionConfig.languageCode,
          publisher: {
            ...solutionConfig.publisher,
            prefix: solutionConfig.publisher.prefix ?? legacySchemaDocument?.prefix,
          },
        };

        if (solutionConfig.solution.length > 0) {
          await writeSolutionConfig(vscode, workspaceRootUri, migratedConfig);
        }

        await scaffoldSolution(vscode, workspaceRootUri, migratedConfig);

        /*
         * The web resource upload config is optional. Only normalize it when
         * migration actually moved or found one in the new location.
         */
        if (await pathExists(configFilePath(vscode, workspaceRootUri))) {
          await updateDataverseConfig(vscode, workspaceRootUri, {});
        }

        await vscode.window.showInformationMessage(
          `Dataverse layout updated. ${moved.length} item(s) moved${skipped.length > 0 ? `, ${skipped.length} skipped (see Output)` : ""}.`,
        );

        if (skipped.length > 0) {
          output.appendLine("");
          output.appendLine("Migration skipped:");
          for (const item of skipped) {
            output.appendLine(`- ${item}`);
          }
          output.show(true);
        }
      } catch (error) {
        await vscode.window.showErrorMessage(
          `Dataverse layout migration failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    },
  );

  const initializeSolutionCommand = vscode.commands.registerCommand(
    "dataverseIde.dataverse.initializeSolution",
    async () => {
      try {
        const current = (await readSolutionConfig(vscode, workspaceRootUri)).config;
        const solution =
          current.solution.length > 0
            ? current.solution
            : await vscode.window.showInputBox({
                title: "Initialize Dataverse solution",
                prompt: "Solution unique name (letters, digits and underscores)",
                value: "ContosoOps",
              });

        if (solution == null || solution.trim().length === 0) {
          return;
        }

        const prefixInput =
          current.publisher.prefix ??
          (await vscode.window.showInputBox({
            title: "Publisher prefix",
            prompt: "Publisher customization prefix, for example new",
            value: "new",
          }));

        if (prefixInput == null || prefixInput.trim().length === 0) {
          return;
        }

        const config = {
          ...solutionScaffoldConfig(
            solution.trim(),
            normalizePrefix(prefixInput).replace(/_$/, ""),
          ),
          folder: current.folder || "dataverse",
        };
        const dataverse = (await readResolvedDataverseConfig(vscode, workspaceRootUri)).config;
        const client = new DataverseSolutionClient({
          apiBaseUrl: config.apiBaseUrl ?? dataverse.apiBaseUrl,
        });
        const publisher = await vscode.window.withProgress(
          {
            location: vscode.ProgressLocation.Notification,
            title: "Dataverse: creating publisher and solution…",
            cancellable: false,
          },
          async () => {
            const publisher = await client.ensurePublisher({
              uniqueName: config.publisher.uniqueName ?? config.solution,
              displayName: config.publisher.displayName,
              prefix: config.publisher.prefix!,
              optionValuePrefix: config.publisher.optionValuePrefix,
            });
            await client.ensureSolution({
              uniqueName: config.solution,
              displayName: config.publisher.displayName,
              version: config.version,
              publisherId: publisher.publisherid,
            });
            const solution = await client.getSolution(config.solution);

            return {
              ...publisher,
              customizationprefix: solution?.publisherPrefix ?? publisher.customizationprefix,
            };
          },
        );

        const savedConfig = await updateSolutionConfig(vscode, workspaceRootUri, {
          ...config,
          publisher: {
            ...config.publisher,
            prefix: publisher.customizationprefix ?? config.publisher.prefix,
          },
        });

        await scaffoldSolution(vscode, workspaceRootUri, savedConfig);
        await ensureWebResourcesConfig(vscode, workspaceRootUri, savedConfig.publisher.prefix);

        await vscode.window.showInformationMessage(
          `Dataverse solution "${config.solution}" is ready. Folder: ${config.folder}/.`,
        );

        await vscode.window.showTextDocument(solutionConfigPath(vscode, workspaceRootUri));
      } catch (error) {
        await vscode.window.showErrorMessage(
          `Unable to initialize the Dataverse solution: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    },
  );

  const selectSolutionCommand = vscode.commands.registerCommand(
    "dataverseIde.dataverse.selectSolution",
    async () => {
      try {
        const config = await selectSolution();

        if (config != null) {
          await vscode.window.showInformationMessage(
            `Dataverse solution set to "${config.solution}".`,
          );
        }
      } catch (error) {
        await vscode.window.showErrorMessage(
          `Unable to select the Dataverse solution: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    },
  );

  const listSolutionsCommand = vscode.commands.registerCommand(
    "dataverseIde.dataverse.listSolutions",
    async () => {
      const settings = (await readResolvedDataverseConfig(vscode, workspaceRootUri)).config;
      const client = new DataverseSolutionClient({ apiBaseUrl: settings.apiBaseUrl });

      return client.listSolutions();
    },
  );

  const pullSolutionCommand = vscode.commands.registerCommand(
    "dataverseIde.dataverse.pullSolution",
    async (options?: string | boolean | { name?: string; force?: boolean }) => {
      try {
        let config = (await readSolutionConfig(vscode, workspaceRootUri)).config;
        const force =
          options === true ||
          (typeof options === "object" && options != null && options.force === true);
        const name =
          typeof options === "string"
            ? options
            : typeof options === "object" && options != null
              ? options.name
              : undefined;

        if (name != null && name.trim().length > 0) {
          config = await updateSolutionConfig(vscode, workspaceRootUri, {
            solution: name.trim(),
          });
        }

        if (config.solution.trim().length === 0) {
          config = (await selectSolution()) ?? config;
        }

        if (config.solution.trim().length === 0) {
          return;
        }

        const result = await vscode.window.withProgress(
          {
            location: vscode.ProgressLocation.Notification,
            title: `Dataverse: pulling ${config.solution}`,
            cancellable: false,
          },
          (progress) =>
            pullSolution(vscode, workspaceRootUri, config, {
              force,
              onProgress: (message) => progress.report({ message }),
            }),
        );

        const conflictCount = result.conflicts.length;
        const skippedCount = result.skipped.length;
        const unsupported = Object.entries(result.unsupported).filter(([, count]) => count > 0);
        const unsupportedCount = unsupported.reduce((total, [, count]) => total + count, 0);
        const summaryParts = [
          `${result.written.length} written`,
          `${result.unchanged.length} unchanged`,
        ];

        if (skippedCount > 0) {
          summaryParts.push(`${skippedCount} skipped`);
        }

        if (unsupportedCount > 0) {
          summaryParts.push(`${unsupportedCount} unsupported`);
        }

        const unsupportedDetail =
          unsupported.length > 0
            ? ` (${unsupported.map(([name, count]) => `${count} ${name}`).join(", ")})`
            : "";
        const summary = `Pulled ${config.solution}: ${summaryParts.join(", ")}.${unsupportedDetail}`;
        const hasDetails = skippedCount > 0 || unsupportedCount > 0;

        output.appendLine("");
        output.appendLine(summary);

        for (const item of result.skipped) {
          output.appendLine(`  skipped ${item}`);
        }

        for (const [name, count] of unsupported) {
          output.appendLine(`  unsupported ${name}: ${count}`);
        }

        if (conflictCount > 0) {
          const actions = ["Force Pull", ...(hasDetails ? ["Show Output"] : [])];
          const action = await vscode.window.showWarningMessage(
            `${summary} ${conflictCount} local file(s) had changes and were left untouched.`,
            { modal: false },
            ...actions,
          );

          if (action === "Force Pull") {
            await vscode.commands.executeCommand("dataverseIde.dataverse.pullSolution", true);
          } else if (action === "Show Output") {
            output.show(true);
          }
        } else {
          const actions = hasDetails ? ["Show Output"] : [];
          const action = await vscode.window.showInformationMessage(summary, ...actions);

          if (action === "Show Output") {
            output.show(true);
          }
        }
      } catch (error) {
        await vscode.window.showErrorMessage(
          `Dataverse solution pull failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    },
  );

  const planSolutionCommand = vscode.commands.registerCommand(
    "dataverseIde.dataverse.planSolution",
    async () => {
      try {
        const result = await vscode.window.withProgress(
          {
            location: vscode.ProgressLocation.Notification,
            title: "Dataverse: planning solution…",
            cancellable: false,
          },
          (progress) =>
            runSolution(vscode, workspaceRootUri, {
              mode: "plan",
              onProgress: (message) => progress.report({ message }),
            }),
        );
        const content = formatSolutionPlan(result, {
          apiBaseUrl: solutionApiBaseUrl(result.config),
        });

        await showSolutionPlan(content);
      } catch (error) {
        await vscode.window.showErrorMessage(
          `Dataverse solution plan failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    },
  );

  async function pushSolutionPaths(paths?: string[], force?: boolean): Promise<void> {
    const planResult = await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: "Dataverse: planning solution…",
        cancellable: false,
      },
      (progress) =>
        runSolution(vscode, workspaceRootUri, {
          mode: "plan",
          paths,
          force,
          onProgress: (message) => progress.report({ message }),
        }),
    );
    const planContent = formatSolutionPlan(planResult, {
      apiBaseUrl: solutionApiBaseUrl(planResult.config),
    });

    await showSolutionPlan(planContent);

    if (planResult.plan.blockers.length > 0) {
      await vscode.window.showErrorMessage(
        `Dataverse solution has ${planResult.plan.blockers.length} blocker(s). Fix them before pushing.`,
      );

      return;
    }

    const creates = planResult.plan.items.filter((item) => item.action === "create").length;
    const updates = planResult.plan.items.filter((item) => item.action === "update").length;

    if (creates + updates === 0) {
      await vscode.window.showInformationMessage(
        "Dataverse solution is already up to date; nothing to push.",
      );

      return;
    }

    const confirmation = await vscode.window.showWarningMessage(
      `Push ${creates} create(s) and ${updates} update(s) to ${planResult.config.solution} in ${solutionApiBaseUrl(planResult.config)}?`,
      { modal: true },
      "Push",
    );

    if (confirmation !== "Push") {
      return;
    }

    const result = await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: `Dataverse: pushing ${planResult.config.solution}`,
        cancellable: false,
      },
      (progress) =>
        runSolution(vscode, workspaceRootUri, {
          mode: "push",
          paths,
          force,
          onProgress: (message) => progress.report({ message }),
        }),
    );

    const summary = formatApplyResult(
      result.apply ?? { created: [], updated: [], skipped: [], failures: [] },
    );

    output.appendLine("");
    output.appendLine(summary);
    output.show(true);

    if (result.apply != null && result.apply.failures.length > 0) {
      await vscode.window.showErrorMessage(
        `Dataverse solution push finished with ${result.apply.failures.length} failure(s). See Output.`,
      );
    } else {
      await vscode.window.showInformationMessage(
        `Dataverse solution pushed: ${result.apply?.created.length ?? 0} created, ${result.apply?.updated.length ?? 0} updated.`,
      );
    }
  }

  const pushSolutionCommand = vscode.commands.registerCommand(
    "dataverseIde.dataverse.pushSolution",
    async () => {
      try {
        await pushSolutionPaths();
      } catch (error) {
        await vscode.window.showErrorMessage(
          `Dataverse solution push failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    },
  );

  const solutionPlanJsonCommand = vscode.commands.registerCommand(
    "dataverseIde.dataverse.planSolutionJson",
    async () => {
      const result = await runSolution(vscode, workspaceRootUri, { mode: "plan" });

      return {
        solution: result.config.solution,
        folder: result.config.folder,
        items: result.plan.items,
        blockers: result.plan.blockers,
      };
    },
  );

  const pushSolutionDirectCommand = vscode.commands.registerCommand(
    "dataverseIde.dataverse.pushSolutionDirect",
    async (options?: { paths?: string[]; force?: boolean }) => {
      const plan = await runSolution(vscode, workspaceRootUri, {
        mode: "plan",
        paths: options?.paths,
        force: options?.force,
      });

      if (plan.plan.blockers.length > 0) {
        throw new Error(
          `Solution plan has ${plan.plan.blockers.length} blocker(s): ${plan.plan.blockers
            .map((blocker) => `${blocker.name} (${blocker.reason ?? "blocked"})`)
            .join("; ")}`,
        );
      }

      return runSolution(vscode, workspaceRootUri, {
        mode: "push",
        paths: options?.paths,
        force: options?.force,
      });
    },
  );

  async function collectSolutionComponentPaths(selection: unknown): Promise<string[]> {
    const config = (await readSolutionConfig(vscode, workspaceRootUri)).config;
    const folderUri = solutionFolderUri(vscode, workspaceRootUri, config);
    const uris = toUris(selection);

    if (uris.length === 0) {
      const active = vscode.window.activeTextEditor?.document.uri;

      if (active != null) {
        uris.push(active);
      }
    }

    const paths: string[] = [];

    for (const uri of uris) {
      if (!isWithinFolder(uri, folderUri)) {
        continue;
      }

      const relative = relativePathFromUri(folderUri, uri);

      const supported =
        relative === "environment-variables.json" ||
        relative === "connection-references.json" ||
        relative.startsWith("tables/") ||
        relative.startsWith("roles/") ||
        relative.startsWith("flows/");

      if (!relative.toLowerCase().endsWith(".json") || !supported) {
        continue;
      }

      paths.push(`${config.folder}/${relative}`);
    }

    return paths;
  }

  const pushSolutionComponentCommand = vscode.commands.registerCommand(
    "dataverseIde.dataverse.pushSolutionComponent",
    async (selection: unknown) => {
      try {
        const paths = await collectSolutionComponentPaths(selection);

        if (paths.length === 0) {
          await vscode.window.showWarningMessage(
            "Select a solution component JSON file (tables, roles or flows) first.",
          );

          return;
        }

        await pushSolutionPaths(paths);
      } catch (error) {
        await vscode.window.showErrorMessage(
          `Dataverse solution component push failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    },
  );

  const planSolutionComponentCommand = vscode.commands.registerCommand(
    "dataverseIde.dataverse.planSolutionComponent",
    async (selection: unknown) => {
      try {
        const paths = await collectSolutionComponentPaths(selection);

        if (paths.length === 0) {
          await vscode.window.showWarningMessage(
            "Select a solution component JSON file (tables, roles or flows) first.",
          );

          return;
        }

        const result = await vscode.window.withProgress(
          {
            location: vscode.ProgressLocation.Notification,
            title: "Dataverse: planning component…",
            cancellable: false,
          },
          (progress) =>
            runSolution(vscode, workspaceRootUri, {
              mode: "plan",
              paths,
              onProgress: (message) => progress.report({ message }),
            }),
        );

        await showSolutionPlan(
          formatSolutionPlan(result, { apiBaseUrl: solutionApiBaseUrl(result.config) }),
        );
      } catch (error) {
        await vscode.window.showErrorMessage(
          `Dataverse solution component plan failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    },
  );

  const validateSolutionCommand = vscode.commands.registerCommand(
    "dataverseIde.dataverse.validateSolution",
    async () => {
      try {
        const result = await validateSolutionInputs(vscode, workspaceRootUri);
        const content = formatSolutionValidation(result);

        await showSolutionPlan(content);

        const errorCount = result.issues.filter((issue) => issue.severity === "error").length;

        if (errorCount > 0) {
          await vscode.window.showErrorMessage(
            `Dataverse solution validation found ${errorCount} error(s). See the validation preview.`,
          );
        } else {
          await vscode.window.showInformationMessage("Dataverse solution files are locally valid.");
        }
      } catch (error) {
        await vscode.window.showErrorMessage(
          `Dataverse solution validation failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    },
  );

  type SolutionComponentKind = "table" | "role" | "flow";

  const SOLUTION_COMPONENT_INFO: Record<
    SolutionComponentKind,
    { directory: string; label: string; prompt: string; placeholder: string }
  > = {
    table: {
      directory: "tables",
      label: "table",
      prompt: "Table name (without the publisher prefix)",
      placeholder: "project",
    },
    role: {
      directory: "roles",
      label: "security role",
      prompt: "Security role name",
      placeholder: "Project Manager",
    },
    flow: {
      directory: "flows",
      label: "cloud flow",
      prompt: "Cloud flow name",
      placeholder: "Project approval",
    },
  };

  function toTableShortName(value: string): string {
    return value
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_]+/g, "_")
      .replace(/^_+|_+$/g, "");
  }

  function humanizeComponentName(value: string): string {
    return value.replace(/[_-]+/g, " ").replace(/\b[a-z]/g, (char) => char.toUpperCase());
  }

  function solutionComponentTemplate(
    kind: SolutionComponentKind,
    name: string,
  ): { fileName: string; content: Record<string, unknown> } {
    if (kind === "table") {
      const shortName = toTableShortName(name);
      const displayName = humanizeComponentName(shortName);

      return {
        fileName: `${shortName}.json`,
        content: {
          name: shortName,
          displayName,
          primaryName: { name: "name", displayName: `${displayName} Name` },
          columns: [],
        },
      };
    }

    const trimmed = name.trim();

    if (kind === "role") {
      return {
        fileName: `${slugify(trimmed)}.json`,
        content: {
          name: trimmed,
          syncMode: "replace",
          tables: {},
          extraPrivileges: {},
        },
      };
    }

    return {
      fileName: `${slugify(trimmed)}.json`,
      content: {
        name: trimmed,
        activate: false,
        definition: {
          $schema:
            "https://schema.management.azure.com/providers/Microsoft.Logic/schemas/2016-06-01/workflowdefinition.json#",
          contentVersion: "1.0.0.0",
          triggers: {},
          actions: {},
        },
      },
    };
  }

  async function addSolutionComponent(
    kind: SolutionComponentKind,
    selection: unknown,
  ): Promise<void> {
    const info = SOLUTION_COMPONENT_INFO[kind];

    try {
      const config = (await readSolutionConfig(vscode, workspaceRootUri)).config;

      if (config.solution.trim().length === 0) {
        await vscode.window.showWarningMessage(
          "Initialize or pull a Dataverse solution before adding component files.",
        );

        return;
      }

      const solutionFolder = solutionFolderUri(vscode, workspaceRootUri, config);
      const expectedFolder = vscode.Uri.joinPath(solutionFolder, info.directory);
      const selected = toUris(selection)[0];

      if (selected != null) {
        const relative = isWithinFolder(selected, solutionFolder)
          ? relativePathFromUri(solutionFolder, selected)
          : undefined;

        if (relative !== info.directory) {
          await vscode.window.showWarningMessage(
            `Right-click the ${info.directory}/ folder inside the Dataverse solution folder to add a ${info.label}.`,
          );

          return;
        }
      }

      const name = await vscode.window.showInputBox({
        title: `Add Dataverse ${info.label}`,
        prompt: info.prompt,
        placeHolder: info.placeholder,
        validateInput: (value) => {
          const trimmed = value.trim();

          if (trimmed.length === 0) {
            return `Enter a ${info.label} name.`;
          }

          if (kind === "table" && toTableShortName(trimmed).length === 0) {
            return "Use letters, digits or underscores for the table name.";
          }

          return undefined;
        },
      });

      if (name == null || name.trim().length === 0) {
        return;
      }

      if (kind === "table" && toTableShortName(name).length === 0) {
        await vscode.window.showWarningMessage(
          "The table name must contain at least one letter, digit or underscore.",
        );

        return;
      }

      const template = solutionComponentTemplate(kind, name);
      const uri = vscode.Uri.joinPath(expectedFolder, template.fileName);

      await vscode.workspace.fs.createDirectory(expectedFolder);

      try {
        await vscode.workspace.fs.stat(uri);
        await vscode.window.showInformationMessage(
          `${template.fileName} already exists; opening it instead.`,
        );
        await vscode.window.showTextDocument(uri);

        return;
      } catch {
        // Create the new file below.
      }

      await vscode.workspace.fs.writeFile(
        uri,
        new TextEncoder().encode(`${JSON.stringify(template.content, null, 2)}\n`),
      );
      await vscode.window.showTextDocument(uri);
    } catch (error) {
      await vscode.window.showErrorMessage(
        `Unable to add the Dataverse ${info.label}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  const addTableCommand = vscode.commands.registerCommand(
    "dataverseIde.dataverse.addTable",
    (selection?: unknown) => addSolutionComponent("table", selection),
  );

  const addRoleCommand = vscode.commands.registerCommand(
    "dataverseIde.dataverse.addRole",
    (selection?: unknown) => addSolutionComponent("role", selection),
  );

  const addFlowCommand = vscode.commands.registerCommand(
    "dataverseIde.dataverse.addFlow",
    (selection?: unknown) => addSolutionComponent("flow", selection),
  );

  const uploadConfiguredFilesCommand = vscode.commands.registerCommand(
    "dataverseIde.dataverse.uploadConfiguredFiles",
    async () => {
      try {
        const settings = await getSettings(vscode, workspaceRootUri);

        const files = await getConfiguredUploadFiles(vscode, workspaceRootUri, settings);

        return await uploadFiles(files);
      } catch (error) {
        await vscode.window.showErrorMessage(
          error instanceof Error
            ? `Dataverse upload failed: ${error.message}`
            : "Dataverse upload failed.",
        );

        return {
          files: 0,
          uploaded: 0,
          failures: [error instanceof Error ? error.message : "Dataverse upload failed."],
        };
      }
    },
  );

  const uploadSelectionCommand = vscode.commands.registerCommand(
    "dataverseIde.dataverse.uploadSelection",
    async (selection: unknown) => {
      const uris = toUris(selection);

      if (uris.length === 0) {
        await vscode.window.showWarningMessage(
          "Select one or more files or folders in Explorer first.",
        );

        return;
      }

      try {
        return await uploadFiles(uris);
      } catch (error) {
        await vscode.window.showErrorMessage(
          error instanceof Error
            ? `Dataverse upload failed: ${error.message}`
            : "Dataverse upload failed.",
        );

        return {
          files: 0,
          uploaded: 0,
          failures: [error instanceof Error ? error.message : "Dataverse upload failed."],
        };
      }
    },
  );

  const uploadActiveFileCommand = vscode.commands.registerCommand(
    "dataverseIde.dataverse.uploadActiveFile",
    async () => {
      const document = vscode.window.activeTextEditor?.document;

      if (document == null || document.uri.scheme !== "file") {
        await vscode.window.showWarningMessage(
          "Open a workspace file before using Dataverse: Upload Active File.",
        );

        return;
      }

      try {
        await document.save();

        return await uploadFiles([document.uri]);
      } catch (error) {
        await vscode.window.showErrorMessage(
          error instanceof Error
            ? `Dataverse upload failed: ${error.message}`
            : "Dataverse upload failed.",
        );

        return {
          files: 0,
          uploaded: 0,
          failures: [error instanceof Error ? error.message : "Dataverse upload failed."],
        };
      }
    },
  );

  const previewSelectionCommand = vscode.commands.registerCommand(
    "dataverseIde.dataverse.previewSelection",
    async (selection: unknown) => {
      const selectedUris = toUris(selection);

      const selectedUri = selectedUris[0] ?? vscode.window.activeTextEditor?.document.uri;

      if (selectedUri == null) {
        await vscode.window.showWarningMessage("Select or open an HTML file before previewing.");

        return;
      }

      const extension = selectedUri.path.split(".").at(-1)?.toLowerCase();

      if (extension !== "html" && extension !== "htm") {
        await vscode.window.showWarningMessage(
          "Dataverse preview is available only for HTML web resources.",
        );

        return;
      }

      try {
        const settings = await getSettings(vscode, workspaceRootUri);

        const uploadRootUri =
          settings.uploadRoot.length === 0
            ? workspaceRootUri
            : vscode.Uri.joinPath(workspaceRootUri, ...settings.uploadRoot.split("/"));

        const relativePath = getRelativePath(uploadRootUri, selectedUri);

        const webResourceName = buildWebResourceName(settings, relativePath);

        const dataverseOrigin = settings.apiBaseUrl?.replace(/\/+$/, "") || window.location.origin;

        const encodedName = webResourceName
          .split("/")
          .map((segment) => encodeURIComponent(segment))
          .join("/");

        const previewUrl = `${dataverseOrigin}/WebResources/${encodedName}`;

        const previewWindow = window.open(previewUrl, "_blank", "noopener");

        if (previewWindow == null) {
          await vscode.window.showWarningMessage("The browser blocked the preview popup.");
        }
      } catch (error) {
        await vscode.window.showErrorMessage(
          error instanceof Error
            ? `Unable to preview web resource: ${error.message}`
            : "Unable to preview web resource.",
        );
      }
    },
  );

  const terminalCommand = registerDataverseTerminalCommands(vscode, workspaceRootUri, extensionId);

  return {
    dispose() {
      stopWatchUpload();

      if (publishTimer != null) {
        window.clearTimeout(publishTimer);
        publishTimer = undefined;
      }

      pendingPublishResources.clear();

      terminalCommand.dispose();
      uploadConfiguredFilesCommand.dispose();
      uploadSelectionCommand.dispose();
      uploadActiveFileCommand.dispose();
      previewSelectionCommand.dispose();
      startWatchCommand.dispose();
      stopWatchCommand.dispose();
      openConfigCommand.dispose();
      openSchemaCommand.dispose();
      previewSchemaCommand.dispose();
      provisionSchemaCommand.dispose();
      publishSchemaCommand.dispose();
      openSolutionCommand.dispose();
      migrateLayoutCommand.dispose();
      initializeSolutionCommand.dispose();
      selectSolutionCommand.dispose();
      listSolutionsCommand.dispose();
      pullSolutionCommand.dispose();
      planSolutionCommand.dispose();
      solutionPlanJsonCommand.dispose();
      pushSolutionCommand.dispose();
      pushSolutionDirectCommand.dispose();
      pushSolutionComponentCommand.dispose();
      planSolutionComponentCommand.dispose();
      validateSolutionCommand.dispose();
      addTableCommand.dispose();
      addRoleCommand.dispose();
      addFlowCommand.dispose();

      watchStatus.dispose();

      /* The registry owns the channel it provides; only dispose our fallback. */
      if (outputChannel == null) {
        output.dispose();
      }
    },
  };
}

import type { ExtensionContext, IdeExtension } from "../api.js";

import { contributeExtensionManifest } from "../api.js";

import * as vscodeTypeBottom from "vscode";

import { createWatchStatus } from "../watchStatus.js";

/*
 * Registry adapter: the original install function is preserved for direct
 * callers, but the extension registry activates features through `default`.
 */

export default {
  id: "dataverse",

  async activate(context: ExtensionContext): Promise<vscodeType.Disposable | void> {
    const vscodeBottom: typeof vscodeTypeBottom = context.vscode;

    const handle = context.workspaceDirectoryHandle;

    if (handle == null) {
      throw new Error(
        "The dataverse extension currently requires a local workspace directory handle.",
      );
    }

    await contributeExtensionManifest({
      id: "dataverse",
      displayName: "Dataverse IDE Dataverse",
      description: "Web resource upload, schema provisioning, and settings management.",
      commands: [],
      readme: true,
    });

    /*
     * Identity: WhoAmI + systemusers -> git commit author + IDE user.
     * Written to dataverseIde.git.authorName/authorEmail (git extension
     * reads those to skip the prompts) and dataverseIde.user.*.
     *
     * Activation loads this silently so commits use the signed-in user
     * without a manual step. The command reruns it with UI feedback when
     * the user wants to refresh a changed name or email.
     */
    async function loadUserIdentity(options: { silent?: boolean } = {}): Promise<void> {
      const silent = options.silent === true;

      try {
        const client = new DataverseWebResourceClient({
          apiBaseUrl: (await readResolvedDataverseConfig(vscodeBottom, context.workspaceRootUri))
            .config.apiBaseUrl,
        });

        const user = silent
          ? await client.getCurrentUser()
          : await vscodeBottom.window.withProgress(
              {
                location: vscodeBottom.ProgressLocation.Notification,
                title: "Dataverse: loading user identity…",
                cancellable: false,
              },
              () => client.getCurrentUser(),
            );

        if (user.fullName.length === 0 || user.email.length === 0) {
          if (!silent) {
            await vscodeBottom.window.showWarningMessage(
              "Dataverse: the user record has no full name or email; identity not applied.",
            );
          }

          return;
        }

        /*
         * Identity is user-scoped (global): it describes the signed-in
         * person, not the project, so it follows the user across
         * workspaces.
         */
        const gitConfig = vscodeBottom.workspace.getConfiguration(
          "dataverseIde.git",
          context.workspaceRootUri,
        );

        const userConfig = vscodeBottom.workspace.getConfiguration(
          "dataverseIde.user",
          context.workspaceRootUri,
        );

        /*
         * Skip unchanged values so repeated startup loads do not fire
         * configuration change events for every affected extension.
         */
        async function apply(
          config: vscodeType.WorkspaceConfiguration,
          key: string,
          value: string,
        ): Promise<void> {
          if (config.get<string>(key, "").trim() === value) {
            return;
          }

          await config.update(key, value, vscodeBottom.ConfigurationTarget.Global);
        }

        await apply(gitConfig, "authorName", user.fullName);
        await apply(gitConfig, "authorEmail", user.email);
        await apply(userConfig, "name", user.fullName);
        await apply(userConfig, "email", user.email);

        if (!silent) {
          await vscodeBottom.window.showInformationMessage(
            `Dataverse: identity applied — ${user.fullName} <${user.email}>. Git commits now use this author automatically.`,
          );
        }
      } catch (error) {
        /*
         * Startup runs outside a Dataverse org or before sign-in in many
         * deployments; that is expected, so only log it. An explicit
         * command still reports failures to the user.
         */
        if (silent) {
          console.debug("[Dataverse IDE] User identity was not loaded on startup:", error);

          return;
        }

        const message = error instanceof Error ? error.message : String(error);

        await vscodeBottom.window.showErrorMessage(
          `Dataverse: loading user identity failed: ${message}`,
        );
      }
    }

    const loadUserIdentityCommand = vscodeBottom.commands.registerCommand(
      "dataverseIde.dataverse.loadUserIdentity",
      () => loadUserIdentity(),
    );

    await installDataverseUploadExtension(
      context.workspaceRootUri,
      context.fullId,
      context.outputChannel,
    );

    void loadUserIdentity({ silent: true });

    return loadUserIdentityCommand;
  },
} satisfies IdeExtension;
