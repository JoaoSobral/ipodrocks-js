export interface Track {
  id: number;
  path: string;
  filename: string;
  title: string;
  artist: string;
  /**
   * Issue #113: the album-artist tag (falls back to `artist` when untagged).
   * Grouping albums on this keeps compilations as one album instead of one per
   * track artist.
   */
  albumArtist: string;
  album: string;
  genre: string;
  codec: string;
  duration: number;
  bitrate: number;
  bitsPerSample: number;
  fileSize: number;
  contentType: string;
  libraryFolderId: number;
  fileHash: string;
  metadataHash: string;
  trackNumber: number;
  discNumber: number;
  playCount: number;
  /** Canonical rating 0–10 (Rockbox scale). NULL = never observed. 0 = explicitly unrated. */
  rating: number | null;
  /** ID of the device that last changed this rating, or null if set from the library UI. */
  ratingSourceDeviceId: number | null;
  /** ISO timestamp of the last canonical rating change. */
  ratingUpdatedAt: string | null;
  /** Monotonically-incrementing Lamport counter — used as a tiebreaker in 3-way merge. */
  ratingVersion: number;
  /** Lossless check verdict (what the audio shows, not where it came from); null = never checked. */
  losslessVerdict?: LosslessVerdict | null;
  losslessConfidence?: number | null;
  losslessCutoffHz?: number | null;
  losslessSource?: string | null;
  /** The user overruled the verdict ("Mark as OK"); re-checks leave the track alone. */
  losslessOverride?: boolean;
  /**
   * Year, composer, comment and grouping tags. Only the Rockbox database the
   * sync writes reads them; null when untagged or not yet backfilled.
   */
  year?: number | null;
  composer?: string | null;
  comment?: string | null;
  grouping?: string | null;
}

/**
 * Lossless check — see `src/main/lossless/spectral-verdict.ts`. A verdict says
 * what the audio shows (a lossy encoder's cutoff), never that a file or its
 * seller is fake.
 */
export type LosslessVerdict =
  | "genuine"
  | "possibly_lossy"
  | "lossy"
  | "lossy_strong"
  | "upsampled"
  | "inconclusive";

export const LOSSLESS_VERDICT_LABELS: Record<LosslessVerdict, string> = {
  genuine: "Genuine",
  possibly_lossy: "Possibly lossy-sourced",
  lossy: "Lossy-sourced",
  lossy_strong: "Lossy-sourced (strong)",
  upsampled: "Upsampled (not true hi-res)",
  inconclusive: "Inconclusive",
};

/** Verdicts that may be offered for deletion — never genuine/inconclusive. */
export const LOSSLESS_FLAGGED_VERDICTS: readonly LosslessVerdict[] = [
  "lossy_strong",
  "lossy",
  "upsampled",
  "possibly_lossy",
];

export interface LosslessScanOptions {
  /** "unchecked" skips tracks that already have a verdict. */
  scope: "unchecked" | "all";
  /** Run the deep pass on light-pass suspects (default true). */
  deep?: boolean;
}

export interface LosslessProgress {
  phase: "light" | "deep" | "complete" | "cancelled" | "error";
  processed: number;
  total: number;
  /** Suspects found so far by the light pass. */
  suspects: number;
  path?: string;
  verdict?: LosslessVerdict;
  message?: string;
}

export interface LosslessReportRow {
  trackId: number;
  title: string;
  artist: string;
  album: string;
  path: string;
  codec: string;
  verdict: LosslessVerdict;
  confidence: number | null;
  cutoffHz: number | null;
  source: string | null;
  stage: "light" | "deep" | null;
  /** Wall height (dB), depth below reference (dB), share of frames empty above the cutoff. */
  cliffDb: number | null;
  depthDb: number | null;
  emptyShare: number | null;
  override: boolean;
  checkedAt: string | null;
}

export interface LosslessScanResult {
  checked: number;
  deepChecked: number;
  counts: Partial<Record<LosslessVerdict, number>>;
  cancelled: boolean;
  /** Set when Essentia could not run at all. */
  error?: string;
}

