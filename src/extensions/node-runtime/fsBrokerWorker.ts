/// <reference lib="webworker" />

import { serveFsBroker } from "./fsBrokerCore.js";
import {
  serializeBrokerError,
  type FsBrokerWorkerMessage,
  type FsBrokerBrokerInitMessage,
} from "./fsBrokerProtocol.js";

const scope = self as unknown as DedicatedWorkerGlobalScope;

scope.addEventListener("message", (event: MessageEvent<FsBrokerWorkerMessage>) => {
  const message = event.data;

  if (message.type !== "init") {
    return;
  }

  const init = message as FsBrokerBrokerInitMessage;

  void serveFsBroker({
    root: init.mirrorRoot,
    sab: init.sab,
    writable: init.writable,
    onReady: () => {
      scope.postMessage({ type: "ready" } satisfies FsBrokerWorkerMessage);
    },
  }).catch((error: unknown) => {
    scope.postMessage({
      type: "ready-error",
      error: serializeBrokerError(error),
    } satisfies FsBrokerWorkerMessage);
  });
});
