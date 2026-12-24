---
paths:
  - "ipodrocks-js/Dockerfile"
  - "ipodrocks-js/package.json"
  - "ipodrocks-js/deploy/**"
  - ".github/workflows/docker-publish.yml"
---

# Container image

## Decision: the daemon's container does **not** rebuild `better-sqlite3`

The web-server plan budgeted a whole Phase 5 bullet for an ABI split — the repo
builds native modules for Electron (`postinstall` runs
`electron-builder install-app-deps`, and `npm test` runs vitest under
`ELECTRON_RUN_AS_NODE=1 electron`), so a daemon under plain Node was expected to
need its own build, and a dev machine was expected to be breakable by rebuilding
the other way.

**That is no longer true and the Dockerfile must not be "fixed" to do it.**
`better-sqlite3` 13 is a **Node-API** addon (`node-addon-api` ^8,
`gypfile: false`) shipping per-platform prebuilds inside the npm tarball. The
same `prebuilds/<platform>-<arch>.node` loads under Node 22, Node 24 and
Electron 45; `node_modules/better-sqlite3/build/Release/` holds no binary at all
in this checkout, which is the quickest way to confirm it. It is also the only
native dependency in `dependencies`.

- `--ignore-scripts` in the Dockerfile is about **Electron's ~100 MB binary
  download**, not the ABI. The prebuild ships in the tarball and needs no
  install script.
- The `deps` stage asserts the module loads (`new Database(':memory:')`) rather
  than assuming it. If a future dependency does need a real build step, that
  line fails the image build instead of the first request in production.
- Reintroducing `npm rebuild better-sqlite3 --build-from-source` costs a
  compiler toolchain in the image and buys a byte-identical outcome.
- **Re-verify before trusting this** if `better-sqlite3` is ever pinned back
  below 13, or a second native dependency appears.

`mpcenc` is the thing a container genuinely does not get for free — nothing
bundles it, unlike ffmpeg, which `getFfmpegPath()` falls back to
`@ffmpeg-installer/ffmpeg` for whenever `isPackaged()` is false. `daemon.ts`
reports both encoders at startup so a missing one reads as a missing package
rather than a broken app.

**Two runtime flavours, one Dockerfile** (`--target distroless`, the default and
last stage, and `--target alpine`), published as `:<v>` and `:<v>-alpine`.

- **Distroless has no shell, so nothing the daemon runs may need one.** The
  `mpcenc` probe used to fall back to `which` when `mpcenc --version` exited
  non-zero — which 1.30.1 always does — and so read a working encoder as
  missing. A spawn without `error` is the answer now. Anything new that shells
  out, or execs a coreutil, breaks this flavour only.
- **`mpcenc` reaches each flavour differently.** Distroless copies Debian's
  binary (it links only libc/libm, asserted by `ldd` in the `encoders` stage);
  Alpine compiles r475 from source with three musl/GCC 14 workarounds explained
  in the Dockerfile. The release workflow's smoke test runs a real encode in
  both, because "the daemon said found" is not the same as "it encodes".
- **One `node_modules` serves both**, built on Debian: `better-sqlite3` ships
  `linuxmusl-*` prebuilds beside the glibc ones, and the `@ffmpeg-installer`
  binary is fully static. A future native dependency without musl prebuilds
  would load on distroless and fail on Alpine — the smoke test's database open
  is what catches it.
- **`node` is not on distroless's PATH** (`/nodejs/bin/node`); the `encoders`
  stage ships a symlink into `/usr/local/bin` so `docker exec … node
  dist/main/server/cli.js` works in both.
