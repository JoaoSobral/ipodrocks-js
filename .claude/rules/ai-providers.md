---
paths:
  - "ipodrocks-js/src/main/llm/**"
  - "ipodrocks-js/src/main/utils/prefs.ts"
  - "ipodrocks-js/src/shared/ai-providers.ts"
  - "ipodrocks-js/src/main/assistant/**"
---

# AI providers

## AI providers (`src/main/llm/`, 3.3.1)

`shared/ai-providers.ts` is the one provider list; `llm/client.ts` dispatches to
`openai-compatible.ts` (OpenRouter, OpenAI, Hugging Face, Custom), `anthropic.ts`
(official SDK) and `ollama.ts`. Nothing above `llm/` knows which one answers.

- **`resolveAiConfig()` (`utils/prefs.ts`) is the only place a stored key meets a
  URL**, and it refuses to carry a key to another origin. Save, test, list models
  and `ai_provider_configure` all go through it; a new caller must too.
- **`ai_provider_configure` never takes a key**: chat history is stored.
- **The providers reject each other's fields.** Anthropic 400s on `temperature`
  and `response_format: json_object`, newer OpenAI models on `max_tokens`. Fields
  are per provider in `providerFields()`; OpenRouter's body is pinned unchanged.
- **Ollama uses `/api/chat`, not `/v1`**: `/v1` ignores `num_ctx` (checked on
  0.40.25: it loaded 4,096), and Rocksy's prompt is about 25,000 tokens, so the
  start of it would be dropped silently.
- **Push `response.message` back in the tool loop, never a rebuilt one.** It
  carries Anthropic's own blocks in `native`, which must return unmodified.
- `llm/http.ts` is deliberately not `safeFetch` (loopback and LAN are the point);
  it refuses redirects, and its messages name the provider, never the URL,
  because guests read them.
- OpenRouter stays in the `openRouterConfig` prefs slot, so there is no migration.

Pinned in `regressions/ai-providers` and e2e `ai-providers` / `web-guest-settings`.
Calls to the real hosted providers are manual verification.
