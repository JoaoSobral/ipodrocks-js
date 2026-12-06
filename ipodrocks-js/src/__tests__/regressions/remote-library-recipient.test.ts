/**
 * Regression — the recipient's side of library sharing, against a peer that
 * is not to be trusted.
 *
 * The peer here is a stand-in with a valid countersigning key (so every
 * answer is "from the server we paired with") that sends what a hostile or
 * broken sharer could: traversal in a relative path, a non-audio file behind
 * an audio name, more bytes than asked for, a revocation. What is pinned:
 *
 * - a catalogue row's path cannot leave the cache root, and a row that tries
 *   is dropped rather than repaired into something else;
 * - "Keep offline" accepts a file only when its *bytes* are audio and its size
 *   matches, and the kept copy becomes an ordinary library track;
 * - a revocation purges the cache, the catalogue and the library tracks;
 * - turning downloads off on the sharer purges the cache on the next refresh;
 * - a friend's tracks kept offline here are never re-shared onward, by folder
 *   or through a playlist;
 * - the managed cache folder cannot be removed out from under its library.
 *
 * And, from the review of the first version, the ways an *honest* peer and an
 * ordinary network broke it:
 *
 * - the byte ceiling is what was asked for, never what the peer declares;
 * - one track's trouble (a stale size, a checksum that no longer matches) fails
 *   that track and leaves the library and the rest of the batch alone;
 * - a "busy" answer is waited out, not counted as a failure;
 * - two keeps of one track, and a removal under a running keep, do not collide;
 * - two catalogue rows never share one file; a copy whose row went away is
 *   deleted; a kept podcast is a podcast;
 * - the cache cannot be added, or scanned piecemeal, as a library folder.
 */
import * as crypto from "crypto";
import * as fs from "fs";
import * as http from "http";
import * as os from "os";
import * as path from "path";
import express from "express";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { setHost, createNodeHost, resetHost } from "../../main/host";

let dataDir: string;
let server: http.Server;
let origin: string;

let store: typeof import("../../main/remote-library/store");
let sync: typeof import("../../main/remote-library/catalog-sync");
let cache: typeof import("../../main/remote-library/cache");
let common: typeof import("../../main/ipc/common");
let shares: typeof import("../../server/federation/shares");
let serverDb: typeof import("../../server/db");
let signing: typeof import("../../server/federation/signing");
let library: typeof import("../../main/ipc/library");

const SHARE_ID = "R".repeat(16);
const sharer = crypto.generateKeyPairSync("ed25519");
const sharerPublic = sharer.publicKey.export({ format: "der", type: "spki" }).toString("base64url");

/** A minimal MP3: one MPEG-1 Layer III frame header and padding. */
const MP3 = Buffer.concat([Buffer.from([0xff, 0xfb, 0x90, 0x64]), Buffer.alloc(4000, 0)]);
const HTML = Buffer.from("<html><script>alert(1)</script></html>".padEnd(4004, " "));

interface FakeState {
  revoked: boolean;
  allowDownload: boolean;
  items: Record<string, unknown>[];
  files: Record<string, Buffer>;
  /** Extra bytes appended to every media response. */
  overflow: number;
  /** Overrides the Content-Range a media answer declares. */
  contentRange?: string;
  /** Milliseconds every media answer waits before it starts. */
  mediaDelayMs: number;
  /** Media requests answered with an unsigned 429 before the real answer. */
  busyAnswers: number;
  mediaRequests: number;
}
let peer: FakeState;

/**
 * Countersigns like the real sharer: over the nonce, the *status* and the body
 * digest, attached as the head is written.
 */
