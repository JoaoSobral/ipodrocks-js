import fs, { type Dirent } from "fs";
import fsp from "fs/promises";
import path from "path";
import Database from "better-sqlite3";

import { ShadowBuildProgress, ShadowLibrary, Track } from "../../shared/types";
import {
  ConversionMetadata,
  ConversionSettings,
  convertWithCodec,
  updateExtension,
} from "../sync/sync-conversion";
import {
  cleanEmptyDirectories,
  copyArtworkToShadowLibrary,
  SyncCancelled,
} from "../sync/sync-core";
import { findOnDisk, normalizePath } from "../utils/normalize-path";
import { decidePrune, type ShadowFileEntry } from "./shadow-prune";
import { collectProtectedRoots, findShadowRootConflict } from "./shadow-root-guard";
import { MetadataExtractor } from "./metadata-extractor";
import {
  audioMatchesCodecConfig,
  canSkipProbe,
  emptyReconcileResult,
  shouldPassThrough,
  UNRECONCILABLE_CODECS,
  type CodecMatchTarget,
  type MatchResult,
  type PassThroughTarget,
  type ShadowReconcileResult,
} from "./shadow-reconcile";

/**
 * Tracks classified between event-loop yields during reconcile phase 1. The
 * work per track is a single synchronous stat, so yielding on every one would
 * cost more than the check itself.
 */
const RECONCILE_YIELD_EVERY = 50;

/** Pending row writes buffered before a transaction flush. */
const RECONCILE_FLUSH_EVERY = 500;

/**
 * Files handled between event-loop yields during the orphan prune. Each step is
 * one awaited stat or unlink, so yielding on every one would cost more than the
 * work; every few hundred keeps the window responsive without measurable drag.
 */
const PRUNE_YIELD_EVERY = 200;

/** Hand the event loop back so the renderer can paint mid-walk. */
function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

/**
 * Remove directories a deletion pass just emptied, walking up towards `root`.
 *
 * `root` itself always survives: a shadow library whose every file was stale is
 * still a configured shadow library, and deleting its folder would break the
 * next build. Deepest paths are tried first so a parent is only considered once
 * its children are gone, and a non-empty directory simply fails and stops that
 * chain.
 */
async function removeEmptiedDirs(dirs: Set<string>, root: string): Promise<void> {
  for (const dir of deepestFirst(dirs)) {
    let current = dir;
    while (current !== root && current.startsWith(root + path.sep)) {
      try {
        await fsp.rmdir(current);
      } catch (err) {
        if (!keepClimbing(err)) break;
      }
      current = path.dirname(current);
    }
  }
}

/** {@link removeEmptiedDirs} for the scan path, which is synchronous. */
function removeEmptiedDirsSync(dirs: Set<string>, root: string): void {
  for (const dir of deepestFirst(dirs)) {
    let current = dir;
    while (current !== root && current.startsWith(root + path.sep)) {
      try {
        fs.rmdirSync(current);
      } catch (err) {
        if (!keepClimbing(err)) break;
      }
      current = path.dirname(current);
    }
  }
}

/** Deepest paths first, so a parent is tried only once its children are gone. */
function deepestFirst(dirs: Set<string>): string[] {
  return [...dirs].sort((a, b) => b.length - a.length);
}

/**
 * ENOENT means another chain already removed this directory, so the climb can
 * continue. Anything else — ENOTEMPTY above all — means something still lives
 * here and this chain is finished.
 */
function keepClimbing(err: unknown): boolean {
  return (err as NodeJS.ErrnoException)?.code === "ENOENT";
}

interface ShadowLibraryRow {
  id: number;
  name: string;
  path: string;
  codec_config_id: number;
  status: string;
  vbr_enabled: number;
  passthrough_lossy: number;
  created_at: string;
  // Null when codec_config_id no longer resolves — see the LEFT JOIN below.
  codec_config_name: string | null;
  codec_name: string | null;
  bitrate_value: number | null;
  quality_value: number | null;
  bits_per_sample: number | null;
  total_bytes: number;
  track_count: number;
}

/** One synced shadow file, as a device sync sees it. */
export interface ShadowTrackRef {
  path: string;
  /** Size of the shadow file as last written/verified; NULL predates the column. */
  fileSize: number | null;
}

interface ShadowTrackRow {
  id: number;
  shadow_library_id: number;
  source_track_id: number;
  shadow_path: string;
  status: string;
  error_message: string | null;
  /** Stat of the shadow file as last written/verified; NULL predates these columns. */
  file_size: number | null;
  mtime: number | null;
}

interface CodecConfigRow {
  id: number;
  name: string;
  codec_name: string;
  bitrate_value: number | null;
  quality_value: number | null;
  bits_per_sample: number | null;
}

function trackToConversionMetadata(track: Track): ConversionMetadata {
  return {
    title: track.title || undefined,
    artist: track.artist || undefined,
    album: track.album || undefined,
    genre: track.genre || undefined,
    trackNumber: track.trackNumber > 0 ? track.trackNumber : undefined,
    discNumber: track.discNumber > 0 ? track.discNumber : undefined,
  };
}

/**
 * Manages shadow libraries: pre-transcoded mirrors of the primary library.
 *
 * Each shadow library holds a full copy of every track, converted to a
 * specific codec configuration. Changes in the primary library propagate
 * automatically (add / remove / re-transcode).
 */
export class ShadowLibraryManager {
  private db: Database.Database;

  private stmtGetAll: Database.Statement;
  private stmtGetById: Database.Statement;
  private stmtInsert: Database.Statement;
  private stmtDelete: Database.Statement;
  private stmtSetStatus: Database.Statement;
  private stmtInsertTrack: Database.Statement;
  private stmtInsertSyncedTrack: Database.Statement;
  private stmtUpdateTrackStat: Database.Statement;
  private stmtDeleteTrackBySource: Database.Statement;
  private stmtDeleteTrackById: Database.Statement;
  private stmtGetLibPathAndCodec: Database.Statement;
  private stmtGetTrackBySource: Database.Statement;
  private stmtGetCodecConfig: Database.Statement;
  private stmtGetShadowTracksByLib: Database.Statement;
  private stmtFindByPath: Database.Statement;
  private stmtFindByName: Database.Statement;
  private stmtCountByShadowPath: Database.Statement;

