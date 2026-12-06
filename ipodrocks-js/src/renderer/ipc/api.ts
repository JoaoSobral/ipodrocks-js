import type {
  Track,
  LibraryFolder,
  DeviceProfile,
  AddDeviceConfig,
  UsbSnapshot,
  ScanResult,
  SyncOptions,
  SyncStatusSnapshot,
  ScanProgress,
  SyncProgress,
  Playlist,
  PlaylistTrack,
  SmartPlaylistRule,
  GenreInfo,
  ArtistInfo,
  AlbumInfo,
  AnalysisSummary,
  GeniusTypeOption,
  GeniusTypesResponse,
  GeniusGenerateOptions,
  PlaylistGenerationResult,
  ShadowLibrary,
  ShadowBuildProgress,
  SavantIntent,
  OpenRouterConfig,
  SavantKeyData,
  GenerateSavantResult,
  RatingConflict,
  RatingConflictRow,
  DeviceSyncPreferences,
  PlaybackStrategy,
  PodcastSubscription,
  PodcastEpisode,
  PodcastSearchResult,
  FeedCandidate,
  PodcastFeedPreview,
  DiskSpace,
} from "@shared/types";
import { isWebMode } from "./web-transport";

export type {
  Track,
  LibraryFolder,
  RatingConflict,
  RatingConflictRow,
  DeviceProfile,
  PodcastSubscription,
  PodcastEpisode,
  PodcastSearchResult,
  FeedCandidate,
  PodcastFeedPreview,
  AddDeviceConfig,
  ScanResult,
  SyncOptions,
  ScanProgress,
  SyncProgress,
  Playlist,
  PlaylistTrack,
  SmartPlaylistRule,
  GenreInfo,
  ArtistInfo,
  AlbumInfo,
  AnalysisSummary,
  GeniusTypeOption,
  GeniusTypesResponse,
  GeniusGenerateOptions,
  PlaylistGenerationResult,
  ShadowLibrary,
  ShadowBuildProgress,
  SavantIntent,
  OpenRouterConfig,
  SavantKeyData,
  GenerateSavantResult,
};

export interface LibraryStats {
  totalTracks: number;
  totalAlbums: number;
  totalArtists: number;
  totalSizeBytes: number;
  podcastTrackCount?: number;
  audiobookTrackCount?: number;
}

export interface TrackFilter {
  contentType?: string;
  limit?: number;
  offset?: number;
}

export interface CheckResult {
  deviceId: number;
  name: string;
  offline?: boolean;
  music: { fileCount: number; totalGb: number };
  podcasts: { fileCount: number; totalGb: number };
  audiobooks?: { fileCount: number; totalGb: number };
  playlists?: { fileCount: number; totalGb: number };
  disk: DiskSpace;
  musicSyncedWithLibrary?: number;
  musicOrphans?: number;
  musicCodecMismatch?: number;
  musicToSync?: number;
  podcastSyncedWithLibrary?: number;
  podcastOrphans?: number;
  podcastCodecMismatch?: number;
  podcastToSync?: number;
  audiobookSyncedWithLibrary?: number;
  audiobookOrphans?: number;
  audiobookCodecMismatch?: number;
  audiobookToSync?: number;
  playlistOrphans?: number;
  profileCodecName?: string;
  orphansMusicPaths?: string[];
  orphansPodcastPaths?: string[];
  orphansAudiobookPaths?: string[];
  orphansPlaylistPaths?: string[];
}

// ---------------------------------------------------------------------------
// Library
// ---------------------------------------------------------------------------

export async function getTracks(filter?: TrackFilter): Promise<Track[]> {
  return window.api.invoke("library:getTracks", filter) as Promise<Track[]>;
}

export async function getLibraryStats(): Promise<LibraryStats> {
  return window.api.invoke("library:getStats") as Promise<LibraryStats>;
}

export interface ActivityEntry {
  id: number;
  operation: string;
  detail: string | null;
  created_at: string;
}

export async function getRecentActivity(): Promise<ActivityEntry[]> {
  return window.api.invoke("activity:getRecent") as Promise<ActivityEntry[]>;
}

export async function getLibraryFolders(): Promise<LibraryFolder[]> {
  return window.api.invoke("library:getFolders") as Promise<LibraryFolder[]>;
}

export async function addLibraryFolder(
  name: string,
  path: string,
  contentType: string,
): Promise<LibraryFolder> {
  return window.api.invoke("library:addFolder", { name, path, contentType }) as Promise<LibraryFolder>;
}

export async function scanLibrary(
  folders: Array<{ name: string; path: string; contentType: string }>,
): Promise<ScanResult> {
  return window.api.invoke("library:scan", { folders }) as Promise<ScanResult>;
}

export async function scanCancel(): Promise<{ cancelled: boolean }> {
  return window.api.invoke("scan:cancel") as Promise<{ cancelled: boolean }>;
}

// ---------------------------------------------------------------------------
// App (prefs, tool availability)
// ---------------------------------------------------------------------------

export async function isMpcencAvailable(): Promise<{ available: boolean }> {
  return window.api.invoke("app:isMpcencAvailable") as Promise<{
    available: boolean;
  }>;
}

export async function getMpcRemindDisabled(): Promise<{ disabled: boolean }> {
  return window.api.invoke("app:getMpcRemindDisabled") as Promise<{
    disabled: boolean;
  }>;
}

export async function setMpcRemindDisabled(
  disabled: boolean
): Promise<void> {
  return window.api.invoke("app:setMpcRemindDisabled", disabled) as Promise<
    void
  >;
}

export async function getAppVersion(): Promise<{ version: string }> {
  return window.api.invoke("app:getVersion") as Promise<{ version: string }>;
}

export interface CheckForUpdatesResult {
  current: string;
  latest: string;
  updateAvailable: boolean;
  htmlUrl?: string;
  snoozed?: boolean;
  error?: string;
}

export async function checkForUpdates(
  opts?: { auto?: boolean }
): Promise<CheckForUpdatesResult> {
  return window.api.invoke(
    "app:checkForUpdates",
    opts
  ) as Promise<CheckForUpdatesResult>;
}

export async function setUpdateSnooze(snoozeUntil: number | null): Promise<void> {
  return window.api.invoke("app:setUpdateSnooze", snoozeUntil) as Promise<void>;
}

export interface ChangelogSectionResult {
  markdown: string | null;
  error?: string;
}

export async function fetchChangelogSection(
  version: string
): Promise<ChangelogSectionResult> {
  return window.api.invoke("app:fetchChangelogSection", { version }) as Promise<
    ChangelogSectionResult
  >;
}

export async function openExternal(url: string): Promise<void> {
  // A browser opens its own links. Round-tripping this to the host would ask
  // the *server's* default browser to open the URL — on the server's screen,
  // in the server owner's session — which the main process now refuses for
  // exactly that reason. `noopener` because the opened page must not get a
  // handle back to this one.
  if (isWebMode()) {
    window.open(url, "_blank", "noopener,noreferrer");
    return;
  }
  return window.api.invoke("app:openExternal", url) as Promise<void>;
}

// ---------------------------------------------------------------------------
// Shadow Libraries
// ---------------------------------------------------------------------------

