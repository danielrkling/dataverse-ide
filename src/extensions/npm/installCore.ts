import { verifyTarballIntegrity } from "./integrity.js";
import { parsePackageSpec, Registry, type ResolvedPackage } from "./registry.js";
import { resolveTree, type LockedPackage } from "./resolver.js";
import { gunzip, parseTar } from "./tarball.js";

const CONCURRENCY = 6;

export type NpmDependencySection = "dependencies" | "devDependencies";

export type ResolvedMap = Map<string, ResolvedPackage>;

export type DirectInstallOptions = {
  specs?: string[];
  allDependencies?: boolean;
  includeDev?: boolean;
  save?: boolean;
  onProgress?: (message: string) => void;
};

export type DirectInstallCoreResult = {
  installed: string[];
  resolvedEntries: Array<[string, ResolvedPackage]>;
  changedPaths: string[];
  createdPackageJson: boolean;
};

export type InstallWorkspaceFs = {
  readFile: (path: string) => Promise<Uint8Array | undefined>;
  writeFile: (path: string, content: Uint8Array) => Promise<void>;
  ensureDirectory: (path: string) => Promise<void>;
};

const MINIMAL_PACKAGE_JSON = {
  name: "dataverse-ide-workspace",
  version: "0.1.0",
  private: true,
};

function collectRoots(
  packageJson: {
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
  },
  options: DirectInstallOptions,
): Array<[string, string]> {
  if (options.specs != null && options.specs.length > 0) {
    return options.specs.map((spec) => {
      const { name, version } = parsePackageSpec(spec);

      return [name, version == null || version.length === 0 ? "latest" : version];
    });
  }

  const roots: Array<[string, string]> = Object.entries(packageJson.dependencies ?? {});

  if (options.includeDev === true) {
    roots.push(...Object.entries(packageJson.devDependencies ?? {}));
  }

  return roots.filter(([name, range]) => name.length > 0 && range.length > 0);
}

export function packageNodeSegments(packageName: string): string[] {
  return ["node_modules", ...packageName.split("/")];
}

async function readLockedPackages(
  fs: InstallWorkspaceFs,
  decoder: TextDecoder,
): Promise<Map<string, LockedPackage>> {
  const locked = new Map<string, LockedPackage>();
  const bytes = await fs.readFile("node_modules/.package-lock.json").catch(() => undefined);

  if (bytes == null) {
    return locked;
  }

  try {
    const parsed = JSON.parse(decoder.decode(bytes)) as Record<string, unknown>;

    for (const [name, rawEntry] of Object.entries(parsed)) {
      if (rawEntry == null || typeof rawEntry !== "object") {
        continue;
      }

      const entry = rawEntry as Record<string, unknown>;

      if (
        typeof entry.version !== "string" ||
        typeof entry.resolved !== "string" ||
        entry.dependencies == null ||
        typeof entry.dependencies !== "object"
      ) {
        continue;
      }

      const dependencies: Record<string, string> = {};

      for (const [dependencyName, range] of Object.entries(
        entry.dependencies as Record<string, unknown>,
      )) {
        if (typeof range === "string") {
          dependencies[dependencyName] = range;
        }
      }

      locked.set(name, {
        version: entry.version,
        tarballUrl: entry.resolved,
        dependencies,
        ...(typeof entry.integrity === "string" ? { integrity: entry.integrity } : {}),
        ...(typeof entry.shasum === "string" ? { shasum: entry.shasum } : {}),
      });
    }
  } catch {
    /* Ignore malformed lockfiles and resolve from the registry. */
  }

  return locked;
}

