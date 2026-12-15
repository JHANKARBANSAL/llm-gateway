import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import { config } from "./config.js";
import {
  createKey,
  getKeyByHash,
  getKeyById,
  listUsage,
  markFailed,
  finalizeUsage,
  reserve,
  spentUsd,
} from "./db.js";
import { providerChain, estimateTokens, costUsd } from "./providers.js";

export const app = express();
app.use(express.json({ limit: "1mb" }));

function hashKey(key) {
  return crypto.createHash("sha256").update(key).digest("hex");
}

function sendError(res, status, message, type = "gateway_error") {
  return res.status(status).json({ error: { message, type } });
}

// ---------- Admin auth ----------
function adminAuth(req, res, next) {
  if (!config.adminToken) {
    return sendError(res, 503, "ADMIN_TOKEN is not set on the server.", "config_error");
  }
  if (req.get("x-admin-token") !== config.adminToken) {
    return sendError(res, 401, "Missing or wrong x-admin-token header.", "auth_error");
  }
  next();
}

// ---------- Caller auth ----------
function callerAuth(req, res, next) {
  const header = req.get("authorization") || "";
  const key = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
  if (!key) {
    return sendError(res, 401, "Missing API key. Send: Authorization: Bearer gw_...", "auth_error");
  }
  const row = getKeyByHash(hashKey(key));
  if (!row) return sendError(res, 401, "Unknown API key.", "auth_error");
  req.apiKey = row;
  next();
}

app.get("/health", (req, res) => res.json({ ok: true }));

// ---------- POST /admin/keys ----------
app.post("/admin/keys", adminAuth, (req, res) => {
  const { name, budgetUsd } = req.body ?? {};
  if (typeof budgetUsd !== "number" || !Number.isFinite(budgetUsd) || budgetUsd < 0) {
    return sendError(res, 400, "budgetUsd must be a number >= 0.", "invalid_request_error");
  }
  if (name !== undefined && typeof name !== "string") {
    return sendError(res, 400, "name must be a string.", "invalid_request_error");
  }

  const key = `gw_${crypto.randomBytes(24).toString("base64url")}`;
  // Only the hash and a short prefix are stored. The full key is shown once, here.
  const row = createKey({
    keyHash: hashKey(key),
    keyPrefix: key.slice(0, 7),
    name: name || "default",
    budgetUsd,
  });

  res.status(201).json({
    id: row.id,
    name: row.name,
    key,
    keyPrefix: row.key_prefix,
    budgetUsd: row.budget_usd,
    createdAt: row.created_at,
  });
});

