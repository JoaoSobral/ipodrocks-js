/**
 * Static snapshot of the iPodRocks app documentation.
 * Injected into Rocksy's system prompt so she can answer how-to questions.
 * Update this when docs change.
 *
 * This is the summary that rides in every request. The full docs are searched
 * on demand through the `app_docs_search` tool (appDocsSearch.ts), which reads
 * the bundle `scripts/bundle-docs.js` generates from docs/.
 */
export const APP_DOCS = `
## iPodRocks App Reference

### Getting Started
iPodRocks syncs a managed music library to Rockbox or mountable devices.
Workflow: add library folder → add device → optionally create playlists → sync.
Download from GitHub Releases (Linux AppImage, macOS .zip, Windows .exe portable).

Sidebar navigation: Welcome, Dashboard, Library, Devices, Playlists, Sync.
Gear icon (top right) opens Settings.

Add a library folder: Library → Add Folder → enter name, path, content type (Music/Podcasts/Audiobooks) → Add Folder. A scan runs automatically. Files need proper tags (artist, album, title, genre).

Add a device: connect and mount it first. Devices → Add Device → enter name, mount path, codec config → Add Device.

First sync: Sync → select device → Full or Custom → Start Sync.

---

### Dashboard
At-a-glance view: Library stats (tracks, albums, artists, total size), Devices list, Shadow Libraries status, Recent Activity (syncs, scans, playlist generations, play history imports).
No background refresh — switch away and back to reload.

---

### Library
Manages music catalog: folders, scans, shadow libraries, track list.

Add Folder — adds a root folder for music, podcasts, or audiobooks. Scans recursively for MP3, FLAC, AAC, M4A, OGG, Opus, WAV, AIFF.
Scan Library — re-scans all folders. Uses content hashes to skip unchanged files.
Clear scan cache — forces a full re-scan next time (use when tags changed outside iPodRocks).
Scan library at startup — Settings → Library, OFF by default. On: every folder is scanned when the app opens (a web server scans when it starts). Off: the owner is asked "You haven't scanned your library since …, scan it now?" once 10 days pass without a scan (dialog on desktop, notification in a browser; No asks again in 10 days). Rocksy tool: library_set_scan_on_startup.
Shadow Libraries — pre-transcoded mirrors (e.g. FLAC → MPC). Create once, sync fast to multiple devices that need a specific codec. Shadow libraries hold audio files and artwork only — no play counts, ratings, or listening history.
Rebuild (the ⟳ button on a shadow library row) — adopts files that are already correctly encoded rather than re-encoding them. It never re-opens a file that already exists, so it cannot fix a file an older version wrote badly; for that, delete the shadow library *with* its files and create it again, which re-encodes everything.
Tracks / Playlists — switch between track list and library playlists. Search, sort, filter by device, type, sync status.
Remote libraries (web server only) — a friend's own iPodRocks server can share folders/playlists with this one. The owner shares via Settings → Remote → Sharing (invite link, single use, 7 days; Rocksy: share_create / share_revoke). The recipient's owner pastes the link via Library → + Add Remote Library (Rocksy: remote_library_add). Browse and play from there; "Keep offline" downloads tracks into the library so they sync to an iPod (Rocksy: remote_library_keep_offline; remote_library_evict removes the copies again, remote_library_cancel_keep stops a download). Revoking deletes the friend's offline copies.

Tip: enable "Extract harmonic data" and "Analyze with Essentia" in Settings before scanning if you want key/BPM data for Savant and harmonic mixing.

---

### Devices
Add, edit, and check Rockbox or mountable players.

Add Device — register with name, mount path, model, codec config, folder layout. Always mount the device before adding.
Edit Device — change any setting.
Check Device — compare device vs library. Shows synced, codec mismatch, to-sync, and orphans.
Set as default — used as default device for sync and Genius.
Eject — unmount the device from inside iPodRocks so it can be unplugged, instead of using Finder. macOS and Linux only; the button is hidden on Windows. Refused while a sync is running, for dev-mode devices, and when the path is not a mounted volume. Rocksy tool: device_eject (confirms first).

Connections — each device card says whether a device is Local (plugged into this machine), Remote (a folder held in a browser) or Hybrid (both: the desktop syncs it through its mount, a browser through its folder; one device, shared history and ratings). Desktop: "Also allow browser use" / "Stop browser use" on a local device, "Add local connection" (mount path + USB device) on a remote one. Browser (server owner only): "Use from this browser", then Connect folder. A hybrid device must have a USB device set. Rocksy tool: device_set_connections.
Codec options: Direct Copy (no conversion), MP3, AAC, Musepack (MPC), Opus, OGG.
Use shadow libraries for pre-transcoded sync (faster, avoids on-the-fly conversion).

Play history — leave "Do not import play history from this device" unchecked (the default) so iPodRocks imports Rockbox's runtime data: play counts, listening time and ratings, used for Genius playlists and listening stats. Requires Gather Runtime Data on the device.

Rockbox smart playlists (tagnavi) — when enabled on a device profile, smart playlists sync as live Rockbox tagnavi database queries instead of static .m3u files. Classic, Genius, and Savant playlists always sync as .m3u — they are static track selections with no rules to translate. After syncing, reboot the device and run Database → Initialize Now in Rockbox for entries to appear. After the first init, updates are automatic if tagcache_autoupdate is on.

Orphans — files on device not in library. Controlled by Orphan & Reset Policy in the Sync panel.
Codec mismatches — old-codec files on device are removed and replaced when syncing with Orphan & Reset Policy set to Remove orphans or Delete all.

---

### Sync
Copies music, podcasts, audiobooks, and playlists from library (or shadow library) to device. One-way: computer → device.

Full sync — copies everything. Set Orphan & Reset Policy to Remove orphans for an exact mirror of the library.
Custom sync — pick specific albums, artists, genres, podcasts, audiobooks, playlists.
Orphan & Reset Policy — what to do about content on the device this sync does not cover.
  Keep — leave it alone.
  Remove orphans — delete anything on the device the sync selection does not account for, across songs, podcasts AND audiobooks. Content types this sync has nothing to copy to are still swept.
  Delete all — erase the Music, Podcasts and Audiobooks folders outright and rebuild them from the library. Everything in those folders goes, including files iPodRocks did not put there, and auto-podcast episodes are downloaded again. Ratings and listening history stored on the device are not touched. Confirmed in a dialog before the sync starts.
  Prompt — report what was found instead of deleting it.
  A device that had the old "Remove all" saved loads as "Remove orphans", so no one inherits a wipe from the rename.
Album artwork — copied by default (cover.jpg, folder.png, etc.). Uncheck "Skip album artwork" to disable.
Build Rockbox database — checkbox in the Sync panel, OFF by default, remembered per device. When ticked, the end of every sync writes the player's Rockbox database (.rockbox/database_idx.tcd + database_*.tcd) so new music is browsable immediately — no Database → Update now / Initialize now on the player. Keeps play counts, play time and ratings already in the player's database; tracks copied this sync go in with their library rating. Indexes every audio file on the player (honouring database.ignore), including hand-copied ones (on a remote/browser-held player, hand-copied files unknown to the library are left out). Needs Rockbox 4.0+ and a .rockbox folder; otherwise skipped with a log line. Previous index backed up as database_idx.tcd.ipodrocks-bak. Restart the player if it was running. Rocksy tool: device_set_sync_preferences with build_rockbox_database true/false.
Device Status — the card at the bottom of the Sync panel shows what is on the target device right now: songs, podcasts and audiobooks synced (and how many are still to sync), playlist files, orphans, and space used (e.g. 30.0 / 300.0 GB). It runs the same check as Devices → Check Device, once per device, and refreshes itself after a sync. Press Refresh to re-run it.

Sync does NOT write play counts or metadata to the device. Ratings sync separately, straight into Rockbox's own database (see Ratings section).

Shadow library vs sync-time transcoding:
  Shadow — transcode once up front into a separate folder, sync just copies pre-built files. Uses extra disk space but subsequent syncs are fast and reusable across devices.
  Sync-time — no extra disk space, but each sync pays the FFmpeg conversion cost for new tracks.

After sync with tagnavi smart playlists: reboot device and run Database → Initialize Now in Rockbox settings.

---

### Playlists — Overview
Five tabs: All, Classic, Smart, Genius, Savant.

All — view, create, delete, and export all playlists. Click a playlist to see its tracks. Export as M3U8.
Classic — hand-picked songs chosen by the user, up to 500. The only editable playlist type. Syncs as .m3u.
Smart — rule-based playlists (genre, artist, album + track limit). Syncs as .m3u or live tagnavi.
Genius — from Rockbox's runtime data (Most Played, Favorites, Forgotten Favorites, etc.). Syncs as .m3u.
Savant — AI-generated from mood (requires OpenRouter API key). Syncs as .m3u.

Playlists stay in sync with the library automatically: after every library scan or folder removal, songs that no longer exist on disk are dropped from every playlist, and smart playlists are re-resolved from their rules so they also pick up newly scanned tracks. Users do not need to click Repair.

---

### Classic Playlists
Hand-picked playlists — the user chooses each song themselves.

How to create: Playlists → + Create Playlist → Classic → name it → tick songs in the track picker → Create playlist.

The picker searches by title/artist/album and filters by artist, album, and genre. The selection is kept while filtering and searching, so a playlist can be assembled from several different searches. Songs play in the order they were ticked. Maximum 500 songs; music only (no podcasts or audiobooks).

Editing: open a Classic playlist and click "Edit tracks" to reopen the picker with the current songs pre-ticked. Saving replaces the whole track list. Classic is currently the only playlist type with an edit UI.

---

### Smart Playlists
Filter by genre, artist, or album with a track limit.

How to create: pick rule type (By genre/artist/album) → select values (multi-select supported) → set track limit or check "No limit" → Create → name it.

Smart playlists refresh themselves on every library scan — they are re-resolved from their rules, so newly scanned matching tracks appear and deleted ones disappear without any user action. The saved track limit is preserved across those rebuilds.
Multiple values of the same type = OR. Different rule types = AND.

Rockbox dynamic mode (tagnavi): when enabled on the device profile, smart playlists sync as live Rockbox tagnavi entries. After first sync: run Database → Initialize Now in Rockbox, then reboot the device. Only artist, album, and genre rules translate to tagnavi.

---

### Genius Playlists
Built from Rockbox's runtime data — the play counts, listening time, play order and
ratings Rockbox records itself when Gather Runtime Data is on. Most types need at
least one device that has recorded some.

Genius types:
  Top Rated (from Rockbox star ratings — needs no play history)
  Hidden Gems (library tracks never played — needs no play history)
  Most Played, Favorites, Never Finished, Recently Discovered
  Forgotten Favorites (well-rated or often-played tracks not returned to)
  Top Artist, Top Album, Top Genre, Deep Dive (single artist focus)
  Finish the Album (unheard tracks from albums started but never finished)

What runtime data cannot do: Rockbox records no dates or times, only counters and a
play-order number, so there is no "played at this time of day" type. It also only
counts a play once a track has run 15 seconds, so a track skipped immediately is
never recorded — "Never Finished" means started-and-abandoned, not skipped.

How to use:
1. On the device, turn on Settings → Playback Settings → Gather Runtime Data.
2. Add the device in iPodRocks, then Load from Database or Import Runtime Data
   (reads from the connected device).
3. Wait for analysis. Check the summary (total plays, matched plays).
4. Pick a Genius type and configure options (track limit, min plays, artist).
5. Generate → preview → Save with a name.

Playback history is stored in the database after first load; you can generate playlists without the device connected afterward.

---

### Savant Playlists (AI)
AI-generated playlists from mood and intent. Requires OpenRouter API key in Settings.

Quick mode — preset moods (Chill, Workout, Focus, etc.). Click to generate instantly.
Chat mode — describe your vibe in plain English ("late night jazz", "upbeat indie for a run"). Refine with follow-up messages.
Harmonic mixing — when tracks have Camelot key data, the AI orders them for smooth transitions.
Rating-aware — candidate tracks include star ratings; Savant gives extra weight to highly-rated tracks.
The AI avoids tracks you consistently leave unfinished (from Rockbox's runtime data when available).

How to use: add OpenRouter key in Settings → Quick or Chat mode → Generate → Save. Savant playlists are static once saved; regenerate for a fresh mix.
Improve harmonic coverage: enable "Extract harmonic data" and "Analyze with Essentia.js" in Settings → Library, then scan the library.

---

### Ratings
5-star (half-star) ratings synced between library and Rockbox device in both directions.

Internally uses Rockbox 0–10 scale: 5 stars = 10, 4 stars = 8, 0 stars = NULL (unrated).

Setting a rating in the library: Library panel → Rating column. Click for whole star, Shift-click for half star, click the filled star again to clear.
Changes save immediately and are written to the device on the next sync.

Sync phases (run automatically during sync):
  Phase 1 — Ingest (device → library): reads the ratings out of Rockbox's own database on the device (.rockbox/database_idx.tcd), runs 3-way merge.
    - Device has new rating, library has none → adopt device rating.
    - Device reads 0 — Rockbox's "unrated", it has no null → no opinion, never adopted and never a conflict.
    - Only library changed → push library rating to device in Phase 3.
    - Both changed to same value → silently converged.
    - Both changed but differ by 1 unit → half-step tolerance, higher value wins.
    - Both changed significantly → conflict recorded.
  Phase 2 — File sync (normal copy/transcode/remove).
  Phase 3 — Propagate (library → device): writes canonical library ratings straight into Rockbox's database, one field at a time, the same way Rockbox does. A rating the device already holds is skipped, so a sync with nothing to say writes nothing. Tell the user to restart Rockbox for written ratings to show on screen — the values are already saved.
    - "N rating(s) are waiting for the device's database" → Rockbox only knows a file exists once its database has been updated, so an album copied during that same sync has no record to write a rating into. Normal, not an error: tell the user to run Database → Update now on the player (or restart it with Auto Update on) and sync again. Do NOT tell them ratings were lost.
    - "Could not write N rating(s)" → the device's database is missing or Rockbox was updating it during the sync. Nothing is marked as sent, so the next sync retries on its own.

After sync with rating changes: the values are saved immediately. Restart Rockbox for them to show on the device's own screen — with tagcache_ram on it keeps the database in memory and does not reload it when USB disconnects. Do NOT run Database → Initialize Now to "apply" them; that rebuilds the database and is not needed.

Conflicts: when a conflict is recorded, the Library panel shows a warning banner. Click Resolve → to open the conflict panel. For each conflict: choose Keep Library, Use Device, or Set Manually.

Star badges in track table:
  Blue circle-plus = rating was last set by a device.
  Orange dot = unresolved conflict on this track.

---

### Settings — Overview
Opened from the gear icon (top right). Sections: OpenRouter API, Harmonic Analysis, Ratings and Auto Podcasts.
Click Save to apply. Cancel discards changes.

---


### Settings — OpenRouter API
Connects iPodRocks to AI models (Claude, etc.) for Savant playlists and Rocksy.

API Key — get one at openrouter.ai/keys.
Model — e.g. anthropic/claude-sonnet-4-6. Browse at openrouter.ai/models.
Test Connection — verifies key and model before saving.
The key is stored locally; never sent anywhere except OpenRouter.

Without a key, Savant and Rocksy will not work and will prompt you to add one.

---

### Settings — Harmonic Analysis
Controls key/BPM detection for Savant harmonic ordering and Library banners.

Extract harmonic data on scan — reads TKEY/TBPM from file tags. Fast, but requires tags.
Analyze with Essentia — detects key/BPM from the audio waveform. More accurate, CPU-intensive. A single WASM instance is reused to avoid memory leaks.
Lives in Settings → Library. Essentia runs as the last step of every library scan, only on music tracks still missing key data (so a plain rescan fills in tracks with no key tags, e.g. most .m4a files). Shown as "Analyzing key/BPM" in the scan dialog; Cancel stops it.
Analyze % — how many of the tracks still missing key data one scan analyses (100 = all).
There is no separate Backfill button any more. If a user asks why tracks have no key data or how to "backfill", tell them to turn on Analyze with Essentia.js and scan the library. Savant works without key data, but its playlists won't flow as well.

---

### Rocksy (Music Assistant)
Rocksy is a floating chat in the bottom-right corner. Knows your full library, playlists, and listening history.

Requires OpenRouter API key in Settings to work.
Persistent memory: up to 40 pinned memories survive app restarts. Say "always remember my name is Pedro" or "don't forget I love jazz".
Rolling history: last 100 exchanges kept as hidden context.
Create playlists by talking: "Make me a rock playlist with 30 tracks" or "Create a late night favorites playlist from my listening history".
Correct memories: "forget about that" or "actually my name is X" to update or remove memories.
Clear button (trash icon in chat header) wipes the rolling history and pinned memories from the database.

---

### Troubleshooting

Device not detected or mount path wrong
  Ensure device is mounted before adding. Use the actual mount path (e.g. /media/ipod on Linux, E:\\ on Windows). Avoid symlinks if they cause issues. On Linux use lsblk or mount to confirm the path.

Device shows offline even though it is mounted
  The device has a USB identity set and that exact unit is not connected. A USB-bound device is only online when its hardware is plugged in AND its mount path is a live volume. Use usb_device_list to see what is actually connected, then either plug in the right player or clear the binding with device_set_usb_identity (which drops the device back to mount-path matching).

Two devices confused for each other / same mount path
  Two players that mount at the same path (e.g. /Volumes/IPOD) cannot be told apart by path alone, so the second inherits the first one's sync history and ratings. Fix by giving BOTH devices a USB identity via device_set_usb_identity — tagging only one is not enough, because the untagged device still matches on mount path. Devices that report no serial number are identified at model level only, which cannot separate two identical units.

Sync fails or hangs
  Check free space on the device — the Device Status card in the Sync panel shows it, along with synced vs to-sync counts (or use "Check Device" in Devices). FFmpeg is bundled, no install needed. For Musepack, ensure mpcenc is on PATH. Cancel and retry; try a smaller custom sync (e.g. one album) to isolate.

Genius "No play history"
  On the device, check Settings → Playback Settings → Gather Runtime Data is on, then play something for at least 15 seconds (shorter plays are never counted). Connect the device and click Import Runtime Data. If you already synced once, try Load from Database instead. If the device has never built its database, run Settings → Database → Initialize Now on it first.

Savant or Rocksy not working
  Add your OpenRouter API key in Settings → OpenRouter API. Test the connection. Ensure you have credits and the selected model is available. Check your network connection.

Harmonic analysis fails after many tracks
  Fixed in v1.0.4. Update to the latest version.

Album artwork not on device
  Ensure "Skip album artwork" is unchecked in the Sync panel. Artwork files must be in the same folder as audio files (cover.jpg, folder.png, etc.).

Musepack (mpcenc) not found
  Install musepack-tools for your platform (Linux: apt/dnf/pacman, macOS: brew install musepack, Windows: download from musepack.net). Add mpcenc to PATH.

Database and config location
  Linux: ~/.config/iPodRocks/ or ~/.config/ipodrocks/
  macOS: ~/Library/Application Support/iPodRocks/
  Windows: %APPDATA%\\iPodRocks\\
  Main database file: ipodrock.db. Back up this folder to preserve library, playlists, devices, and preferences.
`;
