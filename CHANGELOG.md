# Changelog

## [3.3.2] — 2026-12

### ✨ Changes

- Library scans no longer freeze the window or other browser users while they read files, and read two files at a time.
- Ratings sent to a player connected through a browser are written in one go instead of one by one.
- Images are much smaller, so the web version loads faster.

### 🐛 Fixes

- Stopping a scan part-way no longer leaves shadow libraries and playlists out of step with the changes it had already made.
- Scanning a library folder no longer removes the tracks of another folder whose path starts with the same characters (`Music` and `Music2`).

### 🔒 Security

- Guests can no longer hide the orphan-policy warning on a player plugged into the server.
- Access requests from GitHub show an email as verified only when GitHub says it is.
- Rocksy no longer takes web server passwords in chat. Set them in **Settings → Web Server → Who can sign in**.

## [3.3.1] — 2026-12

### ✨ Changes

- Rocksy and Savant can use Anthropic, OpenAI, Hugging Face, Ollama or any OpenAI-compatible server, as well as OpenRouter (#165). Choose one in **Settings → General → AI provider**. Existing OpenRouter setups are unchanged.
- Ollama and other local servers need no API key.
- **Load models** lists what the provider offers, and **Test Connection** now tests what is in the form.
- Rocksy appears as soon as a provider is saved, without a restart, and can switch provider or model when asked.

## [3.3.0] — 2026-12

### ✨ Changes

- Library scans now pick up `.m4b` audiobooks (AAC or ALAC).
- New shadow libraries can be set to copy already-lossy files as they are: tick **Don't re-encode files that are already lossy** when creating one (#162). Existing libraries are unchanged.

### 🔒 Security

- Development and build dependencies updated: Vite 7.3.8 (dev-server remote
  code execution), node-gyp 13.2.0 so every copy of `tar` is 8.x (two
  denial-of-service flaws), and patched `semver` 5/6/7 (ReDoS). None of these
  ship in the app or the Docker image; nothing to do as a user.

## [3.2.3] — 2026-10

### ✨ Changes

- New devices default to the **Keep** orphan policy.
- **Start Sync** with Remove orphans, Delete all or Prompt shows a warning first; OK is enabled after 2 seconds.
- The warning has a per-device **Do not show this warning again** box (not for Delete all, which always asks). **Show it again** in the Sync tab restores it.
- Docs: the library is the source of truth; syncs make the device match it.

### 🔧 Under the hood

- Electron 45.1.0 (Node.js 24.22.1).

## [3.2.2] — 2026-10

### 🔒 Security

- **Node.js Brotli flaw (CVE-2026-111497, "Node2Shell"):** a crafted
  Brotli-compressed payload could crash the web server, leak memory, or
  possibly run code. iPodRocks no longer decodes Brotli from anyone else:
  - The web server refuses compressed request bodies (HTTP 415), including on
    the sign-in endpoints that answer before anyone has logged in.
  - Podcast feeds, feed previews and cover downloads no longer ask servers for
    Brotli, and refuse a response that arrives Brotli-compressed anyway.
- **Docker images** are now built on Node.js 24.22.1, which has the fix. If you
  run the server in Docker, pull `3.2.2` (or `latest` / `alpine`) and recreate
  the container.

## [3.2.1] — 2026-10

### 🐛 Fixes

- **Build Rockbox database on a remote (browser) player:** when the browser ran
  on Linux, every file time was written off by your time zone. With the
  player's database auto-update on, Rockbox then re-indexed every track at
  boot, which showed empty artist/album folders and the "Database is not ready"
  prompt. The browser now reports its OS so the times match what Rockbox reads.
  Reload the iPodRocks tab once after updating, then sync.

## [3.2.0] — 2026-10

### 🔍 Lossless Check

**Library → Check lossless…** detects FLAC, ALAC, WAV and AIFF files whose audio came from a lossy source (MP3, AAC).

- Quick pass over every lossless file, then a deep pass over suspects. Uses Essentia.
- Verdicts: *Lossy-sourced (strong)*, *Lossy-sourced*, *Possibly lossy-sourced*, *Upsampled* (hi-res files with only CD-quality content), *Genuine*, *Inconclusive*. Flagged files show the cutoff frequency, likely source and confidence.
- Export results as CSV or Markdown (title, artist, album, path).
- New **Lossless** column and filter in the Library.
- **Mark as OK** excludes a file from later checks.
- Delete selected files: to the Trash on desktop, permanently on a headless server.
- Runs in the background; a toolbar chip shows progress.
- Rocksy tools: `lossless_check`, `lossless_report`, `lossless_mark_ok`, `lossless_delete_flagged`.
- Web server: running the check, marking OK and deleting are owner-only.
- A replaced file is re-checked after the next library scan.
- Limitation: MP3s encoded without a low-pass filter cannot be detected.

### 🗄️ Build the Rockbox database during sync

A new **Build Rockbox database** option in the Sync tab: iPodRocks writes the
player's Rockbox database at the end of the sync, so new music is browsable as
soon as you unplug — no more **Database → Update now** on the Device after every
sync.

- Off by default; tick it once per device and it is remembered.
- Play counts, listening time and ratings already in the player's database are
  kept. Tracks copied in this sync go in with their library ratings, so a new
  album's ratings no longer need a database update and a second sync.
- Indexes every audio file on the player, including ones you copied there by
  hand, and honours `database.ignore`. On a remote (browser-held) player, a
  hand-copied file that is not in your library is left out until you update the
  database on the player once.
- Needs Rockbox 4.0 or later; any other player is left untouched. The previous
  index is kept as `database_idx.tcd.ipodrocks-bak`, and a failed build never
  fails the sync.
- iPodRocks now reads **year, composer, comment and grouping** tags so Rockbox's
  Year and Composer views are filled in. The first library scan after updating
  reads them once for tracks you already have.
- Rocksy: `device_set_sync_preferences` gains `build_rockbox_database`.

### 📖 Rocksy knows the whole manual

Rocksy can now search and read every page of the documentation
(`app_docs_search`), so questions about setup, server deployment, features and
troubleshooting are answered from the docs themselves, with the page to read
for more.

### 🔁 Keep the library current

- **Settings → Library → Scan library at startup** (off by default): every
  library folder is scanned when iPodRocks opens. A web server scans when it
  starts.
- With it off, once the library has gone **10 days** without a scan you are
  asked *"You haven't scanned your library since … — scan it now?"*. **No** asks
  again in 10 days. A dialog on the desktop; a notification in a browser, shown
  only to the server's owner.
- Rocksy tool: `library_set_scan_on_startup`.

### 🔀 Hybrid devices — local and remote at once

A device no longer has to be either plugged into the machine running iPodRocks
or held in a browser. A **hybrid** device is both: the desktop app syncs it
through its mount, a browser through its folder, and it stays one device with
one sync history, one set of ratings and one set of settings.

- Every device card shows its connection (**Local**, **Remote**, **Hybrid**) and
  the control to change it: **Also allow browser use** / **Stop browser use**
  on a local device, **Add local connection** (mount path + USB device) on a
  remote one, and **Use from this browser** for the server's owner in a browser.
- A hybrid device must have its **USB device** set, so its local side is always
  the actual player.
- From a browser only the server's owner can switch browser use on or off; a
  browser cannot change a hybrid device's mount path or USB device, or remove
  it.
- Auto Podcasts keep working on a hybrid device, through its local mount.
- Rocksy tool: `device_set_connections`.

### 🗂️ Settings, by topic

Settings is wider and split into tabs: **General** (Rocksy and Savant's AI),
**Library** (startup scan, ratings, key/BPM), **Podcasts** and **Remote** (web
server and sign-in). One **Save** still saves everything.

### 🐛 Fixes

- **Key/BPM analysis now runs during the library scan.** With **Analyze with
  Essentia.js** on, tracks whose files carry no key tag (most `.m4a` files)
  were only ever analysed by a Backfill button on the Savant tab — a rescan
  could not fill them, although the setting and the Library banner said it
  would. Every scan now analyses the tracks still missing key data as its last
  step (*Analyzing key/BPM* in the scan dialog; Cancel stops it). The Backfill
  button is gone: the Savant tab just says when key data is missing and points
  to Settings — Savant works without it, but its playlists won't flow as well.
  Rocksy tool: `library_set_harmonic_analysis`.
- **Album covers reach the player resized again.** A cover with a large
  EXIF/ICC/comment block, which is most real-world artwork, was refused by the
  ffmpeg input guard added in 3.0.1, and the sync quietly copied the original
  at full size instead (`Artwork: ffmpeg failed, copied original`). The image
  type is now taken from the file's own bytes. Covers already copied at full
  size are replaced on the next sync. The ffmpeg version banner no longer
  floods the sync log either.

## [3.1.0] — 2026-10

### 📶 Syncs that survive a bad connection

Syncing a player from a browser over Wi-Fi or a Cloudflare Tunnel used to end
the moment the connection hiccuped. Now a sync rides it out.

- **A dropped connection pauses the sync instead of ending it.** Wi-Fi
  switching networks, a tunnel blip, even reloading the page: the sync waits up
  to two minutes for the tab to come back, shows *Waiting for connection…*
  meanwhile, and carries on where it was.
- **Stalled or failed transfers are retried** a few times before they count as
  an error, and on a struggling connection the sync copies fewer files at once
  rather than giving up.
- **Re-running a sync resumes it.** Files already on the player are never
  copied again, so if a sync does give up, starting it again picks up from
  where it stopped.
- **A sync keeps going when you look away.** Leave the Sync panel or reload the
  page and the sync carries on; come back and its progress re-opens. In the
  browser, the tab asks before you close it mid-sync and keeps the computer
  from going to sleep under a long one.
- **You can see what the connection is doing.** A slim banner at the top of
  the window says when the app is reconnecting, instead of panels sitting on a
  spinner.

### 📊 Clearer sync progress

- The progress window now shows **how much has been transferred, the current
  speed, and an estimate of the time left**.
- **"Delete all" is faster.** On a player plugged into this computer the old
  folders are moved aside instantly and deleted while the new files copy; on a
  remote player they are deleted in batches, with progress in the log.
- A remote device's **Edit** form can now connect, change or disconnect its
  folder, so a device added in one browser can be picked up in another.

### 🐳 Ready-made Docker image

- **The server is on Docker Hub** as
  [`jpsobral/ipodrocks-server`](https://hub.docker.com/r/jpsobral/ipodrocks-server),
  for both regular PCs (amd64) and ARM machines such as a Raspberry Pi or most
  NAS boxes (arm64). No need to download the code or build anything:
  `docker pull jpsobral/ipodrocks-server`. A new image is published with every
  release; `latest` always means the newest full release, and test builds like
  this alpha only get their own tag.
- The included `docker-compose.yml` uses that image too, so upgrading is
  `docker compose pull && docker compose up -d`.
- Fixed two problems that stopped the image from building and from starting
  on a fresh data volume.
- **Two flavours, both lean.** The default image is *distroless* — Node.js
  and nothing else, no shell or package manager — and an Alpine one is tagged
  `alpine` / `3.1.0-alpine` for anyone who wants a shell inside. Both include
  the Musepack encoder and carry only what the server needs, so the security
  warnings Docker Hub showed for the first alpha are gone.

### 🔑 Easier sign-in for the web server

- **Connect Google, GitHub or Facebook to your account.** In the browser,
  Settings → Sign-in methods → Connect. That account then signs you in as you,
  owner rights and Rocksy history included, so you don't need to look up a
  provider user id to start signing in with Google.
- **Approve people who tried to sign in.** A refused Google/GitHub/Facebook
  login now shows up under Settings → Web Server → Waiting for approval, with
  the provider, the email and whether it is verified. Approve or dismiss it in
  one click. The 50 most recent are kept, for 30 days.
- **The allowlist has a panel.** The Web Server card lists everyone who can
  sign in and their linked sign-in methods, and can remove either.
- **Rocksy** can list, approve and dismiss waiting sign-ins and remove a linked
  sign-in method (owner only; approving and removing ask first).

### 🔐 Manage passwords, and recover a forgotten one

- **Manage accounts from the desktop app.** Settings → Web Server → Who can
  sign in can now add a local account and reset any local account's password,
  the owner's included. If nobody owns the server yet, you can create the owner
  there too, without a browser or the claim token.
- **Change your own password** in the browser under Settings → Sign-in
  methods. It asks for your current password, and signs your other browsers out.
- **Headless recovery.** `npm run server:accounts -- password <username>` (or
  `docker exec -it … node dist/main/server/cli.js password <username>`) resets a
  password on the server itself. With no shell at all, start the server once
  with `IPODROCKS_RESET_OWNER=1` and use the one-time token it prints to reset
  the owner from the login page.
- **Rocksy** can reset a web server password too (owner only, asks first).

## [3.0.1] — 2026-09

### 🔒 Security hardening for the web server

A second security audit of web-server mode, with 28 findings fixed (#141).

- **Guests can no longer change the server.** Settings (including the
  OpenRouter key), podcast settings and download folder, creating, deleting
  and pruning shadow libraries, and the harmonic backfill are now owner-only.
  Cancelling a sync, scan or shadow build only stops what you started.
- **No reaching outside the library.** Shadow libraries can't be pointed at a
  library folder or `$HOME`, a web device's folder can't be redirected at the
  server's disk, podcast and audiobook ids and covers are validated, and ffmpeg
  can only open the file it was given.
- **Tighter outbound fetching.** Private-network addresses written in hex IPv6
  form are refused, and each connection goes to the address that was checked,
  which closes DNS rebinding. Feed sizes are capped, downloads time out, and
  enclosures must actually be audio.
- **Nothing a guest sends can stall or crash the server.** Slow regexes are
  rewritten, ffmpeg can no longer hang, Essentia analysis runs off the main
  thread, long jobs run one at a time, and a malformed WebSocket frame is
  ignored.
- **Other fixes.** One client can no longer lock everyone out of social login,
  the assistant's history can't be read through a logout race, and images in
  chat replies no longer load from outside hosts.

## [3.0.0] — 2026-09

### 🌍 Sync from anywhere

**Your player no longer has to be plugged into the machine that holds your music.**

Run iPodRocks as a server on a NAS, a home server, an old desktop in a
cupboard, and open it in a browser from wherever you happen to be. Plug your
player into *that* laptop, point the browser at its folder, and sync it to the
library at home.

```
  the machine with your music            the machine you are sitting at
  ───────────────────────────            ──────────────────────────────
  library + SQLite + ffmpeg   ──HTTPS──▶  a browser tab   ──USB──▶  your player
  the sync engine             ◀──WS────   holds the device
```



### The whole app, in a browser

Turn on **Settings → Web Server** and iPodRocks serves its entire interface over
HTTP — library, devices, sync, playlists, ratings, podcasts, audiobooks. Not a
cut-down companion view: the same app, against the same database. The desktop
window and a browser can both be open at once.

### Remote devices

**+ Add Remote Device** registers a player plugged into the machine running your
browser. There is no mount path to type — you pick the folder with your browser's
own picker, right in the form — and that tab holds the device for as long as it
is open. Remote devices carry an orange **REMOTE** badge on their card.

A device belongs to exactly one machine, and iPodRocks no longer pretends
otherwise: a server-attached device cannot be synced or edited from a browser,
and a remote device cannot be synced from the desktop app. Both stay visible on
both sides, each saying plainly why the rest is greyed out.

Remote devices need **Chrome, Edge or another Chromium browser on a desktop,
over HTTPS** — Firefox and Safari have no way to grant a page access to a folder,
and iPodRocks says so up front rather than failing halfway through.

### Runs headless

A standalone daemon with no Electron at all, so the machine holding your library
needs no screen and no login session. Ships with a `Dockerfile`, a
`docker-compose.yml` with a `cloudflared` sidecar, a systemd unit, and a
deployment guide that walks the whole thing end to end.

### Signing in

Sign in with Google, GitHub, Facebook or a plain password account — but a valid
Google login gets you nowhere on its own. Only accounts on an allowlist you
control reach your library. The first person to arrive claims the server with a
one-time code it prints at startup and becomes its owner; everyone else is
refused until the owner adds them.

Built to sit behind a **Cloudflare Tunnel**, which opens no inbound port at all.
Cloudflare Access is verified at the origin rather than merely trusted. Any
reverse proxy works too, or hand the server your own certificate.

### Also in this release

- **Fixed:** a short sync could report "Nothing to sync — device up to date."
  over work it had just done. The progress window stopped listening too early
  and missed its own results.
- Rocksy can manage the server's allowlist and active sessions — "who can sign
  in to my server?", "give my partner an account", "sign every browser out" —
  owner-only, and it never reads a claim token or password into the chat.
- The container installs `mpcenc`, and the server now reports both encoders at
  startup instead of failing at the first Musepack track.

### Worth knowing

**Everything you sync travels to your browser and then to the player.** That is
what makes a remote device possible, and it is also the cost: pushing a large
lossless library down a home connection is not practical. Sync a selection, or
sync from a shadow library, and it is comfortable.

### Upgrading

Nothing changes until you turn the web server on — it is off by default, and the
desktop app behaves exactly as it did in 2.x. No settings to migrate, no library
to re-scan.


## [2.3.3] — 2026-09

### Fixes

- **Ratings now reach tracks your player has never rated.** (#138) A newly synced album arrived on the device with no ratings at all, however many times you synced afterwards. iPodRocks would only send a rating for a track the player had *already reported a rating for* — which a track it has just been given never has — so anything new was invisible to the step that writes them, permanently. It was worst right after reinitialising the player's database, because that path skips reading ratings in, so nothing could break the deadlock. Every rated track on the device is now considered. Two related cases in the same step: a write that failed because the database was missing or Rockbox was busy updating it was recorded as if it had succeeded, so it was never retried; and one unreadable record threw away the bookkeeping for every rating written before it. Both are fixed, and a sync that cannot write a rating now says so and retries next time.

- **The sync log explains ratings it could not write yet.** On the sync that *copies* an album, Rockbox does not yet know those files exist, so there is nowhere to put a rating — unavoidable, and previously silent, which made it look like the ratings had been dropped. The log now tells you to run **Database → Update now** on the player and sync again, and iPodRocks re-sends them by itself. Rocksy knows to explain this too.

- **Re-rating a track on your player no longer raises a conflict with yourself.** (#138) Any track you had ever rated inside iPodRocks was treated as "changed on both sides" forever after, so changing its rating on the player asked you to resolve a disagreement that did not exist — or, when the two values were a half-star apart, silently kept the higher one and discarded what you set on the device. iPodRocks now remembers which version of a rating it sent, so a change made only on the player is simply accepted — including after the player has reported that rating back, which is what every normal sync does and which kept the bug alive one round longer. Genuine disagreements are still raised. Existing libraries are repaired when the app next opens.

- **ReplayGain now actually works on Musepack files in Rockbox.** (#137) Musepack is the one format that keeps its ReplayGain in the file's stream header rather than in its tag, and the header is the only place Rockbox looks. iPodRocks wrote the values into the tag — where every desktop player reads them, and your iPod does not — while the header stayed as the encoder left it: zeroed. So nothing was ever applied on the player. Not the album gain that prompted this, and not the track gain either. New transcodes write all four values into the header, and once the header carries them the tag copy is removed, so there is one source of truth. To fix the `.mpc` files you already have, **delete the shadow library — choosing to delete its files too — and create it again**: that re-encodes everything correctly, and because the new files differ in size and timestamp your next sync carries them out to the player as well. Older SV7 (`MP+`) Musepack files have no such header; they are left alone and keep using their tag.

- **ReplayGain no longer goes missing from Musepack files.** (#130) The values were read from the source track in exactly one place, and that read ended in a silent catch: if the source failed to parse for any reason, every tag it carried was thrown away without a word, and the transcode fell back to the handful of fields the library database holds — no year, no album artist, and no ReplayGain. It now says so in the log and falls back to reading the file with ffmpeg instead. ReplayGain is also re-checked with ffmpeg whenever the parser reports none, so an unusual tag spelling can no longer lose it either. The same read feeds AAC and ALAC shadow libraries, which were losing ReplayGain the same way.

- **Album artwork is no longer embedded into Musepack files.** (#130) Every track carried a full-resolution copy of the album cover — 1500×1500 in the reported case — which is pure weight on a player: Rockbox reads the `cover.jpg` iPodRocks already writes beside the audio, resized to 300px. Nothing is embedded any more. To shrink the files you already have, delete the shadow library with its files and create it again — the re-encoded files are noticeably smaller, and your next sync re-copies them.

### Removed

- **Settings → Maintenance → Repair Musepack tags is gone**, along with the tag-repair pass that ran inside a shadow library rebuild. Rewriting files in place had to reproduce every decision the transcoder makes, in a second implementation that could only ever drift from it. Re-encoding is both simpler and more thorough: **delete the shadow library, choosing to delete its files too, then create it again.** That rewrites every file from the source — correct tags, ReplayGain in the stream header, no bloated embedded covers — and the new files differ enough that your next sync copies them to the player, which the in-place repair could never manage on its own. Files transcoded by this version were always written correctly; this only concerns ones an older version left behind. Ask Rocksy and it will walk you through it.

## [2.3.2] — 2026-09

### Features

- **Eject a device without leaving iPodRocks.** The **⏏** button on each device card in Devices. It asks you to confirm, then unmounts the volume so you can safely unplug the player, instead of switching to Finder to do it. Nothing is deleted and nothing is written to the device. The button is greyed out when it cannot be used — on Windows, where there is no dependable command-line eject (use Explorer's Safely Remove Hardware there), and whenever the device is not connected — and hovering it tells you which. It also refuses, and says why, if a sync is running, if the device is in dev mode, or if the mount path is not actually a mounted volume. Rocksy can eject too, with `device_eject`; it asks you to confirm first.

- **The Sync tab's "Orphan Policy" is now "Orphan & Reset Policy."** Two changes behind the new name. **Remove orphans** now sweeps podcasts and audiobooks as well as songs — it used to skip any content type the sync had nothing to copy to, so a device full of old podcasts came back untouched if your selection had no podcasts, with nothing to tell you it had been skipped. And **Remove all** becomes **Delete all**, which now does what it sounds like: it erases the device's Music, Podcasts and Audiobooks folders and rebuilds them from your library. It asks you to confirm before anything is deleted, and auto-podcast episodes are downloaded again afterwards. Ratings and listening history stored on the device are left alone. If you had the old "Remove all" saved, it loads as "Remove orphans" — nobody inherits a wipe from the rename. Rocksy can set the policy too, via `device_set_orphan_policy`.

- **New: Settings → Maintenance → Repair Musepack tags.** A one-time repair for the bug below, for the `.mpc` files you already have. It checks every Musepack file in your shadow libraries and on connected devices and rewrites the tag in place. The audio is never re-encoded, and files keep their size and timestamp, so nothing gets re-transcoded and your next sync copies nothing extra. Safe to run more than once; Rocksy can run it with `mpc_repair_tags`.

### Fixes

- **"Don't remind me" about Musepack now actually sticks.** The Devices panel decided whether to show the "mpcenc is not installed" reminder before it had finished reading that preference, so on any launch where that one lookup answered last, the reminder appeared anyway — and having appeared once, it stayed the decision for the rest of the session.

- **Rebuilding a shadow library now repairs the Musepack tags it used to skip.** (#130) The advice for the tag bug below was "re-scan, then rebuild the shadow library", and it did nothing at all: a rebuild adopts files that are already correctly encoded, and it decided that from their size and timestamp without ever opening them — so it never saw the tag, let alone rewrote it. Clearing the scan cache made no difference for the same reason. A rebuild now reads the tag block of every Musepack file in the shadow folder and repairs the ones that need it, before it converts anything. The audio is untouched and the files keep their size and timestamp, so nothing is re-transcoded and your next sync copies nothing extra. Copies already sitting on a device are not reached by this — the build log says so, and Settings → Maintenance → Repair Musepack tags covers those.

- **Musepack files no longer get a cover art tag that hides their ReplayGain.** (#125) The artwork was written with the wrong APEv2 item type — "text" instead of "binary". Tag editors then read the JPEG as text and split it on the zero bytes inside it, which is where the hundreds of empty "Cover Art" fields came from, and Rockbox filled its tag buffer with the image before it ever reached the ReplayGain values that came after it. The type is now correct, and ReplayGain is written *ahead* of the artwork so it is reached either way. Files transcoded from now on are correct; use Settings → Maintenance to repair the ones you already have.

### Security

- **A cross-origin request can no longer reach anything that changes state.** The session cookie was already `SameSite=Lax`, which withholds it from a cross-site POST, but that left the protection resting on a cookie attribute rather than on anything the server checks. Every `/api` request that is not a plain read is now refused unless it comes from an origin this server actually serves — the same rule the event WebSocket has always applied to its upgrade, and reading from the same list. OAuth callbacks are unaffected: they arrive as ordinary navigations.

- **Flood ceilings on the HTTP surface.** Failed logins were already counted and locked out per account and per address; total request volume was not. The control plane, media streaming and the auth endpoints now each carry a ceiling set far above anything a person generates. Copying a library is deliberately exempt — a sync is one request per file, and any limit low enough to be protection would stop it.

- Updated two build-time dependencies flagged by Dependabot: `browserslist` (4.28.2 → 4.28.9) and `@xmldom/xmldom` (0.8.13 → 0.8.15). Both are development tooling and were never part of the shipped app.

## [2.3.1] — 2026-08

### Features

- **Starred — a Genius playlist of everything you've rated.** Every track with at least one star, best-rated first, play count breaking ties. It reads ratings rather than play counters, so it works on a library that has never touched a device. **Top Rated** is unchanged (4+ stars, 25 tracks); Starred defaults to 100 and is meant to be the whole rated shelf. Rocksy can build it too.

- **Answer every rating conflict at once.** Tick **Apply my next choice to all** and the next **Keep Library** or **Use Device** settles the whole queue. *Set Manually* stays per-track. Rocksy can do it too via `ratings_resolve_conflicts` (confirms first; there's no undo).

- **New setting: "Library tags always win."** Off by default, in Settings → Ratings. A scan normally only fills in ratings for tracks nothing has rated yet; with this on, the file's tag wins for every track in the scanned folder — including clearing tracks the file leaves untagged — and resolves open conflicts in the library's favor. A deliberate "reset iPodRocks to match my library manager" action: turn it back off afterward, since it re-applies on every scan.

### Fixes

- **A rating sitting in a file's own tag now reaches the library.** (#118) iPodRocks previously only knew about ratings set in-app or synced from a device. It now reads the tag on a library scan, without ever writing back to the file. Once a track has a rating from any source, its tag is never consulted again. A one-time pass picks this up for libraries scanned before this fix.

- **Renamed or removed album folders no longer leave a `cover.jpg` stranded on the device.** (#119) Orphaned covers — and the empty folders holding them — are now detected and removed (or reported, per your extra-track policy) like any other extra file.

- **A first sync no longer asks you to arbitrate every song you'd rated.** (#117) Rockbox has no "unrated" — a track nobody rated stores 0, same as one rated zero. Reading that 0 as an assertion turned every track you'd starred only in iPodRocks into a conflict, and quietly wrote "rated zero stars" over unrated tracks. A 0 from the device now means no opinion, so your library rating stands and gets pushed to the player. Genuine disagreements are still raised.

- **The "database looks rebuilt" warning is now accurate, honest, and self-clearing.** (#117) It measured what share of device ratings read 0 and cried rebuild above a quarter — nearly always true on a normal library (43 rated of 2411 scored 98%). It now looks for actual loss, and the verdict is reached *before* anything merges, so "ratings were skipped" is finally true. A genuinely rebuilt device is repaired in the same sync that catches it, with its stale conflicts closed automatically — previously tracks pushed before the rebuild stayed broken forever. Ratings you clear yourself no longer count as loss, so un-rating a track can't keep the warning firing.

## [2.3.0] — 2026-08 (includes all pre-releases)

### Features

- **Statistics now come straight from Rockbox.** iPodRocks reads Rockbox's own Gather Runtime Data (play counts, listening time, ratings) instead of the old text-based playback log. This is one setting instead of two, and it kills the old bug where an unset/dead iPod clock stamped every play as "year 2000." Enable Settings → Playback Settings → Gather Runtime Data on the device.

- **Ratings now sync both ways and actually land.** Rate on either side and it reaches the other. The old method wrote a file Rockbox couldn't read; ratings are now written directly into the field Rockbox uses, so they survive a database rebuild. (Heads-up: with Load to RAM on, a new rating only shows on the device screen after Rockbox restarts.)

- **Genius playlists rebuilt on the new data**, with some bug fixes along the way: Top Artist/Album now weight by play count instead of counting each track once, and Hidden Gems again means "zero plays." Late Night Mood is gone (needed a clock the data doesn't have) and replaced by Forgotten Favorites; Skip List is now Never Finished.

- **Clearer Listening Stats** — All Time shows full totals; This Year/This Month count plays seen since 2.3.0-beta, dated by your computer's clock.

- **Device Status card in the Sync panel shows what's already on the device** (songs, podcasts, orphans, space used) before you sync.

- **Devices identified by USB hardware**, not just mount path — so two iPods that both mount at /Volumes/IPOD no longer get confused. Recognized models are named automatically.

- **Albums grouped by album artist** — compilations are one album again instead of one row per contributing artist.

- **Prune orphan files from a shadow library** via the new ⚙ button, cleaning out stale/duplicate transcodes.

- **Rocksy can do more — import play history**, list and bind USB devices, prune shadow libraries, and change device file layout.

### Fixes
- **Ratings/play counts now import** from transcoding devices. (#117)
- **Ratings now match on devices** you haven't run Check Device on, using exact file paths instead of guessing.
- **Deleted tracks** no longer leave orphan rating rows behind.
- **Mirror library folder** structure now works when your music root is a whole drive (M:\ or /).
- **Shadow libraries** no longer pile up copies of renamed/deleted albums.
- **A USB-bound device** can no longer sync to the wrong volume.
- **Album artwork** settings now save on the first device-add.
- **Devices with no USB serial number** now say so instead of implying uniqueness.
- **USB enumeration** failing now falls back to mount-path matching instead of marking every device offline.
  
### Changed
Play counts and listening time restart from Rockbox's own counters. The old log counted plays over half a second; runtime data counts only plays past 15 seconds, so the two can't be combined. Old data is left on disk but unused.
Device option "Do not read playback.log data" is renamed to "Do not import play history from this device."

## [2.2.1] — 2026-08

### Features

- **Listening Stats on the Dashboard** — A new card shows your top tracks, top artists, top genre, total plays, and total listening time, straight from the playback history your Rockbox devices log during sync. Switch between **All Time**, **This Year**, and **This Month** to see how your listening breaks down by period.
- **A heads-up when your device's clock isn't set** — Rockbox reads play timestamps off the device's own clock, and a device that has never had its date/time set (or lost it to a dead battery) logs every play as happening in the year 2000. Listening Stats now detects this and shows a dismissible warning — "Found N logged plays, but your device's clock isn't set" — with the fix (Rockbox → Settings → General → Time & Date) right there, instead of silently showing no data. Dismiss it once and it stays dismissed.
- **Welcome page brought up to date** — The Features and Get Started lists on the Welcome screen now actually mention what's shipped: Classic playlists (hand-picked & editable), the named Genius playlist types (Most Played, Hidden Gems, Top Genre, Finish the Album, and more), Rockbox-native tagnavi smart playlists, LibriVox audiobooks, and Rocksy's fuller tool set (shadow libraries, device settings). Get Started now also covers every sidebar tab, including Extra Audiobooks, which was missing entirely.

### Fixes

- **Closed a high-severity symlink path-traversal vulnerability in the build toolchain (CVE-2026-56876)** — `extract-zip`, an abandoned dependency pulled in transitively by Electron to unpack its own binary during install, had no available patch. Electron was upgraded to 43.4.0, which drops `extract-zip` entirely in favour of a safe replacement; `better-sqlite3` was upgraded alongside it to 13.x (now built on N-API) so the app's database layer keeps working against the newer Electron runtime. Purely a dependency/build-tooling change — no user-facing behavior changes, aside from the "choose a library folder" dialog now opening in your Music folder by default instead of an OS-chosen location.

## [2.2.0] — 2026-08

### Features

- **Classic playlists — pick your own songs** — A new playlist type for when you know exactly what you want. Go to **Playlists → + Create Playlist → Classic**, name it, and tick songs straight from your library. The picker searches by title, artist or album and filters by artist, album and genre, and — this is the point — **your selection is kept while you search and filter**, so you can tick three songs from one search, clear it, filter to another genre, tick four more, and end up with all seven. Songs play in the order you ticked them, up to 500 per playlist. Classic playlists are also the first type you can **edit** after creating: open one and click **Edit tracks** to reopen the picker with your songs already ticked. They sync to your device as `.m3u`, like Genius and Savant playlists.
- **Rocksy can build and edit Classic playlists** — Name the songs you want ("make me a playlist with Heroes, Starman and Life on Mars") and Rocksy looks each one up and builds the playlist. It can also add songs to, remove songs from, or rename an existing Classic playlist — that one asks you to confirm first, since it replaces the whole track list.

### Fixes

- **"Check for updates" no longer floods GitHub's API** — Every automatic check on launch plus every manual click hit GitHub's unauthenticated API, which allows only 60 requests/hour per network; a few manual clicks in a row (or several launches within the hour) could exhaust it, after which the button showed "Could not check" until the hour rolled over. Auto and manual checks are now capped at 4 combined per hour; once spent, the button shows **"Try again later"** instead of a generic failure, and no request is sent until the window opens back up.
- **Playlists no longer keep songs you have deleted** — If you removed music from disk, your playlists went on referencing it: the track count stayed wrong, a "broken playlists" warning appeared in the Library panel, and the only fix was noticing it and clicking **Repair** by hand. The cause was in the library scanner, which deletes tracks with the database's foreign-key enforcement switched off and cleaned up every dependent record *except* playlist entries — so those were left behind on every scan that removed a file. Playlist entries are now cleaned up with the rest, and beyond that **every playlist is reconciled automatically after each library scan and after removing a library folder**: missing songs are dropped, track numbering is closed up, and **smart playlists are re-resolved from their rules**, so they also pick up newly scanned tracks that match instead of needing to be recreated. The scan summary reports what changed. If a scan finds no tracks at all — a failed scan or an unplugged drive — reconciliation is skipped rather than emptying every playlist. The manual Repair button remains for anything that goes wrong outside a scan.
- **Smart playlists keep their track limit when rebuilt** — Rebuilding a smart playlist dropped the limit you set at creation, so a "50 tracks" playlist could quietly come back holding every matching song. The limit is now stored with the playlist and honoured on every rebuild — which matters more now that scans rebuild smart playlists on their own.

## [2.1.3] — 2026-08

### Fixes

- **Shadow libraries no longer stop working after a library scan** — This is the cause behind shadow libraries disappearing from the Library panel and refusing to be recreated. At the end of a scan that removed any track, iPodRocks tidied up codecs it believed were no longer in use — but it judged "in use" purely by what your **music library** contains, and a **shadow library's codec is a conversion target**, which is normally a format none of your original files are in. A Musepack shadow library built from an all-FLAC library was the clearest case: nothing in the library was Musepack, so Musepack was treated as unused and removed, taking the shadow library's settings down with it. The shadow library then vanished from the Library panel, and trying to create it again failed with `UNIQUE constraint failed: shadow_libraries.path` (or `.name`), because the old entry was still there — just invisible. Codecs that any shadow library or device profile is configured to convert to are now kept regardless of what your library holds, so every conversion format stays available no matter what you have scanned.
- **A shadow library that lost its codec settings is now shown instead of disappearing** — Previously such an entry was hidden everywhere in the app while still occupying its name and folder, so nothing explained why creating a replacement kept failing. It now appears in the Library panel marked **Broken**, with a note that it must be deleted and recreated. Rebuild and Resume are hidden for it (they cannot work without codec settings) and say so clearly if triggered another way; Delete remains available. **If your Musepack or other shadow library is affected by the bug above, delete the Broken entry and create it again pointing at the same folder — your transcoded files are reused rather than re-encoded, so this is quick.**
- **Clearer message when a shadow library's folder or name is already taken** — The check that produces the plain-language "already uses this folder" message now also sees entries whose codec settings are missing, so a clash with one of those explains itself instead of surfacing the raw `UNIQUE constraint failed` database error.

### Features

- **Rocksy can delete shadow libraries** — Ask to remove one and Rocksy can do it, after confirming with you. It offers to keep the transcoded files on disk, which is what you want before recreating a shadow library at the same folder — the existing files are then adopted instead of re-encoded. Rocksy also recognises a shadow library whose codec settings are missing and will walk you through deleting and recreating it rather than trying to rebuild it.

## [2.1.2] — 2026-08

### Features

- **Shadow libraries reuse transcoded files that are already on disk** — Recreating a shadow library over a folder that still holds its transcoded files (after a reinstall, a profile reset, or losing the library entry) used to re-encode every track from scratch and overwrite byte-equivalent files, which could take hours. Before encoding anything, iPodRocks now checks each file it is about to write: if one is already there and genuinely matches the library's codec and length, it is adopted instead of re-encoded. Mixed folders work per track — only what is missing or doesn't match gets converted, and the build reports how many were adopted. Verification is by codec and duration rather than file name alone, so an AAC file is never mistaken for an Apple Lossless one (both use `.m4a`), and truncated or half-written files are re-encoded rather than kept. Files in the folder that don't belong to your library are left untouched.
- **Rocksy can list and rebuild shadow libraries** — Ask "which shadow libraries do I have?" or "rebuild my MP3 library" and Rocksy can now do it, opening the Library panel so you can watch the progress. Because rebuilding adopts correctly-encoded files, it is the quick fix when a shadow library loses track of a folder that is otherwise intact.
- **Three new Genius playlist types** — **Hidden Gems** collects tracks sitting in your library that you have never played (rated ones first), and needs no playback history at all. **Top Genre** picks your most-played genre and pulls the whole library for it, the genre counterpart to Top Artist and Top Album. **Finish the Album** gathers the tracks you haven't heard from albums you started but never got through, closest-to-finished first. Rocksy can create all three — ask for "music I've never listened to" or "albums I never finished".

### Fixes

- **Shadow library builds recognise Unicode-named files correctly** — On filesystems that store accented or non-Latin filenames in a different Unicode form than the database recorded (common on SMB/SAMBA shares and some macOS setups), a shadow library could fail to see the file it had already produced and re-encode it on every rebuild. Those files are now matched regardless of Unicode form.
- **Track bitrate is read from the audio itself, not the whole file** — A track's bitrate was measured across the entire file including embedded cover art, so a song with a large cover could be reported as substantially higher-bitrate than it is. It is now read from the audio stream.
- **Creating a shadow library that clashes with an existing one now says so** — Pointing a new shadow library at a folder already used by another one (or reusing its name) failed silently: the form closed and a build-progress window opened for a build that never started, while the only sign of trouble was `UNIQUE constraint failed: shadow_libraries.path` in the log. The error is now shown in plain language — naming the library that already uses the folder and suggesting a rebuild, which reuses the files already there — and the form stays open so you can correct it.
- **Embedded cover art is no longer lost on Opus files with large artwork** — Opus tracks whose embedded cover is big enough to be split across the file's internal pages could not be read by the tag reader, which logged `[embedded-art] read failed … Offset is outside the bounds of the DataView` and quietly dropped the artwork. The files were never damaged — iPodRocks now falls back to reading the cover with the bundled ffmpeg, so these albums keep their art on your device instead of syncing without a cover. Track titles and other tags were unaffected.
- **Genius playlists no longer trust an unset device clock** — Rockbox stamps every play with the iPod's own clock, and an iPod whose clock was never set (or whose battery fully drained) reports the year 2000. iPodRocks took those dates at face value, which made the whole Genius picker misbehave: it calculated a listening history of over 300 months, so every playlist type that was supposed to stay locked until you had enough history appeared unlocked, "Oldies" matched your entire library, "Nostalgia", "Recent Favorites", "Time Capsule" and "Golden Era" could never match anything, and "Late Night Mood" filed daytime listening as after-midnight. iPodRocks now recognises implausible timestamps and ignores them. If your device clock is wrong, the Genius picker says so explicitly and tells you where to fix it (on the iPod, under Settings → General Settings → System → Time & Date), and "Late Night Mood" is disabled with that reason rather than returning a meaningless playlist. Playlists built from play counts, completion rates and ratings were never affected by this and are unchanged.
- **Genius previews show real play counts** — Top Artist, Top Album and Deep Dive previews always listed every track as having 0 plays, because they read a play-count field that nothing ever fills in. They now use your actual playback history.

### Changes

- **Five Genius playlist types removed** — "Oldies", "Nostalgia", "Recent Favorites", "Time Capsule" and "Golden Era" have been retired. All five needed two to four years of continuously accurate play dates, and the only source for those dates is the clock on the iPod itself — which resets whenever the battery fully drains, and is wrong on any device where it was never set. Rather than leave playlist types that quietly return everything, nothing, or the wrong thing depending on your device's clock, they are gone. The nine remaining history-based types, plus the three new ones, rely on play counts, completion rates, ratings and tags, all of which stay correct no matter what the device clock says. Any of these playlists you already saved are untouched and still sync normally.

## [2.1.1] — 2026-08

### Fixes

- **Package Build ARM64 Signature** — Fixed the packaged build signature that was failing to open the package giving an error as "damage packaged"

## [2.1.0] — 2026-07

### Features

- **Rockbox-compatible album artwork** — Cover art loading on Rockbox used to be inconsistent because iPodRocks copied whatever image files it found verbatim, and Rockbox can only reliably display baseline (non-progressive) JPEGs within tight memory limits. iPodRocks now generates a single, clean `cover.jpg` per album folder during sync: it picks the best source art (a `cover`/`folder`/`front`/`album` image, else the largest image in the folder, else the track's embedded artwork) and re-encodes it to a small baseline JPEG using the bundled ffmpeg — no extra software required. This also restores artwork for Opus/Ogg transcodes, whose embedded art was previously dropped. Covers are regenerated only when the source art changes or when you change the artwork size, so re-syncs stay fast, and a single malformed or oversized image can no longer stall a sync.
- **Per-device artwork size** — Each device now has an "Artwork size" setting (200 / 300 / 500 / 750 px). The default is **300 px**, which keeps iPods responsive — larger covers can noticeably slow them down. Changing the setting regenerates the covers already on the device on your next sync. Rocksy can change this for you too (e.g. "make my iPod's covers smaller" or "turn off artwork for my iPod").
- **Duplicate file detection** — Byte-identical copies of the same file are now reported in the scan summary instead of one being silently deleted; both copies are kept so you decide what to remove. You can also ask Rocksy at any time ("do I have duplicate songs?") to list the duplicated paths — it reports only, and never deletes anything.

### Fixes

- **Files with Unicode names on network/SMB shares are handled reliably** — Libraries mounted over SAMBA/SMB (and some macOS setups) can report filenames in a different Unicode form (NFC vs NFD) than a previous scan stored, which made iPodRocks fail to recognize those files — tracks with accented or non-Latin names were repeatedly re-added and removed, or went missing, and clearing the scan cache didn't help. All library paths are now normalized to a single canonical form, so these files scan once and stay put. They also sync correctly instead of being reported as "missing", and their album artwork is found as expected. A one-time database cleanup runs on upgrade to reconcile any duplicate entries the old behavior created; **if Unicode-named tracks were missing, run a scan to restore them.**
- **Library scan no longer drops distinct tracks** — The scanner used to treat any two files sharing the same artist, album and title as duplicates and silently keep only one — even when they were genuinely different songs. This lost tracks on multi-disc albums with repeated titles ("Intro", "Interlude", untitled tracks), classical movements, and same-title remixes, and clearing the scan cache never brought them back. Track identity is now the file itself: every distinct file is kept, and deleted copies inside a trash or recycle-bin folder (`.Trash`, `.Trash-1000`, `Trash`, `$RECYCLE.BIN`, Synology `#recycle`, QNAP `@Recycle`) are excluded from scanning instead of collapsing your real tracks. Folders that merely contain the word, like "Trash Talk", are scanned as normal. **If tracks went missing from your library, run a scan to restore them.**
- **macOS build no longer opens as "damaged"** — On Apple Silicon Macs, the downloaded app could refuse to open with *"iPodRocks is damaged and can't be opened"* because the app bundle shipped without a complete code-signature seal, which Gatekeeper rejects once a download is quarantined. The build now ad-hoc signs and seals the whole bundle (verified in CI so it can't regress), so the app opens normally. As before with an unsigned app, the first launch may still show the standard "unidentified developer" prompt — right-click the app and choose **Open**.

### Changes

- **Album artwork failures are reported as sync failures — and labelled as artwork** — Artwork problems no longer pass silently: a sync that could not generate cover art is now reported as failed, but never in a way that suggests your music is at risk. The status reads "Failed — album artwork only" when the tracks themselves are fine, artwork failures are counted in their own "Artwork Errors" column separate from "Song Errors", and the summary states explicitly that cover art was affected while your song files copied successfully. The sync log names the specific album folders involved. Playlists are still written, since they depend on track data rather than artwork.

## [2.0.5] — 2026-07

### Fixes

- **Genius playlists now generate for every type** — "Nostalgia" could never return any tracks because of an inverted date comparison, and time-based playlists ("Late Night Mood", "Time Capsule") could pick the wrong tracks depending on your computer's timezone, since Rockbox records play times in the device's local clock. These now use the device clock consistently, so Nostalgia works and the time windows line up with when you actually listened.

### Improvements

- **Genius picker explains locked types instead of hiding them** — Playlist types that need a longer listening history (Recent Favorites, Nostalgia, Time Capsule, Golden Era, Oldies) used to silently disappear when you didn't have enough playback data yet, which looked like they were broken. They now always appear, showing how much history they need versus how much you have, and the picker shows the span of playback history it found. Empty results also explain *why* (e.g. "no tracks were first played 36+ months ago") rather than a generic message.

## [2.0.4] — 2026-07

### Fixes

- **Musepack selectable in Create Shadow Library** — The codec dropdown could render its lower options past the bottom of the window, making Musepack (and other lower-listed codecs) impossible to click. Dropdowns now size themselves to the visible window and flip upward when there isn't enough room below, so every option stays on-screen and clickable.
- **Musepack transcodes keep their tags** — Building a shadow library (or syncing to a device) in Musepack now preserves Album Artist, Year, Original Year, Disc, Composer, Comment, Compilation and embedded cover art, in addition to the title/artist/album/genre/track it already carried. Tags are read from the source file at conversion time — the same as the other codecs — so you no longer have to re-tag the output in MP3tag. This also fixes device-sync Musepack files previously being written with no tags at all.
- **Album Artist and Disc Number now show in MP3tag** — Musepack files were writing these two tags under APEv2 key names (`Album Artist`, `Disc`) that MP3tag doesn't recognize, so they appeared blank there even though the data was present. They're now written as `ALBUMARTIST` and `DISCNUMBER`, the tokens MP3tag and other taggers expect. Existing files with the old keys are still read correctly.
- **Musepack files scan into the library correctly** — Tagged Musepack (`.mpc`) files now show their real title, artist, album, track and disc instead of falling back to the filename and "Unknown Artist". The metadata library iPodRocks uses crashes when reading tags from Musepack files, so tags (and cover art) are now read with a built-in APEv2 reader, and the file's duration/bitrate/codec are read from the tag-stripped audio.

## [2.0.3] — 2026-07

### Security

- **Hardened window navigation** — External links (including any URL rendered from AI chat or podcast-feed content) now open in your system browser instead of an in-app window, and in-app navigation away from the app is blocked. This closes a path where a link could have opened a window with access to internal app APIs.
- **URL scheme allowlist** — "Open in browser" actions are now restricted to `http`, `https`, and `mailto`, so links can no longer trigger `file://`, network shares, or other local handlers.
- **Stricter Content-Security-Policy** — Inline scripts are no longer allowed in the app UI.
- **Safer device mount paths** — Adding or editing a device now validates the mount path and refuses a bare filesystem root, preventing a misconfiguration from letting a mirror sync delete files across the whole disk.
- **Download size caps** — Podcast and audiobook downloads are now capped in size, so a broken or hostile feed can't fill your disk.

### Improvements

- **Smaller, clearer main process** — The IPC layer was split into focused per-domain modules, shared logic was de-duplicated, and unused/dead code was removed. No behavior change; the app is easier to maintain and covered by additional tests.

## [2.0.2] — 2026-06

### Fixes

- **Podcast downloads from Captivate-hosted feeds** — Fixed failed downloads of the latest episodes on shows. Node's default `Accept-Language: *` header made Captivate's CDN return 404; downloads now send a concrete `Accept-Language`. Same fix applied to audiobook downloads.
- **Episode download race** — A manual "Download now" overlapping the auto-refresh could download the same episode twice and wrongly mark a finished download as failed. Concurrent downloads of the same episode are now de-duplicated and write to a unique temp file. Same fix applied to audiobook downloads.

## [2.0.1] — 2026-06

### Features

#### VBR (variable bitrate) transcoding for lossy codecs

- **VBR option when transcoding to a lossy codec** — When converting to MP3, AAC, OGG (Vorbis), or Opus, you can now tick **Variable bitrate (VBR)** to encode at a quality level derived from the chosen bitrate instead of a fixed bitrate. VBR typically yields better quality per file size.
- **Available for shadow libraries and devices** — The checkbox appears in the **Create Shadow Library** dialog and in a device's **Transcode → Codec Configuration** section, but only for VBR-capable lossy codecs. It is hidden for lossless codecs (FLAC/ALAC/PCM), which are always variable, and for Musepack, which is already quality-based.
- **Persisted per shadow library and per device** — The setting is stored on each shadow library (`shadow_libraries.vbr_enabled`) and device (`devices.vbr_enabled`); existing installs are migrated with VBR off so current encodes are unchanged.

## [2.0.0] — 2026-06

### Features

#### Rocksy — Full AI agency via tool calling

- **Rocksy can now act, not just answer** — The floating chat panel is backed by a real tool-calling loop (OpenAI-compatible `tools` + `tool_choice`). Instead of receiving a static dump of your library on every message, Rocksy calls structured tools to fetch data on demand and execute operations on your behalf.
- **17 tools across four domains** — Read tools (`library_search_tracks`, `library_list_albums/artists/genres`, `podcast_search`, `podcast_list_subscriptions/episodes`, `device_list`) run inline and return live data. Write-safe tools (`playlist_create_smart`, `playlist_create_genius`, `podcast_subscribe`) execute immediately without confirmation. Write-destructive tools (`device_check`, `podcast_download_now`, `podcast_delete_episodes`, `library_add_folder`, `library_remove_folder`, `playlist_delete`) require explicit user confirmation before running.
- **Confirm gate for destructive actions** — When Rocksy proposes a destructive action (e.g. "Download latest episodes for Syntax?"), it pauses and renders **Confirm / Cancel** buttons in the chat. The action only executes after the user clicks Confirm. The text input is locked while a confirmation is pending.
- **Tool-call loop with iteration cap** — `sendAssistantMessage` runs up to 5 tool-call rounds per user message, feeding each tool result back to the model before it produces a final reply. This lets Rocksy do multi-step work (search → subscribe, list → create) in a single turn.
- **Playlist creation migrated to tool calls** — Smart and Genius playlists are now created via `playlist_create_smart` / `playlist_create_genius` tools (with full DB-ID validation) instead of the old `<SMART_PLAYLIST>` / `<GENIUS_PLAYLIST>` action-tag scheme. The legacy tags remain supported as a fallback.
- **`assistant:confirmAction` IPC channel** — A new channel executes a previously proposed destructive tool after the user confirms it in the renderer, and returns a human-readable result message that is appended to the chat history.
- **Expanded `ActivityOperation` type** — Added `remove_folder`, `playlist_deleted`, `podcast_subscribed`, `podcast_downloaded`, `podcast_episodes_deleted` to the activity log's operation union so all AI-initiated writes are recorded in Recent Activity.

#### Playlists as a library filter (tab removed)

- **Playlists are now a filter on the library track list** — Instead of a read-only Playlists tab that duplicated PlaylistPanel, there is now a Playlist `<select>` in the Library panel's filter row. Selecting a playlist narrows the track list to that playlist's members. The redundant Playlists tab in LibraryPanel has been removed; full playlist management stays in PlaylistPanel.

#### Broken-playlist detection & repair

- **Playlists referencing deleted tracks are now detected and flagged** — When tracks are removed during a library re-scan, any playlists that still reference those tracks are marked broken. Broken playlists are surfaced in three places: a warning banner in the Library panel, warning badges on affected playlist cards in PlaylistPanel, and a gate modal that blocks sync until the issue is resolved.
- **Accurate track count** — The playlist `trackCount` now only counts items whose track exists in the library, so the displayed count is always accurate even before repair.
- **Repair / Delete actions** — Each broken playlist can be Repaired (dangling items removed, positions renumbered) or Deleted outright. Smart playlists also offer Rebuild (re-resolves tracks from the stored rules).
- **Sync gate with "Repair all & continue"** — If a sync would include broken playlists, the sync is blocked and a modal offers one-click "Repair all & continue" to fix them in place before proceeding.

#### Skip album artwork moved to device profile

- **"Skip album artwork" is now a per-device setting** — Moved from the per-sync Sync panel into the Device panel alongside "Skip playback log" and "Auto podcasts". The setting is persisted in the `devices` table (migrated idempotently) and read at sync time from the device profile.

#### Dead "Ignore space check" removed

- **Removed the unused "Ignore space check" toggle** — The `ignoreSpaceCheck` flag and the underlying `canFitContent()` method had zero callers and were never consulted during sync. The toggle, its prefs field, IPC plumbing, schema column, and type definitions have all been removed.

#### Text selection & right-click clipboard menu

- **Text is now selectable throughout the app** — Removed the global `select-none` that blocked text selection on the entire UI. You can now click-drag with the left mouse button to select text anywhere in the content area. The sidebar navigation and title-bar header remain non-selectable so they keep behaving like app chrome.
- **Native right-click context menu** — Right-clicking anywhere now shows a Cut / Copy / Paste / Select All menu. Each item is enabled only when applicable: Copy when text is selected, and Cut / Paste / Select All inside editable fields (driven by the web contents' `editFlags`). Implemented in the main process via the `context-menu` event on the window's `webContents`.

#### Extra Audiobooks — free public-domain audiobooks (LibriVox)

- **New "Extra Audiobooks" tab** — A dedicated panel for browsing and subscribing to free, public-domain audiobooks from [LibriVox](https://librivox.org). No account, API key, or credentials required. Subscribed books show as a cover grid tagged **Extra**, with chapter count and total runtime.
- **Search & Add** — Search LibriVox by title or author (author search also retries on the last word, so "Philip K. Dick" matches). Results are de-duplicated and rendered with covers; one click subscribes and pulls the book's chapter list from its RSS feed.
- **Download-on-sync** — Audiobooks are not pre-downloaded. Each book's chapters are fetched on demand the first time you sync a device that includes it, then copied to `<device>/<Audiobooks folder>/<Author - Title>/NN <Chapter>.ext`. The book cover is copied alongside as `cover.<ext>`. Already-synced chapters are skipped idempotently via a `device_audiobook_synced` table; renamed destinations are migrated automatically.
- **Cover picker** — LibriVox feeds rarely carry artwork, so covers are resolved automatically from Google Books / Open Library after subscribing (fetched in the background and swapped in live). A **Search cover** button in the book detail modal lets you pick a different cover from candidate results.
- **Detail modal** — Click any book to see its author, language, runtime, description, and per-chapter download state (ready / downloading / failed / pending / skipped). **Remove Book** unsubscribes and deletes all local chapter files.
- **Sync integration** — Audiobooks participate in Full and Custom sync like podcasts: a per-device include toggle plus Custom-sync Include/Exclude selection by book label. Progress is reported under the `audiobook` content type.

#### Podcasts — add by RSS feed or website URL

- **"Add by URL" tab in podcast search** — Alongside the Podcast Index keyword search, you can now subscribe by pasting a podcast's RSS feed or website URL directly — no API key needed for this path. Website URLs are crawled for `<link rel="alternate">` feed references and common feed paths (`/feed`, `/rss`, `/feed.xml`, …); RSS/Atom feeds are parsed directly. A preview (title, author, artwork, episode count) is shown before you confirm the subscription.
- **Shared RSS parser** — A new `podcast-feed-import.ts` module handles input classification, feed discovery, and RSS/Atom parsing. It is reused by the audiobook subscription flow to read LibriVox chapter feeds.

### AI Assistant (Rocksy)

- **Audiobook tools** — `audiobook_search` (read), `audiobook_list_subscriptions` (read), `audiobook_subscribe` (write-safe), `audiobook_unsubscribe` (write-destructive), and `audiobook_refresh_cover` (write-safe) let Rocksy find, add, manage, and re-cover LibriVox audiobooks from the chat.
- **`podcast_add_by_url` tool (write-safe)** — Rocksy can subscribe to a podcast from a pasted RSS or website URL, complementing the existing `podcast_search` / `podcast_subscribe` flow.
- **System prompt directives** — Added rules so Rocksy reaches for the audiobook and add-by-URL tools instead of declining.
- **`playlist_list_broken` tool (read)** — Rocksy can now check which playlists have missing tracks and report them to the user.
- **`playlist_repair` tool (write-safe)** — Rocksy can repair broken playlists on the user's behalf (removes dangling items). Pairs with `playlist_delete` for full triage from the chat.
- **System prompt directive** — When the user mentions playlists with missing songs or asks to fix a playlist, Rocksy now calls `playlist_list_broken` first, then `playlist_repair` or `playlist_delete`, instead of saying it can't help.

### Testing

- **`assistant-tools.test.ts`** — 31 new cases covering the tool registry: no duplicate names, every tool has required fields, `getToolByName` lookups, `buildToolDefinitions` produces valid OpenAI-compatible schemas; read tools return correct data; write-safe tools (`playlist_create_smart`) reject empty names, empty rules, and invalid IDs; every write-destructive tool is correctly classified; `library_remove_folder` and `playlist_delete` happy-path and invalid-arg cases; `podcast_delete_episodes` summarize shows episode count.
- **`assistant-tools.test.ts` (v2.0 additions)** — New cases for `playlist_list_broken` (read tier, returns broken list), `playlist_repair` (write-safe tier, calls `repairPlaylist`, throws on invalid ID, summarize includes ID) and their mock setup.
- **`behaviors/playlists.test.ts`** — New `getBrokenPlaylists` / `repairPlaylist` behavior tests: healthy playlist returns no broken entries; deleting a track with FKs off produces a broken entry with correct `missingCount`/`totalCount`; accurate `trackCount` before repair; `repairPlaylist` removes only the dangling item, renumbers positions, and the playlist is no longer broken; all-missing case leaves an empty (not deleted) playlist.
- **`tests/e2e/library-playlist-filter.test.ts`** — Playwright E2E test asserting the old tracks/playlists toggle is absent and a playlist filter `<select>` is visible in the Library panel.
- **`tests/e2e/audiobook-add.test.ts`** — Playwright E2E covering the Extra Audiobooks flow: search LibriVox, subscribe, see the book in the grid tagged "Extra", open the detail modal, and unsubscribe.
- **`tests/e2e/podcast-add-by-url.test.ts`** — Playwright E2E for the "Add by URL" tab: paste a feed URL, preview the show, and subscribe.
- **`audiobook-cover.test.ts`** — Cover resolution from Google Books / Open Library, candidate search, and graceful fallback when no cover is found.
- **`podcast-feed-import.test.ts`** — Input classification (RSS vs website), feed discovery from HTML, and RSS/Atom parsing (titles, enclosures, durations, dates).
- **`sync-progress-modal.test.tsx`** — Sync progress modal renders the `audiobook` content type and per-type counts.
- **`regressions/device-sync-preferences.test.ts`** — Updated to remove `ignoreSpaceCheck` and `skipAlbumArtwork` from `DeviceSyncPreferences` object literals and raw SQL inserts (both columns removed from the `device_sync_preferences` table).

---

## [1.3.7] — 2026-06

### Bug fixes

#### Mirror library folder structure — re-mirrors old year-less folders

- **Tracks synced under the old tag-based layout are now re-mirrored** — With "Mirror library folder structure" enabled, a track that was previously synced under a folder name that dropped the year (e.g. `3 Doors Down/track.mp3`) is now correctly re-copied to its exact library path (`3 Doors Down (2002)/track.mp3`), and the old misplaced file is treated as an orphan (removed or kept according to the device's Orphan Policy). Previously the sync comparison fell back to a folder-agnostic basename match, so the old file was considered already-synced and the year-bearing path was never copied — the device was left untouched. The fix threads the per-device `preserveFolderStructure` flag into `compareLibraries` and skips the basename fallback in mirror mode, where the device path is deterministic from the library layout.

### Features

#### iPod Video device model

- **iPod Video now shows its dedicated icon** — Devices set to the "iPod Video" model render the `ipod_video.png` icon instead of a generic Rockbox icon, matching the other recognised iPod models. The model was already available in the picker; only the icon mapping was missing.

### UI

- **Device name now visible and prominent in device cards** — The device name is displayed in bold at the top of each device card, next to the DEFAULT badge. Previously it was rendered in white text on a light background, making it invisible. The mount path moved from the card header into a labeled "Device Path" row in the info section, consistent with the other rows (Model, Transfer, Last sync date, etc.).

### Dependencies

- **vite 6.4.3 (docs build)** — Bumped the `vitepress`-pinned vite override from 6.4.2 to 6.4.3, clearing two Dependabot alerts (`server.fs.deny` bypass on Windows; launch-editor NTLMv2 hash disclosure).
- **esbuild ≥ 0.28.1** — Raised the `esbuild` override floor from `>=0.25.0` to `>=0.28.1`, clearing the dev-server arbitrary file read alert. All three are dev/build-tooling, Windows-dev-only issues with no impact on the shipped app.

### Testing

- **`name-size-sync-mirror.test.ts`** — Verifies `compareLibraries` in mirror mode flags a wrong-folder basename match as an orphan and marks the mirrored path missing, while tag-based mode preserves the historical basename fallback.
- **`preserve-folder-structure-sync.test.ts`** — New end-to-end case: a device pre-seeded with the year-less folder, synced with mirror on and Orphan Policy "remove", ends up with the year-bearing path and the old file removed.
- **`device-icon.test.ts`** — New cases asserting the iPod Video model resolves to the `ipod_video.png` icon by internal value and by model name.

---

## [1.3.6] — 2026-06

### Features

#### iPod Classic Mono device model

- **New "iPod Classic Mono" device model** — Added to the device model selector alongside the existing iPod Classic, iPod Mini, and iPod Nano options. Devices set to this model display the dedicated monochrome iPod icon (`ipod_mono.png`) instead of the colour-screen Classic icon.
- **Device model list sorted alphabetically** — The model picker now lists all device models in alphabetical order instead of insertion order, so iPod Classic, iPod Classic Mono, iPod Mini, iPod Nano, and iPod Video stay grouped together regardless of when a model was added to the database.

#### Mirror library folder structure on sync

- **New "Mirror library folder structure" toggle** ([#82](https://github.com/JoaoSobral/ipodrocks-js/issues/82)) — A per-device checkbox in the sync options that copies your music to the device using the exact same folder layout as your library, so album folders keep their original names including the year (e.g. `Avicii/Levels (2011)/…`). Previously the device path was rebuilt from the artist/album tags, which dropped the year (`Levels (2011)` became `Levels`). The toggle is **on by default for new devices**; turn it off to keep the old tag-based behaviour. Devices that were already synced before upgrading keep mirroring **off**, so their existing on-device layout is preserved and the library is not re-copied — flip the toggle on when you're ready to re-organise them. This keeps M3U playlists exported from Plex, beets, or similar working on the device without any manual path editing.
- **Playlists match the device** — Exported M3U playlists now use the same mirrored paths, so the files they reference line up 1:1 with what's on the device.
- **Reliable conversion for folders with spaces and parentheses** — When a track is transcoded into a folder whose name contains spaces or parentheses, the encoder now writes to a temporary file first and the finished file is moved into place. This avoids failures with `mpcenc` and some ffmpeg builds that mishandle those characters.

### Testing

- **`preserve-folder-structure.test.ts`** — Verifies the path builder keeps the year/parentheses when the toggle is on and falls back to the tag-based path when it's off.
- **`conversion-safe-temp.test.ts`** — Verifies transcoding into a folder with spaces/parentheses works via the temporary-file move, including the cross-filesystem fallback.
- **`preserve-folder-structure-sync.test.ts`** — End-to-end sync test: with the toggle on, a track lands at the exact mirrored path with byte-identical content, and a second sync copies nothing (no needless re-copy).
- **`device-sync-preferences.test.ts`** — Confirms the new toggle is saved per device, defaults to on for fresh installs, and backfills to off for devices that existed before the column was added (so upgrades don't trigger a full re-copy).

---

## [1.3.5] — 2026-06

### Features

#### Custom sync — Include/Exclude polarity

- **New "Exclude" mode for custom sync** — The "Choose what to sync" card has a new `Include` / `Exclude` radio toggle at the top. **Include** keeps the existing behaviour (sync only the ticked items). **Exclude** inverts it: tick a few albums, artists, genres, podcasts, audiobooks, or playlists and everything *except* those gets synced — the easy way to do "sync the whole library minus this one box set". An empty Exclude selection is equivalent to a full sync, by design.
- **Red highlighting in Exclude mode** — Selected items render in red (`bg-destructive/20 text-destructive`) instead of include-mode green, so the polarity is immediately obvious. Items transitively pulled in via a selected playlist render in light orange (`bg-orange-400/20 text-orange-500`), distinct from the deeper red of explicitly excluded items.
- **Sticky per-device state for both selections *and* mode** — The selection mode and the selected items now both persist per device profile. Switching devices and coming back, or reopening the app, restores exactly what you had selected last time on that device. Implementation rides inside the existing `device_sync_preferences.custom_selections_json` blob via a new `mode` field on `CustomSelections`, so **no DB migration is needed**.
- **Type-level support** — `src/shared/types.ts` gains a `CustomSelectionMode = "include" | "exclude"` union and a `mode: CustomSelectionMode` field on `CustomSelections`. The main-side sync filter (`src/main/ipc.ts` `sync:start` handler) computes the include-style predicate once and wraps it with three `keepX` inversions when `sel.mode === "exclude"`. The renderer (`src/renderer/components/panels/SyncPanel.tsx`) extends the existing reducer with `customMode` and a `setCustomMode` action; the on-mount `getDeviceSyncPreferences()` call already runs per device, so the new field is restored automatically. Legacy rows whose JSON predates this field parse as `mode: "include"`.

#### "What's New" in the Update modal

- **Release notes embedded in the update modal** — When `UpdateAvailableModal` opens, it now fetches the matching `CHANGELOG.md` section for the latest version from GitHub and renders it inline above the snooze checkbox. Users can read the notes without leaving the app or clicking "Go to Releases".
- **Pure changelog parser** — New `src/main/utils/changelog-parser.ts` exports `extractChangelogSection(markdown, version)`, which finds the `## [<version>]` heading and returns the section body up to the next `## [` heading or `---` separator (heading and separator excluded). Returns `null` when the version isn't found. Handles four-segment versions like `1.1.3.1` and uses an anchored regex so a request for `1.3.5` doesn't match a `## [1.3]` heading.
- **GitHub raw fetch + in-process cache** — `src/main/utils/update-checker.ts` gains `fetchChangelogMarkdown()`, which fetches `https://raw.githubusercontent.com/JoaoSobral/ipodrocks-js/main/CHANGELOG.md` with `AbortSignal.timeout(10_000)`, caches the body in-process so repeated modal opens don't re-hit GitHub, and returns `null` on any failure (network, non-200, timeout). Failures are *not* cached, so a retry can succeed after a transient outage. A `_resetChangelogCacheForTests()` export keeps tests isolated.
- **New IPC handler `app:fetchChangelogSection`** — Registered alongside `app:checkForUpdates` in `src/main/ipc.ts`. Accepts `{ version }`, fetches the markdown, and returns `{ markdown: string | null; error?: "network" | "version" }`. The renderer's `fetchChangelogSection(version)` wrapper lives in `src/renderer/ipc/api.ts`.
- **Markdown rendering** — `UpdateAvailableModal.tsx` uses `react-markdown` + `rehype-sanitize` (both already deps) with custom Tailwind-styled component overrides for headings, paragraphs, lists, bold, inline code, and links — links open in a new tab with `rel="noopener noreferrer"`. The section sits inside a `max-h-[24rem] overflow-y-auto` scrollable container so a long entry never blows up the modal. A small spinner shows while loading; fetch failures and missing sections silently degrade (no "What's New" block renders) so the modal still works without notes. The modal switches to the `wide` `Modal` variant for breathing room.

### Testing

- **`src/__tests__/changelog-parser.test.ts`** — 6 cases for `extractChangelogSection`: returns the body for a known version, excludes the heading and trailing separator, stops at the next version heading without bleeding into it, returns `null` when the version is absent, parses four-segment versions like `1.1.3.1`, and refuses prefix matches (asking for `1.3.5` does not match a `1.3` heading).
- **`src/__tests__/changelog-fetch.test.ts`** — 5 cases for `fetchChangelogMarkdown` driving an injected `fetch` impl: returns the body on 2xx, returns `null` on a 404 response, returns `null` when fetch throws, caches the body across calls (single fetch on second call), and does *not* cache `null` results so a failing fetch can be retried after the outage clears.
- **`src/__tests__/regressions/device-sync-preferences.test.ts`** — 5 cases against a real `:memory:` SQLite DB through `device-sync-preferences.ts`: `emptySelections()` defaults `mode` to `"include"`, `mode: "exclude"` round-trips through save → load, `mode: "include"` round-trips, legacy rows whose `custom_selections_json` was written without a `mode` field parse as `"include"` (back-compat), and a garbage `mode` value parses as `"include"`.
- **`src/__tests__/behaviors/sync-exclude-mode.test.ts`** — 3 behavioral journey cases driving the real `library:addFolder` → `library:scan` → `device:add` → `sync:start` chain against a tmp library + tmp device mount: exclude mode with one artist selected syncs only the *other* artist's tracks (the excluded artist's files do not land on the device), exclude mode with empty selections syncs everything (no-op exclusion), and include mode with one artist selected syncs only that artist's tracks (regression coverage for the existing path).

---

## [1.3.4] — 2026-05

### Bug fixes

- **macOS AppleDouble (`._`) sidecar files no longer appear as tracks or sync to devices** ([#77](https://github.com/JoaoSobral/ipodrocks-js/issues/77)) — When a music library lives on a FAT32/exFAT/network volume (common for Rockbox memory sticks), Finder writes invisible `._<filename>` sidecar files next to every real file to carry HFS+-only metadata. They share the audio extension of their sibling (e.g. `._05 Mirage.ogg` next to `05 Mirage.ogg`), so the library scanner picked them up as additional zero-metadata tracks and the sync engine copied them onto the device. A new `isMacosMetadataFile()` helper in `src/main/utils/audio-extensions.ts` is now consulted by `LibraryScanner.collectAudioFiles()` and `Device.getTracks()` so `._*` entries are excluded from both the library walk and the device-side diff. Existing users who already imported `._` rows get a one-time cleanup: `LibraryCore`'s constructor runs `purgeMacosMetadataTracks()`, which deletes any `tracks` rows whose filename starts with `._` and logs `[library] purged N AppleDouble (._) track row(s)`. Idempotent — subsequent launches find nothing to purge.

### Testing

- **`library-scan.test.ts`** — Two new cases. `skips macOS AppleDouble (._) sidecar files when scanning (issue #77)` seeds a real `.ogg` plus a sibling `._05 Mirage.ogg` written via raw `fs.writeFileSync` and asserts the scan inserts exactly one row. `purges pre-existing AppleDouble (._) track rows when LibraryCore initializes` pre-inserts mixed real-and-`._` track rows directly into the test DB, constructs a fresh `LibraryCore`, and asserts only the real row survives.
- **`device-scan.test.ts`** — New behavioral file covering `Device.getTracks()`. Builds a tmp device layout via `createFakeDevice`, drops `05 Mirage.ogg`, `._05 Mirage.ogg`, and `._.DS_Store` into the Music folder, and asserts the returned map has exactly one entry for the real file.

---

## [1.3.3] — 2026-05

### Testing

- **Test suite refactored from technical units to behavioral journeys** — The previous suite (~54 files / ~440 cases) was dominated by fine-grained tests pinning internal function signatures and shallow-rendered React components with heavy IPC mocking. Maintenance cost was high and the tests didn't actually verify that user-facing workflows worked end-to-end. The suite is now reorganised into three layers: 11 retained pure-utility test files (`format`, `camelotWheel`, `device-icon`, `path-allowlist`, `validate-path`, `encoder-env`, `mpcenc`, `tagging/{block,detect,items,strip}`) covering 86 cases; 6 new behavioral journey files in `src/__tests__/behaviors/` covering 17 cases — `library-scan`, `playlists`, `device-sync`, `podcasts`, `ratings-sync`, `backfill`; and 5 new regression files in `src/__tests__/regressions/` covering 27 cases on historically fragile paths — rating-merge edge cases, podcast cover extraction branches, smart-playlist NULL/duplicate/limit edges, sync idempotency, and rockbox playback log parser quirks. Total: 22 files / 130 cases, full Vitest run completes in ~1.7s. 47 obsolete test files were removed in the same change.
- **Shared test harness** — New `src/__tests__/harness/` directory consolidates infrastructure that was previously duplicated across tests: `db.ts` (in-memory SQLite with schema + post-schema migrations replayed), `tmp-fs.ts` (tmp directory + audio fixture helpers), `music-metadata-mock.ts` (shared `parseFile` registry so multiple tests can declare metadata for fixtures), `fake-device.ts` (Music/Podcasts/Audiobooks/Playlists folder layout), `seed.ts` (library folder / track / playlist / device seeders that resolve artist/album/genre/codec), and `ipc-harness.ts` (mocks Electron's `app` / `BrowserWindow` / `ipcMain` / `dialog` / `shell` / `net` / `protocol` and exposes registered IPC handlers via a callable `invoke()` map). The IPC harness lets `device-sync.test.ts` and `sync-idempotency.test.ts` exercise the real `library:addFolder` → `library:scan` → `device:add` → `sync:start` chain with realistic glue code, not just the underlying sync-core function.
- **Playwright smoke tests** — New `tests/e2e/` directory with `playwright.config.ts`, `electron-launcher.ts` (launches the built app at `dist/main/main/index.js` with a tmp `--user-data-dir`), and `smoke.test.ts` (3 cases: app launches and a window opens, preload exposes the IPC bridge, the body renders some content). Run with `npm run test:e2e`. `@playwright/test` added as a devDependency.

### Continuous integration

- **CI workflow runs the full new suite on every push and PR to `main` and `dev`** — `.github/workflows/ci.yml` gains explicit `npm rebuild better-sqlite3` and `npm run postinstall` steps around the Vitest run so the behavioral/regression tests that use a real `:memory:` DB don't silently skip on CI's Node 25.7 (whose ABI doesn't match what `electron-builder install-app-deps` compiles better-sqlite3 for). A second parallel `e2e` job installs Playwright's Linux system dependencies, builds the app, and runs the smoke suite under `xvfb-run` (Electron on Linux needs a virtual display); failed Playwright reports are uploaded as a 7-day artifact for debugging. `.gitignore` gains entries for `test-results/`, `playwright-report/`, and `.playwright/`.

---

## [1.3.2] — 2026-05

### Bug fixes

- **Settings "Test Connection" no longer shows a misleading "Connected" badge** ([#73](https://github.com/JoaoSobral/ipodrocks-js/issues/73)) — `SettingsPanel` is mounted unconditionally, so its `testStatus` state survived a close→reopen cycle. A user could type a key, click **Test Connection** (success), close the panel without clicking **Save**, then reopen Settings and see an empty key field next to a stale green "Connected" label. The on-open effect now resets `testStatus` / `testError` (and the podcast equivalents), edits to the key or model field clear the badge immediately, and the OpenRouter button refuses to test when the field is empty and nothing is stored (was previously silently testing the stored key via the IPC fallback). When a stored key is tested via the empty-input fallback the badge now reads "Connected (using stored key)"; after testing a freshly typed key it reads "Connected — click Save to persist this key". The podcast Test button — whose IPC has no input override — now refuses to run when the user has typed unsaved values and surfaces "Save first — Test uses stored credentials".

### Features

#### Auto Podcasts

- **Date-prefixed episode filenames on device** — Synced podcast episodes are now written to the device as `YY.MM.DD <Episode Title>.mp3` inside each show folder (e.g. `26.04.21 My Great Episode.mp3`). The date is derived from the episode's `published_at` (UTC) so the iPod's native filename sort puts the newest episodes first when navigating into a show. Episodes with no publish date fall back to the previous `<Episode Title>.mp3` form. The prefix is built by a new exported `buildDatePrefix()` helper in `podcast-device-sync.ts`; only the title is run through `sanitizeDevicePathComponent`, so the prefix's dots are preserved. Episodes synced under the v1.3.1 `<Episode Title>.mp3` scheme are migrated automatically on the next sync: when the stored `device_relative_path` no longer matches the computed destination, the stale row and on-device file are removed and the episode is re-copied under the new dated filename, so existing libraries don't end up with a permanent mix of prefixed and un-prefixed names.
- **Latest-episode activity signal on subscription cards** — Each card on the Auto Podcasts panel now shows a small relative date next to the existing `last N` / `manual` badge (e.g. `today`, `yesterday`, `5d ago`, `3w ago`, `2mo ago`, `1y ago`), with the absolute publish timestamp on hover. This makes it obvious at a glance which subscriptions are still active vs. dormant. `PodcastSubscription` gains a `latestEpisodeAt: string | null` field, populated by a `MAX(published_at)` subquery in `listSubscriptions` / `getSubscriptionById`.

### UI

- **Genius splash screen now explains how to enable Rockbox playback logging** — When a user opens the Genius flow and the device or database has no playback history, the cause is almost always that Rockbox playback logging was never enabled. The splash screen now shows an inline amber hint pointing the user to **Settings → Playback Settings → Logging → Yes** on the device, and notes that a reboot is required for the change to take effect.

### Documentation

- **Genius playlists guide** — `docs/app-reference/playlists-genius.md` gains a callout with the same Rockbox playback-logging instructions, so the requirement is discoverable from the docs site as well as the app.

### Testing

- **`playlists.test.tsx`** — New test asserts the playback-logging hint is rendered on the Genius splash screen and includes the `Settings → Playback Settings → Logging → Yes` menu path and the "reboot required" note.
- **`settings-panel-openrouter.test.tsx`** — New file covers the issue #73 fixes: stale "Connected" no longer leaks across close→reopen, the badge differentiates between testing a stored vs newly typed key, Test refuses when nothing is entered and nothing is stored, the badge clears on key/model edits, the podcast Test refuses with unsaved input and with no stored credentials, and the podcast badge clears on credential edits.
- **`podcast-device-sync.test.ts`** — Two new tests cover the filename date prefix: filename becomes `26.04.21 Dated Episode.mp3` when `published_at` is set, and falls back to the un-prefixed title when `published_at` is null. The `insertEpisode` helper now accepts an optional `publishedAt` argument. A further test covers the v1.3.1 → v1.3.2 filename migration: an episode whose stored `device_relative_path` uses the old un-prefixed name is re-copied under the new dated name, the old on-device file is removed, and the `device_podcast_synced` row points at the new path.
- **`podcast-subscriptions.test.ts`** — New `subscription latestEpisodeAt` describe block: `listSubscriptions` and `getSubscriptionById` return the most recent `published_at` across episodes, and `null` when the subscription has no episodes yet.
- **`podcasts-panel.test.tsx`** — Two new tests for the latest-episode signal: the relative date renders when `latestEpisodeAt` is set, and nothing renders when it is null. `makeSub` helper updated to take an optional `latestEpisodeAt`.
- **`podcast-episode-modal.test.tsx`** — `makeSub` helper updated to satisfy the new required `latestEpisodeAt` field on `PodcastSubscription`.

---

## [1.3.1] — 2026-05

### Bug fixes

- **Podcast episodes synced with numeric filenames** — Episodes were copied to devices as `<id>.mp3` (e.g. `107.mp3`) instead of using the episode title. Episodes now sync as `<Episode Title>.mp3` inside the show folder, making them readable on the device without a tag library.
- **UI freezes during sync on Intel Mac** ([#70](https://github.com/JoaoSobral/ipodrocks-js/issues/70)) — `Device.getTracks` and `Device.getContentStats` walked the device filesystem with synchronous `fs.readdirSync`/`fs.statSync`, blocking the Electron main process event loop. On slow USB hosts (e.g. 2018 Intel Mac Mini) this could freeze the UI for 1–2 minutes per sync — progress events queued up and the Cancel button could not be clicked. Both walks are now fully async; the cancel signal is checked before every directory and stat call, and the sync handler bails out with `SyncCancelled` between content types so cancelling halts the whole queue, not just the in-flight copy.

### Features

#### Auto Podcasts

- **Delete episodes** — The episode modal now has a **Select** button above the episode list. Clicking it enters delete mode: checkboxes appear on every episode, a **Select all / Deselect all** toggle appears, and the footer switches to a **Delete (N)** button. Deleting an episode removes the local downloaded file, removes the copy from every synced device, and marks the episode as `skipped` so it will not be re-downloaded automatically.
- **Unsubscribe cleans up files** — Unsubscribing from a podcast now deletes the local episode files and removes episode copies from all synced devices before clearing the subscription record. Previously, local and device files were left behind.

---

## [1.3.0] — 2026-05

### Features

#### Auto Podcasts

- **Podcast Index integration** — Podcast search is powered by the Podcast Index API. API key and secret are configured in Settings → Auto Podcasts and tested against the live API before saving.
- **Subscribe & manage podcasts** — Search for shows by name, subscribe in one click, and manage all subscriptions from the new Auto Podcasts panel. Each subscription shows the show artwork, author, and whether all target episodes are downloaded.
- **Auto-download modes** — Each subscription can be set to automatically keep the N most recent episodes (1–5) or operate in manual mode, where individual episodes are hand-picked from the episode list.
- **Episode management modal** — Clicking a subscription opens a per-show panel listing all fetched episodes with their download state (pending, downloading, ready, failed, skipped), duration, and publish date. Auto-count and manual selection can be changed at any time; "Download Now" re-triggers a refresh and download for the current target set.
- **Background scheduler** — A boot refresh runs once at startup. A configurable periodic refresh (every 15, 30, or 60 minutes) fetches new episodes and downloads any that are missing. A 1-minute device-connection poller triggers an immediate refresh-and-sync cycle whenever a podcast-enabled device is newly detected as online.
- **Device sync** — Subscribed episodes are synced to each device's `Podcasts/<ShowName>/` folder automatically. Each device has an opt-in "Allow Auto Podcasts" toggle (set at add-device time or via device settings). The sync skips already-transferred episodes using a `device_podcast_synced` tracking table.
- **Configurable download folder** — Episodes are stored in `<userData>/auto-podcasts` by default. A custom folder can be set via Browse in Settings; changing it re-queues all ready episodes for re-download into the new location.
- **Automatic episode pruning** — When auto-count mode is active, episodes beyond the 10 most-recent ready downloads are deleted from disk and marked skipped, keeping storage use bounded.

#### UI

- **Player bar icons** — Playback controls (skip previous/next, play/pause, stop) and the volume indicator now use crisp MDI SVG icons instead of emoji or Unicode glyphs.
- **Theme toggle** — The light/dark mode button now shows animated SVG sun and moon icons with a smooth rotation transition.

Bug fixes and general improvements.

---

## [1.2.1] — 2026-05

### Bug fixes

- **Sync re-copies tracks with Unknown Artist/Album every run** — `computeDeviceRelativePath` passed `sanitizeDevicePathComponent` directly to `Array.prototype.map`, so the array index was forwarded as the function's `maxLen` parameter. This truncated each path segment to N characters, producing destinations like `/P/01` instead of `Black Sabbath/Paranoid/01 - War Pigs.opus`. Files were copied to the wrong place every sync and never matched on subsequent runs. Affected tracks whose metadata fell back to the `libraryFolderId` branch (Unknown Artist/Unknown Album).
- **Converted tracks re-converted on every sync** — `convertWithCodec` and `convertWithFfmpeg` did not preserve the source mtime on the output file, so the mtime fallback in `compareLibraries` never matched and lossless conversions (ALAC/FLAC) were always re-encoded. The conversion path now mirrors `copyFileToDevice` and calls `utimes` after a successful encode.
- **Up-to-date artwork and playlists counted as "processed" items** — Artwork and `.m3u` playlists already on device with matching content emitted `total_add` and `copy{status:"skipped"}` progress events, so a no-op sync showed "2 / 2 items, 0 copied" instead of the empty-state expected by the user. Both code paths now pre-filter to actual writes before bumping counters, matching how unchanged music tracks are silently skipped.

### Features

#### Built-in audio player

- **`media://` custom protocol** — A secure Electron protocol handler (`media-protocol.ts`) serves audio files directly to the renderer via `net.fetch`. Registered as privileged with `secure`, `standard`, `supportFetchAPI`, and `stream` flags so the renderer can use standard `<audio>` / Web Audio APIs against it.
- **Native playback for common codecs** — MP3, AAC, FLAC, OGG, OPUS, PCM, and ALAC are served directly from disk without any conversion step.
- **ffmpeg transcoding for unsupported codecs** — Tracks in formats the browser cannot play natively (MPC, APE, and others) are transcoded on the fly to Ogg Vorbis via ffmpeg and written to a per-session temp file before playback begins. The active ffmpeg process and temp file are tracked so `cancelPrepare()` can abort mid-transcode and clean up.
- **Path security** — The protocol handler only serves files that are inside the player temp directory or have a recognised audio extension. Any other path returns `403 Forbidden`, preventing the renderer from reading arbitrary files from the filesystem.
- **Base64url path encoding** — File paths are encoded as base64url tokens in `media://local/<token>` URLs, keeping special characters and spaces out of the URL while remaining fully reversible.
- **Temp-dir cleanup** — `cleanupPlayerTemp()` removes all transcoded temp files on app quit.

#### Rocksy (renamed from Music Assistant)

- **Music Assistant is now Rocksy** — The floating AI chat panel has been renamed to Rocksy throughout the app.

### Testing

- **`media-protocol.test.ts`** — Tests for scheme registration flags, `400` on bad base64, `403` on path outside temp dir / non-audio, `200` fetches for temp-dir files, valid audio files outside temp dir, and `file://` URL derivation; verifies `net.fetch` is not called on forbidden requests.
- **`player-source.test.ts`** — Tests for `pickStrategy` (native vs. transcode per codec), `isAudioFilePath` (audio and non-audio extensions), `encodePathToUrl`/`decodeUrlToPath` round-trips (spaces, Unicode, special chars), native `prepareTrack` returns correct `media://` URL, and `cancelPrepare` no-ops safely when nothing is active.

---

## [1.2.0] — 2026-04

### Features

#### Multi-select smart playlist creation

- **Single-step, 3-column modal** — "Create Smart Playlist" now presents Genres, Artists, and Albums side-by-side in one step instead of requiring the user to pick a strategy first and then pick within it. Any combination can be mixed freely.
- **Cross-type AND, within-type OR** — Selecting two genres matches tracks in *either* genre; adding an artist then restricts to tracks that also belong to that artist. The backend already implemented this logic; the UI now exposes the full power of it.
- **Live track-count preview** — As the user ticks and unticks items, the modal debounces (200 ms) a `playlist:previewSmartTracks` IPC call and shows "Will include ~N tracks". An empty intersection is immediately obvious before clicking Create.
- **Green / yellow highlighting** — Checked rows are highlighted green (`bg-success/20 text-success`). Rows that would appear in the result set due to *other* selections (forward derivation) go yellow (`bg-warning/20 text-warning`), matching the SyncPanel custom-sync visual language.
- **Per-column search and Select All / Clear** — Each column has a live search input and ghost "All · Clear" buttons with a selected-count badge, making large libraries navigable.
- **`playlist:previewSmartTracks` IPC handler** — New handler (backed by `PlaylistCore.previewSmartTracks`) runs rule resolution without saving and returns `{ count, affectedArtistIds, affectedGenreIds, affectedAlbumIds }`.

### UI

#### Device icons

- **Per-device icons replace the generic green square** — Devices in the Devices panel and Dashboard now render a real icon for iPod Classic, iPod Nano (any generation), and iPod Mini. All other devices (Rockbox-native ports, iriver, iAudio, FiiO, AGPTek, etc.) get one of six generic `rockbox_gen` icons.
- **Distinct-then-cycling assignment** — The first six generic devices each receive a different `rockbox_gen` icon in a fixed shuffled order so two devices never look identical until all six have been used; the seventh onward cycles. The assignment is stable across reloads and remains unchanged when a new device is added.
- **Larger connection-status dot** — The green/red availability indicator on each device card grew from 10 px to 16 px and now sits on the corner of the icon instead of overlapping it, making at-a-glance status much easier to read.

### Code quality

- **Removed dead `SmartPlaylistGenerator` import** — `playlist-core.ts` imported `SmartPlaylistGenerator` but never used it; import removed.

#### Rockbox-native smart playlists (tagnavi)

- **Per-device opt-in flag** — A new "Rockbox smart playlists (tagnavi)" toggle on the device profile (Devices → Edit) switches smart-playlist sync from static `.m3u` snapshots to live, auto-updating Rockbox tagtree entries.
- **`.rockbox/tagnavi_user.config` writer** — Smart playlists translate to a single config file that overrides the firmware default `tagnavi.config`; entries are inlined directly into the main Database menu. Multiple values within a rule type use the `@` "one of" operator with pipe-separated values inside a single quoted string (`tag @ "v1|v2"`, per Rockbox `str_oneof()`); different rule types are joined with `|` (OR) to match the desktop's smart-playlist track query semantics.
- **Sanitisation** — Quotes, control characters, and whitespace in playlist names and rule labels are sanitised before quoting; UTF-8 is passed through unchanged.
- **Sync integration** — When the flag is on, smart playlists no longer produce `.m3u` files; orphan cleanup detects any stale `.m3u` left over from prior syncs and removes them under the existing Orphan Policy. When the flag is off (or the smart-playlist set is empty), any pre-existing `tagnavi_custom.config` is removed so the device does not show stale entries.
- **Schema migration** — `devices.rockbox_smart_playlists` column added with `DEFAULT 0`; existing devices keep the previous behaviour automatically.

#### Star ratings in playlist generation

- **`top_rated` Genius playlist** — New Genius type that selects tracks rated 4+ stars (Rockbox 0–10 scale ≥ 8) directly from the library database. No play history is required — works even before any device log has been ingested. Tracks are ordered by rating descending, then by play count.
- **`top_rated` Smart playlist** — Same 4-star threshold available as a Smart playlist strategy. Tracks are ordered by rating descending with a random tiebreak, and the result set respects the track limit option.
- **Rating flows through the Genius pipeline** — `matchEventsToLibrary` now attaches the `rating` field from the library to every matched play event. The rating propagates through `TrackAggregation` and `aggToTrack` so all Genius algorithms (Most Played, Favorites, Deep Dive, etc.) expose it on `PlaylistTrack`. Library query helpers (`getLibraryTracksByArtist`, `getLibraryTracksByAlbum`) also return rating.
- **Rating in Savant AI context** — Candidate tracks sent to the LLM now include the track's rating (0–10). The system prompt instructs Savant to give extra weight to rated tracks when curating mood playlists.
- **`PlaylistTrack.rating` field** — The shared `PlaylistTrack` type gains an optional `rating?: number | null` field, making rating available to the renderer for any playlist type.

### Testing

- **Genius `top_rated` tests** — Covers: works with empty play history, excludes tracks below 4 stars, excludes unrated tracks, correct descending-rating order, `maxTracks` limit.
- **Rating propagation tests** — Verifies that `matchEventsToLibrary` attaches the correct rating (or `null`) from the library row to matched events.
- **Smart playlist `top_rated` tests** — Covers: type registered, 4-star filter, rating populated on returned tracks, empty result when no rated tracks, `limit` option.
- **Tagnavi writer tests** — Cover single/multiple rules per type, multi-type AND/OR composition, sanitisation of quotes/newlines/control chars, empty-rule and unknown-rule-type handling, header structure, deterministic output.
- **Sync integration tests** — Cover flag off (M3U), flag on (tagnavi only, no M3U for smart), flag toggled off→on (M3U cleanup), flag on with no smart playlists (file deletion), write-if-changed, sanitisation.
- **`playlist-core.test.ts`** — New test suite (10 cases) covering `previewSmartTracks` semantics: single genre, multi-genre OR, multi-artist OR, multi-album OR, genre+artist AND, all three combined, empty intersection → 0, `trackLimit` honored, non-music tracks excluded, affected ID sets populated correctly.
- **`device-icon.test.ts`** — New test suite (11 cases) covering icon resolution: classic/nano/mini specific matches by `modelInternalValue` or `modelName`, distinct rockbox_gen assignment for the first six generic devices, cycling on the seventh, position stability when a new device is added, ordering by id regardless of input order, and null-fallback to a generic icon.

---

## [1.1.3.1] — 2026-04-19

### Documentation

- **Shadow library vs. sync-time transcoding** — Clarified the trade-off between pre-built shadow libraries (transcode once, fast syncs, extra disk space) and on-the-fly transcoding per sync. Both produce the correct codec on the device.
- **Shadow library scope** — Explicitly documented that a shadow library is a file-only mirror; play counts, ratings, and listening history are not stored in or propagated through it. Play counts flow the opposite direction via Rockbox's `playback.log`.
- **Orphan Policy** — Named and explained the "Orphan Policy" setting (Keep / Remove / Prompt) across `sync.md` and `devices.md`, consistent with the UI label.

---

## [1.1.3] — 2026-04-18

### Features

#### Encoder PATH resolution

- **`getEncoderEnv()` utility** — Extracted a shared helper (`src/main/utils/encoder-env.ts`) that augments `process.env` with common encoder binary locations (`/opt/homebrew/bin`, `/opt/homebrew/sbin`, `/usr/local/bin`, `/usr/local/sbin`, `~/.local/bin`, etc.). Electron launched from the macOS GUI does not inherit the user's shell PATH, so `mpcenc`, `ffmpeg`, and `ffprobe` were silently missing for Homebrew installs. All encoder invocations now use this helper.

#### ffprobe metadata fallback

- **Duration / bitrate fallback via ffprobe** — When `music-metadata` returns a zero duration or zero bitrate, the scanner now retries using `ffprobe`. This fixes tracks (e.g. certain ALAC, OPUS, or MPC files) that were stored in the library with `duration = 0` and therefore showed as 0:00 in the UI.
- **Full metadata fallback via ffprobe** — If `music-metadata` throws entirely (e.g. unsupported container), `ffprobe` tag extraction is attempted before falling back to filename-based defaults. Title, artist, album, genre, track number, and disc number are read from format tags.

#### Zero-duration re-scan

- **Tracks with `duration = 0` are always re-scanned** — The library scanner now loads a set of zero-duration track paths at scan start and forces a full re-read for those files even when the mtime has not changed. Previously these tracks were skipped by the mtime cache and never corrected.

#### Dynamic app version

- **Version read from Electron at runtime** — The sidebar version label and Welcome panel no longer hardcode a version string. A new `app:getVersion` IPC handler returns `app.getVersion()` from the main process; the renderer fetches it once on mount. The version will always match `package.json` without requiring manual updates to UI files.

### UI

#### Select dropdown overflow fix

- **Portal-rendered dropdowns** — The custom `Select` component now renders its dropdown via `createPortal` into `document.body` with computed `top`/`left` coordinates, avoiding clipping by `overflow: hidden` ancestors. The dropdown also checks available space below and flips upward when there is not enough room.

### Dependencies

- **follow-redirects 1.16.0** — Patched from 1.15.11.

---

## [1.1.2] — 2026-04-06

### Security

#### Sync path-traversal hardening

- **`customDestinations` containment** — Custom sync destinations that resolve to absolute paths (or escape the device mount point via `..` segments) are now rejected and silently re-routed to the device folder, preventing any file written outside the target device.
- **`getDestinationPath` containment** — The `preserveStructure` destination path is verified to remain under the device folder after resolution; `..`-based escapes fall back to a safe basename copy.

#### IPC error sanitization

- **Error messages no longer leak host paths** — The `safe()` IPC wrapper now strips Unix and Windows absolute paths (e.g. `EACCES: permission denied, open '/Users/pedro/…'`) from error messages before they reach the renderer. Full errors are still logged on the main process.

#### API key never exposed to renderer

- **OpenRouter key masked at the IPC boundary** — `settings:getOpenRouterConfig` now returns a masked key (`••••••••XXXX`) instead of the plaintext secret. `settings:setOpenRouterConfig` detects the mask sentinel and preserves the stored key instead of overwriting it. `settings:testOpenRouter` uses the stored key directly when the renderer passes a masked value.

### Bug fixes

#### Windows

- **Library folders on non–C: drives** — Paths on `D:\`, `E:\`, etc. were incorrectly rejected as outside the allowed directory list. Drive-root matching now uses case-insensitive single-backslash comparisons, consistent with standard Windows paths.

#### Sync

- **Sync completion summary** — `onComplete` now receives accurate `skipped`, `copiedItems`, and per-type `skippedBreakdown` values. The previous closure captured stale React state (always zero) from the effect's initial render.
- **ScanProgressModal restart bug** — A parent re-render that passed a new `folders` array reference (from `.map()`) would re-trigger the scan's `useEffect` and restart an in-progress library scan. Folders are now captured in a ref at scan start and excluded from the dependency array.

#### Dashboard / Library

- **Dashboard "No library configured"** — The Library card now shows "No library configured" when no library folders are set up, instead of displaying a spinning skeleton or zeros.
- **Library store errors cleared on success** — `fetchStats` and `fetchFolders` now clear a stale `error` on a successful load, so the dashboard doesn't display an old failure banner after recovering.

### Performance

- **Stack overflow eliminated in playlist generation** — Six `Math.min(...array)` / `Math.max(...array)` spread calls in `genius-engine.ts` are replaced with `reduce` loops. For users with tens of thousands of playback events per track, the previous code would overflow the call stack.

### UI

- **Sync progress — per-content-type skipped breakdown** — The sync completion card now shows a per-type skipped count (songs, podcasts, audiobooks, artwork, playlists).
- **Library panel layout** — Tighter spacing pushes the track list higher on screen. Cards, filters, tabs, and list rows use reduced padding for a more compact layout.

### Code quality

- **Form validation rejects whitespace-only inputs** — Add Folder, Save Device, and Create Playlist handlers now call `.trim()` before the truthy check, so a name or path that is only spaces is correctly rejected.
- **Path allowlist extracted to testable module** — `pathMatchesAllowedPrefix` moved to `src/main/path-allowlist.ts` with 9 unit tests covering Windows drives (case-insensitive), homedir sub-paths, and POSIX prefixes.
- **Sync test profile DRY** — Three identical 25-field device profile literals in `sync-core.test.ts` replaced with a shared `createDirectCopyDeviceProfile()` helper.

### Dependencies

- **Electron 39.8.5** — Patched from 39.8.4.

## [1.1.1] — 2026-03-18

### Security

#### Path validation hardening

- **Symlink-aware folder validation** — Adding a library or shadow library folder now resolves symlinks before checking the allowlist, closing a bypass where a symlink could point outside allowed directories.
- **Shadow library path check** — Creating a shadow library now validates the destination path against the same allowlist used for library folders.

#### Assistant chat sanitization

- **HTML sanitization in chat** — Assistant chat messages are now sanitized before rendering, preventing any embedded HTML from executing in the app.

#### Device & playlist hardening

- **Stricter device updates** — Only explicitly allowed fields can be updated on a device; unknown fields are silently rejected instead of passed through.
- **Safer playlist rule validation** — Playlist rule validation now uses pre-prepared database queries, improving both performance and safety.
- **Unpredictable temp file names** — Harmonic analysis temp files now use cryptographically random names.

### User-friendly / Dev

#### Case-insensitive library matching

- **Artists, albums, and genres are now case-insensitive** — "R&B" and "r&b", "CASE STUDY 01" and "Case Study 01" are treated as the same entry. Existing duplicates that differ only in casing are automatically merged on first launch. No action needed.

#### Automatic duplicate removal

- **Duplicate tracks cleaned up automatically** — Tracks that appear more than once (same artist, album, and title) are deduplicated. Copies found in Trash or recycled folders are removed in favour of the main library version. Orphaned artists, albums, and genres left behind are cleaned up too.

### Performance

- **Faster library stats** — Library statistics (total size, track counts) are now computed from the database instead of walking every folder on disk, making the Library panel load noticeably faster for large libraries.
- **Non-blocking playlist writes** — Playlist file operations during sync no longer block the app while writing to disk.

### Bug fixes

#### Sync

- **Shadow library tracks no longer re-synced unnecessarily** — When syncing via a shadow library in direct-copy mode, tracks already on the device were sometimes misidentified as missing and re-copied. Fixed.
- **Correct codec mismatch detection with shadow libraries** — Codec mismatch detection now correctly uses the shadow library's codec when comparing against device files, preventing false "codec mismatch" reports.

#### Scanner

- **Removed tracks propagated to shadow libraries reliably** — Previously, shadow library cleanup could miss removed tracks due to a timing issue. Removed tracks are now tracked by ID for reliable propagation.
- **Scan results show removed file count** — The scan completion summary now reports how many files were removed, not just added and skipped.

#### Stability

- **Fixed potential file handle leak during hashing** — File handles are now always closed, even if an error occurs mid-read.
- **Better error diagnostics** — Hash computation and storage failures now log the file path and reason instead of failing silently.

### UI

- **Scan modal shows "Removed" count** — The scan completion summary now has four columns: Processed, Added, Removed, and Skipped.
- **Cleaner scan progress list** — The file-by-file list during scanning no longer flickers with transient "scanning" entries.
- **Scan errors displayed properly** — If a scan fails, the error message is now shown in the modal instead of being swallowed.
- **Smoother progress lists** — Progress lists in scan, sync, and backfill modals no longer glitch when older entries are trimmed.
- **Sync log capped** — The sync conversion log is now limited to 200 entries to prevent memory buildup during long syncs.

### Testing

- **Deduplication tests** — New test suite covering duplicate track removal, including Trash-vs-main-library preference and scan-order independence.
- **Scanner removal & shadow propagation tests** — Integration tests verifying that removed tracks are correctly deleted from the database and propagated to shadow libraries.
- **Sync matching tests** — New tests for direct-copy basename matching and codec-mismatch classification during device sync.

---

## [1.1.0] — 2026-03-17

### Security

#### API key encryption

- **Encrypted API key at rest** — The OpenRouter API key is now encrypted using Electron's `safeStorage` (OS keychain) before writing to the prefs file. Stored as a base64-encoded `_encApiKey` field; decrypted transparently on read. Falls back to plaintext with a console warning if OS encryption is unavailable.

#### Path traversal hardening

- **Real prefix allowlist** — The old path traversal check (`split(sep).includes("..")`) was dead code after `path.resolve()`. Replaced with a platform-aware allowlist that validates resolved paths against the user's home directory, macOS `/Volumes`, Linux `/media`/`/mnt`/`/run/media`, and Windows drive letters A–Z.

#### LLM prompt-injection mitigation

- **Playlist rule ID validation** — When the Music Assistant creates Smart or Genius playlists, every `targetId` returned by the LLM is now validated against the database (`SELECT 1 FROM genres/artists/albums WHERE id = ?`). Invalid or hallucinated IDs are filtered out before the playlist is created.

#### Rate limiting

- **Per-channel LLM rate limiter** — All IPC channels that call OpenRouter (`savant:chat:*`, `savant:playlistChat:*`, `assistant:chat`) are now gated by a sliding-window rate limiter (10 calls per 60 seconds per channel). Exceeding the limit returns an error instead of making the API call.

#### IPC session hygiene

- **Tighter session cap & cleanup** — Chat session cap reduced from 50 to 20. A 5-minute interval timer evicts sessions older than 30 minutes. Prevents unbounded memory growth from abandoned sessions.

### Performance

#### Sync engine

- **Pre-loaded mtimes from DB** — The `sync:start` handler now bulk-loads all `content_hashes` mtimes into a Map before syncing. `analyzeContentType` and `buildLibraryDestMap` check the Map first, falling back to `fs.statSync` only on cache miss. Eliminates thousands of per-track stat calls for unchanged files.
- **Async file I/O in copy workers** — `copyFileToDevice` and `runParallelCopies` converted from synchronous `fs.*Sync` to `fs.promises.*`. The 4 parallel copy workers now perform truly concurrent I/O instead of blocking the event loop.
- **O(1) codec-mismatch dedup** — `name-size-sync.ts` now uses a `Set` alongside the mismatch array, replacing O(n) `.includes()` checks with O(1) `.has()` lookups.

#### Library scanner

- **Mtime-only skip detection** — Removed the secondary hash-based skip check (`shouldScanFile`) that computed a full SHA-256 just to decide whether to re-scan. The mtime check is sufficient; the content hash is now computed once after metadata extraction.
- **Eliminated redundant DB query** — Removed the `loadExistingHashes` query (tracks table) used only by the removed `shouldScanFile`. Removed-file detection now uses a lightweight path-only query against the tracks table.
- **Efficient genre round-robin sampling** — `sampleTracksByGenre` replaced `indexOf`+`splice` on an ID array with a small `activeGenres` array of `[genreId, tracks[]]` entries, avoiding O(n) scans on large track lists.

#### Assistant context caching

- **Library context cache with TTL** — Building assistant context (6+ large queries) is now cached for 5 minutes. Cache is invalidated on library scan completion and playlist create/delete.

### Hardening

#### Database migrations

- **Atomic content-type migration** — `migrateContentTypeAudiobook` (which drops and recreates core tables) is now wrapped in a transaction. `PRAGMA foreign_keys = OFF` stays outside the transaction per SQLite spec; a `try/finally` ensures foreign keys are always re-enabled.
- **Dropped redundant indexes** — Removed explicit indexes on `content_hashes.file_path` and `app_settings.key` — both columns are `UNIQUE NOT NULL`, so SQLite already maintains implicit unique indexes.

#### Type safety

- **Typed IPC filters** — `library:getTracks` filter and `library:addFolder` content type are now typed with union types instead of `as any`.
- **Typed conversion settings** — `perTrackConversion` in `sync-core.ts` changed from `Record<string, Record<string, unknown>>` to `Record<string, ConversionSettings>`, removing an `as any` cast.

#### Network resilience

- **OpenRouter request timeout** — LLM fetch calls now use `AbortSignal.timeout(30_000)`. Catches `TimeoutError`/`AbortError` and throws a clear `"OpenRouter request timed out after 30s"` message instead of hanging indefinitely.

---

## [1.0.5] — 2026-03-16

### User-friendly / Dev

#### MPC (Musepack) tagging

- **APEv2 tag writer overhaul** — Replaced the previous minimal tag writer with a full, spec-compliant implementation. No external native or WASM dependencies (taglib-wasm removed). Pure TypeScript, zero-dependency core.
- **Robust tag handling** — Writes APEv2 with header + items + footer. Strips existing APEv2 and ID3v1 before writing. Detects SV7 vs SV8 from file magic. Atomic writes (tmp file + rename) to avoid corruption.
- **Cover art in MPC files** — When building a shadow library with MPC, cover art from the source album folder (`cover.jpg`, `cover.jpeg`, `cover.png`) is embedded into each MPC file as an APEv2 binary item, in addition to the external copy in the folder.
- **Key validation** — APEv2 keys are validated (2–255 chars, printable ASCII). Typed errors (`MpcFormatError`, `ApeTagError`, `ApeKeyError`) for clearer diagnostics.

#### Shadow libraries

- **Album artwork in shadow libraries** — Builds and propagation now copy album artwork (`cover.jpg`, `cover.jpeg`, `cover.png`) from source library folders into the shadow library, mirroring folder structure. Artwork is copied after a full build and when new tracks are propagated to existing shadow libraries.
- **FOREIGN KEY fix** — Deleting a shadow library no longer fails with "FOREIGN KEY constraint failed" when a device is still using it. Device references are cleared before the shadow library row is removed.
- **Cover copy logging** — When copying album artwork into shadow libraries, the app now logs if an album directory cannot be read or if no cover file is found, so you can tell "path bug" from "no source artwork".
- **Metadata passed to conversion** — Track metadata (title, artist, album, genre, track/disc number) is now passed into the conversion step so that MPC and other codecs that support tag write-back get proper tags in the output files.

#### IPC & diagnostics

- **Handler name in errors** — IPC errors are now logged with the channel name (e.g. `[ipc] shadow:create — FOREIGN KEY constraint failed`), making it easier to see which operation failed.

#### Artwork

- **`.jpeg` support** — Album artwork files with extension `.jpeg` are now recognized in addition to `.jpg` and `.png` for both device sync and shadow library artwork copy.

#### Testing

- **Tagging tests** — Unit tests for APEv2 items, block, strip, and detect; integration round-trip with `music-metadata` to verify written tags are readable.

---

## [1.0.4] — 2026-03-15

### Features

#### Documentation

- **VitePress docs site** — Full documentation at [joaosobral.github.io/ipodrocks-js](https://joaosobral.github.io/ipodrocks-js/). Guide (Getting Started, Installation, Troubleshooting), App Reference, and screenshots.
- **GitHub Pages deployment** — Docs workflow builds and deploys on push to `main` when `ipodrocks-js/docs/**` changes.
- **README link** — README and Welcome panel link to the full documentation.

#### Harmonic Analysis (Essentia)

- **WASM memory fix** — Essentia.js VectorFloat is now explicitly freed after each track. Fixes analysis failing after ~97 tracks due to heap growth.
- **Reusable engine** — Single WASM instance reused across tracks with periodic reset (every 500 tracks).
- **Output suppression** — Module.print/printErr and stdout/stderr suppressed during analysis.

### Bug fixes

- **Backfill progress** — BackfillProgressModal updated for the new Essentia engine lifecycle.

---

## [1.0.3] — 2026-03-14

### Features

#### Harmonic Mixing & Savant AI

- **AI-driven harmonic selection** — Savant playlists now send Camelot key data to the LLM and instruct it to prefer harmonically compatible tracks (Camelot ±1 or same-number A/B swap) for smooth transitions, similar to Apple Genius. The existing post-processing reorder is retained for final polish.
- **Harmonic info banners** — Library panel and Playlist Savant tab now show harmonic coverage stats (key data count, BPM-only count, percentage) with guidance on enabling extraction in Settings.
- **Settings redesign** — Settings panel split into "OpenRouter API" and "Harmonic Analysis" card sections with shadcn-style layout, toggle switches, field descriptions, and BPM-only count display.

#### Library Panel Layout

- **Compact layout** — Library Folders and Shadow Libraries now sit side-by-side in a two-column grid with tighter padding. The harmonic data banner is a slim inline alert instead of a full card. Action buttons (remove, rebuild, delete) appear only on hover. The track list starts much higher on screen.

#### Look & Feel

- **Updated UI across the app** — Panels, modals, buttons, inputs, and forms have been refreshed with a more consistent shadcn-inspired design. Improved spacing, typography, and component styling for a cleaner, more polished experience.

#### Device Check — Codec Mismatch Clarity

- **Clearer metrics** — "Check Device" now shows synced, codec mismatch, to sync, and orphans separately. When device files use a different codec than the profile (e.g. MP3 on device, OPUS profile), they appear as "codec mismatch" instead of "orphans".
- **Explanatory note** — When codec mismatches exist, a note explains that files will be re-encoded to the profile codec on next sync. Applies to any codec-to-codec mismatch (MP3↔OPUS, AAC↔MPC, etc.).

#### Album Artwork Sync

- **Artwork for all sync types** — Album artwork (`*.jpg`, `*.png`) is now copied for both direct copy and transcoding sync, regardless of filename (e.g. `cover.jpg`, `folder.png`).
- **"Not syncing album artwork" option** — New checkbox in the sync menu to skip artwork sync (default: unchecked).

#### Music Assistant (formerly "Assistant")

- **Persistent memory** — The assistant remembers important things you tell it across sessions. Up to 40 pinned memories survive app restarts. Say "always remember my name is Pedro" or "don't forget I love jazz" and it will carry that context every time you open the app.
- **Rolling conversation history** — Keeps the last 100 exchanges as hidden context so the assistant stays informed without cluttering your chat.
- **Create playlists by talking** — Ask the assistant to make a Smart or Genius playlist in plain English. Examples: "Make me a rock playlist with 30 tracks" or "Create a late night favorites playlist from my listening history" — it handles the rest.
- **Smart memory management** — Say "forget about that" or "actually my name is X" to update or remove memories. Pinned memories persist; rolling history is trimmed automatically.

#### Playlists

- **Via Assistant** — Create Smart and Genius playlists directly through the floating chat. The assistant knows your genres, artists, albums, and listening history and builds the playlist instantly.

---

### Bug fixes

- **Backfill reported false success** — Backfill counted tracks with BPM-only as "with key/BPM", but Savant only uses Camelot data. Backfill now only counts tracks where Camelot key was actually extracted.
- **Backfill re-processed already-analyzed tracks** — Tag-based backfill retried BPM-only tracks every run (they'll never have key tags). Essentia backfill sampled from the entire library including tracks that already had Camelot data. Both methods now skip already-processed tracks, so cancelling and re-running only processes what's left.
- **Empty directories after orphan removal** — When removing orphan or codec-mismatch files, empty folders are now cleaned up instead of being left behind.
- **Codec replacement files in wrong folder** — When transcoding to a different codec (e.g. MP3→OPUS), replacement files are now placed in the same folder as the originals instead of creating duplicate folders with slightly different names (e.g. `Album (20th _ Deluxe)` vs `Album (20th - Deluxe)`).
- **Album cover art not copied during sync** — Common cover files (`cover.jpg`, `cover.jpeg`, `folder.jpg`, `front.png`, etc.) in album folders are now copied to the device alongside audio files. Previously, only audio was synced, so album art was missing on the device (e.g. when using Musepack).
- **False "codec mismatch" forcing full resync** — Sync no longer incorrectly reports a codec mismatch and triggers a full resync when the device already has correctly synced files (e.g. MPC). Detection now uses file extensions instead of size ratios.
- **Playlist orphans not detected during sync** — Orphan playlist files (`.m3u`) on the device were only detected when using "Check Device", not during sync. They are now detected on every sync regardless of whether playlists are being written, so you can use the Orphan Policy to remove them.
- **Sync modal stuck when only orphans removed** — When a sync only removed orphan files (no copies), the progress modal stayed on "Waiting for sync..." instead of completing. It now shows a completion summary and the "Close" button.
- **Sync results missing removed count** — The sync results card now correctly shows how many files were removed when using the Orphan Policy.
