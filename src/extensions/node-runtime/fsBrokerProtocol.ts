/*
 * SharedArrayBuffer protocol shared by the Node runtime worker (client) and
 * the filesystem broker worker (server).
 *
 * Layout:
 *   - 16 Int32 control slots (64 bytes)
 *   - a fixed-size byte data area
 *
 * A frame is: [UTF-8 JSON header][optional raw payload]. Control slots carry
 * the frame lengths and the atomic status. The client writes a request and
 * blocks in Atomics.wait; the broker performs async OPFS work and signals the
 * response through the same control block.
 */

export const BROKER_STATUS_IDLE = 0;
export const BROKER_STATUS_REQUEST = 1;
export const BROKER_STATUS_RESPONSE = 2;
export const BROKER_STATUS_ERROR = 3;

export const BROKER_CONTROL_INTS = 16;
export const BROKER_CONTROL_BYTES = BROKER_CONTROL_INTS * 4;

export const BROKER_DATA_BYTES = 4 * 1024 * 1024;
export const BROKER_SAB_BYTES = BROKER_CONTROL_BYTES + BROKER_DATA_BYTES;

/* Raw payload chunks stay well below the shared data buffer size. */
export const BROKER_CHUNK_BYTES = 1024 * 1024;
export const BROKER_READDIR_PAGE = 512;

/* Control slot indices. */
export const BROKER_IDX_STATUS = 0;
export const BROKER_IDX_REQUEST_HEADER_LENGTH = 1;
export const BROKER_IDX_REQUEST_LENGTH = 2;
export const BROKER_IDX_RESPONSE_HEADER_LENGTH = 3;
export const BROKER_IDX_RESPONSE_LENGTH = 4;
/*
 * Cross-client mutex (0 = free, 1 = held). The broker worker only reads the
 * status slot, but nested wasm workers may share this SAB with the main
 * runtime worker, so clients serialize their frame exchanges here.
 */
export const BROKER_IDX_CLIENT_LOCK = 5;

/* A single synchronous OPFS operation should never take this long. */
export const BROKER_TIMEOUT_MS = 60_000;

export type FsBrokerErrorInfo = {
  name?: string;
  message: string;
  code?: string;
  errno?: number;
  syscall?: string;
  path?: string;
};

export type FsBrokerStat = {
  type: 1 | 2;
  ctime: number;
  mtime: number;
  size: number;
};

export type FsBrokerDirectoryEntry = [name: string, type: 1 | 2];

export type FsBrokerChange = {
  path: string;
  kind: "write" | "delete";
};

export type FsBrokerRequestHeader = {
  op: string;
  [key: string]: unknown;
};

export type FsBrokerResponseHeader =
  ({ ok: true } & Record<string, unknown>) | { ok: false; error: FsBrokerErrorInfo };

export type FsBrokerFrame = {
  header: Record<string, unknown>;
  payload: Uint8Array;
};

export type FsBrokerBrokerInitMessage = {
  type: "init";
  mirrorRoot: FileSystemDirectoryHandle;
  sab: SharedArrayBuffer;
  writable: boolean;
};

export type FsBrokerWorkerMessage =
  FsBrokerBrokerInitMessage | { type: "ready" } | { type: "ready-error"; error: FsBrokerErrorInfo };

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function createBrokerControl(sab: SharedArrayBuffer): Int32Array {
  return new Int32Array(sab, 0, BROKER_CONTROL_INTS);
}

export function createBrokerDataView(sab: SharedArrayBuffer): Uint8Array {
  return new Uint8Array(sab, BROKER_CONTROL_BYTES, BROKER_DATA_BYTES);
}

