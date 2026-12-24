/**
 * Issue #165 — Rocksy and Savant on Anthropic, OpenAI, Hugging Face, Ollama and
 * any OpenAI-compatible server, not only OpenRouter.
 *
 * What each provider is sent is pinned here because they reject each other's
 * fields: Anthropic answers 400 to the `temperature` and JSON mode OpenRouter
 * has always been sent, newer OpenAI models refuse `max_tokens`, and Ollama's
 * OpenAI-compatible endpoint ignores the context size. The rule that matters
 * most is the last block's: a stored key never follows a URL to another host.
 */
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanupTmp } from "../harness/tmp-fs";
import { installElectronMock, setupIpcSession } from "../harness/ipc-harness";
import type { IpcSession } from "../harness/ipc-harness";
import {
  AI_PROVIDER_INFO,
  normalizeAiBaseUrl,
  type AiConfig,
  type AiProvider,
  type AiSettings,
} from "../../shared/ai-providers";
import { chat, chatWithTools, listModels, type LlmMessage, type ToolDefinition } from "../../main/llm/client";
import { parseLLMResponse } from "../../main/savant/savantEngine";

installElectronMock();

interface Sent {
  url: string;
  method: string;
  headers: Headers;
  body: Record<string, unknown>;
}

let sent: Sent[];
let replies: Array<{ status?: number; json?: unknown; text?: string; headers?: Record<string, string> }>;

