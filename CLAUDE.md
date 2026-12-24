# iPodRocks — Claude Notes

## Where the rest of the rules are

The detailed hazards live in `.claude/rules/`, each loaded when a matching source
file is opened. They are as binding as this file. **Read the relevant one before
planning a change in its area**: searching alone does not load it. A code comment
that says "see CLAUDE.md" may mean one of these. Put a new hazard in the file for
its area, and keep this file for what applies everywhere.

| File | Covers |
|---|---|
| [`security.md`](.claude/rules/security.md) | Rules from both security audits; anything a client can send, fetch, spawn or delete |
| [`web-server.md`](.claude/rules/web-server.md) | Auth, origin and rate guards, owner gate, passwords, dropped links and replay |
| [`devices.md`](.claude/rules/devices.md) | `DeviceFs`, browser-held and hybrid devices, locality, unplugging, "Delete all" |
| [`ratings.md`](.claude/rules/ratings.md) | No null rating, rebuild detection, how a rating reaches the device, file-tag ratings |
| [`rockbox-database.md`](.claude/rules/rockbox-database.md) | Runtime path matching and the database iPodRocks writes |
| [`tagging.md`](.claude/rules/tagging.md) | APEv2, Musepack and M4A writers, ReplayGain sources, no embedded artwork |
| [`library.md`](.claude/rules/library.md) | Shadow rebuilds, key/BPM phase, lossless verdicts, PR #116 reasoning |
| [`ai-providers.md`](.claude/rules/ai-providers.md) | Provider dispatch, key handling, per-provider fields |
| [`docker.md`](.claude/rules/docker.md) | Why nothing rebuilds `better-sqlite3`, the two image flavours |
| [`e2e.md`](.claude/rules/e2e.md) | Config re-imported per worker, modals that swallow clicks |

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

**`node-gyp` is overridden to `^13.2.0` because 12.x cannot use `tar` 8.**
tar 8 removed the streaming `tar.extract({...})` that node-gyp ≤12 pipes the
Node headers into, so `npm ci` failed building `better-sqlite3` with "extract
needs input or file". node-gyp 13.2.0 depends on `tar ^8.0.2`; the override
exists only because `@electron/rebuild` 4.2.x still asks for `^12`. Drop it
once `@electron/rebuild` allows 13. Never pin `tar` back to 7 to fix a build:
7.x carries open DoS advisories. A local `npm install` does not catch a break
here, because this npm skips install scripts unless they are approved. CI runs
them. Test with `npx node-gyp install --devdir=<scratch>`. node-gyp 13 needs
Node ≥ 24.15.

**Dependabot's `glob` alert (GHSA-c6wh-w8c3-cv3g, "<= 14.0.5") does not apply
to the 7.2.3 copy** that `@electron/asar` 3.4.1 and `rimraf` 2 pull in through
electron-builder: the flawed `ignore` composition (`slashRoot` + `escape()`) is
from glob 9's rewrite. Do not override glob to 14 to silence it: both callers
use glob 7's callback API, which 14 removed, so packaging breaks.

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
| GitHub Actions | All workflows | Actions pinned to floating `@vN` tags instead of commit SHAs |
| Audit trail | `sync/rating-merge.ts` | `markRatingsPropagated()` writes no `rating_events` row, so `source='propagate'` (and `'migration'`) are never emitted — nothing can explain where a device-side value came from |
| Reuse | `ipc/ratings.ts:135` + `assistant/tools.ts:440` | Conflict resolution implemented twice; the assistant copy has no `manual` branch and no test coverage |
| Trap | `database.ts` — `migrateContentTypeAudiobook()` | Rebuilds `tracks` from an **explicit column list** that predates the rating columns. Harmless in production (sentinel-gated, and a database old enough to run it has no ratings) but it silently drops any later column, so a test fixture built from bare `SCHEMA_SQL` — no sentinel — loses every rating before the migration under test is reached. Build such fixtures by running `initialize()` once and then stripping the one column back out (see `regressions/rating-version-baseline.test.ts`) |

### From the PR #140 review (2026-09-21)

Everything found in that review was fixed in the same PR except the rows below,
which are real and deliberately deferred.

