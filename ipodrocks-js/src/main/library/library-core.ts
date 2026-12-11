import Database from "better-sqlite3";
import path from "path";
import { LibraryFolder, LosslessVerdict, Track } from "../../shared/types";
import { normalizePath } from "../utils/normalize-path";

type ContentType = "music" | "podcast" | "audiobook";

interface TrackFilter {
  contentType?: ContentType;
  libraryFolderId?: number;
  limit?: number;
  offset?: number;
}

interface TrackRow {
  id: number;
  path: string;
  filename: string;
  title: string;
  track_number: number;
  disc_number: number;
  duration: number;
  bitrate: number;
  bits_per_sample: number;
  file_size: number;
  content_type: string;
  library_folder_id: number;
  file_hash: string;
  play_count: number;
  artist: string;
  album_artist: string;
  album: string;
  genre: string;
  codec: string;
  metadata_hash: string;
  rating: number | null;
  rating_source_device_id: number | null;
  rating_updated_at: string | null;
  rating_version: number;
  lossless_verdict: string | null;
  lossless_confidence: number | null;
  lossless_cutoff_hz: number | null;
  lossless_source: string | null;
  lossless_override: number | null;
  year: number | null;
  composer: string | null;
  comment: string | null;
  grouping: string | null;
}

interface LibraryFolderRow {
  id: number;
  name: string;
  path: string;
  content_type: string;
  created_at: string;
}

const VALID_CONTENT_TYPES = new Set(["music", "podcast", "audiobook"]);

const CODEC_MAP: Record<string, string> = {
  AAC: "AAC",
  ALAC: "ALAC",
  MP3: "MP3",
  FLAC: "FLAC",
  OGG: "OGG",
  VORBIS: "OGG",
  OPUS: "OPUS",
  PCM: "PCM",
  WAV: "PCM",
  AIFF: "PCM",
  MPC: "MPC",
  MUSEPACK: "MPC",
  M4A: "AAC",
  M4B: "AAC",
  "MPEG-4": "AAC",
};

const BASE_TRACKS_QUERY = `
  SELECT t.id, t.path, t.filename, t.title, t.track_number, t.disc_number,
         t.duration, t.bitrate, t.bits_per_sample, t.file_size, t.content_type,
         t.library_folder_id, t.file_hash, t.play_count,
         COALESCE(a.name, 'Unknown Artist') as artist,
         COALESCE(aa.name, a.name, 'Unknown Artist') as album_artist,
         COALESCE(al.title, 'Unknown Album') as album,
         COALESCE(g.name, 'Unknown Genre') as genre,
         COALESCE(c.name, 'Unknown Codec') as codec,
         t.metadata_hash,
         t.rating, t.rating_source_device_id, t.rating_updated_at,
         COALESCE(t.rating_version, 0) as rating_version,
         t.lossless_verdict, t.lossless_confidence, t.lossless_cutoff_hz,
         t.lossless_source, t.lossless_override,
         t.year, t.composer, t.comment, t.grouping
  FROM tracks t
  LEFT JOIN artists a ON t.artist_id = a.id
  LEFT JOIN albums al ON t.album_id = al.id
  LEFT JOIN artists aa ON al.artist_id = aa.id
  LEFT JOIN genres g ON t.genre_id = g.id
  LEFT JOIN codecs c ON t.codec_id = c.id
`;

/**
 * Core library management operations.
 *
 * Handles CRUD for library folders and tracks using a normalized schema
 * with get-or-create patterns for artists, albums, genres, and codecs.
 */
export class LibraryCore {
  private db: Database.Database;

  // Prepared statements cached for hot-path queries
  private stmtGetArtist: Database.Statement;
  private stmtInsertArtist: Database.Statement;
  private stmtGetAlbum: Database.Statement;
  private stmtInsertAlbum: Database.Statement;
  private stmtGetGenre: Database.Statement;
  private stmtInsertGenre: Database.Statement;
  private stmtGetCodec: Database.Statement;
  private stmtGetCodecFallback: Database.Statement;
  private stmtInsertCodecFallback: Database.Statement;
  private stmtUpsertTrack: Database.Statement;
  private stmtInsertFolder: Database.Statement;
  private stmtDeleteTrack: Database.Statement;
  private stmtGetTrackByPath: Database.Statement;