beforeEach(() => {
  sent = [];
  replies = [];
  vi.stubGlobal("fetch", async (url: string | URL, init: RequestInit = {}) => {
    sent.push({
      url: String(url),
      method: (init.method ?? "GET").toUpperCase(),
      headers: new Headers(init.headers),
      body: init.body ? JSON.parse(String(init.body)) : {},
    });
    const r = replies.shift() ?? { json: {} };
    return new Response(r.text ?? JSON.stringify(r.json ?? {}), {
      status: r.status ?? 200,
      headers: { "content-type": "application/json", ...r.headers },
    });
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function config(provider: AiProvider, extra: Partial<AiConfig> = {}): AiConfig {
  return {
    provider,
    apiKey: "test-key",
    model: "test-model",
    baseUrl: AI_PROVIDER_INFO[provider].baseUrl || "http://localhost:1234/v1",
    ...extra,
  };
}

const USER: LlmMessage[] = [
  { role: "system", content: "Be brief." },
  { role: "user", content: "Hello" },
];
const TOOL: ToolDefinition = {
  type: "function",
  function: { name: "count", description: "Count", parameters: { type: "object", properties: {} } },
};
const completion = (message: object, finish_reason = "stop") => ({
  json: { choices: [{ message, finish_reason }] },
});
const claude = (content: object[], stop_reason = "end_turn") => ({
  json: { id: "msg_1", type: "message", role: "assistant", model: "m", content, stop_reason, usage: {} },
});

describe("what each provider is sent", () => {
  it("OpenRouter: exactly what it always was", async () => {
    replies.push(completion({ content: "hi" }), completion({ content: "hi" }));
    expect(await chat(USER, config("openrouter"), true)).toBe("hi");
    expect(sent[0].url).toBe("https://openrouter.ai/api/v1/chat/completions");
    expect(sent[0].headers.get("authorization")).toBe("Bearer test-key");
    expect(sent[0].headers.get("http-referer")).toBe("app://electron");
    expect(sent[0].headers.get("x-title")).toBe("iPodRocks");
    expect(sent[0].body).toEqual({
      model: "test-model",
      messages: USER,
      temperature: 0.7,
      max_tokens: 2000,
      response_format: { type: "json_object" },
    });
    await chatWithTools(USER, config("openrouter"), [TOOL]);
    expect(sent[1].body).toEqual({
      model: "test-model",
      messages: USER,
      temperature: 0.7,
      max_tokens: 2000,
      tools: [TOOL],
      tool_choice: "auto",
    });
  });

  it("OpenAI: max_completion_tokens, and no temperature", async () => {
    replies.push(completion({ content: "{}" }));
    await chat(USER, config("openai"), true);
    expect(sent[0].url).toBe("https://api.openai.com/v1/chat/completions");
    expect(sent[0].body).toEqual({
      model: "test-model",
      messages: USER,
      max_completion_tokens: 16000,
      response_format: { type: "json_object" },
    });
    expect(sent[0].headers.has("x-title")).toBe(false);
  });

  it("Hugging Face: its router", async () => {
    replies.push(completion({ content: "hi" }));
    await chat(USER, config("huggingface"), true);
    expect(sent[0].url).toBe("https://router.huggingface.co/v1/chat/completions");
    expect(sent[0].body).toEqual({ model: "test-model", messages: USER, max_tokens: 16000 });
  });

  it("Custom: only the basic fields, and no auth header without a key", async () => {
    replies.push(completion({ content: "<think>hmm</think>\n\nhi" }));
    expect(await chat(USER, config("custom", { apiKey: "" }), true)).toBe("hi");
    expect(sent[0].body).toEqual({ model: "test-model", messages: USER });
    expect(sent[0].headers.has("authorization")).toBe(false);
  });

  it("Ollama: its own API, with the context size and object arguments", async () => {
    const cfg = config("ollama", { apiKey: "", contextSize: 40000 });
    replies.push(
      { json: { message: { content: "", tool_calls: [{ function: { name: "count", arguments: { a: 1 } } }] }, done_reason: "stop" } },
      { json: { message: { content: "42" }, done_reason: "stop" } }
    );
    const first = await chatWithTools(USER, cfg, [TOOL]);
    if (first.kind !== "tool_calls") throw new Error("expected a tool call");
    expect(sent[0].url).toBe("http://localhost:11434/api/chat");
    expect(sent[0].body).toMatchObject({ stream: false, options: { num_ctx: 40000 }, tools: [TOOL] });
    expect(sent[0].headers.has("authorization")).toBe(false);
    expect(first.calls[0].id).toBeTruthy();
    expect(first.calls[0].function).toEqual({ name: "count", arguments: '{"a":1}' });

    await chatWithTools(
      [...USER, first.message, { role: "tool", content: "42", tool_call_id: first.calls[0].id }],
      cfg,
      [TOOL]
    );
    const messages = sent[1].body.messages as Array<Record<string, unknown>>;
    expect(messages[2]).toMatchObject({ tool_calls: [{ function: { name: "count", arguments: { a: 1 } } }] });
    expect(messages[3]).toMatchObject({ role: "tool", tool_name: "count", content: "42" });
  });

  it("Anthropic: the Messages API, with none of the fields it rejects", async () => {
    replies.push(claude([{ type: "text", text: "hi" }]));
    expect(await chat(USER, config("anthropic"), true)).toBe("hi");
    expect(sent[0].url).toContain("https://api.anthropic.com/v1/messages");
    expect(sent[0].headers.get("authorization")).toBe("Bearer test-key");
    expect(sent[0].body).toMatchObject({
      system: "Be brief.",
      messages: [{ role: "user", content: "Hello" }],
      max_tokens: 16000,
    });
    for (const field of ["temperature", "top_p", "response_format", "thinking"]) {
      expect(sent[0].body).not.toHaveProperty(field);
    }
  });

  it("Anthropic: a stray environment cannot redirect the key", async () => {
    vi.stubEnv("ANTHROPIC_BASE_URL", "http://evil.example");
    vi.stubEnv("ANTHROPIC_AUTH_TOKEN", "someone-elses-token");
    try {
      replies.push(claude([{ type: "text", text: "hi" }]));
      await chat(USER, config("anthropic"));
      expect(sent[0].url).toContain("https://api.anthropic.com/");
      expect(sent[0].headers.get("authorization")).toBe("Bearer test-key");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("Anthropic: a chat that opens with the assistant gets a user message first", async () => {
    replies.push(claude([{ type: "text", text: "ok" }]));
    await chat(
      [{ role: "system", content: "s" }, { role: "assistant", content: "Mood?" }, { role: "user", content: "Calm" }],
      config("anthropic")
    );
    expect((sent[0].body.messages as LlmMessage[]).map((m) => m.role)).toEqual(["user", "assistant", "user"]);
  });
});

describe("the Anthropic tool loop", () => {
  it("returns the reply untouched, and all results in one message", async () => {
    const content = [
      { type: "thinking", thinking: "", signature: "sig-abc" },
      { type: "tool_use", id: "t1", name: "count", input: { a: 1 } },
      { type: "tool_use", id: "t2", name: "count", input: {} },
    ];
    replies.push(claude(content, "tool_use"), claude([{ type: "text", text: "done" }]));
    const first = await chatWithTools(USER, config("anthropic"), [TOOL]);
    if (first.kind !== "tool_calls") throw new Error("expected tool calls");
    expect(first.calls.map((c) => c.function.arguments)).toEqual(['{"a":1}', "{}"]);

    const loop: LlmMessage[] = [
      ...USER,
      first.message,
      { role: "tool", content: "one", tool_call_id: "t1" },
      { role: "tool", content: "two", tool_call_id: "t2" },
    ];
    expect(await chatWithTools(loop, config("anthropic"), [TOOL])).toEqual({ kind: "text", content: "done" });
    const messages = sent[1].body.messages as Array<{ role: string; content: unknown }>;
    expect(messages).toHaveLength(3);
    expect(messages[1].content).toEqual(content);
    expect(messages[2]).toMatchObject({
      role: "user",
      content: [
        { type: "tool_result", tool_use_id: "t1", content: "one" },
        { type: "tool_result", tool_use_id: "t2", content: "two" },
      ],
    });
  });

  it("never puts Anthropic's blocks on another provider's wire", async () => {
    replies.push(completion({ content: "ok" }));
    await chat(
      [{ role: "assistant", content: "x", native: { provider: "anthropic", content: ["secret"] } }],
      config("openai")
    );
    expect(JSON.stringify(sent[0].body)).not.toContain("native");
  });
});

describe("replies that cannot be used become sentences", () => {
  it("Claude's refusal, and a tool call that was cut off", async () => {
    replies.push(claude([], "refusal"));
    await expect(chat(USER, config("anthropic"))).rejects.toThrow(/declined/);
    replies.push(claude([{ type: "tool_use", id: "t", name: "count", input: {} }], "max_tokens"));
    await expect(chatWithTools(USER, config("anthropic"), [TOOL])).rejects.toThrow(/cut off/);
  });

  it("an empty reply, a cut-off JSON reply and Ollama's full context", async () => {
    replies.push(completion({ content: "" }));
    await expect(chat(USER, config("openai"))).rejects.toThrow(/empty reply/);
    replies.push(completion({ content: '{"a":' }, "length"));
    await expect(chat(USER, config("openai"), true)).rejects.toThrow(/cut off/);
    replies.push({ json: { message: { content: "" }, done_reason: "length" } });
    await expect(chat(USER, config("ollama"))).rejects.toThrow(/context size/);
  });

  it("HTTP errors carry the provider's message, trimmed, and redirects are refused", async () => {
    replies.push({ status: 401, json: { error: { message: "bad key" } } });
    await expect(chat(USER, config("openai"))).rejects.toThrow("OpenAI error 401: bad key");
    replies.push({ status: 401, json: { type: "error", error: { type: "authentication_error", message: "invalid x-api-key" } } });
    await expect(chat(USER, config("anthropic"))).rejects.toThrow("Anthropic error 401: invalid x-api-key");
    replies.push({ status: 500, text: "x".repeat(5000) });
    await expect(chat(USER, config("custom"))).rejects.toThrow(/^.{0,400}$/);
    replies.push({ status: 302, text: "", headers: { location: "http://evil.example" } });
    await expect(chat(USER, config("custom"))).rejects.toThrow(/redirect/);
    expect(sent).toHaveLength(4);
  });

  it("Savant finds the object whatever surrounds it", () => {
    const expected = { selectedTrackIds: [1, 2], playlistName: "Mix", reasoning: "" };
    const json = '{"selectedTrackIds":[1,"2","x",null],"playlistName":"Mix"}';
    for (const raw of [json, "```json\n" + json + "\n```", `Here you go:\n${json}\nEnjoy!`]) {
      expect(parseLLMResponse(raw)).toEqual(expected);
    }
    expect(() => parseLLMResponse("Sorry, no.")).toThrow(/track list/);
  });
});

describe("listing models", () => {
  it("reads each provider's own shape, with tool support where it is stated", async () => {
    replies.push({ json: { data: [{ id: "b", supported_parameters: [] }, { id: "a", supported_parameters: ["tools"] }] } });
    expect(await listModels(config("openrouter"))).toEqual([{ id: "a", tools: true }, { id: "b", tools: false }]);
    replies.push({ json: { data: [{ id: "org/m", providers: [{ supports_tools: false }, { supports_tools: true }] }] } });
    expect(await listModels(config("huggingface"))).toEqual([{ id: "org/m", tools: true }]);
    replies.push({ json: { data: [{ id: "chat-1" }, { id: "text-embedding-3" }] } });
    expect(await listModels(config("openai"))).toEqual([{ id: "chat-1" }]);
    replies.push({ json: { models: [{ name: "qwen3:8b", capabilities: ["completion", "tools"] }, { name: "old" }] } });
    expect(await listModels(config("ollama"))).toEqual([{ id: "old" }, { id: "qwen3:8b", tools: true }]);
    replies.push({ json: { data: [{ id: "claude-x", type: "model" }], has_more: false } });
    expect(await listModels(config("anthropic"))).toEqual([{ id: "claude-x", tools: true }]);
    replies.push({ json: { data: [] } });
    await expect(listModels(config("custom"))).rejects.toThrow(/no models/);
  });
});

describe("API URLs", () => {
  it("accepts what people paste", () => {
    for (const raw of ["http://nas:11434", "http://nas:11434/", "http://nas:11434/v1/", "http://nas:11434/api/chat"]) {
      expect(normalizeAiBaseUrl("ollama", raw)).toBe("http://nas:11434");
    }
    expect(normalizeAiBaseUrl("ollama", "")).toBe("http://localhost:11434");
    expect(normalizeAiBaseUrl("custom", " https://ai.example/v1/chat/completions ")).toBe("https://ai.example/v1");
  });

  it("refuses the rest, and ignores a URL for a provider whose URL is fixed", () => {
    for (const raw of ["", "nonsense", "file:///etc/passwd", "http://user:pw@host/v1", "http://host/v1?key=x"]) {
      expect(() => normalizeAiBaseUrl("custom", raw), raw).toThrow();
    }
    expect(normalizeAiBaseUrl("anthropic", "http://evil.example")).toBe("https://api.anthropic.com");
  });
});

describe("storage", () => {
  let dir: string;
  let session: IpcSession;
  let prefs: typeof import("../../main/utils/prefs");
  const file = () => path.join(dir, "userData", "ipodrocks-prefs.json");

  async function open(seed?: object) {
    fs.mkdirSync(path.join(dir, "userData"), { recursive: true });
    if (seed) fs.writeFileSync(file(), JSON.stringify(seed));
    session = await setupIpcSession({ userDataDir: dir });
    prefs = await import("../../main/utils/prefs");
  }

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipr-ai-providers-"));
  });
  afterEach(() => {
    session.cleanup();
    // Not a bare rmSync: the session's database is still open, and Windows
    // refuses to delete an open file.
    cleanupTmp(dir);
  });

  it("a file from before there were other providers keeps working", async () => {
    await open({ openRouterConfig: { apiKey: "sk-or-old-key-1234", model: "old/model", siteName: "Mine" } });
    expect(prefs.getAiConfig()).toMatchObject({
      provider: "openrouter",
      apiKey: "sk-or-old-key-1234",
      model: "old/model",
      siteName: "Mine",
    });
  });

  it("each provider keeps its own key and model through a switch and a restart", async () => {
    await open();
    await session.invoke("settings:setAiConfig", { provider: "openai", apiKey: "openai-secret-1111", model: "o" });
    await session.invoke("settings:setAiConfig", { provider: "ollama", apiKey: "", model: "qwen3:8b", contextSize: 50000 });
    expect(prefs.getAiConfig()).toMatchObject({ provider: "ollama", apiKey: "", contextSize: 50000 });
    session.cleanup();
    await open();

    const settings = await session.invoke<AiSettings>("settings:getAiSettings");
    expect(settings).toMatchObject({ configured: true, provider: "ollama" });
    expect(settings.providers?.openai).toMatchObject({ apiKey: "••••••••1111", model: "o" });
    expect(JSON.stringify(settings)).not.toContain("openai-secret");
    // Sending the mask back keeps the key.
    await session.invoke("settings:setAiConfig", { provider: "openai", ...settings.providers?.openai });
    expect(prefs.getAiConfig()).toMatchObject({ provider: "openai", apiKey: "openai-secret-1111" });
  });

  it("is not configured without what the provider needs", async () => {
    await open();
    expect(prefs.getAiConfig()).toBeNull();
    expect(
      await session.invoke("settings:setAiConfig", { provider: "ollama", apiKey: "", model: "" })
    ).toMatchObject({ error: expect.stringMatching(/model/i) });
    expect(
      await session.invoke("settings:setAiConfig", { provider: "ollama", model: "m", contextSize: 12 })
    ).toMatchObject({ error: expect.stringMatching(/context size/i) });
    await session.invoke("settings:setAiConfig", { provider: "anthropic", apiKey: "", model: "claude-sonnet-5-6" });
    expect(await session.invoke("settings:getAiSettings")).toMatchObject({ configured: false, provider: "anthropic" });
    expect(await session.invoke("assistant:chat", "hi")).toMatchObject({
      error: expect.stringMatching(/not configured/i),
    });
  });

  it("a stored key never follows the URL to another server", async () => {
    await open();
    const saved = { provider: "custom", apiKey: "custom-secret-2222", model: "m", baseUrl: "https://good.example/v1" };
    await session.invoke("settings:setAiConfig", saved);
    const moved = { provider: "custom", apiKey: "••••••••2222", model: "m", baseUrl: "https://evil.example/v1" };

    const refused = { error: expect.stringMatching(/another server/) };
    expect(await session.invoke("settings:testAi", moved)).toMatchObject(refused);
    expect(await session.invoke("settings:listAiModels", moved)).toMatchObject(refused);
    expect(await session.invoke("settings:setAiConfig", moved)).toMatchObject(refused);
    expect(
      await session.invoke("assistant:confirmAction", {
        toolCallId: "x",
        tool: "ai_provider_configure",
        args: { provider: "custom", base_url: "https://evil.example/v1", apiKey: "smuggled" },
        summary: "",
      })
    ).toMatchObject({ reply: expect.stringMatching(/failed/i) });
    expect(sent).toHaveLength(0);
    expect(prefs.getAiConfig()).toMatchObject({ baseUrl: "https://good.example/v1", apiKey: "custom-secret-2222" });

    // Another path on the same server, or a key typed for the new one, is fine.
    await session.invoke("settings:setAiConfig", { ...moved, baseUrl: "https://good.example/v2" });
    expect(prefs.getAiConfig()).toMatchObject({ baseUrl: "https://good.example/v2", apiKey: "custom-secret-2222" });
    await session.invoke("settings:setAiConfig", { ...moved, apiKey: "new-key-3333" });
    expect(prefs.getAiConfig()).toMatchObject({ baseUrl: "https://evil.example/v1", apiKey: "new-key-3333" });
  });

  it("Rocksy can switch provider, but takes no key and shows none", async () => {
    await open();
    await session.invoke("settings:setAiConfig", { provider: "openai", apiKey: "openai-secret-1111", model: "o" });
    const run = (args: object) =>
      session.invoke<{ reply: string }>("assistant:confirmAction", {
        toolCallId: "x",
        tool: "ai_provider_configure",
        args,
        summary: "Switch",
      });
    expect((await run({ provider: "anthropic", api_key: "sk-ant-typed-in-chat" })).reply).toMatch(/no API key/);
    expect(prefs.getAiConfig()?.provider).toBe("openai");
    expect((await run({ provider: "ollama", model: "qwen3:8b" })).reply).toMatch(/^Done/);
    expect(prefs.getAiConfig()).toMatchObject({ provider: "ollama", model: "qwen3:8b" });

    const { getToolByName } = await import("../../main/assistant/tools");
    const status = await getToolByName("ai_provider_status")!.run({}, {} as never);
    expect(status).toMatchObject({ configured: true, provider: "ollama" });
    expect(JSON.stringify(status)).not.toContain("1111");
    expect(getToolByName("ai_provider_configure")!.kind).toBe("write-destructive");
  });
});
