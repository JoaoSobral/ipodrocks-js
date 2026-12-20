import Database from "better-sqlite3";
import { getUserDataPath } from "../host";
import path from "path";
import { SCHEMA_SQL } from "./schema";
import { migrateNfcPaths } from "./nfc-path-migration";

export class AppDatabase {
  private db: Database.Database | null = null;
  private dbPath: string;

  constructor(dbPath?: string) {
    this.dbPath =
      dbPath ?? path.join(getUserDataPath(), "ipodrock.db");
  }

  initialize(): void {
    this.db = new Database(this.dbPath);
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("foreign_keys = ON");
    this.db.exec(SCHEMA_SQL);
    this.migrateDevicesTable();
    this.migrateAudiobooks();
    this.migrateSavant();
    this.migratePlaybackLog();
    this.migrateAssistantChat();
    this.migrateDropRedundantIndexes();
    this.migrateCaseInsensitiveEntities();
    this.migrateRatings();
    this.migratePodcasts();
    this.migratePodcastSource();
    this.migrateDeviceSyncPreferences();
    this.migrateDeviceAlbumGrouping();
    this.migrateDeviceSkipAlbumArtwork();
    this.migrateDeviceArtworkMaxDimension();
    this.migrateDeviceCapacity();
    this.migrateDeviceParallelCopies();
    this.migrateVbrEnabled();
    this.migrateDeviceUsbIdentity();
    this.migrateDeviceTransport();
    this.migrateDeviceWebOwner();
    this.migrateAssistantHistoryIdentity();
    this.migrateShadowPausedStatus();
    this.migrateShadowTrackStat();
    this.migrateClassicPlaylists();
    this.migrateNfcPaths();
    this.migrateDeviceSyncedTrackPath();
    this.migrateResetPlaybackStats();
    this.migrateLosslessCheck();
    this.migrateTrackTagFields();
    this.migrateDeviceBuildRockboxDb();
    this.migrateDeviceHideOrphanWarning();
    this.migrateDeviceRemoteEnabled();
    // After migrateShadowPausedStatus(), whose table rebuild uses an explicit
    // column list that predates this column.
    this.migrateShadowPassthroughLossy();
  }

  /**
   * Add shadow_libraries.passthrough_lossy — copy lossy sources that already
   * fit the library's codec and bitrate instead of re-encoding them (issue
   * #162). Off for every existing library.
   */
  private migrateShadowPassthroughLossy(): void {
    if (!this.db) return;
    try {
      const rows = this.db
        .prepare("PRAGMA table_info(shadow_libraries)")
        .all() as { name: string }[];
      if (!new Set(rows.map((r) => r.name)).has("passthrough_lossy")) {
        this.db
          .prepare(
            "ALTER TABLE shadow_libraries ADD COLUMN passthrough_lossy INTEGER NOT NULL DEFAULT 0"
          )
          .run();
      }
    } catch (err) {
      console.error("[db] migration failed (migrateShadowPassthroughLossy):", err);
    }
  }

  /**
   * Add tracks.year / composer / comment / grouping.
   *
   * Rockbox's database carries all four, and iPodRocks now writes that database
   * itself at the end of a sync (`rockbox/tagcache-sync.ts`). Existing rows stay
   * NULL until `library/tag-fields-backfill.ts` re-reads them on the next scan —
   * the scan's mtime skip would otherwise never revisit an unchanged file.
   * No index on any of them, so there is nothing to keep out of `SCHEMA_SQL`.
   */
  private migrateTrackTagFields(): void {
    if (!this.db) return;
    try {
      const cols = new Set(
        (this.db.prepare("PRAGMA table_info(tracks)").all() as { name: string }[]).map(
          (r) => r.name
        )
      );
      for (const [name, type] of [
        ["year", "INTEGER"],
        ["composer", "TEXT"],
        ["comment", "TEXT"],
        ["grouping", "TEXT"],
      ] as const) {
        if (!cols.has(name)) {
          this.db.prepare(`ALTER TABLE tracks ADD COLUMN ${name} ${type}`).run();
        }
      }
    } catch (err) {
      console.error("[db] migration failed (migrateTrackTagFields):", err);
    }
  }

  /**
   * Add device_sync_preferences.build_rockbox_db — the Sync tab's "Build
   * Rockbox database" option. Off by default: it rewrites the player's own
   * database, so it is something a user opts into per device, and the choice
   * is remembered from then on like every other sync preference.
   */
  private migrateDeviceBuildRockboxDb(): void {
    if (!this.db) return;
    try {
      const rows = this.db
        .prepare("PRAGMA table_info(device_sync_preferences)")
        .all() as { name: string }[];
      if (!new Set(rows.map((r) => r.name)).has("build_rockbox_db")) {
        this.db
          .prepare(
            "ALTER TABLE device_sync_preferences ADD COLUMN build_rockbox_db INTEGER NOT NULL DEFAULT 0"
          )
          .run();
      }
    } catch (err) {
      console.error("[db] migration failed (migrateDeviceBuildRockboxDb):", err);
    }
  }

  /**
   * Add device_sync_preferences.hide_orphan_warning — the "do not show this
   * warning again for this device" box on the Start Sync warning for any
   * Orphan & Reset Policy other than Keep. Off by default: the warning shows.
   */
  private migrateDeviceHideOrphanWarning(): void {
    if (!this.db) return;
    try {
      const rows = this.db
        .prepare("PRAGMA table_info(device_sync_preferences)")
        .all() as { name: string }[];
      if (!new Set(rows.map((r) => r.name)).has("hide_orphan_warning")) {
        this.db
          .prepare(
            "ALTER TABLE device_sync_preferences ADD COLUMN hide_orphan_warning INTEGER NOT NULL DEFAULT 0"
          )
          .run();
      }
    } catch (err) {
      console.error("[db] migration failed (migrateDeviceHideOrphanWarning):", err);
    }
  }