  constructor(db: Database.Database) {
    this.db = db;

    this.stmtGetArtist = db.prepare("SELECT id FROM artists WHERE name = ?");
    this.stmtInsertArtist = db.prepare("INSERT INTO artists (name) VALUES (?)");

    this.stmtGetAlbum = db.prepare(
      "SELECT id FROM albums WHERE title = ? AND artist_id = ?"
    );
    this.stmtInsertAlbum = db.prepare(
      "INSERT INTO albums (title, artist_id) VALUES (?, ?)"
    );

    this.stmtGetGenre = db.prepare("SELECT id FROM genres WHERE name = ?");
    this.stmtInsertGenre = db.prepare("INSERT INTO genres (name) VALUES (?)");

    this.stmtGetCodec = db.prepare("SELECT id FROM codecs WHERE name = ?");
    this.stmtGetCodecFallback = db.prepare(
      "SELECT id FROM codecs WHERE name = 'Unknown'"
    );
    this.stmtInsertCodecFallback = db.prepare(
      "INSERT INTO codecs (name, description) VALUES ('Unknown', 'Unknown or unsupported codec')"
    );

    this.stmtUpsertTrack = db.prepare(`
      INSERT INTO tracks(path, filename, title, track_number, disc_number,
        duration, bitrate, bits_per_sample, file_size, content_type,
        library_folder_id, artist_id, album_id, genre_id, codec_id,
        file_hash, metadata_hash)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(path) DO UPDATE SET
        filename=excluded.filename,
        title=excluded.title,
        track_number=excluded.track_number,
        disc_number=excluded.disc_number,
        duration=excluded.duration,
        bitrate=excluded.bitrate,
        bits_per_sample=excluded.bits_per_sample,
        file_size=excluded.file_size,
        content_type=excluded.content_type,
        library_folder_id=excluded.library_folder_id,
        artist_id=excluded.artist_id,
        album_id=excluded.album_id,
        genre_id=excluded.genre_id,
        codec_id=excluded.codec_id,
        file_hash=excluded.file_hash,
        metadata_hash=excluded.metadata_hash
    `);

    this.stmtInsertFolder = db.prepare(
      "INSERT INTO library_folders (name, path, content_type) VALUES (?, ?, ?)"
    );

    this.stmtDeleteTrack = db.prepare("DELETE FROM tracks WHERE path = ?");

    this.stmtGetTrackByPath = db.prepare(
      BASE_TRACKS_QUERY + " WHERE t.path = ?"
    );

    this.purgeMacosMetadataTracks();
  }

  /**
   * Remove any track rows whose filename starts with "._" (AppleDouble sidecars
   * macOS writes onto FAT32/exFAT/network volumes). Idempotent — once cleaned,
   * the scanner filter prevents reintroduction, so subsequent runs are no-ops.
   */
  private purgeMacosMetadataTracks(): void {
    const rows = this.db
      .prepare("SELECT id, path FROM tracks")
      .all() as { id: number; path: string }[];
    const staleIds = rows
      .filter((r) => path.basename(r.path).startsWith("._"))
      .map((r) => r.id);
    if (staleIds.length === 0) return;
    const del = this.db.prepare("DELETE FROM tracks WHERE id = ?");
    const tx = this.db.transaction((ids: number[]) => {
      for (const id of ids) del.run(id);
    });
    tx(staleIds);
    console.log(
      `[library] purged ${staleIds.length} AppleDouble (._) track row(s)`
    );
  }

  /**
   * Add a new library folder.
   *
   * @param name - Display name for the folder
   * @param folderPath - Full path to the folder
   * @param contentType - 'music' or 'podcast'
   * @returns ID of the newly created folder
   * @throws If contentType is invalid
   */
  addLibraryFolder(
    name: string,
    folderPath: string,
    contentType: ContentType
  ): number {
    if (!VALID_CONTENT_TYPES.has(contentType)) {
      throw new Error("contentType must be 'music', 'podcast', or 'audiobook'");
    }
    const resolved = normalizePath(path.resolve(folderPath));
    const info = this.stmtInsertFolder.run(name, resolved, contentType);
    return Number(info.lastInsertRowid);
  }

