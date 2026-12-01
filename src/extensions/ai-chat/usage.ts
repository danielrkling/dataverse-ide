import type { ChatMiddleware, ChatMiddlewareConfig, UsageInfo } from "@tanstack/ai";
import { estimateTokenCount } from "tokenx";

/*
 * Client-side token/request accounting.
 *
 * This is deliberately a guardrail, not a billing ledger. It records what the
 * provider reports per model call, keeps a rolling one-minute window, and
 * refuses a run before it can exceed the configured daily/run budgets. The
 * dashboard usage remains the source of truth.
 */

const STORAGE_KEY = "dataverse-ai-usage-v1";
const WINDOW_MS = 60_000;
const MAX_WAIT_MS = 20_000;

export type UsageLimits = {
  dailyTokens: number;
  tokensPerMinute: number;
  requestsPerMinute: number;
  maxRunTokens: number;
};

export type UsageSnapshot = {
  day: string;
  dayTokens: number;
  minuteTokens: number;
  minuteRequests: number;
  dailyRemaining: number;
};

type UsageEvent = {
  at: number;
  tokens: number;
};

type StoredUsage = {
  day: string;
  dayTokens: number;
  events: UsageEvent[];
  requests: number[];
};

export class UsageLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UsageLimitError";
  }
}

let memoryState: StoredUsage = createEmptyState();

function pad(value: number): string {
  return value < 10 ? `0${value}` : String(value);
}

