/*
 * Workspace plugin host for the browser esbuild compiler.
 *
 * esbuild plugins are ordinary JS functions with `setup(build)` hooks, so they
 * cannot be transferred over postMessage. Instead we load and run them inside
 * the compiler worker using the same workspace module loader / fs shims as the
 * Node runtime, and hand the resulting live plugin objects to esbuild-wasm.
 *
 * This module is imported lazily by compiler.ts only when a build actually
 * configures plugins or a script config file.
 */

import type * as esbuild from "esbuild-wasm";
import type { Process } from "almostnode";

import type { WorkspaceReader } from "./compiler.js";
import type { EsbuildPluginSpec } from "./pluginSpec.js";
import { pluginSpecFrom, pluginSpecOptions } from "./pluginSpec.js";
import { createPackageResolver } from "../shared/workspaceResolver.js";
import type { ModuleLoader } from "../node-runtime/loader.js";
import type { RuntimeFs } from "../node-runtime/fsShim.js";
import type { WorkspaceFs } from "../node-runtime/workspace.js";
import {
  decorateRuntimeProcess,
  installWorkspaceGlobals,
} from "../node-runtime/workspaceGlobals.js";
import { installWorkspaceFetch } from "../node-runtime/workspaceFetch.js";
import { createWorkspaceWorkerThreads } from "../node-runtime/workspaceWorkers.js";

let activeFetchReader: WorkspaceReader | undefined;
let workspaceFetchInstalled = false;
let pluginBrokerSab: SharedArrayBuffer | undefined;

export function setWorkspacePluginBrokerSab(sab: SharedArrayBuffer | undefined): void {
  pluginBrokerSab = sab;
}

function ensureWorkspaceFetch(): void {
  if (workspaceFetchInstalled) {
    return;
  }

  workspaceFetchInstalled = true;
  installWorkspaceFetch({
    readBytes: async (path) => {
      try {
        return await activeFetchReader?.readBytes(path);
      } catch {
        return undefined;
      }
    },
  });
}

export type ScriptConfigLoadResult = {
  token: string;
  config: Record<string, unknown>;
  pluginNames: string[];
};

type MissingPathLike = Error & { path: string; operation: "read" | "stat" | "readdir" };

function isMissingPathError(error: unknown): error is MissingPathLike {
  if (error == null || typeof error !== "object") {
    return false;
  }

  const candidate = error as Partial<MissingPathLike>;

  return (
    candidate.name === "MissingPathError" &&
    typeof candidate.path === "string" &&
    (candidate.operation === "read" ||
      candidate.operation === "stat" ||
      candidate.operation === "readdir")
  );
}

function normalizePath(value: string): string {
  const segments: string[] = [];

  for (const segment of value.replaceAll("\\", "/").split("/")) {
    if (segment.length === 0 || segment === ".") {
      continue;
    }

    if (segment === "..") {
      segments.pop();
      continue;
    }

    segments.push(segment);
  }

  return segments.join("/");
}

function joinPath(...parts: string[]): string {
  return normalizePath(parts.filter((part) => part.length > 0).join("/"));
}

function dirname(path: string): string {
  const normalized = normalizePath(path);
  const index = normalized.lastIndexOf("/");

  return index < 0 ? "" : normalized.slice(0, index);
}

function hashText(value: string): string {
  let hash = 0x811c9dc5;

  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }

  return (hash >>> 0).toString(16).padStart(8, "0");
}

function permissionDenied(syscall: string, path: string): Error {
  const error = new Error(`EACCES: permission denied, ${syscall} '${path}'`) as Error & {
    code: string;
    errno: number;
    syscall: string;
    path: string;
  };

  error.code = "EACCES";
  error.errno = -13;
  error.syscall = syscall;
  error.path = path;

  return error;
}

function unwrapModuleDefault(value: unknown): unknown {
  let current = value;

  for (let depth = 0; depth < 4; depth += 1) {
    if (
      current != null &&
      typeof current === "object" &&
      "default" in current &&
      ((current as { __esModule?: unknown }).__esModule === true ||
        (!("setup" in current) && !("esbuild" in current)))
    ) {
      current = (current as { default: unknown }).default;
      continue;
    }

    break;
  }

  return current;
}

