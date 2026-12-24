import { useState, useEffect } from "react";
import { Card } from "../common/Card";
import { Button } from "../common/Button";
import { UpdateAvailableModal } from "../modals/UpdateAvailableModal";
import { useThemeStore } from "../../stores/theme-store";
import { checkForUpdates, type CheckForUpdatesResult } from "../../ipc/api";
import logoSrcTransp from "@assets/ipodRocks_transp.png?url";
import logoSrcBlack from "@assets/ipodRocks_black.png?url";

const FEATURES: { icon: string; label: string; description: string }[] = [
  { icon: "📤", label: "Sync", description: "Full or custom sync by album, artist, genre, or playlist, with live progress." },
  { icon: "🗄️", label: "Rockbox database built for you", description: "Optional, per device: the sync writes the player's database, so new music is browsable the moment you unplug — no Database → Update on the iPod." },
  { icon: "🌍", label: "Sync from anywhere", description: "Run iPodRocks as a server and reach it from a browser. Your player plugs into the machine you are sitting at, not the one holding your music." },
  { icon: "🔀", label: "Hybrid devices", description: "One player, two ways in: synced through USB on the server's machine and from a browser holding its folder — same history, ratings and settings." },
  { icon: "📱", label: "Multiple devices", description: "Each device has its own codec, folder layout, and artwork settings — plus USB identity, so two identical iPods never get confused." },
  { icon: "📚", label: "Library & shadows", description: "Music, podcasts, LibriVox audiobooks; FLAC→MPC mirrors. Scan at startup, or get a reminder after 10 days without a scan." },
  { icon: "🔍", label: "Lossless Check", description: "Finds FLAC, ALAC, WAV and AIFF files whose audio came from an MP3 or AAC, or hi-res files holding only CD-quality audio." },
  { icon: "🎹", label: "Harmonic mixing", description: "Key/BPM from tags, and from the audio itself during every scan for tracks without them — mapped onto the Camelot wheel." },
  { icon: "📋", label: "Playlists", description: "Classic (hand-picked & editable), Smart, Genius and Savant — plus broken-playlist detection & repair." },
  { icon: "🧠", label: "Genius", description: "Auto-generated from real playback history: Most Played, Favorites, Hidden Gems, Top Genre, Top Artist, Finish the Album, Deep Dive, and more." },
  { icon: "🎯", label: "Savant (optional)", description: "AI playlists from a chat about your mood, ordered for harmonic flow when key data is available." },
  { icon: "⭐", label: "Star ratings", description: "5-star (half-star), synced both ways with Rockbox — new tracks reach the player already rated — and merged three ways when they disagree." },
  { icon: "📊", label: "Listening stats", description: "Top tracks, artists, and total listening time from device playback history — All Time, This Year, or This Month — in the Dashboard." },
  { icon: "🎙️", label: "Podcasts", description: "Search via Podcast Index, paste any RSS feed URL, or auto-subscribe with scheduled downloads." },
  { icon: "📻", label: "Rockbox-native smart playlists", description: "Per-device opt-in: written as live, auto-updating tagnavi tagtree entries instead of frozen .m3u snapshots." },
  { icon: "🔄", label: "Conversion & codecs", description: "MP3, AAC, Musepack, Opus via FFmpeg — with ReplayGain and Rockbox-ready album art." },
  { icon: "🖥️", label: "Headless daemon", description: "Run the library on a NAS or home server with no screen and no Electron. Ships with a container image, a compose file and a systemd unit." },
  { icon: "💬", label: "Rocksy (optional)", description: "An AI chat that acts on your behalf and answers from the full manual. Needs an AI provider, which can be a free local model; everything it does has a button elsewhere in the app." },
];

type UpdateState =
  | { status: "idle" }
  | { status: "checking" }
  | { status: "upToDate" }
  | { status: "error" }
  | { status: "rateLimited" }
  | { status: "available"; result: CheckForUpdatesResult };

// The panel unmounts whenever another tab is shown, so the result of the last
// check lives outside the component: revisiting Welcome restores what the
// button said instead of firing a fresh check every time (which is also what
// keeps StrictMode's double-mount from checking twice).
let lastUpdateState: UpdateState = { status: "idle" };
let autoCheckStarted = false;

