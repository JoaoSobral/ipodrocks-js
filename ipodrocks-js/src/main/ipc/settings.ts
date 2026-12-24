import { handle as bridgeHandle, type HandlerContext } from "../host/bridge";
import { safe } from "./common";
import { denyIfNotOwner, OWNER_ONLY_SETTINGS_MESSAGE } from "../../server/auth/sessions";
import {
  getAiConfig,
  getAiSettings,
  resolveAiConfig,
  setAiConfig,
  getHarmonicPrefs,
  setHarmonicPrefs,
  getRatingPrefs,
  setRatingPrefs,
  getLibraryPrefs,
  setLibraryPrefs,
  type HarmonicPrefs,
  type LibraryPrefs,
  type RatingPrefs,
} from "../utils/prefs";
import {
  AI_PROVIDER_INFO,
  type AiConfig,
  type AiConfigInput,
  type AiModel,
  type AiSettings,
} from "../../shared/ai-providers";

/**
 * Every setter here is owner-gated, and so is anything that reveals credential
 * material.
 *
 * These are *server-wide* prefs — one `ipodrocks-prefs.json` — not per-identity
 * state, and `/api/invoke` checks authentication and nothing else. Left open,
 * any allowlisted guest could swap the AI key or URL for one of their own and
 * have the owner's Rocksy traffic (library context, chat history, the app-data
 * paths the system prompt carries) sent to an account they can read; clear it
 * and switch the assistant off for everyone; or flip `tagRatingAlwaysWins` so
 * the next scan overwrites the whole library's ratings. Same rule as
 * `ipc/server.ts`, same function.
 *
 * The *getters* stay open because every client's UI needs them — FloatChat,
 * Savant and the playlist panel ask "is AI set up?" before offering the
 * assistant — but a guest's copy of the AI settings says only that: no
 * provider, no model, no URL, no last four characters of the owner's key.
 */
function requireOwner(ctx: HandlerContext): { error: string } | null {
  return denyIfNotOwner(ctx.sessionId, OWNER_ONLY_SETTINGS_MESSAGE);
}

export function registerSettingsHandlers(): void {
  bridgeHandle(
    "settings:getAiSettings",
    safe("settings:getAiSettings", async (event): Promise<AiSettings> => {
      if (requireOwner(event)) return { configured: getAiConfig() !== null };
      // Keys are masked, so a full secret never reaches the renderer; the mask
      // character sent back means "unchanged" (see resolveAiConfig).
      return getAiSettings();
    })
  );

  bridgeHandle(
    "settings:setAiConfig",
    safe("settings:setAiConfig", async (event, input: AiConfigInput) => {
      const denied = requireOwner(event);
      if (denied) return denied;
      const config = resolveAiConfig(input);
      // No key where one is needed is how a provider is switched off, so only
      // a config meant to work has to name a model.
      if (!config.model && (config.apiKey || !AI_PROVIDER_INFO[config.provider].needsKey)) {
        return { error: `Choose a model for ${AI_PROVIDER_INFO[config.provider].label}` };
      }
      setAiConfig(config);
    })
  );

  /**
   * Testing and listing are gated although they write nothing: they are the
   * server calling a URL the client typed, or spending the owner's key.
   */
  function resolveForCall(input: AiConfigInput): AiConfig {
    const config = resolveAiConfig(input);
    if (AI_PROVIDER_INFO[config.provider].needsKey && !config.apiKey) {
      throw new Error("Enter an API key first");
    }
    return config;
  }

  bridgeHandle(
    "settings:testAi",
    safe(
      "settings:testAi",
      async (event, input: AiConfigInput): Promise<{ ok: boolean; error?: string }> => {
        const denied = requireOwner(event);
        if (denied) return { ok: false, error: denied.error };
        try {
          const config = resolveForCall(input);
          if (!config.model) return { ok: false, error: "Choose a model first" };
          const { chat } = await import("../llm/client");
          await chat([{ role: "user", content: "Reply with exactly: OK" }], config);
          return { ok: true };
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : String(err) };
        }
      }
    )
  );

  bridgeHandle(
    "settings:listAiModels",
    safe(
      "settings:listAiModels",
      async (event, input: AiConfigInput): Promise<{ models: AiModel[] } | { error: string }> => {
        const denied = requireOwner(event);
        if (denied) return denied;
        const { listModels } = await import("../llm/client");
        return { models: await listModels(resolveForCall(input)) };
      }
    )
  );

  bridgeHandle(
    "settings:getHarmonicPrefs",
    safe("settings:getHarmonicPrefs", async () => getHarmonicPrefs())
  );

  bridgeHandle(
    "settings:setHarmonicPrefs",
    safe("settings:setHarmonicPrefs", async (event, prefs: HarmonicPrefs) => {
      const denied = requireOwner(event);
      if (denied) return denied;
      setHarmonicPrefs(prefs);
    })
  );

  bridgeHandle(
    "settings:getRatingPrefs",
    safe("settings:getRatingPrefs", async () => getRatingPrefs())
  );

  bridgeHandle(
    "settings:getLibraryPrefs",
    safe("settings:getLibraryPrefs", async () => ({
      scanOnStartup: getLibraryPrefs().scanOnStartup,
    }))
  );

  bridgeHandle(
    "settings:setLibraryPrefs",
    safe("settings:setLibraryPrefs", async (event, prefs: Pick<LibraryPrefs, "scanOnStartup">) => {
      const denied = requireOwner(event);
      if (denied) return denied;
      // Only the switch: the reminder's snooze has its own owner-gated channel.
      setLibraryPrefs({ scanOnStartup: prefs?.scanOnStartup === true });
    })
  );

  bridgeHandle(
    "settings:setRatingPrefs",
    safe("settings:setRatingPrefs", async (event, prefs: RatingPrefs) => {
      const denied = requireOwner(event);
      if (denied) return denied;
      setRatingPrefs(prefs);
    })
  );
}
