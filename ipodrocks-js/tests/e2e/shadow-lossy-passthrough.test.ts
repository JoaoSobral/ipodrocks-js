/**
 * E2E — "Don't re-encode files that are already lossy" (issue #162).
 *
 * Drives the real Create Shadow Library dialog: the checkbox and its ⓘ appear
 * for a lossy codec only. With the box ticked, an AAC 256 library built from a
 * mixed library copies the 128 kbps MP3 byte for byte (keeping `.mp3`) and
 * still transcodes the FLAC to `.m4a`. The build log names the copy, and the
 * row says the option is on.
 *
 * Run: npm run build && npx playwright test tests/e2e/shadow-lossy-passthrough.test.ts
 */
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { spawnSync } from "child_process";
import { test, expect, type Page } from "@playwright/test";
import { launchApp, type LaunchedApp } from "./electron-launcher";

let launched: LaunchedApp;
let rootDir: string;
let libraryDir: string;
let shadowDir: string;

function ffmpegAvailable(): boolean {
  try {
    return spawnSync("ffmpeg", ["-version"], { encoding: "utf8" }).status === 0;
  } catch {
    return false;
  }
}

function makeSource(relPath: string, codecArgs: string[]): void {
  const full = path.join(libraryDir, relPath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  const r = spawnSync(
    "ffmpeg",
    ["-y", "-f", "lavfi", "-i", "sine=frequency=440:duration=2", ...codecArgs, full],
    { encoding: "utf8" }
  );
  if (r.status !== 0) throw new Error(`ffmpeg failed for ${relPath}: ${r.stderr}`);
}

test.skip(!ffmpegAvailable(), "requires ffmpeg to generate and transcode fixtures");

test.beforeEach(async () => {
  // `shadow:create` and `library:addFolder` enforce a path allowlist.
  rootDir = fs.mkdtempSync(path.join(os.homedir(), ".ipr-e2e-shadow-lossy-"));
  libraryDir = path.join(rootDir, "library");
  shadowDir = path.join(rootDir, "shadow");
  fs.mkdirSync(libraryDir, { recursive: true });
  fs.mkdirSync(shadowDir, { recursive: true });
  // The Musepack reminder would cover the dialog on a host without mpcenc —
  // see shadow-codec-select.test.ts.
  launched = await launchApp(undefined, { seedPrefs: { mpcRemindDisabled: true } });
});

test.afterEach(async () => {
  await launched.cleanup();
  try {
    fs.rmSync(rootDir, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
});

async function invoke<T>(window: Page, channel: string, ...args: unknown[]): Promise<T> {
  return window.evaluate(
    ({ channel, args }) =>
      (window as unknown as {
        api: { invoke: (c: string, ...a: unknown[]) => Promise<unknown> };
      }).api.invoke(channel, ...args),
    { channel, args }
  ) as Promise<T>;
}

async function pickCodec(window: Page, label: RegExp): Promise<void> {
  const select = window.locator('[data-testid="shadow-codec-select"]');
  await select.locator('button:not([aria-label="More info"])').first().click();
  const option = window.locator('[role="listbox"] [role="option"]', { hasText: label }).first();
  await option.scrollIntoViewIfNeeded();
  await option.click();
}

test("a lossy shadow library copies a fitting MP3 as-is and still converts the FLAC", async () => {
  const window = await launched.app.firstWindow();
  await window.waitForLoadState("domcontentloaded");
  await window.waitForFunction(
    () => typeof (window as unknown as { api?: { invoke?: unknown } }).api?.invoke === "function",
    null,
    { timeout: 15_000 }
  );

  makeSource("Artist/Album/lossless.flac", ["-c:a", "flac"]);
  makeSource("Artist/Album/small.mp3", ["-c:a", "libmp3lame", "-b:a", "128k"]);
  const folder = { name: "E2E Lossy", path: libraryDir, contentType: "music" };
  await invoke(window, "library:addFolder", folder);
  const scan = await invoke<{ error?: string }>(window, "library:scan", { folders: [folder] });
  expect(scan?.error).toBeUndefined();

  const libraryNav = window
    .locator('[data-panel="library"], [data-testid="nav-library"], button:has-text("Library")')
    .first();
  if (await libraryNav.isVisible()) await libraryNav.click();

  await window.locator('button:has-text("+ Create")').first().click();
  const dialog = window.getByRole("dialog").filter({ hasText: "Create Shadow Library" });
  await dialog.waitFor({ timeout: 10_000 });

  const passthrough = window.locator('[data-testid="shadow-passthrough-lossy"]');

  // Lossless codec: the option does not apply and is not offered.
  await pickCodec(window, /^FLAC/);
  await expect(passthrough).toHaveCount(0);

  // Lossy codec: offered, off by default, with its ⓘ beside it.
  await pickCodec(window, /AAC.*256kbps/);
  await expect(passthrough).toBeVisible();
  await expect(passthrough).not.toBeChecked();
  const label = dialog.locator("label", { has: passthrough });
  await expect(label).toContainText("Don't re-encode files that are already lossy");
  await expect(label.locator('button[aria-label="More info"]')).toBeVisible();

  await passthrough.check();
  await dialog.getByPlaceholder("MP3 320k for iPod").fill("AAC keep lossy");
  await dialog.locator("#shadow-path").fill(shadowDir);
  await dialog.getByRole("button", { name: "Create & Build" }).click();

  // Wait for the build to finish.
  await expect
    .poll(
      async () =>
        (await invoke<Array<{ name: string; status: string }>>(window, "shadow:getAll")).find(
          (l) => l.name === "AAC keep lossy"
        )?.status,
      { timeout: 60_000 }
    )
    .toBe("ready");

  const album = path.join(shadowDir, "Artist", "Album");
  const copied = path.join(album, "small.mp3");
  expect(fs.existsSync(copied)).toBe(true);
  expect(
    fs.readFileSync(copied).equals(fs.readFileSync(path.join(libraryDir, "Artist/Album/small.mp3")))
  ).toBe(true);
  expect(fs.existsSync(path.join(album, "small.m4a"))).toBe(false);
  expect(fs.existsSync(path.join(album, "lossless.m4a"))).toBe(true);

  const libs = await invoke<Array<{ name: string; passthroughLossy: boolean; trackCount: number }>>(
    window,
    "shadow:getAll"
  );
  const lib = libs.find((l) => l.name === "AAC keep lossy");
  expect(lib?.passthroughLossy).toBe(true);
  expect(lib?.trackCount).toBe(2);

  // The build log names the copy.
  await expect(window.getByText("Copied as-is (already lossy): small.mp3")).toBeVisible();

  // The row says the option is on.
  await window.keyboard.press("Escape");
  await expect(window.getByText(/lossy files kept as-is/)).toBeVisible();
});