// ---------- POST /v1/chat/completions ----------
app.post("/v1/chat/completions", callerAuth, async (req, res) => {
  const { model, messages, max_tokens, stream } = req.body ?? {};

  if (stream === true) {
    return sendError(res, 400, "Streaming is not supported. Remove stream or set stream: false.");
  }
  if (!Array.isArray(messages) || messages.length === 0) {
    return sendError(res, 400, "messages must be a non-empty array.", "invalid_request_error");
  }
  if (
    !messages.every(
      (m) => m && typeof m.role === "string" && typeof m.content === "string"
    )
  ) {
    return sendError(res, 400, "Each message needs a string role and a string content.", "invalid_request_error");
  }
  let maxTokens = max_tokens === undefined ? config.defaultMaxTokens : max_tokens;
  if (!Number.isInteger(maxTokens) || maxTokens < 1 || maxTokens > config.maxTokensLimit) {
    return sendError(
      res,
      400,
      `max_tokens must be an integer from 1 to ${config.maxTokensLimit}.`,
      "invalid_request_error"
    );
  }
  const modelName = typeof model === "string" && model ? model : "default";

  const chain = providerChain();

  // Reserve the worst-case cost before calling any provider.
  // Worst case for output = maxTokens. Input is a rough estimate.
  const promptEstimate = estimateTokens(messages);
  const estimateUsd = costUsd(chain[0].name, promptEstimate, maxTokens);
  const hold = reserve(req.apiKey.id, { model: modelName, estimateUsd });
  if (!hold.ok) {
    return res.status(402).json({
      error: {
        message: `Budget exceeded for this key. Spent $${hold.spent.toFixed(6)} of $${hold.budgetUsd.toFixed(6)}; this request needs up to $${estimateUsd.toFixed(6)} available.`,
        type: "budget_exceeded",
        spentUsd: hold.spent,
        budgetUsd: hold.budgetUsd,
        reservedUsd: estimateUsd,
      },
    });
  }

  // Try providers in order. On error or timeout, move to the next one.
  const errors = [];
  let result = null;
  for (const provider of chain) {
    try {
      result = await provider.chat({ model: modelName, messages, maxTokens });
      break;
    } catch (err) {
      errors.push(`${provider.name}: ${err.message}`);
    }
  }

  if (!result) {
    // Nothing was delivered, so release the hold by marking the row failed (cost 0).
    markFailed(hold.usageId, { provider: chain.map((p) => p.name).join(",") });
    return res.status(502).json({
      error: {
        message: "All providers failed. No charge was made.",
        type: "provider_error",
        attempts: errors,
      },
    });
  }

  const cost = costUsd(result.provider, result.promptTokens, result.completionTokens);
  finalizeUsage(hold.usageId, {
    provider: result.provider,
    promptTokens: result.promptTokens,
    completionTokens: result.completionTokens,
    costUsd: cost,
  });

  const usedFallback = result.provider !== chain[0].name;
  res.set("x-gateway-provider", result.provider);
  if (usedFallback) res.set("x-gateway-fallback", "true");

  res.json({
    id: `chatcmpl-${crypto.randomBytes(8).toString("hex")}`,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model: result.model,
    provider: result.provider,
    choices: [
      {
        index: 0,
        message: { role: "assistant", content: result.content },
        finish_reason: "stop",
      },
    ],
    usage: {
      prompt_tokens: result.promptTokens,
      completion_tokens: result.completionTokens,
      total_tokens: result.promptTokens + result.completionTokens,
    },
    gateway: {
      usedFallback,
      fallbackErrors: usedFallback ? errors : undefined,
      costUsd: cost,
      budgetUsd: req.apiKey.budget_usd,
      spentUsd: Number(spentUsd(req.apiKey.id).toFixed(10)),
    },
  });
});

// ---------- GET /admin/usage?key=... ----------
app.get("/admin/usage", adminAuth, (req, res) => {
  const query = String(req.query.key ?? "").trim();
  if (!query) {
    return sendError(res, 400, "Pass ?key=<gateway key> or ?key=<key id>.", "invalid_request_error");
  }
  const keyRow = /^\d+$/.test(query) ? getKeyById(Number(query)) : getKeyByHash(hashKey(query));
  if (!keyRow) return sendError(res, 404, "Key not found.", "not_found_error");

  const rows = listUsage(keyRow.id);
  const spent = spentUsd(keyRow.id);

  res.json({
    key: {
      id: keyRow.id,
      name: keyRow.name,
      keyPrefix: keyRow.key_prefix,
      budgetUsd: keyRow.budget_usd,
      spentUsd: Number(spent.toFixed(10)),
      remainingUsd: Number(Math.max(0, keyRow.budget_usd - spent).toFixed(10)),
      createdAt: keyRow.created_at,
    },
    requestCount: rows.length,
    requests: rows.map((r) => ({
      id: r.id,
      model: r.model,
      provider: r.provider,
      status: r.status,
      promptTokens: r.prompt_tokens,
      completionTokens: r.completion_tokens,
      totalTokens: r.total_tokens,
      costUsd: r.cost_usd,
      createdAt: r.created_at,
    })),
  });
});

// Static website (public/index.html, style.css, app.js). No build step.
const publicDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "public");
app.use(express.static(publicDir));

app.use((req, res) => sendError(res, 404, "Not found.", "not_found_error"));

// JSON error handler for bad JSON bodies and other thrown errors.
app.use((err, req, res, next) => {
  if (err.type === "entity.parse.failed") {
    return sendError(res, 400, "Request body is not valid JSON.", "invalid_request_error");
  }
  console.error(err);
  if (!res.headersSent) sendError(res, 500, "Internal server error.");
});
