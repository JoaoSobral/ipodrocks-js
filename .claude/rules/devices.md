---
paths:
  - "ipodrocks-js/src/main/devices/**"
  - "ipodrocks-js/src/main/sync/**"
  - "ipodrocks-js/src/main/ipc/{common,devices,sync}.ts"
  - "ipodrocks-js/src/server/device*.ts"
  - "ipodrocks-js/src/shared/device*.ts"
  - "ipodrocks-js/src/renderer/device/**"
  - "ipodrocks-js/src/renderer/components/panels/{Device,Sync}Panel.tsx"
  - "ipodrocks-js/tests/e2e/*device*.ts"
---

# Devices and device filesystems

## Hazard: the device filesystem is `DeviceFs`, and a missed one is silent

Every byte a player receives, and every listing read back off it, goes through
`DeviceFs` (`src/main/devices/fs/`). `NodeDeviceFs` is `fs` and nothing more and
is what the desktop uses; web-server mode tunnels the same calls out to the
browser holding the folder. `device.fs` is the only instance a sync should ever
use — it belongs to the device, because "which filesystem is this path on" is a
fact about the device and nothing else.

- **Paths crossing this interface are absolute and in the host's own flavour.**
  They are built exactly as they always were (`path.join(device.mountPath, …)`),
  and a remote implementation converts to device-relative POSIX at the RPC
  boundary where `toMountRelative` already does that job. Forcing POSIX on this
  side would mean threading a path flavour through six containment guards —
  `containUnderFolder`, `resolveResettableFolders`, `toMountRelative`,
  `computeShadowAlbumRelPath`, `findOrphanedAlbumArt` and `sanitizeMountPath` —
  and missing one collapses every destination to `folder/basename`: the whole
  library flattens into `Music/` and the next sync sees every track as missing.
- **A web device's synthetic root is a perfectly ordinary local path**
  (`/ipodrocks-web/<id>`, `C:\ipodrocks-web\<id>`), so a call that missed its
  `DeviceFs` would quietly build that tree on the *server's* disk and report a
  successful sync for a player that got nothing. `NodeDeviceFs` throws on any
  path under that prefix for exactly this reason. Do not relax it.
- **The library side is not a `DeviceFs`.** Source files, the scan cache and
  every temp file an encoder writes stay on plain `fs`; they are on the machine
  running the sync whatever the device is. `findOnDisk` is library-side only and
  stays synchronous. Nothing in `tagging/` is fs-injectable: the APEv2 writer,
  the Musepack `RG` stream-header patch and the M4A `----` append all work on a
  server-local temp file, and `placeConvertedFile()` is the single step that
  puts the finished bytes on the destination.
- **`generateRockboxCover()` takes its target fs as a required first
  parameter, with no default.** It writes for a device *and* for a shadow-library
  root, the two destinations are both just absolute paths, and getting them the
  wrong way round is silent — `cover.jpg` is in `SHADOW_ARTWORK_NAMES`, so the
  shadow prune would then delete whichever copy landed in the wrong tree.
  `copyToDevice`/`copyFileToDevice` take theirs first for the same reason.
- **`cleanEmptyDirectories()` stays synchronous and local; the device gets
  `cleanEmptyDirectoriesOn()`.** Its second caller is `deleteShadowLibrary()`,
  which is synchronous all the way up through `shadow:delete` and Rocksy's
  `shadow_delete`; making it async to serve the device would infect all of that
  to save fifteen duplicated lines.
- **`listTree()` exists so a walk is one call, not a readdir-plus-stat storm.**
  `Device.getTracks`, `getContentStats`, `findOrphanedAlbumArt` and
  `findOrphanPlaylistFiles` all go through it. An `mtimeMs` of `undefined` is
  its marker for a stat that failed, and is *not* the same as `0` —
  `compareLibraries` reads the two differently.

