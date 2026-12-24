import * as fs from "fs";
import * as path from "path";
import { getSecrets, getUserDataPath } from "../host";
import {
  AI_PROVIDERS,
  AI_PROVIDER_INFO,
  OLLAMA_DEFAULT_CONTEXT,
  OLLAMA_MAX_CONTEXT,
  OLLAMA_MIN_CONTEXT,
  isAiProvider,
  normalizeAiBaseUrl,
  type AiConfig,
  type AiConfigInput,
  type AiProvider,
  type AiProviderSettings,
  type AiSettings,
} from "../../shared/ai-providers";

const PREFS_FILENAME = "ipodrocks-prefs.json";

export interface HarmonicPrefs {
  /** When true, extract key/BPM during library scan. Default true. */
  scanHarmonicData?: boolean;
  /** Percent of library to process when backfilling (1–100). Default 100. */
  backfillPercent?: number;
  /** When true, use Essentia.js to analyze audio for key/BPM (not just tags). Default false. */
  analyzeWithEssentia?: boolean;
  /** Percent of library to analyze with Essentia (1–100). Sampled by genre. Default 10. */
  analyzePercent?: number;
}

export interface RatingPrefs {
  /**
   * Issue #118 follow-up: when true, a library scan makes the file's own
   * rating tag authoritative — overwriting `tracks.rating` (including
   * clearing it when the file is untagged) instead of only seeding an unrated
   * track, and resolving any open device conflicts on the tracks it touches
   * in the library's favor. Off by default: normal scans only ever seed a
   * rating no one has given yet (see rating-tag-backfill.ts / the upsert in
   * library-scanner.ts).
   */
  tagRatingAlwaysWins?: boolean;
}

/**
 * Keeping the library current. Server-wide, owner-only to change (the library
 * is shared), like every other pref here.
 */
export interface LibraryPrefs {
  /** Scan every library folder when the app (or the daemon) starts. Off by default. */
  scanOnStartup?: boolean;
  /** Unix ms — the "you haven't scanned since …" reminder stays quiet until then. */
  scanReminderSnoozeUntil?: number;
}

/**
 * Deployment shape for the web server (`src/server/`). Third-party OAuth client
 * credentials are deliberately *not* here — they come from the environment
 * only; see `src/server/config.ts` for why.
 */
export interface WebServerPrefs {
  /** Start the server alongside the desktop window. Off by default. */
  enabled?: boolean;
  /** Bind address. Loopback by default, so enabling the toggle does not put an
   *  install on the LAN before its owner has set a password. */
  host?: string;
  port?: number;
  /** The externally visible origin, e.g. `https://ipod.example.com`. */
  publicUrl?: string;
  /** Addresses whose `X-Forwarded-*` headers may be believed. */
  trustedProxies?: string[];
  /** Extra origins accepted on the WebSocket upgrade. */
  allowedOrigins?: string[];
  tls?: { certPath: string; keyPath: string } | null;
}

interface OpenRouterPrefs {
  apiKey: string;
  model: string;
  siteUrl?: string;
  siteName?: string;
}

interface AiProviderPrefs {
  apiKey?: string;
  model?: string;
  baseUrl?: string;
  contextSize?: number;
}

/**
 * OpenRouter keeps its original `openRouterConfig` slot, so a file written
 * before there were other providers needs no migration, and one written now
 * still works in an older version.
 */
interface AiPrefs {
  provider?: AiProvider;
  providers?: Partial<Record<Exclude<AiProvider, "openrouter">, AiProviderPrefs>>;
}

