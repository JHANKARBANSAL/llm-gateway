# Decisions

## What this is

A small LLM gateway on Node.js + Express with a SQLite file datastore. Callers use gateway-issued keys (`gw_...`), not the provider key. Each key has a USD budget that is checked and reserved before the provider call, and over-budget calls get HTTP 402. Every request is saved as a usage row. The default provider is a built-in mock, and a real OpenAI-compatible adapter is added ahead of it when its env vars are set. The whole service runs with zero API keys.

## Request lifecycle

Left to right: one `POST /v1/chat/completions` request.

```
CLIENT                        GATEWAY (src/app.js)          SQLITE (src/db.js)               PROVIDER (src/providers.js)
    │                         │                             │                                │
    │ 1 POST /v1/chat/completions
    │   Authorization: Bearer gw_...
    ├─────────────────────────►│                             │                                │
    │                         │ 2 validate body             │                                │
    │                         │ 3 auth: hash key            │                                │
    │                         ├────────────────────────────►│ SELECT keys -> 401 if none     │
    │                         │ 4 reserve worst-case cost   │                                │
    │                         ├────────────────────────────►│ BEGIN IMMEDIATE                │
    │                         │   spent + hold <= budget?   │ INSERT usage pending           │
    │                         │◄────────────────────────────┤ hold row, or rollback -> 402   │
    │                         │ 5 call providers            │                                │
    │                         ├─────────────────────────────┼───────────────────────────────►│ openai-compatible
    │                         │                             │                                │ (if env set), then mock
    │                         │                             ┼───────────────────────────────◄┤ content, tokens, provider
    │                         │ 6 finalize usage            │                                │
    │                         ├────────────────────────────►│ UPDATE row: ok, real cost      │
    │ 7 200 JSON (OpenAI shape + gateway summary)
    │◄────────────────────────│                             │                                │
```

Failure paths:

- Step 2 fails: return `400`. No row is written.
- Step 3 fails: return `401`. No row is written.
- Step 4 fails: rollback and return `402`. No hold is kept.
- Step 5: on an error or timeout, try the next provider. If all fail, mark the row `failed` with cost 0 and return `502`.

`GET /admin/usage?key=...` reads the same rows and returns the key's budget, spend, remaining budget, and each request.

## Key decisions

### 1. Budget unit: estimated USD cost, reserved up front

- Options: count requests, count tokens, or count estimated cost in USD.
- Pick: USD cost, priced from env-configured per-1M-token prices. Before the call, reserve the worst case (estimated prompt tokens + `max_tokens` output tokens). After the call, replace the reservation with the real cost. Over budget returns `402`.
- Tradeoff: cost needs a price table, and the table can be wrong if provider prices change. Also the worst-case hold rejects some calls that would have fit (see "least confident"). Requests and tokens would be simpler, but a request budget treats a 10-token reply and a 10,000-token reply the same. USD is the unit a real budget owner thinks in.

### 2. Non-streaming only

- Options: support SSE streaming or not.
- Pick: non-streaming. `stream: true` returns `400`. The provider request sends `stream: false`.
- Tradeoff: callers wait for the full reply and cannot show tokens live. In return, the gateway knows the exact token counts and cost when the provider call ends, so budget reservation and usage logging stay simple and correct. With streaming, the cost is unknown until the stream ends, clients can disconnect mid-stream, and the gateway must handle partial usage. That roughly doubles the code for little value in this task.

### 3. SQLite via built-in `node:sqlite`, with one file and two tables

- Options: SQLite (`node:sqlite` or `better-sqlite3`), Postgres, in-memory map, JSON file.
- Pick: `node:sqlite` (`DatabaseSync`). It is built into Node 24, so there is no native build step and one less dependency. Two tables: `keys` and `usage`.
- Tradeoff: synchronous calls block the event loop for the short time each query runs. That is fine at this scale because the provider call itself is async and the lock does not cover it. `better-sqlite3` is more mature but needs a native compile. Postgres would add a service to run for no gain here.

### 4. Virtual keys are stored as SHA-256 hashes

- Options: store the raw key, or store a hash plus a short prefix.
- Pick: store `key_hash` (SHA-256) and `key_prefix` (first 7 chars for display). The full key is returned once at creation. Lookups hash the presented key.
- Tradeoff: a lost key cannot be shown again, only replaced (no rotate endpoint yet). In return, a leaked database or backup does not leak working keys. SHA-256 without a salt is fine here because keys have 192 bits of random data.

### 5. Fallback policy: try next provider once, no same-provider retry, then fail cleanly with 502

- Options: retry the same provider with backoff, fall back to another provider/mock, or fail fast.
- Pick: a fixed chain `[openai-compatible, mock]` when the real provider is configured, else `[mock]`. Each provider is tried once with `PROVIDER_TIMEOUT_MS`. On error or timeout, try the next. If all fail, return `502` with the list of attempts and mark the usage row failed with cost 0.
- Tradeoff: a client can get a mock reply when the real provider is down. That is visible (`provider: "mock"`, `x-gateway-fallback: true`, `gateway.fallbackErrors`) but a client that only reads `content` will not notice. A real product would make fallback opt-in per key or return an error instead. For this task, "the call still works" is a better demo. No retry on the same provider: a timeout already spent the time budget, and a retry can double cost on a non-idempotent provider.

### 6. Small website in `public/`

- Options: an API-only service, or add a small web page.
- Pick: a plain static page in `public/` (`index.html`, `style.css`, `app.js`), served by `express.static`. It has three panels: create a key, chat, and view usage. It calls the same HTTP API as the curl examples.
- Tradeoff: it is a demo client, not a product UI. It adds no server behaviour, no build step, and no dependency. The admin token and keys stay in the browser tab's `sessionStorage`. Anyone with an admin token can use it, so do not expose an admin token on a public page you do not control.

