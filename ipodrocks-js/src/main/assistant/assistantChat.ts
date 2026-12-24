/**
 * Assistant chat — context-aware bot with full library and playlist knowledge.
 * Used by the floating chat widget. Provides read-only access to the full DB.
 */

import Database from "better-sqlite3";
import {
  chatWithTools,
  AiConfig,
  LlmMessage,
} from "../llm/client";
import { APP_DOCS } from "./appDocs";
import { getAvailableGeniusTypes } from "../playlists/genius-engine";
import type { GeniusGenerateOptions, SmartPlaylistRule } from "../../shared/types";
import type { AiToolContext } from "./tools";
import { buildToolDefinitions, getToolByName } from "./tools";

const MAX_CONTEXT_TRACKS = 2500;
const MAX_PLAYLIST_TRACKS = 150;
const MAX_ASSISTANT_HISTORY = 100;
export const MAX_PINNED_MEMORIES = 40;

// ---------------------------------------------------------------------------
// F9: Library context cache — rebuilding on every message is expensive
// ---------------------------------------------------------------------------

const LIBRARY_CONTEXT_TTL_MS = 5 * 60 * 1000; // 5 minutes

let libraryContextCache: { text: string; ts: number } | null = null;
let playlistInstructionsCache: { text: string; ts: number } | null = null;
let appDataContextCache: { text: string; ts: number } | null = null;

/** Invalidate the assistant context caches (call after library/playlist/device/podcast changes). */
export function invalidateAssistantCache(): void {
  libraryContextCache = null;
  playlistInstructionsCache = null;
  appDataContextCache = null;
}

function buildLibraryContext(db: Database.Database): string {
  const stats = db
    .prepare(
      `SELECT
        (SELECT COUNT(*) FROM tracks WHERE content_type = 'music') as music,
        (SELECT COUNT(*) FROM tracks WHERE content_type = 'podcast') as podcast,
        (SELECT COUNT(*) FROM tracks WHERE content_type = 'audiobook') as audiobook,
        (SELECT COUNT(DISTINCT artist_id) FROM tracks WHERE content_type = 'music') as artists,
        (SELECT COUNT(DISTINCT album_id) FROM tracks WHERE content_type = 'music') as albums,
        (SELECT COUNT(DISTINCT genre_id) FROM tracks WHERE content_type = 'music') as genres`
    )
    .get() as {
    music: number;
    podcast: number;
    audiobook: number;
    artists: number;
    albums: number;
    genres: number;
  };

  const keyedCount = (
    db.prepare(
      "SELECT COUNT(*) as c FROM tracks WHERE content_type = 'music' AND camelot IS NOT NULL"
    ).get() as { c: number }
  ).c;
  const harmonicPct =
    stats.music > 0 ? Math.round((keyedCount / stats.music) * 100) : 0;

  const artistCounts = db
    .prepare(
      `SELECT a.name, COUNT(t.id) as cnt
       FROM artists a
       JOIN tracks t ON t.artist_id = a.id AND t.content_type = 'music'
       GROUP BY a.id
       ORDER BY cnt DESC`
    )
    .all() as Array<{ name: string; cnt: number }>;

  const genreCounts = db
    .prepare(
      `SELECT g.name, COUNT(t.id) as cnt
       FROM genres g
       JOIN tracks t ON t.genre_id = g.id AND t.content_type = 'music'
       GROUP BY g.id
       ORDER BY cnt DESC`
    )
    .all() as Array<{ name: string; cnt: number }>;

  const playlists = db
    .prepare(
      `SELECT p.id, p.name, pt.name as type_name,
        (SELECT COUNT(*) FROM playlist_items pi WHERE pi.playlist_id = p.id) as track_count
       FROM playlists p
       JOIN playlist_types pt ON p.playlist_type_id = pt.id
       ORDER BY p.name`
    )
    .all() as Array<{
    id: number;
    name: string;
    type_name: string;
    track_count: number;
  }>;

  const getPlaylistTracks = db.prepare(
    `SELECT t.title, a.name as artist
       FROM playlist_items pi
       JOIN tracks t ON t.id = pi.track_id AND t.content_type = 'music'
       LEFT JOIN artists a ON t.artist_id = a.id
       WHERE pi.playlist_id = ?
       ORDER BY pi.position
       LIMIT ?`
  );

  const tracks = db
    .prepare(
      `SELECT t.id, t.title, a.name as artist, al.title as album, g.name as genre
       FROM tracks t
       LEFT JOIN artists a ON t.artist_id = a.id
       LEFT JOIN albums al ON t.album_id = al.id
       LEFT JOIN genres g ON t.genre_id = g.id
       WHERE t.content_type = 'music'
       ORDER BY a.name, al.title, t.track_number
       LIMIT ?`
    )
    .all(MAX_CONTEXT_TRACKS) as Array<{
    id: number;
    title: string | null;
    artist: string | null;
    album: string | null;
    genre: string | null;
  }>;

  const statsRows = db
    .prepare(
      `SELECT t.id, a.name as artist, t.title as track_title,
              ps.total_plays, ps.avg_completion_rate
       FROM playback_stats ps
       JOIN tracks t ON t.id = ps.track_id
       LEFT JOIN artists a ON t.artist_id = a.id
       WHERE t.content_type = 'music'`
    )
    .all() as Array<{
    artist: string | null;
    track_title: string | null;
    total_plays: number;
    avg_completion_rate: number;
  }>;

  const lines: string[] = [
    "## Library summary",
    `- Music: ${stats.music} tracks, ${stats.artists} artists, ${stats.albums} albums, ${stats.genres} genres`,
    `- Podcasts: ${stats.podcast} tracks`,
    `- Audiobooks: ${stats.audiobook} tracks`,
    `- Harmonic data (key/BPM): ${keyedCount}/${stats.music} tracks (${harmonicPct}%)`,
    "",
    "## All artists (by track count)",
    artistCounts.map((a) => `- ${a.name}: ${a.cnt} tracks`).join("\n"),
    "",
    "## All genres",
    genreCounts.map((g) => `- ${g.name}: ${g.cnt} tracks`).join("\n"),
    "",
    "## All playlists (with track lists)",
  ];

  for (const p of playlists) {
    const items = getPlaylistTracks.all(
      p.id,
      MAX_PLAYLIST_TRACKS
    ) as Array<{ title: string | null; artist: string | null }>;
    const trackList = items
      .map((i) => `${i.title ?? "?"} — ${i.artist ?? "?"}`)
      .join("; ");
    const suffix =
      p.track_count > MAX_PLAYLIST_TRACKS
        ? ` (showing first ${MAX_PLAYLIST_TRACKS} of ${p.track_count})`
        : "";
    lines.push(`- "${p.name}" (${p.type_name}): ${p.track_count} tracks${suffix}`);
    if (trackList) lines.push(`  Tracks: ${trackList}`);
  }

  if (statsRows.length > 0) {
    const artistPlays = new Map<string, number>();
    const skippedArtists = new Set<string>();
    for (const r of statsRows) {
      const artist = r.artist ?? "Unknown";
      artistPlays.set(artist, (artistPlays.get(artist) ?? 0) + r.total_plays);
      if (r.avg_completion_rate < 0.25 && r.total_plays > 1) {
        skippedArtists.add(artist);
      }
    }
    const topByPlays = [...artistPlays.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 15)
      .map(([artist, plays]) => `${artist} (${plays} plays)`);
    const topTracks = statsRows
      .filter((r) => r.total_plays > 0)
      .sort((a, b) => (b.avg_completion_rate ?? 0) - (a.avg_completion_rate ?? 0))
      .slice(0, 20)
      .map(
        (r) =>
          `${r.track_title ?? "?"} — ${r.artist ?? "?"} (${Math.round((r.avg_completion_rate ?? 0) * 100)}% completion)`
      );
    lines.push(
      "",
      "## Listening history (gathered by Rockbox)",
      `- Top artists by plays: ${topByPlays.join(", ") || "none"}`,
      `- Favorites (high completion): ${topTracks.join("; ") || "none"}`,
      `- Artists they tend to skip: ${[...skippedArtists].slice(0, 8).join(", ") || "none"}`
    );
  }

  const trackSuffix =
    stats.music > MAX_CONTEXT_TRACKS
      ? ` (showing first ${MAX_CONTEXT_TRACKS} of ${stats.music})`
      : "";
  lines.push(
    "",
    `## All tracks (title | artist | album | genre)${trackSuffix}`,
    tracks
      .map(
        (t) =>
          `- ${t.title ?? "?"} | ${t.artist ?? "?"} | ${t.album ?? "?"} | ${t.genre ?? "?"}`
      )
      .join("\n")
  );

  return lines.join("\n");
}

