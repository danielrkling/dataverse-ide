import {
  chat,
  maxIterations,
  type AnyChatMiddleware,
  type AnyTool,
  type ChatResult,
  type ModelMessage,
  type StreamChunk,
} from "@tanstack/ai";
import {
  withCompaction,
  clearToolResults,
  composeStrategies,
  evictOldest,
} from "@tanstack/ai-compaction";
import { openaiCompatibleText } from "@tanstack/ai-openai/compatible";

import { isAzureEndpoint, type OpenAiToolCall } from "./client.js";
import { createProxyFetch } from "../proxy/fetch.js";
import { MAX_INPUT_TOKENS } from "./settings.js";
import { WORKSPACE_TOOL_PROMPT, type ToolResult } from "./tools.js";
import { createUsageGuard } from "./usage.js";

/*
 * The agent loop. This module has no VS Code dependencies and receives the
 * completion implementation from the caller, which keeps it easy to test and
 * lets the UI own rendering.
 *
 * TanStack AI owns the provider request, tool execution loop, retries, prompt
 * caching, and context compaction. This module maps its AG-UI stream chunks to
 * the small event vocabulary the chat surfaces already render.
 */

export type AgentTurn = {
  role: "user" | "assistant";
  text: string;
};

export type AgentSettings = {
  baseUrl: string;
  apiVersion: string;
  proxyUrl: string;
  model: string;
  systemPrompt: string;
  environmentContext?: string;
  /** Workspace root URI, included in the environment block. */
  workspaceRoot?: string;
  maxTokens: number;
  maxContextTokens: number;
  maxRunTokens: number;
  dailyTokenBudget: number;
  tokensPerMinute: number;
  requestsPerMinute: number;
  temperature: number;
  enableWorkspaceTools: boolean;
  maxAgentSteps: number;
};

export type AgentEvent =
  | { type: "status"; text: string }
  | { type: "delta"; text: string }
  | { type: "tool-start"; call: OpenAiToolCall }
  | { type: "tool-update"; call: OpenAiToolCall }
  | { type: "tool-end"; call: OpenAiToolCall; result: ToolResult };

export type AgentChatOptions = {
  adapter: ReturnType<typeof openaiCompatibleText>;
  messages: ModelMessage[];
  threadId: string;
  systemPrompts?: string[];
  tools?: AnyTool[];
  modelOptions?: Record<string, unknown>;
  promptCache?: "short" | "long" | "none";
  toolExecution?: "parallel" | "sequential";
  agentLoopStrategy: ReturnType<typeof maxIterations>;
  retry: { maxRetries: number };
  middleware: AnyChatMiddleware[];
  abortController: AbortController;
};

export type ChatStreamFunction = (options: AgentChatOptions) => AsyncIterable<StreamChunk>;

export type AgentRunnerOptions = {
  settings: AgentSettings;
  apiKey: string;
  sessionId: string;
  turns: AgentTurn[];
  prompt: string;
  tools: AnyTool[];
  signal: AbortSignal;
  onEvent: (event: AgentEvent) => void;
  onLog?: (line: string) => void;
  /** Injected so tests can supply a deterministic stream. */
  runChat?: ChatStreamFunction;
};

export type AgentRunResult = {
  /** Set when the loop hit maxAgentSteps without a final answer. */
  incomplete?: string;
};

function systemPromptFor(options: AgentRunnerOptions, toolsEnabled: boolean): string {
  const environment = [
    options.settings.workspaceRoot != null
      ? `Workspace root: ${options.settings.workspaceRoot}`
      : "",
    options.settings.environmentContext ?? "",
  ]
    .filter((part) => part.trim().length > 0)
    .join("\n\n");

  return [
    options.settings.systemPrompt,
    environment.length > 0 ? `Environment:\n${environment}` : "",
    toolsEnabled ? WORKSPACE_TOOL_PROMPT : "",
  ]
    .filter((part) => part.trim().length > 0)
    .join("\n\n");
}

