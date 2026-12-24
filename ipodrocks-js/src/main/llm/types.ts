import type { AiProvider } from "../../shared/ai-providers";

export interface ToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

export interface LlmMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null;
  tool_calls?: ToolCall[];
  tool_call_id?: string;
  /**
   * The reply exactly as the provider sent it. Anthropic requires its own
   * content blocks (thinking included) back unmodified inside a tool loop, so
   * they travel with the message. Never put on the wire to another provider.
   */
  native?: { provider: AiProvider; content: unknown };
}

export interface ToolDefinition {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

export type ToolCallResponse =
  | { kind: "text"; content: string }
  | {
      kind: "tool_calls";
      calls: ToolCall[];
      /** Append this, as is, before the tool results. */
      message: LlmMessage;
    };

export interface ChatRequest {
  messages: LlmMessage[];
  jsonMode?: boolean;
  tools?: ToolDefinition[];
}
