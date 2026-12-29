# Exploring an Atomics/SharedArrayBuffer sync filesystem for Node

## The idea

Node's synchronous fs APIs (`readFileSync`, `writeFileSync`, `statSync`, `readdirSync`, `openSync`/`readSync`, …) must block the calling thread until the result is available. In a browser worker, OPFS/File System Access APIs are async (`getFileHandle`, `getFile`, `createWritable`, `createSyncAccessHandle` acquisition, `readdir` removal, …), so the runtime worker cannot directly `await` inside a synchronous call.

With `SharedArrayBuffer` + `Atomics.wait`, the runtime worker can block while a **broker worker** performs the async OPFS operations and signals completion through shared memory:

```
Host main page
  └─ spawns per-run RuntimeWorker + FsBrokerWorker, creates SharedArrayBuffer
       ├─ RuntimeWorker (user code, local/require, Node shims)
       │    sync fs call → write request to SAB → Atomics.wait(...)
       └─ FsBrokerWorker (trusted, owns OPFS root handle / metadata)
            receives request (Atomics.wait loop) → async OPFS ops → write response to SAB → Atomics.notify(...)
```

This is the only design that gives **arbitrary synchronous filesystem semantics** (no hydration/retry, no overlay-flush) without keeping the entire workspace in memory. The cost is a hard platform requirement (cross-origin isolation) and worker/SAB protocol complexity.

## Platform gate: cross-origin isolation

`SharedArrayBuffer` is only exposed when the document is cross-origin isolated:

- top-level page: the app's service worker already adds `Cross-Origin-Opener-Policy: same-origin` and `Cross-Origin-Embedder-Policy: require-corp` on navigation responses (see `public/sw.js`); this works after the SW takes control/reload.
- embedded Dataverse iframe: COOP/COEP on the iframe response is not enough when the ancestor page is not isolated. `Document-Isolation-Policy: isolate-and-credentialless` (Chrome/Edge 137+, not Firefox/Safari yet) is the intended escape hatch, but must be verified in the real model-driven app iframe (see `docs/browser-node-runtime-options.md`).

Before building anything, probe in both standalone and embedded:

```ts
// main page and dedicated worker
self.crossOriginIsolated; // must be true
typeof SharedArrayBuffer; // "function"
typeof Atomics.wait; // "function" (allowed in dedicated workers, not main thread)
typeof FileSystemFileHandle.prototype.createSyncAccessHandle; // "function"
```

If this is false, keep the current async-hydrate + retry + memory-cache runtime as fallback. `auto` mode picks the broker only when available.

## Minimal prototype architecture

### 1. Host owns the workers and shared memory

Host (node-runtime extension client) creates:

- `const sab = new SharedArrayBuffer(CONTROL_BYTES + DATA_BYTES)` (e.g. 64 B control + 1 MiB data; chunk larger files)
- `FsBrokerWorker` with `{ sab, mirrorRoot }`
- waits for broker `{ type: "ready" }`
- spawns `RuntimeWorker` with `{ sab, ... }` (or passes `sab` in the run message)

Host owns both workers so a hard cancel/timeout terminates both; a nested broker spawned by the runtime worker could leak if the runtime is terminated.

### 2. Shared memory layout

Use an atomic control block (`Int32Array`) and a byte data area:

| Int32 index | Field       | Meaning                                     |
| ----------- | ----------- | ------------------------------------------- |
| 0           | `status`    | `0 IDLE`, `1 REQUEST`, `2 READY`, `3 ERROR` |
| 1           | `seq`       | request sequence number                     |
| 2           | `op`        | numeric opcode                              |
| 3           | `reqLen`    | request payload length in data area         |
| 4           | `respLen`   | response payload length                     |
| 5           | `errorCode` | serialized errno/code                       |
| 6           | `token`     | open-file/token id for chunked operations   |
| 7           | reserved    | future flags                                |

Data area holds UTF-8 paths/JSON metadata or raw file bytes. Large file reads/writes use chunked ops (`CHUNK_BYTES` ≈ 256–512 KiB) with a token, so one fixed-size SAB handles arbitrarily large files without allocating memory proportional to file size.

