import * as fs from "fs";
import * as path from "path";
import type Database from "better-sqlite3";
import { getUserDataPath } from "../host";
import { sanitizeDevicePathComponent } from "../utils/device-path";
import { AUDIO_EXTENSIONS } from "../utils/audio-extensions";
import { normalizePath } from "../utils/normalize-path";
import { escapeLike } from "../utils/sql-like";
import { getServerDb } from "../../server/db";
import { keyFingerprint } from "../../server/federation/signing";
import type { CfAccessCredentials, PeerTarget } from "./peer-client";

/**
 * Remote libraries as stored on the recipient.
 *
 * The catalogue lives in `remote_tracks` and is *not* part of `tracks`: too
 * much code assumes `tracks.path` is a local file. A track becomes an ordinary
 * library track only once it is kept offline — downloaded under
 * `remoteCacheRoot(id)/<content type>`, each a managed library folder the
 * scanner indexes like any other, so sync, shadow libraries, ratings and the
 * Rockbox matcher see a normal file and need no remote-awareness at all.
 *
 * **"Managed" is a fact about a path, never about a folder id.** Everything
 * that must treat cached copies specially — the re-share exclusion, the
 * refusal to remove the folder by hand, the purge — asks whether a path is
 * under `remoteCacheBase()`. A folder id can be re-pointed by scanning the
 * same files as another folder; a path cannot.
 *
 * Everything in a catalogue row is the peer's word and is cleaned here, once,
 * on the way in (`sanitizeCatalogItem`): text bounded and stripped of control
 * characters, numbers finite, the relative path rebuilt component by component
 * through `sanitizeDevicePathComponent` and contained under the cache root.
 */

export type RemoteStatus = "active" | "offline" | "revoked" | "error";

export interface RemoteLibraryRow {
  id: number;
  name: string;
  peer_origin: string;
  share_id: string;
  sharer_public_key: string;
  lan: number;
  allow_download: number;
  status: RemoteStatus;
  last_error: string | null;
  track_count: number;
  total_bytes: number;
  last_synced_at: number | null;
  created_at: number;
}

export interface RemoteLibrary {
  id: number;
  name: string;
  peerOrigin: string;
  lan: boolean;
  allowDownload: boolean;
  status: RemoteStatus;
  lastError: string | null;
  trackCount: number;
  totalBytes: number;
  cachedCount: number;
  sharerFingerprint: string;
  lastSyncedAt: number | null;
  createdAt: number;
}

export const MAX_CATALOG_ITEMS = 200_000;
const MAX_TEXT = 512;
const MAX_PATH_DEPTH = 12;

/** `<userData>/remote-cache` — every remote library's cache lives below it. */
export function remoteCacheBase(): string {
  // Realpath'd, because the scanner stores real paths and a cached copy is
  // found by `tracks.path = remote_tracks.cache_path`. On macOS a data dir
  // under /var is really /private/var, and the join would never match.
  let base = getUserDataPath();
  try {
    base = fs.realpathSync(base);
  } catch {
    /* not created yet; the host creates it before anything is cached */
  }
  // NFC, as the scanner stores every `tracks.path`: one spelling everywhere.
  return normalizePath(path.join(base, "remote-cache"));
}

export type RemoteContentType = "music" | "podcast" | "audiobook";
export const REMOTE_CONTENT_TYPES: readonly RemoteContentType[] = ["music", "podcast", "audiobook"];

export function remoteCacheRoot(remoteLibraryId: number): string {
  if (!Number.isSafeInteger(remoteLibraryId) || remoteLibraryId <= 0) {
    throw new Error("Invalid remote library id");
  }
  return path.join(remoteCacheBase(), String(remoteLibraryId));
}

/**
 * Where one content type's copies live. One library folder per type, because
 * a library folder has exactly one content type and the sync routes on it — a
 * kept podcast in a music folder would land in the device's Music folder.
 */
export function remoteCacheTypeRoot(remoteLibraryId: number, type: RemoteContentType): string {
  return path.join(remoteCacheRoot(remoteLibraryId), type);
}

/**
 * The managed folder a path names, or null: exactly
 * `<base>/<id>/<music|podcast|audiobook>` and nothing above, below or beside.
 */
