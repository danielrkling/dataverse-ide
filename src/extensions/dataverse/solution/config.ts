import * as v from "valibot";

import type * as vscodeType from "vscode";

import { configFilePathFor, type ConfigPathOptions } from "../../shared/configPath.js";
import {
  normalizeWorkspacePath,
  optionalStringSchema,
  parseConfig,
  withDefault,
  workspaceRootSchema,
} from "../../shared/configSchema.js";
import { DATAVERSE_SYNC_MODES } from "../schema.js";

import type { SolutionConfig, SolutionLocalConfig } from "./types.js";

export const SOLUTION_CONFIG_FILE_NAME = "dataverse/solution.json";
export const SOLUTION_LOCAL_FILE_NAME = "dataverse/solution.local.json";
export const SOLUTION_FOLDER_DEFAULT = "dataverse";
export const LEGACY_SOLUTION_CONFIG_FILE_NAME = "dataverse.solution.json";
export const LEGACY_SOLUTION_LOCAL_FILE_NAME = "solution.local.json";
export const SOLUTION_PATH_SETTING = "solutionPath";
export const SOLUTION_LOCAL_PATH_SETTING = "solutionLocalPath";

export const SOLUTION_CONFIG_PATH_OPTIONS: ConfigPathOptions = {
  section: "dataverseIde.dataverse",
  defaultPath: SOLUTION_CONFIG_FILE_NAME,
  settingKey: SOLUTION_PATH_SETTING,
};

export const SOLUTION_LOCAL_PATH_OPTIONS: ConfigPathOptions = {
  section: "dataverseIde.dataverse",
  defaultPath: SOLUTION_LOCAL_FILE_NAME,
  settingKey: SOLUTION_LOCAL_PATH_SETTING,
};

const trimString = v.pipe(
  v.string(),
  v.transform((value) => value.trim()),
);

const optionalTrimmedString = v.optional(
  v.fallback(
    v.pipe(
      v.string(),
      v.transform((value) => {
        const trimmed = value.trim();

        return trimmed.length > 0 ? trimmed : undefined;
      }),
    ),
    undefined,
  ),
);

const stringMapSchema = v.pipe(
  v.record(v.string(), v.fallback(v.string(), "")),
  v.transform((record) => {
    const entries = Object.entries(record)
      .map(([key, value]) => [key.trim(), value.trim()] as const)
      .filter(([key, value]) => key.length > 0 && value.length > 0);

    return Object.fromEntries(entries);
  }),
);

const versionSchema = v.pipe(
  v.string(),
  v.transform((value) => value.trim()),
  v.regex(/^\d+\.\d+\.\d+(?:\.\d+)?$/, "Expected a version such as 1.0.0.0."),
);

const publisherSchema = v.optional(
  v.object({
    uniqueName: optionalTrimmedString,
    displayName: optionalTrimmedString,
    prefix: optionalTrimmedString,
    optionValuePrefix: withDefault(
      v.pipe(v.number(), v.integer(), v.minValue(0), v.maxValue(99999)),
      10000,
    ),
  }),
  {},
);

const defaultsSchema = v.optional(
  v.object({
    activateFlows: withDefault(v.boolean(), false),
    roleSyncMode: withDefault(v.picklist(["add", "replace"] as const), "replace"),
    tableSync: withDefault(v.picklist(DATAVERSE_SYNC_MODES), "additive"),
  }),
  {},
);

/** Valibot schema for dataverse/solution.json. */
export const DATAVERSE_SOLUTION_CONFIG_SCHEMA = v.object({
  solution: withDefault(trimString, ""),
  folder: withDefault(workspaceRootSchema, SOLUTION_FOLDER_DEFAULT),
  apiBaseUrl: optionalTrimmedString,
  languageCode: withDefault(v.pipe(v.number(), v.integer(), v.minValue(1)), 1033),
  version: withDefault(versionSchema, "1.0.0.0"),
  bumpVersion: withDefault(v.picklist(["none", "revision", "build"] as const), "none"),
  publisher: publisherSchema,
  defaults: defaultsSchema,
  variables: withDefault(stringMapSchema, {}),
});

export const DATAVERSE_SOLUTION_LOCAL_SCHEMA = v.object({
  variables: withDefault(stringMapSchema, {}),
  connections: withDefault(stringMapSchema, {}),
  environmentVariables: withDefault(stringMapSchema, {}),
});

export const DATAVERSE_SOLUTION_DEFAULT_CONFIG: SolutionConfig = v.parse(
  DATAVERSE_SOLUTION_CONFIG_SCHEMA,
  {},
);

export function solutionConfigPath(
  vscode: typeof vscodeType,
  rootUri: vscodeType.Uri,
): vscodeType.Uri {
  return configFilePathFor(vscode, rootUri, SOLUTION_CONFIG_PATH_OPTIONS);
}

export function solutionLocalPath(
  vscode: typeof vscodeType,
  rootUri: vscodeType.Uri,
): vscodeType.Uri {
  return configFilePathFor(vscode, rootUri, SOLUTION_LOCAL_PATH_OPTIONS);
}

