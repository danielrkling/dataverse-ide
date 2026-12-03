# AI Chat

Dataverse IDE ships its own chat harness instead of using the VS Code Chat
service. The **AI Chat** extension provides:

- a **sidebar view** and a **full editor tab** that show the same conversation;
- an agent loop powered by TanStack AI, with workspace tools (`read_file`,
  `read_files`, `write_file`, `edit_file`, `apply_patch`, `list_directory`,
  `create_directory`, `delete_file`, `move_file`, `get_file_info`,
  `find_files`, `search_files`, `open_file`);
- token-aware tool results, `.gitignore` filtering, and context compaction;
- Markdown rendering with TanStack Markdown and syntax highlighting with
  TanStack Highlight;
- chat history stored in the shared `dataverse-ide` IndexedDB database;
- commands and settings for the endpoint, model, and API key.

No Copilot sign-in, chat session, or language-model provider is involved.

## Open the chat

- **Ctrl+Alt+I** opens the sidebar view (`AI Chat: Open Chat`).
- **Ctrl+Alt+Shift+I** opens the full editor tab
  (`AI Chat: Open Chat in Editor`).
- The **Dataverse AI** status-bar item and the AI Chat activity-bar icon open
  the sidebar.
- The **⧉** button in the chat header opens the same conversation in an editor
  tab.

Both surfaces subscribe to the same conversation, so they mirror each other.
**＋** starts a new chat; **☰** opens saved chat history.

## Configure an endpoint

The extension works with services that expose an OpenAI-compatible
`/chat/completions` API:

| Service      | Base URL                                                              |
| ------------ | --------------------------------------------------------------------- |
| OpenRouter   | `https://openrouter.ai/api/v1`                                        |
| Groq         | `https://api.groq.com/openai/v1`                                      |
| Ollama       | `http://localhost:11434/v1`                                           |
| LM Studio    | `http://localhost:1234/v1`                                            |
| Azure OpenAI | `https://<resource>.openai.azure.com/openai/deployments/<deployment>` |

1. Click **⚙** in the chat header (or run **AI Chat: Set API Key**).
2. Set **API base URL** and **Model**.
3. Click **Set API Key** and paste the key. It is stored in the browser's
   secret storage (the shared `dataverse-ide` IndexedDB database, unencrypted),
   not in workspace settings. Use **AI Chat: Clear API Key** on shared machines.
4. Start typing.

The model setting accepts a comma-separated list; the first entry is used.

### Azure OpenAI

Set **Azure API version** (for example `2024-10-21`) and use the deployment URL
as the base URL. With a version set, the key is sent in the `api-key` header
instead of `Authorization: Bearer`.

### Local endpoints

Local endpoints (localhost, `127.0.0.1`, `*.local`) do not prompt for an API
key. For Ollama, allow the IDE origin via `OLLAMA_ORIGINS` if browser requests
are rejected.

## CORS

The IDE runs entirely in the browser, so the endpoint must allow CORS from the
IDE's origin. Most major providers now do. If `fetch` fails with a CORS/network
error, point **API base URL** at a CORS-enabled gateway or your own proxy.

A browser context also means the API key is visible to the user. For a shared
deployment, proxy requests through a backend that holds the key; for per-user
BYOK setups, direct browser calls are reasonable.

### OpenCode Go

OpenCode Go's inference endpoints (`https://opencode.ai/inference/go/...`)
currently do not answer CORS preflight requests for chat/completions, even
though the `/models` endpoints do. Direct browser use is therefore blocked.
Point **API base URL** at your own proxy that forwards to
`https://opencode.ai/inference/go/openai/v1` (and preserves the
`x-opencode-session` header) if you want to use a Go subscription here.

### Power Automate

A Power Automate flow with a **When an HTTP request is received** trigger is not
a browser-facing proxy on its own:

- the trigger does not return CORS headers, so browsers block direct calls;
- a synchronous **Response** action must finish within 120 seconds;
- the trigger URL contains a SAS signature that should not be exposed in the
  browser;