interface Prefs {
  mpcRemindDisabled?: boolean;
  openRouterConfig?: OpenRouterPrefs;
  ai?: AiPrefs;
  /** Encrypted keys (base64) of the providers in `ai.providers`. */
  _encAiKeys?: Partial<Record<AiProvider, string>>;
  /** Encrypted API key (base64). Present only when secret storage was available. */
  _encApiKey?: string;
  harmonic?: HarmonicPrefs;
  ratings?: RatingPrefs;
  library?: LibraryPrefs;
  /** Unix ms timestamp — auto update check is suppressed until this time. */
  updateSnoozeUntil?: number;
  /** Unix ms timestamp of the last automatic update check, throttling it to one/day. */
  lastAutoUpdateCheckAt?: number;
  /** Unix ms timestamps of recent *manual* update checks, capping requests/hour. */
  updateCheckTimestamps?: number[];
  podcastIndexConfig?: { apiKey: string; apiSecret: string };
  /** Encrypted Podcast Index API key (base64). */
  _encPodcastIndexApiKey?: string;
  /** Encrypted Podcast Index API secret (base64). */
  _encPodcastIndexSecret?: string;
  autoPodcasts?: {
    enabled?: boolean;
    refreshIntervalMinutes?: number;
    downloadDir?: string;
  };
  webServer?: WebServerPrefs;
}

// ---------------------------------------------------------------------------
// In-memory cache — avoids repeated disk reads for every getter call (F15)
// ---------------------------------------------------------------------------

let prefsCache: Prefs | null = null;

function getPrefsPath(): string {
  return path.join(getUserDataPath(), PREFS_FILENAME);
}

export function readPrefs(): Prefs {
  if (prefsCache !== null) return prefsCache;
  try {
    const p = getPrefsPath();
    if (fs.existsSync(p)) {
      const raw = fs.readFileSync(p, "utf-8");
      const parsed = JSON.parse(raw) as Prefs;

      // Decrypt API key if it was stored encrypted (F1)
      if (parsed._encApiKey && getSecrets().isEncryptionAvailable()) {
        try {
          const buf = Buffer.from(parsed._encApiKey, "base64");
          const decrypted = getSecrets().decryptString(buf);
          if (parsed.openRouterConfig) {
            parsed.openRouterConfig.apiKey = decrypted;
          } else {
            parsed.openRouterConfig = { apiKey: decrypted, model: "" };
          }
          delete parsed._encApiKey;
        } catch {
          // Decryption failed — fall through, apiKey may be missing
        }
      }

      decryptAiKeys(parsed);

      // Decrypt Podcast Index API key
      if (parsed._encPodcastIndexApiKey && getSecrets().isEncryptionAvailable()) {
        try {
          const buf = Buffer.from(parsed._encPodcastIndexApiKey, "base64");
          const decrypted = getSecrets().decryptString(buf);
          if (parsed.podcastIndexConfig) {
            parsed.podcastIndexConfig.apiKey = decrypted;
          } else {
            parsed.podcastIndexConfig = { apiKey: decrypted, apiSecret: "" };
          }
          delete parsed._encPodcastIndexApiKey;
        } catch {
          // Decryption failed — fall through
        }
      }

      // Decrypt Podcast Index API secret
      if (parsed._encPodcastIndexSecret && getSecrets().isEncryptionAvailable()) {
        try {
          const buf = Buffer.from(parsed._encPodcastIndexSecret, "base64");
          const decrypted = getSecrets().decryptString(buf);
          if (parsed.podcastIndexConfig) {
            parsed.podcastIndexConfig.apiSecret = decrypted;
          } else {
            parsed.podcastIndexConfig = { apiKey: "", apiSecret: decrypted };
          }
          delete parsed._encPodcastIndexSecret;
        } catch {
          // Decryption failed — fall through
        }
      }

      prefsCache = parsed;
      return parsed;
    }
  } catch {
    // ignore
  }
  prefsCache = {};
  return prefsCache;
}

function decryptAiKeys(prefs: Prefs): void {
  if (!prefs._encAiKeys || !getSecrets().isEncryptionAvailable()) return;
  const providers = { ...prefs.ai?.providers };
  const failed: Prefs["_encAiKeys"] = {};
  for (const [id, encrypted] of Object.entries(prefs._encAiKeys)) {
    if (!isAiProvider(id) || id === "openrouter" || typeof encrypted !== "string") continue;
    try {
      const apiKey = getSecrets().decryptString(Buffer.from(encrypted, "base64"));
      providers[id] = { ...providers[id], apiKey };
    } catch {
      failed[id] = encrypted; // keep it: another host may still be able to read it
    }
  }
  prefs.ai = { ...prefs.ai, providers };
  if (Object.keys(failed).length > 0) prefs._encAiKeys = failed;
  else delete prefs._encAiKeys;
}