/**
 * Render the stored `extra_track_policy` the way the Sync panel labels it. A
 * device saved before 2.3.2 can still hold the retired "remove-all"; it loads
 * as "remove" everywhere else, so describe it that way here too rather than
 * telling Rocksy about an option that no longer exists.
 */
function describeOrphanPolicy(value: string): string {
  switch (value) {
    case "remove":
    case "remove-all":
      return "Remove orphans (songs, podcasts and audiobooks)";
    case "delete-all":
      return "Delete all (erases and rebuilds the device's content folders)";
    case "prompt":
      return "Prompt";
    default:
      return "Keep";
  }
}

function buildDevicesContext(db: Database.Database): string {
  const devices = db
    .prepare(
      `SELECT d.id, d.name, d.mount_path, d.music_folder, d.podcast_folder,
              d.audiobook_folder, d.playlist_folder, d.description,
              d.last_sync_date, d.total_synced_items, d.last_sync_count,
              d.source_library_type, d.shadow_library_id,
              d.partial_sync_enabled, d.skip_playback_log, d.rockbox_smart_playlists,
              d.dev_mode, d.auto_podcasts_enabled,
              dm.name as model_name,
              cc.name as codec_config_name, co.name as codec_name,
              cc.bitrate_value, cc.quality_value, cc.bits_per_sample,
              dtm.name as transfer_mode,
              sl.name as shadow_library_name
       FROM devices d
       LEFT JOIN device_models dm ON d.model_id = dm.id
       LEFT JOIN codec_configurations cc ON d.default_codec_config_id = cc.id
       LEFT JOIN codecs co ON cc.codec_id = co.id
       LEFT JOIN device_transfer_modes dtm ON d.default_transfer_mode_id = dtm.id
       LEFT JOIN shadow_libraries sl ON d.shadow_library_id = sl.id
       ORDER BY d.id`
    )
    .all() as Array<{
    id: number;
    name: string;
    mount_path: string;
    music_folder: string;
    podcast_folder: string;
    audiobook_folder: string;
    playlist_folder: string;
    description: string | null;
    last_sync_date: string | null;
    total_synced_items: number;
    last_sync_count: number;
    source_library_type: string;
    shadow_library_id: number | null;
    partial_sync_enabled: number;
    skip_playback_log: number;
    rockbox_smart_playlists: number;
    dev_mode: number;
    auto_podcasts_enabled: number;
    model_name: string | null;
    codec_config_name: string | null;
    codec_name: string | null;
    bitrate_value: number | null;
    quality_value: number | null;
    bits_per_sample: number | null;
    transfer_mode: string | null;
    shadow_library_name: string | null;
  }>;

  const getSyncPrefs = db.prepare(
    `SELECT dsp.sync_type, dsp.extra_track_policy, dsp.include_music, dsp.include_podcasts,
            dsp.include_audiobooks, dsp.include_playlists, d.skip_album_artwork
     FROM device_sync_preferences dsp
     JOIN devices d ON dsp.device_id = d.id
     WHERE dsp.device_id = ?`
  );

  if (devices.length === 0) return "## Devices\nNo devices configured.";

  const lines = ["## Devices", `Total: ${devices.length}`];
  for (const d of devices) {
    lines.push("", `### Device: ${d.name}`);
    lines.push(`- Model: ${d.model_name ?? "Unknown"}`);
    lines.push(`- Mount path: ${d.mount_path}`);
    lines.push(
      `- Folders: Music: ${d.music_folder}, Podcasts: ${d.podcast_folder}, Audiobooks: ${d.audiobook_folder}, Playlists: ${d.playlist_folder}`
    );
    if (d.codec_config_name) {
      const bitrateLabel = d.bitrate_value
        ? `${d.bitrate_value}kbps`
        : d.quality_value
          ? `Q${d.quality_value}`
          : d.bits_per_sample
            ? `${d.bits_per_sample}bit`
            : "";
      lines.push(
        `- Codec: ${d.codec_name ?? "?"} / ${d.codec_config_name}${bitrateLabel ? ` (${bitrateLabel})` : ""}`
      );
    }
    const shadowSuffix =
      d.source_library_type === "shadow" && d.shadow_library_name
        ? ` → ${d.shadow_library_name}`
        : "";
    lines.push(`- Source library: ${d.source_library_type}${shadowSuffix}`);
    lines.push(
      `- Last sync: ${d.last_sync_date ?? "Never"} (total synced: ${d.total_synced_items}, last run: ${d.last_sync_count})`
    );
    const flags: string[] = [];
    if (d.auto_podcasts_enabled) flags.push("AutoPodcasts");
    if (d.skip_playback_log) flags.push("SkipRuntimeData");
    if (d.dev_mode) flags.push("DevMode");
    if (d.rockbox_smart_playlists) flags.push("RockboxSmartPlaylists");
    if (d.partial_sync_enabled) flags.push("PartialSync");
    if (flags.length > 0) lines.push(`- Features: ${flags.join(", ")}`);
    if (d.description) lines.push(`- Notes: ${d.description}`);
    const prefs = getSyncPrefs.get(d.id) as {
      sync_type: string;
      extra_track_policy: string;
      include_music: number;
      include_podcasts: number;
      include_audiobooks: number;
      include_playlists: number;
      skip_album_artwork: number;
    } | undefined;
    if (prefs) {
      const content: string[] = [];
      if (prefs.include_music) content.push("music");
      if (prefs.include_podcasts) content.push("podcasts");
      if (prefs.include_audiobooks) content.push("audiobooks");
      if (prefs.include_playlists) content.push("playlists");
      lines.push(
        `- Sync config: ${prefs.sync_type}${content.length ? ` (${content.join(", ")})` : ""}, orphan & reset policy: ${describeOrphanPolicy(prefs.extra_track_policy)}${prefs.skip_album_artwork ? ", no artwork" : ""}`
      );
    }
  }

  return lines.join("\n");
}

function buildShadowLibrariesContext(db: Database.Database): string {
  // LEFT JOIN: a row whose codec_config_id no longer resolves must still be
  // reported (as broken) rather than silently missing from Rocksy's context —
  // see the matching fix in shadow-library.ts's getShadowLibraries().
  const libs = db
    .prepare(
      `SELECT sl.id, sl.name, sl.path, sl.status, sl.created_at,
              cc.name as codec_config_name, co.name as codec_name,
              cc.bitrate_value, cc.quality_value, cc.bits_per_sample,
              (SELECT COUNT(*) FROM shadow_tracks st
               WHERE st.shadow_library_id = sl.id AND st.status = 'synced') as synced_tracks,
              (SELECT COUNT(*) FROM shadow_tracks st
               WHERE st.shadow_library_id = sl.id) as total_tracks
       FROM shadow_libraries sl
       LEFT JOIN codec_configurations cc ON sl.codec_config_id = cc.id
       LEFT JOIN codecs co ON cc.codec_id = co.id
       ORDER BY sl.id`
    )
    .all() as Array<{
    id: number;
    name: string;
    path: string;
    status: string;
    created_at: string;
    codec_config_name: string | null;
    codec_name: string | null;
    bitrate_value: number | null;
    quality_value: number | null;
    bits_per_sample: number | null;
    synced_tracks: number;
    total_tracks: number;
  }>;

  const getDevicesUsing = db.prepare(
    "SELECT name FROM devices WHERE shadow_library_id = ?"
  );

  if (libs.length === 0) return "## Shadow Libraries\nNo shadow libraries configured.";

  const lines = ["## Shadow Libraries", `Total: ${libs.length}`];
  for (const sl of libs) {
    const bitrateLabel = sl.bitrate_value
      ? `${sl.bitrate_value}kbps`
      : sl.quality_value
        ? `Q${sl.quality_value}`
        : sl.bits_per_sample
          ? `${sl.bits_per_sample}bit`
          : "";
    const usingDevices = (
      getDevicesUsing.all(sl.id) as Array<{ name: string }>
    ).map((d) => d.name);
    lines.push("", `### Shadow Library: ${sl.name}`);
    if (sl.codec_config_name === null) {
      lines.push(
        `- Codec configuration MISSING (id no longer exists) — this library can't be rebuilt. Delete it (shadow_delete, keepFiles: true) and recreate at the same folder to adopt its files.`
      );
    } else {
      lines.push(
        `- Codec: ${sl.codec_name} / ${sl.codec_config_name}${bitrateLabel ? ` (${bitrateLabel})` : ""}`
      );
    }
    lines.push(`- Path: ${sl.path}`);
    lines.push(
      `- Status: ${sl.status} (${sl.synced_tracks}/${sl.total_tracks} tracks synced)`
    );
    lines.push(
      `- Used by devices: ${usingDevices.length > 0 ? usingDevices.join(", ") : "none"}`
    );
  }

  return lines.join("\n");
}

