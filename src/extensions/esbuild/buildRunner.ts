import { createModuleWorker } from "../../util/moduleWorker.js";
import compilerWorkerUrl from "./compilerWorker.ts?worker&url";
import type * as vscodeType from "vscode";

import type {
  BuildOutputFile,
  BuildResponse,
  EntryPoint,
  WorkspaceReaderStats,
} from "./compiler.js";


import { captureDirtyDocuments } from "../shared/liveDocuments.js";
import { getActiveMirrorSession } from "../../workspace/mirrorRuntime.js";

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
  | { type: "response"; id: number; ok: false; error: string };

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
  private pending = new Map<
    number,
    {
      resolve: (value: { response: BuildResponse; stats?: WorkspaceReaderStats }) => void;
      reject: (error: Error) => void;
    }
  >();

  constructor(
    private readonly vscode: typeof vscodeType,
    private readonly workspaceRootUri: vscodeType.Uri,
    private readonly outputChannel: vscodeType.OutputChannel,
  ) {}

  private ensureWorker(): Promise<void> {
    if (this.workerReady != null) {
      return this.workerReady;
    }

    const session = getActiveMirrorSession();

    if (session == null) {
      return Promise.reject(new Error("No active workspace is available for esbuild."));
    }

    const worker = createModuleWorker(compilerWorkerUrl, { name: "dataverse-esbuild-compiler" });
    this.worker = worker;

    worker.addEventListener("message", (event: MessageEvent<WorkerResponse>) => {
      const message = event.data;
      const pending = this.pending.get(message.id);
      this.pending.delete(message.id);

      if (pending == null) {
        return;
      }

      if (message.ok) {
        pending.resolve({ response: message.response, stats: message.stats });
      } else {
        pending.reject(new Error(message.error));
      }
    });

    worker.addEventListener("error", (event) => {
      const error = new Error(event.message || "esbuild worker failed.");

      for (const pending of this.pending.values()) {
        pending.reject(error);
      }

      this.pending.clear();
    });

    worker.postMessage({ type: "init", mirrorRoot: session.mirrorHandle });
    this.workerReady = Promise.resolve();
    return this.workerReady;
  }

  private request(
    kind: "build" | "transform",
    input: BuildRequestInput | TransformRequestInput,
  ): Promise<{ response: BuildResponse; stats?: WorkspaceReaderStats }> {
    const id = this.nextRequestId++;

    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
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

    for (const pending of this.pending.values()) {
      pending.reject(new Error("esbuild worker disposed."));
    }

    this.pending.clear();
  }
}
