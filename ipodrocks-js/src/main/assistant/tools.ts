/**
 * AI tool registry for Rocksy's tool-calling loop.
 *
 * Tools are tiered by kind:
 *  - "read"              — safe, run inline
 *  - "write-safe"        — non-destructive mutations, run inline
 *  - "write-destructive" — deletions / device ops / folder changes; require user confirm
 *
 * Each tool's run() calls the same core functions used by the IPC handlers.
 */

import type Database from "better-sqlite3";
import type { Library } from "../library/library";
import type { PlaylistCore } from "../playlists/playlist-core";
import type { DevicesCore } from "../devices/devices-core";
import type {
  AlbumGrouping,
  DeviceSyncPreferences,
  ExtraTrackPolicy,
  PodcastSearchResult,
  SmartPlaylistRule,
} from "../../shared/types";
import {
  emptySelections,
  getDeviceSyncPreferences,
  saveDeviceSyncPreferences,
  setOrphanWarningHidden,
} from "../sync/device-sync-preferences";
import type { ToolDefinition } from "../llm/openRouterClient";
import {
  listSubscriptions,
  subscribe as podcastSubscribe,
  listEpisodes,
} from "../podcasts/podcast-subscriptions";
import { searchPodcasts } from "../podcasts/podcast-index-client";
import { importFeed } from "../podcasts/podcast-feed-import";
import { searchAudiobooks } from "../audiobooks/librivox-client";
import {
  listSubscriptions as listAudiobookSubscriptions,
  subscribe as audiobookSubscribeFn,
  unsubscribe as audiobookUnsubscribeFn,
} from "../audiobooks/audiobook-subscriptions";
import { downloadCover as downloadAudiobookCover } from "../audiobooks/audiobook-cover";
import { findDuplicateFileGroups } from "../library/duplicate-files";
import { logActivity } from "../activity/activity-logger";
import { invalidateAssistantCache } from "./assistantChat";
import { listUsbDevices } from "../devices/usb-devices";
import { ejectDevice, isEjectSupported } from "../devices/device-eject";
import { isDeviceMountPathOnline } from "../devices/device-online";
import { isSyncActive, listSyncStatuses } from "../ipc/sync";
import { isDeviceAttached } from "../devices/fs/device-transport";
import {
  getGeniusTypesWithAvailability,
  generateGeniusPlaylistFromDb,
} from "../playlists/genius-engine";
import { ingestRuntimeDataForDevice } from "../rockbox/runtime-ingest";
import { deviceForClient } from "../devices/device-view";
import {
  getRatingPrefs,
  setRatingPrefs,
  getLibraryPrefs,
  setLibraryPrefs,
  getHarmonicPrefs,
  setHarmonicPrefs,
} from "../utils/prefs";
import type { HandlerSender } from "../host/bridge";
import { PROVIDERS, isProvider } from "../../shared/auth-providers";
import { listDocsPages, readDocsPage, searchDocs } from "./appDocsSearch";

export interface AiToolContext {
  db: Database.Database;
  getLibrary: () => Library;
  getPlaylistCore: () => PlaylistCore;
  getDevicesCore: () => DevicesCore;
  getPodcastIndexConfig: () => { apiKey: string; apiSecret: string } | null;
  /**
   * The web session Rocksy is answering, when the chat arrived over the web
   * server. Absent over Electron IPC.
   *
   * Only the `web_server_*` allowlist tools read it, and they must: every other
   * tool is something any allowlisted user is entitled to do, but managing the
   * allowlist is managing the gate itself. Without this, a non-owner who could
   * not call `server:revokeIdentity` directly could ask Rocksy to do it for
   * them, which is the same escalation with an extra step. The device tools
   * (`deviceGate()`), `usb_device_list` and `ratings_set_tag_priority` read it
   * too, for the same reason.
   */
  sessionId?: string;
  /**
   * The transport of whoever asked: the Electron window, or the web session's
   * socket fan-out. The trigger tools push their renderer event here. It is
   * optional only so tests can build a bare context; a web caller without one
   * is refused rather than routed to the desktop window — see `pushToCaller()`.
   */
  sender?: HandlerSender;
}

export type AiToolKind = "read" | "write-safe" | "write-destructive";

export interface AiTool {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  kind: AiToolKind;
  /** Human-readable description of what this call will do (used in confirm gate). */
  summarize: (args: Record<string, unknown>) => string;
  run: (args: Record<string, unknown>, ctx: AiToolContext) => Promise<unknown>;
}

// ---------------------------------------------------------------------------
// Individual tool definitions
// ---------------------------------------------------------------------------

const library_search_tracks: AiTool = {
  name: "library_search_tracks",
  description: "Search the music library for tracks matching a query string. Searches title, artist, and album fields.",
  parameters: {
    type: "object",
    properties: {
      query: { type: "string", description: "Search term (partial match on title, artist, or album)" },
      content_type: {
        type: "string",
        enum: ["music", "podcast", "audiobook"],
        description: "Content type to search (default: music)",
      },
      limit: { type: "number", description: "Max results to return (default: 20, max: 100)" },
    },
    required: ["query"],
  },
  kind: "read",
  summarize: (a) => `Search library for "${a.query}"`,
  async run(args, ctx) {
    const query = String(args.query ?? "");
    const contentType = String(args.content_type ?? "music");
    const limit = Math.min(Number(args.limit ?? 20), 100);
    // Escape LIKE wildcards so a query containing % or _ matches literally.
    const escaped = query.replace(/[\\%_]/g, (c) => `\\${c}`);
    const like = `%${escaped}%`;
    return ctx.db
      .prepare(
        `SELECT t.id, t.title, a.name as artist, al.title as album, g.name as genre, t.content_type
         FROM tracks t
         LEFT JOIN artists a ON t.artist_id = a.id
         LEFT JOIN albums al ON t.album_id = al.id
         LEFT JOIN genres g ON t.genre_id = g.id
         WHERE t.content_type = ?
           AND (t.title LIKE ? ESCAPE '\\' OR a.name LIKE ? ESCAPE '\\' OR al.title LIKE ? ESCAPE '\\')
         ORDER BY a.name, al.title, t.track_number
         LIMIT ?`
      )
      .all(contentType, like, like, like, limit);
  },
};

/**
 * The full user documentation, which the system prompt only summarises. Read
 * tier and open to every allowlisted user: it is the published docs and
 * nothing else — no paths, no settings, no other account's data.
 */
const app_docs_search: AiTool = {
  name: "app_docs_search",
  description:
    "Search or read the iPodRocks user documentation (every page of the docs site: Library, Devices, Sync, Playlists, Ratings, Podcasts, Audiobooks, Settings, Web Server, installation, server deployment, troubleshooting, architecture). Pass `query` with the user's question or its key words to get the best-matching sections, or `page` (e.g. \"app-reference/sync.md\") to read one page whole. With neither, lists every page.",
  parameters: {
    type: "object",
    properties: {
      query: { type: "string", description: "Free-text question or keywords." },
      page: {
        type: "string",
        description: "A page path from the list, e.g. \"guide/troubleshooting.md\".",
      },
    },
  },
  kind: "read",
  summarize: (a) =>
    a.page ? `Read docs page ${a.page}` : a.query ? `Search docs for "${a.query}"` : "List docs pages",
  async run(args) {
    if (typeof args.page === "string" && args.page.trim()) {
      const page = readDocsPage(args.page);
      return page ?? { error: `No docs page "${args.page}"`, pages: listDocsPages() };
    }
    if (typeof args.query === "string" && args.query.trim()) {
      const results = searchDocs(args.query);
      return results.length > 0
        ? { results }
        : { results: [], note: "Nothing in the docs matches; try other words.", pages: listDocsPages() };
    }
    return { pages: listDocsPages() };
  },
};

const library_list_albums: AiTool = {
  name: "library_list_albums",
  description: "List albums in the music library, optionally filtered by artist name.",
  parameters: {
    type: "object",
    properties: {
      artist_filter: { type: "string", description: "Filter by artist name (partial match)" },
    },
  },
  kind: "read",
  summarize: () => "List albums",
  async run(args, ctx) {
    const albums = ctx.getPlaylistCore().getAlbums();
    if (args.artist_filter) {
      const f = String(args.artist_filter).toLowerCase();
      return albums.filter((a) => a.artist?.toLowerCase().includes(f));
    }
    return albums;
  },
};

const library_list_artists: AiTool = {
  name: "library_list_artists",
  description: "List all artists in the music library.",
  parameters: { type: "object", properties: {} },
  kind: "read",
  summarize: () => "List artists",
  async run(_args, ctx) {
    return ctx.getPlaylistCore().getArtists();
  },
};

const library_list_genres: AiTool = {
  name: "library_list_genres",
  description: "List all genres in the music library.",
  parameters: { type: "object", properties: {} },
  kind: "read",
  summarize: () => "List genres",
  async run(_args, ctx) {
    return ctx.getPlaylistCore().getGenres();
  },
};

const podcast_search: AiTool = {
  name: "podcast_search",
  description: "Search the Podcast Index for podcasts to subscribe to. Returns feed details including feedUrl needed for subscribing.",
  parameters: {
    type: "object",
    properties: {
      query: { type: "string", description: "Search term (podcast name, topic, or host)" },
    },
    required: ["query"],
  },
  kind: "read",
  summarize: (a) => `Search podcasts for "${a.query}"`,
  async run(args, ctx) {
    const config = ctx.getPodcastIndexConfig();
    if (!config) return { error: "Podcast Index credentials not configured" };
    return searchPodcasts(String(args.query), config.apiKey, config.apiSecret);
  },
};

const podcast_list_subscriptions: AiTool = {
  name: "podcast_list_subscriptions",
  description: "List all currently subscribed podcasts.",
  parameters: { type: "object", properties: {} },
  kind: "read",
  summarize: () => "List podcast subscriptions",
  async run(_args, ctx) {
    return listSubscriptions(ctx.db);
  },
};

const podcast_list_episodes: AiTool = {
  name: "podcast_list_episodes",
  description: "List episodes for a specific podcast subscription.",
  parameters: {
    type: "object",
    properties: {
      subscription_id: { type: "number", description: "The subscription ID (from podcast_list_subscriptions)" },
    },
    required: ["subscription_id"],
  },
  kind: "read",
  summarize: (a) => `List episodes for subscription #${a.subscription_id}`,
  async run(args, ctx) {
    const subId = Number(args.subscription_id);
    if (!Number.isInteger(subId) || subId <= 0) throw new Error("Invalid subscription_id");
    return listEpisodes(ctx.db, subId);
  },
};

const device_list: AiTool = {
  name: "device_list",
  description:
    "List all configured devices (iPods/DAPs) and their basic settings. " +
    "`transport` is 'local' for a player plugged into this machine and 'web' " +
    "for one held open in a browser tab; `connected` says whether a web " +
    "device's browser is attached right now.",
  parameters: { type: "object", properties: {} },
  kind: "read",
  summarize: () => "List devices",
  async run(_args, ctx) {
    return ctx.getDevicesCore().getDevices().map((d) => ({
      id: d.profile.id,
      name: d.profile.name,
      mountPath: d.profile.mountPath,
      model: d.profile.modelName,
      lastSyncDate: d.profile.lastSyncDate,
      transport: d.profile.transport,
      // local, remote (a browser holds it) or hybrid (both).
      connection: d.profile.connection,
      // Whether a browser holds it right now — meaningful only when one may.
      // A local side's state is a filesystem question `device_check` answers.
      connected:
        d.profile.connection !== "local" ? isDeviceAttached(d.profile.id) : null,
      usbVendorId: d.profile.usbVendorId ?? null,
      usbProductId: d.profile.usbProductId ?? null,
      usbSerial: d.profile.usbSerial ?? null,
    }));
  },
};

const playlist_create_smart: AiTool = {
  name: "playlist_create_smart",
  description: "Create a smart playlist filtered by genre, artist, or album. Use library_list_genres/artists/albums to get valid IDs first.",
  parameters: {
    type: "object",
    properties: {
      name: { type: "string", description: "Playlist name" },
      rules: {
        type: "array",
        description: "Filter rules (multiple same-type rules = OR, different types = AND)",
        items: {
          type: "object",
          properties: {
            ruleType: { type: "string", enum: ["genre", "artist", "album"] },
            targetId: { type: "number", description: "ID from the relevant list" },
            targetLabel: { type: "string", description: "Display name (for reference)" },
          },
          required: ["ruleType", "targetId", "targetLabel"],
        },
      },
      track_limit: { type: "number", description: "Maximum tracks in the playlist (10–300, default 50)" },
    },
    required: ["name", "rules"],
  },
  kind: "write-safe",
  summarize: (a) => `Create smart playlist "${a.name}"`,
  async run(args, ctx) {
    const name = String(args.name ?? "");
    if (!name) throw new Error("Playlist name is required");
    const rules = (args.rules as Array<{ ruleType: string; targetId: number; targetLabel: string }>) ?? [];
    if (rules.length === 0) throw new Error("At least one rule is required");

    const stmtForType: Record<string, ReturnType<typeof ctx.db.prepare>> = {
      genre: ctx.db.prepare("SELECT 1 FROM genres WHERE id = ?"),
      artist: ctx.db.prepare("SELECT 1 FROM artists WHERE id = ?"),
      album: ctx.db.prepare("SELECT 1 FROM albums WHERE id = ?"),
    };
    const validatedRules: SmartPlaylistRule[] = rules.filter((r) => {
      const stmt = stmtForType[r.ruleType];
      return stmt ? stmt.get(r.targetId) != null : false;
    });
    if (validatedRules.length === 0) throw new Error("No valid rule IDs — use library_list_genres/artists/albums to get real IDs");

    const trackLimit = args.track_limit ? Math.min(Math.max(Number(args.track_limit), 10), 300) : 50;
    ctx.getPlaylistCore().createSmartPlaylist(name, validatedRules, "", trackLimit);
    logActivity(ctx.db, "playlist_generated", `Smart (AI): ${name}`);
    invalidateAssistantCache();
    return { name, created: true };
  },
};

const playlist_create_classic: AiTool = {
  name: "playlist_create_classic",
  description:
    "Create a Classic playlist from a specific, hand-picked list of songs. Use this whenever the user names individual songs rather than genres/artists/albums. Get the track IDs from library_search_tracks first. Max 500 songs; the order you pass is the playlist's running order.",
  parameters: {
    type: "object",
    properties: {
      name: { type: "string", description: "Playlist name" },
      track_ids: {
        type: "array",
        description:
          "Track IDs in the order they should play. Get these from library_search_tracks.",
        items: { type: "number" },
      },
    },
    required: ["name", "track_ids"],
  },
  kind: "write-safe",
  summarize: (a) =>
    `Create Classic playlist "${a.name}" with ${(a.track_ids as number[] | undefined)?.length ?? 0} songs`,
  async run(args, ctx) {
    const name = String(args.name ?? "").trim();
    if (!name) throw new Error("Playlist name is required");
    const trackIds = (args.track_ids as number[]) ?? [];
    if (trackIds.length === 0) {
      throw new Error(
        "At least one track ID is required — use library_search_tracks to find them"
      );
    }

    // createClassicPlaylist drops unknown/non-music ids and enforces the cap,
    // so a partially wrong guess still produces a usable playlist.
    const id = ctx.getPlaylistCore().createClassicPlaylist(name, trackIds);
    const playlist = ctx.getPlaylistCore().getPlaylistById(id);
    logActivity(ctx.db, "playlist_generated", `Classic (AI): ${name}`);
    invalidateAssistantCache();
    return { name, created: true, trackCount: playlist?.trackCount ?? 0 };
  },
};