export async function getShadowLibraries(): Promise<ShadowLibrary[]> {
  return window.api.invoke("shadow:getAll") as Promise<ShadowLibrary[]>;
}

export async function createShadowLibrary(
  name: string,
  path: string,
  codecConfigId: number,
  vbrEnabled = false,
): Promise<ShadowLibrary | { error: string }> {
  // The main-process `safe()` wrapper returns failures as data, not a
  // rejection — callers must check for `error` rather than rely on catch.
  return window.api.invoke("shadow:create", {
    name,
    path,
    codecConfigId,
    vbrEnabled,
  }) as Promise<ShadowLibrary | { error: string }>;
}

export async function deleteShadowLibrary(
  id: number,
  keepFilesOnDisk = false
): Promise<boolean> {
  return window.api.invoke("shadow:delete", id, keepFilesOnDisk) as Promise<
    boolean
  >;
}

export async function rebuildShadowLibrary(id: number): Promise<unknown> {
  return window.api.invoke("shadow:rebuild", id);
}

/**
 * One-shot cleanup of files the main library no longer accounts for. Runs
 * synchronously in main and returns what it removed.
 */
export async function pruneShadowOrphans(
  id: number
): Promise<{ deleted: number; bytesFreed: number; scanned: number }> {
  const result = (await window.api.invoke("shadow:pruneOrphans", id)) as
    | { deleted: number; bytesFreed: number; scanned: number }
    | { error: string };
  // A refusal (not the owner, or a root that overlaps the library) comes back
  // as data; the caller's catch is what shows it.
  if ("error" in result) throw new Error(result.error);
  return result;
}

/** Stop the build of `id`, or every running build when no id is given. */
export async function cancelShadowBuild(id?: number): Promise<{ cancelled: boolean }> {
  return window.api.invoke(
    "shadow:cancelBuild",
    ...(id === undefined ? [] : [id])
  ) as Promise<{
    cancelled: boolean;
  }>;
}

export async function resumeShadowBuild(id: number): Promise<unknown> {
  return window.api.invoke("shadow:resumeBuild", id);
}

export function onShadowBuildProgress(
  cb: (progress: ShadowBuildProgress) => void,
): () => void {
  return window.api.on(
    "shadow:buildProgress",
    cb as (...args: unknown[]) => void,
  );
}

// ---------------------------------------------------------------------------
// Devices
// ---------------------------------------------------------------------------

export interface DeviceModel {
  id: number;
  name: string;
  internal_value: string;
  description: string | null;
}

export interface CodecConfig {
  id: number;
  name: string;
  bitrate_value: number | null;
  quality_value: number | null;
  bits_per_sample: number | null;
  is_default: number;
  codec_name: string;
}

export async function getDevices(): Promise<DeviceProfile[]> {
  return window.api.invoke("device:list") as Promise<DeviceProfile[]>;
}

export async function addDevice(
  config: AddDeviceConfig
): Promise<DeviceProfile | { error: string }> {
  return window.api.invoke("device:add", config) as Promise<
    DeviceProfile | { error: string }
  >;
}

export interface DeviceConnectionChange {
  /** Add or change the local side (desktop app only); null drops it. */
  local?: {
    mountPath: string;
    usbVendorId?: string | null;
    usbProductId?: string | null;
    usbSerial?: string | null;
  } | null;
  /** Allow or stop using the device from a browser. */
  remote?: boolean;
}

export async function setDeviceConnections(
  deviceId: number,
  change: DeviceConnectionChange
): Promise<DeviceProfile | { error: string }> {
  return window.api.invoke("device:setConnections", deviceId, change) as Promise<
    DeviceProfile | { error: string }
  >;
}

export async function updateDevice(
  deviceId: number,
  updates: Record<string, unknown>
): Promise<DeviceProfile | { error: string }> {
  return window.api.invoke("device:update", deviceId, updates) as Promise<
    DeviceProfile | { error: string }
  >;
}

/**
 * Enumerate USB devices connected right now, for the device-identity dropdown.
 *
 * `available: false` means enumeration failed on this platform — show the user
 * that we cannot tell, rather than an empty list implying nothing is plugged in.
 */
export async function listUsbDevices(): Promise<UsbSnapshot | { error: string }> {
  return window.api.invoke("device:listUsb") as Promise<
    UsbSnapshot | { error: string }
  >;
}

export async function getDeviceModels(): Promise<DeviceModel[]> {
  return window.api.invoke("device:getModels") as Promise<DeviceModel[]>;
}

export async function getCodecConfigs(): Promise<CodecConfig[]> {
  return window.api.invoke("device:getCodecConfigs") as Promise<CodecConfig[]>;
}

export async function setDefaultDevice(deviceId: number | null): Promise<boolean> {
  return window.api.invoke("device:setDefault", deviceId) as Promise<boolean>;
}

export async function getDefaultDeviceId(): Promise<number | null> {
  return window.api.invoke("device:getDefault") as Promise<number | null>;
}

export async function getDeviceSyncedPaths(deviceId: number): Promise<string[]> {
  return window.api.invoke("device:getSyncedPaths", deviceId) as Promise<string[]>;
}

export async function checkDevice(deviceId: number): Promise<CheckResult> {
  return window.api.invoke("device:check", deviceId) as Promise<CheckResult>;
}

export async function pingDevice(deviceId: number): Promise<{ online: boolean }> {
  return window.api.invoke("device:ping", deviceId) as Promise<{ online: boolean }>;
}

export interface EjectDeviceResult {
  ejected?: boolean;
  name?: string;
  /** Present when the eject was refused or failed. `safe()` returns errors as data. */
  error?: string;
}

/**
 * Unmount and eject a device. macOS and Linux only; `ejectDisabledReason()`
 * greys the button out so this is never reached on Windows, and the main
 * process refuses it there regardless.
 */
export async function ejectDevice(deviceId: number): Promise<EjectDeviceResult> {
  return window.api.invoke("device:eject", deviceId) as Promise<EjectDeviceResult>;
}

/**
 * Why the Eject button is unavailable, or null when it is available.
 *
 * The string doubles as the hover text on the greyed-out button, so it has to
 * say which of the two conditions failed — a disabled control with no reason is
 * indistinguishable from a broken one.
 *
 * `platform` is a parameter rather than a read of `window.api` so the Windows
 * branch can be tested from any host. This is presentation only: the main
 * process re-checks the platform and that the path is a live mount before it
 * unmounts anything (`ipc/devices.ts`, `device:eject`).
 */
export function ejectDisabledReason(opts: {
  platform: NodeJS.Platform | undefined;
  /** `null` while the connection ping is still in flight. */
  online: boolean | null | undefined;
  deviceName: string;
  /** A device held in a browser: see below. */
  transport?: "local" | "web";
}): string | null {
  // A web device is plugged into the *user's* machine, and `platform` here is
  // the server's — the two are different computers, which is the whole point
  // of web mode. Nothing this app runs can unmount it.
  if (opts.transport === "web") {
    return `'${opts.deviceName}' is connected through your browser. Eject it from your computer's own file manager when the sync has finished.`;
  }
  if (opts.platform !== "darwin" && opts.platform !== "linux") {
    return "Ejecting from iPodRocks works on macOS and Linux only. On Windows, use Explorer's Safely Remove Hardware.";
  }
  // Anything but a confirmed `true` counts as offline, including the brief
  // window before the ping resolves: better a button that enables a moment late
  // than one that is briefly clickable for an unplugged device.
  if (opts.online !== true) {
    return `'${opts.deviceName}' is not connected. Plug it in to eject it.`;
  }
  return null;
}

