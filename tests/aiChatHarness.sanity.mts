/*
 * Sanity checks for the AI chat agent loop.
 *
 * Run: npx tsx tests/aiChatHarness.sanity.mts
 */
import { strict as assert } from "node:assert";

import type { StreamChunk } from "@tanstack/ai";

import {
  runAgent,
  type AgentChatOptions,
  type AgentEvent,
} from "../src/extensions/ai-chat/harness.ts";
import {
  globToRegExp,
  isGlobPattern,
  matchesFindPattern,
} from "../src/extensions/ai-chat/globMatch.ts";
import { createSession, titleFromPrompt } from "../src/extensions/ai-chat/types.ts";

assert.equal(titleFromPrompt("  Summarize   this workspace  "), "Summarize this workspace");
assert.equal(titleFromPrompt(""), "New chat");
assert.equal(createSession("file:///demo").workspace, "file:///demo");

// find_files semantics: plain text matches paths and basenames; globs can span
// directories.
assert.ok(matchesFindPattern(undefined, "App.tsx", "src/App.tsx"));
assert.ok(matchesFindPattern(undefined, "app", "src/App.tsx"));
assert.ok(matchesFindPattern(globToRegExp("*.tsx"), "*.tsx", "src/App.tsx"));
assert.ok(matchesFindPattern(globToRegExp("**/*.tsx"), "**/*.tsx", "App.tsx"));
assert.ok(matchesFindPattern(globToRegExp("src/**"), "src/**", "src/components/App.tsx"));
assert.ok(!matchesFindPattern(globToRegExp("**/*.css"), "**/*.css", "src/App.tsx"));
assert.ok(isGlobPattern("**/*.tsx"));
assert.ok(!isGlobPattern("App.tsx"));

const events: AgentEvent[] = [];
let captured: AgentChatOptions | undefined;

const chunks: StreamChunk[] = [
  { type: "RUN_STARTED", threadId: "session-1", runId: "run-1" },
  { type: "TEXT_MESSAGE_START", messageId: "msg-1", role: "assistant" },
  { type: "TEXT_MESSAGE_CONTENT", messageId: "msg-1", delta: "Checking the file." },
  { type: "TOOL_CALL_START", toolCallId: "call-1", toolCallName: "read_file" },
  { type: "TOOL_CALL_ARGS", toolCallId: "call-1", delta: '{"path":"src/index.ts"}' },
  { type: "TOOL_CALL_END", toolCallId: "call-1", args: '{"path":"src/index.ts"}' },
  {
    type: "TOOL_CALL_RESULT",
    messageId: "msg-2",
    toolCallId: "call-1",
    content: JSON.stringify({
      ok: true,
      summary: "Read src/index.ts",
      path: "src/index.ts",
      content: "export {};",
    }),
  },
  { type: "TEXT_MESSAGE_START", messageId: "msg-3", role: "assistant" },
  { type: "TEXT_MESSAGE_CONTENT", messageId: "msg-3", delta: "The file is fine." },
  {
    type: "RUN_FINISHED",
    threadId: "session-1",
    runId: "run-1",
    finishReason: "stop",
    usage: { promptTokens: 3, completionTokens: 2, totalTokens: 5 },
  },
] as unknown as StreamChunk[];

const result = await runAgent({
  settings: {
    baseUrl: "https://example.test/v1",
    apiVersion: "",
    proxyUrl: "",
    model: "test-model",
    systemPrompt: "You are a test agent.",
    maxTokens: 128,
    maxContextTokens: 32000,
    maxRunTokens: 300000,
    dailyTokenBudget: 5000000,
    tokensPerMinute: 500000,
    requestsPerMinute: 120,
    temperature: 0,
    enableWorkspaceTools: true,
    maxAgentSteps: 5,
  },
  apiKey: "test-key",
  sessionId: "session-1",
  turns: [],
  prompt: "Check src/index.ts",
  tools: [{ name: "read_file", description: "Read a file" } as never],
  signal: new AbortController().signal,
  onEvent: (event) => events.push(event),
  runChat: (options) => {
    captured = options;

    return (async function* () {
      yield* chunks;
    })();
  },
});

assert.equal(result.incomplete, undefined);
assert.equal(captured?.threadId, "session-1");
assert.ok(Array.isArray(captured?.tools) && captured.tools.length > 0);
assert.ok(captured?.systemPrompts?.some((prompt) => prompt.includes("test agent")));
assert.equal(captured?.toolExecution, "sequential");
assert.equal(captured?.modelOptions?.temperature, 0);
assert.equal(captured?.modelOptions?.max_tokens, 128);

assert.ok(
  events.some((event) => event.type === "delta" && event.text.includes("Checking the file.")),
);
assert.ok(
  events.some((event) => event.type === "delta" && event.text.includes("The file is fine.")),
);
assert.ok(events.some((event) => event.type === "tool-start" && event.call.id === "call-1"));
assert.ok(
  events.some(
    (event) => event.type === "tool-end" && event.call.id === "call-1" && event.result.ok,
  ),
);

// The card must appear when the call starts, before its arguments finish and
// long before the result arrives.
const startIndex = events.findIndex(
  (event) => event.type === "tool-start" && event.call.id === "call-1",
);
const endIndex = events.findIndex(
  (event) => event.type === "tool-end" && event.call.id === "call-1",
);
assert.ok(startIndex >= 0 && endIndex > startIndex);
assert.ok(
  events.some(
    (event) =>
      event.type === "tool-update" &&
      event.call.id === "call-1" &&
      event.call.function.arguments.includes("src/index.ts"),
  ),
);