const playlist_update_classic: AiTool = {
  name: "playlist_update_classic",
  description:
    "Rename a Classic playlist and/or replace its songs. track_ids REPLACES the whole list — to add or remove a song, pass the full desired list. Only works on Classic playlists.",
  parameters: {
    type: "object",
    properties: {
      playlist_id: { type: "number", description: "ID of the Classic playlist" },
      name: { type: "string", description: "New name (omit to keep the current one)" },
      track_ids: {
        type: "array",
        description: "The complete new track list, in play order. Replaces, never appends.",
        items: { type: "number" },
      },
    },
    required: ["playlist_id", "track_ids"],
  },
  // Destructive: replacing the list throws away a selection the user curated
  // by hand, so this always goes through the confirm gate.
  kind: "write-destructive",
  summarize: (a) => {
    const count = (a.track_ids as number[] | undefined)?.length ?? 0;
    return `Replace the songs in Classic playlist #${a.playlist_id} with ${count} song(s)`;
  },
  async run(args, ctx) {
    const core = ctx.getPlaylistCore();
    const playlistId = Number(args.playlist_id);
    const existing = core.getPlaylistById(playlistId);
    if (!existing) throw new Error(`Playlist #${playlistId} not found`);

    const name = args.name ? String(args.name).trim() : existing.name;
    const trackIds = (args.track_ids as number[]) ?? [];
    core.updateClassicPlaylist(playlistId, name, trackIds);

    const updated = core.getPlaylistById(playlistId);
    logActivity(ctx.db, "playlist_generated", `Classic updated (AI): ${name}`);
    invalidateAssistantCache();
    return { name, updated: true, trackCount: updated?.trackCount ?? 0 };
  },
};

const ratings_list_conflicts: AiTool = {
  name: "ratings_list_conflicts",
  description:
    "List unresolved star-rating conflicts — tracks rated differently in the library and on a device. Use when the user asks what is waiting in the rating conflicts window, or how many conflicts they have.",
  parameters: {
    type: "object",
    properties: {
      limit: { type: "number", description: "Maximum rows to return (default 50)" },
    },
    required: [],
  },
  kind: "read",
  summarize: () => "List unresolved rating conflicts",
  async run(args, ctx) {
    const limit = Math.max(1, Math.min(500, Number(args.limit ?? 50)));
    const rows = ctx.db
      .prepare(
        `SELECT rc.id, rc.reported_rating, rc.canonical_rating,
                t.title, COALESCE(a.name, 'Unknown Artist') AS artist,
                d.name AS device_name
           FROM rating_conflicts rc
           JOIN tracks t ON t.id = rc.track_id
           LEFT JOIN artists a ON a.id = t.artist_id
           JOIN devices d ON d.id = rc.device_id
          WHERE rc.resolved_at IS NULL
          ORDER BY rc.reported_at DESC
          LIMIT ?`
      )
      .all(limit) as Record<string, unknown>[];
    const total = (
      ctx.db
        .prepare("SELECT COUNT(*) AS c FROM rating_conflicts WHERE resolved_at IS NULL")
        .get() as { c: number }
    ).c;
    return { total, showing: rows.length, conflicts: rows };
  },
};

