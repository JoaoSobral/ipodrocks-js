import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import { Readable, Transform } from "stream";
import { pipeline } from "stream/promises";
import type Database from "better-sqlite3";
import { downloadWatchdog } from "../utils/capped-stream";
import { sniffAudioFile } from "../utils/audio-sniff";
import { getLibrary } from "../ipc/common";
import { PeerClient, PeerError } from "./peer-client";
import {
  containedCachePath,
  getRemoteLibraryRow,
  managedCacheFolders,
  parseManagedCacheFolder,
  remoteCacheTypeRoot,
  removeCacheDir,
  remoteTrackRows,
  targetFor,
  type RemoteContentType,
  type RemoteLibraryRow,
  type RemoteTrackRow,
} from "./store";

/**
 * "Keep offline": copies of remote tracks, as ordinary library tracks.
 *
 * Each remote library gets one managed library folder per content type,
 * `<userData>/remote-cache/<id>/<music|podcast|audiobook>`, registered in
 * `library_folders`. A kept track is downloaded there and the folder is
 * scanned, after which it *is* a library track — the sync, shadow libraries,
 * ratings and the Rockbox matcher handle it without knowing it came from
 * anywhere. Taking a track back off is deleting the file and rescanning;
 * removing or losing the library removes the folders through
 * `removeLibraryFolder()`, the library's own cleanup.
 *
 * **Everything that writes or deletes under one library's cache root runs
 * under that library's lock** (`withLibraryLock`): a second keep, an evict, a
 * catalogue refresh's stranded-copy sweep and the purge all queue behind
 * whatever is running. Two keeps used to write one `.ipodrocks-part` file at
 * once, and removing a library under a running keep left workers recreating
 * the directory it had just deleted. The purge also *cancels* what is running
 * — it must not wait out two thousand downloads to honour a revocation.
 *
 * Downloads are chunked with `Range` so no single response outlives a
 * tunnel's request limit (Cloudflare cuts at ~100 s), metered by
 * `downloadWatchdog`, bounded to the bytes *asked for* — never to what the
 * peer says it is sending — and checked by content (`sniffAudioFile`, then the
 * catalogue's own SHA-256 when it carries one) before they replace anything:
 * a peer's word on what a file is counts for nothing.
 */

export const DOWNLOAD_CHUNK_BYTES = 32 * 1024 * 1024;
/** No single track is larger than this, whatever a peer declares. */
export const MAX_TRACK_BYTES = 8 * 1024 ** 3;
export const MAX_KEEP_PER_CALL = 2000;
const PARALLEL_DOWNLOADS = 2;
/** A run of failures this long with no success ends the batch: a full disk or
 *  a broken peer should not be discovered two thousand times. */
const MAX_CONSECUTIVE_FAILURES = 8;
const BUSY_RETRIES = 4;
const PART_SUFFIX = ".ipodrocks-part";

export interface CacheScanFolder {
  name: string;
  path: string;
  contentType: RemoteContentType;
}

export interface CacheHooks {
  /** `runLibraryScan` over the managed folders. */
  scan(folders: CacheScanFolder[]): Promise<unknown>;
  /** What `library:removeFolder` does after its delete: shadows, playlists. */
  afterTracksRemoved(trackIds: number[], shadowPaths: string[]): void;
}

let hooks: CacheHooks | null = null;

/**
 * Injected by `ipc/remote-library.ts`, so this module does not import the IPC
 * layer that imports it.
 */
export function setCacheHooks(next: CacheHooks | null): void {
  hooks = next;
}

// ---------------------------------------------------------------------------
// One writer per library
// ---------------------------------------------------------------------------

const chains = new Map<number, Promise<unknown>>();

function withLibraryLock<T>(remoteLibraryId: number, fn: () => Promise<T>): Promise<T> {
  const prev = chains.get(remoteLibraryId) ?? Promise.resolve();
  const run = prev.then(fn, fn);
  const tail = run.then(
    () => undefined,
    () => undefined
  );
  chains.set(remoteLibraryId, tail);
  void tail.then(() => {
    if (chains.get(remoteLibraryId) === tail) chains.delete(remoteLibraryId);
  });
  return run;
}

export interface OfflineJobStatus {
  total: number;
  done: number;
  failed: number;
}

interface KeepJob extends OfflineJobStatus {
  controller: AbortController;
  running: boolean;
}

