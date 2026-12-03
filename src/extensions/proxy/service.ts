/*
 * Pass-through HTTP proxy support.
 *
 * The proxy is an endpoint that accepts
 *
 *   { url, method, headers, body, bodyEncoding? }
 *
 * forwards the request to `url`, and returns the upstream response. The
 * envelope matches the Power Automate flow contract used previously by AI
 * chat, so existing flows keep working. `bodyEncoding: "base64"` is sent for
 * binary payloads (Git pack files); when it is omitted the body is UTF-8.
 *
 * This module has no VS Code or AI dependencies so it can be shared by the
 * AI chat and Git extensions.
 */

export type ProxyBodyEncoding = "utf-8" | "base64";
export type ProxyBodyEncodingMode = ProxyBodyEncoding | "auto";

/*
 * A proxied fetch remembers its underlying fetch. This prevents recursion
 * when it is installed as globalThis.fetch (the Node runtime does this) and
 * proxyRequest is later called with the current global.
 */
const PROXIED_FETCH_SOURCE = Symbol.for("dataverse-ide.proxied-fetch-source");

type MarkedFetch = typeof fetch & {
  [PROXIED_FETCH_SOURCE]?: typeof fetch;
};

function unwrapFetchSource(fetchImpl: typeof fetch): typeof fetch {
  return (fetchImpl as MarkedFetch)[PROXIED_FETCH_SOURCE] ?? fetchImpl;
}

export type ProxyEnvelope = {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string;
  bodyEncoding?: ProxyBodyEncoding;
};

export type ProxyWrapper = {
  status?: unknown;
  statusCode?: unknown;
  headers?: unknown;
  body?: unknown;
  bodyEncoding?: unknown;
};

/*
 * Headers that are either controlled by the browser or invalid after the
 * request is replayed from the proxy.
 */
const DROPPED_HEADERS = [
  "host",
  "content-length",
  "origin",
  "referer",
  "connection",
  "accept-encoding",
];

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunkSize = 0x8000;

  for (let index = 0; index < bytes.length; index += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(index, index + chunkSize));
  }

  return btoa(binary);
}

export function base64ToBytes(value: string): Uint8Array {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);

  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }

  return bytes;
}

export function textToBytes(value: string): Uint8Array {
  return new TextEncoder().encode(value);
}

/*
 * Use base64 only when the body is not valid UTF-8. Text requests from AI
 * chat and the Git smart protocol's ref negotiation stay human-readable and
 * compatible with simple forwarding flows; binary Git pack files switch to
 * base64 automatically.
 */
export function detectBodyEncoding(bytes: Uint8Array): ProxyBodyEncoding {
  if (bytes.length === 0) {
    return "utf-8";
  }

  try {
    new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return "utf-8";
  } catch {
    return "base64";
  }
}

async function bodyToBytes(body: BodyInit | null | undefined): Promise<Uint8Array | undefined> {
  if (body == null) {
    return undefined;
  }

  if (typeof body === "string") {
    return textToBytes(body);
  }

  if (body instanceof URLSearchParams) {
    return textToBytes(body.toString());
  }

  if (typeof Blob !== "undefined" && body instanceof Blob) {
    return new Uint8Array(await body.arrayBuffer());
  }

  if (body instanceof ArrayBuffer) {
    return new Uint8Array(body);
  }

  if (ArrayBuffer.isView(body)) {
    return new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
  }

  return textToBytes(String(body));
}

async function encodeBody(
  body: BodyInit | null | undefined,
  encoding: ProxyBodyEncoding,
): Promise<{ value: string; encoding: ProxyBodyEncoding }> {
  if (typeof body === "string" && encoding === "utf-8") {
    return { value: body, encoding };
  }

  const bytes = await bodyToBytes(body);

  if (bytes == null) {
    return { value: "", encoding: "utf-8" };
  }

  return encoding === "base64"
    ? { value: bytesToBase64(bytes), encoding }
    : { value: new TextDecoder().decode(bytes), encoding };
}

/*
 * Send one request through the proxy (or directly when no proxy is set).
 * Returns the proxy's raw response; callers decide whether to parse JSON,
 * synthesize SSE, or read bytes.
 */
