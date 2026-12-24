---
paths:
  - "ipodrocks-js/src/server/**"
  - "ipodrocks-js/src/main/ipc/**"
  - "ipodrocks-js/src/shared/**"
  - "ipodrocks-js/src/renderer/ipc/**"
  - "ipodrocks-js/src/main/assistant/tools.ts"
  - "ipodrocks-js/tests/e2e/web-*.ts"
---

# Web server

## The web server (`src/server/`)

Phase 2 of the web-server plan. The server owns no application logic: it looks
handlers up in `host/bridge.ts`, the same registry `attachElectronTransport()`
attaches to, so the desktop window and a remote browser run against one set of
handlers and one database. Adding an IPC domain gives the web the same channels
for free — provided its prefix is in `src/shared/ipc-channels.ts`.

- **`ALLOWED_CHANNEL_PREFIXES` is shared by the preload and `/api/invoke`.** One
  list, in `src/shared/`, because a second copy drifts the first time a domain is
  added and the symptom is "works on the desktop, 403s over the web".
- **`PUSH_CHANNELS` is a closed set**, unlike Electron IPC where `ipcRenderer.on`
  accepts anything. A server fans frames out to *sessions*, so a client must not
  be able to name a channel and receive another user's frames.
- **OAuth identifies; `authorizeIdentity()` admits.** A successful Google login
  is not authorization — the allowlist is, and the first identity binds against a
  one-time claim token printed to the server log. Identities are matched on the
  provider's `subject`, never the email, which users can change. Pinned in
  `src/__tests__/regressions/web-identity-allowlist.test.ts`.
- **A link is a login method for an existing identity; it never creates or
  promotes one.** `server_identity_links` maps another provider account onto a
  `server_identities` row, and a login through it puts *that row's* id in the
  session. Owner status, `callerSubject()` data scope and session revocation
  all follow unchanged. A link is created only by the callback, only while
  `req.session.pendingLink` (set by `POST /api/auth/link/:provider`, 10 min)
  names the identity the session is *still* signed in as. The `state: true`
  nonce is what stops an attacker from handing a signed-in victim a callback
  that would link the *attacker's* account to the victim's identity. One
  provider account is one identity *or* one link, never both:
  `allowProviderIdentity()` is the only way to admit a provider account and
  refuses a linked one. Self-service links live on `/api/auth/links` because
  every `server:*` channel is owner-only.
- **Access requests admit nobody.** A refused provider login on an owned
  server is recorded in `server_access_requests`, which is pruned on every
  write (50 newest, 30 days), because anyone with a Google account can add a
  row. Approval goes through `allowProviderIdentity()`, so it is never an owner.
  The display name is attacker-chosen; the UI always shows the provider, the
  email and its verified flag beside it. Pinned in
  `src/__tests__/regressions/web-linked-logins.test.ts` and
  `tests/e2e/web-linked-logins.test.ts`.
- **The provider list is `src/shared/auth-providers.ts`.** Config, passport
  (a factory table typed over `OAuthProvider`), the status route, the allowlist
  routes, IPC, Rocksy's enum and the login labels all read it. Adding a provider
  means adding it there and to `STRATEGIES` in `passport-setup.ts`; the compiler
  catches a missing strategy.
- **The session cookie is `SameSite=Lax`, not `Strict`.** Strict withholds the
  cookie on the cross-site navigation the provider performs on its way back to
  `/api/auth/<provider>/callback`, so every social login fails.
- **`trust proxy` is set only to configured addresses.** Left at `true`, a direct
  client forges `X-Forwarded-For` and walks past the rate limiter, which keys on
  `req.ip`. The limiter's two buckets have different ceilings on purpose: ten per
  account, sixty per address, because everyone in a household shares an address
  and behind an unconfigured proxy *every* request does.
- **An absent `Origin` on the WebSocket upgrade is refused**, not read as
  same-origin. Browsers always send one; accepting its absence is the usual way
  CSWSH protection is lost.
- **Media URLs are HMAC-signed tokens, checked *and* re-validated against
  `isServableMediaPath()`** — the same function the `media://` handler calls. The
  signature stops a forged URL; the path check stops a genuine token from ever
  having been mintable for something that is not media. A token minted for a
  session is honoured only for that session, because `getPlayerTempDir()` is one
  directory for the whole server.