export interface ReadRuntimeDataResult {
  imported: number;
  unmatched: number;
  newPlays: number;
  /** Why nothing was imported — null when the import succeeded. */
  reason: string | null;
  summary: AnalysisSummary;
  error?: string;
  offline?: boolean;
}

export async function readDeviceRuntimeData(
  deviceId: number
): Promise<ReadRuntimeDataResult> {
  return window.api.invoke(
    "device:readRuntimeData",
    deviceId
  ) as Promise<ReadRuntimeDataResult>;
}

export async function getGeniusSummaryFromDb(): Promise<AnalyzeResult> {
  return window.api.invoke("genius:getSummaryFromDb") as Promise<AnalyzeResult>;
}

export async function getListeningStats(
  period: import("@shared/types").ListeningStatsPeriod
): Promise<import("@shared/types").ListeningStats> {
  return window.api.invoke("genius:getListeningStats", period) as Promise<
    import("@shared/types").ListeningStats
  >;
}

export async function removeDevice(deviceId: number): Promise<void> {
  await window.api.invoke("device:remove", deviceId);
}

// ---------------------------------------------------------------------------
// Sync
// ---------------------------------------------------------------------------

export async function startSync(
  options: SyncOptions
): Promise<{ synced?: number; removed?: number; errors?: number; error?: string }> {
  return window.api.invoke("sync:start", options) as Promise<{
    synced?: number;
    removed?: number;
    errors?: number;
    error?: string;
  }>;
}

/** Cancels the sync on `deviceId`. Pass it: over the web server the bare form
 *  cancels only this login's own syncs, but naming the device says exactly
 *  which one the user pressed Cancel on. */
export async function cancelSync(deviceId?: number): Promise<void> {
  if (deviceId === undefined) await window.api.invoke("sync:cancel");
  else await window.api.invoke("sync:cancel", deviceId);
}

/**
 * Running (and recently finished) syncs this caller may see. A tab that
 * reloads or reconnects mid-sync uses it to re-join the progress display.
 */
export async function getSyncStatus(deviceId?: number): Promise<SyncStatusSnapshot[]> {
  const result = (deviceId === undefined
    ? await window.api.invoke("sync:status")
    : await window.api.invoke("sync:status", deviceId)) as SyncStatusSnapshot[] | { error: string };
  return Array.isArray(result) ? result : [];
}

export async function getDeviceSyncPreferences(
  deviceId: number
): Promise<DeviceSyncPreferences | null> {
  return window.api.invoke("sync:getDevicePreferences", deviceId) as Promise<
    DeviceSyncPreferences | null
  >;
}

/** "Do not show this warning again for this device" on the orphan-policy warning. */
export async function setOrphanWarningHidden(
  deviceId: number,
  hidden: boolean
): Promise<{ ok?: boolean; error?: string }> {
  return window.api.invoke("sync:setOrphanWarningHidden", deviceId, hidden) as Promise<{
    ok?: boolean;
    error?: string;
  }>;
}

// ---------------------------------------------------------------------------
// Playlists
// ---------------------------------------------------------------------------

export async function removeLibraryFolder(id: number): Promise<void> {
  await window.api.invoke("library:removeFolder", id);
}

/** Clear the content_hashes table (scan cache). Returns number of rows removed. */
export async function clearContentHashes(): Promise<number> {
  return window.api.invoke("library:clearContentHashes") as Promise<number>;
}

/**
 * A folder picker that does not need a screen on the host.
 *
 * Under Electron this is the native sheet, as it always was. On the headless
 * server there is no screen, so `ServerFolderPicker` registers a fallback here
 * that browses the *server's* filesystem in a modal. Doing it at this layer
 * rather than in the three panels that call `pickFolder()` is the point: none
 * of them had to learn that two kinds of picker exist.
 *
 * Note this is the *library folder* picker. The device picker is a different
 * thing entirely — the browser's own `showDirectoryPicker()`, arriving in a
 * later phase — because a device is plugged into the machine holding the
 * browser, while a library lives on the machine running the scan.
 */
type FolderPickerFallback = () => Promise<string | null>;

let folderPickerFallback: FolderPickerFallback | null = null;
let hostHasNativeDialogs: boolean | null = null;

export function setFolderPickerFallback(fn: FolderPickerFallback | null): void {
  folderPickerFallback = fn;
}

export async function pickFolder(): Promise<string | null> {
  // A browser never gets a native sheet, whatever the host can do. With the
  // desktop app hosting the server the host *does* have dialogs, and asking it
  // opened a Finder window on the server's machine while this page waited for
  // somebody standing there to click it. The main process refuses that too —
  // this is the short-circuit that keeps the round trip from happening at all.
  if (isWebMode()) {
    return folderPickerFallback ? folderPickerFallback() : null;
  }
  if (hostHasNativeDialogs === null) {
    try {
      hostHasNativeDialogs = await hasNativeDialogs();
    } catch {
      // An older host that does not answer the channel is an Electron one.
      hostHasNativeDialogs = true;
    }
  }
  if (!hostHasNativeDialogs && folderPickerFallback) {
    return folderPickerFallback();
  }
  const result = (await window.api.invoke("dialog:pickFolder")) as
    | string
    | null
    | { error: string };
  if (result && typeof result === "object" && "error" in result) return null;
  return result;
}

export async function getPlaylists(): Promise<Playlist[]> {
  return window.api.invoke("playlist:list") as Promise<Playlist[]>;
}

export async function getPlaylistTracks(playlistId: number): Promise<PlaylistTrack[]> {
  return window.api.invoke("playlist:getTracks", playlistId) as Promise<PlaylistTrack[]>;
}

export async function createPlaylist(config: {
  name: string;
  strategy: string;
  trackLimit?: number;
  rules?: SmartPlaylistRule[];
}): Promise<Playlist> {
  return window.api.invoke("playlist:create", config) as Promise<Playlist>;
}

/** Create a Classic playlist from a hand-picked, ordered list of track ids. */
export async function createClassicPlaylist(config: {
  name: string;
  trackIds: number[];
}): Promise<Playlist> {
  return window.api.invoke("playlist:createClassic", config) as Promise<Playlist>;
}

/** Replace a Classic playlist's name and tracks. `trackIds` replaces, not appends. */
export async function updateClassicPlaylist(config: {
  playlistId: number;
  name: string;
  trackIds: number[];
}): Promise<Playlist> {
  return window.api.invoke("playlist:updateClassic", config) as Promise<Playlist>;
}

export async function deletePlaylist(id: number): Promise<void> {
  await window.api.invoke("playlist:delete", id);
}

export async function getBrokenPlaylists(): Promise<{ id: number; name: string; typeName: string; missingCount: number; totalCount: number }[]> {
  return window.api.invoke("playlist:getBroken") as Promise<{ id: number; name: string; typeName: string; missingCount: number; totalCount: number }[]>;
}

