/**
 * Playwright E2E — `.m4b` audiobooks are scanned (issue #160)
 *
 * An `.m4b` is an MP4 container, usually AAC with chapters; the extension only
 * tells players it is a book. The scanner's extension whitelist skipped it, so
 * an Audiobooks folder of `.m4b` files scanned as empty.
 *
 * Real ffmpeg-made files, one AAC and one ALAC, so the codec mapping is checked
 * too: an `.m4b` must read as AAC, and an ALAC one as ALAC, like `.m4a`.
 *
 * Run with: `npm run build && npx playwright test`
 */
import { spawnSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { test, expect } from "@playwright/test";
import { launchApp, type LaunchedApp } from "./electron-launcher";

interface ApiWindow {
  api: { invoke: (channel: string, ...args: unknown[]) => Promise<unknown> };
}

function ffmpegAvailable(): boolean {
  try {
    return spawnSync("ffmpeg", ["-version"], { encoding: "utf8" }).status === 0;
  } catch {
    return false;
  }
}

test.skip(!ffmpegAvailable(), "requires ffmpeg to generate .m4b fixtures");

let launched: LaunchedApp;
let seedDir: string;

function makeM4b(relPath: string, title: string, codec: "aac" | "alac"): void {
  const full = path.join(seedDir, relPath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  const r = spawnSync(
    "ffmpeg",
    [
      "-y", "-f", "lavfi",
      "-i", "sine=frequency=440:duration=1",
      "-metadata", `title=${title}`,
      "-metadata", "artist=E2E Narrator",
      "-metadata", "album=E2E Book",
      "-c:a", codec,
      // The muxer picks its format from the extension; .m4b maps to ipod.
      "-f", "ipod",
      full,
    ],
    { encoding: "utf8" }
  );
  if (r.status !== 0) throw new Error(`ffmpeg failed for ${relPath}: ${r.stderr}`);
}

test.beforeEach(async () => {
  seedDir = fs.mkdtempSync(path.join(os.homedir(), ".ipr-e2e-m4b-"));
  launched = await launchApp();
});

test.afterEach(async () => {
  await launched.cleanup();
  try {
    fs.rmSync(seedDir, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
});

test(".m4b files in an Audiobooks folder are catalogued with the right codec", async () => {
  const window = await launched.app.firstWindow();
  await window.waitForLoadState("domcontentloaded");

  makeM4b("E2E Book/Part 1.m4b", "Part 1", "aac");
  makeM4b("E2E Book/Part 2.m4b", "Part 2", "alac");

  const result = (await window.evaluate(
    (folderPath) =>
      (window as unknown as ApiWindow).api.invoke("library:scan", {
        folders: [{ name: "E2E Books", path: folderPath, contentType: "audiobook" }],
      }),
    seedDir
  )) as { filesAdded: number };
  expect(result.filesAdded).toBe(2);

  const tracks = (await window.evaluate(() =>
    (window as unknown as ApiWindow).api.invoke("library:getTracks", {
      contentType: "audiobook",
    })
  )) as Array<{ title: string; path: string; codec: string }>;

  const byTitle = Object.fromEntries(tracks.map((t) => [t.title, t]));
  expect(Object.keys(byTitle).sort()).toEqual(["Part 1", "Part 2"]);
  expect(byTitle["Part 1"].path.endsWith(".m4b")).toBe(true);
  expect(byTitle["Part 1"].codec).toBe("AAC");
  expect(byTitle["Part 2"].codec).toBe("ALAC");
});
