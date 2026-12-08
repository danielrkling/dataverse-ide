import type * as vscodeType from "vscode";

import { createGlobMatcher } from "./glob.js";

/*
 * Settings and named configurations for the flatten extension.
 *
 * Everything lives under `dataverseIde.flatten.*`. The top-level keys are the
 * default configuration; `dataverseIde.flatten.configurations` adds named
 * overrides on top of that default. Keeping the defaults flat means existing
 * settings continue to work unchanged.
 */

export const CONFIG_SECTION = "dataverseIde.flatten";
export const DEFAULT_CONFIGURED_NAME = "flatten";
export const DEFAULT_MAX_FILE_BYTES = 400_000;
export const DEFAULT_SELECTION_EXTENSION = "md";

/* Picker entry that represents the top-level `dataverseIde.flatten.*` keys. */
export const BASE_CONFIGURATION_KEY = "default";

export type FlattenSettings = {
  /** Workspace-relative files, folders and globs for the configured command. */
  include: string[];
  /** Output path, relative to `outputSegments`. */
  name: string | undefined;
  /** Original exclude patterns, kept so profiles can inherit or replace them. */
  excludePatterns: string[];
  /** Compiled exclude matchers. */
  exclude: Array<(path: string) => boolean>;
  maxFileBytes: number;
  /** Sanitized `outputDirectory` path segments. */
  outputSegments: string[];
  includeHidden: boolean;
  header: boolean;
  lineNumbers: boolean;
  manifest: boolean;
  /** Output-name template used by the selected-files command. */
  selectionName: string;
  /** Bare extension used by `${ext}` in `selectionName`. */
  selectionExtension: string;
};

export type FlattenConfiguration = {
  key: string;
  settings: FlattenSettings;
};

export type FlattenConfigurationSet = {
  base: FlattenConfiguration;
  profiles: Map<string, FlattenConfiguration>;
  defaultConfiguration: string | undefined;
  problems: string[];
};

export type OutputTarget = {
  /** Sanitized path segments below the workspace root, excluding the file. */
  directorySegments: string[];
  fileName: string;
  relativePath: string;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value != null && !Array.isArray(value);
}

export function stringEntries(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === "string")
    : [];
}