  /**
   * Add device_synced_tracks.device_path.
   *
   * Rockbox reports its runtime data against the on-device path, so matching a
   * runtime record back to a library track needs the path we actually wrote.
   * The device check already computes it and used to discard it. Existing rows
   * stay null until the next check fills them in; the importer falls back to
   * relative-path and unique-basename matching in the meantime.
   */
  private migrateDeviceSyncedTrackPath(): void {
    if (!this.db) return;
    try {
      const rows = this.db
        .prepare("PRAGMA table_info(device_synced_tracks)")
        .all() as { name: string }[];
      if (!rows.some((r) => r.name === "device_path")) {
        this.db
          .prepare("ALTER TABLE device_synced_tracks ADD COLUMN device_path TEXT")
          .run();
      }
      this.db
        .prepare(
          "CREATE INDEX IF NOT EXISTS idx_device_synced_devpath ON device_synced_tracks(device_id, device_path)"
        )
        .run();
    } catch (err) {
      console.error("[db] migration failed (migrateDeviceSyncedTrackPath):", err);
    }
  }

  /**
   * Clear playback_stats once, when moving off the playback.log importer.
   *
   * Rockbox's own counters and the old playback.log record the same plays --
   * the log counts anything over half a second, runtime data only counts a play
   * that ran 15 seconds -- so the two cannot be added, and neither can be
   * scaled into the other. Statistics restart from Rockbox's counters, and the
   * next import rebuilds this table from device_runtime_stats.
   *
   * playback_logs itself is left untouched: nothing reads it any more, but the
   * rows are the user's own history and deleting them is not this migration's
   * call to make.
   */
  /**
   * Lossless check (3.2.0): the verdict lives on the track row. Columns are in
   * SCHEMA_SQL for fresh installs; the index is created only here, after the
   * ALTERs — see the SCHEMA_SQL index hazard in CLAUDE.md.
   */
  private migrateLosslessCheck(): void {
    if (!this.db) return;
    try {
      const names = new Set(
        (this.db.prepare("PRAGMA table_info(tracks)").all() as { name: string }[]).map((r) => r.name)
      );
      const columns: [string, string][] = [
        ["lossless_verdict", "TEXT"],
        ["lossless_confidence", "REAL"],
        ["lossless_cutoff_hz", "INTEGER"],
        ["lossless_source", "TEXT"],
        ["lossless_stage", "TEXT"],
        ["lossless_details", "TEXT"],
        ["lossless_checked_at", "TIMESTAMP"],
        ["lossless_override", "INTEGER NOT NULL DEFAULT 0"],
      ];
      for (const [name, type] of columns) {
        if (!names.has(name)) this.db.prepare(`ALTER TABLE tracks ADD COLUMN ${name} ${type}`).run();
      }
      this.db
        .prepare("CREATE INDEX IF NOT EXISTS idx_tracks_lossless_verdict ON tracks(lossless_verdict)")
        .run();
    } catch (err) {
      console.error("[db] migration failed (lossless check):", err);
    }
  }

  private migrateResetPlaybackStats(): void {
    if (!this.db) return;
    try {
      const done = this.db
        .prepare(
          "SELECT value FROM app_settings WHERE key = 'migrate_runtime_stats_reset_done'"
        )
        .get() as { value: string } | undefined;
      if (done?.value === "1") return;

      this.db.transaction(() => {
        this.db!.prepare("DELETE FROM playback_stats").run();
        this.db!
          .prepare(
            "INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES ('migrate_runtime_stats_reset_done', '1', CURRENT_TIMESTAMP)"
          )
          .run();
      })();
    } catch (err) {
      console.error("[db] migration failed (migrateResetPlaybackStats):", err);
    }
  }

  /**
   * Add playlists.track_limit for Classic playlist support.
   *
   * The column also back-fills a long-standing gap for smart playlists: their
   * track limit was only ever applied at creation time and never persisted, so
   * a rebuild silently dropped it. Now that scans rebuild smart playlists
   * automatically, the limit has to survive on disk. NULL means "no limit",
   * which is the correct reading for rows written before this column existed.
   */
  private migrateClassicPlaylists(): void {
    if (!this.db) return;
    try {
      const rows = this.db
        .prepare("PRAGMA table_info(playlists)")
        .all() as { name: string }[];
      const names = new Set(rows.map((r) => r.name));
      if (!names.has("track_limit")) {
        this.db
          .prepare("ALTER TABLE playlists ADD COLUMN track_limit INTEGER")
          .run();
      }
    } catch (err) {
      console.error("[db] migrateClassicPlaylists failed:", err);
    }
  }

  /**
   * Add file_size + mtime to shadow_tracks so the reconcile pre-pass can trust
   * an existing row without re-probing the file it points at.
   *
   * Left nullable on purpose: NULL means "written before these columns
   * existed". Reconcile backfills those from a stat instead of forcing a full
   * re-probe of every previously-built shadow library on first upgrade.
   */
  private migrateShadowTrackStat(): void {
    if (!this.db) return;
    try {
      const rows = this.db
        .prepare("PRAGMA table_info(shadow_tracks)")
        .all() as { name: string }[];
      const names = new Set(rows.map((r) => r.name));
      if (!names.has("file_size")) {
        this.db
          .prepare("ALTER TABLE shadow_tracks ADD COLUMN file_size INTEGER")
          .run();
      }
      if (!names.has("mtime")) {
        this.db
          .prepare("ALTER TABLE shadow_tracks ADD COLUMN mtime INTEGER")
          .run();
      }
    } catch (err) {
      console.error("[db] migration failed (migrateShadowTrackStat):", err);
    }
  }

  /**
   * Normalize all stored library paths to Unicode NFC (issue: files with
   * Unicode names on SMB/SAMBA mounts were repeatedly added/removed because
   * NFC/NFD forms compared unequal). One-time, flag-guarded. See
   * database/nfc-path-migration.ts.
   */
  private migrateNfcPaths(): void {
    if (!this.db) return;
    try {
      migrateNfcPaths(this.db);
    } catch (err) {
      console.error("[db] migration failed (migrateNfcPaths):", err);
    }
  }

