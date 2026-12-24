---
paths:
  - "ipodrocks-js/src/main/library/**"
  - "ipodrocks-js/src/main/lossless/**"
  - "ipodrocks-js/src/main/harmonic/**"
  - "ipodrocks-js/src/main/ipc/{library,shadow,savant,lossless}.ts"
---

# Shadow libraries, analysis, lossless check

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

## Hazard: a cancelled folder walk is a partial listing

`LibraryScanner.scanFolder()` deletes every known track missing from its folder
walk. The walk is async and stops on cancel, so **the scan must return before the
delete whenever the signal is aborted**, or a cancel wipes every track the walk had
not reached. File reads run `SCAN_READ_AHEAD` at a time in `readForScan()`, which
never rejects and never writes; commits stay in walk order. Pinned in
`regressions/scan-read-ahead` and e2e `library-scan-cancel`.

**A cancelled scan still runs `applyLibraryChanges()`** (`ipc/library.ts`): what it
committed is final and the next scan skips those files, so skipping it would strand
removed tracks' transcodes and never send added ones to the shadow. Pinned in
`regressions/scan-cancel-propagation`.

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

## From the PR #116 review (2026-08-22)

All five items found in that review were fixed in the same PR. Kept here as the
reasoning behind the current shape of the code:

| Area | File | Resolution |
|---|---|---|
| Blocking I/O | `library/shadow-library.ts` — `pruneOrphanedFiles()` | Now `async`: walks with `fs/promises` and yields every `PRUNE_YIELD_EVERY` files, so the window keeps painting. Its directory cleanup no longer re-sweeps the whole tree — `removeEmptiedDirs()` climbs only from the directories a deletion actually emptied (same for `deleteOrphanedShadowFiles`, via `removeEmptiedDirsSync`). |
| Data loss | `library/shadow-prune.ts` — `decidePrune()` | Bounded by `isPrunableName()`: the prune only deletes what the shadow builder can write — a transcode, or the `cover.jpg` generated beside it. Anything else survives regardless of its directory, so a shadow library pointed at a folder holding unrelated data cannot destroy it. **Adding a new file kind to the shadow build means adding its name to `SHADOW_ARTWORK_NAMES` or it will never be pruned.** |
| Altitude | `sync/sync-core.ts` | The optional tails collapsed into `LayoutOptions` / `RunOptions` and the per-function `…Options` interfaces that extend them. `runSync` builds one `layout` object and hands the same one to compare, copy and artwork — which is the point: those three passes must agree on where a track lands or every sync re-copies the library. |
| Robustness | `devices/devices-core.ts` | `normalizeUsbIdentity()` throws on a serial with no ids behind it instead of reading it as "clear the binding". Only all-three-absent clears. The dead `usb_*` entries are gone from `FIELD_MAP`/`ALLOWED_UPDATE_FIELDS`; `USB_IDENTITY_KEYS` is the single list the update loop skips. |
| Dead param | `devices/usb-devices.ts` | `refreshUsbSnapshot()` no longer takes `force`. The one caller that must bypass the cache (`device:listUsb`) calls `listUsbDevices()` directly, which a `force` flag could not have achieved anyway — it would still return an in-flight pre-plug enumeration. |