function countersign(req: express.Request, res: express.Response): void {
  const nonce = String(req.headers["x-ipodrocks-nonce"] ?? "");
  const writeHead = res.writeHead as (...args: unknown[]) => express.Response;
  res.writeHead = function (this: express.Response, ...args: unknown[]) {
    const status = typeof args[0] === "number" ? args[0] : res.statusCode;
    const digest = String(res.getHeader("x-ipodrocks-body-sha256") ?? "-");
    res.setHeader(
      "x-ipodrocks-response-sig",
      crypto
        .sign(
          null,
          Buffer.from(["ipodrocks-federation-response-v2", SHARE_ID, nonce, String(status), digest].join("\n")),
          sharer.privateKey
        )
        .toString("base64url")
    );
    return writeHead.apply(this, args);
  } as typeof res.writeHead;
}

function sendJson(res: express.Response, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.setHeader("x-ipodrocks-body-sha256", crypto.createHash("sha256").update(text).digest("base64url"));
  res.status(status).type("application/json").send(text);
}

function fakePeerApp(): express.Express {
  const app = express();
  app.get("/api/federation/media/:ref", (_req, res, next) => {
    peer.mediaRequests++;
    if (peer.busyAnswers > 0) {
      // The sharer's flood limiter runs before authentication: no signature.
      peer.busyAnswers--;
      res.setHeader("Retry-After", "0");
      res.status(429).json({ error: "slow down" });
      return;
    }
    next();
  });
  app.use((req, res, next) => {
    countersign(req, res);
    if (peer.revoked) {
      sendJson(res, 410, { error: "revoked" });
      return;
    }
    next();
  });
  app.get("/api/federation/info", (_req, res) => {
    sendJson(res, 200, { allowDownload: peer.allowDownload, trackCount: peer.items.length });
  });
  app.get("/api/federation/catalog", (_req, res) => {
    sendJson(res, 200, { total: peer.items.length, offset: 0, items: peer.items, nextOffset: null });
  });
  app.get("/api/federation/media/:ref", (req, res) => {
    const body = peer.files[req.params.ref];
    if (!body) {
      sendJson(res, 404, { error: "Not found" });
      return;
    }
    const m = /^bytes=(\d+)-(\d+)$/.exec(String(req.headers.range ?? ""));
    const start = m ? Number(m[1]) : 0;
    const end = Math.min(m ? Number(m[2]) : body.length - 1, body.length - 1);
    setTimeout(() => {
      res.status(206);
      res.setHeader("Content-Range", peer.contentRange ?? `bytes ${start}-${end}/${body.length}`);
      // Deliberately no Content-Length: the overflow case streams past the range.
      res.end(Buffer.concat([body.subarray(start, end + 1), Buffer.alloc(peer.overflow, 1)]));
    }, peer.mediaDelayMs);
  });
  return app;
}

function item(ref: string, relPath: string, extra: Record<string, unknown> = {}) {
  return { ref, relPath, title: ref, album: "Album", artist: "Band", fileSize: 4004, contentType: "music", ...extra };
}

