import { createModuleWorker } from "../../util/moduleWorker.js";
import compilerWorkerUrl from "./compilerWorker.ts?worker&url";
import type * as vscodeType from "vscode";

import type {
  BuildOutputFile,
  BuildResponse,
  EntryPoint,
  WorkspaceReaderStats,
} from "./compiler.js";
import type { EsbuildPluginSpec } from "./pluginSpec.js";

import { captureDirtyDocuments } from "../shared/liveDocuments.js";
import { getActiveMirrorSession } from "../../workspace/mirrorRuntime.js";
import {
  canUseFsBroker,
  startFsBroker,
  type FsBrokerHandle,
} from "../node-runtime/fsBrokerHost.js";

/*
 * Worker-backed esbuild runner.
 *
 * The compiler, esbuild-wasm and its incremental BuildContext run in a
 * persistent worker against the OPFS mirror root. Open, unsaved editor buffers
 * are sent as virtualFiles for each build so worker builds see live edits.
 */

export type { BuildOutputFile, EntryPoint };

export type BuildRequestInput = {
  entries: EntryPoint[];
  virtualFiles?: Record<string, string>;

  format?: "esm" | "iife" | "cjs";
  platform?: "browser" | "node" | "neutral";
  charset?: "ascii" | "utf8";
  globalName?: string;

  minify?: boolean;
  minifyWhitespace?: boolean;
  minifyIdentifiers?: boolean;
  minifySyntax?: boolean;
  sourcemap?: boolean | "linked" | "inline" | "external" | "both";
  sourceRoot?: string;
  sourcesContent?: boolean;

  target?: string | string[];
  treeShaking?: boolean;
  ignoreAnnotations?: boolean;
  keepNames?: boolean;
  legalComments?: "none" | "inline" | "eof" | "linked" | "external";
  lineLimit?: number;
  drop?: ("console" | "debugger")[];
  dropLabels?: string[];
  banner?: string | { js?: string; css?: string };
  footer?: string | { js?: string; css?: string };
  pure?: string[];
  mangleProps?: string;
  reserveProps?: string;

  jsx?: "transform" | "preserve" | "automatic";
  jsxFactory?: string;
  jsxFragment?: string;
  jsxImportSource?: string;
  jsxDev?: boolean;
  jsxSideEffects?: boolean;
  supported?: Record<string, boolean>;

  bundle?: boolean;
  splitting?: boolean;
  external?: string[];
  alias?: Record<string, string>;
  define?: Record<string, string>;
  loader?: Record<string, string>;
  inject?: string[];
  tsconfig?: string;
  tsconfigRaw?: string | Record<string, unknown>;

  conditions?: string[];
  mainFields?: string[];
  resolveExtensions?: string[];
  nodePaths?: string[];
  packages?: "bundle" | "external";

  outdir?: string;
  outfile?: string;
  outbase?: string;
  entryNames?: string;
  chunkNames?: string;
  assetNames?: string;
  publicPath?: string;
  outExtension?: Record<string, string>;
  allowOverwrite?: boolean;
  solid?: "off" | "v1" | "v2";

  /** Declarative plugin references from esbuild.config.json. */
  plugins?: EsbuildPluginSpec[];
  /** Base directory for resolving plugin specifiers (config file directory). */
  pluginBaseDir?: string;
  /** Token returned by loadScriptConfig for a script config's live plugins. */
  scriptConfigToken?: string;
  /** Bumped by an explicit config reload so plugin runtimes are recreated. */
  pluginGeneration?: number;
};

export type ScriptConfigWorkerResult = {
  id: number;
  token: string;
  config: Record<string, unknown>;
  pluginNames: string[];
};

export type TransformRequestInput = {
  filename: string;
  source: string;
  minify?: boolean;
};

export type BuildResponseOk = Omit<Extract<BuildResponse, { ok: true }>, "id">;
export type BuildResponseErr = Omit<Extract<BuildResponse, { ok: false }>, "id">;
export type BuildRunnerResponse = BuildResponseOk | BuildResponseErr;

type WorkerResponse =
  | {
      type: "response";
      id: number;
      ok: true;
      response: BuildResponse;
      stats?: WorkspaceReaderStats;
    }
  | { type: "response"; id: number; ok: false; error: string }
  | {
      type: "configResponse";
      id: number;
      ok: true;
      token: string;
      config: Record<string, unknown>;
      pluginNames: string[];
    }
  | { type: "configResponse"; id: number; ok: false; error: string };

type TimerHandle = ReturnType<typeof setTimeout>;

const DEFAULT_TIMEOUT_MS = 120_000;
const DEFAULT_CONFIG_TIMEOUT_MS = 20_000;