export function writeBrokerRequestFrame(
  control: Int32Array,
  data: Uint8Array,
  header: FsBrokerRequestHeader,
  payload: Uint8Array = new Uint8Array(0),
): void {
  const headerBytes = encoder.encode(JSON.stringify(header));
  const total = headerBytes.byteLength + payload.byteLength;

  if (total > data.byteLength) {
    throw new Error(
      `Filesystem broker request is too large (${total} bytes; buffer is ${data.byteLength}).`,
    );
  }

  data.set(headerBytes, 0);
  data.set(payload, headerBytes.byteLength);
  Atomics.store(control, BROKER_IDX_REQUEST_HEADER_LENGTH, headerBytes.byteLength);
  Atomics.store(control, BROKER_IDX_REQUEST_LENGTH, total);
}

export function readBrokerRequestFrame(control: Int32Array, data: Uint8Array): FsBrokerFrame {
  const headerLength = Atomics.load(control, BROKER_IDX_REQUEST_HEADER_LENGTH);
  const totalLength = Atomics.load(control, BROKER_IDX_REQUEST_LENGTH);

  if (headerLength < 0 || totalLength < headerLength || totalLength > data.byteLength) {
    throw new Error(
      `Invalid filesystem broker request frame (header ${headerLength}, total ${totalLength}, buffer ${data.byteLength}).`,
    );
  }

  const headerBytes = data.slice(0, headerLength);
  const header = JSON.parse(decoder.decode(headerBytes)) as Record<string, unknown>;

  return {
    header,
    payload: data.slice(headerLength, totalLength),
  };
}

export function writeBrokerResponseFrame(
  control: Int32Array,
  data: Uint8Array,
  header: FsBrokerResponseHeader,
  payload: Uint8Array = new Uint8Array(0),
): void {
  const headerBytes = encoder.encode(JSON.stringify(header));
  const total = headerBytes.byteLength + payload.byteLength;

  if (total > data.byteLength) {
    throw new Error(
      `Filesystem broker response is too large (${total} bytes; buffer is ${data.byteLength}).`,
    );
  }

  data.set(headerBytes, 0);
  data.set(payload, headerBytes.byteLength);
  Atomics.store(control, BROKER_IDX_RESPONSE_HEADER_LENGTH, headerBytes.byteLength);
  Atomics.store(control, BROKER_IDX_RESPONSE_LENGTH, total);
}

export function readBrokerResponseFrame(control: Int32Array, data: Uint8Array): FsBrokerFrame {
  const headerLength = Atomics.load(control, BROKER_IDX_RESPONSE_HEADER_LENGTH);
  const totalLength = Atomics.load(control, BROKER_IDX_RESPONSE_LENGTH);

  if (headerLength < 0 || totalLength < headerLength || totalLength > data.byteLength) {
    throw new Error(
      `Invalid filesystem broker response frame (header ${headerLength}, total ${totalLength}, buffer ${data.byteLength}).`,
    );
  }

  const headerBytes = data.slice(0, headerLength);
  const header = JSON.parse(decoder.decode(headerBytes)) as Record<string, unknown>;
  const payload = data.slice(headerLength, totalLength);

  return { header, payload };
}

export function serializeBrokerError(error: unknown): FsBrokerErrorInfo {
  if (error instanceof Error) {
    const details = error as Error & {
      code?: unknown;
      errno?: unknown;
      syscall?: unknown;
      path?: unknown;
    };

    return {
      name: error.name,
      message: error.message,
      code: typeof details.code === "string" ? details.code : undefined,
      errno: typeof details.errno === "number" ? details.errno : undefined,
      syscall: typeof details.syscall === "string" ? details.syscall : undefined,
      path: typeof details.path === "string" ? details.path : undefined,
    };
  }

  return { message: String(error) };
}

export function deserializeBrokerError(info: FsBrokerErrorInfo): Error {
  const error = new Error(info.message) as Error & {
    code?: string;
    errno?: number;
    syscall?: string;
    path?: string;
  };

  error.name = info.name ?? "Error";

  if (info.code != null) {
    error.code = info.code;
  }

  if (info.errno != null) {
    error.errno = info.errno;
  }

  if (info.syscall != null) {
    error.syscall = info.syscall;
  }

  if (info.path != null) {
    error.path = info.path;
  }

  return error;
}