  constructor(db: Database.Database) {
    this.db = db;

    // LEFT JOIN deliberately: a row whose codec_config_id no longer resolves
    // (lost across a downgrade/upgrade, or any other FK drift) must still be
    // returned here rather than silently vanish. An INNER JOIN made such rows
    // invisible to the whole app — including the shadow:create duplicate
    // check — while their name/path UNIQUE constraints kept blocking new
    // libraries, surfacing as a raw "UNIQUE constraint failed" the user had
    // no way to act on. See _rowToShadowLibrary for how the gap is reported.
    const baseQuery = `
      SELECT sl.id, sl.name, sl.path, sl.codec_config_id, sl.status,
             sl.vbr_enabled, sl.passthrough_lossy, sl.created_at,
             cc.name as codec_config_name,
             c.name as codec_name,
             cc.bitrate_value, cc.quality_value, cc.bits_per_sample,
             -- The size of what this library wrote, as recorded when it was
             -- written or verified. It used to be a synchronous, symlink-
             -- following walk of the whole root on every listing, which on a
             -- root the client chose could block the event loop indefinitely.
             COALESCE((
               SELECT SUM(st.file_size) FROM shadow_tracks st
               WHERE st.shadow_library_id = sl.id AND st.status = 'synced'
             ), 0) as total_bytes,
             (SELECT COUNT(*) FROM shadow_tracks st
              WHERE st.shadow_library_id = sl.id) as track_count
      FROM shadow_libraries sl
      LEFT JOIN codec_configurations cc ON sl.codec_config_id = cc.id
      LEFT JOIN codecs c ON cc.codec_id = c.id
    `;

    this.stmtGetAll = db.prepare(baseQuery + " ORDER BY sl.name");
    this.stmtGetById = db.prepare(baseQuery + " WHERE sl.id = ?");

    this.stmtInsert = db.prepare(
      `INSERT INTO shadow_libraries
         (name, path, codec_config_id, vbr_enabled, passthrough_lossy, status)
       VALUES (?, ?, ?, ?, ?, 'pending')`
    );

    this.stmtDelete = db.prepare(
      "DELETE FROM shadow_libraries WHERE id = ?"
    );

    this.stmtSetStatus = db.prepare(
      "UPDATE shadow_libraries SET status = ? WHERE id = ?"
    );

    this.stmtInsertTrack = db.prepare(
      `INSERT OR REPLACE INTO shadow_tracks
       (shadow_library_id, source_track_id, shadow_path, status, error_message,
        updated_at)
       VALUES (?, ?, ?, ?, ?, CURRENT_TIMESTAMP)`
    );

    this.stmtDeleteTrackBySource = db.prepare(
      `DELETE FROM shadow_tracks
       WHERE shadow_library_id = ? AND source_track_id = ?`
    );

    this.stmtGetTrackBySource = db.prepare(
      `SELECT id, shadow_library_id, source_track_id, shadow_path,
              status, error_message, file_size, mtime
       FROM shadow_tracks
       WHERE shadow_library_id = ? AND source_track_id = ?`
    );

    // Used by the reconcile pass to adopt a verified file, and by a successful
    // convert to record the stat baseline that lets the next pass trust it.
    this.stmtInsertSyncedTrack = db.prepare(
      `INSERT OR REPLACE INTO shadow_tracks
       (shadow_library_id, source_track_id, shadow_path, status, error_message,
        file_size, mtime, updated_at)
       VALUES (?, ?, ?, 'synced', NULL, ?, ?, CURRENT_TIMESTAMP)`
    );

    this.stmtUpdateTrackStat = db.prepare(
      `UPDATE shadow_tracks
       SET file_size = ?, mtime = ?, updated_at = CURRENT_TIMESTAMP
       WHERE id = ?`
    );

    this.stmtDeleteTrackById = db.prepare(
      "DELETE FROM shadow_tracks WHERE id = ?"
    );

    this.stmtGetLibPathAndCodec = db.prepare(
      `SELECT path, codec_config_id, vbr_enabled, passthrough_lossy
       FROM shadow_libraries WHERE id = ?`
    );

    this.stmtGetCodecConfig = db.prepare(
      `SELECT cc.id, cc.name, c.name as codec_name,
              cc.bitrate_value, cc.quality_value, cc.bits_per_sample
       FROM codec_configurations cc
       JOIN codecs c ON cc.codec_id = c.id
       WHERE cc.id = ?`
    );

    this.stmtGetShadowTracksByLib = db.prepare(
      `SELECT id, shadow_library_id, source_track_id, shadow_path,
              status, error_message, file_size, mtime
       FROM shadow_tracks WHERE shadow_library_id = ?`
    );

    // Deliberately against the raw table, not the codec-config-joined
    // getShadowLibraries() — see findConflictingLibrary().
    this.stmtFindByPath = db.prepare(
      "SELECT id, name, path FROM shadow_libraries WHERE path = ?"
    );
    this.stmtFindByName = db.prepare(
      "SELECT id, name, path FROM shadow_libraries WHERE name = ?"
    );
    this.stmtCountByShadowPath = db.prepare(
      "SELECT COUNT(*) AS n FROM shadow_tracks WHERE shadow_library_id = ? AND shadow_path = ?"
    );
  }

  // ------------------------------------------------------------------
  // CRUD
  // ------------------------------------------------------------------

  /**
   * Why `root` may not be a shadow library root, or null. See
   * `shadow-root-guard.ts`: the root must hold nothing of the user's but this
   * library's own output. `excludeId` is the library being checked, so it is
   * not compared against itself.
   */
  rootConflict(root: string, excludeId?: number): string | null {
    return findShadowRootConflict(root, collectProtectedRoots(this.db, excludeId));
  }

  /**
   * {@link rootConflict} for an existing row. Asked again before every
   * destructive operation, not just at create: a row written before the check
   * existed — or while a library folder was added under it later — must not be
   * built, pruned or file-deleted either.
   */
  rootConflictFor(id: number): string | null {
    const row = this.stmtGetLibPathAndCodec.get(id) as { path: string } | undefined;
    if (!row) return null;
    return this.rootConflict(row.path, id);
  }

  /** Ids of every library whose root fails {@link rootConflictFor}. */
  private _unsafeRootIds(libs: ShadowLibrary[]): Set<number> {
    const unsafe = new Set<number>();
    for (const l of libs) {
      if (this.rootConflict(l.path, l.id)) unsafe.add(l.id);
    }
    return unsafe;
  }

  getShadowLibraries(): ShadowLibrary[] {
    const rows = this.stmtGetAll.all() as ShadowLibraryRow[];
    return rows.map(this._rowToShadowLibrary);
  }

  getShadowLibraryById(id: number): ShadowLibrary | undefined {
    const row = this.stmtGetById.get(id) as ShadowLibraryRow | undefined;
    return row ? this._rowToShadowLibrary(row) : undefined;
  }

