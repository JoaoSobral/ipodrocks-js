import { useCallback, useEffect, useState } from "react";
import {
  AI_PROVIDERS,
  AI_PROVIDER_INFO,
  type AiConfigInput,
  type AiModel,
  type AiProvider,
  type AiProviderSettings,
} from "@shared/ai-providers";
import { Button } from "../common/Button";
import { Card } from "../common/Card";
import { Input } from "../common/Input";
import { Select } from "../common/Select";
import { getAiSettings, listAiModels, setAiConfig, testAiConnection } from "../../ipc/api";
import type { SettingsWriteResult } from "../../ipc/api";

type Drafts = Record<AiProvider, AiProviderSettings>;

type Status =
  | { kind: "idle" }
  | { kind: "busy"; what: "test" | "models" }
  | { kind: "ok"; message: string }
  | { kind: "error"; message: string };

function emptyDrafts(): Drafts {
  const drafts = {} as Drafts;
  for (const id of AI_PROVIDERS) {
    const { baseUrl, defaultModel } = AI_PROVIDER_INFO[id];
    drafts[id] = { apiKey: "", model: defaultModel, baseUrl };
  }
  return drafts;
}

/**
 * The form's state, held by SettingsPanel because its one Save button writes
 * every section. Each provider keeps its own draft, so looking at another one
 * loses nothing that was typed.
 */
export function useAiProviderForm(open: boolean) {
  const [provider, setProvider] = useState<AiProvider>("openrouter");
  const [drafts, setDrafts] = useState<Drafts>(emptyDrafts);
  // Saving a form that never loaded would overwrite the stored key with blanks.
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setLoaded(false);
    getAiSettings().then((settings) => {
      if (cancelled || !("configured" in settings)) return;
      setProvider(settings.provider ?? "openrouter");
      setDrafts(settings.providers ?? emptyDrafts());
      setLoaded(true);
    });
    return () => {
      cancelled = true;
    };
  }, [open]);

  const draft = drafts[provider];
  const update = useCallback(
    (patch: Partial<AiProviderSettings>) =>
      setDrafts((all) => ({ ...all, [provider]: { ...all[provider], ...patch } })),
    [provider]
  );
  const input: AiConfigInput = { provider, ...draft };
  const save = async (): Promise<SettingsWriteResult> => {
    if (loaded) return setAiConfig(input);
  };

  return { provider, setProvider, draft, update, input, save };
}