// Some OpenAI-compatible gateways leave the finish reason stuck at
// "tool_calls" after the final text. Final text after the last tool result
// must win over that stale reason.
const staleFinish = await runAgent({
  settings: {
    baseUrl: "https://example.test/v1",
    apiVersion: "",
    proxyUrl: "",
    model: "test-model",
    systemPrompt: "You are a test agent.",
    maxTokens: 128,
    maxContextTokens: 32000,
    maxRunTokens: 300000,
    dailyTokenBudget: 5000000,
    tokensPerMinute: 500000,
    requestsPerMinute: 120,
    temperature: 0,
    enableWorkspaceTools: true,
    maxAgentSteps: 5,
  },
  apiKey: "test-key",
  sessionId: "session-2",
  turns: [],
  prompt: "Check src/index.ts",
  tools: [{ name: "read_file", description: "Read a file" } as never],
  signal: new AbortController().signal,
  onEvent: () => {},
  runChat: () =>
    (async function* () {
      yield { type: "TEXT_MESSAGE_START", messageId: "m", role: "assistant" } as never;
      yield { type: "TEXT_MESSAGE_CONTENT", messageId: "m", delta: "All done." } as never;
      yield {
        type: "RUN_FINISHED",
        threadId: "session-2",
        runId: "run-2",
        finishReason: "tool_calls",
      } as never;
    })(),
});

assert.equal(staleFinish.incomplete, undefined);

// AG-UI 1.0 chunk variants must be treated as text/tool content too.
const chunkEvents: AgentEvent[] = [];
const chunkVariant = await runAgent({
  settings: {
    baseUrl: "https://example.test/v1",
    apiVersion: "",
    proxyUrl: "",
    model: "test-model",
    systemPrompt: "You are a test agent.",
    maxTokens: 128,
    maxContextTokens: 32000,
    maxRunTokens: 300000,
    dailyTokenBudget: 5000000,
    tokensPerMinute: 500000,
    requestsPerMinute: 120,
    temperature: 0,
    enableWorkspaceTools: true,
    maxAgentSteps: 5,
  },
  apiKey: "test-key",
  sessionId: "session-3",
  turns: [],
  prompt: "Check src/index.ts",
  tools: [{ name: "read_file", description: "Read a file" } as never],
  signal: new AbortController().signal,
  onEvent: (event) => chunkEvents.push(event),
  runChat: () =>
    (async function* () {
      yield { type: "TOOL_CALL_CHUNK", toolCallId: "c1", toolCallName: "read_file" } as never;
      yield { type: "TOOL_CALL_CHUNK", toolCallId: "c1", delta: '{"path":"a.ts"}' } as never;
      yield { type: "TOOL_CALL_RESULT", toolCallId: "c1", content: '{"ok":true}' } as never;
      yield { type: "TEXT_MESSAGE_CHUNK", messageId: "m1", delta: "Variant answer." } as never;
      yield {
        type: "RUN_FINISHED",
        threadId: "session-3",
        runId: "run-3",
        finishReason: "stop",
      } as never;
    })(),
});

assert.equal(chunkVariant.incomplete, undefined);
assert.ok(chunkEvents.some((event) => event.type === "delta" && event.text === "Variant answer."));
assert.ok(chunkEvents.some((event) => event.type === "tool-start" && event.call.id === "c1"));
assert.ok(chunkEvents.some((event) => event.type === "tool-end" && event.call.id === "c1"));

// Repeating the same call is a stuck loop, not progress: stop before the third
// execution instead of burning the whole step budget.
const repeatEvents: AgentEvent[] = [];
const repeated = await runAgent({
  settings: {
    baseUrl: "https://example.test/v1",
    apiVersion: "",
    proxyUrl: "",
    model: "test-model",
    systemPrompt: "You are a test agent.",
    maxTokens: 128,
    maxContextTokens: 32000,
    maxRunTokens: 300000,
    dailyTokenBudget: 5000000,
    tokensPerMinute: 500000,
    requestsPerMinute: 120,
    temperature: 0,
    enableWorkspaceTools: true,
    maxAgentSteps: 20,
  },
  apiKey: "test-key",
  sessionId: "session-4",
  turns: [],
  prompt: "Read a.ts",
  tools: [{ name: "read_file", description: "Read a file" } as never],
  signal: new AbortController().signal,
  onEvent: (event) => repeatEvents.push(event),
  runChat: () =>
    (async function* () {
      for (let index = 0; index < 5; index += 1) {
        const args = '{"path":"a.ts","startLine":1,"endLine":50}';

        yield {
          type: "TOOL_CALL_START",
          toolCallId: `r${index}`,
          toolCallName: "read_file",
        } as never;
        yield { type: "TOOL_CALL_ARGS", toolCallId: `r${index}`, delta: args } as never;
        yield { type: "TOOL_CALL_END", toolCallId: `r${index}`, args } as never;
        yield {
          type: "TOOL_CALL_RESULT",
          toolCallId: `r${index}`,
          content: '{"ok":true}',
        } as never;
      }

      yield {
        type: "RUN_FINISHED",
        threadId: "session-4",
        runId: "run-4",
        finishReason: "tool_calls",
      } as never;
    })(),
});

assert.ok(repeated.incomplete?.includes("repeating the same tool call"));
assert.equal(
  repeatEvents.filter((event) => event.type === "tool-end").length,
  2,
  "the third identical call must not execute",
);

console.log("aiChatHarness sanity checks passed.");
