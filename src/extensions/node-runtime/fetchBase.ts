/*
 * Resolve relative fetch URLs against the IDE document instead of the worker
 * script URL. Workers bootstrapped from a blob URL have a blob: location, so
 * relative requests such as fetch("/api/data/v9.2/WhoAmI") would otherwise
 * fail URL parsing even though they are same-origin requests that should carry
 * the user's cookies.
 */

type FetchGlobal = typeof globalThis & {
  fetch?: typeof fetch;
  XMLHttpRequest?: typeof XMLHttpRequest;
};

export type RestorableFetchBase = {
  restore: () => void;
};

export function installFetchBase(baseUrl: string): RestorableFetchBase {
  const target = globalThis as FetchGlobal;
  const originalFetch = target.fetch;

  if (originalFetch == null || baseUrl.trim().length === 0) {
    return { restore: () => undefined };
  }

  const wrapped: typeof fetch = (input, init) => {
    if (typeof input === "string") {
      try {
        return originalFetch.call(target, new URL(input, baseUrl).href, init);
      } catch {
        /* Keep the original input so fetch reports the real error. */
      }
    }

    return originalFetch.call(target, input, init);
  };

  target.fetch = wrapped;

  const originalXhr = target.XMLHttpRequest;
  let wrappedXhr: typeof XMLHttpRequest | undefined;

  if (typeof originalXhr === "function") {
    /*
     * Classic Dataverse web-resource code commonly uses XMLHttpRequest with a
     * workspace-relative URL such as "/api/data/v9.2/WhoAmI". In a blob-URL
     * worker that relative URL cannot be parsed, so resolve it against the
     * IDE document base just like fetch().
     */
    class BaseResolvedXmlHttpRequest extends originalXhr {
      open(
        method: string,
        url: string | URL,
        async = true,
        username?: string | null,
        password?: string | null,
      ): void {
        let resolved = url;

        if (typeof url === "string") {
          try {
            resolved = new URL(url, baseUrl).href;
          } catch {
            /* Keep the original input so XHR reports the real error. */
          }
        }

        if (arguments.length <= 2) {
          super.open(method, resolved);
        } else {
          super.open(method, resolved, async, username ?? undefined, password ?? undefined);
        }
      }
    }

    wrappedXhr = BaseResolvedXmlHttpRequest as unknown as typeof XMLHttpRequest;
    target.XMLHttpRequest = wrappedXhr;
  }

  return {
    restore() {
      if (target.fetch === wrapped) {
        target.fetch = originalFetch;
      }

      if (wrappedXhr != null && target.XMLHttpRequest === wrappedXhr) {
        target.XMLHttpRequest = originalXhr;
      }
    },
  };
}