beforeEach(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ipr-remote-recipient-"));
  process.env.IPODROCKS_DATA_DIR = dataDir;
  process.env.IPODROCKS_FEDERATION_ALLOW_LOOPBACK = "1";
  setHost(createNodeHost());
  serverDb = await import("../../server/db");
  serverDb.closeServerDb();
  store = await import("../../main/remote-library/store");
  sync = await import("../../main/remote-library/catalog-sync");
  cache = await import("../../main/remote-library/cache");
  common = await import("../../main/ipc/common");
  shares = await import("../../server/federation/shares");
  signing = await import("../../server/federation/signing");
  library = await import("../../main/ipc/library");
  cache.resetCacheState();
  cache.setCacheHooks({
    scan: (folders) => library.runLibraryScan(folders, { skipKeyAnalysis: true }),
    afterTracksRemoved: () => undefined,
  });

  peer = {
    revoked: false,
    allowDownload: true,
    overflow: 0,
    mediaDelayMs: 0,
    busyAnswers: 0,
    mediaRequests: 0,
    items: [
      item("good1", "Band/Album/01 Good.mp3"),
      item("good2", "Band/Album/02 Also Good.mp3"),
      item("evil1", "../../../../etc/passwd.mp3"),
      item("evil2", "Band/../../escape.mp3"),
      item("evil3", "/etc/absolute.mp3"),
      item("evil4", "Band\\..\\..\\win.mp3"),
      item("evil5", "Band/Album/not-audio.html"),
      item("html", "Band/Album/03 Disguised.mp3"),
      item("bad ref!", "Band/Album/04 Ref.mp3"),
    ],
    files: { good1: MP3, good2: MP3, html: HTML },
  };
  server = http.createServer(fakePeerApp());
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

afterEach(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  delete process.env.IPODROCKS_FEDERATION_ALLOW_LOOPBACK;
  serverDb.closeServerDb();
  resetHost();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

function addLibrary(): number {
  const id = store.insertRemoteLibrary(common.getLibraryDb(), {
    name: "Ana",
    target: { origin, shareId: SHARE_ID, sharerPublicKey: sharerPublic, lan: true },
    allowDownload: true,
  });
  if (typeof id !== "number") throw new Error(id.error);
  return id;
}

/** The managed library folders of a remote library, as `library_folders` rows. */
function cacheFolders(id: number) {
  return store.managedCacheFolders(common.getLibraryDb(), id);
}

/** Library tracks that are this remote library's kept copies. */
function keptTrackTypes(id: number): string[] {
  return (
    common
      .getLibraryDb()
      .prepare(
        `SELECT t.content_type AS ct FROM tracks t
           JOIN library_folders f ON f.id = t.library_folder_id
          WHERE f.id IN (${cacheFolders(id).map((f) => f.id).join(",") || "NULL"})
          ORDER BY t.path`
      )
      .all() as { ct: string }[]
  ).map((r) => r.ct);
}

function cacheFiles(id: number): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    if (!fs.existsSync(d)) return;
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      if (e.isDirectory()) walk(path.join(d, e.name));
      else out.push(path.relative(store.remoteCacheRoot(id), path.join(d, e.name)).split(path.sep).join("/"));
    }
  };
  walk(store.remoteCacheRoot(id));
  return out.sort();
}

function remoteIdsByRef(id: number): Map<string, number> {
  const rows = common
    .getLibraryDb()
    .prepare("SELECT id, ref FROM remote_tracks WHERE remote_library_id = ?")
    .all(id) as { id: number; ref: string }[];
  return new Map(rows.map((r) => [r.ref, r.id]));
}

describe("catalogue", () => {
  it("keeps only rows whose path stays inside the cache root", async () => {
    const id = addLibrary();
    expect(await sync.refreshRemoteLibrary(common.getLibraryDb(), id)).toEqual({ ok: true, trackCount: 3 });
    const refs = [...remoteIdsByRef(id).keys()].sort();
    expect(refs).toEqual(["good1", "good2", "html"]);
    const root = store.remoteCacheRoot(id);
    const paths = common
      .getLibraryDb()
      .prepare("SELECT cache_path FROM remote_tracks WHERE remote_library_id = ?")
      .all(id) as { cache_path: string }[];
    for (const { cache_path } of paths) {
      expect(path.relative(root, cache_path).startsWith("..")).toBe(false);
    }
  });

  it("cleans text fields and refuses a relative path that resolves upward", () => {
    expect(store.cleanRelPath("a/../b.mp3")).toBeNull();
    expect(store.cleanRelPath("a/./b.mp3")).toBeNull();
    expect(store.cleanRelPath("a//b.mp3")).toBeNull();
    expect(store.cleanRelPath("a/b.exe")).toBeNull();
    expect(store.cleanRelPath("a/b\u0000.mp3")).toBeNull();
    expect(store.cleanRelPath('A:B/c*d?.mp3')).toBe("A_B/c_d_.mp3");
    const row = store.sanitizeCatalogItem({ ...item("x", "a/b.mp3"), title: "T\u0007itle\n", year: Infinity }, 1);
    expect(row?.title).toBe("Title");
    expect(row?.year).toBeNull();
  });
});

