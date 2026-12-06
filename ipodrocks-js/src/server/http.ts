import * as crypto from "crypto";
import * as fs from "fs";
import * as http from "http";
import * as https from "https";
import * as path from "path";
import express, { type Express, type Request } from "express";
import session from "express-session";
import {
  allowedOriginsFor,
  loadServerConfig,
  readTlsPair,
  type ServerConfig,
} from "./config";
import { closeServerDb, getSetting, setSetting } from "./db";
import { SqliteSessionStore } from "./session-store";
import { configurePassport, passport, resetPassport } from "./auth/passport-setup";
import {
  authenticatedSubject,
  createAuthRouter,
  currentIdentity,
  requireAuth,
} from "./auth/routes";
import { getOrCreateClaimToken } from "./auth/identities";
import { OWNER_RESET_TTL_MS, prepareOwnerReset } from "./auth/password-reset";
import { attachEventsServer, resetEventSessions, type EventsServer } from "./events";
import { requireSameOrigin } from "./origin-guard";
import {
  apiRateLimiter,
  authRateLimiter,
  identityAdminRateLimiter,
} from "./rate-limits";
import {
  attachDeviceSessions,
  handleDeviceIo,
  resetDeviceSessions,
  type DeviceSessions,
} from "./device-session";
import { getLibraryDb } from "../main/ipc/common";
import { handleInvoke, handleInvokeResult, MAX_INVOKE_BODY_BYTES } from "./invoke-route";
import { handleMediaRequest } from "./media-route";
import { issueMediaToken, resetMediaTokenKey } from "./media-token";
import { setMediaUrlEncoder } from "../main/player/media-url";
import { createFederationRouter, resetFederationState } from "./federation/router";
import { resetServerKeyPair } from "./federation/signing";
import { handleRemoteMediaRequest } from "./remote-media-route";
import {
  startRemoteLibraryScheduler,
  stopRemoteLibraryScheduler,
} from "../main/remote-library/catalog-sync";

/**
 * The web server.
 *
 * It does not own any application logic. Handlers are looked up in
 * `host/bridge.ts` — the same registry Electron's transport attaches to — so
 * the desktop app with the server switched on serves its own window over IPC
 * and a remote browser over HTTP against one set of handlers, with one
 * database. That is the whole reason Phase 1 turned `ipcMain.handle` into a
 * registry.
 */

export interface RunningServer {
  url: string;
  port: number;
  config: ServerConfig;
  stop(): Promise<void>;
}

const SESSION_COOKIE = "ipodrocks.sid";
const SESSION_SECRET_KEY = "session_secret";

/**
 * Every JSON body parser on `/api`. `inflate: false` answers 415 to any
 * `Content-Encoding` instead of decoding it: body-parser 2 decodes `br` with
 * Node's own Brotli, which is CVE-2026-111497 (Node2Shell) on any runtime
 * below 22.23.4 / 24.22.1 / 26.12.1 — and `/api/auth` takes a body before
 * anyone has signed in. No client of ours compresses a request, so this costs
 * nothing and can stay after every runtime is patched.
 */
export function jsonBody(limit: string | number): express.RequestHandler {
  return express.json({ limit, inflate: false });
}

/**
 * The session signing secret.
 *
 * Generated and stored on first run rather than derived from anything, so it
 * survives restarts — a fresh secret every boot logs everyone out, which on a
 * daemon that restarts on deploy is indistinguishable from the app being
 * broken. `IPODROCKS_SESSION_SECRET` overrides it for a deployment that wants
 * the secret outside the data volume.
 */
function resolveSessionSecret(config: ServerConfig): string {
  if (config.sessionSecret) return config.sessionSecret;
  const existing = getSetting(SESSION_SECRET_KEY);
  if (existing) return existing;
  const generated = crypto.randomBytes(32).toString("base64");
  setSetting(SESSION_SECRET_KEY, generated);
  return generated;
}

/**
 * The renderer bundle, served from disk.
 *
 * `dist/renderer` in a normal build. `vite.config.ts` uses `base: "./"`, which
 * resolves against the document's own URL — fine at `/`, and the reason the
 * server rewrites nothing.
 */
function rendererDir(): string {
  // dist/main/server/http.js → ../../renderer
  const fromBuild = path.resolve(__dirname, "..", "..", "renderer");
  if (fs.existsSync(path.join(fromBuild, "index.html"))) return fromBuild;
  return path.resolve(process.cwd(), "dist", "renderer");
}

/**
 * The Content-Security-Policy.
 *
 * The one baked into `src/renderer/index.html` as a `<meta http-equiv>` cannot
 * be reused: it names the `media:` scheme, which does not exist in a browser
 * tab, and it has no `connect-src` at all — so it would permit any outbound
 * fetch while forbidding the media the page actually plays. The meta tag is
 * stripped from the served HTML and replaced by this header, which a `<meta>`
 * cannot express anyway (`frame-ancestors` is header-only).
 */
