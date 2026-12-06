# iPodRocks — Claude Notes

## Testing Policy

Every time a feature or functionality is added or changed, the corresponding end-to-end tests **must** be created or updated in the same change. No feature work ships without end-to-end coverage of the new/modified behavior. Prefer E2E tests (Playwright, `npm run test:e2e`) over unit/integration tests.

**`vi.mock` must be written at the top level of its own module.** Vitest hoists
every `vi.mock` to the top of the file it appears in, so one written inside a
function only *looked* scoped — it always applied to the whole file. Vitest 5
(here since Dependabot's `@vitest/mocker` bump) makes writing it there a hard
error that fails the suite at load time, so it took out 43 of them at once. Two
consequences worth keeping:

- `harness/ipc-harness.ts` registers the electron mock at module scope;
  `installElectronMock()` survives as the marker at the top of a test file.
  That is safe only because `harness/index.ts` does **not** re-export it.
- `harness/music-metadata-mock.ts` *is* re-exported from the index, and half the
  suites that import a harness helper want the real parser. So its mock is
  always registered and delegates to the real `parseFile` until
  `installMusicMetadataMock()` flips it. Do not "simplify" that into an
  unconditional mock.

**When CI disagrees with a local run, check the installed version before
anything else** — `node_modules` can sit well behind `package-lock.json`, and
CI's `npm ci` never does. `npm ci` locally reproduces it exactly.

**The e2e suite runs in parallel, except the web project.** The electron
project spreads files across workers (`workers` in `playwright.config.ts`:
every core locally, 2 on CI, `E2E_WORKERS` to override); each launch gets
its own user-data *and* temp directory (`TMPDIR` in `electron-launcher.ts`),
because the app empties machine-wide scratch — the preview player's
transcodes — at startup. A new spec must not touch a fixed path another spec
could use. The web project is pinned to one worker: every web spec drives one
long-lived daemon. **Electron 45 downloads its binary on first
`require("electron")`, not at install**, so `tests/e2e/global-setup.ts` resolves
it once before the workers start — without it, a fresh checkout (every CI run)
has two workers downloading into one `dist/` and fails with `spawn ETXTBSY`. **Never run `npm run dev` or `npm run build` while a suite
runs** — both delete `dist/`, and the failures read as "Built app not found"
or launch timeouts scattered over unrelated specs.

The e2e suite runs the app **hidden**: `tests/e2e/electron-launcher.ts` sets
`IPODROCKS_HEADLESS=1`, which `src/main/index.ts` turns into `show: false` plus
`backgroundThrottling: false` on the `BrowserWindow`, and `app.dock.hide()` on
macOS. Playwright drives the renderer over CDP, so nothing needs the window on
screen — without this a full run is ninety-odd Electron launches stealing focus
for two minutes. **Run `IPODROCKS_HEADLESS=0 npx playwright test <file>` to watch
one happen**, which is the first thing to try when a UI test fails only in CI.
The flag is checked as `=== "1"` and is set nowhere else: an app that never
shows a window is useless to a user, so it must stay opt-in.

## Changelog style

`CHANGELOG.md` entries are practical and concise: one short line per change,
saying what changed and what the user does differently, if anything. No
rhetoric, no backstory, no rationale paragraphs — those belong here or in the
docs.

## AI Assistant (Rocksy) Tool Policy

Every new user-facing action or feature **must** have a corresponding tool in `src/main/assistant/tools.ts` so Rocksy can perform it on the user's behalf. Tool tiers:
- `read` — safe reads, run inline
- `write-safe` — non-destructive mutations, run inline
- `write-destructive` — deletions, syncs, scans, folder changes, **and anything that changes what the outside world can reach** (`web_server_set_enabled`, `web_server_allow_identity`); always require a confirm gate

Also update the system prompt rules in `assistantChat.ts` (`ASSISTANT_SYSTEM_PROMPT`) with an explicit directive so Rocksy calls the new tool instead of saying it can't do something.

**A tool that manages the allowlist is owner-gated, and the tier does not cover
that.** `AiToolContext.sessionId` carries who is asking (undefined over Electron
IPC — the desktop window on the machine holding the database); the ten
`web_server_*` allowlist tools (identities, sessions, access requests, links,
passwords)
call `denyIfNotOwner()` before anything else. See
the hazard below. Every *other* tool is deliberately open to any allowlisted
user: they are a full user of the app by design.

## Known Technical Debt (from simplify/security review, 2026-04-21)

These are confirmed reuse/efficiency issues found during `src/main/` review. Address in a dedicated refactor pass.

| Area | File | Issue |
|---|---|---|
| Reuse | `ipc/devices.ts` + `ipc/sync.ts` | Device track map building (music/podcast/audiobook) repeated 3× |
| Reuse | `library-scanner.ts` / `library-core.ts` | `get-or-create` pattern for artist/album/genre duplicated |
| Efficiency | `library-scanner.ts:641` | `INSERT OR IGNORE` then `SELECT` — reverse to `SELECT` first |
| Efficiency | `metadata-extractor.ts:141` | `parseFile()` called twice per track |
| GitHub Actions | `.github/dependabot.yml` | `package-ecosystem: ""` — Dependabot is disabled |
| GitHub Actions | All workflows | Actions pinned to floating `@vN` tags instead of commit SHAs |
| Audit trail | `sync/rating-merge.ts` | `markRatingsPropagated()` writes no `rating_events` row, so `source='propagate'` (and `'migration'`) are never emitted — nothing can explain where a device-side value came from |
| Reuse | `ipc/ratings.ts:135` + `assistant/tools.ts:440` | Conflict resolution implemented twice; the assistant copy has no `manual` branch and no test coverage |
| Trap | `database.ts` — `migrateContentTypeAudiobook()` | Rebuilds `tracks` from an **explicit column list** that predates the rating columns. Harmless in production (sentinel-gated, and a database old enough to run it has no ratings) but it silently drops any later column, so a test fixture built from bare `SCHEMA_SQL` — no sentinel — loses every rating before the migration under test is reached. Build such fixtures by running `initialize()` once and then stripping the one column back out (see `regressions/rating-version-baseline.test.ts`) |

### From the PR #140 review (2026-09-21)

Everything found in that review was fixed in the same PR except the rows below,
which are real and deliberately deferred.

| Area | File | Issue |
|---|---|---|
| Efficiency | `rockbox/tagcache-index.ts` — `writeRatingOn()` | One `deviceFs.patch()` per rating, and on a browser-held device `createWritable({keepExistingData:true})` rewrites the whole file through a `.crswap` sibling. Propagating 500 ratings is 500 full copies of a multi-megabyte `database_idx.tcd` plus four RPCs each. Batching needs a plan-then-patch shape across `planRatingEdits`/`propagateRatingsToDeviceOn` |
| Containment | `player/media-path.ts` — `isServableMediaPath()` | Its middle arm is an extension test with no containment, so the *only* thing keeping it honest is that nothing mints a token from client input any more — see the hazard above. Bounding it by the library roots, the shadow roots and the audiobooks root would make it a gate in its own right instead of a second opinion |
| Enumeration | `ipc/app.ts` — `app:listDirectory` | Every allowlisted user can walk the server's home directory and mount roots. Deliberate — it is the web folder picker, and library folders genuinely live on the server, gated by the same `validateFolderPath()` as `library:addFolder` — but worth knowing it is a listing oracle for anyone admitted |
| Verification | `server/auth/passport-setup.ts` — `state: true` | The OAuth anti-CSRF nonce is set on all three strategies, and no automated test can reach it: the e2e daemon has no provider configured. Manual-verification, the way `showDirectoryPicker()` and `mpcenc` already are. The same goes for the real link round trip (Settings → Sign-in methods → Connect, then sign in with that provider and land as the same identity), which the regression test drives only with a fake strategy |

### From the PR #116 review (2026-08-22)

All five items found in that review were fixed in the same PR. Kept here as the
reasoning behind the current shape of the code:

| Area | File | Resolution |
|---|---|---|
| Blocking I/O | `library/shadow-library.ts` — `pruneOrphanedFiles()` | Now `async`: walks with `fs/promises` and yields every `PRUNE_YIELD_EVERY` files, so the window keeps painting. Its directory cleanup no longer re-sweeps the whole tree — `removeEmptiedDirs()` climbs only from the directories a deletion actually emptied (same for `deleteOrphanedShadowFiles`, via `removeEmptiedDirsSync`). |
| Data loss | `library/shadow-prune.ts` — `decidePrune()` | Bounded by `isPrunableName()`: the prune only deletes what the shadow builder can write — a transcode, or the `cover.jpg` generated beside it. Anything else survives regardless of its directory, so a shadow library pointed at a folder holding unrelated data cannot destroy it. **Adding a new file kind to the shadow build means adding its name to `SHADOW_ARTWORK_NAMES` or it will never be pruned.** |
| Altitude | `sync/sync-core.ts` | The optional tails collapsed into `LayoutOptions` / `RunOptions` and the per-function `…Options` interfaces that extend them. `runSync` builds one `layout` object and hands the same one to compare, copy and artwork — which is the point: those three passes must agree on where a track lands or every sync re-copies the library. |
| Robustness | `devices/devices-core.ts` | `normalizeUsbIdentity()` throws on a serial with no ids behind it instead of reading it as "clear the binding". Only all-three-absent clears. The dead `usb_*` entries are gone from `FIELD_MAP`/`ALLOWED_UPDATE_FIELDS`; `USB_IDENTITY_KEYS` is the single list the update loop skips. |
| Dead param | `devices/usb-devices.ts` | `refreshUsbSnapshot()` no longer takes `force`. The one caller that must bypass the cache (`device:listUsb`) calls `listUsbDevices()` directly, which a `force` flag could not have achieved anyway — it would still return an in-flight pre-plug enumeration. |

> Note: `src/main/ipc.ts` was split into per-domain modules under `src/main/ipc/` (one `registerXHandlers()` per channel prefix, shared helpers in `ipc/common.ts`). Add new handlers to the matching domain module.

## Security audit, 2026-09-21 — the invariants the fixes restored

A full source audit of the web-server surface. Everything below was
demonstrated against the built `dist/`, fixed, and pinned in
`src/__tests__/regressions/security-audit-hardening.test.ts` and
`regressions/login-lockout-bypasses.test.ts`. The rules, not the bugs, are the
part worth keeping.

- **A media capability may only be minted for a path the *server* derived.**
  `media-route.ts` states this as its own precondition, and `player:prepare`
  was fixed for it once — but `encodePathToUrl()` had a *second* producer.
  `audiobook:subscribe` stored the client's `imageUrl` verbatim and
  `rowToSub()` minted a token for any absolute value, with no `sessionId`, so
  it was honoured for every other logged-in session. `localPathToMediaUrl()`
  now refuses a path outside `getAudiobooksRoot()` and `subscribe()` refuses an
  absolute `imageUrl`. **Check every caller of `encodePathToUrl()` before
  adding one** — the uncontained middle arm of `isServableMediaPath()` means
  the mint site *is* the containment.
- **`librivox_id` is a path component, and `INTEGER` affinity does not coerce
  it.** SQLite stores a non-integer literal as TEXT, so `"../../.."` came back
  a string, `path.join` resolved it out of the audiobooks root and
  `audiobook:unsubscribe` `rmSync`'d it recursively. `assertLibrivoxId()` in
  `audiobooks/audiobook-storage.ts` is the single choke point; a column type is
  not validation.
- **A rate-limit bucket and the lookup it protects must be keyed on one
  value.** The account bucket was chosen with `typeof username === "string"`
  while the account was resolved with `String(username)`, so `["owner"]` named
  a real account and created no bucket for it. And **reserve, don't
  check-then-act**: `checkRateLimit()` + a later `recordFailure()` sat either
  side of an `await` on scrypt, so a concurrent burst all passed. Both login
  paths now reject a non-string username and call `reserveAttempt()`.
- **Locality is not ownership.** `deviceLocalityBlock`/`deviceAdminBlock` ask
  "is this player on my machine", which *every* allowlisted identity satisfies
  for *every* web device. `web_owner_subject` was compared only on the
  `device-attach` handshake, so any account could name another's device id and
  reach `deviceFs.rm(recursive)` in their folder. `blockWrongDeviceOwner()` /
  `deviceOwnerBlock()` (`ipc/common.ts`) now gate `sync:start`,
  `device:update`, `device:remove`, `device:check`, `device:eject` and
  `device:readRuntimeData`. A **null owner still admits** — that is a
  pre-column device, same rule as attach.
- **In a browser, `device:add` always creates a *remote* device.** `transport`
  decides which filesystem every later call uses; a web client registering
  `transport: "local"` with its own mount path is how a host volume reached
  `device:eject`.
- **Every `getHostDialogs()` call site needs `blockWebClientDialog()`.**
  `dialog:pickFolder` and `app:openExternal` always refused a web client;
  `playlist:export` and `podcast:browseDownloadDir` reached the same sink with
  no check, which on the desktop-hosted server puts a modal on the owner's
  screen with an attacker-chosen filename. There are exactly three call sites —
  keep it that way.
- **An assistant tool is a front door, not a convenience.**
  `assistant:confirmAction` runs `getToolByName(action.tool).run(args, ctx)` on
  a client-supplied object, so the tier, the confirm dialog and the system
  prompt are all advisory. `deviceGate()` in `assistant/tools.ts` now applies
  the same locality+ownership checks the channels do. **Any new tool that
  reaches a gated operation must re-apply that gate inside `run()`.**
- **Assistant history is per identity.** `assistant_chat_history` gained
  `identity_subject`; every read, trim, pin and clear is scoped by
  `identity_subject IS ?` (null-safe, and NULL is the desktop app's own).
  Before this, one web user read every other's prompts and
  `assistant:history:clear` erased everybody's. The column is in `SCHEMA_SQL`
  and **its index is created only in `migrateAssistantHistoryIdentity()`** —
  see the `SCHEMA_SQL` hazard below.
- **A URL a client chose goes through `utils/safe-fetch.ts`.** Feed discovery,
  feed preview, `audiobook:setCoverFromUrl` and both downloaders fetched
  anything, followed redirects unrevalidated, and the preview *reflected the
  body back* — an internal-network read primitive from the daemon's position.
  `safeFetch()` allows only http(s), refuses loopback/RFC1918/link-local/ULA,
  and **re-checks every redirect hop**, which is the half that is easy to
  forget. `IPODROCKS_ALLOW_PRIVATE_FETCH=1` (or `setPrivateFetchAllowed()`) is
  the opt-in for someone whose feed really is on their LAN; tests that use a
  loopback fixture set it explicitly.
- **Clamp a device-supplied rating at the parse boundary.**
  `decodeSnapshotFrom()` copied the raw int32 from the `.tcd` record, which on
  a fresh schema tripped the CHECK and rolled back the *whole* sync's rating
  merge (logged "non-fatal"), and on a database upgraded by `migrateRatings()`
  — which omitted the CHECK — became the canonical rating that `writeRating()`
  then refused forever. `sanitizeDeviceRating()` reads out-of-range as unrated;
  `migrateRatings()` now declares the same CHECK a fresh install does.
- **`ipodrocks-server.db` is the authentication store and is now `0600`.** It
  holds the session signing secret, every live sid and every password hash;
  only `secret.key` was ever chmodded. `deploy/ipodrocks-server.service` also
  sets `UMask=0077` and `StateDirectoryMode=0700`.

One thing was **looked at and deliberately left alone**:
`isServableMediaPath()`'s middle arm is still an uncontained extension test,
which is why the mint-site rule above is load-bearing. (The other one — "a
shadow library owns whatever root it is given" — did not survive the
2026-09-28 audit below: a guest aimed the prune at the owner's library folder.)

## Security audit, 2026-09-28 — the rules the fixes added

A second audit of the web surface (28 findings, all fixed on
`security/findings-2026-09-28`). As before, the rules are what to keep.

**Owner-only over the web** (`denyIfNotOwner`, and the Rocksy twin re-applies
it inside `run()`): every `settings:*` setter and `testOpenRouter` (the
OpenRouter getter returns a redacted shape to a guest); `podcast:setSettings`
(download root, Podcast Index keys, scheduler — a no-op save passes quietly
because the Settings card saves every section at once); `shadow:create`,
`shadow:delete`, `shadow:pruneOrphans`; `savant:backfillFeatures` and its
cancel. Anything that *stops* a running job — `sync:cancel`,
`shadow:cancelBuild`, `scan:cancel` — records who started it: a guest stops
only its own, and a bare "cancel all" from a guest means all of *theirs*.

- **`null` is the desktop's identity and a web request must never produce
  it.** Scope per-identity data with `callerSubject(ctx)`
  (`server/auth/sessions.ts`), which throws for a web caller it cannot
  resolve. The session row can vanish between `requireAuth` and the handler
  (the body is read in between); `HandlerContext.subject` carries what the
  route authenticated.
- **A tool that pushes a renderer event sends to `ctx.sender`**, never
  `BrowserWindow.getAllWindows()` — on the desktop-hosted server that is the
  owner's screen. A read-tier tool whose channel gives a web client an empty
  answer (`usb_device_list` / `device:listUsb`) must give the same.
- **A shadow root must own nothing else** (`library/shadow-root-guard.ts`):
  not a library folder or anything above/inside one, not another shadow root,
  userData, the podcast or audiobook roots, nor an allowlisted root itself
  (`$HOME`, `/Volumes`). Realpath'd, case-folded on darwin/win32, and
  re-checked before every destructive operation because pre-fix rows exist —
  an overlapping row can still be deleted, but its files are never touched.
  Listing does no filesystem work: `totalBytes` is `SUM(shadow_tracks.file_size)`.
- **Long jobs hold a slot**: shadow builds per library id with
  `MAX_CONCURRENT_SHADOW_BUILDS`, one library scan, one backfill. A finished
  job releases the slot only if it still holds *its own* controller.
- **The device row is client-writable, so never join its `mount_path` onto
  `fs`.** A web device's root is re-derived with `webDeviceRoot(id)`
  (`updateDevice()` forces it back on every write), device-side deletes go
  through the device's `DeviceFs`, content folders pass
  `sanitizeContentFolder()`, and stored device-relative paths go through
  `containPodcastDevicePath()`. `device:update` cannot switch Auto Podcasts on
  for a remote device.
- **Ids that become path components are asserted where the path is built**:
  `assertPodcastFeedId()` (negative = RSS, legitimate) alongside
  `assertLibrivoxId()`. A client-written column is never read back as a local
  file path — an audiobook cover is an http(s) URL or null, and is copied to a
  device only when it realpaths under `getAudiobooksRoot()`.
- **`safeFetch` connects to the address it checked.** It is `node:http(s)`
  with a pinned `lookup`, not global `fetch()` — switching back reintroduces
  DNS rebinding, and a test stubbing global `fetch` does not intercept it. IPs
  are judged by parsed value (`[::ffff:7f00:1]` is 127.0.0.1); anything outside
  `2000::/3` is refused. Every socket has an idle timeout.
- **Remote bodies are capped in decoded bytes before anything parses them**
  (`readBodyCapped()`, never `res.text()`); feed XML decodes only the five
  predefined entities. Downloads of feed-controlled URLs go through
  `downloadWatchdog()` (throughput window + overall deadline + the caller's
  signal). An enclosure's *bytes* decide what it is (`utils/audio-sniff.ts`),
  and its on-disk extension comes from that table, never the URL.
- **Never hand ffmpeg/ffprobe a bare `-i`**: splice in `ffmpegInputArgs()`
  (`utils/ffmpeg-input.ts` — `-protocol_whitelist file` plus a demuxer
  whitelist with no `hls`/`concat`/`image2`), because ffmpeg picks its demuxer
  from content and a playlist opens other files. A spawned ffmpeg never has an
  unread pipe (`runQuietFfmpeg()` or `runLoggedSubprocess`) and always has a
  kill timeout. Essentia's WASM runs only in `harmonic/essentia-worker.ts`;
  `features_scanned = 2` marks a track Essentia failed on so it is not
  re-sampled.
- **No backtracking-ambiguous regex over untrusted input, and never a RegExp
  built from request input.** Scan forward by hand (`findLinkTags`,
  `parseFfmpegTagDump`) or compare strings (`extractChangelogSection`).
- **Nothing a WebSocket client sends may throw out of the listener** —
  `handleSocketFrame()` drops non-objects and contains handler throws; there
  is no `uncaughtException` handler to catch it.
- **A rate-limit bucket is keyed on something per caller.** The OAuth callback
  counts against the caller's address only; a provider-wide constant at the
  per-account ceiling was a global lockout switch.
- **Validate the allowlist before touching the filesystem.**
  `validateFolderPath()` answers everything outside the roots with the same
  "does not exist" as a missing path; the assistant helper delegates to it.
- **Anything reaching `setInterval` is validated where written and where
  used** — Node runs a NaN or >2^31 ms delay every 1 ms, and prefs persist.
- **Model output never renders elements that fetch on their own**:
  `MarkdownContent` renders `img` as inert text. `img-src https:` stays in the
  CSP for remote podcast/cover art, so it is not a backstop.

Known, not fixed: the ReplayGain tag probe is still a bounded `spawnSync` on
the main thread (linear parse, 5 s, 1 MiB); `shadow:rebuild`/`resumeBuild`
stay open to guests (bounded by the slot cap and the root guard); a device
mount path is not in the shadow-root protected list; the image CSP cannot be
tightened without an image proxy.

Pinned across `src/__tests__/regressions/`: `ssrf-safe-fetch`,
`feed-download-hardening`, `podcast-device-state-hardening`,
`podcast-settings-scheduler`, `web-caller-scope`, `web-guest-assistant-tools`,
`shadow-root-and-build-slots`, `audiobook-cover-containment`,
`ws-frame-containment`, `oauth-callback-lockout`, `sync-cancel-scope`,
`folder-path-oracle`, `markdown-no-image-beacon`, `ffmpeg-untrusted-input`,
`ffmpeg-bounded-children`, `savant-backfill-single-run`; e2e
`web-guest-settings`, `web-podcast-guest`, `web-sync-cancel`.

## Hazard: an index in `SCHEMA_SQL` over a column added by a migration

`db.exec(SCHEMA_SQL)` runs at the top of `AppDatabase.initialize()`, **before any
migration**. On an existing database `CREATE TABLE IF NOT EXISTS` is a no-op, so a
column added by an `ALTER TABLE` migration does not exist yet at that point. A
`CREATE INDEX ... ON t(new_column)` in `SCHEMA_SQL` therefore throws and takes the
whole of `initialize()` — and the app launch — down with it, for every upgrading
user while working perfectly on a fresh install.

This shipped once already (the 2.3.0 `usb_vendor_id` index, see
`src/__tests__/regressions/device-usb-identity-migration.test.ts`) and was nearly
reintroduced by `idx_device_synced_devpath` in 2.3.0-beta. **Put the column in
`SCHEMA_SQL`, but create its index only inside the migration**, immediately after
the `ALTER TABLE`. Add a regression test that builds a database with the column
stripped back out and asserts `initialize()` does not throw.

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

## Hazard: Rockbox has no null rating

Rockbox stores a rating of `0` for a track nobody has rated *and* for one rated
zero — the format has no null. Anything that reads a device rating must decide
which it is from the baseline in `device_track_ratings.last_seen_rating`, never
from the value alone. Reading `0` as an assertion is what made a first sync queue
one conflict per track the user had rated only in iPodRocks, and write `rating =
0` over every unrated track in the library (issue #117).

- `mergeRating()` (`src/main/sync/rating-merge.ts`) treats `deviceVal === 0` with
  no baseline as *no opinion*: never adopted, never a conflict. **`deviceVal ===
  0` against `libraryVal === null` is a noop at *any* baseline** — that guard
  sits above the `baseline === null` arm on purpose. Both sides agree there is no
  rating, so there is nothing to adopt and nothing a conflict could ask (the
  row's `canonical_rating` would be null, leaving the UI to offer "keep 0"
  against "keep nothing"). Without it the divergent branch queued exactly that
  unanswerable conflict, and the "device changed, library didn't" branch wrote 0
  over the null.
- Anything selecting "rated" tracks wants `rating > 0`, not `rating IS NOT NULL`
  — see `generateStarred()`.
- **`detectRebuiltDatabase()` must be called before `ingestDeviceRatings()`, not
  after it.** The merge is not reversible, so a verdict reached afterwards cannot
  protect anything — the old code printed "ratings were skipped" over a merge
  that had already happened. A rebuild is measured as *loss* (tracks this device
  was last seen rating that now read 0), never as the share of zeros: a normal
  library is nearly all zeros and would trip any such test on every sync.
- **A rebuild verdict must also invalidate what Phase 3 believes it already
  pushed.** `computeRatingPropagations()` only re-sends a track when
  `device_track_ratings.last_pushed_rating` disagrees with `tracks.rating` — it
  has no idea the device was just wiped. Left alone, any track pushed *before*
  the rebuild stayed permanently unrepaired: `last_seen_rating` never gets
  refreshed either (Phase 1 ingest is skipped whole on a rebuild verdict), so the
  next sync saw the same wiped device against the same stale baseline — a
  self-sustaining "looks rebuilt" loop with no user action that escaped it
  (issue #117 follow-up: the reporter rebuilt his device on purpose expecting his
  library's ratings to sync back down, and they never did, on any later sync).
  `invalidatePushedRatings()` clears `last_pushed_rating` for the device — so
  Phase 3 re-sends every currently-rated track in the *same* sync — and closes
  any of that device's open `rating_conflicts` as `canonical_wins`, since the
  disputed device value no longer exists to disagree with anything. It
  deliberately leaves `last_seen_rating` alone: once Phase 3 repairs the device
  this sync, the next sync's fresh reading matches it and the verdict clears on
  its own.
- **`detectRebuiltDatabase()` measures only tracks the library still rates**
  (`loadRepairableBaselines()` in `rating-merge.ts` — `rating > 0`, not `IS NOT
  NULL`, since a canonical 0 pushes nothing). `last_seen_rating` is a fact about
  the device and is deliberately never rewritten when the library's own rating
  changes, so un-rating a track in the library — `ratings:setTrackRating(id,
  null)`, or wholesale by scanning with `tagRatingAlwaysWins` on — strands a
  baseline above zero over a null canonical. That track then reads 0 on the
  device forever (there is no "unrated" to push), and counting it as loss made
  the verdict permanently true with no user action that cleared it. Both
  consequences of a verdict — skipping the ingest, and re-pushing to repair the
  device — only ever touch tracks the library rates, so that is the sample.
  **Fix this in the measure, never by clearing `last_seen_rating` at the write
  sites**: dropping the baseline makes the next ingest classify the track
  `first_observation`, and `mergeRating` then adopts the device's surviving
  rating straight back into the library, silently undoing the clear. It would
  also have to be repeated at every present and future path that nulls a rating.

Pinned in `src/__tests__/regressions/rating-zero-and-rebuild.test.ts` and
`tests/e2e/rating-conflicts.test.ts`.

## Hazard: a rating can only reach the device through a `device_track_ratings` row

Issue #138: "a new album was synced without the ratings."

`computeRatingPropagations()` (`sync/rating-merge.ts`) joined `device_track_ratings`,
and for a long time that join was an **INNER** one. The only two things that create a
row in that table are `ingestDeviceRatings()` — which needs the *device* to have
reported the track in its runtime data — and `markRatingsPropagated()`, which needs
the track to already be in the propagation set. A rating on a track the device had
never reported was therefore unreachable: a closed loop with no way in, worst on a
rebuilt device, where the ingest is skipped whole and the rows are not created that
sync either.

- **The join must stay a LEFT join.** Nothing is lost by widening it: "is this track
  on the device" is not that query's job. `propagateRatingsToDevice()` resolves every
  candidate against `runtimeImport.idxIds` — the index positions read off the device
  *this* sync — and a track with no record there is skipped and left unmarked for the
  next sync. Those ids are never cached across runs: a "Database → Initialize now"
  renumbers every entry.
- **Phase 3 lives in `sync/rating-propagate.ts`, not in `ipc/sync.ts`.** It was
  inline, so nothing tested it — `behaviors/rating-writeback.test.ts` re-implemented
  the loop in a local helper and tested *that*. All three of this issue's defects
  lived in the untested copy. Do not move it back.
- **`writeRating()` returns a `RatingWriteResult`, not a boolean.** The boolean
  conflated "the device already holds this value" (success) with "no index" and
  "Rockbox is mid-update" (failure), and the caller marked both as pushed —
  `last_pushed_rating` then matched `tracks.rating`, the query excluded the track,
  and the rating never arrived on any later sync. Only `"written"`/`"unchanged"` may
  be marked.
- **Each track's write is wrapped alone.** A `TcdFormatError` used to escape the loop
  before `markRatingsPropagated()` ran, so a single bad record discarded the
  bookkeeping for every rating written before it.
- **A track copied during this sync cannot get a rating, and the log must say so.**
  Rockbox only learns a file exists when its database is updated, so there is no
  record to write into. `notInDeviceDb` counts them and the sync tells the user to
  run Database → Update now and sync again. This is the reporter's actual symptom;
  silence is what made it look like data loss.
- **That count must mean what it says, which is why Phase 3 takes the sync's own
  selection.** Since the join was widened, `computeRatingPropagations()` offers
  every rated track in the library, so a track missing from `idxIds` is ambiguous:
  on the device and not yet indexed (actionable), or never sent here at all
  (nothing to say). Without the split a 20,000-track library syncing a 500-track
  selection announced "19,500 rating(s) are waiting for the device's database" on
  every sync. **`device_synced_tracks` is the wrong source for this** — only the
  `device:check` handler ever writes it, so on a device the user syncs without
  running a check it is empty and every actionable rating is silently filed as
  "not on this device". `ipc/sync.ts` builds the set from the same maps `runSync`
  copied from, after the shadow remap, which keeps the library track id either way
  (`remapTrackMapToShadow`).
- **Phase 3 is gated on `runtimeImport.state.kind === "ok"`, not on a non-null
  `runtimeImport`.** `readAndIngestRuntimeData()` returns a fully empty result —
  `idxIds` included — for runtime data turned off, no `.rockbox` database, an
  unreadable one, one Rockbox is mid-update, and one that has never recorded a
  play. Those cannot write anything, and running the loop against an empty
  `idxIds` counted every rated track as waiting and handed the user an instruction
  that could not help. Each of those states already prints its own message.

Separately, `ingestDeviceRatings()` hardcoded `ratingVersionAtSync = 0` because
nothing stored `tracks.rating_version` as of the last push. Every rating writer does
`rating_version + 1`, so any track ever rated in-app read as "library changed"
forever, and a later device-only edit took the both-sides-changed branch: a conflict
the user had to answer for a change only they had made, or — one step apart — a
silent `converged` to `Math.max`, i.e. their device edit thrown away.
`device_track_ratings.last_pushed_rating_version` records it now.

- **It is written by `markRatingsPropagated()` and cleared by
  `invalidatePushedRatings()`**, always alongside `last_pushed_rating`: the version
  means nothing without the value it belongs to.
- **`adopt_device` must not write when the adopted value already equals
  `tracks.rating`** — guarded exactly like the `converged` arm beside it, and for
  a sharper reason than tidiness. The commonest adoption of all is the device
  reading back a rating Phase 3 pushed to it last sync: baseline 0, device now 8,
  library already 8. Writing that bumps `rating_version` for a value that did not
  change, and Phase 3 then has nothing to propagate, so nothing refreshes
  `last_pushed_rating_version` — it is left one behind for good, `libraryChanged`
  is permanently true again, and the next device-side edit is a spurious conflict.
  The fix below looked complete for exactly one sync without this.
- **A test for any of this must run two syncs before the device-side edit.** A
  single ingest that establishes the baseline with the same value takes the
  `converged` path, which was always guarded, and hides the whole defect.
- **The migration backfills it** where `last_pushed_rating = tracks.rating`, which is
  exactly "the library has not moved since we pushed". Where they differ it stays
  NULL, and `libBaseAtLastSync !== libraryVal` already carries that answer.

Pinned in `src/__tests__/regressions/rating-propagation-gap.test.ts`,
`src/__tests__/regressions/rating-version-baseline.test.ts` (including the migration
on a database built by the previous release) and
`tests/e2e/rating-propagation-new-album.test.ts`.

## Hazard: a third rating source — the file's own tag — must only ever seed, never fight

Issue #118: a library manager (Swinsian, in the report) can write a star rating
into a file's own tag (ID3 POPM, a Vorbis `RATING` comment, …). iPodRocks reads
that tag during a library scan, via `ratingFromCommonTags()`
(`src/main/library/metadata-extractor.ts`) normalizing music-metadata's
already-format-agnostic `common.rating` (0..1) onto the same 0-10 scale
Rockbox and iPodRocks share. **iPodRocks does not write ratings back to the
file** — the maintainer's stated principle on the issue — so this is a
one-directional seed, not a sync participant:

- `LibraryScanner`'s upsert only ever adopts the tag when the track has no
  rating yet (`rating = CASE WHEN rating IS NULL THEN excluded.rating ELSE
  rating END`). Once a device sync or an in-app edit has an opinion, the file
  tag never gets a second say — unlike the device/library pair, there is no
  3-way merge here, because there is no baseline to merge from.
- **A plain rescan does not reach tracks a prior version of iPodRocks already
  scanned**, because the mtime-skip means their tags are never re-read. Fixed
  the same way issue #113's album-artist tags were: a one-shot backfill
  (`rating-tag-backfill.ts`, sentinel `rating_tag_backfill_done` in
  `app_settings`) that re-reads only the rating tag for currently-unrated
  tracks, run once at the top of every `scanFolder()`.
- No tag convention is special-cased. If a library manager's rating tag
  doesn't match what music-metadata already normalizes, it simply never
  seeds — that is by design, not a bug to chase per-tool.

Pinned in `src/__tests__/regressions/rating-tag-import.test.ts`,
`src/__tests__/regressions/rating-tag-backfill.test.ts`, and
`tests/e2e/rating-tag-import.test.ts`.

**The escape hatch is opt-in and off by default: `RatingPrefs.tagRatingAlwaysWins`**
(`prefs.ts`, Settings → Ratings → "Library tags always win"). With it on, a scan
reverses the rule above on purpose — `rating-tag-overwrite.ts`'s
`overwriteRatingsFromTags()` makes the tag authoritative for every track in the
scanned folder, including *clearing* a rating when the file is untagged, and
closes out any open `rating_conflicts` on a touched track as `canonical_wins`.
This is a deliberate "reset iPodRocks to match my library manager" action, not
a mode meant to stay on: it runs on every scan while enabled, with no sentinel,
and a rating set on a device or in-app survives only until the next scan. It
does not attempt to clear a rating on-device — Rockbox's tagcache has no null
(see the hazard above), so there is nothing today that can push "unrated" out
to a player; only non-null overwrites propagate via the existing
`computeRatingPropagations()`. Rocksy can flip it via `ratings_set_tag_priority`
(`write-safe` — the setting alone changes nothing; the actual overwrite runs
through the already-gated `library_scan`). Pinned in
`src/__tests__/regressions/rating-tag-overwrite.test.ts` and
`src/__tests__/regressions/rating-tag-always-wins.test.ts`.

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

## Key/BPM analysis is the scan's last phase

`runLibraryScan()` (`ipc/library.ts`) ends with `analyzeMissingKeysDuringScan()`
(`ipc/savant.ts`) when *Extract harmonic data* and *Analyze with Essentia.js*
are both on: Essentia over music tracks with `camelot IS NULL` that are not
marked failed (`features_scanned = 2`), capped at `analyzePercent` **of those
tracks**. It must not depend on the file pass — that skips unchanged files, which
is exactly why a rescan used to leave tagless `.m4a` files at no key forever.
It shares `activeBackfill` and `claimEssentiaJob()` with `savant:backfillFeatures`
(still registered, no UI) and is skipped, with a scan warning, when the lossless
check holds Essentia. Pinned in `regressions/scan-essentia-phase` (real worker)
and e2e `harmonic-scan`.

## Rocksy reads the docs through a generated bundle

`app_docs_search` (read tier, any user) searches `assistant/docsCorpus.generated.ts`,
which `scripts/bundle-docs.js` builds from `docs/` (also run by `npm run build`).
**After editing anything under `docs/`, run `npm run bundle-docs`** —
`regressions/app-docs-bundle.test.ts` fails on a stale bundle. `appDocs.ts` stays
the short summary in every system prompt.

## Hazard: APEv2 item flags put the type in bits 1-2, not bits 0-1

Issue #125. `ITEM_TYPE_BINARY` was `1`. In APEv2 **bit 0 is the read-only flag
and bits 1-2 are the value type**, so `1` does not mean "binary" — it means
"read-only UTF-8 **text**". Every spec-conformant reader (MP3tag, foobar2000,
ffmpeg's `APE_TAG_FLAG_IS_BINARY = 1<<1`, Rockbox's `(flags & 0x06) == 0`) then
parsed the cover art as a text value; APEv2 text values are **NUL-separated
multi-values**, so the NUL bytes inside a JPEG exploded one item into thousands
of mostly-empty "Cover Art" values, and Rockbox's bounded tag buffer was
consumed before it reached the `REPLAYGAIN_*` items the writer emitted *after*
the artwork.

The bug was invisible from inside the app because reader and writer shared the
same wrong mask — `reader.ts` decoded with `(flags & 3)` — so the round-trip
test passed. `items.test.ts` actively pinned `flags === 1`, and no test ever
wrote a cover-art item through the real pipeline: the fixture FLAC in
`behaviors/mpc-transcode-tags.test.ts` had no picture and no `cover.jpg` beside
it, so the binary branch never ran. **A round-trip through your own code is not
a format test.** That fixture now ships a real `cover.jpg` for exactly this
reason.

Three rules:

- **`itemTypeFromFlags()` (`apev2/constants.ts`) is the only place the type bits
  are read.** Never mask with `& 3` — that folds the read-only bit into the type.
- **`reader.ts` must keep treating a `cover art (front)` item as binary however
  its flags read.** Every file iPodRocks wrote before the fix says "text" there.
  Without the compat the fixed reader decodes that JPEG into a garbage string in
  `tags.extra`, and anything that then writes the tags back out destroys it.
  Cover art is the only binary key this writer has ever produced, so keying the
  compat on the name is exact.
- **`tagsToItems()` emits `extra` (ReplayGain) before the artwork.** Insurance
  against any reader with a bounded tag buffer; costs nothing to keep.

**There is no in-place repair for files already on disk.** `tagging/mpc/repair.ts`,
`repair-scan.ts`, `ipc/maintenance.ts` (Settings → Maintenance → "Repair Musepack
tags") and Rocksy's `mpc_repair_tags` were all deleted in 2.3.3: re-encoding is the
better answer, and maintaining a second writer that had to reproduce the transcode's
every decision was the expensive half. The remedy for a badly tagged `.mpc` is to
**delete the shadow library including its files and create it again** — see the
shadow-rebuild hazard below for why a plain `shadow:rebuild` cannot do it. Do not
reintroduce a repair pass; fix the transcode and re-encode.

Pinned in `src/__tests__/regressions/mpc-cover-art-item-flags.test.ts` and
`src/__tests__/behaviors/mpc-transcode-tags.test.ts`.

## Hazard: `readSourceApeTags()` is the only producer of ReplayGain

Issue #130. Every ReplayGain value iPodRocks writes — into a `.mpc` **stream
header** via `maybeWriteMpcReplayGainHeader` (#137), into `.m4a` via
`maybeWriteM4aReplayGain`, and into an APEv2 tag for the files whose header
cannot take it — comes from `readSourceApeTags()` in `sync/sync-conversion.ts`,
and from nowhere else. It used to end in a bare `catch { return {}; }`.

The four key names and their parsing live in `tagging/replaygain-keys.ts`, which
imports nothing: `sync/` may import `tagging/` and never the other way round, so
that is the only place both sides can share them from. A Musepack *source* is
topped up from its own header there too, since we no longer leave a tag copy in
one.

**An empty tag set is indistinguishable from a file that has no tags.** When
that catch fired, the transcode silently fell back to the six fields
`trackToConversionMetadata()` carries (title, artist, album, genre, track,
disc) — no year, no album artist, no ReplayGain — and nothing anywhere said so.
`MetadataExtractor.extractMetadata()` reads the same files and has always
logged and fallen back to ffprobe; this one did not. It does now, and the
shadow build log carries a line per track that ends up with no ReplayGain.

- **Two fallbacks, for two different failures.** A parse that *throws* falls
  back to a full external tag read. A parse that *succeeds but maps no
  ReplayGain* gets a top-up for those four keys only — music-metadata maps them
  through fixed per-container tables, so an unusual spelling reads as "this file
  has none". Keep both; they are not the same bug.
- **The probe tries `ffprobe`, then falls back to scraping `ffmpeg -i`.**
  Only ffmpeg is bundled (`getFfmpegPath()`); `ffprobe` is whatever the user
  happens to have installed, so it must never be the only way to read a tag the
  transcode depends on. `getEncoderEnv()` does not add the bundled directory to
  `PATH`, which is why the ffmpeg call resolves an absolute path and the ffprobe
  one does not.
- **`extractReplayGainTags()` must reject non-finite numbers.** music-metadata's
  `toRatio()` splits on a space, so a value written as `-3.38dB` comes back as
  `{ dB: null }` and used to be written out as the literal string `"null dB"`.
  Dropping it lets the ffprobe top-up supply the real value instead.

## Hazard: Musepack ReplayGain lives in the stream header, and that packet is fixed-size

Issue #137. Musepack was the first format with native ReplayGain and it keeps the
values in the **stream header**, not the tag — the SV8 `RG` packet, which the spec
makes mandatory. Rockbox reads only that packet; `read_ape_tags()` runs afterwards
and `parse_replaygain()` never overwrites a value already set, so the `REPLAYGAIN_*`
items are a fallback for other tools and nothing more.

**`mpcenc` reserves the packet and leaves every field zero.** It has no ReplayGain
option, and the encode is fed a tagless WAV by ffmpeg anyway, so every value in
there is one iPodRocks put there. The head of a real 1.30.1 output, which is also
the fixture in `src/__tests__/harness/sv8-mpc.ts`:

```
MPCK | SH size 14 @4 | RG size 12 @18: 01 0000 0000 0000 0000 | EI @30 | SO @37 | AP @45
                       payload @21: version, then title_gain(s16) title_peak(u16)
                                    album_gain(s16) album_peak(u16), big-endian
```

`gain = round((64.82 - dB) * 256)`, `peak = round(20*log10(linear*32768) * 256)` —
Rockbox's `SV8_TO_SV7_CONVERT_GAIN` (6482) and `SV8_TO_SV7_CONVERT_PEAK` (23119)
are the same two constants. **`0` means "not computed"**, so `encodeGain`/`encodePeak`
(`tagging/mpc/replaygain-header.ts`) never return it for a value we hold.

Three rules, all of them from `lib/rbcodec/metadata/mpc.c`:

- **The `RG` packet must sit immediately after `SH`.** `get_musepack_metadata()`
  reads 32 bytes from offset 6 and jumps `SH_size - 2` to find it. So the writer
  **patches in place and never inserts or moves a packet** — a file whose packet is
  anywhere else is refused (`"unsupported"`) and keeps its tag ReplayGain instead.
  Inserting would also break the `SO` packet's absolute seek-table offset, and would
  move the trailing APEv2 block.
- **A gain whose peak decodes to 0 is ignored entirely** (`if (peak != 0)` in
  `set_replaygain_sv8()`). Gain and peak are therefore written as a pair:
  `computeTargetRaws()` gives a gain that arrives without a peak a full-scale one
  (23119) rather than dropping it. Half a pair makes the file look tagged and does
  nothing.
- **The header wins over the tag**, which is what makes dropping the tag copy safe.

Consequences worth keeping:

- **The strip is authorized by a successful header write, never by the attempt.**
  `writeMpcMetadata()` drops the four `REPLAYGAIN_*` items only on
  `"written"`/`"unchanged"`. **SV7 (`MP+`) is deliberately never written** —
  different layout and scale, nothing the app produces — so those files keep their
  tag copy.
- **The patch is nine bytes inside a fixed-size packet**, so the file's length and
  every absolute offset in it are unchanged. Keep it that way: a caller may compute
  the trailing tag block's position before the patch and write it afterwards.
- **A header write changes neither size nor mtime.** So no sync re-copies a file
  because of it — which also means nothing can carry a header fix out to a copy
  already on a device. The only route to that is re-encoding the shadow library
  (delete with files, create again) so the new files differ and the sync copies
  them.

> **Test-coverage note:** music-metadata parses SV8 but skips the `RG` packet
> outright (`MpcSv8Parser.js`: `case 'RG': … ignore`), so there is no library to
> check this against. The fixture is hand-assembled from the bytes above, for the
> same reason `legacy-mpc.ts` is: a round trip through our own code is not a format
> test.

Pinned in `src/__tests__/regressions/mpc-replaygain-header.test.ts` (the codec
against the spec's own examples and Rockbox's integer arithmetic, the refusals, the
in-place patch) and `src/__tests__/behaviors/mpc-transcode-tags.test.ts` (real
mpcenc, including the control that its own `RG` packet is all zeros).

## Decision: nothing embeds album artwork into a Musepack file

Also issue #130. `writeMpcMetadata()` used to embed the source's own picture,
or the folder `cover.jpg` beside it, **at its original resolution** — a
1500x1500 cover inside every single track. It is gone, and it should stay gone:
Rockbox reads album art from the `cover.jpg` that `copyArtworkToShadowLibrary()`
writes beside the audio, already resized to `DEFAULT_COVER_MAX_DIMENSION`
(300px). Embedding a second copy bought nothing.

`tagging/writer.ts` still knows how to serialize a binary item and
`tagging/reader.ts` still resolves a legacy mis-flagged cover back to binary by
name — both are needed to read and repair the files already out there. Only the
population is gone.

`tagging/writer.ts` writes the trailing APEv2 block whole, so nothing depends on
it keeping a particular size any more. Anything that appends past it — an ID3v1
tag — is the writer's problem to preserve, and the one real trap here.

Pinned in `src/__tests__/regressions/replaygain-source-read.test.ts` (real
ffmpeg-made FLACs, with `parseFile` mocked to throw) and
`src/__tests__/behaviors/mpc-transcode-tags.test.ts`.

> **Test-coverage note:** that behaviour suite is the only real FLAC to Musepack
> coverage there is, and it `describe.skipIf`s itself when `mpcenc` is absent —
> which is every CI runner. It now prints why it skipped. Anything that must
> hold on CI needs an assertion that does not need `mpcenc`.

## Hazard: a shadow rebuild never re-opens a file that already exists

Issue #130. Nothing in a build reads a byte of an already-transcoded shadow
file, so a defect in what an *earlier* version of the transcoder wrote survives
every rebuild, every rescan and every "clear scan cache". Two independent skips
stack up:

- `reconcileShadowLibrary()` classifies a file as `verified` when the stored
  `shadow_tracks.file_size`/`mtime` still match the file on disk, and never
  opens it. For MPC it would not open it anyway — `canSkipProbe()`
  (`library/shadow-reconcile.ts`) returns true because `readAudioOnly()` is a
  synchronous whole-file read.
- `_transcodeTrack()` then returns `"skipped"` on a `synced` row plus an
  existing file. It compares nothing else: not the source mtime, not a content
  hash, not the tag. `propagateAddedOrUpdated()` (the post-scan path) goes
  through the same function, which is why clearing the scan cache does not help
  either.

**So a rebuild cannot fix an existing file, and nothing in the app tries to.**
2.3.3 removed the `_verifyShadowTags()` pass that used to run between the
reconcile and the transcode loop, along with the whole of `tagging/mpc/repair.ts`
(see the APEv2 item-flags hazard above). The remedy for a file an older version
wrote badly is to **delete the shadow library with its files**
(`shadow:delete(id, keepFilesOnDisk = false)`, the "delete the files too" option
in the UI, or Rocksy's `shadow_delete({ keepFiles: false })`) and create it
again — the files are gone, so `_transcodeTrack()` re-encodes every one from the
source and the sync copies them out because their size and mtime changed.

Two things to keep in mind:

- **A plain `shadow:rebuild` is not that.** It adopts what is on disk. When
  someone reports that a rescan and a rebuild did not fix their tags, this is
  why, and the answer is delete-with-files, not another rebuild.
- **Tag *content* drift is not handled either.** Editing an album or title tag in
  the library after the transcode never reaches the shadow, for exactly the
  reason above — `docs/app-reference/library.md` used to claim otherwise. Left
  deliberately unfixed; fixing it means either a comparison pass or a forced
  re-encode. The legacy-tag fixture for anything in this area lives in
  `src/__tests__/harness/legacy-mpc.ts`.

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

## Hazard: a handler that takes a path from the client mints capabilities with it

`player:prepare` took the whole `Track` the renderer was holding and used
`track.path` from it. Harmless while the only client was a trusted Electron
renderer on the user's own machine; over the web server that string is remote
input reaching two sinks that do as they are told.

- **`encodePathToUrl()` mints a signed `/api/media/:token` for it.**
  `media-route.ts` re-checks with `isServableMediaPath()`, and that function's
  middle arm is `isAudioFilePath(resolved)` — **an extension test with no
  containment at all**, because the library genuinely lives wherever the user
  pointed it. So any file on the server ending `.mp3`, `.flac`, `.m4a`… was
  readable by anyone on the allowlist, and probeable for existence everywhere
  else. The route's own comment states the precondition this broke: "the token
  alone would be enough only for as long as nobody ever mints one from a path
  that came in over IPC."
- **`ffmpeg -i <path>` on the transcode branch**, which an attacker selects for
  free with `forceTranscode: true`. ffmpeg resolves a top-level `-i` as a *URL*
  with no protocol allowlist — `http:`, `tcp:`, `concat:`, `data:` — so that
  argument was server-side request forgery from the daemon's network position.

**`ipc/player.ts` now takes the track id and reads `path` and `codec` off the
row** (joined through `codecs`, like `LibraryCore.getTracks()`), and
`prepareTrack` takes `PlayableSource = Pick<Track, "path" | "codec">` so the
narrowing is visible at the type level. The rest of the `Track` a client sends
is display data the player never used.

The general rule, because this is not the only handler shaped like it:
**anything that mints a capability — a media token, a device-io token, an
encoder argument — takes an id and resolves it server-side.** Check the other
callers of `encodePathToUrl()` before adding one: today they are this handler,
the transcode's own temp file, and the audiobook cover path, and the last two
are server-derived. Pinned in `tests/e2e/web-media.test.ts`, including the
control that a path smuggled in beside a *valid* id is ignored rather than
honoured.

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

## Hazard: one global is one client

`ipc/sync.ts` keys its abort controllers by device (`activeSyncAborts:
Map<deviceId, AbortController>`) because a single module-level controller is
correct for exactly one window and one player: a second `sync:start` overwrote
the first's, a cancel then stopped the wrong sync, and `isSyncActive()` — which
`device:eject` uses to refuse unmounting under a running copy — answered about
whichever sync started last. `sync:cancel` takes an optional device id; without
one it cancels every running sync, which is what the renderer has always meant.
Pinned in `src/__tests__/behaviors/device-sync.test.ts`.

The same shape is still unfixed elsewhere and each one is a bug the moment a
second client exists: `tagcache-index.ts`'s `backedUp`, `ipc/savant.ts`'s
session maps (keyed on a **client-supplied** id, so one user can pass another's),
`usb-devices.ts` (would report the *server's* USB devices to a remote client),
`podcast-scheduler.ts`'s timers (would auto-sync to a web device whose browser
is closed) and `openRouterClient`'s rate-limit map.

## Hazard: a sandboxed preload cannot `require` one of our own files

`BrowserWindow` runs with `sandbox: true`. A sandboxed preload's `require` is a
polyfill that resolves a short allowlist of Electron and Node built-ins and
**nothing else** — a relative import of our own source throws at load time.

So the moment `preload.ts` imported `src/shared/ipc-channels.ts` (which exists so
the channel allowlist has exactly one copy, shared with the web server's
`/api/invoke` gate), the preload died, `contextBridge.exposeInMainWorld` never
ran, and `window.api` was undefined in every renderer. The visible symptom names
neither the preload nor the import: the renderer's bootstrap falls through to
`isWebMode()`, tries the HTTP transport against a `file://` origin, and the
window renders **"iPodRocks could not start — Failed to fetch"**. Every UI e2e
test failed at once; `smoke.test.ts` did not, which is worth knowing.

- **`scripts/bundle-preload.js` (esbuild) produces what Electron loads.** It runs
  after `tsc` in `build` and in parallel with it under `dev:main`.
- **It emits `preload.bundle.js`, not `preload.js`.** `tsc` also emits a
  `preload.js` from the same source; two tools writing one path makes the winner
  depend on their order, which under `--watch` is a coin flip. The separate name
  keeps tsc typechecking the file — its output is simply unused — and leaves one
  writer for the file `src/main/index.ts` points at.
- **`electron` stays `external`**; that one the sandbox polyfill does resolve.
- Anything else the preload ever imports is inlined for free. Do not "simplify"
  this back to a plain `tsc` output, and do not fix a future version of this
  failure by relaxing `sandbox`.

## Hazard: `playwright.config.ts` is re-imported inside every worker

The `web` Playwright project boots the real daemon against a scratch
`IPODROCKS_DATA_DIR`, which the config wipes so each run starts from an
unclaimed server. Playwright re-imports the config module **in every worker
process**, so an unguarded `fs.rmSync` there deletes the data directory out from
under the running daemon mid-run. It surfaced as `SqliteError: unable to open
database file` thrown from the test harness — nowhere near its cause.

The wipe is guarded on `process.env.TEST_WORKER_INDEX === undefined`, which is
set only in workers. Any other one-time side effect added to that file needs the
same guard, or a `globalSetup`.

## Hazard: a rendered e2e spec meets every modal the app raises by itself

`tests/e2e/web-add-device-form.test.ts` timed out on CI and passed everywhere a
developer ran it. The click it was waiting on was on a perfectly visible,
enabled, stable button — behind `MpcUnavailableModal`'s backdrop.

`DevicePanel` raises that modal on its own the moment the codec configs and the
mpcenc probe have both answered and the "don't remind me" preference reads
false. A CI runner has no `musepack-tools`, so the modal is always up there; a
Mac with Homebrew's `musepack` never sees it. `Modal` renders a
`fixed inset-0 z-50` backdrop, which swallows every click on the panel behind
it, and the spec is `mode: "serial"` — so the first click failing took the
whole file with it and the run read "1 failed, 5 skipped" with nothing naming a
modal.

- **Turn the preference off, do not dismiss the modal.** The modal arrives
  after two independent IPC round trips, so "close it if it is there" races it.
  `setMpcReminderDisabled()` in `web-harness.ts` is the deterministic lever, and
  it returns the previous value so an `afterAll` can put it back — the `web`
  project runs every spec against one long-lived daemon.
- **This generalizes.** Any spec that *renders* a panel rather than driving
  `/api/invoke` inherits whatever that panel decides to pop: the scan-progress
  modal while a shared-daemon scan is still running, the update-available
  modal, a rating-conflicts prompt. A handler test cannot see any of it.
- The product behaviour is correct and was not changed. In web mode the mpcenc
  probe is the *server's*, which is the right answer — shadow libraries are
  built there.

## The web server (`src/server/`)

Phase 2 of the web-server plan. The server owns no application logic: it looks
handlers up in `host/bridge.ts`, the same registry `attachElectronTransport()`
attaches to, so the desktop window and a remote browser run against one set of
handlers and one database. Adding an IPC domain gives the web the same channels
for free — provided its prefix is in `src/shared/ipc-channels.ts`.

- **`ALLOWED_CHANNEL_PREFIXES` is shared by the preload and `/api/invoke`.** One
  list, in `src/shared/`, because a second copy drifts the first time a domain is
  added and the symptom is "works on the desktop, 403s over the web".
- **`PUSH_CHANNELS` is a closed set**, unlike Electron IPC where `ipcRenderer.on`
  accepts anything. A server fans frames out to *sessions*, so a client must not
  be able to name a channel and receive another user's frames.
- **OAuth identifies; `authorizeIdentity()` admits.** A successful Google login
  is not authorization — the allowlist is, and the first identity binds against a
  one-time claim token printed to the server log. Identities are matched on the
  provider's `subject`, never the email, which users can change. Pinned in
  `src/__tests__/regressions/web-identity-allowlist.test.ts`.
- **A link is a login method for an existing identity; it never creates or
  promotes one.** `server_identity_links` maps another provider account onto a
  `server_identities` row, and a login through it puts *that row's* id in the
  session. Owner status, `callerSubject()` data scope and session revocation
  all follow unchanged. A link is created only by the callback, only while
  `req.session.pendingLink` (set by `POST /api/auth/link/:provider`, 10 min)
  names the identity the session is *still* signed in as. The `state: true`
  nonce is what stops an attacker from handing a signed-in victim a callback
  that would link the *attacker's* account to the victim's identity. One
  provider account is one identity *or* one link, never both:
  `allowProviderIdentity()` is the only way to admit a provider account and
  refuses a linked one. Self-service links live on `/api/auth/links` because
  every `server:*` channel is owner-only.
- **Access requests admit nobody.** A refused provider login on an owned
  server is recorded in `server_access_requests`, which is pruned on every
  write (50 newest, 30 days), because anyone with a Google account can add a
  row. Approval goes through `allowProviderIdentity()`, so it is never an owner.
  The display name is attacker-chosen; the UI always shows the provider, the
  email and its verified flag beside it. Pinned in
  `src/__tests__/regressions/web-linked-logins.test.ts` and
  `tests/e2e/web-linked-logins.test.ts`.
- **The provider list is `src/shared/auth-providers.ts`.** Config, passport
  (a factory table typed over `OAuthProvider`), the status route, the allowlist
  routes, IPC, Rocksy's enum and the login labels all read it. Adding a provider
  means adding it there and to `STRATEGIES` in `passport-setup.ts`; the compiler
  catches a missing strategy.
- **The session cookie is `SameSite=Lax`, not `Strict`.** Strict withholds the
  cookie on the cross-site navigation the provider performs on its way back to
  `/api/auth/<provider>/callback`, so every social login fails.
- **`trust proxy` is set only to configured addresses.** Left at `true`, a direct
  client forges `X-Forwarded-For` and walks past the rate limiter, which keys on
  `req.ip`. The limiter's two buckets have different ceilings on purpose: ten per
  account, sixty per address, because everyone in a household shares an address
  and behind an unconfigured proxy *every* request does.
- **An absent `Origin` on the WebSocket upgrade is refused**, not read as
  same-origin. Browsers always send one; accepting its absence is the usual way
  CSWSH protection is lost.
- **Media URLs are HMAC-signed tokens, checked *and* re-validated against
  `isServableMediaPath()`** — the same function the `media://` handler calls. The
  signature stops a forged URL; the path check stops a genuine token from ever
  having been mintable for something that is not media. A token minted for a
  session is honoured only for that session, because `getPlayerTempDir()` is one
  directory for the whole server.
- **`player-source.ts` keys in-flight transcodes by session.** They were two
  module-level variables: correct for one window, and "the second person to press
  play kills the first person's ffmpeg" for a server.
- **The served `index.html` gets the CSP as a header and a `<base href="/">`.**
  The baked-in `<meta>` policy names the `media:` scheme and has no
  `connect-src`, so it cannot be reused; and Vite's `base: "./"` (which the
  desktop `file://` load needs) makes every asset reference relative, which the
  SPA fallback would break on any path but `/`.
- **The Node host's `userData()` creates its directory.** Electron's
  `app.getPath("userData")` does, and `database.ts` and `prefs.ts` have always
  relied on it; without it a daemon pointed at a fresh `IPODROCKS_DATA_DIR` died
  in `registerIpcHandlers()`.
- **`pickFolder()` gains a fallback at the api layer, not in the panels.** On a
  host with no native dialogs it opens `ServerFolderPicker`, which browses the
  *server's* filesystem through `app:listDirectory` (gated by the same
  `validateFolderPath()` as `library:addFolder`). The three existing call sites
  are unchanged — that is the test. It is **not** the device picker, which is the
  browser's own `showDirectoryPicker()` in Phase 4 and answers the opposite
  question.
- Deployment shape (port, bind, public URL, proxies, TLS) lives in prefs so the
  Settings card can write it. **Third-party OAuth client secrets are
  environment-only**, deliberately: they do not belong in a file the app
  rewrites, and an `_enc*` blob written by Electron's `safeStorage` is
  unreadable to the daemon anyway.

E2E lives in `tests/e2e/web-{auth,parity,media,identities}.test.ts`, run by the
`web` Playwright project (the `electron` project is unchanged and still launches
the app per test). The web project needs a Chromium download — `npx playwright
install chromium` — which the Electron-only suite never did. **CI has to do it
too**: `.github/workflows/ci.yml` ran `playwright install-deps`, which installs
the OS libraries a browser needs and *no browser*, so every `web` spec failed
with "Executable doesn't exist at …/chrome-headless-shell" while the `electron`
project — which launches the app's own bundled Electron — passed beside them.
The step is `playwright install --with-deps chromium`, which does both jobs so
the two cannot drift apart again. **Every spec runs
against one long-lived daemon**, so a spec that changes server state (an added
account, a revoked session) has to put it back.

## The two coarse guards in front of `/api` (from the PR #140 CodeQL review)

CodeQL raised `js/missing-token-validation` against the session cookie and
eleven `js/missing-rate-limiting` alerts against every route that does work.
Neither was a hole on its own — `SameSite=Lax` withholds the cookie from a
cross-site POST, and every flagged route sits behind `requireAuth` — but
"the cookie policy happens to save us" is not a guard anyone can point at, and
a counter that only counts *failed logins* says nothing about a client asking
for legitimate things as fast as it can. Both are now explicit.

- **`origin-guard.ts` refuses a state-changing `/api` request whose origin we
  do not serve**, mounted on `/api` before any route so nothing added later can
  be forgotten. `originAllowed()` is the same function the WebSocket upgrade
  has always used and `allowedOriginsFor(config)` is computed once and handed
  to both, so the two cannot disagree about what this server is called.
  - **Safe methods are exempt, and that is load-bearing.**
    `GET /api/auth/<provider>/callback` is a top-level navigation the provider
    performs; it is cross-site by construction and guarding it breaks every
    social login.
  - **An absent `Origin` is admitted here and refused on the WebSocket.** CSRF
    needs a browser and a browser always sends `Origin` on a POST, so a request
    without one is not a forgery — it is `curl`, a script, or the e2e harness.
    The WebSocket can afford the stricter rule because its only real client
    *is* a browser.
  - `Sec-Fetch-Site` is believed first when present: a page cannot set it.
    `same-site` is refused along with `cross-site` — a sibling subdomain is not
    us, and on a LAN install it is quite possibly somebody else's box.
- **`rate-limits.ts` is a flood ceiling, not the brute-force protection.** That
  is still `auth/rate-limit.ts`, whose two SQLite buckets survive a restart and
  lock out for fifteen minutes. The two are complementary; neither replaces the
  other. `/api/auth` gets 600 per fifteen minutes (a household shares one
  address behind NAT), `/api/auth/identities` 120, `/api/invoke` and
  `/api/media` 2000 per *minute* — a panel load fires dozens of channels and a
  seek fires a Range request per jump.
- **`/api/device-io` is deliberately unlimited**, and
  `deviceIoIsDeliberatelyUnlimited` exists so a reader finds the reasoning
  instead of an oversight: a sync is one request per file, so copying a
  twenty-thousand-track library is tens of thousands of requests as fast as the
  wire allows. Any ceiling low enough to be protection stops a library copying.
  CodeQL's four alerts on it are false positives and were dismissed as such on
  2026-09-22 (alerts #21-#24), with that reasoning recorded on each. A rescan
  that raises them again is the same finding, not a new one.

Pinned in `src/__tests__/regressions/request-guards.test.ts` (the origin matrix,
which is mostly header combinations no browser will produce to order, plus the
limiter actually answering 429) and `tests/e2e/web-request-guards.test.ts` (both
guards mounted, over a real daemon — including the control that `/api/device-io`
carries no `RateLimit` header while `/api/invoke` does).

CodeQL does not recognize either guard — it looks for `csurf`-shaped token
middleware and for an `express-rate-limit` handler on the route itself — so
`js/missing-token-validation` against the session cookie (alert #12) is
dismissed as a false positive too. **Neither dismissal is a licence to drop the
guard it names.** If `requireSameOrigin` ever stops being mounted ahead of every
`/api` route, or the cookie ever loses `SameSite=Lax`, the alert becomes true
and nothing will re-raise it.

## Hazard: the link between the server and a browser drops, and that is normal

Over a Cloudflare Tunnel, a socket drop, a stalled transfer and a request cut at
~100 s (HTTP 524) are routine. Each one used to end a remote sync. The pieces
that now absorb them, and the rule each one depends on:

- **No request is held open for a handler's lifetime.** `invoke-route.ts` races
  every handler against `invokeDeferMs()` (20 s; the e2e daemon uses 1 s, so the
  whole `web` suite runs through it) and answers `202 { pending }`. The outcome
  is long-polled from `GET /api/invoke/result/:id`. Jobs live in
  `invoke-jobs.ts`, **keyed on `(sessionId, X-Request-Id)` and never on the id
  alone**: the id is client-chosen. A repeated id joins the running call, which
  is the only reason `web-transport.ts` may retry `device:add` or `sync:start`
  after a lost response. **It must never retry under a new id.**
- **Push frames carry a per-session `seq` and are replayed.** `events.ts` keeps
  a bounded buffer per session (2000 frames / 5 min). A reconnecting socket gets
  no live pushes until it sends `resume { epoch, lastSeq }` (or 3 s pass), so a
  live frame can never overtake the replay. Another epoch, or history no longer
  held, gets `resync`, and listeners re-read state (`sync:status`).
  **`senderFor().isDestroyed()` means "session gone", not "no socket right
  now"**: every handler checks it before pushing, and the old meaning dropped
  exactly the outage's frames before they reached the buffer.
- **A device's link outlives its socket.** `device-session.ts` registers one
  transport per device, which resolves the live attachment on every call. A
  socket close *suspends* the link for `DEVICE_RECONNECT_GRACE_MS` (2 min), and
  calls wait instead of failing. Re-attaching from the same login with
  `resumed: true` (the same tab, worker intact; `DeviceClient.reannounce()`)
  inherits the calls in flight. Anything else fails them *retryably*, and
  `RETRYABLE_DEVICE_VERBS` re-sends them. **`patch` is not retryable**; its
  caller already leaves a failed rating for the next sync. **A suspended link
  can be resumed only by the identity that held it.** Otherwise a null-owner
  device could be picked up mid-sync by anyone.
  - `reannounce()` must send its attach frame *synchronously*. The transport
    flushes queued RPC replies straight after its reopen listeners return, and
    the server can match them only once the attach has named the new socket.
- **Transfers time out on progress, not on length.** `pull`/`push` use
  `DEVICE_TRANSFER_IDLE_MS`, re-armed by every `device-rpc-progress` frame.
  Those frames are also the sync's byte counter. They are not replayed, so a
  finished copy tops its bytes up to the source size itself.
- **The sync retries only link failures** (`transient-retry.ts`:
  `ETIMEDOUT`, `ECONNRESET`, `EPIPE`, `EIO` starting "Transfer failed").
  `EDEVICEDETACHED` is **not** transient there. By then the transport has
  already waited out the grace, so the copy loop throws `DeviceGoneError`
  instead of recording one error per remaining file. On an `overNetwork` device
  the worker count is AIMD.
- **Deletes are bulk.** `DeviceFs.rmMany()` is one RPC per 500 paths, answering
  per path (`ENOENT` and `ENOTEMPTY` are results, not throws). The orphan sweep
  takes sizes from the listing it already has. `removeEmptiedDirsOn()` climbs
  only from what was removed, one depth level per call.
  - A local "Delete all" renames each folder to `.ipodrocks-trash-*` at the
    mount root and deletes it in the background. `sync:start` awaits that
    before reporting done, and the next reset sweeps stale trash.
  - A remote "Delete all" is chunked, because a single recursive `removeEntry`
    had to finish inside the RPC timeout.

Pinned in `regressions/invoke-deferred-results`, `ws-event-replay`,
`device-reconnect-grace`, `sync-link-resilience` and `device-fs-parity`, and in
e2e `web-sync-resilience` (a real socket drop and a real reload mid-sync),
`web-connection-resilience`, `web-device-sync` (remote delete-all) and
`orphan-reset-policy` (local delete-all leaves no trash).

## Hazard: library sharing is a second trust boundary, server to server

`src/server/federation/` (sharer) and `src/main/remote-library/` (recipient)
let one iPodRocks server share folders/playlists with another. Web server only.
A share is a **capability for a server, never an account**: it opens only
`/api/federation/*` (pair, info, catalog, media), mounted outside `requireAuth`,
and nothing there reaches `/api/invoke`, IPC or Rocksy.

- **Auth is Ed25519 both ways.** The single-use invite binds the recipient's
  public key to the share; every later request is signed over method, path
  (`req.originalUrl`), share id, timestamp and nonce (±5 min, nonce consumed
  only *after* the signature verifies). The sharer **countersigns every
  authenticated answer** over the request's nonce, **the status and the JSON
  body's digest** (`countersignOnWrite` attaches it as the head is written,
  `signedJson` sets the digest), and the recipient refuses any response
  without it — that, not TLS, is what stops a re-pointed hostname. A
  signature over the nonce alone let a relay keep the header and rewrite a
  200 into a 410, and a 410 purges every offline copy. A media body is a
  stream and is not digested; a download is checked against the catalogue's
  SHA-256 instead.
- **A recipient signs with a key per pairing, never the server key**
  (`generatePairingKey`, stored in `federation_peer_secrets` beside the
  Cloudflare tokens). The signed string names no sharer, so one key bound at
  two sharers let either replay a request to the other and read its share.
  The server key pair in `server_settings` is the *sharer's* countersigning
  identity only. A row with no pairing key (paired before this) falls back to
  the server key.
- **An unsigned answer is classified, never believed.** A tunnel's
  502/524/530 and the sharer's own flood limiter (mounted before
  `authenticate()`) carry no signature. `PeerClient` reads 5xx as
  `unreachable` and 429 as `busy`, so the library goes `offline`; only an
  unsigned answer of another kind is `unverified`. An unsigned 404 beside a
  `Date` header more than ~5 minutes out is reported as clock skew.
- **Pairing stores before it proves.** `/pair` spends the invite, so
  `addRemoteLibraryFor` inserts the row as soon as it answers and lets the
  first refresh be the proof; a failure there leaves a library marked with
  the reason, which ⟳ retries. It also refuses an invite for a library it
  already has *before* sending it.
- **Every pre-signature failure is the same 404** — no route, bad signature,
  unknown share, stale clock, replay. A revoked share answers 410, but only to
  its own key. Keep it that way: a distinct answer is an oracle.
- **Ids, never paths.** A peer sees per-share random refs, never `tracks.id`,
  and relative paths. Scope is re-resolved on **every** request
  (`trackInScope`), so leaving a shared playlist closes a track immediately.
- **A friend's tracks are never re-shared.** Every scope query excludes
  whatever sits under `remoteCacheBase()` (`notRemoteCache()` in `shares.ts`),
  including via a playlist. **By path, never by folder id**: a track's
  `library_folder_id` is whatever folder last scanned it. For the same reason
  `library:addFolder` refuses anything overlapping the cache
  (`remoteCacheOverlapError`), and `runLibraryScan()` admits only an existing
  managed folder, never a subfolder of one.
- **A share in use cannot be deleted, only revoked** (`deleteShare`): a
  deleted share answers the anonymous 404, not the signed 410, and the
  recipient would keep its copies.
- **The recipient's outbound client is an SSRF surface.** `PeerClient` builds
  every URL from the origin pinned at pairing (never updated; a move is a new
  invite), passes `redirect: "error"` and a per-peer `addressPolicy` to
  `safeFetch`. **When a call brings an `addressPolicy` it replaces the global
  `allowPrivate` in both directions** — `IPODROCKS_ALLOW_PRIVATE_FETCH` must
  never widen peer traffic. `peer-policy.ts` refuses metadata endpoints by
  exact value *inside* ranges a LAN peer may use (`fd00:ec2::254`,
  `100.100.100.200`, `100.100.100.100`). `IPODROCKS_FEDERATION_ALLOW_LOOPBACK=1`
  is a test-only seam for the two-daemon e2e, honoured only with the LAN flag.
- **The stream proxy never forwards the peer's `Content-Type`** — a sharer
  answering `text/html` would serve a page from our origin. Type comes from the
  catalogue path, whose extension `cleanRelPath()` already required to be audio.
  Its token is the media token minted for `remote:<id>`, which `/api/media`
  can never honour.
- **Kept-offline tracks are ordinary tracks** in managed library folders, one
  per content type (`<userData>/remote-cache/<id>/<music|podcast|audiobook>`),
  so sync, shadows, ratings and the matcher need no remote-awareness. "Managed"
  is a fact about the path (`parseManagedCacheFolder`, `managedCacheFolders`);
  there is no folder-id column. Cached rows are matched by `tracks.path =
  remote_tracks.cache_path` — no FK into `tracks`, so nothing to add to
  `deleteRemovedTracks()` — which is why the cache base is realpath'd and
  NFC'd. `library:removeFolder` and Rocksy's `library_remove_folder` refuse a
  managed folder (`managedFolderOwner`). Revocation or "downloads off" purges
  through `removeLibraryFolder()`, then does what `library:removeFolder` does
  after it: shadow transcodes and playlists (`CacheHooks.afterTracksRemoved`).
- **One writer per library** (`withLibraryLock` in `cache.ts`): keep, evict,
  the stranded-copy sweep and the purge queue behind each other, and the
  purge cancels a running keep first. A fatal answer is handled *after* the
  lock is released, because a revocation purges.
- **A `cache_path` is unique per library** (`disambiguateCachePaths`): a
  sharer's `relPath` is relative to each shared folder, so two folders offer
  the same path. `replaceCatalog()` returns the paths no row points at any
  more and `removeStrandedCopies()` deletes them — nothing else could.
- **Downloads trust bytes, not words**: chunked `Range` (32 MiB, under
  Cloudflare's ~100 s cut), `downloadWatchdog`, a byte ceiling of **what was
  asked for** (a declared `Content-Range` or length never raises it), size
  and SHA-256 checked against the catalogue, `sniffAudioFile` before the
  rename. Only `revoked`/`rejected`/`unverified` end a batch and change the
  library's status; one track's own failure is a `TrackError`. `busy` is
  retried with the peer's `Retry-After`, bounded.
- **"Allow offline copies" is advisory** — streaming is the same bytes. The
  enforced limits are the daily byte budget and concurrent-stream cap.

Owner-only: `share:*`, `remote:add`, `remote:remove` and their Rocksy twins
(gates inside the shared `…For(ctx)` functions). Pinned in
`regressions/federation-sharer`, `peer-client-ssrf`,
`remote-library-recipient`, `remote-library-pairing`, and e2e
`web-library-share` and `web-remote-library` (two real daemons). Not done: a per-share bandwidth
throttle; sync rules cannot select remote albums directly — keep them offline
first.

## Hazard: `/api/invoke` checks authentication, not authorization

Every `server:*`, `library:*`, `device:*` … channel reaching a web client goes
through one gate: `handleInvoke()` refuses a request with no authenticated
subject and forwards everything else. That is correct for the whole IPC surface
*except the allowlist itself* — anyone the owner has admitted is a full user of
the app by design, but a non-owner who could call `server:revokeIdentity` could
remove the owner's ability to remove **them**. The HTTP routes for the same
operations (`/api/auth/identities`) have always been `requireOwner`; the IPC
channels had to match or adding them would have been a privilege escalation
dressed as a convenience.

- **`denyIfNotOwner(sessionId)` in `server/auth/sessions.ts` is the only copy.**
  `ipc/server.ts`'s `requireOwner()` is a one-line wrapper and
  `assistant/tools.ts`'s `ownerGate()` is another. Two implementations of a gate
  means one of them is weaker — which is exactly what the debt table below says
  about the duplicated rating-conflict resolution.
- **`sessionId === undefined` means Electron IPC** and is admitted. There is no
  identity to check and nothing a gate could protect: that caller can edit the
  database file directly.
- **Rocksy is a second front door and needs the same gate.** A tool runs in the
  main process with no HTTP request near it, so `AiToolContext.sessionId` —
  threaded from `ipc/assistant.ts`'s handler context — is the only thing that
  carries "who is asking" that far. Wire it and forget to read it and a
  non-owner simply asks Rocksy to do what the channel refused.
- **The four `server:*` control channels are gated too, and that is wider than
  "the allowlist".** `server:getStatus`, `server:setConfig`, `server:start` and
  `server:stop` were not, and they are strictly worse than the allowlist ones:
  `setConfig` writes `host`, `port`, `publicUrl`, `allowedOrigins`,
  `trustedProxies` and `tls` to prefs, and `stop` + `start` is a restart that
  re-reads every one of them. A guest could move the listener from loopback
  onto `0.0.0.0`, clear the TLS pair — which also clears the session cookie's
  `Secure` flag, since `http.ts` derives it from `config.tls`/`publicUrl`, so
  the owner's cookie then crosses the LAN in the clear — and set
  `trustedProxies` so the rate limiter believes any `X-Forwarded-For`. That is
  this file's own highest tool tier, "anything that changes what the outside
  world can reach", reached through a channel instead of a tool. The prefs
  persist, so the exposure survives restarts. The Web Server card renders the
  refusal as a sentence rather than crashing on the absent `prefs`.
- **Rocksy's `web_server_status`, `web_server_configure` and
  `web_server_set_enabled` call `ownerGate()` as well.** They did not; only the
  five allowlist tools did. A guest who cannot call `server:setConfig` could
  simply ask Rocksy to, which is the same escalation with a friendlier
  interface. Note that the confirm gate is **not** what protects these:
  `assistant:confirmAction` runs `getToolByName(action.tool).run(action.args,
  ctx)` on a `PendingAction` the *client* supplies, so a client can reach any
  tool directly without the LLM. That is acceptable only because every gate
  lives inside `run()`, reading `ctx.sessionId`. **A gate enforced by the
  confirm UI, the tool tier, or the system prompt is not enforced at all.**
- **Ownership is granted exactly once**, by the one-time claim token in
  `authorizeIdentity()`. Neither `server:allowIdentity` nor
  `web_server_allow_identity` has an `isOwner` parameter, and passing one anyway
  does nothing. A second route to ownership makes the claim token pointless.
- **The owner cannot be removed** (`removeIdentity()`), because a server with no
  owner has an allowlist nobody can edit — including to put an owner back.
- **A session id never leaves the server.** `listServerSessions()` returns a
  truncated SHA-256 instead, and revocation is by *identity*, which is also the
  unit an owner thinks in. An unparseable session row is listed as anonymous
  rather than dropped: "there is a login here I cannot explain" is precisely
  what an owner needs to see.

Pinned in `src/__tests__/regressions/web-owner-gate.test.ts` (the gate and all
ten allowlist tools, including the mutation where the gate is removed) and
`tests/e2e/web-identities.test.ts` (the channels over a real daemon, with a
signed-in non-owner as the attacker and an ordinary channel as the control).

## Passwords: one writer, four front doors

A local account's password is changed in exactly one place,
`resetLocalPassword()` (`server/auth/password-reset.ts`). Settings and
`server:setPassword` (owner), Rocksy's `web_server_set_password` (owner),
`POST /api/auth/local/password` (any local user, for their own) and the two
headless recovery paths all call it. It refuses a provider identity (giving a
Google account a hash would be a second way into it) and signs out every
*other* session of the account.

- **Adding never updates.** `addNewLocalAccount()` (`identities.ts`) is what
  every "add a local account" path calls, and it refuses an existing username.
  `createLocalAccount()` goes through `addIdentity()`, which *upserts*. Wired
  to the Add form, that reported "added" while silently replacing the existing
  account's password, the owner's included, and the user saw an account that
  "could not be removed" because it was the owner.
- **The self-service route is a guessing oracle for whoever holds the
  session**, so it uses `reserveAttempt()` on the *login form's* per-account
  bucket before `verifyLocalLogin()`. A separate bucket would hand an attacker
  ten more tries.
- **`server:claimOwner` is Electron-IPC only** (`sessionId === undefined`). The
  desktop already reads the claim token off `server:getStatus`, so it grants
  nothing new. Over the web the token *is* the proof. It hashes *before*
  checking the allowlist is empty, so no `await` sits between the check and
  the insert.
- **Headless recovery trusts the machine, like the claim token.**
  `src/server/cli.ts` (`npm run server:accounts`) writes straight to the
  database and reads the password without echo, never from argv.
  `IPODROCKS_RESET_OWNER=1` (checked `=== "1"`) prints a 30-minute,
  single-use owner token at boot. **Every boot without the flag deletes it**,
  so a forgotten variable does not leave a standing way in. A policy-failing
  password does not consume it.

Pinned in `regressions/server-password-management.test.ts`, e2e
`web-password-management`, `web-owner-reset` (its own daemon, token read from
the log, reset through the rendered login screen) and
`settings-server-accounts` (the desktop card).

## Decision: the daemon's container does **not** rebuild `better-sqlite3`

The web-server plan budgeted a whole Phase 5 bullet for an ABI split — the repo
builds native modules for Electron (`postinstall` runs
`electron-builder install-app-deps`, and `npm test` runs vitest under
`ELECTRON_RUN_AS_NODE=1 electron`), so a daemon under plain Node was expected to
need its own build, and a dev machine was expected to be breakable by rebuilding
the other way.

**That is no longer true and the Dockerfile must not be "fixed" to do it.**
`better-sqlite3` 13 is a **Node-API** addon (`node-addon-api` ^8,
`gypfile: false`) shipping per-platform prebuilds inside the npm tarball. The
same `prebuilds/<platform>-<arch>.node` loads under Node 22, Node 24 and
Electron 45; `node_modules/better-sqlite3/build/Release/` holds no binary at all
in this checkout, which is the quickest way to confirm it. It is also the only
native dependency in `dependencies`.

- `--ignore-scripts` in the Dockerfile is about **Electron's ~100 MB binary
  download**, not the ABI. The prebuild ships in the tarball and needs no
  install script.
- The `deps` stage asserts the module loads (`new Database(':memory:')`) rather
  than assuming it. If a future dependency does need a real build step, that
  line fails the image build instead of the first request in production.
- Reintroducing `npm rebuild better-sqlite3 --build-from-source` costs a
  compiler toolchain in the image and buys a byte-identical outcome.
- **Re-verify before trusting this** if `better-sqlite3` is ever pinned back
  below 13, or a second native dependency appears.

`mpcenc` is the thing a container genuinely does not get for free — nothing
bundles it, unlike ffmpeg, which `getFfmpegPath()` falls back to
`@ffmpeg-installer/ffmpeg` for whenever `isPackaged()` is false. `daemon.ts`
reports both encoders at startup so a missing one reads as a missing package
rather than a broken app.

**Two runtime flavours, one Dockerfile** (`--target distroless`, the default and
last stage, and `--target alpine`), published as `:<v>` and `:<v>-alpine`.

- **Distroless has no shell, so nothing the daemon runs may need one.** The
  `mpcenc` probe used to fall back to `which` when `mpcenc --version` exited
  non-zero — which 1.30.1 always does — and so read a working encoder as
  missing. A spawn without `error` is the answer now. Anything new that shells
  out, or execs a coreutil, breaks this flavour only.
- **`mpcenc` reaches each flavour differently.** Distroless copies Debian's
  binary (it links only libc/libm, asserted by `ldd` in the `encoders` stage);
  Alpine compiles r475 from source with three musl/GCC 14 workarounds explained
  in the Dockerfile. The release workflow's smoke test runs a real encode in
  both, because "the daemon said found" is not the same as "it encodes".
- **One `node_modules` serves both**, built on Debian: `better-sqlite3` ships
  `linuxmusl-*` prebuilds beside the glibc ones, and the `@ffmpeg-installer`
  binary is fully static. A future native dependency without musl prebuilds
  would load on distroless and fail on Alpine — the smoke test's database open
  is what catches it.
- **`node` is not on distroless's PATH** (`/nodejs/bin/node`); the `encoders`
  stage ships a symlink into `/usr/local/bin` so `docker exec … node
  dist/main/server/cli.js` works in both.

## Hazard: the host adapter must never auto-detect its way to the real user data

`src/main/host/` is the electron-free boundary: `app.getPath`, `safeStorage`,
`shell`, `dialog` and `ipcMain` are all reached through a registered
`HostAdapter` so the same `src/main/` code can run under Electron or as the
headless web server. Only `host/electron-host.ts` and `host/electron-bridge.ts`
import `electron`, and only `src/main/index.ts` imports those.

`getHost()` falls back to `detectHost()` when nothing registered one, and
`detectHost()` probes with a **CommonJS `require("electron")`**. It has to —
a static `import` would make the daemon's bundle unloadable under plain Node,
where the `electron` package is a path string at best and absent at worst.

**But vitest's `vi.mock("electron")` cannot intercept a `require`.** So under
test the probe fails, the Node host is selected, and its `userData()` resolves
the *real* application-support directory. This shipped for exactly one test run
and wrote 9 devices, 46 library folders and 96 tracks into the developer's own
`ipodrock.db` — silently, since every insert succeeded. It surfaced only when a
later test reported that its fixture device already existed.

Three guards, and all three must stay:

- **`src/__tests__/setup.ts` sets `IPODROCKS_DATA_DIR` to a fresh temp dir** for
  the whole run, before any test module loads.
- **`detectHost()` throws under `VITEST` when `IPODROCKS_DATA_DIR` is unset**
  rather than falling back. Loud beats silent: the fallback's failure mode is
  data loss in a directory no test ever intended to touch.
- **`harness/ipc-harness.ts` registers a host of its own** in `setupIpcSession`,
  on the module graph `vi.resetModules()` just built and *before* importing
  `src/main/ipc` — the database path is read the first time a handler touches
  the library. Its paths mirror the `app.getPath` mock (`${appPathRoot}/${name}`).

Anything that adds a new host facility inherits this: give the Node
implementation a real directory only via `IPODROCKS_DATA_DIR`, never a
hardcoded home-relative default reachable without it. Pinned in
`src/__tests__/regressions/host-adapter.test.ts`.

## The lossless check (3.2.0) — the rules it depends on

`lossless/` finds FLAC/ALAC/WAV/AIFF whose audio came from a lossy encoder: a
brick-wall cutoff with nothing above it. ffmpeg decodes (`decodePcmF32()` in
`utils/ffmpeg-input.ts`, the bounded stdout sibling of `runQuietFfmpeg`),
Essentia measures (a `kind: "bands"` request on the *one* worker in
`harmonic/essentia-worker.ts`), and `lossless/spectral-verdict.ts` decides —
pure arithmetic, tested on synthetic spectra.

- **A verdict describes the audio, never the seller.** The verdicts are
  `lossy_strong` / `lossy` / `upsampled` / `possibly_lossy` / `genuine` /
  `inconclusive`, never "fake": a legitimately bought edit made from a
  compressed bounce shows the same wall (a purchased "sped up" ALAC did, in
  testing). Keep that wording in UI, docs and Rocksy's prompt.
- **The per-frame "empty above the cutoff" test compares against the median
  frame, not the averaged spectrum.** When a few frames carry content above the
  cutoff they are the only energy there and would set the very floor they are
  measured against — every crossing then reads as "empty".
- **One Essentia job at a time** (`harmonic/essentia-jobs.ts`). The harmonic
  backfill and the check share the worker and each terminates it to end a slow
  track; running both kills each other's tracks. A new Essentia job claims it.
- **Delete takes ids and re-resolves the path from a row whose stored verdict
  is flagged and not overruled** — never a client path — and removes rows
  through `LibraryScanner.removeTracksByPath()` (the scan's own cleanup), not
  `LibraryCore.deleteTrack()`, which skips `playlist_items`/`shadow_tracks`/
  `content_hashes`. Desktop trashes (`HostShell.trashItem`); the daemon has no
  trash and unlinks, and `HostShell.hasTrash` lets the confirm say which.
- **A replaced file loses its verdict and its "Mark as OK"**: the scanner's
  upsert clears the `lossless_*` columns when size or hash changes.
- **The run's client state lives in `stores/lossless-store.ts`, not the
  modal**, so "−" / minimise / leaving the panel never loses progress, and
  `lossless:status` hands a re-opened modal the live run.
- **A success result has no `error` key at all.** Electron's structured clone
  keeps an `undefined`-valued key, and `"error" in result` then reads a finished
  run as a failure with an empty message — which is exactly what the first e2e
  run caught.

Pinned in `src/__tests__/lossless-verdict.test.ts`,
`regressions/lossless-check-pipeline` (real ffmpeg, real worker, real DB),
`regressions/lossless-ipc-guards`, `regressions/lossless-check-migration`, and
e2e `lossless-check` / `web-lossless-check`.

## Hazard: `foreign_keys = OFF` during track deletion

`LibraryScanner.deleteRemovedTracks()` (`src/main/library/library-scanner.ts`) wraps its deletes in `PRAGMA foreign_keys = OFF`, so **no `ON DELETE CASCADE` declared in the schema fires there**. Every dependent table must be deleted by hand inside that transaction (`playback_logs`, `playback_stats`, `shadow_tracks`, `content_hashes`, `playlist_items`). The same applies to `cleanupOrphanedEntities()` in the same file.

**As of 2.3.0-beta the list is: `playback_logs`, `playback_stats`, `device_runtime_stats`, `runtime_play_deltas`, `device_track_ratings`, `rating_conflicts`, `rating_events`, `shadow_tracks`, `content_hashes`, `playlist_items`.** The three rating tables were being orphaned on every removed track until 2.3.0-beta — they declare `ON DELETE CASCADE`, which is exactly why nobody noticed. `src/__tests__/regressions/runtime-stats-orphan.test.ts` pins the whole set across `deleteRemovedTracks()`, `LibraryCore.deleteTrack()` and `removeLibraryFolder()`.

**Deleting the row is not always enough.** `shadow_tracks.shadow_path` is the only record of where a transcode lives on disk, so it must be *captured before* the row is deleted — `deleteRemovedTracks()` returns it as `removedShadowPaths` and the scan hands it to `ShadowLibraryManager.deleteOrphanedShadowFiles()`. Deleting the row first is what let renamed album folders leave their old transcodes behind forever. Any dependent table that points at a file on disk needs the same treatment.

**A "tracks in this folder" query ends its prefix with the path separator**
(`folderLikePattern()`). Without it a scan of `/lib/1` matched `/lib/10/…` and
deleted that folder's tracks as removed; pinned in
`regressions/scan-folder-prefix.test.ts`.

This has already caused three shipped bugs — orphaned `codec_configurations` (issue #105), orphaned `playlist_items` (playlists holding deleted songs), and orphaned shadow transcodes (shadow libraries accumulating a copy of every renamed album). **When adding a table that references `tracks(id)`, add its delete to `deleteRemovedTracks()` too**, and cover it with a regression test that deletes with FKs off (see `src/__tests__/regressions/playlist-reconcile.test.ts`).

## Hazard: the M4A ReplayGain writer only ever appends to a trailing `moov`

Issue #121 (extended past its filed scope): ffmpeg's own MOV/MP4 muxer silently
drops any metadata key it doesn't recognize as a standard atom — confirmed
empirically, even with an explicit per-stream `-metadata` override — so
AAC/ALAC (`.m4a`) transcodes were losing ReplayGain tags the same way MPC was.
`writeM4aReplayGainTags()` (`src/main/tagging/mp4/replaygain-writer.ts`) fixes
this by appending iTunes-style `----` freeform atoms (`mean` =
`"com.apple.iTunes"`, `name` = the lowercase key, e.g.
`"replaygain_track_gain"` — Rockbox's `mp4.c` matches only on `name`, case-
insensitively, and never reads `mean` at all) into `moov > udta > meta >
ilst`, called from both `convertWithCodec` (codec `aac`/`alac`) and
`convertWithFfmpeg` (profiles `aac_256`/`alac_16`) in `sync-conversion.ts`.

**This is only safe because `moov` sits after every `mdat` in ffmpeg's output**
(confirmed by hex-dumping real output; neither conversion path passes
`-movflags +faststart`). Sample tables (`stco`/`co64`) store absolute byte
offsets *into* `mdat`; since `mdat` is never touched and `moov` is the last
top-level box, growing `moov` is a pure append with nothing else to
renumber. The writer checks this at runtime — every top-level `mdat`'s end
offset must be ≤ `moov`'s start offset — and refuses (returns `false`, leaves
the file untouched) rather than write when that's not true. **If a future
ffmpeg build or flag ever puts `moov` before `mdat`, do not relax that check**
without also rewriting the sample-offset tables; that is real MP4 box
surgery this module deliberately does not attempt.

Pinned in `src/__tests__/mp4-replaygain-writer.test.ts` (including the guard
firing when `moov` precedes `mdat`) and
`src/__tests__/behaviors/m4a-transcode-replaygain.test.ts` (real ffmpeg
pipeline, verified by ffmpeg's own `-i` probe as an independent oracle). The
Musepack side of the same issue is pinned in `src/__tests__/mpc-source-tags.test.ts`
and `src/__tests__/behaviors/mpc-transcode-tags.test.ts`.

