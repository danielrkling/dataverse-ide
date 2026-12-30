/*
 * Client side of the SharedArrayBuffer filesystem broker.
 *
 * Methods are synchronous: each call writes a framed request into shared
 * memory, blocks the runtime worker in Atomics.wait, and copies the response
 * out before releasing the buffer back to the broker.
 */

import {
  BROKER_CHUNK_BYTES,
  BROKER_IDX_CLIENT_LOCK,
  BROKER_IDX_STATUS,
  BROKER_READDIR_PAGE,
  BROKER_STATUS_ERROR,
  BROKER_STATUS_IDLE,
  BROKER_STATUS_REQUEST,
  BROKER_STATUS_RESPONSE,
  BROKER_TIMEOUT_MS,
  createBrokerControl,
  createBrokerDataView,
  deserializeBrokerError,
  readBrokerResponseFrame,
  writeBrokerRequestFrame,
  type FsBrokerChange,
  type FsBrokerDirectoryEntry,
  type FsBrokerErrorInfo,
  type FsBrokerRequestHeader,
  type FsBrokerResponseHeader,
  type FsBrokerStat,
} from "./fsBrokerProtocol.js";
import type { WorkspaceFs } from "./workspace.js";

type CallResult = {
  header: Record<string, unknown>;
  payload: Uint8Array;
};

export class FsBrokerClient {
  private readonly control: Int32Array;
  private readonly data: Uint8Array;
  private broken: Error | undefined;

  constructor(sab: SharedArrayBuffer) {
    this.control = createBrokerControl(sab);
    this.data = createBrokerDataView(sab);
  }

  private call(header: FsBrokerRequestHeader, payload?: Uint8Array): CallResult {
    if (this.broken != null) {
      throw this.broken;
    }

    const deadline = Date.now() + BROKER_TIMEOUT_MS;

    /* Wait for exclusive ownership of the shared frame buffer. */
    while (Atomics.compareExchange(this.control, BROKER_IDX_CLIENT_LOCK, 0, 1) !== 0) {
      const remaining = deadline - Date.now();

      if (remaining <= 0) {
        throw new Error(`Filesystem broker lock timed out during "${header.op}".`);
      }

      Atomics.wait(this.control, BROKER_IDX_CLIENT_LOCK, 1, remaining);
    }

    try {
      let status = Atomics.load(this.control, BROKER_IDX_STATUS);

      /* The previous owner releases the lock after resetting status to idle. */
      if (status !== BROKER_STATUS_IDLE) {
        const error = new Error("Filesystem broker is not idle; the previous call did not finish.");
        this.broken = error;
        throw error;
      }

      writeBrokerRequestFrame(this.control, this.data, header, payload);
      Atomics.store(this.control, BROKER_IDX_STATUS, BROKER_STATUS_REQUEST);
      Atomics.notify(this.control, BROKER_IDX_STATUS);

      status = Atomics.load(this.control, BROKER_IDX_STATUS);

      while (status === BROKER_STATUS_REQUEST) {
        const remaining = deadline - Date.now();

        if (remaining <= 0) {
          const error = new Error(
            `Filesystem broker timed out after ${BROKER_TIMEOUT_MS}ms during "${header.op}".`,
          );
          this.broken = error;
          throw error;
        }

        const result = Atomics.wait(
          this.control,
          BROKER_IDX_STATUS,
          BROKER_STATUS_REQUEST,
          remaining,
        );

        if (result === "timed-out") {
          status = Atomics.load(this.control, BROKER_IDX_STATUS);

          if (status === BROKER_STATUS_REQUEST) {
            const error = new Error(
              `Filesystem broker timed out after ${BROKER_TIMEOUT_MS}ms during "${header.op}".`,
            );
            this.broken = error;
            throw error;
          }

          break;
        }

        status = Atomics.load(this.control, BROKER_IDX_STATUS);
      }

      let response: CallResult | undefined;
      let failure: unknown;
      let errorInfo: FsBrokerErrorInfo | undefined;

      try {
        response = readBrokerResponseFrame(this.control, this.data);
      } catch (error) {
        failure = error;
      } finally {
        /* Release the buffer only after the response has been copied out. */
        Atomics.store(this.control, BROKER_IDX_STATUS, BROKER_STATUS_IDLE);
        Atomics.notify(this.control, BROKER_IDX_STATUS);
      }

      if (failure != null) {
        throw failure;
      }

      if (status !== BROKER_STATUS_RESPONSE && status !== BROKER_STATUS_ERROR) {
        const error = new Error(`Filesystem broker returned unexpected status ${status}.`);
        this.broken = error;
        throw error;
      }

      const frame = response as CallResult;

      if (frame.header.ok !== true) {
        errorInfo = frame.header.error as FsBrokerErrorInfo | undefined;
        throw deserializeBrokerError(errorInfo ?? { message: "Filesystem broker failed." });
      }

      if (status === BROKER_STATUS_ERROR) {
        throw deserializeBrokerError({ message: "Filesystem broker reported an error." });
      }

      return frame;
    } finally {
      Atomics.store(this.control, BROKER_IDX_CLIENT_LOCK, 0);
      Atomics.notify(this.control, BROKER_IDX_CLIENT_LOCK);
    }
  }

