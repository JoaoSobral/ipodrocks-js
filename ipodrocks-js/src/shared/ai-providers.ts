/**
 * The AI providers Rocksy and Savant can use. One list, shared by the Settings
 * card, the prefs, the IPC handlers, the LLM client and Rocksy's own tool, so
 * adding a provider is one entry here plus one arm in `main/llm/client.ts`.
 */
export const AI_PROVIDERS = [
  "openrouter",
  "anthropic",
  "openai",
  "huggingface",
  "ollama",
  "custom",
] as const;

export type AiProvider = (typeof AI_PROVIDERS)[number];

export interface AiProviderInfo {
  label: string;
  /** The API root. Fixed unless `urlEditable`, where it is only the prefill. */
  baseUrl: string;
  urlEditable: boolean;
  needsKey: boolean;
  defaultModel: string;
  keyPlaceholder: string;
  modelPlaceholder: string;
  /** Where a user gets a key, or reads about the provider. */
  helpUrl: string;
}

/** Rocksy's instructions and tools alone are about 25,000 tokens. */
export const OLLAMA_DEFAULT_CONTEXT = 40960;
export const OLLAMA_MIN_CONTEXT = 4096;
export const OLLAMA_MAX_CONTEXT = 1048576;

export const AI_PROVIDER_INFO: Record<AiProvider, AiProviderInfo> = {
  openrouter: {
    label: "OpenRouter",
    baseUrl: "https://openrouter.ai/api/v1",
    urlEditable: false,
    needsKey: true,
    defaultModel: "anthropic/claude-sonnet-4.6",
    keyPlaceholder: "sk-or-v1-...",
    modelPlaceholder: "anthropic/claude-sonnet-4.6",
    helpUrl: "https://openrouter.ai/keys",
  },
  anthropic: {
    label: "Anthropic",
    baseUrl: "https://api.anthropic.com",
    urlEditable: false,
    needsKey: true,
    defaultModel: "claude-sonnet-5-6",
    keyPlaceholder: "sk-ant-...",
    modelPlaceholder: "claude-sonnet-5-6",
    helpUrl: "https://platform.claude.com/keys/api-keys",
  },
  openai: {
    label: "OpenAI",
    baseUrl: "https://api.openai.com/v1",
    urlEditable: false,
    needsKey: true,
    defaultModel: "",
    keyPlaceholder: "sk-...",
    modelPlaceholder: "Load models to choose one",
    helpUrl: "https://platform.openai.com/api-keys",
  },
  huggingface: {
    label: "Hugging Face",
    baseUrl: "https://router.huggingface.co/v1",
    urlEditable: false,
    needsKey: true,
    defaultModel: "",
    keyPlaceholder: "hf_...",
    modelPlaceholder: "Load models to choose one",
    helpUrl: "https://huggingface.co/settings/tokens",
  },
  ollama: {
    label: "Ollama",
    baseUrl: "http://localhost:11434",
    urlEditable: true,
    needsKey: false,
    defaultModel: "",
    keyPlaceholder: "Only if your server asks for one",
    modelPlaceholder: "Load models to see what is installed",
    helpUrl: "https://ollama.com/download",
  },
  custom: {
    label: "Custom",
    baseUrl: "",
    urlEditable: true,
    needsKey: false,
    defaultModel: "",
    keyPlaceholder: "Only if your server asks for one",
    modelPlaceholder: "Model ID",
    helpUrl: "",
  },
};

/** Everything one LLM call needs. Main process only: it carries the real key. */
export interface AiConfig {
  provider: AiProvider;
  apiKey: string;
  model: string;
  baseUrl: string;
  /** Ollama only. */
  contextSize?: number;
  /** OpenRouter attribution headers. */
  siteUrl?: string;
  siteName?: string;
}

/** What Settings sends to save, test or list models. */
export interface AiConfigInput {
  provider: AiProvider;
  /** Undefined, or the masked value read back: keep the stored key. */
  apiKey?: string;
  model?: string;
  baseUrl?: string;
  contextSize?: number;
}

export interface AiProviderSettings {
  /** Masked, or empty when no key is stored. */
  apiKey: string;
  model: string;
  baseUrl: string;
  contextSize?: number;
}

/** `configured` is all a web guest gets. */
export interface AiSettings {
  configured: boolean;
  provider?: AiProvider;
  providers?: Record<AiProvider, AiProviderSettings>;
}

export interface AiModel {
  id: string;
  /** Whether it can call tools, which Rocksy needs. Absent when unknown. */
  tools?: boolean;
}

export function isAiProvider(value: unknown): value is AiProvider {
  return typeof value === "string" && (AI_PROVIDERS as readonly string[]).includes(value);
}

/** Endpoint paths people paste along with the API root. */
const PASTED_SUFFIXES: Partial<Record<AiProvider, string[]>> = {
  ollama: ["/api/chat", "/api/tags", "/v1/chat/completions", "/api", "/v1"],
  custom: ["/chat/completions", "/models"],
};

/**
 * The canonical form of an API root, or a thrown sentence for the user. A fixed
 * provider always answers its own URL, whatever was sent. The sentences spell no
 * URL: the IPC layer blanks out anything that looks like a path.
 */
export function normalizeAiBaseUrl(provider: AiProvider, raw: unknown): string {
  const info = AI_PROVIDER_INFO[provider];
  if (!info.urlEditable) return info.baseUrl;
  const text = typeof raw === "string" ? raw.trim() : "";
  if (!text) {
    if (info.baseUrl) return info.baseUrl;
    throw new Error("Enter the API URL");
  }
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new Error("The API URL is not valid");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("The API URL must start with http or https");
  }
  if (url.username || url.password) {
    throw new Error("Put the key in the API key field, not in the URL");
  }
  if (url.search || url.hash) {
    throw new Error("The API URL cannot contain ? or #");
  }
  let path = stripTrailingSlashes(url.pathname);
  for (const suffix of PASTED_SUFFIXES[provider] ?? []) {
    if (path.endsWith(suffix)) {
      path = stripTrailingSlashes(path.slice(0, -suffix.length));
      break;
    }
  }
  return url.origin + path;
}

function stripTrailingSlashes(path: string): string {
  let end = path.length;
  while (end > 0 && path[end - 1] === "/") end--;
  return path.slice(0, end);
}