### 3. State machine / synchronization

Runtime worker (inside sync fs call):

```ts
encodeRequest(data);
Atomics.store(ctrl, SEQ, ++seq);
Atomics.store(ctrl, STATUS, REQUEST);
Atomics.notify(ctrl, STATUS);

// Block the worker thread only. Atomics.wait throws on the main thread,
// which is fine: this code runs in a dedicated worker.
while (Atomics.load(ctrl, STATUS) === REQUEST) {
  const result = Atomics.wait(ctrl, STATUS, REQUEST, timeoutMs);
  if (result === "timed-out") throwFatalTimeout();
}
const status = Atomics.load(ctrl, STATUS);
copyResponseOutOfData(); // before releasing buffer
Atomics.store(ctrl, STATUS, IDLE);
Atomics.notify(ctrl, STATUS);
if (status === ERROR) throwNodeFsError();
```

Broker worker loop:

```ts
for (;;) {
  let status = Atomics.load(ctrl, STATUS);

  while (status !== REQUEST) {
    Atomics.wait(ctrl, STATUS, status);
    status = Atomics.load(ctrl, STATUS);
  }

  const req = decodeRequest(); // before Handler mutates data
  try {
    const res = await handleFsOp(req); // async OPFS work happens here
    encodeResponse(res);
    Atomics.store(ctrl, STATUS, READY);
  } catch (error) {
    encodeError(error);
    Atomics.store(ctrl, STATUS, ERROR);
  }
  Atomics.notify(ctrl, STATUS);

  // Runtime copies response and sets IDLE; the next loop waits for IDLE or
  // a racing next REQUEST (wait returns "not-equal").
}
```

Important details:

- `Atomics.wait`/`notify` provide the memory ordering; write payload bytes before the atomic `STATUS` store, read them after waking.
- Timeout/abort: `Atomics.wait` times out; a timed-out request leaves ambiguous broker state. Simplest safe behavior is to treat timeout as fatal: host terminates both workers and reports an error. Normal OPFS operations should not hit a generous timeout. Do not attempt to reuse the SAB after a timeout.
- The broker's `Atomics.wait` blocks only the broker worker while idle; it must do async OPFS work before signaling READY, and no `Atomics.wait` on the main thread.
- Runtime cancellation (`AbortSignal`/Ctrl-C) is still by worker termination for CPU-bound sync code; a broker request in flight with a killed runtime is discarded when host terminates both.

### 4. OPFS operations in the broker

The broker receives the active mirror OPFS root handle (already available in `mirrorRuntime`). Since it is a dedicated worker, it can use both async directory APIs and `FileSystemSyncAccessHandle`:

- `stat`, `readdir`, `mkdir`, `delete`, `rename`, `copy`, `exists`: async `FileSystemDirectoryHandle` calls, returning small packed metadata/JSON in SAB (chunked for huge directory listings).
- `readFileSync`: open file handle → optionally `createSyncAccessHandle()` in broker → `getSize`/`read` chunks into SAB → close. Or `getFile()`/Blob chunks; sync handle avoids loading the entire file into broker memory for large files.
- `writeFileSync`/`appendFileSync`: open file handle → `createSyncAccessHandle()` → write SAB chunks at offset, truncate/append as needed, flush/close. Chunking keeps shared memory bounded.
- `openSync`/`readSync`/`writeSync`/`closeSync`: broker keeps a token table mapping fd → open sync access handle / position; preserves Node semantics including append/position.
- `readdirSync` result lists can exceed the data buffer for giant directories: return a token and fetch chunks (or cap with an explicit error/iterator protocol).

Broker keeps track of changed paths (write/delete) and includes them in the run completion message (or streams them to the host) so `MirrorSyncEngine.notifyExternalMirrorChanges` still drives background write-back and provider refresh.

### 5. How it plugs into the Node runtime

Add a backend split in `fsShim`/`engineCore`:

- **Current backend (fallback):** hydration cache + `MissingPathError` retry + sync-write overlay/flush (existing).
- **Broker backend (when `crossOriginIsolated` and SAB available):**
  - sync methods call broker through SAB directly; no `MissingPathError` for fs reads/writes/stat/readdir, no overlay flush for fs writes;
  - async `fs.promises` methods either use direct OPFS async handles in the runtime worker (simple, non-blocking) or a non-blocking RPC to the broker if we want one owner for all workspace handles; whichever we pick, avoid having async writes and broker sync handles collide on the same file (`createSyncAccessHandle` is an exclusive lock). Keeping all content ops in the broker and using non-blocking message RPC for async methods avoids dual-handle locks; metadata caching in the runtime can reduce roundtrips.
  - module loader can still prefetch/transpile the reachable ES/TS graph asynchronously (esbuild-wasm `transform` is async), but user code's own sync fs calls and sync dynamic `require` of JS/JSON resolve directly through the broker. Dynamic TS/JSX requires still need async transpile → existing loader retry remains for that narrow case unless transpilation is pre-scanned/sync-capable.
  - `fsShim`'s byte cache is no longer needed for sync reads in broker mode; memory stays bounded to in-flight chunks/module code. Completed broker tokens/chunks close handles immediately; long-lived fds keep handles only while user code holds them open, like Node.

### 6. Host/client changes

- `engine.ts` (host) creates the SAB + broker worker + runtime worker when `sab` mode is available and workspace is mirrored; passes `sab` to runtime; waits for broker ready.
- Mode selection: `dataverseIde.nodeRuntime.fsMode = "auto" | "broker" | "hydrate"` (default auto; auto requires `self.crossOriginIsolated` inside the worker + `typeof SharedArrayBuffer === "function"` + SyncAccessHandle availability). If auto falls back, current hydrate mode runs unchanged.
- Properties to pass to worker: proxy settings/permissions unchanged; change notifications from broker/runtime go back through `session.engine.notifyExternalMirrorChanges` + provider/Git refresh as now.
- Broker worker has no almostnode/user code, is tiny; one per run or one shared broker with per-run SAB + MessagePort (start with per-run for isolation/termination; optimize later if worker count/memory matters).

## Performance expectations and tradeoffs

- **Correctness/capability:** 真正的 arbitrary synchronous fs (`readFileSync` on a path not seen before, sync writes of new files, sync stat/readdir) instead of retry/overlay; errors are immediate and exact.
- **Latency per sync call:** runtime blocks waiting for broker + async OPFS call + wake; expect roughly tens of microseconds to ~1 ms per simple operation, higher for opening/closing sync handles. A script doing thousands of small `statSync`/`readFileSync` calls may be slower than an in-memory cache; measure and consider a small metadata cache in runtime (invalidated by own writes) or broker-side caching.
- **Throughput:** large reads/writes chunked through SAB (1–4 MiB buffers) avoid memory blowups; broker sync handles can saturate OPFS. Async ops still avoid blocking.
- **Memory:** no full-workspace byte cache; SAB budget fixed (e.g., 1–4 MiB per run) + broker token table + open handles; SAB memory is shared between worker and broker.
- **Startup:** one extra small broker worker + SAB per run (or shared broker); trivial compared with almostnode/wasm. Still consider persistent/warm node worker later.
- **Lock contention:** broker sync handles are exclusive; route async fs writes carefully (prefer broker for all content ops or short-lived handles) so user code / editor / other workers don't hit lock errors.
- **Failure modes:** broker crash/deadlock must timeout and terminate both workers; ensure host owns both; never leave a broker blocked forever after runtime termination.

## Proposed spike plan

