import type * as vscodeType from "vscode";

import { contributeExtensionManifest } from "../api.js";

import { createGlobMatcher, globBaseSegments, globStartsInside, isGlobPattern } from "./glob.js";

import {
  BASE_CONFIGURATION_KEY,
  CONFIG_SECTION,
  DEFAULT_CONFIGURED_NAME,
  DEFAULT_MAX_FILE_BYTES,
  DEFAULT_SELECTION_EXTENSION,
  listFlattenConfigurations,
  normalizedPattern,
  resolveOutputTarget,
  type FlattenConfiguration,
  type FlattenSettings,
  type OutputTarget,
} from "./config.js";

import { ensureWorkspaceDirectory } from "../../workspace/workspaceFs.js";

import { registerFlattenTerminalCommands } from "./terminal.js";

import type { ExtensionContext, IdeExtension } from "../api.js";

/*
 * Flatten extension: combine selected files into a single markdown
 * document (one fenced block per file, path as heading) - useful as LLM
 * context or a quick review bundle.
 *
 * Right-click entries in the file explorer invoke the command with the
 * selected resource URI(s).
 */

const COMMAND_FLATTEN_SELECTED = "dataverseIde.flatten.selected";
const COMMAND_FLATTEN_CONFIGURED = "dataverseIde.flatten.configured";
const COMMAND_FLATTEN_COPY_CONFIGURED = "dataverseIde.flatten.copyConfigured";

const SETTING_NAME = "name";
const SETTING_INCLUDE = "include";
const SETTING_EXCLUDE = "exclude";
const SETTING_MAX_FILE_BYTES = "maxFileBytes";
const SETTING_OUTPUT_DIRECTORY = "outputDirectory";
const SETTING_INCLUDE_HIDDEN = "includeHidden";
const SETTING_HEADER = "header";
const SETTING_LINE_NUMBERS = "lineNumbers";
const SETTING_MANIFEST = "manifest";
const SETTING_CONFIGURATIONS = "configurations";
const SETTING_DEFAULT_CONFIGURATION = "defaultConfiguration";
const SETTING_SELECTION_NAME = "selectionName";
const SETTING_SELECTION_EXTENSION = "selectionExtension";

/*
 * Output files are written to the workspace root as
 * `#<folder-names>#<n>.md`, e.g. `#src-extensions#1.md`. The number
 * autoincrements so successive runs never overwrite each other, and the
 * leading `#` keeps bundles grouped together in the explorer.
 *
 * The old `~` prefix is no longer used: Chromium's File System Access API
 * rejects any file name containing a tilde ("Name is not allowed"), even on
 * Windows where the character is otherwise legal.
 */
const MAX_SLUG_LENGTH = 40;

/* Generated bundles are skipped when flattening a directory so repeat runs
 * don't fold earlier output back into the new bundle. */
const FLATTEN_OUTPUT_PATTERN = /^#(?:.*#)?(\d+)\.md$/;

/* Bundles created before the switch to `#` are still recognized so folder
 * flattens don't include them and numbering continues from them. */
const LEGACY_FLATTEN_OUTPUT_PATTERN = /^~(?:.*#)?(\d+)\.md$/;

/* Keep a pathological selection from freezing the editor. Folders stay
 * conservative; globs are meant to reach across large trees such as
 * node_modules, where a `.d.ts` pattern alone can match thousands of files. */
const MAX_FILES_PER_FOLDER = 500;
const MAX_FILES_PER_GLOB = 10000;

/* Glob traversal starts at the pattern's literal prefix. `**` can still cover
 * a large tree, so cap visited directories separately from matched files. */
const MAX_DIRECTORIES_PER_GLOB = 20000;

/* Directories that are never flattened, even when selected as a folder. */
const EXCLUDED_DIRECTORY_NAMES = new Set([".git", "_git", "node_modules", ".ide-build", "dist"]);

function isUriLike(value: unknown): value is vscodeType.Uri {
  return (
    typeof value === "object" &&
    value != null &&
    "scheme" in value &&
    typeof (value as { scheme?: unknown }).scheme === "string" &&
    "path" in value &&
    typeof (value as { path?: unknown }).path === "string"
  );
}

/*
 * Explorer context menus forward the selection in more than one shape:
 * the focused resource is passed as the first command argument and the full
 * multi-selection (an array of URIs) is appended after it. Some callers also
 * pass `{ resourceUri }`, `{ resource }` or `{ uri }` wrappers, so normalize
 * all of them here and flatten nested arrays.
 */
function toUris(value: unknown): vscodeType.Uri[] {
  if (Array.isArray(value)) {
    return value.flatMap((entry) => toUris(entry));
  }

  if (isUriLike(value)) {
    return [value];
  }

  if (typeof value === "object" && value != null) {
    for (const key of ["resourceUri", "resource", "uri"] as const) {
      const candidate = (value as Record<string, unknown>)[key];

      if (isUriLike(candidate)) {
        return [candidate];
      }
    }
  }

  return [];
}

type ConfiguredRequest = {
  configuration?: string;
  interactive: boolean;
};

type ConfiguredRunResult =
  | {
      mode: "write";
      configuration: string;
      files: number;
      path: string;
    }
  | {
      mode: "clipboard";
      configuration: string;
      files: number;
    };

/*
 * The configured command is used from the palette (interactive) and from the
 * shell (`flatten --config context`, non-interactive). Accept a plain name or
 * an options object so the shell never has to open a quick pick.
 */
function parseConfiguredRequest(value: unknown): ConfiguredRequest {
  if (typeof value === "string") {
    const configuration = value.trim();

    return {
      configuration: configuration === "" ? undefined : configuration,
      interactive: false,
    };
  }

  if (typeof value === "object" && value != null) {
    const record = value as Record<string, unknown>;
    const rawConfiguration = record.configuration;
    const configuration =
      typeof rawConfiguration === "string" && rawConfiguration.trim() !== ""
        ? rawConfiguration.trim()
        : undefined;

    return { configuration, interactive: record.interactive !== false };
  }

  return { interactive: true };
}

/*
 * Workspace-relative path derived from the workspace root instead of
 * asRelativePath(): the local-folder and OPFS providers both expose `file`
 * URIs, but their paths are not guaranteed to be reported the same way.
 */
function workspaceRelativePath(
  vscode: typeof vscodeType,
  workspaceRootUri: vscodeType.Uri,
  uri: vscodeType.Uri,
): string {
  if (uri.scheme === "file") {
    const rootPath = workspaceRootUri.path.replace(/\/+$/, "");
    const uriPath = uri.path.replace(/\/+$/, "");

    if (rootPath.length === 0 || uriPath === rootPath || uriPath.startsWith(`${rootPath}/`)) {
      const relativePath = (rootPath.length > 0 ? uriPath.slice(rootPath.length) : uriPath)
        .replace(/^\/+/, "")
        .replaceAll("\\", "/");

      if (relativePath.length > 0) {
        return relativePath;
      }
    }
  }

  return vscode.workspace.asRelativePath(uri, false).replaceAll("\\", "/");
}

function isHiddenName(name: string): boolean {
  return name.startsWith(".");
}

function isExcludedFile(
  vscode: typeof vscodeType,
  workspaceRootUri: vscodeType.Uri,
  settings: FlattenSettings,
  uri: vscodeType.Uri,
): boolean {
  if (settings.exclude.length === 0) {
    return false;
  }

  const relativePath = workspaceRelativePath(vscode, workspaceRootUri, uri);

  return settings.exclude.some((matches) => matches(relativePath));
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) {
    return `${bytes} bytes`;
  }

  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }

  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/*
 * Walk a selected folder through the file system provider directly.
 *
 * vscode.workspace.findFiles() is backed by the workbench search service in
 * this browser build, which can return cached or workspace-wide results
 * depending on provider and timing. Recursing through workspace.fs works the
 * same for local folders, OPFS workspaces and the OPFS overlay.
 */