describe("keep offline", () => {
  it("keeps real audio as a library track and refuses bytes that are not audio", async () => {
    const id = addLibrary();
    await sync.refreshRemoteLibrary(common.getLibraryDb(), id);
    const ids = remoteIdsByRef(id);
    const result = await cache.keepOffline(common.getLibraryDb(), id, [ids.get("good1")!, ids.get("html")!]);
    expect(result).toMatchObject({ downloaded: 1, failed: 1 });
    expect((result as { errors: string[] }).errors.join(" ")).toMatch(/not a recognised audio format/);

    const kept = store.listRemoteTracks(common.getLibraryDb(), id, {}).tracks;
    expect(kept.find((t) => t.ref === "good1")?.cached).toBe(true);
    expect(kept.find((t) => t.ref === "html")?.cached).toBe(false);
    // No half-written file is left behind for the HTML one.
    expect(cacheFiles(id)).toEqual(["music/Band/Album/01 Good.mp3"]);

    const track = common
      .getLibraryDb()
      .prepare("SELECT t.id FROM tracks t JOIN remote_tracks rt ON rt.cache_path = t.path WHERE rt.ref = 'good1'")
      .get();
    expect(track).toBeTruthy();
  });

  it("refuses a body longer than the range it asked for", async () => {
    const id = addLibrary();
    await sync.refreshRemoteLibrary(common.getLibraryDb(), id);
    peer.overflow = 10;
    const result = await cache.keepOffline(common.getLibraryDb(), id, [remoteIdsByRef(id).get("good1")!]);
    expect(result).toMatchObject({ downloaded: 0, failed: 1 });
  });

  it("is refused outright when the sharer has turned downloads off, and purges what was kept", async () => {
    const id = addLibrary();
    await sync.refreshRemoteLibrary(common.getLibraryDb(), id);
    await cache.keepOffline(common.getLibraryDb(), id, [remoteIdsByRef(id).get("good1")!]);

    peer.allowDownload = false;
    await sync.refreshRemoteLibrary(common.getLibraryDb(), id);
    expect(fs.existsSync(store.remoteCacheRoot(id))).toBe(false);
    expect(await cache.keepOffline(common.getLibraryDb(), id, [remoteIdsByRef(id).get("good2")!])).toEqual({
      error: expect.stringMatching(/turned off/),
    });
  });
});

describe("revocation", () => {
  it("purges the cache, the catalogue and the library tracks", async () => {
    const id = addLibrary();
    await sync.refreshRemoteLibrary(common.getLibraryDb(), id);
    await cache.keepOffline(common.getLibraryDb(), id, [remoteIdsByRef(id).get("good1")!]);
    const db = common.getLibraryDb();
    const cacheFolderId = cacheFolders(id)[0].id;
    expect(db.prepare("SELECT COUNT(*) AS n FROM tracks WHERE library_folder_id = ?").get(cacheFolderId)).toEqual({ n: 1 });

    peer.revoked = true;
    expect(await sync.refreshRemoteLibrary(db, id)).toEqual({ error: expect.stringMatching(/stopped sharing/) });
    expect(store.getRemoteLibraryRow(db, id)?.status).toBe("revoked");
    expect(db.prepare("SELECT COUNT(*) AS n FROM remote_tracks WHERE remote_library_id = ?").get(id)).toEqual({ n: 0 });
    expect(db.prepare("SELECT COUNT(*) AS n FROM tracks WHERE library_folder_id = ?").get(cacheFolderId)).toEqual({ n: 0 });
    expect(cacheFolders(id)).toEqual([]);
    expect(fs.existsSync(store.remoteCacheRoot(id))).toBe(false);
  });

  it("is not undone by a refresh that was already fetching pages", async () => {
    const id = addLibrary();
    const db = common.getLibraryDb();
    await sync.refreshRemoteLibrary(db, id);
    // A stream or a keep saw the 410 while a refresh was between its last page
    // and the write: the write must not bring the library back as active.
    const refresh = sync.refreshRemoteLibrary(db, id);
    await sync.handlePeerFailure(db, id, new (await import("../../main/remote-library/peer-client")).PeerError("gone", "revoked"));
    await refresh;
    expect(store.getRemoteLibraryRow(db, id)?.status).toBe("revoked");
    expect(db.prepare("SELECT COUNT(*) AS n FROM remote_tracks WHERE remote_library_id = ?").get(id)).toEqual({ n: 0 });
  });
});

