/*
 * Classifies errors thrown by the browser Node runtime.
 *
 * The runtime intentionally supports a subset of Node. Raw errors such as
 * "fs.readFileSync is not a function" or "Cannot find module 'x'" are
 * accurate but not actionable, so the UI turns these categories into a short
 * explanation and (where possible) a one-click fix.
 */

export type RuntimeIssueKind =
  "missing-module" | "permission" | "network" | "native" | "unsupported" | "unknown";

export type RuntimeIssue = {
  kind: RuntimeIssueKind;
  /** The original error message, with traversal markers removed. */
  message: string;
  /** Package to install for a missing-module issue. */
  packageName?: string;
  /** Short human explanation. */
  summary: string;
};

const BUILTINS = new Set([
  "assert",
  "async_hooks",
  "buffer",
  "child_process",
  "cluster",
  "console",
  "constants",
  "crypto",
  "dgram",
  "diagnostics_channel",
  "dns",
  "domain",
  "events",
  "fs",
  "http",
  "http2",
  "https",
  "inspector",
  "module",
  "net",
  "os",
  "path",
  "perf_hooks",
  "process",
  "punycode",
  "querystring",
  "readline",
  "repl",
  "stream",
  "string_decoder",
  "timers",
  "tls",
  "trace_events",
  "tty",
  "url",
  "util",
  "v8",
  "vm",
  "wasi",
  "worker_threads",
  "zlib",
]);

function errorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }

  return String(error);
}

function packageNameFromSpecifier(specifier: string): string | undefined {
  if (
    specifier.length === 0 ||
    specifier.startsWith(".") ||
    specifier.startsWith("/") ||
    /^[a-zA-Z][a-zA-Z\d+.-]*:/.test(specifier)
  ) {
    return undefined;
  }

  if (specifier.startsWith("@")) {
    const slash = specifier.indexOf("/");

    if (slash < 0) {
      return undefined;
    }

    const secondSlash = specifier.indexOf("/", slash + 1);
    const name = secondSlash < 0 ? specifier : specifier.slice(0, secondSlash);
    const versionAt = name.indexOf("@", slash + 1);

    return versionAt > 0 ? name.slice(0, versionAt) : name;
  }

  const slash = specifier.indexOf("/");
  const name = slash < 0 ? specifier : specifier.slice(0, slash);
  const versionAt = name.indexOf("@");

  return versionAt <= 0 ? name : name.slice(0, versionAt);
}

export function classifyRuntimeError(error: unknown): RuntimeIssue {
  const message = errorMessage(error).replace(/\s+\(in [^)]+\)$/i, "");

  const missing =
    /Cannot find module ['"]([^'"]+)['"]/i.exec(message) ??
    /Cannot find package ['"]([^'"]+)['"]/i.exec(message) ??
    /Module ['"]([^'"]+)['"] from ['"][^'"]*['"] was not loaded yet/i.exec(message);

  if (missing != null) {
    const specifier = missing[1] ?? "";
    const bare = specifier.startsWith("node:") ? specifier.slice("node:".length) : specifier;
    const packageName = BUILTINS.has(bare) ? undefined : packageNameFromSpecifier(specifier);

    return {
      kind: "missing-module",
      message,
      packageName,
      summary:
        packageName != null
          ? `The package "${packageName}" is not installed in this workspace.`
          : `The module "${specifier}" could not be resolved from the workspace.`,
    };
  }

  if (
    /network access denied|fetch is not defined|blocked by the network|ECONNREFUSED/i.test(message)
  ) {
    return {
      kind: "network",
      message,
      summary:
        "This run blocks network access. Run it with the Trusted permission level to allow same-origin requests.",
    };
  }

  if (/workspace access denied|EACCES|EPERM|permission denied/i.test(message)) {
    return {
      kind: "permission",
      message,
      summary:
        "The current permission level forbids this write. Run with Workspace or Trusted permission to allow it.",
    };
  }

  if (
    /cannot be loaded in the browser|\.node\b|NODE_MODULE_VERSION|compiled against a different Node(?:\.js)? version/i.test(
      message,
    )
  ) {
    return {
      kind: "native",
      message,
      summary:
        "Native Node add-ons (.node files) cannot run in the browser runtime. Use a JavaScript or WebAssembly build of the package if one exists.",
    };
  }

  if (
    /child_process|spawnSync|execFileSync|worker_threads|SharedArrayBuffer|createHash|createHmac|createCipheriv|readline.*cursor/i.test(
      message,
    ) &&
    /is not a function|not implemented|not supported|is not defined|undefined/i.test(message)
  ) {
    return {
      kind: "unsupported",
      message,
      summary:
        "This Node API is a stub in the browser runtime. The feature may need a different implementation, or the script may need to run outside the browser.",
    };
  }

  return {
    kind: "unknown",
    message,
    summary: "The script failed. See the output channel for the full stack trace.",
  };
}
