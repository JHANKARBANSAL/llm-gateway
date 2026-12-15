import { config } from "./config.js";

// Every provider has the same shape:
//   { name, chat({ model, messages, maxTokens }) -> { content, model, provider, promptTokens, completionTokens } }
// chat() throws on any failure. The caller handles fallback.

// Rough estimate only: about 4 characters per token, plus 4 tokens per message.
export function estimateTokens(messages) {
  const chars = messages.reduce((n, m) => n + String(m.content ?? "").length, 0);
  return Math.ceil(chars / 4) + 4 * messages.length;
}

// Built-in mock provider. Always available. Needs no API key.
const mockProvider = {
  name: "mock",
  async chat({ model, messages, maxTokens }) {
    const lastUser = [...messages].reverse().find((m) => m.role === "user");
    const said = String(lastUser?.content ?? "").replace(/\s+/g, " ").slice(0, 120);
    // Keep the reply short. Cut it at maxTokens (rough 4 chars per token).
    const content = `[mock] You said: "${said}". Set LLM_BASE_URL and LLM_API_KEY to use a real model.`.slice(
      0,
      maxTokens * 4
    );
    return {
      content,
      model: model || "mock-model",
      provider: "mock",
      promptTokens: estimateTokens(messages),
      completionTokens: estimateTokens([{ content }]),
    };
  },
};

// Real provider adapter. Works with any OpenAI-compatible /chat/completions endpoint.
const openaiCompatProvider = {
  name: "openai-compatible",
  async chat({ model, messages, maxTokens }) {
    const url = `${config.llm.baseUrl.replace(/\/+$/, "")}/chat/completions`;
    const res = await fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${config.llm.apiKey}`,
      },
      body: JSON.stringify({
        // A caller that asks for "mock-model" still gets the real model.
        model: model === "mock-model" ? config.llm.model : model,
        messages,
        max_tokens: maxTokens,
        stream: false,
      }),
      signal: AbortSignal.timeout(config.providerTimeoutMs),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`provider HTTP ${res.status}: ${text.slice(0, 200)}`);
    }
    const data = await res.json();
    const content = data.choices?.[0]?.message?.content;
    if (typeof content !== "string") throw new Error("provider returned no message content");
    return {
      content,
      model: data.model || model,
      provider: openaiCompatProvider.name,
      promptTokens: data.usage?.prompt_tokens ?? estimateTokens(messages),
      completionTokens: data.usage?.completion_tokens ?? estimateTokens([{ content }]),
    };
  },
};

export function isRealProviderConfigured() {
  return Boolean(config.llm.baseUrl && config.llm.apiKey);
}

// Fallback policy: try the real provider first if it is configured, then mock.
// With no real provider configured, the chain is just [mock].
export function providerChain() {
  return isRealProviderConfigured() ? [openaiCompatProvider, mockProvider] : [mockProvider];
}

const PRICES = {
  mock: { input: config.mock.inputPricePer1M, output: config.mock.outputPricePer1M },
  "openai-compatible": { input: config.llm.inputPricePer1M, output: config.llm.outputPricePer1M },
};

// Estimated cost in USD, rounded to 10 decimals to avoid float noise.
export function costUsd(providerName, promptTokens, completionTokens) {
  const p = PRICES[providerName] ?? PRICES["openai-compatible"];
  const cost = (promptTokens * p.input + completionTokens * p.output) / 1_000_000;
  return Number(cost.toFixed(10));
}
