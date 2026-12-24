/**
 * Claude through Anthropic's Messages API and SDK, not its OpenAI-compatible
 * layer, which Anthropic describes as a way to try models out.
 */
import Anthropic from "@anthropic-ai/sdk";
import type { AiConfig, AiModel } from "../../shared/ai-providers";
import {
  HOSTED_MAX_TOKENS,
  HOSTED_TIMEOUT_MS,
  LIST_TIMEOUT_MS,
  ProviderError,
  assertUsable,
  errorDetail,
} from "./http";
import type { ChatRequest, LlmMessage, ToolCall, ToolCallResponse } from "./types";

type MessageParam = Anthropic.Beta.Messages.BetaMessageParam;
type ToolResult = Anthropic.Beta.Messages.BetaToolResultBlockParam;

/**
 * Everything the SDK would otherwise read from the environment is given, so a
 * stray ANTHROPIC_BASE_URL or token on the host cannot redirect the user's key.
 */
function client(config: AiConfig): Anthropic {
  return new Anthropic({ apiKey: config.apiKey, authToken: null, baseURL: config.baseUrl });
}

function toWire(messages: LlmMessage[]): { system: string; messages: MessageParam[] } {
  const system: string[] = [];
  const out: MessageParam[] = [];
  let results: ToolResult[] | null = null;

  for (const m of messages) {
    if (m.role === "tool") {
      // Every result of one assistant turn goes back in a single user message.
      if (!results) {
        results = [];
        out.push({ role: "user", content: results });
      }
      results.push({
        type: "tool_result",
        tool_use_id: m.tool_call_id ?? "",
        content: m.content ?? "",
      });
      continue;
    }
    results = null;
    if (m.role === "system") {
      if (m.content) system.push(m.content);
    } else if (m.role === "assistant" && m.native?.provider === "anthropic") {
      out.push({ role: "assistant", content: m.native.content as Anthropic.Beta.Messages.BetaContentBlockParam[] });
    } else if (m.content?.trim()) {
      out.push({ role: m.role, content: m.content });
    }
  }
  // The Savant chats open with the assistant's question; the API wants a user
  // message first. This is the same opener those chats are started with.
  if (out[0]?.role === "assistant") out.unshift({ role: "user", content: "__START__" });
  return { system: system.join("\n\n"), messages: out };
}

function translate(err: unknown): Error {
  if (err instanceof ProviderError) return err;
  if (err instanceof Anthropic.APIUserAbortError || err instanceof Anthropic.APIConnectionTimeoutError) {
    return new ProviderError(`Anthropic request timed out after ${HOSTED_TIMEOUT_MS / 1000}s`);
  }
  if (err instanceof Anthropic.APIConnectionError) {
    return new ProviderError("Could not reach Anthropic. Check your network connection.");
  }
  if (err instanceof Anthropic.APIError) {
    const detail = err.error ? errorDetail(JSON.stringify(err.error)) : errorDetail(err.message);
    return new ProviderError(`Anthropic error ${err.status}: ${detail}`);
  }
  return err instanceof Error ? err : new Error(String(err));
}

export async function anthropicChat(
  config: AiConfig,
  request: ChatRequest
): Promise<ToolCallResponse> {
  const { system, messages } = toWire(request.messages);
  try {
    const reply = await client(config).beta.messages.create(
      {
        model: config.model,
        max_tokens: HOSTED_MAX_TOKENS,
        messages,
        ...(system ? { system } : {}),
        // A declined request is retried on the model Anthropic recommends for
        // it. Models without that feature ignore "default".
        betas: ["server-side-fallback-2026-07-01"],
        fallbacks: "default",
        ...(request.tools
          ? {
              tools: request.tools.map((t) => ({
                name: t.function.name,
                description: t.function.description,
                input_schema: t.function
                  .parameters as Anthropic.Beta.Messages.BetaTool.InputSchema,
              })),
              // The tool loop resends Rocksy's long prompt on every step.
              cache_control: { type: "ephemeral" as const },
            }
          : {}),
      },
      // The signal bounds the SDK's own retries too; `timeout` is per attempt.
      { timeout: HOSTED_TIMEOUT_MS, signal: AbortSignal.timeout(HOSTED_TIMEOUT_MS) }
    );

    if (reply.stop_reason === "refusal") {
      throw new ProviderError("Claude declined to answer this request.");
    }
    if (reply.stop_reason === "model_context_window_exceeded") {
      throw new ProviderError("The conversation is too long for this model. Clear the chat and try again.");
    }

    const calls: ToolCall[] = [];
    let text = "";
    for (const block of reply.content) {
      if (block.type === "text") {
        text += block.text;
      } else if (block.type === "tool_use") {
        calls.push({
          id: block.id,
          type: "function",
          function: { name: block.name, arguments: JSON.stringify(block.input ?? {}) },
        });
      }
    }
    assertUsable(config, {
      cutOff: reply.stop_reason === "max_tokens",
      text,
      hasToolCalls: calls.length > 0,
      jsonMode: request.jsonMode,
    });
    if (reply.stop_reason === "tool_use" && calls.length > 0) {
      return {
        kind: "tool_calls",
        calls,
        message: {
          role: "assistant",
          content: null,
          tool_calls: calls,
          native: { provider: "anthropic", content: reply.content },
        },
      };
    }
    return { kind: "text", content: text };
  } catch (err) {
    throw translate(err);
  }
}

export async function anthropicModels(config: AiConfig): Promise<AiModel[]> {
  try {
    const models: AiModel[] = [];
    const pages = client(config).models.list(
      { limit: 100 },
      { timeout: LIST_TIMEOUT_MS, signal: AbortSignal.timeout(LIST_TIMEOUT_MS) }
    );
    // Every Claude model the API lists can call tools.
    for await (const model of pages) models.push({ id: model.id, tools: true });
    return models;
  } catch (err) {
    throw translate(err);
  }
}
