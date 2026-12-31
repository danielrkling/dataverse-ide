/*
 * Worker-side Node runtime core.
 *
 * Runs entirely inside the dedicated node-runtime worker against the OPFS
 * mirror root handle (no vscode APIs). The host passes configuration and
 * receives stdout/stderr/log/issue/exit messages over the worker port.
 */

import {
  describePermissions,
  permissionsForLevel,
  type NodePermissionLevel,
} from "./permissions.js";
import { classifyRuntimeError, type RuntimeIssue } from "./errorInfo.js";
import { formatStack } from "./sourceMaps.js";
import {
  DEFAULT_NODE_FS_CACHE,
  EAGER_FS_MAX_BYTES,
  EAGER_FS_MAX_FILES,
  formatByteCount,
  type NodeFsCacheMode,
} from "./fsCache.js";
import { blockNetworkAccess } from "./networkGate.js";
import { installFetchBase } from "./fetchBase.js";
import { installProxyFetch } from "./proxyFetch.js";
import { createOpfsWorkspaceFs } from "./opfsWorkspace.js";
import { FsBrokerClient, createBrokerWorkspaceFs } from "./fsBrokerClient.js";
import { installWorkspaceFetch } from "./workspaceFetch.js";
import { decorateRuntimeProcess, installWorkspaceGlobals } from "./workspaceGlobals.js";
import { createWorkspaceWorkerThreads } from "./workspaceWorkers.js";

export type EngineCoreRunOptions = {
  mirrorRoot: FileSystemDirectoryHandle;
  /** Shared memory handed to the runtime worker when broker mode is active. */
  fsBrokerSab?: SharedArrayBuffer;
  entryPath: string;
  cwd?: string;
  argv?: string[];
  env?: Record<string, string>;
  level?: NodePermissionLevel;
  fsCache?: NodeFsCacheMode;
  baseUrl?: string;
  proxyUrl?: string;
  signal?: AbortSignal;
  stdout?: (data: string) => void;
  stderr?: (data: string) => void;
  log?: (line: string) => void;
  onIssue?: (issue: RuntimeIssue) => void;
  /** Node extension UI: console lines go to the output channel via log. */
  consoleToOutputChannel?: boolean;
  prefixConsole?: boolean;
};

export type EngineCoreResult = {
  exitCode: number;
  changedPaths: string[];
  changes: Array<{ path: string; kind: "write" | "delete" }>;
};

function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

function formatArgument(argument: unknown): string {
  if (typeof argument === "string") {
    return argument;
  }

  try {
    return JSON.stringify(argument);
  } catch {
    return String(argument);
  }
}

async function waitForEntryPromise(value: unknown): Promise<void> {
  if (value == null || typeof value !== "object") {
    return;
  }

  const promise = (value as { __promise?: unknown }).__promise;

  if (
    promise == null ||
    (typeof promise !== "object" && typeof promise !== "function") ||
    typeof (promise as PromiseLike<unknown>).then !== "function"
  ) {
    return;
  }

  await promise;
}

async function collectEagerPaths(root: FileSystemDirectoryHandle): Promise<string[]> {
  const excluded = new Set(["node_modules", ".git", "_git", ".ide-build", "dist"]);
  const paths: string[] = [];

  async function visit(directory: FileSystemDirectoryHandle, prefix: string): Promise<void> {
    if (paths.length >= EAGER_FS_MAX_FILES) {
      return;
    }

    for await (const child of directory.values()) {
      if (paths.length >= EAGER_FS_MAX_FILES) {
        return;
      }

      const relativePath = prefix.length === 0 ? child.name : `${prefix}/${child.name}`;

      if (child.kind === "directory") {
        if (excluded.has(child.name)) {
          continue;
        }

        await visit(child as FileSystemDirectoryHandle, relativePath);
        continue;
      }

      paths.push(relativePath);
    }
  }

  await visit(root, "");
  return paths;
}

