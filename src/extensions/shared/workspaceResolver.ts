/*
 * Async workspace reader + package resolver used by the direct-fs Node
 * runtime.
 *
 * The loader reads only the files the module graph actually reaches through
 * vscode.workspace.fs. There is no workspace-wide collection, no node_modules
 * manifest scan and no lazy probe rounds.
 */

import {
  COMPANION_EXTENSIONS,
  INDEX_TRAILS,
  hasFileExtension,
  normalizePath,
  parseJsonSafe,
  splitPackageSpec,
} from "./packageResolver.js";

/*
 * The Node runtime behaves like Node (process.platform is linux), so package
 * exports prefer node/import/require/default. "browser" is deliberately absent:
 * packages such as sql.js put a browser-only fetch loader first when "browser"
 * is active, while their default Node entry uses fs.
 */
const NODE_EXPORT_CONDITIONS = new Set(["node", "import", "require", "module", "default"]);

/*
 * Packages whose published Node entry loads a native addon that cannot run in
 * the browser workspace runtime. When the wasm replacement is installed, map
 * the bare import onto it so tools such as Tailwind CLI work unchanged.
 */
const BROWSER_PACKAGE_ALIASES: Record<string, string> = {
  lightningcss: "lightningcss-wasm",
};

export type WorkspaceReader = {
  /**
   * Reads a workspace-relative UTF-8 text file. Returns undefined when the
   * file does not exist or cannot be read.
   */
  readText: (path: string) => Promise<string | undefined>;
};

type PackageJson = Record<string, unknown>;

export type PackageResolver = {
  resolveBareImport: (specifier: string, fromDir?: string) => Promise<string | undefined>;
  resolvePackageImport: (specifier: string, importer: string) => Promise<string | undefined>;
};

/*
 * Resolves a conditional target object using package key order, matching
 * Node-style conditional exports behavior. Package authors control condition
 * priority by object key order, not by the order of our condition set.
 */
function resolveConditionalTarget(target: unknown): string | undefined {
  if (typeof target === "string") {
    return target;
  }

  if (Array.isArray(target)) {
    for (const candidate of target) {
      const resolved = resolveConditionalTarget(candidate);

      if (resolved != null) {
        return resolved;
      }
    }

    return undefined;
  }

  if (typeof target !== "object" || target == null) {
    return undefined;
  }

  for (const key of Object.keys(target as Record<string, unknown>)) {
    if (!NODE_EXPORT_CONDITIONS.has(key)) {
      continue;
    }

    const resolved = resolveConditionalTarget((target as Record<string, unknown>)[key]);

    if (resolved != null) {
      return resolved;
    }
  }

  return undefined;
}

function packageTargetPath(packageDirectory: string, target: string): string | undefined {
  if (!target.startsWith("./")) {
    return undefined;
  }

  return normalizePath(`${packageDirectory}/${target}`);
}

