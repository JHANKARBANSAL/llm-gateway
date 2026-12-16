import { app } from "./app.js";
import { config } from "./config.js";
import { releaseStalePending } from "./db.js";
import { isRealProviderConfigured } from "./providers.js";

// A pending row older than twice the provider timeout cannot belong to a
// live request. Release such holds on startup and once a minute.
const staleAfterMs = Math.max(config.stalePendingMs, config.providerTimeoutMs * 2);

function releaseStaleHolds() {
  const count = releaseStalePending(staleAfterMs);
  if (count > 0) console.log(`Released ${count} stale pending hold(s).`);
}

releaseStaleHolds();
setInterval(releaseStaleHolds, 60_000).unref();

app.listen(config.port, config.host, () => {
  console.log(`llm-gateway listening on http://${config.host}:${config.port}`);
  console.log(
    isRealProviderConfigured()
      ? "Providers: openai-compatible -> mock (fallback)"
      : "Providers: mock only (LLM_BASE_URL / LLM_API_KEY not set)"
  );
});