/** Keeps queued or running, per library. In memory: a restart ends them all. */
const keepJobs = new Map<number, Set<KeepJob>>();

/** The keep currently downloading for a library, for the UI's progress line. */
export function offlineJobStatus(remoteLibraryId: number): OfflineJobStatus | null {
  for (const job of keepJobs.get(remoteLibraryId) ?? []) {
    if (job.running) return { total: job.total, done: job.done, failed: job.failed };
  }
  return null;
}

/** Stops every queued or running keep for a library. True when there was one. */
export function cancelKeepOffline(remoteLibraryId: number): boolean {
  const jobs = keepJobs.get(remoteLibraryId);
  if (!jobs || jobs.size === 0) return false;
  for (const job of jobs) job.controller.abort();
  return true;
}

/** Test seam: forgets locks and jobs between suites. */
export function resetCacheState(): void {
  for (const jobs of keepJobs.values()) for (const job of jobs) job.controller.abort();
  keepJobs.clear();
  chains.clear();
}

// ---------------------------------------------------------------------------
// Managed folders and rescans
// ---------------------------------------------------------------------------

function cacheFolderName(row: RemoteLibraryRow, type: RemoteContentType): string {
  const suffix = type === "music" ? "" : type === "podcast" ? " (podcasts)" : " (audiobooks)";
  return `Remote · ${row.name}`.slice(0, 120 - suffix.length) + suffix;
}

/** Creates one content type's managed folder and its row on first use. */
function ensureCacheFolder(db: Database.Database, row: RemoteLibraryRow, type: RemoteContentType): void {
  const root = remoteCacheTypeRoot(row.id, type);
  fs.mkdirSync(root, { recursive: true });
  if (!db.prepare("SELECT 1 FROM library_folders WHERE path = ?").get(root)) {
    getLibrary().addLibraryFolder(cacheFolderName(row, type), root, type);
  }
}

async function rescan(db: Database.Database, remoteLibraryId: number): Promise<string | null> {
  if (!hooks) return "The library scanner is not available.";
  const row = getRemoteLibraryRow(db, remoteLibraryId);
  if (!row) return null;
  const folders: CacheScanFolder[] = [];
  for (const folder of managedCacheFolders(db, remoteLibraryId)) {
    const managed = parseManagedCacheFolder(folder.path);
    if (managed && fs.existsSync(folder.path)) {
      folders.push({ name: cacheFolderName(row, managed.type), path: folder.path, contentType: managed.type });
    }
  }
  if (folders.length === 0) return null;
  // One scan slot for the whole app; wait for another scan rather than skip.
  for (let attempt = 0; attempt < 120; attempt++) {
    const result = (await hooks.scan(folders)) as { error?: string } | undefined;
    if (!result?.error) return null;
    if (!/already running/.test(result.error)) return result.error;
    await new Promise((r) => setTimeout(r, 1000));
  }
  return "Another library scan kept running; the downloaded files will be picked up by the next scan.";
}

// ---------------------------------------------------------------------------
// One download
// ---------------------------------------------------------------------------

/** Bounds a body to `expected` bytes: one byte more is a protocol violation. */
function byteLimit(expected: number): Transform {
  let seen = 0;
  return new Transform({
    transform(chunk: Buffer, _enc, cb) {
      seen += chunk.length;
      if (seen > expected) cb(new Error("The sharing server sent more bytes than asked for."));
      else cb(null, chunk);
    },
  });
}

async function sha256Hex(filePath: string, signal?: AbortSignal): Promise<string> {
  const hash = crypto.createHash("sha256");
  await pipeline(fs.createReadStream(filePath), hash, { signal });
  return hash.digest("hex");
}

/** A failure of this one track that says nothing about the peer. */
class TrackError extends Error {}

async function discard(res: Response): Promise<void> {
  await res.body?.cancel().catch(() => undefined);
}

