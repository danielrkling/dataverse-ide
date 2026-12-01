/*
 * Sanity checks for the client-side usage/rate-limit guard.
 *
 * Run: npx tsx tests/aiChatUsage.sanity.mts
 */
import { strict as assert } from "node:assert";

import {
  acquireRequestSlot,
  checkUsageLimits,
  getUsageSnapshot,
  recordUsage,
  resetUsageForTests,
  UsageLimitError,
} from "../src/extensions/ai-chat/usage.ts";

const limits = {
  dailyTokens: 1000,
  tokensPerMinute: 500,
  requestsPerMinute: 2,
  maxRunTokens: 800,
};

resetUsageForTests();

assert.equal(checkUsageLimits(limits, 0).ok, true);

recordUsage({ promptTokens: 300, completionTokens: 100, totalTokens: 400 } as never);

let snapshot = getUsageSnapshot(limits);
assert.equal(snapshot.dayTokens, 400);
assert.equal(snapshot.minuteTokens, 400);
assert.equal(snapshot.dailyRemaining, 600);

const minuteCheck = checkUsageLimits(limits, 200);
assert.equal(minuteCheck.ok, false);
if (!minuteCheck.ok) {
  assert.equal(minuteCheck.kind, "minute-tokens");
}

recordUsage({ promptTokens: 500, completionTokens: 200, totalTokens: 700 } as never);
snapshot = getUsageSnapshot(limits);
assert.equal(snapshot.dayTokens, 1100);

const dailyCheck = checkUsageLimits(limits, 1);
assert.equal(dailyCheck.ok, false);
if (!dailyCheck.ok) {
  assert.equal(dailyCheck.kind, "daily");
}

resetUsageForTests();

await acquireRequestSlot(limits, 1);
await acquireRequestSlot(limits, 1);

await assert.rejects(
  () => acquireRequestSlot(limits, 1),
  (error: unknown) => error instanceof UsageLimitError && /Request rate limit/.test(error.message),
);

resetUsageForTests();

console.log("aiChatUsage sanity checks passed.");
