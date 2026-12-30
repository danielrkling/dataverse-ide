import * as v from "valibot";

import type * as vscodeType from "vscode";

/*
 * esbuild.config.json - the source of truth for workspace builds.
 *
 * Option names and types follow the esbuild build API
 * (https://esbuild.github.io/api/). Options that need a native binary or a
 * real operating-system filesystem are still resolved through the workspace
 * VFS, but their esbuild semantics (platform-aware conditions, main fields,
 * tsconfig paths, extension resolution, and so on) are implemented by the
 * shared resolver.
 *
 * When the file is absent, these defaults apply:
 *
 *   {
 *     "entryPoints": ["src/app.ts"],
 *     "outdir": "dist",
 *     "format": "esm",
 *     "platform": "browser",
 *     "charset": "ascii",
 *     "minify": false,
 *     "sourcemap": false,
 *     "target": "esnext",
 *     "treeShaking": true,
 *     "keepNames": false,
 *     "legalComments": "eof",
 *     "lineLimit": 0,
 *     "jsx": undefined,
 *     "jsxDev": false,
 *     "jsxSideEffects": false,
 *     "sourcesContent": true,
 *     "bundle": true,
 *     "splitting": false,
 *     "packages": "bundle",
 *     "allowOverwrite": false,
 *     "solid": "off"
 *   }
 */

import {
  configFilePathFor,
  configRelativePath,
  type ConfigPathOptions,
} from "../shared/configPath.js";
import type { EsbuildPluginSpec } from "./pluginSpec.js";
import {
  BUILD_FORMATS,
  SOURCEMAP_MODES,
  buildTargetSchema,
  defineSchema,
  optionalStringSchema,
  parseConfig,
  stringListSchema,
  stringRecordSchema,
  withDefault,
  workspacePathListSchema,
  workspacePathSchema,
  type SourcemapOption,
} from "../shared/configSchema.js";

const CONFIG_FILE_NAME = "esbuild.config.json";

/*
 * Script config files are executed in the compiler worker and can export a
 * plain esbuild config object, including live plugin objects/factories.
 * Auto-detection probes these after the default JSON file, in this order.
 */
export const ESBUILD_SCRIPT_CONFIG_EXTENSIONS = [
  ".ts",
  ".mts",
  ".cts",
  ".js",
  ".mjs",
  ".cjs",
] as const;

export const ESBUILD_SCRIPT_CONFIG_CANDIDATES = [
  "esbuild.config.ts",
  "esbuild.config.mts",
  "esbuild.config.cts",
  "esbuild.config.js",
  "esbuild.config.mjs",
  "esbuild.config.cjs",
] as const;

export function isEsbuildScriptConfigPath(path: string): boolean {
  const lower = path.toLowerCase();

  return ESBUILD_SCRIPT_CONFIG_EXTENSIONS.some((extension) => lower.endsWith(extension));
}

export const CONFIG_PATH_OPTIONS: ConfigPathOptions = {
  section: "dataverseIde.esbuild",
  defaultPath: CONFIG_FILE_NAME,
};

const PLATFORMS = ["browser", "node", "neutral"] as const;
const CHARSETS = ["ascii", "utf8"] as const;
const LEGAL_COMMENTS = ["none", "inline", "eof", "linked", "external"] as const;
const JSX_MODES = ["transform", "preserve", "automatic"] as const;
const DROP_ITEMS = ["console", "debugger"] as const;
const SOLID_COMPILERS = ["off", "v1", "v2"] as const;

const outputTextSchema = v.object({
  js: optionalStringSchema,
  css: optionalStringSchema,
});

const entryPointSchema = v.union([
  workspacePathSchema,
  v.strictObject({
    in: workspacePathSchema,
    out: optionalStringSchema,
  }),
]);

/*
 * The esbuild JS API also accepts an object mapping output paths to input
 * paths, e.g. `{ "app": "src/app.ts" }`. Convert that shorthand into the same
 * `{ in, out }` entry list used internally. The strict object above wins for
 * the `{ in, out }` single-entry form; other objects are parsed as maps.
 */
