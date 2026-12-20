/**
 * Audio metadata extraction using the music-metadata library.
 *
 * Ported from Python's MetadataExtractor (mutagen) — music-metadata provides
 * a unified API across all formats, replacing the per-format branch logic.
 */

import path from "path";
import { spawnSync } from "child_process";
import { parseFile, parseBuffer, type ICommonTagsResult } from "music-metadata";
import { normalizeKey, toCamelot } from "../harmonic/camelotWheel";
import { getEncoderEnv } from "../utils/encoder-env";
import { ffmpegInputArgs } from "../utils/ffmpeg-input";
import { isMpcFile } from "../utils/audio-extensions";
import { readApeTags } from "../tagging/reader";
import { readAudioOnly } from "../tagging/mpc/strip";
import type { ApeTags } from "../tagging/apev2/types";

/** Tag metadata extracted from an audio file. */
export interface TrackMetadata {
  title: string;
  artist: string;
  /**
   * Issue #113: the "album artist" tag, used to key the `albums` row so that a
   * compilation stays one album instead of fanning out per track artist.
   * Falls back to the track artist when the tag is absent, so it is never empty.
   */
  albumArtist: string;
  album: string;
  genre: string;
  trackNumber: string;
  discNumber: string;
  showTitle?: string;
  episodeNumber?: string;
  /**
   * Issue #118: a star rating embedded in the file's own tag (ID3 POPM, a
   * Vorbis `RATING` comment, iTunes, …), normalized to the same 0-10 scale
   * Rockbox and iPodRocks already share (see `tcd-format.ts`'s TAG.rating and
   * `tracks.rating`). Null when the file carries no rating tag at all — never
   * guessed at, since 0 is a real half-star-below-one rating on that scale.
   */
  tagRating: number | null;
  /**
   * Year, composer, comment and grouping. iPodRocks shows none of them; they
   * exist for the Rockbox database the sync writes (`rockbox/tagcache-sync.ts`),
   * whose Year and Composer views would otherwise read `<Untagged>` throughout.
   * Optional so a caller that builds a `TrackMetadata` by hand need not care.
   */
  tagFields?: TagFields;
}

/** The four tags only the Rockbox database needs. Null means "not tagged". */
export interface TagFields {
  year: number | null;
  composer: string | null;
  comment: string | null;
  grouping: string | null;
}

export const EMPTY_TAG_FIELDS: TagFields = {
  year: null,
  composer: null,
  comment: null,
  grouping: null,
};

/** A plausible year out of a free-form tag value ("1994", "1994-03-01"). */
export function parseYear(value: unknown): number | null {
  if (typeof value === "number") {
    return Number.isInteger(value) && value > 0 && value < 10000 ? value : null;
  }
  if (typeof value !== "string") return null;
  const m = /^\s*(\d{4})/.exec(value);
  if (!m) return null;
  const year = Number(m[1]);
  return year > 0 ? year : null;
}