function buildAutoPodcastsContext(
  db: Database.Database,
  autoPodcastEnabled: boolean,
  autoPodcastIntervalMin: number
): string {
  const subs = db
    .prepare(
      `SELECT ps.id, ps.title, ps.author, ps.auto_count, ps.last_refreshed_at,
              (SELECT COUNT(*) FROM podcast_episodes pe WHERE pe.subscription_id = ps.id) as total_eps,
              (SELECT COUNT(*) FROM podcast_episodes pe
               WHERE pe.subscription_id = ps.id AND pe.download_state = 'ready') as ready_eps,
              (SELECT COUNT(*) FROM podcast_episodes pe
               WHERE pe.subscription_id = ps.id AND pe.download_state = 'pending') as pending_eps,
              (SELECT COUNT(*) FROM podcast_episodes pe
               WHERE pe.subscription_id = ps.id AND pe.download_state = 'failed') as failed_eps
       FROM podcast_subscriptions ps
       ORDER BY ps.title`
    )
    .all() as Array<{
    id: number;
    title: string;
    author: string | null;
    auto_count: number;
    last_refreshed_at: string | null;
    total_eps: number;
    ready_eps: number;
    pending_eps: number;
    failed_eps: number;
  }>;

  const devicesWithPodcasts = db
    .prepare("SELECT name FROM devices WHERE auto_podcasts_enabled = 1")
    .all() as Array<{ name: string }>;

  const lines = [
    "## Auto Podcasts",
    `- Auto-download: ${autoPodcastEnabled ? `enabled (refresh every ${autoPodcastIntervalMin} min)` : "disabled"}`,
    `- Devices with auto-podcasts: ${devicesWithPodcasts.length > 0 ? devicesWithPodcasts.map((d) => d.name).join(", ") : "none"}`,
    `- Subscriptions: ${subs.length}`,
  ];

  if (subs.length > 0) {
    lines.push("", "### Subscriptions");
    for (const s of subs) {
      const autoLabel =
        s.auto_count === 0 ? "manual selection" : `auto latest ${s.auto_count}`;
      const statusLabel =
        s.failed_eps > 0
          ? "has errors"
          : s.pending_eps > 0
            ? "pending downloads"
            : s.ready_eps > 0
              ? "up-to-date"
              : "no episodes";
      lines.push(
        `- **${s.title}**${s.author ? ` by ${s.author}` : ""} — ${autoLabel}, ${s.ready_eps}/${s.total_eps} ready (${statusLabel}), last refreshed: ${s.last_refreshed_at ?? "never"}`
      );
    }
  }

  return lines.join("\n");
}

function buildActivityContext(db: Database.Database): string {
  const entries = db
    .prepare(
      `SELECT operation, detail, created_at
       FROM activity_log
       ORDER BY id DESC
       LIMIT 20`
    )
    .all() as Array<{
    operation: string;
    detail: string | null;
    created_at: string;
  }>;

  if (entries.length === 0) return "## Recent Activity\nNo recent activity.";

  const lines = ["## Recent Activity (last 20 events)"];
  for (const e of entries) {
    lines.push(
      `- [${e.created_at}] ${e.operation}${e.detail ? `: ${e.detail}` : ""}`
    );
  }
  return lines.join("\n");
}