export async function proxyRequest(
  proxyUrl: string,
  url: string,
  init: RequestInit,
  bodyEncoding: ProxyBodyEncodingMode = "utf-8",
  fetchImpl: typeof fetch = fetch,
): Promise<Response> {
  const trimmed = proxyUrl.trim();
  const transport = unwrapFetchSource(fetchImpl);

  if (trimmed.length === 0) {
    return transport(url, init);
  }

  const headers = new Headers(init.headers);

  for (const name of DROPPED_HEADERS) {
    headers.delete(name);
  }

  const encoding: ProxyBodyEncoding =
    bodyEncoding === "auto"
      ? detectBodyEncoding((await bodyToBytes(init.body)) ?? new Uint8Array())
      : bodyEncoding;
  const body = await encodeBody(init.body, encoding);
  const envelope: ProxyEnvelope = {
    url,
    method: init.method ?? "POST",
    headers: Object.fromEntries(headers.entries()),
    body: body.value,
  };

  if (body.encoding === "base64") {
    envelope.bodyEncoding = "base64";
  }

  return transport(trimmed, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify(envelope),
    signal: init.signal,
  });
}

export type ProxiedFetchOptions = {
  /** Underlying fetch. Pass the original global when replacing globalThis.fetch. */
  fetchImpl?: typeof fetch;
  /** Same-origin requests never need CORS, so they stay direct by default. */
  skipSameOrigin?: boolean;
};

export function requestUrl(input: RequestInfo | URL): string {
  if (typeof input === "string") {
    return input;
  }

  if (input instanceof URL) {
    return input.toString();
  }

  return input.url;
}

function isSameOrigin(url: string): boolean {
  try {
    const currentOrigin = (globalThis as typeof globalThis & { location?: { origin?: string } })
      .location?.origin;

    return currentOrigin != null && new URL(url).origin === currentOrigin;
  } catch {
    return false;
  }
}

export function shouldProxyUrl(url: string): boolean {
  try {
    const parsed = new URL(url);

    return (parsed.protocol === "http:" || parsed.protocol === "https:") && !isSameOrigin(url);
  } catch {
    return false;
  }
}

/*
 * Generic fetch-compatible wrapper for non-AI consumers. Unlike the AI
 * adapter it returns the proxy response untouched and leaves same-origin and
 * non-HTTP URLs alone.
 */
export function createProxiedFetch(
  proxyUrl: string,
  options: ProxiedFetchOptions = {},
): typeof fetch {
  const trimmed = proxyUrl.trim();
  const fetchImpl = unwrapFetchSource(options.fetchImpl ?? fetch);
  const skipSameOrigin = options.skipSameOrigin ?? true;

  const proxied: typeof fetch = async (input, init = {}) => {
    const url = requestUrl(input);

    /*
     * Multipart and streaming bodies cannot be represented as a plain string
     * in the JSON envelope; keep those requests direct.
     */
    if (
      (typeof FormData !== "undefined" && init.body instanceof FormData) ||
      (typeof ReadableStream !== "undefined" && init.body instanceof ReadableStream)
    ) {
      return fetchImpl(input, init);
    }

    if (trimmed.length === 0 || (skipSameOrigin && !shouldProxyUrl(url))) {
      return fetchImpl(input, init);
    }

    return proxyRequest(trimmed, url, init, "auto", fetchImpl);
  };

  (proxied as MarkedFetch)[PROXIED_FETCH_SOURCE] = fetchImpl;

  return proxied;
}

export function proxyWrapperStatus(wrapper: ProxyWrapper): number | undefined {
  if (typeof wrapper.status === "number") {
    return wrapper.status;
  }

  return typeof wrapper.statusCode === "number" ? wrapper.statusCode : undefined;
}

/*
 * Some proxy flows return the upstream response as `{ status, headers, body }`
 * instead of passing it through untouched. Detect that wrapper without
 * mistaking a normal JSON response for one.
 */
export function asProxyWrapper(payload: unknown): ProxyWrapper | undefined {
  if (payload == null || typeof payload !== "object") {
    return undefined;
  }

  const wrapper = payload as ProxyWrapper;

  if (proxyWrapperStatus(wrapper) === undefined || !("body" in wrapper)) {
    return undefined;
  }

  return wrapper;
}