**The Rockbox runtime read and rating write keep a local `fs` path as well as a
`DeviceFs` one** (`rockbox/tagcache-index.ts`, `sync/rating-propagate.ts`), and
that is deliberate rather than leftover — see "The rating engine has two
implementations now" below.

Pinned in `src/__tests__/regressions/device-fs-boundary.test.ts`.

## Hazard: a browser-held device is a second implementation of the device

`transport: "local" | "web"` on a device row decides which `DeviceFs` it gets.
A web device's files live in a folder someone picked in their own browser, and
its `mountPath` is a **synthetic host-flavoured root** — `/ipodrocks-web/<id>`
on POSIX, `C:\ipodrocks-web\<id>` on Windows — that exists on no filesystem.

- **`transport` is set once, by `addDevice`, and is deliberately absent from
  `ALLOWED_UPDATE_FIELDS`.** A `device:update` that flipped it would point an
  in-flight sync at the wrong filesystem: a remote user's library written into
  `/ipodrocks-web/<id>` on the server, or a browser asked for a folder that is
  really a local mount. The column is in `SCHEMA_SQL`; its index is created
  only inside `migrateDeviceTransport()` (the `SCHEMA_SQL` hazard above).
- **The root stays host-flavoured, and only the RPC boundary converts to
  relative POSIX.** Forcing POSIX server-side means threading a path flavour
  through six containment guards, and `containUnderFolder` falling through does
  not error — it returns `folder/basename`, so the whole library flattens into
  `Music/`, the matcher goes ambiguous across thousands of keys and the next
  sync sees every track as missing. Pinned on a simulated win32 host in
  `regressions/device-fs-boundary.test.ts`.
- **A web device with no browser attached gets `DetachedDeviceFs`, which
  throws.** Answering "not found" would be far worse than an error: a mirror
  sync reads an empty device as "every track is missing" and starts copying the
  library, and an orphan sweep reads it as "nothing here to keep".
- **`isDeviceOnline` asks the attachment table, not the filesystem.** A web
  device is connected exactly while a tab holds its handle. This is also what
  gates the podcast scheduler away from a device whose browser is closed.
- **`device:listUsb` returns an empty snapshot to a web client.** The
  enumeration is of the *server's* USB bus: nonsense as UX, and an information
  leak about the host.
- **A second attach of the same device detaches the first.** That is the
  per-device mutex — two tabs holding one iPod would otherwise interleave
  rating patches into a file with no checksum.
- **But a cross-account attach is *refused*, not granted**, or that mutex is a
  takeover primitive rather than a safety property. "The row says
  `transport = 'web'`" is satisfied by every allowlisted identity for every
  web device, so on its own it let a second account announce someone else's
  device id, evict them, and have every later `RemoteDeviceFs` call plus every
  one-shot `/api/device-io` token addressed to *their* browser: the library
  files the sync meant for the real player, and a folder of their choosing
  answering as the device — including the Rockbox index whose ratings
  `ingestDeviceRatings()` merges into the shared library.
  `devices.web_owner_subject` records `"<provider>:<subject>"`, **stamped by
  the `device:add` handler from `event.sessionId`, never from the request
  body**, and is absent from `ALLOWED_UPDATE_FIELDS` for the same reason
  `transport` is — a `device:update` that could write it would be the takeover
  by a shorter route. A **null** owner admits: that is a device registered
  before the column existed, and inventing an owner for one would strand a
  player nobody can reconnect. Pinned in
  `tests/e2e/web-device-ownership.test.ts`, whose load-bearing assertion is
  not the refusal but that **the incumbent still holds the device afterwards**
  — an "evict, then refuse" passes the first and fails the user.
- **A device RPC is addressed to the socket that attached, not to the
  session.** `sendRawToSession()` picks whichever of a session's sockets is
  open first, and a session is a *login*, not a tab: two tabs of one browser
  share one express session and land in one `sockets` set, while only one of
  them holds the directory handle. So the request had a coin-flip chance of
  reaching the tab that answers `EDEVICEDETACHED`, and the sync failed with
  nothing anywhere naming a second tab as the reason. `Attachment.socket`
  holds it, `sendRawToSocket()` uses it, and the detach, the result match and
  the attach verdicts are all scoped the same way — closing one of two tabs
  must not take the other tab's device down with it.

