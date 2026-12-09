import * as v from "valibot";

import type * as vscodeType from "vscode";

import { configFilePathFor, type ConfigPathOptions } from "../shared/configPath.js";
import {
  parseConfig,
  stringListSchema,
  withDefault,
  workspaceRootSchema,
} from "../shared/configSchema.js";

import { readSolutionConfig } from "./solution/config.js";

/*
 * dataverse/web-resources.json - the source of truth for web resource upload
 * settings, mirroring esbuild.config.json / html.config.json /
 * tailwind.config.json. When the file is absent, these defaults apply:
 *
 *   {
 *     "prefix": "",
 *     "solution": "",
 *     "uploadRoot": "",
 *     "files": ["**\/*"],
 *     "exclude": [],
 *     "publishAfterUpload": true,
 *     "apiBaseUrl": ""
 *   }
 *
 * Runtime tuning (watch debounce, which file holds this config) is kept in
 * extension settings under dataverseIde.dataverse.* instead of the project
 * file: watchDebounceMs and configPath.
 */

const CONFIG_FILE_NAME = "dataverse/web-resources.json";
export const LEGACY_CONFIG_FILE_NAME = "dataverse.config.json";

export const CONFIG_PATH_OPTIONS: ConfigPathOptions = {
  section: "dataverseIde.dataverse",
  defaultPath: CONFIG_FILE_NAME,
};

