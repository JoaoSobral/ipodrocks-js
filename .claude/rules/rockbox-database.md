---
paths:
  - "ipodrocks-js/src/main/rockbox/**"
  - "ipodrocks-js/src/main/sync/**"
  - "ipodrocks-js/src/main/utils/device-path.ts"
---

# Rockbox database

## Hazard: the Rockbox runtime matcher must spell paths the way the sync does

`buildDevicePathResolver()` (`src/main/rockbox/device-path-match.ts`) joins Rockbox's
runtime counters to library tracks by rebuilding, from the library side, the path
each file occupies on the device. It is therefore a *second implementation* of the
device layout, and issue #117 is what happens when the two drift: every one of a
reporter's 2411 runtime records went unmatched, silently, while the sync itself
worked perfectly.

Three rules keep them together:

- **Never compare file extensions.** The device holds whatever the codec profile
  produced. Every inexact tier compares through `codecAgnosticKey()`, which strips
  the extension. A tier that matches on a full filename is a bug.
- **Build both sides with `utils/device-path.ts`.** `sanitizeDevicePathComponent`
  and `folderRelativePath` live there (re-exported by `sync/sync-core`) precisely so
  the matcher and the sync layer cannot disagree. **Adding a sanitization rule or a
  new device layout means the matcher picks it up for free only if it goes in that
  module** — put it anywhere else and the matcher stops matching.
- **`device_synced_tracks.library_path` is not always `tracks.path`.** On a device
  whose `source_library_type` is `shadow` it is `shadow_tracks.shadow_path`. The
  exact tier resolves through both; a new source of device files needs adding there
  too.

Every tier refuses an ambiguous key (the `-1` marker in `put`/`pick`) rather than
picking one. Ignoring the extension *widens* what collides — a library holding both
`song.flac` and `song.mp3` in one folder now produces one key — so that guard is
load-bearing, not defensive decoration. Coverage:
`tests/e2e/rockbox-runtime-transcoded.test.ts` (every codec, FAT-invalid names,
shadow devices) and
`src/__tests__/regressions/runtime-shadow-device-match.test.ts` (the shadow join in
isolation from the tiers that mask it).

## Hazard: iPodRocks writes the Rockbox database, and Rockbox does not repair it

The Sync tab's **Build Rockbox database** (`DeviceSyncPreferences.buildRockboxDatabase`,
column `device_sync_preferences.build_rockbox_db`, **off by default** and per device)
writes `.rockbox/database_idx.tcd` and the ten `database_N.tcd` tag files at the end
of a sync. Encoder: `rockbox/tagcache-build.ts` (pure). Orchestration:
`rockbox/tagcache-sync.ts`. A database Rockbox disagrees with is not fixed on the
player — it fails the load and the user has no database until they initialize one.

- **The format rules are `apps/tagcache.c`'s and are pinned byte for byte** by a
  hand-assembled fixture in `regressions/tagcache-encoder.test.ts`: little-endian;
  unique tags (0,1,2,5,6,7,8,12) deduplicated ASCII-case-insensitively with
  `idx_id = -1`; title sorted but one entry per track; filename in index order and
  unpadded; sorted entries `'X'`-padded so header+data is a multiple of 8;
  `<Untagged>` sorts first; and the master `datasize = 24 + 96n + Σ tag-file
  datasizes except filename` — get that last one wrong and RAM-cache load fails.
  Only magic `0x10` (Rockbox 4.0+) is written; anything else is skipped.
- **It runs after Phase 3**, so the ratings Phase 3 just patched into the old index
  are what get carried, and Phase 3's `idxIds` stay valid while it uses them.
  Runtime fields are carried **by normalized filename**, with `FLAG_DIRTYNUM`, and
  `serial` is kept above every `lastplayed`. Dropping them would read as a wiped
  device to `detectRebuiltDatabase()` on the next sync.
- **A track new to the device gets `tracks.rating`** and is `markRatingsPropagated()`,
  which is why Phase 3's "waiting for the device's database" message is held back
  until the build has either succeeded (then it is moot) or not.
- **Filenames keep the volume prefix the old database used** (`/<HDD0>/` on a
  multi-volume build). The file list is the *device's* (`listTree`), filtered the
  way `check_dir()` does (`ROCKBOX_AUDIO_EXTENSIONS`, `database.ignore`), plus
  dot-folders and `._` files skipped — which also hides a delete-all's
  `.ipodrocks-trash-*` still being removed.
- **`mtime` must be what Rockbox reads off the FAT entry, or auto-update re-indexes
  everything.** `add_tagcache()` deletes and re-adds any entry whose mtime differs
  from the file's — dropping its play counts — and `commit()` marks the index
  dirty until the merge ends, so a restart mid-merge is the "Database is not
  ready, initialize now?" prompt. `dostime_mktime()` reads the FAT fields as UTC,
  and what the fields hold depends on the *writer*: UTC on Linux with the clock
  on UTC (systemd's default, `sys_tz` = 0), a mount's `time_offset=`/`tz=UTC` if
  given, local time on Windows/macOS. `detectFatClock()` decides; the first
  version assumed local everywhere and was off by the zone on every Linux sync.
  Verified against `mdir` on a real udisks vfat mount. **A browser-held device
  had the same bug a second time**: `browserFatClock()` now picks UTC when the
  attach frame's `platform` says Linux, local otherwise. Off by the zone, a
  player with auto-update on deletes and re-adds every track at boot — empty
  artist/album folders until the commit, and "Database is not ready" if it is
  interrupted (`regressions/rockbox-remote-fat-clock`).
- **Locally the files are staged as `.ipodrocks-new` and renamed, index last; a
  browser-held device writes in place**, because `RemoteDeviceFs.rename` is a
  read + write + delete. `database_tmp.tcd`/`database_state.tcd` are deleted so
  Rockbox never commits a stale scan over the result.
- Year/composer/comment/grouping come from `tracks` columns added for this
  (`migrateTrackTagFields()`), backfilled once by `library/tag-fields-backfill.ts`.

Pinned in `regressions/tagcache-encoder`, `tagcache-sync-build`,
`tag-fields-backfill`, `device-sync-preferences`, and e2e `rockbox-database-build`
/ `web-rockbox-database-build`. Real-player loading is manual verification.