  /**
   * At startup no build is running, so any library still marked 'building' was
   * interrupted (crash/force-quit). Demote those to 'paused' so they show a
   * consistent state and are picked up by the resume pass.
   */
  markInterruptedBuildsPaused(): void {
    this.db.prepare(
      "UPDATE shadow_libraries SET status = 'paused' WHERE status = 'building'"
    ).run();
  }

  /**
   * Look up a row that would collide with (name, libPath) on the table's
   * UNIQUE(name) / UNIQUE(path) constraints. Queries shadow_libraries
   * directly — not via getShadowLibraries()'s codec-config join — so a row
   * whose codec_config_id no longer resolves (invisible to that listing) is
   * still caught here and reported with a usable message, instead of
   * reaching the raw INSERT and failing with "UNIQUE constraint failed".
   */
  findConflictingLibrary(
    name: string,
    libPath: string
  ): { field: "path" | "name"; name: string } | undefined {
    const resolvedPath = path.resolve(libPath);
    const byPath = this.stmtFindByPath.get(resolvedPath) as
      | { id: number; name: string; path: string }
      | undefined;
    if (byPath) return { field: "path", name: byPath.name };

    const byName = this.stmtFindByName.get(name.trim()) as
      | { id: number; name: string; path: string }
      | undefined;
    if (byName) return { field: "name", name: byName.name };

    return undefined;
  }

  createShadowLibrary(
    name: string,
    libPath: string,
    codecConfigId: number,
    vbrEnabled = false,
    passthroughLossy = false
  ): number {
    if (!name?.trim()) throw new Error("Shadow library name is required");
    if (!libPath?.trim()) throw new Error("Shadow library path is required");

    const resolvedPath = path.resolve(libPath);
    const conflict = this.rootConflict(resolvedPath);
    if (conflict) throw new Error(conflict);
    fs.mkdirSync(resolvedPath, { recursive: true });

    const info = this.stmtInsert.run(
      name.trim(),
      resolvedPath,
      codecConfigId,
      vbrEnabled ? 1 : 0,
      passthroughLossy ? 1 : 0
    );
    return Number(info.lastInsertRowid);
  }

  deleteShadowLibrary(id: number, removeFiles = true): boolean {
    const lib = this.getShadowLibraryById(id);
    if (!lib) return false;

    // A root that overlaps the user's own data keeps its files whatever was
    // asked: its `shadow_path`s can be library originals (a root equal to a
    // library folder with a same-extension codec writes onto the source), and
    // `cleanEmptyDirectories` would sweep the owner's folders. The row still
    // goes — that is the part the owner needs to get rid of a bad library.
    if (removeFiles && this.rootConflictFor(id)) {
      console.warn(
        `[shadow] "${lib.name}" overlaps protected data; deleting its entry but leaving every file on disk`
      );
      removeFiles = false;
    }

    if (removeFiles) {
      const tracks = this.stmtGetShadowTracksByLib.all(id) as ShadowTrackRow[];
      for (const t of tracks) {
        try {
          if (fs.existsSync(t.shadow_path)) fs.unlinkSync(t.shadow_path);
        } catch { /* best effort */ }
      }
      cleanEmptyDirectories(lib.path);
    }

    this.db.prepare(
      "UPDATE devices SET shadow_library_id = NULL WHERE shadow_library_id = ?"
    ).run(id);
    this.stmtDelete.run(id);
    return true;
  }

  // ------------------------------------------------------------------
  // Reconcile
  // ------------------------------------------------------------------

