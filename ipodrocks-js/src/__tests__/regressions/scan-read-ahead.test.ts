/**
 * @vitest-environment node
 *
 * The scan reads files in the background, two at a time, instead of hashing
 * each one synchronously. What must survive that:
 *
 * - results are committed in the walk's order, whichever read finishes first;
 * - a cancel, at any point, never makes unvisited files look deleted;
 * - a rescan of unchanged files gives the event loop turns, so the window and
 *   every browser client stay responsive.
 */
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { SCHEMA_SQL } from "../../main/database/schema";
import { HashManager } from "../../main/library/hash-manager";
import { LibraryScanner } from "../../main/library/library-scanner";

const MP3 = Buffer.concat([Buffer.from([0xff, 0xfb, 0x90, 0x64]), Buffer.alloc(4000, 0)]);

let root: string;
let db: Database.Database;

function seed(count: number): void {
  for (let i = 0; i < count; i++) {
    const dir = path.join(root, `Album ${i % 5}`);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${i}.mp3`), Buffer.concat([MP3, Buffer.from(`${i}`)]));
  }
}

const trackCount = () =>
  (db.prepare("SELECT COUNT(*) AS n FROM tracks").get() as { n: number }).n;

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ipr-scan-ahead-")));
  db = new Database(":memory:");
  db.exec(SCHEMA_SQL);
});

afterEach(() => {
  vi.restoreAllMocks();
  db.close();
  fs.rmSync(root, { recursive: true, force: true });
});

describe("scan read-ahead", () => {
  it("hashes to the same digest as the synchronous version", async () => {
    // Over one read buffer, so the loop has to join chunks.
    const file = path.join(root, "big.bin");
    fs.writeFileSync(file, Buffer.alloc(1_300_000, 7));
    const hashes = new HashManager(db);
    expect(await hashes.computeFileHashAsync(file)).toBe(hashes.computeFileHash(file));
  });

  it("reads two at a time and commits in walk order", async () => {
    seed(12);
    let active = 0;
    let peak = 0;
    let call = 0;
    vi.spyOn(HashManager.prototype, "computeFileHashAsync").mockImplementation(async () => {
      const n = call++;
      peak = Math.max(peak, ++active);
      // Every other read is slow, so completion order differs from walk order.
      await new Promise((r) => setTimeout(r, n % 2 === 0 ? 15 : 1));
      active--;
      return `hash-${n}`;
    });

    const scanning: string[] = [];
    const result = await new LibraryScanner(db).scanFolder(root, "music", (p) => {
      if (p.status === "scanning") scanning.push(p.file);
    });

    expect(result.filesAdded).toBe(12);
    expect(peak).toBe(2);
    expect(result.addedTrackPaths!.map((p) => path.basename(p))).toEqual(scanning);
    const byId = db.prepare("SELECT path FROM tracks ORDER BY id").all() as { path: string }[];
    expect(byId.map((r) => r.path)).toEqual(result.addedTrackPaths);
  });

  it("removes nothing when cancelled during the folder walk", async () => {
    seed(10);
    const scanner = new LibraryScanner(db);
    await scanner.scanFolder(root, "music");
    expect(trackCount()).toBe(10);

    // Cancel after the first directory has been listed: a partial listing.
    const controller = new AbortController();
    const realReaddir = fs.promises.readdir.bind(fs.promises);
    vi.spyOn(fs.promises, "readdir").mockImplementation((async (...args: never[]) => {
      const entries = await (realReaddir as (...a: never[]) => Promise<unknown>)(...args);
      controller.abort();
      return entries;
    }) as never);

    const result = await scanner.scanFolder(root, "music", undefined, controller.signal);
    expect(result.cancelled).toBe(true);
    expect(trackCount()).toBe(10);
  });

  it("removes nothing when cancelled part-way through the files", async () => {
    seed(10);
    const scanner = new LibraryScanner(db);
    await scanner.scanFolder(root, "music");

    const controller = new AbortController();
    const result = await scanner.scanFolder(
      root,
      "music",
      (p) => {
        if (p.processed === 3) controller.abort();
      },
      controller.signal
    );
    expect(result.cancelled).toBe(true);
    expect(trackCount()).toBe(10);
  });

  it("lets other work run while it checks unchanged files", async () => {
    seed(60);
    const scanner = new LibraryScanner(db);
    await scanner.scanFolder(root, "music");
    // The dummy files have no duration, and a zero-duration track is re-read.
    db.prepare("UPDATE tracks SET duration = 1").run();

    let turns = 0;
    let running = true;
    const spin = () => {
      turns++;
      if (running) setImmediate(spin);
    };
    setImmediate(spin);
    // Only the file loop counts: the folder walk before it yields by itself.
    let atFirstFile = -1;
    let atLastFile = -1;
    const result = await scanner.scanFolder(root, "music", (p) => {
      if (p.status === "scanning" && atFirstFile < 0) atFirstFile = turns;
      if (p.status === "skipped") atLastFile = turns;
    });
    running = false;

    expect(result.filesAdded).toBe(0);
    expect(atLastFile - atFirstFile).toBeGreaterThan(10);
  });
});
