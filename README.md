# llm-gateway

A small OpenAI-style LLM gateway in Node.js + Express + SQLite.

It does four things:

- Gives each caller a virtual API key (`gw_...`). The real provider key stays on the server.
- Enforces a per-key budget in USD. Over the budget, it blocks the call with HTTP 402.
- Saves every request (key, model, tokens in/out, cost, time) in SQLite.
- Calls the built-in mock provider by default. If a real OpenAI-compatible provider is set in env, it calls that first and falls back to mock on error or timeout.

No API key is needed to run or test it. See `DECISIONS.md` for the design choices and `AI-LOG.md` for how it was built and checked.

## Setup

Needs Node.js 22.5 or newer (it uses the built-in `node:sqlite` module). Node 24 is recommended.

```bash
cd llm-gateway
npm install
cp .env.example .env      # then edit ADMIN_TOKEN in .env
npm start                 # http://127.0.0.1:3000
```

If port 3000 is in use, start on another port: `PORT=3010 npm start`.

## Env vars

All config comes from env vars. Real env values win over `.env`. `.env` is ignored by git.

| Var | Default | What it does |
| --- | --- | --- |
| `PORT` | `3000` | HTTP port. Most hosts set this. |
| `HOST` | `127.0.0.1` | Bind address. Keep the default locally. Set `0.0.0.0` on a host. |
| `DB_PATH` | `gateway.db` | SQLite file path. |
| `ADMIN_TOKEN` | empty | Required in the `x-admin-token` header for `/admin/*`. If empty, admin endpoints return 503. |
| `MOCK_INPUT_PRICE_PER_1M` | `0.10` | Mock price, USD per 1M input tokens. Not real. |
| `MOCK_OUTPUT_PRICE_PER_1M` | `0.30` | Mock price, USD per 1M output tokens. Not real. |
| `LLM_BASE_URL` | empty | Real provider base URL, e.g. `https://api.openai.com/v1`. |
| `LLM_API_KEY` | empty | Real provider key. Server-side only. |
| `LLM_MODEL` | `gpt-4o-mini` | Model used when the caller sends `"mock-model"` or no model. |
| `LLM_INPUT_PRICE_PER_1M` | `0.15` | Real provider input price, USD per 1M tokens. |
| `LLM_OUTPUT_PRICE_PER_1M` | `0.60` | Real provider output price, USD per 1M tokens. |
| `PROVIDER_TIMEOUT_MS` | `15000` | Timeout for one provider call. |
| `STALE_PENDING_MS` | `60000` | Age at which a `pending` usage row is treated as left by a crash and released (cost 0). The effective wait is at least twice `PROVIDER_TIMEOUT_MS`. |
| `DEFAULT_MAX_TOKENS` | `256` | Output limit when the caller does not send `max_tokens`. |
| `MAX_TOKENS_LIMIT` | `2048` | Largest `max_tokens` the gateway accepts. |

The real provider is used only when **both** `LLM_BASE_URL` and `LLM_API_KEY` are set. Otherwise the provider chain is just `[mock]`.

## API

| Method | Path | Auth | Purpose |
| --- | --- | --- | --- |
| `GET` | `/health` | none | Liveness check. |
| `POST` | `/admin/keys` | `x-admin-token` | Create a virtual key with a budget. Returns the key once. |
| `POST` | `/v1/chat/completions` | `Authorization: Bearer gw_...` | Proxy a chat request. Non-streaming only. |
| `GET` | `/admin/usage?key=...` | `x-admin-token` | Spend and request log for one key. `key` can be the raw key or the numeric key id. |

## Curl examples

Set these first:

```bash
BASE=http://127.0.0.1:3000
ADMIN=change-me-admin-token        # must match ADMIN_TOKEN in .env
```

### 1. Create a key

```bash
curl -s -X POST $BASE/admin/keys \
  -H "x-admin-token: $ADMIN" \
  -H "content-type: application/json" \
  -d '{"name":"demo","budgetUsd":0.0001}'
```

Response (the key is shown only here; the server stores its hash):

```json
{"id":1,"name":"demo","key":"gw_...","keyPrefix":"gw_...","budgetUsd":0.0001,"createdAt":"..."}
```

Save the key:

```bash
KEY=gw_...   # paste the key from the response
```

### 2. Make a call

```bash
curl -s $BASE/v1/chat/completions \
  -H "Authorization: Bearer $KEY" \
  -H "content-type: application/json" \
  -d '{"model":"mock-model","messages":[{"role":"user","content":"Hello gateway"}]}'
```

Response:

```json
{
  "id": "chatcmpl-...",
  "object": "chat.completion",
  "model": "mock-model",
  "provider": "mock",
  "choices": [{"index": 0, "message": {"role": "assistant", "content": "[mock] You said: \"Hello gateway\". ..."}, "finish_reason": "stop"}],
  "usage": {"prompt_tokens": 8, "completion_tokens": 26, "total_tokens": 34},
  "gateway": {"usedFallback": false, "costUsd": 0.0000086, "budgetUsd": 0.0001, "spentUsd": 0.0000086}
}
```

### 3. Hit the budget limit