function wrapBuildWithHydrate(
  pluginName: string,
  build: esbuild.PluginBuild,
  host: PluginRuntimeHost,
): esbuild.PluginBuild {
  const retry = <T>(callback: () => T | Promise<T>): Promise<T> =>
    host.retryWithHydration(pluginName, callback);

  return {
    initialOptions: build.initialOptions,
    resolve: (path, options) => build.resolve(path, options),
    esbuild: build.esbuild,
    onStart(callback) {
      build.onStart(() => retry(callback));
    },
    onEnd(callback) {
      build.onEnd((result) => retry(() => callback(result)));
    },
    onResolve(options, callback) {
      build.onResolve(options, (args) => retry(() => callback(args)));
    },
    onLoad(options, callback) {
      build.onLoad(options, (args) => retry(() => callback(args)));
    },
    onDispose(callback) {
      build.onDispose(callback);
    },
  };
}

function wrapPlugin(plugin: esbuild.Plugin, host: PluginRuntimeHost): esbuild.Plugin {
  const name =
    typeof plugin.name === "string" && plugin.name.length > 0 ? plugin.name : "workspace-plugin";

  return {
    name,
    async setup(build) {
      await host.retryWithHydration(name, () =>
        plugin.setup(wrapBuildWithHydrate(name, build, host)),
      );
    },
  };
}

class PluginRuntimeHost {
  readonly plugins: esbuild.Plugin[] = [];

  private activeReader: WorkspaceReader;
  private runtimeFs: RuntimeFs | undefined;
  private loader: ModuleLoader | undefined;
  private process: Process | undefined;
  private readerAdapter: WorkspaceFs | undefined;

  constructor(reader: WorkspaceReader) {
    this.activeReader = reader;
  }

  setReader(reader: WorkspaceReader): void {
    this.activeReader = reader;
    activeFetchReader = reader;
    this.runtimeFs?.reset();

    if (this.process != null) {
      installWorkspaceGlobals(this.process);
    }
  }

  async init(): Promise<void> {
    if (this.loader != null) {
      return;
    }

    const [{ createProcess }, fsShim, loaderModule, brokerModule] = await Promise.all([
      import("almostnode"),
      import("../node-runtime/fsShim.js"),
      import("../node-runtime/loader.js"),
      import("../node-runtime/fsBrokerClient.js"),
    ]);

    this.readerAdapter = this.createReaderAdapter();
    const broker =
      pluginBrokerSab != null ? new brokerModule.FsBrokerClient(pluginBrokerSab) : undefined;

    this.runtimeFs = fsShim.createRuntimeFs({
      reader: this.readerAdapter,
      cwd: "/",
      writable: false,
      ...(broker != null ? { broker } : {}),
    });
    const runtimeEnv = {
      NODE_ENV: "development",
      RAYON_NUM_THREADS: "1",
    };
    const process = decorateRuntimeProcess(
      createProcess({
        cwd: "/",
        env: runtimeEnv,
      }),
    );

    this.process = process;
    activeFetchReader = this.activeReader;
    ensureWorkspaceFetch();
    installWorkspaceGlobals(process);
    const workerThreads = await createWorkspaceWorkerThreads(
      this.activeReader.rootHandle,
      runtimeEnv,
      {
        prewarm: true,
        brokerSab: pluginBrokerSab,
        writable: false,
      },
    );
    this.loader = loaderModule.createModuleLoader({
      reader: this.readerAdapter,
      runtimeFs: this.runtimeFs,
      process: this.process,
      workerThreads,
      onConsole: (method, args) => {
        const text = args
          .map((value) => {
            if (typeof value === "string") {
              return value;
            }

            try {
              return JSON.stringify(value);
            } catch {
              return String(value);
            }
          })
          .join(" ");

        if (method === "error" || method === "warn") {
          console.warn(`[esbuild plugin:${method}] ${text}`);
        } else {
          console.debug(`[esbuild plugin:${method}] ${text}`);
        }
      },
      onRetry: (message) => {
        console.debug(`[esbuild plugin] ${message}`);
      },
    });
  }