/** Works on the copy about to be written, never on the cached object. */
function encryptAiKeys(toWrite: Prefs): void {
  if (!toWrite.ai?.providers) return;
  const providers = { ...toWrite.ai.providers };
  const encrypted: NonNullable<Prefs["_encAiKeys"]> = { ...toWrite._encAiKeys };
  for (const id of Object.keys(providers) as (keyof typeof providers)[]) {
    const apiKey = providers[id]?.apiKey;
    if (!apiKey) continue;
    if (!getSecrets().isEncryptionAvailable()) {
      console.warn("[prefs] secret storage unavailable, API key stored in plaintext");
      continue;
    }
    try {
      encrypted[id] = getSecrets().encryptString(apiKey).toString("base64");
      providers[id] = { ...providers[id], apiKey: "" };
    } catch {
      console.warn("[prefs] secret storage encryption failed, storing key in plaintext");
    }
  }
  toWrite.ai = { ...toWrite.ai, providers };
  if (Object.keys(encrypted).length > 0) toWrite._encAiKeys = encrypted;
}

function writePrefs(prefs: Prefs): void {
  try {
    const p = getPrefsPath();
    fs.mkdirSync(path.dirname(p), { recursive: true });

    // Encrypt API key before writing to disk (F1)
    const toWrite: Prefs = { ...prefs };
    if (toWrite.openRouterConfig?.apiKey) {
      if (getSecrets().isEncryptionAvailable()) {
        try {
          const encrypted = getSecrets().encryptString(toWrite.openRouterConfig.apiKey);
          toWrite._encApiKey = encrypted.toString("base64");
          toWrite.openRouterConfig = { ...toWrite.openRouterConfig, apiKey: "" };
        } catch {
          console.warn("[prefs] secret storage encryption failed, storing key in plaintext");
        }
      } else {
        console.warn("[prefs] secret storage unavailable, API key stored in plaintext");
      }
    }

    encryptAiKeys(toWrite);

    // Encrypt Podcast Index API key
    if (toWrite.podcastIndexConfig?.apiKey) {
      if (getSecrets().isEncryptionAvailable()) {
        try {
          const encrypted = getSecrets().encryptString(toWrite.podcastIndexConfig.apiKey);
          toWrite._encPodcastIndexApiKey = encrypted.toString("base64");
          toWrite.podcastIndexConfig = { ...toWrite.podcastIndexConfig, apiKey: "" };
        } catch {
          console.warn("[prefs] secret storage encryption failed for podcast api key");
        }
      }
    }

    // Encrypt Podcast Index API secret
    if (toWrite.podcastIndexConfig?.apiSecret) {
      if (getSecrets().isEncryptionAvailable()) {
        try {
          const encrypted = getSecrets().encryptString(toWrite.podcastIndexConfig.apiSecret);
          toWrite._encPodcastIndexSecret = encrypted.toString("base64");
          toWrite.podcastIndexConfig = { ...toWrite.podcastIndexConfig, apiSecret: "" };
        } catch {
          console.warn("[prefs] secret storage encryption failed for podcast secret");
        }
      }
    }

    const tmp = p + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify(toWrite, null, 2), "utf-8");
    fs.renameSync(tmp, p);

    // Update cache with the unencrypted version (F15)
    prefsCache = prefs;
  } catch (err) {
    console.error("[prefs] write failed:", err);
  }
}

export function getMpcRemindDisabled(): boolean {
  return readPrefs().mpcRemindDisabled === true;
}

export function setMpcRemindDisabled(value: boolean): void {
  const prefs = readPrefs();
  prefs.mpcRemindDisabled = value;
  writePrefs(prefs);
}

export const AI_NOT_CONFIGURED = "AI is not configured. Choose a provider in Settings.";

const MASK = "••••••••";

function selectedAiProvider(): AiProvider {
  const provider = readPrefs().ai?.provider;
  return isAiProvider(provider) ? provider : "openrouter";
}