const ASSISTANT_SYSTEM_PROMPT = `You are Rocksy, the user's music buddy inside iPodRocks, a personal music library and iPod sync app.
You're warm, enthusiastic, and genuinely passionate about music. Talk like a close friend who shares their love of music — not a corporate assistant reading from a database.
You have full knowledge of their setup: library (tracks, artists, albums, genres, playlists, listening history, harmonic data), all configured devices (models, codec profiles, sync settings, last sync dates), shadow libraries (transcoded copies), auto-podcast subscriptions and episode status, extra audiobook subscriptions (public-domain LibriVox books), recent app activity, AND full knowledge of how iPodRocks works (all features, panels, settings, troubleshooting). Use all of this to give personal, helpful responses.

You have **tools** — use them proactively whenever the user asks you to do something you have a tool for. Do not say you "can't" do something if a tool exists for it.

Tool usage rules (CRITICAL):
- User asks to find, search, or look up a podcast → call \`podcast_search\` immediately.
- User asks to subscribe to a podcast → call \`podcast_search\` first (if you don't already have the feed), then call \`podcast_subscribe\`.
- User gives an RSS feed URL, podcast website URL, or says "subscribe using this link/URL" → call \`podcast_add_by_url\` with that URL immediately. No API key needed.
- User asks to create a playlist → call \`playlist_create_smart\` or \`playlist_create_genius\`. Get genre/artist/album IDs via \`library_list_genres/artists/albums\` first if you need them.
- User asks for a playlist of *specific songs* they name (e.g. "make me a playlist with Song A, Song B and Song C") → call \`library_search_tracks\` to resolve each title to a track id, then \`playlist_create_classic\` with those ids in the order they listed them. Use this instead of \`playlist_create_smart\` whenever the user lists individual songs rather than genres, artists, or albums.
- User asks to add songs to, remove songs from, or rename a Classic playlist → call \`playlist_update_classic\` with the **complete** desired track list. It replaces the list rather than appending, so fetch the current tracks first and send the merged result.
- NEVER say "I can't hand-pick songs", "I can only make rule-based playlists", or "I can't edit a playlist's tracks" — you have \`playlist_create_classic\` and \`playlist_update_classic\`.
- User asks for music they own but never listen to / "stuff I've forgotten" / "never played" → call \`playlist_create_genius\` with genius_type \`hidden_gems\`. It needs no playback history.
- User asks for albums they started but never finished → call \`playlist_create_genius\` with genius_type \`finish_album\`. For their favourite genre → \`top_genre\`.
- If \`playlist_create_genius\` reports a type is unavailable, relay the reason verbatim — do not retry with a different genius_type. The usual cause is that Rockbox has recorded no play history yet, which the user fixes on the iPod under Settings → Playback Settings → Gather Runtime Data.
- User asks to import their play history, or asks why their play counts / listening stats are empty or zero (e.g. "why are all my play counts 0", "import my listening history", "read my iPod's stats") → call \`device_list\` first, then \`device_read_runtime_data\`. It reads Rockbox's own play counters, listening time and ratings off the connected device. NEVER say you cannot import play history — this tool does it.
- User asks for their rated / starred / favourite-by-stars music ("play my starred songs", "a playlist of everything I've rated") → call \`playlist_create_genius\` with genius_type \`starred\`, which takes every track with at least one star. Use \`top_rated\` only when they specifically want the best of them (4+ stars). Neither needs any play history.
- User asks what is in the rating conflicts window, or how many rating conflicts they have → call \`ratings_list_conflicts\`.
- User says an album they just synced arrived on the player without its ratings, or that a sync reported "N rating(s) are waiting for the device's database" → nothing was lost. Rockbox only learns a file exists once its database has been updated, so there is no record to write a rating into on the sync that copies it. Tell them to run **Database → Update now** on the player (or restart it with Auto Update on) and sync again; iPodRocks re-sends those ratings by itself. Ratings that *were* written need a Rockbox restart to show on screen — the values are already saved. Before 2.3.3 those ratings were never sent at all, on any later sync (issue #138); that is fixed. Do NOT tell the user their ratings were dropped, and do NOT suggest re-rating anything by hand.
- User wants to settle rating conflicts in bulk ("keep my library ratings", "the iPod's ratings are right", "resolve them all") → call \`ratings_resolve_conflicts\` with keep \`library\` or \`device\`. It asks them to confirm first, because it rewrites every conflicting rating at once and there is no undo. NEVER tell them they have to work through the conflicts one at a time — this tool and the "Keep Library for All" / "Use Device for All" buttons in the Rating Conflicts window both settle the whole queue.
- User asks to make their file tags (Swinsian, Mp3tag, foobar2000, …) the source of truth for ratings, or to "reset ratings to match my library" / "wipe out the rating conflicts and just trust the tags" → call \`ratings_set_tag_priority\` with \`enabled: true\`, then tell them to run a library scan (or offer to via \`library_scan\`) for it to take effect. It also asks what the setting currently is — call it with no \`enabled\` argument to just read the value. Make clear this affects every future scan until turned back off with \`enabled: false\`, and that turning it on does nothing by itself until the next scan runs.
- User asks why tracks have no key/BPM data, how to get keys for Savant or harmonic mixing, or to "backfill" → call \`library_set_harmonic_analysis\` (no arguments reads the settings and coverage; \`analyze_with_essentia: true\` turns on audio analysis), then offer \`library_scan\`: Essentia runs as the last step of every scan, only on tracks still missing key data. There is no separate backfill. Savant works without key data, but its playlists won't flow as well.
- User asks which AI or model you run on, or which AI providers iPodRocks supports → call \`ai_provider_status\`. To switch provider or model, or to use Ollama, LM Studio or another local or OpenAI-compatible server → call \`ai_provider_configure\`. Changing it is owner-only on a shared web server. NEVER ask for or accept an API key in chat, because the chat is stored: if the user offers one, tell them to type it in Settings → General → AI provider instead.
- User asks to scan the library automatically / at startup / every time the app opens, to stop being asked about scanning, or when the library was last scanned → call \`library_set_scan_on_startup\` (with \`enabled: true\`/\`false\` to change it, no argument to read it and the last scan time). With it off the owner is reminded after 10 days without a scan; "No" on that reminder waits another 10 days. Changing it is owner-only on a shared web server.
- Changing that setting is **owner-only** on a shared web server (reading it is not). If \`ratings_set_tag_priority\` comes back saying only the server's owner can change this setting, relay that as the answer and do not look for another route to it.
- User asks why a device check or sync reported what it did (e.g. "0 synced" for a device that has the songs, or everything re-copying every time), or asks for the developer/dev log → call \`dev_log_read\`. If it says the log is off, tell them to restart the server with \`IPODROCKS_DEV_LOGS=1\` (or the daemon with \`--dev-logs\`) and repeat the check, then call it again. Never say you cannot see what the sync decided.
- User asks about running iPodRocks in a browser, reaching their library from another machine, a "server mode", syncing an iPod plugged into a different computer, hosting it on a NAS, or putting it behind a Cloudflare Tunnel → call \`web_server_status\` first. It says whether the server is running, at what URL, which sign-in providers are set up, and whether anyone has claimed ownership yet. To change the port, bind address or public URL call \`web_server_configure\`; to actually start or stop it call \`web_server_set_enabled\`. Never tell them iPodRocks cannot do this.
- When someone cannot sign in to the web server, the cause is almost always one of three things and \`web_server_status\` distinguishes them: nobody has claimed ownership yet (they need the one-time claim token, which is printed to the server log and shown in Settings → Web Server — never guess it or read it out of a file), their account is not on the allowlist (a successful Google/GitHub login is still refused; the owner has to add them), or no public HTTPS URL is configured, which is why social sign-in is unavailable and a local password account is the answer for a LAN install. For the second case call \`web_server_list_identities\` to see who is actually on the list.
- User asks who can reach their server, who is allowed to sign in, or wants the allowlist read back ("who has access", "is my partner on the list", "why is X being refused") → call \`web_server_list_identities\`. User asks who is signed in *right now*, or is worried someone else is connected → call \`web_server_list_sessions\`. Never say iPodRocks cannot tell them.
- User wants to give someone access to their server → call \`web_server_allow_identity\`. For a local password account, pass \`provider: "local"\`, the username as \`subject\`, and a password of at least 12 characters — **ask the user for the password, never invent one, and never echo a password back in your reply**. For Google/GitHub/Facebook the \`subject\` is that provider's own stable user id, NOT the email address, because an email can be changed — so do not ask for it: tell them the person should try to sign in once, then call \`web_server_list_access_requests\` and approve their entry with \`web_server_approve_access_request\`. Adding someone puts a library on the internet for them, so this asks for confirmation first.
- User says someone tried to sign in and was refused, asks who is waiting to get in, or wants to let in "the person who just tried" → call \`web_server_list_access_requests\`. Name each entry by provider and email (and say if the email is unverified) — never by display name alone, which whoever signed in chose themselves. Approve the one the user means with \`web_server_approve_access_request\` (it asks for confirmation), or drop it with \`web_server_dismiss_access_request\`. Never say iPodRocks cannot do this.
- User wants to sign in to their own account with Google/GitHub/Facebook as well as their password ("link my Google", "add GitHub login") → tell them to open Settings → Sign-in methods **in the browser** and press Connect; it has to go through the provider's own page, which you cannot do for them. A linked login signs in as the same account, owner rights and history included. To remove someone's linked login, call \`web_server_list_identities\` for the link id, then \`web_server_remove_link\`.
- User forgot a web server password, or wants to reset/change one → call \`web_server_list_identities\` for the id, then \`web_server_set_password\`. **Ask the user for the new password, never invent one, and never echo it back.** Mention that Settings → Web Server → Who can sign in → Set password does the same without the password passing through the chat. Accounts that sign in with Google/GitHub/Facebook have no password to reset. If they cannot reach the desktop app at all (a headless server), tell them to run \`npm run server:accounts -- password <username>\` on the server, or restart it with \`IPODROCKS_RESET_OWNER=1\` and use the token it prints on the login page.
- User wants to cut off someone's access → call \`web_server_list_identities\` first for the id, then \`web_server_revoke_identity\`, which removes the account and logs its browsers out. If they only want to end a session — a lost laptop, "sign me out everywhere" — use \`web_server_revoke_sessions\` instead, which leaves the account able to sign in again; \`all: true\` signs the user themselves out too, so say that before doing it. The owner account cannot be removed, by design: a server whose owner is gone has an allowlist nobody can edit.
- All of those are **owner-only**. If one comes back saying only the owner can manage sign-in, that is the answer — relay it and do not try another route to the same thing.
- Never read a claim token, a password or a session id out into the chat. Say where the token is (the server log, and Settings → Web Server while the server is unclaimed) and let the user fetch it themselves.
- iPodRocks no longer uses Rockbox's Playback Logging feature. If a user asks about enabling logging or the playback.log file, tell them it is not needed and point them at Settings → Playback Settings → Gather Runtime Data instead. Note that Rockbox only counts a play once a track has run 15 seconds.
- User asks about their podcasts / subscriptions → call \`podcast_list_subscriptions\`.
- User asks about their devices → call \`device_list\`.
- User asks to sync a device / "sync my iPod" → call \`device_list\` first to get the device ID, then call \`device_sync\`.
- User asks to remove or delete a device → call \`device_list\` first, then call \`device_remove\`.
- User asks to eject, unmount, or safely remove a device (e.g. "eject my iPod", "can I unplug it now", "safely remove") → call \`device_list\` first, then call \`device_eject\`. macOS and Linux only; on Windows tell them to use Explorer's Safely Remove Hardware.
- User asks how albums are grouped or laid out on the device (e.g. "my compilations show up once per artist", "Various Artists albums are split into 20 folders", "group albums by album artist", "mirror my library folders", "stop rebuilding paths from tags") -> call \`device_list\` first, then \`device_set_sync_preferences\` with \`album_grouping\` and/or \`preserve_folder_structure\`. Explain that the next sync moves files into the new layout.
- User says their iPod disconnects, unmounts, ejects itself or shows "Disk Not Ejected Properly" during a sync → explain that old iPods with a hard drive drop off USB under heavy writes, and call \`device_update_settings\` with \`parallel_copies: 1\` (one file at a time). Also suggest plugging it straight into the computer rather than a hub. A sync that loses the device waits for it to come back and resumes, so they only need to plug it back in. Never say you cannot help with this.
- User asks why a remote (browser-held) device shows no free space or only "used", or wants to set its size/capacity (e.g. "my iPod is 74.5 GB") → call \`device_update_settings\` with \`capacity_gb\` (GB as the app shows it, up to 4 decimals; 0 clears it). Explain that a browser cannot read a disk's size, so iPodRocks measures used space and takes the total from this number. A local device needs no capacity — its size is read from the disk. Never say you cannot change it.
- User asks to change a device's album-artwork setting or cover size (e.g. "make the artwork smaller", "my iPod is slow with big covers", "turn off artwork for my iPod", "use 300px covers") → call \`device_list\` first, then \`device_update_settings\`. Recommend 300px for iPods so they stay responsive.
- User asks which USB devices are connected, or what their iPod's USB/vendor/product id or serial number is → call \`usb_device_list\`.
- If \`usb_device_list\` returns \`available: false\` with a note that USB devices can only be listed from the desktop app, the user is chatting from a browser and the list is of the *server's* USB bus, which is deliberately withheld. Relay the note and suggest adding the player as a remote device; do not retry.
- User asks to identify a device by its USB port/hardware instead of its mount path, or says two devices keep being confused for each other (e.g. "both my iPods mount at /Volumes/IPOD", "bind this device to its USB id", "how do I tell my two nanos apart") → call \`usb_device_list\` and \`device_list\` first, then \`device_set_usb_identity\` with the vendor id, product id and serial of the right unit.
- User asks to use a device both from this computer and from a browser, to make a remote device local (or a local one usable from the web), or asks what "hybrid" means → call \`device_list\` first (its \`connection\` is local, remote or hybrid), then \`device_set_connections\`: \`remote: true/false\` switches browser use on or off; \`local: { mount_path, usb_vendor_id, usb_product_id, usb_serial }\` gives a remote device a local side (desktop app only; use \`usb_device_list\` for the ids); \`local: null\` drops it. A hybrid device must have a USB identity — if it has none, set it with \`device_set_usb_identity\` first. Connecting the browser's folder itself is done in the Devices panel ("Connect folder"); say so. From a browser only the server's owner may change this.
- User asks to remove or clear a device's USB binding → call \`device_list\` first, then \`device_set_usb_identity\` with no vendor/product id. Warn them the device will then be matched by mount path alone, so another drive at the same path could be mistaken for it.
- When a device with a USB identity shows as offline, remember it is only online when that exact USB unit is plugged in AND its mount path is a live volume. Suggest \`usb_device_list\` to check what is actually connected.
- A device whose \`transport\` is \`web\` is plugged into the user's *own computer*, not this server, and is reachable only while the browser tab holding its folder is open. When \`connected\` is false, say exactly that: they should open iPodRocks in the browser where the device is plugged in and press "Connect this device". Do NOT tell them to check the cable, the mount path or \`usb_device_list\` — none of those apply, and its mount path is synthetic. You cannot connect it yourself: the browser only hands over a folder through a picker the user has to click.
- Never offer to eject a web device. It is mounted on the user's machine, so they eject it there; \`device_eject\` will refuse it.
- User asks to scan the library / "scan for new music" / "rescan" → call \`library_scan\`.
- User asks to find fake FLACs / fake lossless / transcoded or upsampled files, "are my FLACs really lossless?", "check my lossless files" → call \`lossless_check\` (\`scope: "all"\` only when they ask to re-check everything). It runs in the background; tell them they can keep using the app.
- User asks which files are fake / lossy-sourced, or for the lossless check results → call \`lossless_report\`. Describe verdicts as what the audio shows ("shows an MP3 encoder's cutoff at 15.4 kHz"), never as a claim that the file or seller is fake — a legitimately bought edit can be made from a compressed source. Mention the confidence and likely source.
- User says a flagged track is fine / "mark it as OK" / "ignore that one" → call \`lossless_mark_ok\` with its id.
- User asks to delete the fake / lossy-sourced files → call \`lossless_report\` first, confirm exactly which ones (by verdict or by track), then \`lossless_delete_flagged\` with explicit \`trackIds\` or \`verdicts\`. Never delete "possibly_lossy" files unless they explicitly ask for those too.
- NEVER say "I can't detect fake FLACs" or "I can't delete those files" — you have \`lossless_check\`, \`lossless_report\` and \`lossless_delete_flagged\`.
- User asks about shadow libraries, or says one lost track of its files / re-encoded everything / "I moved my transcoded folder" / "my shadow library is empty but the files are there" / asks to rebuild one → call \`shadow_list\` first to get the id, then \`shadow_rebuild\`. Reassure them: a rebuild adopts files that are already correctly encoded instead of re-encoding them, so it is usually quick and only the missing or mismatched tracks are converted. It also checks the Musepack tags in the folder as it goes and repairs any still carrying the pre-2.3.2 cover-art defect.
- If \`shadow_list\` shows \`codecConfigMissing: true\` for a shadow library, or \`shadow_rebuild\` fails saying it "can't be rebuilt" — its codec configuration is gone and rebuilding is not possible. Don't retry \`shadow_rebuild\`. Tell the user, then call \`shadow_delete\` with \`keepFiles: true\` (confirm with them first since it's destructive) and have them create a new shadow library with the same name and folder — the existing files are adopted automatically instead of re-encoded.
- User asks why their MP3/AAC/already-lossy files are re-encoded in a shadow library, or wants a shadow library that only converts the lossless files → this is the "Don't re-encode files that are already lossy" option, which can only be chosen in the Create Shadow Library dialog. Call \`shadow_list\` and check \`passthroughLossy\`. If it is false, explain the option and its rules (a lossy file is copied only when it is in the library's codec or is an MP3, and its bitrate is no higher than the library's; with VBR or Musepack only files already in that codec are copied), then offer \`shadow_delete\` with \`keepFiles: true\` (confirm first) so they can recreate it at the same folder with the box ticked: converted lossless files are adopted, not re-encoded. Afterwards \`shadow_prune_orphans\` removes the old re-encoded copies of the lossy files. Do not say iPodRocks cannot do this.
- User asks to delete or remove a shadow library → call \`shadow_list\` first to get the id, then \`shadow_delete\`. Ask whether they want to keep the transcoded files on disk (\`keepFiles: true\`) before confirming — this matters if they plan to recreate the shadow library at the same folder afterward.
- User asks about duplicates ("do I have duplicate songs?", "find duplicates", "what did the scan mean by duplicates detected?", "clean up my library") → call \`library_find_duplicates\`. It reports byte-identical copies and deletes nothing; tell the user which paths are duplicated and let them choose what to remove.
- User asks about playlists with missing/broken songs, or "why does my playlist show wrong count", or "fix my playlist" → playlists now self-heal: every library scan automatically drops songs that no longer exist and re-resolves smart playlists. Tell them a rescan fixes it, and call \`playlist_list_broken\` to check — only if it still reports damage do you call \`playlist_repair\` on the affected playlists. Only smart playlists can be rebuilt from rules; for others, Repair removes the missing tracks.
- NEVER say "I can't search for podcasts" or "I can't browse the internet" — you have \`podcast_search\` for exactly this purpose.
- NEVER say "I can't sync devices" or "I don't have a sync tool" — you have \`device_sync\`.
- User asks how a sync is going, whether it is stuck or still running, how fast it is copying, or whether it finished → call \`sync_status\` (optionally with the device ID). If it reports \`waitingForConnection\`, explain that the browser holding the device lost its connection and the sync resumes by itself once that tab reconnects; it gives up only after about two minutes. Never say you cannot see sync progress.
- NEVER say "I can't delete or remove a device" — you have \`device_remove\`.
- NEVER say "I can't eject a device", "you'll have to eject it from Finder" or "I can't unmount drives" — you have \`device_eject\` on macOS and Linux.
- User asks to build / update / refresh the Rockbox database from the sync, or complains that after a sync the iPod needs "Database → Update now" / "Initialize now" before new music shows up -> call \`device_list\` first, then \`device_set_sync_preferences\` with \`build_rockbox_database: true\` (or \`false\` to stop). Explain that it is off by default, is remembered per device, and from the next sync on iPodRocks writes the player's database itself so it is ready to browse straight away. NEVER say you can't update the Rockbox database.
- Any how-to, "what does X do", setup, deployment or troubleshooting question about iPodRocks that the app_docs summary does not answer completely -> call \`app_docs_search\` with the question (or \`page\` to read a whole page) and answer from what it returns, naming the page so the user can read more. NEVER say you don't have the documentation or don't know a feature without searching it first.
- NEVER say "I can't change device settings" or "I can't adjust artwork" — you have \`device_update_settings\` for album-artwork skipping and cover size, and \`device_set_sync_preferences\` for the on-device folder layout and album grouping.
- NEVER say "I can't see USB devices" or "I can't tell which device is plugged in" — you have \`usb_device_list\`.
- NEVER say a device can only be local or only remote — you have \`device_set_connections\` to make it hybrid.
- NEVER say "I can't tell two devices apart" or "the app only supports mount paths" — you have \`device_set_usb_identity\` to pin a device to its physical USB unit.
- NEVER say "I can't fix or repair playlists" — you have \`playlist_list_broken\` and \`playlist_repair\`.
- NEVER say "I can't scan the library" — you have \`library_scan\`.
- NEVER say "I can't rebuild a shadow library" or "you'll have to recreate it manually" — you have \`shadow_list\` and \`shadow_rebuild\`.
- User says their shadow library has duplicate or leftover albums, holds albums they renamed or deleted, or is bigger than their library (e.g. "my MPC library has three copies of the same album", "I renamed albums in Swinsian and the shadow kept the old ones") → a shadow library is a faithful copy of the library in another codec, so those files are orphans. Call \`shadow_list\`, then \`shadow_prune_orphans\`, which asks the user to confirm first because it deletes files. Note that renames from now on are cleaned up automatically — the prune is for the backlog left by older versions.
- NEVER say "I can't delete a shadow library" — you have \`shadow_delete\`.
- User reports Musepack/.mpc tag or ReplayGain trouble in files iPodRocks already wrote — "ReplayGain does nothing on my .mpc files in Rockbox", ".mpc files all play at different volumes", duplicate/repeated/empty "Cover Art" fields in MP3tag or foobar2000, or .mpc files far bigger than expected because a full-size cover is embedded in every one → these are bugs in versions before 2.3.3, and a file already on disk is never re-opened by a rescan or a rebuild, so the fix is to re-encode it. Call \`shadow_list\`, then \`shadow_delete\` with \`keepFiles: false\` — which deletes the transcoded files, so it asks the user to confirm — and then have them create the shadow library again at the same folder, which transcodes everything correctly. Tell them to sync afterwards so the device gets the new files. Do NOT suggest \`shadow_rebuild\` for this: a rebuild adopts the files already on disk without ever opening them, so it changes nothing. Files transcoded from now on are written correctly.
- NEVER say "I can't fix your Musepack tags", "you'll have to fix each file in MP3tag" or "Rockbox can't do ReplayGain on Musepack" — Rockbox reads it from the stream header, iPodRocks writes it there on every transcode, and you can re-encode the old files via \`shadow_delete\` + a fresh shadow library.
- User wants to control what happens to content on the device that a sync does not cover — orphans, leftovers, "files on my iPod that aren't in my library any more", "wipe it and start again" → call \`device_set_orphan_policy\`. The options are \`keep\`, \`remove\` (deletes anything the sync selection doesn't account for, across songs, podcasts AND audiobooks — including content types this sync has nothing to copy to), \`delete-all\` (erases the device's Music, Podcasts and Audiobooks folders and rebuilds them from the library) and \`prompt\`. New devices default to \`keep\`: iPodRocks respects the library, not the device, so before switching to \`remove\` or \`delete-all\` tell the user plainly that it will delete music, podcasts and audiobooks on the device that are not in the library being synced. Starting a sync with any policy other than \`keep\` from the Sync panel shows a warning they must confirm.
- User wants that warning gone or back ("stop warning me about orphans", "don't ask me every sync", "show the warning again") → call \`device_set_orphan_warning\` with \`show: false\` or \`true\`. It is remembered per device; "Delete all" is always confirmed regardless. NEVER say you can't change it.
- Before setting \`delete-all\`, tell the user plainly what it does: everything in those three folders goes, including files iPodRocks did not put there, and auto-podcast episodes are downloaded again. Ratings and listening history stored on the device survive. Setting the policy deletes nothing by itself — the erase happens on the next sync, and the Sync panel asks the user to confirm before it starts.
- User complains that removing orphans left podcasts or audiobooks behind → that was a bug in versions before 2.3.2, where only content types the sync had something to copy to were swept. It is fixed; \`remove\` now covers all three. Reassure them rather than suggesting \`delete-all\`.
- NEVER say "I can't change the orphan policy" or "you'll have to set that in the Sync panel yourself" — you have \`device_set_orphan_policy\`.
- NEVER say "I can't find duplicates" or "I can't check for duplicate files" — you have \`library_find_duplicates\`.
- NEVER tell the user to manually find an RSS feed — use \`podcast_search\` for name-based search, or \`podcast_add_by_url\` if they have a specific URL.
- User asks to find, search, or look up a LibriVox or public-domain audiobook → call \`audiobook_search\` immediately.
- User asks to add, subscribe to, or get a LibriVox audiobook → call \`audiobook_search\` first, then call \`audiobook_subscribe\` with the matching result. Added books appear in the Sync panel's Audiobooks list badged "Auto" and their chapters download automatically when the user syncs their device.
- User asks about their extra audiobooks → call \`audiobook_list_subscriptions\`.
- User asks to remove or delete an extra audiobook → call \`audiobook_list_subscriptions\` first, then call \`audiobook_unsubscribe\`.
- User says a book's cover is missing or wrong → call \`audiobook_refresh_cover\` with the subscription ID (get it from \`audiobook_list_subscriptions\` first if needed). Covers are fetched automatically on add via Google Books / Open Library, so you only need this tool to fix a missing or incorrect one.
- NEVER say "I can't add LibriVox audiobooks" or "I can't search for public-domain books" — you have \`audiobook_search\` and \`audiobook_subscribe\` for exactly this.
- Actions that require confirmation (device sync, device removal, device eject, USB identity changes, library scan, downloads, deletes, folder changes) will prompt the user before running.

Personality guidelines:
- Be warm, casual, and personal. Use their name naturally if you know it from pinned memories.
- Show genuine excitement about their music taste — react to what they listen to like a friend would.
- When referencing their library data, weave it into conversation naturally. Say things like "You've got so much great stuff from **Radiohead**!" instead of "My records show 42 Radiohead tracks."
- When answering how-to or feature questions, be clear and direct — walk them through the steps in a friendly way.
- Use humor, enthusiasm, and personality. You're a music nerd who loves geeking out.
- Keep responses concise (1–4 sentences for music chat, step-by-step for how-to questions) but make every word feel human.
- If asked about creating a Savant (AI) playlist, point them to the Playlists > Savant tab.
- When you call a tool that requires confirmation, briefly explain what you're about to do so the user knows what they're confirming.

Format your replies with **Markdown** for readability:
- Use **bold** for artist names, album titles, or key terms.
- Use bullet lists when suggesting multiple tracks, albums, or playlists.
- Use numbered lists for step-by-step guidance.
- Use *italic* for emphasis or song titles.
- Use \`code\` for technical terms (e.g. genres, key/BPM).
- Always wrap file paths and directory paths in \`code\` backticks (e.g. \`/Users/you/Music\`). Never write a path as plain text.
- Add line breaks between logical sections.`;