async function downloadOne(
  client: PeerClient,
  track: RemoteTrackRow,
  remoteLibraryId: number,
  signal?: AbortSignal
): Promise<void> {
  const dest = containedCachePath(remoteLibraryId, track.cache_path);
  if (!dest) throw new TrackError("Refusing a cache path outside the remote cache.");
  if (track.file_size !== null) {
    try {
      if (fs.statSync(dest).size === track.file_size) return;
    } catch {
      /* not there yet */
    }
  }
  if (track.file_size !== null && track.file_size > MAX_TRACK_BYTES) {
    throw new TrackError("This track is larger than a remote copy may be.");
  }
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const part = `${dest}${PART_SUFFIX}`;
  try {
    let offset = 0;
    let size = track.file_size;
    for (;;) {
      const end = offset + DOWNLOAD_CHUNK_BYTES - 1;
      const res = await client.request(`/api/federation/media/${encodeURIComponent(track.ref)}`, {
        headers: { range: `bytes=${offset}-${end}` },
        signal,
      });
      if (res.status === 404) {
        await discard(res);
        throw new TrackError("This track is no longer shared.");
      }
      if (res.status !== 200 && res.status !== 206) {
        await discard(res);
        throw new PeerError(`The sharing server answered ${res.status} for a track.`, "unreachable");
      }
      // The ceiling is what was *asked for*. Everything the peer declares is
      // checked against it; none of it ever raises it.
      let chunkLen: number;
      if (res.status === 206) {
        const m = /^bytes (\d{1,15})-(\d{1,15})\/(\d{1,15})$/.exec(res.headers.get("content-range") ?? "");
        if (!m || Number(m[1]) !== offset || Number(m[2]) < offset || Number(m[2]) > end) {
          await discard(res);
          throw new TrackError("The sharing server sent a range nobody asked for.");
        }
        chunkLen = Number(m[2]) - offset + 1;
        size = Number(m[3]);
      } else {
        // A whole file in answer to a Range request: acceptable only when it
        // is the first answer and no larger than the range would have been.
        chunkLen = Number(res.headers.get("content-length") ?? NaN);
        if (offset !== 0 || !Number.isSafeInteger(chunkLen) || chunkLen < 0 || chunkLen > DOWNLOAD_CHUNK_BYTES) {
          await discard(res);
          throw new TrackError("The sharing server ignored a range request.");
        }
        size = chunkLen;
      }
      if (size > MAX_TRACK_BYTES || offset + chunkLen > size) {
        await discard(res);
        throw new TrackError("The sharing server described a file larger than a remote copy may be.");
      }
      if (track.file_size !== null && size !== track.file_size) {
        await discard(res);
        throw new TrackError(
          "The track's size does not match the catalogue — it probably changed on the sharing server. Refresh the library and try again."
        );
      }
      const watchdog = downloadWatchdog(signal);
      try {
        await pipeline(
          Readable.fromWeb(res.body as unknown as import("stream/web").ReadableStream),
          watchdog.meter,
          byteLimit(chunkLen),
          fs.createWriteStream(part, { flags: offset === 0 ? "w" : "a" }),
          { signal: watchdog.signal }
        );
      } finally {
        watchdog.dispose();
      }
      offset += chunkLen;
      if (fs.statSync(part).size !== offset) throw new TrackError("The download ended early.");
      if (offset >= size || chunkLen === 0) break;
    }
    if (!sniffAudioFile(part)) throw new TrackError("The downloaded file is not a recognised audio format.");
    // The catalogue arrived under the sharer's signature; a media body is only
    // a stream. Its hash is what ties these bytes to that signature.
    if (track.hash && /^[0-9a-f]{64}$/.test(track.hash) && (await sha256Hex(part, signal)) !== track.hash) {
      throw new TrackError(
        "The downloaded file does not match the catalogue's checksum — it probably changed on the sharing server. Refresh the library and try again."
      );
    }
    fs.renameSync(part, dest);
  } catch (err) {
    fs.rmSync(part, { force: true });
    throw err;
  }
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done);
  });
}

/** `downloadOne`, waiting out the sharer's "busy" the way it asked us to. */
async function downloadWithRetry(
  client: PeerClient,
  track: RemoteTrackRow,
  remoteLibraryId: number,
  signal: AbortSignal
): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await downloadOne(client, track, remoteLibraryId, signal);
    } catch (err) {
      const busy = err instanceof PeerError && err.kind === "busy";
      if (!busy || attempt >= BUSY_RETRIES || signal.aborted) throw err;
      await sleep((err as PeerError).retryAfterMs ?? 2000 * (attempt + 1), signal);
      if (signal.aborted) throw err;
    }
  }
}

// ---------------------------------------------------------------------------
// Keep, evict, purge
// ---------------------------------------------------------------------------