export interface LosslessDeleteResult {
  deleted: number;
  trashed: number;
  permanent: number;
  failed: { trackId: number; path: string; error: string }[];
}

export type DeviceRatingChange = {
  trackId: number;
  baseline: number | null;
  current: number;
  kind: 'first_observation' | 'device_edit';
};

export type MergeOutcome =
  | { action: 'noop'; value: number | null }
  | { action: 'adopt_device'; value: number }
  | { action: 'propagate_lib'; value: number }
  | { action: 'converged'; value: number }
  | { action: 'conflict'; canonical: number | null; deviceProposed: number };

export interface RatingConflict {
  id: number;
  trackId: number;
  deviceId: number;
  reportedRating: number;
  baselineRating: number | null;
  canonicalRating: number | null;
  reportedAt: string;
  resolvedAt: string | null;
  resolution: 'device_wins' | 'canonical_wins' | 'manual' | 'dismissed' | null;
}

/** Row returned by the ratings:getConflicts IPC handler — snake_case from SQLite + display JOIN fields. */
export interface RatingConflictRow {
  id: number;
  track_id: number;
  device_id: number;
  reported_rating: number;
  baseline_rating: number | null;
  canonical_rating: number | null;
  reported_at: string;
  resolved_at: string | null;
  resolution: 'device_wins' | 'canonical_wins' | 'manual' | 'dismissed' | null;
  title: string;
  path: string;
  artist: string;
  device_name: string;
}

export interface Device {
  id: number;
  name: string;
  mountPath: string;
  musicFolder: string;
  podcastFolder: string;
  audiobookFolder: string;
  playlistFolder: string;
  modelId: number | null;
  defaultCodecConfigId: number | null;
}

/**
 * Where a device's files actually live.
 *
 * `local` is a folder on the machine running the sync — a mounted iPod, or a
 * dev-mode directory. `web` is a folder the user picked in their own browser,
 * reached over the device RPC; its `mountPath` is a synthetic root
 * (`/ipodrocks-web/<id>`) that exists on no filesystem.
 */
export type DeviceTransport = "local" | "web";

/**
 * Which machines can reach a device, derived from `transport` and
 * `remoteEnabled`:
 *
 * - `local` — only the machine running the sync engine (mount path, USB);
 * - `remote` — only the browser holding its folder (`transport: "web"`);
 * - `hybrid` — both. Stored as `transport: "local"` plus `remoteEnabled`, so
 *   everything server-side (the podcast scheduler, auto-audiobooks) keeps
 *   treating it as the server's own device. Each client uses the side it can
 *   reach — see `deviceForClient()` in `src/main/devices/device-view.ts`.
 *   A hybrid device always has a USB identity.
 */
export type DeviceConnection = "local" | "remote" | "hybrid";