export function solutionFolderUri(
  vscode: typeof vscodeType,
  rootUri: vscodeType.Uri,
  config: SolutionConfig,
): vscodeType.Uri {
  const folder = normalizeWorkspacePath(config.folder);

  if (
    folder.length === 0 ||
    folder === ".." ||
    folder.startsWith("../") ||
    folder.includes("/../")
  ) {
    throw new Error('"folder" in dataverse/solution.json must be a workspace-relative directory.');
  }

  return vscode.Uri.joinPath(rootUri, ...folder.split("/"));
}

export function relativePathFromUri(rootUri: vscodeType.Uri, uri: vscodeType.Uri): string {
  const rootPath = rootUri.path.replace(/\/+$/, "");

  if (uri.path === rootPath) {
    return "";
  }

  if (!uri.path.startsWith(`${rootPath}/`)) {
    throw new Error(`"${uri.path}" is outside "${rootPath}".`);
  }

  return uri.path.slice(rootPath.length + 1);
}

export async function readSolutionConfig(
  vscode: typeof vscodeType,
  rootUri: vscodeType.Uri,
): Promise<{ text: string | null; config: SolutionConfig }> {
  const candidates = [
    solutionConfigPath(vscode, rootUri),
    vscode.Uri.joinPath(rootUri, LEGACY_SOLUTION_CONFIG_FILE_NAME),
  ];
  let text: string | null = null;

  for (const uri of candidates) {
    try {
      const bytes = await vscode.workspace.fs.readFile(uri);

      text = new TextDecoder().decode(bytes);
      break;
    } catch {
      // Try the next location.
    }
  }

  if (text == null) {
    return { text: null, config: { ...DATAVERSE_SOLUTION_DEFAULT_CONFIG } };
  }

  return {
    text,
    config: parseConfig(text, DATAVERSE_SOLUTION_CONFIG_SCHEMA, DATAVERSE_SOLUTION_DEFAULT_CONFIG),
  };
}

export async function readSolutionLocalConfig(
  vscode: typeof vscodeType,
  rootUri: vscodeType.Uri,
): Promise<SolutionLocalConfig> {
  const candidates = [
    solutionLocalPath(vscode, rootUri),
    vscode.Uri.joinPath(rootUri, LEGACY_SOLUTION_LOCAL_FILE_NAME),
  ];

  for (const uri of candidates) {
    try {
      const bytes = await vscode.workspace.fs.readFile(uri);
      const text = new TextDecoder().decode(bytes);
      const result = v.safeParse(DATAVERSE_SOLUTION_LOCAL_SCHEMA, JSON.parse(text));

      if (result.success) {
        return result.output;
      }
    } catch {
      // Try the next location.
    }
  }

  return { variables: {}, connections: {}, environmentVariables: {} };
}

export async function writeSolutionLocalConfig(
  vscode: typeof vscodeType,
  rootUri: vscodeType.Uri,
  config: SolutionLocalConfig,
): Promise<void> {
  await vscode.workspace.fs.writeFile(
    solutionLocalPath(vscode, rootUri),
    new TextEncoder().encode(`${JSON.stringify(config, null, 2)}\n`),
  );
}

export async function writeSolutionConfig(
  vscode: typeof vscodeType,
  rootUri: vscodeType.Uri,
  config: SolutionConfig,
): Promise<void> {
  await vscode.workspace.fs.writeFile(
    solutionConfigPath(vscode, rootUri),
    new TextEncoder().encode(`${JSON.stringify(config, null, 2)}\n`),
  );
}

export async function updateSolutionConfig(
  vscode: typeof vscodeType,
  rootUri: vscodeType.Uri,
  updates: Partial<SolutionConfig>,
): Promise<SolutionConfig> {
  const { text, config } = await readSolutionConfig(vscode, rootUri);

  let document: Record<string, unknown> = {};

  if (text != null) {
    try {
      document = JSON.parse(text) as Record<string, unknown>;
    } catch {
      document = {};
    }
  }

  const merged: SolutionConfig = {
    ...config,
    ...updates,
    publisher: { ...config.publisher, ...(updates.publisher ?? {}) },
    defaults: { ...config.defaults, ...(updates.defaults ?? {}) },
    variables: { ...config.variables, ...(updates.variables ?? {}) },
  };

  await vscode.workspace.fs.writeFile(
    solutionConfigPath(vscode, rootUri),
    new TextEncoder().encode(
      `${JSON.stringify(
        {
          ...document,
          solution: merged.solution,
          folder: merged.folder,
          languageCode: merged.languageCode,
          version: merged.version,
          bumpVersion: merged.bumpVersion,
          publisher: merged.publisher,
          defaults: merged.defaults,
          variables: merged.variables,
          ...(merged.apiBaseUrl == null ? {} : { apiBaseUrl: merged.apiBaseUrl }),
        },
        null,
        2,
      )}\n`,
    ),
  );

  return merged;
}