### The four things the File System Access API does not do

- **It has no NFC/NFD forgiveness.** `getDirectoryHandle("Album")` matches one
  exact name; macOS and Windows resolve either form for you and this does not.
  Ask in NFC for a folder stored as NFD and the sync **creates a second
  folder** — and from then on the device holds two for one album, at which point
  `buildDevicePathResolver`'s ambiguity guard plants its `-1` marker and every
  runtime record and rating for that album silently stops matching. That is
  issue #117 arrived at from a new direction. `RemoteDeviceFs` therefore
  implements `findOnDisk` semantics itself: enumerate, NFC-fold, match, and pass
  the name back through **exactly as the browser spelled it**. Folding on the
  way out would put the server's idea of the name into `device_synced_tracks`
  and the matcher would look for a path the device does not have.
- **It cannot set an mtime.** `capabilities.setMtime` is false and
  `copyFileToDevice` skips the stamp; the comparison in `name-size-sync.ts`
  falls back to its size-first path, which it already tries first whenever a
  size is known. `RemoteDeviceFs.setMtime()` **throws** rather than no-opping,
  so a future caller that forgets the capability check finds out immediately
  instead of shipping a sync that re-copies the library every run.
- **`createWritable()` rewrites the file wholesale** through a `<name>.crswap`
  sibling rather than patching in place. So `patch()` passes
  `keepExistingData: true` — without it everything outside the written ranges is
  lost, which on the checksum-less Rockbox index is unrecoverable — and the
  index backup matters *more* here, not less. A tab dying mid-write also leaves
  `.crswap` junk on the device: `Device.getTracks` filters on `AUDIO_EXTENSIONS`
  so it never sees them, but Rockbox will.
- **It cannot read a disk's size.** `navigator.storage.estimate()` is the
  *origin's* quota, and reporting it made a remote iPod read "0.0 GB / 10.0 GB".
  `REMOTE_CAPABILITIES.freeSpace` is false and there is no `freeSpace` RPC any
  more. `Device.getAvailableSpace()` measures used space with one `listTree` of
  the device root, and takes the total from `devices.capacity_gb`: user-entered,
  in the app's GB (1024³), up to 4 decimals (`sanitizeCapacityGb()`). The result
  is tagged with `DiskSpace.source` (`filesystem` / `estimated` / `used-only`),
  and the UI shows no bar and no "free" for `used-only`. Without that, free
  space read as 0 and every remote device rendered red. Pinned in
  `regressions/remote-device-capacity.test.ts` and e2e `web-device-capacity`.

### Hazard: a slow link makes a working sync look hung

Four copies share the link, so on a few MB/s nothing *finishes* for a minute.
`copy` is emitted on completion only, so the modal used to show "0 / N copied, 0%"
over a sync moving data the whole time. The sync's phase lines also went into a
`statusMessages` list that nothing rendered. Now the executor emits
`copy_start` and per-file progress (`bytes.inflight`), `copyMissingTracks()`
announces `total_bytes` for direct copies so the bar follows bytes, and the
Progress box is one feed of log and file lines. `sync:status` carries
`totalBytes`/`inflight` so a re-joining tab sees the same. **A transcode emits
no `total_bytes`**, because its output size is unknown, and the bar falls back
to the count. Pinned in `regressions/sync-progress-inflight.test.ts`,
`sync-progress-modal.test.tsx` and e2e `web-sync-progress`.

### Hazard: an unplugged device reads as ENOENT on every call

An old iPod dropping off USB does not announce itself. Locally every call is
ENOENT, and through a browser every File System Access call throws
`NotFoundError`, which maps to ENOENT. The copy loop used to read each one as
that file's own failure: "8 / 3067 copied" with a ✕ per track and then per
album, in two minutes. `DevicePresence` (`sync/device-presence.ts`) tells the two
apart. After a failure the loop probes the content folder it just created; null
means the device is gone.

