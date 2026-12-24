/**
 * Playwright E2E — cancelling a scan never removes tracks.
 *
 * The scan lists the folder and reads files in the background, so a cancel can
 * land on a partial listing. Files it had not reached must not be read as
 * deleted.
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

const FILES = 40;
const MP3 = Buffer.concat([Buffer.from([0xff, 0xfb, 0x90, 0x64]), Buffer.alloc(4000, 0)]);

let launched: LaunchedApp;
let seedDir: string;

test.beforeEach(async () => {
  seedDir = fs.mkdtempSync(path.join(os.homedir(), ".ipr-e2e-scancancel-"));
  for (let i = 0; i < FILES; i++) {
    const album = path.join(seedDir, `Album ${i % 10}`);
    fs.mkdirSync(album, { recursive: true });
    fs.writeFileSync(path.join(album, `${i}.mp3`), Buffer.concat([MP3, Buffer.from(`${i}`)]));
  }
  launched = await launchApp();
});

test.afterEach(async () => {
  await launched.cleanup();
  fs.rmSync(seedDir, { recursive: true, force: true });
});

test("a cancelled rescan keeps every track", async () => {
  const window = await launched.app.firstWindow();
  await window.waitForLoadState("domcontentloaded");

  const outcome = await window.evaluate(async (folder) => {
    const { invoke } = (window as unknown as ApiWindow).api;
    const args = { folders: [{ name: "Cancel", path: folder, contentType: "music" }] };
    const first = (await invoke("library:scan", args)) as { filesAdded: number };
    const rescan = invoke("library:scan", args) as Promise<{ cancelled?: boolean }>;
    const cancel = (await invoke("scan:cancel")) as { cancelled: boolean };
    const second = await rescan;
    const tracks = (await invoke("library:getTracks", { contentType: "music" })) as unknown[];
    return { added: first.filesAdded, cancel, second, count: tracks.length };
  }, seedDir);

  expect(outcome.added).toBe(FILES);
  expect(outcome.cancel.cancelled).toBe(true);
  expect(outcome.second.cancelled).toBe(true);
  expect(outcome.count).toBe(FILES);
});
