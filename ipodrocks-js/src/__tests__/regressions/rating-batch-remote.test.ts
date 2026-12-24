/**
 * @vitest-environment node
 *
 * A browser rewrites the whole Rockbox index for every `patch`, so one call per
 * rating made 500 ratings cost 500 copies of it. A sync's ratings now go out in
 * one patch, and must leave exactly the bytes the local path leaves.
 */
import * as fs from "fs";
import * as path from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  canRunDbTests,
  cleanupTmp,
  closeDb,
  createTestDb,
  createTmpDir,
  seedDevice,
  seedLibraryFolder,
  seedTrack,
  writeTcdFixture,
  type TestDb,
} from "../harness";
import { makeDirectoryHandle } from "../harness/fs-handle";
import { dispatchLocalRpc } from "../harness/rpc-dispatch";
import { webDeviceRoot } from "../../main/devices/fs";
import { RemoteDeviceFs } from "../../main/devices/fs/remote-device-fs";
import type { DeviceRpcTransport } from "../../main/devices/fs/device-transport";
import type { DeviceRpcVerb } from "../../shared/device-rpc";
import { resetBackupState } from "../../main/rockbox/tagcache-index";
import {
  propagateRatingsToDevice,
  propagateRatingsToDeviceOn,
} from "../../main/sync/rating-propagate";

const WEB_ROOT = webDeviceRoot(7);
const COUNT = 25;

describe.skipIf(!canRunDbTests)("ratings to a browser-held device go out in one patch", () => {
  let db: TestDb;
  let remote: string;
  let local: string;
  let remoteId: number;
  let localId: number;
  let idxIds: Map<number, number>;
  let calls: DeviceRpcVerb[];
  let failPatch: boolean;

  const index = (mount: string) => path.join(mount, ".rockbox", "database_idx.tcd");
  const pushedCount = (deviceId: number) =>
    (
      db
        .prepare(
          "SELECT COUNT(*) AS n FROM device_track_ratings WHERE device_id = ? AND last_pushed_rating IS NOT NULL"
        )
        .get(deviceId) as { n: number }
    ).n;

  function deviceFs(): RemoteDeviceFs {
    const transport: DeviceRpcTransport = {
      clockSkewMs: 0,
      rootName: "IPOD",
      writable: true,
      async call<T>(verb: DeviceRpcVerb, args: unknown[]): Promise<T> {
        calls.push(verb);
        if (verb === "patch" && failPatch) throw new Error("link dropped");
        return (await dispatchLocalRpc(makeDirectoryHandle(remote), verb, args)) as T;
      },
      async pull() {},
      async push() {},
    };
    return new RemoteDeviceFs(WEB_ROOT, transport);
  }

  const push = () =>
    propagateRatingsToDeviceOn(db, remoteId, deviceFs(), WEB_ROOT, idxIds, new Set(idxIds.keys()));

  beforeEach(() => {
    db = createTestDb();
    remote = createTmpDir("rating-batch-remote-");
    local = createTmpDir("rating-batch-local-");
    resetBackupState();
    calls = [];
    failPatch = false;
    const folderId = seedLibraryFolder(db, { name: "Music", path: "/music", contentType: "music" });
    remoteId = seedDevice(db, { name: "Remote", mountPath: WEB_ROOT });
    localId = seedDevice(db, { name: "Local", mountPath: local });

    idxIds = new Map();
    const fixture = [];
    for (let i = 0; i < COUNT; i++) {
      const id = seedTrack(db, {
        path: `/music/${i}.flac`,
        title: `T${i}`,
        libraryFolderId: folderId,
      } as Parameters<typeof seedTrack>[1]);
      db.prepare("UPDATE tracks SET rating = ?, rating_version = 1 WHERE id = ?").run((i % 10) + 1, id);
      idxIds.set(id, i);
      fixture.push({ path: `/Music/${i}.flac`, playCount: 0, playTimeMs: 0, lengthMs: 1000, rating: 0, lastPlayedSerial: 0 });
    }
    writeTcdFixture(remote, fixture);
    writeTcdFixture(local, fixture);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    closeDb(db);
    cleanupTmp(remote);
    cleanupTmp(local);
  });

  it("issues one patch and leaves the same bytes as the local path", async () => {
    const before = fs.readFileSync(index(remote));
    const report = await push();
    propagateRatingsToDevice(db, localId, local, idxIds, new Set(idxIds.keys()));

    expect(report).toMatchObject({ written: COUNT, failed: 0, unavailable: 0 });
    expect(calls.filter((c) => c === "patch")).toHaveLength(1);
    expect(fs.readFileSync(index(remote)).equals(fs.readFileSync(index(local)))).toBe(true);
    expect(fs.readFileSync(index(remote) + ".ipodrocks-bak").equals(before)).toBe(true);
    expect(pushedCount(remoteId)).toBe(COUNT);
  });

  it("fails one bad record alone", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const [first] = idxIds.keys();
    idxIds.set(first, 9999);
    expect(await push()).toMatchObject({ written: COUNT - 1, failed: 1 });
    expect(pushedCount(remoteId)).toBe(COUNT - 1);
  });

  it("marks nothing when the patch fails, and the next sync sends it all", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    failPatch = true;
    expect(await push()).toMatchObject({ written: 0, failed: COUNT });
    expect(pushedCount(remoteId)).toBe(0);

    failPatch = false;
    expect(await push()).toMatchObject({ written: COUNT, failed: 0 });
  });
});