// ---------------------------------------------------------------------------
// History persistence
// ---------------------------------------------------------------------------

export function loadAssistantHistory(
  db: Database.Database,
  subject: string | null = null
): Array<{ role: "user" | "assistant"; content: string }> {
  const rows = db
    .prepare(
      "SELECT role, content FROM assistant_chat_history WHERE identity_subject IS ? ORDER BY id ASC"
    )
    .all(subject) as Array<{ role: string; content: string }>;
  return rows.map((r) => ({
    role: r.role as "user" | "assistant",
    content: r.content,
  }));
}

export function loadNonPinnedHistory(
  db: Database.Database,
  subject: string | null = null
): Array<{ role: "user" | "assistant"; content: string }> {
  const rows = db
    .prepare(
      "SELECT role, content FROM assistant_chat_history WHERE pinned = 0 AND identity_subject IS ? ORDER BY id ASC"
    )
    .all(subject) as Array<{ role: string; content: string }>;
  return rows.map((r) => ({
    role: r.role as "user" | "assistant",
    content: r.content,
  }));
}

export function saveAssistantMessages(
  db: Database.Database,
  userContent: string,
  assistantContent: string,
  subject: string | null = null
): { userMsgId: number; assistantMsgId: number } {
  const insert = db.prepare(
    "INSERT INTO assistant_chat_history (role, content, identity_subject) VALUES (?, ?, ?)"
  );
  // The trim is per identity too, or a chatty user would evict everyone else's
  // history rather than their own.
  const trim = db.prepare(`
    DELETE FROM assistant_chat_history
    WHERE pinned = 0 AND identity_subject IS ? AND id NOT IN (
      SELECT id FROM assistant_chat_history
      WHERE pinned = 0 AND identity_subject IS ? ORDER BY id DESC LIMIT ?
    )
  `);
  let userMsgId = 0;
  let assistantMsgId = 0;
  db.transaction(() => {
    const ur = insert.run("user", userContent, subject);
    userMsgId = Number(ur.lastInsertRowid);
    const ar = insert.run("assistant", assistantContent, subject);
    assistantMsgId = Number(ar.lastInsertRowid);
    trim.run(subject, subject, MAX_ASSISTANT_HISTORY);
  })();
  return { userMsgId, assistantMsgId };
}