describe("a friend's tracks are not ours to pass on", () => {
  it("excludes kept-offline tracks from every share, by folder and by playlist", async () => {
    const id = addLibrary();
    await sync.refreshRemoteLibrary(common.getLibraryDb(), id);
    await cache.keepOffline(common.getLibraryDb(), id, [remoteIdsByRef(id).get("good1")!]);
    const db = common.getLibraryDb();
    const cacheFolderId = cacheFolders(id)[0].id;
    const trackId = (db.prepare("SELECT id FROM tracks WHERE library_folder_id = ?").get(cacheFolderId) as { id: number }).id;
    const type = db.prepare("SELECT id FROM playlist_types LIMIT 1").get() as { id: number };
    const playlistId = Number(
      db.prepare("INSERT INTO playlists (name, playlist_type_id) VALUES ('Mix', ?)").run(type.id).lastInsertRowid
    );
    db.prepare("INSERT INTO playlist_items (playlist_id, track_id, position) VALUES (?, ?, 1)").run(playlistId, trackId);

    const created = shares.createShare({ label: "Onward", folderIds: [cacheFolderId], playlistIds: [playlistId] });
    if ("error" in created) throw new Error(created.error);
    expect(shares.resolveScopeTrackIds(db, created.share.id).size).toBe(0);
    expect(shares.trackInScope(db, created.share.id, trackId)).toBe(false);

    // The exclusion is by where the file is, not by which folder row claims
    // it: a track re-pointed at an ordinary folder is still a friend's file.
    const other = common.getLibrary().addLibraryFolder("Mine", path.join(dataDir, "mine"), "music");
    db.prepare("UPDATE tracks SET library_folder_id = ? WHERE id = ?").run(other, trackId);
    const viaFolder = shares.createShare({ label: "Onward 2", folderIds: [other], playlistIds: [playlistId] });
    if ("error" in viaFolder) throw new Error(viaFolder.error);
    expect(shares.resolveScopeTrackIds(db, viaFolder.share.id).size).toBe(0);
    expect(shares.trackInScope(db, viaFolder.share.id, trackId)).toBe(false);
  });

  it("does not let the cache be added, or scanned piecemeal, as a library folder", async () => {
    const id = addLibrary();
    await sync.refreshRemoteLibrary(common.getLibraryDb(), id);
    await cache.keepOffline(common.getLibraryDb(), id, [remoteIdsByRef(id).get("good1")!]);
    const db = common.getLibraryDb();
    const before = db.prepare("SELECT COUNT(*) AS n FROM library_folders").get();

    const root = store.remoteCacheRoot(id);
    for (const p of [store.remoteCacheBase(), root, path.join(root, "music", "Band"), dataDir]) {
      expect(library.remoteCacheOverlapError(p), p).toMatch(/cannot be added/);
    }
    expect(library.remoteCacheOverlapError(path.join(os.tmpdir(), "elsewhere"))).toBeNull();

    // A scan names its folders itself. A subfolder of the cache is not a
    // managed folder, so it is refused instead of becoming a second
    // `library_folders` row over the same files.
    const scanned = await library.runLibraryScan(
      [{ name: "x", path: path.join(root, "music", "Band"), contentType: "music" }],
      { skipKeyAnalysis: true }
    );
    expect((scanned as { errors?: string[] }).errors?.length).toBe(1);
    expect(db.prepare("SELECT COUNT(*) AS n FROM library_folders").get()).toEqual(before);
  });

  it("does not let the managed cache folder be removed from Library Folders", async () => {
    const id = addLibrary();
    await sync.refreshRemoteLibrary(common.getLibraryDb(), id);
    await cache.keepOffline(common.getLibraryDb(), id, [remoteIdsByRef(id).get("good1")!]);
    const db = common.getLibraryDb();
    const cacheFolderId = cacheFolders(id)[0].id;
    const bridge = await import("../../main/host/bridge");
    library.registerLibraryHandlers();
    const remove = bridge.getHandler("library:removeFolder")!;
    const ctx = { sender: { send() {}, isDestroyed: () => false } } as never;
    await expect(remove(ctx, cacheFolderId)).resolves.toEqual({
      error: expect.stringMatching(/offline copies from the remote library "Ana"/),
    });
    expect(db.prepare("SELECT id FROM library_folders WHERE id = ?").get(cacheFolderId)).toBeTruthy();

    // Rocksy's twin refuses it the same way.
    const tools = await import("../../main/assistant/tools");
    const viaTool = await tools.getToolByName("library_remove_folder")!.run({ folder_id: cacheFolderId }, {
      db,
      getLibrary: common.getLibrary,
    } as never);
    expect(viaTool).toEqual({ error: expect.stringMatching(/remote library "Ana"/) });
    expect(db.prepare("SELECT id FROM library_folders WHERE id = ?").get(cacheFolderId)).toBeTruthy();
  });
});

