/**
 * Regression — a folder scan must not reach into a sibling whose name merely
 * starts the same way.
 *
 * `LibraryScanner.scanFolder()` finds "the tracks this folder already has" by
 * path prefix, and the prefix had no trailing separator: scanning `/lib/1`
 * also matched `/lib/10/…`. Those tracks are not in `/lib/1` on disk, so the
 * scan deleted them as removed — with their ratings, play history and playlist
 * entries — and the next scan of `/lib/10` re-added them under new ids.
 *
 * It was always possible (`/Music` beside `/Music2`) and became systematic
 * with remote libraries, whose cache roots are `remote-cache/<id>`: a rescan
 * of library 1 wiped the kept copies of libraries 10 to 19.
 */
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { SCHEMA_SQL } from "../../main/database/schema";
import { folderLikePattern, LibraryScanner } from "../../main/library/library-scanner";

/** A minimal MP3: one MPEG-1 Layer III frame header and padding. */
const MP3 = Buffer.concat([Buffer.from([0xff, 0xfb, 0x90, 0x64]), Buffer.alloc(4000, 0)]);

let root: string;
let db: Database.Database;

function write(rel: string): string {
  const p = path.join(root, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, MP3);
  return p;
}

function paths(): string[] {
  return (db.prepare("SELECT path FROM tracks ORDER BY path").all() as { path: string }[]).map((r) =>
    path.relative(root, r.path).split(path.sep).join("/")
  );
}

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ipr-scan-prefix-")));
  db = new Database(":memory:");
  db.exec(SCHEMA_SQL);
});

afterEach(() => {
  db.close();
  fs.rmSync(root, { recursive: true, force: true });
});

describe("folder scan prefix", () => {
  it("ends the pattern at a path separator", () => {
    const pattern = folderLikePattern(path.join(root, "1"));
    expect(pattern.endsWith(`${path.sep === "\\" ? "\\\\" : path.sep}%`)).toBe(true);
    // Already terminated: not doubled.
    expect(folderLikePattern(`${path.join(root, "1")}${path.sep}`)).toBe(pattern);
  });

  it("leaves a sibling folder's tracks alone when one folder is rescanned", async () => {
    write("1/Band/Album/01 One.mp3");
    write("10/Band/Album/01 Ten.mp3");
    write("1 extras/Band/Album/01 Extra.mp3");
    const scanner = new LibraryScanner(db);
    for (const folder of ["1", "10", "1 extras"]) {
      await scanner.scanFolder(path.join(root, folder), "music");
    }
    expect(paths()).toEqual([
      "1 extras/Band/Album/01 Extra.mp3",
      "1/Band/Album/01 One.mp3",
      "10/Band/Album/01 Ten.mp3",
    ]);
    const idsBefore = db.prepare("SELECT id FROM tracks ORDER BY id").all();

    // The rescan that used to delete the other two as "no longer on disk".
    const result = await scanner.scanFolder(path.join(root, "1"), "music");
    expect(result.filesRemoved ?? 0).toBe(0);
    expect(db.prepare("SELECT id FROM tracks ORDER BY id").all()).toEqual(idsBefore);

    // Control: a file that really left *this* folder is still removed.
    fs.rmSync(path.join(root, "1/Band/Album/01 One.mp3"));
    const after = await scanner.scanFolder(path.join(root, "1"), "music");
    expect(after.filesRemoved).toBe(1);
    expect(paths()).toEqual(["1 extras/Band/Album/01 Extra.mp3", "10/Band/Album/01 Ten.mp3"]);
  });
});