const ratings_resolve_conflicts: AiTool = {
  name: "ratings_resolve_conflicts",
  description:
    "Resolve star-rating conflicts in bulk, keeping either the library's rating or the device's for every conflict at once. Use when the user says something like 'keep my library ratings' or 'the iPod ratings are the right ones' rather than wanting to decide track by track.",
  parameters: {
    type: "object",
    properties: {
      keep: {
        type: "string",
        enum: ["library", "device"],
        description: "Which side wins for every conflict resolved by this call",
      },
      device_id: {
        type: "number",
        description: "Limit to one device's conflicts (omit for all devices)",
      },
    },
    required: ["keep"],
  },
  // Destructive: this rewrites ratings across the whole queue in one go and
  // there is no undo, so it always goes through the confirm gate.
  kind: "write-destructive",
  summarize: (a) =>
    `Resolve every open rating conflict${
      a.device_id ? ` for device #${a.device_id}` : ""
    } by keeping the ${a.keep === "device" ? "device's" : "library's"} rating`,
  async run(args, ctx) {
    const keep = String(args.keep ?? "");
    if (keep !== "library" && keep !== "device") {
      throw new Error('keep must be "library" or "device"');
    }
    const resolution = keep === "device" ? "device_wins" : "canonical_wins";
    const deviceId = args.device_id == null ? null : Number(args.device_id);

    const conflicts = ctx.db
      .prepare(
        `SELECT id, track_id, device_id, reported_rating, canonical_rating
           FROM rating_conflicts
          WHERE resolved_at IS NULL AND (? IS NULL OR device_id = ?)
          ORDER BY id`
      )
      .all(deviceId, deviceId) as {
      id: number;
      track_id: number;
      device_id: number;
      reported_rating: number;
      canonical_rating: number | null;
    }[];

    ctx.db.transaction(() => {
      for (const c of conflicts) {
        const newRating =
          resolution === "device_wins" ? c.reported_rating : c.canonical_rating;
        if (newRating !== c.canonical_rating) {
          ctx.db
            .prepare(
              `UPDATE tracks SET rating = ?, rating_updated_at = CURRENT_TIMESTAMP,
                      rating_version = rating_version + 1
                WHERE id = ?`
            )
            .run(newRating, c.track_id);
          ctx.db
            .prepare(
              `INSERT INTO rating_events (track_id, device_id, old_rating, new_rating, source)
               VALUES (?, ?, ?, ?, 'conflict_resolved')`
            )
            .run(c.track_id, c.device_id, c.canonical_rating, newRating);
        }
        ctx.db
          .prepare(
            `UPDATE rating_conflicts SET resolved_at = CURRENT_TIMESTAMP, resolution = ?
              WHERE id = ?`
          )
          .run(resolution, c.id);
      }
    })();

    invalidateAssistantCache();
    return { resolved: conflicts.length, kept: keep };
  },
};

const ratings_set_tag_priority: AiTool = {
  name: "ratings_set_tag_priority",
  description:
    "Turn 'Library tags always win' on or off (it's off by default) — the Settings toggle that decides how a library scan reconciles a track's rating with the rating tag in the file itself (e.g. from Swinsian, Mp3tag). Off (the default): a scan only fills in a rating for a track nothing has rated yet — a device or in-app rating always keeps its value. On: the *next* scan makes the file's tag win for every track in the scanned folder, including clearing a track the file leaves untagged, and it closes out any open rating conflicts in the library's favor. Use when the user asks to reset ratings to match their library manager, or asks what this setting currently is (call with no `enabled` to just read it).",
  parameters: {
    type: "object",
    properties: {
      enabled: {
        type: "boolean",
        description: "Omit to just report the current setting; pass true/false to change it.",
      },
    },
    required: [],
  },
  // Flipping the switch alone changes nothing; the actual overwrite only
  // happens on the next library_scan, which already carries its own
  // write-destructive confirm gate. This tool is just the setting.
  kind: "write-safe",
  summarize: (a) =>
    a.enabled === undefined
      ? "Check whether library tags always win"
      : `Turn "library tags always win" ${a.enabled ? "on" : "off"}`,
  async run(args, ctx) {
    if (args.enabled === undefined) {
      return { tagRatingAlwaysWins: getRatingPrefs().tagRatingAlwaysWins ?? false };
    }
    // A server-wide pref, owner-gated on `settings:setRatingPrefs` — and with
    // it on, the next scan overwrites every rating in the scanned folders.
    // Reading it stays open, as the channel's getter does.
    const { OWNER_ONLY_SETTINGS_MESSAGE } = await import("../../server/auth/sessions");
    const denied = await ownerGate(ctx, OWNER_ONLY_SETTINGS_MESSAGE);
    if (denied) return denied;
    const enabled = Boolean(args.enabled);
    setRatingPrefs({ tagRatingAlwaysWins: enabled });
    return {
      ok: true,
      tagRatingAlwaysWins: enabled,
      message: enabled
        ? "Library tags always win is now on — the next library scan will overwrite ratings from file tags and resolve open conflicts in the library's favor. Turn it back off afterward unless you want every scan to keep doing that."
        : "Library tags always win is now off — scans go back to only seeding a rating for tracks that have never been rated.",
    };
  },
};

const library_set_scan_on_startup: AiTool = {
  name: "library_set_scan_on_startup",
  description:
    "Turn Settings → Library → 'Scan library at startup' on or off (off by default). On: the desktop app scans every library folder each time it opens, and a server scans when it starts. Off: the owner is asked to scan once the library has gone 10 days without a scan. Call with no `enabled` to report the setting and when the library was last scanned.",
  parameters: {
    type: "object",
    properties: {
      enabled: {
        type: "boolean",
        description: "Omit to just report the current setting; pass true/false to change it.",
      },
    },
    required: [],
  },
  // Only the setting: the scan itself runs at the next start, or through
  // library_scan with its own confirm gate.
  kind: "write-safe",
  summarize: (a) =>
    a.enabled === undefined
      ? "Check the startup library scan setting"
      : `Turn "scan library at startup" ${a.enabled ? "on" : "off"}`,
  async run(args, ctx) {
    if (args.enabled === undefined) {
      const { getLastLibraryScanAt } = await import("../library/scan-schedule");
      const last = getLastLibraryScanAt(ctx.db);
      return {
        scanOnStartup: getLibraryPrefs().scanOnStartup,
        lastLibraryScan: last === null ? null : new Date(last).toISOString(),
      };
    }
    // Server-wide, owner-gated like `settings:setLibraryPrefs`.
    const { OWNER_ONLY_SETTINGS_MESSAGE } = await import("../../server/auth/sessions");
    const denied = await ownerGate(ctx, OWNER_ONLY_SETTINGS_MESSAGE);
    if (denied) return denied;
    const enabled = Boolean(args.enabled);
    setLibraryPrefs({ scanOnStartup: enabled });
    return {
      ok: true,
      scanOnStartup: enabled,
      message: enabled
        ? "The library will now be scanned every time iPodRocks starts."
        : "Startup scans are off. You'll be asked to scan once the library has gone 10 days without one.",
    };
  },
};

const library_set_harmonic_analysis: AiTool = {
  name: "library_set_harmonic_analysis",
  description:
    "Read or change Settings → Library → Harmonic Analysis: 'extract_tags' reads key/BPM from file tags during a scan; 'analyze_with_essentia' detects key/BPM from the audio itself, as the last step of every library scan, for tracks still missing key data (e.g. .m4a files with no key tag); 'analyze_percent' is how many of those tracks one scan analyses (1-100). There is no separate backfill: after turning Essentia on, offer to scan the library (library_scan). Call with no arguments to report the settings and how many tracks have key data.",
  parameters: {
    type: "object",
    properties: {
      extract_tags: { type: "boolean", description: "Read key/BPM tags during scans." },
      analyze_with_essentia: { type: "boolean", description: "Analyse tracks without key tags during scans." },
      analyze_percent: { type: "number", description: "1-100: share of the tracks missing key data analysed per scan." },
    },
    required: [],
  },
  // Only the setting: the analysis itself runs in the next library_scan,
  // which has its own confirm gate.
  kind: "write-safe",
  summarize: (a) =>
    a.extract_tags === undefined && a.analyze_with_essentia === undefined && a.analyze_percent === undefined
      ? "Check the harmonic analysis settings"
      : "Change the harmonic analysis settings",
  async run(args, ctx) {
    const changing =
      args.extract_tags !== undefined ||
      args.analyze_with_essentia !== undefined ||
      args.analyze_percent !== undefined;
    if (changing) {
      // Server-wide, owner-gated like `settings:setHarmonicPrefs`.
      const { OWNER_ONLY_SETTINGS_MESSAGE } = await import("../../server/auth/sessions");
      const denied = await ownerGate(ctx, OWNER_ONLY_SETTINGS_MESSAGE);
      if (denied) return denied;
      const next: Parameters<typeof setHarmonicPrefs>[0] = {};
      if (typeof args.extract_tags === "boolean") next.scanHarmonicData = args.extract_tags;
      if (typeof args.analyze_with_essentia === "boolean") next.analyzeWithEssentia = args.analyze_with_essentia;
      if (args.analyze_percent !== undefined) {
        const n = Math.round(Number(args.analyze_percent));
        if (!Number.isFinite(n) || n < 1 || n > 100) return { error: "analyze_percent must be 1-100" };
        next.analyzePercent = n;
      }
      setHarmonicPrefs(next);
    }
    const prefs = getHarmonicPrefs();
    const cov = ctx.db
      .prepare(
        "SELECT COUNT(*) AS total, SUM(camelot IS NOT NULL) AS keyed FROM tracks WHERE content_type = 'music'"
      )
      .get() as { total: number; keyed: number | null };
    return {
      ...(changing ? { ok: true } : {}),
      extractTags: prefs.scanHarmonicData,
      analyzeWithEssentia: prefs.analyzeWithEssentia,
      analyzePercent: prefs.analyzePercent,
      tracksWithKeyData: cov.keyed ?? 0,
      musicTracks: cov.total,
    };
  },
};

/**
 * The gate every `web_server_*` tool shares.
 *
 * Every other tool in this file is something any allowlisted user of the
 * server is entitled to do. These are not: they manage *who is allowlisted*,
 * and *what the outside world can reach* — the listener's bind address, port,
 * TLS and on/off switch. Without the gate, a guest who cannot call
 * `server:setConfig` or `server:revokeIdentity` directly could simply ask
 * Rocksy to, which is the same escalation with an extra step and a friendlier
 * interface. Rocksy is a second front door and needs the same lock.
 *
 * It is the *same function* `ipc/server.ts` calls, deliberately. A gate with
 * two implementations has one that is weaker, which is the lesson of the
 * duplicated conflict resolution in CLAUDE.md's debt table.
 */
/**
 * The device guards the IPC handlers apply, for the tools that reach the same
 * operations.
 *
 * `assistant:confirmAction` runs `getToolByName(action.tool).run(action.args,
 * ctx)` on a `PendingAction` the *client* supplies, so a tool is a front door
 * in its own right: the tier, the confirm dialog and the system prompt are all
 * client-side or model-side and none of them is a gate. Anything a tool does
 * that a channel refuses is therefore a way around that channel. These tools
 * reconfigure, sync, eject and delete devices, which `ipc/devices.ts` and
 * `ipc/sync.ts` gate on locality *and* ownership — so they must too.
 *
 * Returns the string to hand back to the model, or null to proceed.
 */
async function deviceGate(
  ctx: AiToolContext,
  deviceId: number,
  kind: "admin" | "operate" = "admin"
): Promise<string | null> {
  const device = ctx.getDevicesCore().getDeviceById(deviceId);
  if (!device) return null; // the tool's own "not found" message is better
  const { deviceAdminBlock, deviceLocalityBlock } = await import(
    "../../shared/device-locality"
  );
  const clientIsWeb = ctx.sessionId !== undefined;
  const reason =
    kind === "admin"
      ? deviceAdminBlock(device.profile, clientIsWeb)
      : deviceLocalityBlock(device.profile, clientIsWeb);
  if (reason) return reason;
  const { deviceOwnerBlock } = await import("../ipc/common");
  return deviceOwnerBlock(ctx.sessionId, deviceId);
}

/**
 * The device as this caller reaches it — the twin of `getDeviceForCaller()` in
 * `ipc/common.ts`. A tool that operates on a hybrid device must use the side
 * its caller can reach, or a browser's request runs against the server's mount.
 */
function deviceForCaller(ctx: AiToolContext, deviceId: number) {
  const device = ctx.getDevicesCore().getDeviceById(deviceId);
  return device ? deviceForClient(device, ctx.sessionId !== undefined) : undefined;
}

async function ownerGate(
  ctx: AiToolContext,
  message?: string
): Promise<{ error: string } | null> {
  const { denyIfNotOwner } = await import("../../server/auth/sessions");
  return denyIfNotOwner(ctx.sessionId, message);
}

/**
 * Delivers a trigger tool's renderer event to **the caller's own client**.
 *
 * These tools act by asking a renderer to do the work (open a panel, start a
 * scan) and used to send to `BrowserWindow.getAllWindows()[0]` — which, with the
 * desktop app hosting the web server, is the *owner's* window. So a guest's
 * `assistant:confirmAction` navigated the owner's screen and started full
 * scans and rebuilds there, under modal progress dialogs: the same class of
 * effect `blockWebClientDialog()` exists to prevent.
 *
 * Now the event goes to `ctx.sender`, the transport the call arrived on, and
 * the work runs through that client's own channels and whatever gates they
 * apply. A web caller with no live sender is refused; the desktop-window
 * fallback is reachable only by Electron IPC (`sessionId === undefined`).
 *
 * Returns an error string for the model, or null once delivered.
 */
async function pushToCaller(
  ctx: AiToolContext,
  channel: string,
  ...args: unknown[]
): Promise<string | null> {
  if (ctx.sender && !ctx.sender.isDestroyed()) {
    ctx.sender.send(channel, ...args);
    return null;
  }
  if (ctx.sessionId !== undefined) {
    return "Couldn't reach your browser window to start that — reload the page and try again.";
  }
  const { BrowserWindow } = await import("electron");
  const win = BrowserWindow.getAllWindows()[0];
  win?.webContents.send(channel, ...args);
  return null;
}

/**
 * The developer log's newest lines (`utils/dev-log.ts`). Owner-only for the
 * same reason the `app:devLog:read` channel is: it carries every device's
 * diagnostics and the server's paths.
 */
const dev_log_read: AiTool = {
  name: "dev_log_read",
  description:
    "Read the newest lines of the developer log — the diagnostics a device check and a sync write when the server runs with IPODROCKS_DEV_LOGS=1 (or the daemon with --dev-logs): what was found on the device, why each track counts as synced or to-sync, and every device request that failed. Use when the user asks why a check or sync reported what it did, or asks to see the dev log. If it reports the log is off, tell them how to turn it on.",
  parameters: {
    type: "object",
    properties: {
      count: {
        type: "number",
        description: "How many of the newest lines to return (default 200, max 1000).",
      },
    },
    required: [],
  },
  kind: "read",
  summarize: () => "Read the developer log",
  async run(args, ctx) {
    const denied = await ownerGate(ctx, "Only the server's owner can read the developer log.");
    if (denied) return denied;
    const { isDevLogEnabled, tailDevLog } = await import("../utils/dev-log");
    if (!isDevLogEnabled()) {
      return {
        enabled: false,
        hint: "Start the server with IPODROCKS_DEV_LOGS=1, or the daemon with --dev-logs, then repeat the check or sync.",
      };
    }
    const count = typeof args.count === "number" ? args.count : 200;
    return {
      enabled: true,
      lines: tailDevLog(count).map(
        (e) => `${new Date(e.at).toISOString()} [${e.scope}] ${e.message}`
      ),
    };
  },
};

/**
 * Web server. Three tools rather than one, because "tell me about it", "change
 * where it listens" and "turn it on" have genuinely different risk: starting a
 * listener exposes the library to the network, so it gets a confirm gate, while
 * reading the status does not.
 */
const web_server_status: AiTool = {
  name: "web_server_status",
  description:
    "Report the web server's state: whether it is running, the URL it is reachable at, which sign-in providers are configured, how many accounts are on the allowlist, and the one-time owner claim token if nobody has claimed it yet. Use whenever the user asks about serving iPodRocks in a browser, syncing an iPod plugged into a different machine, or why they cannot sign in.",
  parameters: { type: "object", properties: {}, required: [] },
  kind: "read",
  summarize: () => "Check the web server status",
  async run(_args, ctx) {
    const denied = await ownerGate(ctx);
    if (denied) return denied;
    const { getServerStatus } = await import("../../server");
    const status = getServerStatus();
    return {
      ...status,
      // The claim token is a live credential. Rocksy may tell the user it
      // exists and where to find it, but printing it into a chat transcript
      // that gets pasted around is a different thing from printing it to a
      // log only the machine's owner can read.
      claimToken: undefined,
      ownerClaimPending: status.claimToken !== null,
    };
  },
};

const web_server_configure: AiTool = {
  name: "web_server_configure",
  description:
    "Change where the web server listens: bind address, port, and the public URL that OAuth callbacks and the WebSocket origin check are built from. Does not start, stop or restart it — call web_server_set_enabled for that. Use when the user wants the server on a different port, reachable from the LAN (bind 0.0.0.0), or set up behind a tunnel or reverse proxy.",
  parameters: {
    type: "object",
    properties: {
      host: {
        type: "string",
        description:
          "Bind address. 127.0.0.1 (the default) keeps it on this machine, which is what a Cloudflare Tunnel wants; 0.0.0.0 exposes it to the LAN.",
      },
      port: { type: "number", description: "TCP port, 1-65535." },
      publicUrl: {
        type: "string",
        description:
          "The externally visible origin, e.g. https://ipod.example.com. Required for any social sign-in.",
      },
    },
    required: [],
  },
  // Writes a preference; the running listener is untouched until an explicit
  // start/stop, so nothing is exposed by this call on its own.
  kind: "write-safe",
  summarize: (a) => {
    const bits: string[] = [];
    if (a.host !== undefined) bits.push(`bind ${String(a.host)}`);
    if (a.port !== undefined) bits.push(`port ${String(a.port)}`);
    if (a.publicUrl !== undefined) bits.push(`public URL ${String(a.publicUrl)}`);
    return bits.length
      ? `Set web server ${bits.join(", ")}`
      : "Read the web server configuration";
  },
  async run(args, ctx) {
    const denied = await ownerGate(ctx);
    if (denied) return denied;
    const { setWebServerPrefs, getWebServerPrefs } = await import("../utils/prefs");
    const next: Record<string, unknown> = {};
    if (typeof args.host === "string") next.host = args.host.trim();
    if (typeof args.port === "number") {
      if (!Number.isInteger(args.port) || args.port < 1 || args.port > 65535) {
        return { error: "Port must be a whole number between 1 and 65535." };
      }
      next.port = args.port;
    }
    if (typeof args.publicUrl === "string") next.publicUrl = args.publicUrl.trim();
    if (Object.keys(next).length === 0) return { prefs: getWebServerPrefs() };
    setWebServerPrefs(next);
    const { getServerStatus } = await import("../../server");
    return {
      ok: true,
      prefs: getWebServerPrefs(),
      restartRequired: getServerStatus().running,
      message: getServerStatus().running
        ? "Saved. The server is running with the old settings until it is stopped and started again."
        : "Saved.",
    };
  },
};

const web_server_set_enabled: AiTool = {
  name: "web_server_set_enabled",
  description:
    "Start or stop the web server. Starting it opens a listening socket and makes the library reachable over the network to anyone who can sign in. Use when the user asks to turn web/browser/remote access on or off.",
  parameters: {
    type: "object",
    properties: {
      enabled: { type: "boolean", description: "true to start, false to stop." },
    },
    required: ["enabled"],
  },
  // Destructive in the sense the tier means: it changes what the outside world
  // can reach. A user should be asked before their library goes on a network.
  kind: "write-destructive",
  summarize: (a) => (a.enabled ? "Start the web server" : "Stop the web server"),
  async run(args, ctx) {
    const denied = await ownerGate(ctx);
    if (denied) return denied;
    const { ensureServerStarted, stopServerIfRunning } = await import("../../server");
    const enabled = Boolean(args.enabled);
    const status = enabled ? await ensureServerStarted() : await stopServerIfRunning();
    if (enabled && !status.running) {
      return { ok: false, error: status.lastError ?? "The server did not start." };
    }
    return {
      ok: true,
      running: status.running,
      url: status.url,
      ownerClaimPending: status.claimToken !== null,
      message: enabled
        ? `The web server is running at ${status.url}.${
            status.claimToken
              ? " Nobody has claimed it yet — the one-time claim token is in the server log, and in Settings under Web Server."
              : ""
          }`
        : "The web server is stopped.",
    };
  },
};

const web_server_list_identities: AiTool = {
  name: "web_server_list_identities",
  description:
    "List the accounts allowed to sign in to the web server — provider, username or subject, display name, which one is the owner, and each account's linked sign-in methods (other Google/GitHub/Facebook accounts that sign in as it). Use when the user asks who can reach their server, why someone cannot sign in, or before adding or revoking access. Owner only.",
  parameters: { type: "object", properties: {}, required: [] },
  kind: "read",
  summarize: () => "List who can sign in to the web server",
  async run(_args, ctx) {
    const denied = await ownerGate(ctx);
    if (denied) return denied;
    const { listIdentitiesWithLinks } = await import("../../server/auth/identities");
    const identities = listIdentitiesWithLinks();
    return {
      identities,
      count: identities.length,
      note:
        identities.length === 0
          ? "Nobody has claimed this server yet. The first sign-in needs the one-time claim token from the server log."
          : undefined,
    };
  },
};

const web_server_list_sessions: AiTool = {
  name: "web_server_list_sessions",
  description:
    "List the browsers currently signed in to the web server: which account each belongs to and when it expires. Sessions with no account are visitors sitting on the login page. Use when the user asks who is connected right now, or suspects someone else is signed in. Owner only.",
  parameters: { type: "object", properties: {}, required: [] },
  kind: "read",
  summarize: () => "List the web server's active sessions",
  async run(_args, ctx) {
    const denied = await ownerGate(ctx);
    if (denied) return denied;
    const { listServerSessions } = await import("../../server/auth/sessions");
    const sessions = listServerSessions();
    return {
      sessions,
      count: sessions.length,
      signedIn: sessions.filter((s) => s.identityId !== null).length,
      anonymous: sessions.filter((s) => s.identityId === null).length,
    };
  },
};

const web_server_allow_identity: AiTool = {
  name: "web_server_allow_identity",
  description:
    "Add an account to the web server's allowlist so it can sign in. For provider sign-in (google/github/facebook) the subject is that provider's stable user id, not the email address — if the person has already tried to sign in, approve their entry from web_server_list_access_requests instead, which needs no id. For a local account, the subject is the username and a password of at least 12 characters is required; an existing username is refused — use web_server_set_password to change a password. Use when the user wants to give someone access to their server. Owner only.",
  parameters: {
    type: "object",
    properties: {
      provider: {
        type: "string",
        enum: [...PROVIDERS],
        description: "Which sign-in method this account uses.",
      },
      subject: {
        type: "string",
        description:
          "The username for a local account, or the provider's stable user id for the others.",
      },
      display_name: { type: "string", description: "Optional label." },
      email: { type: "string", description: "Optional, for display only." },
      password: {
        type: "string",
        description:
          "Required for provider=local, at least 12 characters. Never invent one — ask the user.",
      },
    },
    required: ["provider", "subject"],
  },
  // Destructive in the tier's sense: it changes what the outside world can
  // reach, exactly like `web_server_set_enabled`. Handing a stranger a library
  // is not something to do without being asked twice.
  kind: "write-destructive",
  summarize: (a) =>
    `Allow ${String(a.provider)} account "${String(a.subject)}" to sign in to the web server`,
  async run(args, ctx) {
    const denied = await ownerGate(ctx);
    if (denied) return denied;

    const provider = String(args.provider ?? "");
    if (!isProvider(provider)) {
      return { error: `Unknown provider "${provider}".` };
    }
    const subject = String(args.subject ?? "").trim();
    if (!subject) return { error: "A subject (username or provider user id) is required." };

    const identities = await import("../../server/auth/identities");
    if (provider === "local") {
      const { validatePassword } = await import("../../server/auth/passwords");
      const bad = validatePassword(args.password);
      if (bad) return bad;
      const outcome = await identities.addNewLocalAccount(subject, String(args.password));
      if ("error" in outcome) return outcome;
      return {
        ok: true,
        identity: outcome.identity,
        message: `${subject} can now sign in with that password.`,
      };
    }
    // Never `isOwner` — `allowProviderIdentity()` has no way to say it.
    const outcome = identities.allowProviderIdentity({
      provider,
      subject,
      email: typeof args.email === "string" ? args.email : null,
      displayName: typeof args.display_name === "string" ? args.display_name : null,
    });
    if ("error" in outcome) return outcome;
    const identity = outcome.identity;
    return {
      ok: true,
      identity,
      message:
        `${subject} is now allowed to sign in with ${provider}. If they still ` +
        "get refused, the subject does not match what the provider sends — it " +
        "is the provider's own user id, not the email address.",
    };
  },
};

const web_server_revoke_identity: AiTool = {
  name: "web_server_revoke_identity",
  description:
    "Remove an account from the web server's allowlist and sign it out everywhere. Call web_server_list_identities first to get the id. The owner account cannot be removed — a server whose owner is gone has an allowlist nobody can edit. Use when the user wants to cut off someone's access. Owner only.",
  parameters: {
    type: "object",
    properties: {
      identity_id: {
        type: "number",
        description: "The id from web_server_list_identities.",
      },
    },
    required: ["identity_id"],
  },
  kind: "write-destructive",
  summarize: (a) => `Revoke web server access for identity #${String(a.identity_id)}`,
  async run(args, ctx) {
    const denied = await ownerGate(ctx);
    if (denied) return denied;

    const id = Number(args.identity_id);
    if (!Number.isInteger(id)) return { error: "identity_id must be a whole number." };

    const { removeIdentity } = await import("../../server/auth/identities");
    const outcome = removeIdentity(id);
    if ("error" in outcome) return outcome;

    const { revokeSessionsForIdentity } = await import("../../server/auth/sessions");
    const sessionsRevoked = revokeSessionsForIdentity(id);
    return {
      ok: true,
      sessionsRevoked,
      message: `Removed. ${sessionsRevoked} signed-in browser(s) were logged out.`,
    };
  },
};

const web_server_set_password: AiTool = {
  name: "web_server_set_password",
  description:
    "Set a new password for a local (username + password) account on the web server — a reset for someone who forgot theirs, including the owner. Call web_server_list_identities first for the id. Accounts that sign in with Google/GitHub/Facebook have no password and are refused. Every other browser signed in to that account is logged out. Use when the user wants to reset or change a web server password. Owner only.",
  parameters: {
    type: "object",
    properties: {
      identity_id: {
        type: "number",
        description: "The id from web_server_list_identities.",
      },
      password: {
        type: "string",
        description: "The new password, at least 12 characters. Never invent one — ask the user.",
      },
    },
    required: ["identity_id", "password"],
  },
  // It decides who can get in, like `web_server_allow_identity`.
  kind: "write-destructive",
  summarize: (a) => `Set a new web server password for identity #${String(a.identity_id)}`,
  async run(args, ctx) {
    const denied = await ownerGate(ctx);
    if (denied) return denied;

    const id = Number(args.identity_id);
    if (!Number.isInteger(id)) return { error: "identity_id must be a whole number." };

    const { resetLocalPassword } = await import("../../server/auth/password-reset");
    const result = await resetLocalPassword(id, args.password, {
      keepSessionId: ctx.sessionId,
    });
    if ("error" in result) return result;
    return {
      ok: true,
      signedOut: result.signedOut,
      message:
        `Password set for ${result.identity.subject}. ` +
        `${result.signedOut} other signed-in browser(s) were logged out.`,
    };
  },
};

const web_server_revoke_sessions: AiTool = {
  name: "web_server_revoke_sessions",
  description:
    "Sign browsers out of the web server without touching the allowlist — the account can sign in again. Pass identity_id for one account, or all=true for everyone including the person asking. Use when the user wants to end a session on a lost laptop, or sign everything out after a scare. Owner only.",
  parameters: {
    type: "object",
    properties: {
      identity_id: {
        type: "number",
        description: "Sign out just this account. Get the id from web_server_list_identities.",
      },
      all: {
        type: "boolean",
        description:
          "Sign out every session, including the user's own — they will have to sign in again.",
      },
    },
    required: [],
  },
  kind: "write-destructive",
  summarize: (a) =>
    a.all === true
      ? "Sign every browser out of the web server, including this one"
      : `Sign identity #${String(a.identity_id)} out of the web server`,
  async run(args, ctx) {
    const denied = await ownerGate(ctx);
    if (denied) return denied;

    const sessions = await import("../../server/auth/sessions");
    if (args.all === true) {
      const revoked = sessions.revokeAllSessions();
      return {
        ok: true,
        revoked,
        message: `${revoked} session(s) ended. Everyone, including you, has to sign in again.`,
      };
    }
    const id = Number(args.identity_id);
    if (!Number.isInteger(id)) {
      return { error: "Pass identity_id, or all: true to sign everyone out." };
    }
    const revoked = sessions.revokeSessionsForIdentity(id);
    return { ok: true, revoked, message: `${revoked} session(s) ended for that account.` };
  },
};