  /**
   * Add the preserve_folder_structure column to device_sync_preferences for
   * existing databases (issue #82). Backfills existing rows with 0 (mirroring
   * OFF) so already-synced devices keep their current tag-based on-device
   * layout and are not re-copied on upgrade. Fresh installs default to 1 via
   * SCHEMA_SQL, and new devices are saved with the explicit UI value.
   */
  private migrateDeviceSyncPreferences(): void {
    if (!this.db) return;
    try {
      const rows = this.db
        .prepare("PRAGMA table_info(device_sync_preferences)")
        .all() as { name: string }[];
      const names = new Set(rows.map((r) => r.name));
      if (!names.has("preserve_folder_structure")) {
        this.db
          .prepare(
            "ALTER TABLE device_sync_preferences ADD COLUMN preserve_folder_structure INTEGER NOT NULL DEFAULT 0"
          )
          .run();
      }
    } catch (err) {
      console.error(
        "[db] migration failed (migrateDeviceSyncPreferences):",
        err
      );
    }
  }

  /**
   * Add the album_grouping column to device_sync_preferences (issue #113).
   *
   * Unlike migrateDeviceSyncPreferences above, existing rows are backfilled with
   * the NEW default ('album-artist') rather than the old behaviour: the whole
   * point of the issue is that per-track-artist grouping produced an unusable
   * album list and a scattered on-device folder tree. Devices synced without
   * folder mirroring will reorganise into album-artist folders on their next
   * sync — a one-time reshuffle, after which the layout is stable.
   */
  private migrateDeviceAlbumGrouping(): void {
    if (!this.db) return;
    try {
      const rows = this.db
        .prepare("PRAGMA table_info(device_sync_preferences)")
        .all() as { name: string }[];
      if (!new Set(rows.map((r) => r.name)).has("album_grouping")) {
        this.db
          .prepare(
            "ALTER TABLE device_sync_preferences ADD COLUMN album_grouping TEXT NOT NULL DEFAULT 'album-artist'"
          )
          .run();
      }
    } catch (err) {
      console.error("[db] migration failed (migrateDeviceAlbumGrouping):", err);
    }
  }

  private migratePodcastSource(): void {
    if (!this.db) return;
    try {
      const rows = this.db
        .prepare("PRAGMA table_info(podcast_subscriptions)")
        .all() as { name: string }[];
      if (!new Set(rows.map((r) => r.name)).has("source")) {
        this.db
          .prepare("ALTER TABLE podcast_subscriptions ADD COLUMN source TEXT NOT NULL DEFAULT 'podcastindex'")
          .run();
      }
    } catch (err) {
      console.error("[db] migration failed (migratePodcastSource):", err);
    }
  }

  private migrateDeviceSkipAlbumArtwork(): void {
    if (!this.db) return;
    try {
      const rows = this.db
        .prepare("PRAGMA table_info(devices)")
        .all() as { name: string }[];
      if (!new Set(rows.map((r) => r.name)).has("skip_album_artwork")) {
        this.db
          .prepare("ALTER TABLE devices ADD COLUMN skip_album_artwork BOOLEAN NOT NULL DEFAULT 0")
          .run();
      }
    } catch (err) {
      console.error("[db] migration failed (migrateDeviceSkipAlbumArtwork):", err);
    }
  }

  /**
   * Add the artwork_max_dimension column to devices for existing databases.
   * Defaults to 300 px — conservative so iPods stay responsive with generated
   * cover.jpg files.
   */
  private migrateDeviceArtworkMaxDimension(): void {
    if (!this.db) return;
    try {
      const rows = this.db
        .prepare("PRAGMA table_info(devices)")
        .all() as { name: string }[];
      if (!new Set(rows.map((r) => r.name)).has("artwork_max_dimension")) {
        this.db
          .prepare("ALTER TABLE devices ADD COLUMN artwork_max_dimension INTEGER NOT NULL DEFAULT 300")
          .run();
      }
    } catch (err) {
      console.error("[db] migration failed (migrateDeviceArtworkMaxDimension):", err);
    }
  }

  /**
   * Add devices.capacity_gb — the user-entered size of a remote device, which a
   * browser cannot detect. NULL (unset) for every existing row.
   */
  private migrateDeviceCapacity(): void {
    if (!this.db) return;
    try {
      const rows = this.db
        .prepare("PRAGMA table_info(devices)")
        .all() as { name: string }[];
      if (!new Set(rows.map((r) => r.name)).has("capacity_gb")) {
        this.db.prepare("ALTER TABLE devices ADD COLUMN capacity_gb REAL").run();
      }
    } catch (err) {
      console.error("[db] migration failed (migrateDeviceCapacity):", err);
    }
  }

  /**
   * Add devices.max_parallel_copies. NULL (the transport's default) for every
   * existing row, so nothing about an existing local device changes.
   */
  private migrateDeviceParallelCopies(): void {
    if (!this.db) return;
    try {
      const rows = this.db
        .prepare("PRAGMA table_info(devices)")
        .all() as { name: string }[];
      if (!new Set(rows.map((r) => r.name)).has("max_parallel_copies")) {
        this.db.prepare("ALTER TABLE devices ADD COLUMN max_parallel_copies INTEGER").run();
      }
    } catch (err) {
      console.error("[db] migration failed (migrateDeviceParallelCopies):", err);
    }
  }

  /**
   * Add the optional USB hardware identity columns to devices.
   *
   * Existing devices keep NULL, which preserves today's behavior: they are
   * matched by mount path alone. Only devices the user explicitly binds to a
   * USB unit get a value.
   */
  private migrateDeviceUsbIdentity(): void {
    if (!this.db) return;
    try {
      const rows = this.db
        .prepare("PRAGMA table_info(devices)")
        .all() as { name: string }[];
      const existing = new Set(rows.map((r) => r.name));
      for (const column of ["usb_vendor_id", "usb_product_id", "usb_serial"]) {
        if (!existing.has(column)) {
          this.db.prepare(`ALTER TABLE devices ADD COLUMN ${column} TEXT`).run();
        }
      }
      // The index lives here rather than in SCHEMA_SQL on purpose. SCHEMA_SQL
      // is exec'd first, and on an existing database CREATE TABLE IF NOT EXISTS
      // is a no-op — so an index referencing these columns would fail with
      // "no such column: usb_vendor_id" and take down initialize() before the
      // ALTER TABLEs above ever ran.
      this.db
        .prepare(
          `CREATE UNIQUE INDEX IF NOT EXISTS idx_devices_usb_identity
             ON devices(usb_vendor_id, usb_product_id, usb_serial)
             WHERE usb_vendor_id IS NOT NULL`,
        )
        .run();
    } catch (err) {
      console.error("[db] migration failed (migrateDeviceUsbIdentity):", err);
    }
  }