async function collectDirectoryFiles(
  vscode: typeof vscodeType,
  workspaceRootUri: vscodeType.Uri,
  directory: vscodeType.Uri,
  settings: FlattenSettings,
  outputChannel: vscodeType.OutputChannel,
): Promise<vscodeType.Uri[]> {
  const files: vscodeType.Uri[] = [];
  const pending: vscodeType.Uri[] = [directory];

  while (pending.length > 0 && files.length < MAX_FILES_PER_FOLDER) {
    const current = pending.shift()!;

    let entries: Array<[string, vscodeType.FileType]>;

    try {
      entries = await vscode.workspace.fs.readDirectory(current);
    } catch {
      outputChannel.appendLine(
        `[flatten] could not read directory ${vscode.workspace.asRelativePath(current, false)}`,
      );
      continue;
    }

    entries.sort(([left], [right]) => left.localeCompare(right));

    for (const [name, type] of entries) {
      const child = vscode.Uri.joinPath(current, name);

      if ((type & vscode.FileType.Directory) !== 0) {
        if (
          !EXCLUDED_DIRECTORY_NAMES.has(name.toLowerCase()) &&
          (settings.includeHidden || !isHiddenName(name))
        ) {
          pending.push(child);
        }

        continue;
      }

      if (
        (type & vscode.FileType.File) === 0 ||
        isGeneratedFlattenFile(child) ||
        (!settings.includeHidden && isHiddenName(name)) ||
        isExcludedFile(vscode, workspaceRootUri, settings, child)
      ) {
        continue;
      }

      files.push(child);

      if (files.length >= MAX_FILES_PER_FOLDER) {
        break;
      }
    }
  }

  return files;
}

/*
 * Expand one configured glob. Traversal is the same provider-direct walk used
 * for folders, but every candidate file is matched against the workspace
 * relative path instead of being included wholesale.
 *
 * A glob whose literal prefix lives inside a normally excluded directory
 * (`node_modules`, `dist`, ...) opts into that subtree, so exclusions are
 * disabled below it - otherwise a type-definition glob rooted at
 * `node_modules` would miss every package that publishes types from a `dist`
 * folder. Globs rooted elsewhere keep the normal exclusions.
 */
async function collectGlobFiles(
  vscode: typeof vscodeType,
  workspaceRootUri: vscodeType.Uri,
  pattern: string,
  baseUri: vscodeType.Uri,
  settings: FlattenSettings,
  outputChannel: vscodeType.OutputChannel,
): Promise<vscodeType.Uri[]> {
  const matches = createGlobMatcher(pattern);
  const insideExcludedTree = globStartsInside(pattern, EXCLUDED_DIRECTORY_NAMES);
  const files: vscodeType.Uri[] = [];
  const pending: vscodeType.Uri[] = [baseUri];
  const visited = new Set<string>();
  let directoriesVisited = 0;

  while (pending.length > 0) {
    if (files.length >= MAX_FILES_PER_GLOB || directoriesVisited >= MAX_DIRECTORIES_PER_GLOB) {
      break;
    }

    const current = pending.shift()!;
    const key = current.toString();

    if (visited.has(key)) {
      continue;
    }

    visited.add(key);
    directoriesVisited++;

    let entries: Array<[string, vscodeType.FileType]>;

    try {
      entries = await vscode.workspace.fs.readDirectory(current);
    } catch {
      outputChannel.appendLine(
        `[flatten] could not read directory ${vscode.workspace.asRelativePath(current, false)}`,
      );
      continue;
    }

    entries.sort(([left], [right]) => left.localeCompare(right));

    for (const [name, type] of entries) {
      const child = vscode.Uri.joinPath(current, name);

      if ((type & vscode.FileType.Directory) !== 0) {
        if (
          (insideExcludedTree || !EXCLUDED_DIRECTORY_NAMES.has(name.toLowerCase())) &&
          (settings.includeHidden || !isHiddenName(name))
        ) {
          pending.push(child);
        }

        continue;
      }

      if (
        (type & vscode.FileType.File) === 0 ||
        isGeneratedFlattenFile(child) ||
        (!settings.includeHidden && isHiddenName(name)) ||
        isExcludedFile(vscode, workspaceRootUri, settings, child)
      ) {
        continue;
      }

      if (matches(workspaceRelativePath(vscode, workspaceRootUri, child))) {
        files.push(child);

        if (files.length >= MAX_FILES_PER_GLOB) {
          break;
        }
      }
    }
  }

  files.sort((left, right) =>
    workspaceRelativePath(vscode, workspaceRootUri, left).localeCompare(
      workspaceRelativePath(vscode, workspaceRootUri, right),
    ),
  );

  if (files.length === 0) {
    outputChannel.appendLine(`[flatten] glob "${pattern}" matched no files.`);
  } else if (files.length >= MAX_FILES_PER_GLOB || directoriesVisited >= MAX_DIRECTORIES_PER_GLOB) {
    outputChannel.appendLine(
      `[flatten] glob "${pattern}" stopped after ${files.length} file(s) ` +
        `(${MAX_FILES_PER_GLOB} file / ${MAX_DIRECTORIES_PER_GLOB} directory limit).`,
    );
  }

  return files;
}