export async function repairPlaylist(id: number): Promise<{ removed: number; remaining: number }> {
  return window.api.invoke("playlist:repair", id) as Promise<{ removed: number; remaining: number }>;
}

export async function rebuildPlaylist(id: number): Promise<{ rebuilt: boolean }> {
  return window.api.invoke("playlist:rebuild", id) as Promise<{ rebuilt: boolean }>;
}

export async function exportPlaylist(id: number, deviceId?: number): Promise<string> {
  return window.api.invoke("playlist:export", id, deviceId) as Promise<string>;
}

export async function getGenres(): Promise<GenreInfo[]> {
  return window.api.invoke("playlist:getGenres") as Promise<GenreInfo[]>;
}

export async function previewSmartTracks(
  rules: SmartPlaylistRule[],
  trackLimit?: number
): Promise<{ count: number; totalCount: number; affectedArtistIds: number[]; affectedGenreIds: number[]; affectedAlbumIds: number[] }> {
  return window.api.invoke("playlist:previewSmartTracks", { rules, trackLimit }) as Promise<{
    count: number;
    totalCount: number;
    affectedArtistIds: number[];
    affectedGenreIds: number[];
    affectedAlbumIds: number[];
  }>;
}

export async function getArtists(): Promise<ArtistInfo[]> {
  return window.api.invoke("playlist:getArtists") as Promise<ArtistInfo[]>;
}

export async function getAlbums(): Promise<AlbumInfo[]> {
  return window.api.invoke("playlist:getAlbums") as Promise<AlbumInfo[]>;
}

// ---------------------------------------------------------------------------
// Genius Playlists
// ---------------------------------------------------------------------------

export interface AnalyzeResult {
  summary: AnalysisSummary;
  artists: Array<{ name: string; playCount: number }>;
  error?: string;
}

export async function getGeniusTypes(): Promise<GeniusTypesResponse> {
  return window.api.invoke("genius:types") as Promise<GeniusTypesResponse>;
}

export async function generateGeniusPlaylist(
  deviceId: number | null,
  geniusType: string,
  opts: GeniusGenerateOptions
): Promise<PlaylistGenerationResult> {
  return window.api.invoke(
    "genius:generate",
    deviceId,
    geniusType,
    opts
  ) as Promise<PlaylistGenerationResult>;
}

export async function saveGeniusPlaylist(
  name: string,
  geniusType: string,
  deviceId: number | null,
  trackIds: number[],
  trackLimit: number
): Promise<Playlist> {
  return window.api.invoke(
    "genius:save",
    name,
    geniusType,
    deviceId,
    trackIds,
    trackLimit
  ) as Promise<Playlist>;
}

// ---------------------------------------------------------------------------
// Savant Playlists
// ---------------------------------------------------------------------------

export async function generateSavantPlaylist(
  intent: SavantIntent
): Promise<GenerateSavantResult | { error: string }> {
  return window.api.invoke("savant:generate", intent) as Promise<
    GenerateSavantResult | { error: string }
  >;
}

export async function checkSavantKeyData(): Promise<SavantKeyData> {
  return window.api.invoke("savant:checkKeyData") as Promise<SavantKeyData>;
}

export async function backfillSavantFeatures(opts?: {
  percent?: number;
}): Promise<{ processed: number; cancelled?: boolean }> {
  const result = (await window.api.invoke("savant:backfillFeatures", opts)) as
    | { processed: number; cancelled?: boolean }
    | { error: string };
  // A refusal (another run in progress, or not the owner) must read as an
  // error in the progress modal, not as a finished run that did nothing.
  if (result && typeof result === "object" && "error" in result) {
    throw new Error(result.error);
  }
  return result;
}

export async function cancelBackfill(): Promise<void> {
  await window.api.invoke("savant:backfillCancel");
}

export function onBackfillProgress(
  cb: (progress: import("@shared/types").BackfillProgress) => void
): () => void {
  return window.api.on("savant:backfillProgress", cb as (...args: unknown[]) => void);
}

// ---------------------------------------------------------------------------
// Lossless check
// ---------------------------------------------------------------------------

type LosslessScanResult = import("@shared/types").LosslessScanResult;
type LosslessProgress = import("@shared/types").LosslessProgress;
type LosslessReportRow = import("@shared/types").LosslessReportRow;
type LosslessVerdictT = import("@shared/types").LosslessVerdict;

/** A refusal is `{ error: string }`; a result may carry other fields beside it. */
function throwOnError<T>(result: T | { error: string }): T {
  const error = result && typeof result === "object" ? (result as { error?: unknown }).error : undefined;
  if (typeof error === "string" && error) throw new Error(error);
  return result as T;
}

/** Resolves when the whole check is done; progress arrives via `onLosslessProgress`. */
export async function startLosslessCheck(
  opts: import("@shared/types").LosslessScanOptions
): Promise<LosslessScanResult> {
  return throwOnError(
    (await window.api.invoke("lossless:scan", opts)) as LosslessScanResult | { error: string }
  );
}

export async function cancelLosslessCheck(): Promise<void> {
  throwOnError(await window.api.invoke("lossless:cancel"));
}

export async function getLosslessStatus(): Promise<{
  running: boolean;
  progress: LosslessProgress | null;
  lastResult: LosslessScanResult | null;
}> {
  return throwOnError(
    (await window.api.invoke("lossless:status")) as
      | { running: boolean; progress: LosslessProgress | null; lastResult: LosslessScanResult | null }
      | { error: string }
  );
}

export async function getLosslessReport(verdicts?: LosslessVerdictT[]): Promise<LosslessReportRow[]> {
  return throwOnError(
    (await window.api.invoke("lossless:report", verdicts ? { verdicts } : undefined)) as
      | LosslessReportRow[]
      | { error: string }
  );
}

export async function setLosslessOverride(trackIds: number[], ok: boolean): Promise<number> {
  const r = throwOnError(
    (await window.api.invoke("lossless:setOverride", { trackIds, ok })) as { changed: number } | { error: string }
  );
  return r.changed;
}

export async function clearLosslessVerdicts(trackIds?: number[]): Promise<number> {
  const r = throwOnError(
    (await window.api.invoke("lossless:clear", trackIds ? { trackIds } : undefined)) as
      | { cleared: number }
      | { error: string }
  );
  return r.cleared;
}

export async function deleteLosslessFlagged(
  trackIds: number[]
): Promise<import("@shared/types").LosslessDeleteResult> {
  return throwOnError(
    (await window.api.invoke("lossless:deleteFlagged", { trackIds })) as
      | import("@shared/types").LosslessDeleteResult
      | { error: string }
  );
}

export async function losslessHostHasTrash(): Promise<boolean> {
  const r = throwOnError(
    (await window.api.invoke("lossless:hostHasTrash")) as { hasTrash: boolean } | { error: string }
  );
  return r.hasTrash;
}

export function onLosslessProgress(cb: (progress: LosslessProgress) => void): () => void {
  return window.api.on("lossless:progress", cb as (...args: unknown[]) => void);
}

export async function startMoodChat(): Promise<
  | { sessionId: string; aiMessage: string }
  | { error: string }
> {
  return window.api.invoke("savant:chat:start") as Promise<
    | { sessionId: string; aiMessage: string }
    | { error: string }
  >;
}

