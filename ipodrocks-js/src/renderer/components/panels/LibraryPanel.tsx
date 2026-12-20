import { useEffect, useState, useMemo, useRef, useCallback } from "react";
import { toast } from "sonner";
import { FixedSizeList as List } from "react-window";
import { RatingStars } from "../RatingStars";
import { formatDuration, formatSize, formatBitrate, formatShadowCodecLabel, formatShadowCodecAndBitrate, formatShadowSize } from "../../utils/format";
import { getTranscodableCodecConfigs, isLossyShadowCodec, isVbrCapableCodec } from "../../utils/codec";
import { Card } from "../common/Card";
import { Button } from "../common/Button";
import { InfoTooltip } from "../common/InfoTooltip";
import { Input } from "../common/Input";
import { Select } from "../common/Select";
import { Modal } from "../common/Modal";
import { ProgressBar } from "../common/ProgressBar";
import { EmptyState } from "../common/EmptyState";
import { Spinner } from "../common/Spinner";
import { Label } from "../common/Label";
import { TableHeader } from "../common/TableHeader";
import { Badge } from "../common/Badge";
import { ScanProgressModal } from "../modals/ScanProgressModal";
import { useLibraryStore } from "../../stores/library-store";
import { usePlayerStore } from "../../stores/player-store";
import { useUIStore } from "../../stores/ui-store";
import {
  addLibraryFolder,
  removeLibraryFolder,
  clearContentHashes,
  pickFolder,
  getDevices,
  getDefaultDeviceId,
  getDeviceSyncedPaths,
  getPlaylists,
  getCodecConfigs,
  getRatingConflicts,
  getShadowLibraries,
  createShadowLibrary,
  deleteShadowLibrary,
  rebuildShadowLibrary,
  pruneShadowOrphans,
  cancelShadowBuild,
  resumeShadowBuild,
  onShadowBuildProgress,
  isMpcencAvailable,
  getMpcRemindDisabled,
  setMpcRemindDisabled,
  checkSavantKeyData,
  setTrackRating,
  getBrokenPlaylists,
  repairPlaylist,
  rebuildPlaylist,
  deletePlaylist,
  getPlaylistTracks,
} from "../../ipc/api";
import { MpcUnavailableModal } from "../modals/MpcUnavailableModal";
import { RatingConflictsModal } from "../RatingConflictsModal";
import type { CodecConfig } from "../../ipc/api";
import type { DeviceProfile, Playlist, ShadowLibrary, ShadowBuildProgress, LosslessVerdict, Track } from "@shared/types";
import { LosslessCheckModal } from "../modals/LosslessCheckModal";
import { LosslessBadge, losslessTooltip } from "../common/LosslessBadge";
import { useLosslessStore } from "../../stores/lossless-store";

type SortField =
  | "title"
  | "artist"
  | "album"
  | "genre"
  | "duration"
  | "codec"
  | "bitrate"
  | "bitsPerSample"
  | "contentType"
  | "rating"
  | "lossless";
type SortDir = "asc" | "desc";

/**
 * A build runs several passes before it reports done, and the bar sweeps once
 * per pass. Name the pass or each reset reads as a glitch.
 */
const BUILD_PHASE_STEP: Record<
  NonNullable<ShadowBuildProgress["phase"]>,
  string
> = {
  reconcile: "Step 1 of 2 — checking existing files",
  convert: "Step 2 of 2 — converting",
  artwork: "Step 2 of 2 — copying album artwork",
};

function buildPhaseVerb(phase: ShadowBuildProgress["phase"]): string {
  if (phase === "reconcile") return "Checking";
  return "Converting";
}

const columns: { field: SortField; label: string; width: string; minW?: string }[] = [
  { field: "title", label: "Title", width: "flex-[3]", minW: "120px" },
  { field: "artist", label: "Artist", width: "flex-[2]", minW: "100px" },
  { field: "album", label: "Album", width: "flex-[2]", minW: "100px" },
  { field: "genre", label: "Genre", width: "w-24", minW: "80px" },
  { field: "rating", label: "Rating", width: "w-24", minW: "90px" },
  { field: "duration", label: "Duration", width: "w-16", minW: "56px" },
  { field: "codec", label: "Codec", width: "w-14", minW: "48px" },
  { field: "bitrate", label: "Bitrate", width: "w-20", minW: "64px" },
  { field: "bitsPerSample", label: "Bit", width: "w-12", minW: "36px" },
  { field: "contentType", label: "Type", width: "w-16", minW: "56px" },
  { field: "lossless", label: "Lossless", width: "w-20", minW: "72px" },
];

/** Worst first when sorting the Lossless column; unchecked last. */
const LOSSLESS_RANK: Record<LosslessVerdict, number> = {
  lossy_strong: 6,
  lossy: 5,
  upsampled: 4,
  possibly_lossy: 3,
  inconclusive: 2,
  genuine: 1,
};

function losslessRank(t: Track): number {
  if (!t.losslessVerdict) return 0;
  if (t.losslessOverride) return 0.5;
  return LOSSLESS_RANK[t.losslessVerdict];
}

const FLAGGED_FILTER = new Set<string>(["lossy_strong", "lossy", "upsampled", "possibly_lossy"]);