function todayKey(now = new Date()): string {
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

function createEmptyState(): StoredUsage {
  return { day: todayKey(), dayTokens: 0, events: [], requests: [] };
}

function storage(): Storage | undefined {
  try {
    return globalThis.localStorage;
  } catch {
    return undefined;
  }
}

function loadState(now = Date.now()): StoredUsage {
  const store = storage();
  let state: StoredUsage | undefined;

  if (store != null) {
    try {
      const raw = store.getItem(STORAGE_KEY);

      if (raw != null) {
        state = JSON.parse(raw) as StoredUsage;
      }
    } catch {
      state = undefined;
    }
  }

  if (
    state == null ||
    typeof state.day !== "string" ||
    !Array.isArray(state.events) ||
    !Array.isArray(state.requests)
  ) {
    state = memoryState;
  }

  if (state.day !== todayKey(new Date(now))) {
    state = createEmptyState();
  }

  state.dayTokens = typeof state.dayTokens === "number" ? state.dayTokens : 0;
  memoryState = state;

  return state;
}

function saveState(state: StoredUsage): void {
  memoryState = state;

  const store = storage();

  if (store == null) {
    return;
  }

  try {
    store.setItem(STORAGE_KEY, JSON.stringify(state));
  } catch {
    // Storage can be unavailable (private mode/quota); memory state still works.
  }
}

function prune(state: StoredUsage, now = Date.now()): StoredUsage {
  const cutoff = now - WINDOW_MS;

  state.events = state.events.filter((event) => event.at > cutoff);
  state.requests = state.requests.filter((at) => at > cutoff);

  return state;
}

function sumTokens(events: readonly UsageEvent[]): number {
  return events.reduce((total, event) => total + event.tokens, 0);
}

export function getUsageSnapshot(limits: UsageLimits): UsageSnapshot {
  const now = Date.now();
  const state = prune(loadState(now), now);

  return {
    day: state.day,
    dayTokens: state.dayTokens,
    minuteTokens: sumTokens(state.events),
    minuteRequests: state.requests.length,
    dailyRemaining: Math.max(0, limits.dailyTokens - state.dayTokens),
  };
}

type LimitCheck =
  | { ok: true }
  | {
      ok: false;
      kind: "daily" | "minute-tokens" | "minute-requests";
      reason: string;
      retryAfterMs: number;
    };

export function checkUsageLimits(
  limits: UsageLimits,
  estimatedTokens: number,
  now = Date.now(),
): LimitCheck {
  const state = prune(loadState(now), now);
  const minuteTokens = sumTokens(state.events);

  if (state.dayTokens >= limits.dailyTokens) {
    const end = new Date(now);
    end.setHours(24, 0, 0, 0);

    return {
      ok: false,
      kind: "daily",
      reason:
        `Daily token budget reached (${state.dayTokens.toLocaleString()} / ` +
        `${limits.dailyTokens.toLocaleString()}). It resets at local midnight.`,
      retryAfterMs: Math.max(1_000, end.getTime() - now),
    };
  }

  if (minuteTokens + estimatedTokens > limits.tokensPerMinute) {
    const oldest = state.events[0];
    const retryAfterMs = oldest == null ? WINDOW_MS : oldest.at + WINDOW_MS - now;

    return {
      ok: false,
      kind: "minute-tokens",
      reason:
        `Token rate limit reached (${minuteTokens.toLocaleString()} / ` +
        `${limits.tokensPerMinute.toLocaleString()} per minute).`,
      retryAfterMs: Math.max(500, retryAfterMs),
    };
  }

  if (state.requests.length >= limits.requestsPerMinute) {
    const oldest = state.requests[0];
    const retryAfterMs = oldest == null ? WINDOW_MS : oldest + WINDOW_MS - now;

    return {
      ok: false,
      kind: "minute-requests",
      reason:
        `Request rate limit reached (${state.requests.length} / ` +
        `${limits.requestsPerMinute} per minute).`,
      retryAfterMs: Math.max(500, retryAfterMs),
    };
  }

  return { ok: true };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/**
 * Wait for a request slot, or fail with a clear message when the wait would be
 * too long. A successful call records one request in the rolling window.
 */
export async function acquireRequestSlot(
  limits: UsageLimits,
  estimatedTokens: number,
  options: {
    signal?: AbortSignal;
    onWait?: (retryAfterMs: number) => void;
  } = {},
): Promise<void> {
  const started = Date.now();

  for (;;) {
    if (options.signal?.aborted) {
      throw new DOMException("The chat was stopped.", "AbortError");
    }

    const check = checkUsageLimits(limits, estimatedTokens);

    if (check.ok) {
      const state = prune(loadState(), Date.now());
      state.requests.push(Date.now());
      saveState(state);
      return;
    }

    if (check.kind === "daily") {
      throw new UsageLimitError(check.reason);
    }

    if (
      check.retryAfterMs > MAX_WAIT_MS ||
      Date.now() + check.retryAfterMs - started > MAX_WAIT_MS
    ) {
      throw new UsageLimitError(
        `${check.reason} Try again in ${Math.ceil(check.retryAfterMs / 1000)}s.`,
      );
    }

    options.onWait?.(check.retryAfterMs);
    await delay(Math.min(2_000, check.retryAfterMs + 100));
  }
}

export function recordUsage(usage: UsageInfo): void {
  const now = Date.now();
  const state = prune(loadState(now), now);
  const tokens =
    usage.totalTokens ??
    (typeof usage.promptTokens === "number" && typeof usage.completionTokens === "number"
      ? usage.promptTokens + usage.completionTokens
      : 0);

  if (tokens > 0) {
    state.dayTokens += tokens;
    state.events.push({ at: now, tokens });
  }

  saveState(state);
}

function estimateConfigTokens(config: ChatMiddlewareConfig): number {
  const messages = config.providerMessages ?? config.messages;

  try {
    const text = JSON.stringify({
      messages,
      systemPrompts: config.systemPrompts,
      tools: config.tools,
    });

    return Math.max(1, Math.ceil(estimateTokenCount(text) * 1.1));
  } catch {
    return 1;
  }
}

export type UsageGuardHooks = {
  onLog?: (line: string) => void;
  onStatus?: (text: string) => void;
};

/**
 * TanStack AI middleware that checks the budget before every model call and
 * records the provider-reported usage after it.
 */
export function createUsageGuard(limits: UsageLimits, hooks: UsageGuardHooks = {}): ChatMiddleware {
  let runTokens = 0;

  return {
    name: "dataverse-usage-guard",

    onStart() {
      runTokens = 0;
    },

    async onConfig(ctx, config) {
      if (ctx.phase !== "beforeModel") {
        return;
      }

      if (runTokens >= limits.maxRunTokens) {
        throw new UsageLimitError(
          `Run token budget reached (${runTokens.toLocaleString()} / ` +
            `${limits.maxRunTokens.toLocaleString()}). Start a new chat or raise "Max run tokens".`,
        );
      }

      const estimated = estimateConfigTokens(config);

      await acquireRequestSlot(limits, estimated, {
        signal: ctx.signal,
        onWait(retryAfterMs) {
          hooks.onStatus?.(`Waiting ${Math.ceil(retryAfterMs / 1000)}s for the rate limit…`);
        },
      });

      const snapshot = getUsageSnapshot(limits);

      hooks.onLog?.(
        `[ai-chat] Usage: day=${snapshot.dayTokens.toLocaleString()}/` +
          `${limits.dailyTokens.toLocaleString()}, minute=${snapshot.minuteTokens.toLocaleString()}/` +
          `${limits.tokensPerMinute.toLocaleString()}, requests=${snapshot.minuteRequests}/` +
          `${limits.requestsPerMinute}, run=${runTokens.toLocaleString()}/${limits.maxRunTokens.toLocaleString()}.`,
      );
    },

    onUsage(_ctx, usage) {
      const tokens =
        usage.totalTokens ??
        (typeof usage.promptTokens === "number" && typeof usage.completionTokens === "number"
          ? usage.promptTokens + usage.completionTokens
          : 0);

      runTokens += tokens;
      recordUsage(usage);

      const snapshot = getUsageSnapshot(limits);
      const cached = usage.promptTokensDetails?.cachedTokens ?? 0;

      hooks.onLog?.(
        `[ai-chat] Tokens: input=${usage.promptTokens ?? "?"}, output=${usage.completionTokens ?? "?"}, ` +
          `cached=${cached}, total=${tokens.toLocaleString()}; ` +
          `day=${snapshot.dayTokens.toLocaleString()}/${limits.dailyTokens.toLocaleString()}; ` +
          `run=${runTokens.toLocaleString()}/${limits.maxRunTokens.toLocaleString()}.`,
      );
    },
  };
}

/** Test helper. Not used by the extension. */
export function resetUsageForTests(): void {
  memoryState = createEmptyState();

  const store = storage();

  if (store != null) {
    try {
      store.removeItem(STORAGE_KEY);
    } catch {
      // Ignore unavailable storage.
    }
  }
}
