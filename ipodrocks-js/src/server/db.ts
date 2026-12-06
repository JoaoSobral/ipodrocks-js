import * as fs from "fs";
import * as path from "path";
import Database from "better-sqlite3";
import { getUserDataPath } from "../main/host";

/**
 * The server's own SQLite file, separate from `ipodrock.db`.
 *
 * Kept apart on purpose. `AppDatabase.initialize()` runs `SCHEMA_SQL` before
 * any migration, which is a documented hazard every time a column and its index
 * are added together (see CLAUDE.md); adding four auth tables and their indexes
 * to that file buys nothing and puts login next to the library's upgrade path.
 * Sessions and identities also have a different lifetime from the library —
 * deleting this file logs everyone out and nothing else.
 */

const DB_FILENAME = "ipodrocks-server.db";

const SCHEMA_SQL = `
-- The identity allowlist. OAuth proves who someone is; this table is what says
-- they are allowed in. The subject column is the provider's stable user id, not the
-- email address, which users can change.
CREATE TABLE IF NOT EXISTS server_identities (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  provider TEXT NOT NULL,
  subject TEXT NOT NULL,
  email TEXT,
  display_name TEXT,
  is_owner INTEGER NOT NULL DEFAULT 0,
  -- scrypt hash, only for provider='local'
  password_hash TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  last_login_at TEXT,
  UNIQUE(provider, subject)
);

-- Extra ways to sign in *as* an existing identity: "my Google account is also
-- me". A link is a login method, never an identity of its own, so a session
-- reached through one carries the linked row's id — same owner flag, same
-- per-identity data scope. Removing the identity removes its links.
CREATE TABLE IF NOT EXISTS server_identity_links (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  identity_id INTEGER NOT NULL REFERENCES server_identities(id) ON DELETE CASCADE,
  provider TEXT NOT NULL,
  subject TEXT NOT NULL,
  email TEXT,
  display_name TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  last_login_at TEXT,
  UNIQUE(provider, subject)
);
CREATE INDEX IF NOT EXISTS idx_server_identity_links_identity
  ON server_identity_links(identity_id);

-- Provider logins the allowlist refused, kept so the owner can admit someone
-- without knowing their provider user id. Bounded by count and age in
-- identities.ts, because anyone with a Google account can add a row.
CREATE TABLE IF NOT EXISTS server_access_requests (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  provider TEXT NOT NULL,
  subject TEXT NOT NULL,
  email TEXT,
  email_verified INTEGER NOT NULL DEFAULT 0,
  display_name TEXT,
  first_seen_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 1,
  UNIQUE(provider, subject)
);

CREATE TABLE IF NOT EXISTS server_sessions (
  sid TEXT PRIMARY KEY,
  data TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_server_sessions_expires
  ON server_sessions(expires_at);

-- One row per failed attempt, swept by the rate limiter. Keyed by both the
-- remote address and the account being attempted, so neither a single IP
-- spraying accounts nor a botnet targeting one account gets a free pass.
CREATE TABLE IF NOT EXISTS server_login_attempts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  bucket TEXT NOT NULL,
  attempted_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_server_login_attempts
  ON server_login_attempts(bucket, attempted_at);

CREATE TABLE IF NOT EXISTS server_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- Library sharing (federation/shares.ts). A share is a capability handed to
-- another iPodRocks *server*, never an account: it opens only the read-only
-- /api/federation router. Here rather than in ipodrock.db because it is
-- authentication material (the peer's key, the invite hash) and this file is
-- the 0600 one. Folder and playlist ids point into the library database, so
-- there are no foreign keys; scope is re-resolved on every request instead.
CREATE TABLE IF NOT EXISTS federation_shares (
  id TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  allow_download INTEGER NOT NULL DEFAULT 1,
  byte_budget_daily INTEGER,
  max_streams INTEGER NOT NULL DEFAULT 3,
  invite_hash TEXT,
  invite_expires_at INTEGER,
  peer_public_key TEXT,
  peer_name TEXT,
  accepted_at INTEGER,
  revoked_at INTEGER,
  last_seen_at INTEGER,
  bytes_served INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS federation_share_scope (
  share_id TEXT NOT NULL REFERENCES federation_shares(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK(kind IN ('folder', 'playlist')),
  target_id INTEGER NOT NULL,
  PRIMARY KEY (share_id, kind, target_id)
);

-- Opaque per-share track ids. A peer never sees tracks.id, so it can neither
-- enumerate the library nor correlate two shares.
CREATE TABLE IF NOT EXISTS federation_share_refs (
  share_id TEXT NOT NULL REFERENCES federation_shares(id) ON DELETE CASCADE,
  ref TEXT NOT NULL,
  track_id INTEGER NOT NULL,
  PRIMARY KEY (share_id, ref),
  UNIQUE (share_id, track_id)
);

-- The recipient's side: the key pair this server signs with for one pairing,
-- and credentials for reaching a peer that sits behind Cloudflare Access.
-- Here, not beside remote_libraries, because this file is the 0600 one; never
-- returned to a renderer.
CREATE TABLE IF NOT EXISTS federation_peer_secrets (
  remote_library_id INTEGER PRIMARY KEY,
  cf_client_id TEXT,
  cf_client_secret TEXT,
  pairing_public_key TEXT,
  pairing_private_key TEXT
);

CREATE TABLE IF NOT EXISTS federation_share_usage (
  share_id TEXT NOT NULL REFERENCES federation_shares(id) ON DELETE CASCADE,
  day TEXT NOT NULL,
  bytes INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (share_id, day)
);
`;