export function normalizedPattern(value: string): string {
  return value
    .trim()
    .replaceAll("\\", "/")
    .replace(/^\.?\//, "")
    .replace(/\/+$/, "");
}

/*
 * A configured output directory is a workspace-relative path. `.` and `..`
 * segments are dropped so a bundle can never be written outside the
 * workspace, and characters that are awkward in browser or Windows file
 * systems are replaced with `-`.
 *
 * This helper is also used for the directory part of an output name. File
 * names are handled by `resolveOutputTarget()` below.
 */
export function outputDirectorySegments(value: string | undefined): string[] {
  return (value ?? "")
    .trim()
    .replaceAll("\\", "/")
    .split("/")
    .map((segment) => segment.trim())
    .filter((segment) => segment !== "" && segment !== "." && segment !== "..")
    .map((segment) => segment.replace(/[<>:"|?*~]+/g, "-").replace(/[.\s]+$/g, ""))
    .filter((segment) => segment !== "");
}

function hasFileExtension(fileName: string): boolean {
  const dot = fileName.lastIndexOf(".");

  return dot > 0 && dot < fileName.length - 1;
}

function validNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function compiledExclude(patterns: string[]): Array<(path: string) => boolean> {
  return patterns.map((pattern) => createGlobMatcher(pattern));
}

function booleanSetting(
  config: vscodeType.WorkspaceConfiguration,
  key: string,
  fallback: boolean,
  problems: string[],
): boolean {
  const value = config.get<unknown>(key, fallback);

  if (typeof value === "boolean") {
    return value;
  }

  problems.push(`"${CONFIG_SECTION}.${key}" must be a boolean.`);

  return fallback;
}

function normalizedExtension(value: unknown, fallback: string): string {
  if (typeof value !== "string") {
    return fallback;
  }

  const cleaned = value
    .trim()
    .replace(/^\.+/, "")
    .replace(/[^A-Za-z0-9]+/g, "");

  return cleaned === "" ? fallback : cleaned;
}

/*
 * Turn a configured output name into a path below `baseSegments`.
 *
 * The name may contain folders (`context/src.txt`). Missing folders are
 * created by the caller. If the final segment has no extension, `.md` is
 * appended, preserving the old `name: "flatten"` behavior. A trailing slash
 * means "put the default file name in this folder".
 */
export function resolveOutputTarget(
  baseSegments: string[],
  name: string | undefined,
  fallbackName: string,
): OutputTarget {
  const raw = (name ?? "").trim().replaceAll("\\", "/");
  const directoryLike = /\/$/.test(raw);
  const segments = outputDirectorySegments(raw);

  if (directoryLike || segments.length === 0) {
    segments.push(fallbackName);
  }

  let fileName = segments.pop()!;

  if (!hasFileExtension(fileName)) {
    fileName = `${fileName}.md`;
  }

  const directorySegments = [...baseSegments, ...segments];

  return {
    directorySegments,
    fileName,
    relativePath: [...directorySegments, fileName].join("/"),
  };
}

export function readBaseFlattenSettings(
  vscode: typeof vscodeType,
  workspaceRootUri: vscodeType.Uri,
): { configuration: FlattenConfiguration; problems: string[] } {
  const config = vscode.workspace.getConfiguration(CONFIG_SECTION, workspaceRootUri);
  const problems: string[] = [];

  const rawInclude = config.get<unknown>("include", []);
  const include = stringEntries(rawInclude);

  if (!Array.isArray(rawInclude)) {
    problems.push(`"${CONFIG_SECTION}.include" must be an array of workspace-relative paths.`);
  } else if (include.length !== rawInclude.length) {
    problems.push(`Ignored non-string entries in "${CONFIG_SECTION}.include".`);
  }

  const rawName = config.get<unknown>("name", DEFAULT_CONFIGURED_NAME);
  let name = DEFAULT_CONFIGURED_NAME;

  if (typeof rawName === "string") {
    name = rawName;
  } else if (rawName !== undefined) {
    problems.push(`"${CONFIG_SECTION}.name" must be a string.`);
  }

  const rawExclude = config.get<unknown>("exclude", []);
  const excludePatterns = stringEntries(rawExclude)
    .map(normalizedPattern)
    .filter((pattern) => pattern !== "");

  if (!Array.isArray(rawExclude)) {
    problems.push(`"${CONFIG_SECTION}.exclude" must be an array of glob patterns.`);
  } else if (excludePatterns.length !== rawExclude.length) {
    problems.push(`Ignored empty or non-string entries in "${CONFIG_SECTION}.exclude".`);
  }

  const rawMaxFileBytes = config.get<unknown>("maxFileBytes", DEFAULT_MAX_FILE_BYTES);
  const maxFileBytes = validNumber(rawMaxFileBytes)
    ? Math.floor(rawMaxFileBytes)
    : DEFAULT_MAX_FILE_BYTES;

  if (!validNumber(rawMaxFileBytes)) {
    problems.push(`"${CONFIG_SECTION}.maxFileBytes" must be a non-negative number.`);
  }

  const rawOutputDirectory = config.get<unknown>("outputDirectory", "");
  let outputDirectory = "";

  if (typeof rawOutputDirectory === "string") {
    outputDirectory = rawOutputDirectory;
  } else if (rawOutputDirectory !== undefined) {
    problems.push(`"${CONFIG_SECTION}.outputDirectory" must be a string.`);
  }

  const rawSelectionName = config.get<unknown>("selectionName", "");
  let selectionName = "";

  if (typeof rawSelectionName === "string") {
    selectionName = rawSelectionName;
  } else if (rawSelectionName !== undefined) {
    problems.push(`"${CONFIG_SECTION}.selectionName" must be a string.`);
  }

  const rawSelectionExtension = config.get<unknown>(
    "selectionExtension",
    DEFAULT_SELECTION_EXTENSION,
  );
  const selectionExtension = normalizedExtension(
    rawSelectionExtension,
    DEFAULT_SELECTION_EXTENSION,
  );

  if (rawSelectionExtension !== undefined && typeof rawSelectionExtension !== "string") {
    problems.push(`"${CONFIG_SECTION}.selectionExtension" must be a string.`);
  }

  return {
    configuration: {
      key: BASE_CONFIGURATION_KEY,
      settings: {
        include,
        name,
        excludePatterns,
        exclude: compiledExclude(excludePatterns),
        maxFileBytes,
        outputSegments: outputDirectorySegments(outputDirectory),
        includeHidden: booleanSetting(config, "includeHidden", true, problems),
        header: booleanSetting(config, "header", true, problems),
        lineNumbers: booleanSetting(config, "lineNumbers", false, problems),
        manifest: booleanSetting(config, "manifest", false, problems),
        selectionName,
        selectionExtension,
      },
    },
    problems,
  };
}

function profileBoolean(
  raw: Record<string, unknown>,
  key: string,
  fallback: boolean,
  problemPrefix: string,
  problems: string[],
): boolean {
  const value = raw[key];

  if (value === undefined) {
    return fallback;
  }

  if (typeof value === "boolean") {
    return value;
  }

  problems.push(`${problemPrefix}.${key}" must be a boolean.`);

  return fallback;
}

/*
 * Apply one named configuration on top of the default settings. Named entries
 * inherit any key they omit. `include` and `exclude` replace the default list
 * rather than appending to it, which makes each profile self-contained when
 * it wants to be.
 */
export function applyFlattenProfile(
  base: FlattenSettings,
  key: string,
  raw: unknown,
): { configuration: FlattenConfiguration; problems: string[] } {
  if (!isRecord(raw)) {
    return {
      configuration: { key, settings: { ...base, name: key } },
      problems: [`"${CONFIG_SECTION}.configurations.${key}" must be an object.`],
    };
  }

  const problems: string[] = [];
  const problemPrefix = `"${CONFIG_SECTION}.configurations.${key}`;

  let include = base.include;

  if (Array.isArray(raw.include)) {
    include = stringEntries(raw.include);

    if (include.length !== raw.include.length) {
      problems.push(`Ignored non-string entries in ${problemPrefix}.include".`);
    }
  } else if (raw.include !== undefined) {
    problems.push(`${problemPrefix}.include" must be an array of workspace-relative paths.`);
  }

  let name = key;

  if (typeof raw.name === "string") {
    name = raw.name.trim() === "" ? key : raw.name;
  } else if (raw.name !== undefined) {
    problems.push(`${problemPrefix}.name" must be a string.`);
  }

  let excludePatterns = base.excludePatterns;
  let exclude = base.exclude;

  if (Array.isArray(raw.exclude)) {
    excludePatterns = stringEntries(raw.exclude)
      .map(normalizedPattern)
      .filter((pattern) => pattern !== "");
    exclude = compiledExclude(excludePatterns);

    if (excludePatterns.length !== raw.exclude.length) {
      problems.push(`Ignored empty or non-string entries in ${problemPrefix}.exclude".`);
    }
  } else if (raw.exclude !== undefined) {
    problems.push(`${problemPrefix}.exclude" must be an array of glob patterns.`);
  }

  let maxFileBytes = base.maxFileBytes;

  if (validNumber(raw.maxFileBytes)) {
    maxFileBytes = Math.floor(raw.maxFileBytes);
  } else if (raw.maxFileBytes !== undefined) {
    problems.push(`${problemPrefix}.maxFileBytes" must be a non-negative number.`);
  }

  let outputSegments = base.outputSegments;

  if (typeof raw.outputDirectory === "string") {
    outputSegments = outputDirectorySegments(raw.outputDirectory);
  } else if (raw.outputDirectory !== undefined) {
    problems.push(`${problemPrefix}.outputDirectory" must be a string.`);
  }

  return {
    configuration: {
      key,
      settings: {
        ...base,
        include,
        name,
        excludePatterns,
        exclude,
        maxFileBytes,
        outputSegments,
        includeHidden: profileBoolean(
          raw,
          "includeHidden",
          base.includeHidden,
          problemPrefix,
          problems,
        ),
        header: profileBoolean(raw, "header", base.header, problemPrefix, problems),
        lineNumbers: profileBoolean(raw, "lineNumbers", base.lineNumbers, problemPrefix, problems),
        manifest: profileBoolean(raw, "manifest", base.manifest, problemPrefix, problems),
      },
    },
    problems,
  };
}

export function listFlattenConfigurations(
  vscode: typeof vscodeType,
  workspaceRootUri: vscodeType.Uri,
): FlattenConfigurationSet {
  const config = vscode.workspace.getConfiguration(CONFIG_SECTION, workspaceRootUri);
  const baseResult = readBaseFlattenSettings(vscode, workspaceRootUri);
  const problems = [...baseResult.problems];
  const profiles = new Map<string, FlattenConfiguration>();

  const rawConfigurations = config.get<unknown>("configurations", {});

  if (!isRecord(rawConfigurations)) {
    problems.push(
      `"${CONFIG_SECTION}.configurations" must be an object keyed by configuration name.`,
    );
  } else {
    for (const [rawKey, value] of Object.entries(rawConfigurations)) {
      const key = rawKey.trim();

      if (key === "") {
        problems.push(
          `Ignored a configuration with an empty name in "${CONFIG_SECTION}.configurations".`,
        );
        continue;
      }

      if (profiles.has(key)) {
        problems.push(`Duplicate configuration "${key}" ignored.`);
        continue;
      }

      if (!isRecord(value)) {
        problems.push(`"${CONFIG_SECTION}.configurations.${key}" must be an object.`);
        continue;
      }

      const result = applyFlattenProfile(baseResult.configuration.settings, key, value);
      profiles.set(key, result.configuration);
      problems.push(...result.problems);
    }
  }

  const rawDefault = config.get<unknown>("defaultConfiguration", "");
  let defaultConfiguration: string | undefined;

  if (typeof rawDefault === "string" && rawDefault.trim() !== "") {
    defaultConfiguration = rawDefault.trim();

    if (defaultConfiguration !== BASE_CONFIGURATION_KEY && !profiles.has(defaultConfiguration)) {
      problems.push(
        `"${CONFIG_SECTION}.defaultConfiguration" names unknown configuration ` +
          `"${defaultConfiguration}".`,
      );
      defaultConfiguration = undefined;
    }
  }

  return {
    base: baseResult.configuration,
    profiles,
    defaultConfiguration,
    problems,
  };
}