- While it waits it records nothing and starts nothing; every worker shares one
  outage promise. It then retries the same file, first deleting a remote
  `.crswap` leftover.
- After `IPODROCKS_UNPLUG_WAIT_MS` (15 min) it throws `DeviceUnpluggedError`
  once, and `sync:start` turns that into a single message with the counts.
- **The probe must be a child folder.** A remote root always stats as a
  directory.
- The copy loop, the convert loop and the artwork loop all use it. **A new loop
  that writes to the device needs the same check**, or it brings the cascade
  back.
- `EDEVICEDETACHED` (tab gone) stays `DeviceGoneError`: a different failure with
  its own grace.
- **Parallel copies.** `devices.max_parallel_copies` (null = default:
  `effectiveParallelCopies()` gives 1 for `web`, 4 for local) feeds the
  `AdaptiveConcurrency` limit, because parallel writes to an iPod's hard drive
  are what make it drop.
- **Spotlight.** `optOutOfSpotlight()` writes `.metadata_never_index` at the
  device root on every sync.
- **The modal.** Its error box is sync-level only. A `copy` event with
  `status: "error"` no longer fills it (it used to show an album path).

Pinned in `regressions/device-unplug-resume.test.ts`, `sync-progress-modal.test.tsx`
and e2e `web-device-unplug`. The e2e simulates the unplug by deleting the OPFS
folder, and includes a control showing that without the probe the sync never
reaches `waitKind: "unplugged"`.

### Hazard: the browser's clock is not the server's

`RemoteDeviceFs` measures `clientNow - serverNow` when the browser attaches and
shifts **every** mtime the device reports into server time. The sync's test for
a lossy transcode is `libMtime <= devMtime + 2500ms`, so a laptop whose clock is
more than 2.5 seconds out re-copies the entire library on every single run —
with no error anywhere and nothing in the log to say why. `stat` and `listTree`
must both apply it; one without the other is worse than neither. Pinned in
`regressions/web-clock-skew.test.ts`, which includes the control showing the
uncorrected reading failing the same comparison.

### The rating engine has two implementations now, on purpose

`tagcache-index.ts` and `rating-propagate.ts` keep their synchronous local
functions *and* gain `…On(deviceFs)` twins, chosen by
`ingestRuntimeDataForDevice()` / `propagateRatingsForDevice()`. The local path
is unchanged because it is the code every rating regression suite drives —
having production call something else would leave the hazards those suites pin
unpinned for the code that actually runs. Everything below the two file reads
is shared pure code (`decodeSnapshotFrom`, `classifyIndexRead`,
`classifySnapshot`, `planRatingProbe`, `planRatingEdits`), so the duplication is
the I/O and nothing else. **A change to how a rating is decided belongs in the
shared half**; if you find yourself editing the same logic twice, it is in the
wrong place.

`backedUp` in `tagcache-index.ts` is now scoped per *sync run*
(`beginIndexBackupRun`), not per process. It used to mean "once per session",
which in a daemon running for weeks silently meant "once ever" — the only
backup anyone had was from the first sync after boot. On a browser-held device
it was worse still: the player can be unplugged, rebuilt and reconnected without
the server process noticing. Found by `tests/e2e/web-device-ratings.test.ts`,
which is also what pins it.

Coverage: `regressions/device-fs-parity.test.ts` (Node and Remote answer
identically, over the *real* browser dispatcher),
`regressions/web-clock-skew.test.ts`, `tests/e2e/web-device-sync.test.ts` and
`tests/e2e/web-device-ratings.test.ts`. The last two attach an **OPFS**
directory — a real `FileSystemDirectoryHandle` with the identical interface — so
every line of the File System Access path runs with no picker. Only
`showDirectoryPicker()` itself is manual-verification, the way the `mpcenc` skip
already is.

