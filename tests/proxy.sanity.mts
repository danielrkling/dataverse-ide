/*
 * Sanity checks for the shared pass-through proxy transport.
 *
 * Run: npx tsx tests/proxy.sanity.mts
 */
import { strict as assert } from "node:assert";

import { createProxyHttp } from "../src/extensions/proxy/http.ts";
import { installProxyFetch } from "../src/extensions/node-runtime/proxyFetch.ts";
import { readProxySettings } from "../src/extensions/proxy/settings.ts";
import {
  bytesToBase64,
  createProxiedFetch,
  detectBodyEncoding,
  proxyRequest,
  shouldProxyUrl,
} from "../src/extensions/proxy/service.ts";

const originalFetch = globalThis.fetch;

try {
  let captured:
    | {
        url: string;
        method: string;
        headers: Record<string, string>;
        body: string;
        bodyEncoding?: string;
      }
    | undefined;

  const responseBytes = new Uint8Array([0x00, 0xff, 0x10, 0x80, 0x7f]);

  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    captured = JSON.parse(String(init?.body));

    return new Response(responseBytes, {
      status: 200,
      headers: { "Content-Type": "application/x-git-upload-pack-result" },
    });
  }) as typeof fetch;

  const binaryBody = new Uint8Array([0x00, 0xff, 0x10, 0x80]);
  const http = createProxyHttp("https://proxy.example/forward");
  const response = await http.request({
    url: "https://github.com/example/repo.git/git-receive-pack",
    method: "POST",
    headers: { "content-type": "application/x-git-receive-pack-request" },
    body: (async function* () {
      yield binaryBody;
    })(),
  });

  assert.equal(captured?.url, "https://github.com/example/repo.git/git-receive-pack");
  assert.equal(captured?.method, "POST");
  assert.equal(captured?.bodyEncoding, "base64");
  assert.equal(captured?.body, bytesToBase64(binaryBody));
  assert.equal(captured?.headers["content-type"], "application/x-git-receive-pack-request");
  assert.equal(captured?.headers["content-length"], undefined);
  assert.equal(response.statusCode, 200);

  const chunks: Uint8Array[] = [];

  for await (const chunk of response.body ?? []) {
    chunks.push(chunk);
  }

  assert.deepEqual(
    chunks.flatMap((chunk) => Array.from(chunk)),
    Array.from(responseBytes),
  );

  assert.equal(detectBodyEncoding(new TextEncoder().encode("0000")), "utf-8");
  assert.equal(detectBodyEncoding(binaryBody), "base64");

  let textEnvelope: { body: string; bodyEncoding?: string } | undefined;

  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    textEnvelope = JSON.parse(String(init?.body));

    return new Response(
      JSON.stringify({
        status: 200,
        headers: { "content-type": "application/json" },
        body: '{"ok":true}',
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  }) as typeof fetch;

  const textResponse = await proxyRequest(
    "https://proxy.example/forward",
    "https://example.test/api",
    { method: "POST", body: '{"stream":false}' },
  );

  assert.equal(textEnvelope?.body, '{"stream":false}');
  assert.equal(textEnvelope?.bodyEncoding, undefined);

  const payload = (await textResponse.json()) as { status: number; body: string };

  assert.equal(payload.status, 200);
  assert.equal(payload.body, '{"ok":true}');

  /*
   * Generic opt-in wrapper: cross-origin requests are proxied, same-origin
   * and non-HTTP requests stay direct.
   */
  Object.defineProperty(globalThis, "location", {
    configurable: true,
    value: { origin: "https://ide.test" },
  });

  assert.equal(shouldProxyUrl("https://api.example.test/v4/user"), true);
  assert.equal(shouldProxyUrl("https://ide.test/api"), false);
  assert.equal(shouldProxyUrl("/api"), false);
  assert.equal(shouldProxyUrl("data:text/plain,hello"), false);

  const directCalls: string[] = [];
  const proxiedCalls: string[] = [];
  const proxied = createProxiedFetch("https://proxy.example/forward", {
    fetchImpl: (async (input: RequestInfo | URL) => {
      const url = String(input);

      if (url.startsWith("https://proxy.example/")) {
        proxiedCalls.push(url);
      } else {
        directCalls.push(url);
      }

      return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
    }) as typeof fetch,
  });

  await proxied("https://ide.test/api");
  await proxied("https://api.example.test/v4/user", { method: "GET" });

  assert.deepEqual(directCalls, ["https://ide.test/api"]);
  assert.deepEqual(proxiedCalls, ["https://proxy.example/forward"]);

  delete (globalThis as typeof globalThis & { location?: unknown }).location;

  /*
   * Node runtime guard: installing the proxied fetch must intercept global
   * fetch, and the proxy transport must call the original fetch, not itself.
   */
  let guardEnvelope: { url: string } | undefined;

  const mockFetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    guardEnvelope = JSON.parse(String(init?.body)) as { url: string };

    return new Response("{}", { status: 200 });
  }) as typeof fetch;

  globalThis.fetch = mockFetch;

  const guard = installProxyFetch("https://proxy.example/forward");

  await globalThis.fetch("https://api.example.test/value");

  assert.equal(guardEnvelope?.url, "https://api.example.test/value");

  guard.restore();
  assert.equal(globalThis.fetch, mockFetch);

  /*
   * Settings defaults: configuring a URL does not enable any consumer.
   */
  const values: Record<string, Record<string, unknown>> = {
    "dataverseIde.proxy": { proxyUrl: "https://proxy.example/forward" },
  };
  const mockVscode = {
    workspace: {
      getConfiguration: (section: string) => ({
        get: (key: string, fallback: unknown) => values[section]?.[key] ?? fallback,
      }),
    },
  } as unknown as Parameters<typeof readProxySettings>[0];

  const defaults = readProxySettings(mockVscode);
  assert.equal(defaults.proxyUrl, "https://proxy.example/forward");
  assert.equal(defaults.useForAiChat, false);
  assert.equal(defaults.useForGit, false);
  assert.equal(defaults.useForExtensions, false);
  assert.equal(defaults.useForNodeRuntime, false);

  values["dataverseIde.proxy"] = {
    proxyUrl: "https://proxy.example/forward",
    useForAiChat: true,
    useForGit: true,
    useForExtensions: true,
    useForNodeRuntime: true,
  };

  const enabled = readProxySettings(mockVscode);
  assert.equal(enabled.useForAiChat, true);
  assert.equal(enabled.useForGit, true);
  assert.equal(enabled.useForExtensions, true);
  assert.equal(enabled.useForNodeRuntime, true);

  values["dataverseIde.proxy"] = {};
  values["dataverseIde.ai-chat"] = { proxyUrl: "https://legacy.example/forward" };

  assert.equal(readProxySettings(mockVscode).proxyUrl, "https://legacy.example/forward");
} finally {
  globalThis.fetch = originalFetch;
}

console.info("proxy sanity checks passed.");