export interface DeviceProfile extends Device {
  /**
   * Local, or held open in a browser tab. Set once when the device is added
   * and never updatable: see `ALLOWED_UPDATE_FIELDS` in `devices-core.ts`,
   * which deliberately omits it so a `device:update` cannot turn a real mount
   * into a web device (or the reverse) and point the sync at the wrong
   * filesystem.
   */
  transport: DeviceTransport;
  /**
   * A local device that a browser may also hold (a hybrid device). Like
   * `transport`, never written by `device:update`; only `device:setConnections`
   * changes it.
   */
  remoteEnabled: boolean;
  /** Derived from `transport` + `remoteEnabled`. */
  connection: DeviceConnection;
  description: string | null;
  lastSyncDate: string | null;
  totalSyncedItems: number;
  lastSyncCount: number;
  defaultTransferModeId: number;
  overrideBitrate: number | null;
  overrideQuality: number | null;
  overrideBits: number | null;
  partialSyncEnabled: boolean;
  sourceLibraryType: "primary" | "shadow";
  shadowLibraryId: number | null;
  transferModeName: string | null;
  codecConfigName: string | null;
  codecConfigBitrate: number | null;
  codecConfigQuality: number | null;
  codecConfigBits: number | null;
  codecName: string | null;
  modelName: string | null;
  modelInternalValue: string | null;
  /**
   * Do not import Rockbox's play history from this device.
   *
   * Stored in the legacy `skip_playback_log` column: the setting means the same
   * thing it always did, only the source it governs changed from playback.log
   * to Rockbox's runtime data.
   */
  skipRuntimeData?: boolean;
  skipAlbumArtwork?: boolean;
  /** Max dimension (px) for the Rockbox cover.jpg generated on sync. */
  artworkMaxDimension?: number;
  /**
   * A remote device's capacity in GB (1024^3), entered by the user because a
   * browser cannot read a disk's size. Null when unset; unused on a local
   * device, whose real figures come from the filesystem.
   */
  capacityGb?: number | null;
  /**
   * Files written to the device at once (1-4). Null means the transport's
   * default: 1 for a remote device, 4 for a local one. See
   * `effectiveParallelCopies()`.
   */
  maxParallelCopies?: number | null;
  rockboxSmartPlaylists?: boolean;
  devMode?: boolean;
  autoPodcastsEnabled?: boolean;
  /** When true, lossy transcodes for this device use variable-bitrate (VBR). */
  vbrEnabled?: boolean;
  /**
   * Optional USB hardware identity. When set, this device is matched by the
   * physical USB unit rather than by mount path alone. All three move together:
   * either every field is set, or none is.
   */
  /** Lowercase 4-digit hex vendor id, e.g. "05ac". */
  usbVendorId?: string | null;
  /** Lowercase 4-digit hex product id, e.g. "1261". */
  usbProductId?: string | null;
  /** Empty string when the device reports no serial (identity is model-level). */
  usbSerial?: string | null;
}

export type ContentType = "music" | "podcast" | "audiobook" | "playlist";

export interface DeviceTrackInfo {
  filename: string;
  fileSize: number;
  exists: boolean;
  /** Modification time in ms (from stat.mtimeMs), if available. */
  mtimeMs?: number;
}

export interface DiskSpace {
  totalBytes: number;
  freeBytes: number;
  totalGb: number;
  freeGb: number;
  /** Bytes in use. Measured by summing the device's files when the
   *  filesystem cannot say (`source` is not "filesystem"). */
  usedBytes?: number;
  usedGb?: number;
  /**
   * Where the figures came from:
   * - `filesystem`: the OS reported total and free (a local mount).
   * - `estimated`: used is measured, total is the user-entered capacity.
   * - `used-only`: used is measured; capacity unknown, so total/free are 0.
   */
  source?: "filesystem" | "estimated" | "used-only";
}

export interface ContentStats {
  fileCount: number;
  totalGb: number;
}

export interface AddDeviceConfig {
  name: string;
  /**
   * Omitted for a web device — the synthetic root cannot be known until the
   * row has an id, so `addDevice` fills it in.
   */
  mountPath?: string;
  transport?: DeviceTransport;
  /**
   * `"<provider>:<subject>"` of the web identity that may attach this device.
   *
   * **Set by the `device:add` handler from the calling session, never by the
   * client** — it is the whole point of the field that a browser cannot name
   * whose device this is. Ignored unless `transport === "web"`.
   */
  webOwnerSubject?: string | null;
  defaultCodecConfigId?: number | null;
  musicFolder?: string;
  podcastFolder?: string;
  audiobookFolder?: string;
  playlistFolder?: string;
  description?: string | null;
  modelId?: number | null;
  sourceLibraryType?: "primary" | "shadow";
  shadowLibraryId?: number | null;
  /** See DeviceProfile.skipRuntimeData. */
  skipRuntimeData?: boolean;
  rockboxSmartPlaylists?: boolean;
  devMode?: boolean;
  vbrEnabled?: boolean;
  skipAlbumArtwork?: boolean;
  artworkMaxDimension?: number;
  /** See DeviceProfile.capacityGb. Null clears it. */
  capacityGb?: number | null;
  /** See DeviceProfile.maxParallelCopies. Null means the default. */
  maxParallelCopies?: number | null;
  /**
   * Optional USB hardware identity. When set, this device is matched by the
   * physical USB unit rather than by mount path alone. All three move together:
   * either every field is set, or none is.
   */
  /** Lowercase 4-digit hex vendor id, e.g. "05ac". */
  usbVendorId?: string | null;
  /** Lowercase 4-digit hex product id, e.g. "1261". */
  usbProductId?: string | null;
  /** Empty string when the device reports no serial (identity is model-level). */
  usbSerial?: string | null;
}