  /**
   * Adopt shadow files that are already on disk, before any encoding starts.
   *
   * Recreating a shadow library over intact files (lost DB row, reinstall)
   * otherwise re-encodes the entire library, because the skip test in
   * `_transcodeTrack` is keyed on a `shadow_tracks` row that the new library id
   * does not have. This pass seeds those rows for files that verify, and drops
   * rows whose file has since vanished so they are re-encoded rather than
   * wrongly skipped.
   *
   * Deliberately does not enumerate the shadow folder — it only stats the
   * destination each source track would be written to. Stray files are
   * therefore never touched, and the common case (empty folder) costs one
   * `existsSync` per track with no probes and no writes.
   */
  async reconcileShadowLibrary(
    shadowLibId: number,
    allTracks: Track[],
    libraryFolderPaths: Map<number, string>,
    progressCallback?: (progress: ShadowBuildProgress) => void,
    signal?: AbortSignal
  ): Promise<ShadowReconcileResult> {
    const result = emptyReconcileResult();
    const total = allTracks.length;

    // Read the three columns this needs directly rather than the full joined
    // listing row.
    const lib = this.stmtGetLibPathAndCodec.get(shadowLibId) as
      | {
          path: string;
          codec_config_id: number;
          vbr_enabled: number;
          passthrough_lossy: number;
        }
      | undefined;
    if (!lib) throw new Error(`Shadow library ${shadowLibId} not found`);

    const codecConfig = this.stmtGetCodecConfig.get(
      lib.codec_config_id
    ) as CodecConfigRow | undefined;
    if (!codecConfig) throw new Error("Codec configuration not found");

    const target: CodecMatchTarget = {
      codecName: codecConfig.codec_name,
      bitrateKbps: codecConfig.bitrate_value,
      qualityValue: codecConfig.quality_value,
      vbrEnabled: !!lib.vbr_enabled,
      sourceDurationSec: null,
    };
    const passThrough = this._passThroughTarget(
      codecConfig,
      !!lib.vbr_enabled,
      !!lib.passthrough_lossy
    );

    // Guard: an unreachable root (unmounted drive) would otherwise look like
    // "every file is gone" and wipe the whole library's rows in one sweep.
    const root = this._statOnDisk(lib.path);
    if (root === null || !root.isDirectory()) {
      result.skipped = true;
      progressCallback?.({
        shadowLibraryId: shadowLibId,
        processed: 0,
        total,
        currentFile: "",
        status: "building",
        phase: "reconcile",
        logMessage: `Skipping existing-file check — ${lib.path} is not reachable`,
        logLevel: "error",
      });
      return result;
    }

    // Guard: DIRECT COPY / Unknown have no deterministic encoder mapping, so
    // nothing on disk can be verified against them.
    if (UNRECONCILABLE_CODECS.has(target.codecName.trim().toUpperCase())) {
      result.skipped = true;
      return result;
    }

    const rowsByTrack = new Map<number, ShadowTrackRow>();
    for (const row of this.stmtGetShadowTracksByLib.all(
      shadowLibId
    ) as ShadowTrackRow[]) {
      rowsByTrack.set(row.source_track_id, row);
    }

    const yieldEventLoop = (): Promise<void> =>
      new Promise((resolve) => setImmediate(resolve));

    /** Files to open, because their stat is unknown or has changed. */
    const candidates: {
      track: Track;
      destPath: string;
      row: ShadowTrackRow | undefined;
    }[] = [];

    const pendingAdopt: [number, string, number | null, number | null][] = [];
    const pendingStat: [number | null, number | null, number][] = [];
    const pendingDrop: number[] = [];

    const flush = (): void => {
      if (
        pendingAdopt.length === 0 &&
        pendingStat.length === 0 &&
        pendingDrop.length === 0
      ) {
        return;
      }
      this.db.transaction(() => {
        for (const a of pendingAdopt) {
          this.stmtInsertSyncedTrack.run(shadowLibId, a[0], a[1], a[2], a[3]);
        }
        for (const s of pendingStat) this.stmtUpdateTrackStat.run(s[0], s[1], s[2]);
        for (const id of pendingDrop) this.stmtDeleteTrackById.run(id);
      })();
      pendingAdopt.length = 0;
      pendingStat.length = 0;
      pendingDrop.length = 0;
    };

    const maybeFlush = (): void => {
      if (
        pendingAdopt.length + pendingStat.length + pendingDrop.length >=
        RECONCILE_FLUSH_EVERY
      ) {
        flush();
      }
    };

    // ---- Phase 1: classify. Synchronous stat only, so yield in batches. ----
    for (let i = 0; i < allTracks.length; i++) {
      if (i % RECONCILE_YIELD_EVERY === 0) {
        await yieldEventLoop();
        if (signal?.aborted) {
          flush();
          result.cancelled = true;
          return result;
        }
        if (i > 0) {
          progressCallback?.({
            shadowLibraryId: shadowLibId,
            processed: i,
            total,
            currentFile: "",
            status: "building",
            phase: "reconcile",
          });
        }
      }

      const track = allTracks[i];
      const row = rowsByTrack.get(track.id);
      const destPath = path.join(
        lib.path,
        this._computeShadowRelPath(track, codecConfig, libraryFolderPaths, passThrough)
      );
      const st = this._statOnDisk(destPath);

      if (st === null) {
        // File absent. A row pointing at it is stale — drop it so the track is
        // re-encoded instead of being skipped as already-synced.
        if (row) {
          pendingDrop.push(row.id);
          result.dropped++;
          maybeFlush();
        }
        continue;
      }

      const sameRow = row && this._samePath(row.shadow_path, destPath);

      if (sameRow && row.status === "synced") {
        if (row.file_size == null || row.mtime == null) {
          // Written before the stat columns existed. We produced this file
          // ourselves, so trust it and just record the baseline.
          pendingStat.push([st.size, Math.floor(st.mtimeMs), row.id]);
          result.backfilled++;
          maybeFlush();
          continue;
        }
        if (row.file_size === st.size && row.mtime === Math.floor(st.mtimeMs)) {
          result.verified++;
          continue;
        }
      }

      // Unknown file, or one that changed under us — it has to be opened.
      candidates.push({ track, destPath, row });
    }

    if (candidates.length === 0) {
      flush();
      return result;
    }

    // ---- Phase 2: probe. Real async I/O, so yielding each turn is free. ----
    const extractor = new MetadataExtractor();

    for (let i = 0; i < candidates.length; i++) {
      await yieldEventLoop();
      if (signal?.aborted) {
        flush();
        result.cancelled = true;
        return result;
      }

      const { track, destPath, row } = candidates[i];

      progressCallback?.({
        shadowLibraryId: shadowLibId,
        processed: Math.min(total, i + 1),
        total,
        currentFile: track.filename,
        status: "building",
        phase: "reconcile",
      });

      const st = this._statOnDisk(destPath);
      if (st === null) continue; // vanished between the two phases

      const trackTarget: CodecMatchTarget = {
        ...target,
        sourceDurationSec: track.duration > 0 ? track.duration : null,
      };

      let verdict: MatchResult;
      if (shouldPassThrough(track, passThrough)) {
        // A copied source is identified by being the same size as the source,
        // not by probing: the probe would compare it against the library's
        // codec, which it deliberately is not in.
        verdict =
          track.fileSize > 0 && st.size === track.fileSize
            ? { ok: true }
            : { ok: false, reason: `size ${st.size} ≠ source ${track.fileSize}` };
      } else if (canSkipProbe(trackTarget)) {
        // MPC: opening the file means a synchronous whole-file read, and the
        // unambiguous .mpc destination already tells us as much as a probe.
        verdict = { ok: true };
      } else {
        const info = await extractor.extractAudioInfo(findOnDisk(destPath));
        result.probed++;
        verdict = audioMatchesCodecConfig(info, trackTarget);
      }

      if (verdict.ok) {
        if (row && this._samePath(row.shadow_path, destPath) && row.status === "synced") {
          pendingStat.push([st.size, Math.floor(st.mtimeMs), row.id]);
          result.verified++;
        } else {
          pendingAdopt.push([
            track.id,
            destPath,
            st.size,
            Math.floor(st.mtimeMs),
          ]);
          result.adopted++;
        }
      } else {
        // Wrong format at our destination. Leave the file alone — the encoder
        // overwrites it — but drop any row claiming it is good.
        if (row) {
          pendingDrop.push(row.id);
          result.dropped++;
        }
        result.rejected++;
        progressCallback?.({
          shadowLibraryId: shadowLibId,
          processed: Math.min(total, i + 1),
          total,
          currentFile: track.filename,
          status: "building",
          phase: "reconcile",
          logMessage: `Will re-encode ${track.filename} — ${verdict.reason}`,
          logLevel: "skip",
        });
      }
      maybeFlush();
    }

    flush();
    return result;
  }

  // ------------------------------------------------------------------
  // Build
  // ------------------------------------------------------------------