function cleanText(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

/**
 * music-metadata's `common` onto {@link TagFields}. A comment is either a
 * string or `{ text }` depending on the music-metadata version and container,
 * so both are accepted.
 */
export function tagFieldsFromCommon(
  common: Pick<ICommonTagsResult, "year" | "date" | "composer" | "comment" | "grouping">
): TagFields {
  const rawComment = (common.comment as unknown[] | undefined)?.[0];
  const comment =
    typeof rawComment === "string"
      ? rawComment
      : (rawComment as { text?: unknown } | undefined)?.text;
  return {
    year: parseYear(common.year) ?? parseYear(common.date),
    composer: cleanText(common.composer?.[0]),
    comment: cleanText(comment),
    grouping: cleanText(common.grouping),
  };
}

/** A flat ffprobe tag dictionary onto {@link TagFields}; keys are case-folded. */
export function tagFieldsFromTagMap(tags: Record<string, string>): TagFields {
  const lower: Record<string, string> = {};
  for (const [k, v] of Object.entries(tags)) lower[k.toLowerCase()] = v;
  return {
    year: parseYear(lower.date) ?? parseYear(lower.year),
    composer: cleanText(lower.composer),
    comment: cleanText(lower.comment) ?? cleanText(lower.description),
    grouping: cleanText(lower.grouping) ?? cleanText(lower.contentgroup),
  };
}

function tagFieldsFromApe(ape: ApeTags): TagFields {
  return {
    year: parseYear(ape.year),
    composer: cleanText(ape.composer),
    comment: cleanText(ape.comment),
    grouping: cleanText(ape.extra?.Grouping ?? ape.extra?.GROUPING),
  };
}

/**
 * Normalize music-metadata's `common.rating` (a list of `{source, rating}`
 * with `rating` on a 0..1 scale) to iPodRocks's 0-10 half-star scale.
 *
 * Takes the first entry with a numeric rating — most files carry at most one.
 * This is deliberately format-agnostic: music-metadata already maps ID3v2
 * POPM, Vorbis comments, MP4 and ASF ratings onto the same `common.rating`
 * shape, so this one conversion covers whichever tag a given library manager
 * happens to write, without special-casing any of them (see issue #118).
 */
export function ratingFromCommonTags(
  common: Pick<ICommonTagsResult, "rating">
): number | null {
  for (const entry of common.rating ?? []) {
    if (typeof entry.rating === "number" && Number.isFinite(entry.rating)) {
      return Math.min(10, Math.max(0, Math.round(entry.rating * 10)));
    }
  }
  return null;
}

/** Key, BPM, and Camelot for harmonic mixing (Savant). */
export interface AudioFeatures {
  key: string | null;
  bpm: number | null;
  camelot: string | null;
}

/** Technical audio properties of a file. */
export interface AudioInfo {
  duration: number;
  bitrate: number;
  bitsPerSample: number | null;
  codec: string;
  sampleRate: number;
}

const CODEC_MAP: Record<string, string> = {
  aac: "AAC",
  alac: "ALAC",
  mp3: "MP3",
  "mpeg 1 layer 3": "MP3",
  flac: "FLAC",
  ogg: "OGG",
  vorbis: "OGG",
  opus: "OPUS",
  pcm: "PCM",
  wav: "PCM",
  aiff: "PCM",
  mpc: "MPC",
  musepack: "MPC",
  "musepack, sv7": "MPC",
  "musepack, sv8": "MPC",
  ape: "APE",
  "monkey's audio": "APE",
};

const EXT_CODEC_MAP: Record<string, string> = {
  ".mp3": "MP3",
  ".opus": "OPUS",
  ".aac": "AAC",
  ".m4a": "AAC",
  ".m4b": "AAC",
  ".ogg": "OGG",
  ".flac": "FLAC",
  ".wav": "PCM",
  ".aiff": "PCM",
  ".aif": "PCM",
};

const LOSSLESS_CODECS = new Set(["FLAC", "ALAC", "PCM", "WAV", "AIFF"]);

/**
 * Extracts metadata and audio info from audio files using the music-metadata
 * library. Replaces all per-format Python/mutagen branches with a single
 * unified API.
 */
export class MetadataExtractor {
  /**
   * Extract tag metadata from an audio file.
   * @param filePath  Absolute path to the audio file
   * @param contentType  "music", "podcast", or "audiobook"
   * @returns Normalised tag metadata with defaults for missing fields
   */
  async extractMetadata(
    filePath: string,
    contentType: string = "music"
  ): Promise<TrackMetadata> {
    // music-metadata's parseFile throws (and detaches an unhandled rejection)
    // on tagged SV8 Musepack files, so read MPC tags with our own APEv2 reader.
    if (isMpcFile(filePath)) {
      return this.extractMpcMetadata(filePath, contentType);
    }
    try {
      const metadata = await parseFile(filePath);
      const { common } = metadata;
      const stem = path.basename(filePath, path.extname(filePath));

      const title = common.title || stem;
      const artist = common.artist || "Unknown Artist";
      const albumArtist = common.albumartist || artist;
      const album = common.album || "Unknown Album";
      const genre = common.genre?.[0] || "Unknown Genre";
      const trackNumber = common.track?.no?.toString() ?? "";
      const discNumber = common.disk?.no?.toString() ?? "";
      const tagRating = ratingFromCommonTags(common);
      const tagFields = tagFieldsFromCommon(common);

      if (contentType === "podcast" || contentType === "audiobook") {
        const showTitle = common.album || "";
        return {
          title,
          artist,
          albumArtist,
          album,
          genre,
          trackNumber,
          discNumber,
          showTitle,
          episodeNumber: trackNumber,
          tagRating,
          tagFields,
        };
      }

      return {
        title,
        artist,
        albumArtist,
        album,
        genre,
        trackNumber,
        discNumber,
        tagRating,
        tagFields,
      };
    } catch (err) {
      console.warn(`⚠️  Error reading metadata from ${filePath}:`, err);
      const stem = path.basename(filePath, path.extname(filePath));
      const fallback = this.extractMetadataViaFfprobe(filePath, stem, contentType);
      if (fallback) return fallback;
      return {
        title: stem,
        artist: "Unknown Artist",
        albumArtist: "Unknown Artist",
        album: "Unknown Album",
        genre: "Unknown Genre",
        trackNumber: "",
        discNumber: "",
        tagRating: null,
      };
    }
  }

  /**
   * Read only the embedded rating tag, normalized to iPodRocks's 0-10 scale.
   *
   * Used by the one-shot backfill (`rating-tag-backfill.ts`) for libraries
   * scanned before issue #118 added rating-tag support: a plain rescan never
   * revisits a file whose mtime hasn't changed, so already-tagged ratings
   * would otherwise sit unread forever. Skips cover art and duration, which
   * the backfill has no use for.
   */
  async extractRatingTag(filePath: string): Promise<number | null> {
    // MPC tags come from our own APEv2 reader (see extractMpcMetadata), which
    // does not carry a rating field.
    if (isMpcFile(filePath)) return null;
    try {
      const metadata = await parseFile(filePath, {
        skipCovers: true,
        duration: false,
      });
      return ratingFromCommonTags(metadata.common);
    } catch {
      return null;
    }
  }

  /**
   * Read only year, composer, comment and grouping. Used by the one-shot
   * backfill (`tag-fields-backfill.ts`) for tracks scanned before these were
   * stored, for the same mtime-skip reason as {@link extractRatingTag}.
   * Null when the file cannot be read at all, so the caller can tell "no tags"
   * from "could not look".
   */
  async extractTagFields(filePath: string): Promise<TagFields | null> {
    if (isMpcFile(filePath)) {
      try {
        return tagFieldsFromApe(readApeTags(filePath));
      } catch {
        return null;
      }
    }
    try {
      const metadata = await parseFile(filePath, {
        skipCovers: true,
        duration: false,
      });
      return tagFieldsFromCommon(metadata.common);
    } catch {
      return null;
    }
  }

  /**
   * Extract key, BPM, and Camelot for harmonic mixing (Savant playlists).
   * Reads TKEY and TBPM from ID3/native tags via music-metadata.
   */
  async extractAudioFeatures(filePath: string): Promise<AudioFeatures> {
    // MPC carries its tags in APEv2, not ID3v2, so there's no TKEY/TBPM to read
    // — and parseFile would throw (and detach an unhandled rejection) on it.
    if (isMpcFile(filePath)) {
      return { key: null, bpm: null, camelot: null };
    }
    try {
      const metadata = await parseFile(filePath, {
        skipCovers: true,
        duration: false,
      });
      const native = metadata.native as Record<
        string,
        Array<{ id: string; value?: unknown }>
      > | undefined;
      let rawKey: string | null = null;
      if (native) {
        for (const format of ["ID3v2.4", "ID3v2.3", "ID3v2.2"]) {
          const tags = native[format];
          if (tags) {
            const tkey = tags.find((t) => t.id === "TKEY");
            if (tkey?.value != null) {
              rawKey = String(tkey.value);
              break;
            }
          }
        }
      }
      const rawBpm = metadata.common.bpm ?? null;
      const key = normalizeKey(rawKey);
      return {
        key,
        bpm: rawBpm ? Math.round(rawBpm * 10) / 10 : null,
        camelot: toCamelot(key),
      };
    } catch {
      return { key: null, bpm: null, camelot: null };
    }
  }

  /**
   * Extract technical audio information from a file.
   * @param filePath  Absolute path to the audio file
   * @returns Duration, bitrate, codec, sample rate, and bits per sample
   */
  async extractAudioInfo(filePath: string): Promise<AudioInfo> {
    // See extractMetadata: avoid parseFile on MPC. Parse the tag-stripped
    // audio (bare SV8 parses fine) for format info, ffprobe as a last resort.
    if (isMpcFile(filePath)) {
      const info = await this.audioInfoFromMpc(filePath);
      if (info) return info;
      const fallback = this.extractAudioInfoViaFfprobe(filePath);
      if (fallback) return fallback;
      return {
        duration: 0,
        bitrate: 0,
        bitsPerSample: null,
        codec: "MPC",
        sampleRate: 0,
      };
    }
    try {
      // Format info only — decoding embedded artwork here is pure waste, and
      // this runs for every file on every scan.
      const metadata = await parseFile(filePath, { skipCovers: true });
      const fmt = metadata.format;
      const ext = path.extname(filePath).toLowerCase();

      let codec = this.normalizeCodec(fmt.codec ?? "", ext);

      if (
        (codec === "AAC" || ext === ".m4a") &&
        fmt.codec &&
        fmt.codec.toLowerCase().includes("alac")
      ) {
        codec = "ALAC";
      }

      const bitsPerSample = this.extractBitDepth(
        fmt.bitsPerSample ?? null,
        codec
      );

      const duration = fmt.duration ?? 0;
      const bitrate = fmt.bitrate ?? 0;

      if (!duration || !bitrate) {
        const fallback = this.extractAudioInfoViaFfprobe(filePath);
        if (fallback && (fallback.duration || fallback.bitrate)) {
          return {
            duration: duration || fallback.duration,
            bitrate: bitrate || fallback.bitrate,
            bitsPerSample: bitsPerSample ?? fallback.bitsPerSample,
            codec: codec !== "Unknown" ? codec : fallback.codec,
            sampleRate: fmt.sampleRate ?? fallback.sampleRate,
          };
        }
      }

      return {
        duration,
        bitrate,
        bitsPerSample,
        codec,
        sampleRate: fmt.sampleRate ?? 0,
      };
    } catch (err) {
      console.warn(`⚠️  Error reading audio info from ${filePath}:`, err);
      const fallback = this.extractAudioInfoViaFfprobe(filePath);
      if (fallback) return fallback;
      return {
        duration: 0,
        bitrate: 0,
        bitsPerSample: null,
        codec: "Unknown",
        sampleRate: 0,
      };
    }
  }

  private extractAudioInfoViaFfprobe(filePath: string): AudioInfo | null {
    try {
      const result = spawnSync(
        "ffprobe",
        [
          "-v", "quiet", "-print_format", "json", "-show_format", "-show_streams",
          // Restricted input (utils/ffmpeg-input.ts): a playlist posing as a
          // track would otherwise report the duration of the file it names.
          ...ffmpegInputArgs(filePath),
        ],
        { encoding: "utf8", timeout: 5000, env: getEncoderEnv() }
      );
      if (result.error) {
        console.warn(`⚠️  ffprobe spawn error for ${filePath}:`, result.error);
        return null;
      }
      if (result.status !== 0 || !result.stdout) {
        console.warn(`⚠️  ffprobe failed (status=${result.status}) for ${filePath}`, result.stderr?.slice(0, 200));
        return null;
      }
      const probe = JSON.parse(result.stdout) as {
        format?: { duration?: string; bit_rate?: string };
        streams?: Array<{ codec_name?: string; sample_rate?: string; duration?: string; bit_rate?: string }>;
      };
      const fmt = probe.format ?? {};
      const stream = probe.streams?.[0] ?? {};
      const ext = path.extname(filePath).toLowerCase();
      const codec = this.normalizeCodec(stream.codec_name ?? "", ext);
      const durationStr = fmt.duration ?? stream.duration;
      // Prefer the audio stream's bitrate: format.bit_rate counts everything in
      // the container, including embedded cover art, which on a large cover can
      // overstate a track's bitrate by tens of kbps. Some formats (Opus) report
      // no per-stream bitrate at all, hence the fallback.
      const bitrateStr = stream.bit_rate ?? fmt.bit_rate;
      const info: AudioInfo = {
        duration: durationStr ? parseFloat(durationStr) : 0,
        bitrate: bitrateStr ? parseInt(bitrateStr, 10) : 0,
        bitsPerSample: this.extractBitDepth(null, codec),
        codec,
        sampleRate: stream.sample_rate ? parseInt(stream.sample_rate, 10) : 0,
      };
      return info;
    } catch (err) {
      console.warn(`⚠️  ffprobe parse error for ${filePath}:`, err);
      return null;
    }
  }

  private extractMetadataViaFfprobe(
    filePath: string,
    stem: string,
    contentType: string
  ): TrackMetadata | null {
    try {
      const result = spawnSync(
        "ffprobe",
        [
          "-v", "quiet", "-print_format", "json", "-show_format", "-show_streams",
          // Restricted input (utils/ffmpeg-input.ts): a playlist posing as a
          // track would otherwise report the duration of the file it names.
          ...ffmpegInputArgs(filePath),
        ],
        { encoding: "utf8", timeout: 5000, env: getEncoderEnv() }
      );
      if (result.status !== 0 || !result.stdout) return null;
      const probe = JSON.parse(result.stdout) as {
        format?: { tags?: Record<string, string> };
        streams?: Array<{ tags?: Record<string, string> }>;
      };
      const streamTags = probe.streams?.find((s) => s.tags)?.tags ?? {};
      const tags = { ...streamTags, ...probe.format?.tags };
      const title = tags.title || tags.TITLE || stem;
      const artist = tags.artist || tags.ARTIST || "Unknown Artist";
      const albumArtist =
        tags.album_artist ||
        tags.ALBUM_ARTIST ||
        tags.albumartist ||
        tags.ALBUMARTIST ||
        artist;
      const album = tags.album || tags.ALBUM || "Unknown Album";
      const genre = tags.genre || tags.GENRE || "Unknown Genre";
      const trackNumber = tags.track || tags.TRACK || "";
      const discNumber = tags.disc || tags.DISC || "";
      const tagFields = tagFieldsFromTagMap(tags);
      if (contentType === "podcast" || contentType === "audiobook") {
        return {
          title,
          artist,
          albumArtist,
          album,
          genre,
          trackNumber,
          discNumber,
          showTitle: album,
          episodeNumber: trackNumber,
          tagRating: null,
          tagFields,
        };
      }
      return {
        title,
        artist,
        albumArtist,
        album,
        genre,
        trackNumber,
        discNumber,
        tagRating: null,
        tagFields,
      };
    } catch {
      return null;
    }
  }

  /**
   * Extract MPC tag metadata with our own APEv2 reader (bypassing the buggy
   * parseFile). When the reader finds no tags, fall back to ffprobe — which can
   * read the rarer ID3v2-in-MPC case — and finally to filename-based defaults.
   */
  private extractMpcMetadata(
    filePath: string,
    contentType: string
  ): TrackMetadata {
    const stem = path.basename(filePath, path.extname(filePath));

    let ape: ApeTags = {};
    try {
      ape = readApeTags(filePath);
    } catch {
      /* fall through to ffprobe / defaults */
    }

    const hasAny =
      ape.title || ape.artist || ape.album || ape.genre || ape.track || ape.disc;
    if (!hasAny) {
      const fallback = this.extractMetadataViaFfprobe(filePath, stem, contentType);
      if (fallback) return fallback;
    }

    const title = ape.title || stem;
    const artist = ape.artist || "Unknown Artist";
    const albumArtist = ape.albumArtist || artist;
    const album = ape.album || "Unknown Album";
    const genre = ape.genre || "Unknown Genre";
    const trackNumber = ape.track ?? "";
    const discNumber = ape.disc ?? "";
    const tagFields = tagFieldsFromApe(ape);

    if (contentType === "podcast" || contentType === "audiobook") {
      return {
        title,
        artist,
        albumArtist,
        album,
        genre,
        trackNumber,
        discNumber,
        showTitle: album,
        episodeNumber: trackNumber,
        tagRating: null,
        tagFields,
      };
    }

    return {
      title,
      artist,
      albumArtist,
      album,
      genre,
      trackNumber,
      discNumber,
      tagRating: null,
      tagFields,
    };
  }

  /**
   * Read MPC audio info by parsing the tag-stripped audio, used when
   * music-metadata's SV8+APEv2 parse throws. Bare SV8 parses fine.
   */
  private async audioInfoFromMpc(filePath: string): Promise<AudioInfo | null> {
    try {
      const audio = readAudioOnly(filePath);
      const { format: fmt } = await parseBuffer(audio, "audio/x-musepack");
      const ext = path.extname(filePath).toLowerCase();
      // MPC reports its format in `container` ("Musepack, SV8"), not `codec`.
      const codec = this.normalizeCodec(fmt.codec ?? fmt.container ?? "", ext);
      return {
        duration: fmt.duration ?? 0,
        bitrate: fmt.bitrate ?? 0,
        bitsPerSample: this.extractBitDepth(fmt.bitsPerSample ?? null, codec),
        codec,
        sampleRate: fmt.sampleRate ?? 0,
      };
    } catch {
      return null;
    }
  }

  /**
   * Normalise a raw codec string to a canonical uppercase name.
   * Falls back to extension-based lookup when the string is empty or unknown.
   */
  private normalizeCodec(raw: string, ext: string): string {
    if (raw) {
      const lower = raw.toLowerCase();
      if (CODEC_MAP[lower]) return CODEC_MAP[lower];
      for (const [key, value] of Object.entries(CODEC_MAP)) {
        if (lower.includes(key)) return value;
      }
    }
    return EXT_CODEC_MAP[ext] ?? "Unknown";
  }

  /**
   * Derive bits-per-sample, returning null for lossy formats.
   * Defaults to 16 for lossless formats where the value is unavailable.
   */
  private extractBitDepth(
    bitsPerSample: number | null,
    codec: string
  ): number | null {
    if (!LOSSLESS_CODECS.has(codec.toUpperCase())) return null;
    return bitsPerSample ?? 16;
  }
}