/** Direct-read package resolver: package.json exports/imports + browser entry fields. */
export function createPackageResolver(reader: WorkspaceReader): PackageResolver {
  const packageJsonCache = new Map<string, Promise<PackageJson | undefined>>();

  async function readPackageJson(packageDirectory: string): Promise<PackageJson | undefined> {
    const packageJsonPath = `${packageDirectory}/package.json`;

    const existing = packageJsonCache.get(packageJsonPath);

    if (existing != null) {
      return existing;
    }

    const pending = reader.readText(packageJsonPath).then((text) => {
      if (text == null) {
        return undefined;
      }

      return parseJsonSafe(text);
    });

    packageJsonCache.set(packageJsonPath, pending);

    return pending;
  }

  async function lookup(path: string): Promise<string | undefined> {
    const normalized = normalizePath(path);

    if ((await reader.readText(normalized)) != null) {
      return normalized;
    }

    if (hasFileExtension(normalized)) {
      return undefined;
    }

    for (const extension of COMPANION_EXTENSIONS) {
      const candidate = `${normalized}${extension}`;

      if ((await reader.readText(candidate)) != null) {
        return candidate;
      }
    }

    for (const trail of INDEX_TRAILS) {
      const candidate = `${normalized}${trail}`;

      if ((await reader.readText(candidate)) != null) {
        return candidate;
      }
    }

    return undefined;
  }

  async function resolveExportTarget(
    packageDirectory: string,
    target: string,
  ): Promise<string | undefined> {
    const path = packageTargetPath(packageDirectory, target);

    if (path == null) {
      return undefined;
    }

    return lookup(path);
  }

  async function resolveExportsField(
    exportsField: unknown,
    subpath: string,
    packageDirectory: string,
  ): Promise<string | undefined> {
    if (exportsField == null) {
      return undefined;
    }

    if (typeof exportsField === "string") {
      if (subpath.length > 0) {
        return undefined;
      }

      return resolveExportTarget(packageDirectory, exportsField);
    }

    if (Array.isArray(exportsField)) {
      for (const candidate of exportsField) {
        const resolved = await resolveExportsField(candidate, subpath, packageDirectory);

        if (resolved != null) {
          return resolved;
        }
      }

      return undefined;
    }

    if (typeof exportsField !== "object") {
      return undefined;
    }

    const map = exportsField as Record<string, unknown>;

    const requestedSubpath = subpath.length === 0 ? "." : `./${subpath.replace(/^\.\//, "")}`;

    const hasSubpathEntries = Object.keys(map).some((key) => key === "." || key.startsWith("./"));

    if (hasSubpathEntries) {
      const directTarget = map[requestedSubpath];

      if (directTarget != null) {
        return resolveExportsField(directTarget, "", packageDirectory);
      }

      for (const [pattern, target] of Object.entries(map)) {
        if (!pattern.includes("*")) {
          continue;
        }

        const starIndex = pattern.indexOf("*");
        const prefix = pattern.slice(0, starIndex);
        const suffix = pattern.slice(starIndex + 1);

        if (
          !requestedSubpath.startsWith(prefix) ||
          !requestedSubpath.endsWith(suffix) ||
          requestedSubpath.length < prefix.length + suffix.length
        ) {
          continue;
        }

        const wildcard = requestedSubpath.slice(
          prefix.length,
          requestedSubpath.length - suffix.length,
        );

        if (typeof target === "string") {
          return resolveExportTarget(packageDirectory, target.replaceAll("*", wildcard));
        }

        const conditionalTarget = resolveConditionalTarget(target);

        if (conditionalTarget != null) {
          return resolveExportTarget(packageDirectory, conditionalTarget.replaceAll("*", wildcard));
        }
      }

      return undefined;
    }

    const conditionalTarget = resolveConditionalTarget(map);

    if (conditionalTarget == null) {
      return undefined;
    }

    return resolveExportTarget(packageDirectory, conditionalTarget);
  }

  async function findPackageRoot(importer: string): Promise<string | undefined> {
    const segments = normalizePath(importer)
      .split("/")
      .filter((segment) => segment.length > 0);

    segments.pop();

    for (let index = segments.length; index >= 0; index -= 1) {
      const directory = segments.slice(0, index).join("/");
      const packageJsonPath = directory.length > 0 ? `${directory}/package.json` : "package.json";

      if ((await reader.readText(packageJsonPath)) != null) {
        return directory;
      }
    }

    return undefined;
  }

  async function resolvePackageImport(
    specifier: string,
    importer: string,
    depth = 0,
  ): Promise<string | undefined> {
    if (depth > 3) {
      return undefined;
    }

    const packageDirectory = await findPackageRoot(importer);

    if (packageDirectory == null) {
      return undefined;
    }

    const packageJson = await readPackageJson(packageDirectory);

    if (
      packageJson?.imports == null ||
      typeof packageJson.imports !== "object" ||
      Array.isArray(packageJson.imports)
    ) {
      return undefined;
    }

    const imports = packageJson.imports as Record<string, unknown>;

    let target = imports[specifier];
    let wildcard: string | undefined;

    if (target == null) {
      for (const [pattern, candidate] of Object.entries(imports)) {
        if (!pattern.includes("*")) {
          continue;
        }

        const starIndex = pattern.indexOf("*");
        const prefix = pattern.slice(0, starIndex);
        const suffix = pattern.slice(starIndex + 1);

        if (
          !specifier.startsWith(prefix) ||
          !specifier.endsWith(suffix) ||
          specifier.length < prefix.length + suffix.length
        ) {
          continue;
        }

        wildcard = specifier.slice(prefix.length, specifier.length - suffix.length);
        target = candidate;
        break;
      }
    }

    if (target == null) {
      return undefined;
    }

    const conditionalTarget = resolveConditionalTarget(target);

    if (conditionalTarget == null) {
      return undefined;
    }

    const substituted =
      wildcard == null ? conditionalTarget : conditionalTarget.replaceAll("*", wildcard);

    if (substituted.startsWith("#")) {
      return resolvePackageImport(substituted, importer, depth + 1);
    }

    if (!substituted.startsWith("./")) {
      return undefined;
    }

    return resolveExportTarget(packageDirectory, substituted);
  }

  async function resolveBareImport(specifier: string, fromDir = ""): Promise<string | undefined> {
    const alias = BROWSER_PACKAGE_ALIASES[specifier];

    if (alias != null) {
      specifier = alias;
    }

    const { packageDir, subpath } = splitPackageSpec(specifier);
    const packageName = packageDir.slice("node_modules/".length);
    const importerSegments = normalizePath(fromDir)
      .split("/")
      .filter((part) => part.length > 0);
    const candidateDirectories: string[] = [];

    /*
     * Node walks ancestor node_modules directories closest-first, so a
     * package's own nested dependency (for example Babel's private lru-cache)
     * wins over a conflicting hoisted copy at the workspace root.
     */
    for (let index = importerSegments.length; index >= 0; index -= 1) {
      const prefix = importerSegments.slice(0, index).join("/");

      candidateDirectories.push(
        prefix.length > 0 ? `${prefix}/node_modules/${packageName}` : `node_modules/${packageName}`,
      );
    }

    for (const packageDirectory of candidateDirectories) {
      const manifestText = await reader.readText(`${packageDirectory}/package.json`);

      if (manifestText == null) {
        continue;
      }

      const packageJson = parseJsonSafe(manifestText);

      if (packageJson != null) {
        /*
         * exports is authoritative. Do not silently fall back to an internal
         * file when a package declares exports but rejects the requested
         * subpath.
         */
        if (packageJson.exports != null) {
          return resolveExportsField(packageJson.exports, subpath, packageDirectory);
        }

        if (subpath.length > 0) {
          return lookup(`${packageDirectory}/${subpath}`);
        }

        /*
         * The Node runtime behaves like Node (process.platform is linux and
         * package glue usually picks its fs branch), so prefer `main` and
         * `module` before `browser`. Some WASI packages point `browser` at an
         * ESM top-level-await bundle while their CJS `main` runs on Node.
         */
        for (const field of ["main", "module", "browser"]) {
          const target = packageJson[field];

          if (typeof target !== "string" || target.length === 0) {
            continue;
          }

          /*
           * Unlike "exports" targets, entry fields commonly omit the "./"
           * prefix ("main": "dist/index.js").
           */
          const resolved = await lookup(`${packageDirectory}/${target.replace(/^\.\//, "")}`);

          if (resolved != null) {
            return resolved;
          }
        }
      }

      return subpath.length > 0
        ? lookup(`${packageDirectory}/${subpath}`)
        : lookup(packageDirectory);
    }

    /*
     * Last resort for extensionless / manifest-less package directories that
     * are only addressable by direct probing at the workspace root.
     */
    return subpath.length > 0 ? lookup(`${packageDir}/${subpath}`) : lookup(packageDir);
  }

  return {
    resolveBareImport,
    resolvePackageImport,
  };
}