export async function sendMoodChatTurn(
  sessionId: string,
  userMessage: string
): Promise<
  | { aiMessage: string; isComplete: boolean; moodSummary: string | null }
  | { error: string }
> {
  return window.api.invoke("savant:chat:turn", {
    sessionId,
    userMessage,
  }) as Promise<
    | { aiMessage: string; isComplete: boolean; moodSummary: string | null }
    | { error: string }
  >;
}

export async function skipMoodChat(sessionId: string): Promise<void> {
  return window.api.invoke("savant:chat:skip", sessionId) as Promise<void>;
}

export interface SavantPlaylistIntent {
  mood: string;
  seedArtist?: string;
  adventureLevel: "conservative" | "mixed" | "adventurous";
}

export async function startSavantPlaylistChat(): Promise<
  | { sessionId: string; aiMessage: string }
  | { error: string }
> {
  return window.api.invoke("savant:playlistChat:start") as Promise<
    | { sessionId: string; aiMessage: string }
    | { error: string }
  >;
}

export async function sendSavantPlaylistChatTurn(
  sessionId: string,
  userMessage: string
): Promise<
  | {
      aiMessage: string;
      isComplete: boolean;
      intent?: SavantPlaylistIntent;
    }
  | { error: string }
> {
  return window.api.invoke("savant:playlistChat:turn", {
    sessionId,
    userMessage,
  }) as Promise<
    | {
        aiMessage: string;
        isComplete: boolean;
        intent?: SavantPlaylistIntent;
      }
    | { error: string }
  >;
}

export async function skipSavantPlaylistChat(sessionId: string): Promise<void> {
  return window.api.invoke("savant:playlistChat:skip", sessionId) as Promise<void>;
}

export interface AssistantPendingAction {
  toolCallId: string;
  tool: string;
  args: Record<string, unknown>;
  summary: string;
}

export async function sendAssistantChat(
  userMessage: string
): Promise<
  { reply: string; playlistCreated?: string; pendingAction?: AssistantPendingAction } | { error: string }
> {
  return window.api.invoke("assistant:chat", userMessage) as Promise<
    { reply: string; playlistCreated?: string; pendingAction?: AssistantPendingAction } | { error: string }
  >;
}

export async function confirmAssistantAction(
  action: AssistantPendingAction
): Promise<{ reply: string } | { error: string }> {
  return window.api.invoke("assistant:confirmAction", action) as Promise<
    { reply: string } | { error: string }
  >;
}

export async function loadAssistantHistory(): Promise<
  Array<{ role: "user" | "assistant"; content: string }>
> {
  return window.api.invoke("assistant:history:load") as Promise<
    Array<{ role: "user" | "assistant"; content: string }>
  >;
}

export async function clearAssistantHistory(): Promise<void> {
  return window.api.invoke("assistant:history:clear") as Promise<void>;
}

// ---------------------------------------------------------------------------
// Settings (OpenRouter)
// ---------------------------------------------------------------------------

export async function getOpenRouterConfig(): Promise<OpenRouterConfig | null> {
  return window.api.invoke("settings:getOpenRouterConfig") as Promise<
    OpenRouterConfig | null
  >;
}

/** Resolves to `{ error }` when the server refuses — the `settings:*` setters
 *  are owner-only over the web, since they write server-wide prefs. */
export type SettingsWriteResult = void | { error: string };

export async function setOpenRouterConfig(
  config: OpenRouterConfig | null
): Promise<SettingsWriteResult> {
  return window.api.invoke("settings:setOpenRouterConfig", config) as Promise<
    SettingsWriteResult
  >;
}

export async function testOpenRouterConnection(config?: {
  apiKey: string;
  model: string;
} | null): Promise<{
  ok: boolean;
  error?: string;
}> {
  return window.api.invoke("settings:testOpenRouter", config) as Promise<{
    ok: boolean;
    error?: string;
  }>;
}

export interface HarmonicPrefs {
  scanHarmonicData?: boolean;
  backfillPercent?: number;
  analyzeWithEssentia?: boolean;
  analyzePercent?: number;
}

export async function getHarmonicPrefs(): Promise<HarmonicPrefs> {
  return window.api.invoke("settings:getHarmonicPrefs") as Promise<HarmonicPrefs>;
}

export async function setHarmonicPrefs(prefs: HarmonicPrefs): Promise<SettingsWriteResult> {
  return window.api.invoke("settings:setHarmonicPrefs", prefs) as Promise<SettingsWriteResult>;
}

export interface RatingPrefs {
  tagRatingAlwaysWins?: boolean;
}

export async function getRatingPrefs(): Promise<RatingPrefs> {
  return window.api.invoke("settings:getRatingPrefs") as Promise<RatingPrefs>;
}

export async function setRatingPrefs(prefs: RatingPrefs): Promise<SettingsWriteResult> {
  return window.api.invoke("settings:setRatingPrefs", prefs) as Promise<SettingsWriteResult>;
}

export interface LibraryPrefs {
  scanOnStartup: boolean;
}

export async function getLibraryPrefs(): Promise<LibraryPrefs> {
  return window.api.invoke("settings:getLibraryPrefs") as Promise<LibraryPrefs>;
}

export async function setLibraryPrefs(prefs: LibraryPrefs): Promise<SettingsWriteResult> {
  return window.api.invoke("settings:setLibraryPrefs", prefs) as Promise<SettingsWriteResult>;
}

export interface ScanReminder {
  due: boolean;
  /** ISO time of the last completed scan; null when there has never been one. */
  lastScanAt: string | null;
}

export async function getScanReminder(): Promise<ScanReminder> {
  return window.api.invoke("library:getScanReminder") as Promise<ScanReminder>;
}

export async function snoozeScanReminder(): Promise<{ ok?: boolean; error?: string }> {
  return window.api.invoke("library:snoozeScanReminder") as Promise<{ ok?: boolean; error?: string }>;
}

// ---------------------------------------------------------------------------
// Ratings
// ---------------------------------------------------------------------------

export async function setTrackRating(
  trackId: number,
  rating: number | null
): Promise<{ ok: boolean }> {
  return window.api.invoke("ratings:setTrackRating", trackId, rating) as Promise<{ ok: boolean }>;
}

export async function getRatingConflicts(): Promise<RatingConflictRow[]> {
  return window.api.invoke("ratings:getConflicts") as Promise<RatingConflictRow[]>;
}

export async function resolveRatingConflict(
  conflictId: number,
  resolution: "device_wins" | "canonical_wins" | "manual",
  manualRating?: number
): Promise<{ ok: boolean; newRating: number | null }> {
  return window.api.invoke(
    "ratings:resolveConflict",
    conflictId,
    resolution,
    manualRating
  ) as Promise<{ ok: boolean; newRating: number | null }>;
}

/**
 * Answer every open conflict the same way, optionally for one device only.
 * Returns how many were resolved.
 */
export async function resolveAllRatingConflicts(
  resolution: "device_wins" | "canonical_wins",
  deviceId?: number | null
): Promise<{ ok: boolean; resolved: number }> {
  return window.api.invoke(
    "ratings:resolveAllConflicts",
    resolution,
    deviceId ?? null
  ) as Promise<{ ok: boolean; resolved: number }>;
}

