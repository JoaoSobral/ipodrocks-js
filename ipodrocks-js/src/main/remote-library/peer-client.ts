import type * as crypto from "crypto";
import { safeFetch, BlockedUrlError } from "../utils/safe-fetch";
import { readBodyCapped } from "../utils/capped-stream";
import {
  bodyDigest,
  generatePairingKey,
  getServerKeyPair,
  HDR_BODY_DIGEST,
  HDR_NONCE,
  HDR_RESPONSE_SIGNATURE,
  keyFingerprint,
  NO_BODY_DIGEST,
  pairingKeyPair,
  parsePeerPublicKey,
  SIGNATURE_MAX_SKEW_MS,
  signRequest,
  verifyResponse,
  type ServerKeyPair,
} from "../../server/federation/signing";
import { peerAddressPolicy } from "./peer-policy";

/**
 * The recipient's HTTP client for one paired peer.
 *
 * Every rule here exists because the peer's host came in through an invite
 * link — remote input — and this server will connect to it on a timer:
 *
 * - **The origin is pinned.** `scheme://host[:port]`, parsed once at pairing
 *   (`parseInvite`), stored, and the only thing a request URL is ever built
 *   from. Nothing a peer *sends* — a catalogue row, a header, an error — is
 *   used to build a URL.
 * - **No redirects.** A peer has no reason to send one, so a 3xx is an error
 *   and never a hop. That is also what keeps the per-peer private-address
 *   exception and the Cloudflare Access headers from travelling anywhere else.
 * - **The address policy is per peer** (`peer-policy.ts`), never the global
 *   `IPODROCKS_ALLOW_PRIVATE_FETCH`, and `safeFetch` connects to exactly the
 *   address it checked.
 * - **Every response is countersigned** by the sharer's key from pairing
 *   (`signResponse`), over this request's own nonce, the status and — for
 *   JSON — the body digest. A host that answers without it — DNS re-pointed,
 *   a tunnel hijacked, a valid certificate for somebody else's box — is
 *   refused even though TLS succeeded, and a relay cannot turn a 200 into a
 *   revocation.
 * - **An unsigned answer is classified, never believed.** A tunnel's 502/524,
 *   or the sharer's flood limiter (which runs before authentication), carry
 *   no signature because the sharer never saw the request. They mean "not
 *   now", not "impostor": nothing from them is used, and the library goes
 *   offline rather than to "needs attention".
 * - **Each pairing signs with its own key** (`generatePairingKey`), so a
 *   signature captured by one sharer verifies at no other.
 * - **Bodies are capped** before anything parses them.
 */

export const PAIR_BODY_MAX = 16 * 1024;
export const JSON_BODY_MAX = 16 * 1024 * 1024;
const REQUEST_IDLE_MS = 30_000;

export class PeerError extends Error {
  constructor(
    message: string,
    readonly kind: "revoked" | "rejected" | "unverified" | "busy" | "unreachable" | "invalid",
    /** How long the peer asked us to wait, when it said. Already bounded. */
    readonly retryAfterMs?: number
  ) {
    super(message);
    this.name = "PeerError";
  }
}

const MAX_RETRY_AFTER_MS = 60_000;

/** `Retry-After` in seconds only, bounded: a peer does not get to park us. */
function retryAfterMs(res: Response): number | undefined {
  const raw = res.headers.get("retry-after");
  if (!raw || !/^\d{1,6}$/.test(raw.trim())) return undefined;
  return Math.min(MAX_RETRY_AFTER_MS, Number(raw.trim()) * 1000);
}

/**
 * Minutes the peer's clock sits from ours, when that is far enough to explain
 * a refused signature. The `Date` header is unauthenticated, so this only ever
 * words an error message — it decides nothing.
 */
