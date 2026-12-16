# AI log

## Tools used and what for

- **AI coding agent in the Freebuff desktop app** (agent mode, with its default model) — I used it to build most of the code. It wrote the Express routes, SQLite helpers, providers, docs, and ran the curl tests. I set the task, made the calls on scope and tradeoffs, checked the output, and tested the service. I can explain each file and each choice in `DECISIONS.md`.
- No other AI tools were used.

## One place the AI was wrong, and how it was caught

While writing `src/app.js`, the AI left a broken placeholder in the chat response: two helper functions `spentUsdAfter()` and `usageIdToKeyId()` that always returned `0`, so `gateway.spentUsd` in the response would have shown `0` even after a paid call. It also referenced `hold.budgetUsd` in the response even though `reserve()` did not return that field on success. It was caught by reading the file before the first test run, and fixed to `budgetUsd: req.apiKey.budget_usd` and `spentUsd: spentUsd(req.apiKey.id)`. The real test output then showed `spentUsd: 0.0000086` after the first call, which confirms the fix.

## One place I overrode the AI's suggestion, and why

The AI explained how to add a response cache: hash the model and messages, save each reply in SQLite, and return the saved reply when the same request came again. I said no and did not add it. Reasons: every call must count against the budget and show up in usage, a cache adds a second data path and a stale-data risk, and it was not needed for this task. It stays on the "did not build" list in `DECISIONS.md`.

## One place where the plan changed, and why

The AI first proposed `better-sqlite3` for SQLite, which needs a native build (node-gyp) on install. We checked the cost of that build step and chose Node's built-in `node:sqlite` (`DatabaseSync`) instead. Reason: zero native compile step, one less dependency, and the sync API is enough for this size. `better-sqlite3` is more mature, so this is a tradeoff, not a clear win; it is noted in `DECISIONS.md`.

Also, the first plan checked the budget after the provider call and logged the cost then. That is wrong under concurrency: two requests can both pass the check before either call is logged. We replaced it with the reserve-then-finalize design in `db.js`, which the parallel test confirms.

Later we found one gap in that design: a crash between reserve and finalize would leave a `pending` row holding budget forever. We added `releaseStalePending()` in `db.js`; `server.js` calls it on startup and once a minute, and it marks old pending rows as failed with cost 0. Tested by inserting a pending row with an old timestamp and watching the budget come back. That change also came from the AI assistant, and I reviewed it.

## How the code was checked and kept under control

- **Secrets**: the provider key is read only in `src/config.js` from `process.env.LLM_API_KEY` and used only in `src/providers.js` as an `Authorization` header. It is never logged and never returned in a response. `.env` is in `.gitignore`; the repo has only `.env.example` with placeholder values. Gateway keys are stored as SHA-256 hashes, and the raw key is returned only once at creation. Admin endpoints require `ADMIN_TOKEN` and return 503 when it is empty.
- **Budget logic**: tested with a loop on a key with a $0.0001 budget and `max_tokens: 64`. Calls 1 to 10 returned 200, call 11 returned 402 with the budget error, and `/admin/usage` showed 10 `ok` rows and spent $0.000081. For concurrency, 5 parallel calls were sent to a key with a $0.0002 budget against a fake provider that waits 400 ms per call: 1 × 200, 4 × 402, and one `ok` row. Without the pending-row reservation, more than one would have passed.
- **Provider call and fallback**: tested the mock path with no keys. Then a second gateway instance was started with `LLM_BASE_URL` pointed at a small fake OpenAI-compatible server (not committed). A normal call returned `provider: "openai-compatible"` with the fake usage counts. A message that made the fake server return HTTP 500 produced a mock reply with `x-gateway-fallback: true` and the error listed in `gateway.fallbackErrors`. A dead `LLM_BASE_URL` port produced the same fallback. Auth and validation were checked with curl: missing key 401, bad key 401, wrong admin token 401, `stream: true` 400, usage by key id 200.
- **Small website**: a plain static demo client in `public/` (`index.html`, `style.css`, `app.js`), served by `express.static`. It uses the same HTTP API as the curl examples and has three panels: create a key, chat, and usage. It adds no server behaviour, no build step, and no dependency. I tested it in a browser preview: created a key, sent a chat message (mock reply, 8 in / 26 out, cost $0.0000086), and saw the request in the usage table.
- **Keeping it small**: 5 source files under `src/` (`config.js`, `db.js`, `providers.js`, `app.js`, `server.js`), one dependency (`express`), no build step. Every route and helper has one job.

## Something learned from scratch

- **`BEGIN IMMEDIATE` plus a reservation row**: I had not used this pattern before. The idea is to hold budget for in-flight calls by inserting a `pending` row with the worst-case cost inside a write transaction, then update it to the real cost when the call ends. SQLite's write lock makes the check and the insert one atomic step. I got up to speed by reading the Node docs on `node:sqlite`, writing a small script to test the transaction, and then running the loop and parallel curl tests to confirm it.
- **Node 22.5+ built-ins**: `node:sqlite` (`DatabaseSync`), `process.loadEnvFile()` for `.env` without the `dotenv` package, and `AbortSignal.timeout(ms)` to give `fetch` a timeout. I read the Node API docs for each before using it.
- **HTTP 402** means "Payment Required"; it fits a budget rejection better than 429, which means "Too Many Requests".
