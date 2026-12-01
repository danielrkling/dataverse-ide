import type * as vscodeType from "vscode";

import { contributeExtensionManifest } from "../api.js";

import { createGlobMatcher, globBaseSegments, globStartsInside, isGlobPattern } from "./glob.js";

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

const CONFIG_SECTION = "dataverseIde.flatten";
const SETTING_NAME = "name";
const SETTING_INCLUDE = "include";
const SETTING_EXCLUDE = "exclude";
const SETTING_MAX_FILE_BYTES = "maxFileBytes";
const SETTING_OUTPUT_DIRECTORY = "outputDirectory";
const SETTING_INCLUDE_HIDDEN = "includeHidden";
const SETTING_HEADER = "header";
const SETTING_LINE_NUMBERS = "lineNumbers";
const SETTING_MANIFEST = "manifest";
const DEFAULT_CONFIGURED_NAME = "flatten";
const DEFAULT_MAX_FILE_BYTES = 400_000;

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

/*
 * Settings shared by both flatten commands. `exclude` is compiled to
 * matchers up front so traversal never re-parses the same patterns for
 * every file.
 */
type FlattenSettings = {
  exclude: Array<(path: string) => boolean>;
  maxFileBytes: number;
  outputSegments: string[];
  includeHidden: boolean;
  header: boolean;
  lineNumbers: boolean;
  manifest: boolean;
};

function normalizedPattern(value: string): string {
  return value
    .trim()
    .replaceAll("\\", "/")
    .replace(/^\.?\//, "")
    .replace(/\/+$/, "");
}

function stringEntries(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === "string")
    : [];
}

/*
 * The configured output folder is a workspace-relative path. `.` and `..`
 * segments are dropped so a bundle can never be written outside the
 * workspace, and characters that are awkward in browser or Windows file
 * systems are replaced with `-`.
 */
