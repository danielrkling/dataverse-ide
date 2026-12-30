/*
 * Dependency tree resolver for the npm extension.
 *
 * Delegates semver range matching to the `semver` package and uses the local
 * registry client for fetching/caching manifests. The resolved map is handed
 * to the direct installer for downloading and extracting tarballs.
 */

import { maxSatisfying, satisfies } from "semver";

import type { PackageManifest, Registry, ResolvedPackage } from "./registry";

/*
 * Semver range matching delegates to the `semver` npm package (the same
 * implementation npm's own tooling uses), which handles partial ranges,
 * prerelease ordering, x-ranges, and operator desugaring per spec.
 */

type RegistryType = Registry;
type PackageManifestType = PackageManifest;
type ResolvedPackageType = ResolvedPackage;

export type LockedPackage = {
  version: string;
  tarballUrl: string;
  dependencies?: Record<string, string>;
  integrity?: string;
  shasum?: string;
};

export type ResolveTreeOptions = {
  onProgress?: (message: string) => void;
  includeOptional?: boolean;
  locked?: Map<string, LockedPackage>;
};

type IdempotencyContext = {
  registry: RegistryType;
  resolved: Map<string, ResolvedPackageType>;
  resolving: Set<string>;
  options: ResolveTreeOptions;
};

/*
 * Resolve a package and its full dependency closure (flat node_modules: one
 * version per package name).
 */
export async function resolveTree(
  packageName: string,
  versionRange = "latest",
  registry: RegistryType,
  options: ResolveTreeOptions = {},
  // Optionally continue resolving into (and reusing versions from) an
  // existing map, e.g. when resolving all package.json roots together.
  shared?: Map<string, ResolvedPackageType>,
): Promise<Map<string, ResolvedPackageType>> {
  const context: IdempotencyContext = {
    registry,
    resolved: shared ?? new Map(),
    resolving: new Set(),
    options,
  };

  await resolvePackage(packageName, versionRange, context);

  return context.resolved;
}

const EXACT_VERSION_RE = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;

function satisfiesSafe(version: string, versionRange: string): boolean {
  try {
    return satisfies(version, versionRange);
  } catch {
    return false;
  }
}

function listOf(value: string | string[] | undefined): string[] | undefined {
  if (value == null) {
    return undefined;
  }

  return Array.isArray(value) ? value : [value];
}

function isBrowserWasmCompatible(version: {
  os?: string | string[];
  cpu?: string | string[];
  libc?: string | string[];
}): boolean {
  const cpu = listOf(version.cpu);

  if (cpu != null && !cpu.some((item) => item === "wasm32" || item === "*")) {
    return false;
  }

  const os = listOf(version.os);

  if (os != null && !os.some((item) => item === "wasm32" || item === "*")) {
    return false;
  }

  const libc = listOf(version.libc);

  if (libc != null && !libc.some((item) => item === "wasm32" || item === "*")) {
    return false;
  }

  return true;
}

function shouldKeepExistingVersion(existing: ResolvedPackageType, versionRange: string): boolean {
  if (existing.version === versionRange) {
    return true;
  }

  if (satisfiesSafe(existing.version, versionRange)) {
    return true;
  }

  /*
   * An exact dependency (for example @emnapi/runtime@1.11.3) must win over
   * a peer range resolved concurrently (for example a 2.x prerelease), which
   * otherwise leaves mismatched emnapi core/runtime pairs in the flat tree.
   */
  return !EXACT_VERSION_RE.test(versionRange);
}

