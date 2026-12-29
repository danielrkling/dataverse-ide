/*
 * Resolve relative fetch URLs against the IDE document instead of the worker
 * script URL. Workers bootstrapped from a blob URL have a blob: location, so
 * relative requests such as fetch("/api/data/v9.2/WhoAmI") would otherwise
 * fail URL parsing even though they are same-origin requests that should carry
 * the user's cookies.
 */

type FetchGlobal = typeof globalThis & {
  fetch?: typeof fetch;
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

  return {
    restore() {
      if (target.fetch === wrapped) {
        target.fetch = originalFetch;
      }
    },
  };
}