/** A USB device currently connected to the machine. */
export interface UsbDeviceInfo {
  vendorId: string;
  productId: string;
  /** Empty when the device reports no serial. */
  serial: string;
  productName: string;
  vendorName: string;
  isStorage: boolean;
  /** Set when the VID:PID is a recognized iPod model, else null. */
  ipodModel: string | null;
}

/**
 * `available: false` means USB enumeration failed on this platform, which is
 * distinct from "no devices are connected".
 */
export interface UsbSnapshot {
  available: boolean;
  devices: UsbDeviceInfo[];
}

export interface LibraryFolder {
  id: number;
  name: string;
  path: string;
  contentType: string;
}

export interface Playlist {
  id: number;
  name: string;
  description: string;
  typeName: string;
  trackCount: number;
  createdAt: string;
  updatedAt: string;
}

/**
 * Hard cap on how many tracks a Classic (hand-picked) playlist may hold.
 * Shared so the picker UI, the IPC layer, and the core all agree.
 */
export const CLASSIC_PLAYLIST_MAX_TRACKS = 500;

/** Outcome of a {@link PlaylistCore.reconcileAllPlaylists} pass. */
export interface PlaylistReconcileSummary {
  /** Orphaned playlist_items rows removed (tracks no longer in the library). */
  prunedItems: number;
  /** Playlists that lost at least one track. */
  prunedPlaylists: number;
  /** Smart playlists re-resolved from their rules. */
  rebuiltSmart: number;
}

export interface PlaylistTrack {
  id: number;
  path: string;
  filename: string;
  title: string;
  artist: string;
  /** Issue #113: album artist (falls back to `artist`), so M3U device paths
   * match the folder layout the sync actually writes. */
  albumArtist: string;
  album: string;
  genre: string;
  duration: number;
  libraryFolderId?: number;
  playCount?: number;
  totalPlaytime?: number;
  avgPlaytime?: number;
  avgCompletionRate?: number;
  completionRate?: number;
  rediscoveryScore?: number;
  forgottenGemScore?: number;
  rating?: number | null;
}

export interface SmartPlaylistRule {
  id?: number;
  ruleType: string;
  targetId: number | null;
  targetLabel: string;
}

export interface GeniusPlaylistConfig {
  id: number;
  geniusType: string;
  deviceId: number | null;
  trackLimit: number;
  lastGeneratedAt: string | null;
}

export interface PlaylistGenerationResult {
  playlistName: string;
  criteria: string;
  tracks: PlaylistTrack[];
  generatedAt: string;
  type: "smart" | "genius";
  subtype: string;
}

export interface ArtistInfo {
  id: number;
  name: string;
  trackCount: number;
}

export interface AlbumInfo {
  id: number;
  title: string;
  artist: string;
  artistId: number;
  trackCount: number;
}

export interface GenreInfo {
  id: number;
  name: string;
  trackCount: number;
}

export interface GeniusTypeOption {
  value: string;
  label: string;
  description: string;
  icon: string;
  /**
   * Whether this type needs Rockbox's runtime counters. Types that read only
   * library metadata — ratings, or the absence of any play — work on a library
   * that has never been near a device, so they are never gated.
   */
  requiresRuntimeData?: boolean;
  /**
   * Whether this type can currently produce a meaningful result. When false
   * the UI shows it disabled with ``unavailableReason`` instead of hiding it.
   */
  available?: boolean;
  /** Why the type is unavailable. Set only when ``available`` is false. */
  unavailableReason?: string;
}