  private createReaderAdapter(): WorkspaceFs {
    const host = this;

    return {
      async readText(path) {
        return host.activeReader.readText(normalizePath(path));
      },

      async readBytes(path) {
        return host.activeReader.readBytes(normalizePath(path));
      },

      async stat(path) {
        const normalized = normalizePath(path);

        if (normalized.length === 0) {
          return { type: 2, ctime: 0, mtime: 0, size: 0 };
        }

        const bytes = await host.activeReader.readBytes(normalized);

        if (bytes != null) {
          const now = Date.now();

          return { type: 1, ctime: now, mtime: now, size: bytes.length };
        }

        const listing = await host.activeReader.readDir?.(normalized);

        if (listing != null) {
          return { type: 2, ctime: 0, mtime: 0, size: 0 };
        }

        return undefined;
      },

      async readDirectory(path) {
        const normalized = normalizePath(path);
        const listing = await host.activeReader.readDir?.(normalized);

        if (listing == null) {
          return undefined;
        }

        return [...listing.entries()].map(
          ([name, kind]) => [name, kind === "directory" ? 2 : 1] as [string, 1 | 2],
        );
      },

      async writeFile(path) {
        throw permissionDenied("open", normalizePath(path));
      },

      async createDirectory(path) {
        throw permissionDenied("mkdir", normalizePath(path));
      },

      async deletePath(path) {
        throw permissionDenied("delete", normalizePath(path));
      },

      async rename(from, to) {
        throw permissionDenied("rename", normalizePath(to || from));
      },

      async copy(from, to) {
        throw permissionDenied("copyfile", normalizePath(to || from));
      },
    };
  }

  async retryWithHydration<T>(pluginName: string, callback: () => T | Promise<T>): Promise<T> {
    let attempts = 0;

    for (;;) {
      try {
        return await callback();
      } catch (error) {
        if (!isMissingPathError(error) || attempts >= 50) {
          throw error;
        }

        attempts += 1;

        const runtimeFs = this.runtimeFs;

        if (runtimeFs == null) {
          throw error;
        }

        await runtimeFs.hydrate(error.path, error.operation);
      }
    }
  }

