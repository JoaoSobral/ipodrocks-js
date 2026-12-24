import { LibraryFolder, ShadowBuildProgress, ShadowLibrary, Track } from "../../shared/types";
import { AppDatabase } from "../database/database";
import { ContentHash, HashManager } from "./hash-manager";
import { LibraryCore } from "./library-core";
import { ShadowLibraryManager, type ShadowTrackRef } from "./shadow-library";

type ContentType = "music" | "podcast" | "audiobook";

interface TrackFilter {
  contentType?: ContentType;
  libraryFolderId?: number;
  limit?: number;
  offset?: number;
}

interface LibraryStats {
  totalTracks: number;
  totalAlbums: number;
  totalArtists: number;
  totalGenres: number;
  totalSizeBytes: number;
  podcastTrackCount: number;
  audiobookTrackCount: number;
}


/**
 * High-level library facade.
 *
 * Creates and owns the AppDatabase, LibraryCore, and HashManager instances.
 * Delegates track operations to LibraryCore and hash operations to HashManager.
 */
export class Library {
  /** Tail of the queue of shadow passes after scans. Never rejects. */
  private shadowPropagation: Promise<void> = Promise.resolve();

  private database: AppDatabase;
  private core: LibraryCore;
  private hashManager: HashManager;
  private shadowManager: ShadowLibraryManager;

  constructor(dbPath?: string) {
    this.database = new AppDatabase(dbPath);
    this.database.initialize();
    const conn = this.database.getConnection();
    this.core = new LibraryCore(conn);
    this.hashManager = new HashManager(conn);
    this.shadowManager = new ShadowLibraryManager(conn);
  }

  // ------------------------------------------------------------------
  // Library folders
  // ------------------------------------------------------------------

  addLibraryFolder(
    name: string,
    folderPath: string,
    contentType: ContentType
  ): number {
    return this.core.addLibraryFolder(name, folderPath, contentType);
  }

  modifyLibraryFolder(
    folderId: number,
    name: string,
    folderPath: string,
    contentType: ContentType
  ): boolean {
    return this.core.modifyLibraryFolder(folderId, name, folderPath, contentType);
  }

  getLibraryFolders(contentType?: ContentType): LibraryFolder[] {
    return this.core.getLibraryFolders(contentType);
  }

  removeLibraryFolder(folderId: number, removeTracks = false): boolean {
    if (removeTracks) {
      const paths = this.core.getTrackPathsByFolderId(folderId);
      if (paths.length > 0) {
        this.shadowManager.propagateRemovedByPath(paths);
      }
    }
    return this.core.removeLibraryFolder(folderId, removeTracks);
  }

