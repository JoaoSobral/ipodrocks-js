/**
 * Playwright E2E — scanning one library folder leaves a sibling whose name
 * starts the same way alone.
 *
 * The scan looked up "tracks already in this folder" by a path prefix with no
 * trailing separator, so rescanning `Music` deleted the tracks of `Music2` as
 * no longer on disk, with their ratings.
 *
 * Run with: `npm run build && npx playwright test`
 */
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { test, expect } from "@playwright/test";
import { launchApp, type LaunchedApp } from "./electron-launcher";

interface ApiWindow {
  api: { invoke: (channel: string, ...args: unknown[]) => Promise<unknown> };
}

interface TrackRow {
  id: number;
  path: string;
  rating: number | null;
}

/** A minimal MP3: one MPEG-1 Layer III frame header and padding. */
const MP3 = Buffer.concat([Buffer.from([0xff, 0xfb, 0x90, 0x64]), Buffer.alloc(4000, 0)]);

let launched: LaunchedApp;
let seedDir: string;

test.beforeEach(async () => {
  seedDir = fs.mkdtempSync(path.join(os.homedir(), ".ipr-e2e-prefix-"));
  launched = await launchApp();
});

test.afterEach(async () => {
  await launched.cleanup();
  fs.rmSync(seedDir, { recursive: true, force: true });
});

test("rescanning Music keeps the tracks and ratings of Music2", async () => {
  const window = await launched.app.firstWindow();
  await window.waitForLoadState("domcontentloaded");
  const invoke = <T>(channel: string, ...args: unknown[]): Promise<T> =>
    window.evaluate(
      ([c, a]) => (window as unknown as ApiWindow).api.invoke(c as string, ...(a as unknown[])),
      [channel, args] as const
    ) as Promise<T>;
  const scan = (name: string) =>
    invoke<{ filesAdded: number; filesRemoved: number }>("library:scan", {
      folders: [{ name, path: path.join(seedDir, name), contentType: "music" }],
    });
  const tracks = () => invoke<TrackRow[]>("library:getTracks", { contentType: "music" });

  for (const name of ["Music", "Music2"]) {
    fs.mkdirSync(path.join(seedDir, name));
    fs.writeFileSync(path.join(seedDir, name, `${name} song.mp3`), MP3);
    expect((await scan(name)).filesAdded).toBe(1);
  }

  const sibling = (await tracks()).find((t) => t.path.endsWith("Music2 song.mp3"))!;
  await invoke("ratings:setTrackRating", sibling.id, 8);

  expect((await scan("Music")).filesRemoved).toBe(0);
  const kept = (await tracks()).find((t) => t.path.endsWith("Music2 song.mp3"));
  expect(kept).toMatchObject({ id: sibling.id, rating: 8 });

  // Control: a file that really left the scanned folder is still removed.
  fs.rmSync(path.join(seedDir, "Music", "Music song.mp3"));
  expect((await scan("Music")).filesRemoved).toBe(1);
  expect((await tracks()).map((t) => t.id)).toEqual([sibling.id]);
});