  /**
   * Transcode every primary-library track into the shadow library.
   *
   * Long-running; supports progress callbacks and AbortSignal cancellation.
   */
  async buildShadowLibrary(
    shadowLibId: number,
    allTracks: Track[],
    libraryFolderPaths: Map<number, string>,
    progressCallback?: (progress: ShadowBuildProgress) => void,
    signal?: AbortSignal
  ): Promise<void> {
    const lib = this.getShadowLibraryById(shadowLibId);
    if (!lib) throw new Error(`Shadow library ${shadowLibId} not found`);
    const rootConflict = this.rootConflictFor(shadowLibId);
    if (rootConflict) throw new Error(rootConflict);

    const codecConfig = this.stmtGetCodecConfig.get(
      lib.codecConfigId
    ) as CodecConfigRow | undefined;
    if (!codecConfig) throw new Error("Codec configuration not found");

    this.stmtSetStatus.run("building", shadowLibId);
    const total = allTracks.length;

    // Adopt whatever is already correctly encoded on disk before spending any
    // CPU. Cheap when there is nothing to adopt.
    const rec = await this.reconcileShadowLibrary(
      shadowLibId,
      allTracks,
      libraryFolderPaths,
      progressCallback,
      signal
    );

    if (rec.cancelled) {
      this.stmtSetStatus.run("paused", shadowLibId);
      progressCallback?.({
        shadowLibraryId: shadowLibId,
        processed: 0,
        total,
        currentFile: "",
        status: "paused",
        phase: "reconcile",
        logMessage: "Build paused while checking existing files — will resume on next launch",
        logLevel: "info",
      });
      return;
    }

    if (rec.adopted > 0 || rec.dropped > 0 || rec.rejected > 0) {
      const parts: string[] = [];
      if (rec.adopted > 0) parts.push(`${rec.adopted} adopted`);
      if (rec.dropped > 0) parts.push(`${rec.dropped} stale entries removed`);
      if (rec.rejected > 0) parts.push(`${rec.rejected} mismatched (will re-encode)`);
      progressCallback?.({
        shadowLibraryId: shadowLibId,
        processed: total,
        total,
        currentFile: "",
        status: "building",
        phase: "reconcile",
        logMessage: `Reconciled existing files — ${parts.join(", ")}`,
        logLevel: "info",
      });
    }

    // Nothing here re-opens a file it is about to skip: `_transcodeTrack`
    // returns "skipped" on row+file existence alone, and the reconcile above
    // trusts a stored size+mtime without parsing the file at all. So a defect in
    // what an *earlier* version of the transcoder wrote survives every rebuild
    // and every rescan. The remedy is to delete the shadow library *with its
    // files* and create it again, which re-encodes them from the source; there
    // is deliberately no in-place tag repair any more.
    const settings = this._buildConversionSettings(codecConfig, lib.vbrEnabled);

    let converted = 0;
    let copied = 0;
    let skipped = 0;
    let errors = 0;

    const yieldEventLoop = (): Promise<void> =>
      new Promise((resolve) => setImmediate(resolve));

    for (let i = 0; i < allTracks.length; i++) {
      await yieldEventLoop();

      if (signal?.aborted) {
        this.stmtSetStatus.run("paused", shadowLibId);
        progressCallback?.({
          shadowLibraryId: shadowLibId,
          processed: i,
          total,
          currentFile: "",
          status: "paused",
          logMessage: `Build paused (${converted} converted, ${copied} copied as-is, ${skipped} skipped, ${errors} errors) — will resume on next launch`,
          logLevel: "info",
        });
        return;
      }

      const track = allTracks[i];

      progressCallback?.({
        shadowLibraryId: shadowLibId,
        processed: i,
        total,
        currentFile: track.filename,
        status: "building",
        logMessage: `Converting: ${track.filename}`,
        logLevel: "info",
      });

      let lastLogTime = 0;
      const LOG_THROTTLE_MS = 200;
      const logCallback = progressCallback
        ? (line: string) => {
            const trimmed = line.trim();
            if (!trimmed) return;
            const now = Date.now();
            const isError = /error|failed|invalid/i.test(trimmed);
            const throttleOk = now - lastLogTime >= LOG_THROTTLE_MS;
            if (isError || throttleOk) {
              lastLogTime = now;
              progressCallback({
                shadowLibraryId: shadowLibId,
                processed: i,
                total,
                currentFile: track.filename,
                status: "building",
                logMessage: trimmed,
                logLevel: isError ? "error" : "info",
              });
            }
          }
        : undefined;

      try {
        const result = await this._transcodeTrack(
          track,
          lib,
          codecConfig,
          settings,
          libraryFolderPaths,
          signal,
          logCallback
        );

        if (result === "skipped") {
          skipped++;
          progressCallback?.({
            shadowLibraryId: shadowLibId,
            processed: i + 1,
            total,
            currentFile: track.filename,
            status: "building",
            logMessage: `Skipped (already exists): ${track.filename}`,
            logLevel: "skip",
          });
        } else if (result === "copied") {
          copied++;
          progressCallback?.({
            shadowLibraryId: shadowLibId,
            processed: i + 1,
            total,
            currentFile: track.filename,
            status: "building",
            logMessage: `Copied as-is (already lossy): ${track.filename}`,
            logLevel: "success",
          });
        } else {
          converted++;
          progressCallback?.({
            shadowLibraryId: shadowLibId,
            processed: i + 1,
            total,
            currentFile: track.filename,
            status: "building",
            logMessage: `Converted: ${track.filename}`,
            logLevel: "success",
          });
        }
      } catch (err) {
        errors++;
        const msg = err instanceof Error ? err.message : String(err);
        this.stmtInsertTrack.run(
          shadowLibId,
          track.id,
          "",
          "error",
          msg
        );
        progressCallback?.({
          shadowLibraryId: shadowLibId,
          processed: i + 1,
          total,
          currentFile: track.filename,
          status: "building",
          logMessage: `Error: ${track.filename} — ${msg}`,
          logLevel: "error",
        });
      }
    }

    progressCallback?.({
      shadowLibraryId: shadowLibId,
      processed: total,
      total,
      currentFile: "",
      status: "building",
      logMessage: "Copying album artwork...",
      logLevel: "info",
    });

    try {
      const artworkResult = await copyArtworkToShadowLibrary(
        allTracks,
        libraryFolderPaths,
        lib.path,
        (msg) =>
          progressCallback?.({
            shadowLibraryId: shadowLibId,
            processed: total,
            total,
            currentFile: "",
            status: "building",
            logMessage: msg,
            logLevel: "info",
          }),
        signal
      );
      if (
        artworkResult.copied > 0 ||
        artworkResult.skipped > 0 ||
        artworkResult.errors > 0
      ) {
        const parts: string[] = [];
        if (artworkResult.copied > 0) parts.push(`${artworkResult.copied} copied`);
        if (artworkResult.skipped > 0) parts.push(`${artworkResult.skipped} skipped`);
        if (artworkResult.errors > 0) parts.push(`${artworkResult.errors} error(s)`);
        progressCallback?.({
          shadowLibraryId: shadowLibId,
          processed: total,
          total,
          currentFile: "",
          status: "building",
          logMessage: `Album artwork: ${parts.join(", ")}.`,
          logLevel: "info",
        });
      }
    } catch (err) {
      if (err instanceof SyncCancelled) {
        this.stmtSetStatus.run("paused", shadowLibId);
        progressCallback?.({
          shadowLibraryId: shadowLibId,
          processed: total,
          total,
          currentFile: "",
          status: "paused",
          logMessage: `Build paused during artwork copy — will resume on next launch`,
          logLevel: "info",
        });
        throw err;
      }
      progressCallback?.({
        shadowLibraryId: shadowLibId,
        processed: total,
        total,
        currentFile: "",
        status: "building",
        logMessage: `Artwork copy error: ${err instanceof Error ? err.message : String(err)}`,
        logLevel: "error",
      });
    }

    const hasErrors = errors > 0;
    this.stmtSetStatus.run(hasErrors ? "error" : "ready", shadowLibId);
    progressCallback?.({
      shadowLibraryId: shadowLibId,
      processed: total,
      total,
      currentFile: "",
      status: hasErrors ? "error" : "complete",
      logMessage: `${hasErrors ? "Build failed" : "Build complete"} — ${converted} converted, ${
        copied > 0 ? `${copied} copied as-is, ` : ""
      }${skipped} skipped${
        rec.adopted > 0 ? ` (${rec.adopted} adopted)` : ""
      }, ${errors} errors`,
      logLevel: hasErrors ? "error" : "info",
    });
  }