function clockSkewMinutes(res: Response, now = Date.now()): number | null {
  const raw = res.headers.get("date");
  const theirs = raw ? Date.parse(raw) : NaN;
  if (!Number.isFinite(theirs)) return null;
  const diff = Math.abs(now - theirs);
  return diff > SIGNATURE_MAX_SKEW_MS - 30_000 ? Math.round(diff / 60_000) : null;
}

export interface ParsedInvite {
  origin: string;
  shareId: string;
  code: string;
}

/** Share ids are 12 random bytes and codes 24, both base64url. */
const INVITE_FRAGMENT = /^#share=([A-Za-z0-9_-]{16})\.([A-Za-z0-9_-]{32})$/;

/**
 * Parses and canonicalizes an invite link. `lan` permits plain `http:`; the
 * origin is `URL.origin`, so the host is lowercased, IDNA-encoded and a
 * default port is elided — two spellings of one peer pin to one string.
 */
export function parseInvite(link: unknown, lan: boolean): ParsedInvite | { error: string } {
  if (typeof link !== "string" || link.length > 512) return { error: "That is not an invite link." };
  let u: URL;
  try {
    u = new URL(link.trim());
  } catch {
    return { error: "That is not an invite link." };
  }
  if (u.protocol !== "https:" && !(lan && u.protocol === "http:")) {
    return {
      error:
        u.protocol === "http:"
          ? "This invite is not over HTTPS. Only a server on your own LAN or tailnet may use plain HTTP — tick that box if it is."
          : "That is not an invite link.",
    };
  }
  if (u.username || u.password) return { error: "That is not an invite link." };
  if ((u.pathname !== "/" && u.pathname !== "") || u.search) {
    return { error: "That is not an invite link." };
  }
  const m = INVITE_FRAGMENT.exec(u.hash);
  if (!m) return { error: "That is not an invite link." };
  return { origin: u.origin, shareId: m[1], code: m[2] };
}

export interface CfAccessCredentials {
  clientId: string;
  clientSecret: string;
}

export interface PeerTarget {
  origin: string;
  shareId: string;
  sharerPublicKey: string;
  lan: boolean;
  cf?: CfAccessCredentials | null;
  /**
   * This pairing's own key pair (base64url DER). Absent only on a library
   * paired before pairing keys existed, which signs with the server key.
   */
  pairingKey?: { publicKey: string; privateKey: string } | null;
}

function baseInit(lan: boolean, signal?: AbortSignal) {
  return {
    addressPolicy: peerAddressPolicy(lan),
    redirect: "error" as const,
    idleTimeoutMs: REQUEST_IDLE_MS,
    signal,
  };
}

function cfHeaders(origin: string, url: URL, cf?: CfAccessCredentials | null): Record<string, string> {
  // By construction every URL here is built from `origin`; checking anyway
  // means a future caller that builds one some other way cannot leak these.
  if (!cf || url.origin !== origin) return {};
  return { "cf-access-client-id": cf.clientId, "cf-access-client-secret": cf.clientSecret };
}

function wrapFetchError(err: unknown, origin: string): PeerError {
  if (err instanceof PeerError) return err;
  if (err instanceof BlockedUrlError) {
    return new PeerError(`${err.message}. Remote libraries never follow redirects or reach private addresses unless the peer was added as LAN/tailnet.`, "unreachable");
  }
  const msg = err instanceof Error ? err.message : String(err);
  return new PeerError(`Could not reach ${origin}: ${msg}`, "unreachable");
}

export class PeerClient {
  private readonly sharerKey: crypto.KeyObject;
  private readonly signingKey: ServerKeyPair;

  constructor(readonly target: PeerTarget) {
    const key = parsePeerPublicKey(target.sharerPublicKey);
    if (!key) throw new PeerError("The stored key for this peer is unreadable.", "invalid");
    this.sharerKey = key;
    try {
      this.signingKey = target.pairingKey
        ? pairingKeyPair(target.pairingKey.publicKey, target.pairingKey.privateKey)
        : getServerKeyPair();
    } catch {
      throw new PeerError("This server's key for this peer is unreadable.", "invalid");
    }
  }

