# Installation

## Build from source

**Requirements:**

- Node.js 18+
- npm

```bash
cd ipodrocks-js
npm install
npm run build
npm run preview    # run in production mode
```

For development with hot-reload:

```bash
npm run dev
```

## Headless server

To run the library on a machine with no screen — a NAS, a home server, a
container — and drive it from a browser instead, see
[Deploying the Server](/guide/server-deployment) — a container image, a systemd
unit and a Cloudflare Tunnel walkthrough. The build is the same one as above;
the daemon simply never loads Electron.

## FFmpeg

FFmpeg is bundled automatically. No separate installation is required.

## AI provider

Required only for **Savant playlists** and **Rocksy** chat. Choose one in **Settings** (gear icon) → [AI provider](/app-reference/settings-openrouter): a hosted one with an API key, or a local model with Ollama, which needs none. You can test the connection before saving.

## Podcast Index API key

Required for **Auto Podcasts** (automatic podcast sync to devices). Get a free API key at [podcastindex.org/developer](https://podcastindex.org/developer), then add the key and secret in **Settings** → Podcasts → API credentials.

## Musepack (mpcenc)

Required only if you use Musepack (MPC) as a codec for devices or shadow libraries.

| Platform | Install |
|----------|---------|
| **Debian / Ubuntu** | `sudo apt install musepack-tools` |
| **Fedora / RHEL** | `sudo dnf install mpc-tools` or `musepack-tools` |
| **Arch** | `sudo pacman -S musepack-tools` |
| **macOS** | `brew install musepack` |
| **Windows** | Download from [musepack.net](https://www.musepack.net/), add `mpcenc.exe` to PATH |

If `mpcenc` is not on your PATH, iPodRocks will prompt when you select Musepack. You can still use other codecs (MP3, AAC, Opus, etc.) without it.

## Supported audio formats

iPodRocks scans and catalogs these formats: MP3, FLAC, AAC, M4A, M4B, OGG, Opus, WAV, AIFF. Transcoding output supports MP3, AAC, Musepack (MPC), Opus, and OGG.

## Data location

The app stores its database (`ipodrock.db`) and preferences in the platform user data directory. See [Troubleshooting](/guide/troubleshooting#database-or-config-location) for paths and backup notes.
