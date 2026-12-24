---
paths:
  - "ipodrocks-js/src/server/**"
  - "ipodrocks-js/src/main/**/*.ts"
  - "ipodrocks-js/src/shared/**"
  - "ipodrocks-js/src/renderer/device/**"
---

# Security invariants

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
it inside `run()`): every `settings:*` setter, `testAi` and `listAiModels` (the
AI settings getter tells a guest only `configured`); `podcast:setSettings`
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