  /**
   * Modify an existing library folder.
   *
   * @returns true if the folder was updated, false if not found
   */
  modifyLibraryFolder(
    folderId: number,
    name: string,
    folderPath: string,
    contentType: ContentType
  ): boolean {
    if (!VALID_CONTENT_TYPES.has(contentType)) {
      throw new Error("contentType must be 'music', 'podcast', or 'audiobook'");
    }
    const resolved = normalizePath(path.resolve(folderPath));
    const info = this.db
      .prepare(
        "UPDATE library_folders SET name = ?, path = ?, content_type = ? WHERE id = ?"
      )
      .run(name, resolved, contentType, folderId);
    return info.changes > 0;
  }

  /**
   * Get library folders, optionally filtered by content type.
   *
   * @param contentType - Optional filter
   * @returns Array of library folder objects
   */
  getLibraryFolders(contentType?: ContentType): LibraryFolder[] {
    let rows: LibraryFolderRow[];
    if (contentType) {
      rows = this.db
        .prepare(
          "SELECT id, name, path, content_type, created_at FROM library_folders WHERE content_type = ?"
        )
        .all(contentType) as LibraryFolderRow[];
    } else {
      rows = this.db
        .prepare(
          "SELECT id, name, path, content_type, created_at FROM library_folders"
        )
        .all() as LibraryFolderRow[];
    }

    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      path: r.path,
      contentType: r.content_type,
    }));
  }

  /**
   * Add or update a track in the library using normalized schema.
   *
   * Uses get-or-create for artists, albums, genres, and codec lookup.
   * The entire operation runs inside a transaction for atomicity.
   *
   * @param trackPath - Full file path
   * @param filename - Just the filename
   * @param title - Track title
   * @param trackNumber - Track number (e.g. "1/16")
   * @param discNumber - Disc number (e.g. "1/2")
   * @param duration - Duration in seconds
   * @param bitrate - Bitrate in bps
   * @param bitsPerSample - Bits per sample for lossless formats
   * @param fileSize - File size in bytes
   * @param contentType - 'music' or 'podcast'
   * @param libraryFolderId - ID of the library folder
   * @param artistName - Artist name (the per-track artist)
   * @param albumTitle - Album title
   * @param albumArtistName - Album artist; keys the album row (issue #113)
   * @param genreName - Genre name
   * @param codecName - Codec name (auto-normalized)
   * @param fileHash - SHA256 of file content
   * @param metadataHash - Hash of core metadata fields
   */
  addOrUpdateTrack(
    trackPath: string,
    filename: string,
    title: string,
    trackNumber: string,
    discNumber: string,
    duration: number | null,
    bitrate: number | null,
    bitsPerSample: number | null,
    fileSize: number | null,
    contentType: ContentType,
    libraryFolderId: number,
    artistName: string,
    albumTitle: string,
    genreName: string,
    codecName: string,
    fileHash: string,
    metadataHash: string | null = null,
    albumArtistName?: string
  ): void {
    const dbPath = normalizePath(trackPath);
    const doUpsert = this.db.transaction(() => {
      const artistId = this._getOrCreateArtist(artistName);
      // Issue #113: the album is keyed on the *album* artist so a compilation
      // stays a single row instead of one per track artist. Falls back to the
      // track artist when the tag is absent.
      const albumArtistId =
        albumArtistName && albumArtistName !== artistName
          ? this._getOrCreateArtist(albumArtistName)
          : artistId;
      const albumId = this._getOrCreateAlbum(albumTitle, albumArtistId);
      const genreId = this._getOrCreateGenre(genreName);
      const codecId = this._getCodecId(codecName);

      this.stmtUpsertTrack.run(
        dbPath,
        filename,
        title,
        trackNumber,
        discNumber,
        duration,
        bitrate,
        bitsPerSample,
        fileSize,
        contentType,
        libraryFolderId,
        artistId,
        albumId,
        genreId,
        codecId,
        fileHash,
        metadataHash
      );
    });
    doUpsert();
  }

  /**
   * Get tracks from the library with optional filtering.
   *
   * Performs JOINs to denormalize artist/album/genre/codec names.
   *
   * @param filter - Optional contentType, libraryFolderId, limit, offset
   * @returns Array of Track objects
   */
  getTracks(filter?: TrackFilter): Track[] {
    const conditions: string[] = [];
    const params: unknown[] = [];

    if (filter?.contentType) {
      conditions.push("t.content_type = ?");
      params.push(filter.contentType);
    }
    if (filter?.libraryFolderId != null) {
      conditions.push("t.library_folder_id = ?");
      params.push(filter.libraryFolderId);
    }

    let sql = BASE_TRACKS_QUERY;
    if (conditions.length > 0) {
      sql += " WHERE " + conditions.join(" AND ");
    }
    if (filter?.limit != null) {
      sql += " LIMIT ?";
      params.push(filter.limit);
    }
    if (filter?.offset != null) {
      sql += " OFFSET ?";
      params.push(filter.offset);
    }

    const rows = this.db.prepare(sql).all(...params) as TrackRow[];
    return rows.map(this._rowToTrack);
  }

  /**
   * Look up a single track by its file path.
   *
   * @returns Track or undefined if not found
   */
  getTrackByPath(trackPath: string): Track | undefined {
    const row = this.stmtGetTrackByPath.get(normalizePath(trackPath)) as
      | TrackRow
      | undefined;
    return row ? this._rowToTrack(row) : undefined;
  }

  /**
   * Delete a track by file path. Also removes playback_logs and playback_stats.
   *
   * @returns true if the track was deleted
   */
  deleteTrack(trackPath: string): boolean {
    const dbPath = normalizePath(trackPath);
    const row = this.db
      .prepare("SELECT id FROM tracks WHERE path = ?")
      .get(dbPath) as { id: number } | undefined;
    if (!row) return false;

    const trackId = row.id;
    // Every table keyed on tracks(id) has to be cleared by hand -- track
    // deletion elsewhere runs with foreign_keys = OFF, so no CASCADE fires and
    // this path must match it or the two disagree about what an orphan is.
    for (const sql of [
      "DELETE FROM playback_logs WHERE matched_track_id = ?",
      "DELETE FROM playback_stats WHERE track_id = ?",
      "DELETE FROM device_runtime_stats WHERE track_id = ?",
      "DELETE FROM runtime_play_deltas WHERE track_id = ?",
      "DELETE FROM device_track_ratings WHERE track_id = ?",
      "DELETE FROM rating_conflicts WHERE track_id = ?",
      "DELETE FROM rating_events WHERE track_id = ?",
    ]) {
      this.db.prepare(sql).run(trackId);
    }
    const info = this.stmtDeleteTrack.run(dbPath);
    return info.changes > 0;
  }

  /**
   * Return track file paths for a library folder (for propagation before delete).
   */
  getTrackPathsByFolderId(folderId: number): string[] {
    const rows = this.db
      .prepare("SELECT path FROM tracks WHERE library_folder_id = ?")
      .all(folderId) as { path: string }[];
    return rows.map((r) => r.path);
  }

  /**
   * Remove a library folder and optionally its tracks.
   *
   * @param folderId - ID of the folder to remove
   * @param removeTracks - Also remove all tracks in this folder
   * @returns true if the folder was removed
   */
  removeLibraryFolder(folderId: number, removeTracks = false): boolean {
    const folder = this.db
      .prepare("SELECT name, path FROM library_folders WHERE id = ?")
      .get(folderId) as { name: string; path: string } | undefined;
    if (!folder) return false;

    const countRow = this.db
      .prepare("SELECT COUNT(*) as cnt FROM tracks WHERE library_folder_id = ?")
      .get(folderId) as { cnt: number };
    const trackCount = countRow.cnt;

    if (trackCount > 0 && !removeTracks) {
      return false;
    }

    const doRemove = this.db.transaction(() => {
      if (removeTracks) {
        const trackIds = this.db
          .prepare("SELECT id FROM tracks WHERE library_folder_id = ?")
          .all(folderId) as { id: number }[];
        const ids = trackIds.map((r) => r.id);
        if (ids.length > 0) {
          const placeholders = ids.map(() => "?").join(",");
          for (const table of [
            ["playback_logs", "matched_track_id"],
            ["playback_stats", "track_id"],
            ["device_runtime_stats", "track_id"],
            ["runtime_play_deltas", "track_id"],
            ["device_track_ratings", "track_id"],
            ["rating_conflicts", "track_id"],
            ["rating_events", "track_id"],
          ] as const) {
            this.db
              .prepare(
                `DELETE FROM ${table[0]} WHERE ${table[1]} IN (${placeholders})`
              )
              .run(...ids);
          }
        }
        this.db
          .prepare("DELETE FROM tracks WHERE library_folder_id = ?")
          .run(folderId);
        const folderPathNorm = folder.path.replace(/\/$/, "") || folder.path;
        const likePattern = folderPathNorm + "/%";
        this.db
          .prepare("DELETE FROM content_hashes WHERE file_path LIKE ?")
          .run(likePattern);
      }
      this.db.prepare("DELETE FROM library_folders WHERE id = ?").run(folderId);
    });
    doRemove();
    return true;
  }

  // ------------------------------------------------------------------
  // Private helpers
  // ------------------------------------------------------------------

  private _getOrCreateArtist(artistName: string): number {
    const name =
      !artistName || !artistName.trim() ? "Unknown Artist" : artistName;
    const row = this.stmtGetArtist.get(name) as { id: number } | undefined;
    if (row) return row.id;
    const info = this.stmtInsertArtist.run(name);
    return Number(info.lastInsertRowid);
  }

  private _getOrCreateAlbum(albumTitle: string, artistId: number): number {
    const title =
      !albumTitle || !albumTitle.trim() ? "Unknown Album" : albumTitle;
    const row = this.stmtGetAlbum.get(title, artistId) as
      | { id: number }
      | undefined;
    if (row) return row.id;
    const info = this.stmtInsertAlbum.run(title, artistId);
    return Number(info.lastInsertRowid);
  }

  private _getOrCreateGenre(genreName: string): number {
    const name =
      !genreName || !genreName.trim() ? "Unknown Genre" : genreName;
    const row = this.stmtGetGenre.get(name) as { id: number } | undefined;
    if (row) return row.id;
    const info = this.stmtInsertGenre.run(name);
    return Number(info.lastInsertRowid);
  }

  /**
   * Resolve a codec name to its ID.
   * Normalizes the name (e.g. WAV→PCM, VORBIS→OGG) before lookup.
   * Falls back to "Unknown" if not found in the codecs table.
   */
  private _getCodecId(codecName: string): number {
    const raw = !codecName || !codecName.trim() ? "Unknown" : codecName;
    const normalized = this._normalizeCodecName(raw.toUpperCase());

    const row = this.stmtGetCodec.get(normalized) as
      | { id: number }
      | undefined;
    if (row) return row.id;

    const fallback = this.stmtGetCodecFallback.get() as
      | { id: number }
      | undefined;
    if (fallback) return fallback.id;

    const info = this.stmtInsertCodecFallback.run();
    return Number(info.lastInsertRowid);
  }

  private _normalizeCodecName(codec: string): string {
    return CODEC_MAP[codec.toUpperCase()] ?? "Unknown";
  }

  private _rowToTrack(row: TrackRow): Track {
    return {
      id: row.id,
      path: row.path,
      filename: row.filename,
      title: row.title,
      artist: row.artist,
      albumArtist: row.album_artist ?? row.artist,
      album: row.album,
      genre: row.genre,
      codec: row.codec,
      duration: row.duration,
      bitrate: row.bitrate,
      bitsPerSample: row.bits_per_sample,
      fileSize: row.file_size,
      contentType: row.content_type,
      libraryFolderId: row.library_folder_id,
      fileHash: row.file_hash,
      metadataHash: row.metadata_hash,
      trackNumber: row.track_number,
      discNumber: row.disc_number,
      playCount: row.play_count,
      rating: row.rating ?? null,
      ratingSourceDeviceId: row.rating_source_device_id ?? null,
      ratingUpdatedAt: row.rating_updated_at ?? null,
      ratingVersion: row.rating_version ?? 0,
      losslessVerdict: (row.lossless_verdict as LosslessVerdict | null) ?? null,
      losslessConfidence: row.lossless_confidence ?? null,
      losslessCutoffHz: row.lossless_cutoff_hz ?? null,
      losslessSource: row.lossless_source ?? null,
      losslessOverride: row.lossless_override === 1,
      year: row.year ?? null,
      composer: row.composer ?? null,
      comment: row.comment ?? null,
      grouping: row.grouping ?? null,
    };
  }
}