  get fingerprint(): string {
    return keyFingerprint(this.target.sharerPublicKey);
  }

  /**
   * One signed request. Resolves only with a response the sharer
   * countersigned; every other outcome is a `PeerError`.
   */
  async request(
    pathWithQuery: string,
    opts: { method?: "GET" | "HEAD"; headers?: Record<string, string>; signal?: AbortSignal } = {}
  ): Promise<Response> {
    if (!pathWithQuery.startsWith("/api/federation/")) {
      throw new PeerError("Refusing a request outside the federation API.", "invalid");
    }
    const method = opts.method ?? "GET";
    const url = new URL(pathWithQuery, this.target.origin);
    if (url.origin !== this.target.origin) {
      throw new PeerError("Refusing a request to a host other than the paired one.", "invalid");
    }
    const signed = signRequest(method, pathWithQuery, this.target.shareId, Date.now(), this.signingKey);
    let res: Response;
    try {
      res = await safeFetch(url.toString(), {
        ...baseInit(this.target.lan, opts.signal),
        method,
        headers: {
          ...(opts.headers ?? {}),
          ...cfHeaders(this.target.origin, url, this.target.cf),
          ...signed,
        },
      });
    } catch (err) {
      throw wrapFetchError(err, this.target.origin);
    }

    const countersigned = verifyResponse(
      this.sharerKey,
      this.target.shareId,
      signed[HDR_NONCE],
      res.status,
      res.headers.get(HDR_BODY_DIGEST) ?? NO_BODY_DIGEST,
      res.headers.get(HDR_RESPONSE_SIGNATURE)
    );
    if (!countersigned) {
      await res.body?.cancel().catch(() => undefined);
      // Nothing below is believed — the body is already discarded. The status
      // only picks which "nothing was used" this is, so that a tunnel's 502 or
      // a flood limit reads as "not now" instead of as an impostor.
      if (res.status === 429) {
        throw new PeerError("The sharing server is busy. Try again later.", "busy", retryAfterMs(res));
      }
      if (res.status >= 500) {
        throw new PeerError(
          `${this.target.origin} answered ${res.status}: the server, or the tunnel in front of it, is not available right now.`,
          "unreachable"
        );
      }
      if (res.status === 404) {
        const skew = clockSkewMinutes(res);
        if (skew !== null) {
          throw new PeerError(
            `This server's clock and ${this.target.origin}'s differ by about ${skew} minute(s), and signed requests are refused beyond 5. Check the date and time on both machines.`,
            "unreachable"
          );
        }
        throw new PeerError(
          "The sharing server no longer recognises this server (or something else is answering at its address).",
          "rejected"
        );
      }
      throw new PeerError(
        `${this.target.origin} answered without proving it is the server you paired with. Nothing from it was used.`,
        "unverified"
      );
    }
    if (res.status === 410) {
      await res.body?.cancel().catch(() => undefined);
      throw new PeerError("The owner of this library has stopped sharing it.", "revoked");
    }
    if (res.status === 429) {
      const wait = retryAfterMs(res);
      const body = await readBodyCapped(res.body, 4096, "truncate").catch(() => Buffer.alloc(0));
      let msg = "The sharing server is busy. Try again later.";
      try {
        const parsed = JSON.parse(body.toString("utf-8")) as { error?: unknown };
        if (typeof parsed.error === "string") msg = parsed.error.slice(0, 200);
      } catch {
        /* keep the default */
      }
      throw new PeerError(msg, "busy", wait);
    }
    return res;
  }

