/*
 * Expose the runtime's Node-like process/Buffer/global on the worker global
 * object. Many npm toolchains (Emscripten, NAPI-RS, esbuild-adjacent loads)
 * branch on `globalThis.process?.versions?.node` rather than using a required
 * `process` module.
 *
 * In a real Node test host a real process already exists; only replace a
 * missing/previous runtime-owned process so tests and the host are untouched.
 */

import { Buffer } from "buffer";
import type { Process } from "almostnode";

type RestorableProperty = {
  key: string;
  hadOwn: boolean;
  descriptor: PropertyDescriptor | undefined;
};

export type RestorableWorkspaceGlobals = {
  restore: () => void;
};

const PROCESS_MARK = "__dataverseRuntimeProcess";

export function decorateRuntimeProcess(process: Process): Process {
  const target = process as Process & Record<string, unknown>;

  if (typeof target.arch !== "string") {
    target.arch = "x64";
  }

  if (target.release == null || typeof target.release !== "object") {
    target.release = { name: "node", sourceUrl: "", headersUrl: "" };
  }

  if (target.config == null || typeof target.config !== "object") {
    target.config = { variables: {} };
  }

  if (typeof target.umask !== "function") {
    target.umask = () => 0;
  }

  if (typeof target.kill !== "function") {
    target.kill = () => {
      throw new Error("process.kill is not available in the browser runtime.");
    };
  }

  if (target.exitCode === undefined) {
    target.exitCode = 0;
  }

  return process;
}

function restoreProperty(target: Record<string, unknown>, saved: RestorableProperty): void {
  if (saved.hadOwn) {
    if (saved.descriptor != null) {
      Object.defineProperty(target, saved.key, saved.descriptor);
    }
  } else {
    delete target[saved.key];
  }
}

export function installWorkspaceGlobals(process: Process): RestorableWorkspaceGlobals {
  const target = globalThis as unknown as Record<string, unknown>;
  const saved: RestorableProperty[] = [];

  const setProperty = (key: string, value: unknown, force = true): void => {
    const descriptor = Object.getOwnPropertyDescriptor(target, key);
    const hadOwn = Object.prototype.hasOwnProperty.call(target, key);

    if (!force) {
      return;
    }

    saved.push({ key, hadOwn, descriptor });

    try {
      Object.defineProperty(target, key, {
        configurable: true,
        writable: true,
        value,
      });
    } catch {
      try {
        target[key] = value;
      } catch {
        /* Some hosts freeze globals; ignore. */
      }
    }
  };

  const currentProcess = target.process as (Record<string, unknown> | undefined) | undefined;
  /*
   * Some bundlers install a tiny browser `process` polyfill with versions.node
   * but none of Node's EventEmitter/Lifecycle methods. Treat that as not a
   * real process; Emscripten/emnapi need the runtime process's once/on/exit.
   */
  const hasNodeProcessShape =
    currentProcess != null &&
    typeof currentProcess.once === "function" &&
    typeof currentProcess.on === "function" &&
    typeof currentProcess.cwd === "function" &&
    typeof currentProcess.exit === "function" &&
    typeof currentProcess.nextTick === "function";
  const ownsProcess =
    currentProcess == null || currentProcess[PROCESS_MARK] === true || !hasNodeProcessShape;

  if (ownsProcess) {
    const marked = process as unknown as Record<string, unknown>;

    try {
      Object.defineProperty(marked, PROCESS_MARK, {
        configurable: true,
        enumerable: false,
        value: true,
      });
    } catch {
      /* ignore */
    }

    setProperty("process", process);
  }

  const currentBuffer = target.Buffer;

  if (currentBuffer == null) {
    setProperty("Buffer", Buffer);
  }

  if (target.global == null) {
    setProperty("global", globalThis);
  }

  /*
   * Node globals used by NAPI-RS/emnapi async runtime callbacks. Browser
   * workers have setTimeout but not setImmediate; without this, async-send
   * callbacks scheduled by a wasm worker never run.
   */
  if (typeof target.setImmediate !== "function") {
    setProperty("setImmediate", (callback: (...args: unknown[]) => void, ...args: unknown[]) =>
      globalThis.setTimeout(() => callback(...args), 0),
    );
  }

  if (typeof target.clearImmediate !== "function") {
    setProperty("clearImmediate", (handle: ReturnType<typeof setTimeout>) =>
      globalThis.clearTimeout(handle),
    );
  }

  return {
    restore(): void {
      for (let index = saved.length - 1; index >= 0; index -= 1) {
        const entry = saved[index];

        if (entry != null) {
          restoreProperty(target, entry);
        }
      }
    },
  };
}