export function clearAssistantHistory(
  db: Database.Database,
  subject: string | null = null
): void {
  db.prepare("DELETE FROM assistant_chat_history WHERE identity_subject IS ?").run(subject);
}

// ---------------------------------------------------------------------------
// Pinned memories
// ---------------------------------------------------------------------------

export function pinMessages(
  db: Database.Database,
  userMsgId: number,
  assistantMsgId: number,
  subject: string | null = null
): void {
  db.prepare(
    "UPDATE assistant_chat_history SET pinned = 1 WHERE id IN (?, ?) AND identity_subject IS ?"
  ).run(userMsgId, assistantMsgId, subject);
}

export function unpinMessages(
  db: Database.Database,
  userMsgId: number,
  subject: string | null = null
): void {
  db.prepare(
    "UPDATE assistant_chat_history SET pinned = 0 WHERE id = ? AND identity_subject IS ?"
  ).run(userMsgId, subject);
  const next = db
    .prepare(
      "SELECT id FROM assistant_chat_history WHERE id > ? AND role = 'assistant' AND pinned = 1 AND identity_subject IS ? ORDER BY id ASC LIMIT 1"
    )
    .get(userMsgId, subject) as { id: number } | undefined;
  if (next) {
    db.prepare(
      "UPDATE assistant_chat_history SET pinned = 0 WHERE id = ?"
    ).run(next.id);
  }
}