describe("downloads are bounded by what was asked for", () => {
  it("refuses a Content-Range that reaches past the requested range", async () => {
    const id = addLibrary();
    peer.items = [item("good1", "Band/Album/01 Good.mp3", { fileSize: undefined })];
    await sync.refreshRemoteLibrary(common.getLibraryDb(), id);
    // No size in the catalogue, and the peer declares a hundred gigabytes in
    // one answer. The ceiling used to be exactly this number.
    peer.contentRange = "bytes 0-99999999999/100000000000";
    const result = await cache.keepOffline(common.getLibraryDb(), id, [remoteIdsByRef(id).get("good1")!]);
    expect(result).toMatchObject({ downloaded: 0, failed: 1 });
    expect((result as { errors: string[] }).errors[0]).toMatch(/range nobody asked for/);
    expect(cacheFiles(id)).toEqual([]);
  });

  it("refuses a declared total larger than any track may be", async () => {
    const id = addLibrary();
    peer.items = [item("good1", "Band/Album/01 Good.mp3", { fileSize: undefined })];
    await sync.refreshRemoteLibrary(common.getLibraryDb(), id);
    peer.contentRange = `bytes 0-4003/${cache.MAX_TRACK_BYTES + 1}`;
    const result = await cache.keepOffline(common.getLibraryDb(), id, [remoteIdsByRef(id).get("good1")!]);
    expect(result).toMatchObject({ downloaded: 0, failed: 1 });
    expect(cacheFiles(id)).toEqual([]);
  });
});

describe("one track's trouble is that track's", () => {
  it("fails a track whose size or checksum no longer matches, and keeps the rest", async () => {
    const id = addLibrary();
    const sha = crypto.createHash("sha256").update(MP3).digest("hex");
    peer.items = [
      item("good1", "Band/Album/01 Good.mp3", { hash: sha }),
      item("stale", "Band/Album/02 Stale Size.mp3", { fileSize: 9999 }),
      item("edited", "Band/Album/03 Edited.mp3", { hash: "0".repeat(64) }),
    ];
    peer.files = { good1: MP3, stale: MP3, edited: MP3 };
    const db = common.getLibraryDb();
    await sync.refreshRemoteLibrary(db, id);
    const ids = remoteIdsByRef(id);
    const result = await cache.keepOffline(db, id, [ids.get("stale")!, ids.get("edited")!, ids.get("good1")!]);
    expect(result).toMatchObject({ downloaded: 1, failed: 2 });
    const errors = (result as { errors: string[] }).errors.join(" | ");
    expect(errors).toMatch(/size does not match/);
    expect(errors).toMatch(/checksum/);
    // The library is not "needs attention" because a file changed over there.
    expect(store.getRemoteLibraryRow(db, id)?.status).toBe("active");
    expect(cacheFiles(id)).toEqual(["music/Band/Album/01 Good.mp3"]);
  });

  it("waits out a busy answer instead of failing the track", async () => {
    const id = addLibrary();
    const db = common.getLibraryDb();
    await sync.refreshRemoteLibrary(db, id);
    peer.busyAnswers = 2;
    const result = await cache.keepOffline(db, id, [remoteIdsByRef(id).get("good1")!]);
    expect(result).toMatchObject({ downloaded: 1, failed: 0 });
    expect(peer.mediaRequests).toBe(3);
    expect(store.getRemoteLibraryRow(db, id)?.status).toBe("active");
  });
});