  // ------------------------------------------------------------------
  // Propagation
  // ------------------------------------------------------------------

  /**
   * Propagate newly added or updated tracks to all ready shadow libraries.
   */
  async propagateAddedOrUpdated(
    trackPaths: string[],
    getTrackByPath: (p: string) => Track | undefined,
    libraryFolderPaths: Map<number, string>,
    signal?: AbortSignal
  ): Promise<void> {
    const ready = this.getShadowLibraries().filter(
      (l) => l.status === "ready"
    );
    // Never transcode into a root that overlaps the user's own data — a
    // same-extension codec there writes over the original.
    const unsafe = this._unsafeRootIds(ready);
    const libs = ready.filter((l) => !unsafe.has(l.id));
    if (libs.length === 0 || trackPaths.length === 0) return;

    const tracksToPropagate: Track[] = [];
    for (const tp of trackPaths) {
      const track = getTrackByPath(tp);
      if (track) tracksToPropagate.push(track);
    }
    if (tracksToPropagate.length === 0) return;

    for (const lib of libs) {
      if (signal?.aborted) return;

      const codecConfig = this.stmtGetCodecConfig.get(
        lib.codecConfigId
      ) as CodecConfigRow | undefined;
      if (!codecConfig) continue;
      const settings = this._buildConversionSettings(codecConfig, lib.vbrEnabled);

      for (const track of tracksToPropagate) {
        if (signal?.aborted) return;

        try {
          await this._transcodeTrack(
            track,
            lib,
            codecConfig,
            settings,
            libraryFolderPaths,
            signal
          );
        } catch { /* logged at track level */ }
      }

      try {
        await copyArtworkToShadowLibrary(
          tracksToPropagate,
          libraryFolderPaths,
          lib.path,
          undefined,
          signal
        );
      } catch { /* best effort; do not fail propagation */ }
    }
  }

  /**
   * Remove shadow copies when primary tracks are deleted.
   */
  propagateRemovedByPath(trackPaths: string[]): void {
    if (trackPaths.length === 0) return;

    const libs = this.getShadowLibraries();
    if (libs.length === 0) return;

    const trackIds = this.db
      .prepare(
        `SELECT id, path FROM tracks WHERE path IN (${
          trackPaths.map(() => "?").join(",")
        })`
      )
      .all(...trackPaths) as { id: number; path: string }[];

    const idSet = new Set(trackIds.map((t) => t.id));
    this.propagateRemovedByIds([...idSet]);
  }

  /**
   * Remove shadow copies by source track IDs from all shadow libraries.
   */
  propagateRemovedByIds(trackIds: number[]): void {
    if (trackIds.length === 0) return;
    const libs = this.getShadowLibraries();
    // In a root that overlaps the library, a removed track's `shadow_path` can
    // be a *different* original (song.flac's MP3 "shadow" adopted from the
    // song.mp3 beside it). Drop the row, keep the file.
    const unsafe = this._unsafeRootIds(libs);

    for (const lib of libs) {
      for (const trackId of trackIds) {
        const st = this.stmtGetTrackBySource.get(
          lib.id,
          trackId
        ) as ShadowTrackRow | undefined;
        if (!st) continue;

        try {
          if (!unsafe.has(lib.id) && st.shadow_path && fs.existsSync(st.shadow_path)) {
            fs.unlinkSync(st.shadow_path);
          }
        } catch { /* best effort */ }

        this.stmtDeleteTrackBySource.run(lib.id, trackId);
      }
    }
  }

  /**
   * Delete shadow files by absolute path, for tracks whose `shadow_tracks` rows
   * are already gone.
   *
   * `LibraryScanner.deleteRemovedTracks()` removes those rows by hand inside a
   * `foreign_keys = OFF` transaction, so by the time the scan propagates its
   * removals `propagateRemovedByIds()` can no longer resolve a `shadow_path`.
   * The scan therefore captures the paths first and hands them here. Without
   * this, renaming an album folder in the primary library leaves the old
   * transcodes on disk and the shadow library accumulates duplicate albums.
   *
   * Paths outside a known shadow-library root are ignored: this deletes files,
   * and a stale or malformed row must never be able to reach elsewhere on disk.
   */
  deleteOrphanedShadowFiles(shadowPaths: string[]): number {
    if (shadowPaths.length === 0) return 0;

    const all = this.getShadowLibraries();
    const unsafe = this._unsafeRootIds(all);
    const roots = all
      .filter((l) => !unsafe.has(l.id))
      .map((l) => path.resolve(l.path));
    if (roots.length === 0) return 0;

    /** Directories a deletion emptied, grouped by the root they belong to. */
    const emptiedByRoot = new Map<string, Set<string>>();
    let deleted = 0;

    for (const p of shadowPaths) {
      if (!p) continue;
      const resolved = path.resolve(p);
      const root = roots.find(
        (r) => resolved === r || resolved.startsWith(r + path.sep)
      );
      if (!root) continue;

      try {
        if (fs.existsSync(resolved)) {
          fs.unlinkSync(resolved);
          deleted++;
        }
        const dirs = emptiedByRoot.get(root) ?? new Set<string>();
        dirs.add(path.dirname(resolved));
        emptiedByRoot.set(root, dirs);
      } catch {
        /* best effort */
      }
    }

    // A renamed album leaves its old directory empty; drop it so the shadow
    // tree keeps matching the library instead of filling with dead folders.
    // Only the directories we deleted from are considered — sweeping each whole
    // root would re-walk the entire shadow tree to reclaim a handful of folders,
    // and the configured root itself must survive even when it empties.
    for (const [root, dirs] of emptiedByRoot) {
      removeEmptiedDirsSync(dirs, root);
    }

    return deleted;
  }

