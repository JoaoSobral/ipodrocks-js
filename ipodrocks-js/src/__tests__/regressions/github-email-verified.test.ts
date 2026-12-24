/**
 * Regression — a GitHub email counts as verified only when GitHub says so.
 *
 * `passport-github2` normally returns just the primary address and drops the
 * `verified` flag, and the strategy marked whatever came back as verified. An
 * unverified primary address someone else owns would then have been shown to
 * the owner as genuine in the access-request list.
 *
 * Drives the real strategy with GitHub's two API responses stubbed.
 */
import { afterEach, describe, expect, it } from "vitest";
import {
  configurePassport,
  passport,
  resetPassport,
  type ProviderProfile,
} from "../../server/auth/passport-setup";
import type { ServerConfig } from "../../server/config";

interface GitHubEmail {
  email: string;
  primary: boolean;
  verified: boolean;
}

interface StrategyInternals {
  _oauth2: { get(url: string, token: string, cb: (err: unknown, body: string) => void): void };
  _verify(a: string, r: string, profile: unknown, done: (e: unknown, p?: ProviderProfile) => void): void;
  userProfile(token: string, done: (e: unknown, profile?: unknown) => void): void;
}

function signInWith(emails: GitHubEmail[]): Promise<ProviderProfile> {
  configurePassport({
    publicUrl: "https://music.example",
    oauth: { google: null, facebook: null, github: { clientId: "id", clientSecret: "secret" } },
  } as unknown as ServerConfig);
  const strategy = (
    passport as unknown as { _strategy(name: string): StrategyInternals }
  )._strategy("github");
  strategy._oauth2.get = (url, _token, cb) =>
    cb(null, JSON.stringify(url.endsWith("/emails") ? emails : { id: 42, login: "octo", name: "Octo" }));
  return new Promise((resolve, reject) => {
    strategy.userProfile("token", (err, profile) => {
      if (err) return reject(err);
      strategy._verify("token", "", profile, (e, p) => (e || !p ? reject(e) : resolve(p)));
    });
  });
}

afterEach(() => resetPassport());

describe("GitHub sign-in email", () => {
  it("marks an unverified primary address as unverified", async () => {
    const p = await signInWith([
      { email: "mine@example.com", primary: false, verified: true },
      { email: "friend@example.com", primary: true, verified: false },
    ]);
    expect(p).toMatchObject({ subject: "42", email: "friend@example.com", emailVerified: false });
  });

  it("uses the primary address, wherever it is in the list, when verified", async () => {
    const p = await signInWith([
      { email: "old@example.com", primary: false, verified: false },
      { email: "main@example.com", primary: true, verified: true },
    ]);
    expect(p).toMatchObject({ email: "main@example.com", emailVerified: true });
  });
});