/** What is stored for one provider, with its defaults filled in. */
function storedAiConfig(provider: AiProvider): AiConfig {
  const prefs = readPrefs();
  const info = AI_PROVIDER_INFO[provider];
  if (provider === "openrouter") {
    const { apiKey, model, siteUrl, siteName } = prefs.openRouterConfig ?? { apiKey: "", model: "" };
    return {
      provider,
      apiKey: apiKey?.trim() ?? "",
      model: model?.trim() || info.defaultModel,
      baseUrl: info.baseUrl,
      siteUrl,
      siteName,
    };
  }
  const stored = prefs.ai?.providers?.[provider];
  return {
    provider,
    apiKey: stored?.apiKey ?? "",
    model: stored?.model || info.defaultModel,
    baseUrl: info.urlEditable ? (stored?.baseUrl ?? info.baseUrl) : info.baseUrl,
    ...(provider === "ollama"
      ? { contextSize: stored?.contextSize ?? OLLAMA_DEFAULT_CONTEXT }
      : {}),
  };
}

/** The provider in use, or null while it lacks something it needs. */
export function getAiConfig(): AiConfig | null {
  const config = storedAiConfig(selectedAiProvider());
  if (!config.model || !config.baseUrl) return null;
  if (AI_PROVIDER_INFO[config.provider].needsKey && !config.apiKey) return null;
  return config;
}

/** The Settings view: every key masked, last four characters at most. */
export function getAiSettings(): Required<AiSettings> {
  const providers = {} as Record<AiProvider, AiProviderSettings>;
  for (const id of AI_PROVIDERS) {
    const { apiKey, model, baseUrl, contextSize } = storedAiConfig(id);
    providers[id] = {
      apiKey: !apiKey ? "" : apiKey.length >= 8 ? MASK + apiKey.slice(-4) : MASK,
      model,
      baseUrl,
      ...(contextSize !== undefined ? { contextSize } : {}),
    };
  }
  return { configured: getAiConfig() !== null, provider: selectedAiProvider(), providers };
}

/**
 * Turns what a client sent into a config, or throws a sentence for the user.
 *
 * The one place a stored key is joined to a URL, so the rule lives here: **a
 * stored key never follows a URL to another host.** Saving, testing, listing
 * models and Rocksy's tool all come through it; without it any of them would
 * hand the key to whatever server was typed in.
 */
export function resolveAiConfig(input: AiConfigInput): AiConfig {
  if (!isAiProvider(input?.provider)) throw new Error("Unknown AI provider");
  const { provider } = input;
  const stored = storedAiConfig(provider);
  const baseUrl = normalizeAiBaseUrl(provider, input.baseUrl ?? stored.baseUrl);

  let apiKey: string;
  if (typeof input.apiKey === "string" && !input.apiKey.includes("•")) {
    apiKey = input.apiKey.trim();
  } else {
    apiKey = stored.apiKey;
    if (apiKey && new URL(baseUrl).origin !== new URL(stored.baseUrl).origin) {
      throw new Error("The API URL now points to another server. Enter the API key for it again, or clear it.");
    }
  }

  const config: AiConfig = {
    ...stored,
    apiKey,
    baseUrl,
    model: typeof input.model === "string" ? input.model.trim() || stored.model : stored.model,
  };
  if (provider === "ollama" && input.contextSize !== undefined) {
    const size = input.contextSize;
    if (!Number.isInteger(size) || size < OLLAMA_MIN_CONTEXT || size > OLLAMA_MAX_CONTEXT) {
      throw new Error(
        `The context size must be a whole number between ${OLLAMA_MIN_CONTEXT} and ${OLLAMA_MAX_CONTEXT}`
      );
    }
    config.contextSize = size;
  }
  return config;
}