- **`player-source.ts` keys in-flight transcodes by session.** They were two
  module-level variables: correct for one window, and "the second person to press
  play kills the first person's ffmpeg" for a server.
- **The served `index.html` gets the CSP as a header and a `<base href="/">`.**
  The baked-in `<meta>` policy names the `media:` scheme and has no
  `connect-src`, so it cannot be reused; and Vite's `base: "./"` (which the
  desktop `file://` load needs) makes every asset reference relative, which the
  SPA fallback would break on any path but `/`.
- **The Node host's `userData()` creates its directory.** Electron's
  `app.getPath("userData")` does, and `database.ts` and `prefs.ts` have always
  relied on it; without it a daemon pointed at a fresh `IPODROCKS_DATA_DIR` died
  in `registerIpcHandlers()`.
- **`pickFolder()` gains a fallback at the api layer, not in the panels.** On a
  host with no native dialogs it opens `ServerFolderPicker`, which browses the
  *server's* filesystem through `app:listDirectory` (gated by the same
  `validateFolderPath()` as `library:addFolder`). The three existing call sites
  are unchanged — that is the test. It is **not** the device picker, which is the
  browser's own `showDirectoryPicker()` in Phase 4 and answers the opposite
  question.
- Deployment shape (port, bind, public URL, proxies, TLS) lives in prefs so the
  Settings card can write it. **Third-party OAuth client secrets are
  environment-only**, deliberately: they do not belong in a file the app
  rewrites, and an `_enc*` blob written by Electron's `safeStorage` is
  unreadable to the daemon anyway.

E2E lives in `tests/e2e/web-{auth,parity,media,identities}.test.ts`, run by the
`web` Playwright project (the `electron` project is unchanged and still launches
the app per test). The web project needs a Chromium download — `npx playwright
install chromium` — which the Electron-only suite never did. **CI has to do it
too**: `.github/workflows/ci.yml` ran `playwright install-deps`, which installs
the OS libraries a browser needs and *no browser*, so every `web` spec failed
with "Executable doesn't exist at …/chrome-headless-shell" while the `electron`
project — which launches the app's own bundled Electron — passed beside them.
The step is `playwright install --with-deps chromium`, which does both jobs so
the two cannot drift apart again. **Playwright must be ≥ 1.65 for CI.** On
2026-10-19 `ubuntu-latest` became Ubuntu 26.04, and 1.60 fails that step with
"Playwright does not support chromium on ubuntu26.04-x64" before a single test
runs. The fix was the bump, not pinning `runs-on` back to `ubuntu-24.04`.
When merging a branch cut before the bump, keep main's `@playwright/test`
version and lockfile entries. Do not resolve the conflict by taking the
branch's 1.60, and do not "fix" a red e2e job by pinning the runner. **Every spec runs
against one long-lived daemon**, so a spec that changes server state (an added
account, a revoked session) has to put it back.

## The two coarse guards in front of `/api` (from the PR #140 CodeQL review)

CodeQL raised `js/missing-token-validation` against the session cookie and
eleven `js/missing-rate-limiting` alerts against every route that does work.
Neither was a hole on its own — `SameSite=Lax` withholds the cookie from a
cross-site POST, and every flagged route sits behind `requireAuth` — but
"the cookie policy happens to save us" is not a guard anyone can point at, and
a counter that only counts *failed logins* says nothing about a client asking
for legitimate things as fast as it can. Both are now explicit.

- **`origin-guard.ts` refuses a state-changing `/api` request whose origin we
  do not serve**, mounted on `/api` before any route so nothing added later can
  be forgotten. `originAllowed()` is the same function the WebSocket upgrade
  has always used and `allowedOriginsFor(config)` is computed once and handed
  to both, so the two cannot disagree about what this server is called.
  - **Safe methods are exempt, and that is load-bearing.**
    `GET /api/auth/<provider>/callback` is a top-level navigation the provider
    performs; it is cross-site by construction and guarding it breaks every
    social login.
  - **An absent `Origin` is admitted here and refused on the WebSocket.** CSRF
    needs a browser and a browser always sends `Origin` on a POST, so a request
    without one is not a forgery — it is `curl`, a script, or the e2e harness.
    The WebSocket can afford the stricter rule because its only real client
    *is* a browser.
  - `Sec-Fetch-Site` is believed first when present: a page cannot set it.
    `same-site` is refused along with `cross-site` — a sibling subdomain is not
    us, and on a LAN install it is quite possibly somebody else's box.
