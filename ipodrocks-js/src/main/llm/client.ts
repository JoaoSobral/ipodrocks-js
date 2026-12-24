/**
 * The one door to a language model. Savant, the mood chat and Rocksy call
 * `chat()` / `chatWithTools()` with an `AiConfig` and never learn which
 * provider answers.
 */
import type { AiConfig, AiModel } from "../../shared/ai-providers";
import type { ChatRequest, LlmMessage, ToolCallResponse, ToolDefinition } from "./types";
import { providerName } from "./http";
import { anthropicChat, anthropicModels } from "./anthropic";
import { ollamaChat, ollamaModels } from "./ollama";
import { openAiCompatibleChat, openAiCompatibleModels } from "./openai-compatible";

export type { AiConfig } from "../../shared/ai-providers";
export type { LlmMessage, ToolCall, ToolCallResponse, ToolDefinition } from "./types";

// ---------------------------------------------------------------------------
// F4: Per-channel rate limiter — max 10 calls per 60 seconds per channel
// ---------------------------------------------------------------------------

const RATE_LIMIT_MAX_CALLS = 10;
const RATE_LIMIT_WINDOW_MS = 60_000;
const rateLimitMap = new Map<string, number[]>();

/**
 * Returns true if the call is allowed, false if rate limit exceeded.
 * Tracks call timestamps per channel within a sliding window.
 */
export function checkRateLimit(channel: string): boolean {
  const now = Date.now();
  const timestamps = rateLimitMap.get(channel) ?? [];
  // Remove timestamps outside the window
  const recent = timestamps.filter((t) => now - t < RATE_LIMIT_WINDOW_MS);
  if (recent.length >= RATE_LIMIT_MAX_CALLS) {
    rateLimitMap.set(channel, recent);
    return false;
  }
  recent.push(now);
  rateLimitMap.set(channel, recent);
  return true;
}

// ---------------------------------------------------------------------------

function send(config: AiConfig, request: ChatRequest): Promise<ToolCallResponse> {
  switch (config.provider) {
    case "anthropic":
      return anthropicChat(config, request);
    case "ollama":
      return ollamaChat(config, request);
    default:
      return openAiCompatibleChat(config, request);
  }
}

export async function chat(
  messages: LlmMessage[],
  config: AiConfig,
  jsonMode = false
): Promise<string> {
  const reply = await send(config, { messages, jsonMode });
  return reply.kind === "text" ? reply.content : "";
}

export function chatWithTools(
  messages: LlmMessage[],
  config: AiConfig,
  tools: ToolDefinition[]
): Promise<ToolCallResponse> {
  return send(config, { messages, tools });
}

/** What the provider offers, sorted by id. */
export async function listModels(config: AiConfig): Promise<AiModel[]> {
  const models =
    config.provider === "anthropic"
      ? await anthropicModels(config)
      : config.provider === "ollama"
        ? await ollamaModels(config)
        : await openAiCompatibleModels(config);
  if (models.length === 0) {
    throw new Error(`${providerName(config)} lists no models`);
  }
  return models.sort((a, b) => a.id.localeCompare(b.id));
}