  /**
   * Add the vbr_enabled column to devices and shadow_libraries for existing
   * databases. Backfills with 0 (CBR / fixed-bitrate) so upgrades keep their
   * current encoding behavior; fresh installs default to 0 via SCHEMA_SQL.
   */
  /**
   * Add the `transport` column for existing databases.
   *
   * Backfilled with 'local', which is what every device predating web-server
   * mode is. The index is created *here*, immediately after the ALTER TABLE,
   * and deliberately not in SCHEMA_SQL — see the note on the column there, and
   * the `SCHEMA_SQL` hazard in CLAUDE.md. A CHECK constraint cannot be added
   * by ALTER TABLE either, so an upgraded database enforces the two values at
   * the application layer (`normalizeTransport`) rather than in SQLite; a
   * fresh install gets both.
   */
  private migrateDeviceTransport(): void {
    if (!this.db) return;
    try {
      const rows = this.db
        .prepare("PRAGMA table_info(devices)")
        .all() as { name: string }[];
      if (!new Set(rows.map((r) => r.name)).has("transport")) {
        this.db
          .prepare(
            "ALTER TABLE devices ADD COLUMN transport TEXT NOT NULL DEFAULT 'local'"
          )
          .run();
      }
      this.db
        .prepare(
          "CREATE INDEX IF NOT EXISTS idx_devices_transport ON devices(transport)"
        )
        .run();
    } catch (err) {
      console.error("[db] migration failed (migrateDeviceTransport):", err);
    }
  }

  /**
   * Add `devices.web_owner_subject` for existing databases.
   *
   * Left NULL, which the attach check reads as "no recorded owner" and admits
   * — a web device registered before this column existed has no identity
   * stored anywhere, and refusing it would strand a player its owner can no
   * longer connect. The first `device:add` from a browser after the upgrade
   * stamps new ones.
   *
   * No index: the only read is by device id, which is already the primary key.
   * (An index here would also have to be created in this method rather than in
   * SCHEMA_SQL — see the hazard note on the column itself.)
   */
  private migrateDeviceWebOwner(): void {
    if (!this.db) return;
    try {
      const rows = this.db
        .prepare("PRAGMA table_info(devices)")
        .all() as { name: string }[];
      if (!new Set(rows.map((r) => r.name)).has("web_owner_subject")) {
        this.db
          .prepare("ALTER TABLE devices ADD COLUMN web_owner_subject TEXT")
          .run();
      }
    } catch (err) {
      console.error("[db] migration failed (migrateDeviceWebOwner):", err);
    }
  }

  /**
   * Hybrid devices (3.2.0): a local device a browser may also hold. Existing
   * rows are local or remote, never both, so the default of 0 is exact.
   * No index — see the SCHEMA_SQL hazard; nothing queries by it.
   */
  private migrateDeviceRemoteEnabled(): void {
    if (!this.db) return;
    try {
      const rows = this.db.prepare("PRAGMA table_info(devices)").all() as { name: string }[];
      if (!new Set(rows.map((r) => r.name)).has("remote_enabled")) {
        this.db
          .prepare("ALTER TABLE devices ADD COLUMN remote_enabled INTEGER NOT NULL DEFAULT 0")
          .run();
      }
    } catch (err) {
      console.error("[db] migration failed (migrateDeviceRemoteEnabled):", err);
    }
  }

  /**
   * Scopes the assistant's stored conversation to the identity that had it.
   *
   * `assistant_chat_history` was one global table. On the desktop that is
   * right — one machine, one user — but the same handlers serve every
   * allowlisted web identity, so one person's prompts (and whatever they
   * pasted into them) were readable by every other, and
   * `assistant:history:clear` erased everybody's.
   *
   * Existing rows keep `identity_subject = NULL`, which is the desktop
   * owner's own history. That is deliberate: the rows were written before
   * anyone was distinguishable, and the machine holding the database is the
   * one principal entitled to all of them.
   *
   * The index lives here and not in SCHEMA_SQL for the reason that file's own
   * hazard note gives: SCHEMA_SQL runs before every migration, so an index
   * over a column an ALTER TABLE has not added yet throws and takes the whole
   * launch down for an upgrading user.
   */
  private migrateAssistantHistoryIdentity(): void {
    if (!this.db) return;
    try {
      const rows = this.db
        .prepare("PRAGMA table_info(assistant_chat_history)")
        .all() as { name: string }[];
      if (!new Set(rows.map((r) => r.name)).has("identity_subject")) {
        this.db
          .prepare("ALTER TABLE assistant_chat_history ADD COLUMN identity_subject TEXT")
          .run();
      }
      this.db
        .prepare(
          "CREATE INDEX IF NOT EXISTS idx_assistant_history_identity ON assistant_chat_history(identity_subject, id)"
        )
        .run();
    } catch (err) {
      console.error("[db] migration failed (migrateAssistantHistoryIdentity):", err);
    }
  }

  private migrateVbrEnabled(): void {
    if (!this.db) return;
    for (const table of ["devices", "shadow_libraries"]) {
      try {
        const rows = this.db
          .prepare(`PRAGMA table_info(${table})`)
          .all() as { name: string }[];
        if (!new Set(rows.map((r) => r.name)).has("vbr_enabled")) {
          this.db
            .prepare(`ALTER TABLE ${table} ADD COLUMN vbr_enabled BOOLEAN NOT NULL DEFAULT 0`)
            .run();
        }
      } catch (err) {
        console.error(`[db] migration failed (migrateVbrEnabled:${table}):`, err);
      }
    }
  }