function formatReaderStats(stats: WorkspaceReaderStats | undefined): string {
  if (stats == null) {
    return "";
  }

  return (
    ` (fs: ${stats.fileReads} file reads, ${stats.fileReadCacheHits} cached; ` +
    `${stats.directoryReads} dir listings, ${stats.directoryReadCacheHits} cached)`
  );
}

function stripResponseId(response: BuildResponse): BuildRunnerResponse {
  const { id: _id, ...rest } = response;

  return rest as BuildRunnerResponse;
}

export class EsbuildBuildRunner {
  private nextRequestId = 1;
  private disposed = false;
  private initialized = false;
  private latestDependencies: readonly string[] = [];
  private worker: Worker | undefined;
  private workerReady: Promise<void> | undefined;
  private fsBroker: FsBrokerHandle | undefined;
  private pending = new Map<
    number,
    {
      resolve: (value: { response: BuildResponse; stats?: WorkspaceReaderStats }) => void;
      reject: (error: Error) => void;
      timer: TimerHandle;
    }
  >();
  private configPending = new Map<
    number,
    {
      resolve: (value: ScriptConfigWorkerResult) => void;
      reject: (error: Error) => void;
      timer: TimerHandle;
    }
  >();
  private readonly buildTimeoutMs: number;
  private readonly configTimeoutMs: number;

  constructor(
    private readonly vscode: typeof vscodeType,
    private readonly workspaceRootUri: vscodeType.Uri,
    private readonly outputChannel: vscodeType.OutputChannel,
    options: { buildTimeoutMs?: number; configTimeoutMs?: number } = {},
  ) {
    this.buildTimeoutMs =
      options.buildTimeoutMs != null &&
      Number.isFinite(options.buildTimeoutMs) &&
      options.buildTimeoutMs > 0
        ? Math.floor(options.buildTimeoutMs)
        : DEFAULT_TIMEOUT_MS;
    this.configTimeoutMs =
      options.configTimeoutMs != null &&
      Number.isFinite(options.configTimeoutMs) &&
      options.configTimeoutMs > 0
        ? Math.floor(options.configTimeoutMs)
        : DEFAULT_CONFIG_TIMEOUT_MS;
  }

