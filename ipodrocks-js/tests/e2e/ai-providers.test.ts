/**
 * E2E — issue #165: Rocksy and Savant on something other than OpenRouter.
 *
 * One fake server speaks both Ollama's API and the OpenAI-compatible one. The
 * user sets Ollama up in Settings with no key, Rocksy appears without a
 * restart, calls a tool and answers, and Savant builds a playlist. Then the
 * same through Custom, with a key, which must not follow the URL to another
 * server.
 *
 * Run: npm run build && npx playwright test tests/e2e/ai-providers.test.ts
 */
import * as fs from "fs";
import * as http from "http";
import * as os from "os";
import * as path from "path";
import type { AddressInfo } from "net";
import { spawnSync } from "child_process";
import { test, expect, type Page } from "@playwright/test";
import type { AiSettings } from "../../src/shared/ai-providers";
import { launchApp, type LaunchedApp } from "./electron-launcher";

interface Seen {
  url: string;
  authorization: string | undefined;
  body: {
    messages?: Array<{ role: string; content: string | null }>;
    tools?: unknown[];
    options?: { num_ctx?: number };
  };
}

interface FakeAi {
  origin: string;
  seen: Seen[];
  close: () => Promise<void>;
}

/** Calls a tool when offered some, and picks every track Savant offers. */
function decide(body: Seen["body"]): { tool: boolean; text: string } {
  const messages = body.messages ?? [];
  const last = messages[messages.length - 1];
  if (last?.role === "tool") return { tool: false, text: `Rocksy read: ${last.content?.slice(0, 40)}` };
  if (body.tools) return { tool: true, text: "" };
  const prompt = last?.content ?? "";
  if (prompt.includes("selectedTrackIds")) {
    const ids = [...prompt.matchAll(/"id": (\d+)/g)].map((m) => Number(m[1]));
    return {
      tool: false,
      text: `Here it is:\n${JSON.stringify({ selectedTrackIds: ids, playlistName: "Local Mix", reasoning: "r" })}`,
    };
  }
  return { tool: false, text: "OK" };
}