/*
 * Extensions that are known-decodable as text. Everything else (images,
 * binaries) is skipped with a placeholder note.
 */
const TEXT_EXTENSIONS = new Set([
  "txt",
  "md",
  "markdown",
  "json",
  "jsonc",
  "json5",
  "webmanifest",
  "js",
  "mjs",
  "cjs",
  "jsx",
  "ts",
  "mts",
  "cts",
  "tsx",
  "css",
  "scss",
  "sass",
  "less",
  "html",
  "htm",
  "xml",
  "svg",
  "xsl",
  "yml",
  "yaml",
  "csv",
  "ini",
  "cfg",
  "toml",
  "env",
  "sh",
  "bat",
  "ps1",
  "resx",
  "config",
]);

function extensionOf(uri: vscodeType.Uri): string {
  const name = uri.path.split("/").at(-1) ?? "";
  const dot = name.lastIndexOf(".");

  return dot === -1 ? "" : name.slice(dot + 1).toLowerCase();
}

function languageTag(uri: vscodeType.Uri): string {
  const extension = extensionOf(uri);

  const aliases: Record<string, string> = {
    htm: "html",
    mjs: "javascript",
    cjs: "javascript",
    jsx: "javascript",
    ts: "typescript",
    mts: "typescript",
    cts: "typescript",
    tsx: "tsx",
    md: "markdown",
    markdown: "markdown",
    yml: "yaml",
    jsonc: "json",
    json5: "json",
    resx: "xml",
    config: "xml",
  };

  return aliases[extension] ?? (extension || "");
}

function isGeneratedFlattenFile(uri: vscodeType.Uri): boolean {
  const name = uri.path.split("/").at(-1) ?? "";

  return FLATTEN_OUTPUT_PATTERN.test(name) || LEGACY_FLATTEN_OUTPUT_PATTERN.test(name);
}