  private resetWorker(error: Error): void {
    const worker = this.worker;
    this.worker = undefined;
    this.workerReady = undefined;
    this.initialized = false;

    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();

    for (const pending of this.configPending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.configPending.clear();

    this.fsBroker?.worker.terminate();
    this.fsBroker = undefined;
    worker?.terminate();
  }

  private handleTimeout(
    id: number,
    kind: "build" | "transform" | "config",
    timeoutMs: number,
  ): void {
    const label = kind === "config" ? "config load" : kind === "transform" ? "transform" : "build";
    const error = new Error(
      `[esbuild] ${label} timed out after ${timeoutMs}ms. The compiler worker ` +
        "was terminated and will restart on the next build. This usually means a " +
        "workspace plugin or wasm worker deadlocked; check the plugin and retry.",
    );

    this.outputChannel.appendLine(error.message);
    const pending = this.pending.get(id);
    const configPending = this.configPending.get(id);
    this.pending.delete(id);
    this.configPending.delete(id);
    pending?.reject(error);
    configPending?.reject(error);
    this.resetWorker(error);
  }

  private ensureWorker(): Promise<void> {
    if (this.workerReady != null) {
      return this.workerReady;
    }

    const session = getActiveMirrorSession();

    if (session == null) {
      return Promise.reject(new Error("No active workspace is available for esbuild."));
    }

    this.workerReady = (async () => {
      /*
       * Workspace plugin code reads wasm/data files synchronously through the
       * node-runtime fs shim. In cross-origin-isolated hosts give it the SAB
       * broker so sync reads work even inside async package loaders without
       * hydration retries.
       */
      let broker: FsBrokerHandle | undefined;

      if (canUseFsBroker()) {
        try {
          broker = await startFsBroker(session.mirrorHandle, false);
        } catch (error) {
          this.outputChannel.appendLine(
            `[esbuild] Could not start filesystem broker: ${
              error instanceof Error ? error.message : String(error)
            }; using hydrate mode.`,
          );
        }
      }

      this.fsBroker = broker;

      const worker = createModuleWorker(compilerWorkerUrl, {
        name: "dataverse-esbuild-compiler",
      });
      this.worker = worker;

      worker.addEventListener("message", (event: MessageEvent<WorkerResponse>) => {
        const message = event.data;

        if (message.type === "configResponse") {
          const configPending = this.configPending.get(message.id);
          this.configPending.delete(message.id);

          if (configPending == null) {
            return;
          }

          clearTimeout(configPending.timer);

          if (message.ok) {
            configPending.resolve({
              id: message.id,
              token: message.token,
              config: message.config,
              pluginNames: message.pluginNames,
            });
          } else {
            configPending.reject(new Error(message.error));
          }

          return;
        }

        const pending = this.pending.get(message.id);
        this.pending.delete(message.id);

        if (pending == null) {
          return;
        }

        clearTimeout(pending.timer);

        if (message.ok) {
          pending.resolve({ response: message.response, stats: message.stats });
        } else {
          pending.reject(new Error(message.error));
        }
      });

      worker.addEventListener("error", (event) => {
        const error = new Error(event.message || "esbuild worker failed.");

        this.outputChannel.appendLine(`[esbuild] ${error.message}`);
        this.resetWorker(error);
      });

      worker.postMessage({
        type: "init",
        mirrorRoot: session.mirrorHandle,
        fsBrokerSab: this.fsBroker?.sab,
      });
    })();

    return this.workerReady;
  }

  private request(
    kind: "build" | "transform",
    input: BuildRequestInput | TransformRequestInput,
  ): Promise<{ response: BuildResponse; stats?: WorkspaceReaderStats }> {
    const id = this.nextRequestId++;

    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => this.handleTimeout(id, kind, this.buildTimeoutMs),
        this.buildTimeoutMs,
      );
      this.pending.set(id, { resolve, reject, timer });
      const message = { type: kind, id, input };
      this.worker?.postMessage(message);
    });
  }

  async build(input: BuildRequestInput): Promise<BuildRunnerResponse> {
    const id = this.nextRequestId;

    if (this.disposed) {
      return { ok: false, error: "[esbuild] build runner has been disposed." };
    }

    try {
      const started = performance.now();
      await this.ensureWorker();

      const virtualFiles: Record<string, string> = {};

      for (const [path, text] of captureDirtyDocuments(this.vscode, this.workspaceRootUri)) {
        virtualFiles[path] = text;
      }

      if (input.virtualFiles != null) {
        Object.assign(virtualFiles, input.virtualFiles);
      }

      const { response, stats } = await this.request("build", {
        ...input,
        ...(Object.keys(virtualFiles).length > 0 ? { virtualFiles } : {}),
      });
      const elapsed = Math.round(performance.now() - started);

      if (!this.initialized) {
        this.initialized = true;
        this.outputChannel.appendLine("[esbuild] worker compiler initialized.");
      }

      this.outputChannel.appendLine(
        `[esbuild] build #${id} ${elapsed}ms${formatReaderStats(stats)}`,
      );

      if (response.ok) {
        this.latestDependencies = response.dependencies;
      } else if (response.dependencies != null && response.dependencies.length > 0) {
        this.latestDependencies = response.dependencies;
      }

      return stripResponseId(response);
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  async loadScriptConfig(
    path: string,
    options: { force?: boolean } = {},
  ): Promise<Omit<ScriptConfigWorkerResult, "id">> {
    if (this.disposed) {
      throw new Error("[esbuild] build runner has been disposed.");
    }

    await this.ensureWorker();

    const id = this.nextRequestId++;
    const virtualFiles: Record<string, string> = {};

    for (const [filePath, text] of captureDirtyDocuments(this.vscode, this.workspaceRootUri)) {
      virtualFiles[filePath] = text;
    }

    const result = await new Promise<ScriptConfigWorkerResult>((resolve, reject) => {
      const timer = setTimeout(
        () => this.handleTimeout(id, "config", this.configTimeoutMs),
        this.configTimeoutMs,
      );
      this.configPending.set(id, { resolve, reject, timer });
      this.worker?.postMessage({
        type: "loadConfig",
        id,
        path,
        virtualFiles,
        force: options.force === true,
      });
    });

    const { id: _id, ...rest } = result;

    return rest;
  }

  async transform(input: TransformRequestInput): Promise<BuildRunnerResponse> {
    if (this.disposed) {
      return { ok: false, error: "[esbuild] build runner has been disposed." };
    }

    try {
      await this.ensureWorker();
      const { response } = await this.request("transform", input);

      if (!this.initialized) {
        this.initialized = true;
        this.outputChannel.appendLine("[esbuild] worker compiler initialized.");
      }

      return stripResponseId(response);
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  get dependencies(): readonly string[] {
    return this.latestDependencies;
  }

  dispose(): void {
    this.disposed = true;
    this.worker?.terminate();
    this.worker = undefined;
    this.workerReady = undefined;
    this.fsBroker?.worker.terminate();
    this.fsBroker = undefined;

    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error("esbuild worker disposed."));
    }

    for (const pending of this.configPending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error("esbuild worker disposed."));
    }

    this.pending.clear();
    this.configPending.clear();
  }
}
