/*
 * Workspace wasm32-wasip1 CLI runner.
 *
 * Executes a command-style WASI module (or a reactor's `_initialize` entry)
 * against the workspace filesystem using the same runtime fs and WASI preview
 * 1 shim as workspace wasm plugins.
 */

import { createProcess } from "almostnode";

import { FsBrokerClient, createBrokerWorkspaceFs } from "./fsBrokerClient.js";
import { createRuntimeFs } from "./fsShim.js";
import { createOpfsWorkspaceFs } from "./opfsWorkspace.js";
import { permissionsForLevel, type NodePermissionLevel } from "./permissions.js";
import { createWasiModule } from "./wasi.js";
import { decorateRuntimeProcess, installWorkspaceGlobals } from "./workspaceGlobals.js";
import { normalizePath } from "./workspace.js";

export type WasiRunnerOptions = {
  mirrorRoot: FileSystemDirectoryHandle;
  fsBrokerSab?: SharedArrayBuffer;
  modulePath: string;
  cwd?: string;
  argv?: string[];
  env?: Record<string, string>;
  level?: NodePermissionLevel;
  signal?: AbortSignal;
  stdout?: (data: string) => void;
  stderr?: (data: string) => void;
  log?: (line: string) => void;
};

export type WasiRunnerResult = {
  exitCode: number;
  changedPaths: string[];
  changes: Array<{ path: string; kind: "write" | "delete" }>;
};

function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

export async function runWasiProgramInCore(options: WasiRunnerOptions): Promise<WasiRunnerResult> {
  if (isAborted(options.signal)) {
    return { exitCode: 130, changedPaths: [], changes: [] };
  }

  const level = options.level ?? "trusted";
  const permissions = permissionsForLevel(level);
  const modulePath = normalizePath(options.modulePath);
  const cwd = normalizePath(options.cwd ?? "");
  const stdout = options.stdout ?? (() => {});
  const stderr = options.stderr ?? (() => {});
  const log = options.log ?? (() => {});

  if (modulePath.length === 0) {
    throw new Error("A wasm module path is required.");
  }

  const broker = options.fsBrokerSab != null ? new FsBrokerClient(options.fsBrokerSab) : undefined;
  const reader =
    broker != null
      ? createBrokerWorkspaceFs(broker)
      : createOpfsWorkspaceFs(options.mirrorRoot, {
          writable: permissions.filesystem === "read-write",
        });
  const runtimeFs = createRuntimeFs({
    reader,
    cwd: cwd.length === 0 ? "/" : `/${cwd}`,
    writable: permissions.filesystem === "read-write",
    ...(broker != null ? { broker } : {}),
  });

  const bytes = await reader.readBytes(modulePath);

  if (bytes == null) {
    throw new Error(`Cannot find wasm module '${modulePath}'.`);
  }

  if (isAborted(options.signal)) {
    return { exitCode: 130, changedPaths: [], changes: [] };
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

  runtimeProcess.argv = ["wasm", modulePath, ...(options.argv ?? [])];
  const globals = installWorkspaceGlobals(runtimeProcess);

  let exitCode = 0;
  const started = Date.now();

  try {
    const wasi = new (createWasiModule(runtimeFs, runtimeProcess).WASI)({
      version: "preview1",
      args: runtimeProcess.argv,
      env: runtimeProcess.env as Record<string, string | undefined>,
      preopens: { "/": "/" },
    });
    const compiled = await WebAssembly.compile(bytes as unknown as BufferSource);
    const instance = await WebAssembly.instantiate(compiled, {
      wasi_snapshot_preview1: wasi.wasiImport,
      wasi_unstable: wasi.wasiImport,
    } as WebAssembly.Imports);
    const exports = instance.exports as Record<string, unknown>;

    if (typeof exports._start === "function") {
      exitCode = wasi.start(instance);
    } else {
      wasi.initialize(instance);
      exitCode = 0;
    }

    log(`[wasm] Finished in ${Date.now() - started}ms.`);
  } finally {
    globals.restore();
  }

  await runtimeFs.waitForIdle();
  const flushed = await runtimeFs.flush();

  if (flushed.errors.length > 0) {
    stderr(`${flushed.errors.join("\n")}\n`);
  }

  return {
    exitCode,
    changedPaths: flushed.changed,
    changes: flushed.changes ?? [],
  };
}