/** Response for the ``genius:types`` channel. */
export interface GeniusTypesResponse {
  types: GeniusTypeOption[];
  /** Tracks with at least one play recorded by Rockbox. */
  tracksWithPlays: number;
  /** Total plays across the library. */
  totalPlays: number;
  /** Devices that have contributed runtime data. */
  deviceCount: number;
}

// -- Genius / Rockbox runtime data types ----------------------------------

export interface AnalysisSummary {
  totalPlays: number;
  matchedPlays: number;
  unmatchedPlays: number;
  dateRange: { first: string; last: string };
  topArtist: { name: string; playCount: number } | null;
  topAlbum: { name: string; artist: string; playCount: number } | null;
  uniqueTracks: number;
  uniqueArtists: number;
}

export type ListeningStatsPeriod = "all" | "year" | "month";

export interface ListeningStats {
  period: ListeningStatsPeriod;
  totalPlays: number;
  totalListeningTimeMs: number;
  uniqueTracksPlayed: number;
  topTracks: { trackId: number; title: string; artist: string; playCount: number }[];
  topArtists: { name: string; playCount: number }[];
  topGenre: { name: string; playCount: number } | null;
  /**
   * Every play in the library, ignoring the period.
   *
   * Lets a zero result be told apart from "nothing recorded at all". Rockbox
   * dates no plays, so ``year`` and ``month`` can only count what iPodRocks has
   * observed since it started watching — a library full of plays can still
   * report zero for this month, and the caller needs to say so rather than
   * claim there is no listening data.
   */
  totalLibraryPlays: number;
}

export interface GeniusGenerateOptions {
  maxTracks?: number;
  minPlays?: number;
  /** For deep_dive: the artist to pull library tracks for. */
  artist?: string;
}

export interface SavantIntent {
  mood: string;
  seedArtist?: string;
  adventureLevel: "conservative" | "mixed" | "adventurous";
  targetCount: number;
  /** Full mood discovery chat history for richer LLM context. */
  moodDiscoveryChat?: Array<{ role: "user" | "assistant"; content: string }>;
}

export interface OpenRouterConfig {
  apiKey: string;
  model: string;
  siteUrl?: string;
  siteName?: string;
}

export interface SavantKeyData {
  keyedCount: number;
  totalCount: number;
  coveragePct: number;
  bpmOnlyCount: number;
}

export interface GenerateSavantResult {
  playlistId: number;
  name: string;
  trackCount: number;
  reasoning: string;
}

export interface ScanProgress {
  file: string;
  processed: number;
  total: number;
  status: "scanning" | "added" | "skipped" | "complete" | "error" | "cancelled" | "analyzing" | "analyzed";
  /** "keys" while the scan's last phase analyses key/BPM with Essentia. */
  phase?: "files" | "keys";
}

export type SyncProgressEventName =
  | "log"
  | "convert_log"
  | "copy"
  | "compare"
  | "analysis"
  | "remove"
  | "total"
  | "total_add"
  | "complete"
  /** Bytes moved onto the device since the previous `bytes` event. */
  | "bytes"
  /** A file was picked up for copying; `path` is the source, `bytes` its size when known. */
  | "copy_start"
  /** Adds `bytes` to the sync's expected total (direct copies only — a transcode's size is unknown). */
  | "total_bytes"
  /** The sync is waiting on the link (`waiting`) or running again (`running`). */
  | "state";

export interface SyncProgress {
  event: SyncProgressEventName;
  path: string;
  destination?: string;
  status: "pending" | "syncing" | "complete" | "error" | "cancelled";
  contentType?: string;
  message?: string;
  /** `bytes`: the delta. `copy` / `remove`: the file's size, when known. */
  bytes?: number;
  /** `state` only. */
  state?: SyncRunState;
  /** `state: "waiting"` only: why. Absent for a dropped link to the browser. */
  waitKind?: SyncWaitKind;
  /** `bytes` only: every file being copied right now, and how far it has got. */
  inflight?: InflightFile[];
}