## Hazard: a player is on one machine, and the UI is not the guard

Web mode puts the library on the server and the *player* in a browser tab. A
device's `transport` is therefore not a preference but a fact about which
machine the thing is plugged into, and each client can drive exactly one kind:
a `web` ("remote") player exists only while a tab holds its directory handle, a
`local` one is on the sync engine's own host.

Both mismatches used to be expensive. A web client reaching a server-attached
device ran a whole sync against the wrong filesystem; the desktop window
reaching a browser-held one died inside `DetachedDeviceFs` part-way through,
with an error naming the filesystem rather than the reason.

- **`deviceLocalityBlock()` (`src/shared/device-locality.ts`) is the one copy**,
  in `src/shared/` because both sides need the same answer. The renderer greys
  the control out; `blockWrongLocality()` in `ipc/common.ts` refuses the call.
  A disabled button is a courtesy — `sync:start` and `device:check` are the
  guard.
- **`ctx.sessionId` is the whole discriminator.** The web transport sets it,
  Electron IPC does not, so "which client is this" comes from the transport that
  carried the call and never from anything the client can claim.
- **A missing `transport` reads as `local`.** Every row written before the
  column existed. Reading it as remote would lock the desktop app out of its own
  devices on upgrade. Pinned.
- **Listed, not hidden.** A device from the wrong side stays in both lists with
  a line saying why the rest is off. A device that vanishes from the picker
  reads as "iPodRocks lost my iPod".
- **`deviceAdminBlock()` is narrower than the locality rule, and asymmetric on
  purpose.** The desktop app may still *remove* a remote device — somebody has
  to be able to tidy up a browser that is never coming back, and refusing
  strands the row forever. A browser may not edit or remove a server-attached
  one at all: its mount path, USB identity and folder layout are facts about a
  machine the browser cannot see and could never verify. Enforced at
  `device:update` / `device:remove` by `blockWrongAdmin()`. Collapsing the two
  rules into one breaks whichever half you pick.
- **In a browser the Add form has no USB dropdown**, and hiding it beats
  disabling it: that list enumerates the *server's* USB bus, so it rendered as
  an always-empty select above a red "Could not read USB devices on this
  system" — true, and entirely beside the point.
- **The remote device's folder is picked in the Add form**, before the device
  exists, and attached in `handleSaveDevice()` once there is an id to store the
  handle under. `pickDeviceFolder()` must be called straight out of the click:
  Chrome refuses a picker outside a user gesture, and the refusal is
  indistinguishable from the user cancelling.
- **Auto Podcasts is refused on a remote device** (`autoPodcastBlock()`), and
  `getAutoPodcastDeviceIds()` excludes them in SQL. The scheduler is a timer in
  the server process: aimed at a remote device it either does nothing or pushes
  gigabytes through a browser nobody is watching. Turning the flag *off* is
  never refused — a device that should not have had it must be able to give it
  up.