function baseMessages(options: AgentRunnerOptions): ModelMessage[] {
  const messages: ModelMessage[] = [];

  for (const turn of options.turns) {
    if (turn.text.trim().length > 0) {
      messages.push({ role: turn.role, content: turn.text });
    }
  }

  messages.push({ role: "user", content: options.prompt });

  return messages;
}

/* Allow one repeat; the third identical call means the agent is stuck. */
const REPEAT_CALL_LIMIT = 2;
const MUTATION_TOOL = /^(write_file|edit_file|apply_patch|delete_file|move_file|create_directory)$/;

function stableValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(stableValue);
  }

  if (value != null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, entry]) => [key, stableValue(entry)]),
    );
  }

  return value;
}

/** Identity of a tool call, independent of JSON key order and whitespace. */
function toolCallSignature(call: OpenAiToolCall): string {
  const raw = call.function.arguments.trim();
  let args = raw;

  try {
    args = JSON.stringify(stableValue(JSON.parse(raw)));
  } catch {
    // Keep the raw text when the arguments are not complete JSON.
  }

  return `${call.function.name}(${args})`;
}

function normalizeBaseUrl(
  baseUrl: string,
  apiVersion: string,
): { baseURL: string; query: Record<string, string> } {
  const raw = baseUrl.trim();

  if (raw.length === 0) {
    throw new Error("Set an API base URL for Dataverse AI.");
  }

  try {
    const url = new URL(raw);
    const path = url.pathname
      .replace(/\/+$/, "")
      .replace(/\/chat\/completions$/i, "")
      .replace(/\/+$/, "");
    const query: Record<string, string> = {};

    url.searchParams.forEach((value, key) => {
      query[key] = value;
    });

    if (apiVersion.trim().length > 0) {
      query["api-version"] = apiVersion.trim();
    }

    return {
      baseURL: `${url.origin}${path.length > 0 ? path : ""}`,
      query,
    };
  } catch {
    const fallback = raw.replace(/\/chat\/completions\/?$/i, "").replace(/\/+$/, "");

    return {
      baseURL: fallback,
      query: apiVersion.trim().length > 0 ? { "api-version": apiVersion.trim() } : {},
    };
  }
}

function createAdapter(settings: AgentSettings, apiKey: string) {
  const { baseURL, query } = normalizeBaseUrl(settings.baseUrl, settings.apiVersion);
  const azure = isAzureEndpoint(settings.baseUrl, settings.apiVersion);
  const key = apiKey.trim();

  return openaiCompatibleText(settings.model, {
    name: "dataverse-ai",
    baseURL,
    apiKey: key.length > 0 ? key : "not-needed",
    api: "chat-completions",
    dangerouslyAllowBrowser: true,
    defaultQuery: Object.keys(query).length > 0 ? query : undefined,
    defaultHeaders: azure && key.length > 0 ? { "api-key": key } : undefined,
    fetch: settings.proxyUrl.trim().length > 0 ? createProxyFetch(settings.proxyUrl) : undefined,
  });
}

async function* defaultChatStream(
  options: AgentChatOptions,
  proxyUrl: string,
): AsyncIterable<StreamChunk> {
  if (proxyUrl.trim().length > 0) {
    /*
     * Power Automate and most pass-through proxies cannot stream SSE. Collect
     * the non-streaming result and replay its chunks so the rest of the agent
     * loop stays identical.
     */
    const result = await (chat({
      ...(options as unknown as Record<string, unknown>),
      stream: false,
    } as never) as unknown as Promise<ChatResult>);

    yield* result.chunks;
    return;
  }

  yield* chat(options as never) as AsyncIterable<StreamChunk>;
}

function toToolResult(content: string, call: OpenAiToolCall): ToolResult {
  let parsed: unknown;

  try {
    parsed = JSON.parse(content);
  } catch {
    parsed = undefined;
  }

  const record =
    typeof parsed === "object" && parsed != null ? (parsed as Record<string, unknown>) : undefined;

  return {
    content,
    ok: record?.ok !== false,
    summary:
      typeof record?.summary === "string" ? record.summary : `${call.function.name} completed`,
    declined: record?.declined === true,
  };
}