async function resolvePackage(
  packageName: string,
  versionRange: string,
  context: IdempotencyContext,
  optional = false,
): Promise<void> {
  const { registry, resolved, resolving, options } = context;

  const key = `${packageName}@${versionRange}`;

  // Circular dependency guard.
  if (resolving.has(key)) {
    return;
  }

  // Already resolved: keep the existing version (flat node_modules).
  const existing = resolved.get(packageName);

  if (existing != null && shouldKeepExistingVersion(existing, versionRange)) {
    return;
  }

  resolving.add(key);

  try {
    let targetVersion: string;
    let dependencies: Record<string, string>;
    let peerDependencies: Record<string, string> | undefined;
    let peerDependenciesMeta: Record<string, { optional?: boolean }> | undefined;
    let optionalDependencies: Record<string, string> | undefined;
    let tarballUrl: string;
    let integrity: string | undefined;
    let shasum: string | undefined;

    const locked = options.locked?.get(packageName);
    const useLocked =
      locked != null &&
      locked.dependencies != null &&
      (locked.version === versionRange || satisfiesSafe(locked.version, versionRange));

    if (useLocked) {
      targetVersion = locked.version;
      dependencies = locked.dependencies ?? {};
      tarballUrl = locked.tarballUrl;
      integrity = locked.integrity;
      shasum = locked.shasum;
      options.onProgress?.(`Using locked ${packageName}@${targetVersion}`);
    } else {
      options.onProgress?.(`Resolving ${packageName}@${versionRange}`);

      const manifest = await registry.getPackageManifest(packageName);

      const pickedVersion = pickVersion(manifest, versionRange);

      if (pickedVersion == null) {
        throw new Error(`No matching version found for ${packageName}@${versionRange}`);
      }

      targetVersion = pickedVersion;
      const versionData = manifest.versions[targetVersion];

      if (optional && !isBrowserWasmCompatible(versionData)) {
        options.onProgress?.(`Skipping optional ${packageName}@${targetVersion} (native platform)`);
        return;
      }

      dependencies = versionData.dependencies ?? {};
      peerDependencies = versionData.peerDependencies;
      peerDependenciesMeta = versionData.peerDependenciesMeta;
      optionalDependencies = versionData.optionalDependencies;
      tarballUrl = versionData.dist.tarball;
      integrity = versionData.dist.integrity;
      shasum = versionData.dist.shasum;
    }

    const resolvedPackage: ResolvedPackageType = {
      name: packageName,
      version: targetVersion,
      tarballUrl,
      dependencies,
      ...(integrity != null ? { integrity } : {}),
      ...(shasum != null ? { shasum } : {}),
    };

    const raced = resolved.get(packageName);

    if (raced != null && shouldKeepExistingVersion(raced, versionRange)) {
      return;
    }

    resolved.set(packageName, resolvedPackage);

    /*
     * Non-optional peerDependencies install like regular dependencies (npm
     * v7+ behaviour), then regular dependencies override them.
     */
    const incomingDeps: Record<string, string> = {};

    if (peerDependencies != null) {
      const peerMeta = peerDependenciesMeta ?? {};

      for (const [peerName, peerRange] of Object.entries(peerDependencies)) {
        if (!peerMeta[peerName]?.optional) {
          incomingDeps[peerName] = peerRange;
        }
      }
    }

    Object.assign(incomingDeps, dependencies);

    // Guard against malformed dependency entries.
    const regularEntries = Object.entries(incomingDeps)
      .filter(
        ([depName, depRange]) =>
          depName.length > 0 && typeof depRange === "string" && depRange.length > 0,
      )
      .map(([depName, depRange]) => [depName, depRange, false] as const);
    const optionalEntries =
      options.includeOptional && optionalDependencies != null
        ? Object.entries(optionalDependencies)
            .filter(
              ([depName, depRange]) =>
                !(depName in incomingDeps) &&
                depName.length > 0 &&
                typeof depRange === "string" &&
                depRange.length > 0,
            )
            .map(([depName, depRange]) => [depName, depRange, true] as const)
        : [];
    const depEntries = [...regularEntries, ...optionalEntries];

    const CONCURRENCY = 8;

    for (let index = 0; index < depEntries.length; index += CONCURRENCY) {
      const batch = depEntries.slice(index, index + CONCURRENCY);

      await Promise.all(
        batch.map(([depName, depRange, isOptional]) =>
          resolvePackage(depName, depRange, context, isOptional),
        ),
      );
    }
  } finally {
    resolving.delete(key);
  }
}

function pickVersion(manifest: PackageManifestType, versionRange: string): string | null {
  // Exact or dist-tag range.
  if (manifest.versions[versionRange] != null) {
    return versionRange;
  }

  if (manifest["dist-tags"]?.[versionRange] != null) {
    return manifest["dist-tags"][versionRange];
  }

  if (versionRange === "latest" || versionRange === "*") {
    return manifest["dist-tags"]?.latest ?? null;
  }

  return maxSatisfying(Object.keys(manifest.versions), versionRange);
}