- there is no SSE streaming, so the flow must force `stream: false` and return
  the provider's JSON response with `Content-Type: application/json`.

Put an Azure Function, API Management, or another server-side proxy in front for
CORS/auth, and have that call the flow or the provider directly.

Set **`dataverseIde.proxy.proxyUrl`** to the browser-facing endpoint and enable
**`dataverseIde.proxy.useForAiChat`**. The proxy is shared with the Git
extension; see the **Dataverse IDE Proxy** extension README for the envelope,
binary-body handling, and Power Automate caveats. The old
`dataverseIde.ai-chat.proxyUrl` setting is still read as a fallback for the URL.

The extension sends:

```jsonc
{
  "url": "https://provider.example/v1/chat/completions",
  "method": "POST",
  "headers": {
    "content-type": "application/json",
    "authorization": "Bearer …",
  },
  "body": "{\"model\":\"…\",\"messages\":[…],\"stream\":false}",
}
```

The proxy must forward that request and return the upstream JSON with
`Content-Type: application/json`. Both a raw OpenAI response and a
`{ status, headers, body }` wrapper are accepted. When a proxy is configured,
responses are non-streaming.

## Workspace tools

**Enable workspace tools** is on by default. The agent can call:

- `read_file` — read a UTF-8 text file; `startLine`/`endLine` read only a
  section of a large file
- `read_files` — read several files in one call (up to 20 files), optionally
  reading the same line range from each
- `write_file` — create or replace a UTF-8 text file, creating parent folders
- `edit_file` — replace an exact span of text in an existing file; the
  whitespace-tolerant fallback handles small indentation differences, and
  `replaceAll` replaces every exact occurrence
- `apply_patch` — apply a unified diff to an existing file
- `list_directory` — list a workspace directory; `recursive: true` returns every
  nested path in one call, and `includeIgnored: true` descends into
  `node_modules`, `.git`, `_git`, `dist`, and similar folders
- `create_directory` — create a folder and missing parents
- `delete_file` — delete a file, or a folder with `recursive: true`
- `move_file` — move or rename a file or folder
- `get_file_info` — type, size, and modified time
- `find_files` — find files and folders by name or glob (`App.tsx`,
  `*.css`, `**/*.tsx`)
- `search_files` — substring or regular-expression content search with line
  numbers; plain-text queries also return path matches
- `open_file` — open a file in the editor and jump to a line

Paths are relative to the workspace root and cannot escape it. **Confirm file
writes** asks before a tool writes, edits, patches, moves, or deletes anything.
**Max agent steps** bounds the model/tool loop (minimum 1, no fixed upper limit;
the daily and per-minute guards stop runaway runs). Tool cards appear as each
call starts, stream their arguments, and then show the result. If the agent
repeats the exact same tool call a third time, the run stops with an explanation
instead of burning the rest of the step budget. `read_file` also reports the
actual clipped line range and a `nextStartLine` when more of the file remains.

The tools operate on the IDE's mounted workspace (OPFS or File System Access),
not on a Node `workspace/` directory. Tool results are clipped by token budget,
large files should be read with `read_file` line ranges, and `search_files` /
`find_files` / `list_directory` respect `.gitignore` unless `includeIgnored` is
set. The tool loop streams, so text and tool calls appear as the model produces
them; a configured pass-through proxy remains non-streaming.

## Chats and history

Every conversation is saved to IndexedDB in the shared `dataverse-ide`
database, under the `chats` object store, scoped to the workspace root. The most
recent conversation is restored on reload. **☰** lists saved chats for the
current workspace; click one to load it into both surfaces, or **✕** to delete
it. Chats are persisted after each turn, so closing the tab does not lose them.

## Context

With **Include active editor** enabled, each request includes the active file
(only the selection, when there is one). **Max context characters** caps that
editor context. Set it to `0` to send only the conversation and the prompt.

**Max context tokens** is the approximate input budget for the whole agent
request. When the history plus tool results would exceed it, TanStack AI's
compaction middleware clears old tool output first, then evicts the oldest
turns. Raise it for a large-context model; lower it for a small local model.
The full saved transcript is never rewritten.

