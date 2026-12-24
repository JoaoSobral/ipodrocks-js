/**
 * Ollama's own API rather than its OpenAI-compatible one, because only this one
 * takes `num_ctx`. Without it the server picks a context that can be as small
 * as 4,096 tokens and silently drops the start of the prompt: Rocksy's
 * instructions and tools.
 */
import { randomUUID } from "crypto";
import {
  OLLAMA_DEFAULT_CONTEXT,
  type AiConfig,
  type AiModel,
} from "../../shared/ai-providers";
import { LIST_TIMEOUT_MS, LOCAL_TIMEOUT_MS, assertUsable, requestJson, stripThinking } from "./http";
import type { ChatRequest, LlmMessage, ToolCall, ToolCallResponse } from "./types";

interface OllamaToolCall {
  id?: string;
  function?: { name?: string; arguments?: unknown };
}

interface OllamaReply {
  message?: { content?: string; tool_calls?: OllamaToolCall[] };
  done_reason?: string;
}

function parseArguments(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

/** Arguments are objects here, and a tool result names its tool. */
function toWire(messages: LlmMessage[]): Record<string, unknown>[] {
  const toolNames = new Map<string, string>();
  return messages.map((m) => {
    if (m.role === "tool") {
      return {
        role: "tool",
        content: m.content ?? "",
        tool_name: toolNames.get(m.tool_call_id ?? "") ?? "",
        ...(m.tool_call_id ? { tool_call_id: m.tool_call_id } : {}),
      };
    }
    if (!m.tool_calls) return { role: m.role, content: m.content ?? "" };
    return {
      role: m.role,
      content: m.content ?? "",
      tool_calls: m.tool_calls.map((call) => {
        toolNames.set(call.id, call.function.name);
        return {
          id: call.id,
          function: {
            name: call.function.name,
            arguments: parseArguments(call.function.arguments),
          },
        };
      }),
    };
  });
}

export async function ollamaChat(
  config: AiConfig,
  request: ChatRequest
): Promise<ToolCallResponse> {
  const data = await requestJson<OllamaReply>(config, `${config.baseUrl}/api/chat`, {
    timeoutMs: LOCAL_TIMEOUT_MS,
    body: {
      model: config.model,
      messages: toWire(request.messages),
      stream: false,
      options: { num_ctx: config.contextSize ?? OLLAMA_DEFAULT_CONTEXT },
      ...(request.jsonMode ? { format: "json" } : {}),
      ...(request.tools ? { tools: request.tools } : {}),
    },
  });

  const calls: ToolCall[] = [];
  for (const call of request.tools ? (data.message?.tool_calls ?? []) : []) {
    if (!call.function?.name) continue;
    calls.push({
      id: call.id || randomUUID(),
      type: "function",
      function: {
        name: call.function.name,
        arguments: JSON.stringify(call.function.arguments ?? {}),
      },
    });
  }
  const text = stripThinking(data.message?.content ?? "");
  assertUsable(config, {
    cutOff: data.done_reason === "length",
    text,
    hasToolCalls: calls.length > 0,
    jsonMode: request.jsonMode,
  });
  if (calls.length > 0) {
    return {
      kind: "tool_calls",
      calls,
      message: { role: "assistant", content: text, tool_calls: calls },
    };
  }
  return { kind: "text", content: text };
}

export async function ollamaModels(config: AiConfig): Promise<AiModel[]> {
  const list = await requestJson<{
    models?: Array<{ name?: unknown; capabilities?: unknown }>;
  }>(config, `${config.baseUrl}/api/tags`, { method: "GET", timeoutMs: LIST_TIMEOUT_MS });
  const models: AiModel[] = [];
  for (const entry of Array.isArray(list?.models) ? list.models : []) {
    if (typeof entry?.name !== "string") continue;
    models.push({
      id: entry.name,
      ...(Array.isArray(entry.capabilities) ? { tools: entry.capabilities.includes("tools") } : {}),
    });
  }
  return models;
}
