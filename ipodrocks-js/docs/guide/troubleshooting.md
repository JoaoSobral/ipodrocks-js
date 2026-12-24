# Troubleshooting

Common issues and how to fix them.

## Device not detected or mount path wrong

- **Symptom:** Device does not appear, or sync fails with "path not found".
- **Fix:** Ensure the device is mounted before adding it. Use the actual mount path (e.g. `/media/ipod` on Linux, `E:\` on Windows). Avoid symlinks if they cause issues. On Linux, check `lsblk` or `mount` to confirm the path.

## Device shows offline even though it is mounted

- **Cause:** The device has a **USB Device** identity set, and that exact unit is not connected. A USB-bound device is only online when its hardware is plugged in *and* its mount path is a live volume — that is what stops another drive at the same path from being mistaken for it.
- **Fix:** Plug the right player in, or open **Devices → Edit** and check the **USB Device** field. If it was bound to the wrong unit, pick the correct one from the dropdown (press **Refresh** after connecting). To go back to mount-path matching, set it to *"Not set"* and confirm the warning. Ask Rocksy "what USB devices are connected?" to see what the app can actually see.

## Two devices keep getting confused for each other

- **Cause:** Both players mount at the same path (e.g. `/Volumes/IPOD`), so iPodRocks cannot tell them apart and the second one inherits the first one's sync history and ratings.
- **Fix:** Give **both** devices a **USB Device** identity in **Devices → Edit**. Tagging only one is not enough — the untagged device still matches on mount path alone. See [Devices → Identifying a device](../app-reference/devices.md#identifying-a-device).

## Sync fails or hangs

- **Symptom:** Sync progress modal stalls or shows errors.
- **Fix:** Check that the device has enough free space. Use "Check Device" in Devices first to see synced vs to-sync counts. If transcoding, ensure FFmpeg is available (it is bundled). For Musepack, ensure `mpcenc` is on PATH. Cancel and retry; if it persists, try a smaller custom sync (e.g. one album) to isolate the problem.

## New music does not show in the player's Database menu

- **Symptom:** After a sync the files are on the player (visible under **Files**), but Artists / Albums in the **Database** menu do not list them.
- **Fix:** Rockbox only lists what its database knows. Either run **Database → Update now** on the player, or tick **Build Rockbox database** in the Sync tab so iPodRocks writes the database at the end of every sync. If the option is ticked and the sync log says *Rockbox database not built*, the line says why: no `.rockbox` folder (not a Rockbox player), or a Rockbox older than 4.0. Restart the player after a sync if it was running — Rockbox reads its database at startup.

## The player asks "Database is not ready — Initialize now?"

- **Symptom:** After a sync with **Build Rockbox database** ticked, the new music shows up, but a later restart of the player opens the Database menu with *Database is not ready* and offers to initialize it.
- **Cause:** Rockbox marks its database as not ready while it merges an update, and only clears that mark when the merge finishes. With **Settings → Database → Auto update** on, the player rescans at startup and merges anything it believes has changed. Turning the player off, or plugging it in, during that merge leaves the mark in place. iPodRocks 3.2.0 pre-releases wrote file times off by your time zone on Linux, where FAT stores UTC, which made the player believe *every* file had changed, so that merge took minutes.
- **Fix:** Answer **Yes** once, or sync again with the current version: the rebuilt database carries file times the player agrees with, and the startup scan finds nothing to merge. Let the player finish any *Committing database* screen before turning it off.

## Genius playlists: "No playback history"

- **Symptom:** Genius tab says no playback data or no matched plays.
- **Fix:** On the device, check **Settings → Playback Settings → Gather Runtime Data** is on, then play something for at least 15 seconds — Rockbox does not count shorter plays at all. Connect the device and click **Import Runtime Data** in Genius. If you already synced, try **Load from Database** instead. If the device has never built its database, run **Settings → Database → Initialize Now** on it first.

## Savant or Rocksy not working

- **Symptom:** Savant playlists or Rocksy fail or return errors.
- **Fix:** Choose an [AI provider](/app-reference/settings-openrouter) in **Settings** and click **Test Connection**; it shows what went wrong. For a hosted provider, check your credits and the model ID. For Ollama, check that it is running, that the model supports tools (for Rocksy), and that the context size is at least 32768. In Docker, `localhost` is the container, not your computer.

## Some tracks never get key data, however often I rescan

- **Symptom:** The Library says e.g. *2869/2968 tracks have key data* and a rescan does not change it.
- **Cause:** A scan reads key and BPM from tags, and those tracks have none (most `.m4a` files do not).
- **Fix:** Turn on **Analyze with Essentia.js** in **Settings → Library** and scan. The scan then analyses the audio of every track still missing key data as its last step (*Analyzing key/BPM* in the scan dialog). Versions before 3.2.0 only did this from a Backfill button on the Savant tab.

## Harmonic analysis fails after many tracks

- **Symptom:** Essentia analysis stops or crashes after ~100 tracks.
- **Fix:** This was fixed in v1.0.4. Update to the latest version. The engine now frees memory correctly and resets periodically.

## Album artwork not on device

- **Symptom:** Covers missing on the device after sync.
- **Fix:** Ensure "Skip album artwork" is unchecked in the Sync panel. iPodRocks copies `cover.jpg`, `folder.png`, and similar files. If your files use different names, they may not be detected. Check that the library folder has artwork in the same folder as the audio files.

## My shadow library re-encodes MP3s, or has .mp3 files in an AAC library

- **Symptom:** Lossy files (MP3, AAC…) are re-encoded into the shadow library's codec. Or the reverse: an AAC shadow library holds some `.mp3` files.
- **Fix:** This is set by the **Don't re-encode files that are already lossy** option, chosen when the shadow library is created (see [Library → Shadow libraries](/app-reference/library)). With it on, a lossy file that is in the library's codec, or is an MP3, and is no higher in bitrate than the library is copied as-is. That is why `.mp3` files can appear. With it off, every file is converted. To change the option, delete the shadow library and keep its files, then create it again at the same folder. Then run **⚙ → Prune orphan files**.

## Musepack (mpcenc) not found

- **Symptom:** Prompt when selecting Musepack as codec.
- **Fix:** Install `musepack-tools` (or equivalent) for your platform. See [Installation](/guide/installation#musepack-mpcenc). Add `mpcenc` to your PATH. You can use other codecs (MP3, AAC, Opus) without it.

## Lossless Check flags a file I know is genuine

A verdict says what the audio shows: a sharp cutoff with nothing above it, the way a lossy encoder leaves it. A genuine file can show that too: a track mastered with a steep low-pass, or an edit (sped up, remixed) that the label made from a compressed source. Hover the cutoff in the results to see the measurements. If you trust the file, select it and click **Mark as OK**; later checks leave it alone. Check results describe the audio, never the seller.

The opposite also happens: a very-high-quality VBR MP3 that kept the full frequency band has nothing missing to detect, and passes as genuine.

## Database or config location

iPodRocks stores its database and preferences in the app's user data directory:

- **Linux:** `~/.config/iPodRocks/` or `~/.config/ipodrocks/`
- **macOS:** `~/Library/Application Support/iPodRocks/`
- **Windows:** `%APPDATA%\iPodRocks\`

The main database file is `ipodrock.db`. Backing up this folder preserves your library catalog, playlists, devices, and preferences.