export function buildCsp(): string {
  return [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src 'self' https://fonts.gstatic.com",
    // `https:` stays, deliberately: podcast artwork (`AutoPodcastsPanel`,
    // `PodcastSearchModal`, `PodcastEpisodeModal`) and the audiobook cover
    // picker's thumbnails are rendered straight from whatever host the feed or
    // Google Books / Open Library names, so there is no finite list. The CSP is
    // therefore *not* a second line of defence against an image beacon; the
    // guard is `MarkdownContent`, which never renders an `<img>` at all.
    "img-src 'self' data: https:",
    "media-src 'self' blob:",
    // Same-origin XHR/fetch and the WebSocket. `'self'` does not cover ws(s):,
    // so both schemes are named explicitly.
    "connect-src 'self' ws: wss:",
    "worker-src 'self' blob:",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join("; ");
}

/** Removes the desktop `<meta http-equiv="Content-Security-Policy">`. Leaving
 *  it in place would intersect with the header and block the app's own API
 *  calls, since the meta policy has no `connect-src` and `default-src 'self'`
 *  does not permit a WebSocket. */
export function stripCspMeta(html: string): string {
  return html.replace(
    /<meta[^>]+http-equiv=["']Content-Security-Policy["'][^>]*>\s*/gi,
    ""
  );
}

/**
 * Pins relative asset URLs to the root.
 *
 * `vite.config.ts` builds with `base: "./"`, so `index.html` references
 * `./assets/index-*.js`. That resolves correctly at `/` and nowhere else — and
 * the SPA fallback serves this same document for *any* unmatched path, so
 * anyone who bookmarks or is redirected to `/anything` gets a page whose script
 * tags point at `/anything/assets/…` and a blank screen. A `<base>` costs one
 * tag and removes the whole class of problem; changing Vite's `base` would
 * break the desktop build, which loads the file over `file://`.
 */
export function injectBaseHref(html: string): string {
  if (/<base\s/i.test(html)) return html;
  return html.replace(/<head(\s[^>]*)?>/i, (match) => `${match}\n  <base href="/">`);
}

/**
 * A fingerprint of the renderer bundle on disk. Vite hashes every asset name
 * into `index.html`, so the document changes exactly when the bundle does —
 * which is the question a reconnecting tab is asking ("is the code I am
 * running still the code this server serves?"). `IPODROCKS_BUILD_ID` overrides
 * it, for a deployment that wants to name its builds.
 */
export function rendererBuildId(dir: string): string {
  if (process.env.IPODROCKS_BUILD_ID) return process.env.IPODROCKS_BUILD_ID;
  try {
    const html = fs.readFileSync(path.join(dir, "index.html"));
    return crypto.createHash("sha256").update(html).digest("hex").slice(0, 16);
  } catch {
    return "unknown";
  }
}

function serveIndex(dir: string, res: express.Response): void {
  const indexPath = path.join(dir, "index.html");
  let html: string;
  try {
    html = fs.readFileSync(indexPath, "utf-8");
  } catch {
    res
      .status(500)
      .type("text/plain")
      .send(
        "Renderer bundle not found. Run `npm run build` before starting the server."
      );
    return;
  }
  res.type("text/html").send(injectBaseHref(stripCspMeta(html)));
}

export async function startServer(
  overrides?: Partial<ServerConfig>
): Promise<RunningServer> {
  const config = { ...loadServerConfig(), ...overrides } as ServerConfig;

  resetMediaTokenKey();
  resetServerKeyPair();
  resetFederationState();
  resetEventSessions();
  resetDeviceSessions();
  resetPassport();

  const app: Express = express();

  // `trust proxy` is set only to the configured addresses. Left at `true` a
  // direct client could forge `X-Forwarded-For` and walk straight past the
  // rate limiter, which keys on `req.ip`.
  if (config.trustedProxies.length > 0) {
    app.set("trust proxy", config.trustedProxies);
  } else {
    app.set("trust proxy", false);
  }
  app.disable("x-powered-by");

  const secure = config.tls !== null || config.publicUrl?.startsWith("https://") === true;

  const sessionMiddleware = session({
    name: SESSION_COOKIE,
    secret: resolveSessionSecret(config),
    resave: false,
    saveUninitialized: false,
    store: new SqliteSessionStore(),
    cookie: {
      httpOnly: true,
      secure,
      // Lax, not Strict. Strict withholds the cookie on the cross-site
      // navigation the OAuth provider performs on its way back to
      // /api/auth/<provider>/callback, so the callback cannot find the session
      // holding the claim token and every social login fails.
      sameSite: "lax",
      maxAge: 7 * 24 * 60 * 60 * 1000,
    },
  });

  app.use(sessionMiddleware);
  app.use(passport.initialize());

  app.use((_req, res, next) => {
    res.setHeader("Content-Security-Policy", buildCsp());
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "same-origin");
    res.setHeader("X-Frame-Options", "DENY");
    if (secure) {
      res.setHeader("Strict-Transport-Security", "max-age=15552000");
    }
    next();
  });

  // Hoisted above the routes: the origin guard needs the same list the
  // WebSocket upgrade is checked against, and one list means the two cannot
  // disagree about what this server is called.
  const allowedOrigins = allowedOriginsFor(config);

  // Cross-origin refusal for everything that mutates, mounted before any
  // route so nothing added later can be forgotten. `SameSite=Lax` on the
  // session cookie is the primary protection; this is the second opinion, and
  // it is the rule `events.ts` has always applied to the upgrade.
  app.use("/api", requireSameOrigin(allowedOrigins));

  const enabledProviders = configurePassport(config);

  // The allowlist routes get their own, tighter bucket, mounted first so it is
  // the one that answers for them. One limiter for all four paths: they are
  // the same surface — who may sign in — and share one ceiling.
  app.use(
    [
      "/api/auth/identities",
      "/api/auth/access-requests",
      "/api/auth/links",
      "/api/auth/link",
    ],
    identityAdminRateLimiter()
  );
  app.use(
    "/api/auth",
    authRateLimiter(),
    jsonBody("64kb"),
    createAuthRouter({
      config,
      enabledProviders,
    })
  );

  const subjectFor = (req: Request): string | null => {
    const identity = currentIdentity(req);
    return identity ? `${identity.provider}:${identity.subject}` : null;
  };

  const apiLimiter = apiRateLimiter();

  app.post(
    "/api/invoke/:channel",
    apiLimiter,
    requireAuth(config),
    jsonBody(MAX_INVOKE_BODY_BYTES),
    (req, res) => {
      void handleInvoke(req, res, { subjectFor });
    }
  );

  // Registered before nothing that could shadow it: `/api/invoke/:channel` is
  // POST-only, this is GET-only.
  app.get("/api/invoke/result/:requestId", apiLimiter, requireAuth(config), (req, res) => {
    void handleInvokeResult(req, res);
  });

  app.get("/api/media/:token", apiLimiter, requireAuth(config), handleMediaRequest);
  app.head("/api/media/:token", apiLimiter, requireAuth(config), handleMediaRequest);

  // A remote library's tracks, proxied through this server so the browser
  // never talks to a peer and no peer credential reaches it. Same token as
  // `/api/media`, minted for `remote:<id>` — see `remote-media-route.ts`.
  app.get("/api/remote-media/:token", apiLimiter, requireAuth(config), (req, res) => {
    handleRemoteMediaRequest(req, res).catch((err) => {
      console.warn("[remote-media] request failed:", err);
      if (!res.headersSent) res.status(502).type("text/plain").send("The sharing server could not be reached.");
      else res.destroy();
    });
  });
  app.head("/api/remote-media/:token", apiLimiter, requireAuth(config), (req, res) => {
    handleRemoteMediaRequest(req, res).catch((err) => {
      console.warn("[remote-media] request failed:", err);
      if (!res.headersSent) res.status(502).type("text/plain").send("The sharing server could not be reached.");
      else res.destroy();
    });
  });

  // The device data plane. No body parser: the payload is a raw audio file and
  // it is piped, not buffered. Deliberately *not* rate-limited either — see
  // `deviceIoIsDeliberatelyUnlimited` in `rate-limits.ts`: a sync is one
  // request per file, so any ceiling that would be protection would also stop
  // a library copying.
  app.get("/api/device-io/:direction/:token", requireAuth(config), (req, res) => {
    void handleDeviceIo(req, res);
  });
  app.post("/api/device-io/:direction/:token", requireAuth(config), (req, res) => {
    void handleDeviceIo(req, res);
  });

  // Library sharing with other iPodRocks servers. Outside `requireAuth` on
  // purpose: a peer has no session and never gets one. Every route but the
  // invite exchange verifies an Ed25519 signature from the key bound to the
  // share, and the router answers everything it does not recognise with the
  // same 404. See `federation/router.ts`.
  app.use("/api/federation", createFederationRouter({ libraryDb: getLibraryDb }));

  // The renderer bundle. Served after the API routes so a file called
  // `api` could never shadow one, and without `index: false` shortcuts that
  // would bypass the CSP-meta strip below.
  const dir = rendererDir();
  app.use(
    express.static(dir, {
      index: false,
      // Hashed asset filenames; the HTML itself is rebuilt each request.
      setHeaders: (res, filePath) => {
        if (/\/assets\//.test(filePath)) {
          res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
        }
      },
    })
  );

  // Everything else is the SPA. An unmatched `/api/*` must 404 as JSON rather
  // than quietly returning the app shell, or a typo'd channel looks to the
  // client like a parse error instead of a missing route.
  app.use("/api", (_req, res) => {
    res.status(404).json({ error: "Not found" });
  });
  app.use((_req, res) => {
    serveIndex(dir, res);
  });

  const tls = readTlsPair(config);
  const httpServer = tls
    ? https.createServer({ cert: tls.cert, key: tls.key }, app)
    : http.createServer(app);

  const events: EventsServer = attachEventsServer(httpServer, {
    sessionMiddleware,
    allowedOrigins,
    authenticate: (req) => authenticatedSubject(req as unknown as Request, config),
    buildId: () => rendererBuildId(dir),
  });

  // Devices held in a browser. The lookup is what stops one authenticated
  // session claiming another user's player by id.
  const deviceSessions: DeviceSessions = attachDeviceSessions({
    lookupTransport: (deviceId) => {
      try {
        const row = getLibraryDb()
          .prepare(
            "SELECT transport, remote_enabled, web_owner_subject FROM devices WHERE id = ?"
          )
          .get(deviceId) as
          | { transport?: string; remote_enabled?: number | null; web_owner_subject?: string | null }
          | undefined;
        if (!row) return null;
        return {
          transport: row.transport === "web" ? "web" : "local",
          webOwnerSubject: row.web_owner_subject ?? null,
          remoteEnabled: row.remote_enabled === 1,
        };
      } catch {
        return null;
      }
    },
  });

  // Media URLs now have to be tokens. Installed here, torn down in `stop()`,
  // so the desktop app's `media://` scheme comes back if the toggle is turned
  // off again.
  // Remote libraries refresh their catalogues while the server runs, and only
  // then: the peer client signs with this server's federation key.
  startRemoteLibraryScheduler(getLibraryDb);

  setMediaUrlEncoder((filePath, sessionId) => {
    return `/api/media/${issueMediaToken(filePath, sessionId ?? null)}`;
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error) => reject(err);
    httpServer.once("error", onError);
    httpServer.listen(config.port, config.host, () => {
      httpServer.off("error", onError);
      resolve();
    });
  });

  const address = httpServer.address();
  const port = typeof address === "object" && address ? address.port : config.port;
  const scheme = tls ? "https" : "http";
  const url = config.publicUrl ?? `${scheme}://${config.host}:${port}`;

  const claimToken = getOrCreateClaimToken();
  console.log(`[server] listening on ${scheme}://${config.host}:${port}`);
  if (claimToken) {
    console.log(
      "\n" +
        "  ┌─ First run ────────────────────────────────────────────────┐\n" +
        "  │ This server has no owner yet. Open it in a browser and     │\n" +
        "  │ sign in with this one-time claim token:                    │\n" +
        `  │   ${claimToken.padEnd(57)}│\n` +
        "  │ The first identity to present it becomes the owner; every  │\n" +
        "  │ later login is checked against the allowlist.              │\n" +
        "  └────────────────────────────────────────────────────────────┘\n"
    );
  }
  const ownerReset = prepareOwnerReset();
  if (ownerReset.kind === "token") {
    console.log(
      "\n" +
        "  ┌─ Owner password reset ─────────────────────────────────────┐\n" +
        "  │ IPODROCKS_RESET_OWNER=1 is set. Open the server, choose    │\n" +
        "  │ \"Reset owner password\" and enter this one-time token:      │\n" +
        `  │   ${ownerReset.token.padEnd(57)}│\n` +
        `  │ ${`Valid ${OWNER_RESET_TTL_MS / 60000} minutes, for "${ownerReset.owner.subject}".`.slice(0, 59).padEnd(59)}│\n` +
        "  │ Remove the variable and restart once you are back in.      │\n" +
        "  └────────────────────────────────────────────────────────────┘\n"
    );
  } else if (ownerReset.kind === "refused") {
    console.log(`[server] IPODROCKS_RESET_OWNER=1 ignored: ${ownerReset.reason}.`);
  }
  if (!config.publicUrl && enabledProviders.length === 0) {
    console.log(
      "[server] No OAuth provider is configured. Sign in with a local " +
        "password account — Google and friends need a stable public HTTPS " +
        "hostname, which a LAN install does not have."
    );
  }

  return {
    url,
    port,
    config,
    async stop(): Promise<void> {
      setMediaUrlEncoder(null);
      stopRemoteLibraryScheduler();
      deviceSessions.close();
      resetDeviceSessions();
      await events.close();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
      resetEventSessions();
      resetPassport();
      closeServerDb();
    },
  };
}