export async function installPackages(
  fs: InstallWorkspaceFs,
  options: DirectInstallOptions,
  section: NpmDependencySection = "dependencies",
): Promise<DirectInstallCoreResult> {
  const onProgress = options.onProgress ?? (() => {});
  const changed = new Set<string>();
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();

  const writeText = async (path: string, text: string): Promise<void> => {
    await fs.writeFile(path, encoder.encode(text));
    changed.add(path);
  };

  let createdPackageJson = false;
  let packageJsonText = await fs
    .readFile("package.json")
    .then((bytes) => (bytes == null ? undefined : decoder.decode(bytes)))
    .catch(() => undefined);

  if (packageJsonText == null) {
    createdPackageJson = true;
    packageJsonText = `${JSON.stringify(MINIMAL_PACKAGE_JSON, null, 2)}\n`;
    await writeText("package.json", packageJsonText);
  }

  const packageJson = JSON.parse(packageJsonText) as {
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
  };
  const registry = new Registry();
  const roots = collectRoots(packageJson, options);
  const locked = await readLockedPackages(fs, decoder);

  onProgress(`Resolving ${roots.length} root package${roots.length === 1 ? "" : "s"}...`);

  const resolved: ResolvedMap = new Map();

  for (let index = 0; index < roots.length; index += CONCURRENCY) {
    await Promise.all(
      roots
        .slice(index, index + CONCURRENCY)
        .map(([name, range]) =>
          resolveTree(
            name,
            range,
            registry,
            { onProgress, locked, includeOptional: true },
            resolved,
          ),
        ),
    );
  }

  /*
   * The browser runtime cannot load lightningcss's native addon. Install the
   * wasm build alongside it at the same version; the workspace package
   * resolver aliases `lightningcss` to it when present.
   */
  const lightningcss = resolved.get("lightningcss");

  if (lightningcss != null && !resolved.has("lightningcss-wasm")) {
    const resolveOptions = { onProgress, locked, includeOptional: true };

    try {
      await resolveTree(
        "lightningcss-wasm",
        lightningcss.version,
        registry,
        resolveOptions,
        resolved,
      );
    } catch {
      await resolveTree("lightningcss-wasm", "latest", registry, resolveOptions, resolved);
    }
  }

  const readInstalledVersion = async (packageName: string): Promise<string | undefined> => {
    const bytes = await fs
      .readFile([...packageNodeSegments(packageName), "package.json"].join("/"))
      .catch(() => undefined);

    if (bytes == null) {
      return undefined;
    }

    try {
      return (JSON.parse(decoder.decode(bytes)) as { version?: string }).version;
    } catch {
      return undefined;
    }
  };

  const toInstall: ResolvedPackage[] = [];

  for (const pkg of resolved.values()) {
    if ((await readInstalledVersion(pkg.name)) === pkg.version) {
      onProgress(`Skipping ${pkg.name}@${pkg.version} (already installed)`);
      continue;
    }

    onProgress(`Extracting ${pkg.name}@${pkg.version}...`);
    toInstall.push(pkg);
  }

  const extractTarball = async (pkg: ResolvedPackage): Promise<void> => {
    const response = await fetch(pkg.tarballUrl);

    if (!response.ok) {
      throw new Error(
        `Failed to download tarball: ${pkg.tarballUrl.replace(/^.*\/(.+tgz)$/, "$1")} (${response.status})`,
      );
    }

    const compressed = new Uint8Array(await response.arrayBuffer());
    await verifyTarballIntegrity(compressed, {
      integrity: pkg.integrity,
      shasum: pkg.shasum,
    });
    const tarData = await gunzip(compressed);
    const dest = packageNodeSegments(pkg.name).join("/");

    for (const entry of parseTar(tarData)) {
      if (entry.type !== "file" && entry.type !== "directory") {
        continue;
      }

      const parts = entry.name.split("/").filter((part) => part.length > 0 && part !== ".");

      if (parts.length <= 1) {
        continue;
      }

      const relativeParts = parts.slice(1);

      if (relativeParts.some((part) => part === "..")) {
        continue;
      }

      const path = `${dest}/${relativeParts.join("/")}`;

      if (entry.type === "directory") {
        await fs.ensureDirectory(path);
        continue;
      }

      await fs.writeFile(path, entry.content ?? new Uint8Array(0));
      changed.add(path);
    }
  };

  for (let index = 0; index < toInstall.length; index += CONCURRENCY) {
    await Promise.all(
      toInstall.slice(index, index + CONCURRENCY).map(async (pkg) => {
        await extractTarball(pkg);
        onProgress(`Installed ${pkg.name}@${pkg.version}`);
      }),
    );
  }

  if (resolved.size > 0) {
    const lockfile: Record<
      string,
      {
        version: string;
        resolved: string;
        dependencies: Record<string, string>;
        integrity?: string;
        shasum?: string;
      }
    > = {};

    for (const [name, pkg] of resolved) {
      lockfile[name] = {
        version: pkg.version,
        resolved: pkg.tarballUrl,
        dependencies: pkg.dependencies,
        ...(pkg.integrity != null ? { integrity: pkg.integrity } : {}),
        ...(pkg.shasum != null ? { shasum: pkg.shasum } : {}),
      };
    }

    await writeText("node_modules/.package-lock.json", `${JSON.stringify(lockfile, null, 2)}\n`);
    onProgress("Wrote node_modules/.package-lock.json");
  }

  if (options.save !== false && options.specs != null) {
    const destination =
      section === "devDependencies"
        ? (packageJson.devDependencies ??= {})
        : (packageJson.dependencies ??= {});
    let touched = false;

    for (const [name] of roots) {
      const pkg = resolved.get(name);

      if (pkg == null) {
        continue;
      }

      const range = `^${pkg.version}`;

      if (packageJson.dependencies?.[name] !== range) {
        if (packageJson.devDependencies?.[name] === range) {
          continue;
        }

        destination[name] = range;
        touched = true;
      }
    }

    if (touched) {
      await writeText("package.json", `${JSON.stringify(packageJson, null, 2)}\n`);
    }
  }

  return {
    installed: toInstall.map((pkg) => pkg.name),
    resolvedEntries: [...resolved.entries()],
    changedPaths: [...changed],
    createdPackageJson,
  };
}
