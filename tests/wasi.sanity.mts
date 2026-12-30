/*
 * Direct WASI preview 1 shim conformance checks.
 *
 * Run: npx tsx tests/wasi.sanity.mts
 */
import assert from "node:assert/strict";
import * as nodeFs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { createProcess } from "almostnode";

import type { RuntimeFs } from "../src/extensions/node-runtime/fsShim.ts";
import { createWasiModule } from "../src/extensions/node-runtime/wasi.ts";

const tempDir = nodeFs.mkdtempSync(path.join(os.tmpdir(), "dataverse-wasi-test-"));
const previousCwd = process.cwd();
process.chdir(tempDir);

try {
  const runtimeFs = {
    fs: nodeFs,
    promises: nodeFs.promises,
  } as unknown as RuntimeFs;
  const runtimeProcess = createProcess({ cwd: "/", env: { FOO: "bar" } });
  runtimeProcess.argv = ["wasm", "--flag"];
  const { WASI } = createWasiModule(runtimeFs, runtimeProcess);

  const createInstance = (memory: WebAssembly.Memory, start?: () => void) =>
    ({
      exports: {
        memory,
        ...(start != null ? { _start: start } : {}),
      },
    }) as unknown as WebAssembly.Instance;

  const memory = new WebAssembly.Memory({ initial: 2 });
  const view = () => new DataView(memory.buffer);
  const bytes = () => new Uint8Array(memory.buffer);
  const wasi = new WASI({
    version: "preview1",
    args: ["wasm", "--flag"],
    env: { FOO: "bar" },
    preopens: { "/": "/" },
  });
  wasi.initialize(createInstance(memory));

  const readCString = (offset: number) => {
    const buffer = bytes();
    let end = offset;
    while (buffer[end] !== 0) end += 1;
    return new TextDecoder().decode(buffer.slice(offset, end));
  };

  // args / environ
  assert.equal(wasi.wasiImport.args_sizes_get(0, 4), 0);
  assert.equal(view().getUint32(0, true), 2);
  const argsBufSize = view().getUint32(4, true);
  assert.ok(argsBufSize > 0);
  assert.equal(wasi.wasiImport.args_get(16, 256), 0);
  assert.equal(readCString(view().getUint32(16, true)), "wasm");
  assert.equal(readCString(view().getUint32(20, true)), "--flag");

  assert.equal(wasi.wasiImport.environ_sizes_get(0, 4), 0);
  assert.equal(view().getUint32(0, true), 1);
  assert.equal(wasi.wasiImport.environ_get(16, 256), 0);
  assert.equal(readCString(view().getUint32(16, true)), "FOO=bar");

  // shared-memory random_get (the browser-safe path)
  const sharedMemory = new WebAssembly.Memory({ initial: 1, maximum: 2, shared: true });
  const sharedWasi = new WASI({ version: "preview1", args: [], env: {} });
  sharedWasi.initialize(createInstance(sharedMemory));
  assert.equal(sharedWasi.wasiImport.random_get(0, 64), 0);
  assert.ok(new Uint8Array(sharedMemory.buffer).slice(0, 64).some((value) => value !== 0));

  // clock poll_oneoff sleeps and writes a clock event
  const waitNs = 25n * 1000000n;
  view().setBigUint64(256, 0x1234n, true);
  view().setUint8(264, 0); // clock subscription
  view().setUint32(272, 0, true); // realtime clock id
  view().setBigUint64(280, waitNs, true);
  view().setUint16(296, 0, true); // relative timeout
  const started = Date.now();
  assert.equal(wasi.wasiImport.poll_oneoff(256, 512, 1, 1024), 0);
  assert.ok(
    Date.now() - started >= 15,
    "poll_oneoff did not sleep for the requested clock timeout",
  );
  assert.equal(view().getUint32(1024, true), 1);
  assert.equal(view().getBigUint64(512, true), 0x1234n);
  assert.equal(view().getUint16(520, true), 0);
  assert.equal(view().getUint8(522, true), 0);

  // path_open / fd_write / fd_read / fd_readdir
  const writePath = (text: string, offset: number) => {
    const encoded = new TextEncoder().encode(text);
    bytes().set(encoded, offset);
    return encoded.length;
  };

  const dirPath = writePath("src", 512);
  assert.equal(wasi.wasiImport.path_create_directory(3, 512, dirPath), 0);

  const filePath = writePath("src/hello.txt", 512);
  assert.equal(wasi.wasiImport.path_open(3, 0, 512, filePath, 1, 64n, 0n, 0, 600), 0);
  const fd = view().getUint32(600, true);
  const message = "hello wasi";
  const messageLen = writePath(message, 700);
  view().setUint32(650, 700, true);
  view().setUint32(654, messageLen, true);
  assert.equal(wasi.wasiImport.fd_write(fd, 650, 1, 660), 0);
  assert.equal(view().getUint32(660, true), messageLen);
  assert.equal(wasi.wasiImport.fd_close(fd), 0);

  const readPath = writePath("src/hello.txt", 512);
  assert.equal(wasi.wasiImport.path_open(3, 0, 512, readPath, 0, 2n, 0n, 0, 600), 0);
  const readFd = view().getUint32(600, true);
  view().setUint32(650, 800, true);
  view().setUint32(654, 64, true);
  assert.equal(wasi.wasiImport.fd_read(readFd, 650, 1, 660), 0);
  assert.equal(view().getUint32(660, true), messageLen);
  assert.equal(new TextDecoder().decode(bytes().slice(800, 800 + messageLen)), message);
  assert.equal(wasi.wasiImport.fd_close(readFd), 0);

  // stdout/stderr and proc_exit
  assert.throws(() => wasi.wasiImport.proc_exit(7), /WASI exit with code 7/);
  const exitWasi = new WASI({ version: "preview1", args: [], env: {} });
  const exitMemory = new WebAssembly.Memory({ initial: 1 });
  const exitCode = exitWasi.start(
    createInstance(exitMemory, () => {
      exitWasi.wasiImport.proc_exit(9);
    }),
  );
  assert.equal(exitCode, 9);

  console.log("wasi.sanity: all assertions passed");
} finally {
  process.chdir(previousCwd);
  nodeFs.rmSync(tempDir, { recursive: true, force: true });
}

process.exit(0);