/** Saves one provider and makes it the one in use. */
export function setAiConfig(config: AiConfig): void {
  const prefs = readPrefs();
  const { provider, apiKey, model, baseUrl, contextSize, siteUrl, siteName } = config;
  // A key that could not be decrypted here is replaced by a new one, but not
  // dropped by a save that never mentioned it.
  if (apiKey && prefs._encAiKeys) {
    prefs._encAiKeys = { ...prefs._encAiKeys };
    delete prefs._encAiKeys[provider];
  }
  if (provider === "openrouter") {
    if (apiKey) delete prefs._encApiKey;
    prefs.openRouterConfig = apiKey ? { apiKey, model, siteUrl, siteName } : undefined;
    prefs.ai = { ...prefs.ai, provider };
  } else {
    prefs.ai = {
      provider,
      providers: {
        ...prefs.ai?.providers,
        [provider]: {
          apiKey,
          model,
          ...(AI_PROVIDER_INFO[provider].urlEditable ? { baseUrl } : {}),
          ...(contextSize !== undefined ? { contextSize } : {}),
        },
      },
    };
  }
  writePrefs(prefs);
}

export function getUpdateSnoozeUntil(): number | null {
  return readPrefs().updateSnoozeUntil ?? null;
}

export function setUpdateSnoozeUntil(ts: number | null): void {
  const prefs = readPrefs();
  if (ts === null) {
    delete prefs.updateSnoozeUntil;
  } else {
    prefs.updateSnoozeUntil = ts;
  }
  writePrefs(prefs);
}

export function getLastAutoUpdateCheckAt(): number | null {
  return readPrefs().lastAutoUpdateCheckAt ?? null;
}

export function setLastAutoUpdateCheckAt(ts: number): void {
  const prefs = readPrefs();
  prefs.lastAutoUpdateCheckAt = ts;
  writePrefs(prefs);
}

export function getUpdateCheckTimestamps(): number[] {
  return readPrefs().updateCheckTimestamps ?? [];
}

export function setUpdateCheckTimestamps(timestamps: number[]): void {
  const prefs = readPrefs();
  prefs.updateCheckTimestamps = timestamps;
  writePrefs(prefs);
}

export function getHarmonicPrefs(): HarmonicPrefs {
  const h = readPrefs().harmonic;
  return {
    scanHarmonicData: h?.scanHarmonicData ?? true,
    backfillPercent: Math.min(100, Math.max(1, h?.backfillPercent ?? 100)),
    analyzeWithEssentia: h?.analyzeWithEssentia ?? false,
    analyzePercent: Math.min(100, Math.max(1, h?.analyzePercent ?? 10)),
  };
}

export function setHarmonicPrefs(prefs: HarmonicPrefs): void {
  const all = readPrefs();
  all.harmonic = { ...all.harmonic, ...prefs };
  writePrefs(all);
}

export function getRatingPrefs(): RatingPrefs {
  return { tagRatingAlwaysWins: readPrefs().ratings?.tagRatingAlwaysWins ?? false };
}

export function setRatingPrefs(prefs: RatingPrefs): void {
  const all = readPrefs();
  all.ratings = { ...all.ratings, ...prefs };
  writePrefs(all);
}

export function getLibraryPrefs(): Required<Pick<LibraryPrefs, "scanOnStartup">> & LibraryPrefs {
  const l = readPrefs().library;
  const snooze = l?.scanReminderSnoozeUntil;
  return {
    scanOnStartup: l?.scanOnStartup === true,
    ...(typeof snooze === "number" && Number.isFinite(snooze) ? { scanReminderSnoozeUntil: snooze } : {}),
  };
}

export function setLibraryPrefs(prefs: LibraryPrefs): void {
  const all = readPrefs();
  const next: LibraryPrefs = { ...all.library };
  if (typeof prefs.scanOnStartup === "boolean") next.scanOnStartup = prefs.scanOnStartup;
  if (typeof prefs.scanReminderSnoozeUntil === "number" && Number.isFinite(prefs.scanReminderSnoozeUntil)) {
    next.scanReminderSnoozeUntil = prefs.scanReminderSnoozeUntil;
  }
  all.library = next;
  writePrefs(all);
}

export function getPodcastIndexConfig(): { apiKey: string; apiSecret: string } | null {
  const cfg = readPrefs().podcastIndexConfig;
  if (!cfg?.apiKey?.trim() || !cfg?.apiSecret?.trim()) return null;
  return cfg;
}

export function setPodcastIndexConfig(
  config: { apiKey: string; apiSecret: string } | null
): void {
  const prefs = readPrefs();
  prefs.podcastIndexConfig = config ?? undefined;
  writePrefs(prefs);
}