  stat(path: string): FsBrokerStat | undefined {
    const response = this.call({ op: "stat", path });
    const value = response.header.stat;

    return value == null ? undefined : (value as FsBrokerStat);
  }

  readFile(path: string): Uint8Array {
    const opened = this.call({ op: "readOpen", path });
    const token = Number(opened.header.token);
    const size = Number(opened.header.size);

    if (!Number.isSafeInteger(token) || !Number.isFinite(size) || size < 0) {
      throw new Error("Filesystem broker returned an invalid read handle.");
    }

    const bytes = new Uint8Array(size);
    let error: unknown;

    try {
      let offset = 0;

      while (offset < size) {
        const length = Math.min(BROKER_CHUNK_BYTES, size - offset);
        const response = this.call({ op: "readChunk", token, offset, length });
        const chunk = response.payload;

        if (chunk.byteLength === 0) {
          break;
        }

        const count = Math.min(chunk.byteLength, size - offset);

        bytes.set(chunk.subarray(0, count), offset);
        offset += count;
      }

      if (offset < size) {
        return bytes.slice(0, offset);
      }

      return bytes;
    } catch (caught) {
      error = caught;
      throw caught;
    } finally {
      try {
        this.call({ op: "closeToken", token, flush: false });
      } catch {
        /* Preserve the read error if one occurred. */
        if (error == null) {
          /* The close failure is non-fatal for a read handle. */
        }
      }
    }
  }

  writeFile(path: string, content: Uint8Array): void {
    const opened = this.call({ op: "writeOpen", path });
    const token = Number(opened.header.token);

    if (!Number.isSafeInteger(token)) {
      throw new Error("Filesystem broker returned an invalid write handle.");
    }

    let primaryError: unknown;

    try {
      for (let offset = 0; offset < content.byteLength; offset += BROKER_CHUNK_BYTES) {
        const chunk = content.subarray(
          offset,
          Math.min(offset + BROKER_CHUNK_BYTES, content.byteLength),
        );

        this.call({ op: "writeChunk", token, offset }, chunk);
      }
    } catch (error) {
      primaryError = error;
    }

    try {
      this.call({ op: "closeToken", token, flush: primaryError == null });
    } catch (error) {
      if (primaryError == null) {
        primaryError = error;
      }
    }

    if (primaryError != null) {
      throw primaryError;
    }
  }

  createDirectory(path: string, recursive: boolean): void {
    this.call({ op: "mkdir", path, recursive });
  }

  readDirectory(path: string): FsBrokerDirectoryEntry[] {
    const opened = this.call({ op: "readdirOpen", path });
    const token = Number(opened.header.token);
    const count = Number(opened.header.count);

    if (!Number.isSafeInteger(token) || !Number.isFinite(count) || count < 0) {
      throw new Error("Filesystem broker returned an invalid directory handle.");
    }

    const entries: FsBrokerDirectoryEntry[] = [];
    let error: unknown;

    try {
      let offset = 0;

      while (offset < count) {
        const response = this.call({
          op: "readdirChunk",
          token,
          offset,
          limit: BROKER_READDIR_PAGE,
        });
        const page = (response.header.entries ?? []) as FsBrokerDirectoryEntry[];

        if (page.length === 0) {
          break;
        }

        entries.push(...page);
        offset += page.length;
      }

      return entries;
    } catch (caught) {
      error = caught;
      throw caught;
    } finally {
      try {
        this.call({ op: "closeToken", token, flush: false });
      } catch {
        if (error == null) {
          /* Directory token close failures are non-fatal. */
        }
      }
    }
  }

  deletePath(
    path: string,
    recursive: boolean,
    mode: "unlink" | "rmdir" | "rm" = "rm",
    force = false,
  ): void {
    this.call({ op: "delete", path, recursive, mode, force });
  }

  rename(from: string, to: string): void {
    this.call({ op: "rename", from, to });
  }

  copy(from: string, to: string): void {
    this.call({ op: "copy", from, to });
  }

  drainChanges(): FsBrokerChange[] {
    const response = this.call({ op: "drainChanges" });
    const changes = response.header.changes;

    return Array.isArray(changes) ? (changes as FsBrokerChange[]) : [];
  }
}

export function createBrokerWorkspaceFs(broker: FsBrokerClient): WorkspaceFs {
  const decoder = new TextDecoder();

  return {
    async readText(path) {
      try {
        return decoder.decode(broker.readFile(path));
      } catch {
        return undefined;
      }
    },

    async readBytes(path) {
      try {
        return broker.readFile(path);
      } catch {
        return undefined;
      }
    },

    async stat(path) {
      try {
        return broker.stat(path);
      } catch {
        return undefined;
      }
    },

    async readDirectory(path) {
      try {
        return broker.readDirectory(path);
      } catch {
        return undefined;
      }
    },

    async writeFile(path, content) {
      broker.writeFile(path, content);
    },

    async createDirectory(path) {
      broker.createDirectory(path, true);
    },

    async deletePath(path, recursive) {
      broker.deletePath(path, recursive, "rm", true);
    },

    async rename(from, to) {
      broker.rename(from, to);
    },

    async copy(from, to) {
      broker.copy(from, to);
    },
  };
}