  /**
   * Widen the shadow_libraries.status CHECK constraint to allow 'paused' so a
   * cancelled/interrupted build can be persisted as paused (and auto-resumed on
   * next launch) instead of masquerading as a completed 'ready' library.
   * SQLite cannot ALTER a CHECK, so the table is rebuilt. Skipped when the
   * existing definition already allows 'paused' (fresh installs / already run).
   */
  private migrateShadowPausedStatus(): void {
    if (!this.db) return;
    try {
      const row = this.db
        .prepare(
          "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'shadow_libraries'"
        )
        .get() as { sql: string } | undefined;
      if (!row || row.sql.includes("'paused'")) return;

      this.db.pragma("foreign_keys = OFF");
      try {
        this.db.transaction(() => {
          this.db!.exec(`
            CREATE TABLE shadow_libraries_new (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT NOT NULL UNIQUE,
                path TEXT NOT NULL UNIQUE,
                codec_config_id INTEGER NOT NULL,
                status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'building', 'ready', 'error', 'paused')),
                vbr_enabled BOOLEAN NOT NULL DEFAULT 0,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                FOREIGN KEY (codec_config_id) REFERENCES codec_configurations (id)
            );
            INSERT INTO shadow_libraries_new (id, name, path, codec_config_id, status, vbr_enabled, created_at)
              SELECT id, name, path, codec_config_id, status, vbr_enabled, created_at FROM shadow_libraries;
            DROP TABLE shadow_libraries;
            ALTER TABLE shadow_libraries_new RENAME TO shadow_libraries;
          `);
        })();
      } finally {
        this.db.pragma("foreign_keys = ON");
      }
    } catch (err) {
      console.error("[db] migration failed (migrateShadowPausedStatus):", err);
    }
  }

  /**
   * Merge artists/albums/genres case-insensitively (NOCASE) so tag casing
   * changes do not create duplicate entries.
   */
  private migrateCaseInsensitiveEntities(): void {
    if (!this.db) return;
    try {
      const done = this.db
        .prepare(
          "SELECT value FROM app_settings WHERE key = 'migrate_nocase_entities_done'"
        )
        .get() as { value: string } | undefined;
      if (done?.value === "1") return;

      this.db.pragma("foreign_keys = OFF");
      try {
        this.db.transaction(() => {
          this.migrateCaseInsensitiveArtists();
          this.migrateCaseInsensitiveGenres();
          this.migrateCaseInsensitiveAlbums();
          this.db!
            .prepare(
              "INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES ('migrate_nocase_entities_done', '1', CURRENT_TIMESTAMP)"
            )
            .run();
        })();
      } finally {
        this.db.pragma("foreign_keys = ON");
      }
    } catch (err) {
      console.error("[db] migration failed (migrateCaseInsensitiveEntities):", err);
    }
  }

  private migrateCaseInsensitiveArtists(): void {
    const artists = this.db!.prepare(
      "SELECT id, name FROM artists ORDER BY id"
    ).all() as { id: number; name: string }[];
    const canonicalByKey = new Map<string, number>();
    for (const a of artists) {
      const key = a.name.toLowerCase();
      if (!canonicalByKey.has(key)) canonicalByKey.set(key, a.id);
    }
    for (const a of artists) {
      const canonical = canonicalByKey.get(a.name.toLowerCase())!;
      if (canonical !== a.id) {
        this.db!.prepare("UPDATE albums SET artist_id = ? WHERE artist_id = ?").run(canonical, a.id);
        this.db!.prepare("UPDATE tracks SET artist_id = ? WHERE artist_id = ?").run(canonical, a.id);
        this.db!.prepare("DELETE FROM artists WHERE id = ?").run(a.id);
      }
    }
    this.db!.exec(`
      CREATE TABLE artists_new (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL UNIQUE COLLATE NOCASE,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      );
      INSERT INTO artists_new SELECT id, name, created_at FROM artists;
      DROP TABLE artists;
      ALTER TABLE artists_new RENAME TO artists;
    `);
  }

  private migrateCaseInsensitiveGenres(): void {
    const genres = this.db!.prepare(
      "SELECT id, name FROM genres ORDER BY id"
    ).all() as { id: number; name: string }[];
    const canonicalByKey = new Map<string, number>();
    for (const g of genres) {
      const key = g.name.toLowerCase();
      if (!canonicalByKey.has(key)) canonicalByKey.set(key, g.id);
    }
    for (const g of genres) {
      const canonical = canonicalByKey.get(g.name.toLowerCase())!;
      if (canonical !== g.id) {
        this.db!.prepare("UPDATE tracks SET genre_id = ? WHERE genre_id = ?").run(canonical, g.id);
        this.db!.prepare("DELETE FROM genres WHERE id = ?").run(g.id);
      }
    }
    this.db!.exec(`
      CREATE TABLE genres_new (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL UNIQUE COLLATE NOCASE,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      );
      INSERT INTO genres_new SELECT id, name, created_at FROM genres;
      DROP TABLE genres;
      ALTER TABLE genres_new RENAME TO genres;
    `);
  }

  private migrateCaseInsensitiveAlbums(): void {
    const albums = this.db!.prepare(
      "SELECT id, title, artist_id FROM albums ORDER BY id"
    ).all() as { id: number; title: string; artist_id: number }[];
    const canonicalByKey = new Map<string, number>();
    for (const al of albums) {
      const key = `${al.title.toLowerCase()}\0${al.artist_id}`;
      if (!canonicalByKey.has(key)) canonicalByKey.set(key, al.id);
    }
    for (const al of albums) {
      const key = `${al.title.toLowerCase()}\0${al.artist_id}`;
      const canonical = canonicalByKey.get(key)!;
      if (canonical !== al.id) {
        this.db!.prepare("UPDATE tracks SET album_id = ? WHERE album_id = ?").run(canonical, al.id);
        this.db!.prepare("DELETE FROM albums WHERE id = ?").run(al.id);
      }
    }
    this.db!.exec(`
      CREATE TABLE albums_new (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        title TEXT NOT NULL COLLATE NOCASE,
        artist_id INTEGER NOT NULL,
        year INTEGER,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (artist_id) REFERENCES artists (id),
        UNIQUE(title, artist_id)
      );
      INSERT INTO albums_new SELECT id, title, artist_id, year, created_at FROM albums;
      DROP TABLE albums;
      ALTER TABLE albums_new RENAME TO albums;
    `);
  }