export function LibraryPanel() {
  const tracks = useLibraryStore((s) => s.tracks);
  const folders = useLibraryStore((s) => s.folders);
  const stats = useLibraryStore((s) => s.stats);
  const loading = useLibraryStore((s) => s.loading);
  const fetchTracks = useLibraryStore((s) => s.fetchTracks);
  const fetchFolders = useLibraryStore((s) => s.fetchFolders);
  const fetchStats = useLibraryStore((s) => s.fetchStats);
  const playTrack = usePlayerStore((s) => s.playTrack);
  const currentTrackId = usePlayerStore((s) => s.currentTrack?.id);
  const [search, setSearch] = useState("");
  const [sortField, setSortField] = useState<SortField>("artist");
  const [sortDir, setSortDir] = useState<SortDir>("asc");
  const [showAddFolder, setShowAddFolder] = useState(false);
  const [folderName, setFolderName] = useState("");
  const [folderPath, setFolderPath] = useState("");
  const [folderSubmitted, setFolderSubmitted] = useState(false);
  const [contentType, setContentType] = useState("music");
  const [showScanProgress, setShowScanProgress] = useState(false);
  const [foldersToScan, setFoldersToScan] = useState<
    Array<{ name: string; path: string; contentType: string }> | null
  >(null);
  const [devices, setDevices] = useState<DeviceProfile[]>([]);
  const [selectedDeviceId, setSelectedDeviceId] = useState<number | null>(null);
  const [syncedPaths, setSyncedPaths] = useState<Set<string>>(new Set());
  const [typeFilter, setTypeFilter] = useState<string>("all");
  const [syncFilter, setSyncFilter] = useState<string>("all");
  const [losslessFilter, setLosslessFilter] = useState<string>("all");
  const losslessRunning = useLosslessStore((s) => s.running);
  const losslessProgress = useLosslessStore((s) => s.progress);
  const losslessModalOpen = useLosslessStore((s) => s.modalOpen);
  const setLosslessModalOpen = useLosslessStore((s) => s.setModalOpen);
  const initLossless = useLosslessStore((s) => s.init);
  const losslessReportVersion = useLosslessStore((s) => s.reportVersion);
  const pendingLosslessCheck = useUIStore((s) => s.pendingLosslessCheck);
  const setPendingLosslessCheck = useUIStore((s) => s.setPendingLosslessCheck);
  const [cacheCleared, setCacheCleared] = useState<number | null>(null);
  const [playlists, setPlaylists] = useState<Playlist[]>([]);
  const [selectedPlaylistId, setSelectedPlaylistId] = useState<number | null>(null);
  const [playlistTrackIds, setPlaylistTrackIds] = useState<Set<number> | null>(null);
  const [brokenPlaylists, setBrokenPlaylists] = useState<{ id: number; name: string; typeName: string; missingCount: number; totalCount: number }[]>([]);
  const [showBrokenModal, setShowBrokenModal] = useState(false);

  const [shadowLibs, setShadowLibs] = useState<ShadowLibrary[]>([]);
  const [showCreateShadow, setShowCreateShadow] = useState(false);
  const [shadowName, setShadowName] = useState("");
  const [shadowPath, setShadowPath] = useState("");
  const [shadowSubmitted, setShadowSubmitted] = useState(false);
  const [shadowCodecConfigId, setShadowCodecConfigId] = useState<number | null>(null);
  const [shadowVbr, setShadowVbr] = useState(false);
  const [shadowPassthrough, setShadowPassthrough] = useState(false);
  const [codecConfigs, setCodecConfigs] = useState<CodecConfig[]>([]);
  const [shadowBuildProgress, setShadowBuildProgress] = useState<ShadowBuildProgress | null>(null);
  const [showShadowBuild, setShowShadowBuild] = useState(false);
  const [shadowBuildLogs, setShadowBuildLogs] = useState<
    { message: string; level: ShadowBuildProgress["logLevel"] }[]
  >([]);
  const shadowLogRef = useRef<HTMLDivElement>(null);
  const shadowBuildUnsubRef = useRef<(() => void) | null>(null);
  const [mpcAvailable, setMpcAvailable] = useState(true);
  const [mpcRemindDisabled, setMpcRemindDisabledState] = useState(false);
  const [showMpcModal, setShowMpcModal] = useState(false);
  const [shadowDeleteModal, setShadowDeleteModal] = useState<{
    id: number;
    name: string;
  } | null>(null);
  const [keepFilesWhenDelete, setKeepFilesWhenDelete] = useState(false);
  /** Which shadow row has its cog menu open, if any. */
  const [shadowMenuId, setShadowMenuId] = useState<number | null>(null);
  const [shadowPruneModal, setShadowPruneModal] = useState<{
    id: number;
    name: string;
  } | null>(null);
  const [pruning, setPruning] = useState(false);
  const [harmonicKeyData, setHarmonicKeyData] = useState<{
    keyedCount: number;
    totalCount: number;
    coveragePct: number;
    bpmOnlyCount: number;
  } | null>(null);
  const openSettings = useUIStore((s) => s.openSettings);
  const pendingLibraryScan = useUIStore((s) => s.pendingLibraryScan);
  const pendingShadowRebuildId = useUIStore((s) => s.pendingShadowRebuildId);
  const setPendingShadowRebuildId = useUIStore((s) => s.setPendingShadowRebuildId);
  const setPendingLibraryScan = useUIStore((s) => s.setPendingLibraryScan);
  const [conflictCount, setConflictCount] = useState(0);
  const [conflictsModalOpen, setConflictsModalOpen] = useState(false);
  const trackListContainerRef = useRef<HTMLDivElement>(null);
  const [trackListHeight, setTrackListHeight] = useState(400);

  const addShadowLog = useCallback(
    (message: string, level: ShadowBuildProgress["logLevel"]) => {
      setShadowBuildLogs((prev) => {
        const next = [...prev, { message, level }];
        return next.length > 500 ? next.slice(-500) : next;
      });
    },
    []
  );

  useEffect(() => {
    if (shadowLogRef.current) {
      shadowLogRef.current.scrollTop = shadowLogRef.current.scrollHeight;
    }
  }, [shadowBuildLogs]);

  useEffect(() => {
    fetchTracks();
    fetchFolders();
    fetchStats();
  }, [fetchTracks, fetchFolders, fetchStats]);

  useEffect(() => {
    getPlaylists().then(setPlaylists).catch(console.error);
    getBrokenPlaylists().then(setBrokenPlaylists).catch(console.error);
  }, []);

  useEffect(() => {
    getDevices().then(setDevices).catch(console.error);
    getDefaultDeviceId().then((id) => setSelectedDeviceId(id ?? null)).catch(console.error);
    getShadowLibraries().then(setShadowLibs).catch(console.error);
    getCodecConfigs().then(setCodecConfigs).catch(console.error);
    isMpcencAvailable().then((r) => setMpcAvailable(r.available)).catch(() => setMpcAvailable(false));
    getMpcRemindDisabled().then((r) => setMpcRemindDisabledState(r.disabled)).catch(console.error);
  }, []);

  // Keep the shadow-library row badges in sync with builds running outside the
  // modal flow (e.g. background auto-resume on startup). Refresh whenever a
  // build reaches a terminal state.
  useEffect(() => {
    const unsub = onShadowBuildProgress((p) => {
      if (
        p.status === "complete" ||
        p.status === "error" ||
        p.status === "paused" ||
        p.status === "cancelled"
      ) {
        getShadowLibraries().then(setShadowLibs).catch(console.error);
      }
    });
    return unsub;
  }, []);

  useEffect(() => {
    checkSavantKeyData().then(setHarmonicKeyData).catch(console.error);
  }, []);

  useEffect(() => {
    getRatingConflicts().then((rows) => setConflictCount(rows.length)).catch(console.error);
  }, []);

  useEffect(() => {
    const el = trackListContainerRef.current;
    if (!el) return;
    const observer = new ResizeObserver(([entry]) => {
      setTrackListHeight(entry.contentRect.height);
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (selectedDeviceId == null) {
      setSyncedPaths(new Set());
      return;
    }
    getDeviceSyncedPaths(selectedDeviceId)
      .then((paths) => setSyncedPaths(new Set(paths)))
      .catch(() => setSyncedPaths(new Set()));
  }, [selectedDeviceId]);

  useEffect(() => {
    if (selectedPlaylistId == null) {
      setPlaylistTrackIds(null);
      return;
    }
    getPlaylistTracks(selectedPlaylistId)
      .then((tracks) => setPlaylistTrackIds(new Set(tracks.map((t) => t.id))))
      .catch(() => setPlaylistTrackIds(null));
  }, [selectedPlaylistId]);

  useEffect(() => {
    if (!showCreateShadow) return;
    const configs = Array.isArray(codecConfigs) ? codecConfigs : [];
    const hasMpc = configs.some((c) => (c?.codec_name ?? "").toUpperCase() === "MPC");
    if (hasMpc && !mpcAvailable && !mpcRemindDisabled) {
      setShowMpcModal(true);
    }
  }, [showCreateShadow, codecConfigs, mpcAvailable, mpcRemindDisabled]);

  const filtered = useMemo(() => {
    let base = Array.isArray(tracks) ? tracks : [];
    const q = search.trim().toLowerCase();
    if (q) {
      base = base.filter(
        (t) =>
          t.title.toLowerCase().includes(q) ||
          t.artist.toLowerCase().includes(q) ||
          t.album.toLowerCase().includes(q),
      );
    }
    if (typeFilter !== "all") {
      base = base.filter((t) => t.contentType === typeFilter);
    }
    if (selectedDeviceId != null && syncFilter !== "all") {
      if (syncFilter === "synced") {
        base = base.filter((t) => syncedPaths.has(t.path));
      } else if (syncFilter === "not_synced") {
        base = base.filter((t) => !syncedPaths.has(t.path));
      }
    }
    if (playlistTrackIds != null) {
      base = base.filter((t) => playlistTrackIds.has(t.id));
    }
    if (losslessFilter !== "all") {
      base = base.filter((t) => {
        const v = t.losslessOverride ? "ok" : t.losslessVerdict ?? "unchecked";
        if (losslessFilter === "flagged") return FLAGGED_FILTER.has(v);
        return v === losslessFilter;
      });
    }
    return [...base].sort((a, b) => {
      const av = sortField === "lossless" ? losslessRank(a) : a[sortField];
      const bv = sortField === "lossless" ? losslessRank(b) : b[sortField];
      let cmp: number;
      if (typeof av === "string" || typeof bv === "string") {
        cmp = String(av ?? "").localeCompare(String(bv ?? ""));
      } else {
        // Null ratings sort last when ascending
        const an = av === null || av === undefined ? -1 : (av as number);
        const bn = bv === null || bv === undefined ? -1 : (bv as number);
        cmp = an - bn;
      }
      return sortDir === "asc" ? cmp : -cmp;
    });
  }, [tracks, search, sortField, sortDir, typeFilter, syncFilter, selectedDeviceId, syncedPaths, playlistTrackIds, losslessFilter]);

  // The lossless check's store listens for the app's lifetime; re-read the
  // tracks whenever a run or a delete changes verdicts.
  useEffect(() => {
    initLossless();
  }, [initLossless]);
  useEffect(() => {
    if (losslessReportVersion > 0) {
      fetchTracks(undefined, { silent: true });
      fetchStats();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [losslessReportVersion]);

  function toggleSort(field: SortField) {
    if (sortField === field) {
      setSortDir((d) => (d === "asc" ? "desc" : "asc"));
    } else {
      setSortField(field);
      setSortDir("asc");
    }
  }

  async function handleAddFolder() {
    if (!folderName.trim() || !folderPath.trim()) {
      setFolderSubmitted(true);
      return;
    }
    const name = folderName.trim();
    const pathVal = folderPath.trim();
    const type = contentType;
    await addLibraryFolder(name, pathVal, type);
    setShowAddFolder(false);
    setFolderName("");
    setFolderPath("");
    setFolderSubmitted(false);
    fetchFolders();
    setFoldersToScan([{ name, path: pathVal, contentType: type }]);
    setShowScanProgress(true);
  }

  async function handleRemoveFolder(id: number) {
    await removeLibraryFolder(id);
    await Promise.all([fetchFolders(), fetchTracks(), fetchStats()]);
  }

  function handleScan() {
    if (folders.length === 0) return;
    setFoldersToScan(null);
    setShowScanProgress(true);
  }

  useEffect(() => {
    if (pendingLibraryScan && folders.length > 0) {
      setPendingLibraryScan(false);
      handleScan();
    }
  }, [pendingLibraryScan, folders.length, setPendingLibraryScan]);

  async function handleClearCache() {
    const n = await clearContentHashes();
    setCacheCleared(n);
    setTimeout(() => setCacheCleared(null), 3000);
  }

  function handleScanClose() {
    setShowScanProgress(false);
    setFoldersToScan(null);
    fetchTracks();
    fetchStats();
    getBrokenPlaylists().then(setBrokenPlaylists).catch(console.error);
    getPlaylists().then(setPlaylists).catch(console.error);
  }

  async function handlePickFolder() {
    const result = await pickFolder();
    if (result) setFolderPath(result);
  }

  async function handlePickShadowPath() {
    const result = await pickFolder();
    if (result) setShadowPath(result);
  }

  const transcodableCodecConfigs = useMemo(
    () => getTranscodableCodecConfigs(codecConfigs, mpcAvailable),
    [codecConfigs, mpcAvailable]
  );

  // Opens the build modal and subscribes to progress events, tearing the
  // subscription down when the build reaches a terminal state (complete /
  // error / cancelled / paused) and refreshing the row badges.
  const startShadowBuildSubscription = useCallback(() => {
    setShowShadowBuild(true);
    setShadowBuildProgress(null);
    setShadowBuildLogs([]);

    const unsub = onShadowBuildProgress((p) => {
      setShadowBuildProgress(p);
      if (p.logMessage) {
        addShadowLog(p.logMessage, p.logLevel ?? "info");
      } else if (p.currentFile) {
        addShadowLog(`${buildPhaseVerb(p.phase)}: ${p.currentFile}`, "info");
      }
      if (
        p.status === "complete" ||
        p.status === "error" ||
        p.status === "cancelled" ||
        p.status === "paused"
      ) {
        shadowBuildUnsubRef.current?.();
        shadowBuildUnsubRef.current = null;
        getShadowLibraries().then(setShadowLibs).catch(console.error);
      }
    });
    shadowBuildUnsubRef.current = unsub;
  }, [addShadowLog]);

  async function handleCreateShadow() {
    if (!shadowName || !shadowPath || shadowCodecConfigId == null) {
      setShadowSubmitted(true);
      return;
    }
    setShadowSubmitted(false);
    setShowCreateShadow(false);

    // Subscribe before the call: shadow:create starts the build before it
    // returns, so waiting for the round-trip would drop the first log lines.
    startShadowBuildSubscription();

    // The main-process `safe()` wrapper reports failures as data ({ error })
    // rather than rejecting, so `catch` alone would let a rejected create show
    // a progress modal for a build that never started.
    const abandonBuildModal = () => {
      shadowBuildUnsubRef.current?.();
      shadowBuildUnsubRef.current = null;
      setShowShadowBuild(false);
      setShowCreateShadow(true); // let the user correct the form
    };

    let created: Awaited<ReturnType<typeof createShadowLibrary>>;
    try {
      created = await createShadowLibrary(
        shadowName,
        shadowPath,
        shadowCodecConfigId,
        shadowVbr,
        shadowPassthrough
      );
    } catch (err) {
      console.error("Shadow create error:", err);
      abandonBuildModal();
      toast.error(err instanceof Error ? err.message : "Could not create shadow library");
      return;
    }

    if (created && "error" in created) {
      abandonBuildModal();
      toast.error(created.error);
      return;
    }

    setShadowName("");
    setShadowPath("");
    setShadowCodecConfigId(null);
    setShadowVbr(false);
    setShadowPassthrough(false);
    getShadowLibraries().then(setShadowLibs).catch(console.error);
  }

  function openDeleteShadowModal(sl: ShadowLibrary) {
    setShadowDeleteModal({ id: sl.id, name: sl.name });
    setKeepFilesWhenDelete(false);
  }

  async function confirmDeleteShadow() {
    if (!shadowDeleteModal) return;
    await deleteShadowLibrary(shadowDeleteModal.id, keepFilesWhenDelete);
    setShadowDeleteModal(null);
    getShadowLibraries().then(setShadowLibs).catch(console.error);
  }

  function openPruneShadowModal(sl: ShadowLibrary) {
    setShadowMenuId(null);
    setShadowPruneModal({ id: sl.id, name: sl.name });
  }

  async function confirmPruneShadow() {
    if (!shadowPruneModal || pruning) return;
    setPruning(true);
    try {
      const result = await pruneShadowOrphans(shadowPruneModal.id);
      setShadowPruneModal(null);
      if (result.deleted === 0) {
        toast.success("Nothing to prune — every file belongs to your library.");
      } else {
        toast.success(
          `Removed ${result.deleted} orphaned file${result.deleted === 1 ? "" : "s"} (${formatSize(result.bytesFreed)} freed).`
        );
      }
      const libs = await getShadowLibraries();
      setShadowLibs(libs);
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : "Could not prune the shadow library"
      );
    } finally {
      setPruning(false);
    }
  }

  async function handleRebuildShadow(id: number) {
    startShadowBuildSubscription();
    try {
      await rebuildShadowLibrary(id);
    } catch (err) {
      console.error("Shadow rebuild error:", err);
    }
    getShadowLibraries().then(setShadowLibs).catch(console.error);
  }

  async function handleResumeShadow(id: number) {
    startShadowBuildSubscription();
    try {
      await resumeShadowBuild(id);
    } catch (err) {
      console.error("Shadow resume error:", err);
    }
    getShadowLibraries().then(setShadowLibs).catch(console.error);
  }

  // Rocksy asks for the rebuild; the panel runs it, so the user gets the
  // progress modal rather than a silent background job.
  useEffect(() => {
    if (pendingShadowRebuildId == null) return;
    const id = pendingShadowRebuildId;
    setPendingShadowRebuildId(null);
    handleRebuildShadow(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pendingShadowRebuildId, setPendingShadowRebuildId]);

  // "Pause Build" — stops the current build; the library is persisted as
  // paused and resumes automatically on next launch (or via the Resume button).
  function handlePauseShadowBuild() {
    cancelShadowBuild().catch(console.error);
  }

  const sortArrow = (field: SortField) =>
    sortField === field ? (sortDir === "asc" ? " ↑" : " ↓") : "";

  return (
    <div className="panel-content flex flex-col gap-3 h-full min-h-0 overflow-y-auto">
      {/* Top bar */}
      <div className="flex items-center gap-2">
        <Button variant="primary" size="sm" onClick={() => setShowAddFolder(true)}>
          + Add Folder
        </Button>
        <Button size="sm" onClick={handleScan} disabled={folders.length === 0}>
          ⟳ Scan Library
        </Button>
        <Button
          size="sm"
          onClick={() => setLosslessModalOpen(true)}
          disabled={folders.length === 0}
          title="Find lossless files converted from MP3/AAC, or upsampled hi-res"
          data-testid="lossless-open"
        >
          Check lossless…
        </Button>
        {losslessRunning && !losslessModalOpen && (
          <button
            type="button"
            className="w-40 text-center text-[11px] px-2 py-1 rounded-full border border-primary/30 bg-primary/10 text-primary tabular-nums truncate"
            onClick={() => setLosslessModalOpen(true)}
            title="Lossless check running — click to show"
            data-testid="lossless-chip"
          >
            Lossless check{" "}
            {losslessProgress && losslessProgress.total > 0
              ? `${losslessProgress.phase === "deep" ? "deep " : ""}${Math.round((losslessProgress.processed / losslessProgress.total) * 100)}%`
              : "…"}
          </button>
        )}
        <Button
          variant="danger"
          size="sm"
          className="ml-auto"
          onClick={handleClearCache}
          title="Clear scan cache (content hashes)"
        >
          Clear scan cache
        </Button>
        {cacheCleared !== null && (
          <span className="text-xs text-success">Cleared {cacheCleared} hash entries</span>
        )}
        <span className="text-xs text-muted-foreground">
          {stats ? `${stats.totalTracks.toLocaleString()} tracks` : ""}
        </span>
      </div>

      {/* Harmonic data — slim inline alert */}
      {harmonicKeyData && harmonicKeyData.totalCount > 0 && (
        <div className="flex items-center gap-2 px-2 py-1.5 rounded-md border border-border bg-muted/30 text-[11px]">
          <span className="text-primary shrink-0">♫</span>
          <span className="text-muted-foreground flex-1 min-w-0 truncate">
            <span className="font-medium text-foreground">
              {harmonicKeyData.keyedCount}/{harmonicKeyData.totalCount}
            </span>
            {" tracks have key data "}
            <span className="text-muted-foreground">
              ({harmonicKeyData.coveragePct}%)
            </span>
            {harmonicKeyData.bpmOnlyCount > 0 && (
              <span className="text-muted-foreground">
                {" · "}{harmonicKeyData.bpmOnlyCount} BPM-only
              </span>
            )}
            {harmonicKeyData.coveragePct < 100 && (
              <span className="text-muted-foreground">
                {" — with Analyze with Essentia.js on (Settings → Library), the next scan analyses the rest"}
              </span>
            )}
          </span>
          {openSettings && harmonicKeyData.coveragePct < 100 && (
            <Button variant="ghost" size="sm" onClick={openSettings}>
              Settings
            </Button>
          )}
        </div>
      )}

      {/* Rating conflicts banner */}
      {conflictCount > 0 && (
        <div className="flex items-center gap-2 px-2 py-1.5 rounded-md border border-warning/30 bg-warning/10 text-[11px]">
          <span className="text-warning shrink-0">⚠</span>
          <span className="text-warning flex-1 min-w-0">
            <span className="font-medium">{conflictCount}</span>
            {" rating conflict"}
            {conflictCount !== 1 ? "s" : ""}
            {" need resolution"}
          </span>
          <Button variant="ghost" size="sm" onClick={() => setConflictsModalOpen(true)}>
            Resolve →
          </Button>
        </div>
      )}

      {/* Broken playlists banner */}
      {brokenPlaylists.length > 0 && (
        <div className="flex items-center gap-2 px-2 py-1.5 rounded-md border border-warning/30 bg-warning/10 text-[11px]">
          <span className="text-warning shrink-0">⚠</span>
          <span className="text-warning flex-1 min-w-0">
            <span className="font-medium">{brokenPlaylists.length}</span>
            {" playlist"}
            {brokenPlaylists.length !== 1 ? "s have" : " has"}
            {" missing tracks"}
          </span>
          <Button variant="ghost" size="sm" onClick={() => setShowBrokenModal(true)}>
            Review →
          </Button>
        </div>
      )}

      {/* Folders + Shadow Libraries — compact side-by-side grid */}
      <div className="grid grid-cols-2 gap-2">
        {/* Library Folders */}
        <Card className="!p-2.5">
          <div className="flex items-center justify-between mb-1.5">
            <h3 className="text-[11px] font-semibold text-card-foreground">
              Library Folders
            </h3>
          </div>
          {folders.length === 0 ? (
            <p className="text-[11px] text-muted-foreground">
              No folders yet — add one above.
            </p>
          ) : (
            <div className="space-y-1">
              {folders.map((f) => (
                <div
                  key={f.id}
                  className="flex items-center gap-2 px-2 py-1.5 rounded-md hover:bg-muted/30 transition-colors group"
                >
                  <span className="text-xs text-primary shrink-0">📁</span>
                  <div className="flex-1 min-w-0">
                    <p className="text-xs font-medium text-foreground truncate leading-tight">
                      {f.name}
                    </p>
                    <p className="text-[10px] text-muted-foreground truncate leading-tight">
                      {f.path} · {f.contentType}
                    </p>
                  </div>
                  <Button
                    variant="ghost"
                    size="sm"
                    className="opacity-0 group-hover:opacity-100 transition-opacity !p-1"
                    onClick={() => handleRemoveFolder(f.id)}
                  >
                    ✕
                  </Button>
                </div>
              ))}
            </div>
          )}
        </Card>

        {/* Shadow Libraries */}
        <Card className="!p-2.5">
          <div className="flex items-center justify-between mb-1.5">
            <h3 className="text-[11px] font-semibold text-card-foreground flex items-center gap-1">
              Shadow Libraries
              <InfoTooltip text="A pre-transcoded copy of your library at a target codec and bitrate. Devices can sync directly from a shadow library instead of converting files in real time." />
            </h3>
            <Button
              variant="ghost"
              size="sm"
              className="!text-[10px] !py-0.5 !px-2"
              onClick={() => setShowCreateShadow(true)}
            >
              + Create
            </Button>
          </div>
          {shadowLibs.length === 0 ? (
            <p className="text-[11px] text-muted-foreground">
              No shadow libraries yet.
            </p>
          ) : (
            <div className="space-y-1">
              {shadowLibs.map((sl) => (
                <div
                  key={sl.id}
                  className="flex items-center gap-2 px-2 py-1.5 rounded-md hover:bg-muted/30 transition-colors group"
                >
                  <span className="text-xs text-primary shrink-0">◈</span>
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-1.5">
                      <p className="text-xs font-medium text-foreground truncate leading-tight">
                        {sl.name} ({formatShadowCodecAndBitrate(sl)})
                      </p>
                      <Badge
                        variant={
                          sl.codecConfigMissing
                            ? "destructive"
                            : sl.status === "ready"
                              ? "success"
                              : sl.status === "building" || sl.status === "paused"
                                ? "warning"
                                : sl.status === "error"
                                  ? "destructive"
                                  : "muted"
                        }
                        className="shrink-0 !text-[8px] !px-1 !py-0"
                      >
                        {sl.codecConfigMissing
                          ? "Broken"
                          : sl.status === "ready"
                            ? "Synced"
                            : sl.status === "building"
                              ? "Building"
                              : sl.status === "paused"
                                ? "Paused"
                                : sl.status.toUpperCase()}
                      </Badge>
                    </div>
                    <p className="text-[10px] text-muted-foreground truncate leading-tight">
                      {sl.path} · {sl.trackCount} tracks
                      {" · "}{formatShadowSize(sl.totalBytes)}
                      {sl.passthroughLossy && " · lossy files kept as-is"}
                    </p>
                    {sl.codecConfigMissing && (
                      <p className="text-[10px] text-destructive truncate leading-tight">
                        Codec configuration missing — delete and recreate at this folder to adopt its files.
                      </p>
                    )}
                  </div>
                  {/* Hover-reveal, but pinned visible while this row's menu is
                      open — otherwise moving the pointer to the menu hides it. */}
                  <div
                    className={`flex gap-0.5 transition-opacity ${
                      shadowMenuId === sl.id
                        ? "opacity-100"
                        : "opacity-0 group-hover:opacity-100"
                    }`}
                  >
                    {sl.status === "paused" && !sl.codecConfigMissing && (
                      <Button
                        variant="ghost"
                        size="sm"
                        className="!p-1"
                        onClick={() => handleResumeShadow(sl.id)}
                        title="Resume build"
                      >
                        ▶
                      </Button>
                    )}
                    {!sl.codecConfigMissing && (
                      <Button
                        variant="ghost"
                        size="sm"
                        className="!p-1"
                        onClick={() => handleRebuildShadow(sl.id)}
                        title="Rebuild"
                      >
                        ⟳
                      </Button>
                    )}
                    {!sl.codecConfigMissing && (
                      <div className="relative">
                        <Button
                          variant="ghost"
                          size="sm"
                          className="!p-1"
                          onClick={() =>
                            setShadowMenuId(shadowMenuId === sl.id ? null : sl.id)
                          }
                          title="More actions"
                          aria-haspopup="menu"
                          aria-expanded={shadowMenuId === sl.id}
                        >
                          ⚙
                        </Button>
                        {shadowMenuId === sl.id && (
                          <>
                            {/* Click-away catcher, behind the menu. */}
                            <div
                              className="fixed inset-0 z-40"
                              onClick={() => setShadowMenuId(null)}
                            />
                            <div
                              role="menu"
                              className="absolute right-0 top-full z-50 mt-1 min-w-[190px] rounded-md border border-border bg-popover p-1 shadow-lg"
                            >
                              <button
                                role="menuitem"
                                type="button"
                                className="w-full rounded px-2 py-1.5 text-left text-xs text-foreground hover:bg-muted"
                                onClick={() => openPruneShadowModal(sl)}
                              >
                                Prune orphan files…
                              </button>
                            </div>
                          </>
                        )}
                      </div>
                    )}
                    <Button
                      variant="ghost"
                      size="sm"
                      className="!p-1"
                      onClick={() => openDeleteShadowModal(sl)}
                      title="Delete"
                    >
                      ✕
                    </Button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </Card>
      </div>

      {/* Track list or empty state */}
      {folders.length === 0 && !loading ? (
        <EmptyState
          icon="📁"
          title="No library folders configured"
          description="Add a folder to start scanning your music collection"
          action={
            <Button variant="primary" size="sm" onClick={() => setShowAddFolder(true)}>
              + Add Folder
            </Button>
          }
        />
      ) : (
        <div className="flex-1 flex flex-col min-h-0 min-w-0">
        <Card title="Tracks" className="flex-1 flex flex-col min-h-[400px] min-w-0 overflow-hidden">
          <Input
            placeholder="Search by title, artist, or album…"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            className="mb-2"
          />

          {/* Filters */}
          <div className="flex flex-wrap items-center gap-2 mb-2 text-xs">
            <div className="flex items-center gap-2">
              <Label className="mb-0 shrink-0">Device:</Label>
              <Select
                options={[
                  { value: "", label: "None" },
                  ...(Array.isArray(devices) ? devices : []).map((d) => ({
                    value: String(d.id),
                    label: d.name,
                  })),
                ]}
                value={selectedDeviceId != null ? String(selectedDeviceId) : ""}
                onChange={(v) => setSelectedDeviceId(v ? Number(v) : null)}
                placeholder="None"
                className="w-32"
              />
            </div>
            <div className="flex items-center gap-2">
              <Label className="mb-0 shrink-0">Type:</Label>
              <Select
                options={[
                  { value: "all", label: "All" },
                  { value: "music", label: "Music" },
                  { value: "podcast", label: "Podcast" },
                  { value: "audiobook", label: "Audiobook" },
                ]}
                value={typeFilter}
                onChange={(v) => setTypeFilter(v)}
                className="w-24"
              />
            </div>
            <div className="flex items-center gap-2">
              <Label className="mb-0 shrink-0">On device:</Label>
              <Select
                options={[
                  { value: "all", label: "All" },
                  { value: "synced", label: "Synced" },
                  { value: "not_synced", label: "Not synced" },
                ]}
                value={syncFilter}
                onChange={(v) => setSyncFilter(v)}
                placeholder="All"
                className="w-24"
                disabled={selectedDeviceId == null}
              />
            </div>
            <div className="flex items-center gap-2">
              <Label className="mb-0 shrink-0">Playlist:</Label>
              <Select
                options={[
                  { value: "", label: "All" },
                  ...(Array.isArray(playlists) ? playlists : []).map((pl) => ({
                    value: String(pl.id),
                    label: `${pl.name} (${pl.trackCount})`,
                  })),
                ]}
                value={selectedPlaylistId != null ? String(selectedPlaylistId) : ""}
                onChange={(v) => setSelectedPlaylistId(v ? Number(v) : null)}
                placeholder="All"
                className="w-40"
                testId="playlist-filter"
              />
            </div>
            <div className="flex items-center gap-2">
              <Label className="mb-0 shrink-0">Lossless:</Label>
              <Select
                options={[
                  { value: "all", label: "All" },
                  { value: "flagged", label: "Any flag" },
                  { value: "lossy_strong", label: "Lossy-sourced (strong)" },
                  { value: "lossy", label: "Lossy-sourced" },
                  { value: "upsampled", label: "Upsampled" },
                  { value: "possibly_lossy", label: "Possibly lossy-sourced" },
                  { value: "genuine", label: "Genuine" },
                  { value: "ok", label: "Marked OK" },
                  { value: "unchecked", label: "Not checked" },
                ]}
                value={losslessFilter}
                onChange={(v) => setLosslessFilter(v)}
                className="w-44"
                testId="lossless-filter"
              />
            </div>
          </div>

          {/* Table with horizontal scroll — contained so list and scrollbar stay inside card */}
          <div ref={trackListContainerRef} className="flex-1 min-h-[100px] relative border border-border rounded-lg bg-card mt-1.5 overflow-hidden">
            <div className="absolute inset-0 overflow-auto">
            <div className="min-w-[900px]">
              {/* Header */}
              <TableHeader sticky className="theme-box">
                {columns.map((col) => (
                  <button
                    key={col.field}
                    className={`${col.width} shrink-0 text-left cursor-default hover:text-muted-foreground transition-colors`}
                    style={col.minW ? { minWidth: col.minW } : undefined}
                    onClick={() => toggleSort(col.field)}
                  >
                    {col.label}
                    {sortArrow(col.field)}
                  </button>
                ))}
                <span className="w-16 shrink-0 text-right min-w-[56px]">On device</span>
                <span className="w-16 shrink-0 text-right min-w-[56px]">Size</span>
              </TableHeader>

              {/* Rows */}
              {loading ? (
                <div className="flex items-center justify-center py-12">
                  <Spinner />
                </div>
              ) : filtered.length === 0 ? (
                <p className="text-center text-xs text-muted-foreground py-8">No tracks found</p>
              ) : (
                <List
                  height={Math.max(trackListHeight - 33, 100)}
                  itemCount={filtered.length}
                  itemSize={32}
                  width="100%"
                  className="scrollbar-thin"
                >
                  {({ index, style }) => {
                    const t = filtered[index];
                    return (
                      <div
                        style={style}
                        className={`group flex items-center gap-2 px-2 py-1.5 text-xs hover:bg-muted/30 border-b border-border transition-colors cursor-pointer ${
                          t.id === currentTrackId ? "bg-primary/10" : ""
                        }`}
                        title="Double-click to play"
                        onDoubleClick={() => {
                          const start = Math.max(0, index - 250);
                          playTrack(t, filtered.slice(start, start + 500));
                        }}
                      >
                        <span className="flex-[3] min-w-[120px] flex items-center gap-1.5 overflow-hidden">
                          <span className="shrink-0 opacity-0 group-hover:opacity-100 text-primary transition-opacity text-[10px] leading-none">▶</span>
                          <span className="truncate text-foreground">{t.title}</span>
                        </span>
                        <span className="flex-[2] min-w-[100px] truncate text-muted-foreground">{t.artist}</span>
                        <span className="flex-[2] min-w-[100px] truncate text-muted-foreground">{t.album}</span>
                        <span className="w-24 min-w-[80px] truncate text-muted-foreground">{t.genre}</span>
                        <span className="w-24 min-w-[90px] shrink-0">
                          <RatingStars
                            rating={t.rating}
                            fromDevice={t.ratingSourceDeviceId !== null}
                            onChange={(newRating) => {
                              setTrackRating(t.id, newRating).then(() => fetchTracks(undefined, { silent: true })).catch(console.error);
                            }}
                          />
                        </span>
                        <span className="w-16 min-w-[56px] text-muted-foreground tabular-nums">
                          {formatDuration(t.duration)}
                        </span>
                        <span className="w-14 min-w-[48px] text-muted-foreground text-xs">{t.codec}</span>
                        <span className="w-20 min-w-[64px] text-muted-foreground text-xs">
                          {formatBitrate(t.bitrate)}
                        </span>
                        <span className="w-12 min-w-[36px] text-muted-foreground text-xs">
                          {t.bitsPerSample ? `${t.bitsPerSample}-bit` : "—"}
                        </span>
                        <span className="w-16 min-w-[56px] text-muted-foreground text-xs capitalize">
                          {t.contentType || "—"}
                        </span>
                        <span className="w-20 min-w-[72px] shrink-0" data-testid="lossless-cell">
                          {t.losslessVerdict ? (
                            <LosslessBadge
                              verdict={t.losslessVerdict}
                              override={t.losslessOverride}
                              title={losslessTooltip(t.losslessVerdict, {
                                cutoffHz: t.losslessCutoffHz,
                                source: t.losslessSource,
                                confidence: t.losslessConfidence,
                                override: t.losslessOverride,
                              })}
                            />
                          ) : null}
                        </span>
                        <span className="w-16 min-w-[56px] text-right text-success">
                          {selectedDeviceId != null && syncedPaths.has(t.path) ? "✓" : "—"}
                        </span>
                        <span className="w-16 min-w-[56px] text-right text-muted-foreground text-xs tabular-nums">
                          {formatSize(t.fileSize)}
                        </span>
                      </div>
                    );
                  }}
                </List>
              )}
            </div>
            </div>
          </div>
        </Card>
        </div>
      )}

      <LosslessCheckModal
        onLibraryChanged={() => {
          fetchTracks(undefined, { silent: true });
          fetchStats();
        }}
        autoStart={pendingLosslessCheck}
        onAutoStartConsumed={() => setPendingLosslessCheck(null)}
      />

      {/* Add Folder Modal */}
      <Modal open={showAddFolder} onClose={() => { setShowAddFolder(false); setFolderSubmitted(false); }} title="Add Library Folder">
        <div className="space-y-4">
          <Input
            label="Name"
            value={folderName}
            onChange={(e) => setFolderName(e.target.value)}
            placeholder="My Music"
            hint={folderSubmitted && !folderName.trim() ? "Please enter a folder name" : undefined}
          />
          <div>
            <Label htmlFor="folder-path">Path</Label>
            <div className="flex gap-2">
              <input
                id="folder-path"
                className="flex-1 rounded-lg bg-muted/30 border border-border px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground outline-none focus:border-primary/50 transition-colors"
                value={folderPath}
                onChange={(e) => setFolderPath(e.target.value)}
                placeholder="/path/to/music"
              />
              <Button size="md" onClick={handlePickFolder}>
                Browse
              </Button>
            </div>
            {folderSubmitted && !folderPath.trim() && (
              <p className="mt-1 text-xs text-blue-500">Please enter a folder path</p>
            )}
          </div>
          <Select
            label="Content Type"
            tooltip="Determines how tracks in this folder are tagged. Music, Podcast, and Audiobook types are synced to separate folders on your device."
            value={contentType}
            onChange={(v) => setContentType(v)}
            options={[
              { value: "music", label: "Music" },
              { value: "podcast", label: "Podcasts" },
              { value: "audiobook", label: "Audiobooks" },
            ]}
          />
          <p className="text-xs text-muted-foreground">
            Supported formats: MP3, M4A, M4B, FLAC, WAV, AIFF, OGG, Opus
          </p>
          <div className="flex justify-end gap-2 pt-2">
            <Button onClick={() => { setShowAddFolder(false); setFolderSubmitted(false); }}>Cancel</Button>
            <Button
              variant="primary"
              onClick={handleAddFolder}
            >
              Add Folder
            </Button>
          </div>
        </div>
      </Modal>

      <ScanProgressModal
        open={showScanProgress}
        onClose={handleScanClose}
        folders={
          foldersToScan ??
          folders.map((f) => ({
            name: f.name,
            path: f.path,
            contentType: f.contentType,
          }))
        }
      />

      {/* Create Shadow Library Modal */}
      <Modal
        open={showCreateShadow}
        onClose={() => { setShowCreateShadow(false); setShadowSubmitted(false); }}
        title="Create Shadow Library"
      >
        <div className="space-y-4">
          <Input
            label="Name"
            value={shadowName}
            onChange={(e) => setShadowName(e.target.value)}
            placeholder="MP3 320k for iPod"
            hint={shadowSubmitted && !shadowName.trim() ? "Please enter a library name" : undefined}
          />
          <div>
            <Label htmlFor="shadow-path">Path</Label>
            <div className="flex gap-2">
              <input
                id="shadow-path"
                className="flex-1 rounded-lg bg-muted/30 border border-border px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground outline-none focus:border-primary/50 transition-colors"
                value={shadowPath}
                onChange={(e) => setShadowPath(e.target.value)}
                placeholder="/path/to/shadow/library"
              />
              <Button size="md" onClick={handlePickShadowPath}>
                Browse
              </Button>
            </div>
            {shadowSubmitted && !shadowPath.trim() && (
              <p className="mt-1 text-xs text-blue-500">Please enter a library path</p>
            )}
          </div>
          <Select
            testId="shadow-codec-select"
            label="Codec Configuration"
            tooltip="All tracks in the shadow library will be converted to this codec and bitrate, creating a pre-encoded mirror of your primary library."
            options={[
              { value: "", label: "Select a codec…" },
              ...transcodableCodecConfigs.map((cc) => ({
                value: String(cc.id),
                label: formatShadowCodecLabel(cc),
              })),
            ]}
            value={shadowCodecConfigId != null ? String(shadowCodecConfigId) : ""}
            onChange={(v) => {
              const id = v ? Number(v) : null;
              setShadowCodecConfigId(id);
              const cc = transcodableCodecConfigs.find((c) => c.id === id);
              if (!isVbrCapableCodec(cc?.codec_name)) setShadowVbr(false);
              if (!isLossyShadowCodec(cc?.codec_name)) setShadowPassthrough(false);
            }}
            placeholder="Select a codec…"
            hint={shadowSubmitted && shadowCodecConfigId == null ? "Please select a codec configuration" : undefined}
          />
          {isVbrCapableCodec(
            transcodableCodecConfigs.find((c) => c.id === shadowCodecConfigId)?.codec_name
          ) && (
            <label className="flex items-center gap-2 cursor-pointer text-sm text-foreground">
              <input
                type="checkbox"
                checked={shadowVbr}
                onChange={(e) => setShadowVbr(e.target.checked)}
                className="rounded border-border bg-muted/30 accent-primary focus:ring-primary/50"
              />
              <span className="flex items-center gap-1">
                Variable bitrate (VBR)
                <InfoTooltip text="Encode at a quality level derived from the chosen bitrate instead of a fixed bitrate. VBR usually gives better quality per file size." />
              </span>
            </label>
          )}
          {isLossyShadowCodec(
            transcodableCodecConfigs.find((c) => c.id === shadowCodecConfigId)?.codec_name
          ) && (
            <label className="flex items-center gap-2 cursor-pointer text-sm text-foreground">
              <input
                type="checkbox"
                data-testid="shadow-passthrough-lossy"
                checked={shadowPassthrough}
                onChange={(e) => setShadowPassthrough(e.target.checked)}
                className="rounded border-border bg-muted/30 accent-primary focus:ring-primary/50"
              />
              <span className="flex items-center gap-1">
                Don&apos;t re-encode files that are already lossy
                <InfoTooltip text="Lossy files (MP3, AAC…) are copied as they are instead of being decoded and encoded again, which would only lose quality. A file is copied only when it is in this library's codec (or is an MP3, which every player plays) and its bitrate is no higher than this library's. With VBR or a quality setting (Musepack), only files already in this codec are copied. Everything else is converted as usual. This can only be chosen when the library is created." />
              </span>
            </label>
          )}
          <div className="flex justify-end gap-2 pt-2">
            <Button onClick={() => { setShowCreateShadow(false); setShadowSubmitted(false); }}>Cancel</Button>
            <Button
              variant="primary"
              onClick={handleCreateShadow}
            >
              Create & Build
            </Button>
          </div>
        </div>
      </Modal>

      {/* Prune orphan files confirmation — this deletes files, so it gates. */}
      <Modal
        open={shadowPruneModal !== null}
        onClose={() => !pruning && setShadowPruneModal(null)}
        title="Prune orphan files?"
        className="max-w-sm"
      >
        <div className="flex flex-col gap-5">
          <p className="text-sm text-muted-foreground leading-relaxed">
            Delete files in{" "}
            <span className="font-medium text-foreground">
              {shadowPruneModal?.name ?? ""}
            </span>{" "}
            that your library no longer has — the leftovers of albums you
            renamed or deleted. A shadow library is meant to mirror your library
            exactly, so nothing you still own is touched.
          </p>
          <p className="text-xs text-muted-foreground leading-relaxed">
            Album artwork is kept for albums that still exist. Files are deleted
            from disk and cannot be recovered from the app; anything removed by
            mistake is re-created by a rebuild.
          </p>
          <div className="flex justify-end gap-2 pt-2">
            <Button
              onClick={() => setShadowPruneModal(null)}
              disabled={pruning}
            >
              Cancel
            </Button>
            <Button
              variant="danger"
              onClick={confirmPruneShadow}
              disabled={pruning}
            >
              {pruning ? "Pruning…" : "Prune files"}
            </Button>
          </div>
        </div>
      </Modal>

      {/* Delete Shadow Library confirmation */}
      <Modal
        open={shadowDeleteModal !== null}
        onClose={() => setShadowDeleteModal(null)}
        title="Delete shadow library?"
        className="max-w-sm"
      >
        <div className="flex flex-col gap-5">
          <p className="text-sm text-muted-foreground leading-relaxed">
            Remove{" "}
            <span className="font-medium text-foreground">
              {shadowDeleteModal?.name ?? ""}
            </span>{" "}
            from the app. You can keep the converted files on disk or delete them.
          </p>
          <label className="flex items-center gap-2 cursor-pointer text-sm text-muted-foreground">
            <input
              type="checkbox"
              checked={keepFilesWhenDelete}
              onChange={(e) => setKeepFilesWhenDelete(e.target.checked)}
              className="rounded border-border bg-muted/30 accent-primary focus:ring-primary/50"
            />
            Keep files on disk
          </label>
          <div className="flex justify-end gap-2">
            <Button variant="ghost" onClick={() => setShadowDeleteModal(null)}>
              Cancel
            </Button>
            <Button
              variant="danger"
              onClick={() => {
                confirmDeleteShadow();
              }}
            >
              Delete
            </Button>
          </div>
        </div>
      </Modal>

      <MpcUnavailableModal
        open={showMpcModal}
        onClose={() => setShowMpcModal(false)}
        onDontRemind={async () => {
          await setMpcRemindDisabled(true).catch(console.error);
          setMpcRemindDisabledState(true);
        }}
      />

      {/* Shadow Build Progress Modal: − minimizes (build continues in background), listener stays active */}
      <Modal
        open={showShadowBuild}
        closeIcon="−"
        onClose={() => {
          setShowShadowBuild(false);
          if (
            shadowBuildProgress?.status !== "building"
          ) {
            shadowBuildUnsubRef.current?.();
            shadowBuildUnsubRef.current = null;
          }
        }}
        title="Building Shadow Library"
        className="max-w-xl"
      >
        <div className="flex flex-col gap-4">
          {shadowBuildProgress?.status === "building" && (
            <p className="text-xs text-muted-foreground">
              {BUILD_PHASE_STEP[shadowBuildProgress.phase ?? "convert"]}
            </p>
          )}
          <ProgressBar
            value={
              shadowBuildProgress && shadowBuildProgress.total > 0
                ? Math.round(
                    (shadowBuildProgress.processed / shadowBuildProgress.total) *
                      100
                  )
                : 0
            }
            showPercent
            variant={
              shadowBuildProgress?.status === "complete"
                ? "success"
                : shadowBuildProgress?.status === "error"
                ? "error"
                : "default"
            }
          />
          <div className="flex items-center justify-between text-xs text-muted-foreground">
            <span className="truncate max-w-[60%]">
              {shadowBuildProgress?.status === "error"
                ? "Build failed"
                : shadowBuildProgress?.currentFile
                  ? `${buildPhaseVerb(shadowBuildProgress.phase)}: ${
                      shadowBuildProgress.currentFile
                    }`
                  : "Preparing…"}
            </span>
            <span className="tabular-nums shrink-0">
              {shadowBuildProgress
                ? `${shadowBuildProgress.processed}/${shadowBuildProgress.total}`
                : "—"}
            </span>
          </div>

          {/* Scrolling log */}
          <div
            ref={shadowLogRef}
            className="h-48 overflow-y-auto rounded-lg border border-border bg-muted/30 p-3 text-xs font-mono"
          >
            {shadowBuildLogs.length === 0 && (
              <p className="text-muted-foreground">Waiting for files…</p>
            )}
            {shadowBuildLogs.map((entry, i) => {
              const color =
                entry.level === "success" ? "text-success"
                : entry.level === "error" ? "text-destructive"
                : entry.level === "skip" ? "text-warning"
                : "text-muted-foreground";
              const icon =
                entry.level === "success" ? "▶"
                : entry.level === "error" ? "✕"
                : entry.level === "skip" ? "◐"
                : "…";
              return (
                <div key={i} className={`flex items-start gap-2 py-0.5 ${color}`}>
                  <span className="shrink-0 w-4 flex justify-center">{icon}</span>
                  <span className="truncate text-muted-foreground">{entry.message}</span>
                </div>
              );
            })}
          </div>

          {shadowBuildProgress?.status === "complete" && (
            <p className="text-center text-sm text-success">
              Build complete — {shadowBuildProgress.processed} tracks processed
            </p>
          )}
          {shadowBuildProgress?.status === "cancelled" && (
            <p className="text-center text-sm text-warning">Build cancelled</p>
          )}
          {shadowBuildProgress?.status === "error" && (
            <p className="text-center text-sm text-destructive">Build failed</p>
          )}
          <div className="flex justify-between items-center pt-1">
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                const text = shadowBuildLogs
                  .map((e) => `[${(e.level ?? "info").toUpperCase()}] ${e.message}`)
                  .join("\n");
                navigator.clipboard.writeText(text).catch(console.error);
              }}
              disabled={shadowBuildLogs.length === 0}
            >
              Copy Logs
            </Button>
            <div className="flex gap-2">
              {shadowBuildProgress?.status === "building" ? (
                <Button variant="danger" size="sm" onClick={handlePauseShadowBuild}>
                  Pause Build
                </Button>
              ) : (
                <Button onClick={() => setShowShadowBuild(false)}>Close</Button>
              )}
            </div>
          </div>
        </div>
      </Modal>

      <RatingConflictsModal
        open={conflictsModalOpen}
        onClose={() => {
          setConflictsModalOpen(false);
          getRatingConflicts().then((rows) => setConflictCount(rows.length)).catch(console.error);
        }}
      />

      {/* Broken playlists fix modal */}
      <Modal
        open={showBrokenModal}
        onClose={() => setShowBrokenModal(false)}
        title="Playlists with missing tracks"
        className="max-w-lg"
      >
        <div className="flex flex-col gap-3">
          <p className="text-xs text-muted-foreground">
            These playlists reference tracks that have been removed from your library. Repair removes the missing entries; Rebuild re-resolves tracks from rules (smart playlists only).
          </p>
          <div className="space-y-1 max-h-64 overflow-y-auto">
            {brokenPlaylists.map((pl) => (
              <div key={pl.id} className="flex items-center gap-2 px-2 py-2 rounded-md border border-border bg-muted/20">
                <div className="flex-1 min-w-0">
                  <p className="text-xs font-medium text-foreground truncate">{pl.name}</p>
                  <p className="text-[10px] text-muted-foreground">
                    {pl.missingCount} missing · {pl.totalCount - pl.missingCount} remaining · {pl.typeName}
                  </p>
                </div>
                <div className="flex gap-1 shrink-0">
                  <Button
                    variant="ghost"
                    size="sm"
                    className="!text-[10px] !py-0.5 !px-2"
                    onClick={() => {
                      repairPlaylist(pl.id)
                        .then(() => getBrokenPlaylists().then(setBrokenPlaylists).catch(console.error))
                        .then(() => getPlaylists().then(setPlaylists).catch(console.error))
                        .catch(console.error);
                    }}
                  >
                    Repair
                  </Button>
                  {pl.typeName === "smart" && (
                    <Button
                      variant="ghost"
                      size="sm"
                      className="!text-[10px] !py-0.5 !px-2"
                      onClick={() => {
                        rebuildPlaylist(pl.id)
                          .then(() => getBrokenPlaylists().then(setBrokenPlaylists).catch(console.error))
                          .then(() => getPlaylists().then(setPlaylists).catch(console.error))
                          .catch(console.error);
                      }}
                    >
                      Rebuild
                    </Button>
                  )}
                  <Button
                    variant="ghost"
                    size="sm"
                    className="!text-[10px] !py-0.5 !px-2 text-destructive hover:text-destructive"
                    onClick={() => {
                      deletePlaylist(pl.id)
                        .then(() => getBrokenPlaylists().then(setBrokenPlaylists).catch(console.error))
                        .then(() => getPlaylists().then(setPlaylists).catch(console.error))
                        .catch(console.error);
                    }}
                  >
                    Delete
                  </Button>
                </div>
              </div>
            ))}
          </div>
          {brokenPlaylists.length === 0 && (
            <p className="text-center text-xs text-success py-2">All playlists are healthy!</p>
          )}
          <div className="flex justify-end pt-1">
            <Button onClick={() => setShowBrokenModal(false)}>Close</Button>
          </div>
        </div>
      </Modal>
    </div>
  );
}
