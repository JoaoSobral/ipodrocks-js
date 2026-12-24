import * as path from "path";
import { handle as bridgeHandle } from "../host/bridge";
import {
  safe,
  blockWrongAdmin,
  blockWrongDeviceOwner,
  blockWrongLocality,
  getLibrary,
  getDevicesCore,
  getDeviceForCaller,
  getPlaylistCore,
  buildLibraryTrackMaps,
  remapTrackMapToShadow,
} from "./common";
import {
  emptySelections,
  getDeviceSyncPreferences,
  saveDeviceSyncPreferences,
  setOrphanWarningHidden,
} from "../sync/device-sync-preferences";
import {
  runSync,
  RunSyncOptions,
  getProfileCodecExt,
  removeExtraTracks,
  SyncCancelled,
  buildLibraryDestMap,
} from "../sync/sync-core";
import {
  devicePlaylistStem,
  findOrphanPlaylistFiles,
  writePlaylistsToDevice,
} from "../sync/playlist-sync";
import { syncPodcastsToDevice } from "../podcasts/podcast-device-sync";
import { syncAutoAudiobooksToDevice } from "../audiobooks/audiobook-device-sync";
import { listSubscriptions as listAudiobookSubs } from "../audiobooks/audiobook-subscriptions";
import {
  detectRebuiltDatabase,
  ingestDeviceRatings,
  invalidatePushedRatings,
} from "../sync/rating-merge";
import { propagateRatingsForDevice } from "../sync/rating-propagate";
import { ingestRuntimeDataForDevice } from "../rockbox/runtime-ingest";
import {
  buildDeviceTagcache,
  buildLibraryDeviceIndex,
  isBuildCancelled,
} from "../rockbox/tagcache-sync";
import { toMountRelative } from "../rockbox/device-path-match";
import { markRatingsPropagated } from "../sync/rating-merge";
import { logActivity } from "../activity/activity-logger";
import { resetDeviceContent } from "../sync/device-reset";
import type {
  SyncOptions,
  DeviceSyncPreferences,
  ContentType,
  SyncStatusSnapshot,
  InflightFile,
} from "../../shared/types";
import { onDeviceLinkStateChange } from "../devices/fs";
import type { SyncProgressPayload } from "../sync/sync-core";
import { albumLabelsForTrack } from "../../shared/album-label";
import { subjectForSessionId } from "../../server/auth/sessions";
import type { HandlerContext } from "../host/bridge";
import { devLog, isDevLogEnabled } from "../utils/dev-log";
import { DevicePresence, DEFAULT_UNPLUG_WAIT_MS } from "../sync/device-presence";
import { effectiveParallelCopies } from "../devices/devices-core";

/**
 * The sync running on each device, if any.
 *
 * This was one module-level controller, which was correct for exactly one
 * window and one device. A second `sync:start` overwrote the first's
 * controller, so `sync:cancel` then cancelled the wrong sync and
 * {@link isSyncActive} — which `device:eject` depends on to refuse unmounting
 * under a running copy — answered about whichever sync started last.
 */
const activeSyncAborts = new Map<number, ActiveSync>();

/**
 * A running sync and who started it.
 *
 * **One map is one client, and so is one cancel.** `sync:cancel` used to abort
 * whatever it was told to — or, with no argument, every sync on the server —
 * so over `/api/invoke` any allowlisted account could stop another's sync
 * part-way through a `delete-all` reset and leave their player empty. The
 * starter is recorded so a web caller can cancel only its own, see
 * {@link mayCancelSync}.
 */
export interface ActiveSync {
  controller: AbortController;
  /** `undefined` for the desktop window (Electron IPC). */
  sessionId: string | undefined;
  /** Resolved at start: a session can expire while its sync keeps running. */
  subject: string | null;
}

/**
 * May this caller cancel that sync? The desktop window may cancel any, as it
 * always could — it is the machine holding the database. A web caller may
 * cancel only a sync its own login started, or one started by another login of
 * the same identity (a phone and a laptop). The locality and ownership checks
 * `sync:start` applies are not enough on their own: a pre-column web device
 * has a null owner and admits every account.
 */
export function mayCancelSync(ctx: HandlerContext, sync: ActiveSync): boolean {
  if (ctx.sessionId === undefined) return true;
  if (sync.sessionId === ctx.sessionId) return true;
  if (sync.sessionId === undefined || sync.subject === null) return false;
  return sync.subject === subjectForSessionId(ctx.sessionId);
}

/**
 * Is a sync running right now — on `deviceId`, or on any device at all?
 *
 * Exposed for `device:eject`, which must refuse mid-sync: unmounting under a
 * running copy leaves half-written files behind, and the OS would fail the
 * unmount with an opaque "Resource busy" anyway. Ejecting one player has no
 * reason to care about a sync running on another, so callers that know which
 * device they mean should say so.
 */
/**
 * What a sync looks like from outside, per device — kept after it finishes for
 * {@link STATUS_RETENTION_MS} so a tab that reconnects *after* the end still
 * learns how it went.
 *
 * Scoped exactly like cancelling: `sync:status` shows a caller only the syncs
 * {@link mayCancelSync} would let it stop. A sync's log names library files,
 * and a guest has no business reading another account's.
 */
interface StatusEntry {
  /** The device was unplugged and did not come back in time. */
  unpluggedGaveUp?: boolean;
  snapshot: SyncStatusSnapshot;
  owner: ActiveSync;
  finishedAt?: number;
  offLink?: () => void;
  /** Deletion a `delete-all` left running in the background. */
  background?: Promise<void>;
}

const syncStatuses = new Map<number, StatusEntry>();
/** The entry each `sync:start` call created, so its wrapper can close it. */
const statusByCall = new WeakMap<object, StatusEntry>();
const STATUS_RETENTION_MS = 10 * 60 * 1000;
const STATUS_LOG_LINES = 50;

function pruneStatuses(now: number): void {
  for (const [deviceId, entry] of syncStatuses) {
    if (entry.finishedAt !== undefined && now - entry.finishedAt > STATUS_RETENTION_MS) {
      syncStatuses.delete(deviceId);
    }
  }
}

/** Folds one progress event into the snapshot. Mirrors what the progress
 *  modal counts, so a re-joining modal starts from the same numbers. */