  /** F13: Drop redundant explicit indexes on columns that already have implicit UNIQUE indexes. */
  private migrateDropRedundantIndexes(): void {
    if (!this.db) return;
    try {
      this.db.exec(`
        DROP INDEX IF EXISTS idx_file_path;
        DROP INDEX IF EXISTS idx_app_settings_key;
      `);
    } catch (err) {
      console.error("[db] migration failed (migrateDropRedundantIndexes):", err);
    }
  }

  private migrateAssistantChat(): void {
    if (!this.db) return;
    try {
      const tableExists = this.db
        .prepare(
          "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'assistant_chat_history'"
        )
        .get();
      if (!tableExists) {
        this.db.exec(`
          CREATE TABLE assistant_chat_history (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            role TEXT NOT NULL CHECK(role IN ('user', 'assistant')),
            content TEXT NOT NULL,
            pinned INTEGER NOT NULL DEFAULT 0,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
          )
        `);
      } else {
        const cols = this.db
          .prepare("PRAGMA table_info(assistant_chat_history)")
          .all() as { name: string }[];
        const colNames = new Set(cols.map((r) => r.name));
        if (!colNames.has("pinned")) {
          this.db
            .prepare(
              "ALTER TABLE assistant_chat_history ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0"
            )
            .run();
        }
      }
    } catch (err) {
      console.error("[db] migration failed (assistant_chat_history):", err);
    }
  }

  private migrateSavant(): void {
    if (!this.db) return;
    try {
      const trackRows = this.db
        .prepare("PRAGMA table_info(tracks)")
        .all() as { name: string }[];
      const trackNames = new Set(trackRows.map((r) => r.name));
      if (!trackNames.has("key")) {
        this.db.prepare("ALTER TABLE tracks ADD COLUMN key TEXT").run();
      }
      if (!trackNames.has("bpm")) {
        this.db.prepare("ALTER TABLE tracks ADD COLUMN bpm REAL").run();
      }
      if (!trackNames.has("camelot")) {
        this.db.prepare("ALTER TABLE tracks ADD COLUMN camelot TEXT").run();
      }
      if (!trackNames.has("features_scanned")) {
        this.db
          .prepare(
            "ALTER TABLE tracks ADD COLUMN features_scanned INTEGER DEFAULT 0"
          )
          .run();
      }

      const playlistRows = this.db
        .prepare("PRAGMA table_info(playlists)")
        .all() as { name: string }[];
      const playlistNames = new Set(playlistRows.map((r) => r.name));
      if (!playlistNames.has("savant_config")) {
        this.db
          .prepare("ALTER TABLE playlists ADD COLUMN savant_config TEXT")
          .run();
      }
    } catch (err) {
      console.error("[db] migration failed (savant_config):", err);
    }
  }

  private migrateDevicesTable(): void {
    if (!this.db) return;
    try {
      const rows = this.db
        .prepare("PRAGMA table_info(devices)")
        .all() as { name: string }[];
      const names = new Set(rows.map((r) => r.name));
      if (!names.has("source_library_type")) {
        this.db
          .prepare(
            "ALTER TABLE devices ADD COLUMN source_library_type TEXT NOT NULL DEFAULT 'primary'"
          )
          .run();
      }
      if (!names.has("shadow_library_id")) {
        this.db
          .prepare(
            "ALTER TABLE devices ADD COLUMN shadow_library_id INTEGER"
          )
          .run();
      }
      if (!names.has("last_sync_count")) {
        this.db
          .prepare(
            "ALTER TABLE devices ADD COLUMN last_sync_count INTEGER DEFAULT 0"
          )
          .run();
      }
      if (!names.has("skip_playback_log")) {
        this.db
          .prepare(
            "ALTER TABLE devices ADD COLUMN skip_playback_log INTEGER NOT NULL DEFAULT 0"
          )
          .run();
      }
      if (!names.has("rockbox_smart_playlists")) {
        this.db
          .prepare(
            "ALTER TABLE devices ADD COLUMN rockbox_smart_playlists INTEGER NOT NULL DEFAULT 0"
          )
          .run();
      }
      if (!names.has("dev_mode")) {
        this.db
          .prepare(
            "ALTER TABLE devices ADD COLUMN dev_mode INTEGER NOT NULL DEFAULT 0"
          )
          .run();
      }
    } catch (err) {
      console.error("[db] migration failed (devices):", err);
    }
  }