export async function runProgramInCore(options: EngineCoreRunOptions): Promise<EngineCoreResult> {
  const level = options.level ?? "trusted";
  const permissions = permissionsForLevel(level);
  const fsCache = options.fsCache ?? DEFAULT_NODE_FS_CACHE;
  const useProxy =
    permissions.network === "allowed" &&
    options.proxyUrl != null &&
    options.proxyUrl.trim().length > 0;

  const stdout = options.stdout ?? (() => {});
  const stderr = options.stderr ?? (() => {});
  const log = options.log ?? (() => {});

  if (isAborted(options.signal)) {
    return { exitCode: 130, changedPaths: [], changes: [] };
  }

  const [
    { createProcess },
    { createRuntimeFs },
    { createModuleLoader },
    { normalizePath, joinPath },
  ] = await Promise.all([
    import("almostnode"),
    import("./fsShim.js"),
    import("./loader.js"),
    import("./workspace.js"),
  ]);

  const broker = options.fsBrokerSab != null ? new FsBrokerClient(options.fsBrokerSab) : undefined;
  const reader =
    broker != null
      ? createBrokerWorkspaceFs(broker)
      : createOpfsWorkspaceFs(options.mirrorRoot, {
          writable: permissions.filesystem === "read-write",
        });
  const cwd = normalizePath(options.cwd ?? "");
  const normalized = normalizePath(
    options.entryPath.startsWith("/") ? options.entryPath : joinPath(cwd, options.entryPath),
  );
  const started = Date.now();

  log(`[node] Running ${normalized} (${level}: ${describePermissions(permissions)})…`);

  const runtimeFs = createRuntimeFs({
    reader,
    cwd: cwd.length === 0 ? "/" : `/${cwd}`,
    writable: permissions.filesystem === "read-write",
    broker,
  });

  if (broker != null) {
    log("[node] Using SharedArrayBuffer filesystem broker.");
  }

  if (fsCache === "eager" && broker == null) {
    const preloadStarted = Date.now();

    try {
      const paths = await collectEagerPaths(options.mirrorRoot);
      const limited = paths.length >= EAGER_FS_MAX_FILES;
      const preloaded = await runtimeFs.preload(paths.slice(0, EAGER_FS_MAX_FILES), {
        maxBytes: EAGER_FS_MAX_BYTES,
      });

      log(
        `[node] Eager fs cache: ${preloaded.files} file(s), ` +
          `${formatByteCount(preloaded.bytes)} in ${Date.now() - preloadStarted}ms` +
          (limited ? ` (limited to ${EAGER_FS_MAX_FILES} paths)` : "") +
          (preloaded.skipped > 0
            ? `, ${preloaded.skipped} path(s) left lazy by the size cap`
            : "") +
          ".",
      );
    } catch (error) {
      log(
        `[node] Eager fs preload failed; falling back to lazy hydration: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  const runtimeProcess = decorateRuntimeProcess(
    createProcess({
      cwd: cwd.length === 0 ? "/" : `/${cwd}`,
      env: {
        NODE_ENV: "development",
        ...options.env,
      },
      onStdout: stdout,
      onStderr: stderr,
    }),
  );

  const stdin = (runtimeProcess as unknown as { stdin?: Record<PropertyKey, unknown> }).stdin;

  if (stdin != null && typeof stdin[Symbol.asyncIterator] !== "function") {
    stdin[Symbol.asyncIterator] = async function* () {
      /* EOF */
    };
  }

  const runtimeEnv = {
    NODE_ENV: "development",
    ...options.env,
  };
  const workerThreads = await createWorkspaceWorkerThreads(options.mirrorRoot, runtimeEnv, {
    /*
     * WASI thread packages (for example Tailwind Oxide's scanner) spawn a
     * worker synchronously from inside wasm. A browser Worker created while
     * the parent is blocked in wasm cannot start until the parent yields, so
     * prewarm the pool while this async setup phase can still yield.
     */
    prewarm: true,
    brokerSab: options.fsBrokerSab,
    writable: permissions.filesystem === "read-write",
  });
  const resetWorkerThreads = (
    workerThreads as { __dataverseResetWorkers?: () => Promise<void> } | undefined
  )?.__dataverseResetWorkers;
  const loader = createModuleLoader({
    reader,
    runtimeFs,
    process: runtimeProcess,
    workerThreads,
    beforeRetry: resetWorkerThreads,
    onConsole: (method, args) => {
      const message = args.map(formatArgument).join(" ");

      if (options.consoleToOutputChannel === true) {
        log(`[node:${method}] ${message}`);
        return;
      }

      const line =
        options.prefixConsole === false ? `${message}\n` : `[node:${method}] ${message}\n`;

      if (method === "error" || method === "warn") {
        stderr(line);
      } else {
        stdout(line);
      }
    },
    onRetry: (message) => {
      log(`[node] ${message} (retrying run)…`);
    },
  });

  if (permissions.network === "blocked" || useProxy) {
    const { ensureEsbuildCompilerReady } = await import("../esbuild/compiler.js");

    await ensureEsbuildCompilerReady();
  }

  const fetchBaseGuard = options.baseUrl != null ? installFetchBase(options.baseUrl) : undefined;
  const proxyGuard =
    useProxy && options.proxyUrl != null ? installProxyFetch(options.proxyUrl) : undefined;
  const networkGuard = permissions.network === "blocked" ? blockNetworkAccess() : undefined;
  const workspaceFetchGuard = installWorkspaceFetch({
    readBytes: (path) => reader.readBytes(path),
  });
  const globalsGuard = installWorkspaceGlobals(runtimeProcess);

  if (useProxy) {
    log("[node] Network requests are routed through the configured proxy.");
  }

  let exitCode = 0;
  let changedPaths: string[] = [];
  let changes: Array<{ path: string; kind: "write" | "delete" }> = [];

  try {
    const entryExports = await loader.run(normalized, options.argv);

    await waitForEntryPromise(entryExports);

    if (isAborted(options.signal)) {
      exitCode = 130;
      stderr("[node] Cancelled.\n");
    }

    await runtimeFs.waitForIdle();

    log(`[node] Finished in ${Date.now() - started}ms.`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const exit = /^Process exited with code (\d+)/.exec(message);

    if (isAborted(options.signal)) {
      exitCode = 130;
      stderr("[node] Cancelled.\n");
      log("[node] Cancelled.");
    } else if (exit != null) {
      exitCode = Number(exit[1]);
      log(`[node] Exited with code ${exitCode}.`);
    } else {
      exitCode = 1;

      const issue = classifyRuntimeError(error);

      options.onIssue?.(issue);

      const stack = error instanceof Error && error.stack != null ? formatStack(error.stack) : "";
      const detail = stack.includes(message) ? stack : `${message}\n${stack}`;

      stderr(`[node] ${detail.trim()}\n`);
      log(`[node] ${issue.summary}`);
    }
  } finally {
    try {
      await runtimeFs.waitForIdle();
    } catch {
      /* Idle tracking is best-effort. */
    }

    globalsGuard.restore();
    workspaceFetchGuard.restore();
    networkGuard?.restore();
    proxyGuard?.restore();
    fetchBaseGuard?.restore();

    try {
      const flushed = await runtimeFs.flush();

      if (flushed.applied > 0) {
        log(`[node] Wrote ${flushed.applied} filesystem change(s) to the workspace.`);
      }

      changedPaths = flushed.changed;
      changes =
        flushed.changes ?? flushed.changed.map((path) => ({ path, kind: "write" as const }));

      for (const failure of flushed.errors) {
        log(`[node] fs flush failed: ${failure}`);
      }
    } catch (error) {
      log(`[node] fs flush failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  return { exitCode, changedPaths, changes };
}