## Why enforce budgets at the gateway

Callers cannot be trusted with the budget. A caller can have a bug (a loop with no exit), can be a different team with its own deploy cycle, or can be an untrusted client. If the budget lived in the caller, one bad loop would spend real money on the server's provider key. The provider key is only on the gateway, so the gateway is the only place that can count every call and stop it before it costs money. The gateway also gives one place to see spend across all callers.

## Concurrency: two requests on a near-exhausted key

The race: two requests both read "spent = $0.09, budget = $0.10", both see room, and both go through. Checking after the provider call is too late, because the money is already spent.

How the code handles it:

1. `reserve()` runs `BEGIN IMMEDIATE`, reads the key budget and `SUM(cost_usd)` for the key in one transaction, and inserts a `pending` row with the worst-case estimate only if `spent + estimate <= budget`. Then `COMMIT`.
2. `SUM(cost_usd)` counts `pending` rows, so the estimate holds budget for the time the provider call is in flight. A second request sees the first request's hold and is rejected if the rest is not enough.
3. After the provider returns, the row is updated to `ok` with the real tokens and cost. If every provider fails, the row becomes `failed` with cost 0, so the hold is released.
4. The transaction is only around the short synchronous DB step, never around the async provider call. `node:sqlite` is synchronous, so in one process the step cannot interleave anyway. `BEGIN IMMEDIATE` also keeps it correct if two processes open the same SQLite file; the second waits up to `busy_timeout` (5 s).

Tested: 5 parallel calls on a key with $0.0002 budget, against a provider that waits 400 ms per call (worst-case estimate $0.000154 per call). Result: 1 × 200 and 4 × 402. Only $0.0000045 was spent.

Tradeoffs accepted:

- Worst-case holds mean a key near its limit can get 402 even though the real cost would fit. That is the conservative side, which is right for a budget.
- If the process crashes between `reserve` and `finalizeUsage`, a `pending` row keeps holding budget. `releaseStalePending()` in `db.js` fixes this: `server.js` calls it on startup and once a minute. Any `pending` row older than `max(STALE_PENDING_MS, 2 × PROVIDER_TIMEOUT_MS)` is marked `failed` with cost 0. A live request can never be that old, because every provider call aborts at `PROVIDER_TIMEOUT_MS`. Tradeoff: a stale hold is freed after the timer, not at the exact moment of the crash.

## What I deliberately did not build

- **Streaming**: see decision 2.
- **More than one real provider**: the adapter is already OpenAI-compatible, which covers many vendors by changing `LLM_BASE_URL`. A second named adapter would be copy-paste for this task.
- **Billing and payments**: "spend" is an estimate from a price table, not an invoice.
- **Rate limiting**: budgets limit total spend, not burst rate.
- **Key list, revoke, rotate, expiry**: create + use + usage was the ask. Revoke is a single `UPDATE`/`DELETE` when needed.
- **Stale `pending` rows**: released after a short wait (see the concurrency section above). A faster fix would store a process id or a lease, which is more code than this task needs.
- **Multi-tenant admins / login UI**: one static `ADMIN_TOKEN` is enough for an internal tool of this size. The page in `public/` is only a static demo client for the API.
- **Response caching**: the idea was outlined and declined. Every call must count against the budget and appear in usage; a cache adds a second data path, stale-data risk, and a "is a hit charged?" policy question. Out of scope here.
- **Multimodal content** (content as an array of parts): the gateway accepts string content only and returns `400` otherwise.
- **Docker, CI, tests**: the task asked for a working small service. I tested it by hand with curl and a fake slow provider.

## Least confident decision

The worst-case reservation. Request: "spend must be capped, and concurrent calls must not pass it."

- One side: check budget using the worst-case cost (`max_tokens`) before the call. This is what the code does. It is safe: the key can never exceed its budget. The cost is false rejections: a key with $0.0001 left gets 402 for a call whose real cost is $0.0000086, because the hold reserves $0.00002 or more. A client can work around it by sending a smaller `max_tokens`.
- Other side: check only the running actual spend, and let in-flight calls pass. Calls are rarely rejected, but a burst on a nearly empty key can overshoot the budget, because the real cost is only known after the call.

I picked the safe side because a budget that can be exceeded is not a budget. If the product cares more about not rejecting calls, the fix is to use a smaller hold (for example `min(max_tokens, 64)` or a per-key max hold), at the cost of a small overshoot risk.

## Where it breaks, and what I would do with one more week

Where it breaks today:

- **Crash mid-call**: the `pending` row holds budget until the cleanup timer passes (at most about a minute by default). Fix for faster recovery: store a lease with an expiry on each row.
- **Prices change or differ per model**: one env price per provider; a real model price table keyed by model is needed for correct cost.
- **Real provider returns no `usage` field**: the adapter falls back to a rough character-based estimate, so cost is approximate.
- **Many concurrent requests in one process**: SQLite writes are synchronous, so heavy load queues on the event loop. Fine for a demo, not for thousands of requests per second.
- **Fallback to mock is silent to a simple client**: a real deployment needs a per-key policy or a header check on the client side.
- **Mock token counts are estimates**: `ceil(chars/4) + 4 per message`, not a real tokenizer.

With one more week:

1. An idempotency key so a client retry does not charge twice.
2. A model price table in the database or config, with a per-key optional model allowlist.
3. Per-key rate limit and key revoke/rotate endpoints.
4. Streaming support with cost reservation until the stream ends.
5. Automated tests: unit tests for `reserve` (including parallel calls using `Promise.all`) and integration tests with a fake provider for error, timeout, and fallback.
6. Better fallback control per key (real-only, real-then-mock, mock-only) and a metric or log line each time a fallback happens.