const web_server_list_access_requests: AiTool = {
  name: "web_server_list_access_requests",
  description:
    "List recent Google/GitHub/Facebook sign-ins the web server refused because the account is not on the allowlist — provider, display name, email (and whether the provider verified it), provider user id, and how many times they tried. Display names are chosen by whoever signed in, so say which provider and email each one is rather than trusting the name. Use when someone says they cannot get in, or the user wants to let a person in who has already tried. Owner only.",
  parameters: { type: "object", properties: {}, required: [] },
  kind: "read",
  summarize: () => "List refused sign-ins waiting for approval",
  async run(_args, ctx) {
    const denied = await ownerGate(ctx);
    if (denied) return denied;
    const { listAccessRequests } = await import("../../server/auth/identities");
    const requests = listAccessRequests();
    return { requests, count: requests.length };
  },
};

const web_server_approve_access_request: AiTool = {
  name: "web_server_approve_access_request",
  description:
    "Let the account behind a refused sign-in onto the web server: adds it to the allowlist as a normal (non-owner) account. Call web_server_list_access_requests first for the id, and make sure the user means that exact provider and email. Owner only.",
  parameters: {
    type: "object",
    properties: {
      request_id: {
        type: "number",
        description: "The id from web_server_list_access_requests.",
      },
    },
    required: ["request_id"],
  },
  // Same tier as `web_server_allow_identity`: it changes who can reach the
  // library.
  kind: "write-destructive",
  summarize: (a) => `Approve web server access request #${String(a.request_id)}`,
  async run(args, ctx) {
    const denied = await ownerGate(ctx);
    if (denied) return denied;
    const id = Number(args.request_id);
    if (!Number.isInteger(id)) return { error: "request_id must be a whole number." };
    const { approveAccessRequest } = await import("../../server/auth/identities");
    const outcome = approveAccessRequest(id);
    if ("error" in outcome) return outcome;
    return {
      ok: true,
      identity: outcome.identity,
      message: "Approved. They can sign in now.",
    };
  },
};

const web_server_dismiss_access_request: AiTool = {
  name: "web_server_dismiss_access_request",
  description:
    "Drop a refused sign-in from the access-request list without letting them in. Nothing about who can sign in changes; if they try again it reappears. Owner only.",
  parameters: {
    type: "object",
    properties: {
      request_id: {
        type: "number",
        description: "The id from web_server_list_access_requests.",
      },
    },
    required: ["request_id"],
  },
  kind: "write-safe",
  summarize: (a) => `Dismiss web server access request #${String(a.request_id)}`,
  async run(args, ctx) {
    const denied = await ownerGate(ctx);
    if (denied) return denied;
    const id = Number(args.request_id);
    if (!Number.isInteger(id)) return { error: "request_id must be a whole number." };
    const { dismissAccessRequest } = await import("../../server/auth/identities");
    return dismissAccessRequest(id);
  },
};

const web_server_remove_link: AiTool = {
  name: "web_server_remove_link",
  description:
    "Remove one linked sign-in method (a Google/GitHub/Facebook account that signs in as an existing account). The account itself stays on the allowlist and its browsers stay signed in; only that way in stops working. Get the link id from web_server_list_identities. Owner only.",
  parameters: {
    type: "object",
    properties: {
      link_id: {
        type: "number",
        description: "The id of the link, from an identity's links in web_server_list_identities.",
      },
    },
    required: ["link_id"],
  },
  // Destructive: it can lock someone out of the way they actually sign in.
  kind: "write-destructive",
  summarize: (a) => `Remove linked sign-in method #${String(a.link_id)}`,
  async run(args, ctx) {
    const denied = await ownerGate(ctx);
    if (denied) return denied;
    const id = Number(args.link_id);
    if (!Number.isInteger(id)) return { error: "link_id must be a whole number." };
    const { removeLink } = await import("../../server/auth/identities");
    return removeLink(id);
  },
};

const playlist_create_genius: AiTool = {
  name: "playlist_create_genius",
  description: "Create a Genius playlist based on listening history (most played, favorites, hidden gems, etc.).",
  parameters: {
    type: "object",
    properties: {
      name: { type: "string", description: "Playlist name" },
      genius_type: {
        type: "string",
        description: "Genius playlist type (use the value field from the available types)",
      },
      max_tracks: { type: "number", description: "Maximum tracks (default 25)" },
      artist: { type: "string", description: "For deep_dive type: the artist name" },
    },
    required: ["name", "genius_type"],
  },
  kind: "write-safe",
  summarize: (a) => `Create Genius playlist "${a.name}" (${a.genius_type})`,
  async run(args, ctx) {
    const name = String(args.name ?? "");
    const geniusType = String(args.genius_type ?? "");
    if (!name || !geniusType) throw new Error("name and genius_type are required");

    // Distinguish "no such type" from "real type, currently unavailable" —
    // collapsing them makes the model retry with invented type names instead
    // of relaying the actual blocker (e.g. an unset device clock) to the user.
    const allTypes = getGeniusTypesWithAvailability(ctx.db).types;
    const match = allTypes.find((t) => t.value === geniusType);
    if (!match) {
      throw new Error(
        `Invalid genius_type "${geniusType}". Valid values: ${allTypes.map((t) => t.value).join(", ")}`
      );
    }
    if (match.available === false) {
      throw new Error(
        `The "${geniusType}" playlist type is unavailable right now. ${match.unavailableReason ?? ""}`.trim()
      );
    }

    const opts = {
      maxTracks: args.max_tracks ? Number(args.max_tracks) : 25,
      artist: args.artist ? String(args.artist) : undefined,
    };

    const result = generateGeniusPlaylistFromDb(geniusType, ctx.db, opts);
    const trackIds = result.tracks.map((t) => t.id);
    if (trackIds.length === 0) throw new Error("No tracks matched the genius criteria");

    ctx.getPlaylistCore().createGeniusPlaylist(geniusType, trackIds, null, opts.maxTracks, name);
    logActivity(ctx.db, "playlist_generated", `Genius (AI): ${name} (${trackIds.length} tracks)`);
    invalidateAssistantCache();
    return { name, created: true, trackCount: trackIds.length };
  },
};

const podcast_subscribe: AiTool = {
  name: "podcast_subscribe",
  description: "Subscribe to a podcast by its feed details. Use podcast_search first to get the feed details.",
  parameters: {
    type: "object",
    properties: {
      feed_id: { type: "number", description: "Podcast Index feed ID (from search results)" },
      title: { type: "string", description: "Podcast title" },
      author: { type: "string", description: "Podcast author" },
      description: { type: "string", description: "Podcast description" },
      image_url: { type: "string", description: "Podcast image URL" },
      feed_url: { type: "string", description: "RSS feed URL" },
      episode_count: { type: "number", description: "Number of episodes" },
    },
    required: ["feed_id", "title", "feed_url"],
  },
  kind: "write-safe",
  summarize: (a) => `Subscribe to podcast "${a.title}"`,
  async run(args, ctx) {
    const feed: PodcastSearchResult = {
      feedId: Number(args.feed_id),
      title: String(args.title),
      author: String(args.author ?? ""),
      description: String(args.description ?? ""),
      imageUrl: String(args.image_url ?? ""),
      feedUrl: String(args.feed_url),
      episodeCount: Number(args.episode_count ?? 0),
    };
    const result = podcastSubscribe(ctx.db, feed);
    invalidateAssistantCache();
    logActivity(ctx.db, "podcast_subscribed", `AI subscribed to: ${feed.title}`);
    return result;
  },
};

const device_check: AiTool = {
  name: "device_check",
  description: "Analyze a device's sync status — compares the library to device contents and reports what would be added, removed, or skipped. Does not modify the device.",
  parameters: {
    type: "object",
    properties: {
      device_id: { type: "number", description: "Device ID (from device_list)" },
    },
    required: ["device_id"],
  },
  kind: "write-destructive",
  summarize: (a) => `Check sync status for device #${a.device_id}`,
  async run(args, ctx) {
    const deviceId = Number(args.device_id);
    if (!Number.isInteger(deviceId) || deviceId <= 0) throw new Error("Invalid device_id");
    const device = deviceForCaller(ctx, deviceId);
    if (!device) throw new Error(`Device #${deviceId} not found`);
    const blocked = await deviceGate(ctx, deviceId, "operate");
    if (blocked) return { error: blocked };
    return { deviceId, name: device.profile.name, note: "Full check requires mounting the device — please use the Devices panel for a detailed sync analysis." };
  },
};

const sync_status: AiTool = {
  name: "sync_status",
  description:
    "Report on a sync that is running now or finished in the last ten minutes: how many files are done out of how many, bytes transferred, whether it is waiting for the browser holding the device to reconnect, the latest log lines, and the result once finished. Use when the user asks how their sync is going, whether it is stuck, how fast it is copying, or whether it finished.",
  parameters: {
    type: "object",
    properties: {
      device_id: {
        type: "number",
        description: "Device ID (from device_list). Omit to report every sync the user can see.",
      },
    },
  },
  kind: "read",
  summarize: (a) =>
    a.device_id === undefined ? "Check sync progress" : `Check sync progress for device #${a.device_id}`,
  async run(args, ctx) {
    let deviceId: number | undefined;
    if (args.device_id !== undefined && args.device_id !== null) {
      deviceId = Number(args.device_id);
      if (!Number.isInteger(deviceId) || deviceId <= 0) throw new Error("Invalid device_id");
    }
    // Scoped exactly as `sync:status` is — a guest sees only syncs it could
    // cancel — so this is not a second, wider window onto anyone's log.
    const syncs = listSyncStatuses({ sessionId: ctx.sessionId }, deviceId).map((s) => ({
      deviceId: s.deviceId,
      running: s.active,
      waitingForConnection: s.state === "waiting",
      reason: s.reason,
      processed: s.processed,
      total: s.total,
      synced: s.synced,
      errors: s.errors,
      removed: s.removed,
      megabytesTransferred: Math.round((s.bytes / (1024 * 1024)) * 10) / 10,
      startedAt: new Date(s.startedAt).toISOString(),
      recentLog: s.log.slice(-10),
      result: s.active ? undefined : s.result,
    }));
    if (syncs.length === 0) {
      return { syncs, note: "No sync is running, and none finished in the last ten minutes." };
    }
    return { syncs };
  },
};

const device_read_runtime_data: AiTool = {
  name: "device_read_runtime_data",
  description:
    "Import Rockbox's runtime data from a connected device — play counts, listening time and ratings the player recorded itself. Use when the user asks to import their play history, or asks why their play counts or listening stats are empty. Requires Gather Runtime Data to be enabled in Rockbox.",
  parameters: {
    type: "object",
    properties: {
      device_id: { type: "number", description: "Device ID (from device_list)" },
    },
    required: ["device_id"],
  },
  // Reads the device and updates local statistics. Nothing on the device is
  // written and nothing local is destroyed, so it needs no confirm gate.
  kind: "write-safe",
  summarize: (a) => `Import play history from device #${a.device_id}`,
  async run(args, ctx) {
    const deviceId = Number(args.device_id);
    if (!Number.isInteger(deviceId) || deviceId <= 0) throw new Error("Invalid device_id");
    const device = deviceForCaller(ctx, deviceId);
    if (!device) throw new Error(`Device #${deviceId} not found`);
    const blocked = await deviceGate(ctx, deviceId, "operate");
    if (blocked) return { error: blocked };

    const result = await ingestRuntimeDataForDevice(
      ctx.db,
      deviceId,
      device,
      device.profile.skipRuntimeData ?? false
    );

    return {
      deviceId,
      name: device.profile.name,
      imported: result.imported,
      unmatched: result.unmatched,
      newPlays: result.newPlays,
      // Relay the reason verbatim when there was nothing to import: it names
      // the exact setting the user has to change on the device.
      reason: result.state.kind === "ok" ? null : result.state.message,
    };
  },
};

const podcast_download_now: AiTool = {
  name: "podcast_download_now",
  description: "Refresh and download the latest episodes for a podcast subscription.",
  parameters: {
    type: "object",
    properties: {
      subscription_id: { type: "number", description: "Subscription ID (from podcast_list_subscriptions)" },
    },
    required: ["subscription_id"],
  },
  kind: "write-destructive",
  summarize: (a) => `Download latest episodes for subscription #${a.subscription_id}`,
  async run(args, ctx) {
    const subId = Number(args.subscription_id);
    if (!Number.isInteger(subId) || subId <= 0) throw new Error("Invalid subscription_id");
    const subs = listSubscriptions(ctx.db);
    const sub = subs.find((s) => s.id === subId);
    if (!sub) throw new Error(`Subscription #${subId} not found`);
    const config = ctx.getPodcastIndexConfig();
    if (!config) return { error: "Podcast Index credentials not configured" };

    const { refreshSubscription } = await import("../podcasts/podcast-refresh");
    await refreshSubscription(ctx.db, subId, config.apiKey, config.apiSecret);
    logActivity(ctx.db, "podcast_downloaded", `AI refreshed: ${sub.title}`);
    return { ok: true, title: sub.title };
  },
};

const podcast_delete_episodes: AiTool = {
  name: "podcast_delete_episodes",
  description: "Delete downloaded podcast episodes by their IDs.",
  parameters: {
    type: "object",
    properties: {
      episode_ids: {
        type: "array",
        items: { type: "number" },
        description: "Episode IDs to delete (from podcast_list_episodes)",
      },
    },
    required: ["episode_ids"],
  },
  kind: "write-destructive",
  summarize: (a) => `Delete ${(a.episode_ids as number[]).length} podcast episode(s)`,
  async run(args, ctx) {
    const ids = (args.episode_ids as number[]) ?? [];
    if (ids.length === 0) throw new Error("No episode IDs provided");
    const { deleteEpisodes } = await import("../podcasts/podcast-subscriptions");
    deleteEpisodes(ctx.db, ids);
    logActivity(ctx.db, "podcast_episodes_deleted", `AI deleted ${ids.length} episode(s)`);
    return { deleted: ids.length };
  },
};

const library_add_folder: AiTool = {
  name: "library_add_folder",
  description: "Add a folder to the music library. The folder must exist on disk.",
  parameters: {
    type: "object",
    properties: {
      name: { type: "string", description: "Friendly name for this library folder" },
      path: { type: "string", description: "Absolute path to the folder" },
      content_type: {
        type: "string",
        enum: ["music", "podcast", "audiobook"],
        description: "Content type of files in this folder",
      },
    },
    required: ["name", "path", "content_type"],
  },
  kind: "write-destructive",
  summarize: (a) => `Add library folder "${a.name}" at ${a.path}`,
  async run(args, ctx) {
    const name = String(args.name ?? "");
    const folderPath = String(args.path ?? "");
    const contentType = String(args.content_type ?? "music") as "music" | "podcast" | "audiobook";
    if (!name || !folderPath) throw new Error("name and path are required");

    const { validateFolderPathForTool } = await import("./tool-helpers");
    const validated = validateFolderPathForTool(folderPath);
    if ("error" in validated) throw new Error(validated.error);

    const result = ctx.getLibrary().addLibraryFolder(name, validated.path, contentType);
    logActivity(ctx.db, "add_folder", `AI added folder: ${name} (${validated.path})`);
    return result;
  },
};