The budget is checked before the call. The gateway reserves the worst-case cost:
the prompt estimate plus `max_tokens` output tokens. So a call that could fit in
theory can still be rejected when the remaining budget is smaller than that
worst case. That is on purpose (see `DECISIONS.md`).

Create a key with a tiny budget and call it in a loop:

```bash
curl -s -X POST $BASE/admin/keys \
  -H "x-admin-token: $ADMIN" \
  -H "content-type: application/json" \
  -d '{"name":"cap-test","budgetUsd":0.0001}'
KEY=gw_...   # paste the new key

for i in $(seq 1 12); do
  code=$(curl -s -o /tmp/gw_out.json -w "%{http_code}" $BASE/v1/chat/completions \
    -H "Authorization: Bearer $KEY" \
    -H "content-type: application/json" \
    -d '{"messages":[{"role":"user","content":"Count me"}],"max_tokens":64}')
  echo "call $i -> $code"
  if [ "$code" != "200" ]; then cat /tmp/gw_out.json; echo; break; fi
done
```

Tested result: calls 1 to 10 return `200`. Call 11 returns `402`:

```json
{"error":{"message":"Budget exceeded for this key. Spent $0.000081 of $0.000100; this request needs up to $0.000020 available.","type":"budget_exceeded","spentUsd":0.000081,"budgetUsd":0.0001,"reservedUsd":0.0000198}}
```

### 4. Check usage

```bash
curl -s "$BASE/admin/usage?key=$KEY" -H "x-admin-token: $ADMIN"
```

Response:

```json
{
  "key": {"id": 2, "name": "cap-test", "keyPrefix": "gw_...", "budgetUsd": 0.0001, "spentUsd": 0.000081, "remainingUsd": 0.000019, "createdAt": "..."},
  "requestCount": 10,
  "requests": [
    {"id": 1, "model": "default", "provider": "mock", "status": "ok", "promptTokens": 7, "completionTokens": 26, "totalTokens": 33, "costUsd": 0.0000085, "createdAt": "..."}
  ]
}
```

## Error codes

| Status | When |
| --- | --- |
| `400` | Bad JSON, bad `messages`, bad `max_tokens`, or `stream: true`. |
| `401` | Missing or unknown gateway key, missing or wrong admin token. |
| `402` | Budget exceeded. Includes `spentUsd`, `budgetUsd`, `reservedUsd`. |
| `404` | Unknown key in `/admin/usage`, or unknown route. |
| `502` | Every provider in the chain failed. The reservation is released (cost 0). |
| `503` | `ADMIN_TOKEN` is not set on the server. |

## Provider chain

- No real provider set: `[mock]`.
- `LLM_BASE_URL` and `LLM_API_KEY` set: `[openai-compatible, mock]`.

On a provider error or timeout (`PROVIDER_TIMEOUT_MS`), the gateway moves to the next
provider in the chain. When fallback is used, the response has header
`x-gateway-fallback: true`, body field `provider: "mock"`, and `gateway.fallbackErrors`.
If every provider fails, the gateway returns `502` and does not charge the key.

## Website

The gateway also serves a small web page at `/` (open `http://127.0.0.1:3000/` after `npm start`). It is plain HTML, CSS and JavaScript in `public/`, served by Express with `express.static`. There is no build step and no new dependency.

The page has three panels:

1. **Create a key**: type the admin token and a budget, then create a key. The key is shown once and filled into the other panels.
2. **Chat**: type a message, pick a model, and send. The reply shows the provider, token counts, cost and budget.
3. **Usage**: type a key (or key id) and see spend, remaining budget and the request table.

The admin token and keys stay in the browser tab's `sessionStorage` and are sent only to this server. The page calls the same API as the curl examples. It is a demo front end: do not put an admin token on a public page you do not control.

## Deploy

Any host that runs a long-lived Node process and gives a persistent disk can run this. Example: Render (web service + disk).

**Do not use a serverless host** such as Vercel, Netlify Functions, or Cloudflare Workers. This app keeps its data in a SQLite file and reserves budget in one long-lived process. A serverless host has a read-only filesystem (only `/tmp` is writable), does not share that file between instances, and does not keep it after the function stops. The deploy looks successful, but the first request fails with `500 FUNCTION_INVOCATION_FAILED`, and any data written would be lost.

- **Build command**: `npm install`
- **Start command**: `npm start`
- **Port**: the app reads `PORT`. Do not hard-code a port. On Render, set the same value as the service port if the dashboard asks for one, or leave it to the host.
- **Bind address**: set `HOST=0.0.0.0`. Locally the default is `127.0.0.1`, which a host cannot reach.
- **Persistent disk**: SQLite is a file. Mount a disk (for example at `/data`) and set `DB_PATH=/data/gateway.db`. Without a disk, the database is lost on every deploy or restart.
- **Env vars** (set in the host dashboard, never in the repo):
  - `ADMIN_TOKEN` — a long random string. Required, or all `/admin/*` routes return 503.
  - `LLM_BASE_URL` — optional, e.g. `https://api.openai.com/v1`.
  - `LLM_API_KEY` — optional, the provider key. Only used when `LLM_BASE_URL` is also set.
- **Node version**: `>=22.5` is needed (`node:sqlite`). Node 24 is recommended.

With no `LLM_*` vars set, the live service uses the mock provider and needs no API key.
