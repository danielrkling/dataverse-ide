/*
 * Async module loader for the direct-fs runtime.
 *
 * Phase 1 (async): resolve the reachable import graph through
 * vscode.workspace.fs, transpile each module to CommonJS and cache its code.
 * Phase 2 (sync): execute the graph with a synchronous require() served
 * from that cache, exactly like Node's CommonJS loader.
 *
 * Anything the static pass could not see (dynamic require of a computed
 * path, or a sync fs read of a data file) throws a typed miss; the engine
 * hydrates that path asynchronously and retries the run.
 */

import type { Process } from "almostnode";

import { Buffer } from "buffer";

import { hasFileExtension, parseJsonSafe, splitPackageSpec } from "../shared/packageResolver.js";
import { createPackageResolver } from "../shared/workspaceResolver.js";

import { createBuiltins, type Builtins, type RequireFunction } from "./builtins.js";
import { MissingPathError, type RuntimeFs } from "./fsShim.js";
import { registerSourceMap, sourceUrlFor } from "./sourceMaps.js";
import { collectModuleSpecifiers, rewriteDynamicImports, transpileModule } from "./transpile.js";
import { dirname, joinPath, normalizePath, type WorkspaceFs } from "./workspace.js";

type DynamicImport = (specifier: string) => Promise<unknown>;

/*
 * Bundled CLIs sometimes obtain a native dynamic import with
 * `new Function("module", "return import(module)")`. The created function's
 * scope is global, so the module-local `__dynamicImport` is not visible.
 * Wrap the Function constructor and inject the module resolver as a hidden
 * final parameter when the body uses dynamic import.
 */
function createBoundFunction(
  args: unknown[],
  dynamicImport: DynamicImport,
): (...callArgs: unknown[]) => unknown {
  if (args.length === 0) {
    return new Function() as (...callArgs: unknown[]) => unknown;
  }

  const parameters = args.slice(0, -1).map(String);
  const body = String(args[args.length - 1]);
  const rewritten = rewriteDynamicImports(body);

  if (rewritten === body) {
    return Function(...parameters, body) as (...callArgs: unknown[]) => unknown;
  }

  const factory = Function(...parameters, "__dynamicImport", rewritten) as (
    this: unknown,
    ...callArgs: unknown[]
  ) => unknown;

  return function (this: unknown, ...callArgs: unknown[]): unknown {
    return factory.apply(this, [...callArgs, dynamicImport]);
  };
}

function createModuleFunctionConstructor(dynamicImport: DynamicImport): typeof Function {
  return new Proxy(Function, {
    apply(_target, _thisArg, args: unknown[]) {
      return createBoundFunction(args, dynamicImport);
    },
    construct(_target, args: unknown[]) {
      return createBoundFunction(args, dynamicImport);
    },
  }) as typeof Function;
}

/*
 * NAPI-RS wasm packages default `asyncWorkPoolSize` to 4, which makes emnapi
 * try to spawn worker_threads for async NAPI work. The workspace runtime is
 * single-threaded (worker_threads is a stub), so force emnapi's built-in
 * setImmediate-based async-work queue instead. This lets packages such as
 * @tailwindcss/oxide run NAPI async work without deadlocking on a missing
 * worker.
 */
function isEmnapiCoreModule(path: string): boolean {
  return /(?:^|\/)@emnapi\/core\/dist\/emnapi-core\.[^/]+$/i.test(path);
}

function forceSingleThreadNapiOptions(options: unknown): Record<string, unknown> {
  return {
    ...(options != null && typeof options === "object" ? (options as Record<string, unknown>) : {}),
    asyncWorkPoolSize: 0,
  };
}