const library_remove_folder: AiTool = {
  name: "library_remove_folder",
  description: "Remove a library folder by its ID. Obtain folder IDs from the library folders list.",
  parameters: {
    type: "object",
    properties: {
      folder_id: { type: "number", description: "Library folder ID to remove" },
    },
    required: ["folder_id"],
  },
  kind: "write-destructive",
  summarize: (a) => `Remove library folder #${a.folder_id}`,
  async run(args, ctx) {
    const folderId = Number(args.folder_id);
    if (!Number.isInteger(folderId) || folderId <= 0) throw new Error("Invalid folder_id");
    // Same refusal as `library:removeFolder`: a remote library's offline
    // copies are removed from Remote libraries, which also deletes the files.
    const { managedFolderOwner } = await import("../ipc/library");
    const managed = managedFolderOwner(folderId);
    if (managed) {
      return {
        error: `This folder holds offline copies from the remote library "${managed.name}". Use remote_library_evict or remote_library_remove instead.`,
      };
    }
    const ok = ctx.getLibrary().removeLibraryFolder(folderId, true);
    if (!ok) throw new Error("Folder not found or could not be removed");
    logActivity(ctx.db, "remove_folder", `AI removed folder #${folderId}`);
    return { removed: true };
  },
};

const playlist_list_broken: AiTool = {
  name: "playlist_list_broken",
  description: "List all playlists that reference tracks which no longer exist in the library (broken playlists). Returns each broken playlist's ID, name, type, missing track count, and total item count.",
  parameters: { type: "object", properties: {} },
  kind: "read",
  summarize: () => "List broken playlists with missing tracks",
  async run(_args, ctx) {
    return ctx.getPlaylistCore().getBrokenPlaylists();
  },
};

const playlist_repair: AiTool = {
  name: "playlist_repair",
  description: "Repair a broken playlist by removing all items that reference tracks no longer in the library. Positions are renumbered. Use playlist_list_broken first to get playlist IDs.",
  parameters: {
    type: "object",
    properties: {
      playlist_id: { type: "number", description: "ID of the broken playlist to repair" },
    },
    required: ["playlist_id"],
  },
  kind: "write-safe",
  summarize: (a) => `Repair playlist #${a.playlist_id} by removing missing tracks`,
  async run(args, ctx) {
    const id = Number(args.playlist_id);
    if (!Number.isInteger(id) || id <= 0) throw new Error("Invalid playlist_id");
    ctx.getPlaylistCore().repairPlaylist(id);
    invalidateAssistantCache();
    logActivity(ctx.db, "playlist_repaired", `AI repaired playlist #${id}`);
    return { repaired: true };
  },
};

const playlist_delete: AiTool = {
  name: "playlist_delete",
  description: "Delete a playlist by its ID.",
  parameters: {
    type: "object",
    properties: {
      playlist_id: { type: "number", description: "Playlist ID to delete" },
    },
    required: ["playlist_id"],
  },
  kind: "write-destructive",
  summarize: (a) => `Delete playlist #${a.playlist_id}`,
  async run(args, ctx) {
    const id = Number(args.playlist_id);
    if (!Number.isInteger(id) || id <= 0) throw new Error("Invalid playlist_id");
    ctx.getPlaylistCore().deletePlaylist(id);
    invalidateAssistantCache();
    logActivity(ctx.db, "playlist_deleted", `AI deleted playlist #${id}`);
    return { deleted: true };
  },
};

const device_remove: AiTool = {
  name: "device_remove",
  description: "Remove a device configuration by its ID. The device will no longer appear in iPodRocks but no files are deleted from it.",
  parameters: {
    type: "object",
    properties: {
      device_id: { type: "number", description: "Device ID to remove (from device_list)" },
    },
    required: ["device_id"],
  },
  kind: "write-destructive",
  summarize: (a) => `Remove device #${a.device_id} from iPodRocks`,
  async run(args, ctx) {
    const deviceId = Number(args.device_id);
    if (!Number.isInteger(deviceId) || deviceId <= 0) throw new Error("Invalid device_id");
    const device = ctx.getDevicesCore().getDeviceById(deviceId);
    if (!device) throw new Error(`Device #${deviceId} not found`);
    const blocked = await deviceGate(ctx, deviceId, "admin");
    if (blocked) return { error: blocked };
    const name = device.profile.name;
    const ok = ctx.getDevicesCore().deleteDevice(deviceId);
    if (!ok) throw new Error(`Failed to remove device #${deviceId}`);
    invalidateAssistantCache();
    logActivity(ctx.db, "update_device", `AI removed device: ${name}`);
    return { removed: true, name };
  },
};

const device_eject: AiTool = {
  name: "device_eject",
  description:
    "Safely eject (unmount) a connected device so it can be unplugged. macOS and Linux only. Refuses while a sync is running, and for dev-mode or unmounted devices. Does not delete anything.",
  parameters: {
    type: "object",
    properties: {
      device_id: { type: "number", description: "Device ID to eject (from device_list)" },
    },
    required: ["device_id"],
  },
  kind: "write-destructive",
  summarize: (a) => `Eject device #${a.device_id} so it can be unplugged`,
  async run(args, ctx) {
    const deviceId = Number(args.device_id);
    if (!Number.isInteger(deviceId) || deviceId <= 0) throw new Error("Invalid device_id");
    const device = deviceForCaller(ctx, deviceId);
    if (!device) throw new Error(`Device #${deviceId} not found`);
    const blocked = await deviceGate(ctx, deviceId, "operate");
    if (blocked) return { error: blocked };
    const { name, mountPath } = device.profile;

    if (!isEjectSupported()) {
      throw new Error("Ejecting from iPodRocks is not supported on this platform yet.");
    }
    if (isSyncActive(deviceId)) {
      throw new Error("A sync is running. Wait for it to finish before ejecting.");
    }
    if (device.profile.devMode) {
      throw new Error(`'${name}' is a dev-mode device, so there is nothing to eject.`);
    }
    if (!device.fs.capabilities.eject) {
      throw new Error(
        `'${name}' is connected through a browser, so it has to be ejected from ` +
          "the computer it is plugged into."
      );
    }
    if (!isDeviceMountPathOnline(mountPath)) {
      throw new Error(`'${name}' is not mounted.`);
    }

    const result = await ejectDevice(mountPath);
    if (!result.ok) throw new Error(result.reason);
    logActivity(ctx.db, "update_device", `AI ejected device: ${name}`);
    return { ejected: true, name };
  },
};

const device_update_settings: AiTool = {
  name: "device_update_settings",
  description:
    "Update a device's sync settings. Supports toggling album-artwork generation (skip_album_artwork) and choosing the generated cover.jpg size (artwork_max_dimension: 200, 300, 500, or 750 px; 300 is recommended for iPods so they stay responsive), and how many files are written at once (parallel_copies, 1-4, 0 for the default — 1 is gentlest on an old iPod's hard drive and the fix for one that disconnects mid-sync), and setting a remote (browser-held) device's capacity (capacity_gb, in GB with up to 4 decimals, or 0 to clear) — a browser cannot read a disk's size, so free space on a remote device comes from this number.",
  parameters: {
    type: "object",
    properties: {
      device_id: { type: "number", description: "Device ID (from device_list)" },
      skip_album_artwork: {
        type: "boolean",
        description: "When true, no album artwork is generated for this device during sync.",
      },
      parallel_copies: {
        type: "number",
        description:
          "How many files are written to the device at once, 1-4; 0 restores the default (1 for a remote device, 4 for a local one). 1 is the fix for an old iPod that disconnects or ejects itself during syncs.",
      },
      capacity_gb: {
        type: "number",
        description:
          "Remote devices only: the device's capacity in GB (1 GB = 1024^3 bytes, as the app displays it), up to 4 decimals. 0 clears it.",
      },
      artwork_max_dimension: {
        type: "number",
        enum: [200, 300, 500, 750],
        description: "Max dimension (px) of the generated cover.jpg. 300 recommended for iPods.",
      },
    },
    required: ["device_id"],
  },
  kind: "write-safe",
  summarize: (a) => {
    const parts: string[] = [];
    if (a.skip_album_artwork !== undefined) parts.push(`skip artwork = ${a.skip_album_artwork}`);
    if (a.artwork_max_dimension !== undefined) parts.push(`artwork size = ${a.artwork_max_dimension}px`);
    if (a.parallel_copies !== undefined) {
      parts.push(
        Number(a.parallel_copies) === 0
          ? "default parallel copies"
          : `parallel copies = ${a.parallel_copies}`
      );
    }
    if (a.capacity_gb !== undefined) {
      parts.push(Number(a.capacity_gb) === 0 ? "clear capacity" : `capacity = ${a.capacity_gb} GB`);
    }
    return `Update device #${a.device_id} settings (${parts.join(", ") || "no changes"})`;
  },
  async run(args, ctx) {
    const deviceId = Number(args.device_id);
    if (!Number.isInteger(deviceId) || deviceId <= 0) throw new Error("Invalid device_id");
    const device = ctx.getDevicesCore().getDeviceById(deviceId);
    if (!device) throw new Error(`Device #${deviceId} not found`);
    const blocked = await deviceGate(ctx, deviceId, "admin");
    if (blocked) return { error: blocked };

    const updates: Record<string, unknown> = {};
    if (args.skip_album_artwork !== undefined) {
      updates.skipAlbumArtwork = !!args.skip_album_artwork;
    }
    if (args.artwork_max_dimension !== undefined) {
      const dim = Number(args.artwork_max_dimension);
      if (![200, 300, 500, 750].includes(dim)) {
        throw new Error("artwork_max_dimension must be one of 200, 300, 500, 750");
      }
      updates.artworkMaxDimension = dim;
    }
    if (args.parallel_copies !== undefined) {
      // 0 (or null) is "the default"; anything else is validated by
      // updateDevice's sanitizeParallelCopies, the same check the channel gets.
      const n = args.parallel_copies === null ? 0 : Number(args.parallel_copies);
      updates.maxParallelCopies = n === 0 ? null : n;
    }
    if (args.capacity_gb !== undefined) {
      if (device.profile.transport !== "web") {
        throw new Error(
          "capacity_gb applies only to a remote device; a local device's size is read from its disk"
        );
      }
      // 0 (or null) clears it. Anything else is validated by updateDevice's
      // sanitizeCapacityGb, the same check the channel gets.
      const cap = args.capacity_gb === null ? 0 : Number(args.capacity_gb);
      updates.capacityGb = cap === 0 ? null : cap;
    }
    if (Object.keys(updates).length === 0) {
      throw new Error("No settings provided to update");
    }

    const ok = ctx.getDevicesCore().updateDevice(deviceId, updates);
    if (!ok) throw new Error(`Failed to update device #${deviceId}`);
    invalidateAssistantCache();
    logActivity(ctx.db, "update_device", `AI updated settings for device: ${device.profile.name}`);
    return { updated: true, name: device.profile.name, ...updates };
  },
};

const usb_device_list: AiTool = {
  name: "usb_device_list",
  description:
    "List USB devices currently connected to this computer, including vendor id, product id and serial number. Recognized iPod models are named. Use this to find the USB identity of a device before binding it with device_set_usb_identity.",
  parameters: { type: "object", properties: {} },
  kind: "read",
  summarize: () => "List connected USB devices",
  async run(_args, ctx) {
    // Mirrors `device:listUsb`: the enumeration is of the *server's* USB bus —
    // keyboards, security keys, the owner's player and its serial — and a web
    // client is shown none of it. The gate lives here because
    // `assistant:confirmAction` reaches `run()` directly.
    if (ctx.sessionId !== undefined) {
      return {
        available: false,
        note: "USB devices can only be listed from the desktop app on the machine they are plugged into. In a browser, add the player as a remote device instead.",
        devices: [],
      };
    }
    const snapshot = await listUsbDevices();
    if (!snapshot.available) {
      return {
        available: false,
        note: "USB enumeration is not available on this system. Devices will be matched by mount path only.",
        devices: [],
      };
    }
    return { available: true, devices: snapshot.devices };
  },
};

const device_set_usb_identity: AiTool = {
  name: "device_set_usb_identity",
  description:
    "Bind a device to a physical USB unit, or clear that binding. When bound, the device is only considered connected if that exact USB device is plugged in — this is how two players that mount at the same path are told apart. Omit usb_vendor_id and usb_product_id (or pass them as null) to clear the binding and fall back to mount-path matching.",
  parameters: {
    type: "object",
    properties: {
      device_id: { type: "number", description: "Device ID (from device_list)" },
      usb_vendor_id: {
        type: "string",
        description: "4-digit hex vendor id from usb_device_list, e.g. '05ac'. Null to clear.",
      },
      usb_product_id: {
        type: "string",
        description: "4-digit hex product id from usb_device_list, e.g. '1261'. Null to clear.",
      },
      usb_serial: {
        type: "string",
        description:
          "Serial number from usb_device_list. Pass an empty string when the device reports none; the identity is then model-level and cannot distinguish two identical units.",
      },
    },
    required: ["device_id"],
  },
  // Destructive: clearing an identity lets another drive at the same mount path
  // be mistaken for this device, which can send a sync to the wrong volume.
  kind: "write-destructive",
  summarize: (a) =>
    a.usb_vendor_id && a.usb_product_id
      ? `Bind device #${a.device_id} to USB ${a.usb_vendor_id}:${a.usb_product_id}`
      : `Clear the USB identity of device #${a.device_id} (mount-path matching only)`,
  async run(args, ctx) {
    const deviceId = Number(args.device_id);
    if (!Number.isInteger(deviceId) || deviceId <= 0) throw new Error("Invalid device_id");
    const device = ctx.getDevicesCore().getDeviceById(deviceId);
    if (!device) throw new Error(`Device #${deviceId} not found`);
    const blocked = await deviceGate(ctx, deviceId, "admin");
    if (blocked) return { error: blocked };

    // The same rule `device:update` applies: a hybrid device's USB identity is
    // a fact about the server's machine, out of a browser's reach.
    if (ctx.sessionId !== undefined && device.profile.connection === "hybrid") {
      return {
        error:
          "This device's USB identity belongs to the machine it is plugged into — change it in the app running there.",
      };
    }
    const clearing = !args.usb_vendor_id || !args.usb_product_id;
    const ok = ctx.getDevicesCore().updateDevice(deviceId, {
      usbVendorId: clearing ? null : String(args.usb_vendor_id),
      usbProductId: clearing ? null : String(args.usb_product_id),
      usbSerial: clearing ? null : String(args.usb_serial ?? ""),
    });
    if (!ok) throw new Error(`Failed to update device #${deviceId}`);

    invalidateAssistantCache();
    logActivity(
      ctx.db,
      "update_device",
      clearing
        ? `AI cleared the USB identity for device: ${device.profile.name}`
        : `AI bound device ${device.profile.name} to USB ${args.usb_vendor_id}:${args.usb_product_id}`
    );
    return ctx.getDevicesCore().getDeviceById(deviceId)!.profile;
  },
};