export function parseManagedCacheFolder(p: string): { remoteLibraryId: number; type: RemoteContentType } | null {
  const rel = path.relative(remoteCacheBase(), normalizePath(path.resolve(p)));
  const parts = rel.split(path.sep);
  if (parts.length !== 2 || !/^[1-9]\d{0,14}$/.test(parts[0])) return null;
  const type = REMOTE_CONTENT_TYPES.find((t) => t === parts[1]);
  return type ? { remoteLibraryId: Number(parts[0]), type } : null;
}

/** True when two paths overlap: equal, or one inside the other. */
export function overlapsRemoteCache(p: string): boolean {
  const base = remoteCacheBase();
  const resolved = normalizePath(path.resolve(p));
  if (isInsideRemoteCache(resolved)) return true;
  const rel = path.relative(resolved, base);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/**
 * `tracks.path NOT LIKE ?` parameter matching every cached copy. With the
 * trailing separator, so `remote-cache-old/` beside the base does not match.
 */
export function remoteCacheLikePattern(): string {
  return escapeLike(remoteCacheBase() + path.sep) + "%";
}

/** The managed library folders of one remote library, by path. */
export function managedCacheFolders(
  db: Database.Database,
  remoteLibraryId: number
): { id: number; path: string; content_type: string }[] {
  const root = remoteCacheRoot(remoteLibraryId);
  return (
    db
      .prepare("SELECT id, path, content_type FROM library_folders WHERE path = ? OR path LIKE ? ESCAPE '\\'")
      .all(root, escapeLike(root + path.sep) + "%") as { id: number; path: string; content_type: string }[]
  );
}

/** True when `p` is the cache base or anything under it. Lexical; callers that
 *  got `p` from a client realpath it first. */
export function isInsideRemoteCache(p: string): boolean {
  const rel = path.relative(remoteCacheBase(), normalizePath(path.resolve(p)));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/** The one containment check for a path we are about to write or delete. */
export function containedCachePath(remoteLibraryId: number, p: string): string | null {
  const root = remoteCacheRoot(remoteLibraryId);
  const resolved = normalizePath(path.resolve(p));
  const rel = path.relative(root, resolved);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return null;
  return resolved;
}

function rowToLibrary(row: RemoteLibraryRow & { cached_count?: number }): RemoteLibrary {
  return {
    id: row.id,
    name: row.name,
    peerOrigin: row.peer_origin,
    lan: row.lan === 1,
    allowDownload: row.allow_download === 1,
    status: row.status,
    lastError: row.last_error,
    trackCount: row.track_count,
    totalBytes: row.total_bytes,
    cachedCount: row.cached_count ?? 0,
    sharerFingerprint: keyFingerprint(row.sharer_public_key),
    lastSyncedAt: row.last_synced_at,
    createdAt: row.created_at,
  };
}

export function listRemoteLibraries(db: Database.Database): RemoteLibrary[] {
  const rows = db
    .prepare(
      `SELECT rl.*,
              (SELECT COUNT(*) FROM remote_tracks rt JOIN tracks t ON t.path = rt.cache_path
                WHERE rt.remote_library_id = rl.id) AS cached_count
         FROM remote_libraries rl ORDER BY rl.name COLLATE NOCASE`
    )
    .all() as (RemoteLibraryRow & { cached_count: number })[];
  return rows.map(rowToLibrary);
}

export function getRemoteLibraryRow(db: Database.Database, id: unknown): RemoteLibraryRow | null {
  if (typeof id !== "number" || !Number.isSafeInteger(id)) return null;
  return (db.prepare("SELECT * FROM remote_libraries WHERE id = ?").get(id) as RemoteLibraryRow) ?? null;
}

/** The library already paired from this invite's origin and share id, if any. */
export function findRemoteLibraryByShare(
  db: Database.Database,
  origin: string,
  shareId: string
): { id: number; name: string } | null {
  return (
    (db
      .prepare("SELECT id, name FROM remote_libraries WHERE peer_origin = ? AND share_id = ?")
      .get(origin, shareId) as { id: number; name: string } | undefined) ?? null
  );
}

export function insertRemoteLibrary(
  db: Database.Database,
  input: { name: string; target: PeerTarget; allowDownload: boolean },
  now = Date.now()
): number | { error: string } {
  if (findRemoteLibraryByShare(db, input.target.origin, input.target.shareId)) {
    return { error: "This library has already been added." };
  }
  const info = db
    .prepare(
      `INSERT INTO remote_libraries
         (name, peer_origin, share_id, sharer_public_key, lan, allow_download, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 'active', ?)`
    )
    .run(
      input.name,
      input.target.origin,
      input.target.shareId,
      input.target.sharerPublicKey,
      input.target.lan ? 1 : 0,
      input.allowDownload ? 1 : 0,
      now
    );
  return Number(info.lastInsertRowid);
}

export function setRemoteStatus(
  db: Database.Database,
  id: number,
  status: RemoteStatus,
  lastError: string | null
): void {
  db.prepare("UPDATE remote_libraries SET status = ?, last_error = ? WHERE id = ?").run(
    status,
    lastError ? lastError.slice(0, 500) : null,
    id
  );
}

export function deleteRemoteLibraryRow(db: Database.Database, id: number): void {
  db.prepare("DELETE FROM remote_tracks WHERE remote_library_id = ?").run(id);
  db.prepare("DELETE FROM remote_libraries WHERE id = ?").run(id);
  deletePeerSecrets(id);
}

// ---------------------------------------------------------------------------
// Secrets (server DB, 0600)
// ---------------------------------------------------------------------------

export interface PeerSecrets {
  cf: CfAccessCredentials | null;
  pairingKey: { publicKey: string; privateKey: string } | null;
}

export function setPeerSecrets(id: number, secrets: PeerSecrets): void {
  if (!secrets.cf && !secrets.pairingKey) {
    deletePeerSecrets(id);
    return;
  }
  getServerDb()
    .prepare(
      `INSERT INTO federation_peer_secrets
         (remote_library_id, cf_client_id, cf_client_secret, pairing_public_key, pairing_private_key)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(remote_library_id) DO UPDATE SET
         cf_client_id = excluded.cf_client_id, cf_client_secret = excluded.cf_client_secret,
         pairing_public_key = excluded.pairing_public_key,
         pairing_private_key = excluded.pairing_private_key`
    )
    .run(
      id,
      secrets.cf?.clientId ?? null,
      secrets.cf?.clientSecret ?? null,
      secrets.pairingKey?.publicKey ?? null,
      secrets.pairingKey?.privateKey ?? null
    );
}

export function getPeerSecrets(id: number): PeerSecrets {
  const row = getServerDb()
    .prepare(
      `SELECT cf_client_id, cf_client_secret, pairing_public_key, pairing_private_key
         FROM federation_peer_secrets WHERE remote_library_id = ?`
    )
    .get(id) as
    | {
        cf_client_id: string | null;
        cf_client_secret: string | null;
        pairing_public_key: string | null;
        pairing_private_key: string | null;
      }
    | undefined;
  return {
    cf:
      row?.cf_client_id && row.cf_client_secret
        ? { clientId: row.cf_client_id, clientSecret: row.cf_client_secret }
        : null,
    pairingKey:
      row?.pairing_public_key && row.pairing_private_key
        ? { publicKey: row.pairing_public_key, privateKey: row.pairing_private_key }
        : null,
  };
}

export function deletePeerSecrets(id: number): void {
  getServerDb().prepare("DELETE FROM federation_peer_secrets WHERE remote_library_id = ?").run(id);
}

/** Only well-formed Cloudflare Access service-token values are stored. */
export function cleanCfCredentials(clientId: unknown, clientSecret: unknown): CfAccessCredentials | null | { error: string } {
  const id = typeof clientId === "string" ? clientId.trim() : "";
  const secret = typeof clientSecret === "string" ? clientSecret.trim() : "";
  if (!id && !secret) return null;
  if (!/^[A-Za-z0-9._-]{8,128}$/.test(id) || !/^[A-Za-z0-9._-]{8,256}$/.test(secret)) {
    return { error: "That does not look like a Cloudflare Access service token." };
  }
  return { clientId: id, clientSecret: secret };
}

export function targetFor(row: RemoteLibraryRow): PeerTarget {
  return {
    origin: row.peer_origin,
    shareId: row.share_id,
    sharerPublicKey: row.sharer_public_key,
    lan: row.lan === 1,
    ...getPeerSecrets(row.id),
  };
}

// ---------------------------------------------------------------------------
// Catalogue
// ---------------------------------------------------------------------------

export interface CleanCatalogItem {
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
  bitrate: number | null;
  fileSize: number | null;
  contentType: RemoteContentType;
  codec: string | null;
  hash: string | null;
  relPath: string;
  cachePath: string;
}

function text(v: unknown, max = MAX_TEXT): string | null {
  if (typeof v !== "string") return null;
  // eslint-disable-next-line no-control-regex
  const s = v.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, max);
  return s || null;
}

function int(v: unknown, min: number, max: number): number | null {
  if (typeof v !== "number" || !Number.isFinite(v)) return null;
  const n = Math.floor(v);
  return n >= min && n <= max ? n : null;
}

function real(v: unknown, min: number, max: number): number | null {
  if (typeof v !== "number" || !Number.isFinite(v)) return null;
  return v >= min && v <= max ? v : null;
}

/**
 * Rebuilds a peer-supplied relative path into one safe to join under the
 * cache root: POSIX separators only, every component sanitized, no empty,
 * `.` or `..` component, bounded depth, and an audio extension on the file.
 */
export function cleanRelPath(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 1024) return null;
  if (raw.includes("\0") || raw.includes("\\")) return null;
  const parts = raw.split("/");
  if (parts.length > MAX_PATH_DEPTH) return null;
  const out: string[] = [];
  for (const part of parts) {
    if (part === "" || part === "." || part === "..") return null;
    const clean = sanitizeDevicePathComponent(part);
    if (clean === "." || clean === "..") return null;
    out.push(clean);
  }
  const ext = path.extname(out[out.length - 1]).toLowerCase();
  if (!AUDIO_EXTENSIONS.has(ext)) return null;
  // NFC, as the scanner stores `tracks.path`: the cached copy is matched to
  // its catalogue row by path equality.
  return out.join("/").normalize("NFC");
}

