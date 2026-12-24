/**
 * Playwright E2E — the two virtualised track lists (Library panel and the
 * Classic playlist picker) with more songs than fit on screen.
 *
 * Both render only the rows in view (`react-window`), so the ways they break
 * are a list that renders everything, one that stops at the first screenful,
 * and one left scrolled past the end when a filter shortens it. Rows are also
 * keyed and reused, so a click has to reach the track the row now shows.
 *
 * Run with: `npm run build && npx playwright test tests/e2e/long-track-lists.test.ts`
 */
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { test, expect, type Locator, type Page } from "@playwright/test";
import { launchApp, type LaunchedApp } from "./electron-launcher";

const COUNT = 200;
const name = (i: number) => `song ${String(i).padStart(3, "0")}`;

interface Track {
  id: number;
  title: string;
  path: string;
  rating: number | null;
}

let launched: LaunchedApp;
let seedDir: string;
let window: Page;
let tracks: Track[];

function invoke<T>(channel: string, arg?: unknown): Promise<T> {
  return window.evaluate(
    ([ch, a]) =>
      (
        globalThis as unknown as {
          api: { invoke: (c: string, ...args: unknown[]) => Promise<unknown> };
        }
      ).api.invoke(ch as string, ...(a === undefined ? [] : [a])),
    [channel, arg] as [string, unknown]
  ) as Promise<T>;
}

const byName = (i: number) => tracks.find((t) => path.parse(t.path).name === name(i))!;

/** Scrolls the list a row belongs to, all the way down or back up. */
async function scrollList(rows: Locator, to: "end" | "start"): Promise<void> {
  await rows.first().evaluate((row, where) => {
    const list = row.closest(".scrollbar-thin") as HTMLElement;
    list.scrollTop = where === "end" ? list.scrollHeight : 0;
  }, to);
}

test.beforeEach(async () => {
  seedDir = fs.mkdtempSync(path.join(os.homedir(), ".ipr-e2e-long-list-"));
  for (let i = 0; i < COUNT; i++) {
    fs.writeFileSync(path.join(seedDir, `${name(i)}.mp3`), Buffer.from(`bytes-${i}`));
  }
  launched = await launchApp();
  window = await launched.app.firstWindow();
  await window.waitForLoadState("domcontentloaded");
  const folder = { name: "E2E Long List", path: seedDir, contentType: "music" };
  await invoke("library:addFolder", folder);
  await invoke("library:scan", { folders: [folder] });
  tracks = await invoke<Track[]>("library:getTracks", { contentType: "music" });
  expect(tracks).toHaveLength(COUNT);
  // The panels read the library when they mount.
  await window.reload();
  await window.waitForLoadState("domcontentloaded");
});

test.afterEach(async () => {
  await launched.cleanup();
  fs.rmSync(seedDir, { recursive: true, force: true });
});

test("the Library list scrolls to its end, and rates the row that was clicked", async () => {
  await window.locator('button:has-text("Library")').first().click();
  const rows = window.locator('[data-testid^="library-track-row-"]');
  const row = (i: number) => window.getByTestId(`library-track-row-${byName(i).id}`);

  await window.getByRole("button", { name: /^Title/ }).click();
  await expect(row(0)).toBeVisible();
  expect(await rows.count()).toBeLessThan(COUNT / 2);
  await expect(row(COUNT - 1)).toHaveCount(0);

  await scrollList(rows, "end");
  await expect(row(COUNT - 1)).toBeVisible();
  await expect(row(0)).toHaveCount(0);

  await row(COUNT - 1).getByRole("button", { name: "4 star" }).click();
  await expect
    .poll(async () => {
      const now = await invoke<Track[]>("library:getTracks", { contentType: "music" });
      return now.filter((t) => t.rating).map((t) => [t.id, t.rating]);
    })
    .toEqual([[byName(COUNT - 1).id, 8]]);
  // The refresh that follows a rating must not throw the list back to the top.
  await expect(row(COUNT - 1)).toBeVisible();

  // Shortened while scrolled to the end.
  await window.getByPlaceholder(/search/i).first().fill(name(7));
  await expect(row(7)).toBeVisible();
  await expect(rows).toHaveCount(1);
});

test("the playlist picker scrolls to its end, and ticks the row that was clicked", async () => {
  await window.locator('button:has-text("Playlists")').first().click();
  await window.locator('button:has-text("+ Create Playlist")').first().click();
  await window.getByTestId("create-classic-card").click();
  const rows = window.locator('[data-testid^="classic-track-row-"]');
  const row = (i: number) => window.getByTestId(`classic-track-row-${byName(i).id}`);

  // Sort by title, first song first, whatever the picker opens with.
  const title = window.getByTestId("classic-track-picker").getByRole("button", { name: /^Title/ });
  await expect(title).toBeVisible();
  if (!(await title.innerText()).includes("▲")) await title.click();
  await expect(title).toContainText("▲");
  await expect(row(0)).toBeVisible();
  expect(await rows.count()).toBeLessThan(COUNT / 2);

  const last = COUNT - 1;
  await scrollList(rows, "end");
  await expect(row(last)).toBeVisible();
  await row(last).getByRole("checkbox").check();
  await expect(window.getByTestId("classic-selection-count")).toHaveText("1 / 500 selected");

  // Scrolled out of view and back, it is still ticked.
  await scrollList(rows, "start");
  await expect(row(last)).toHaveCount(0);
  await scrollList(rows, "end");
  await expect(row(last).getByRole("checkbox")).toBeChecked();

  await window.getByTestId("classic-picker-search").fill(name(7));
  await expect(rows).toHaveCount(1);
  await expect(row(7).getByRole("checkbox")).not.toBeChecked();
});
