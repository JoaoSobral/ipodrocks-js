/**
 * Regression — adding a remote library must not lose the invite.
 *
 * An invite is single-use: the sharer binds the recipient's key the moment
 * `/pair` answers. The recipient used to go on to prove the pairing with a
 * signed `/info` *before storing anything*, so any failure in that second step
 * — a tunnel's 502, a flood limit, a clock five minutes out — returned an error
 * with the invite already spent and nothing saved. Re-pasting the link failed
 * (the share was bound), and the only way out was for the sharer to revoke and
 * send a new one, which a skewed clock would spend the same way.
 *
 * Pinned here:
 * - the library is stored as soon as `/pair` answers, with the reason the
 *   catalogue could not be fetched, and a later refresh brings it up;
 * - an invite for a library this server already has is refused *before* it is
 *   sent anywhere;
 * - the key sent to the sharer is one made for this pairing, not the server's.
 */
import * as crypto from "crypto";
import * as fs from "fs";
import * as http from "http";
import * as os from "os";
import * as path from "path";
import express from "express";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { setHost, createNodeHost, resetHost } from "../../main/host";

// `remote:*` needs the web server up; this suite has no daemon.
vi.mock("../../server", () => ({ getServerStatus: () => ({ running: true }) }));

const SHARE_ID = "P".repeat(16);
const CODE = "c".repeat(32);
const sharer = crypto.generateKeyPairSync("ed25519");
const sharerPublic = sharer.publicKey.export({ format: "der", type: "spki" }).toString("base64url");

let dataDir: string;
let server: http.Server;
let origin: string;
let peer: { up: boolean; pairCalls: number; pairedKeys: string[] };

let ipc: typeof import("../../main/ipc/remote-library");
let store: typeof import("../../main/remote-library/store");
let sync: typeof import("../../main/remote-library/catalog-sync");
let common: typeof import("../../main/ipc/common");
let signing: typeof import("../../server/federation/signing");
let serverDb: typeof import("../../server/db");

function signedJson(req: express.Request, res: express.Response, body: unknown): void {
  const text = JSON.stringify(body);
  const digest = crypto.createHash("sha256").update(text).digest("base64url");
  const nonce = String(req.headers["x-ipodrocks-nonce"] ?? "");
  res.setHeader("x-ipodrocks-body-sha256", digest);
  res.setHeader(
    "x-ipodrocks-response-sig",
    crypto
      .sign(
        null,
        Buffer.from(["ipodrocks-federation-response-v2", SHARE_ID, nonce, "200", digest].join("\n")),
        sharer.privateKey
      )
      .toString("base64url")
  );
  res.status(200).type("application/json").send(text);
}

function fakePeerApp(): express.Express {
  const app = express();
  app.post("/api/federation/pair", express.json(), (req, res) => {
    peer.pairCalls++;
    if (peer.pairedKeys.length > 0) {
      // Single use, like the real one.
      res.status(404).json({ error: "Not found" });
      return;
    }
    peer.pairedKeys.push(String(req.body.publicKey));
    res.json({ shareId: SHARE_ID, label: "Ana's music", allowDownload: true, sharerPublicKey: sharerPublic });
  });
  app.use("/api/federation", (req, res, next) => {
    if (!peer.up) {
      // What a tunnel answers while the server behind it is away.
      res.status(502).type("text/html").send("<html>Bad gateway</html>");
      return;
    }
    next();
  });
  app.get("/api/federation/info", (req, res) => signedJson(req, res, { allowDownload: true, trackCount: 0 }));
  app.get("/api/federation/catalog", (req, res) =>
    signedJson(req, res, { total: 0, offset: 0, items: [], nextOffset: null })
  );
  return app;
}

beforeEach(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ipr-remote-pairing-"));
  process.env.IPODROCKS_DATA_DIR = dataDir;
  process.env.IPODROCKS_FEDERATION_ALLOW_LOOPBACK = "1";
  setHost(createNodeHost());
  serverDb = await import("../../server/db");
  serverDb.closeServerDb();
  signing = await import("../../server/federation/signing");
  signing.resetServerKeyPair();
  store = await import("../../main/remote-library/store");
  sync = await import("../../main/remote-library/catalog-sync");
  common = await import("../../main/ipc/common");
  ipc = await import("../../main/ipc/remote-library");
  common.getLibraryDb().exec("DELETE FROM remote_tracks; DELETE FROM remote_libraries;");

  peer = { up: true, pairCalls: 0, pairedKeys: [] };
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

const invite = () => `${origin}/#share=${SHARE_ID}.${CODE}`;

describe("adding a remote library", () => {
  it("keeps the pairing when the catalogue cannot be fetched yet", async () => {
    peer.up = false;
    const added = await ipc.addRemoteLibraryFor({}, { inviteLink: invite(), lan: true });
    if ("error" in added) throw new Error(added.error);
    // Stored, with the reason — and as "offline", not as an impostor.
    expect(added.warning).toMatch(/502/);
    expect(added.library).toMatchObject({ name: "Ana's music", status: "offline", trackCount: 0 });
    expect(peer.pairCalls).toBe(1);

    // The sharer comes back: a refresh is all it takes, no new invite.
    peer.up = true;
    const db = common.getLibraryDb();
    expect(await sync.refreshRemoteLibrary(db, added.library.id)).toEqual({ ok: true, trackCount: 0 });
    expect(store.getRemoteLibraryRow(db, added.library.id)?.status).toBe("active");
  });

  it("returns no warning when everything answers", async () => {
    const added = await ipc.addRemoteLibraryFor({}, { inviteLink: invite(), lan: true });
    expect(added).toMatchObject({ library: { status: "active" } });
    expect("warning" in added).toBe(false);
  });

  it("refuses an invite for a library it already has before sending it anywhere", async () => {
    const first = await ipc.addRemoteLibraryFor({}, { inviteLink: invite(), lan: true });
    expect("library" in first).toBe(true);
    const again = await ipc.addRemoteLibraryFor({}, { inviteLink: invite(), lan: true });
    expect(again).toEqual({ error: expect.stringMatching(/already been added as "Ana's music"/) });
    expect(peer.pairCalls).toBe(1);
  });

  it("pairs with a key of its own, never the server's, and stores it with the library", async () => {
    const added = await ipc.addRemoteLibraryFor({}, { inviteLink: invite(), lan: true });
    if ("error" in added) throw new Error(added.error);
    const sent = peer.pairedKeys[0];
    expect(signing.parsePeerPublicKey(sent)).not.toBeNull();
    expect(sent).not.toBe(signing.getServerKeyPair().publicKey);
    expect(store.getPeerSecrets(added.library.id).pairingKey?.publicKey).toBe(sent);
    // Never in the library database, and never in what a renderer is given.
    const row = JSON.stringify(store.getRemoteLibraryRow(common.getLibraryDb(), added.library.id));
    expect(row).not.toContain(store.getPeerSecrets(added.library.id).pairingKey!.privateKey);
    expect(JSON.stringify(added)).not.toContain(store.getPeerSecrets(added.library.id).pairingKey!.privateKey);
  });
});