const device_set_connections: AiTool = {
  name: "device_set_connections",
  description:
    "Change how a device connects: 'local' (plugged into the machine running iPodRocks, by mount path and USB), 'remote' (a folder held in a browser through the web server), or hybrid (both — the desktop app syncs it through its mount, a browser through its folder; same ratings, history and settings). A hybrid device must have a USB identity (see usb_device_list / device_set_usb_identity). Pass remote=true/false to allow or stop browser use; pass local={mount_path, usb_vendor_id, usb_product_id, usb_serial} to add or change the local side of a remote device (desktop app only), or local=null to drop it. From a browser only the server's owner may change this, and only the browser side. Picking the browser folder itself happens in the Devices panel (Connect folder), which Rocksy cannot do.",
  parameters: {
    type: "object",
    properties: {
      device_id: { type: "number", description: "Device ID (from device_list)" },
      remote: { type: "boolean", description: "Allow (true) or stop (false) using it from a browser." },
      local: {
        type: ["object", "null"],
        description: "The local side: an object to add/change it, null to drop it, omit to keep it.",
        properties: {
          mount_path: { type: "string" },
          usb_vendor_id: { type: "string" },
          usb_product_id: { type: "string" },
          usb_serial: { type: "string" },
        },
      },
    },
    required: ["device_id"],
  },
  // Changes which machines can write to the player.
  kind: "write-destructive",
  summarize: (a) => {
    const parts: string[] = [];
    if (a.remote === true) parts.push("allow browser use");
    if (a.remote === false) parts.push("stop browser use");
    if (a.local === null) parts.push("drop the local connection");
    else if (a.local && typeof a.local === "object") parts.push("set the local connection");
    return `Device #${a.device_id}: ${parts.join(", ") || "no change"}`;
  },
  async run(args, ctx) {
    const deviceId = Number(args.device_id);
    if (!Number.isInteger(deviceId) || deviceId <= 0) throw new Error("Invalid device_id");
    const { setDeviceConnectionsFor } = await import("../ipc/devices");
    const local = args.local as Record<string, unknown> | null | undefined;
    const result = setDeviceConnectionsFor({ sessionId: ctx.sessionId }, deviceId, {
      remote: typeof args.remote === "boolean" ? args.remote : undefined,
      local:
        local === undefined
          ? undefined
          : local === null
            ? null
            : {
                mountPath: String(local.mount_path ?? ""),
                usbVendorId: (local.usb_vendor_id as string | undefined) ?? null,
                usbProductId: (local.usb_product_id as string | undefined) ?? null,
                usbSerial: (local.usb_serial as string | undefined) ?? null,
              },
    });
    if ("error" in result) return result;
    return {
      ok: true,
      device: result.name,
      connection: result.connection,
      note:
        result.connection !== "local"
          ? "To finish, open iPodRocks in the browser that holds the player and connect its folder in the Devices panel."
          : undefined,
    };
  },
};

const device_set_sync_preferences: AiTool = {
  name: "device_set_sync_preferences",
  description:
    "Update how a device lays out files during sync. 'preserve_folder_structure' mirrors the library folder tree 1:1 on the device (keeping album folder names such as 'Levels (2011)'); when off, paths are rebuilt from tags. 'album_grouping' chooses which artist identifies an album: 'album-artist' keeps a compilation as one album (e.g. 'Various Artists') in both the custom-sync album list and the rebuilt folder layout, while 'track-artist' splits it per contributing artist. Changing either setting means the next sync moves files into the new layout.",
  parameters: {
    type: "object",
    properties: {
      device_id: { type: "number", description: "Device ID (from device_list)" },
      preserve_folder_structure: {
        type: "boolean",
        description: "Mirror the library folder structure 1:1 on the device.",
      },
      album_grouping: {
        type: "string",
        enum: ["album-artist", "track-artist"],
        description:
          "Which artist identifies an album. 'album-artist' keeps compilations as a single album; 'track-artist' is the older per-track-artist behaviour.",
      },
      build_rockbox_database: {
        type: "boolean",
        description:
          "Build the Rockbox database on the device at the end of every sync, so the player is ready to browse without running Database → Update now. Off by default; only matters on a player running Rockbox.",
      },
    },
    required: ["device_id"],
  },
  kind: "write-safe",
  summarize: (a) => {
    const parts: string[] = [];
    if (a.preserve_folder_structure !== undefined)
      parts.push(`mirror folders = ${a.preserve_folder_structure}`);
    if (a.album_grouping !== undefined) parts.push(`group albums by ${a.album_grouping}`);
    if (a.build_rockbox_database !== undefined)
      parts.push(`build Rockbox database = ${a.build_rockbox_database}`);
    return `Update device #${a.device_id} sync layout (${parts.join(", ") || "no changes"})`;
  },
  async run(args, ctx) {
    const deviceId = Number(args.device_id);
    if (!Number.isInteger(deviceId) || deviceId <= 0) throw new Error("Invalid device_id");
    const device = ctx.getDevicesCore().getDeviceById(deviceId);
    if (!device) throw new Error(`Device #${deviceId} not found`);
    const blocked = await deviceGate(ctx, deviceId, "admin");
    if (blocked) return { error: blocked };

    if (
      args.preserve_folder_structure === undefined &&
      args.album_grouping === undefined &&
      args.build_rockbox_database === undefined
    ) {
      throw new Error("No settings provided to update");
    }
    if (
      args.album_grouping !== undefined &&
      args.album_grouping !== "album-artist" &&
      args.album_grouping !== "track-artist"
    ) {
      throw new Error("album_grouping must be 'album-artist' or 'track-artist'");
    }

    // Preferences may not exist yet for a device that has never been synced.
    const current =
      getDeviceSyncPreferences(ctx.db, deviceId) ??
      ({
        syncType: "full",
        extraTrackPolicy: "keep",
        includeMusic: true,
        includePodcasts: true,
        includeAudiobooks: true,
        includePlaylists: true,
        preserveFolderStructure: true,
        albumGrouping: "album-artist",
        buildRockboxDatabase: false,
        selections: emptySelections(),
      } satisfies DeviceSyncPreferences);

    const next: DeviceSyncPreferences = {
      ...current,
      preserveFolderStructure:
        args.preserve_folder_structure !== undefined
          ? !!args.preserve_folder_structure
          : current.preserveFolderStructure,
      albumGrouping:
        (args.album_grouping as AlbumGrouping | undefined) ?? current.albumGrouping,
      buildRockboxDatabase:
        args.build_rockbox_database !== undefined
          ? !!args.build_rockbox_database
          : current.buildRockboxDatabase,
    };

    saveDeviceSyncPreferences(ctx.db, deviceId, next);
    invalidateAssistantCache();
    logActivity(
      ctx.db,
      "update_device",
      `AI updated sync layout for device: ${device.profile.name}`
    );
    return {
      updated: true,
      name: device.profile.name,
      preserveFolderStructure: next.preserveFolderStructure,
      albumGrouping: next.albumGrouping,
      buildRockboxDatabase: next.buildRockboxDatabase,
    };
  },
};

/**
 * write-safe on purpose: the setting alone deletes nothing. "Delete all" only
 * bites when a sync actually runs, and `device_sync` is already gated — same
 * reasoning as `ratings_set_tag_priority`.
 */
const device_set_orphan_policy: AiTool = {
  name: "device_set_orphan_policy",
  description:
    "Set a device's Orphan & Reset Policy — what a sync does about content on the device it does not cover. 'keep' leaves it alone. 'remove' deletes anything the sync selection does not account for, across songs, podcasts and audiobooks. 'delete-all' erases the device's Music, Podcasts and Audiobooks folders and rebuilds them from the library (auto-podcast episodes are downloaded again); 'prompt' reports the extras instead of deleting them. New devices default to 'keep'. Starting a sync from the Sync panel with any policy other than 'keep' shows a warning the user must confirm.",
  parameters: {
    type: "object",
    properties: {
      device_id: { type: "number", description: "Device ID (from device_list)" },
      policy: {
        type: "string",
        enum: ["keep", "remove", "delete-all", "prompt"],
        description: "The policy to store for this device.",
      },
    },
    required: ["device_id", "policy"],
  },
  kind: "write-safe",
  summarize: (a) => `Set device #${a.device_id} orphan & reset policy to "${a.policy}"`,
  async run(args, ctx) {
    const deviceId = Number(args.device_id);
    if (!Number.isInteger(deviceId) || deviceId <= 0) throw new Error("Invalid device_id");
    const device = ctx.getDevicesCore().getDeviceById(deviceId);
    if (!device) throw new Error(`Device #${deviceId} not found`);
    const blocked = await deviceGate(ctx, deviceId, "admin");
    if (blocked) return { error: blocked };

    const policy = String(args.policy) as ExtraTrackPolicy;
    if (!["keep", "remove", "delete-all", "prompt"].includes(policy)) {
      throw new Error("policy must be one of: keep, remove, delete-all, prompt");
    }

    const current =
      getDeviceSyncPreferences(ctx.db, deviceId) ??
      ({
        syncType: "full",
        extraTrackPolicy: "keep",
        includeMusic: true,
        includePodcasts: true,
        includeAudiobooks: true,
        includePlaylists: true,
        preserveFolderStructure: true,
        albumGrouping: "album-artist",
        buildRockboxDatabase: false,
        selections: emptySelections(),
      } satisfies DeviceSyncPreferences);

    saveDeviceSyncPreferences(ctx.db, deviceId, { ...current, extraTrackPolicy: policy });
    invalidateAssistantCache();
    logActivity(
      ctx.db,
      "update_device",
      `AI set orphan & reset policy to "${policy}" for device: ${device.profile.name}`
    );
    return {
      updated: true,
      name: device.profile.name,
      policy,
      message:
        policy === "delete-all"
          ? `Set to Delete all. The next sync will erase ${device.profile.name}'s Music, Podcasts and Audiobooks folders and rebuild them — you'll get a confirmation dialog before anything is deleted.`
          : `Orphan & reset policy for ${device.profile.name} is now "${policy}".`,
    };
  },
};

/**
 * The twin of the Start Sync warning's "do not show this warning again for
 * this device" box. Write-safe: it hides a reminder and deletes nothing — the
 * policy itself is what decides what a sync removes, and "Delete all" is
 * confirmed in the Sync panel whatever this says.
 */
const device_set_orphan_warning: AiTool = {
  name: "device_set_orphan_warning",
  description:
    "Show or hide the warning the Sync panel raises when Start Sync is pressed with an Orphan & Reset Policy other than 'keep' (the same as the warning's 'do not show this warning again for this device' box). Remembered per device. 'Delete all' is always confirmed regardless.",
  parameters: {
    type: "object",
    properties: {
      device_id: { type: "number", description: "Device ID (from device_list)" },
      show: { type: "boolean", description: "true to show the warning again, false to stop showing it." },
    },
    required: ["device_id", "show"],
  },
  kind: "write-safe",
  summarize: (a) =>
    `${a.show ? "Show" : "Hide"} the orphan-policy sync warning for device #${a.device_id}`,
  async run(args, ctx) {
    const deviceId = Number(args.device_id);
    if (!Number.isInteger(deviceId) || deviceId <= 0) throw new Error("Invalid device_id");
    if (typeof args.show !== "boolean") throw new Error("show must be true or false");
    const device = ctx.getDevicesCore().getDeviceById(deviceId);
    if (!device) throw new Error(`Device #${deviceId} not found`);
    const blocked = await deviceGate(ctx, deviceId, "admin");
    if (blocked) return { error: blocked };

    setOrphanWarningHidden(ctx.db, deviceId, !args.show);
    invalidateAssistantCache();
    return {
      updated: true,
      name: device.profile.name,
      show: args.show,
      message: args.show
        ? `The orphan-policy warning will show again for ${device.profile.name}.`
        : `The orphan-policy warning is hidden for ${device.profile.name}. "Delete all" is still confirmed before it runs.`,
    };
  },
};

const device_sync: AiTool = {
  name: "device_sync",
  description: "Start a sync for a device using its saved sync preferences. Opens the Sync panel where you can watch progress.",
  parameters: {
    type: "object",
    properties: {
      device_id: { type: "number", description: "Device ID to sync (from device_list)" },
    },
    required: ["device_id"],
  },
  kind: "write-destructive",
  summarize: (a) => `Sync device #${a.device_id} with current sync preferences`,
  async run(args, ctx) {
    const deviceId = Number(args.device_id);
    if (!Number.isInteger(deviceId) || deviceId <= 0) throw new Error("Invalid device_id");
    const device = deviceForCaller(ctx, deviceId);
    if (!device) throw new Error(`Device #${deviceId} not found`);
    const blocked = await deviceGate(ctx, deviceId, "operate");
    if (blocked) return { error: blocked };
    const unreachable = await pushToCaller(ctx, "assistant:triggerSync", { deviceId });
    if (unreachable) return { error: unreachable };
    return { ok: true, deviceName: device.profile.name, message: "Sync triggered — I've navigated to the Sync panel and selected your device. Press Start Sync when you're ready." };
  },
};

const library_scan: AiTool = {
  name: "library_scan",
  description: "Scan all library folders to find new, changed, or removed files. Triggers the scan in the Library panel.",
  parameters: { type: "object", properties: {} },
  kind: "write-destructive",
  summarize: () => "Scan library folders for new and changed files",
  async run(_args, ctx) {
    // Takes no arguments: the caller's own Library panel scans the folders it
    // lists, through `library:scan` and its `validateFolderPath()`.
    const unreachable = await pushToCaller(ctx, "assistant:triggerLibraryScan");
    if (unreachable) return { error: unreachable };
    return { ok: true, message: "Library scan triggered — I've navigated to the Library panel and started the scan." };
  },
};

const LOSSLESS_VERDICT_ENUM = ["lossy_strong", "lossy", "upsampled", "possibly_lossy"];

const lossless_check: AiTool = {
  name: "lossless_check",
  description:
    "Check the library's lossless files (FLAC/ALAC/WAV/AIFF) for lossy-sourced audio — files transcoded from MP3/AAC, or hi-res files upsampled from CD quality. A light spectral pass over every file, then a deep pass over the suspects. Opens the Lossless Check window in the Library panel and starts it; it runs in the background.",
  parameters: {
    type: "object",
    properties: {
      scope: {
        type: "string",
        enum: ["unchecked", "all"],
        description: "'unchecked' (default) checks only files never checked; 'all' re-checks everything except files the user marked OK.",
      },
      deep: { type: "boolean", description: "Run the deep pass on suspects (default true)." },
    },
  },
  kind: "write-destructive",
  summarize: (args) =>
    `Check ${args.scope === "all" ? "all" : "unchecked"} lossless files for lossy-sourced audio`,
  async run(args, ctx) {
    const denied = await ownerGate(ctx, "Only the server's owner can run the lossless check.");
    if (denied) return denied;
    const opts = { scope: args.scope === "all" ? "all" : "unchecked", deep: args.deep !== false };
    const unreachable = await pushToCaller(ctx, "assistant:triggerLosslessCheck", opts);
    if (unreachable) return { error: unreachable };
    return {
      ok: true,
      message:
        "Lossless check started — it's open in the Library panel and runs in the background. Ask me for the results when it's done.",
    };
  },
};

const lossless_report: AiTool = {
  name: "lossless_report",
  description:
    "Results of the lossless check: counts per verdict and the flagged tracks (id, title, artist, album, path, verdict, confidence, cutoff, likely source). Verdicts describe the audio, not the seller: lossy_strong = unmistakable lossy encoder cutoff (e.g. MP3 128 → FLAC); lossy = clear but nearer the edge; upsampled = hi-res file with only CD-quality content; possibly_lossy = a wall that is not consistent; genuine; inconclusive (too quiet to judge).",
  parameters: {
    type: "object",
    properties: {
      verdicts: {
        type: "array",
        items: { type: "string", enum: [...LOSSLESS_VERDICT_ENUM, "genuine", "inconclusive"] },
        description: "Only list these verdicts (default: the four flagged ones).",
      },
      limit: { type: "number", description: "Max rows to list (default 50)." },
    },
  },
  kind: "read",
  summarize: () => "Read lossless check results",
  async run(args, ctx) {
    const { getLosslessReport } = await import("../lossless/lossless-scan");
    const all = getLosslessReport(ctx.db);
    const counts: Record<string, number> = {};
    for (const r of all) counts[r.verdict] = (counts[r.verdict] ?? 0) + 1;
    const wanted = new Set(
      Array.isArray(args.verdicts) && args.verdicts.length ? (args.verdicts as string[]) : LOSSLESS_VERDICT_ENUM
    );
    const limit = Math.max(1, Math.min(500, Number(args.limit) || 50));
    const rows = all.filter((r) => wanted.has(r.verdict) && !r.override);
    return {
      counts,
      markedOk: all.filter((r) => r.override).length,
      total: rows.length,
      tracks: rows.slice(0, limit).map((r) => ({
        id: r.trackId,
        title: r.title,
        artist: r.artist,
        album: r.album,
        path: r.path,
        verdict: r.verdict,
        confidence: r.confidence,
        cutoffHz: r.cutoffHz,
        likelySource: r.source,
      })),
    };
  },
};