describe("one writer per library", () => {
  it("lets two keeps of the same track both finish with one intact file", async () => {
    const id = addLibrary();
    const db = common.getLibraryDb();
    await sync.refreshRemoteLibrary(db, id);
    peer.mediaDelayMs = 30;
    const trackId = remoteIdsByRef(id).get("good1")!;
    const [a, b] = await Promise.all([cache.keepOffline(db, id, [trackId]), cache.keepOffline(db, id, [trackId])]);
    expect(a).toMatchObject({ failed: 0 });
    expect(b).toMatchObject({ failed: 0 });
    expect(cacheFiles(id)).toEqual(["music/Band/Album/01 Good.mp3"]);
    expect(fs.readFileSync(path.join(store.remoteCacheRoot(id), "music/Band/Album/01 Good.mp3")).equals(MP3)).toBe(true);
    // The second found the first's file in place and asked for nothing.
    expect(peer.mediaRequests).toBe(1);
  });

  it("reports the running keep, and stops it on cancel", async () => {
    const id = addLibrary();
    const db = common.getLibraryDb();
    await sync.refreshRemoteLibrary(db, id);
    peer.mediaDelayMs = 150;
    const ids = remoteIdsByRef(id);
    const keep = cache.keepOffline(db, id, [ids.get("good1")!, ids.get("good2")!]);
    await new Promise((r) => setTimeout(r, 40));
    expect(cache.offlineJobStatus(id)).toMatchObject({ total: 2, done: 0 });
    expect(cache.cancelKeepOffline(id)).toBe(true);
    expect(await keep).toMatchObject({ cancelled: true, failed: 0 });
    expect(cache.offlineJobStatus(id)).toBeNull();
    expect(cacheFiles(id).filter((f) => f.endsWith(".ipodrocks-part"))).toEqual([]);
  });

  it("removing a library under a running keep leaves nothing behind", async () => {
    const id = addLibrary();
    const db = common.getLibraryDb();
    await sync.refreshRemoteLibrary(db, id);
    peer.mediaDelayMs = 150;
    const ids = remoteIdsByRef(id);
    const keep = cache.keepOffline(db, id, [ids.get("good1")!, ids.get("good2")!]);
    await new Promise((r) => setTimeout(r, 40));
    // What `remote:remove` does. The workers used to recreate the directory
    // after it was deleted, and then crash on the missing row.
    await cache.purgeRemoteCache(db, id);
    store.deleteRemoteLibraryRow(db, id);
    await expect(keep).resolves.toMatchObject({ cancelled: true });
    expect(fs.existsSync(store.remoteCacheRoot(id))).toBe(false);
    expect(cacheFolders(id)).toEqual([]);
  });
});