export function sanitizeCatalogItem(raw: unknown, remoteLibraryId: number): CleanCatalogItem | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.ref !== "string" || !/^[A-Za-z0-9_-]{1,32}$/.test(r.ref)) return null;
  const relPath = cleanRelPath(r.relPath);
  if (!relPath) return null;
  const ct: RemoteContentType =
    r.contentType === "podcast" || r.contentType === "audiobook" ? r.contentType : "music";
  const cachePath = containedCachePath(
    remoteLibraryId,
    path.join(remoteCacheTypeRoot(remoteLibraryId, ct), ...relPath.split("/"))
  );
  if (!cachePath) return null;
  const hash = typeof r.hash === "string" && /^[A-Za-z0-9+/=_-]{8,128}$/.test(r.hash) ? r.hash : null;
  return {
    ref: r.ref,
    title: text(r.title),
    artist: text(r.artist),
    album: text(r.album),
    albumArtist: text(r.albumArtist),
    genre: text(r.genre, 128),
    trackNumber: int(r.trackNumber, 0, 9999),
    discNumber: int(r.discNumber, 0, 999),
    year: int(r.year, 0, 9999),
    duration: real(r.duration, 0, 7 * 24 * 3600),
    bitrate: int(r.bitrate, 0, 100_000_000),
    fileSize: int(r.fileSize, 0, Number.MAX_SAFE_INTEGER),
    contentType: ct,
    codec: text(r.codec, 32),
    hash,
    relPath,
    cachePath,
  };
}