  private async resolveLocalEntry(spec: string, baseDir: string): Promise<string | undefined> {
    const base = spec.startsWith("/") ? normalizePath(spec) : joinPath(baseDir, spec);
    const probes = ["", ".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];

    for (const extension of probes) {
      const candidate = normalizePath(`${base}${extension}`);

      if (candidate.length === 0) {
        continue;
      }

      if ((await this.activeReader.readText(candidate)) != null) {
        return candidate;
      }
    }

    return undefined;
  }

  private async resolvePluginEntry(spec: string, baseDir: string): Promise<string> {
    const isRelative = spec.startsWith("./") || spec.startsWith("../") || spec.startsWith("/");

    if (isRelative) {
      const base = spec.startsWith("/") ? normalizePath(spec) : joinPath(baseDir, spec);
      const resolved = await this.resolveLocalEntry(spec, baseDir);

      return resolved ?? base;
    }

    const local = await this.resolveLocalEntry(spec, baseDir);

    if (local != null) {
      return local;
    }

    const packageResolver = createPackageResolver({
      readText: (path) => this.activeReader.readText(normalizePath(path)),
    });
    const resolved = await packageResolver.resolveBareImport(normalizePath(spec));

    if (resolved == null) {
      throw new Error(
        `Cannot resolve workspace esbuild plugin "${spec}". ` +
          "Install the package with npm or use a workspace-relative path such as ./build/plugin.ts.",
      );
    }

    return resolved;
  }

  async loadPluginValue(item: unknown, spec: string): Promise<esbuild.Plugin[]> {
    const plugins = await this.instantiatePluginValue(item, spec, undefined);

    return plugins.map((plugin) => wrapPlugin(plugin, this));
  }

  private async instantiatePluginValue(
    value: unknown,
    spec: string,
    options: unknown,
    depth = 0,
  ): Promise<esbuild.Plugin[]> {
    if (depth > 4) {
      throw new Error(`Plugin "${spec}" returned nested plugin factories too deeply.`);
    }

    const current = unwrapModuleDefault(value);

    if (Array.isArray(current)) {
      const plugins: esbuild.Plugin[] = [];

      for (const item of current) {
        plugins.push(...(await this.instantiatePluginValue(item, spec, options, depth + 1)));
      }

      return plugins;
    }

    if (typeof current === "function") {
      const produced =
        options === undefined
          ? await (current as () => unknown)()
          : await (current as (value: unknown) => unknown)(options);

      return this.instantiatePluginValue(produced, spec, undefined, depth + 1);
    }

    if (current != null && typeof current === "object") {
      const record = current as Record<string, unknown>;

      if (typeof record.setup === "function") {
        return [record as unknown as esbuild.Plugin];
      }

      if (typeof record.esbuild === "function") {
        const produced = await (record.esbuild as (value: unknown) => unknown)(options ?? {});

        return this.instantiatePluginValue(produced, spec, undefined, depth + 1);
      }
    }

    throw new Error(
      `Plugin "${spec}" did not export an esbuild plugin, plugin factory, or unplugin object.`,
    );
  }

  async loadPlugin(spec: string, baseDir: string): Promise<esbuild.Plugin[]> {
    await this.init();

    const entry = await this.resolvePluginEntry(spec, baseDir);
    const exported = await this.loader!.run(entry);
    const plugins = await this.instantiatePluginValue(exported, spec, undefined);

    return plugins.map((plugin) => wrapPlugin(plugin, this));
  }

  async loadPluginSpec(spec: EsbuildPluginSpec, baseDir: string): Promise<esbuild.Plugin[]> {
    const from = pluginSpecFrom(spec);
    const options = pluginSpecOptions(spec);

    await this.init();

    const entry = await this.resolvePluginEntry(from, baseDir);
    const exported = await this.loader!.run(entry);
    const plugins = await this.instantiatePluginValue(exported, from, options);

    return plugins.map((plugin) => wrapPlugin(plugin, this));
  }

  async loadConfigModule(path: string): Promise<Record<string, unknown>> {
    await this.init();

    const exported = await this.loader!.run(normalizePath(path));
    let config = unwrapModuleDefault(exported);

    if (typeof config === "function") {
      config = await (config as (context: { command: string }) => unknown)({ command: "build" });
      config = unwrapModuleDefault(config);
    }

    if (config == null || typeof config !== "object" || Array.isArray(config)) {
      throw new Error(
        `Build config "${path}" must export an object (or a function returning one).`,
      );
    }

    return config as Record<string, unknown>;
  }
}

const runtimeCache = new Map<string, { host: PluginRuntimeHost; result: ScriptConfigLoadResult }>();

const MAX_CACHED_RUNTIMES = 6;

function trimRuntimeCache(): void {
  while (runtimeCache.size > MAX_CACHED_RUNTIMES) {
    const oldest = runtimeCache.keys().next().value as string | undefined;

    if (oldest == null) {
      break;
    }

    runtimeCache.delete(oldest);
  }
}

function cacheKeyForScript(path: string, text: string): string {
  return `script:${hashText(`${path}\0${text}`)}`;
}

function cacheKeyForSpecs(
  specs: readonly EsbuildPluginSpec[],
  baseDir: string,
  generation: number,
): string {
  let serialized: string;

  try {
    serialized = JSON.stringify(specs);
  } catch {
    serialized = String(specs.length);
  }

  return `specs:${hashText(`${generation}\0${baseDir}\0${serialized}`)}`;
}

export async function loadWorkspaceScriptConfig(
  path: string,
  reader: WorkspaceReader,
  options: { force?: boolean } = {},
): Promise<ScriptConfigLoadResult> {
  const normalizedPath = normalizePath(path);
  const text = await reader.readText(normalizedPath);

  if (text == null) {
    throw new Error(`Build config file "${normalizedPath}" was not found in the workspace.`);
  }

  const token = cacheKeyForScript(normalizedPath, text);
  const cached = runtimeCache.get(token);

  if (cached != null && options.force !== true) {
    cached.host.setReader(reader);
    return cached.result;
  }

  if (cached != null) {
    runtimeCache.delete(token);
  }

  const host = new PluginRuntimeHost(reader);
  const rawConfig = await host.loadConfigModule(normalizedPath);
  const baseDir = dirname(normalizedPath);
  const rawPlugins = rawConfig.plugins;

  if (rawPlugins != null && !Array.isArray(rawPlugins)) {
    throw new Error(`Build config "${normalizedPath}" has a non-array "plugins" field.`);
  }

  const plugins: esbuild.Plugin[] = [];

  for (const item of (rawPlugins as unknown[] | undefined) ?? []) {
    if (
      typeof item === "string" ||
      (item != null &&
        typeof item === "object" &&
        !Array.isArray(item) &&
        typeof (item as { from?: unknown }).from === "string" &&
        typeof (item as { setup?: unknown }).setup !== "function" &&
        typeof (item as { esbuild?: unknown }).esbuild !== "function")
    ) {
      plugins.push(...(await host.loadPluginSpec(item as EsbuildPluginSpec, baseDir)));
    } else {
      plugins.push(...(await host.loadPluginValue(item, normalizedPath)));
    }
  }

  host.plugins.splice(0, host.plugins.length, ...plugins);

  const plainConfig: Record<string, unknown> = {};

  for (const [key, value] of Object.entries(rawConfig)) {
    if (key === "plugins") {
      continue;
    }

    plainConfig[key] = value;
  }

  let serializableConfig: Record<string, unknown>;

  try {
    serializableConfig = JSON.parse(JSON.stringify(plainConfig)) as Record<string, unknown>;
  } catch (error) {
    throw new Error(
      `Build config "${normalizedPath}" could not be serialized: ` +
        (error instanceof Error ? error.message : String(error)),
    );
  }

  const result: ScriptConfigLoadResult = {
    token,
    config: serializableConfig,
    pluginNames: plugins.map((plugin) => plugin.name),
  };

  runtimeCache.set(token, { host, result });
  trimRuntimeCache();

  return result;
}

export async function resolveScriptConfigPlugins(
  token: string,
  reader: WorkspaceReader,
): Promise<esbuild.Plugin[]> {
  const cached = runtimeCache.get(token);

  if (cached == null) {
    throw new Error(
      "The build config must be reloaded before building (plugin runtime is unavailable).",
    );
  }

  cached.host.setReader(reader);
  return cached.host.plugins;
}

export async function resolveWorkspacePluginSpecs(
  specs: readonly EsbuildPluginSpec[],
  baseDir: string,
  reader: WorkspaceReader,
  generation = 0,
): Promise<{ plugins: esbuild.Plugin[]; runtimeKey: string }> {
  const normalizedBaseDir = normalizePath(baseDir);
  const runtimeKey = cacheKeyForSpecs(specs, normalizedBaseDir, generation);
  const cached = runtimeCache.get(runtimeKey);

  if (cached != null) {
    cached.host.setReader(reader);
    return { plugins: cached.host.plugins, runtimeKey };
  }

  const host = new PluginRuntimeHost(reader);

  for (const spec of specs) {
    host.plugins.push(...(await host.loadPluginSpec(spec, normalizedBaseDir)));
  }

  const result: ScriptConfigLoadResult = {
    token: runtimeKey,
    config: {},
    pluginNames: host.plugins.map((plugin) => plugin.name),
  };

  runtimeCache.set(runtimeKey, { host, result });
  trimRuntimeCache();

  return { plugins: host.plugins, runtimeKey };
}