describe("a catalogue row and its copy", () => {
  it("never puts two rows on one file", async () => {
    const id = addLibrary();
    // Two shared folders with the same layout, and a case-only variant: the
    // sharer's relPath is relative to each folder, so these collide.
    peer.items = [
      item("refaaaaaaaa1", "Band/Album/01 Song.mp3"),
      item("refbbbbbbbb2", "Band/Album/01 Song.mp3"),
      item("refcccccccc3", "band/album/01 song.mp3"),
    ];
    peer.files = { refaaaaaaaa1: MP3, refbbbbbbbb2: MP3, refcccccccc3: MP3 };
    const db = common.getLibraryDb();
    await sync.refreshRemoteLibrary(db, id);
    const paths = (
      db.prepare("SELECT ref, cache_path FROM remote_tracks WHERE remote_library_id = ? ORDER BY ref").all(id) as {
        ref: string;
        cache_path: string;
      }[]
    ).map((r) => r.cache_path.toLowerCase());
    expect(new Set(paths).size).toBe(3);
    // Stable: the same catalogue again gives the same paths.
    await sync.refreshRemoteLibrary(db, id);
    const again = (
      db.prepare("SELECT cache_path FROM remote_tracks WHERE remote_library_id = ? ORDER BY ref").all(id) as {
        cache_path: string;
      }[]
    ).map((r) => r.cache_path.toLowerCase());
    expect(again).toEqual(paths);

    await cache.keepOffline(db, id, [remoteIdsByRef(id).get("refbbbbbbbb2")!]);
    const kept = store.listRemoteTracks(db, id, { hideLocalDuplicates: false }).tracks;
    expect(kept.filter((t) => t.cached).map((t) => t.ref)).toEqual(["refbbbbbbbb2"]);
  });

  it("deletes a copy whose track left the share", async () => {
    const id = addLibrary();
    const db = common.getLibraryDb();
    await sync.refreshRemoteLibrary(db, id);
    const ids = remoteIdsByRef(id);
    await cache.keepOffline(db, id, [ids.get("good1")!, ids.get("good2")!]);
    expect(keptTrackTypes(id)).toHaveLength(2);

    // good1 leaves the share (or was renamed over there and has a new ref).
    peer.items = peer.items.filter((i) => i.ref !== "good1");
    await sync.refreshRemoteLibrary(db, id);
    expect(cacheFiles(id)).toEqual(["music/Band/Album/02 Also Good.mp3"]);
    // And its library track with it — it was unreachable from any row, so
    // neither "Remove offline copy" nor Library Folders could have removed it.
    expect(keptTrackTypes(id)).toHaveLength(1);
  });

  it("keeps a podcast as a podcast, in a folder of its own", async () => {
    const id = addLibrary();
    peer.items = [
      item("good1", "Band/Album/01 Good.mp3"),
      item("pod1", "Show/Episode 1.mp3", { contentType: "podcast" }),
    ];
    peer.files = { good1: MP3, pod1: MP3 };
    const db = common.getLibraryDb();
    await sync.refreshRemoteLibrary(db, id);
    const ids = remoteIdsByRef(id);
    expect(await cache.keepOffline(db, id, [ids.get("good1")!, ids.get("pod1")!])).toMatchObject({ downloaded: 2 });
    expect(cacheFiles(id)).toEqual(["music/Band/Album/01 Good.mp3", "podcast/Show/Episode 1.mp3"]);
    expect(
      cacheFolders(id)
        .map((f) => f.content_type)
        .sort()
    ).toEqual(["music", "podcast"]);
    expect(keptTrackTypes(id)).toEqual(["music", "podcast"]);
  });
});

describe("pairing keys", () => {
  it("are stored per library, beside the Cloudflare credentials, and go with it", () => {
    const id = addLibrary();
    const pairingKey = signing.generatePairingKey();
    store.setPeerSecrets(id, { cf: { clientId: "client-id.access", clientSecret: "secret-value-1" }, pairingKey });
    const row = store.getRemoteLibraryRow(common.getLibraryDb(), id)!;
    expect(store.targetFor(row)).toMatchObject({
      pairingKey,
      cf: { clientId: "client-id.access", clientSecret: "secret-value-1" },
    });
    // Removing the library destroys the only key that share would accept.
    store.deleteRemoteLibraryRow(common.getLibraryDb(), id);
    expect(store.getPeerSecrets(id)).toEqual({ cf: null, pairingKey: null });
  });
});