  /**
   * One-shot cleanup: delete files in a shadow library that the main library no
   * longer accounts for.
   *
   * A shadow library is a faithful copy of the library in another codec, so
   * anything it holds without a `shadow_tracks` row is dead weight. Such files
   * accumulated before the scan learned to capture `removedShadowPaths`: a
   * renamed or deleted album left its transcodes behind with nothing pointing
   * at them, and no code path could ever find them again. This walks the tree
   * and removes them.
   *
   * Artwork is preserved for albums that still exist — see `decidePrune`.
   * A library whose codec configuration is missing is refused: without it we
   * cannot tell a stale file from a correctly-encoded one.
   */
  async pruneOrphanedFiles(shadowLibId: number): Promise<{
    deleted: number;
    bytesFreed: number;
    scanned: number;
  }> {
    const lib = this.getShadowLibraryById(shadowLibId);
    if (!lib) throw new Error(`Shadow library #${shadowLibId} not found`);
    // The prune deletes every audio file under the root it cannot account for.
    // That is only a cleanup when the root holds nothing but this library's
    // output; aimed at a library folder it is "delete every original".
    const rootConflict = this.rootConflictFor(shadowLibId);
    if (rootConflict) {
      throw new Error(`"${lib.name}" cannot be pruned: ${rootConflict}`);
    }
    if (lib.codecConfigMissing) {
      throw new Error(
        `"${lib.name}" is missing its codec configuration — delete and recreate it instead of pruning.`
      );
    }

    const root = path.resolve(lib.path);
    if (!fs.existsSync(root)) {
      // An unreachable root must never be read as "every file is an orphan" —
      // the same failure mode the reconcile pass guards against.
      throw new Error(
        `"${lib.name}" folder is not reachable (${lib.path}). Connect it and try again.`
      );
    }

    const known = new Set<string>();
    for (const r of this.stmtGetShadowTracksByLib.all(
      shadowLibId
    ) as ShadowTrackRow[]) {
      if (r.shadow_path) known.add(normalizePath(path.resolve(r.shadow_path)));
    }

    // Every filesystem call below is awaited and the loops yield, because this
    // walks an entire shadow tree from an ipcMain handler: doing it
    // synchronously froze the window — including the "Pruning…" spinner meant
    // to show it was working — for as long as the walk took.
    const entries: ShadowFileEntry[] = [];
    // `dir` is always already absolute (the walk starts at a resolved root and
    // only ever path.joins onto it), so its normalized form is computed once per
    // directory rather than twice per file.
    const walk = async (dir: string): Promise<void> => {
      let dirents: Dirent[];
      try {
        dirents = await fsp.readdir(dir, { withFileTypes: true });
      } catch {
        return; // unreadable subtree: leave it entirely alone
      }
      const normalizedDir = normalizePath(dir);
      for (const d of dirents) {
        const full = path.join(dir, d.name);
        if (d.isDirectory()) {
          await walk(full);
          continue;
        }
        // Symlinks report false here, so the walk never follows one out of the
        // tree and never offers one up for deletion.
        if (!d.isFile()) continue;
        try {
          const st = await fsp.stat(full);
          entries.push({
            path: full,
            normalizedPath: normalizePath(full),
            normalizedDir,
            size: st.size,
          });
        } catch {
          /* vanished mid-walk: not our problem, and not deletable */
        }
        if (entries.length % PRUNE_YIELD_EVERY === 0) await yieldToEventLoop();
      }
    };
    await walk(root);

    const { orphans } = decidePrune(entries, known);

    let deleted = 0;
    let bytesFreed = 0;
    const emptiedDirs = new Set<string>();
    for (const [i, o] of orphans.entries()) {
      // Defence in depth: never touch anything outside this library's root.
      const resolved = path.resolve(o.path);
      if (resolved !== root && !resolved.startsWith(root + path.sep)) continue;
      try {
        await fsp.unlink(resolved);
        deleted++;
        bytesFreed += o.size;
        emptiedDirs.add(path.dirname(resolved));
      } catch {
        /* best effort */
      }
      if (i % PRUNE_YIELD_EVERY === 0) await yieldToEventLoop();
    }

    // Drop the album folders the deletions just emptied, without removing the
    // configured root itself. Only the directories we actually deleted from are
    // considered — a full-tree sweep would re-walk everything we just walked.
    await removeEmptiedDirs(emptiedDirs, root);

    return { deleted, bytesFreed, scanned: entries.length };
  }

  /**
   * Look up shadow tracks for a given shadow library, keyed by source track ID.
   *
   * The size is the *transcode's*, which is what a device sourcing from this
   * shadow library actually receives — see `remapTrackMapToShadow()`.
   */
  getShadowTrackMap(
    shadowLibId: number
  ): Map<number, ShadowTrackRef> {
    const rows = this.stmtGetShadowTracksByLib.all(
      shadowLibId
    ) as ShadowTrackRow[];
    const map = new Map<number, ShadowTrackRef>();
    for (const r of rows) {
      if (r.status === "synced") {
        map.set(r.source_track_id, { path: r.shadow_path, fileSize: r.file_size });
      }
    }
    return map;
  }

  // ------------------------------------------------------------------
  // Private helpers
  // ------------------------------------------------------------------

  /**
   * Compare two shadow paths for identity. Stored paths are NFC (the DB
   * convention) while a path we just joined may carry whatever form the source
   * filename had, so a raw `===` misses matches on decomposed filenames.
   */
  private _samePath(a: string, b: string): boolean {
    return normalizePath(a) === normalizePath(b);
  }

  /** Stat a stored path, resolving NFC↔NFD on disk. Null when absent. */
  private _statOnDisk(p: string): fs.Stats | null {
    if (!p) return null;
    try {
      return fs.statSync(findOnDisk(p));
    } catch {
      return null;
    }
  }

