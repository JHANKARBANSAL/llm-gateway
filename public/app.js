// Small browser client for the gateway. It calls the same API as curl.

const $ = (id) => document.getElementById(id);

// Admin token and keys live only in this tab's sessionStorage.
function getAdminToken() {
  const v = $("adminToken").value.trim();
  sessionStorage.setItem("adminToken", v);
  return v;
}

async function api(path, options = {}) {
  const res = await fetch(path, options);
  const data = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, data };
}

function show(el, text, kind) {
  el.textContent = text;
  el.className = `out ${kind || ""}`.trim();
}

// Restore values on reload.
$("adminToken").value = sessionStorage.getItem("adminToken") || "";
$("chatKey").value = sessionStorage.getItem("chatKey") || "";
$("usageKey").value = sessionStorage.getItem("usageKey") || "";
$("adminToken").addEventListener("input", () => sessionStorage.setItem("adminToken", $("adminToken").value.trim()));
$("chatKey").addEventListener("input", () => sessionStorage.setItem("chatKey", $("chatKey").value.trim()));
$("usageKey").addEventListener("input", () => sessionStorage.setItem("usageKey", $("usageKey").value.trim()));

// 1. Create a key
$("createKeyBtn").addEventListener("click", async () => {
  const out = $("createKeyOut");
  const admin = getAdminToken();
  if (!admin) return show(out, "Enter the admin token first.", "error");

  const budgetUsd = Number($("keyBudget").value);
  const btn = $("createKeyBtn");
  btn.disabled = true;
  try {
    const { ok, data } = await api("/admin/keys", {
      method: "POST",
      headers: { "content-type": "application/json", "x-admin-token": admin },
      body: JSON.stringify({ name: $("keyName").value.trim() || "default", budgetUsd }),
    });
    if (!ok) return show(out, data.error?.message || "Request failed.", "error");

    // Fill the key into the other panels so it can be used right away.
    $("chatKey").value = data.key;
    $("usageKey").value = data.key;
    sessionStorage.setItem("chatKey", data.key);
    sessionStorage.setItem("usageKey", data.key);

    out.className = "out ok";
    out.innerHTML =
      `Key created (id ${data.id}). Copy it now. The server stores only a hash, so it will not be shown again.<br><br>` +
      `<span class="key">${data.key}</span><br><br>Budget: $${data.budgetUsd}`;
  } finally {
    btn.disabled = false;
  }
});

// 2. Chat
$("sendBtn").addEventListener("click", async () => {
  const out = $("chatOut");
  const key = $("chatKey").value.trim();
  if (!key) return show(out, "Enter a gateway key first.", "error");

  const body = {
    model: $("chatModel").value.trim() || "mock-model",
    max_tokens: Number($("chatMaxTokens").value),
    messages: [{ role: "user", content: $("chatMessage").value }],
  };
  const btn = $("sendBtn");
  btn.disabled = true;
  show(out, "Sending...");
  try {
    const { ok, status, data } = await api("/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
      body: JSON.stringify(body),
    });
    if (!ok) {
      const e = data.error || {};
      return show(
        out,
        `HTTP ${status}: ${e.message || "Request failed."}` +
          (e.spentUsd !== undefined ? `\nSpent: $${e.spentUsd}  Budget: $${e.budgetUsd}  Needed up to: $${e.reservedUsd}` : ""),
        "error"
      );
    }
    out.className = "out ok";
    out.textContent =
      `${data.choices[0].message.content}\n\n` +
      `provider: ${data.provider}${data.gateway.usedFallback ? " (fallback)" : ""}\n` +
      `tokens: ${data.usage.prompt_tokens} in / ${data.usage.completion_tokens} out\n` +
      `cost: $${data.gateway.costUsd}\n` +
      `spent: $${data.gateway.spentUsd} of $${data.gateway.budgetUsd}`;
  } finally {
    btn.disabled = false;
  }
});

// 3. Usage
$("usageBtn").addEventListener("click", async () => {
  const out = $("usageOut");
  const admin = getAdminToken();
  const key = $("usageKey").value.trim();
  if (!admin) return show(out, "Enter the admin token first.", "error");
  if (!key) return show(out, "Enter a gateway key or key id first.", "error");

  const btn = $("usageBtn");
  btn.disabled = true;
  try {
    const { ok, data } = await api(`/admin/usage?key=${encodeURIComponent(key)}`, {
      headers: { "x-admin-token": admin },
    });
    if (!ok) return show(out, data.error?.message || "Request failed.", "error");

    const k = data.key;
    const rows = data.requests
      .map(
        (r) =>
          `<tr><td>${r.id}</td><td>${r.model}</td><td>${r.provider || "-"}</td><td>${r.status}</td>` +
          `<td>${r.promptTokens} / ${r.completionTokens}</td><td>$${r.costUsd}</td><td>${r.createdAt}</td></tr>`
      )
      .join("");

    out.className = "out ok";
    out.innerHTML =
      `<strong>${k.name}</strong> (id ${k.id}, prefix ${k.keyPrefix})<br>` +
      `Spent $${k.spentUsd} of $${k.budgetUsd}. Remaining $${k.remainingUsd}. Requests: ${data.requestCount}.` +
      (rows
        ? `<table><thead><tr><th>#</th><th>Model</th><th>Provider</th><th>Status</th><th>Tokens in / out</th><th>Cost</th><th>Time</th></tr></thead><tbody>${rows}</tbody></table>`
        : `<br>No requests yet.`);
  } finally {
    btn.disabled = false;
  }
});