1. **Isolation probe (small):** add a temporary `Document-Isolation-Policy: isolate-and-credentialless` navigation header in `public/sw.js` + log `crossOriginIsolated` in main page and workers in standalone and real Dataverse iframe; test Chrome/Edge, Firefox/Safari. Decide whether `auto` can ever take broker path in the embedded product.
2. **Standalone broker prototype:** implement `fsBrokerWorker.ts` + `SAB` helper with a tiny op set (`stat`, `read`, `write`, `delete`), run in a scratch page/worker; benchmark 1k `stat`/`readFile`/`writeFile` ops and 1–16 MB chunked transfers vs direct async OPFS and current hydrate/cache.
3. **Integrate behind a flag:** add `fsMode` setting; `BrokerFs` backend for `fsShim` sync operations; route async ops consistently; host creates SAB + broker and terminates both; test `fs.readFileSync`/`writeFileSync`/`openSync`/`readdirSync`/errors, dynamic `require`, TS transpilation, `npm run` scripts, Ctrl-C/hard terminate, changed-path sync/background push.
4. **Verify isolation in production build** served with `tools/serve-dataverse-like.mjs` and inside the Dataverse iframe; fallback path when not isolated must stay fast and unchanged.
5. Only then decide whether broker mode becomes the default for COI hosts; keep hydrate mode for Firefox/Safari/non-isolated embeds.

## Open questions to settle before implementing

- Can the embedded Dataverse iframe be made `crossOriginIsolated` with DIP in current Chrome/Edge? This is the go/no-go gate for broker mode in the main product surface.
- Should async `fs.promises` go through the broker (single owner, no handle locks, extra RPC) or directly to OPFS handles in the runtime worker (faster, possible lock coordination needed)?
- One broker per run vs shared broker with multiple SABs/ports (memory/worker count vs startup latency).
- SAB size budget (1 MiB vs 4 MiB) and chunk strategy; directory listings larger than buffer handling.
- Whether keeping a small runtime metadata cache is worth it for `statSync`-heavy tools (tsc/resolvers) in broker mode.

## Implementation status

Implemented behind `dataverseIde.nodeRuntime.fsMode = "auto" | "broker" | "hydrate"` (default `auto`):

- `fsBrokerProtocol.ts`: 64-byte atomic control block + 4 MiB shared data area, JSON header/raw payload framing, error serialization, 60 s request timeout.
- `fsBrokerCore.ts` / `fsBrokerWorker.ts`: one broker worker per run, owns all OPFS access for that run, uses `FileSystemSyncAccessHandle` chunk tokens when available and async file handles as fallback. File reads/writes are chunked at 1 MiB; large directory listings are paged. The broker tracks write/delete mutations and drains them at run end.
- `fsBrokerClient.ts`: synchronous `Atomics.wait` client plus a broker-backed `WorkspaceFs` for the async module loader. In broker mode both sync `fs` and `fs.promises` route through the broker so there is a single content-handle owner.
- `fsShim.ts`: broker branches for `readFileSync`, `writeFileSync`, `statSync`, `readdirSync`, `mkdirSync`, delete/rename/copy, streams, descriptors (runtime-buffered content flushed through the broker on close), and async `fs.promises`. Hydrate/retry remains the fallback path.
- `engine.ts`: probes `crossOriginIsolated` + `SharedArrayBuffer` + `Atomics.wait`, creates the SAB and broker worker, waits for ready, passes the SAB to the runtime worker, and terminates both workers together on finish/abort/error. Explicit `broker` mode logs and falls back to hydrate if the platform cannot start it.
- Host mutation reporting now carries `{ path, kind }` changes, so broker deletes reach `MirrorSyncEngine.notifyExternalMirrorChanges(paths, "delete")`.
- `public/sw.js` / `tools/serve-dataverse-like.mjs` also emit `Document-Isolation-Policy: isolate-and-credentialless` so embedded Chromium iframes can opt into cross-origin isolation. Browsers without support ignore it and stay on hydrate mode.
- `tests/fsBroker.sanity.mts` runs broker and client in separate Node worker threads against an in-memory handle fake, covering chunked files, descriptors, delete/rename/copy, async promises, error codes, and write/delete change kinds.

Implementation differences from the earlier sketch: descriptors remain runtime-buffered (not broker file-descriptor tokens), and directory paging uses a broker-side token. Auto mode requires cross-origin isolation + SAB + `Atomics.wait`; if `SyncAccessHandle` itself is unavailable the broker still works using the async file API fallback, which is slower but preserves synchronous fs semantics.

Still to verify in a real browser (no browser runtime in the implementation environment): standalone COI production build and the embedded Dataverse iframe with DIP, plus latency/throughput benchmarking of 1k small sync calls and 1–16 MiB transfers versus hydrate mode.