function outputDirectorySegments(value: string | undefined): string[] {
  return (value ?? "")
    .trim()
    .replaceAll("\\", "/")
    .split("/")
    .map((segment) => segment.trim())
    .filter((segment) => segment !== "" && segment !== "." && segment !== "..")
    .map((segment) => segment.replace(/[<>:"|?*~]+/g, "-").replace(/[.\s]+$/g, ""))
    .filter((segment) => segment !== "");
}

function readFlattenSettings(
  vscode: typeof vscodeType,
  workspaceRootUri: vscodeType.Uri,
): FlattenSettings {
  const config = vscode.workspace.getConfiguration(CONFIG_SECTION, workspaceRootUri);

  const exclude = stringEntries(config.get<unknown>(SETTING_EXCLUDE, []))
    .map(normalizedPattern)
    .filter((pattern) => pattern !== "")
    .map((pattern) => createGlobMatcher(pattern));

  const rawMaxFileBytes = config.get<number>(SETTING_MAX_FILE_BYTES, DEFAULT_MAX_FILE_BYTES);
  const maxFileBytes =
    typeof rawMaxFileBytes === "number" && Number.isFinite(rawMaxFileBytes) && rawMaxFileBytes >= 0
      ? Math.floor(rawMaxFileBytes)
      : DEFAULT_MAX_FILE_BYTES;

  return {
    exclude,
    maxFileBytes,
    outputSegments: outputDirectorySegments(config.get<string>(SETTING_OUTPUT_DIRECTORY, "")),
    includeHidden: config.get<boolean>(SETTING_INCLUDE_HIDDEN, true),
    header: config.get<boolean>(SETTING_HEADER, true),
    lineNumbers: config.get<boolean>(SETTING_LINE_NUMBERS, false),
    manifest: config.get<boolean>(SETTING_MANIFEST, false),
  };
}

function outputDirectoryUri(
  vscode: typeof vscodeType,
  workspaceRootUri: vscodeType.Uri,
  settings: FlattenSettings,
): vscodeType.Uri {
  return settings.outputSegments.length > 0
    ? vscode.Uri.joinPath(workspaceRootUri, ...settings.outputSegments)
    : workspaceRootUri;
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

async function outputFileName(
  vscode: typeof vscodeType,
  outputDirectory: vscodeType.Uri,
  selections: Array<{ path: string; isDirectory: boolean }>,
): Promise<string> {
  const slug = selectionSlug(selections);
  const number = await nextBundleNumber(vscode, outputDirectory);

  return `#${slug != null ? `${slug}#` : ""}${number}.md`;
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
): Promise<FlattenResult> {
  const files: FlattenFile[] = [];
  const selections: FlattenSelection[] = [];
  const seenFiles = new Set<string>();
  let included = 0;
  let skipped = 0;

  const addFiles = async (uris: vscodeType.Uri[]): Promise<void> => {
    for (const uri of uris) {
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
  outputDirectory: vscodeType.Uri,
  outputSegments: string[],
  fileName: string,
  result: FlattenResult,
  settings: FlattenSettings,
  outputChannel: vscodeType.OutputChannel,
): Promise<string> {
  if (outputSegments.length > 0) {
    await ensureWorkspaceDirectory(vscode, outputDirectory);
  }

  const outFile = vscode.Uri.joinPath(outputDirectory, fileName);
  const relativePath = [...outputSegments, fileName].join("/");

  await vscode.workspace.fs.writeFile(
    outFile,
    new TextEncoder().encode(bundleMarkdown(result, settings)),
  );

  outputChannel.appendLine(`[flatten] wrote ${result.included} file(s) to ${relativePath}.`);

  await vscode.window.showTextDocument(outFile);

  return relativePath;
}

/*
 * The configured output name is a file name, not a path: separators and
 * characters that are invalid on Windows are replaced, `~` is removed
 * because Chromium's File System Access API rejects it, and `.md` is
 * appended when the setting omits it.
 */
function configuredFileName(value: string | undefined): string {
  const trimmed = (value ?? "").trim();
  const base = trimmed.toLowerCase().endsWith(".md") ? trimmed.slice(0, -3) : trimmed;

  const safe = base.replace(/[\\/:*?"<>|~]+/g, "-").replace(/^[.\s]+|[.\s]+$/g, "");

  return `${safe.length > 0 ? safe : DEFAULT_CONFIGURED_NAME}.md`;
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
      ],
      configuration: {
        title: "Dataverse IDE Flatten",
        properties: {
          [`${CONFIG_SECTION}.${SETTING_NAME}`]: {
            type: "string",
            default: DEFAULT_CONFIGURED_NAME,
            scope: "window",
            markdownDescription:
              "Output file name used by `Flatten: Combine Configured Files into Markdown`. " +
              "`.md` is appended when omitted. The bundle is written to " +
              "`dataverseIde.flatten.outputDirectory` (the workspace root by default) " +
              "and replaced on each run.",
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
              "Example: `.flatten`.",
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

        const settings = readFlattenSettings(vscode, context.workspaceRootUri);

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

        const outputDirectory = outputDirectoryUri(vscode, context.workspaceRootUri, settings);
        const fileName = await outputFileName(vscode, outputDirectory, result.selections);

        return writeBundle(
          vscode,
          outputDirectory,
          settings.outputSegments,
          fileName,
          result,
          settings,
          outputChannel,
        );
      },
    );

    const flattenConfiguredCommand = vscode.commands.registerCommand(
      COMMAND_FLATTEN_CONFIGURED,
      async () => {
        const config = vscode.workspace.getConfiguration(CONFIG_SECTION, context.workspaceRootUri);
        const settings = readFlattenSettings(vscode, context.workspaceRootUri);
        const rawIncludes = config.get<unknown>(SETTING_INCLUDE, []);
        const problems: string[] = [];

        if (!Array.isArray(rawIncludes)) {
          problems.push(`"${CONFIG_SECTION}.${SETTING_INCLUDE}" must be an array of paths.`);
        }

        const includes = Array.isArray(rawIncludes)
          ? rawIncludes.filter((entry): entry is string => typeof entry === "string")
          : [];

        if (Array.isArray(rawIncludes) && includes.length !== rawIncludes.length) {
          problems.push(
            'Ignored non-string entries in "' + `${CONFIG_SECTION}.${SETTING_INCLUDE}".`,
          );
        }

        if (includes.length === 0) {
          await vscode.window.showWarningMessage(
            `Flatten: set "${CONFIG_SECTION}.${SETTING_INCLUDE}" to at least one ` +
              "workspace-relative file or folder.",
          );

          return;
        }

        const resolved = await resolveConfiguredIncludes(
          vscode,
          context.workspaceRootUri,
          includes,
        );

        problems.push(...resolved.problems);

        if (resolved.sources.length === 0) {
          await vscode.window.showWarningMessage(
            `Flatten: no valid paths or globs in "${CONFIG_SECTION}.${SETTING_INCLUDE}".`,
          );

          return;
        }

        for (const problem of problems) {
          outputChannel.appendLine(`[flatten] ${problem}`);
        }

        const result = await collectSections(
          vscode,
          context.workspaceRootUri,
          resolved.sources,
          settings,
          outputChannel,
        );

        if (result.files.length === 0) {
          await vscode.window.showWarningMessage(
            "Flatten: no readable text files in the configured includes.",
          );

          return;
        }

        const fileName = configuredFileName(config.get<string>(SETTING_NAME));
        const outputDirectory = outputDirectoryUri(vscode, context.workspaceRootUri, settings);

        return writeBundle(
          vscode,
          outputDirectory,
          settings.outputSegments,
          fileName,
          result,
          settings,
          outputChannel,
        );
      },
    );

    const terminalCommand = registerFlattenTerminalCommands(vscode, context.workspaceRootUri);

    outputChannel.appendLine("[flatten] extension activated.");

    return {
      dispose() {
        flattenCommand.dispose();
        flattenConfiguredCommand.dispose();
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