/**
 * Gives every item a `cachePath` no other item in the catalogue has.
 *
 * A sharer's `relPath` is relative to *each* shared folder, so two folders
 * with the same layout — or a playlist spanning them — offer the same path
 * twice, and sanitizing (`:` → `_`, a case-insensitive disk) folds more
 * together. Two rows on one file would both read "kept offline" when one is,
 * and evicting either would delete the other's copy. The first ref (sorted, so
 * a refresh picks the same one) keeps the plain path; the rest get the head of
 * their ref before the extension.
 */
export function disambiguateCachePaths(items: CleanCatalogItem[]): void {
  const taken = new Set<string>();
  const fold = (p: string) => p.normalize("NFC").toLowerCase();
  for (const item of [...items].sort((a, b) => (a.ref < b.ref ? -1 : a.ref > b.ref ? 1 : 0))) {
    if (taken.has(fold(item.cachePath))) {
      const ext = path.extname(item.cachePath);
      const stem = item.cachePath.slice(0, item.cachePath.length - ext.length);
      for (let n = 8; n <= item.ref.length; n += 4) {
        item.cachePath = `${stem} [${item.ref.slice(0, n)}]${ext}`;
        if (!taken.has(fold(item.cachePath))) break;
      }
    }
    taken.add(fold(item.cachePath));
  }
}