/** Podcast refresh cadence bounds, in minutes. */
export const PODCAST_INTERVAL_MIN_MINUTES = 5;
export const PODCAST_INTERVAL_MAX_MINUTES = 1440;
export const PODCAST_INTERVAL_DEFAULT_MINUTES = 15;

/**
 * Is this a refresh interval the scheduler may be handed?
 *
 * It reaches `setInterval`, and Node turns a delay that is NaN, below 1 or
 * above 2^31-1 ms into **1 ms** — so `"abc"`, `{}` or `1e12` (all of which
 * `Math.max(5, x)` either passes through or turns into NaN) made the scheduler
 * refresh every feed a thousand times a second, and the value persisted in this
 * file across restarts. A finite integer inside the bounds is the only answer.
 */
export function isValidPodcastInterval(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= PODCAST_INTERVAL_MIN_MINUTES &&
    value <= PODCAST_INTERVAL_MAX_MINUTES
  );
}

/**
 * Read side of the same rule: a prefs file written by an older version (or by
 * hand) can hold anything, so a stored value is clamped when it is a finite
 * number and replaced by the default when it is not. Never throws — a bad file
 * must not stop the app launching.
 */
function readPodcastInterval(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return PODCAST_INTERVAL_DEFAULT_MINUTES;
  }
  return Math.min(
    PODCAST_INTERVAL_MAX_MINUTES,
    Math.max(PODCAST_INTERVAL_MIN_MINUTES, Math.round(value))
  );
}

export function getAutoPodcastSettings(): { enabled: boolean; refreshIntervalMinutes: number } {
  const s = readPrefs().autoPodcasts;
  return {
    // `=== true`: a stored `"false"` string is truthy.
    enabled: s?.enabled === true,
    refreshIntervalMinutes: readPodcastInterval(s?.refreshIntervalMinutes),
  };
}

/**
 * Validates everything it is given and throws before writing anything, so a
 * rejected call leaves the stored settings exactly as they were. `downloadDir`
 * is expected to have been through `validateFolderPath()` already — that check
 * needs the filesystem and lives with the IPC layer — so only its type is
 * checked here.
 */
export function setAutoPodcastSettings(settings: {
  enabled?: boolean;
  refreshIntervalMinutes?: number;
  downloadDir?: string;
}): void {
  if (settings.enabled !== undefined && typeof settings.enabled !== "boolean") {
    throw new Error("autoEnabled must be true or false");
  }
  if (
    settings.refreshIntervalMinutes !== undefined &&
    !isValidPodcastInterval(settings.refreshIntervalMinutes)
  ) {
    throw new Error(
      `Refresh interval must be a whole number of minutes between ` +
        `${PODCAST_INTERVAL_MIN_MINUTES} and ${PODCAST_INTERVAL_MAX_MINUTES}`
    );
  }
  if (settings.downloadDir !== undefined && typeof settings.downloadDir !== "string") {
    throw new Error("downloadDir must be a folder path");
  }
  const prefs = readPrefs();
  const next = { ...prefs.autoPodcasts };
  // Only keys the caller actually set: spreading `{ enabled: undefined }` over
  // the stored object used to erase a value nobody meant to touch. The one
  // exception is `downloadDir`, where an explicit `undefined` is how the
  // Settings card says "back to the default folder".
  if (settings.enabled !== undefined) next.enabled = settings.enabled;
  if (settings.refreshIntervalMinutes !== undefined) {
    next.refreshIntervalMinutes = settings.refreshIntervalMinutes;
  }
  if ("downloadDir" in settings) next.downloadDir = settings.downloadDir;
  prefs.autoPodcasts = next;
  writePrefs(prefs);
}

export function getPodcastDownloadDir(): string | null {
  const dir = readPrefs().autoPodcasts?.downloadDir;
  return typeof dir === "string" && dir.trim() !== "" ? dir : null;
}

export function getWebServerPrefs(): WebServerPrefs {
  return readPrefs().webServer ?? {};
}

export function setWebServerPrefs(prefs: WebServerPrefs): void {
  const all = readPrefs();
  all.webServer = { ...all.webServer, ...prefs };
  writePrefs(all);
}
