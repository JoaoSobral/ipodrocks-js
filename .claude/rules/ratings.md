---
paths:
  - "ipodrocks-js/src/main/sync/rating*.ts"
  - "ipodrocks-js/src/main/rockbox/**"
  - "ipodrocks-js/src/main/library/{rating*,metadata-extractor,library-scanner}.ts"
  - "ipodrocks-js/src/main/ipc/{ratings,sync}.ts"
---

# Ratings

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
