import { createModuleWorker } from "../../util/moduleWorker.js";
import fsBrokerWorkerUrl from "./fsBrokerWorker.ts?worker&url";

import {
  BROKER_SAB_BYTES,
  type FsBrokerBrokerInitMessage,
  type FsBrokerWorkerMessage,
} from "./fsBrokerProtocol.js";

export type FsBrokerHandle = {
  sab: SharedArrayBuffer;
  worker: Worker;
};

export function canUseFsBroker(): boolean {
  try {
    return (
      typeof SharedArrayBuffer === "function" &&
      typeof Atomics === "object" &&
      typeof Atomics.wait === "function" &&
      typeof Worker === "function" &&
      (globalThis as unknown as { crossOriginIsolated?: boolean }).crossOriginIsolated === true
    );
  } catch {
    return false;
  }
}

function abortError(): Error {
  const error = new Error("Filesystem broker startup cancelled.");
  error.name = "AbortError";
  return error;
}

export async function startFsBroker(
  mirrorRoot: FileSystemDirectoryHandle,
  writable: boolean,
  signal?: AbortSignal,
): Promise<FsBrokerHandle | undefined> {
  if (!canUseFsBroker()) {
    return undefined;
  }

  if (signal?.aborted === true) {
    throw abortError();
  }

  const sab = new SharedArrayBuffer(BROKER_SAB_BYTES);
  const worker = createModuleWorker(fsBrokerWorkerUrl, {
    name: "dataverse-node-fs-broker",
  });

  return new Promise<FsBrokerHandle>((resolve, reject) => {
    let settled = false;

    const cleanup = (): void => {
      worker.removeEventListener("message", onMessage);
      worker.removeEventListener("error", onError);
      worker.removeEventListener("messageerror", onMessageError);
      signal?.removeEventListener("abort", onAbort);
    };

    const fail = (error: Error): void => {
      if (settled) {
        return;
      }

      settled = true;
      cleanup();
      worker.terminate();
      reject(error);
    };

    const onMessage = (event: MessageEvent<FsBrokerWorkerMessage>): void => {
      const message = event.data;

      if (message?.type === "ready") {
        if (settled) {
          return;
        }

        settled = true;
        cleanup();
        resolve({ sab, worker });
        return;
      }

      if (message?.type === "ready-error") {
        fail(new Error(message.error.message));
      }
    };

    const onError = (event: ErrorEvent): void => {
      fail(new Error(event.message || "Filesystem broker worker failed."));
    };

    const onMessageError = (): void => {
      fail(new Error("Filesystem broker worker message could not be deserialized."));
    };

    const onAbort = (): void => {
      fail(abortError());
    };

    worker.addEventListener("message", onMessage);
    worker.addEventListener("error", onError);
    worker.addEventListener("messageerror", onMessageError);
    signal?.addEventListener("abort", onAbort, { once: true });

    try {
      worker.postMessage({
        type: "init",
        mirrorRoot,
        sab,
        writable,
      } satisfies FsBrokerBrokerInitMessage);
    } catch (error) {
      fail(error instanceof Error ? error : new Error(String(error)));
    }
  });
}