function wrapEmnapiCoreExports(exportsValue: unknown): unknown {
  if (exportsValue == null || typeof exportsValue !== "object") {
    return exportsValue;
  }

  const record = exportsValue as Record<string, unknown>;

  if (record.__dataverseSingleThreadNapi === true) {
    return exportsValue;
  }

  const optionsIndices: Record<string, number> = {
    createNapiModule: 0,
    instantiateNapiModule: 1,
    instantiateNapiModuleSync: 1,
    loadNapiModule: 2,
    loadNapiModuleSync: 2,
  };
  const wrapped: Record<string, unknown> = {};

  for (const key of Object.getOwnPropertyNames(record)) {
    if (key === "__dataverseSingleThreadNapi") {
      continue;
    }

    const value = record[key];

    if (key in optionsIndices && typeof value === "function") {
      const optionsIndex = optionsIndices[key];
      const original = value as (...args: unknown[]) => unknown;

      wrapped[key] = function (this: unknown, ...args: unknown[]): unknown {
        args[optionsIndex] = forceSingleThreadNapiOptions(args[optionsIndex]);
        return original.apply(this, args);
      };
    } else {
      wrapped[key] = value;
    }
  }

  try {
    Object.defineProperty(wrapped, "__dataverseSingleThreadNapi", {
      configurable: true,
      enumerable: false,
      value: true,
    });
  } catch {
    /* ignore */
  }

  return wrapped;
}

const COMPANION_EXTENSIONS = [
  "",
  ".js",
  ".json",
  ".node",
  ".mjs",
  ".cjs",
  ".jsx",
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
];

const INDEX_TRAILS = [
  "/index.js",
  "/index.json",
  "/index.mjs",
  "/index.cjs",
  "/index.jsx",
  "/index.ts",
  "/index.tsx",
  "/index.mts",
  "/index.cts",
];

/*
 * TypeScript sources usually import their siblings with the emitted ".js"
 * extension. When the ".js" file does not exist, try the TS companions.
 */
const EXTENSION_SWAPS: Record<string, string[]> = {
  ".js": [".ts", ".tsx", ".mts", ".cts"],
  ".jsx": [".tsx"],
  ".mjs": [".mts"],
  ".cjs": [".cts"],
};

export class MissingModuleError extends Error {
  constructor(
    readonly specifier: string,
    readonly fromDir: string,
  ) {
    super(`Module "${specifier}" from "${fromDir || "/"}" was not loaded yet.`);
    this.name = "MissingModuleError";
  }
}

type ModuleRecord = {
  path: string;
  source: string;
  code: string;
  map?: unknown;
  json: boolean;
  async?: boolean;
};

type RuntimeModule = {
  id: string;
  filename: string;
  exports: unknown;
  loaded: boolean;
  children: RuntimeModule[];
  paths: string[];
};

export type ModuleLoader = {
  run: (entry: string, args?: string[]) => Promise<unknown>;
  dispose: () => void;
};

function extensionOf(path: string): string {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");

  return dot < 0 ? "" : name.slice(dot).toLowerCase();
}

function wrapEsm(exportsValue: unknown): unknown {
  if (
    exportsValue != null &&
    typeof exportsValue === "object" &&
    ("default" in exportsValue || "__esModule" in exportsValue)
  ) {
    return exportsValue;
  }

  if (exportsValue != null && typeof exportsValue === "object") {
    return { default: exportsValue, ...exportsValue };
  }

  return { default: exportsValue };
}