  async getJson<T>(pathWithQuery: string, signal?: AbortSignal): Promise<T> {
    const res = await this.request(pathWithQuery, { signal });
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      throw new PeerError(`The sharing server answered ${res.status}.`, "unreachable");
    }
    const body = await readBodyCapped(res.body, JSON_BODY_MAX);
    // The countersignature covered this header; the bytes have to match it, or
    // the body was swapped under a genuine signature.
    const digest = res.headers.get(HDR_BODY_DIGEST);
    if (!digest || digest === NO_BODY_DIGEST || digest !== bodyDigest(body)) {
      throw new PeerError(
        `${this.target.origin} sent an answer that does not match its signature. Nothing from it was used.`,
        "unverified"
      );
    }
    try {
      return JSON.parse(body.toString("utf-8")) as T;
    } catch {
      throw new PeerError("The sharing server sent something that is not JSON.", "invalid");
    }
  }
}

export interface PairResult {
  target: PeerTarget;
  label: string;
  allowDownload: boolean;
  fingerprint: string;
}

/**
 * Redeems an invite: makes a key pair for this pairing, sends its public half
 * and pins the sharer's key.
 *
 * It deliberately does **not** go on to prove the pinning with a signed
 * request. The invite is single-use and is spent the moment `/pair` answers,
 * so a failure after that point — a clock five minutes out, a tunnel blip —
 * must not lose the pairing: the caller stores it first and the first refresh
 * is the proof. A key that cannot countersign leaves a library in `error`
 * that nothing was ever read from.
 */
export async function pairWithInvite(
  link: unknown,
  opts: { lan: boolean; peerName: string; cf?: CfAccessCredentials | null; signal?: AbortSignal }
): Promise<PairResult> {
  const invite = parseInvite(link, opts.lan);
  if ("error" in invite) throw new PeerError(invite.error, "invalid");
  const url = new URL("/api/federation/pair", invite.origin);
  const pairingKey = generatePairingKey();
  let res: Response;
  try {
    res = await safeFetch(url.toString(), {
      ...baseInit(opts.lan, opts.signal),
      method: "POST",
      headers: { "content-type": "application/json", ...cfHeaders(invite.origin, url, opts.cf) },
      body: JSON.stringify({
        shareId: invite.shareId,
        code: invite.code,
        publicKey: pairingKey.publicKey,
        peerName: opts.peerName,
      }),
    });
  } catch (err) {
    throw wrapFetchError(err, invite.origin);
  }
  if (res.status === 429) {
    await res.body?.cancel().catch(() => undefined);
    throw new PeerError("Too many attempts on this invite. Try again later.", "busy");
  }
  if (res.status >= 500) {
    await res.body?.cancel().catch(() => undefined);
    throw new PeerError(
      `${invite.origin} answered ${res.status}: the server, or the tunnel in front of it, is not available right now. The invite has not been used — try again.`,
      "unreachable"
    );
  }
  if (!res.ok) {
    await res.body?.cancel().catch(() => undefined);
    throw new PeerError(
      "The invite was not accepted. It may have been used already, have expired, or been revoked — ask for a new one.",
      "rejected"
    );
  }
  let parsed: { label?: unknown; allowDownload?: unknown; sharerPublicKey?: unknown };
  try {
    parsed = JSON.parse((await readBodyCapped(res.body, PAIR_BODY_MAX)).toString("utf-8"));
  } catch {
    throw new PeerError("The sharing server sent an unreadable answer.", "invalid");
  }
  if (typeof parsed.sharerPublicKey !== "string" || !parsePeerPublicKey(parsed.sharerPublicKey)) {
    throw new PeerError("The sharing server did not hand over a usable key.", "invalid");
  }
  const target: PeerTarget = {
    origin: invite.origin,
    shareId: invite.shareId,
    sharerPublicKey: parsed.sharerPublicKey,
    lan: opts.lan,
    cf: opts.cf ?? null,
    pairingKey,
  };
  return {
    target,
    label: typeof parsed.label === "string" ? parsed.label : "Shared library",
    allowDownload: parsed.allowDownload !== false,
    fingerprint: keyFingerprint(target.sharerPublicKey),
  };
}