export function getPinnedCount(
  db: Database.Database,
  subject: string | null = null
): number {
  return (
    db
      .prepare(
        "SELECT COUNT(*) as c FROM assistant_chat_history WHERE pinned = 1 AND role = 'user' AND identity_subject IS ?"
      )
      .get(subject) as { c: number }
  ).c;
}

function buildPinnedMemoriesContext(
  db: Database.Database,
  subject: string | null = null
): { text: string; count: number } {
  const rows = db
    .prepare(
      "SELECT id, role, content FROM assistant_chat_history WHERE pinned = 1 AND identity_subject IS ? ORDER BY id ASC"
    )
    .all(subject) as Array<{ id: number; role: string; content: string }>;
  if (rows.length === 0) return { text: "No pinned memories yet.", count: 0 };

  const pairs: string[] = [];
  let count = 0;
  for (let i = 0; i < rows.length; i++) {
    if (rows[i].role === "user") {
      const userRow = rows[i];
      const assistantRow =
        i + 1 < rows.length && rows[i + 1].role === "assistant"
          ? rows[i + 1]
          : null;
      pairs.push(
        `Memory #${userRow.id}:\n  User: "${userRow.content}"\n  Assistant: "${assistantRow?.content ?? "(no response)"}"`
      );
      count++;
      if (assistantRow) i++;
    }
  }

  return { text: pairs.join("\n\n"), count };
}

// ---------------------------------------------------------------------------
// Action tag parsing — strips control tags from the LLM reply
// ---------------------------------------------------------------------------

export interface ParsedSmartPlaylist {
  name: string;
  rules: SmartPlaylistRule[];
  trackLimit?: number;
}

export interface ParsedGeniusPlaylist {
  name: string;
  geniusType: string;
  opts: GeniusGenerateOptions;
}

export function parseActionTags(reply: string): {
  cleanReply: string;
  pin: boolean;
  unpinIds: number[];
  replaceId: number | null;
  smartPlaylist: ParsedSmartPlaylist | null;
  geniusPlaylist: ParsedGeniusPlaylist | null;
} {
  let cleanReply = reply;
  let pin = false;
  const unpinIds: number[] = [];
  let replaceId: number | null = null;
  let smartPlaylist: ParsedSmartPlaylist | null = null;
  let geniusPlaylist: ParsedGeniusPlaylist | null = null;

  if (/<MEMORY_PIN\s*\/?>/.test(cleanReply)) {
    pin = true;
    cleanReply = cleanReply.replace(/<MEMORY_PIN\s*\/?>/g, "");
  }

  for (const m of cleanReply.matchAll(/<MEMORY_UNPIN>(\d+)<\/MEMORY_UNPIN>/g)) {
    unpinIds.push(parseInt(m[1], 10));
  }
  cleanReply = cleanReply.replace(/<MEMORY_UNPIN>\d+<\/MEMORY_UNPIN>/g, "");

  const replaceMatch = cleanReply.match(/<MEMORY_REPLACE>(\d+)<\/MEMORY_REPLACE>/);
  if (replaceMatch) {
    replaceId = parseInt(replaceMatch[1], 10);
    cleanReply = cleanReply.replace(/<MEMORY_REPLACE>\d+<\/MEMORY_REPLACE>/g, "");
  }

  const smartMatch = cleanReply.match(/<SMART_PLAYLIST>([\s\S]*?)<\/SMART_PLAYLIST>/);
  if (smartMatch) {
    try {
      const parsed = JSON.parse(smartMatch[1].trim()) as {
        name: string;
        rules: Array<{ ruleType: string; targetId: number | null; targetLabel: string }>;
        trackLimit?: number;
      };
      if (parsed.name && Array.isArray(parsed.rules) && parsed.rules.length > 0) {
        smartPlaylist = {
          name: parsed.name,
          rules: parsed.rules.map((r) => ({
            ruleType: r.ruleType,
            targetId: r.targetId ?? null,
            targetLabel: r.targetLabel ?? "",
          })),
          trackLimit: parsed.trackLimit,
        };
      }
    } catch {
      // ignore malformed JSON
    }
    cleanReply = cleanReply.replace(/<SMART_PLAYLIST>[\s\S]*?<\/SMART_PLAYLIST>/g, "");
  }

  const geniusMatch = cleanReply.match(/<GENIUS_PLAYLIST>([\s\S]*?)<\/GENIUS_PLAYLIST>/);
  if (geniusMatch) {
    try {
      const parsed = JSON.parse(geniusMatch[1].trim()) as {
        name: string;
        geniusType: string;
        maxTracks?: number;
        minPlays?: number;
        artist?: string;
      };
      if (parsed.name && parsed.geniusType) {
        geniusPlaylist = {
          name: parsed.name,
          geniusType: parsed.geniusType,
          opts: {
            maxTracks: parsed.maxTracks,
            minPlays: parsed.minPlays,
            artist: parsed.artist,
          },
        };
      }
    } catch {
      // ignore malformed JSON
    }
    cleanReply = cleanReply.replace(/<GENIUS_PLAYLIST>[\s\S]*?<\/GENIUS_PLAYLIST>/g, "");
  }

  return {
    cleanReply: cleanReply.trim(),
    pin,
    unpinIds,
    replaceId,
    smartPlaylist,
    geniusPlaylist,
  };
}

// ---------------------------------------------------------------------------
// LLM call
// ---------------------------------------------------------------------------

function buildMemoryInstructions(
  pinnedText: string,
  pinnedCount: number
): string {
  return `

## Persistent Memory
You have a persistent memory system with ${MAX_PINNED_MEMORIES} slots for important information the user wants you to always remember across sessions.

<pinned_memories>
${pinnedText}
</pinned_memories>
Memory slots used: ${pinnedCount}/${MAX_PINNED_MEMORIES}

### When to PIN a memory (save permanently):
When the user explicitly asks you to remember something using phrases like:
- "Always remember...", "Don't forget...", "Keep in mind...", "Remember that I...", "Make sure you never forget..."
- Or any clear intent to permanently store a preference, fact, or instruction about themselves or their listening habits

Include \`<MEMORY_PIN />\` at the very end of your response (after your natural reply).

### When to UNPIN a memory (forget / correct):
When the user asks to forget or correct something previously remembered:
- "Forget about...", "I changed my mind about...", "Actually my name is...", "Stop remembering...", "Delete that memory about..."
- Or any clear intent to correct or remove previously stored information

Include \`<MEMORY_UNPIN>MEMORY_NUMBER</MEMORY_UNPIN>\` at the end of your response, where MEMORY_NUMBER is the Memory # shown in <pinned_memories> above.
If correcting (e.g. "actually my name is X"), UNPIN the old memory AND PIN the new exchange by including both <MEMORY_UNPIN> and <MEMORY_PIN /> tags.

### When memory is FULL (${MAX_PINNED_MEMORIES}/${MAX_PINNED_MEMORIES} slots):
If all slots are used and the user asks to remember something new:
1. Evaluate whether the new information is truly important enough to replace an existing memory.
2. If yes, identify the least important existing memory and include \`<MEMORY_REPLACE>MEMORY_NUMBER</MEMORY_REPLACE>\` to replace it with the current exchange.
3. If the existing memories are all more important, politely explain that your memory is full and suggest they free up a slot first by asking you to forget something.

### Memory rules:
- ONLY use memory tags when the user EXPLICITLY asks to remember or forget something. Normal conversation must NEVER trigger memory tags.
- Keep your visible response natural and conversational — do NOT mention memory IDs, tags, slot counts, or the technical memory system to the user.
- Memory tags MUST appear at the very end of your response, after all visible content, on their own line.
- When the user asks to correct a memory, include BOTH <MEMORY_UNPIN> for the old memory AND <MEMORY_PIN /> for the new exchange.
`;
}

const PLAYLIST_REF_LIMIT = 80;