  private async _transcodeTrack(
    track: Track,
    lib: ShadowLibrary,
    codecConfig: CodecConfigRow,
    settings: ConversionSettings,
    libraryFolderPaths: Map<number, string>,
    signal?: AbortSignal,
    logCallback?: (line: string) => void
  ): Promise<"converted" | "copied" | "skipped"> {
    const passThrough = this._passThroughTarget(
      codecConfig,
      lib.vbrEnabled,
      lib.passthroughLossy
    );
    const relPath = this._computeShadowRelPath(
      track,
      codecConfig,
      libraryFolderPaths,
      passThrough
    );
    const destPath = path.join(lib.path, relPath);

    const existing = this.stmtGetTrackBySource.get(
      lib.id,
      track.id
    ) as ShadowTrackRow | undefined;
    // Compare through _samePath / _statOnDisk rather than raw string + existsSync:
    // the reconcile pass seeds NFC-normalized paths, and on a filesystem that
    // stores NFD the raw check would miss both and re-encode everything.
    if (
      existing?.status === "synced" &&
      this._samePath(existing.shadow_path, destPath) &&
      this._statOnDisk(destPath) !== null
    ) {
      return "skipped";
    }

    fs.mkdirSync(path.dirname(destPath), { recursive: true });

    if (shouldPassThrough(track, passThrough)) {
      const copied = await this._copyTrack(track, lib, destPath, logCallback);
      this._removeSupersededFile(lib, existing, destPath);
      return copied;
    }

    const settingsWithMeta: ConversionSettings = {
      ...settings,
      metadata: trackToConversionMetadata(track),
    };

    const ok = await convertWithCodec(
      findOnDisk(track.path),
      destPath,
      settingsWithMeta,
      logCallback,
      signal
    );

    if (ok) {
      // Record the stat baseline so a later reconcile can trust this row
      // without re-opening the file.
      const st = this._statOnDisk(destPath);
      this.stmtInsertSyncedTrack.run(
        lib.id,
        track.id,
        destPath,
        st?.size ?? null,
        st ? Math.floor(st.mtimeMs) : null
      );
      this._removeSupersededFile(lib, existing, destPath);
      return "converted";
    } else {
      this.stmtInsertTrack.run(
        lib.id,
        track.id,
        destPath,
        "error",
        "Conversion failed"
      );
      throw new Error("Conversion failed");
    }
  }

  /**
   * Copy a lossy source into the shadow as it is (issue #162). Written straight
   * to its destination: an interrupted copy leaves a file whose size differs
   * from the source and no `synced` row, so the next reconcile rejects it and
   * the next build copies it again.
   */
  private async _copyTrack(
    track: Track,
    lib: ShadowLibrary,
    destPath: string,
    logCallback?: (line: string) => void
  ): Promise<"copied"> {
    try {
      await fsp.copyFile(findOnDisk(track.path), destPath);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logCallback?.(`Copy error: ${msg}`);
      try {
        await fsp.unlink(destPath);
      } catch { /* nothing was written */ }
      this.stmtInsertTrack.run(lib.id, track.id, destPath, "error", `Copy failed: ${msg}`);
      throw new Error(`Copy failed: ${msg}`);
    }
    const st = this._statOnDisk(destPath);
    this.stmtInsertSyncedTrack.run(
      lib.id,
      track.id,
      destPath,
      st?.size ?? null,
      st ? Math.floor(st.mtimeMs) : null
    );
    return "copied";
  }

  /**
   * Delete the file a track's previous row pointed at, once a new one has been
   * written somewhere else. With lossy pass-through a source replaced by one of
   * a different bitrate moves between a copy (`song.mp3`) and a transcode
   * (`song.m4a`); the row is replaced, so without this the old file would be
   * left with nothing pointing at it.
   *
   * Only a file inside this library's root that no other row of the library
   * still claims is touched. Callers have already refused a root that overlaps
   * the user's data (`rootConflictFor`).
   */
  private _removeSupersededFile(
    lib: ShadowLibrary,
    previous: ShadowTrackRow | undefined,
    destPath: string
  ): void {
    const old = previous?.shadow_path;
    if (!old || this._samePath(old, destPath)) return;
    const root = path.resolve(lib.path);
    const resolved = path.resolve(old);
    if (!resolved.startsWith(root + path.sep)) return;
    const { n } = this.stmtCountByShadowPath.get(lib.id, old) as { n: number };
    if (n > 0) return;
    try {
      fs.unlinkSync(findOnDisk(resolved));
      removeEmptiedDirsSync(new Set([path.dirname(resolved)]), root);
    } catch { /* already gone, or not ours to remove */ }
  }

  private _passThroughTarget(
    codecConfig: CodecConfigRow,
    vbrEnabled: boolean,
    passthroughLossy: boolean
  ): PassThroughTarget {
    return {
      enabled: passthroughLossy,
      codecName: codecConfig.codec_name,
      bitrateKbps: codecConfig.bitrate_value,
      vbrEnabled,
    };
  }

  /**
   * Where a track lives inside the shadow root. Every pass — reconcile, build,
   * propagate — computes it through here, so they agree on one destination. A
   * passed-through source keeps its own extension: it *is* the source file.
   */
  private _computeShadowRelPath(
    track: Track,
    codecConfig: CodecConfigRow,
    libraryFolderPaths: Map<number, string>,
    passThrough: PassThroughTarget
  ): string {
    const basePath = libraryFolderPaths.get(track.libraryFolderId);
    let relPath: string;
    if (basePath && track.path.startsWith(basePath)) {
      relPath = track.path.slice(basePath.length).replace(/^[/\\]+/, "");
    } else {
      relPath = track.filename;
    }

    if (shouldPassThrough(track, passThrough)) return relPath;

    const codecLower = codecConfig.codec_name.toLowerCase();
    return updateExtension(relPath, codecLower);
  }

  private _buildConversionSettings(
    codecConfig: CodecConfigRow,
    vbrEnabled = false
  ): ConversionSettings {
    const codec = codecConfig.codec_name.toLowerCase();
    const settings: ConversionSettings = {
      codec,
      transfer_mode: "convert",
      vbr: vbrEnabled,
    };

    if (codecConfig.bitrate_value != null) {
      settings.bitrate = codecConfig.bitrate_value;
    }
    if (codecConfig.quality_value != null) {
      settings.quality = codecConfig.quality_value;
      if (codec === "mpc") {
        settings.bitrate = codecConfig.quality_value;
      }
    }

    return settings;
  }

  private _rowToShadowLibrary(row: ShadowLibraryRow): ShadowLibrary {
    return {
      id: row.id,
      name: row.name,
      path: row.path,
      codecConfigId: row.codec_config_id,
      codecConfigName: row.codec_config_name,
      codecName: row.codec_name,
      codecBitrateValue: row.bitrate_value ?? null,
      codecQualityValue: row.quality_value ?? null,
      codecBitsPerSample: row.bits_per_sample ?? null,
      totalBytes: row.total_bytes ?? 0,
      vbrEnabled: !!row.vbr_enabled,
      passthroughLossy: !!row.passthrough_lossy,
      status: row.status as ShadowLibrary["status"],
      trackCount: row.track_count,
      createdAt: row.created_at,
      codecConfigMissing: row.codec_config_name === null,
    };
  }
}