// ---------------------------------------------------------------------------
// Event subscriptions
// ---------------------------------------------------------------------------

export function onScanProgress(cb: (progress: ScanProgress) => void): () => void {
  return window.api.on("scan:progress", cb as (...args: unknown[]) => void);
}

export function onSyncProgress(cb: (progress: SyncProgress) => void): () => void {
  return window.api.on("sync:progress", cb as (...args: unknown[]) => void);
}

// ---------------------------------------------------------------------------
// Player
// ---------------------------------------------------------------------------

export type { PlaybackStrategy };

export interface PreparePlaybackResult {
  url: string;
  strategy: PlaybackStrategy;
}

export async function preparePlayback(
  track: Track,
  forceTranscode = false,
): Promise<PreparePlaybackResult> {
  return window.api.invoke(
    "player:prepare",
    track,
    forceTranscode,
  ) as Promise<PreparePlaybackResult>;
}

export async function cancelPlayback(): Promise<void> {
  await window.api.invoke("player:cancel");
}

// ---------------------------------------------------------------------------
// Auto Podcasts
// ---------------------------------------------------------------------------

export interface PodcastSettings {
  hasApiKey: boolean;
  hasApiSecret: boolean;
  autoEnabled: boolean;
  intervalMin: number;
  downloadDir: string;
  downloadDirCustom: string | null;
}

export async function podcastSearch(
  term: string
): Promise<PodcastSearchResult[] | { error: string }> {
  return window.api.invoke("podcast:search", term) as Promise<PodcastSearchResult[] | { error: string }>;
}

export async function podcastListSubs(): Promise<PodcastSubscription[]> {
  return window.api.invoke("podcast:listSubs") as Promise<PodcastSubscription[]>;
}

export async function podcastSubscribeFeed(
  feed: PodcastSearchResult
): Promise<PodcastSubscription> {
  return window.api.invoke("podcast:subscribe", feed) as Promise<PodcastSubscription>;
}

export async function podcastUnsubscribe(subId: number): Promise<void> {
  await window.api.invoke("podcast:unsubscribe", subId);
}

export async function podcastDeleteEpisodes(episodeIds: number[]): Promise<void> {
  await window.api.invoke("podcast:deleteEpisodes", episodeIds);
}

export async function podcastSetAutoCount(subId: number, count: number): Promise<void> {
  await window.api.invoke("podcast:setAutoCount", subId, count);
}

export async function podcastListEpisodes(subId: number): Promise<PodcastEpisode[]> {
  return window.api.invoke("podcast:listEpisodes", subId) as Promise<PodcastEpisode[]>;
}

export async function podcastSetManualSelection(
  subId: number,
  episodeIds: number[]
): Promise<void> {
  await window.api.invoke("podcast:setManualSelection", subId, episodeIds);
}

export async function podcastDownloadNow(
  subId: number
): Promise<{ ok: boolean } | { error: string }> {
  return window.api.invoke("podcast:downloadNow", subId) as Promise<{ ok: boolean } | { error: string }>;
}

export async function podcastSyncDeviceNow(
  deviceId: number
): Promise<{ synced: number; errors: number }> {
  return window.api.invoke("podcast:syncDeviceNow", deviceId) as Promise<{ synced: number; errors: number }>;
}

export async function podcastGetSettings(): Promise<PodcastSettings> {
  return window.api.invoke("podcast:getSettings") as Promise<PodcastSettings>;
}

export async function podcastSetSettings(payload: {
  apiKey?: string;
  apiSecret?: string;
  autoEnabled?: boolean;
  intervalMin?: number;
  downloadDir?: string | null;
}): Promise<void> {
  await window.api.invoke("podcast:setSettings", payload);
}

export async function podcastBrowseDownloadDir(): Promise<string | null> {
  return window.api.invoke("podcast:browseDownloadDir") as Promise<string | null>;
}

export async function podcastRefreshAllForNewFolder(): Promise<{ ok?: boolean; error?: string }> {
  return window.api.invoke("podcast:refreshAllForNewFolder") as Promise<{ ok?: boolean; error?: string }>;
}

export async function podcastSetDeviceAutoPodcasts(
  deviceId: number,
  enabled: boolean
): Promise<void> {
  await window.api.invoke("podcast:setDeviceAutoPodcasts", deviceId, enabled);
}

export async function podcastDiscoverFeeds(input: string): Promise<FeedCandidate[]> {
  const result = await window.api.invoke("podcast:discoverFeeds", input) as FeedCandidate[] | { error: string };
  if (result && typeof result === "object" && "error" in result) {
    throw new Error((result as { error: string }).error);
  }
  return result as FeedCandidate[];
}

export async function podcastPreviewFeed(feedUrl: string): Promise<PodcastFeedPreview | { error: string }> {
  return window.api.invoke("podcast:previewFeed", feedUrl) as Promise<PodcastFeedPreview | { error: string }>;
}

export async function podcastSubscribeByUrl(feedUrl: string): Promise<PodcastSubscription> {
  return window.api.invoke("podcast:subscribeByUrl", feedUrl) as Promise<PodcastSubscription>;
}

// ---------------------------------------------------------------------------
// Auto Audiobooks (LibriVox)
// ---------------------------------------------------------------------------

export type {
  LibrivoxSearchResult,
  AudiobookSubscription,
  AudiobookChapter,
} from "@shared/types";

export async function audiobookSearch(
  term: string
): Promise<import("@shared/types").LibrivoxSearchResult[]> {
  return window.api.invoke("audiobook:search", term) as Promise<import("@shared/types").LibrivoxSearchResult[]>;
}

export async function audiobookListSubs(): Promise<import("@shared/types").AudiobookSubscription[]> {
  return window.api.invoke("audiobook:listSubs") as Promise<import("@shared/types").AudiobookSubscription[]>;
}

export async function audiobookSubscribe(
  result: import("@shared/types").LibrivoxSearchResult
): Promise<import("@shared/types").AudiobookSubscription> {
  return window.api.invoke("audiobook:subscribe", result) as Promise<import("@shared/types").AudiobookSubscription>;
}

export async function audiobookUnsubscribe(subId: number): Promise<void> {
  await window.api.invoke("audiobook:unsubscribe", subId);
}

export async function audiobookListChapters(
  subId: number
): Promise<import("@shared/types").AudiobookChapter[]> {
  return window.api.invoke("audiobook:listChapters", subId) as Promise<import("@shared/types").AudiobookChapter[]>;
}

export async function audiobookRefreshCover(
  subId: number
): Promise<import("@shared/types").AudiobookSubscription | null> {
  return window.api.invoke("audiobook:refreshCover", subId) as Promise<import("@shared/types").AudiobookSubscription | null>;
}

export async function audiobookSearchCoverCandidates(
  subId: number
): Promise<import("@shared/types").CoverCandidate[]> {
  return window.api.invoke("audiobook:searchCoverCandidates", subId) as Promise<import("@shared/types").CoverCandidate[]>;
}

export async function audiobookSetCoverFromUrl(
  subId: number,
  url: string
): Promise<import("@shared/types").AudiobookSubscription | null> {
  return window.api.invoke("audiobook:setCoverFromUrl", subId, url) as Promise<import("@shared/types").AudiobookSubscription | null>;
}