const optionalTrimmedStringSchema = v.optional(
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

/** Valibot schema for dataverse/web-resources.json. */
export const DATAVERSE_CONFIG_SCHEMA = v.object({
  prefix: withDefault(
    v.pipe(
      v.string(),
      v.transform((value) => value.trim().replace(/\/+$/, "")),
    ),
    "",
  ),
  solution: optionalTrimmedStringSchema,
  uploadRoot: withDefault(workspaceRootSchema, ""),
  files: withDefault(
    v.pipe(
      stringListSchema,
      v.check((files) => files.length > 0, "Expected at least one file pattern."),
    ),
    ["**/*"],
  ),
  exclude: withDefault(stringListSchema, []),
  publishAfterUpload: withDefault(v.boolean(), true),
  apiBaseUrl: optionalTrimmedStringSchema,
});

export type DataverseConfig = v.InferOutput<typeof DATAVERSE_CONFIG_SCHEMA>;

export const DATAVERSE_DEFAULT_CONFIG: DataverseConfig = v.parse(DATAVERSE_CONFIG_SCHEMA, {});

/*
 * Web-resource upload config with the organisation URL and target solution
 * filled in. `dataverse/web-resources.json` is optional and only describes
 * web resources, so readers of the upload config fall back to `solution.json`
 * (which is the source of truth for the solution and organisation) before
 * using the defaults. `solution.json` values win when set; the web resource
 * file remains the fallback for workspaces that only upload web resources.
 *
 * Note: `prefix` is the web resource name prefix (for example `new_`). It is
 * seeded from the publisher prefix when the file is created, but is not
 * overridden on every read, so manual edits win.
 */
export async function readResolvedDataverseConfig(
  vscode: typeof vscodeType,
  rootUri: vscodeType.Uri,
): Promise<{ text: string | null; config: DataverseConfig }> {
  const base = await readDataverseConfig(vscode, rootUri);
  const solution = (await readSolutionConfig(vscode, rootUri)).config;

  return {
    text: base.text,
    config: {
      ...base.config,
      solution: solution.solution || base.config.solution,
      apiBaseUrl: solution.apiBaseUrl ?? base.config.apiBaseUrl,
    },
  };
}

/*
 * Resolve the config file location against the dataverseIde.dataverse.configPath
 * setting (workspace-relative; default dataverse/web-resources.json).
 */
export function configFilePath(vscode: typeof vscodeType, rootUri: vscodeType.Uri): vscodeType.Uri {
  return configFilePathFor(vscode, rootUri, CONFIG_PATH_OPTIONS);
}

/*
 * Normalize a Dataverse publisher prefix (`new` or `new_`) into the prefix
 * used in web resource names (`new_`). Returns undefined when the result would
 * not satisfy the upload prefix rules.
 */
function webResourcePrefixFromPublisher(publisherPrefix?: string): string | undefined {
  const trimmed = publisherPrefix?.trim().replace(/\/+$/, "");

  if (trimmed == null || trimmed.length === 0) {
    return undefined;
  }

  const prefix = trimmed.endsWith("_") ? trimmed : `${trimmed}_`;

  return prefix.length >= 3 && prefix.indexOf("_") >= 2 ? prefix : undefined;
}

/*
 * Create dataverse/web-resources.json when it is missing. Solution init and
 * pull call this so a new workspace starts with a usable web resource prefix
 * derived from the publisher prefix. An existing file (or a legacy root
 * dataverse.config.json) is never overwritten.
 */
export async function ensureWebResourcesConfig(
  vscode: typeof vscodeType,
  rootUri: vscodeType.Uri,
  publisherPrefix?: string,
): Promise<void> {
  try {
    await vscode.workspace.fs.stat(configFilePath(vscode, rootUri));

    return;
  } catch {
    // Create it below.
  }

  const existing = await readDataverseConfig(vscode, rootUri);
  const prefix =
    existing.config.prefix.length > 0
      ? existing.config.prefix
      : webResourcePrefixFromPublisher(publisherPrefix);

  await updateDataverseConfig(vscode, rootUri, prefix == null ? {} : { prefix });
}

/*
 * Read + validate the config file. Unknown values fall back to the matching
 * default. Returns the raw text (null when absent or unreadable) alongside
 * the parsed config so updateDataverseConfig() can rewrite the file without
 * destroying user keys or formatting.
 */
export async function readDataverseConfig(
  vscode: typeof vscodeType,
  rootUri: vscodeType.Uri,
): Promise<{ text: string | null; config: DataverseConfig }> {
  const candidates = [
    configFilePath(vscode, rootUri),
    vscode.Uri.joinPath(rootUri, LEGACY_CONFIG_FILE_NAME),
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
    return { text: null, config: { ...DATAVERSE_DEFAULT_CONFIG } };
  }

  return {
    text,
    config: parseConfig(text, DATAVERSE_CONFIG_SCHEMA, DATAVERSE_DEFAULT_CONFIG),
  };
}

/*
 * Merge the given partial into the existing file (or defaults when absent)
 * and write it back pretty-printed. Unknown/user keys are preserved.
 */
export async function updateDataverseConfig(
  vscode: typeof vscodeType,
  rootUri: vscodeType.Uri,
  updates: Partial<DataverseConfig>,
): Promise<DataverseConfig> {
  const { text, config } = await readDataverseConfig(vscode, rootUri);

  let document: Record<string, unknown> = {};

  if (text != null) {
    try {
      document = JSON.parse(text) as Record<string, unknown>;
    } catch {
      document = {};
    }
  }

  const merged = { ...config, ...updates };

  /*
   * Only write the managed keys; anything else the user keeps in the file
   * (e.g. comments-as-keys, extra tooling fields) survives untouched.
   * A legacy "watchDebounceMs" key is not rewritten: debounce lives in the
   * dataverseIde.dataverse.watchDebounceMs extension setting.
   */
  const nextDocument: Record<string, unknown> = {
    ...document,
    prefix: merged.prefix,
    solution: merged.solution ?? "",
    uploadRoot: merged.uploadRoot,
    files: merged.files,
    exclude: merged.exclude,
    publishAfterUpload: merged.publishAfterUpload,
    apiBaseUrl: merged.apiBaseUrl ?? "",
  };

  await vscode.workspace.fs.writeFile(
    configFilePath(vscode, rootUri),
    new TextEncoder().encode(`${JSON.stringify(nextDocument, null, 2)}\n`),
  );

  return merged;
}
