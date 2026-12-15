import { app } from "./app.js";
import { config } from "./config.js";
import { isRealProviderConfigured } from "./providers.js";

app.listen(config.port, "127.0.0.1", () => {
  console.log(`llm-gateway listening on http://127.0.0.1:${config.port}`);
  console.log(
    isRealProviderConfigured()
      ? "Providers: openai-compatible -> mock (fallback)"
      : "Providers: mock only (LLM_BASE_URL / LLM_API_KEY not set)"
  );
});