  private migratePlaybackLog(): void {
    if (!this.db) return;
    try {
      const plRows = this.db
        .prepare("PRAGMA table_info(playback_logs)")
        .all() as { name: string }[];
      const plNames = new Set(plRows.map((r) => r.name));
      if (!plNames.has("device_db_id")) {
        this.db
          .prepare(
            "ALTER TABLE playback_logs ADD COLUMN device_db_id INTEGER REFERENCES devices(id)"
          )
          .run();
      }
      const indexes = this.db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='playback_logs'"
        )
        .all() as { name: string }[];
      const indexNames = new Set(indexes.map((i) => i.name));
      if (!indexNames.has("idx_playback_logs_device_timestamp_path")) {
        this.db
          .prepare(
            "CREATE UNIQUE INDEX IF NOT EXISTS idx_playback_logs_device_timestamp_path " +
              "ON playback_logs(device_db_id, timestamp_tick, file_path) " +
              "WHERE device_db_id IS NOT NULL"
          )
          .run();
      }
    } catch (err) {
      console.error("[db] migration failed (playback_logs):", err);
    }
  }

  private migrateAudiobooks(): void {
    if (!this.db) return;
    try {
      const devRows = this.db
        .prepare("PRAGMA table_info(devices)")
        .all() as { name: string }[];
      const devNames = new Set(devRows.map((r) => r.name));
      if (!devNames.has("audiobook_folder")) {
        this.db
          .prepare(
            "ALTER TABLE devices ADD COLUMN audiobook_folder TEXT NOT NULL DEFAULT 'Audiobooks'"
          )
          .run();
      }

      const syncRows = this.db
        .prepare("PRAGMA table_info(sync_configurations)")
        .all() as { name: string }[];
      const syncNames = new Set(syncRows.map((r) => r.name));
      if (!syncNames.has("include_audiobooks")) {
        this.db
          .prepare(
            "ALTER TABLE sync_configurations ADD COLUMN include_audiobooks INTEGER NOT NULL DEFAULT 1"
          )
          .run();
      }

      this.migrateContentTypeAudiobook();
    } catch (err) {
      console.error("[db] migration failed (migrateAudiobooks):", err);
    }
  }

  private migrateContentTypeAudiobook(): void {
    if (!this.db) return;
    try {
      const done = this.db
        .prepare(
          "SELECT value FROM app_settings WHERE key = 'migrate_audiobook_content_type_done'"
        )
        .get() as { value: string } | undefined;
      if (done?.value === "1") return;

      // F19: PRAGMA must be outside the transaction (SQLite requirement)
      this.db.pragma("foreign_keys = OFF");
      try {
        // Wrap destructive table recreation in a transaction so any failure
        // rolls back atomically — prevents partial migration leaving DB inconsistent
        this.db.transaction(() => {
          this.db!.exec(`
            CREATE TABLE IF NOT EXISTS library_folders_new (
              id INTEGER PRIMARY KEY AUTOINCREMENT,
              name TEXT NOT NULL,
              path TEXT NOT NULL UNIQUE,
              content_type TEXT NOT NULL CHECK(content_type IN ('music', 'podcast', 'audiobook')),
              created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
            INSERT INTO library_folders_new SELECT id, name, path, content_type, created_at FROM library_folders;
            DROP TABLE library_folders;
            ALTER TABLE library_folders_new RENAME TO library_folders;
            CREATE INDEX IF NOT EXISTS idx_library_folders_content_type ON library_folders(content_type);
          `);

          this.db!.exec(`
            CREATE TABLE IF NOT EXISTS tracks_new (
              id INTEGER PRIMARY KEY AUTOINCREMENT,
              path TEXT UNIQUE NOT NULL,
              filename TEXT NOT NULL,
              title TEXT,
              track_number INTEGER,
              disc_number INTEGER,
              duration REAL,
              bitrate INTEGER,
              bits_per_sample INTEGER,
              file_size INTEGER,
              content_type TEXT NOT NULL CHECK(content_type IN ('music', 'podcast', 'audiobook')),
              library_folder_id INTEGER,
              artist_id INTEGER,
              album_id INTEGER,
              genre_id INTEGER,
              codec_id INTEGER,
              file_hash TEXT,
              play_count INTEGER DEFAULT 0,
              show_title TEXT,
              episode_number INTEGER,
              metadata_hash TEXT,
              created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
              FOREIGN KEY (library_folder_id) REFERENCES library_folders (id),
              FOREIGN KEY (artist_id) REFERENCES artists (id),
              FOREIGN KEY (album_id) REFERENCES albums (id),
              FOREIGN KEY (genre_id) REFERENCES genres (id),
              FOREIGN KEY (codec_id) REFERENCES codecs (id)
            );
            INSERT INTO tracks_new SELECT id, path, filename, title, track_number, disc_number, duration, bitrate, bits_per_sample, file_size, content_type, library_folder_id, artist_id, album_id, genre_id, codec_id, file_hash, play_count, show_title, episode_number, metadata_hash, created_at FROM tracks;
            DROP TABLE tracks;
            ALTER TABLE tracks_new RENAME TO tracks;
          `);

          this.db!.exec(`
            CREATE INDEX IF NOT EXISTS idx_tracks_content_type ON tracks(content_type);
            CREATE INDEX IF NOT EXISTS idx_tracks_library_folder ON tracks(library_folder_id);
            CREATE INDEX IF NOT EXISTS idx_tracks_artist ON tracks(artist_id);
            CREATE INDEX IF NOT EXISTS idx_tracks_album ON tracks(album_id);
            CREATE INDEX IF NOT EXISTS idx_tracks_genre ON tracks(genre_id);
            CREATE INDEX IF NOT EXISTS idx_tracks_codec ON tracks(codec_id);
            CREATE INDEX IF NOT EXISTS idx_tracks_file_hash ON tracks(file_hash);
            CREATE INDEX IF NOT EXISTS idx_tracks_metadata_hash ON tracks(metadata_hash);
          `);

          this.db!
            .prepare(
              "INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES ('migrate_audiobook_content_type_done', '1', CURRENT_TIMESTAMP)"
            )
            .run();
        })();
      } finally {
        this.db.pragma("foreign_keys = ON");
      }
    } catch (err) {
      console.error("[db] migration failed (migrateContentTypeAudiobook):", err);
    }
  }

  private migrateRatings(): void {
    if (!this.db) return;
    try {
      const trackCols = this.db
        .prepare("PRAGMA table_info(tracks)")
        .all() as { name: string }[];
      const trackColNames = new Set(trackCols.map((r) => r.name));

      if (!trackColNames.has("rating")) {
        this.db.prepare("ALTER TABLE tracks ADD COLUMN rating INTEGER CHECK(rating IS NULL OR (rating >= 0 AND rating <= 10))").run();
      }
      if (!trackColNames.has("rating_source_device_id")) {
        this.db.prepare("ALTER TABLE tracks ADD COLUMN rating_source_device_id INTEGER").run();
      }
      if (!trackColNames.has("rating_updated_at")) {
        this.db.prepare("ALTER TABLE tracks ADD COLUMN rating_updated_at TIMESTAMP").run();
      }
      if (!trackColNames.has("rating_version")) {
        this.db.prepare("ALTER TABLE tracks ADD COLUMN rating_version INTEGER NOT NULL DEFAULT 0").run();
      }

      const tables = this.db
        .prepare("SELECT name FROM sqlite_master WHERE type='table'")
        .all() as { name: string }[];
      const tableNames = new Set(tables.map((t) => t.name));

      if (!tableNames.has("device_track_ratings")) {
        this.db.exec(`
          CREATE TABLE device_track_ratings (
            device_id           INTEGER NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
            track_id            INTEGER NOT NULL REFERENCES tracks(id)  ON DELETE CASCADE,
            last_seen_rating    INTEGER,
            last_pushed_rating  INTEGER,
            last_pushed_rating_version INTEGER,
            last_seen_at        TIMESTAMP,
            last_pushed_at      TIMESTAMP,
            PRIMARY KEY (device_id, track_id)
          );
          CREATE INDEX idx_dtr_track ON device_track_ratings(track_id);
        `);
      }

      if (!tableNames.has("rating_conflicts")) {
        this.db.exec(`
          CREATE TABLE rating_conflicts (
            id               INTEGER PRIMARY KEY AUTOINCREMENT,
            track_id         INTEGER NOT NULL REFERENCES tracks(id) ON DELETE CASCADE,
            device_id        INTEGER NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
            reported_rating  INTEGER NOT NULL,
            baseline_rating  INTEGER,
            canonical_rating INTEGER,
            reported_at      TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            resolved_at      TIMESTAMP,
            resolution       TEXT
          );
          CREATE INDEX idx_rc_track ON rating_conflicts(track_id);
        `);
      }

      if (!tableNames.has("rating_events")) {
        this.db.exec(`
          CREATE TABLE rating_events (
            id         INTEGER PRIMARY KEY AUTOINCREMENT,
            track_id   INTEGER NOT NULL REFERENCES tracks(id) ON DELETE CASCADE,
            device_id  INTEGER,
            old_rating INTEGER,
            new_rating INTEGER,
            source     TEXT NOT NULL,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
          );
          CREATE INDEX idx_re_track ON rating_events(track_id, created_at DESC);
        `);
      }

      // `last_pushed_rating_version` — tracks.rating_version as of the push.
      //
      // Without it `ingestDeviceRatings` had to assume 0, which made
      // `libraryChanged` permanently true for any track whose rating was ever
      // set in-app (every rating writer bumps rating_version). A later
      // device-only edit then took the both-sides-changed branch: a spurious
      // conflict, or a silent revert to the higher of the two when they were
      // one step apart (issue #138).
      //
      // No index: an index in SCHEMA_SQL over a column added here throws on
      // every upgrading install (see CLAUDE.md, and the 2.3.0 usb_vendor_id
      // regression).
      const dtrCols = this.db
        .prepare("PRAGMA table_info(device_track_ratings)")
        .all() as { name: string }[];
      if (!new Set(dtrCols.map((r) => r.name)).has("last_pushed_rating_version")) {
        this.db
          .prepare(
            "ALTER TABLE device_track_ratings ADD COLUMN last_pushed_rating_version INTEGER"
          )
          .run();
        // Backfill, so an existing library is repaired now rather than one
        // track at a time as each gets pushed again. Where what we last pushed
        // still equals the library's rating, the library demonstrably has not
        // changed since — that is exactly what the column records. Where they
        // differ it genuinely has, and leaving NULL is right: the
        // `last_pushed_rating !== rating` half of the test already says so.
        this.db
          .prepare(
            `UPDATE device_track_ratings
                SET last_pushed_rating_version = (
                      SELECT rating_version FROM tracks WHERE tracks.id = device_track_ratings.track_id
                    )
              WHERE last_pushed_rating IS NOT NULL
                AND last_pushed_rating = (
                      SELECT rating FROM tracks WHERE tracks.id = device_track_ratings.track_id
                    )`
          )
          .run();
      }

      // Ensure rating index exists even if tracks table was already present
      const indexes = this.db
        .prepare("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='tracks'")
        .all() as { name: string }[];
      const indexNames = new Set(indexes.map((i) => i.name));
      if (!indexNames.has("idx_tracks_rating")) {
        this.db.prepare("CREATE INDEX IF NOT EXISTS idx_tracks_rating ON tracks(rating)").run();
      }
    } catch (err) {
      console.error("[db] migration failed (migrateRatings):", err);
    }
  }

  private migratePodcasts(): void {
    if (!this.db) return;
    try {
      const devRows = this.db
        .prepare("PRAGMA table_info(devices)")
        .all() as { name: string }[];
      const devNames = new Set(devRows.map((r) => r.name));
      if (!devNames.has("auto_podcasts_enabled")) {
        this.db
          .prepare(
            "ALTER TABLE devices ADD COLUMN auto_podcasts_enabled INTEGER NOT NULL DEFAULT 0"
          )
          .run();
      }
    } catch (err) {
      console.error("[db] migration failed (migratePodcasts):", err);
    }
  }

  getConnection(): Database.Database {
    if (!this.db) {
      throw new Error("Database not initialized. Call initialize() first.");
    }
    return this.db;
  }

  getAll<T = Record<string, unknown>>(
    sql: string,
    ...params: unknown[]
  ): T[] {
    return this.getConnection().prepare(sql).all(...params) as T[];
  }

  getOne<T = Record<string, unknown>>(
    sql: string,
    ...params: unknown[]
  ): T | undefined {
    return this.getConnection().prepare(sql).get(...params) as T | undefined;
  }

  run(sql: string, ...params: unknown[]): Database.RunResult {
    return this.getConnection().prepare(sql).run(...params);
  }

  transaction<T>(fn: (db: Database.Database) => T): T {
    const conn = this.getConnection();
    const wrapped = conn.transaction(() => fn(conn));
    return wrapped();
  }

  close(): void {
    if (this.db) {
      this.db.close();
      this.db = null;
    }
  }
}
