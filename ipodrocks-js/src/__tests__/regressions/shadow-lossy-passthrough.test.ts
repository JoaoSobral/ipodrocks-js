/**
 * Regression: issue #162 — a shadow library with a lossy codec re-encoded every
 * lossy source too (an MP3 decoded and encoded again to AAC), losing quality
 * for nothing.
 *
 * The cause was not where the report pointed. `audioMatchesCodecConfig()` only
 * ever judges files already at the *shadow destination*; `_transcodeTrack()`
 * simply called the encoder for every track. The fix is an opt-in per library
 * (`shadow_libraries.passthrough_lossy`, chosen at creation) under which a lossy
 * source that fits the library's codec and bitrate is copied as-is, keeping its
 * own extension. See `shouldPassThrough()` in `shadow-reconcile.ts`.
 *
 * The encoder is mocked: whether a track is converted or copied is the subject
 * here, not what ffmpeg writes. A copy is asserted byte-identical to its source.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import Database from "better-sqlite3";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

vi.mock("../../main/sync/sync-conversion", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../main/sync/sync-conversion")>();
  return {
    ...actual,
    convertWithCodec: vi.fn(async (_src: string, dest: string) => {
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, "encoded");
      return true;
    }),
  };
});

import {
  canRunDbTests,
  closeDb,
  createTestDb,
  createTmpDir,
  cleanupTmp,
  type TestDb,
} from "../harness";
import { ShadowLibraryManager } from "../../main/library/shadow-library";
import {
  shouldPassThrough,
  type PassThroughTarget,
} from "../../main/library/shadow-reconcile";
import { convertWithCodec } from "../../main/sync/sync-conversion";
import { AppDatabase } from "../../main/database/database";
import { SCHEMA_SQL } from "../../main/database/schema";
import type { Track } from "../../shared/types";

const itDb = it.skipIf(!canRunDbTests);
const convertMock = vi.mocked(convertWithCodec);

// ---------------------------------------------------------------------------
// The decision, in isolation
// ---------------------------------------------------------------------------

describe("shouldPassThrough", () => {
  const aac256: PassThroughTarget = {
    enabled: true,
    codecName: "AAC",
    bitrateKbps: 256,
    vbrEnabled: false,
  };
  const src = (codec: string, kbps: number) => ({ codec, bitrate: kbps * 1000 });

  it("copies an MP3 at or below the library's bitrate", () => {
    expect(shouldPassThrough(src("MP3", 128), aac256)).toBe(true);
    expect(shouldPassThrough(src("MP3", 256), aac256)).toBe(true);
  });

  it("allows a little headroom over the nominal bitrate", () => {
    expect(shouldPassThrough(src("AAC", 265), aac256)).toBe(true);
    expect(shouldPassThrough(src("AAC", 270), aac256)).toBe(false);
  });

  it("converts a source above the library's bitrate down", () => {
    expect(shouldPassThrough(src("MP3", 320), aac256)).toBe(false);
  });

  it("never copies when the option is off", () => {
    expect(shouldPassThrough(src("MP3", 128), { ...aac256, enabled: false })).toBe(false);
  });

  it("never copies a lossless source, or into a lossless library", () => {
    expect(shouldPassThrough(src("FLAC", 900), aac256)).toBe(false);
    expect(shouldPassThrough(src("ALAC", 100), aac256)).toBe(false);
    expect(
      shouldPassThrough(src("MP3", 128), { ...aac256, codecName: "FLAC", bitrateKbps: null })
    ).toBe(false);
  });

  it("refuses a lossy codec the library's player may not play", () => {
    // An Ogg/Opus/Musepack file in an AAC shadow would reach a stock iPod.
    expect(shouldPassThrough(src("OGG", 128), aac256)).toBe(false);
    expect(shouldPassThrough(src("OPUS", 96), aac256)).toBe(false);
    expect(shouldPassThrough(src("MPC", 170), aac256)).toBe(false);
  });

  it("converts when the source bitrate or codec is unknown", () => {
    expect(shouldPassThrough(src("MP3", 0), aac256)).toBe(false);
    expect(shouldPassThrough({ codec: "MP3", bitrate: NaN }, aac256)).toBe(false);
    expect(shouldPassThrough(src("Unknown", 128), aac256)).toBe(false);
  });

  it("copies only same-codec sources into a VBR or quality-based library", () => {
    const vbr = { ...aac256, vbrEnabled: true };
    expect(shouldPassThrough(src("AAC", 320), vbr)).toBe(true);
    expect(shouldPassThrough(src("MP3", 128), vbr)).toBe(false);

    const mpc: PassThroughTarget = {
      enabled: true,
      codecName: "MPC",
      bitrateKbps: null,
      vbrEnabled: false,
    };
    expect(shouldPassThrough(src("MPC", 200), mpc)).toBe(true);
    expect(shouldPassThrough(src("MP3", 128), mpc)).toBe(false);
  });

  it("refuses the targets the reconcile pass refuses", () => {
    expect(
      shouldPassThrough(src("MP3", 128), { ...aac256, codecName: "DIRECT COPY" })
    ).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Through the real shadow manager
// ---------------------------------------------------------------------------

describe("shadow build with lossy pass-through", () => {
  let db: TestDb;
  let tmpDir: string;
  let libDir: string;
  let shadowDir: string;
  let folderId: number;

  beforeEach(() => {
    convertMock.mockClear();
    tmpDir = createTmpDir("shadow-passthrough-");
    libDir = path.join(tmpDir, "library");
    shadowDir = path.join(tmpDir, "shadow");
    fs.mkdirSync(path.join(libDir, "Album"), { recursive: true });
    fs.mkdirSync(shadowDir, { recursive: true });
    if (canRunDbTests) {
      db = createTestDb();
      folderId = Number(
        db
          .prepare("INSERT INTO library_folders (name, path, content_type) VALUES (?, ?, 'music')")
          .run("Library", libDir).lastInsertRowid
      );
    }
  });

  afterEach(() => {
    closeDb(db);
    cleanupTmp(tmpDir);
  });

  function aacConfigId(kbps: number): number {
    const row = db
      .prepare(
        `SELECT cc.id FROM codec_configurations cc JOIN codecs c ON cc.codec_id = c.id
         WHERE c.name = 'AAC' AND cc.bitrate_value = ?`
      )
      .get(kbps) as { id: number } | undefined;
    if (!row) throw new Error(`expected a seeded AAC ${kbps} configuration`);
    return row.id;
  }

  /** A source file on disk plus its `tracks` row. */
  function addTrack(name: string, codec: string, kbps: number, bytes: string): Track {
    const p = path.join(libDir, "Album", name);
    fs.writeFileSync(p, bytes);
    const id = Number(
      db
        .prepare(
          `INSERT INTO tracks (path, filename, content_type, library_folder_id, bitrate, file_size)
           VALUES (?, ?, 'music', ?, ?, ?)`
        )
        .run(p, name, folderId, kbps * 1000, Buffer.byteLength(bytes)).lastInsertRowid
    );
    return {
      id,
      path: p,
      filename: name,
      title: name,
      artist: "",
      albumArtist: "",
      album: "",
      genre: "",
      codec,
      duration: 0,
      bitrate: kbps * 1000,
      bitsPerSample: 0,
      fileSize: Buffer.byteLength(bytes),
      contentType: "music",
      libraryFolderId: folderId,
      trackNumber: 0,
      discNumber: 0,
    } as unknown as Track;
  }

  const folders = (): Map<number, string> => new Map([[folderId, libDir]]);
  const shadow = (...rel: string[]): string => path.join(shadowDir, "Album", ...rel);
  const convertedSources = (): string[] =>
    convertMock.mock.calls.map((c) => path.basename(c[0] as string)).sort();

  itDb("copies fitting lossy sources as-is and converts everything else", async () => {
    const mgr = new ShadowLibraryManager(db);
    const id = mgr.createShadowLibrary("AAC 256", shadowDir, aacConfigId(256), false, true);
    expect(mgr.getShadowLibraryById(id)?.passthroughLossy).toBe(true);

    const tracks = [
      addTrack("lossless.flac", "FLAC", 900, "flac-bytes"),
      addTrack("small.mp3", "MP3", 128, "mp3-bytes-128"),
      addTrack("big.mp3", "MP3", 320, "mp3-bytes-320"),
      addTrack("vorbis.ogg", "OGG", 128, "ogg-bytes"),
    ];

    const logs: string[] = [];
    await mgr.buildShadowLibrary(id, tracks, folders(), (p) => {
      if (p.logMessage) logs.push(p.logMessage);
    });

    // Copied byte for byte, under its own extension.
    expect(fs.readFileSync(shadow("small.mp3"), "utf8")).toBe("mp3-bytes-128");
    expect(fs.existsSync(shadow("small.m4a"))).toBe(false);
    // Lossless, above-bitrate and not-universally-playable sources convert.
    expect(convertedSources()).toEqual(["big.mp3", "lossless.flac", "vorbis.ogg"]);
    for (const n of ["lossless.m4a", "big.m4a", "vorbis.m4a"]) {
      expect(fs.existsSync(shadow(n)), n).toBe(true);
    }

    expect(logs).toContain("Copied as-is (already lossy): small.mp3");
    expect(logs.at(-1)).toMatch(/3 converted, 1 copied as-is, 0 skipped/);
    expect(mgr.getShadowTrackMap(id).get(tracks[1].id)?.path).toBe(shadow("small.mp3"));
  });

  itDb("a second build adopts the copy instead of copying or encoding it again", async () => {
    const mgr = new ShadowLibraryManager(db);
    const id = mgr.createShadowLibrary("AAC 256", shadowDir, aacConfigId(256), false, true);
    const tracks = [addTrack("small.mp3", "MP3", 128, "mp3-bytes-128")];
    await mgr.buildShadowLibrary(id, tracks, folders());

    // Lose the row, as a reinstall or a delete-keeping-files would.
    db.prepare("DELETE FROM shadow_tracks WHERE shadow_library_id = ?").run(id);
    const rec = await mgr.reconcileShadowLibrary(id, tracks, folders());
    expect(rec.adopted).toBe(1);
    expect(rec.rejected).toBe(0);

    const logs: string[] = [];
    await mgr.buildShadowLibrary(id, tracks, folders(), (p) => {
      if (p.logMessage) logs.push(p.logMessage);
    });
    expect(convertMock).not.toHaveBeenCalled();
    expect(logs.at(-1)).toMatch(/0 converted, 1 skipped/);
  });

  itDb("a truncated copy is rejected and copied again", async () => {
    const mgr = new ShadowLibraryManager(db);
    const id = mgr.createShadowLibrary("AAC 256", shadowDir, aacConfigId(256), false, true);
    const tracks = [addTrack("small.mp3", "MP3", 128, "mp3-bytes-128")];
    fs.mkdirSync(shadow(), { recursive: true });
    fs.writeFileSync(shadow("small.mp3"), "mp3-");

    await mgr.buildShadowLibrary(id, tracks, folders());
    expect(fs.readFileSync(shadow("small.mp3"), "utf8")).toBe("mp3-bytes-128");
  });

  itDb("with the option off, an MP3 is still re-encoded (unchanged behaviour)", async () => {
    const mgr = new ShadowLibraryManager(db);
    const id = mgr.createShadowLibrary("AAC 256", shadowDir, aacConfigId(256));
    expect(mgr.getShadowLibraryById(id)?.passthroughLossy).toBe(false);
    await mgr.buildShadowLibrary(id, [addTrack("small.mp3", "MP3", 128, "x")], folders());

    expect(convertedSources()).toEqual(["small.mp3"]);
    expect(fs.existsSync(shadow("small.m4a"))).toBe(true);
    expect(fs.existsSync(shadow("small.mp3"))).toBe(false);
  });

  itDb("the orphan prune keeps a copied file", async () => {
    const mgr = new ShadowLibraryManager(db);
    const id = mgr.createShadowLibrary("AAC 256", shadowDir, aacConfigId(256), false, true);
    await mgr.buildShadowLibrary(id, [addTrack("small.mp3", "MP3", 128, "abc")], folders());

    const pruned = await mgr.pruneOrphanedFiles(id);
    expect(pruned.deleted).toBe(0);
    expect(fs.existsSync(shadow("small.mp3"))).toBe(true);
  });

  itDb("a source replaced by a higher-bitrate one leaves no stale copy behind", async () => {
    const mgr = new ShadowLibraryManager(db);
    const id = mgr.createShadowLibrary("AAC 256", shadowDir, aacConfigId(256), false, true);
    db.prepare("UPDATE shadow_libraries SET status = 'ready' WHERE id = ?").run(id);
    const track = addTrack("song.mp3", "MP3", 128, "abc");
    await mgr.buildShadowLibrary(id, [track], folders());
    expect(fs.existsSync(shadow("song.mp3"))).toBe(true);

    const replaced = { ...track, bitrate: 320_000 } as Track;
    await mgr.propagateAddedOrUpdated([track.path], () => replaced, folders());

    expect(fs.existsSync(shadow("song.m4a"))).toBe(true);
    expect(fs.existsSync(shadow("song.mp3"))).toBe(false);
    expect(mgr.getShadowTrackMap(id).get(track.id)?.path).toBe(shadow("song.m4a"));
  });
});

// ---------------------------------------------------------------------------
// Migration
// ---------------------------------------------------------------------------

describe("passthrough_lossy migration", () => {
  it.skipIf(!canRunDbTests)("adds the column, off, to an existing database", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipr-passthrough-migration-"));
    const dbPath = path.join(dir, "ipodrock.db");
    try {
      const legacy = new Database(dbPath);
      legacy.exec(SCHEMA_SQL);
      legacy.prepare("ALTER TABLE shadow_libraries DROP COLUMN passthrough_lossy").run();
      legacy
        .prepare(
          "INSERT INTO shadow_libraries (name, path, codec_config_id) VALUES ('Old', '/old', 1)"
        )
        .run();
      legacy.close();

      const app = new AppDatabase(dbPath);
      expect(() => app.initialize()).not.toThrow();
      app.close();

      const db = new Database(dbPath, { readonly: true });
      const row = db.prepare("SELECT passthrough_lossy FROM shadow_libraries").get() as {
        passthrough_lossy: number;
      };
      db.close();
      expect(row.passthrough_lossy).toBe(0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
