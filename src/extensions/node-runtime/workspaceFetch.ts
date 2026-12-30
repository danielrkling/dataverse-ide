/*
 * Serve workspace files to runtime code through fetch().
 *
 * wasm toolchains commonly do one of:
 *
 *   fetch(new URL("./module.wasm", import.meta.url))
 *   fetch("/node_modules/pkg/module.wasm")
 *
 * import.meta.url is a file:///workspace-relative URL in the runtime, and
 * paths inside /node_modules are workspace files - not files served by the
 * IDE's origin. Intercept those requests before the browser/network fetch and
 * return a real Response with the right MIME type so
 * WebAssembly.instantiateStreaming() works.
 *
 * Non-workspace URLs fall through to the existing fetch (including the proxy
 * and network-permission guards).
 */

export type WorkspaceFetchReader = {
  readBytes: (path: string) => Promise<Uint8Array | undefined>;
};

export type RestorableWorkspaceFetch = {
  restore: () => void;
};

type FetchGlobal = typeof globalThis & {
  fetch?: typeof fetch;
  location?: { origin?: string; href?: string };
};

function normalizePath(value: string): string {
  const segments: string[] = [];

  for (const segment of value.replaceAll("\\", "/").split("/")) {
    if (segment.length === 0 || segment === ".") {
      continue;
    }

    if (segment === "..") {
      segments.pop();
      continue;
    }

    segments.push(segment);
  }

  return segments.join("/");
}

function mimeTypeForPath(path: string): string {
  const lower = path.toLowerCase();

  if (lower.endsWith(".wasm")) {
    return "application/wasm";
  }

  if (lower.endsWith(".mjs") || lower.endsWith(".js")) {
    return "text/javascript; charset=utf-8";
  }

  if (lower.endsWith(".json")) {
    return "application/json; charset=utf-8";
  }

  if (lower.endsWith(".css")) {
    return "text/css; charset=utf-8";
  }

  if (lower.endsWith(".html") || lower.endsWith(".htm")) {
    return "text/html; charset=utf-8";
  }

  if (lower.endsWith(".txt") || lower.endsWith(".md")) {
    return "text/plain; charset=utf-8";
  }

  return "application/octet-stream";
}

function requestUrlOf(input: RequestInfo | URL): string | undefined {
  if (typeof input === "string") {
    return input;
  }

  if (typeof URL !== "undefined" && input instanceof URL) {
    return input.href;
  }

  if (typeof Request !== "undefined" && input instanceof Request) {
    return input.url;
  }

  return undefined;
}

function requestMethodOf(input: RequestInfo | URL, init?: RequestInit): string {
  if (init?.method != null) {
    return init.method.toUpperCase();
  }

  if (typeof Request !== "undefined" && input instanceof Request) {
    return input.method.toUpperCase();
  }

  return "GET";
}

function workspacePathForUrl(rawUrl: string): string | undefined {
  const target = globalThis as unknown as FetchGlobal;
  const trimmed = rawUrl.trim();

  if (trimmed.length === 0) {
    return undefined;
  }

  try {
    const parsed = new URL(trimmed, target.location?.href ?? "http://workspace.invalid/");

    if (parsed.protocol === "file:") {
      return normalizePath(decodeURIComponent(parsed.pathname));
    }

    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      /*
       * Same-origin paths are tried against the workspace first by the caller;
       * external URLs never resolve to workspace files.
       */
      const origin = target.location?.origin;

      if (origin != null && parsed.origin === origin) {
        return normalizePath(decodeURIComponent(parsed.pathname));
      }

      return undefined;
    }

    return undefined;
  } catch {
    /*
     * Relative strings that are not URL-parseable against location still may
     * be workspace-relative paths (for example "sql-wasm.wasm").
     */
    const withoutQuery = trimmed.split(/[?#]/, 1)[0] ?? "";

    if (/^[a-zA-Z][a-zA-Z\d+.-]*:/.test(withoutQuery)) {
      return undefined;
    }

    return normalizePath(withoutQuery);
  }
}

export function installWorkspaceFetch(reader: WorkspaceFetchReader): RestorableWorkspaceFetch {
  const target = globalThis as unknown as FetchGlobal;
  const originalFetch = target.fetch;

  if (originalFetch == null) {
    return { restore: () => undefined };
  }

  const wrapped: typeof fetch = async (input, init) => {
    const method = requestMethodOf(input, init);

    if (method !== "GET" && method !== "HEAD") {
      return originalFetch.call(target, input, init);
    }

    const rawUrl = requestUrlOf(input);
    const workspacePath = rawUrl != null ? workspacePathForUrl(rawUrl) : undefined;

    if (workspacePath != null && workspacePath.length > 0) {
      try {
        const bytes = await reader.readBytes(workspacePath);

        if (bytes != null) {
          const headers: Record<string, string> = {
            "Content-Type": mimeTypeForPath(workspacePath),
            "Content-Length": String(bytes.byteLength),
          };

          return new Response(method === "HEAD" ? null : (bytes as unknown as BodyInit), {
            status: 200,
            statusText: "OK",
            headers,
          });
        }
      } catch {
        /* Fall through to the real fetch when the workspace lookup fails. */
      }
    }

    return originalFetch.call(target, input, init);
  };

  target.fetch = wrapped;

  return {
    restore(): void {
      if (target.fetch === wrapped) {
        target.fetch = originalFetch;
      }
    },
  };
}