- **`rate-limits.ts` is a flood ceiling, not the brute-force protection.** That
  is still `auth/rate-limit.ts`, whose two SQLite buckets survive a restart and
  lock out for fifteen minutes. The two are complementary; neither replaces the
  other. `/api/auth` gets 600 per fifteen minutes (a household shares one
  address behind NAT), `/api/auth/identities` 120, `/api/invoke` and
  `/api/media` 2000 per *minute* — a panel load fires dozens of channels and a
  seek fires a Range request per jump.
- **`/api/device-io` is deliberately unlimited**, and
  `deviceIoIsDeliberatelyUnlimited` exists so a reader finds the reasoning
  instead of an oversight: a sync is one request per file, so copying a
  twenty-thousand-track library is tens of thousands of requests as fast as the
  wire allows. Any ceiling low enough to be protection stops a library copying.
  CodeQL's four alerts on it are false positives and were dismissed as such on
  2026-09-22 (alerts #21-#24), with that reasoning recorded on each. A rescan
  that raises them again is the same finding, not a new one.

Pinned in `src/__tests__/regressions/request-guards.test.ts` (the origin matrix,
which is mostly header combinations no browser will produce to order, plus the
limiter actually answering 429) and `tests/e2e/web-request-guards.test.ts` (both
guards mounted, over a real daemon — including the control that `/api/device-io`
carries no `RateLimit` header while `/api/invoke` does).

CodeQL does not recognize either guard — it looks for `csurf`-shaped token
middleware and for an `express-rate-limit` handler on the route itself — so
`js/missing-token-validation` against the session cookie (alert #12) is
dismissed as a false positive too. **Neither dismissal is a licence to drop the
guard it names.** If `requireSameOrigin` ever stops being mounted ahead of every
`/api` route, or the cookie ever loses `SameSite=Lax`, the alert becomes true
and nothing will re-raise it.

## Hazard: the link between the server and a browser drops, and that is normal

Over a Cloudflare Tunnel, a socket drop, a stalled transfer and a request cut at
~100 s (HTTP 524) are routine. Each one used to end a remote sync. The pieces
that now absorb them, and the rule each one depends on:

- **No request is held open for a handler's lifetime.** `invoke-route.ts` races
  every handler against `invokeDeferMs()` (20 s; the e2e daemon uses 1 s, so the
  whole `web` suite runs through it) and answers `202 { pending }`. The outcome
  is long-polled from `GET /api/invoke/result/:id`. Jobs live in
  `invoke-jobs.ts`, **keyed on `(sessionId, X-Request-Id)` and never on the id
  alone**: the id is client-chosen. A repeated id joins the running call, which
  is the only reason `web-transport.ts` may retry `device:add` or `sync:start`
  after a lost response. **It must never retry under a new id.**
- **Push frames carry a per-session `seq` and are replayed.** `events.ts` keeps
  a bounded buffer per session (2000 frames / 5 min). A reconnecting socket gets
  no live pushes until it sends `resume { epoch, lastSeq }` (or 3 s pass), so a
  live frame can never overtake the replay. Another epoch, or history no longer
  held, gets `resync`, and listeners re-read state (`sync:status`).
  **`senderFor().isDestroyed()` means "session gone", not "no socket right
  now"**: every handler checks it before pushing, and the old meaning dropped
  exactly the outage's frames before they reached the buffer.
- **A device's link outlives its socket.** `device-session.ts` registers one
  transport per device, which resolves the live attachment on every call. A
  socket close *suspends* the link for `DEVICE_RECONNECT_GRACE_MS` (2 min), and
  calls wait instead of failing. Re-attaching from the same login with
  `resumed: true` (the same tab, worker intact; `DeviceClient.reannounce()`)
  inherits the calls in flight. Anything else fails them *retryably*, and
  `RETRYABLE_DEVICE_VERBS` re-sends them. **`patch` is not retryable**; its
  caller already leaves a failed rating for the next sync. **A suspended link
  can be resumed only by the identity that held it.** Otherwise a null-owner
  device could be picked up mid-sync by anyone.
  - `reannounce()` must send its attach frame *synchronously*. The transport
    flushes queued RPC replies straight after its reopen listeners return, and
    the server can match them only once the attach has named the new socket.
- **Transfers time out on progress, not on length.** `pull`/`push` use
  `DEVICE_TRANSFER_IDLE_MS`, re-armed by every `device-rpc-progress` frame.
  Those frames are also the sync's byte counter. They are not replayed, so a
  finished copy tops its bytes up to the source size itself.
- **The sync retries only link failures** (`transient-retry.ts`:
  `ETIMEDOUT`, `ECONNRESET`, `EPIPE`, `EIO` starting "Transfer failed").
  `EDEVICEDETACHED` is **not** transient there. By then the transport has
  already waited out the grace, so the copy loop throws `DeviceGoneError`
  instead of recording one error per remaining file. On an `overNetwork` device
  the worker count is AIMD.
- **Deletes are bulk.** `DeviceFs.rmMany()` is one RPC per 500 paths, answering
  per path (`ENOENT` and `ENOTEMPTY` are results, not throws). The orphan sweep
  takes sizes from the listing it already has. `removeEmptiedDirsOn()` climbs
  only from what was removed, one depth level per call.
  - A local "Delete all" renames each folder to `.ipodrocks-trash-*` at the
    mount root and deletes it in the background. `sync:start` awaits that
    before reporting done, and the next reset sweeps stale trash.
  - A remote "Delete all" is chunked, because a single recursive `removeEntry`
    had to finish inside the RPC timeout.

Pinned in `regressions/invoke-deferred-results`, `ws-event-replay`,
`device-reconnect-grace`, `sync-link-resilience` and `device-fs-parity`, and in
e2e `web-sync-resilience` (a real socket drop and a real reload mid-sync),
`web-connection-resilience`, `web-device-sync` (remote delete-all) and
`orphan-reset-policy` (local delete-all leaves no trash).

## Hazard: `/api/invoke` checks authentication, not authorization

Every `server:*`, `library:*`, `device:*` … channel reaching a web client goes
through one gate: `handleInvoke()` refuses a request with no authenticated
subject and forwards everything else. That is correct for the whole IPC surface
*except the allowlist itself* — anyone the owner has admitted is a full user of
the app by design, but a non-owner who could call `server:revokeIdentity` could
remove the owner's ability to remove **them**. The HTTP routes for the same
operations (`/api/auth/identities`) have always been `requireOwner`; the IPC
channels had to match or adding them would have been a privilege escalation
dressed as a convenience.

- **`denyIfNotOwner(sessionId)` in `server/auth/sessions.ts` is the only copy.**
  `ipc/server.ts`'s `requireOwner()` is a one-line wrapper and
  `assistant/tools.ts`'s `ownerGate()` is another. Two implementations of a gate
  means one of them is weaker — which is exactly what the debt table below says
  about the duplicated rating-conflict resolution.
- **`sessionId === undefined` means Electron IPC** and is admitted. There is no
  identity to check and nothing a gate could protect: that caller can edit the
  database file directly.
- **Rocksy is a second front door and needs the same gate.** A tool runs in the
  main process with no HTTP request near it, so `AiToolContext.sessionId` —
  threaded from `ipc/assistant.ts`'s handler context — is the only thing that
  carries "who is asking" that far. Wire it and forget to read it and a
  non-owner simply asks Rocksy to do what the channel refused.
- **The four `server:*` control channels are gated too, and that is wider than
  "the allowlist".** `server:getStatus`, `server:setConfig`, `server:start` and
  `server:stop` were not, and they are strictly worse than the allowlist ones:
  `setConfig` writes `host`, `port`, `publicUrl`, `allowedOrigins`,
  `trustedProxies` and `tls` to prefs, and `stop` + `start` is a restart that
  re-reads every one of them. A guest could move the listener from loopback
  onto `0.0.0.0`, clear the TLS pair — which also clears the session cookie's
  `Secure` flag, since `http.ts` derives it from `config.tls`/`publicUrl`, so
  the owner's cookie then crosses the LAN in the clear — and set
  `trustedProxies` so the rate limiter believes any `X-Forwarded-For`. That is
  this file's own highest tool tier, "anything that changes what the outside
  world can reach", reached through a channel instead of a tool. The prefs
  persist, so the exposure survives restarts. The Web Server card renders the
  refusal as a sentence rather than crashing on the absent `prefs`.
- **Rocksy's `web_server_status`, `web_server_configure` and
  `web_server_set_enabled` call `ownerGate()` as well.** They did not; only the
  five allowlist tools did. A guest who cannot call `server:setConfig` could
  simply ask Rocksy to, which is the same escalation with a friendlier
  interface. Note that the confirm gate is **not** what protects these:
  `assistant:confirmAction` runs `getToolByName(action.tool).run(action.args,
  ctx)` on a `PendingAction` the *client* supplies, so a client can reach any
  tool directly without the LLM. That is acceptable only because every gate
  lives inside `run()`, reading `ctx.sessionId`. **A gate enforced by the
  confirm UI, the tool tier, or the system prompt is not enforced at all.**
- **Ownership is granted exactly once**, by the one-time claim token in
  `authorizeIdentity()`. Neither `server:allowIdentity` nor
  `web_server_allow_identity` has an `isOwner` parameter, and passing one anyway
  does nothing. A second route to ownership makes the claim token pointless.
- **The owner cannot be removed** (`removeIdentity()`), because a server with no
  owner has an allowlist nobody can edit — including to put an owner back.
- **A session id never leaves the server.** `listServerSessions()` returns a
  truncated SHA-256 instead, and revocation is by *identity*, which is also the
  unit an owner thinks in. An unparseable session row is listed as anonymous
  rather than dropped: "there is a login here I cannot explain" is precisely
  what an owner needs to see.

Pinned in `src/__tests__/regressions/web-owner-gate.test.ts` (the gate and all
ten allowlist tools, including the mutation where the gate is removed) and
`tests/e2e/web-identities.test.ts` (the channels over a real daemon, with a
signed-in non-owner as the attacker and an ordinary channel as the control).

## Passwords: one writer, three front doors

A local account's password is changed in exactly one place,
`resetLocalPassword()` (`server/auth/password-reset.ts`). Settings and
`server:setPassword` (owner),
`POST /api/auth/local/password` (any local user, for their own) and the two
headless recovery paths all call it. It refuses a provider identity (giving a
Google account a hash would be a second way into it) and signs out every
*other* session of the account.

- **No Rocksy tool takes a password.** Chats are stored and sent to the AI
  provider. `web_server_set_password` only says where to go, and
  `web_server_allow_identity` refuses `local`.
- **Adding never updates.** `addNewLocalAccount()` (`identities.ts`) is what
  every "add a local account" path calls, and it refuses an existing username.
  `createLocalAccount()` goes through `addIdentity()`, which *upserts*. Wired
  to the Add form, that reported "added" while silently replacing the existing
  account's password, the owner's included, and the user saw an account that
  "could not be removed" because it was the owner.
- **The self-service route is a guessing oracle for whoever holds the
  session**, so it uses `reserveAttempt()` on the *login form's* per-account
  bucket before `verifyLocalLogin()`. A separate bucket would hand an attacker
  ten more tries.
- **`server:claimOwner` is Electron-IPC only** (`sessionId === undefined`). The
  desktop already reads the claim token off `server:getStatus`, so it grants
  nothing new. Over the web the token *is* the proof. It hashes *before*
  checking the allowlist is empty, so no `await` sits between the check and
  the insert.
- **Headless recovery trusts the machine, like the claim token.**
  `src/server/cli.ts` (`npm run server:accounts`) writes straight to the
  database and reads the password without echo, never from argv.
  `IPODROCKS_RESET_OWNER=1` (checked `=== "1"`) prints a 30-minute,
  single-use owner token at boot. **Every boot without the flag deletes it**,
  so a forgotten variable does not leave a standing way in. A policy-failing
  password does not consume it.

Pinned in `regressions/server-password-management.test.ts`, e2e
`web-password-management`, `web-owner-reset` (its own daemon, token read from
the log, reset through the rendered login screen) and
`settings-server-accounts` (the desktop card).