function usageLine(usage: unknown): string {
  if (typeof usage !== "object" || usage == null) {
    return "";
  }

  const record = usage as Record<string, unknown>;
  const input = record.promptTokens ?? record.inputTokens;
  const output = record.completionTokens ?? record.outputTokens;
  const total = record.totalTokens;

  return `[ai-chat] Tokens: input=${String(input ?? "?")}, output=${String(output ?? "?")}, total=${String(
    total ?? "?",
  )}.`;
}

export async function runAgent(options: AgentRunnerOptions): Promise<AgentRunResult> {
  const toolsEnabled = options.settings.enableWorkspaceTools && options.tools.length > 0;
  const systemPrompt = systemPromptFor(options, toolsEnabled);
  const maxContextTokens = Math.min(
    MAX_INPUT_TOKENS,
    Math.max(4000, options.settings.maxContextTokens),
  );
  const adapter = createAdapter(options.settings, options.apiKey);
  const abortController = new AbortController();
  const onAbort = () => abortController.abort(options.signal.reason);

  if (options.signal.aborted) {
    abortController.abort(options.signal.reason);
  } else {
    options.signal.addEventListener("abort", onAbort, { once: true });
  }

  const usageGuard = createUsageGuard(
    {
      dailyTokens: options.settings.dailyTokenBudget,
      tokensPerMinute: options.settings.tokensPerMinute,
      requestsPerMinute: options.settings.requestsPerMinute,
      maxRunTokens: options.settings.maxRunTokens,
    },
    {
      onLog: options.onLog,
      onStatus: (text) => options.onEvent({ type: "status", text }),
    },
  );

  const chatOptions: AgentChatOptions = {
    adapter,
    messages: baseMessages(options),
    threadId: options.sessionId,
    systemPrompts: systemPrompt.length > 0 ? [systemPrompt] : undefined,
    tools: toolsEnabled ? options.tools : undefined,
    modelOptions: {
      temperature: options.settings.temperature,
      ...(options.settings.maxTokens > 0 ? { max_tokens: options.settings.maxTokens } : {}),
    },
    promptCache: "short",
    toolExecution: "sequential",
    agentLoopStrategy: maxIterations(options.settings.maxAgentSteps),
    retry: { maxRetries: 2 },
    middleware: [
      withCompaction({
        maxTokens: maxContextTokens,
        strategy: composeStrategies(
          clearToolResults({
            keepRecentToolResults: 3,
            stub: "[tool result cleared to save context — do not repeat this exact call]",
          }),
          evictOldest({ keepRecentTokens: Math.max(4000, Math.floor(maxContextTokens * 0.5)) }),
        ),
      }),
      usageGuard,
    ],
    abortController,
  };

  const runChat =
    options.runChat ?? ((request) => defaultChatStream(request, options.settings.proxyUrl));
  const toolCalls = new Map<string, OpenAiToolCall>();
  const startedToolCalls = new Set<string>();
  const lastToolUpdateAt = new Map<string, number>();
  let currentToolCallId: string | undefined;
  let currentMessageId: string | undefined;
  let wroteText = false;
  let currentMessageHasText = false;
  let needsSeparator = false;
  let finishReason: string | null = null;
  let loopStopped = false;
  let sawToolCalls = false;
  let textSinceLastToolResult = false;
  const repeatCounts = new Map<string, number>();
  const countedToolCalls = new Set<string>();
  let stoppedForRepeat: string | undefined;

  const appendText = (delta: string, messageId?: string) => {
    if (delta.length === 0) {
      return;
    }

    if (messageId != null && messageId !== currentMessageId) {
      currentMessageId = messageId;
      needsSeparator = wroteText;
      currentMessageHasText = false;
    }

    if (needsSeparator && !currentMessageHasText) {
      options.onEvent({ type: "delta", text: "\n\n" });
    }

    needsSeparator = false;
    currentMessageHasText = true;
    wroteText = true;
    textSinceLastToolResult = true;
    options.onEvent({ type: "delta", text: delta });
  };

  const ensureToolStarted = (call: OpenAiToolCall) => {
    if (startedToolCalls.has(call.id)) {
      return;
    }

    startedToolCalls.add(call.id);
    options.onEvent({ type: "tool-start", call });
  };

  const updateTool = (call: OpenAiToolCall, force = false) => {
    const now = Date.now();
    const last = lastToolUpdateAt.get(call.id) ?? 0;

    // Argument chunks can be frequent (long patches); throttle DOM updates but
    // always flush the final state.
    if (!force && now - last < 80) {
      return;
    }

    lastToolUpdateAt.set(call.id, now);
    options.onEvent({ type: "tool-update", call });
  };

  /* Returns true when this call is the one that proves the loop is stuck. */
  const countToolCall = (call: OpenAiToolCall): boolean => {
    if (countedToolCalls.has(call.id)) {
      return false;
    }

    countedToolCalls.add(call.id);

    if (MUTATION_TOOL.test(call.function.name)) {
      // A write can legitimately change the result of an earlier read.
      repeatCounts.clear();
      return false;
    }

    const signature = toolCallSignature(call);
    const count = (repeatCounts.get(signature) ?? 0) + 1;

    repeatCounts.set(signature, count);

    if (count <= REPEAT_CALL_LIMIT) {
      return false;
    }

    stoppedForRepeat = signature;
    options.onLog?.(
      `[ai-chat] Repeated tool call ${count} times; stopping: ${signature.slice(0, 200)}`,
    );

    return true;
  };

  options.onEvent({ type: "status", text: "Thinking…" });
  options.onLog?.(
    `[ai-chat] POST ${options.settings.proxyUrl.trim() ? "via proxy" : options.settings.baseUrl} ` +
      `(model=${options.settings.model}, tools=${toolsEnabled ? options.tools.length : 0}, ` +
      `steps=${options.settings.maxAgentSteps}, thread=${options.sessionId}).`,
  );

  try {
    for await (const chunk of runChat(chatOptions)) {
      if (options.signal.aborted) {
        return {};
      }

      switch (chunk.type) {
        case "TEXT_MESSAGE_START":
          currentMessageId = chunk.messageId;
          needsSeparator = wroteText;
          currentMessageHasText = false;
          break;

        case "TEXT_MESSAGE_CONTENT":
          appendText(chunk.delta, chunk.messageId);
          break;

        case "TEXT_MESSAGE_CHUNK":
          // AG-UI 1.0 adapters may send a single chunk event instead of
          // START/CONTENT/END. Treat it the same as text content.
          appendText(chunk.delta ?? "", chunk.messageId);
          break;

        case "TOOL_CALL_START": {
          sawToolCalls = true;
          currentToolCallId = chunk.toolCallId;
          const call: OpenAiToolCall = {
            id: chunk.toolCallId,
            type: "function",
            function: { name: chunk.toolCallName, arguments: "" },
          };
          toolCalls.set(chunk.toolCallId, call);
          // Show the card as soon as the model starts the call, not when it
          // finishes streaming arguments.
          ensureToolStarted(call);
          options.onEvent({ type: "status", text: `Calling ${chunk.toolCallName}…` });
          break;
        }

        case "TOOL_CALL_ARGS": {
          const call = toolCalls.get(chunk.toolCallId);

          if (call != null) {
            call.function.arguments += chunk.delta;
            updateTool(call);
          }
          break;
        }

        case "TOOL_CALL_CHUNK": {
          const id = chunk.toolCallId ?? currentToolCallId;

          if (id == null) {
            break;
          }

          currentToolCallId = id;
          let call = toolCalls.get(id);

          if (call == null) {
            if (chunk.toolCallName == null) {
              break;
            }

            sawToolCalls = true;
            call = {
              id,
              type: "function",
              function: { name: chunk.toolCallName, arguments: "" },
            };
            toolCalls.set(id, call);
            ensureToolStarted(call);
            options.onEvent({ type: "status", text: `Calling ${call.function.name}…` });
          }

          if (chunk.delta != null && chunk.delta.length > 0) {
            call.function.arguments += chunk.delta;
            updateTool(call);
          }
          break;
        }

        case "TOOL_CALL_END": {
          const id = chunk.toolCallId ?? currentToolCallId;

          if (id == null) {
            break;
          }

          currentToolCallId = undefined;
          const call = toolCalls.get(id);

          if (call == null) {
            break;
          }

          if (call.function.arguments.length === 0 && chunk.input != null) {
            call.function.arguments = JSON.stringify(chunk.input);
          }

          if (countToolCall(call)) {
            break;
          }

          ensureToolStarted(call);
          updateTool(call, true);
          options.onEvent({ type: "status", text: `Running ${call.function.name}…` });
          break;
        }

        case "TOOL_CALL_RESULT": {
          const call =
            toolCalls.get(chunk.toolCallId) ??
            ({
              id: chunk.toolCallId,
              type: "function",
              function: { name: "tool", arguments: "" },
            } satisfies OpenAiToolCall);

          ensureToolStarted(call);
          options.onEvent({
            type: "tool-end",
            call,
            result: toToolResult(String(chunk.content ?? ""), call),
          });
          countToolCall(call);
          textSinceLastToolResult = false;
          options.onEvent({ type: "status", text: "Thinking…" });
          break;
        }

        case "RUN_FINISHED": {
          const metadata = chunk.metadata?.tanstack as
            { finishReason?: string | null; loopStopped?: boolean } | undefined;

          finishReason = chunk.finishReason ?? metadata?.finishReason ?? null;
          loopStopped = loopStopped || metadata?.loopStopped === true;
          options.onLog?.(
            `[ai-chat] Step finished (finish=${finishReason ?? "unknown"}, ` +
              `loopStopped=${loopStopped}, tools=${sawToolCalls}, ` +
              `finalTextAfterTool=${textSinceLastToolResult}).`,
          );
          const line = usageLine(chunk.usage);

          if (line.length > 0) {
            options.onLog?.(line);
          }
          break;
        }

        case "RUN_ERROR": {
          const message = chunk.error?.message ?? chunk.message ?? "The model request failed.";
          throw new Error(message);
        }

        default:
          break;
      }

      if (stoppedForRepeat != null) {
        break;
      }
    }
  } catch (error) {
    if (stoppedForRepeat == null) {
      throw error;
    }
  } finally {
    options.signal.removeEventListener("abort", onAbort);
  }

  if (options.signal.aborted) {
    return {};
  }

  if (stoppedForRepeat != null) {
    const incomplete =
      `Stopped after repeating the same tool call ${REPEAT_CALL_LIMIT + 1} times: ` +
      `${stoppedForRepeat.slice(0, 200)}. The agent was re-reading the same data instead ` +
      "of answering; try a narrower request, or raise the repeat limit if this is intentional.";

    options.onLog?.(`[ai-chat] Incomplete: ${incomplete}`);

    return { incomplete };
  }

  if (finishReason === "length" || (sawToolCalls && !textSinceLastToolResult)) {
    const incomplete =
      finishReason === "length"
        ? "The model stopped because it reached the output token limit before answering."
        : loopStopped
          ? `Stopped after ${options.settings.maxAgentSteps} agent steps before the model returned a final answer.`
          : "The model stopped after using tools without returning a final answer.";

    options.onLog?.(
      `[ai-chat] Incomplete: ${incomplete} ` +
        `(finish=${finishReason ?? "unknown"}, loopStopped=${loopStopped}, ` +
        `tools=${sawToolCalls}, finalTextAfterTool=${textSinceLastToolResult}, ` +
        `text=${wroteText}).`,
    );

    return { incomplete };
  }

  return {};
}