/** One file on its way to the device. */
export interface InflightFile {
  path: string;
  done: number;
  /** Null while the size is unknown (a transcode). */
  total: number | null;
}

/** Whether a running sync is moving files or waiting on its connection. */
export type SyncRunState = "running" | "waiting";

/** What a waiting sync is waiting for. "unplugged": the device itself vanished. */
export type SyncWaitKind = "unplugged";

/**
 * What `sync:status` reports about one device's sync, so a tab that reloads or
 * reconnects mid-sync can pick the progress display back up instead of
 * showing a sync that is still running as failed.
 */
export interface SyncStatusSnapshot {
  deviceId: number;
  startedAt: number;
  /** True while it runs; false once `result` is in. */
  active: boolean;
  state: SyncRunState;
  /** Why it is waiting, when it is. */
  reason?: string;
  /** See {@link SyncProgress.waitKind}. */
  waitKind?: SyncWaitKind;
  total: number;
  processed: number;
  synced: number;
  errors: number;
  removed: number;
  /** Bytes moved onto the device so far. */
  bytes: number;
  /** Bytes the direct copies are expected to move in all; 0 when unknown. */
  totalBytes: number;
  /** Files being copied right now. */
  inflight: InflightFile[];
  /** The most recent log lines, oldest first. */
  log: string[];
  /** The handler's own return value, once finished. */
  result?: unknown;
}

export interface BackfillProgress {
  path: string;
  processed: number;
  total: number;
  success: boolean;
  status: "analyzing" | "complete" | "error" | "cancelled";
  message?: string;
}

export type CustomSelectionMode = "include" | "exclude";

export interface CustomSelections {
  /** Polarity of the selection. "include" syncs only the selected items; "exclude" syncs everything except the selected items. */
  mode: CustomSelectionMode;
  albums: string[];
  artists: string[];
  genres: string[];
  podcasts: string[];
  audiobooks: string[];
  playlists: string[];
}

export type SyncType = "full" | "custom";

/**
 * Issue #113: whether albums are grouped (and, when the library folder
 * structure is not mirrored, laid out on the device) by the album-artist tag or
 * by each track's own artist. Album artist is the default — it keeps
 * compilations as a single album.
 */
export type AlbumGrouping = "album-artist" | "track-artist";
/**
 * What to do about content on the device that this sync does not cover.
 *
 * - `keep`   — leave it alone.
 * - `remove` — delete anything on the device the sync selection does not
 *              account for, across music, podcasts *and* audiobooks. Content
 *              types the selection is empty for are still swept: an orphan is
 *              an orphan whether or not this run had anything to copy there.
 * - `delete-all` — erase the device's Music, Podcasts and Audiobooks folders
 *              outright before copying, so the sync rebuilds them from
 *              scratch. Destructive and gated behind a confirmation.
 * - `prompt` — report the extras rather than acting on them.
 *
 * `remove-all` is the retired name of an option that swept orphans and unlinked
 * the auto-podcast/extra-audiobook files iPodRocks had recorded. It is not in
 * the union: `getDeviceSyncPreferences()` loads a stored `remove-all` as
 * `remove` on purpose, so nobody who picked the old option inherits a wipe.
 */
export type ExtraTrackPolicy = "keep" | "remove" | "delete-all" | "prompt";
export type PlaybackStrategy = "native" | "transcode";