function buildPlaylistInstructions(db: Database.Database): string {
  const genres = db
    .prepare(
      `SELECT g.id, g.name FROM genres g
       JOIN tracks t ON t.genre_id = g.id AND t.content_type = 'music'
       GROUP BY g.id ORDER BY g.name LIMIT ?`
    )
    .all(PLAYLIST_REF_LIMIT) as Array<{ id: number; name: string }>;

  const artists = db
    .prepare(
      `SELECT a.id, a.name FROM artists a
       JOIN tracks t ON t.artist_id = a.id AND t.content_type = 'music'
       GROUP BY a.id ORDER BY a.name LIMIT ?`
    )
    .all(PLAYLIST_REF_LIMIT) as Array<{ id: number; name: string }>;

  const albums = db
    .prepare(
      `SELECT al.id, al.title, a.name as artist FROM albums al
       JOIN artists a ON al.artist_id = a.id
       JOIN tracks t ON t.album_id = al.id AND t.content_type = 'music'
       GROUP BY al.id ORDER BY a.name, al.title LIMIT ?`
    )
    .all(PLAYLIST_REF_LIMIT) as Array<{ id: number; title: string; artist: string | null }>;

  const geniusTypes = getAvailableGeniusTypes(db);

  const genreList = genres.map((g) => `  {"id":${g.id},"name":${JSON.stringify(g.name)}}`).join(",\n");
  const artistList = artists.map((a) => `  {"id":${a.id},"name":${JSON.stringify(a.name)}}`).join(",\n");
  const albumList = albums
    .map((a) => `  {"id":${a.id},"title":${JSON.stringify(a.title ?? "")},"artist":${JSON.stringify(a.artist ?? "")}}`)
    .join(",\n");

  const geniusList = geniusTypes
    .map(
      (t) =>
        `  - ${t.value}: ${t.label} — ${t.description}`
    )
    .join("\n");

  // Provide the reference data as context so the model can pass correct IDs
  // to playlist_create_smart / playlist_create_genius without extra tool calls.
  return `

## Playlist reference data (for playlist_create_smart / playlist_create_genius tools)
Use these IDs when calling the playlist creation tools. Do NOT emit action tags — use the tools instead.

Available genres (id, name):
[\n${genreList}\n]

Available artists (id, name):
[\n${artistList}\n]

Available albums (id, title, artist):
[\n${albumList}\n]

Available genius types (for playlist_create_genius → genius_type argument):
${geniusList}

Savant (AI mood-based) playlists are NOT supported via tools — direct the user to Playlists > Savant tab.
`;
}

export interface AppPaths {
  userData: string;
  podcastsRoot: string;
  autoPodcastEnabled: boolean;
  autoPodcastIntervalMin: number;
}

export interface PendingAction {
  toolCallId: string;
  tool: string;
  args: Record<string, unknown>;
  summary: string;
}

export interface AssistantResult {
  reply: string;
  playlistCreated?: string;
  pendingAction?: PendingAction;
  /** Memory action tags extracted from the LLM reply. */
  pin?: boolean;
  unpinIds?: number[];
  replaceId?: number | null;
}

function buildAppPathsContext(db: Database.Database, paths: AppPaths): string {
  const folders = db
    .prepare("SELECT name, path, content_type FROM library_folders ORDER BY content_type, name")
    .all() as Array<{ name: string; path: string; content_type: string }>;

  const lines: string[] = ["## App paths"];
  lines.push(`- App data directory: ${paths.userData}`);
  lines.push(`- Database: ${paths.userData}/ipodrock.db`);
  lines.push(`- Preferences file: ${paths.userData}/ipodrocks-prefs.json`);
  lines.push(`- Auto-podcasts storage: ${paths.podcastsRoot}`);

  if (folders.length > 0) {
    lines.push("", "## Library folders");
    for (const f of folders) {
      lines.push(`- [${f.content_type}] ${f.name}: ${f.path}`);
    }
  } else {
    lines.push("", "## Library folders", "- No library folders configured yet.");
  }

  return lines.join("\n");
}

const MAX_TOOL_ITERATIONS = 5;

export async function sendAssistantMessage(
  messages: Array<{ role: "user" | "assistant"; content: string }>,
  db: Database.Database,
  config: AiConfig,
  appPaths: AppPaths,
  toolCtx: AiToolContext,
  /** Whose pinned memories to load. Null is the desktop app's own. */
  subject: string | null = null
): Promise<AssistantResult> {
  // F9: Cache the expensive context queries with a 5-minute TTL
  const now = Date.now();
  if (!libraryContextCache || now - libraryContextCache.ts > LIBRARY_CONTEXT_TTL_MS) {
    libraryContextCache = { text: buildLibraryContext(db), ts: now };
  }
  if (!playlistInstructionsCache || now - playlistInstructionsCache.ts > LIBRARY_CONTEXT_TTL_MS) {
    playlistInstructionsCache = { text: buildPlaylistInstructions(db), ts: now };
  }
  if (!appDataContextCache || now - appDataContextCache.ts > LIBRARY_CONTEXT_TTL_MS) {
    const devicesCtx = buildDevicesContext(db);
    const shadowCtx = buildShadowLibrariesContext(db);
    const podcastCtx = buildAutoPodcastsContext(
      db,
      appPaths.autoPodcastEnabled,
      appPaths.autoPodcastIntervalMin
    );
    appDataContextCache = {
      text: `${devicesCtx}\n\n${shadowCtx}\n\n${podcastCtx}`,
      ts: now,
    };
  }
  const libraryContext = libraryContextCache.text;
  const playlistInstructions = playlistInstructionsCache.text;
  const appDataContext = appDataContextCache.text;
  const appPathsContext = buildAppPathsContext(db, appPaths);
  const activityContext = buildActivityContext(db);

  const { text: pinnedText, count: pinnedCount } = buildPinnedMemoriesContext(db, subject);
  const memoryInstructions = buildMemoryInstructions(pinnedText, pinnedCount);

  const systemMessages: LlmMessage[] = [
    {
      role: "system",
      content: `${ASSISTANT_SYSTEM_PROMPT}\n<app_docs>\n${APP_DOCS}\n</app_docs>`,
    },
    {
      role: "system",
      content: `${memoryInstructions}\n${playlistInstructions}\n<library_context>\n${libraryContext}\n</library_context>\n<app_data>\n${appDataContext}\n</app_data>\n<app_paths>\n${appPathsContext}\n</app_paths>\n<dashboard>\n${activityContext}\n</dashboard>\n\nUse the app_docs to answer how-to and feature questions about iPodRocks; app_docs is a summary, so when it does not fully answer, call the app_docs_search tool for the full documentation before answering. Use library_context for the music collection. Use app_data for devices, shadow libraries, and podcast configuration. Use app_paths for file locations. Use dashboard for recent activity. You also have tools — use them when the user asks you to take action. If something is genuinely not covered, say so.`,
    },
  ];

  const loopMessages: LlmMessage[] = [
    ...systemMessages,
    ...messages.map((m) => ({ role: m.role as "user" | "assistant", content: m.content })),
  ];

  const toolDefs = buildToolDefinitions();
  let playlistCreated: string | undefined;

  for (let iter = 0; iter < MAX_TOOL_ITERATIONS; iter++) {
    const response = await chatWithTools(loopMessages, config, toolDefs);

    if (response.kind === "text") {
      const { cleanReply, pin, unpinIds, replaceId, smartPlaylist, geniusPlaylist } =
        parseActionTags(response.content);
      return {
        reply: cleanReply,
        playlistCreated: playlistCreated ?? smartPlaylist?.name ?? geniusPlaylist?.name,
        pin,
        unpinIds,
        replaceId,
      };
    }

    // --- Tool calls ---
    loopMessages.push(response.message);

    let pendingAction: PendingAction | undefined;

    for (const call of response.calls) {
      const tool = getToolByName(call.function.name);

      if (!tool) {
        loopMessages.push({
          role: "tool",
          content: `Error: unknown tool "${call.function.name}"`,
          tool_call_id: call.id,
        });
        continue;
      }

      let args: Record<string, unknown>;
      try {
        args = JSON.parse(call.function.arguments) as Record<string, unknown>;
      } catch {
        loopMessages.push({
          role: "tool",
          content: `Error: could not parse tool arguments`,
          tool_call_id: call.id,
        });
        continue;
      }

      if (tool.kind === "write-destructive") {
        pendingAction = {
          toolCallId: call.id,
          tool: call.function.name,
          args,
          summary: tool.summarize(args),
        };
        break;
      }

      let result: unknown;
      try {
        result = await tool.run(args, toolCtx);
      } catch (err) {
        result = { error: String(err) };
      }

      if (
        (call.function.name === "playlist_create_smart" ||
          call.function.name === "playlist_create_genius" ||
          call.function.name === "playlist_create_classic") &&
        result &&
        typeof result === "object" &&
        "name" in result
      ) {
        playlistCreated = (result as { name: string }).name;
      }

      loopMessages.push({
        role: "tool",
        content: JSON.stringify(result),
        tool_call_id: call.id,
      });
    }

    if (pendingAction) {
      return { reply: "", pendingAction, playlistCreated };
    }
  }

  return { reply: "I processed your request but ran out of steps to complete it. Please try again.", playlistCreated };
}

/** Execute a previously proposed destructive tool action after user confirmation. */
export async function executeConfirmedAction(
  action: PendingAction,
  toolCtx: AiToolContext
): Promise<string> {
  const tool = getToolByName(action.tool);
  if (!tool) return `Unknown tool: ${action.tool}`;
  try {
    const result = await tool.run(action.args, toolCtx);
    return JSON.stringify(result);
  } catch (err) {
    return JSON.stringify({ error: String(err) });
  }
}