const lossless_mark_ok: AiTool = {
  name: "lossless_mark_ok",
  description:
    "Overrule the lossless check for tracks the user says are fine ('Mark as OK'): they stop showing as flagged and re-checks skip them. Pass ok: false to undo.",
  parameters: {
    type: "object",
    properties: {
      trackIds: { type: "array", items: { type: "number" }, description: "Track ids from lossless_report." },
      ok: { type: "boolean", description: "true (default) marks OK; false removes the mark." },
    },
    required: ["trackIds"],
  },
  kind: "write-safe",
  summarize: (args) =>
    `${args.ok === false ? "Unmark" : "Mark"} ${Array.isArray(args.trackIds) ? args.trackIds.length : 0} track(s) as OK in the lossless check`,
  async run(args, ctx) {
    const denied = await ownerGate(ctx, "Only the server's owner can change lossless check results.");
    if (denied) return denied;
    const ids = (Array.isArray(args.trackIds) ? args.trackIds : []).filter(
      (id): id is number => Number.isInteger(id) && (id as number) > 0
    );
    const { setLosslessOverride } = await import("../lossless/lossless-scan");
    return { ok: true, changed: setLosslessOverride(ctx.db, ids, args.ok !== false) };
  },
};

const lossless_delete_flagged: AiTool = {
  name: "lossless_delete_flagged",
  description:
    "Delete lossy-sourced files the lossless check flagged, from disk and from the library. Pass explicit trackIds (from lossless_report) or verdicts (e.g. ['lossy_strong']) — never guess. Only flagged tracks the user has not marked OK can be deleted. The desktop app moves files to the OS trash; a headless server deletes them permanently.",
  parameters: {
    type: "object",
    properties: {
      trackIds: { type: "array", items: { type: "number" } },
      verdicts: { type: "array", items: { type: "string", enum: LOSSLESS_VERDICT_ENUM } },
    },
  },
  kind: "write-destructive",
  summarize: (args) => {
    if (Array.isArray(args.trackIds) && args.trackIds.length) return `Delete ${args.trackIds.length} lossy-sourced file(s) from disk`;
    if (Array.isArray(args.verdicts) && args.verdicts.length) return `Delete every file flagged ${(args.verdicts as string[]).join(" / ")} from disk`;
    return "Delete lossy-sourced files (none selected)";
  },
  async run(args, ctx) {
    const denied = await ownerGate(ctx, "Only the server's owner can delete files from the library.");
    if (denied) return denied;
    let ids = (Array.isArray(args.trackIds) ? args.trackIds : []).filter(
      (id): id is number => Number.isInteger(id) && (id as number) > 0
    );
    if (ids.length === 0 && Array.isArray(args.verdicts) && args.verdicts.length) {
      const verdicts = (args.verdicts as string[]).filter((v) => LOSSLESS_VERDICT_ENUM.includes(v));
      const { getLosslessReport } = await import("../lossless/lossless-scan");
      ids = getLosslessReport(ctx.db, verdicts as never)
        .filter((r) => !r.override)
        .map((r) => r.trackId);
    }
    if (ids.length === 0) return { ok: false, error: "No flagged tracks selected — pass trackIds or verdicts." };
    const { deleteLosslessFlagged } = await import("../ipc/lossless");
    const result = await deleteLosslessFlagged(ids);
    if ("error" in result) return { ok: false, error: result.error };
    return { ok: true, ...result };
  },
};

const shadow_list: AiTool = {
  name: "shadow_list",
  description:
    "List the user's shadow libraries (pre-transcoded mirrors of the primary library) with their id, path, codec, status and track count. Use this to find a shadow library's id before rebuilding it.",
  parameters: { type: "object", properties: {} },
  kind: "read",
  summarize: () => "List shadow libraries",
  async run(_args, ctx) {
    const libs = ctx.getLibrary().getShadowLibraries();
    return {
      ok: true,
      count: libs.length,
      shadowLibraries: libs.map((l) => ({
        id: l.id,
        name: l.name,
        path: l.path,
        codec: l.codecName,
        bitrate: l.codecBitrateValue,
        status: l.status,
        trackCount: l.trackCount,
        // When true, this library's codec configuration no longer exists
        // (e.g. lost across a downgrade/upgrade) — it can't be rebuilt, only
        // deleted and recreated at the same folder to adopt its files back.
        codecConfigMissing: l.codecConfigMissing,
      })),
    };
  },
};

const shadow_rebuild: AiTool = {
  name: "shadow_rebuild",
  description:
    "Rebuild a shadow library. Files already on disk that are correctly encoded are adopted rather than re-encoded, so this is the right fix when a shadow library lost track of its files but the transcoded folder is intact. Use shadow_list first to get the id.",
  parameters: {
    type: "object",
    properties: {
      shadowLibraryId: {
        type: "number",
        description: "The id of the shadow library to rebuild (from shadow_list).",
      },
    },
    required: ["shadowLibraryId"],
  },
  kind: "write-destructive",
  summarize: (args) =>
    `Rebuild shadow library #${(args as { shadowLibraryId?: number }).shadowLibraryId}`,
  async run(args, ctx) {
    const { shadowLibraryId } = args as { shadowLibraryId?: number };
    if (!Number.isInteger(shadowLibraryId) || (shadowLibraryId as number) <= 0) {
      return { ok: false, error: "shadowLibraryId is required" };
    }
    const lib = ctx.getLibrary().getShadowLibraries().find((l) => l.id === shadowLibraryId);
    if (!lib) return { ok: false, error: `No shadow library with id ${shadowLibraryId}` };
    if (lib.codecConfigMissing) {
      return {
        ok: false,
        error: `"${lib.name}" has lost its codec configuration and can't be rebuilt. Call shadow_delete with keepFiles: true, then create a new shadow library with the same name and folder — the existing files will be adopted automatically instead of re-encoded.`,
      };
    }

    // The caller's own renderer runs the rebuild through `shadow:rebuild`, so
    // whatever that channel gates, this does too.
    const unreachable = await pushToCaller(ctx, "assistant:triggerShadowRebuild", {
      shadowLibraryId,
    });
    if (unreachable) return { ok: false, error: unreachable };
    return {
      ok: true,
      shadowLibraryName: lib.name,
      message: `Rebuilding "${lib.name}" — I've opened the Library panel so you can watch the progress. Files already encoded correctly are adopted instead of re-encoded, so this is usually quick.`,
    };
  },
};

const shadow_prune_orphans: AiTool = {
  name: "shadow_prune_orphans",
  description:
    "Delete files in a shadow library that the main library no longer has — the leftovers of albums that were renamed or deleted before the app learned to clean them up. A shadow library is meant to be a faithful copy of the library in another codec, so anything without a matching library track is dead weight. Album artwork for albums that still exist is kept. Use shadow_list first to get the id.",
  parameters: {
    type: "object",
    properties: {
      shadowLibraryId: {
        type: "number",
        description: "The id of the shadow library to prune (from shadow_list).",
      },
    },
    required: ["shadowLibraryId"],
  },
  kind: "write-destructive",
  summarize: (args) =>
    `Prune orphaned files from shadow library #${(args as { shadowLibraryId?: number }).shadowLibraryId}`,
  async run(args, ctx) {
    // Same gate as `shadow:pruneOrphans`: the prune deletes files on the
    // server's disk, so over the web it is the owner's alone.
    if (await ownerGate(ctx)) {
      return { ok: false, error: "Only the server's owner can prune shadow libraries." };
    }
    const { shadowLibraryId } = args as { shadowLibraryId?: number };
    if (typeof shadowLibraryId !== "number") {
      return { ok: false, error: "shadowLibraryId is required" };
    }
    const lib = ctx
      .getLibrary()
      .getShadowLibraries()
      .find((l) => l.id === shadowLibraryId);
    if (!lib) return { ok: false, error: `No shadow library with id ${shadowLibraryId}` };

    try {
      const result = await ctx
        .getLibrary()
        .getShadowManager()
        .pruneOrphanedFiles(shadowLibraryId);

      if (result.deleted > 0) {
        logActivity(
          ctx.db,
          "shadow_prune",
          `AI pruned ${result.deleted} orphaned file(s) from shadow library: ${lib.name}`
        );
        invalidateAssistantCache();
      }

      return {
        ok: true,
        shadowLibraryName: lib.name,
        ...result,
        message:
          result.deleted === 0
            ? `Nothing to prune in "${lib.name}" — every file there belongs to your library.`
            : `Removed ${result.deleted} orphaned file(s) from "${lib.name}", freeing ${Math.round(result.bytesFreed / 1_000_000)} MB.`,
      };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : "Prune failed",
      };
    }
  },
};

const shadow_delete: AiTool = {
  name: "shadow_delete",
  description:
    "Delete a shadow library's database entry. Pass keepFiles: true to leave its transcoded files on disk and only remove the database entry — the right choice before recreating a shadow library at the same folder, since the existing files are then adopted instead of re-encoded. This is also the fix when a shadow library's codec configuration was lost (codecConfigMissing in shadow_list) and it can no longer be rebuilt. Use shadow_list first to get the id.",
  parameters: {
    type: "object",
    properties: {
      shadowLibraryId: {
        type: "number",
        description: "The id of the shadow library to delete (from shadow_list).",
      },
      keepFiles: {
        type: "boolean",
        description:
          "When true, leaves the transcoded files on disk and only deletes the database entry. Defaults to false (deletes the files too).",
      },
    },
    required: ["shadowLibraryId"],
  },
  kind: "write-destructive",
  summarize: (args) => {
    const a = args as { shadowLibraryId?: number; keepFiles?: boolean };
    return `Delete shadow library #${a.shadowLibraryId}${a.keepFiles ? " (keeping its files on disk)" : " and its files"}`;
  },
  async run(args, ctx) {
    // Same gate as `shadow:delete`.
    if (await ownerGate(ctx)) {
      return { ok: false, error: "Only the server's owner can delete shadow libraries." };
    }
    const { shadowLibraryId, keepFiles } = args as {
      shadowLibraryId?: number;
      keepFiles?: boolean;
    };
    if (typeof shadowLibraryId !== "number") {
      return { ok: false, error: "shadowLibraryId is required" };
    }
    const library = ctx.getLibrary();
    const lib = library.getShadowLibraries().find((l) => l.id === shadowLibraryId);
    if (!lib) return { ok: false, error: `No shadow library with id ${shadowLibraryId}` };

    const deleted = library.deleteShadowLibrary(shadowLibraryId, !keepFiles);
    if (!deleted) {
      return { ok: false, error: `Failed to delete shadow library #${shadowLibraryId}` };
    }

    return {
      ok: true,
      message: keepFiles
        ? `Deleted "${lib.name}"'s database entry and kept its files on disk. Create a new shadow library with the same name and folder to adopt them instead of re-encoding.`
        : `Deleted "${lib.name}" and its transcoded files.`,
    };
  },
};

const library_find_duplicates: AiTool = {
  name: "library_find_duplicates",
  description:
    "Find byte-identical duplicate audio files in the library — files whose contents hash the same, stored at two or more paths. This is what a library scan reports as 'Duplicates detected'. Read-only: it reports what it finds and deletes nothing.",
  parameters: {
    type: "object",
    properties: {
      limit: {
        type: "number",
        description: "Max duplicate groups to return (default 25, max 200).",
      },
    },
  },
  kind: "read",
  summarize: () => "Find duplicate (byte-identical) files in the library",
  async run(args, ctx) {
    const requested = args.limit === undefined ? 25 : Number(args.limit);
    const limit =
      Number.isFinite(requested) && requested > 0
        ? Math.min(Math.trunc(requested), 200)
        : 25;

    const groups = findDuplicateFileGroups(ctx.db);
    return {
      duplicateGroups: groups.length,
      totalDuplicateFiles: groups.reduce((sum, g) => sum + g.paths.length, 0),
      returned: Math.min(groups.length, limit),
      groups: groups.slice(0, limit).map((g) => ({
        copies: g.paths.length,
        paths: g.paths,
      })),
      note:
        groups.length === 0
          ? "No byte-identical duplicates found."
          : "Nothing was deleted. Removing a duplicate is the user's decision — they can delete the unwanted copy on disk and rescan.",
    };
  },
};

const podcast_add_by_url: AiTool = {
  name: "podcast_add_by_url",
  description: "Subscribe to a podcast using an RSS feed URL or a podcast website URL. No API key required. Works for any public podcast feed.",
  parameters: {
    type: "object",
    properties: {
      url: { type: "string", description: "The RSS feed URL or podcast website URL to subscribe to" },
    },
    required: ["url"],
  },
  kind: "write-safe",
  summarize: (a) => `Add podcast from URL: ${a.url}`,
  async run(args, ctx) {
    const result = await importFeed(ctx.db, String(args.url));
    invalidateAssistantCache();
    logActivity(ctx.db, "podcast_subscribed", `AI subscribed to: ${result.title}`);
    return result;
  },
};

// ---------------------------------------------------------------------------
// Audiobook tools (LibriVox)
// ---------------------------------------------------------------------------

const audiobook_search: AiTool = {
  name: "audiobook_search",
  description: "Search LibriVox for free public-domain audiobooks. Returns title, author, chapter count, duration, and other details. No API key required.",
  parameters: {
    type: "object",
    properties: {
      query: { type: "string", description: "Search term (book title or author name)" },
    },
    required: ["query"],
  },
  kind: "read",
  summarize: (a) => `Search LibriVox for "${a.query}"`,
  async run(args) {
    return searchAudiobooks(String(args.query));
  },
};

const audiobook_list_subscriptions: AiTool = {
  name: "audiobook_list_subscriptions",
  description: "List all extra audiobooks the user has added from LibriVox.",
  parameters: { type: "object", properties: {} },
  kind: "read",
  summarize: () => "List extra audiobook subscriptions",
  async run(_args, ctx) {
    return listAudiobookSubscriptions(ctx.db);
  },
};

const audiobook_subscribe: AiTool = {
  name: "audiobook_subscribe",
  description: "Add a LibriVox audiobook so it appears in the Sync panel's Audiobooks list. Chapters download automatically when the user syncs their device.",
  parameters: {
    type: "object",
    properties: {
      librivox_id: { type: "number", description: "The LibriVox book ID (from audiobook_search results)" },
      title: { type: "string", description: "Book title" },
      author: { type: "string", description: "Author name (optional)" },
      rss_url: { type: "string", description: "The book's RSS/chapter feed URL" },
      description: { type: "string", description: "Book description (optional)" },
      language: { type: "string", description: "Language (optional)" },
      num_sections: { type: "number", description: "Number of chapters" },
      total_seconds: { type: "number", description: "Total duration in seconds" },
    },
    required: ["librivox_id", "title", "rss_url"],
  },
  kind: "write-safe",
  summarize: (a) => `Add audiobook: ${a.title}`,
  async run(args, ctx) {
    const result = {
      librivoxId: Number(args.librivox_id),
      title: String(args.title),
      author: args.author != null ? String(args.author) : null,
      rssUrl: String(args.rss_url),
      description: args.description != null ? String(args.description) : null,
      imageUrl: null,
      language: args.language != null ? String(args.language) : null,
      numSections: Number(args.num_sections ?? 0),
      totalSeconds: Number(args.total_seconds ?? 0),
    };
    const sub = await audiobookSubscribeFn(ctx.db, result);
    invalidateAssistantCache();
    logActivity(ctx.db, "audiobook_subscribed", `AI added audiobook: ${result.title}`);
    return sub;
  },
};

