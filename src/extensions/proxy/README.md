# Proxy

A shared **pass-through HTTP proxy** for Dataverse IDE. It provides one
configuration point for endpoints such as a Power Automate HTTP flow or an
Azure Function, and routes both AI chat and Git requests through it.

The proxy exists because the IDE runs entirely in the browser: providers that
do not allow CORS, or operations that must not expose credentials to the page,
need a server-side hop.

## Configuration

Set **`dataverseIde.proxy.proxyUrl`** in Settings (or `settings.json`) to the
browser-facing proxy endpoint:

```jsonc
{
  "dataverseIde.proxy.proxyUrl": "https://my-proxy.example/api/forward",
  "dataverseIde.proxy.useForAiChat": true,
  "dataverseIde.proxy.useForGit": true,
}
```

`proxyUrl` only configures the endpoint. Every consumer opts in separately,
so setting a proxy URL does not silently reroute every network call:

| Setting                                | Default | Effect                                                                |
| -------------------------------------- | ------- | --------------------------------------------------------------------- |
| `dataverseIde.proxy.useForAiChat`      | `false` | Send AI chat requests through the proxy (non-streaming responses).    |
| `dataverseIde.proxy.useForGit`         | `false` | Tunnel Git clone/fetch/pull/push and `Git: Sync` through the proxy.   |
| `dataverseIde.proxy.useForExtensions`  | `false` | Route `ExtensionContext.http` (GitLab REST today) through the proxy.  |
| `dataverseIde.proxy.useForNodeRuntime` | `false` | Route Node runtime user `fetch` and `http`/`https` through the proxy. |

Same-origin and non-HTTP URLs stay direct for the extension and Node runtime
opt-ins, and the Node runtime opt-in requires the `trusted` permission level
(network access).

The old `dataverseIde.ai-chat.proxyUrl` setting is still read as a fallback
when `dataverseIde.proxy.proxyUrl` is empty, so existing workspaces keep
their endpoint. Enable `useForAiChat` (and any other consumers) to start using
it. Move the value to the new section when convenient.

## Envelope

Requests are POSTed to the proxy as JSON:

```jsonc
{
  "url": "https://provider.example/v1/chat/completions",
  "method": "POST",
  "headers": {
    "content-type": "application/json",
    "authorization": "Bearer …",
  },
  "body": "{\"model\":\"…\",\"messages\":[…]}",
}
```

Headers controlled by the browser (`host`, `content-length`, `origin`,
`referer`, `connection`, `accept-encoding`) are removed before forwarding.

The proxy must return the upstream response body. A raw response works, and a
`{ status, headers, body }` wrapper is also accepted.

### Binary bodies

AI chat requests are UTF-8 JSON. Git requests are usually UTF-8 pkt-lines, but
push pack files are binary. When a Git body is not valid UTF-8, the envelope
adds:

```jsonc
{
  "body": "<base64>",
  "bodyEncoding": "base64",
}
```

A proxy flow that supports Git push should decode `bodyEncoding: "base64"`
before forwarding. Read-only Git operations (clone/fetch/pull) normally stay
UTF-8.

## Reuse from an extension

The transport modules have no VS Code dependency, so other extensions can reuse
them directly.

```ts
import { createProxyHttp } from "../proxy/http.js";
import { isProxyConfigured, readProxySettings } from "../proxy/settings.js";

const { proxyUrl, useForGit } = readProxySettings(vscode, workspaceRootUri);
const http = useForGit && isProxyConfigured(proxyUrl) ? createProxyHttp(proxyUrl) : undefined;

await git.clone({ fs, http: http ?? webHttp, dir, gitdir, url });
```

For a plain `fetch`-style hop (AI chat), use `createProxyFetch` from
`src/extensions/proxy/fetch.ts`. For a generic fetch that leaves same-origin
and non-HTTP URLs alone, use `createProxiedFetch`; this is what
`ExtensionContext.http` and the Node runtime opt-ins use.

The Node runtime installs `createProxiedFetch` as `globalThis.fetch` for the
duration of a run (when `dataverseIde.proxy.useForNodeRuntime` is on and the
permission level allows network access), so both user `fetch` and the
`http`/`https` shims are covered.

## Test

Run **Proxy: Test Endpoint** and enter a URL. The command sends a GET through
the configured proxy and reports the status code. Details are written to
**Output → Dataverse IDE: proxy**.

## Power Automate notes

A Power Automate flow with a **When an HTTP request is received** trigger is
not a browser-facing proxy on its own:

- the trigger does not return CORS headers, so browsers block direct calls;
- a synchronous **Response** action must finish within 120 seconds;
- the trigger URL contains a SAS signature that should not be exposed in the
  browser.

Put an Azure Function, API Management, or another server-side proxy in front
for CORS/auth, and have that call the flow or the upstream provider directly.
AI chat also requires the response to be non-streaming (`stream: false`).