export function createModuleLoader(options: {
  reader: WorkspaceFs;
  runtimeFs: RuntimeFs;
  process: Process;
  workerThreads?: Record<string, unknown>;
  globalObject?: typeof globalThis;
  onConsole?: (method: string, args: unknown[]) => void;
  onRetry?: (message: string) => void;
  /** Called between attempts, after a retry has been scheduled. */
  beforeRetry?: () => Promise<void> | void;
}): ModuleLoader {
  const { reader, runtimeFs, process } = options;
  const moduleGlobal = options.globalObject ?? globalThis;

  const sourceCache = new Map<string, string | null>();
  const collected = new Map<string, ModuleRecord>();
  const collecting = new Set<string>();
  const resolutions = new Map<string, string | null>();
  const moduleCache: Record<string, RuntimeModule> = {};
  const pendingAsyncModules = new Map<string, Promise<RuntimeModule>>();

  const packageResolver = createPackageResolver(reader);

  let builtins: Builtins;

  let entryModule: RuntimeModule | undefined;

  async function readSource(path: string): Promise<string | undefined> {
    const normalized = normalizePath(path);

    if (sourceCache.has(normalized)) {
      return sourceCache.get(normalized) ?? undefined;
    }

    const text = await reader.readText(normalized);

    sourceCache.set(normalized, text ?? null);

    return text;
  }

  async function lookup(base: string): Promise<string | undefined> {
    const normalized = normalizePath(base);

    if (normalized.length === 0) {
      return undefined;
    }

    if ((await readSource(normalized)) != null) {
      return normalized;
    }

    const swapped = EXTENSION_SWAPS[extensionOf(normalized)];

    if (swapped != null) {
      const stem = normalized.slice(0, normalized.lastIndexOf("."));

      for (const extension of swapped) {
        const candidate = `${stem}${extension}`;

        if ((await readSource(candidate)) != null) {
          return candidate;
        }
      }
    }

    if (!hasFileExtension(normalized)) {
      for (const extension of COMPANION_EXTENSIONS) {
        if (extension.length === 0) {
          continue;
        }

        const candidate = `${normalized}${extension}`;

        if ((await readSource(candidate)) != null) {
          return candidate;
        }
      }

      for (const trail of INDEX_TRAILS) {
        const candidate = `${normalized}${trail}`;

        if ((await readSource(candidate)) != null) {
          return candidate;
        }
      }
    }

    /*
     * Relative directory imports may point at a package.json "main" entry.
     * Bare imports use the package resolver below, which handles exports.
     */
    const manifest = await readSource(joinPath(normalized, "package.json"));

    if (manifest != null) {
      const packageJson = parseJsonSafe(manifest);

      for (const field of ["browser", "module", "main"]) {
        const target = packageJson?.[field];

        if (typeof target !== "string" || target.length === 0) {
          continue;
        }

        const resolved = await lookup(joinPath(normalized, target.replace(/^\.\//, "")));

        if (resolved != null) {
          return resolved;
        }
      }
    }

    return undefined;
  }

  async function resolveUncached(specifier: string, fromDir: string): Promise<string | undefined> {
    if (specifier.startsWith("#")) {
      const resolved = await packageResolver.resolvePackageImport(
        specifier,
        `${fromDir.length > 0 ? `${fromDir}/` : ""}__importer__.js`,
      );

      return resolved ?? undefined;
    }

    const isRelative =
      specifier === "." ||
      specifier === ".." ||
      specifier.startsWith("./") ||
      specifier.startsWith("../");

    if (isRelative || specifier.startsWith("/")) {
      const base = specifier.startsWith("/")
        ? normalizePath(specifier)
        : joinPath(fromDir, specifier);

      return lookup(base);
    }

    if (/^[a-zA-Z][a-zA-Z\d+.-]*:/.test(specifier)) {
      throw new Error(`Unsupported module URL: ${specifier}`);
    }

    const resolved = await packageResolver.resolveBareImport(specifier, fromDir);

    return resolved;
  }

  async function resolveAsync(specifier: string, fromDir: string): Promise<string | undefined> {
    if (builtins.has(specifier)) {
      return undefined;
    }

    const key = `${fromDir}|${specifier}`;

    if (resolutions.has(key)) {
      return resolutions.get(key) ?? undefined;
    }

    const resolved = await resolveUncached(specifier, fromDir);

    resolutions.set(key, resolved ?? null);

    return resolved;
  }

  async function collectModule(path: string): Promise<void> {
    const normalized = normalizePath(path);

    if (collected.has(normalized) || collecting.has(normalized)) {
      return;
    }

    collecting.add(normalized);

    try {
      const source = await readSource(normalized);

      if (source == null) {
        throw new Error(`Cannot read module '${normalized}'.`);
      }

      const extension = extensionOf(normalized);

      if (extension === ".node") {
        throw new Error(`Native addon '${normalized}' cannot be loaded in the browser.`);
      }

      if (extension === ".json") {
        collected.set(normalized, {
          path: normalized,
          source,
          code: "",
          json: true,
        });

        return;
      }

      let code: string;
      let map: unknown;
      let topLevelAwait = false;

      try {
        const transpiled = await transpileModule(normalized, source);

        code = transpiled.code;
        map = transpiled.map;
        topLevelAwait = transpiled.topLevelAwait === true;
      } catch (error) {
        throw new Error(
          `Transpiling '${normalized}' failed: ` +
            (error instanceof Error ? error.message : String(error)),
        );
      }

      collected.set(normalized, {
        path: normalized,
        source,
        code,
        map,
        json: false,
        async: topLevelAwait,
      });

      const directory = dirname(normalized);

      for (const specifier of collectModuleSpecifiers(code)) {
        if (builtins.has(specifier)) {
          continue;
        }

        const resolved = await resolveAsync(specifier, directory);

        /*
         * Missing modules are left to runtime. Node's require is catchable,
         * and packages commonly guard optional dependencies with try/catch
         * (typescript's source-map-support) or lazy dynamic imports
         * (prettier's tinybench). A real miss still throws MissingModuleError
         * at the require site, or a clear "Cannot find module" if uncaught.
         */
        if (resolved == null) {
          continue;
        }

        resolutions.set(`${directory}|${specifier}`, resolved);

        await collectModule(resolved);
      }
    } finally {
      collecting.delete(normalized);
    }
  }

  async function resolveEntry(entry: string): Promise<string | undefined> {
    return lookup(entry);
  }

  function candidatePaths(base: string): string[] {
    const candidates = [base];

    if (!hasFileExtension(base)) {
      for (const extension of COMPANION_EXTENSIONS) {
        if (extension.length > 0) {
          candidates.push(`${base}${extension}`);
        }
      }

      for (const trail of INDEX_TRAILS) {
        candidates.push(`${base}${trail}`);
      }
    } else {
      const swapped = EXTENSION_SWAPS[extensionOf(base)];

      if (swapped != null) {
        const stem = base.slice(0, base.lastIndexOf("."));

        for (const extension of swapped) {
          candidates.push(`${stem}${extension}`);
        }
      }
    }

    return candidates;
  }

  function resolveSync(specifier: string, fromDir: string): string | undefined {
    if (specifier.startsWith("./") || specifier.startsWith("../") || specifier.startsWith("/")) {
      const base = specifier.startsWith("/")
        ? normalizePath(specifier)
        : joinPath(fromDir, specifier);

      return candidatePaths(base).find((candidate) => collected.has(candidate));
    }

    return undefined;
  }

  /*
   * Synchronous fallback for require.resolve()/import.meta.resolve() targeting
   * data files (for example a package locating its own .wasm binary). Data
   * files are not in `collected`; return the best workspace-relative path.
   */
  function resolveAssetPathSync(specifier: string, fromDir: string): string | undefined {
    const withoutQuery = specifier.split(/[?#]/, 1)[0] ?? specifier;

    if (withoutQuery.length === 0) {
      return undefined;
    }

    if (
      withoutQuery.startsWith("./") ||
      withoutQuery.startsWith("../") ||
      withoutQuery.startsWith("/")
    ) {
      const base = withoutQuery.startsWith("/")
        ? normalizePath(withoutQuery)
        : joinPath(fromDir, withoutQuery);
      const candidates = candidatePaths(base);

      for (const candidate of candidates) {
        if (collected.has(candidate) || sourceCache.get(candidate) != null) {
          return candidate;
        }
      }

      return normalizePath(base);
    }

    if (/^[a-zA-Z][a-zA-Z\d+.-]*:/.test(withoutQuery)) {
      return undefined;
    }

    const cached = resolutions.get(`${fromDir}|${withoutQuery}`);

    if (cached != null) {
      return cached;
    }

    const { packageDir, subpath } = splitPackageSpec(withoutQuery);
    const packageName = packageDir.slice("node_modules/".length);
    const parts = normalizePath(fromDir)
      .split("/")
      .filter((part) => part.length > 0);

    for (let index = parts.length; index >= 0; index -= 1) {
      const prefix = parts.slice(0, index).join("/");
      const root =
        prefix.length > 0 ? `${prefix}/node_modules/${packageName}` : `node_modules/${packageName}`;

      if (sourceCache.has(`${root}/package.json`)) {
        return subpath.length > 0 ? normalizePath(`${root}/${subpath}`) : normalizePath(root);
      }
    }

    return subpath.length > 0
      ? normalizePath(`${packageDir}/${subpath}`)
      : normalizePath(packageDir);
  }

  function resolveAssetUrlSync(specifier: string, fromDir: string): string {
    if (/^[a-zA-Z][a-zA-Z\d+.-]*:/.test(specifier)) {
      return specifier;
    }

    const resolved = resolveAssetPathSync(specifier, fromDir) ?? normalizePath(specifier);

    return `file:///${resolved}`;
  }

  function createRequireAt(filename: string): RequireFunction {
    const fromDir = dirname(filename);

    const requireFunction = ((id: string): unknown => {
      if (builtins.has(id)) {
        return builtins.get(id);
      }

      const key = `${fromDir}|${id}`;
      let resolved = resolutions.get(key);

      if (resolved === undefined) {
        const syncResolved = resolveSync(id, fromDir);

        if (syncResolved != null) {
          resolutions.set(key, syncResolved);
          resolved = syncResolved;
        }
      }

      if (resolved == null) {
        throw new MissingModuleError(id, fromDir);
      }

      return executeModule(resolved).exports;
    }) as RequireFunction;

    requireFunction.resolve = (id: string): string => {
      if (builtins.has(id)) {
        return id;
      }

      const key = `${fromDir}|${id}`;
      const resolved =
        resolutions.get(key) ?? resolveSync(id, fromDir) ?? resolveAssetPathSync(id, fromDir);

      if (resolved == null) {
        throw new MissingModuleError(id, fromDir);
      }

      return resolved;
    };

    requireFunction.cache = moduleCache as unknown as Record<string, unknown>;

    return requireFunction;
  }

  function failModule(error: unknown, normalized: string): unknown {
    delete moduleCache[normalized];

    if (error instanceof Error) {
      try {
        if (typeof error.message === "string" && !error.message.includes("(in ")) {
          error.message = `${error.message} (in ${normalized})`;
        }
      } catch {
        /* Some host errors (for example DOMException) expose a read-only message. */
      }
    }

    return error;
  }

  function finishModule(normalized: string, module: RuntimeModule): RuntimeModule {
    if (isEmnapiCoreModule(normalized)) {
      module.exports = wrapEmnapiCoreExports(module.exports);
    }

    module.loaded = true;
    return module;
  }

  function executeModuleInternal(
    normalized: string,
    asyncMode: boolean,
  ): RuntimeModule | Promise<RuntimeModule> {
    const cached = moduleCache[normalized];

    if (cached != null) {
      return cached;
    }

    const record = collected.get(normalized);

    if (record == null) {
      throw new MissingModuleError(`./${normalized}`, "");
    }

    const module: RuntimeModule = {
      id: normalized,
      filename: normalized,
      exports: {},
      loaded: false,
      children: [],
      paths: [],
    };

    moduleCache[normalized] = module;

    if (entryModule == null) {
      entryModule = module;
    }

    try {
      if (record.json) {
        module.exports = JSON.parse(record.source);
        module.loaded = true;

        return module;
      }

      const directory = dirname(normalized);
      const requireFunction = createRequireAt(normalized);

      if (entryModule != null) {
        (requireFunction as unknown as { main?: RuntimeModule }).main = entryModule;
      }

      /*
       * Node-like absolute virtual paths: Emscripten and other toolchains use
       * __dirname/path.parse/process.cwd() to construct absolute paths, while
       * the workspace fs resolves both absolute-looking and relative paths.
       */
      const nodeFilename = `/${normalized}`;
      const nodeDirname = directory.length === 0 ? "/" : `/${directory}`;
      const importMeta = {
        url: `file://${nodeFilename}`,
        filename: nodeFilename,
        dirname: nodeDirname,
        resolve: (specifier: string) => resolveAssetUrlSync(specifier, directory),
      };

      const dynamicImport = async (specifier: string): Promise<unknown> => {
        if (builtins.has(specifier)) {
          return wrapEsm(builtins.get(specifier));
        }

        const resolved = await resolveAsync(specifier, directory);

        if (resolved == null) {
          throw new Error(`Cannot find module '${specifier}' imported from '${normalized}'.`);
        }

        await collectModule(resolved);

        const imported = await executeModuleAsync(resolved);

        return wrapEsm(imported.exports);
      };

      const moduleFunction = createModuleFunctionConstructor(dynamicImport);
      const sourceUrl = sourceUrlFor(normalized);
      const codeWithSource = `${record.code}\n//# sourceURL=${sourceUrl}`;
      const innerFunction = asyncMode ? "async function" : "function";
      const wrappedPrefix = `(function($exports, $require, $module, $filename, $dirname, $process, $console, $Buffer, $global, $globalThis, $importMeta, $dynamicImport, $fetch, $Function) {
var exports = $exports;
var require = $require;
var module = $module;
var __filename = $filename;
var __dirname = $dirname;
var process = $process;
var console = $console;
var Buffer = $Buffer;
var global = $global;
var globalThis = $globalThis;
var __importMeta = $importMeta;
var __dynamicImport = $dynamicImport;
var fetch = $fetch;
var Function = $Function;
return (${innerFunction}() {
`;
      const wrapped = `${wrappedPrefix}${codeWithSource}
}).call(this);
})`;

      if (record.map != null) {
        registerSourceMap(normalized, record.map, wrappedPrefix.split("\n").length - 1);
      }

      const factory = new Function(`return ${wrapped}`)() as (
        this: unknown,
        exportsValue: unknown,
        requireValue: RequireFunction,
        moduleValue: RuntimeModule,
        filename: string,
        dirnameValue: string,
        processValue: Process,
        consoleValue: Console,
        bufferValue: typeof Buffer,
        globalValue: typeof globalThis,
        globalThisValue: typeof globalThis,
        importMetaValue: unknown,
        dynamicImportValue: (specifier: string) => Promise<unknown>,
        fetchValue: typeof fetch,
        functionValue: typeof Function,
      ) => unknown;

      const result = factory.call(
        module.exports,
        module.exports,
        requireFunction,
        module,
        nodeFilename,
        nodeDirname,
        process,
        builtins.console,
        Buffer,
        moduleGlobal,
        moduleGlobal,
        importMeta,
        dynamicImport,
        moduleGlobal.fetch.bind(moduleGlobal),
        moduleFunction,
      );

      if (!asyncMode) {
        return finishModule(normalized, module);
      }

      return Promise.resolve(result).then(
        () => finishModule(normalized, module),
        (error) => {
          throw failModule(error, normalized);
        },
      );
    } catch (error) {
      throw failModule(error, normalized);
    }
  }

  function executeModule(path: string): RuntimeModule {
    const normalized = normalizePath(path);
    const record = collected.get(normalized);

    if (record?.async === true) {
      throw new Error(`Cannot require() module '${normalized}' because it uses top-level await.`);
    }

    return executeModuleInternal(normalized, false) as RuntimeModule;
  }

  async function executeModuleAsync(path: string): Promise<RuntimeModule> {
    const normalized = normalizePath(path);
    const record = collected.get(normalized);

    if (record?.async !== true) {
      return executeModule(normalized);
    }

    const cached = moduleCache[normalized];

    if (cached != null) {
      return cached;
    }

    const pending = pendingAsyncModules.get(normalized);

    if (pending != null) {
      return pending;
    }

    const promise = executeModuleInternal(normalized, true) as Promise<RuntimeModule>;
    pendingAsyncModules.set(normalized, promise);

    try {
      return await promise;
    } finally {
      pendingAsyncModules.delete(normalized);
    }
  }

  async function collectMissingModule(specifier: string, fromDir: string): Promise<void> {
    const resolved = await resolveAsync(specifier, fromDir);

    if (resolved == null) {
      throw new Error(`Cannot find module '${specifier}' from '${fromDir || "/"}'.`);
    }

    resolutions.set(`${fromDir}|${specifier}`, resolved);
    await collectModule(resolved);
  }

  async function prepare(entry: string): Promise<string> {
    const normalized = normalizePath(entry);
    const resolved = await resolveEntry(normalized);

    if (resolved == null) {
      throw new Error(`Cannot find entry file '${entry}'.`);
    }

    await collectModule(resolved);

    return resolved;
  }

  builtins = createBuiltins({
    process,
    fs: runtimeFs.fs,
    fsPromises: runtimeFs.promises,
    runtimeFs,
    createRequireAt,
    workerThreads: options.workerThreads,
    onConsole: options.onConsole,
  });

  return {
    async run(entry: string, args: string[] = []): Promise<unknown> {
      const resolved = await prepare(entry);
      const attempted = new Set<string>();

      process.argv = ["node", resolved, ...args];

      const hydrateProbes = async (
        probes: Array<{ path: string; operation: "read" | "stat" | "readdir" }>,
      ): Promise<boolean> => {
        let hydrated = false;

        for (const probe of probes) {
          const key = `path:${probe.path}|${probe.operation}`;

          if (attempted.has(key)) {
            continue;
          }

          attempted.add(key);
          options.onRetry?.(`reading '${probe.path}' from the workspace`);
          await runtimeFs.hydrate(probe.path, probe.operation);
          hydrated = true;
        }

        return hydrated;
      };

      for (let attempt = 0; attempt < 200; attempt += 1) {
        if (attempt > 0) {
          await options.beforeRetry?.();
        }

        for (const key of Object.keys(moduleCache)) {
          delete moduleCache[key];
        }

        entryModule = undefined;

        try {
          entryModule = await executeModuleAsync(resolved);

          /*
           * Packages commonly guard optional probes with try/catch, e.g.
           * `try { require("./binding.wasi.cjs") } catch {}`. In lazy mode
           * existsSync/readFileSync throw MissingPathError, which such a catch
           * swallows before the loader can hydrate the path. Drain any probes
           * recorded during the run and retry once they are hydrated.
           */
          if (await hydrateProbes(runtimeFs.takePendingProbes())) {
            continue;
          }

          return entryModule.exports;
        } catch (error) {
          if (error instanceof MissingModuleError) {
            const key = `module:${error.specifier}|${error.fromDir}`;

            if (attempted.has(key)) {
              throw error;
            }

            attempted.add(key);
            options.onRetry?.(`loading dynamically required module '${error.specifier}'`);
            await collectMissingModule(error.specifier, error.fromDir);
            continue;
          }

          if (error instanceof MissingPathError) {
            const key = `path:${error.path}|${error.operation}`;

            if (attempted.has(key)) {
              throw error;
            }

            attempted.add(key);
            options.onRetry?.(`reading '${error.path}' from the workspace`);

            /*
             * Even when the path does not exist, retry once with the negative
             * entry cached. That is how optional probes succeed:
             *   if (fs.existsSync("x.debug.wasm")) ...
             *   if (!fs.existsSync("x.wasm")) ...
             * The retry either takes the fallback branch or produces the real
             * ENOENT/EISDIR error from the fs call.
             */
            await runtimeFs.hydrate(error.path, error.operation);
            await hydrateProbes(runtimeFs.takePendingProbes());
            continue;
          }

          if (await hydrateProbes(runtimeFs.takePendingProbes())) {
            continue;
          }

          throw error;
        }
      }

      throw new Error("Module loading did not converge.");
    },

    dispose() {
      sourceCache.clear();
      collected.clear();
      collecting.clear();
      resolutions.clear();
      pendingAsyncModules.clear();

      for (const key of Object.keys(moduleCache)) {
        delete moduleCache[key];
      }
    },
  };
}
