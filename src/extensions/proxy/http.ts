import type { GitHttpRequest, GitHttpResponse, HttpClient } from "isomorphic-git";

import { detectBodyEncoding, proxyRequest, readProxyResponseBody } from "./service.js";

/*
 * isomorphic-git HTTP transport that tunnels the smart Git protocol through
 * the same pass-through proxy used by AI chat. Text bodies are sent as UTF-8;
 * binary payloads (push pack files) are automatically base64-encoded and
 * flagged with `bodyEncoding: "base64"` in the envelope.
 *
 * The proxy should return the upstream response body unchanged. A
 * `{ status, headers, body }` wrapper is also understood.
 */

async function collectBody(
  body: AsyncIterableIterator<Uint8Array> | undefined,
): Promise<Uint8Array> {
  if (body == null) {
    return new Uint8Array();
  }

  const chunks: Uint8Array[] = [];
  let size = 0;

  for await (const chunk of body) {
    chunks.push(chunk);
    size += chunk.byteLength;
  }

  const result = new Uint8Array(size);
  let offset = 0;

  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.byteLength;
  }

  return result;
}

function bodyIterator(bytes: Uint8Array): AsyncIterableIterator<Uint8Array> {
  let done = false;

  return {
    async next(): Promise<IteratorResult<Uint8Array>> {
      if (done) {
        return { done: true, value: undefined };
      }

      done = true;
      return { done: false, value: bytes };
    },

    async return(): Promise<IteratorResult<Uint8Array>> {
      done = true;
      return { done: true, value: undefined };
    },

    [Symbol.asyncIterator]() {
      return this;
    },
  };
}

export function createProxyHttp(proxyUrl: string): HttpClient {
  const trimmed = proxyUrl.trim();

  return {
    async request(request: GitHttpRequest): Promise<GitHttpResponse> {
      const body = await collectBody(request.body);
      const method = request.method ?? "GET";
      const response = await proxyRequest(
        trimmed,
        request.url,
        {
          method,
          headers: request.headers,
          body: body.byteLength > 0 ? (body as unknown as BodyInit) : undefined,
          signal: request.signal,
        },
        detectBodyEncoding(body),
      );
      const result = await readProxyResponseBody(response);

      return {
        url: request.url,
        method,
        headers: result.headers,
        body: bodyIterator(result.body),
        statusCode: result.status,
        statusMessage: result.statusMessage,
      };
    },
  };
}