export interface KeepOfflineResult {
  downloaded: number;
  failed: number;
  errors: string[];
  /** Stopped early by a cancel, or by the library being removed. */
  cancelled?: boolean;
  /** Not an error: e.g. the scan slot was busy and the next scan will catch up. */
  note?: string;
}

/** Peer answers after which every later track fails the same way. */
function isFatal(err: unknown): err is PeerError {
  return err instanceof PeerError && (err.kind === "revoked" || err.kind === "rejected" || err.kind === "unverified");
}

export async function keepOffline(
  db: Database.Database,
  remoteLibraryId: number,
  trackIds: number[],
  signal?: AbortSignal
): Promise<KeepOfflineResult | { error: string }> {
  const job: KeepJob = { controller: new AbortController(), running: false, total: 0, done: 0, failed: 0 };
  const onOuterAbort = () => job.controller.abort();
  if (signal?.aborted) job.controller.abort();
  signal?.addEventListener("abort", onOuterAbort);
  const jobs = keepJobs.get(remoteLibraryId) ?? new Set<KeepJob>();
  keepJobs.set(remoteLibraryId, jobs);
  jobs.add(job);

  // In an object: assignments inside the workers are invisible to narrowing.
  const state: { fatal: PeerError | null } = { fatal: null };
  let outcome: KeepOfflineResult | { error: string };
  try {
    outcome = await withLibraryLock(remoteLibraryId, async () => {
      const row = getRemoteLibraryRow(db, remoteLibraryId);
      if (!row) return { error: "Remote library not found." };
      if (row.status === "revoked") return { error: "The owner of this library has stopped sharing it." };
      if (row.allow_download !== 1) {
        return { error: "The owner of this library has turned off offline copies for this share." };
      }
      const result: KeepOfflineResult = { downloaded: 0, failed: 0, errors: [] };
      if (job.controller.signal.aborted) return { ...result, cancelled: true };

      const ids = [...new Set(trackIds.filter((n) => Number.isSafeInteger(n) && n > 0))].slice(0, MAX_KEEP_PER_CALL);
      const seenPaths = new Set<string>();
      const tracks = remoteTrackRows(db, remoteLibraryId, ids).filter((t) => {
        if (seenPaths.has(t.cache_path)) return false;
        seenPaths.add(t.cache_path);
        return true;
      });
      if (tracks.length === 0) return result;

      for (const type of new Set(tracks.map((t) => t.content_type))) ensureCacheFolder(db, row, type);
      const client = new PeerClient(targetFor(row));
      job.total = tracks.length;
      job.running = true;
      const queue = [...tracks];
      let consecutiveFailures = 0;
      let gaveUp = false;
      await Promise.all(
        Array.from({ length: PARALLEL_DOWNLOADS }, async () => {
          while (queue.length > 0 && !state.fatal && !gaveUp && !job.controller.signal.aborted) {
            const track = queue.shift()!;
            try {
              await downloadWithRetry(client, track, remoteLibraryId, job.controller.signal);
              result.downloaded++;
              job.done++;
              consecutiveFailures = 0;
            } catch (err) {
              if (job.controller.signal.aborted) return;
              result.failed++;
              job.failed++;
              if (result.errors.length < 20) result.errors.push(err instanceof Error ? err.message : String(err));
              // Revoked, rejected or impersonated: every later track would
              // fail the same way, and the library's state has to change now.
              // One track's own trouble — a stale size, a bad range — is not.
              if (isFatal(err)) state.fatal = err;
              else if (++consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) gaveUp = true;
            }
          }
        })
      );
      if (gaveUp) {
        result.errors.unshift(
          `Stopped after ${MAX_CONSECUTIVE_FAILURES} failures in a row; ${queue.length} track(s) were not tried.`
        );
      }
      if (job.controller.signal.aborted) result.cancelled = true;
      // What did arrive is in the library whatever ended the batch — except a
      // revocation, which is about to purge it.
      if (result.downloaded > 0 && state.fatal?.kind !== "revoked") {
        const scanNote = await rescan(db, remoteLibraryId);
        if (scanNote) result.note = scanNote;
      }
      return result;
    });
  } finally {
    signal?.removeEventListener("abort", onOuterAbort);
    jobs.delete(job);
    if (jobs.size === 0 && keepJobs.get(remoteLibraryId) === jobs) keepJobs.delete(remoteLibraryId);
  }
  if (state.fatal && !("error" in outcome)) {
    // Outside the lock: a revocation purges, and the purge takes the lock.
    const { handlePeerFailure } = await import("./catalog-sync");
    await handlePeerFailure(db, remoteLibraryId, state.fatal);
    return { ...outcome, errors: [state.fatal.message, ...outcome.errors] };
  }
  return outcome;
}