async function startFakeAi(): Promise<FakeAi> {
  const seen: Seen[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      const body = raw ? (JSON.parse(raw) as Seen["body"]) : {};
      const url = req.url ?? "";
      seen.push({ url, authorization: req.headers.authorization, body });
      const reply = (json: unknown) => {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify(json));
      };
      if (url === "/api/tags") {
        reply({
          models: [
            { name: "fake-tools:8b", capabilities: ["completion", "tools"] },
            { name: "fake-plain:1b", capabilities: ["completion"] },
          ],
        });
      } else if (url === "/v1/models") {
        reply({ data: [{ id: "fake-custom" }] });
      } else if (url === "/api/chat") {
        const { tool, text } = decide(body);
        reply({
          message: tool
            ? { role: "assistant", content: "", tool_calls: [{ function: { name: "library_list_genres", arguments: {} } }] }
            : { role: "assistant", content: text },
          done_reason: "stop",
        });
      } else if (url === "/v1/chat/completions") {
        const { tool, text } = decide(body);
        reply({
          choices: [
            {
              finish_reason: tool ? "tool_calls" : "stop",
              message: tool
                ? {
                    content: null,
                    tool_calls: [
                      { id: "c1", type: "function", function: { name: "library_list_genres", arguments: "{}" } },
                    ],
                  }
                : { content: text },
            },
          ],
        });
      } else {
        res.statusCode = 404;
        res.end("not found");
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return {
    origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    seen,
    close: () =>
      new Promise<void>((r) => {
        server.closeAllConnections();
        server.close(() => r());
      }),
  };
}

let launched: LaunchedApp;
let libDir: string;
let ai: FakeAi;
let other: FakeAi;

interface ApiWindow {
  api: { invoke: (channel: string, ...args: unknown[]) => Promise<unknown> };
}

test.beforeEach(async () => {
  libDir = fs.mkdtempSync(path.join(os.homedir(), ".ipr-e2e-ai-"));
  ai = await startFakeAi();
  other = await startFakeAi();
  launched = await launchApp();
});

test.afterEach(async () => {
  await launched?.cleanup();
  await ai?.close();
  await other?.close();
  fs.rmSync(libDir, { recursive: true, force: true });
});

function invoke<T = unknown>(window: Page, channel: string, ...args: unknown[]): Promise<T> {
  return window.evaluate(
    ([c, a]) => (window as unknown as ApiWindow).api.invoke(c as string, ...(a as unknown[])),
    [channel, args] as const
  ) as Promise<T>;
}

async function readyWindow(): Promise<Page> {
  const window = await launched.app.firstWindow();
  await window.waitForLoadState("domcontentloaded");
  await window.waitForFunction(
    () => typeof (window as unknown as { api?: { invoke?: unknown } }).api?.invoke === "function",
    null,
    { timeout: 15_000 }
  );
  return window;
}

async function openAiSettings(window: Page, provider: string): Promise<void> {
  await window.getByRole("button", { name: "Settings" }).click();
  await window.getByTestId("ai-provider").getByRole("button").click();
  await window.getByRole("option", { name: provider, exact: true }).click();
}

async function save(window: Page): Promise<void> {
  await window.getByRole("button", { name: "Save", exact: true }).click();
  await window.waitForSelector('[role="dialog"]', { state: "detached", timeout: 10_000 });
}

test("Ollama with no key runs Rocksy and Savant", async () => {
  test.setTimeout(120_000);
  for (let i = 1; i <= 6; i++) {
    const made = spawnSync("ffmpeg", [
      "-v", "error", "-y", "-f", "lavfi", "-i", `sine=frequency=${200 + i * 50}:duration=1`,
      "-metadata", `title=Song ${i}`, "-metadata", `artist=Tester ${i}`, "-metadata", `album=Album ${i}`, "-metadata", "genre=Testwave",
      path.join(libDir, `song${i}.flac`),
    ]);
    test.skip(made.status !== 0, "ffmpeg unavailable — cannot seed a library");
  }
  const window = await readyWindow();
  const folder = { name: "AI Lib", path: libDir, contentType: "music" };
  await invoke(window, "library:addFolder", folder);
  await invoke(window, "library:scan", { folders: [folder] });

  // Nothing is configured, so Rocksy is not offered.
  await expect(window.getByTitle("Ask Rocksy")).toHaveCount(0);

  await openAiSettings(window, "Ollama");
  await expect(window.getByLabel("API URL")).toHaveValue("http://localhost:11434");
  await window.getByLabel("API URL").fill(`${ai.origin}/`);
  await window.getByRole("button", { name: "Load models" }).click();
  const models = window.getByTestId("ai-models");
  await expect(models.getByRole("button", { name: /fake-plain/ })).toContainText("no tools");
  await models.getByRole("button", { name: "fake-tools:8b" }).click();
  await expect(window.getByLabel("Model", { exact: true })).toHaveValue("fake-tools:8b");
  await window.getByLabel(/Context size/).fill("32000");
  await window.getByRole("button", { name: "Test Connection" }).click();
  await expect(window.getByTestId("ai-status")).toContainText("Connected");
  await save(window);

  // Rocksy appears without a restart, calls a tool and reads its answer.
  await window.getByTitle("Ask Rocksy").click();
  await window.getByPlaceholder("Ask about your library…").fill("Which genres do I have?");
  await window.getByRole("button", { name: "Send" }).click();
  await expect(window.getByText(/Rocksy read:.*Testwave/)).toBeVisible({ timeout: 20_000 });

  const generated = await invoke<{ name?: string; trackCount?: number; error?: string }>(
    window,
    "savant:generate",
    { mood: "calm", adventureLevel: "adventurous", targetCount: 6 }
  );
  expect(generated).toMatchObject({ name: "Local Mix", trackCount: 6 });

  const chats = ai.seen.filter((s) => s.url === "/api/chat");
  expect(chats.length).toBeGreaterThanOrEqual(4);
  expect(chats.every((s) => s.body.options?.num_ctx === 32000)).toBe(true);
  expect(ai.seen.every((s) => s.authorization === undefined)).toBe(true);
});

test("Custom sends its key to its own server only, and switching keeps each setup", async () => {
  const window = await readyWindow();
  await openAiSettings(window, "Custom");
  await window.getByLabel("API URL").fill(`${ai.origin}/v1/chat/completions`);
  await window.getByLabel("API Key (optional)").fill("custom-e2e-key-4321");
  await window.getByLabel("Model", { exact: true }).fill("fake-custom");
  await save(window);

  await window.getByTitle("Ask Rocksy").click();
  await window.getByPlaceholder("Ask about your library…").fill("Which genres do I have?");
  await window.getByRole("button", { name: "Send" }).click();
  await expect(window.getByText(/Rocksy read:/)).toBeVisible({ timeout: 20_000 });
  expect(ai.seen.length).toBeGreaterThan(0);
  expect(ai.seen.every((s) => s.authorization === "Bearer custom-e2e-key-4321")).toBe(true);

  // Point the saved key at another server: refused before anything is sent.
  await window.getByRole("button", { name: "Settings" }).click();
  await expect(window.getByLabel("API URL")).toHaveValue(`${ai.origin}/v1`);
  await window.getByLabel("API URL").fill(`${other.origin}/v1`);
  await window.getByRole("button", { name: "Test Connection" }).click();
  await expect(window.getByTestId("ai-status")).toContainText("another server");
  await window.getByRole("button", { name: "Load models" }).click();
  await expect(window.getByTestId("ai-status")).toContainText("another server");
  await window.getByRole("button", { name: "Save", exact: true }).click();
  await expect(window.getByText(/another server/).last()).toBeVisible();
  expect(other.seen).toHaveLength(0);

  // Switch away and look back: Custom's setup is still there.
  await window.getByTestId("ai-provider").getByRole("button").click();
  await window.getByRole("option", { name: "Ollama", exact: true }).click();
  await window.getByLabel("Model", { exact: true }).fill("fake-tools:8b");
  await save(window);
  const settings = await invoke<AiSettings>(window, "settings:getAiSettings");
  expect(settings.provider).toBe("ollama");
  expect(settings.providers?.custom).toMatchObject({
    apiKey: "••••••••4321",
    model: "fake-custom",
    baseUrl: `${ai.origin}/v1`,
  });
});