const entryPointRecordSchema = v.pipe(
  v.record(v.string(), workspacePathSchema),
  v.transform((record) =>
    Object.entries(record)
      .map(([out, input]) => ({ in: input, out: out.trim() }))
      .filter((entry) => entry.out.length > 0),
  ),
  v.check((entries) => entries.length > 0, "Expected at least one entry point."),
);

const entryPointListSchema = v.pipe(
  v.union([entryPointSchema, v.array(entryPointSchema), entryPointRecordSchema]),
  v.transform((value): (string | { in: string; out?: string })[] =>
    Array.isArray(value) ? value : [value],
  ),
  v.check((items) => items.length > 0, "Expected at least one entry point."),
);

const bannerFooterSchema = v.union([v.string(), outputTextSchema]);

const pluginListSchema = v.pipe(
  v.array(v.unknown()),
  v.transform((items): EsbuildPluginSpec[] => {
    const specs: EsbuildPluginSpec[] = [];

    for (const item of items) {
      if (typeof item === "string") {
        const from = item.trim();

        if (from.length > 0) {
          specs.push(from);
        }

        continue;
      }

      if (item != null && typeof item === "object" && !Array.isArray(item)) {
        const record = item as Record<string, unknown>;
        const from = typeof record.from === "string" ? record.from.trim() : "";

        if (from.length > 0) {
          specs.push({ from, ...("options" in record ? { options: record.options } : {}) });
        }
      }
    }

    return specs;
  }),
);

const supportedSchema = v.pipe(
  v.record(v.string(), v.unknown()),
  v.transform((record) =>
    Object.fromEntries(
      Object.entries(record).filter((entry): entry is [string, boolean] => {
        return typeof entry[1] === "boolean" && entry[0].trim().length > 0;
      }),
    ),
  ),
);

/** Valibot schema for esbuild.config.json. */
export const ESBUILD_CONFIG_SCHEMA = v.object({
  entryPoints: withDefault(entryPointListSchema, ["src/app.ts"]),
  outdir: withDefault(workspacePathSchema, "dist"),
  outfile: optionalStringSchema,
  outbase: optionalStringSchema,
  entryNames: optionalStringSchema,
  chunkNames: optionalStringSchema,
  assetNames: optionalStringSchema,
  publicPath: optionalStringSchema,
  outExtension: withDefault(stringRecordSchema, {}),
  allowOverwrite: withDefault(v.boolean(), false),

  format: withDefault(v.picklist(BUILD_FORMATS), "esm"),
  platform: withDefault(v.picklist(PLATFORMS), "browser"),
  charset: withDefault(v.picklist(CHARSETS), "ascii"),
  globalName: optionalStringSchema,

  minify: withDefault(v.boolean(), false),
  minifyWhitespace: withDefault(v.boolean(), false),
  minifyIdentifiers: withDefault(v.boolean(), false),
  minifySyntax: withDefault(v.boolean(), false),
  sourcemap: withDefault(v.union([v.boolean(), v.picklist(SOURCEMAP_MODES)]), false),
  sourceRoot: optionalStringSchema,
  sourcesContent: withDefault(v.boolean(), true),

  target: withDefault(buildTargetSchema, "esnext"),
  treeShaking: withDefault(v.boolean(), true),
  ignoreAnnotations: withDefault(v.boolean(), false),
  keepNames: withDefault(v.boolean(), false),
  legalComments: withDefault(v.picklist(LEGAL_COMMENTS), "eof"),
  lineLimit: withDefault(v.pipe(v.number(), v.integer(), v.minValue(0)), 0),
  drop: withDefault(v.array(v.picklist(DROP_ITEMS)), []),
  dropLabels: withDefault(stringListSchema, []),
  banner: withDefault(bannerFooterSchema, {}),
  footer: withDefault(bannerFooterSchema, {}),
  pure: withDefault(stringListSchema, []),
  mangleProps: optionalStringSchema,
  reserveProps: optionalStringSchema,

  /*
   * Left undefined by default so tsconfig.json compilerOptions.jsx can take
   * effect. esbuild's own default is "transform" when neither is set.
   */
  jsx: v.optional(v.picklist(JSX_MODES)),
  jsxFactory: optionalStringSchema,
  jsxFragment: optionalStringSchema,
  jsxImportSource: optionalStringSchema,
  jsxDev: withDefault(v.boolean(), false),
  jsxSideEffects: withDefault(v.boolean(), false),
  supported: withDefault(supportedSchema, {}),

  bundle: withDefault(v.boolean(), true),
  splitting: withDefault(v.boolean(), false),
  external: withDefault(stringListSchema, []),
  alias: withDefault(stringRecordSchema, {}),
  define: withDefault(defineSchema, {}),
  loader: withDefault(stringRecordSchema, {}),
  inject: withDefault(workspacePathListSchema, []),
  tsconfig: optionalStringSchema,
  tsconfigRaw: v.optional(v.union([v.string(), v.record(v.string(), v.unknown())])),

  conditions: v.optional(stringListSchema),
  mainFields: v.optional(stringListSchema),
  resolveExtensions: v.optional(stringListSchema),
  nodePaths: withDefault(workspacePathListSchema, []),
  packages: withDefault(v.picklist(["bundle", "external"] as const), "bundle"),

  /*
   * Workspace-resolved esbuild plugins. Script config files (esbuild.config.ts
   * / .js) can also put live plugin objects/factories in this array; they are
   * kept inside the compiler worker and stripped before config reaches the
   * extension host.
   */
  plugins: withDefault(pluginListSchema, []),

  solid: withDefault(v.picklist(SOLID_COMPILERS), "off"),
});