function removeCopy(remoteLibraryId: number, cachePath: string): boolean {
  const dest = containedCachePath(remoteLibraryId, cachePath);
  if (!dest) return false;
  fs.rmSync(`${dest}${PART_SUFFIX}`, { force: true });
  if (!fs.existsSync(dest)) return false;
  fs.rmSync(dest, { force: true });
  return true;
}

/** Deletes offline copies and rescans so their library tracks go with them. */
export function evictOffline(
  db: Database.Database,
  remoteLibraryId: number,
  trackIds: number[]
): Promise<{ removed: number } | { error: string }> {
  return withLibraryLock(remoteLibraryId, async () => {
    if (!getRemoteLibraryRow(db, remoteLibraryId)) return { error: "Remote library not found." };
    let removed = 0;
    for (const track of remoteTrackRows(db, remoteLibraryId, trackIds.slice(0, MAX_KEEP_PER_CALL))) {
      if (removeCopy(remoteLibraryId, track.cache_path)) removed++;
    }
    if (removed > 0) {
      const scanError = await rescan(db, remoteLibraryId);
      if (scanError) return { error: scanError };
    }
    return { removed };
  });
}

/**
 * Deletes copies no catalogue row points at any more (`replaceCatalog`'s
 * return): the track left the share, or its path moved. Without this they
 * stayed in the library as ordinary tracks that neither "Remove offline copy"
 * nor `library:removeFolder` could reach.
 */
export function removeStrandedCopies(
  db: Database.Database,
  remoteLibraryId: number,
  cachePaths: string[]
): Promise<number> {
  if (cachePaths.length === 0) return Promise.resolve(0);
  return withLibraryLock(remoteLibraryId, async () => {
    // A row may have taken one of these paths since the list was made.
    const live = db.prepare("SELECT 1 FROM remote_tracks WHERE remote_library_id = ? AND cache_path = ?");
    let removed = 0;
    for (const p of cachePaths) {
      if (!live.get(remoteLibraryId, p) && removeCopy(remoteLibraryId, p)) removed++;
    }
    if (removed > 0) await rescan(db, remoteLibraryId);
    return removed;
  });
}

/**
 * Removes every offline copy of a library: its managed folder rows (and with
 * them the tracks, through the library's own cleanup) and the directory.
 * Cancels a running keep first, and waits for it to stop.
 */
export function purgeRemoteCache(db: Database.Database, remoteLibraryId: number): Promise<void> {
  cancelKeepOffline(remoteLibraryId);
  return withLibraryLock(remoteLibraryId, async () => {
    const folders = managedCacheFolders(db, remoteLibraryId);
    const trackIds: number[] = [];
    const shadowPaths: string[] = [];
    for (const folder of folders) {
      try {
        const ids = (
          db.prepare("SELECT id FROM tracks WHERE library_folder_id = ?").all(folder.id) as { id: number }[]
        ).map((r) => r.id);
        // `shadow_tracks.shadow_path` is the only record of where a transcode
        // lives, so it is read before the rows that hold it are deleted.
        for (let i = 0; i < ids.length; i += 500) {
          const part = ids.slice(i, i + 500);
          const rows = db
            .prepare(
              `SELECT shadow_path FROM shadow_tracks WHERE source_track_id IN (${part.map(() => "?").join(",")})`
            )
            .all(...part) as { shadow_path: string | null }[];
          for (const r of rows) if (r.shadow_path) shadowPaths.push(r.shadow_path);
        }
        if (getLibrary().removeLibraryFolder(folder.id, true)) trackIds.push(...ids);
      } catch (err) {
        console.warn("[remote-library] could not remove a cache folder row:", err);
      }
    }
    removeCacheDir(remoteLibraryId);
    if (trackIds.length > 0) {
      try {
        hooks?.afterTracksRemoved(trackIds, shadowPaths);
      } catch (err) {
        console.warn("[remote-library] cleanup after a cache purge failed:", err);
      }
    }
  });
}