export interface DeviceSyncPreferences {
  syncType: SyncType;
  extraTrackPolicy: ExtraTrackPolicy;
  includeMusic: boolean;
  includePodcasts: boolean;
  includeAudiobooks: boolean;
  includePlaylists: boolean;
  /** When true, mirror the source library folder structure 1:1 on the device
   * (preserving album folder names incl. year) instead of rebuilding paths from
   * artist/album tags. */
  preserveFolderStructure: boolean;
  /** Issue #113: group albums (and non-mirrored device folders) by album artist or track artist. */
  albumGrouping: AlbumGrouping;
  /**
   * Write Rockbox's database (`.rockbox/database_*.tcd`) at the end of every
   * sync, so the player is ready to browse without Database → Update now.
   * Opt-in per device (off by default). Skipped on a device with no `.rockbox`
   * folder.
   */
  buildRockboxDatabase: boolean;
  /**
   * The user ticked "do not show this warning again for this device" on the
   * Start Sync warning for a policy other than Keep. Read-only here: it is
   * written by `sync:setOrphanWarningHidden`, never by a sync's own save, so
   * starting a sync cannot reset it. "Delete all" is confirmed regardless.
   */
  hideOrphanWarning?: boolean;
  selections: CustomSelections;
}

export interface SyncOptions {
  deviceId: number;
  syncType: SyncType;
  extraTrackPolicy: ExtraTrackPolicy;
  selections?: CustomSelections;
  /** For full sync: include music tracks (default true). */
  includeMusic?: boolean;
  /** For full sync: include podcast tracks (default true). */
  includePodcasts?: boolean;
  /** For full sync: include audiobook tracks (default true). */
  includeAudiobooks?: boolean;
  /** For full sync: write M3U playlists to device (default true). */
  includePlaylists?: boolean;
  /** When true, mirror the source library folder structure 1:1 instead of
   * rebuilding device paths from artist/album tags (default true). */
  preserveFolderStructure?: boolean;
  /** Issue #113: which artist keys the album list and the rebuilt device folder
   * layout used when preserveFolderStructure is false (default "album-artist"). */
  albumGrouping?: AlbumGrouping;
  /** Build the Rockbox database on the device after copying (default false). */
  buildRockboxDatabase?: boolean;
}

// ---------------------------------------------------------------------------
// Auto Podcasts
// ---------------------------------------------------------------------------

export interface PodcastSubscription {
  id: number;
  feedId: number;
  title: string;
  author: string | null;
  description: string | null;
  imageUrl: string | null;
  feedUrl: string;
  autoCount: number;
  lastRefreshedAt: string | null;
  createdAt: string;
  isUpToDate: boolean;
  latestEpisodeAt: string | null;
}

export type EpisodeDownloadState = "pending" | "downloading" | "ready" | "failed" | "skipped";

export interface PodcastEpisode {
  id: number;
  subscriptionId: number;
  guid: string;
  title: string;
  description: string | null;
  enclosureUrl: string;
  durationSeconds: number | null;
  publishedAt: string | null;
  fileSize: number | null;
  localPath: string | null;
  downloadState: EpisodeDownloadState;
  downloadError: string | null;
  manualSelected: boolean;
  createdAt: string;
}

export interface PodcastSearchResult {
  feedId: number;
  title: string;
  author: string;
  description: string;
  imageUrl: string;
  feedUrl: string;
  episodeCount: number;
}

export interface PodcastIndexConfig {
  apiKey: string;
  apiSecret: string;
}

export interface FeedCandidate {
  feedUrl: string;
  title: string | null;
}

export interface PodcastFeedPreview {
  feedUrl: string;
  title: string;
  author: string | null;
  description: string | null;
  imageUrl: string | null;
  episodeCount: number;
}

export interface AutoPodcastSettings {
  enabled: boolean;
  refreshIntervalMinutes: number;
}

// ---------------------------------------------------------------------------
// Auto Audiobooks (LibriVox)
// ---------------------------------------------------------------------------

export interface LibrivoxSearchResult {
  librivoxId: number;
  title: string;
  author: string | null;
  description: string | null;
  imageUrl: string | null;
  rssUrl: string;
  language: string | null;
  numSections: number;
  totalSeconds: number;
}

export interface AudiobookSubscription {
  id: number;
  librivoxId: number;
  title: string;
  author: string | null;
  description: string | null;
  imageUrl: string | null;
  rssUrl: string;
  language: string | null;
  numSections: number;
  totalSeconds: number;
  lastRefreshedAt: string | null;
  createdAt: string;
}

export interface CoverCandidate {
  thumbnailUrl: string;
  largeUrl: string;
  bookTitle: string;
  source: "google-books" | "open-library";
}