function slugify(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/*
 * Build a short, filesystem-safe name from the selected folders. Only the
 * trailing (most specific) folder names are kept when the full path would be
 * too long; root-level files therefore fall back to just the numeric suffix.
 */
function selectionSlug(
  selections: Array<{ path: string; isDirectory: boolean }>,
): string | undefined {
  const segments: string[] = [];

  for (const selection of selections) {
    const parts = selection.path
      .replace(/\\/g, "/")
      .replace(/^\.?\//, "")
      .split("/")
      .filter(Boolean);

    const folderParts = selection.isDirectory ? parts : parts.slice(0, -1);

    for (const part of folderParts) {
      const slug = slugify(part);

      if (slug !== "" && !segments.includes(slug)) {
        segments.push(slug);
      }
    }
  }

  while (segments.length > 1 && segments.join("-").length > MAX_SLUG_LENGTH) {
    segments.shift();
  }

  const slug = segments.join("-");

  return slug === "" || slug.length > MAX_SLUG_LENGTH ? undefined : slug;
}

async function nextBundleNumber(
  vscode: typeof vscodeType,
  outputDirectory: vscodeType.Uri,
): Promise<number> {
  let entries: Array<[string, vscodeType.FileType]>;

  try {
    entries = await vscode.workspace.fs.readDirectory(outputDirectory);
  } catch {
    return 1;
  }

  let highest = 0;

  for (const [name] of entries) {
    const match = FLATTEN_OUTPUT_PATTERN.exec(name) ?? LEGACY_FLATTEN_OUTPUT_PATTERN.exec(name);

    if (match != null) {
      highest = Math.max(highest, Number(match[1]));
    }
  }

  return highest + 1;
}

/*
 * Sentinel used while resolving a selection template that contains `${n}`.
 * It survives output-path sanitizing, so the number can be filled in after
 * the target directory has been scanned for the next free value.
 */
const SELECTION_NUMBER_TOKEN = "__flatten_number_token__";

async function nextBundleNumberForPattern(
  vscode: typeof vscodeType,
  outputDirectory: vscodeType.Uri,
  prefix: string,
  suffix: string,
): Promise<number> {
  let entries: Array<[string, vscodeType.FileType]>;

  try {
    entries = await vscode.workspace.fs.readDirectory(outputDirectory);
  } catch {
    return 1;
  }

  let highest = 0;

  for (const [name, type] of entries) {
    if ((type & vscode.FileType.File) === 0) {
      continue;
    }

    if (!name.startsWith(prefix) || !name.endsWith(suffix)) {
      continue;
    }

    const middle = name.slice(prefix.length, name.length - suffix.length);

    if (/^\d+$/.test(middle)) {
      highest = Math.max(highest, Number(middle));
    }
  }

  return highest + 1;
}

function expandSelectionTemplate(
  template: string,
  tokens: { slug: string; number: string; date: string; ext: string },
): string {
  return template
    .replaceAll("${slug}", tokens.slug)
    .replaceAll("${n}", tokens.number)
    .replaceAll("${date}", tokens.date)
    .replaceAll("${ext}", tokens.ext);
}

/*
 * Resolve the selected-files output path.
 *
 * An empty `selectionName` keeps the historical `#<folders>#<n>.md` naming.
 * A template may contain `${slug}`, `${n}`, `${date}` and `${ext}`. When
 * `${n}` is present it auto-increments within the target folder; otherwise
 * the same file is replaced on each run.
 */
async function selectionOutputTarget(
  vscode: typeof vscodeType,
  workspaceRootUri: vscodeType.Uri,
  settings: FlattenSettings,
  selections: FlattenSelection[],
): Promise<{ target?: OutputTarget; problem?: string }> {
  const template = settings.selectionName.trim();

  if (template === "") {
    const slug = selectionSlug(selections);
    const outputDirectory =
      settings.outputSegments.length > 0
        ? vscode.Uri.joinPath(workspaceRootUri, ...settings.outputSegments)
        : workspaceRootUri;
    const number = await nextBundleNumber(vscode, outputDirectory);
    const fileName = `#${slug != null ? `${slug}#` : ""}${number}.md`;

    return {
      target: {
        directorySegments: settings.outputSegments,
        fileName,
        relativePath: [...settings.outputSegments, fileName].join("/"),
      },
    };
  }

  const numberOccurrences = template.split("${n}").length - 1;

  if (numberOccurrences > 1) {
    return { problem: "selectionName may use ${n} only once." };
  }

  const slug = selectionSlug(selections) ?? "flatten";
  const date = new Date().toISOString().slice(0, 10);
  const hasNumber = numberOccurrences === 1;

  let target = resolveOutputTarget(
    settings.outputSegments,
    expandSelectionTemplate(template, {
      slug,
      number: hasNumber ? SELECTION_NUMBER_TOKEN : "",
      date,
      ext: settings.selectionExtension,
    }),
    DEFAULT_CONFIGURED_NAME,
  );

  if (!hasNumber) {
    return { target };
  }

  if (target.directorySegments.some((segment) => segment.includes(SELECTION_NUMBER_TOKEN))) {
    return { problem: "selectionName may use ${n} only in the file name." };
  }

  if (!target.fileName.includes(SELECTION_NUMBER_TOKEN)) {
    return { problem: "selectionName could not resolve ${n}." };
  }

  const [prefix, ...rest] = target.fileName.split(SELECTION_NUMBER_TOKEN);
  const suffix = rest.join(SELECTION_NUMBER_TOKEN);
  const outputDirectory =
    target.directorySegments.length > 0
      ? vscode.Uri.joinPath(workspaceRootUri, ...target.directorySegments)
      : workspaceRootUri;
  const number = await nextBundleNumberForPattern(vscode, outputDirectory, prefix, suffix);
  const fileName = target.fileName.replaceAll(SELECTION_NUMBER_TOKEN, String(number));

  target = {
    ...target,
    fileName,
    relativePath: [...target.directorySegments, fileName].join("/"),
  };

  return { target };
}

function dropBundledPath(result: FlattenResult, relativePath: string): void {
  const before = result.files.length;

  result.files = result.files.filter((file) => file.path !== relativePath);
  result.included = Math.max(0, result.included - (before - result.files.length));
}

function withLineNumbers(content: string): string {
  const lines = content.split(/\r\n|\r|\n/);
  const width = String(lines.length).length;

  return lines
    .map((line, index) => `${String(index + 1).padStart(width, " ")} | ${line}`)
    .join("\n");
}

function fencedBlock(language: string, content: string): string {
  /*
   * Use one more backtick than the longest backtick run inside the content
   * so nested fenced blocks never break the outer fence.
   */
  const longestRun =
    content.match(/`+/g)?.reduce((longest, run) => Math.max(longest, run.length), 0) ?? 0;

  const fence = "`".repeat(Math.max(3, longestRun + 1));

  return `${fence}${language}\n${content.replace(/\s+$/, "")}\n${fence}`;
}

type FlattenSelection = { path: string; isDirectory: boolean };

/* One bundled file: the rendered section plus what the manifest needs. */
type FlattenFile = {
  path: string;
  section: string;
  lines: number;
  bytes: number;
};

/*
 * A configured include is either a concrete path or a glob rooted at its
 * literal prefix. Selected-file invocations only ever use `path`.
 */
type FlattenSource =
  | { kind: "path"; uri: vscodeType.Uri }
  | { kind: "glob"; pattern: string; baseUri: vscodeType.Uri };

type FlattenResult = {
  files: FlattenFile[];
  selections: FlattenSelection[];
  included: number;
  skipped: number;
};

/*
 * Read every selected file (or every file below a selected folder/glob) and
 * build the markdown sections. Shared by the interactive and configured
 * commands.
 */
async function collectSections(
  vscode: typeof vscodeType,
  workspaceRootUri: vscodeType.Uri,
  sources: FlattenSource[],
  settings: FlattenSettings,
  outputChannel: vscodeType.OutputChannel,
  skipRelativePaths: ReadonlySet<string> = new Set(),
): Promise<FlattenResult> {
  const files: FlattenFile[] = [];
  const selections: FlattenSelection[] = [];
  const seenFiles = new Set<string>();
  let included = 0;
  let skipped = 0;

  const addFiles = async (uris: vscodeType.Uri[]): Promise<void> => {
    for (const uri of uris) {
      /*
       * Never fold the configured output file back into its own bundle. This
       * also covers custom names such as `context/src.txt`, which the
       * `#...#n.md` pattern check does not recognize.
       */
      if (skipRelativePaths.has(workspaceRelativePath(vscode, workspaceRootUri, uri))) {
        continue;
      }

      /*
       * A file can appear twice when the user selects a folder and one of its
       * descendants, when a glob overlaps another include, or when the same
       * resource is forwarded twice.
       */
      if (!seenFiles.add(uri.toString())) {
        continue;
      }

      const file = await readSection(vscode, workspaceRootUri, uri, settings);

      if (file != null) {
        files.push(file);
        included++;
      } else {
        skipped++;
      }
    }
  };

  for (const source of sources) {
    if (source.kind === "glob") {
      const uris = await collectGlobFiles(
        vscode,
        workspaceRootUri,
        source.pattern,
        source.baseUri,
        settings,
        outputChannel,
      );

      await addFiles(uris);
      continue;
    }

    const uri = source.uri;
    const relativePath = workspaceRelativePath(vscode, workspaceRootUri, uri);

    let stat: vscodeType.FileStat;

    try {
      stat = await vscode.workspace.fs.stat(uri);
    } catch {
      skipped++;
      outputChannel.appendLine(`[flatten] could not stat ${relativePath}`);
      continue;
    }

    const isDirectory = (stat.type & vscode.FileType.Directory) !== 0;
    selections.push({ path: relativePath, isDirectory });

    await addFiles(
      isDirectory
        ? await collectDirectoryFiles(vscode, workspaceRootUri, uri, settings, outputChannel)
        : [uri],
    );
  }

  return { files, selections, included, skipped };
}

function bundleMarkdown(result: FlattenResult, settings: FlattenSettings): string {
  const parts: string[] = [];

  if (settings.header) {
    parts.push(
      `# Flattened workspace files\n\n` +
        `Generated ${new Date().toISOString()} — ` +
        `${result.included} file(s)` +
        (result.skipped > 0 ? `, ${result.skipped} skipped (binary or unreadable)` : ""),
    );
  }

  if (settings.manifest && result.files.length > 0) {
    const entries = result.files.map((file) => {
      const details: string[] = [];

      if (file.lines > 0) {
        details.push(`${file.lines} line${file.lines === 1 ? "" : "s"}`);
      }

      if (file.bytes > 0) {
        details.push(formatBytes(file.bytes));
      }

      return `- ${file.path}${details.length > 0 ? ` (${details.join(", ")})` : ""}`;
    });

    parts.push(`## Files\n\n${entries.join("\n")}`);
  }

  for (const file of result.files) {
    parts.push(file.section);
  }

  return `${parts.join("\n\n")}\n`;
}

async function writeBundle(
  vscode: typeof vscodeType,
  workspaceRootUri: vscodeType.Uri,
  target: OutputTarget,
  result: FlattenResult,
  settings: FlattenSettings,
  outputChannel: vscodeType.OutputChannel,
): Promise<string> {
  const outputDirectory =
    target.directorySegments.length > 0
      ? vscode.Uri.joinPath(workspaceRootUri, ...target.directorySegments)
      : workspaceRootUri;

  if (target.directorySegments.length > 0) {
    await ensureWorkspaceDirectory(vscode, outputDirectory);
  }

  const outFile = vscode.Uri.joinPath(outputDirectory, target.fileName);

  await vscode.workspace.fs.writeFile(
    outFile,
    new TextEncoder().encode(bundleMarkdown(result, settings)),
  );

  outputChannel.appendLine(`[flatten] wrote ${result.included} file(s) to ${target.relativePath}.`);

  await vscode.window.showTextDocument(outFile);

  return target.relativePath;
}

async function resolveConfiguredIncludes(
  vscode: typeof vscodeType,
  workspaceRootUri: vscodeType.Uri,
  includes: string[],
): Promise<{ sources: FlattenSource[]; problems: string[] }> {
  const sources: FlattenSource[] = [];
  const problems: string[] = [];
  const seen = new Set<string>();

  const addPath = (uri: vscodeType.Uri): void => {
    const key = uri.toString();

    if (!seen.has(key)) {
      seen.add(key);
      sources.push({ kind: "path", uri });
    }
  };

  for (const include of includes) {
    const normalized = normalizedPattern(include);

    const segments = normalized.split("/").filter(Boolean);

    if (segments.length === 0) {
      problems.push(`Ignored empty include entry "${include}".`);
      continue;
    }

    if (segments.some((segment) => segment === "." || segment === "..")) {
      problems.push(`Ignored include entry outside the workspace: "${include}".`);
      continue;
    }

    if (isGlobPattern(normalized)) {
      /*
       * A literal path wins over the glob interpretation. This keeps folders
       * such as `src/app/[slug]` or `src/{draft}` working even though their
       * names contain glob syntax.
       */
      const literalUri = vscode.Uri.joinPath(workspaceRootUri, ...segments);

      try {
        await vscode.workspace.fs.stat(literalUri);
        addPath(literalUri);
        continue;
      } catch {
        // Not a real path; expand it as a glob below.
      }

      /*
       * Start traversal at the literal prefix (`node_modules` for a markdown
       * glob rooted there). Matching still uses the full pattern against the
       * workspace-relative path.
       */
      const baseUri = vscode.Uri.joinPath(workspaceRootUri, ...globBaseSegments(normalized));
      const key = `glob:${normalized}`;

      if (!seen.has(key)) {
        seen.add(key);
        sources.push({ kind: "glob", pattern: normalized, baseUri });
      }

      continue;
    }

    addPath(vscode.Uri.joinPath(workspaceRootUri, ...segments));
  }

  return { sources, problems };
}

/*
 * Shared by the write and clipboard variants of the configured command:
 * choose a configuration, resolve its includes, collect the files, then either
 * write the bundle or put the same text on the clipboard.
 */
async function runConfiguredFlatten(
  vscode: typeof vscodeType,
  workspaceRootUri: vscodeType.Uri,
  outputChannel: vscodeType.OutputChannel,
  request: unknown,
  mode: "write" | "clipboard",
): Promise<ConfiguredRunResult | undefined> {
  const configuredRequest = parseConfiguredRequest(request);
  const configurations = listFlattenConfigurations(vscode, workspaceRootUri);

  for (const problem of configurations.problems) {
    outputChannel.appendLine(`[flatten] ${problem}`);
  }

  const baseAvailable = configurations.base.settings.include.length > 0;
  const candidates: FlattenConfiguration[] = [];

  if (baseAvailable) {
    candidates.push(configurations.base);
  }

  candidates.push(...configurations.profiles.values());

  const findConfiguration = (key: string): FlattenConfiguration | undefined => {
    const profile = configurations.profiles.get(key);

    if (profile != null) {
      return profile;
    }

    return key === BASE_CONFIGURATION_KEY && baseAvailable ? configurations.base : undefined;
  };

  let selected: FlattenConfiguration | undefined;

  if (configuredRequest.configuration != null) {
    selected = findConfiguration(configuredRequest.configuration);

    if (selected == null) {
      await vscode.window.showWarningMessage(
        `Flatten: unknown configuration "${configuredRequest.configuration}".` +
          (candidates.length > 0
            ? ` Available: ${candidates.map((candidate) => candidate.key).join(", ")}.`
            : ""),
      );

      return;
    }
  } else if (configurations.profiles.size === 0) {
    selected = configurations.base;
  } else if (!configuredRequest.interactive) {
    const defaultKey = configurations.defaultConfiguration;

    if (defaultKey != null) {
      selected = findConfiguration(defaultKey);
    }

    if (selected == null && configurations.profiles.size === 1) {
      selected = configurations.profiles.values().next().value;
    }

    if (selected == null) {
      await vscode.window.showWarningMessage(
        "Flatten: multiple configurations; use `flatten --config <name>` or set " +
          `"${CONFIG_SECTION}.${SETTING_DEFAULT_CONFIGURATION}". Available: ` +
          `${candidates.map((candidate) => candidate.key).join(", ")}.`,
      );

      return;
    }
  } else if (candidates.length === 1) {
    selected = candidates[0];
  } else {
    const ordered = [...candidates];
    const defaultKey = configurations.defaultConfiguration;

    if (defaultKey != null) {
      const index = ordered.findIndex((candidate) => candidate.key === defaultKey);

      if (index > 0) {
        ordered.unshift(...ordered.splice(index, 1));
      }
    }

    const picked = await vscode.window.showQuickPick(
      ordered.map((candidate) => ({
        label: candidate.key,
        description:
          candidate === configurations.base
            ? "top-level dataverseIde.flatten.*"
            : candidate.settings.include.slice(0, 2).join(", "),
        detail:
          mode === "write"
            ? `writes ${
                resolveOutputTarget(
                  candidate.settings.outputSegments,
                  candidate.settings.name,
                  DEFAULT_CONFIGURED_NAME,
                ).relativePath
              }`
            : `copies ${candidate.settings.include.slice(0, 3).join(", ")}`,
        configuration: candidate,
      })),
      {
        title:
          mode === "clipboard" ? "Flatten: Copy configuration" : "Flatten: Choose a configuration",
      },
    );

    if (picked == null) {
      return;
    }

    selected = picked.configuration;
  }

  if (selected == null) {
    selected = configurations.base;
  }

  if (selected.settings.include.length === 0) {
    const settingHint =
      selected.key === BASE_CONFIGURATION_KEY
        ? `"${CONFIG_SECTION}.${SETTING_INCLUDE}"`
        : `"${CONFIG_SECTION}.${SETTING_CONFIGURATIONS}.${selected.key}.include" ` +
          "(or a top-level include)";

    await vscode.window.showWarningMessage(
      `Flatten: set ${settingHint} to at least one workspace-relative file or folder.`,
    );

    return;
  }

  const resolved = await resolveConfiguredIncludes(
    vscode,
    workspaceRootUri,
    selected.settings.include,
  );

  for (const problem of resolved.problems) {
    outputChannel.appendLine(`[flatten] ${problem}`);
  }

  if (resolved.sources.length === 0) {
    await vscode.window.showWarningMessage(
      `Flatten: no valid paths or globs in "${
        selected.key === BASE_CONFIGURATION_KEY
          ? `${CONFIG_SECTION}.${SETTING_INCLUDE}`
          : `${CONFIG_SECTION}.${SETTING_CONFIGURATIONS}.${selected.key}.include`
      }".`,
    );

    return;
  }

  const target = resolveOutputTarget(
    selected.settings.outputSegments,
    selected.settings.name,
    DEFAULT_CONFIGURED_NAME,
  );
  const result = await collectSections(
    vscode,
    workspaceRootUri,
    resolved.sources,
    selected.settings,
    outputChannel,
    new Set([target.relativePath]),
  );

  if (result.files.length === 0) {
    await vscode.window.showWarningMessage(
      "Flatten: no readable text files in the configured includes.",
    );

    return;
  }

  if (mode === "clipboard") {
    await vscode.env.clipboard.writeText(bundleMarkdown(result, selected.settings));
    outputChannel.appendLine(
      `[flatten] copied ${result.included} file(s) from "${selected.key}" to the clipboard.`,
    );

    if (configuredRequest.interactive) {
      void vscode.window.showInformationMessage(
        `Flatten: copied ${result.included} file(s) from "${selected.key}" to the clipboard.`,
      );
    }

    return { mode, configuration: selected.key, files: result.included };
  }

  const path = await writeBundle(
    vscode,
    workspaceRootUri,
    target,
    result,
    selected.settings,
    outputChannel,
  );

  return { mode, configuration: selected.key, files: result.included, path };
}

export default {
  id: "flatten",

  async activate(context: ExtensionContext): Promise<vscodeType.Disposable | void> {
    const { vscode, outputChannel } = context;

    await contributeExtensionManifest({
      id: "flatten",
      displayName: "Dataverse IDE Flatten",
      description: "Combine selected or configured files into a single markdown document.",
      commands: [
        {
          command: COMMAND_FLATTEN_SELECTED,
          title: "Flatten: Combine Selected Files into Markdown",
        },
        {
          command: COMMAND_FLATTEN_CONFIGURED,
          title: "Flatten: Combine Configured Files into Markdown",
        },
        {
          command: COMMAND_FLATTEN_COPY_CONFIGURED,
          title: "Flatten: Copy Configured Files to Clipboard",
        },
      ],
      configuration: {
        title: "Dataverse IDE Flatten",
        properties: {
          [`${CONFIG_SECTION}.${SETTING_NAME}`]: {
            type: "string",
            default: DEFAULT_CONFIGURED_NAME,
            scope: "window",
            markdownDescription:
              "Output path used by `Flatten: Combine Configured Files into Markdown`, relative " +
              "to `dataverseIde.flatten.outputDirectory`. The path may contain folders, which " +
              "are created as needed, and the extension is kept as written. `.md` is appended " +
              "when the name has no extension. The file is replaced on each run. " +
              "Example: `context/src.txt`.",
          },

          [`${CONFIG_SECTION}.${SETTING_INCLUDE}`]: {
            type: "array",
            items: { type: "string" },
            default: [],
            scope: "window",
            markdownDescription:
              "Workspace-relative files, folders and glob patterns included by " +
              "`Flatten: Combine Configured Files into Markdown`. Folders are expanded " +
              "recursively; `.git`, `_git`, `node_modules`, `.ide-build` and `dist` are skipped unless " +
              "a glob starts inside them. Globs use picomatch syntax (`*`, `**`, `?`, " +
              '`{a,b}`, `[...]`). Example: `["src", "node_modules/**/*.{md,d.ts}"]`.',
          },

          [`${CONFIG_SECTION}.${SETTING_EXCLUDE}`]: {
            type: "array",
            items: { type: "string" },
            default: [],
            scope: "window",
            markdownDescription:
              "Glob patterns skipped while expanding selected folders and includes, matched " +
              "against workspace-relative paths. Useful for generated or noisy files such as " +
              '`["**/*.map", "**/*.min.*", "**/package-lock.json"]`. Explicitly selected ' +
              "files are always included.",
          },

          [`${CONFIG_SECTION}.${SETTING_MAX_FILE_BYTES}`]: {
            type: "number",
            default: DEFAULT_MAX_FILE_BYTES,
            minimum: 0,
            scope: "window",
            markdownDescription:
              "Files larger than this many bytes are replaced by a short note instead of " +
              "having their full text embedded. Prevents a single minified or generated file " +
              "from filling the bundle. Set to `0` for no limit.",
          },

          [`${CONFIG_SECTION}.${SETTING_OUTPUT_DIRECTORY}`]: {
            type: "string",
            default: "",
            scope: "window",
            markdownDescription:
              "Workspace-relative folder where bundles are written. Empty writes to the " +
              "workspace root. Missing folders are created, and `.`/`..` segments are ignored. " +
              "`name`/`selectionName` may add subfolders below this base. Example: `.flatten`.",
          },

          [`${CONFIG_SECTION}.${SETTING_INCLUDE_HIDDEN}`]: {
            type: "boolean",
            default: true,
            scope: "window",
            markdownDescription:
              "Include dotfiles and dot-folders when expanding a selected folder or a glob " +
              "include. Explicitly selected paths are always included.",
          },

          [`${CONFIG_SECTION}.${SETTING_HEADER}`]: {
            type: "boolean",
            default: true,
            scope: "window",
            markdownDescription:
              "Write the generated title and timestamp at the top of the bundle. Disable for " +
              "reproducible output that diffs cleanly between runs.",
          },

          [`${CONFIG_SECTION}.${SETTING_LINE_NUMBERS}`]: {
            type: "boolean",
            default: false,
            scope: "window",
            markdownDescription:
              "Prefix every bundled line with its line number. Handy when the bundle is chat " +
              "context you want to refer to by line, but the numbers become part of the code " +
              "text, so leave this off when the model should copy code verbatim.",
          },

          [`${CONFIG_SECTION}.${SETTING_MANIFEST}`]: {
            type: "boolean",
            default: false,
            scope: "window",
            markdownDescription:
              "Add a `## Files` summary listing each bundled path, line count and size before " +
              "the file sections. Useful when a chat client may truncate the bundle.",
          },

          [`${CONFIG_SECTION}.${SETTING_CONFIGURATIONS}`]: {
            type: "object",
            default: {},
            scope: "window",
            additionalProperties: {
              type: "object",
              properties: {
                include: {
                  type: "array",
                  items: { type: "string" },
                  markdownDescription: "Workspace-relative files, folders and glob patterns.",
                },
                exclude: {
                  type: "array",
                  items: { type: "string" },
                  markdownDescription:
                    "Glob patterns skipped while expanding folders and globs. Replaces the " +
                    "top-level exclude list when present.",
                },
                name: {
                  type: "string",
                  markdownDescription:
                    "Output path relative to `outputDirectory`; folders are created and the " +
                    "extension is preserved. Defaults to the configuration name.",
                },
                outputDirectory: {
                  type: "string",
                  markdownDescription:
                    "Workspace-relative output folder. Overrides the top-level value; use an " +
                    "empty string to write from the workspace root.",
                },
                maxFileBytes: { type: "number", minimum: 0 },
                includeHidden: { type: "boolean" },
                header: { type: "boolean" },
                lineNumbers: { type: "boolean" },
                manifest: { type: "boolean" },
              },
              additionalProperties: false,
            },
            markdownDescription:
              "Named configurations keyed by name. Each entry overrides the matching top-level " +
              "`dataverseIde.flatten.*` setting; omitted keys are inherited. `include` and " +
              "`exclude` replace the top-level lists rather than appending to them. " +
              "Run one with `flatten --config <name>` or pick it from the configured-files " +
              'command. Example: `{ "context": { "name": "context/src.txt", ' +
              '"include": ["src"] } }`.',
          },

          [`${CONFIG_SECTION}.${SETTING_DEFAULT_CONFIGURATION}`]: {
            type: "string",
            default: "",
            scope: "window",
            markdownDescription:
              "Named configuration used by `flatten --configured` and other non-interactive " +
              "runs. Leave empty to use the single named configuration automatically, or the " +
              "top-level settings when no named configurations exist. The command palette " +
              "shows a picker whenever more than one configuration is available.",
          },

          [`${CONFIG_SECTION}.${SETTING_SELECTION_NAME}`]: {
            type: "string",
            default: "",
            scope: "window",
            markdownDescription:
              "Output name template for `Flatten: Combine Selected Files into Markdown`. " +
              "Tokens: `${slug}` (selected folder slug), `${n}` (auto-incrementing number), " +
              "`${date}` (`YYYY-MM-DD`) and `${ext}` (from `selectionExtension`). The path is " +
              "relative to `outputDirectory`, may contain folders, and keeps its extension; " +
              "`.md` is appended when omitted. Without `${n}` the file is replaced each run. " +
              "Leave empty for the legacy `#<folders>#<n>.md` names.",
          },

          [`${CONFIG_SECTION}.${SETTING_SELECTION_EXTENSION}`]: {
            type: "string",
            default: DEFAULT_SELECTION_EXTENSION,
            scope: "window",
            markdownDescription:
              "Extension used by the `${ext}` token in `dataverseIde.flatten.selectionName`. " +
              "Do not include the dot. Example: `txt`.",
          },
        },
      },
      menus: [
        {
          menu: "explorer/context",
          command: COMMAND_FLATTEN_SELECTED,
          group: "dataverse@70",
        },
      ],
      readme: true,
    });

    const flattenCommand = vscode.commands.registerCommand(
      COMMAND_FLATTEN_SELECTED,
      async (...args: unknown[]) => {
        /*
         * Context-menu invocations pass the focused resource *and* the full
         * selection array as separate arguments, so merge every argument
         * instead of reading only the first one (which collapsed a
         * multi-selection to the single clicked file).
         */
        const uris: vscodeType.Uri[] = [];
        const seenUris = new Set<string>();

        for (const arg of args) {
          for (const uri of toUris(arg)) {
            const key = uri.toString();

            if (!seenUris.has(key)) {
              seenUris.add(key);
              uris.push(uri);
            }
          }
        }

        /*
         * Command-palette / welcome-page invocations have no selection; fall
         * back to the active editor so the action still does something useful.
         */
        if (uris.length === 0) {
          const activeUri = vscode.window.activeTextEditor?.document.uri;

          if (activeUri != null && activeUri.scheme === "file") {
            const rootPath = context.workspaceRootUri.path.replace(/\/+$/, "");
            const activePath = activeUri.path.replace(/\/+$/, "");

            if (
              rootPath.length === 0 ||
              activePath === rootPath ||
              activePath.startsWith(`${rootPath}/`)
            ) {
              uris.push(activeUri);
            }
          }
        }

        if (uris.length === 0) {
          await vscode.window.showWarningMessage(
            "Flatten: select one or more files in the explorer first.",
          );

          return;
        }

        const configurations = listFlattenConfigurations(vscode, context.workspaceRootUri);

        for (const problem of configurations.problems) {
          outputChannel.appendLine(`[flatten] ${problem}`);
        }

        const settings = configurations.base.settings;

        const result = await collectSections(
          vscode,
          context.workspaceRootUri,
          uris.map((uri) => ({ kind: "path" as const, uri })),
          settings,
          outputChannel,
        );

        if (result.files.length === 0) {
          await vscode.window.showWarningMessage(
            "Flatten: no readable text files in the selection.",
          );

          return;
        }

        const resolvedTarget = await selectionOutputTarget(
          vscode,
          context.workspaceRootUri,
          settings,
          result.selections,
        );

        if (resolvedTarget.target == null) {
          await vscode.window.showWarningMessage(
            `Flatten: ${resolvedTarget.problem ?? "could not resolve the output name"}.`,
          );

          return;
        }

        /*
         * A custom selection template can point at a file inside the selected
         * folder. Drop it if it was collected so the bundle never contains
         * itself.
         */
        dropBundledPath(result, resolvedTarget.target.relativePath);

        if (result.files.length === 0) {
          await vscode.window.showWarningMessage(
            "Flatten: no readable text files in the selection.",
          );

          return;
        }

        return writeBundle(
          vscode,
          context.workspaceRootUri,
          resolvedTarget.target,
          result,
          settings,
          outputChannel,
        );
      },
    );

    const flattenConfiguredCommand = vscode.commands.registerCommand(
      COMMAND_FLATTEN_CONFIGURED,
      async (request?: unknown) => {
        const result = await runConfiguredFlatten(
          vscode,
          context.workspaceRootUri,
          outputChannel,
          request,
          "write",
        );

        return result?.mode === "write" ? result.path : undefined;
      },
    );

    const flattenCopyConfiguredCommand = vscode.commands.registerCommand(
      COMMAND_FLATTEN_COPY_CONFIGURED,
      async (request?: unknown) => {
        const result = await runConfiguredFlatten(
          vscode,
          context.workspaceRootUri,
          outputChannel,
          request,
          "clipboard",
        );

        return result?.mode === "clipboard" ? result.files : undefined;
      },
    );

    const terminalCommand = registerFlattenTerminalCommands(vscode, context.workspaceRootUri);

    outputChannel.appendLine("[flatten] extension activated.");

    return {
      dispose() {
        flattenCommand.dispose();
        flattenConfiguredCommand.dispose();
        flattenCopyConfiguredCommand.dispose();
        terminalCommand.dispose();
      },
    };
  },
} satisfies IdeExtension;

async function readSection(
  vscode: typeof vscodeType,
  workspaceRootUri: vscodeType.Uri,
  uri: vscodeType.Uri,
  settings: FlattenSettings,
): Promise<FlattenFile | undefined> {
  const relativePath = workspaceRelativePath(vscode, workspaceRootUri, uri);

  if (!TEXT_EXTENSIONS.has(extensionOf(uri))) {
    return {
      path: relativePath,
      section: `## ${relativePath}\n\n_(binary or unsupported file type - skipped)_`,
      lines: 0,
      bytes: 0,
    };
  }

  try {
    const bytes = await vscode.workspace.fs.readFile(uri);

    if (settings.maxFileBytes > 0 && bytes.byteLength > settings.maxFileBytes) {
      return {
        path: relativePath,
        section:
          `## ${relativePath}\n\n_(file is ${formatBytes(bytes.byteLength)}, above the ` +
          `dataverseIde.flatten.maxFileBytes limit - skipped)_`,
        lines: 0,
        bytes: bytes.byteLength,
      };
    }

    const text = new TextDecoder().decode(bytes).replace(/\s+$/, "");
    const lines = text === "" ? 0 : text.split(/\r\n|\r|\n/).length;
    const body = settings.lineNumbers ? withLineNumbers(text) : text;

    return {
      path: relativePath,
      section: `## ${relativePath}\n\n${fencedBlock(languageTag(uri), body)}`,
      lines,
      bytes: bytes.byteLength,
    };
  } catch {
    return undefined;
  }
}