export type EsbuildConfig = v.InferOutput<typeof ESBUILD_CONFIG_SCHEMA>;

export const ESBUILD_DEFAULT_CONFIG: EsbuildConfig = v.parse(ESBUILD_CONFIG_SCHEMA, {});

export type EsbuildSourcemapOption = SourcemapOption;

export function configFilePath(vscode: typeof vscodeType, rootUri: vscodeType.Uri): vscodeType.Uri {
  return configFilePathFor(vscode, rootUri, CONFIG_PATH_OPTIONS);
}

/** Workspace-relative config path (honors dataverseIde.esbuild.configPath). */
export function configRelativePathFor(vscode: typeof vscodeType, rootUri: vscodeType.Uri): string {
  return configRelativePath(vscode, rootUri, CONFIG_PATH_OPTIONS);
}

/*
 * Read + validate the config file. Returns the raw text (null when absent
 * or unreadable) alongside the parsed config so the panel can rewrite the
 * file without destroying comments-as-JSON-keys or user formatting when
 * possible (we do a plain re-serialization; JSONC is not supported).
 */
export async function readEsbuildConfigAtPath(
  vscode: typeof vscodeType,
  rootUri: vscodeType.Uri,
  relativePath: string,
): Promise<{ text: string | null; config: EsbuildConfig }> {
  let text: string | null = null;

  try {
    const uri = vscode.Uri.joinPath(
      rootUri,
      ...relativePath.split("/").filter((segment) => segment.length > 0),
    );
    const bytes = await vscode.workspace.fs.readFile(uri);

    text = new TextDecoder().decode(bytes);
  } catch {
    return { text: null, config: { ...ESBUILD_DEFAULT_CONFIG } };
  }

  return {
    text,
    config: parseConfig(text, ESBUILD_CONFIG_SCHEMA, ESBUILD_DEFAULT_CONFIG),
  };
}

export async function readEsbuildConfig(
  vscode: typeof vscodeType,
  rootUri: vscodeType.Uri,
): Promise<{ text: string | null; config: EsbuildConfig }> {
  return readEsbuildConfigAtPath(vscode, rootUri, configRelativePathFor(vscode, rootUri));
}