function recordProgress(entry: StatusEntry, ev: SyncProgressPayload): void {
  const snap = entry.snapshot;
  switch (ev.event) {
    case "total":
      snap.total = Number(ev.path) || 0;
      break;
    case "total_add":
      snap.total += Number(ev.path) || 0;
      break;
    case "copy_start":
      // Replaced wholesale by the next `bytes` frame; this only bridges the gap
      // so a snapshot taken between the two still names the file.
      if (!snap.inflight.some((f) => f.path === ev.path)) {
        snap.inflight.push({
          path: String(ev.path),
          done: 0,
          total: typeof ev.bytes === "number" ? ev.bytes : null,
        });
      }
      break;
    case "total_bytes":
      snap.totalBytes += Number(ev.bytes) || 0;
      break;
    case "copy":
      snap.inflight = snap.inflight.filter((f) => f.path !== ev.path);
      snap.processed++;
      if (ev.status === "copied" || ev.status === "converted") snap.synced++;
      else if (ev.status === "error") snap.errors++;
      break;
    case "remove":
      snap.removed++;
      break;
    case "bytes":
      snap.bytes += Number(ev.bytes) || 0;
      if (Array.isArray(ev.inflight)) snap.inflight = ev.inflight as InflightFile[];
      break;
    case "state":
      snap.state = ev.state === "waiting" ? "waiting" : "running";
      snap.reason = typeof ev.message === "string" ? ev.message : undefined;
      snap.waitKind =
        ev.state === "waiting" && ev.waitKind === "unplugged" ? "unplugged" : undefined;
      break;
    default:
      break;
  }
  if ((ev.event === "log" || ev.event === "state") && typeof ev.message === "string") {
    snap.log.push(ev.message);
    if (snap.log.length > STATUS_LOG_LINES) snap.log.splice(0, snap.log.length - STATUS_LOG_LINES);
  }
}

/** Mirrors what the sync modal shows, plus per-file failures, into the
 *  developer log. Costs a branch while the log is off. */
function logSyncEvent(deviceId: number, ev: SyncProgressPayload): void {
  if (!isDevLogEnabled()) return;
  if ((ev.event === "log" || ev.event === "state") && typeof ev.message === "string") {
    devLog(`sync:${deviceId}`, ev.message);
  } else if (ev.event === "copy" && ev.status === "error") {
    devLog(
      `sync:${deviceId}`,
      `copy failed: ${String(ev.path ?? "?")}` +
        (typeof ev.message === "string" ? ` — ${ev.message}` : "") +
        (typeof ev.error === "string" ? ` — ${ev.error}` : "")
    );
  }
}

/**
 * The sync snapshots `caller` may see — the same rule as cancelling. Shared
 * by `sync:status` and Rocksy's `sync_status`, so the two cannot disagree
 * about whose sync is whose.
 */
export function listSyncStatuses(
  caller: Pick<HandlerContext, "sessionId">,
  deviceId?: number
): SyncStatusSnapshot[] {
  pruneStatuses(Date.now());
  const out: SyncStatusSnapshot[] = [];
  for (const [id, entry] of syncStatuses) {
    if (deviceId !== undefined && deviceId !== null && id !== deviceId) continue;
    if (!mayCancelSync(caller as HandlerContext, entry.owner)) continue;
    out.push({ ...entry.snapshot, log: [...entry.snapshot.log] });
  }
  return out;
}

export function isSyncActive(deviceId?: number): boolean {
  if (deviceId === undefined) return activeSyncAborts.size > 0;
  return activeSyncAborts.has(deviceId);
}

/**
 * Tells macOS Spotlight not to index the device.
 *
 * Spotlight reads every new file on a mounted volume, which on an old iPod's
 * hard drive is extra seeking during the sync — the load that makes such an
 * iPod drop off USB. `.metadata_never_index` is Apple's own opt-out. It is an
 * empty, hidden file: harmless on any other OS, and Rockbox's default file
 * view hides dot-files. Best effort; never a reason to fail a sync.
 */
