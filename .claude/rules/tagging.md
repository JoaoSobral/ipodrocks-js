---
paths:
  - "ipodrocks-js/src/main/tagging/**"
  - "ipodrocks-js/src/main/sync/sync-conversion.ts"
  - "ipodrocks-js/src/main/utils/embedded-art.ts"
---

# Tagging and ReplayGain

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