export function AiProviderCard({ form }: { form: ReturnType<typeof useAiProviderForm> }) {
  const { provider, setProvider, draft, update, input } = form;
  const info = AI_PROVIDER_INFO[provider];
  const [status, setStatus] = useState<Status>({ kind: "idle" });
  const [models, setModels] = useState<AiModel[] | null>(null);
  const [filter, setFilter] = useState("");

  function selectProvider(next: AiProvider) {
    setProvider(next);
    setModels(null);
    setFilter("");
    setStatus({ kind: "idle" });
  }

  function edit(patch: Partial<AiProviderSettings>) {
    update(patch);
    setStatus({ kind: "idle" });
  }

  async function run(what: "test" | "models", action: () => Promise<Status>) {
    setStatus({ kind: "busy", what });
    try {
      setStatus(await action());
    } catch (err) {
      setStatus({ kind: "error", message: err instanceof Error ? err.message : String(err) });
    }
  }

  const test = () =>
    run("test", async () => {
      const result = await testAiConnection(input);
      return result.ok
        ? { kind: "ok", message: "Connected. Click Save to use it." }
        : { kind: "error", message: result.error ?? "Connection failed" };
    });

  const loadModels = () =>
    run("models", async () => {
      const result = await listAiModels(input);
      if ("error" in result) return { kind: "error", message: result.error };
      setModels(result.models);
      setFilter("");
      return { kind: "idle" };
    });

  const busy = status.kind === "busy";
  const wanted = filter.trim().toLowerCase();
  const shown = models?.filter((m) => m.id.toLowerCase().includes(wanted)) ?? [];

  return (
    <Card title="AI provider" subtitle="The AI model behind Rocksy and Savant playlists.">
      <div className="space-y-4">
        <Select
          label="Provider"
          testId="ai-provider"
          options={AI_PROVIDERS.map((id) => ({ value: id, label: AI_PROVIDER_INFO[id].label }))}
          value={provider}
          onChange={(value) => selectProvider(value as AiProvider)}
          disabled={busy}
        />
        {info.urlEditable && (
          <Input
            label="API URL"
            value={draft.baseUrl}
            onChange={(e) => edit({ baseUrl: e.target.value })}
            placeholder={info.baseUrl || "http://localhost:1234/v1"}
          />
        )}
        <Input
          label={info.needsKey ? "API Key" : "API Key (optional)"}
          id="input-ai-api-key"
          type="password"
          value={draft.apiKey}
          onChange={(e) => edit({ apiKey: e.target.value })}
          placeholder={info.keyPlaceholder}
        />
        <Input
          label="Model"
          value={draft.model}
          onChange={(e) => edit({ model: e.target.value })}
          placeholder={info.modelPlaceholder}
        />
        {models && (
          <div className="rounded-lg border border-border p-2 space-y-2" data-testid="ai-models">
            <Input
              aria-label="Filter models"
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
              placeholder={`Filter ${models.length} model${models.length === 1 ? "" : "s"}`}
            />
            <div className="max-h-40 overflow-auto">
              {shown.map((m) => (
                <button
                  key={m.id}
                  type="button"
                  onClick={() => {
                    edit({ model: m.id });
                    setModels(null);
                  }}
                  className="w-full flex justify-between gap-2 px-2 py-1 rounded text-left text-xs text-foreground hover:bg-muted/50"
                >
                  <span className="truncate">{m.id}</span>
                  {m.tools === false && (
                    <span className="shrink-0 text-muted-foreground">no tools: Savant only</span>
                  )}
                </button>
              ))}
              {shown.length === 0 && (
                <p className="px-2 py-1 text-xs text-muted-foreground">No model matches.</p>
              )}
            </div>
          </div>
        )}
        {provider === "ollama" && (
          <Input
            label="Context size (tokens)"
            type="number"
            value={draft.contextSize ?? ""}
            onChange={(e) =>
              edit({ contextSize: e.target.value === "" ? undefined : Number(e.target.value) })
            }
            tooltip="How much the model can read at once. Rocksy needs a large one; a larger context uses more memory."
          />
        )}
        <p className="text-xs text-muted-foreground">
          {provider === "custom"
            ? "Any OpenAI-compatible server: LM Studio, llama.cpp, vLLM and others. The URL usually ends in /v1. "
            : provider === "ollama"
              ? "Runs on your own computer, with nothing sent to an AI company. "
              : `Your library details and messages are sent to ${info.label}. `}
          {info.needsKey ? "" : "Rocksy needs a model that supports tools. "}
          {info.helpUrl && (
            <a
              href={info.helpUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="text-primary hover:underline"
            >
              {info.needsKey ? "Get an API key" : `Get ${info.label}`}
            </a>
          )}
        </p>
        <div className="flex items-center gap-3 pt-1">
          <Button size="sm" variant="secondary" disabled={busy} onClick={test}>
            {busy && status.what === "test" ? "Testing…" : "Test Connection"}
          </Button>
          <Button size="sm" variant="secondary" disabled={busy} onClick={loadModels}>
            {busy && status.what === "models" ? "Loading…" : "Load models"}
          </Button>
          {status.kind === "ok" && (
            <span className="text-xs text-success" data-testid="ai-status">{status.message}</span>
          )}
          {status.kind === "error" && (
            <span className="text-xs text-destructive" data-testid="ai-status">{status.message}</span>
          )}
        </div>
      </div>
    </Card>
  );
}