export type ChapterDownloadState = "pending" | "downloading" | "ready" | "failed" | "skipped";

export interface AudiobookChapter {
  id: number;
  subscriptionId: number;
  guid: string;
  chapterNumber: number | null;
  title: string;
  enclosureUrl: string;
  durationSeconds: number | null;
  fileSize: number | null;
  localPath: string | null;
  downloadState: ChapterDownloadState;
  downloadError: string | null;
  createdAt: string;
}

export interface ScanResult {
  filesAdded: number;
  filesProcessed: number;
  filesRemoved?: number;
  cancelled: boolean;
  errors?: string[];
  /** Non-fatal advisories, e.g. byte-identical duplicate files detected. */
  warnings?: string[];
  /** Number of distinct-hash groups that had more than one copy on disk. */
  duplicateFilesDetected?: number;
  /** Tracks given key/BPM by Essentia in the scan's last phase. */
  keysAnalyzed?: number;
  addedTrackPaths?: string[];
  removedTrackPaths?: string[];
  removedTrackIds?: number[];
  /**
   * Shadow-library files that belonged to the removed tracks, captured before
   * their `shadow_tracks` rows were deleted. Without this the transcodes of a
   * renamed album folder are orphaned on disk forever.
   */
  removedShadowPaths?: string[];
  updatedTrackPaths?: string[];
  /** What the automatic post-scan playlist reconciliation did. */
  playlistsUpdated?: PlaylistReconcileSummary;
}

export interface ShadowLibrary {
  id: number;
  name: string;
  path: string;
  codecConfigId: number;
  /** Null when codecConfigMissing — the row's codec_config_id no longer resolves. */
  codecConfigName: string | null;
  /** Null when codecConfigMissing — the row's codec_config_id no longer resolves. */
  codecName: string | null;
  /** Bitrate in kbps (e.g. 320), or null if codec uses quality/bits. */
  codecBitrateValue: number | null;
  /** Quality value (e.g. MPC Q5), or null. */
  codecQualityValue: number | null;
  /** Bits per sample (e.g. FLAC 24), or null. */
  codecBitsPerSample: number | null;
   /** Approximate total size of the shadow library in bytes (from primary track file_size). */
  totalBytes: number;
  /** When true, lossy codecs are encoded in variable-bitrate (VBR) mode. */
  vbrEnabled: boolean;
  /**
   * When true, a lossy source that already fits this library's codec and
   * bitrate is copied as-is instead of re-encoded (issue #162). Fixed at
   * creation. See `shouldPassThrough()` in `shadow-reconcile.ts`.
   */
  passthroughLossy: boolean;
  status: "pending" | "building" | "ready" | "error" | "paused";
  trackCount: number;
  createdAt: string;
  /**
   * True when codec_config_id no longer resolves to a codec_configurations
   * row (e.g. lost across a downgrade/upgrade). The row still exists and
   * still blocks its name/path for new libraries, but can't be built —
   * codecConfigName/codecName are null and the only valid action is delete.
   */
  codecConfigMissing: boolean;
}

export interface ShadowBuildProgress {
  shadowLibraryId: number;
  processed: number;
  total: number;
  currentFile: string;
  status: "building" | "complete" | "error" | "cancelled" | "paused";
  /**
   * Which stage of the build this frame belongs to. Absent means "convert", so
   * pre-existing emitters keep their meaning. The reconcile stage runs before
   * any encoding and sweeps processed/total on its own.
   */
  phase?: "reconcile" | "convert" | "artwork";
  logMessage?: string;
  logLevel?: "info" | "success" | "skip" | "error";
}

export interface IpcApi {
  /** Host platform, exposed by the preload bridge. */
  platform: NodeJS.Platform;
  invoke(channel: string, ...args: unknown[]): Promise<unknown>;
  on(
    channel: string,
    callback: (...args: unknown[]) => void
  ): () => void;
  off(channel: string, callback: (...args: unknown[]) => void): void;
}