// ---------------------------------------------------------------------------
// Web server + server-side folder browsing
// ---------------------------------------------------------------------------

export interface WebServerPrefs {
  enabled?: boolean;
  host?: string;
  port?: number;
  publicUrl?: string;
  trustedProxies?: string[];
  allowedOrigins?: string[];
  tls?: { certPath: string; keyPath: string } | null;
}

export interface WebServerStatus {
  running: boolean;
  url: string | null;
  port: number | null;
  host: string | null;
  /** Non-null only while nobody has claimed ownership of the server. */
  claimToken: string | null;
  identityCount: number;
  providers: string[];
  tls: boolean;
  publicUrl: string | null;
  lastError: string | null;
  prefs: WebServerPrefs;
}

/**
 * Every `server:*` channel is owner-only, so each of these can come back as
 * `{ error }` for a signed-in guest. They are typed as a union rather than
 * thrown, because the Web Server card's answer to "you are not the owner" is a
 * sentence, not an error state — and a card that throws on mount would take
 * the whole Settings modal with it.
 */
export type WebServerResult<T> = T | { error: string };

export function isWebServerDenied<T>(
  result: WebServerResult<T>
): result is { error: string } {
  return (
    typeof result === "object" && result !== null && "error" in result
  );
}

export async function getWebServerStatus(): Promise<
  WebServerResult<WebServerStatus>
> {
  return window.api.invoke("server:getStatus") as Promise<
    WebServerResult<WebServerStatus>
  >;
}

export async function setWebServerConfig(
  prefs: WebServerPrefs
): Promise<WebServerResult<{ prefs: WebServerPrefs }>> {
  return window.api.invoke("server:setConfig", prefs) as Promise<
    WebServerResult<{ prefs: WebServerPrefs }>
  >;
}

export async function startWebServer(): Promise<
  WebServerResult<WebServerStatus>
> {
  return window.api.invoke("server:start") as Promise<
    WebServerResult<WebServerStatus>
  >;
}

export async function stopWebServer(): Promise<
  WebServerResult<WebServerStatus>
> {
  return window.api.invoke("server:stop") as Promise<
    WebServerResult<WebServerStatus>
  >;
}

// ---------------------------------------------------------------------------
// Who can sign in: the allowlist, linked sign-in methods, access requests
// ---------------------------------------------------------------------------

export interface SignInLink {
  id: number;
  identityId: number;
  provider: string;
  subject: string;
  email: string | null;
  displayName: string | null;
  createdAt: string;
  lastLoginAt: string | null;
}

export interface ServerIdentity {
  id: number;
  provider: string;
  subject: string;
  email: string | null;
  displayName: string | null;
  isOwner: boolean;
  links: SignInLink[];
}

export interface AccessRequest {
  id: number;
  provider: string;
  subject: string;
  email: string | null;
  emailVerified: boolean;
  displayName: string | null;
  firstSeenAt: number;
  lastSeenAt: number;
  attempts: number;
}

/** Owner only, like every `server:*` channel. */
export async function listServerIdentities(): Promise<
  WebServerResult<{ identities: ServerIdentity[] }>
> {
  return window.api.invoke("server:listIdentities") as Promise<
    WebServerResult<{ identities: ServerIdentity[] }>
  >;
}

export async function revokeServerIdentity(
  identityId: number
): Promise<WebServerResult<{ ok: true; sessionsRevoked: number }>> {
  return window.api.invoke("server:revokeIdentity", identityId) as Promise<
    WebServerResult<{ ok: true; sessionsRevoked: number }>
  >;
}

/** Adds a local username + password account. Owner only. */
export async function allowServerLocalAccount(
  username: string,
  password: string
): Promise<WebServerResult<{ ok: true; identity: ServerIdentity }>> {
  return window.api.invoke("server:allowIdentity", {
    provider: "local",
    subject: username,
    password,
  }) as Promise<WebServerResult<{ ok: true; identity: ServerIdentity }>>;
}

/** Sets a local account's password and signs its other browsers out. Owner
 *  only — a user changing their *own* goes through `changeMyPassword`. */
export async function setServerPassword(
  identityId: number,
  password: string
): Promise<WebServerResult<{ ok: true; signedOut: number }>> {
  return window.api.invoke("server:setPassword", { identityId, password }) as Promise<
    WebServerResult<{ ok: true; signedOut: number }>
  >;
}

/** Creates the owner from the desktop window while nobody has claimed the
 *  server. Refused to a web client, which claims with the token instead. */
export async function claimServerOwner(
  username: string,
  password: string
): Promise<WebServerResult<{ ok: true; identity: ServerIdentity }>> {
  return window.api.invoke("server:claimOwner", { username, password }) as Promise<
    WebServerResult<{ ok: true; identity: ServerIdentity }>
  >;
}

export async function removeServerLink(
  linkId: number
): Promise<WebServerResult<{ ok: true }>> {
  return window.api.invoke("server:removeLink", linkId) as Promise<
    WebServerResult<{ ok: true }>
  >;
}

export async function listAccessRequests(): Promise<
  WebServerResult<{ requests: AccessRequest[] }>
> {
  return window.api.invoke("server:listAccessRequests") as Promise<
    WebServerResult<{ requests: AccessRequest[] }>
  >;
}

export async function approveAccessRequest(
  requestId: number
): Promise<WebServerResult<{ ok: true; identity: ServerIdentity }>> {
  return window.api.invoke("server:approveAccessRequest", requestId) as Promise<
    WebServerResult<{ ok: true; identity: ServerIdentity }>
  >;
}

export async function dismissAccessRequest(
  requestId: number
): Promise<WebServerResult<{ ok: true }>> {
  return window.api.invoke("server:dismissAccessRequest", requestId) as Promise<
    WebServerResult<{ ok: true }>
  >;
}

/**
 * The signed-in user's *own* sign-in methods. These go over the auth routes
 * rather than `/api/invoke`, because every `server:*` channel is owner-only and
 * a guest manages their own links too. Web mode only — the OAuth round trip
 * needs the public origin, which the desktop window is not on.
 */
async function authJson<T>(path: string, init?: RequestInit): Promise<WebServerResult<T>> {
  const res = await fetch(`/api/auth${path}`, {
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
    ...init,
  });
  const body = (await res.json().catch(() => ({}))) as T | { error?: string };
  if (!res.ok) {
    const error = (body as { error?: string }).error;
    return { error: error ?? `HTTP ${res.status}` };
  }
  return body as T;
}

export function listMySignInLinks(): Promise<WebServerResult<{ links: SignInLink[] }>> {
  return authJson("/links");
}

export function removeMySignInLink(linkId: number): Promise<WebServerResult<{ ok: true }>> {
  return authJson(`/links/${linkId}`, { method: "DELETE" });
}

/** Changes the signed-in local account's own password. Web mode only. */
export function changeMyPassword(
  currentPassword: string,
  newPassword: string
): Promise<WebServerResult<{ ok: true; signedOut: number }>> {
  return authJson("/local/password", {
    method: "POST",
    body: JSON.stringify({ currentPassword, newPassword }),
  });
}

/** Marks the session and returns the provider start URL to navigate to. */
export function startSignInLink(provider: string): Promise<WebServerResult<{ url: string }>> {
  return authJson(`/link/${encodeURIComponent(provider)}`, { method: "POST" });
}