export function WelcomePanel() {
  const { theme } = useThemeStore();
  const logoSrc = theme === "light" ? logoSrcTransp : logoSrcBlack;
  const [updateState, setUpdateStateRaw] = useState<UpdateState>(lastUpdateState);

  const setUpdateState = (next: UpdateState) => {
    lastUpdateState = next;
    setUpdateStateRaw(next);
  };

  const runCheck = async (auto: boolean) => {
    setUpdateState({ status: "checking" });
    const result = await checkForUpdates({ auto });
    if (result.updateAvailable && result.htmlUrl) {
      setUpdateState({ status: "available", result });
    } else if (result.snoozed) {
      setUpdateState({ status: "idle" });
    } else if (result.error === "rate-limited") {
      setUpdateState(auto ? { status: "idle" } : { status: "rateLimited" });
    } else if (result.error) {
      setUpdateState(auto ? { status: "idle" } : { status: "error" });
    } else {
      setUpdateState({ status: "upToDate" });
    }
  };

  useEffect(() => {
    if (autoCheckStarted) return;
    autoCheckStarted = true;
    runCheck(true);
  }, []);

  const handleCheckForUpdates = () => runCheck(false);

  const handleModalClose = () => setUpdateState({ status: "idle" });

  return (
    <div className="panel-content max-w-2xl mx-auto space-y-5">
      {updateState.status === "available" && (
        <UpdateAvailableModal
          open
          onClose={handleModalClose}
          current={updateState.result.current}
          latest={updateState.result.latest}
          htmlUrl={updateState.result.htmlUrl!}
        />
      )}
      {/* Hero card: logo + about */}
      <Card className="overflow-hidden border-border bg-muted/30 relative">
        <div className="absolute top-2 right-2">
          <Button
            variant="primary"
            size="sm"
            onClick={handleCheckForUpdates}
            disabled={updateState.status === "checking"}
            title={
              updateState.status === "rateLimited"
                ? "Checked too many times this hour — try again later"
                : "Check for updates"
            }
            style={{ backgroundColor: "#1a73e8", color: "#fff" }}
          >
            {updateState.status === "checking" && (
              <svg
                className="animate-spin h-3.5 w-3.5"
                xmlns="http://www.w3.org/2000/svg"
                fill="none"
                viewBox="0 0 24 24"
                aria-hidden
              >
                <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8v4a4 4 0 00-4 4H4z" />
              </svg>
            )}
            {updateState.status === "checking"
              ? "Checking…"
              : updateState.status === "upToDate"
              ? "✓ Up to date"
              : updateState.status === "error"
              ? "Could not check"
              : updateState.status === "rateLimited"
              ? "Try again later"
              : "Check for updates"}
          </Button>
        </div>
        <div className="flex flex-col sm:flex-row items-center gap-6 p-2">
          <div className="shrink-0 rounded-lg p-1 bg-muted/30">
            <img
              src={logoSrc}
              alt="iPodRocks"
              className="w-32 h-32 object-contain"
            />
          </div>
          <div className="flex-1 text-center sm:text-left">
            <h2 className="text-2xl font-bold tracking-tight text-foreground">
              iPodRocks
            </h2>
            <p className="text-sm mt-2 leading-relaxed text-muted-foreground">
              A sync tool between your managed music library and a device running
              Rockbox — or any device that mounts as a drive so you can copy
              files to a folder.
            </p>
            <p className="text-xs mt-2 text-muted-foreground">
              Made by Pedro Gonçalves
            </p>
            <a
              href="https://joaosobral.github.io/ipodrocks-js/"
              target="_blank"
              rel="noopener noreferrer"
              className="text-xs mt-2 inline-block text-primary hover:underline"
            >
              📖 Full documentation →
            </a>
          </div>
        </div>
      </Card>

      {/* Getting started */}
      <Card title="Get started" subtitle="Use the sidebar to navigate">
        <ul className="text-sm text-muted-foreground space-y-2 list-none">
          <li><strong className="text-foreground">Dashboard</strong> — library, device, and shadow-library overview, recent activity, and your Listening Stats (top tracks/artists, plays, listening time).</li>
          <li><strong className="text-foreground">Library</strong> — add folders and scan your music; check lossless files are really lossless; manage shadow libraries (pre-transcoded mirrors) and playlist repair.</li>
          <li><strong className="text-foreground">Playlists</strong> — hand-pick a Classic playlist, build a multi-select Smart one, generate a Genius playlist from your listening history, or ask Savant for one.</li>
          <li><strong className="text-foreground">Auto Podcasts</strong> — search Podcast Index, paste any RSS/website URL, and set auto-download rules per subscription.</li>
          <li><strong className="text-foreground">Extra Audiobooks</strong> — browse and subscribe to free, public-domain audiobooks from LibriVox; chapters download the first time you sync a device that includes the book.</li>
          <li><strong className="text-foreground">Devices</strong> — add as many Rockbox or mountable devices as you want, each with its own codec, folder layout, and artwork settings; plugged in here, held in a browser, or both (hybrid).</li>
          <li><strong className="text-foreground">Sync</strong> — full or custom sync (by album, artist, genre, or playlist) with live progress; optionally builds the Rockbox database so the player is ready the moment you unplug.</li>
          <li><strong className="text-foreground">Settings</strong> (gear icon) — tabs for General (AI provider for Savant and Rocksy — everything else works without one), Library (startup scan, ratings, key/BPM analysis), Podcasts, and Remote (web server and sign-in).</li>
        </ul>
      </Card>

      {/* Features — compact 2-column list */}
      <Card title="Features" subtitle="What you can do with iPodRocks">
        <div className="grid grid-cols-2 gap-x-6 gap-y-3">
          {FEATURES.map((f, i) => (
            <div key={i} className="min-w-0">
              <div className="flex items-center gap-1.5">
                <span className="text-sm">{f.icon}</span>
                <span className="text-xs font-semibold text-foreground">{f.label}</span>
              </div>
              <p className="text-[11px] text-muted-foreground leading-tight mt-0.5">{f.description}</p>
            </div>
          ))}
        </div>
      </Card>
    </div>
  );
}