export function decodeProxyWrapperBody(wrapper: ProxyWrapper): Uint8Array {
  const body = wrapper.body;

  if (typeof body === "string") {
    return wrapper.bodyEncoding === "base64" ? base64ToBytes(body) : textToBytes(body);
  }

  if (body instanceof Uint8Array) {
    return body;
  }

  if (body instanceof ArrayBuffer) {
    return new Uint8Array(body);
  }

  if (body == null) {
    return new Uint8Array();
  }

  return textToBytes(typeof body === "string" ? body : JSON.stringify(body));
}

export function wrapperHeaders(wrapper: ProxyWrapper): Record<string, string> {
  if (wrapper.headers == null || typeof wrapper.headers !== "object") {
    return {};
  }

  const headers: Record<string, string> = {};

  for (const [key, value] of Object.entries(wrapper.headers as Record<string, unknown>)) {
    if (typeof value === "string") {
      headers[key.toLowerCase()] = value;
    }
  }

  return headers;
}

/*
 * Extract the upstream body from a proxy response without losing binary data.
 * A parsed JSON payload is only treated as a wrapper when it has a status and
 * a body; everything else is returned as the raw response bytes.
 */
export async function readProxyResponseBody(response: Response): Promise<{
  status: number;
  statusMessage: string;
  headers: Record<string, string>;
  body: Uint8Array;
  wrapper?: ProxyWrapper;
}> {
  const headers: Record<string, string> = {};

  response.headers.forEach((value, key) => {
    headers[key.toLowerCase()] = value;
  });

  const contentType = response.headers.get("content-type") ?? "";

  if (!contentType.toLowerCase().includes("application/json")) {
    return {
      status: response.status,
      statusMessage: response.statusText,
      headers,
      body: new Uint8Array(await response.arrayBuffer()),
    };
  }

  const text = await response.text();
  let parsed: unknown;

  try {
    parsed = JSON.parse(text);
  } catch {
    return {
      status: response.status,
      statusMessage: response.statusText,
      headers,
      body: textToBytes(text),
    };
  }

  const wrapper = asProxyWrapper(parsed);

  if (wrapper == null) {
    return {
      status: response.status,
      statusMessage: response.statusText,
      headers,
      body: textToBytes(text),
    };
  }

  return {
    status: proxyWrapperStatus(wrapper) ?? response.status,
    statusMessage: response.statusText,
    headers: { ...headers, ...wrapperHeaders(wrapper) },
    body: decodeProxyWrapperBody(wrapper),
    wrapper,
  };
}

export function errorMessageFor(status: number, body: string): string {
  const trimmed = body.trim();

  if (trimmed.length === 0) {
    return `The upstream endpoint returned HTTP ${status}.`;
  }

  try {
    const parsed = JSON.parse(trimmed) as {
      error?: { message?: unknown } | string;
      message?: unknown;
    };

    if (typeof parsed.error === "string") {
      return parsed.error;
    }

    if (typeof parsed.error?.message === "string") {
      return parsed.error.message;
    }

    if (typeof parsed.message === "string") {
      return parsed.message;
    }
  } catch {
    // Not JSON; use the raw body below.
  }

  return trimmed.length > 1000 ? `${trimmed.slice(0, 1000)}…` : trimmed;
}

/*
 * AI chat accepts both a raw OpenAI response and a `{ status, headers, body }`
 * wrapper. Return the unwrapped JSON payload.
 */
export function unwrapProxyPayload(payload: unknown): unknown {
  const wrapper = asProxyWrapper(payload);

  if (wrapper == null) {
    return payload;
  }

  const status = proxyWrapperStatus(wrapper) ?? 200;
  const bodyText = typeof wrapper.body === "string" ? wrapper.body : JSON.stringify(wrapper.body);

  if (status >= 400) {
    throw new Error(errorMessageFor(status, bodyText));
  }

  if (typeof wrapper.body === "string") {
    if (wrapper.bodyEncoding === "base64") {
      return new TextDecoder().decode(base64ToBytes(wrapper.body));
    }

    try {
      return JSON.parse(wrapper.body);
    } catch {
      return wrapper.body;
    }
  }

  return wrapper.body;
}
