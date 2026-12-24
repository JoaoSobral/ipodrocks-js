/**
 * Chat Completions: OpenRouter, OpenAI, Hugging Face's router, and any server
 * the user points Custom at.
 */
import type { AiConfig, AiModel } from "../../shared/ai-providers";
import {
  HOSTED_MAX_TOKENS,
  HOSTED_TIMEOUT_MS,
  LIST_TIMEOUT_MS,
  LOCAL_TIMEOUT_MS,
  OPENROUTER_MAX_TOKENS,
  OPENROUTER_TIMEOUT_MS,
  ProviderError,
  assertUsable,
  providerName,
  requestJson,
  stripThinking,
} from "./http";
import type { ChatRequest, LlmMessage, ToolCall, ToolCallResponse } from "./types";

interface Completion {
  choices?: Array<{
    message?: { content?: string | null; refusal?: string | null; tool_calls?: ToolCall[] };
    finish_reason?: string;
  }>;
}

/**
 * The fields that differ between providers. OpenRouter's are what the app has
 * always sent. Newer OpenAI models reject `max_tokens` and `temperature`.
 * Custom gets neither a limit nor JSON mode: servers disagree on both, and a
 * limit above a local model's context is itself an error.
 */
function providerFields(config: AiConfig, request: ChatRequest): Record<string, unknown> {
  const json = request.jsonMode ? { response_format: { type: "json_object" } } : {};
  switch (config.provider) {
    case "openrouter":
      return { temperature: 0.7, max_tokens: OPENROUTER_MAX_TOKENS, ...json };
    case "openai":
      return { max_completion_tokens: HOSTED_MAX_TOKENS, ...json };
    case "huggingface":
      return { max_tokens: HOSTED_MAX_TOKENS };
    default:
      return {};
  }
}

function toWire({ native: _native, ...message }: LlmMessage): Omit<LlmMessage, "native"> {
  return message;
}

export async function openAiCompatibleChat(
  config: AiConfig,
  request: ChatRequest
): Promise<ToolCallResponse> {
  const isOpenRouter = config.provider === "openrouter";
  const data = await requestJson<Completion>(config, `${config.baseUrl}/chat/completions`, {
    timeoutMs: isOpenRouter
      ? OPENROUTER_TIMEOUT_MS
      : config.provider === "custom"
        ? LOCAL_TIMEOUT_MS
        : HOSTED_TIMEOUT_MS,
    headers: isOpenRouter
      ? {
          "HTTP-Referer": config.siteUrl ?? "app://electron",
          "X-Title": config.siteName ?? "iPodRocks",
        }
      : undefined,
    body: {
      model: config.model,
      messages: request.messages.map(toWire),
      ...providerFields(config, request),
      ...(request.tools ? { tools: request.tools, tool_choice: "auto" } : {}),
    },
  });

  const choice = data.choices?.[0];
  const message = choice?.message;
  const calls = message?.tool_calls ?? [];
  const text = isOpenRouter ? (message?.content ?? "") : stripThinking(message?.content ?? "");

  if (!isOpenRouter) {
    if (message?.refusal || choice?.finish_reason === "content_filter") {
      throw new ProviderError(
        `${providerName(config)} declined to answer this request.`
      );
    }
    assertUsable(config, {
      cutOff: choice?.finish_reason === "length",
      text,
      hasToolCalls: calls.length > 0,
      jsonMode: request.jsonMode,
    });
  }

  if (request.tools && (calls.length > 0 || choice?.finish_reason === "tool_calls")) {
    return {
      kind: "tool_calls",
      calls,
      message: { role: "assistant", content: null, tool_calls: calls },
    };
  }
  return { kind: "text", content: text };
}

/** OpenAI lists everything it hosts; these cannot hold a conversation. */
const NOT_CHAT = [
  "embedding", "whisper", "tts", "dall-e", "moderation", "image", "audio",
  "realtime", "transcribe", "sora", "babbage", "davinci", "instruct",
];

interface ModelList {
  data?: Array<{
    id?: unknown;
    supported_parameters?: unknown;
    providers?: Array<{ supports_tools?: unknown }>;
  }>;
}

export async function openAiCompatibleModels(config: AiConfig): Promise<AiModel[]> {
  const list = await requestJson<ModelList>(config, `${config.baseUrl}/models`, {
    method: "GET",
    timeoutMs: LIST_TIMEOUT_MS,
  });
  const models: AiModel[] = [];
  for (const entry of Array.isArray(list?.data) ? list.data : []) {
    if (typeof entry?.id !== "string") continue;
    const id = entry.id;
    if (config.provider === "openai" && NOT_CHAT.some((word) => id.includes(word))) continue;
    if (Array.isArray(entry.supported_parameters)) {
      models.push({ id, tools: entry.supported_parameters.includes("tools") });
    } else if (Array.isArray(entry.providers)) {
      models.push({ id, tools: entry.providers.some((p) => p?.supports_tools === true) });
    } else {
      models.push({ id });
    }
  }
  return models;
}
