/**
 * @vitest-environment node
 *
 * Stopping a scan must not strand what it already committed. The rows of the
 * folders it finished, and of the files it got through in the current one, are
 * final, and the next scan skips those files as unchanged. A cancel used to
 * return before the shadow propagation, so a removed track's transcode stayed
 * on disk with no row left to find it by, and added tracks never reached the
 * shadow library.
 */
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { canRunDbTests, cleanupTmp } from "../harness";
import { installElectronMock, setupIpcSession, type IpcSession } from "../harness/ipc-harness";

installElectronMock();

const MP3 = Buffer.concat([Buffer.from([0xff, 0xfb, 0x90, 0x64]), Buffer.alloc(4000, 0)]);

let tmp: string;
let session: IpcSession;

beforeEach(async () => {
  // Under the home directory: library folders are refused anywhere else.
  tmp = fs.mkdtempSync(path.join(os.homedir(), ".ipr-scan-cancel-prop-"));
  fs.mkdirSync(path.join(tmp, "userData"), { recursive: true });
  session = await setupIpcSession({ userDataDir: tmp });
});

afterEach(() => {
  session.cleanup();
  cleanupTmp(tmp);
});

it.skipIf(!canRunDbTests)("hands on the changes made before the cancel", async () => {
  const write = (rel: string) => {
    const p = path.join(tmp, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, Buffer.concat([MP3, Buffer.from(rel)]));
    return p;
  };
  const gone = write("A/Old/song.mp3");
  for (let i = 0; i < 6; i++) write(`B/Album/${i}.mp3`);
  const folder = (name: string) => ({ name, path: path.join(tmp, name), contentType: "music" });

  // Imported from the module graph the harness just built.
  const { runLibraryScan } = await import("../../main/ipc/library");
  const { getLibrary } = await import("../../main/ipc/common");
  expect(await runLibraryScan([folder("A")])).toMatchObject({ filesAdded: 1, errors: [] });

  const db = getLibrary().getConnection();
  const track = db.prepare("SELECT id FROM tracks").get() as { id: number };
  const codec = db.prepare("SELECT id FROM codec_configurations LIMIT 1").get() as { id: number };
  const shadowRoot = path.join(tmp, "shadow");
  const transcode = write("shadow/Old/song.mpc");
  const lib = getLibrary().getShadowManager().createShadowLibrary("S", shadowRoot, codec.id);
  db.prepare(
    `INSERT INTO shadow_tracks (shadow_library_id, source_track_id, shadow_path, status)
     VALUES (?, ?, ?, 'synced')`
  ).run(lib, track.id, transcode);

  const propagate = vi.spyOn(getLibrary(), "propagateScanToShadows");
  fs.rmSync(gone);

  // A completes and drops its track; the stop lands after two files of B.
  const result = await runLibraryScan([folder("A"), folder("B")], {
    onProgress: (p) => {
      const { status, processed, total } = p as { status: string; processed: number; total: number };
      if (total === 6 && status === "added" && processed === 2) void session.invoke("scan:cancel");
    },
  });
  expect(result).toMatchObject({ cancelled: true, filesRemoved: 1, filesAdded: 2 });

  expect(propagate).toHaveBeenCalledTimes(1);
  await propagate.mock.results[0].value;
  expect(fs.existsSync(transcode)).toBe(false);
  expect(propagate.mock.calls[0][0]).toHaveLength(2);
});

it.skipIf(!canRunDbTests)("encodes for one scan at a time, and cleans up at once", async () => {
  const { getLibrary } = await import("../../main/ipc/common");
  const manager = getLibrary().getShadowManager();
  let active = 0;
  let peak = 0;
  let runs = 0;
  vi.spyOn(manager, "propagateAddedOrUpdated").mockImplementation(async () => {
    peak = Math.max(peak, ++active);
    await new Promise((r) => setTimeout(r, 5));
    active--;
    // A failed pass must not block the ones behind it.
    if (runs++ === 0) throw new Error("encoder died");
  });
  const cleanup = vi.spyOn(manager, "deleteOrphanedShadowFiles").mockReturnValue(1);

  const passes = [1, 2, 3].map((n) =>
    getLibrary().propagateScanToShadows([`/m/${n}.flac`], [], [], undefined, [`/s/${n}.mpc`])
  );
  expect(cleanup).toHaveBeenCalledTimes(3);
  const settled = await Promise.allSettled(passes);

  expect(settled.map((r) => r.status)).toEqual(["rejected", "fulfilled", "fulfilled"]);
  expect(runs).toBe(3);
  expect(peak).toBe(1);
});