const audiobook_refresh_cover: AiTool = {
  name: "audiobook_refresh_cover",
  description: "Fetch or re-fetch the cover image for an extra audiobook. Use this if a book's cover is missing or wrong.",
  parameters: {
    type: "object",
    properties: {
      subscription_id: { type: "number", description: "The subscription ID (from audiobook_list_subscriptions)" },
    },
    required: ["subscription_id"],
  },
  kind: "write-safe",
  summarize: (a) => `Refresh cover for audiobook subscription #${a.subscription_id}`,
  async run(args, ctx) {
    const subId = Number(args.subscription_id);
    if (!Number.isInteger(subId) || subId <= 0) throw new Error("Invalid subscription_id");
    await downloadAudiobookCover(ctx.db, subId);
    return { ok: true };
  },
};

const audiobook_unsubscribe: AiTool = {
  name: "audiobook_unsubscribe",
  description: "Remove an extra audiobook. This deletes all locally downloaded chapter files and removes the book from the Sync panel.",
  parameters: {
    type: "object",
    properties: {
      subscription_id: { type: "number", description: "The subscription ID (from audiobook_list_subscriptions)" },
    },
    required: ["subscription_id"],
  },
  kind: "write-destructive",
  summarize: (a) => `Remove extra audiobook subscription #${a.subscription_id}`,
  async run(args, ctx) {
    const subId = Number(args.subscription_id);
    if (!Number.isInteger(subId) || subId <= 0) throw new Error("Invalid subscription_id");
    audiobookUnsubscribeFn(ctx.db, subId);
    invalidateAssistantCache();
    logActivity(ctx.db, "audiobook_unsubscribed", `AI removed audiobook subscription #${subId}`);
    return { ok: true };
  },
};

// ---------------------------------------------------------------------------
// Registry
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Library sharing (src/server/federation) and remote libraries
// (src/main/remote-library). Every gate lives in the shared `…For(ctx)`
// functions the IPC channels call, so a tool reached through
// `assistant:confirmAction` with no LLM in the loop is refused exactly as the
// channel would refuse it.
// ---------------------------------------------------------------------------

const share_list: AiTool = {
  name: "share_list",
  description:
    "List this server's library shares (which friends' servers can browse, stream and keep copies of which folders/playlists), with their status, the accepting server and its key fingerprint, and bytes served. Also lists the library folders and playlists that can be shared, with their ids, for share_create. Owner only.",
  parameters: { type: "object", properties: {}, required: [] },
  kind: "read",
  summarize: () => "List library shares",
  async run(_args, ctx) {
    const { listSharesFor } = await import("../ipc/shares");
    const listed = listSharesFor(ctx);
    if ("error" in listed) return listed;
    const { getLibraryDb } = await import("../ipc/common");
    const { isInsideRemoteCache } = await import("../remote-library/store");
    const db = getLibraryDb();
    const folders = db.prepare("SELECT id, name, content_type, path FROM library_folders").all() as {
      id: number;
      name: string;
      content_type: string;
      path: string;
    }[];
    return {
      ...listed,
      // A friend's offline copies are never ours to share on.
      shareableFolders: folders
        .filter((f) => !isInsideRemoteCache(f.path))
        .map(({ id, name, content_type }) => ({ id, name, content_type })),
      shareablePlaylists: db.prepare("SELECT id, name FROM playlists ORDER BY name").all(),
    };
  },
};

const share_create: AiTool = {
  name: "share_create",
  description:
    "Share part of this library with a friend's or family member's own iPodRocks server. Creates a share over the chosen library folders and/or playlists and returns a single-use invite link (valid 7 days) the user sends them; they paste it into Library → Remote libraries on their server. Needs the web server running. Call share_list first for folder and playlist ids. Owner only.",
  parameters: {
    type: "object",
    properties: {
      label: { type: "string", description: "Who or what the share is for, e.g. \"Ana\"." },
      folder_ids: { type: "array", items: { type: "number" }, description: "Library folder ids to share." },
      playlist_ids: { type: "array", items: { type: "number" }, description: "Playlist ids to share; their current members are shared." },
      allow_download: {
        type: "boolean",
        description: "Whether the friend's server may keep offline copies (needed to sync them to an iPod). Default true.",
      },
      daily_limit_gb: { type: "number", description: "Optional cap on what this share may transfer per day, in GB." },
    },
    required: ["label"],
  },
  kind: "write-destructive",
  summarize: (a) => `Share library folders/playlists as "${a.label}" and create an invite link`,
  async run(args, ctx) {
    const { createShareFor } = await import("../ipc/shares");
    const gb = typeof args.daily_limit_gb === "number" && args.daily_limit_gb > 0 ? args.daily_limit_gb : null;
    return createShareFor(ctx, {
      label: args.label,
      folderIds: args.folder_ids,
      playlistIds: args.playlist_ids,
      allowDownload: args.allow_download !== false,
      byteBudgetDaily: gb === null ? null : Math.floor(gb * 1024 ** 3),
    });
  },
};

const share_revoke: AiTool = {
  name: "share_revoke",
  description:
    "Stop sharing: revoke a library share by id (from share_list). Takes effect on the friend's server's next request, and their server deletes its offline copies. Owner only.",
  parameters: {
    type: "object",
    properties: { share_id: { type: "string", description: "The share id from share_list." } },
    required: ["share_id"],
  },
  kind: "write-destructive",
  summarize: (a) => `Revoke library share ${a.share_id}`,
  async run(args, ctx) {
    const { revokeShareFor } = await import("../ipc/shares");
    return revokeShareFor(ctx, args.share_id);
  },
};

const share_delete: AiTool = {
  name: "share_delete",
  description:
    "Delete a library share's record by id (from share_list) — for tidying up a share that is revoked, expired or was never accepted. A share a friend's server still uses must be revoked first with share_revoke; this refuses otherwise. Owner only.",
  parameters: {
    type: "object",
    properties: { share_id: { type: "string", description: "The share id from share_list." } },
    required: ["share_id"],
  },
  kind: "write-destructive",
  summarize: (a) => `Delete library share ${a.share_id}`,
  async run(args, ctx) {
    const { deleteShareFor } = await import("../ipc/shares");
    return deleteShareFor(ctx, args.share_id);
  },
};

const remote_library_list: AiTool = {
  name: "remote_library_list",
  description:
    "List the remote libraries on this server — other people's iPodRocks libraries shared with us — with status (active, offline, revoked, error), track counts, how many are kept offline, whether offline copies are allowed, and the Keep-offline download in progress if there is one (offlineJob: total/done/failed).",
  parameters: { type: "object", properties: {}, required: [] },
  kind: "read",
  summarize: () => "List remote libraries",
  async run() {
    const { listRemoteLibrariesFor } = await import("../ipc/remote-library");
    return listRemoteLibrariesFor();
  },
};

const remote_library_search: AiTool = {
  name: "remote_library_search",
  description:
    "Search one remote library's catalogue by title, artist or album. Returns tracks with ids and whether each is kept offline. Tracks the user already has locally are hidden.",
  parameters: {
    type: "object",
    properties: {
      library_id: { type: "number", description: "Remote library id from remote_library_list." },
      query: { type: "string", description: "Search text; empty lists everything (first 200)." },
    },
    required: ["library_id"],
  },
  kind: "read",
  summarize: (a) => `Search remote library ${a.library_id} for "${a.query ?? ""}"`,
  async run(args) {
    const { getLibraryDb } = await import("../ipc/common");
    const { getRemoteLibraryRow, listRemoteTracks } = await import("../remote-library/store");
    const db = getLibraryDb();
    const row = getRemoteLibraryRow(db, args.library_id);
    if (!row) return { error: "Remote library not found." };
    return listRemoteTracks(db, row.id, { search: args.query, limit: 200 });
  },
};

const remote_library_add: AiTool = {
  name: "remote_library_add",
  description:
    "Add a friend's shared library from the invite link they sent (https://their-server/#share=…). Pairs this server with theirs and fetches the catalogue. Set lan=true only when their server is on the user's own LAN or tailnet (allows a private address and plain http). Needs the web server running. Owner only.",
  parameters: {
    type: "object",
    properties: {
      invite_link: { type: "string", description: "The invite link exactly as received." },
      name: { type: "string", description: "Optional display name, e.g. \"Ana's library\"." },
      lan: { type: "boolean", description: "Their server is on this LAN or tailnet." },
    },
    required: ["invite_link"],
  },
  kind: "write-destructive",
  summarize: (a) => `Add the remote library from an invite link${a.lan ? " (LAN/tailnet)" : ""}`,
  async run(args, ctx) {
    const { addRemoteLibraryFor } = await import("../ipc/remote-library");
    return addRemoteLibraryFor(ctx, { inviteLink: args.invite_link, name: args.name, lan: args.lan === true });
  },
};

const remote_library_refresh: AiTool = {
  name: "remote_library_refresh",
  description: "Re-fetch a remote library's catalogue now (it also refreshes every six hours on its own).",
  parameters: {
    type: "object",
    properties: { library_id: { type: "number", description: "Remote library id." } },
    required: ["library_id"],
  },
  kind: "write-safe",
  summarize: (a) => `Refresh remote library ${a.library_id}`,
  async run(args) {
    const { refreshRemoteLibraryFor } = await import("../ipc/remote-library");
    return refreshRemoteLibraryFor(args.library_id);
  },
};

const remote_library_keep_offline: AiTool = {
  name: "remote_library_keep_offline",
  description:
    "Download tracks from a remote library so they become normal library tracks — which is what lets them be synced to an iPod. Give track_ids (from remote_library_search) or a query matching title/artist/album; every match is kept (max 2000). Refused when the sharer has turned offline copies off.",
  parameters: {
    type: "object",
    properties: {
      library_id: { type: "number" },
      track_ids: { type: "array", items: { type: "number" } },
      query: { type: "string", description: "Keep every track matching this, e.g. an album name." },
    },
    required: ["library_id"],
  },
  kind: "write-safe",
  summarize: (a) => `Keep tracks from remote library ${a.library_id} offline`,
  async run(args) {
    const { keepOfflineFor } = await import("../ipc/remote-library");
    let ids = Array.isArray(args.track_ids) ? args.track_ids : [];
    if (ids.length === 0 && typeof args.query === "string" && args.query.trim()) {
      const { getLibraryDb } = await import("../ipc/common");
      const { listRemoteTracks } = await import("../remote-library/store");
      if (typeof args.library_id !== "number") return { error: "Remote library not found." };
      ids = listRemoteTracks(getLibraryDb(), args.library_id, { search: args.query, limit: 2000 }).tracks.map((t) => t.id);
    }
    return keepOfflineFor(args.library_id, ids);
  },
};

const remote_library_evict: AiTool = {
  name: "remote_library_evict",
  description:
    "Remove offline copies of tracks from a remote library: deletes the downloaded files, so those tracks leave the local library (with their ratings, play history and playlist entries) and stop syncing to devices. The tracks stay in the remote catalogue and can still be streamed or kept again. Give track_ids (from remote_library_search) or a query matching title/artist/album.",
  parameters: {
    type: "object",
    properties: {
      library_id: { type: "number" },
      track_ids: { type: "array", items: { type: "number" } },
      query: { type: "string", description: "Drop the offline copy of every track matching this, e.g. an album name." },
    },
    required: ["library_id"],
  },
  kind: "write-destructive",
  summarize: (a) => `Remove offline copies from remote library ${a.library_id}`,
  async run(args) {
    const { evictOfflineFor } = await import("../ipc/remote-library");
    let ids = Array.isArray(args.track_ids) ? args.track_ids : [];
    if (ids.length === 0 && typeof args.query === "string" && args.query.trim()) {
      const { getLibraryDb } = await import("../ipc/common");
      const { listRemoteTracks } = await import("../remote-library/store");
      if (typeof args.library_id !== "number") return { error: "Remote library not found." };
      ids = listRemoteTracks(getLibraryDb(), args.library_id, {
        search: args.query,
        limit: 2000,
        hideLocalDuplicates: false,
      })
        .tracks.filter((t) => t.cached)
        .map((t) => t.id);
    }
    if (ids.length === 0) return { error: "Say which tracks: give track_ids or a query." };
    return evictOfflineFor(args.library_id, ids);
  },
};

const remote_library_cancel_keep: AiTool = {
  name: "remote_library_cancel_keep",
  description:
    "Stop the \"Keep offline\" download running for a remote library. Tracks already downloaded stay. remote_library_list shows whether one is running (offlineJob).",
  parameters: {
    type: "object",
    properties: { library_id: { type: "number" } },
    required: ["library_id"],
  },
  kind: "write-safe",
  summarize: (a) => `Stop keeping tracks from remote library ${a.library_id} offline`,
  async run(args) {
    const { cancelKeepOfflineFor } = await import("../ipc/remote-library");
    return cancelKeepOfflineFor(args.library_id);
  },
};

const remote_library_remove: AiTool = {
  name: "remote_library_remove",
  description:
    "Remove a remote library from this server, deleting its catalogue and every offline copy (and so those tracks from the library). Owner only.",
  parameters: {
    type: "object",
    properties: { library_id: { type: "number" } },
    required: ["library_id"],
  },
  kind: "write-destructive",
  summarize: (a) => `Remove remote library ${a.library_id} and its offline copies`,
  async run(args, ctx) {
    const { removeRemoteLibraryFor } = await import("../ipc/remote-library");
    return removeRemoteLibraryFor(ctx, args.library_id);
  },
};

export const AI_TOOLS: AiTool[] = [
  app_docs_search,
  library_search_tracks,
  library_list_albums,
  library_list_artists,
  library_list_genres,
  podcast_search,
  podcast_list_subscriptions,
  podcast_list_episodes,
  device_list,
  usb_device_list,
  playlist_create_smart,
  playlist_create_genius,
  ratings_list_conflicts,
  ratings_resolve_conflicts,
  ratings_set_tag_priority,
  library_set_scan_on_startup,
  library_set_harmonic_analysis,
  device_read_runtime_data,
  sync_status,
  playlist_create_classic,
  playlist_update_classic,
  podcast_subscribe,
  podcast_add_by_url,
  device_check,
  device_eject,
  device_remove,
  device_update_settings,
  device_set_sync_preferences,
  device_set_usb_identity,
  device_set_connections,
  device_set_orphan_policy,
  device_set_orphan_warning,
  device_sync,
  library_scan,
  shadow_list,
  shadow_rebuild,
  shadow_prune_orphans,
  shadow_delete,
  library_find_duplicates,
  podcast_download_now,
  podcast_delete_episodes,
  audiobook_search,
  audiobook_list_subscriptions,
  audiobook_subscribe,
  audiobook_refresh_cover,
  audiobook_unsubscribe,
  library_add_folder,
  library_remove_folder,
  playlist_list_broken,
  playlist_repair,
  playlist_delete,
  dev_log_read,
  web_server_status,
  web_server_configure,
  web_server_set_enabled,
  web_server_list_identities,
  web_server_list_sessions,
  web_server_allow_identity,
  web_server_revoke_identity,
  web_server_set_password,
  web_server_revoke_sessions,
  web_server_list_access_requests,
  web_server_approve_access_request,
  web_server_dismiss_access_request,
  web_server_remove_link,
  lossless_check,
  lossless_report,
  lossless_mark_ok,
  lossless_delete_flagged,
  share_list,
  share_create,
  share_revoke,
  share_delete,
  remote_library_list,
  remote_library_search,
  remote_library_add,
  remote_library_refresh,
  remote_library_keep_offline,
  remote_library_evict,
  remote_library_cancel_keep,
  remote_library_remove,
];

export function getToolByName(name: string): AiTool | undefined {
  return AI_TOOLS.find((t) => t.name === name);
}

export function buildToolDefinitions(): ToolDefinition[] {
  return AI_TOOLS.map((t) => ({
    type: "function" as const,
    function: {
      name: t.name,
      description: t.description,
      parameters: t.parameters,
    },
  }));
}