| Area | File | Issue |
|---|---|---|
| Containment | `player/media-path.ts` — `isServableMediaPath()` | Its middle arm is an extension test with no containment, so the *only* thing keeping it honest is that nothing mints a token from client input any more — see the hazard above. Bounding it by the library roots, the shadow roots and the audiobooks root would make it a gate in its own right instead of a second opinion |
| Enumeration | `ipc/app.ts` — `app:listDirectory` | Every allowlisted user can walk the server's home directory and mount roots. Deliberate — it is the web folder picker, and library folders genuinely live on the server, gated by the same `validateFolderPath()` as `library:addFolder` — but worth knowing it is a listing oracle for anyone admitted |
| Verification | `server/auth/passport-setup.ts` — `state: true` | The OAuth anti-CSRF nonce is set on all three strategies, and no automated test can reach it: the e2e daemon has no provider configured. Manual-verification, the way `showDirectoryPicker()` and `mpcenc` already are. The same goes for the real link round trip (Settings → Sign-in methods → Connect, then sign in with that provider and land as the same identity), which the regression test drives only with a fake strategy |

> Note: `src/main/ipc.ts` was split into per-domain modules under `src/main/ipc/` (one `registerXHandlers()` per channel prefix, shared helpers in `ipc/common.ts`). Add new handlers to the matching domain module.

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

## Rocksy reads the docs through a generated bundle

`app_docs_search` (read tier, any user) searches `assistant/docsCorpus.generated.ts`,
which `scripts/bundle-docs.js` builds from `docs/` (also run by `npm run build`).
**After editing anything under `docs/`, run `npm run bundle-docs`** —
`regressions/app-docs-bundle.test.ts` fails on a stale bundle. `appDocs.ts` stays
the short summary in every system prompt.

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
is closed) and `llm/client.ts`'s rate-limit map.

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

## Hazard: `foreign_keys = OFF` during track deletion

`LibraryScanner.deleteRemovedTracks()` (`src/main/library/library-scanner.ts`) wraps its deletes in `PRAGMA foreign_keys = OFF`, so **no `ON DELETE CASCADE` declared in the schema fires there**. Every dependent table must be deleted by hand inside that transaction (`playback_logs`, `playback_stats`, `shadow_tracks`, `content_hashes`, `playlist_items`). The same applies to `cleanupOrphanedEntities()` in the same file.

**As of 2.3.0-beta the list is: `playback_logs`, `playback_stats`, `device_runtime_stats`, `runtime_play_deltas`, `device_track_ratings`, `rating_conflicts`, `rating_events`, `shadow_tracks`, `content_hashes`, `playlist_items`.** The three rating tables were being orphaned on every removed track until 2.3.0-beta — they declare `ON DELETE CASCADE`, which is exactly why nobody noticed. `src/__tests__/regressions/runtime-stats-orphan.test.ts` pins the whole set across `deleteRemovedTracks()`, `LibraryCore.deleteTrack()` and `removeLibraryFolder()`.

**Deleting the row is not always enough.** `shadow_tracks.shadow_path` is the only record of where a transcode lives on disk, so it must be *captured before* the row is deleted — `deleteRemovedTracks()` returns it as `removedShadowPaths` and the scan hands it to `ShadowLibraryManager.deleteOrphanedShadowFiles()`. Deleting the row first is what let renamed album folders leave their old transcodes behind forever. Any dependent table that points at a file on disk needs the same treatment.

**A "tracks in this folder" query ends its prefix with the path separator**
(`folderLikePattern()`). Without it a scan of `/lib/1` matched `/lib/10/…` and
deleted that folder's tracks as removed; pinned in
`regressions/scan-folder-prefix.test.ts` and e2e `library-scan-folder-prefix`.

This has already caused three shipped bugs — orphaned `codec_configurations` (issue #105), orphaned `playlist_items` (playlists holding deleted songs), and orphaned shadow transcodes (shadow libraries accumulating a copy of every renamed album). **When adding a table that references `tracks(id)`, add its delete to `deleteRemovedTracks()` too**, and cover it with a regression test that deletes with FKs off (see `src/__tests__/regressions/playlist-reconcile.test.ts`).

