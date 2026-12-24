---
paths:
  - "ipodrocks-js/playwright*.ts"
  - "ipodrocks-js/tests/e2e/**"
---

# End-to-end tests

## Hazard: `playwright.config.ts` is re-imported inside every worker

The `web` Playwright project boots the real daemon against a scratch
`IPODROCKS_DATA_DIR`, which the config wipes so each run starts from an
unclaimed server. Playwright re-imports the config module **in every worker
process**, so an unguarded `fs.rmSync` there deletes the data directory out from
under the running daemon mid-run. It surfaced as `SqliteError: unable to open
database file` thrown from the test harness — nowhere near its cause.

The wipe is guarded on `process.env.TEST_WORKER_INDEX === undefined`, which is
set only in workers. Any other one-time side effect added to that file needs the
same guard, or a `globalSetup`.

## Hazard: a rendered e2e spec meets every modal the app raises by itself

`tests/e2e/web-add-device-form.test.ts` timed out on CI and passed everywhere a
developer ran it. The click it was waiting on was on a perfectly visible,
enabled, stable button — behind `MpcUnavailableModal`'s backdrop.

`DevicePanel` raises that modal on its own the moment the codec configs and the
mpcenc probe have both answered and the "don't remind me" preference reads
false. A CI runner has no `musepack-tools`, so the modal is always up there; a
Mac with Homebrew's `musepack` never sees it. `Modal` renders a
`fixed inset-0 z-50` backdrop, which swallows every click on the panel behind
it, and the spec is `mode: "serial"` — so the first click failing took the
whole file with it and the run read "1 failed, 5 skipped" with nothing naming a
modal.

- **Turn the preference off, do not dismiss the modal.** The modal arrives
  after two independent IPC round trips, so "close it if it is there" races it.
  `setMpcReminderDisabled()` in `web-harness.ts` is the deterministic lever, and
  it returns the previous value so an `afterAll` can put it back — the `web`
  project runs every spec against one long-lived daemon.
- **This generalizes.** Any spec that *renders* a panel rather than driving
  `/api/invoke` inherits whatever that panel decides to pop: the scan-progress
  modal while a shared-daemon scan is still running, the update-available
  modal, a rating-conflicts prompt. A handler test cannot see any of it.
- The product behaviour is correct and was not changed. In web mode the mpcenc
  probe is the *server's*, which is the right answer — shadow libraries are
  built there.