/**
 * Replaces a library's catalogue: upsert by ref, drop refs no longer offered.
 *
 * Returns the cache paths the old catalogue pointed at and the new one does
 * not — a track that left the share, or whose path moved. A copy kept at one
 * of those is no longer reachable from any row, so the caller removes it
 * (`removeStrandedCopies`); nothing else ever could.
 */
export function replaceCatalog(
  db: Database.Database,
  remoteLibraryId: number,
  items: CleanCatalogItem[],
  totals: { trackCount: number; totalBytes: number },
  now = Date.now()
): string[] {
  disambiguateCachePaths(items);
  const before = (
    db.prepare("SELECT cache_path FROM remote_tracks WHERE remote_library_id = ?").all(remoteLibraryId) as {
      cache_path: string;
    }[]
  ).map((r) => r.cache_path);
  const after = new Set(items.map((i) => i.cachePath));
  const upsert = db.prepare(
    `INSERT INTO remote_tracks
       (remote_library_id, ref, title, artist, album, album_artist, genre, track_number,
        disc_number, year, duration, bitrate, file_size, content_type, codec, hash,
        rel_path, cache_path)
     VALUES (@lib, @ref, @title, @artist, @album, @albumArtist, @genre, @trackNumber,
        @discNumber, @year, @duration, @bitrate, @fileSize, @contentType, @codec, @hash,
        @relPath, @cachePath)
     ON CONFLICT(remote_library_id, ref) DO UPDATE SET
       title = excluded.title, artist = excluded.artist, album = excluded.album,
       album_artist = excluded.album_artist, genre = excluded.genre,
       track_number = excluded.track_number, disc_number = excluded.disc_number,
       year = excluded.year, duration = excluded.duration, bitrate = excluded.bitrate,
       file_size = excluded.file_size, content_type = excluded.content_type,
       codec = excluded.codec, hash = excluded.hash, rel_path = excluded.rel_path,
       cache_path = excluded.cache_path`
  );
  db.transaction(() => {
    db.exec("CREATE TEMP TABLE IF NOT EXISTS _remote_seen (ref TEXT PRIMARY KEY)");
    db.exec("DELETE FROM _remote_seen");
    const seen = db.prepare("INSERT OR IGNORE INTO _remote_seen (ref) VALUES (?)");
    for (const item of items) {
      upsert.run({ lib: remoteLibraryId, ...item });
      seen.run(item.ref);
    }
    db.prepare(
      "DELETE FROM remote_tracks WHERE remote_library_id = ? AND ref NOT IN (SELECT ref FROM _remote_seen)"
    ).run(remoteLibraryId);
    db.exec("DELETE FROM _remote_seen");
    db.prepare(
      `UPDATE remote_libraries
          SET track_count = ?, total_bytes = ?, last_synced_at = ?, status = 'active', last_error = NULL
        WHERE id = ?`
    ).run(totals.trackCount, totals.totalBytes, now, remoteLibraryId);
  })();
  return [...new Set(before)].filter((p) => !after.has(p));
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
  /** A track with the same content is already in this library. */
  localDuplicate: boolean;
}