## Token and request budgets

The agent enforces client-side guardrails before each model call:

- **Daily token budget** (default 5,000,000) — stops starting new calls when
  the provider-reported total for today reaches the budget.
- **Tokens per minute** (default 500,000) — waits briefly or refuses a call
  when the rolling one-minute total would exceed the limit.
- **Requests per minute** (default 120) — one model call counts as one
  request; each tool step is another request.
- **Max run tokens** (default 300,000) — caps the total billed tokens for one
  chat request, across all model calls and tool steps.
- **Max context tokens** (default 30,000) — compaction budget per model call.

The counters are stored in browser storage, reset at local midnight, and are
shared by tabs in the same browser profile. They are a guardrail, not a billing
ledger: the provider dashboard remains the source of truth, and a shared API key
across browsers/users needs server-side accounting. **AI Chat: Diagnose** shows
today's total, the last-minute totals, and the per-run budget.

For a 5M/day budget, `maxRunTokens` is the main dial: 300k allows roughly 16
full-budget runs per day; 150k allows roughly 33, and 100k roughly 50. Keep
tool results small and let compaction clear old tool output rather than
re-reading the same files.

**Environment context** (`dataverseIde.ai-chat.environmentContext`) is an
optional free-form description of the project the agent is working in, for
example:

```text
React + Vite web resource. Source in src/, builds to dist/.
Uses Tailwind; do not edit node_modules. Deployment target: Dataverse.
```

It is appended to the system prompt together with the workspace root URI, so
the agent does not have to spend tool calls discovering the layout. This is
per-window configuration (put it in workspace settings to keep it with the
project).

## Rendering

Chat Markdown is rendered with TanStack Markdown, and fenced code blocks are
syntax-highlighted with TanStack Highlight (TypeScript, JavaScript, TSX/JSX,
JSON, HTML, CSS, shell, C#, PowerShell, SQL, YAML, and Markdown). Raw HTML from
the model is escaped, executable URLs are removed, and the final HTML still
passes through DOMPurify.

## Commands

- **AI Chat: Open Chat** (`Ctrl+Alt+I`)
- **AI Chat: Open Chat in Editor** (`Ctrl+Alt+Shift+I`)
- **AI Chat: New Chat**
- **AI Chat: Set API Key**
- **AI Chat: Clear API Key**
- **AI Chat: Diagnose**
- **AI Chat: Test Connection**

## Troubleshooting

- **The chat view is missing** — the extension did not activate. Reload the
  window/hard-refresh, check that **Dataverse IDE AI Chat** is enabled under
  Extensions, and inspect the output channel **Dataverse IDE: ai-chat**.
- **`npm run serve` / built app** — that script serves `dist/`, not the live
  source. Run `npm run build`, restart the server, and hard-refresh. The PWA
  service worker can keep serving an old `index.html`; unregister it in
  DevTools → Application → Service Workers, then reload.
- **Diagnostics** — run **AI Chat: Diagnose**. It reports the active session,
  saved-chat count, model, host (not the full endpoint or proxy URL), API-key
  presence, and tool settings. **Test Connection** sends a small request
  through the configured endpoint/proxy without touching the chat transcript.
- **No response / network error** — check the output channel for
  `[ai-chat] Request received`, `[ai-chat] POST …`, and the endpoint error. The
  header shows the model currently in use.
- **A write or delete was blocked** — confirmation dialogs are modal. Approve
  the tool call, or turn off **Confirm file writes** in settings.
- **After deploying to Dataverse** — rebuild and redeploy the web resource; the
  extension is a separate lazy chunk in the build output.

## Limitations

- Responses and tool calls stream unless a pass-through proxy is configured.
  Power Automate proxies are non-streaming and are replayed after the response
  completes.
- There is no image input or inline diff preview. Failed requests surface the
  endpoint's error message in the transcript; rate-limited requests are retried
  automatically.
- History is scoped per workspace root and is not synced across browsers.
- `read_file` still rejects files larger than 256 KB, even when a line range is
  requested. Use `search_files` or read a smaller file.
