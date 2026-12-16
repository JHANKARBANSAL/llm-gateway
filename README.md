# llm-gateway

A small OpenAI-style LLM gateway in Node.js + Express + SQLite.

It sits between apps and an AI provider. Apps call the gateway with a virtual key (`gw_...`). The gateway checks the key's budget, calls the provider, and logs the usage. The provider key stays only on the server.

No API key is needed to run it or test it: the built-in mock provider answers every call.

- Design choices and tradeoffs: [`DECISIONS.md`](DECISIONS.md)
- How AI was used and how the code was checked: [`AI-LOG.md`](AI-LOG.md)

## Contents

1. [What it does](#1-what-it-does)
2. [Quick start](#2-quick-start)
3. [How a request flows](#3-how-a-request-flows)
4. [Configuration](#4-configuration)
5. [API](#5-api)
6. [Curl walkthrough](#6-curl-walkthrough)
7. [Errors](#7-errors)
8. [Providers and fallback](#8-providers-and-fallback)
9. [Website](#9-website)
10. [Deploy](#10-deploy)
11. [Project layout](#11-project-layout)

## 1. What it does

- Gives each caller a virtual key (`gw_...`). Only a SHA-256 hash is stored.
- Enforces a per-key budget in USD. Over budget, it blocks the call with HTTP 402.
- Saves every request (key, model, tokens in/out, cost, time) in SQLite.
- Returns the reply in the OpenAI chat shape.
- Calls the mock provider by default. If a real OpenAI-compatible provider is set in env, it tries that first and falls back to mock on error or timeout.

## 2. Quick start

Needs Node.js 22.5 or newer (it uses the built-in `node:sqlite` module). Node 24 is recommended.

```bash
cd llm-gateway
npm install
cp .env.example .env      # then edit ADMIN_TOKEN in .env
npm start                 # http://127.0.0.1:3000
```

If port 3000 is busy: `PORT=3010 npm start`.

## 3. How a request flows

```
Client -> Gateway -> Auth -> Budget reserve -> Provider -> Usage finalize -> Response
```

| Step | Where | What happens |
| --- | --- | --- |
| 1 | `app.js` | Validate the body: `messages`, `max_tokens`, `stream: false`. Bad body -> 400. |
| 2 | `app.js` (`callerAuth`) | Hash the key and look it up. Missing or unknown -> 401. |
| 3 | `db.js` (`reserve`) | In one write transaction: check budget, insert a `pending` row holding the worst-case cost. Over budget -> 402. |
| 4 | `providers.js` (`providerChain`) | Call the real provider if set, then mock. Each call has a timeout. All fail -> 502, hold released. |
| 5 | `db.js` (`finalizeUsage`) | Replace the hold with real tokens and real cost, status `ok`. |
| 6 | `app.js` | Return OpenAI-shaped JSON plus a `gateway` summary. |

See `DECISIONS.md` for the full left-to-right diagram and the failure paths.

## 4. Configuration

All config comes from env vars. Real env values win over `.env`. `.env` is ignored by git; `.env.example` lists every var.

**Server and admin**

| Var | Default | What it does |
| --- | --- | --- |
| `PORT` | `3000` | HTTP port. Most hosts set this. |
| `HOST` | `127.0.0.1` | Bind address. Keep the default locally. Set `0.0.0.0` on a host. |
| `DB_PATH` | `gateway.db` | SQLite file path. |
| `ADMIN_TOKEN` | empty | Required in the `x-admin-token` header for `/admin/*`. If empty, admin routes return 503. |

**Provider**

| Var | Default | What it does |
| --- | --- | --- |
| `LLM_BASE_URL` | empty | Real provider base URL, e.g. `https://api.openai.com/v1`. |
| `LLM_API_KEY` | empty | Real provider key. Server-side only. |
| `LLM_MODEL` | `gpt-4o-mini` | Model used when the caller sends `"mock-model"` or no model. |

The real provider is used only when **both** `LLM_BASE_URL` and `LLM_API_KEY` are set. Otherwise the chain is `[mock]`.

**Prices** (USD per 1M tokens) and **limits**

| Var | Default | What it does |
| --- | --- | --- |
| `MOCK_INPUT_PRICE_PER_1M` | `0.10` | Mock input price. Not real. |
| `MOCK_OUTPUT_PRICE_PER_1M` | `0.30` | Mock output price. Not real. |
| `LLM_INPUT_PRICE_PER_1M` | `0.15` | Real provider input price. |
| `LLM_OUTPUT_PRICE_PER_1M` | `0.60` | Real provider output price. |
| `PROVIDER_TIMEOUT_MS` | `15000` | Timeout for one provider call. |
| `DEFAULT_MAX_TOKENS` | `256` | Output limit when the caller sends no `max_tokens`. |
| `MAX_TOKENS_LIMIT` | `2048` | Largest `max_tokens` the gateway accepts. |
| `STALE_PENDING_MS` | `60000` | Age at which a `pending` row is treated as left by a crash and released (cost 0). The wait is at least twice `PROVIDER_TIMEOUT_MS`. |

## 5. API

| Method | Path | Auth | Purpose |
| --- | --- | --- | --- |
| `GET` | `/health` | none | Liveness check. |
| `POST` | `/admin/keys` | `x-admin-token` | Create a virtual key with a budget. Returns the key once. |
| `POST` | `/v1/chat/completions` | `Authorization: Bearer gw_...` | Proxy a chat request. Non-streaming only. |
| `GET` | `/admin/usage?key=...` | `x-admin-token` | Spend and request log for one key. `key` is the raw key or the numeric key id. |

## 6. Curl walkthrough

```bash
BASE=http://127.0.0.1:3000
ADMIN=change-me-admin-token        # must match ADMIN_TOKEN in .env
```

### Step 1: create a key

```bash
curl -s -X POST $BASE/admin/keys \
  -H "x-admin-token: $ADMIN" \
  -H "content-type: application/json" \
  -d '{"name":"demo","budgetUsd":0.0001}'
```

Response (the full key appears only here; the server stores its hash):

```json
{"id":1,"name":"demo","key":"gw_...","keyPrefix":"gw_...","budgetUsd":0.0001,"createdAt":"..."}
```

Save it:

```bash
KEY=gw_...   # paste the key from the response
```

### Step 2: send a chat request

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

### Step 3: hit the budget limit

The budget is checked before the call. The gateway reserves the worst-case cost: the prompt estimate plus `max_tokens` output tokens. So a key with a small balance can get 402 even when the real cost would fit. That is on purpose (see `DECISIONS.md`).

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

### Step 4: check usage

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

Running against a deployed host? Replace `BASE` with the service URL. Set `HOST=0.0.0.0` on the host.

## 7. Errors

| Status | When |
| --- | --- |
| `400` | Bad JSON, bad `messages`, bad `max_tokens`, or `stream: true`. |
| `401` | Missing or unknown gateway key, missing or wrong admin token. |
| `402` | Budget exceeded. Includes `spentUsd`, `budgetUsd`, `reservedUsd`. |
| `404` | Unknown key in `/admin/usage`, or unknown route. |
| `502` | Every provider in the chain failed. The hold is released (cost 0). |
| `503` | `ADMIN_TOKEN` is not set on the server. |

## 8. Providers and fallback

Chain:

- No real provider set: `[mock]`.
- `LLM_BASE_URL` and `LLM_API_KEY` set: `[openai-compatible, mock]`.

On a provider error or timeout (`PROVIDER_TIMEOUT_MS`), the gateway moves to the next provider. When fallback is used, the response has header `x-gateway-fallback: true`, body field `provider: "mock"`, and `gateway.fallbackErrors`. If every provider fails, the gateway returns `502` and does not charge the key.

## 9. Website

The gateway serves a small web page at `/` (`http://127.0.0.1:3000/`). It is plain HTML, CSS, and JavaScript in `public/`, served with `express.static`. There is no build step and no new dependency.

It has three panels:

1. **Create a key**: type the admin token and a budget. The key is shown once and filled into the other panels.
2. **Chat**: type a message, pick a model, and send. The reply shows provider, tokens, cost, and budget.
3. **Usage**: type a key (or key id) and see spend, remaining budget, and the request table.

The admin token and keys stay in the browser tab's `sessionStorage` and are sent only to this server. The page calls the same API as the curl examples. It is a demo front end: do not put an admin token on a public page you do not control.

## 10. Deploy

Any host that runs a long-lived Node process and gives a persistent disk can run this. Example: Render (web service + disk).

**Do not use a serverless host** such as Vercel, Netlify Functions, or Cloudflare Workers. This app keeps its data in a SQLite file and reserves budget in one long-lived process. A serverless host has a read-only filesystem (only `/tmp` is writable), does not share that file between instances, and does not keep it after the function stops. The deploy looks successful, but the first request fails with `500 FUNCTION_INVOCATION_FAILED`, and any data written would be lost.

Render steps:

1. Push the repo to GitHub.
2. Render -> **New -> Web Service** -> connect the repo.
3. Build command: `npm install`. Start command: `npm start`.
4. Use an instance type that supports a persistent disk (for example Starter).
5. Add a disk: name `gateway-data`, mount path `/data`, size 1 GB.
6. Set env vars:
   - `HOST` = `0.0.0.0`
   - `DB_PATH` = `/data/gateway.db`
   - `ADMIN_TOKEN` = a long random string
   - Optional: `LLM_BASE_URL`, `LLM_API_KEY` (real provider). With no `LLM_*` vars, the live service uses the mock provider.
7. Node version: `>=22.5` is needed (`node:sqlite`). Node 24 is recommended.
8. Open the `https://...onrender.com` URL and run the curl walkthrough with `BASE` set to that URL.

Never put secrets in the repo. Set them in the host dashboard.

## 11. Project layout

```
src/
  server.js     start the listener, run stale-hold cleanup
  config.js     read env and .env
  app.js        routes, auth, chat flow
  db.js         SQLite tables and queries
  providers.js  mock + real provider, fallback chain, cost math
public/         small static demo page (index.html, style.css, app.js)
README.md       this file
DECISIONS.md    design choices and tradeoffs
AI-LOG.md       how AI was used and how the code was checked
.env.example    all env vars with safe placeholder values
```
