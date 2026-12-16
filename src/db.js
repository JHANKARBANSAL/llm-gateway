import { DatabaseSync } from "node:sqlite";
import { config } from "./config.js";

// One synchronous SQLite connection. Node's built-in node:sqlite needs no native build.
export const db = new DatabaseSync(config.dbPath);

db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA busy_timeout = 5000;

  CREATE TABLE IF NOT EXISTS keys (
    id          INTEGER PRIMARY KEY,
    key_hash    TEXT NOT NULL UNIQUE,
    key_prefix  TEXT NOT NULL,
    name        TEXT NOT NULL,
    budget_usd  REAL NOT NULL,
    created_at  TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS usage (
    id                 INTEGER PRIMARY KEY,
    key_id             INTEGER NOT NULL REFERENCES keys(id),
    model              TEXT NOT NULL,
    provider           TEXT,
    status             TEXT NOT NULL,          -- pending | ok | failed
    prompt_tokens      INTEGER NOT NULL DEFAULT 0,
    completion_tokens  INTEGER NOT NULL DEFAULT 0,
    total_tokens       INTEGER NOT NULL DEFAULT 0,
    cost_usd           REAL NOT NULL,          -- pending row holds the reserved estimate
    created_at         TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS usage_key_id ON usage(key_id);
`);

export function createKey({ keyHash, keyPrefix, name, budgetUsd }) {
  const r = db
    .prepare(
      "INSERT INTO keys (key_hash, key_prefix, name, budget_usd, created_at) VALUES (?, ?, ?, ?, ?)"
    )
    .run(keyHash, keyPrefix, name, budgetUsd, new Date().toISOString());
  return getKeyById(Number(r.lastInsertRowid));
}

export function getKeyById(id) {
  return db.prepare("SELECT * FROM keys WHERE id = ?").get(id);
}

export function getKeyByHash(hash) {
  return db.prepare("SELECT * FROM keys WHERE key_hash = ?").get(hash);
}

// Spent = finished requests + estimates still held by in-flight requests.
// Failed rows have cost 0, so they add nothing.
export function spentUsd(keyId) {
  return db
    .prepare("SELECT COALESCE(SUM(cost_usd), 0) AS spent FROM usage WHERE key_id = ?")
    .get(keyId).spent;
}

// Atomically check the budget and insert a pending row that holds the estimate.
// The lock is held only for this fast synchronous step, not for the provider call.
export function reserve(keyId, { model, estimateUsd }) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const key = db.prepare("SELECT budget_usd FROM keys WHERE id = ?").get(keyId);
    const spent = spentUsd(keyId);
    if (spent + estimateUsd > key.budget_usd + 1e-12) {
      db.exec("ROLLBACK");
      return { ok: false, spent, budgetUsd: key.budget_usd };
    }
    const r = db
      .prepare(
        "INSERT INTO usage (key_id, model, status, cost_usd, created_at) VALUES (?, ?, 'pending', ?, ?)"
      )
      .run(keyId, model, estimateUsd, new Date().toISOString());
    db.exec("COMMIT");
    return { ok: true, usageId: Number(r.lastInsertRowid) };
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

export function finalizeUsage(usageId, { provider, promptTokens, completionTokens, costUsd }) {
  db.prepare(
    `UPDATE usage
        SET provider = ?, status = 'ok', prompt_tokens = ?, completion_tokens = ?,
            total_tokens = ?, cost_usd = ?
      WHERE id = ?`
  ).run(provider, promptTokens, completionTokens, promptTokens + completionTokens, costUsd, usageId);
}

export function markFailed(usageId, { provider }) {
  db.prepare("UPDATE usage SET provider = ?, status = 'failed', cost_usd = 0 WHERE id = ?").run(
    provider,
    usageId
  );
}

// Release holds left behind by a crashed process. A pending row older than
// maxAgeMs can no longer belong to a live request, so mark it failed with
// cost 0 and give the budget back to the key.
export function releaseStalePending(maxAgeMs) {
  const cutoff = new Date(Date.now() - maxAgeMs).toISOString();
  const r = db
    .prepare("UPDATE usage SET status = 'failed', cost_usd = 0 WHERE status = 'pending' AND created_at < ?")
    .run(cutoff);
  return Number(r.changes);
}

export function listUsage(keyId) {
  return db
    .prepare(
      `SELECT id, model, provider, status, prompt_tokens, completion_tokens, total_tokens,
              cost_usd, created_at
         FROM usage WHERE key_id = ? ORDER BY id`
    )
    .all(keyId);
}
