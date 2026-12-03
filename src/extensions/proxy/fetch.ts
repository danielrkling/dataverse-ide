import { errorMessageFor, proxyRequest, unwrapProxyPayload } from "./service.js";

/*
 * Wrap a pass-through proxy (Power Automate, an Azure Function, ...) as a
 * standard fetch implementation for the TanStack AI adapter. The proxy
 * contract is the same `{ url, method, headers, body }` envelope used by the
 * standalone agent script.
 */

function completionToSse(payload: unknown): string | undefined {
  if (typeof payload !== "object" || payload == null) {
    return undefined;
  }

  const record = payload as {
    id?: unknown;
    created?: unknown;
    model?: unknown;
    choices?: unknown;
    usage?: unknown;
  };

  if (!Array.isArray(record.choices) || record.choices.length === 0) {
    return undefined;
  }

  const choice = record.choices[0] as {
    message?: unknown;
    delta?: unknown;
    finish_reason?: unknown;
  };
  const message =
    typeof choice.message === "object" && choice.message != null
      ? (choice.message as {
          role?: unknown;
          content?: unknown;
          tool_calls?: unknown;
        })
      : undefined;

  if (message == null) {
    if (choice.delta != null) {
      return `data: ${JSON.stringify(payload)}\n\ndata: [DONE]\n\n`;
    }

    return undefined;
  }

  const text =
    typeof message.content === "string"
      ? message.content
      : Array.isArray(message.content)
        ? message.content
            .map((part) => {
              if (typeof part === "string") {
                return part;
              }

              if (typeof part === "object" && part != null) {
                const value = (part as { text?: unknown }).text;

                return typeof value === "string" ? value : "";
              }

              return "";
            })
            .join("")
        : "";

  const base = {
    id: typeof record.id === "string" ? record.id : "proxy-completion",
    object: "chat.completion.chunk",
    created: typeof record.created === "number" ? record.created : Date.now(),
    model: typeof record.model === "string" ? record.model : "",
  };
  const delta: Record<string, unknown> = {
    role: typeof message.role === "string" ? message.role : "assistant",
  };

  if (text.length > 0) {
    delta.content = text;
  }

  if (Array.isArray(message.tool_calls)) {
    delta.tool_calls = message.tool_calls.map((call, index) =>
      typeof call === "object" && call != null
        ? { ...(call as Record<string, unknown>), index }
        : { index },
    );
  }

  return [
    `data: ${JSON.stringify({
      ...base,
      choices: [{ index: 0, delta, finish_reason: null }],
    })}\n\n`,
    `data: ${JSON.stringify({
      ...base,
      choices: [
        {
          index: 0,
          delta: {},
          finish_reason: typeof choice.finish_reason === "string" ? choice.finish_reason : "stop",
        },
      ],
      ...(record.usage != null ? { usage: record.usage } : {}),
    })}\n\n`,
    "data: [DONE]\n\n",
  ].join("");
}

export function createProxyFetch(proxyUrl: string): typeof fetch {
  const trimmed = proxyUrl.trim();

  return async (input, init = {}) => {
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;

    /*
     * Power Automate requires a non-streaming upstream request. The AI adapter
     * still asks for `stream: true`; strip it here and synthesize SSE from the
     * returned completion below.
     */
    let wantsStream = false;
    let forwardedInit = init;

    if (typeof init.body === "string" && init.body.trim().length > 0) {
      try {
        const parsed = JSON.parse(init.body) as Record<string, unknown>;

        if (parsed.stream === true) {
          wantsStream = true;
          parsed.stream = false;
          delete parsed.stream_options;
          forwardedInit = { ...init, body: JSON.stringify(parsed) };
        }
      } catch {
        // Not JSON; forward unchanged.
      }
    }

    const response = await proxyRequest(trimmed, url, forwardedInit);
    const contentType = response.headers.get("content-type") ?? "";

    if (contentType.includes("text/event-stream")) {
      return response;
    }

    const text = await response.text();

    if (!response.ok) {
      throw new Error(errorMessageFor(response.status, text));
    }

    if (text.trim().length === 0) {
      return new Response("", { status: 200, headers: { "content-type": "application/json" } });
    }

    let payload: unknown;

    try {
      payload = JSON.parse(text);
    } catch {
      return new Response(text, {
        status: response.status,
        headers: { "content-type": contentType || "text/plain" },
      });
    }

    const unwrapped = unwrapProxyPayload(payload);

    if (wantsStream) {
      const sse =
        typeof unwrapped === "string" && unwrapped.includes("data:")
          ? unwrapped
          : completionToSse(unwrapped);

      if (sse != null) {
        return new Response(sse, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      }
    }

    const body =
      unwrapped == null
        ? ""
        : typeof unwrapped === "string"
          ? unwrapped
          : JSON.stringify(unwrapped);

    return new Response(body, {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
}