- **`app:openExternal` is refused to a web client, like `dialog:pickFolder`.**
  `shell.openExternal()` opens a URL in the *host's* default browser, in the
  host's own session — so with the desktop app hosting the server, an
  allowlisted guest could aim the owner's browser at services on its loopback
  and LAN that the guest cannot otherwise reach, and pop windows on somebody
  else's desktop at will. The scheme allowlist in `external-url.ts` does not
  help: `http:` is exactly the dangerous one. `openExternal()` in the
  renderer's `api.ts` short-circuits to `window.open(url, "_blank",
  "noopener,noreferrer")` in web mode, so the round trip never happens; the
  handler is the guard. Under the headless daemon `NodeShell.openExternal` is
  already a no-op, so this only ever bit the desktop-hosted deployment —
  which is the supported one.
- **In a browser, `+ Add Device` always adds a remote device.** There is no
  mount path and no Browse button, because `pickFolder()` browses the *server's*
  filesystem: offering it here is what sent a user hunting for their iPod on the
  server's disk.
- **`isWebMode()` must survive bootstrap, and every locality decision rides on
  it.** It was written as `window.api === undefined` — a correct *bootstrap*
  question, which is where `main.tsx` asks it, and false everywhere afterwards
  because `installWebTransport()` **installs** `window.api`. Every other caller
  runs after React mounts, so the entire browser UI believed it was Electron:
  the Devices panel offered a server mount path, labelled itself "Add Device",
  and skipped re-opening folders the browser had already been granted (a Phase 4
  bug nobody had noticed). It now answers from `activeTransport`, which is the
  same fact with no second copy. **A handler test cannot see any of this** —
  every guard was correct and every one of them was being consulted with the
  wrong client. Pinned in `regressions/web-mode-detection.test.ts` and, at the
  level that actually failed, `tests/e2e/web-add-device-form.test.ts`.
- **Browser support is feature-detected, never sniffed.**
  `supportsDirectoryPicker()` tests for `showDirectoryPicker`. A UA allowlist
  would have to name Chrome, Edge, Brave, Vivaldi, Arc, Opera and whatever ships
  next, while still admitting a Firefox fork that spoofs Chrome — and Firefox
  forks (Zen, LibreWolf, Floorp) are exactly the case that turned up in the
  field. The Add Device form says so before the form is filled in, not at the
  picker.

Pinned in `src/__tests__/regressions/device-locality.test.ts` (both directions,
including the Electron one the web project structurally cannot reach) and
`tests/e2e/web-device-locality.test.ts` (over a real daemon, with a control
showing the refusal is not blanket). The *rendered* half —  labels, the absent
mount path, the disabled controls — is `tests/e2e/web-add-device-form.test.ts`,
which exists because three rounds of correct handler fixes never touched the
thing the user was actually looking at.

## Hazard: a hybrid device is two devices to its handlers, and one to the database

A hybrid device (3.2.0) is `transport='local'` + `devices.remote_enabled = 1`:
the real mount and USB identity on the server's machine, *and* a browser folder
under the synthetic `webDeviceRoot(id)`. It is stored as local so nothing
server-side that reads `transport` (podcast scheduler, auto-audiobooks,
`removeDeviceCopy`) changes, and so the `transport` CHECK needs no rebuild.

- **Every handler that operates on a device must look it up with
  `getDeviceForCaller()` (`ipc/common.ts`) — the assistant twin is
  `deviceForCaller()` in `tools.ts`.** Both go through `deviceForClient()`
  (`devices/device-view.ts`), which hands a browser a view with
  `transport: "web"`, `mountPath: webDeviceRoot(id)` and the browser's
  filesystem, and the desktop the local side. Everything below the handler
  already branches on `profile.transport`; a lookup that skips the view hands
  a browser's sync the server's mount and `NodeDeviceFs`.
- **A hybrid device always has a USB identity** — `setConnections()` refuses one
  without, and `updateDevice()` refuses clearing it. `isDeviceOnline()` checks
  the USB unit only when there is one, so without it the local side could be
  whatever is mounted at the path while a browser writes the real player.
- **`remote_enabled` is out of `ALLOWED_UPDATE_FIELDS`**, like `transport`; only
  `device:setConnections` / `device_set_connections` change it, both through
  `setDeviceConnectionsFor()`. From a browser: owner-only, browser side only,
  and the caller becomes `web_owner_subject`. A hybrid device with a **null**
  owner (opened from the desktop) is the server owner's alone — the attach
  handshake and `deviceOwnerBlock()` both say so, unlike a pre-column remote
  device, whose null owner still admits anyone.
- A browser may edit a hybrid device but `device:update` strips `mountPath` and
  `usb*`, and `deviceAdminBlock(…, "remove")` refuses removing it.

Pinned in `regressions/hybrid-device.test.ts` and e2e `hybrid-device` /
`web-hybrid-device` (whose load-bearing assertion is that the server's mount is
still empty after the browser's sync).

## Hazard: a shadow-sourced device must be compared on the *shadow's* size

`remapTrackMapToShadow()` (`ipc/common.ts`) used to copy the library record
whole, `fileSize` included, so a shadow sync, which is a direct copy, took the
**source FLAC's** size as the exact size the device file should have. No
transcode ever matched, and the compare fell back to mtime. A local copy stamps
the mtime, so the desktop never noticed. A browser-held device cannot
(`capabilities.setMtime` is false). So a remote shadow device reported "0 synced,
N to sync, 0 orphans" on every check and re-copied every transcode on every sync.
`getShadowTrackMap()` now returns `{ path, fileSize }` from
`shadow_tracks.file_size`, and the remap writes it into both `fileSize` and
`file_size`. A NULL (a pre-column row) becomes 0, which the compare reads as
"judge by mtime alone".

**An e2e for this must backdate the shadow files.** A shadow built seconds
before the sync is within the mtime fallback's 2.5 s tolerance of the copy, so
the bug hides. `tests/e2e/web-device-shadow-sync.test.ts` sets them a week old,
and without that it passed against the unfixed code.

### The developer log

`IPODROCKS_DEV_LOGS=1` (or the daemon's `--dev-logs`) turns on
`utils/dev-log.ts`: a bounded ring, echoed to stdout, served by
`app:devLog:{status,read,clear}` and Rocksy's `dev_log_read`, and rendered by
`DevConsole`. **All of it is owner-only**: it holds every device's diagnostics
and the server's paths. A guest's `status` says "off" and its `read` is
refused. `logCompareDiagnostics()` (`sync/compare-diagnostics.ts`) runs after
every check and sync compare and says, for a sample of to-sync tracks, whether
each was missing or found and refused, and on what. `RemoteDeviceFs.call()` logs
every failed device RPC, because its readers degrade failures to `[]`/`null`. A
disabled log must cost a branch: pass a function for anything expensive to
format. The `web` Playwright project runs with the flag on, so every web spec
exercises the instrumentation. Pinned in
`regressions/dev-log-diagnostics.test.ts` and e2e `web-dev-log`.

## Hazard: "Delete all" resolves folders that can collapse to the device root

The Sync tab's **Orphan & Reset Policy** (`ExtraTrackPolicy`) gained
`delete-all`, which erases the device's Music, Podcasts and Audiobooks folders
and lets the sync rebuild them (`sync/device-reset.ts`).

- **`resolveResettableFolders()` is the guard and must stay one.**
  `Device.musicFolder` and friends fall back with `?? "Music"`, which does *not*
  catch an **empty string** stored in the profile: `path.join(mount, "")`
  resolves to the mount root, so an empty folder name would turn "clear the
  Music folder" into "erase the device". Only a path strictly inside the mount
  is ever accepted, and the three are deduped in case a profile points two
  content types at one folder.
- **The reset must run before `device.getTracks()`.** `runSync` compares the
  library against the listing read off the device, so a wipe after that listing
  leaves the sync convinced everything is still there — an empty device and a
  "0 synced" report.
- **A stored `remove-all` loads as `remove`, never as `delete-all`**
  (`parseExtraTrackPolicy()` in `sync/device-sync-preferences.ts`). The old
  option swept orphans and unlinked recorded auto-podcast/audiobook files; the
  new one erases folders. Nobody who ticked the old box inherits a wipe.

Related: **`remove` now sweeps every content type.** It used to visit only the
ones this sync had something to copy to (`willRunPodcast` was
`Object.keys(podcastLibraryTracks).length > 0`), so a device full of podcasts
survived "remove orphans" untouched whenever the selection had no podcasts —
silently. The sweep is gated on the policy being an explicit user choice so a
library that came back empty from a failed scan can never be read as "delete
everything".

Pinned in `src/__tests__/regressions/delete-all-path-guard.test.ts`,
`src/__tests__/behaviors/orphan-reset-policy.test.ts` and
`tests/e2e/orphan-reset-policy.test.ts`.