export function listRemoteTracks(
  db: Database.Database,
  remoteLibraryId: number,
  opts: { search?: unknown; offset?: unknown; limit?: unknown; hideLocalDuplicates?: unknown } = {}
): { total: number; tracks: RemoteTrack[] } {
  const limit = Math.max(1, Math.min(2000, int(opts.limit, 1, 2000) ?? 500));
  const offset = int(opts.offset, 0, Number.MAX_SAFE_INTEGER) ?? 0;
  const search = typeof opts.search === "string" ? opts.search.trim().slice(0, 200) : "";
  const hideDupes = opts.hideLocalDuplicates !== false;
  const where: string[] = ["rt.remote_library_id = @lib"];
  if (search) {
    where.push("(rt.title LIKE @q OR rt.artist LIKE @q OR rt.album LIKE @q OR rt.album_artist LIKE @q)");
  }
  const dupe = `EXISTS (SELECT 1 FROM tracks t2 WHERE rt.hash IS NOT NULL AND t2.file_hash = rt.hash AND t2.path != rt.cache_path)`;
  if (hideDupes) where.push(`NOT ${dupe}`);
  const params = { lib: remoteLibraryId, q: `%${search.replace(/[%_]/g, (c) => `\\${c}`)}%` };
  const whereSql = where.join(" AND ").replace(/LIKE @q/g, "LIKE @q ESCAPE '\\'");
  const total = (
    db.prepare(`SELECT COUNT(*) AS n FROM remote_tracks rt WHERE ${whereSql}`).get(params) as { n: number }
  ).n;
  const rows = db
    .prepare(
      `SELECT rt.*, (t.id IS NOT NULL) AS cached, ${dupe} AS dup
         FROM remote_tracks rt
         LEFT JOIN tracks t ON t.path = rt.cache_path
        WHERE ${whereSql}
        ORDER BY COALESCE(rt.album_artist, rt.artist) COLLATE NOCASE, rt.album COLLATE NOCASE,
                 rt.disc_number, rt.track_number, rt.title COLLATE NOCASE
        LIMIT @limit OFFSET @offset`
    )
    .all({ ...params, limit, offset }) as Record<string, unknown>[];
  return {
    total,
    tracks: rows.map((r) => ({
      id: r.id as number,
      remoteLibraryId: r.remote_library_id as number,
      ref: r.ref as string,
      title: r.title as string | null,
      artist: r.artist as string | null,
      album: r.album as string | null,
      albumArtist: r.album_artist as string | null,
      genre: r.genre as string | null,
      trackNumber: r.track_number as number | null,
      discNumber: r.disc_number as number | null,
      year: r.year as number | null,
      duration: r.duration as number | null,
      fileSize: r.file_size as number | null,
      codec: r.codec as string | null,
      cached: r.cached === 1,
      localDuplicate: r.dup === 1,
    })),
  };
}

export interface RemoteTrackRow {
  id: number;
  remote_library_id: number;
  ref: string;
  file_size: number | null;
  hash: string | null;
  content_type: RemoteContentType;
  cache_path: string;
}

const TRACK_ROW_COLUMNS = "id, remote_library_id, ref, file_size, hash, content_type, cache_path";

export function remoteTrackRows(
  db: Database.Database,
  remoteLibraryId: number,
  trackIds: number[]
): RemoteTrackRow[] {
  if (trackIds.length === 0) return [];
  const out: RemoteTrackRow[] = [];
  for (let i = 0; i < trackIds.length; i += 500) {
    const part = trackIds.slice(i, i + 500);
    out.push(
      ...(db
        .prepare(
          `SELECT ${TRACK_ROW_COLUMNS} FROM remote_tracks
            WHERE remote_library_id = ? AND id IN (${part.map(() => "?").join(",")})`
        )
        .all(remoteLibraryId, ...part) as RemoteTrackRow[])
    );
  }
  return out;
}

export function remoteTrackById(db: Database.Database, id: number): RemoteTrackRow | null {
  return (
    (db
      .prepare(`SELECT ${TRACK_ROW_COLUMNS} FROM remote_tracks WHERE id = ?`)
      .get(id) as RemoteTrackRow | undefined) ?? null
  );
}

/** Removes the cache directory itself. Only ever under `remoteCacheBase()`. */
export function removeCacheDir(remoteLibraryId: number): void {
  const root = remoteCacheRoot(remoteLibraryId);
  if (!isInsideRemoteCache(root) || root === remoteCacheBase()) return;
  fs.rmSync(root, { recursive: true, force: true });
}
