import { existsSync } from "node:fs";

// Load .env if it exists. Values already set in the real environment win.
if (existsSync(".env")) process.loadEnvFile(".env");

function num(value, fallback) {
  if (value === undefined || value === "") return fallback;
  const n = Number(value);
  if (!Number.isFinite(n)) throw new Error(`Invalid number in env: ${value}`);
  return n;
}

export const config = {
  port: num(process.env.PORT, 3000),
  host: process.env.HOST || "127.0.0.1",
  dbPath: process.env.DB_PATH || "gateway.db",
  adminToken: process.env.ADMIN_TOKEN || "",
  providerTimeoutMs: num(process.env.PROVIDER_TIMEOUT_MS, 15000),
  stalePendingMs: num(process.env.STALE_PENDING_MS, 60000),
  defaultMaxTokens: num(process.env.DEFAULT_MAX_TOKENS, 256),
  maxTokensLimit: num(process.env.MAX_TOKENS_LIMIT, 2048),
  mock: {
    inputPricePer1M: num(process.env.MOCK_INPUT_PRICE_PER_1M, 0.1),
    outputPricePer1M: num(process.env.MOCK_OUTPUT_PRICE_PER_1M, 0.3),
  },
  llm: {
    baseUrl: process.env.LLM_BASE_URL || "",
    apiKey: process.env.LLM_API_KEY || "",
    model: process.env.LLM_MODEL || "gpt-4o-mini",
    inputPricePer1M: num(process.env.LLM_INPUT_PRICE_PER_1M, 0.15),
    outputPricePer1M: num(process.env.LLM_OUTPUT_PRICE_PER_1M, 0.6),
  },
};