  // ------------------------------------------------------------------
  // Tracks
  // ------------------------------------------------------------------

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
    this.core.addOrUpdateTrack(
      trackPath,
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
      artistName,
      albumTitle,
      genreName,
      codecName,
      fileHash,
      metadataHash,
      albumArtistName
    );
  }

  getTracks(filter?: TrackFilter): Track[] {
    return this.core.getTracks(filter);
  }

  getTrackByPath(trackPath: string): Track | undefined {
    return this.core.getTrackByPath(trackPath);
  }

  deleteTrack(trackPath: string): boolean {
    return this.core.deleteTrack(trackPath);
  }

  // ------------------------------------------------------------------
  // Hashes
  // ------------------------------------------------------------------

  computeFileHash(filePath: string): string {
    return this.hashManager.computeFileHash(filePath);
  }

  computeMetadataHash(metadata: Record<string, unknown>): string {
    return this.hashManager.computeMetadataHash(metadata);
  }

  computeContentHash(
    filePath: string,
    metadata: Record<string, unknown>
  ): ContentHash {
    return this.hashManager.computeContentHash(filePath, metadata);
  }

  getHash(filePath: string): ContentHash | null {
    return this.hashManager.getHash(filePath);
  }

  clearContentHashes(): number {
    return this.hashManager.clearAll();
  }

  storeHash(hash: ContentHash): boolean {
    return this.hashManager.storeHash(hash);
  }

  // ------------------------------------------------------------------
  // Stats
  // ------------------------------------------------------------------

  /**
   * Aggregate statistics across the library.
   * totalSizeBytes is computed by summing file_size from the tracks table
   * to avoid blocking the main thread with a synchronous directory walk.
   */
  getStats(): LibraryStats {
    const conn = this.database.getConnection();

    const row = conn.prepare(`
      SELECT
        COUNT(*) AS totalTracks,
        SUM(CASE WHEN content_type = 'podcast' THEN 1 ELSE 0 END) AS podcastTrackCount,
        SUM(CASE WHEN content_type = 'audiobook' THEN 1 ELSE 0 END) AS audiobookTrackCount,
        COALESCE(SUM(file_size), 0) AS totalSizeBytes
      FROM tracks
    `).get() as {
      totalTracks: number;
      podcastTrackCount: number;
      audiobookTrackCount: number;
      totalSizeBytes: number;
    };

    const counts = conn.prepare(`
      SELECT
        (SELECT COUNT(*) FROM albums) AS totalAlbums,
        (SELECT COUNT(*) FROM artists) AS totalArtists,
        (SELECT COUNT(*) FROM genres) AS totalGenres
    `).get() as {
      totalAlbums: number;
      totalArtists: number;
      totalGenres: number;
    };

    return {
      totalTracks: row.totalTracks,
      totalAlbums: counts.totalAlbums,
      totalArtists: counts.totalArtists,
      totalGenres: counts.totalGenres,
      totalSizeBytes: row.totalSizeBytes,
      podcastTrackCount: row.podcastTrackCount,
      audiobookTrackCount: row.audiobookTrackCount,
    };
  }

  // ------------------------------------------------------------------
  // Shadow Libraries
  // ------------------------------------------------------------------

  getShadowLibraries(): ShadowLibrary[] {
    return this.shadowManager.getShadowLibraries();
  }

  getShadowLibraryById(id: number): ShadowLibrary | undefined {
    return this.shadowManager.getShadowLibraryById(id);
  }

  createShadowLibrary(
    name: string,
    libPath: string,
    codecConfigId: number,
    vbrEnabled = false,
    passthroughLossy = false
  ): number {
    return this.shadowManager.createShadowLibrary(
      name,
      libPath,
      codecConfigId,
      vbrEnabled,
      passthroughLossy
    );
  }

  findConflictingShadowLibrary(
    name: string,
    libPath: string
  ): { field: "path" | "name"; name: string } | undefined {
    return this.shadowManager.findConflictingLibrary(name, libPath);
  }

  deleteShadowLibrary(id: number, removeFiles = true): boolean {
    return this.shadowManager.deleteShadowLibrary(id, removeFiles);
  }

  /** Demote any 'building' rows left over from a crash to 'paused' (startup). */
  markInterruptedShadowBuildsPaused(): void {
    this.shadowManager.markInterruptedBuildsPaused();
  }

  async buildShadowLibrary(
    shadowLibId: number,
    progressCallback?: (progress: ShadowBuildProgress) => void,
    signal?: AbortSignal
  ): Promise<void> {
    const allTracks = this.core.getTracks();
    const folders = this.core.getLibraryFolders();
    const folderPaths = new Map<number, string>();
    for (const f of folders) folderPaths.set(f.id, f.path);

    return this.shadowManager.buildShadowLibrary(
      shadowLibId,
      allTracks,
      folderPaths,
      progressCallback,
      signal
    );
  }

  /**
   * After a scan completes, propagate new/changed tracks to all shadow
   * libraries and clean up removed ones. Uses removedTrackIds (not paths)
   * because tracks are already deleted from the primary DB.
   */
  async propagateScanToShadows(
    addedPaths: string[],
    updatedPaths: string[],
    removedTrackIds: number[],
    signal?: AbortSignal,
    /**
     * Shadow files of the removed tracks, captured by the scanner before it
     * deleted their `shadow_tracks` rows. Required to clean up after an album
     * folder rename — by now the rows are gone, so the paths cannot be looked
     * up any more.
     */
    removedShadowPaths: string[] = []
  ): Promise<void> {
    // Removals first, and never queued: they are quick, nothing else remembers
    // these paths, and a new transcode may be about to take one of them over.
    if (removedTrackIds.length > 0) {
      this.shadowManager.propagateRemovedByIds(removedTrackIds);
    }
    if (removedShadowPaths.length > 0) {
      this.shadowManager.deleteOrphanedShadowFiles(removedShadowPaths);
    }

    const combined = [...addedPaths, ...updatedPaths];
    if (combined.length === 0) return;

    // One pass encodes at a time. Scans can follow each other faster than their
    // transcodes finish, and starting and stopping them would otherwise stack
    // up encoders without limit.
    const run = this.shadowPropagation.then(() => {
      const folderPaths = new Map<number, string>();
      for (const f of this.core.getLibraryFolders()) folderPaths.set(f.id, f.path);
      return this.shadowManager.propagateAddedOrUpdated(
        combined,
        (p) => this.core.getTrackByPath(p),
        folderPaths,
        signal
      );
    });
    this.shadowPropagation = run.catch(() => {});
    return run;
  }

  getShadowTrackMap(shadowLibId: number): Map<number, ShadowTrackRef> {
    return this.shadowManager.getShadowTrackMap(shadowLibId);
  }

  getShadowManager(): ShadowLibraryManager {
    return this.shadowManager;
  }

  getConnection(): import("better-sqlite3").Database {
    return this.database.getConnection();
  }

  close(): void {
    this.database.close();
  }
}