/**
 * Validate a plain config object produced by a script config file. Unlike
 * JSON parsing, invalid shape is surfaced instead of silently falling back to
 * defaults because the file is executable code the user expects to run.
 */
export function parseEsbuildConfigObject(value: unknown, sourceLabel: string): EsbuildConfig {
  const result = v.safeParse(ESBUILD_CONFIG_SCHEMA, value);

  if (!result.success) {
    const details = result.issues
      .slice(0, 4)
      .map((issue) => {
        const path =
          issue.path != null && issue.path.length > 0
            ? issue.path.map((item) => String(item.key)).join(".")
            : "(root)";

        return `${path}: ${issue.message}`;
      })
      .join("; ");

    throw new Error(`${sourceLabel} is not a valid esbuild config: ${details}`);
  }

  return result.output;
}

/*
 * Merge the given partial into the existing file (or defaults when absent)
 * and write it back pretty-printed. Unknown/user keys are preserved.
 */
export async function updateEsbuildConfig(
  vscode: typeof vscodeType,
  rootUri: vscodeType.Uri,
  updates: Partial<EsbuildConfig>,
): Promise<EsbuildConfig> {
  const { text, config } = await readEsbuildConfig(vscode, rootUri);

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
   * (e.g. comments-as-keys, extra tooling fields) survives untouched. The old
   * "entry"/"outDir" aliases are dropped rather than migrated.
   */
  const { entry: _entry, outDir: _outDir, ...rest } = document;

  const nextDocument: Record<string, unknown> = {
    ...rest,
    entryPoints: merged.entryPoints,
    outdir: merged.outdir,
    outfile: merged.outfile,
    outbase: merged.outbase,
    entryNames: merged.entryNames,
    chunkNames: merged.chunkNames,
    assetNames: merged.assetNames,
    publicPath: merged.publicPath,
    outExtension: merged.outExtension,
    allowOverwrite: merged.allowOverwrite,
    format: merged.format,
    platform: merged.platform,
    charset: merged.charset,
    globalName: merged.globalName,
    minify: merged.minify,
    minifyWhitespace: merged.minifyWhitespace,
    minifyIdentifiers: merged.minifyIdentifiers,
    minifySyntax: merged.minifySyntax,
    sourcemap: merged.sourcemap,
    sourceRoot: merged.sourceRoot,
    sourcesContent: merged.sourcesContent,
    target: merged.target,
    treeShaking: merged.treeShaking,
    ignoreAnnotations: merged.ignoreAnnotations,
    keepNames: merged.keepNames,
    legalComments: merged.legalComments,
    lineLimit: merged.lineLimit,
    drop: merged.drop,
    dropLabels: merged.dropLabels,
    banner: merged.banner,
    footer: merged.footer,
    pure: merged.pure,
    mangleProps: merged.mangleProps,
    reserveProps: merged.reserveProps,
    jsx: merged.jsx,
    jsxFactory: merged.jsxFactory,
    jsxFragment: merged.jsxFragment,
    jsxImportSource: merged.jsxImportSource,
    jsxDev: merged.jsxDev,
    jsxSideEffects: merged.jsxSideEffects,
    supported: merged.supported,
    bundle: merged.bundle,
    splitting: merged.splitting,
    external: merged.external,
    alias: merged.alias,
    define: merged.define,
    loader: merged.loader,
    inject: merged.inject,
    tsconfig: merged.tsconfig,
    tsconfigRaw: merged.tsconfigRaw,
    conditions: merged.conditions,
    mainFields: merged.mainFields,
    resolveExtensions: merged.resolveExtensions,
    nodePaths: merged.nodePaths,
    packages: merged.packages,
    plugins: merged.plugins,
    solid: merged.solid,
  };

  await vscode.workspace.fs.writeFile(
    configFilePath(vscode, rootUri),
    new TextEncoder().encode(`${JSON.stringify(nextDocument, null, 2)}\n`),
  );

  return merged;
}
