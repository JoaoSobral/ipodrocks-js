import { AI_PROVIDER_INFO, type AiConfig } from "../../shared/ai-providers";

/** OpenRouter's own limits, unchanged since before there were other providers. */
export const OPENROUTER_TIMEOUT_MS = 30_000;
export const OPENROUTER_MAX_TOKENS = 2000;

/** Newer models think first, and thinking counts towards both limits. */
export const HOSTED_TIMEOUT_MS = 180_000;
/** Thinking models spend this budget before they write a word. */
export const HOSTED_MAX_TOKENS = 16_000;
/**
 * A local model reads Rocksy's whole prompt on the user's own hardware. Kept
 * under the 300 s at which Node's `fetch` gives up waiting for headers itself,
 * so the user reads our sentence and not "fetch failed".
 */
export const LOCAL_TIMEOUT_MS = 290_000;
export const LIST_TIMEOUT_MS = 20_000;

const MAX_ERROR_CHARS = 300;

/**
 * One JSON request to a provider, with every failure turned into a sentence.
 *
 * Not `safeFetch`: the URL is the owner's own setting, and a model on loopback
 * or the LAN is the point of it. Redirects are refused instead, so a request
 * goes to the configured host and nowhere else. Messages name the provider and
 * never the URL, because a web guest reads them too.
 */
export async function requestJson<T>(
  config: AiConfig,
  url: string,
  init: { method?: "GET" | "POST"; headers?: Record<string, string>; body?: unknown; timeoutMs: number }
): Promise<T> {
  const label = providerName(config);
  try {
    const response = await fetch(url, {
      method: init.method ?? "POST",
      signal: AbortSignal.timeout(init.timeoutMs),
      redirect: "manual",
      headers: {
        ...(config.apiKey ? { Authorization: `Bearer ${config.apiKey}` } : {}),
        ...(init.body !== undefined ? { "Content-Type": "application/json" } : {}),
        ...init.headers,
      },
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
    });
    if (response.status >= 300 && response.status < 400) {
      throw new ProviderError(`${label} answered with a redirect. Check the API URL in Settings.`);
    }
    if (!response.ok) {
      const detail = errorDetail(await response.text());
      const hint =
        response.status === 404 && config.provider === "custom"
          ? " (check the model and the API URL, which usually ends in v1)"
          : "";
      throw new ProviderError(`${label} error ${response.status}: ${detail}${hint}`);
    }
    const text = await response.text();
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new ProviderError(`${label} did not answer with JSON. Check the API URL in Settings.`);
    }
  } catch (err) {
    if (err instanceof ProviderError) throw err;
    if (err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError")) {
      throw new ProviderError(`${label} request timed out after ${init.timeoutMs / 1000}s`);
    }
    const code = (err as { cause?: { code?: unknown } })?.cause?.code;
    throw new ProviderError(
      `Could not reach ${config.provider === "custom" ? "the AI server" : label}${typeof code === "string" ? ` (${code})` : ""}. Check that it is running and reachable.`
    );
  }
}

export class ProviderError extends Error {}

/** How an error message refers to the provider. */
export function providerName(config: AiConfig): string {
  return config.provider === "custom" ? "The AI server" : AI_PROVIDER_INFO[config.provider].label;
}

/** The provider's own message when there is one, and never a page of HTML. */
export function errorDetail(body: string): string {
  let detail = body;
  try {
    const parsed = JSON.parse(body) as { error?: unknown; message?: unknown };
    const inner = parsed.error as { message?: unknown } | string | undefined;
    const message = typeof inner === "string" ? inner : (inner?.message ?? parsed.message);
    if (typeof message === "string" && message) detail = message;
  } catch {
    /* not JSON: use the text */
  }
  return detail.length > MAX_ERROR_CHARS ? `${detail.slice(0, MAX_ERROR_CHARS)}…` : detail;
}

/** Local models often write their reasoning into the reply itself. */
export function stripThinking(content: string): string {
  const text = content.trimStart();
  if (!text.startsWith("<think>")) return content;
  const end = text.indexOf("</think>");
  return end === -1 ? "" : text.slice(end + "</think>".length).trimStart();
}

/**
 * A reply that hit its length limit: a half-written tool call or JSON object
 * must not be used, and an empty one means it was all spent on thinking.
 */
export function assertUsable(
  config: AiConfig,
  reply: { cutOff: boolean; text: string; hasToolCalls: boolean; jsonMode?: boolean }
): void {
  const label = providerName(config);
  if (reply.cutOff && (reply.hasToolCalls || reply.jsonMode || !reply.text.trim())) {
    throw new ProviderError(
      config.provider === "ollama"
        ? "The model's reply was cut off. Raise the context size in Settings, or try another model."
        : `${label}'s reply was cut off before it finished. Try again, or try another model.`
    );
  }
  if (!reply.hasToolCalls && !reply.text.trim()) {
    throw new ProviderError(`${label} sent an empty reply. Try again, or try another model.`);
  }
}
