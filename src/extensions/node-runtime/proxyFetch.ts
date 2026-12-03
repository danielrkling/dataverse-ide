import { createProxiedFetch } from "../proxy/service.js";

/*
 * Temporarily install a proxy-backed global fetch for a Node runtime run.
 *
 * The runtime executes user modules and the almostnode http/https shims in
 * the extension-host worker, and both ultimately call global fetch. Replacing
 * it here covers `fetch` and `http`/`https` without threading a client through
 * every shim. Same-origin and non-HTTP URLs stay direct, and the proxy's own
 * outbound request uses the original fetch to avoid recursing.
 */

type FetchGlobal = typeof globalThis & {
  fetch?: typeof fetch;
};

export type RestorableProxyFetch = {
  restore: () => void;
};

export function installProxyFetch(proxyUrl: string): RestorableProxyFetch {
  const target = globalThis as FetchGlobal;
  const originalFetch = target.fetch;

  if (originalFetch == null) {
    return { restore: () => undefined };
  }

  const proxied = createProxiedFetch(proxyUrl, {
    fetchImpl: originalFetch.bind(target),
    skipSameOrigin: true,
  });

  target.fetch = proxied;

  return {
    restore() {
      if (target.fetch === proxied) {
        target.fetch = originalFetch;
      }
    },
  };
}