let db: Database.Database | null = null;

/** `federation_peer_secrets` gained the per-pairing key pair after it first shipped. */
function migratePeerPairingKeys(conn: Database.Database): void {
  const cols = conn.prepare("PRAGMA table_info(federation_peer_secrets)").all() as { name: string }[];
  for (const col of ["pairing_public_key", "pairing_private_key"]) {
    if (!cols.some((c) => c.name === col)) {
      conn.exec(`ALTER TABLE federation_peer_secrets ADD COLUMN ${col} TEXT`);
    }
  }
}

export function getServerDb(): Database.Database {
  if (db) return db;
  const dir = getUserDataPath();
  fs.mkdirSync(dir, { recursive: true });
  const dbPath = path.join(dir, DB_FILENAME);
  const conn = new Database(dbPath);
  conn.pragma("journal_mode = WAL");
  conn.pragma("foreign_keys = ON");
  conn.exec(SCHEMA_SQL);
  migratePeerPairingKeys(conn);
  // This file *is* the authentication store: the session signing secret, every
  // live session id and every local password hash. `node-host.ts` already
  // 0600s `secret.key` beside it; nothing did the same here, so under the
  // default 0022 umask it was world-readable and secret-plus-live-sid is
  // enough to forge the owner's cookie. WAL puts the same content in the
  // sidecars, so they get the same treatment.
  for (const f of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
    try {
      fs.chmodSync(f, 0o600);
    } catch {
      /* not every platform or filesystem honours this, and the sidecars may
         not exist yet; the systemd unit sets UMask=0077 as the real backstop */
    }
  }
  db = conn;
  return conn;
}

/** Closes and forgets the connection. A server stop, and tests. */
export function closeServerDb(): void {
  try {
    db?.close();
  } catch {
    // already closed
  }
  db = null;
}

export function getSetting(key: string): string | null {
  const row = getServerDb()
    .prepare("SELECT value FROM server_settings WHERE key = ?")
    .get(key) as { value: string } | undefined;
  return row?.value ?? null;
}

export function setSetting(key: string, value: string): void {
  getServerDb()
    .prepare(
      "INSERT INTO server_settings (key, value) VALUES (?, ?) " +
        "ON CONFLICT(key) DO UPDATE SET value = excluded.value"
    )
    .run(key, value);
}