async function optOutOfSpotlight(device: import("../devices/device").Device): Promise<void> {
  if (!device.mountPath) return;
  const marker = path.join(device.mountPath, ".metadata_never_index");
  try {
    if (await device.fs.exists(marker)) return;
    await device.fs.writeFile(marker, new Uint8Array(0));
    devLog("sync", `wrote ${marker} so Spotlight leaves the device alone`);
  } catch (err) {
    devLog("sync", `could not write ${marker}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function unplugWaitMs(): number {
  const raw = Number(process.env.IPODROCKS_UNPLUG_WAIT_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_UNPLUG_WAIT_MS;
}

/** The content types the Rockbox database build indexes library tracks for. */
type IndexedContentType = "music" | "podcast" | "audiobook";

export function registerSyncHandlers(): void {
  const runStartSync = safe("sync:start", async (event, opts: SyncOptions) => {
      const lib = getLibrary();
      const device = getDeviceForCaller(event, opts.deviceId);
      if (!device) return { error: `Device ${opts.deviceId} not found` };
      // A player is plugged into exactly one machine. Refused here and not
      // only in the UI, because a greyed-out button is a courtesy and this is
      // the guard: a web client reaching a server-attached device would
      // otherwise run a whole sync against the wrong filesystem, and the
      // desktop window reaching a browser-held one dies inside
      // `DetachedDeviceFs` with an error that names neither.
      const wrongMachine = blockWrongLocality(event, device.profile);
      if (wrongMachine) return wrongMachine;
      // Locality says "is this player on my machine"; it does not say "is this
      // player mine". Without the second question any allowlisted account
      // could aim a sync -- including the `delete-all` reset -- at another
      // account's browser-held device.
      const notYours = blockWrongDeviceOwner(event, opts.deviceId);
      if (notYours) return notYours;

      saveDeviceSyncPreferences(lib.getConnection(), opts.deviceId, {
        syncType: opts.syncType,
        extraTrackPolicy: opts.extraTrackPolicy,
        includeMusic: opts.includeMusic !== false,
        includePodcasts: opts.includePodcasts !== false,
        includeAudiobooks: opts.includeAudiobooks !== false,
        includePlaylists: opts.includePlaylists !== false,
        preserveFolderStructure: opts.preserveFolderStructure !== false,
        albumGrouping: opts.albumGrouping ?? "album-artist",
        buildRockboxDatabase: opts.buildRockboxDatabase === true,
        selections: opts.selections ?? emptySelections(),
      } satisfies DeviceSyncPreferences);

      const preserveFolderStructure = opts.preserveFolderStructure !== false;
      const albumGrouping = opts.albumGrouping ?? "album-artist";
      const buildRockboxDatabase = opts.buildRockboxDatabase === true;

      // A second sync of the *same* device would still clobber this entry, but
      // that is already refused upstream; two different devices no longer
      // interfere.
      const syncAbort = new AbortController();
      const activeSync: ActiveSync = {
        controller: syncAbort,
        sessionId: event.sessionId,
        subject:
          event.sessionId === undefined ? null : subjectForSessionId(event.sessionId),
      };
      activeSyncAborts.set(opts.deviceId, activeSync);
      const syncSignal = syncAbort.signal;

      const statusEntry: StatusEntry = {
        owner: activeSync,
        snapshot: {
          deviceId: opts.deviceId,
          startedAt: Date.now(),
          active: true,
          state: "running",
          total: 0,
          processed: 0,
          synced: 0,
          errors: 0,
          removed: 0,
          bytes: 0,
          totalBytes: 0,
          inflight: [],
          log: [],
        },
      };
      syncStatuses.set(opts.deviceId, statusEntry);
      statusByCall.set(event, statusEntry);

      const { music: musicMap, podcast: podcastMap, audiobook: audiobookMap } =
        buildLibraryTrackMaps(lib);

      let musicLibraryTracks: Record<string, Record<string, unknown>> = {};
      let podcastLibraryTracks: Record<string, Record<string, unknown>> = {};
      let audiobookLibraryTracks: Record<string, Record<string, unknown>> = {};

      if (opts.syncType === "custom" && opts.selections) {
        const sel = opts.selections;
        const isExclude = sel.mode === "exclude";
        const albumSet = new Set(sel.albums ?? []);
        const artistSet = new Set(sel.artists ?? []);
        const genreSet = new Set(sel.genres ?? []);
        const podcastSet = new Set(sel.podcasts ?? []);
        const audiobookSet = new Set(sel.audiobooks ?? []);

        // Collect track paths from selected playlists
        const playlistTrackPaths = new Set<string>();
        if (sel.playlists?.length) {
          const playlistCore = getPlaylistCore();
          const selectedPlaylistNames = new Set(sel.playlists);
          const allPlaylists = playlistCore.getPlaylists();
          for (const pl of allPlaylists) {
            if (selectedPlaylistNames.has(pl.name)) {
              for (const track of playlistCore.getPlaylistTracks(pl.id)) {
                playlistTrackPaths.add(track.path);
              }
            }
          }
        }

        const matchMusic = (t: Record<string, unknown>, p: string) => {
          if (playlistTrackPaths.has(p)) return true;
          const artist = (String(t.artist ?? "Unknown Artist")).trim();
          const genre = (String(t.genre ?? "Unknown Genre")).trim();
          // Issue #113: check the label for the active grouping *and* the legacy
          // track-artist label, so selections saved before the album-artist
          // change keep matching after an upgrade instead of silently emptying.
          const labels = albumLabelsForTrack(
            {
              album: t.album as string | undefined,
              artist: t.artist as string | undefined,
              albumArtist: t.albumArtist as string | undefined,
            },
            albumGrouping
          );
          return (
            labels.some((label) => albumSet.has(label)) ||
            artistSet.has(artist) ||
            genreSet.has(genre)
          );
        };
        const matchPodcast = (t: Record<string, unknown>, p: string) => {
          if (playlistTrackPaths.has(p)) return true;
          const title = (String(t.title ?? t.filename ?? "Untitled")).trim();
          const artist = (String(t.artist ?? "")).trim();
          const label = artist ? `${title} — ${artist}` : title;
          return podcastSet.has(label) || podcastSet.has(title);
        };
        const matchAudiobook = (t: Record<string, unknown>, p: string) => {
          if (playlistTrackPaths.has(p)) return true;
          const title = (String(t.title ?? t.filename ?? "Untitled")).trim();
          const artist = (String(t.artist ?? "")).trim();
          const label = artist ? `${title} — ${artist}` : title;
          return audiobookSet.has(label) || audiobookSet.has(title);
        };

        // In exclude mode the predicate is inverted: keep tracks that do NOT match.
        const keepMusic = (t: Record<string, unknown>, p: string) =>
          isExclude ? !matchMusic(t, p) : matchMusic(t, p);
        const keepPodcast = (t: Record<string, unknown>, p: string) =>
          isExclude ? !matchPodcast(t, p) : matchPodcast(t, p);
        const keepAudiobook = (t: Record<string, unknown>, p: string) =>
          isExclude ? !matchAudiobook(t, p) : matchAudiobook(t, p);

        for (const [p, t] of Object.entries(musicMap)) {
          if (keepMusic(t, p)) musicLibraryTracks[p] = t;
        }
        for (const [p, t] of Object.entries(podcastMap)) {
          if (keepPodcast(t, p)) podcastLibraryTracks[p] = t;
        }
        for (const [p, t] of Object.entries(audiobookMap)) {
          if (keepAudiobook(t, p)) audiobookLibraryTracks[p] = t;
        }
      } else {
        const includeMusic = opts.syncType === "full" ? opts.includeMusic === true : true;
        const includePodcasts = opts.syncType === "full" ? opts.includePodcasts === true : true;
        const includeAudiobooks = opts.syncType === "full" ? opts.includeAudiobooks === true : true;
        if (includeMusic) musicLibraryTracks = { ...musicMap };
        if (includePodcasts) podcastLibraryTracks = { ...podcastMap };
        if (includeAudiobooks) audiobookLibraryTracks = { ...audiobookMap };
      }

      // Every library track, not only this sync's selection: a track left on
      // the device by an earlier sync still deserves its library tags in the
      // Rockbox database. Replaced by the shadow remap below when the device
      // is fed by a shadow library.
      let deviceIndexMaps: Record<IndexedContentType, Record<string, Record<string, unknown>>> = {
        music: musicMap,
        podcast: podcastMap,
        audiobook: audiobookMap,
      };

      let codecName = device.profile.codecName ?? "copy";
      let profileCodecExtOverride: string | null = null;
      const folders = lib.getLibraryFolders();
      const libraryFolderPaths = new Map<number, string>();
      for (const f of folders) {
        libraryFolderPaths.set(f.id, f.path);
      }

      if (
        device.profile.sourceLibraryType === "shadow" &&
        device.profile.shadowLibraryId != null
      ) {
        codecName = "DIRECT COPY";
        const shadowLib = lib.getShadowLibraryById(
          device.profile.shadowLibraryId
        );
        const shadowTrackMap = lib.getShadowTrackMap(
          device.profile.shadowLibraryId
        );

        if (buildRockboxDatabase) {
          deviceIndexMaps = {
            music: remapTrackMapToShadow(musicMap, shadowTrackMap),
            podcast: remapTrackMapToShadow(podcastMap, shadowTrackMap),
            audiobook: remapTrackMapToShadow(audiobookMap, shadowTrackMap),
          };
        }

        const unshadowed = Object.keys(musicLibraryTracks).length;
        musicLibraryTracks = remapTrackMapToShadow(musicLibraryTracks, shadowTrackMap);
        devLog(
          `sync:${opts.deviceId}`,
          () =>
            `shadow #${device.profile.shadowLibraryId}: ${Object.keys(musicLibraryTracks).length} of ` +
            `${unshadowed} selected music track(s) have a finished transcode; the rest are skipped`
        );
        podcastLibraryTracks = remapTrackMapToShadow(podcastLibraryTracks, shadowTrackMap);
        audiobookLibraryTracks = remapTrackMapToShadow(audiobookLibraryTracks, shadowTrackMap);

        if (shadowLib) {
          for (const [folderId] of libraryFolderPaths) {
            libraryFolderPaths.set(folderId, shadowLib.path);
          }
          profileCodecExtOverride = getProfileCodecExt(shadowLib.codecName ?? "");
        }
      }

      // Pre-load all content_hashes mtimes once from DB so analyzeContentType
      // can skip fs.statSync for unchanged files without per-track round-trips.
      const mtimeRows = lib.getConnection()
        .prepare("SELECT file_path, last_modified FROM content_hashes")
        .all() as { file_path: string; last_modified: string }[];
      const preloadedMtimes = new Map<string, number>();
      for (const r of mtimeRows) {
        const ms = new Date(r.last_modified).getTime();
        if (!Number.isNaN(ms)) preloadedMtimes.set(r.file_path, ms);
      }

      // An old iPod dropping off USB reads as ENOENT on every call. This is
      // what turns that into "waiting for the device" instead of one error per
      // remaining file, and what resumes the copy when it comes back.
      const presence = new DevicePresence(device.fs, {
        signal: syncSignal,
        onWaiting: () =>
          syncOpts.progressCallback?.({
            event: "state",
            state: "waiting",
            waitKind: "unplugged",
            message:
              "The device disconnected. Plug it back in — the sync continues from the file it was on.",
          }),
        onBack: () =>
          syncOpts.progressCallback?.({
            event: "state",
            state: "running",
            message: "Device reconnected — resuming.",
          }),
        onGiveUp: () => {
          statusEntry.unpluggedGaveUp = true;
        },
      });

      const syncOpts: RunSyncOptions = {
        presence,
        maxParallelCopies: effectiveParallelCopies(device.profile),
        syncType: opts.syncType,
        extraTrackPolicy: opts.extraTrackPolicy,
        cancelSignal: syncSignal,
        skipAlbumArtwork: device.profile.skipAlbumArtwork === true,
        artworkMaxDimension: device.profile.artworkMaxDimension,
        preserveFolderStructure,
        albumGrouping,
        preloadedMtimes,
        profileCodecExtOverride: profileCodecExtOverride ?? undefined,
        progressCallback: (progressEvent) => {
          recordProgress(statusEntry, progressEvent);
          logSyncEvent(opts.deviceId, progressEvent);
          if (!event.sender.isDestroyed()) {
            event.sender.send("sync:progress", progressEvent);
          }
        },
      };

      // A browser-held device whose tab dropped is not an error yet: every
      // call waits out the reconnect grace. Saying so is the difference between
      // "the sync is stuck" and "the sync is waiting for you".
      statusEntry.offLink = onDeviceLinkStateChange((deviceId, linkState) => {
        if (deviceId !== opts.deviceId) return;
        syncOpts.progressCallback?.(
          linkState === "suspended"
            ? {
                event: "state",
                state: "waiting",
                message:
                  "Lost the connection to the browser holding the device — waiting for it to reconnect…",
              }
            : { event: "state", state: "running", message: "Device reconnected — resuming." }
        );
      });

      let result: {
        status: string;
        synced: number;
        removed: number;
        extras: string[];
        missingFiles: string[];
        errors: number;
        artworkErrors: number;
      } = { status: "completed", synced: 0, removed: 0, extras: [], missingFiles: [], errors: 0, artworkErrors: 0 };

      // A removing policy has to visit a content type even when this sync has
      // nothing to copy there: an orphan on the device is an orphan whether or
      // not the selection covers podcasts. `runSync` handles an empty library
      // map correctly — no track is "missing", every device file is an extra —
      // so the sweep needs no separate deletion path. Gated on the policy being
      // an explicit user choice, never inferred, so a library that came back
      // empty because a scan failed can't be read as "delete everything".
      const sweepsOrphans =
        opts.extraTrackPolicy === "remove" || opts.extraTrackPolicy === "delete-all";
      const hasFilesOnDevice = async (contentType: ContentType): Promise<boolean> => {
        const contentPath = device.getContentPath(contentType);
        return !!contentPath && (await device.fs.exists(contentPath));
      };

      const willRunMusic =
        Object.keys(musicLibraryTracks).length > 0 ||
        (sweepsOrphans && (await hasFilesOnDevice("music")));
      const willRunPodcast =
        Object.keys(podcastLibraryTracks).length > 0 ||
        (sweepsOrphans && (await hasFilesOnDevice("podcast")));
      const willRunAudiobook =
        Object.keys(audiobookLibraryTracks).length > 0 ||
        (sweepsOrphans && (await hasFilesOnDevice("audiobook")));
      const hasAutoPodcasts = device.profile.autoPodcastsEnabled === true;
      const hasAutoAudiobooks = listAudiobookSubs(lib.getConnection()).length > 0;
      const isEmptyLibrary = !willRunMusic && !willRunPodcast && !willRunAudiobook;

      if (isEmptyLibrary && !hasAutoPodcasts && !hasAutoAudiobooks) {
        const isShadow = device.profile.sourceLibraryType === "shadow" && device.profile.shadowLibraryId != null;
        const emptyMessage = isShadow
          ? "Shadow library contains no files to sync. Build or select a shadow library that has tracks."
          : "Library contains no music, podcast, or audiobook files to sync. Add library folders and scan first.";
        syncOpts.progressCallback?.({ event: "log", message: emptyMessage });
        syncOpts.progressCallback?.({ event: "total", path: "0" });
        activeSyncAborts.delete(opts.deviceId);
        return { error: emptyMessage };
      }

      const deviceMusicPath = device.getContentPath("music");
      try {
        await device.fs.mkdir(deviceMusicPath, { recursive: true });
        await optOutOfSpotlight(device);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === "EACCES") {
          activeSyncAborts.delete(opts.deviceId);
          return {
            error:
              `Permission denied writing to device (${deviceMusicPath}). ` +
              "Ensure the device is mounted with write access and you have permission to create folders. " +
              "On Linux, try ejecting and reconnecting the device, or check mount permissions.",
          };
        }
        throw err;
      }

      // Read Rockbox's runtime data once. It carries the play counters and the
      // ratings together, plus the index position of each record — which is
      // what Phase 3 needs to write a rating back without re-reading the
      // device database.
      let runtimeImport: Awaited<ReturnType<typeof ingestRuntimeDataForDevice>> | null = null;
      try {
        syncOpts.progressCallback?.({
          event: "log",
          message: "Reading runtime data from device...",
        });
        runtimeImport = await ingestRuntimeDataForDevice(
          lib.getConnection(),
          opts.deviceId,
          device,
          device.profile.skipRuntimeData ?? false
        );
        if (runtimeImport.imported > 0) {
          const played = runtimeImport.newPlays > 0
            ? `, ${runtimeImport.newPlays} newly played`
            : "";
          syncOpts.progressCallback?.({
            event: "log",
            message: `Imported runtime data for ${runtimeImport.imported} track(s)${played}.`,
          });
        } else if (
          runtimeImport.state.kind !== "ok" &&
          !device.profile.skipRuntimeData
        ) {
          syncOpts.progressCallback?.({
            event: "log",
            message: runtimeImport.state.message,
          });
        }
        if (runtimeImport.unmatched > 0) {
          syncOpts.progressCallback?.({
            event: "log",
            message: `${runtimeImport.unmatched} runtime record(s) matched no library track.`,
          });
        }
      } catch (err) {
        console.error("[ipc] Runtime data import failed (non-fatal):", err);
      }

      // Set when Phase 1 detects a rebuild, so Phase 3's log describes a
      // repair rather than routine propagation.
      let rebuildRepairPending = false;
      // Phase 3's "waiting for the device's database" count, reported only if
      // the Rockbox database build does not make it moot.
      let pendingNotInDbCount = 0;

      // Phase 1: INGEST — merge the device's ratings into the canonical DB
      try {
        if (runtimeImport && runtimeImport.ratings.size > 0) {
          const db = lib.getConnection();

          // Decided before the merge, not after it. The old order ran the
          // merge and then printed "ratings were skipped", which was never
          // true: on a genuinely rebuilt device the library's ratings had
          // already been overwritten by the time the warning appeared.
          const rebuild = detectRebuiltDatabase(
            db,
            opts.deviceId,
            runtimeImport.ratings,
            runtimeImport.serial
          );

          if (rebuild.looksRebuilt) {
            const repair = invalidatePushedRatings(db, opts.deviceId);
            rebuildRepairPending = true;
            syncOpts.progressCallback?.({
              event: "log",
              message:
                `Warning: ${rebuild.reason} — the device's database looks rebuilt. ` +
                "Its ratings were not imported; your library ratings are unchanged " +
                "and will be re-sent to the device later in this sync.",
            });
            if (repair.conflictsResolved > 0) {
              syncOpts.progressCallback?.({
                event: "log",
                message:
                  `Closed ${repair.conflictsResolved} rating conflict(s) for this device — ` +
                  "the disputed value no longer exists on the rebuilt device.",
              });
            }
          } else {
            const ingestResult = ingestDeviceRatings(
              db,
              opts.deviceId,
              runtimeImport.ratings
            );
            const total =
              ingestResult.adopted + ingestResult.converged + ingestResult.conflicts;
            if (total > 0) {
              syncOpts.progressCallback?.({
                event: "log",
                message: `Ratings: ${ingestResult.adopted} adopted, ${ingestResult.converged} converged, ${ingestResult.conflicts} conflict(s) queued.`,
              });
            }
          }
        }
      } catch (err) {
        console.error("[ipc] Rating ingest failed (non-fatal):", err);
      }

      // "Delete all" — erase the content folders BEFORE the device is
      // enumerated. `runSync` compares the library against the listing read
      // from the device, so a wipe after that listing would leave the sync
      // convinced everything is still there and copy nothing back.
      if (opts.extraTrackPolicy === "delete-all") {
        const reset = await resetDeviceContent(device, lib.getConnection(), opts.deviceId, {
          progressCallback: syncOpts.progressCallback,
          cancelSignal: syncSignal,
        });
        statusEntry.background = reset.background;
        if (syncSignal.aborted) throw new SyncCancelled();
        syncOpts.progressCallback?.({
          event: "log",
          message: `Delete all: cleared ${reset.reset.length} content folder(s); rebuilding from the library.`,
        });
      }

      if (willRunMusic) {
        const deviceMusicRaw = await device.getTracks("music", { cancelSignal: syncSignal });
        if (syncSignal.aborted) throw new SyncCancelled();
        const deviceMusicMap: Record<string, { file_size: number; mtime?: number }> = {};
        for (const [p, info] of deviceMusicRaw) {
          deviceMusicMap[p] = {
            file_size: info.fileSize,
            ...(info.mtimeMs != null && { mtime: info.mtimeMs }),
          };
        }
        const musicResult = await runSync(
          device,
          musicLibraryTracks,
          codecName,
          "music",
          deviceMusicPath,
          deviceMusicMap,
          syncOpts,
          libraryFolderPaths
        );
        result.synced += musicResult.synced;
        result.removed += musicResult.removed;
        result.errors += musicResult.errors;
        result.artworkErrors += musicResult.artworkErrors;
        result.extras = [...result.extras, ...musicResult.extras];
        result.missingFiles = [...result.missingFiles, ...musicResult.missingFiles];
      }

      if (willRunPodcast) {
        const devicePodcastPath = device.getContentPath("podcast");
        const devicePodcastRaw = await device.getTracks("podcast", { cancelSignal: syncSignal });
        if (syncSignal.aborted) throw new SyncCancelled();
        const devicePodcastMap: Record<string, { file_size: number; mtime?: number }> = {};
        for (const [p, info] of devicePodcastRaw) {
          devicePodcastMap[p] = {
            file_size: info.fileSize,
            ...(info.mtimeMs != null && { mtime: info.mtimeMs }),
          };
        }
        const podcastResult = await runSync(
          device,
          podcastLibraryTracks,
          codecName,
          "podcast",
          devicePodcastPath,
          devicePodcastMap,
          syncOpts,
          libraryFolderPaths
        );
        result.synced += podcastResult.synced;
        result.removed += podcastResult.removed;
        result.errors += podcastResult.errors;
        result.artworkErrors += podcastResult.artworkErrors;
        result.extras = [...result.extras, ...podcastResult.extras];
        result.missingFiles = [...result.missingFiles, ...podcastResult.missingFiles];
      }

      if (willRunAudiobook) {
        const deviceAudiobookPath = device.getContentPath("audiobook");
        const deviceAudiobookRaw = await device.getTracks("audiobook", { cancelSignal: syncSignal });
        if (syncSignal.aborted) throw new SyncCancelled();
        const deviceAudiobookMap: Record<string, { file_size: number; mtime?: number }> = {};
        for (const [p, info] of deviceAudiobookRaw) {
          deviceAudiobookMap[p] = {
            file_size: info.fileSize,
            ...(info.mtimeMs != null && { mtime: info.mtimeMs }),
          };
        }
        const audiobookResult = await runSync(
          device,
          audiobookLibraryTracks,
          codecName,
          "audiobook",
          deviceAudiobookPath,
          deviceAudiobookMap,
          syncOpts,
          libraryFolderPaths
        );
        result.synced += audiobookResult.synced;
        result.removed += audiobookResult.removed;
        result.errors += audiobookResult.errors;
        result.artworkErrors += audiobookResult.artworkErrors;
        result.extras = [...result.extras, ...audiobookResult.extras];
        result.missingFiles = [...result.missingFiles, ...audiobookResult.missingFiles];
      }

      if (hasAutoPodcasts) {
        try {
          const autoPodResult = await syncPodcastsToDevice(
            lib.getConnection(),
            opts.deviceId,
            syncOpts.progressCallback,
            device.fs
          );
          result.synced += autoPodResult.synced;
          result.errors += autoPodResult.errors;
        } catch (err) {
          console.error("[ipc] Auto podcast sync to device failed:", err);
        }
      }

      // Auto Audiobooks: download-on-sync for books in scope
      try {
        const autoAbResult = await syncAutoAudiobooksToDevice(
          lib.getConnection(),
          opts.deviceId,
          {
            syncType: opts.syncType,
            includeAudiobooks: opts.includeAudiobooks !== false,
            selectedLabels: opts.selections?.audiobooks ?? [],
            mode: opts.selections?.mode ?? "include",
          },
          syncOpts.progressCallback,
          device.fs,
          syncSignal
        );
        result.synced += autoAbResult.synced;
        result.errors += autoAbResult.errors;
      } catch (err) {
        console.error("[ipc] Auto audiobook sync to device failed:", err);
      }

      if (result.errors > 0 || result.artworkErrors > 0) result.status = "error";

      const shouldWritePlaylists =
        result.errors === 0 &&
        (opts.syncType === "custom"
          ? (opts.selections?.playlists?.length ?? 0) > 0
          : opts.includePlaylists !== false);

      const useTagnavi = device.profile.rockboxSmartPlaylists === true;
      let playlistsWritten = 0;
      if (shouldWritePlaylists) {
        const playlistFolder = device.getContentPath("playlist");
        if (playlistFolder) {
          try {
            const core = getPlaylistCore();
            let playlistsToWrite = core.getPlaylists();
            if (opts.syncType === "custom" && opts.selections?.playlists?.length) {
              const selectedSet = new Set(opts.selections.playlists);
              playlistsToWrite = playlistsToWrite.filter((pl) => selectedSet.has(pl.name));
            }
            const musicFolder = device.profile.musicFolder ?? "Music";
            const m3uOpts = {
              musicFolder,
              codecName,
              libraryFolderPaths,
              preserveFolderStructure,
              albumGrouping,
            };
            const writeResult = await writePlaylistsToDevice({
              deviceFs: device.fs,
              playlistFolder,
              mountPath: device.profile.mountPath,
              playlistsToWrite,
              core,
              m3uOpts,
              useTagnavi,
              progressCallback: syncOpts.progressCallback,
            });
            playlistsWritten = writeResult.playlistsWritten;
          } catch (err) {
            console.error("[ipc] Sync playlists to device failed:", err);
          }
        }
      }

      // Always detect and optionally remove playlist orphans when device has playlist folder
      // (runs even when not syncing playlists, e.g. includePlaylists=false or custom with none)
      const playlistFolder = device.getContentPath("playlist");
      if (playlistFolder && (await device.fs.exists(playlistFolder))) {
        try {
          const core = getPlaylistCore();
          const libraryPlaylists = core.getPlaylists();
          const expectedStems = new Set(
            libraryPlaylists
              .filter((pl) => !(useTagnavi && pl.typeName === "smart"))
              .map((pl) => devicePlaylistStem(pl.name).toLowerCase())
          );
          const orphanPaths = await findOrphanPlaylistFiles(
            device.fs,
            playlistFolder,
            expectedStems
          );
          if (orphanPaths.length > 0) {
            result.extras = [...result.extras, ...orphanPaths];
            syncOpts.progressCallback?.({
              event: "log",
              message: `${orphanPaths.length} orphan playlist(s) on device.`,
            });
            if (sweepsOrphans) {
              const { removed } = await removeExtraTracks(
                device.fs,
                orphanPaths,
                syncOpts.progressCallback,
                syncSignal
              );
              result.removed += removed;
              syncOpts.progressCallback?.({
                event: "log",
                message: `Removed ${removed} orphan playlist(s) from device.`,
              });
            }
          }
        } catch (err) {
          console.error("[ipc] Playlist orphan detection failed:", err);
        }
      }

      result.synced += playlistsWritten;

      // Phase 3: PROPAGATE — push canonical ratings back to the device.
      //
      // The loop itself lives in `sync/rating-propagate.ts` so it can be tested;
      // inline here it never was, and three silent-loss bugs lived in it until
      // issue #138. This side only reports what it did.
      try {
        // `state.kind === "ok"` and not merely a non-null `runtimeImport`:
        // `readAndIngestRuntimeData` returns a fully empty result — `idxIds`
        // included — for a device with runtime data turned off, no `.rockbox`
        // database, an unreadable one, one Rockbox is mid-update, and one that
        // has never recorded a play. Running the loop against an empty `idxIds`
        // cannot write anything, and would count every rated track as "waiting
        // for the device's database" and hand the user an instruction that
        // cannot help. Those states already printed their own message above.
        if (runtimeImport && runtimeImport.state.kind === "ok") {
          // The index positions come from this sync's own read, because a
          // "Database → Initialize Now" on the device renumbers every entry —
          // they are never cached across runs.
          // What this sync actually sent here, so a rating "waiting for the
          // device's database" can be told from one belonging to a track that was
          // never sent at all — a partial selection, or a second, smaller player.
          // Read off the same maps `runSync` copied from, after the shadow remap,
          // which keeps the library track id either way.
          const selectedTrackIds = new Set<number>();
          for (const map of [
            musicLibraryTracks,
            podcastLibraryTracks,
            audiobookLibraryTracks,
          ]) {
            for (const info of Object.values(map)) {
              const id = info.id;
              if (typeof id === "number") selectedTrackIds.add(id);
            }
          }

          const report = await propagateRatingsForDevice(
            lib.getConnection(),
            opts.deviceId,
            device,
            runtimeImport.idxIds,
            selectedTrackIds
          );

          if (report.written > 0) {
            syncOpts.progressCallback?.({
              event: "log",
              message: rebuildRepairPending
                ? `Restored ${report.written} rating(s) to the device after the rebuilt database was repaired.`
                : `Wrote ${report.written} rating(s) to the device. Restart Rockbox for them to show on screen — the values are already saved.`,
            });
          }

          // The reporter's actual complaint: an album copied this sync cannot
          // have its ratings written, because Rockbox does not know the files
          // exist until its database is updated. Saying nothing made that look
          // like ratings being dropped (issue #138).
          // Held back while the database build below is pending: when it
          // succeeds, those tracks are in the new database with their ratings,
          // and the instruction would send the user to do something already done.
          if (report.notInDeviceDb > 0) {
            pendingNotInDbCount = report.notInDeviceDb;
          }

          if (report.unavailable > 0) {
            syncOpts.progressCallback?.({
              event: "log",
              message:
                `Could not write ${report.unavailable} rating(s): the device's database is ` +
                "missing, or Rockbox is updating it. They'll be re-sent on the next sync.",
            });
          }

          if (report.failed > 0) {
            syncOpts.progressCallback?.({
              event: "log",
              message:
                `Warning: ${report.failed} rating(s) could not be written to the device's ` +
                "database. They'll be retried on the next sync.",
            });
          }
        }
      } catch (err) {
        console.error("[ipc] Rating propagation failed (non-fatal):", err);
      }

      // Rockbox database. After Phase 3 on purpose: the ratings it just wrote
      // into the old index are what the rebuild carries over, and the index
      // ids it was handed stay valid until it has finished. See
      // rockbox/tagcache-sync.ts.
      let databaseBuilt = false;
      if (buildRockboxDatabase && !syncSignal.aborted) {
        try {
          syncOpts.progressCallback?.({ event: "log", message: "Building Rockbox database…" });
          const placements = (["music", "podcast", "audiobook"] as IndexedContentType[]).map((ct) => ({
            contentFolderRel: toMountRelative(device.getContentPath(ct), device.mountPath),
            tracks: deviceIndexMaps[ct],
            destMap: buildLibraryDestMap(deviceIndexMaps[ct], ct, codecName, {
              libraryFolderPaths,
              preserveFolderStructure,
              albumGrouping,
              preloadedMtimes,
            }).destMap,
          }));
          const built = await buildDeviceTagcache(
            { fs: device.fs, mountPath: device.mountPath },
            {
              library: buildLibraryDeviceIndex(placements),
              signal: syncSignal,
              log: (message) => syncOpts.progressCallback?.({ event: "log", message }),
            }
          );
          if (built.state === "built") {
            databaseBuilt = true;
            markRatingsPropagated(lib.getConnection(), opts.deviceId, built.seededTrackIds);
            const extra: string[] = [];
            if (built.carried > 0) extra.push(`play statistics kept for ${built.carried}`);
            if (built.seededTrackIds.length > 0)
              extra.push(`${built.seededTrackIds.length} new rating(s) included`);
            if (built.omitted > 0) extra.push(`${built.omitted} file(s) left out`);
            syncOpts.progressCallback?.({
              event: "log",
              message:
                `Rockbox database ready: ${built.entries} track(s)` +
                (extra.length ? ` (${extra.join(", ")})` : "") +
                ". No Database → Update needed on the player.",
            });
            if (built.omitted > 0) {
              syncOpts.progressCallback?.({
                event: "log",
                message:
                  device.fs.capabilities.overNetwork === true
                    ? `${built.omitted} file(s) on the device are not in your library and can't be read ` +
                      "through the browser, so they are not in the database. Database → Update now on the player adds them."
                    : `${built.omitted} file(s) on the device could not be read (or have a path too long ` +
                      "for Rockbox), so they are not in the database.",
              });
            }
          } else {
            syncOpts.progressCallback?.({ event: "log", message: built.message });
          }
        } catch (err) {
          if (!isBuildCancelled(err)) {
            console.error("[ipc] Rockbox database build failed (non-fatal):", err);
            syncOpts.progressCallback?.({
              event: "log",
              message:
                `Warning: could not build the Rockbox database (${(err as Error).message}). ` +
                "The player's previous database is unchanged; run Database → Update now on it.",
            });
          }
        }
      }

      if (pendingNotInDbCount > 0 && !databaseBuilt) {
        syncOpts.progressCallback?.({
          event: "log",
          message:
            `${pendingNotInDbCount} rating(s) are waiting for the device's database — ` +
            "those tracks aren't in it yet. On the player, run Database → Update now " +
            "(or restart it with Auto Update on), then sync again. Turning on " +
            "\"Build Rockbox database\" in the Sync tab does this for you.",
        });
      }

      activeSyncAborts.delete(opts.deviceId);

      if (result.synced >= 0) {
        try {
          const device = getDevicesCore().getDeviceById(opts.deviceId);
          const prevTotal = device?.profile?.totalSyncedItems ?? 0;
          const newTotal = Math.max(0, prevTotal + result.synced - result.removed);
          getDevicesCore().updateDevice(opts.deviceId, {
            lastSyncDate: new Date().toISOString(),
            lastSyncCount: result.synced,
            totalSyncedItems: newTotal,
          });
          logActivity(
            getLibrary().getConnection(),
            "sync",
            `${device?.name ?? "Device"}: ${result.synced} synced, ${result.removed} removed`
          );
        } catch (e) {
          console.error("[ipc] Update device last sync failed:", e);
        }
      }

      if (statusEntry.background) {
        // The old folders were swapped out at the start and have been deleting
        // alongside the copy; the device is not handed back with them on it.
        syncOpts.progressCallback?.({
          event: "log",
          message: "Delete all: finishing removal of the old files…",
        });
        await statusEntry.background;
      }

      if (result.removed > 0) {
        syncOpts.progressCallback?.({
          event: "log",
          message: `Sync complete. ${result.removed} file(s) removed from device.`,
        });
      }
      syncOpts.progressCallback?.({ event: "complete", path: "", status: "complete" });

      return result;
  });

  // The `finally` is the point of the wrapper. The body above deletes its own
  // entry on the way out, but every throw — a `SyncCancelled`, a failed copy,
  // an unreadable device — skips that line, and `safe()` swallows the error
  // into an `{ error }` result. The entry then stays in the map for the life
  // of the process, so `isSyncActive(deviceId)` is permanently true and
  // `device:eject` refuses that player forever, with no user action that
  // clears it.
  bridgeHandle("sync:start", async (event, opts: SyncOptions) => {
    let outcome: unknown;
    try {
      outcome = await runStartSync(event, opts);
      const entry = statusByCall.get(event);
      if (entry?.unpluggedGaveUp) {
        // One sentence for one cable, with the numbers that say how far it got.
        const { synced, total } = entry.snapshot;
        outcome = {
          error:
            `The device disconnected and didn't come back within ` +
            `${Math.round(unplugWaitMs() / 60000)} minutes. ${synced} of ${total || "?"} ` +
            `file(s) were copied — plug it in and sync again; copied files are skipped.`,
          synced,
        };
      }
      return outcome;
    } finally {
      if (typeof opts?.deviceId === "number") activeSyncAborts.delete(opts.deviceId);
      const entry = statusByCall.get(event);
      if (entry) {
        entry.offLink?.();
        entry.snapshot.active = false;
        entry.snapshot.state = "running";
        entry.snapshot.result = outcome ?? { error: "Sync failed" };
        entry.finishedAt = Date.now();
      }
    }
  });

  bridgeHandle(
    "sync:status",
    // A tab that reloads or reconnects mid-sync calls this to pick the
    // progress display back up. Read-only, and scoped like `sync:cancel`.
    safe("sync:status", async (event, deviceId?: number) => {
      if (deviceId !== undefined && deviceId !== null && typeof deviceId !== "number") {
        return { error: "Invalid device id" };
      }
      return listSyncStatuses(event, deviceId ?? undefined);
    })
  );

  bridgeHandle(
    "sync:cancel",
    // A device id cancels that device's sync; without one every running sync
    // *this caller may cancel* is cancelled, which is what the renderer has
    // always meant by "cancel" when only one could ever be running. A web
    // caller naming a device goes through the same locality and ownership
    // checks as `sync:start`, and then `mayCancelSync()`.
    safe("sync:cancel", async (event, deviceId?: number) => {
      if (deviceId !== undefined && deviceId !== null) {
        if (typeof deviceId !== "number") return { error: "Invalid device id" };
        const running = activeSyncAborts.get(deviceId);
        if (event.sessionId !== undefined) {
          const device = getDeviceForCaller(event, deviceId);
          if (device) {
            const wrongMachine = blockWrongLocality(event, device.profile);
            if (wrongMachine) return wrongMachine;
            const notYours = blockWrongDeviceOwner(event, deviceId);
            if (notYours) return notYours;
          }
          if (running && !mayCancelSync(event, running)) {
            return { error: "That sync was started by someone else." };
          }
        }
        if (!running) return { cancelled: false };
        running.controller.abort();
        activeSyncAborts.delete(deviceId);
        return { cancelled: true };
      }

      const targets = [...activeSyncAborts.entries()].filter(([, sync]) =>
        mayCancelSync(event, sync)
      );
      for (const [id, sync] of targets) {
        sync.controller.abort();
        activeSyncAborts.delete(id);
      }
      return { cancelled: targets.length > 0 };
    })
  );

  bridgeHandle(
    "sync:getDevicePreferences",
    safe("sync:getDevicePreferences", async (_e, deviceId: number) =>
      getDeviceSyncPreferences(getLibrary().getConnection(), deviceId))
  );

  bridgeHandle(
    "sync:setOrphanWarningHidden",
    safe("sync:setOrphanWarningHidden", async (event, deviceId: number, hidden: boolean) => {
      if (!Number.isInteger(deviceId) || deviceId <= 0) return { error: "Invalid device id" };
      const device = getDevicesCore().getDeviceById(deviceId);
      if (!device) return { error: "Device not found" };
      // The ownership check alone passes for every device plugged into the
      // server, so a guest could silence the warning on the owner's player.
      const wrongAdmin = blockWrongAdmin(event, device.profile);
      if (wrongAdmin) return wrongAdmin;
      const notYours = blockWrongDeviceOwner(event, deviceId);
      if (notYours) return notYours;
      setOrphanWarningHidden(getLibrary().getConnection(), deviceId, hidden === true);
      return { ok: true };
    })
  );
}