export interface DirectoryEntry {
  name: string;
  path: string;
}

export interface DirectoryListing {
  path: string;
  parent: string | null;
  entries: DirectoryEntry[];
  roots: DirectoryEntry[];
  error?: string;
}

/** Whether this host can show a native folder sheet. False on the headless
 *  server, where `pickFolder()` is answered by `listDirectory` instead. */
export async function hasNativeDialogs(): Promise<boolean> {
  const res = (await window.api.invoke("app:hasNativeDialogs")) as {
    available?: boolean;
  };
  return res?.available === true;
}

/** Lists directories **on the server**. This is the library-folder picker, not
 *  the device picker — a library genuinely lives on the machine running the
 *  scan, which in web mode is not the machine running the browser. */
export async function listServerDirectory(
  path?: string | null
): Promise<DirectoryListing> {
  return window.api.invoke("app:listDirectory", path ?? null) as Promise<DirectoryListing>;
}

export interface DevLogEntry {
  seq: number;
  at: number;
  scope: string;
  message: string;
}

/** True only when the server runs with the developer log on *and* the caller
 *  is its owner — the console renders nothing otherwise. */
export async function getDevLogStatus(): Promise<boolean> {
  try {
    const r = (await window.api.invoke("app:devLog:status")) as { enabled?: boolean } | null;
    return r?.enabled === true;
  } catch {
    return false;
  }
}

export async function readDevLog(
  afterSeq: number
): Promise<{ enabled: boolean; entries: DevLogEntry[]; lastSeq: number } | { error: string }> {
  return window.api.invoke("app:devLog:read", afterSeq) as Promise<
    { enabled: boolean; entries: DevLogEntry[]; lastSeq: number } | { error: string }
  >;
}

export async function clearDevLog(): Promise<void> {
  await window.api.invoke("app:devLog:clear");
}

// ---------------------------------------------------------------------------
// Library sharing (owner) and remote libraries — web mode only
// ---------------------------------------------------------------------------

export type Denied = { error: string };

export function isDenied<T>(r: T | Denied): r is Denied {
  return typeof r === "object" && r !== null && "error" in r;
}

export interface LibraryShare {
  id: string;
  label: string;
  allowDownload: boolean;
  byteBudgetDaily: number | null;
  maxStreams: number;
  scope: { folderIds: number[]; playlistIds: number[] };
  status: "pending" | "expired" | "active" | "revoked";
  inviteExpiresAt: number | null;
  peerName: string | null;
  peerFingerprint: string | null;
  acceptedAt: number | null;
  revokedAt: number | null;
  lastSeenAt: number | null;
  bytesServed: number;
  createdAt: number;
}

export interface ShareInput {
  label: string;
  folderIds: number[];
  playlistIds: number[];
  allowDownload: boolean;
  byteBudgetDaily: number | null;
  maxStreams?: number;
}

export async function listShares(): Promise<{ shares: LibraryShare[] } | Denied> {
  return window.api.invoke("share:list") as Promise<{ shares: LibraryShare[] } | Denied>;
}

export async function createShare(
  input: ShareInput
): Promise<{ share: LibraryShare; inviteLink: string } | Denied> {
  return window.api.invoke("share:create", input) as Promise<
    { share: LibraryShare; inviteLink: string } | Denied
  >;
}

export async function revokeShare(id: string): Promise<{ ok: true } | Denied> {
  return window.api.invoke("share:revoke", id) as Promise<{ ok: true } | Denied>;
}

export async function deleteShare(id: string): Promise<{ ok: true } | Denied> {
  return window.api.invoke("share:delete", id) as Promise<{ ok: true } | Denied>;
}

export interface RemoteLibrary {
  id: number;
  name: string;
  peerOrigin: string;
  lan: boolean;
  allowDownload: boolean;
  status: "active" | "offline" | "revoked" | "error";
  lastError: string | null;
  trackCount: number;
  totalBytes: number;
  cachedCount: number;
  sharerFingerprint: string;
  lastSyncedAt: number | null;
  createdAt: number;
  /** The "Keep offline" batch downloading right now, if any. */
  offlineJob?: { total: number; done: number; failed: number } | null;
}

export interface KeepOfflineResult {
  downloaded: number;
  failed: number;
  errors: string[];
  /** Stopped early by Cancel, or by the library being removed. */
  cancelled?: boolean;
  /** Not an error, e.g. "the next scan will pick the files up". */
  note?: string;
}

export interface RemoteTrack {
  id: number;
  remoteLibraryId: number;
  ref: string;
  title: string | null;
  artist: string | null;
  album: string | null;
  albumArtist: string | null;
  genre: string | null;
  trackNumber: number | null;
  discNumber: number | null;
  year: number | null;
  duration: number | null;
  fileSize: number | null;
  codec: string | null;
  cached: boolean;
  localDuplicate: boolean;
}

export async function listRemoteLibraries(): Promise<{ libraries: RemoteLibrary[] } | Denied> {
  return window.api.invoke("remote:list") as Promise<{ libraries: RemoteLibrary[] } | Denied>;
}

export async function addRemoteLibrary(input: {
  inviteLink: string;
  name?: string;
  lan: boolean;
  cfClientId?: string;
  cfClientSecret?: string;
}): Promise<{ library: RemoteLibrary; warning?: string } | Denied> {
  return window.api.invoke("remote:add", input) as Promise<
    { library: RemoteLibrary; warning?: string } | Denied
  >;
}

export async function removeRemoteLibrary(id: number): Promise<{ ok: true } | Denied> {
  return window.api.invoke("remote:remove", id) as Promise<{ ok: true } | Denied>;
}

export async function refreshRemoteLibrary(
  id: number
): Promise<{ ok: true; trackCount: number } | Denied> {
  return window.api.invoke("remote:refresh", id) as Promise<{ ok: true; trackCount: number } | Denied>;
}

export async function listRemoteTracks(
  id: number,
  opts: { search?: string; offset?: number; limit?: number; hideLocalDuplicates?: boolean }
): Promise<{ total: number; tracks: RemoteTrack[] } | Denied> {
  return window.api.invoke("remote:tracks", id, opts) as Promise<
    { total: number; tracks: RemoteTrack[] } | Denied
  >;
}

export async function keepRemoteOffline(
  id: number,
  trackIds: number[]
): Promise<KeepOfflineResult | Denied> {
  return window.api.invoke("remote:keepOffline", id, trackIds) as Promise<KeepOfflineResult | Denied>;
}

/** Stops the keep-offline download running for one remote library. */
export async function cancelRemoteKeep(id: number): Promise<{ cancelled: boolean } | Denied> {
  return window.api.invoke("remote:cancelKeep", id) as Promise<{ cancelled: boolean } | Denied>;
}

export async function evictRemoteOffline(
  id: number,
  trackIds: number[]
): Promise<{ removed: number } | Denied> {
  return window.api.invoke("remote:evict", id, trackIds) as Promise<{ removed: number } | Denied>;
}

export async function remoteStreamUrl(remoteTrackId: number): Promise<{ url: string } | Denied> {
  return window.api.invoke("remote:streamUrl", remoteTrackId) as Promise<{ url: string } | Denied>;
}
