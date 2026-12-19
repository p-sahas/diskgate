import { useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowUp,
  ChevronRight,
  ExternalLink,
  File,
  Folder,
  Trash2,
} from "lucide-react";
import type {
  DriveInfo,
  FolderEntry,
  FolderListing,
  LargestFileEntry,
  ScanAnalytics,
  ScanProgress,
  ScanSummary,
  SnapshotDiffResult,
  SnapshotSummary,
  StagedItem,
} from "../types/diskgate";
import {
  formatBytes,
  formatDuration,
  formatIsoTimestamp,
  formatNumber,
  formatUnixSeconds,
} from "../lib/format";
import {
  clearShiftTextSelection,
  computeRangeIndices,
  getSelectionSummary,
  shouldIgnoreRowClick,
} from "../lib/selection";
import {
  compareSnapshotWithCurrent,
  compareTwoSnapshots,
  deleteScanSnapshot,
  extractErrorMessage,
  getScanAnalytics,
  listScanSnapshots,
  revealInExplorer,
  saveScanSnapshot,
} from "../lib/tauri";
import { ContextMenu, type ContextMenuAction } from "./ContextMenu";
import { TreemapChart } from "./TreemapChart";
import { TriStateCheckbox } from "./TriStateCheckbox";

type ExplorerSubTab = "folders" | "largest" | "analytics" | "snapshots";
type SortField = "size" | "name" | "files";

interface StorageExplorerProps {
  isActive: boolean;
  drives: DriveInfo[];
  isScanning: boolean;
  progress: ScanProgress | null;
  scanSummary: ScanSummary | null;
  currentListing: FolderListing | null;
  scanError: string | null;
  stagedPaths: Set<string>;
  stagedCount: number;
  stagedBytes: number;
  onScanPath: (path: string) => void;
  onRefreshFolder: (path: string) => void;
  onCancelScan: () => void;
  onPickFolder: () => Promise<void>;
  onNavigateFolder: (path: string) => void;
  onToggleStage: (item: StagedItem) => void;
  onStageMany: (items: StagedItem[]) => void;
  onUnstageMany: (paths: string[]) => void;
  onClearStaged: () => void;
  onRequestDeleteItem: (item: StagedItem) => void;
  onOpenConfirmModal: () => void;
  onRequestLockItem?: (item: StagedItem) => void;
  onOpenLockedContainer?: (path: string) => void;
}

export function StorageExplorer({
  isActive,
  drives,
  isScanning,
  progress,
  scanSummary,
  currentListing,
  scanError,
  stagedPaths,
  stagedCount,
  stagedBytes,
  onScanPath,
  onRefreshFolder,
  onCancelScan,
  onPickFolder,
  onNavigateFolder,
  onToggleStage,
  onStageMany,
  onUnstageMany,
  onClearStaged,
  onRequestDeleteItem,
  onOpenConfirmModal,
  onRequestLockItem,
  onOpenLockedContainer,
}: StorageExplorerProps) {
  const [subTab, setSubTab] = useState<ExplorerSubTab>("folders");
  const [selectedDrive, setSelectedDrive] = useState<string>("");
  const [sortField, setSortField] = useState<SortField>("size");
  const [sortDesc, setSortDesc] = useState<boolean>(true);
  const [filterText, setFilterText] = useState<string>("");
  const [analytics, setAnalytics] = useState<ScanAnalytics | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [snapshots, setSnapshots] = useState<SnapshotSummary[]>([]);
  const [snapshotLabel, setSnapshotLabel] = useState<string>("");
  const [savingSnapshot, setSavingSnapshot] = useState<boolean>(false);
  const [loadingSnapshots, setLoadingSnapshots] = useState<boolean>(false);
  const [snapshotDiff, setSnapshotDiff] = useState<SnapshotDiffResult | null>(
    null
  );
  const [compareBaselineId, setCompareBaselineId] = useState<string>("");
  const [confirmDeleteSnapId, setConfirmDeleteSnapId] = useState<string | null>(
    null
  );
  const [menuState, setMenuState] = useState<{
    x: number;
    y: number;
    item: StagedItem;
    isProtected: boolean;
  } | null>(null);
  const lastFolderAnchorRef = useRef<number | null>(null);
  const lastLargestAnchorRef = useRef<number | null>(null);

  useEffect(() => {
    lastFolderAnchorRef.current = null;
    lastLargestAnchorRef.current = null;
  }, [currentListing?.current_path, subTab, filterText, sortField, sortDesc]);

  useEffect(() => {
    if (!selectedDrive && drives.length > 0) {
      setSelectedDrive(drives[0].mount_point);
    }
  }, [drives, selectedDrive]);

  useEffect(() => {
    if (scanSummary?.root_path) {
      const matched = drives.find(
        (d) =>
          d.mount_point.toLowerCase() === scanSummary.root_path.toLowerCase()
      );
      if (matched) {
        setSelectedDrive(matched.mount_point);
      }
    }
  }, [scanSummary?.root_path, drives]);

  useEffect(() => {
    if (!scanSummary || subTab !== "analytics") return;
    let active = true;
    void getScanAnalytics(currentListing?.current_path)
      .then((res) => {
        if (active) setAnalytics(res);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [scanSummary, subTab, currentListing?.current_path]);

  const loadSnapshots = async () => {
    setLoadingSnapshots(true);
    try {
      const list = await listScanSnapshots();
      setSnapshots(list);
    } catch (err) {
      setActionError(extractErrorMessage(err));
    } finally {
      setLoadingSnapshots(false);
    }
  };

  useEffect(() => {
    if (subTab === "snapshots") {
      void loadSnapshots();
    }
  }, [subTab]);

  const handleSaveSnapshot = async () => {
    setSavingSnapshot(true);
    setActionError(null);
    try {
      await saveScanSnapshot(snapshotLabel);
      setSnapshotLabel("");
      await loadSnapshots();
    } catch (err) {
      setActionError(extractErrorMessage(err));
    } finally {
      setSavingSnapshot(false);
    }
  };

  const handleCompareWithCurrent = async (snapshotId: string) => {
    setActionError(null);
    try {
      const diff = await compareSnapshotWithCurrent(snapshotId);
      setSnapshotDiff(diff);
    } catch (err) {
      setActionError(extractErrorMessage(err));
    }
  };

  const handleCompareTwoSnapshots = async (
    olderId: string,
    newerId: string
  ) => {
    setActionError(null);
    try {
      const diff = await compareTwoSnapshots(olderId, newerId);
      setSnapshotDiff(diff);
    } catch (err) {
      setActionError(extractErrorMessage(err));
    }
  };

  const handleDeleteSnapshot = async (snapshotId: string) => {
    setActionError(null);
    try {
      await deleteScanSnapshot(snapshotId);
      setConfirmDeleteSnapId(null);
      await loadSnapshots();
    } catch (err) {
      setActionError(extractErrorMessage(err));
    }
  };

  const sortedEntries = useMemo(() => {
    const entries = currentListing?.entries ?? [];
    const q = filterText.trim().toLowerCase();
    const filtered = q
      ? entries.filter((e) => e.name.toLowerCase().includes(q))
      : entries;

    return [...filtered].sort((a, b) => {
      let cmp = 0;
      if (sortField === "size") {
        cmp = a.size - b.size;
      } else if (sortField === "files") {
        cmp = a.file_count - b.file_count;
      } else {
        cmp = a.name.toLowerCase().localeCompare(b.name.toLowerCase());
      }
      return sortDesc ? -cmp : cmp;
    });
  }, [currentListing, filterText, sortField, sortDesc]);

  const filteredLargest = useMemo(() => {
    const files = scanSummary?.largest_files ?? [];
    const q = filterText.trim().toLowerCase();
    return q
      ? files.filter(
          (f) =>
            f.name.toLowerCase().includes(q) ||
            f.path.toLowerCase().includes(q)
        )
      : files;
  }, [scanSummary, filterText]);

  const toggleSort = (field: SortField) => {
    if (sortField === field) {
      setSortDesc((prev) => !prev);
    } else {
      setSortField(field);
      setSortDesc(field !== "name");
    }
  };

  const handleReveal = async (targetPath: string) => {
    setActionError(null);
    try {
      await revealInExplorer(targetPath);
    } catch (err) {
      setActionError(extractErrorMessage(err));
    }
  };

  const folderEntryToStaged = (entry: FolderEntry): StagedItem => ({
    path: entry.path,
    name: entry.name,
    size: entry.size,
    is_dir: entry.is_dir,
    source: "storage_explorer",
    is_git_repo: entry.is_git_repo,
  });

  const largestFileToStaged = (file: LargestFileEntry): StagedItem => ({
    path: file.path,
    name: file.name,
    size: file.size,
    is_dir: false,
    source: "largest_files",
    is_git_repo: file.is_git_repo,
  });

  const folderSelection = useMemo(
    () =>
      getSelectionSummary(
        sortedEntries,
        (e) => !e.is_protected,
        (e) => stagedPaths.has(e.path)
      ),
    [sortedEntries, stagedPaths]
  );

  const largestSelection = useMemo(
    () =>
      getSelectionSummary(
        filteredLargest,
        (f) => !f.is_protected,
        (f) => stagedPaths.has(f.path)
      ),
    [filteredLargest, stagedPaths]
  );

  const handleToggleAllFolders = () => {
    const eligible = sortedEntries.filter((e) => !e.is_protected);
    if (eligible.length === 0) return;
    if (folderSelection.allSelected) {
      onUnstageMany(eligible.map((e) => e.path));
    } else {
      onStageMany(eligible.map(folderEntryToStaged));
    }
  };

  const handleToggleAllLargest = () => {
    const eligible = filteredLargest.filter((f) => !f.is_protected);
    if (eligible.length === 0) return;
    if (largestSelection.allSelected) {
      onUnstageMany(eligible.map((f) => f.path));
    } else {
      onStageMany(eligible.map(largestFileToStaged));
    }
  };

  const handleSelectFolderRow = (
    index: number,
    entry: FolderEntry,
    shiftKey: boolean
  ) => {
    if (entry.is_protected) return;
    clearShiftTextSelection(shiftKey);
    const anchor = lastFolderAnchorRef.current;
    if (shiftKey && anchor !== null) {
      const [start, end] = computeRangeIndices(anchor, index);
      const range = sortedEntries
        .slice(start, end + 1)
        .filter((e) => !e.is_protected);
      const shouldStage = !stagedPaths.has(entry.path);
      if (shouldStage) {
        onStageMany(range.map(folderEntryToStaged));
      } else {
        onUnstageMany(range.map((e) => e.path));
      }
    } else {
      onToggleStage(folderEntryToStaged(entry));
    }
    lastFolderAnchorRef.current = index;
  };

  const handleSelectLargestRow = (
    index: number,
    file: LargestFileEntry,
    shiftKey: boolean
  ) => {
    if (file.is_protected) return;
    clearShiftTextSelection(shiftKey);
    const anchor = lastLargestAnchorRef.current;
    if (shiftKey && anchor !== null) {
      const [start, end] = computeRangeIndices(anchor, index);
      const range = filteredLargest
        .slice(start, end + 1)
        .filter((f) => !f.is_protected);
      const shouldStage = !stagedPaths.has(file.path);
      if (shouldStage) {
        onStageMany(range.map(largestFileToStaged));
      } else {
        onUnstageMany(range.map((f) => f.path));
      }
    } else {
      onToggleStage(largestFileToStaged(file));
    }
    lastLargestAnchorRef.current = index;
  };

  const activeSelection =
    subTab === "folders" ? folderSelection : largestSelection;
  const effectiveDrive = selectedDrive || drives[0]?.mount_point || "C:\\";

  useEffect(() => {
    if (!isActive || (subTab !== "folders" && subTab !== "largest")) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.key.toLowerCase() !== "a") return;
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.isContentEditable)
      ) {
        return;
      }
      if (subTab === "folders") {
        const eligible = sortedEntries.filter((it) => !it.is_protected);
        if (eligible.length === 0) return;
        e.preventDefault();
        onStageMany(eligible.map(folderEntryToStaged));
      } else {
        const eligible = filteredLargest.filter((it) => !it.is_protected);
        if (eligible.length === 0) return;
        e.preventDefault();
        onStageMany(eligible.map(largestFileToStaged));
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isActive, subTab, sortedEntries, filteredLargest, onStageMany]);

  return (
    <div className="space-y-4">
      {/* Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2.5 rounded-lg border border-zinc-800/90 bg-zinc-900/30 p-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <select
            value={effectiveDrive}
            onChange={(e) => setSelectedDrive(e.target.value)}
            disabled={isScanning}
            className="h-9 rounded-md border border-zinc-800 bg-[#0b0b0d] px-3 text-[13px] text-zinc-200 focus:border-zinc-600 focus:outline-none"
          >
            {drives.map((d) => (
              <option key={d.mount_point} value={d.mount_point}>
                {d.mount_point} {d.name} ({formatBytes(d.used_bytes)} used)
              </option>
            ))}
          </select>

          {!isScanning ? (
            <button
              type="button"
              onClick={() => onScanPath(effectiveDrive)}
              className="h-9 rounded-md bg-zinc-100 px-4 text-[13px] font-semibold text-zinc-950 hover:bg-white"
            >
              Scan
            </button>
          ) : (
            <button
              type="button"
              onClick={onCancelScan}
              className="h-9 rounded-md bg-rose-600 px-4 text-[13px] font-semibold text-white hover:bg-rose-500"
            >
              Cancel
            </button>
          )}

          <button
            type="button"
            onClick={() => void onPickFolder()}
            disabled={isScanning}
            className="h-9 rounded-md border border-zinc-700 bg-zinc-900 px-3.5 text-[13px] font-medium text-zinc-200 hover:bg-zinc-800 disabled:opacity-40"
          >
            Browse…
          </button>

          {!isScanning && scanSummary?.root_path && (
            <button
              type="button"
              onClick={() =>
                onRefreshFolder(
                  currentListing?.current_path ?? scanSummary.root_path
                )
              }
              title="Refresh current folder (or full rescan via Scan)"
              className="h-9 rounded-md border border-zinc-700 bg-zinc-900 px-3.5 text-[13px] font-medium text-zinc-200 hover:bg-zinc-800"
            >
              Refresh
            </button>
          )}

          <button
            type="button"
            onClick={onOpenConfirmModal}
            disabled={stagedCount === 0}
            className="inline-flex h-9 items-center gap-1.5 rounded-md bg-rose-600 px-3.5 text-[13px] font-semibold text-white hover:bg-rose-500 disabled:border disabled:border-zinc-800 disabled:bg-zinc-900 disabled:text-zinc-600"
          >
            <Trash2 className="h-4 w-4" />
            {stagedCount > 0 ? `Delete (${stagedCount})…` : "Delete"}
          </button>
        </div>

        <input
          type="text"
          value={filterText}
          onChange={(e) => setFilterText(e.target.value)}
          placeholder="Filter items…"
          className="h-9 w-52 rounded-md border border-zinc-800 bg-[#0b0b0d] px-3 text-[13px] text-zinc-100 placeholder:text-zinc-600 focus:border-zinc-600 focus:outline-none"
        />
      </div>

      {/* Live Progress */}
      {isScanning && (
        <div className="rounded-lg border border-zinc-800 bg-zinc-900/50 px-4 py-3 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="font-medium text-zinc-200">
              Scanning{" "}
              <span className="font-mono text-zinc-400">
                {progress?.root_path ?? effectiveDrive}
              </span>
            </span>
            <div className="flex items-center gap-4 font-mono text-zinc-400 tabular-nums">
              <span>{formatNumber(progress?.files_scanned ?? 0)} files</span>
              <span>{formatNumber(progress?.dirs_scanned ?? 0)} dirs</span>
              <span>{formatBytes(progress?.bytes_scanned ?? 0)}</span>
              <span>{formatDuration(progress?.elapsed_ms ?? 0)}</span>
            </div>
          </div>
          {progress?.current_path && (
            <div className="mt-1.5 truncate font-mono text-[11px] text-zinc-500">
              {progress.current_path}
            </div>
          )}
        </div>
      )}

      {(scanError || actionError) && (
        <div className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-3.5 py-2.5 text-xs text-rose-200">
          {scanError ?? actionError}
        </div>
      )}

      {/* Metrics Strip */}
      {scanSummary && (
        <div className="flex flex-wrap items-center gap-6 rounded-lg border border-zinc-800/80 bg-zinc-900/20 px-4 py-2.5 text-xs text-zinc-400 tabular-nums">
          <span>
            Size{" "}
            <strong className="font-mono font-medium text-zinc-100">
              {formatBytes(scanSummary.total_bytes)}
            </strong>
          </span>
          <span>
            Files{" "}
            <strong className="font-mono font-medium text-zinc-100">
              {formatNumber(scanSummary.total_files)}
            </strong>
          </span>
          <span>
            Dirs{" "}
            <strong className="font-mono font-medium text-zinc-100">
              {formatNumber(scanSummary.total_dirs)}
            </strong>
          </span>
          <span>
            Skipped{" "}
            <strong className="font-mono font-medium text-zinc-300">
              {formatNumber(scanSummary.skipped_entries)}
            </strong>
          </span>
          <span>
            Time{" "}
            <strong className="font-mono font-medium text-zinc-200">
              {formatDuration(scanSummary.duration_ms)}
            </strong>
          </span>
        </div>
      )}

      {/* Content */}
      {scanSummary ? (
        <div className="overflow-hidden rounded-lg border border-zinc-800/90 bg-zinc-900/20">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-800/90 bg-[#111113] px-3 py-2">
            <div className="flex items-center gap-1">
              {(
                [
                  { id: "folders", label: "Folders" },
                  {
                    id: "largest",
                    label: `Largest 100 (${scanSummary.largest_files.length})`,
                  },
                  { id: "analytics", label: "Map & Stats" },
                  { id: "snapshots", label: "Snapshots" },
                ] as const
              ).map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setSubTab(tab.id)}
                  className={`rounded px-2.5 py-1 text-xs font-medium transition-colors ${
                    subTab === tab.id
                      ? "bg-zinc-800 text-zinc-100"
                      : "text-zinc-400 hover:text-zinc-200"
                  }`}
                >
                  {tab.label}
                </button>
              ))}
            </div>

            {(subTab === "folders" || subTab === "analytics") && currentListing && (
              <div className="flex items-center gap-1 overflow-x-auto text-xs">
                {currentListing.parent_path && (
                  <button
                    type="button"
                    onClick={() =>
                      onNavigateFolder(currentListing.parent_path!)
                    }
                    className="inline-flex items-center gap-1 rounded border border-zinc-800 bg-zinc-900 px-2 py-0.5 text-zinc-300 hover:bg-zinc-800"
                  >
                    <ArrowUp className="h-3 w-3" />
                    Up
                  </button>
                )}
                {currentListing.breadcrumbs.map((bc, idx) => (
                  <div key={bc.path} className="flex items-center gap-1">
                    {idx > 0 && (
                      <ChevronRight className="h-3 w-3 text-zinc-600" />
                    )}
                    <button
                      type="button"
                      onClick={() => onNavigateFolder(bc.path)}
                      className={`rounded px-1.5 py-0.5 font-mono text-[11px] ${
                        idx === currentListing.breadcrumbs.length - 1
                          ? "bg-zinc-800 text-zinc-100"
                          : "text-zinc-400 hover:bg-zinc-800/60 hover:text-zinc-200"
                      }`}
                    >
                      {bc.name}
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>

          {(subTab === "folders" || subTab === "largest") &&
            (activeSelection.selectedCount > 0 || stagedCount > 0) && (
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-800/90 bg-zinc-900/50 px-3.5 py-2 text-xs">
                <div className="flex flex-wrap items-center gap-2 text-zinc-300 tabular-nums">
                  <span className="font-medium text-zinc-100">
                    {activeSelection.selectedCount} selected here
                  </span>
                  {stagedCount > activeSelection.selectedCount && (
                    <span className="text-zinc-400">
                      · {stagedCount} total queued ({formatBytes(stagedBytes)})
                    </span>
                  )}
                  <span className="text-zinc-500">· Shift+Click for range</span>
                </div>

                <div className="flex flex-wrap items-center gap-1.5">
                  {activeSelection.selectableCount > 0 && (
                    <button
                      type="button"
                      onClick={
                        subTab === "folders"
                          ? handleToggleAllFolders
                          : handleToggleAllLargest
                      }
                      className="rounded border border-zinc-700 bg-zinc-900 px-2.5 py-1 text-xs font-medium text-zinc-200 hover:bg-zinc-800"
                    >
                      {activeSelection.allSelected
                        ? "Deselect View"
                        : `Select All (${activeSelection.selectableCount})`}
                    </button>
                  )}
                  {stagedCount > 0 && (
                    <>
                      <button
                        type="button"
                        onClick={onClearStaged}
                        className="rounded border border-zinc-800 bg-zinc-900 px-2.5 py-1 text-xs font-medium text-zinc-400 hover:bg-zinc-800 hover:text-zinc-200"
                      >
                        Clear All
                      </button>
                      <button
                        type="button"
                        onClick={onOpenConfirmModal}
                        className="inline-flex items-center gap-1 rounded bg-rose-600 px-3 py-1 text-xs font-semibold text-white hover:bg-rose-500"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                        Delete ({stagedCount})…
                      </button>
                    </>
                  )}
                </div>
              </div>
            )}

          {subTab === "folders" ? (
            <div className="overflow-x-auto">
              <table className="w-full border-collapse text-left text-[13px]">
                <thead>
                  <tr className="border-b border-zinc-800/90 bg-[#0b0b0d] text-[11px] font-medium text-zinc-500">
                    <th className="w-10 px-3 py-2 text-center">
                      <TriStateCheckbox
                        checked={folderSelection.allSelected}
                        indeterminate={folderSelection.someSelected}
                        disabled={folderSelection.selectableCount === 0}
                        title={
                          folderSelection.allSelected
                            ? "Deselect all items in this folder"
                            : `Select all ${folderSelection.selectableCount} non-protected item(s)`
                        }
                        ariaLabel="Select all entries in folder"
                        onChange={handleToggleAllFolders}
                      />
                    </th>
                    <th className="px-3 py-2">
                      <button
                        type="button"
                        onClick={() => toggleSort("name")}
                        className="hover:text-zinc-300"
                      >
                        Name {sortField === "name" ? (sortDesc ? "↓" : "↑") : ""}
                      </button>
                    </th>
                    <th className="w-28 px-3 py-2 text-right">
                      <button
                        type="button"
                        onClick={() => toggleSort("size")}
                        className="hover:text-zinc-300"
                      >
                        Size {sortField === "size" ? (sortDesc ? "↓" : "↑") : ""}
                      </button>
                    </th>
                    <th className="w-36 px-3 py-2">Share</th>
                    <th className="w-20 px-3 py-2 text-right">
                      <button
                        type="button"
                        onClick={() => toggleSort("files")}
                        className="hover:text-zinc-300"
                      >
                        Files{" "}
                        {sortField === "files" ? (sortDesc ? "↓" : "↑") : ""}
                      </button>
                    </th>
                    <th className="w-24 px-3 py-2">Modified</th>
                    <th className="w-32 px-3 py-2 text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-zinc-800/60">
                  {sortedEntries.length === 0 ? (
                    <tr>
                      <td
                        colSpan={7}
                        className="px-4 py-8 text-center text-xs text-zinc-500"
                      >
                        No entries match the current filter.
                      </td>
                    </tr>
                  ) : (
                    sortedEntries.map((entry, idx) => {
                      const staged = stagedPaths.has(entry.path);
                      const pct = Math.min(
                        100,
                        Math.max(0, entry.percent_of_parent)
                      );
                      return (
                        <tr
                          key={entry.path}
                          onClick={(e) => {
                            if (shouldIgnoreRowClick(e.target)) return;
                            handleSelectFolderRow(idx, entry, e.shiftKey);
                          }}
                          onContextMenu={(e) => {
                            e.preventDefault();
                            setMenuState({
                              x: e.clientX,
                              y: e.clientY,
                              item: folderEntryToStaged(entry),
                              isProtected: entry.is_protected,
                            });
                          }}
                          className={`hover:bg-zinc-800/35 ${
                            entry.is_protected ? "" : "cursor-pointer"
                          } ${staged ? "bg-zinc-800/45" : ""}`}
                        >
                          <td className="px-3 py-2 text-center">
                            <input
                              type="checkbox"
                              checked={staged}
                              disabled={entry.is_protected}
                              title={
                                entry.is_protected
                                  ? entry.protection_reason ?? "Protected"
                                  : "Select item (Shift+Click for range)"
                              }
                              onClick={(e) => {
                                e.stopPropagation();
                                handleSelectFolderRow(idx, entry, e.shiftKey);
                              }}
                              onChange={() => {}}
                              className="h-4 w-4 rounded border-zinc-700 bg-zinc-950 accent-zinc-200 disabled:opacity-30"
                            />
                          </td>
                          <td className="max-w-md px-3 py-2">
                            {entry.is_dir ? (
                              <button
                                type="button"
                                onClick={() => onNavigateFolder(entry.path)}
                                className="flex items-center gap-2 text-left text-zinc-100 hover:underline"
                              >
                                <Folder className="h-3.5 w-3.5 shrink-0 text-zinc-400" />
                                <span className="truncate">{entry.name}</span>
                              </button>
                            ) : (
                              <div className="flex items-center gap-2 text-zinc-300">
                                <File className="h-3.5 w-3.5 shrink-0 text-zinc-600" />
                                <span className="truncate">{entry.name}</span>
                              </div>
                            )}
                          </td>
                          <td className="px-3 py-1.5 text-right font-mono text-xs text-zinc-200 tabular-nums">
                            {formatBytes(entry.size)}
                          </td>
                          <td className="px-3 py-1.5">
                            <div className="flex items-center gap-2">
                              <div className="h-1 flex-1 overflow-hidden rounded-full bg-zinc-800">
                                <div
                                  className="h-full rounded-full bg-zinc-400"
                                  style={{ width: `${pct}%` }}
                                />
                              </div>
                              <span className="w-10 text-right font-mono text-[11px] text-zinc-500 tabular-nums">
                                {pct.toFixed(0)}%
                              </span>
                            </div>
                          </td>
                          <td className="px-3 py-1.5 text-right font-mono text-xs text-zinc-400 tabular-nums">
                            {formatNumber(entry.file_count)}
                          </td>
                          <td className="px-3 py-1.5 text-xs text-zinc-500 tabular-nums">
                            {formatUnixSeconds(entry.modified_at)}
                          </td>
                          <td className="px-3 py-1.5 text-right">
                            <div className="inline-flex items-center gap-2">
                              {entry.is_git_repo && (
                                <span
                                  title={
                                    entry.protection_reason ??
                                    "Git repository (.git override required on execute)"
                                  }
                                  className="rounded border border-amber-500/30 bg-amber-500/10 px-1.5 py-0.5 text-[10px] font-medium text-amber-300"
                                >
                                  Git
                                </span>
                              )}
                              {entry.is_protected && (
                                <span
                                  title={entry.protection_reason ?? "Protected"}
                                  className="text-[11px] text-rose-400"
                                >
                                  Protected
                                </span>
                              )}
                              <button
                                type="button"
                                title="Open in File Explorer"
                                onClick={() => void handleReveal(entry.path)}
                                className="rounded p-1.5 text-zinc-500 hover:bg-zinc-800 hover:text-zinc-200"
                              >
                                <ExternalLink className="h-4 w-4" />
                              </button>
                              <button
                                type="button"
                                disabled={entry.is_protected}
                                title={
                                  entry.is_protected
                                    ? entry.protection_reason ?? "Protected"
                                    : "Delete (Review & Confirm)"
                                }
                                onClick={() =>
                                  onRequestDeleteItem({
                                    path: entry.path,
                                    name: entry.name,
                                    size: entry.size,
                                    is_dir: entry.is_dir,
                                    source: "storage_explorer",
                                    is_git_repo: entry.is_git_repo,
                                  })
                                }
                                className="rounded p-1.5 text-zinc-500 hover:bg-rose-500/15 hover:text-rose-400 disabled:opacity-25"
                              >
                                <Trash2 className="h-4 w-4" />
                              </button>
                            </div>
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>
          ) : subTab === "largest" ? (
            <div className="overflow-x-auto">
              <table className="w-full border-collapse text-left text-[13px]">
                <thead>
                  <tr className="border-b border-zinc-800/90 bg-[#0b0b0d] text-[11px] font-medium text-zinc-500">
                    <th className="w-10 px-3 py-2 text-center">
                      <TriStateCheckbox
                        checked={largestSelection.allSelected}
                        indeterminate={largestSelection.someSelected}
                        disabled={largestSelection.selectableCount === 0}
                        title={
                          largestSelection.allSelected
                            ? "Deselect all visible files"
                            : `Select all ${largestSelection.selectableCount} non-protected file(s)`
                        }
                        ariaLabel="Select all largest files"
                        onChange={handleToggleAllLargest}
                      />
                    </th>
                    <th className="w-10 px-3 py-2 text-right">#</th>
                    <th className="px-3 py-2">File &amp; Path</th>
                    <th className="w-28 px-3 py-2 text-right">Size</th>
                    <th className="w-24 px-3 py-2">Modified</th>
                    <th className="w-28 px-3 py-2 text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-zinc-800/60">
                  {filteredLargest.map((file, idx) => {
                    const staged = stagedPaths.has(file.path);
                    return (
                      <tr
                        key={file.path}
                        onClick={(e) => {
                          if (shouldIgnoreRowClick(e.target)) return;
                          handleSelectLargestRow(idx, file, e.shiftKey);
                        }}
                        onContextMenu={(e) => {
                          e.preventDefault();
                          setMenuState({
                            x: e.clientX,
                            y: e.clientY,
                            item: largestFileToStaged(file),
                            isProtected: file.is_protected,
                          });
                        }}
                        className={`hover:bg-zinc-800/35 ${
                          file.is_protected ? "" : "cursor-pointer"
                        } ${staged ? "bg-zinc-800/45" : ""}`}
                      >
                        <td className="px-3 py-2 text-center">
                          <input
                            type="checkbox"
                            checked={staged}
                            disabled={file.is_protected}
                            title={
                              file.is_protected
                                ? file.protection_reason ?? "Protected"
                                : "Select file (Shift+Click for range)"
                            }
                            onClick={(e) => {
                              e.stopPropagation();
                              handleSelectLargestRow(idx, file, e.shiftKey);
                            }}
                            onChange={() => {}}
                            className="h-4 w-4 rounded border-zinc-700 bg-zinc-950 accent-zinc-200 disabled:opacity-30"
                          />
                        </td>
                        <td className="px-3 py-1.5 text-right font-mono text-xs text-zinc-500 tabular-nums">
                          {idx + 1}
                        </td>
                        <td className="max-w-xl px-3 py-1.5">
                          <div className="text-zinc-100">{file.name}</div>
                          <div className="truncate font-mono text-[11px] text-zinc-500">
                            {file.path}
                          </div>
                        </td>
                        <td className="px-3 py-1.5 text-right font-mono text-xs text-zinc-200 tabular-nums">
                          {formatBytes(file.size)}
                        </td>
                        <td className="px-3 py-1.5 text-xs text-zinc-500 tabular-nums">
                          {formatUnixSeconds(file.modified_at)}
                        </td>
                        <td className="px-3 py-1.5 text-right">
                          <div className="inline-flex items-center gap-2">
                            {file.is_git_repo && (
                              <span
                                title={
                                  file.protection_reason ??
                                  "Git repository (.git override required on execute)"
                                }
                                className="rounded border border-amber-500/30 bg-amber-500/10 px-1.5 py-0.5 text-[10px] font-medium text-amber-300"
                              >
                                Git
                              </span>
                            )}
                            {file.is_protected && (
                              <span
                                title={file.protection_reason ?? "Protected"}
                                className="text-[11px] text-rose-400"
                              >
                                Protected
                              </span>
                            )}
                            <button
                              type="button"
                              title="Open in File Explorer"
                              onClick={() => void handleReveal(file.path)}
                              className="rounded p-1.5 text-zinc-500 hover:bg-zinc-800 hover:text-zinc-200"
                            >
                              <ExternalLink className="h-4 w-4" />
                            </button>
                            <button
                              type="button"
                              disabled={file.is_protected}
                              title={
                                file.is_protected
                                  ? file.protection_reason ?? "Protected"
                                  : "Delete (Review & Confirm)"
                              }
                              onClick={() =>
                                onRequestDeleteItem({
                                  path: file.path,
                                  name: file.name,
                                  size: file.size,
                                  is_dir: false,
                                  source: "largest_files",
                                  is_git_repo: file.is_git_repo,
                                })
                              }
                              className="rounded p-1.5 text-zinc-500 hover:bg-rose-500/15 hover:text-rose-400 disabled:opacity-25"
                            >
                              <Trash2 className="h-4 w-4" />
                            </button>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          ) : subTab === "analytics" ? (
            <div className="space-y-5 p-4">
              {analytics ? (
                <>
                  <TreemapChart
                    nodes={analytics.treemap}
                    onDrillDown={(p) => onNavigateFolder(p)}
                  />

                  <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
                    <div className="rounded-lg border border-zinc-800/80 bg-[#0b0b0d] p-4">
                      <h4 className="mb-3 text-xs font-medium text-zinc-400">
                        Top Extensions
                      </h4>
                      <div className="space-y-2">
                        {analytics.extensions.slice(0, 10).map((ext) => (
                          <div key={ext.extension} className="space-y-1">
                            <div className="flex items-center justify-between text-xs">
                              <span className="font-mono text-zinc-200">
                                {ext.extension}{" "}
                                <span className="text-zinc-500">
                                  ({formatNumber(ext.file_count)})
                                </span>
                              </span>
                              <span className="font-mono text-zinc-400 tabular-nums">
                                {formatBytes(ext.total_bytes)} (
                                {ext.percent.toFixed(1)}%)
                              </span>
                            </div>
                            <div className="h-1 overflow-hidden rounded-full bg-zinc-800">
                              <div
                                className="h-full rounded-full bg-zinc-400"
                                style={{
                                  width: `${Math.min(100, ext.percent)}%`,
                                }}
                              />
                            </div>
                          </div>
                        ))}
                      </div>
                    </div>

                    <div className="rounded-lg border border-zinc-800/80 bg-[#0b0b0d] p-4">
                      <h4 className="mb-3 text-xs font-medium text-zinc-400">
                        File Age Distribution
                      </h4>
                      <div className="space-y-2">
                        {analytics.age_buckets.map((bucket) => (
                          <div key={bucket.label} className="space-y-1">
                            <div className="flex items-center justify-between text-xs">
                              <span className="text-zinc-200">
                                {bucket.label}{" "}
                                <span className="text-zinc-500">
                                  ({formatNumber(bucket.file_count)})
                                </span>
                              </span>
                              <span className="font-mono text-zinc-400 tabular-nums">
                                {formatBytes(bucket.total_bytes)} (
                                {bucket.percent.toFixed(1)}%)
                              </span>
                            </div>
                            <div className="h-1 overflow-hidden rounded-full bg-zinc-800">
                              <div
                                className="h-full rounded-full bg-zinc-500"
                                style={{
                                  width: `${Math.min(100, bucket.percent)}%`,
                                }}
                              />
                            </div>
                          </div>
                        ))}
                      </div>
                    </div>
                  </div>
                </>
              ) : (
                <div className="py-8 text-center text-xs text-zinc-500">
                  Loading analytics…
                </div>
              )}
            </div>
          ) : (
            <div className="space-y-4 p-4 text-xs">
              <div className="flex flex-wrap items-center justify-between gap-2.5 rounded-lg border border-zinc-800/90 bg-[#0b0b0d] p-3">
                <div>
                  <div className="font-semibold text-zinc-100">
                    Folder Growth Snapshots (Read-Only)
                  </div>
                  <div className="text-[11px] text-zinc-500">
                    Save folder size checkpoints for{" "}
                    <span className="font-mono text-zinc-400">
                      {scanSummary.root_path}
                    </span>{" "}
                    to spot what grew over time.
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <input
                    type="text"
                    value={snapshotLabel}
                    onChange={(e) => setSnapshotLabel(e.target.value)}
                    placeholder="Optional label (e.g. Weekly)…"
                    className="h-8 w-48 rounded-md border border-zinc-800 bg-zinc-950 px-2.5 text-xs text-zinc-100 placeholder:text-zinc-600 focus:border-zinc-600 focus:outline-none"
                  />
                  <button
                    type="button"
                    disabled={savingSnapshot}
                    onClick={() => void handleSaveSnapshot()}
                    className="h-8 rounded-md bg-zinc-100 px-3 text-xs font-semibold text-zinc-950 hover:bg-white disabled:opacity-40"
                  >
                    {savingSnapshot ? "Saving…" : "Save Snapshot"}
                  </button>
                </div>
              </div>

              {loadingSnapshots && snapshots.length === 0 ? (
                <div className="py-6 text-center text-zinc-500">
                  Loading saved snapshots…
                </div>
              ) : snapshots.length === 0 ? (
                <div className="rounded-lg border border-zinc-800/80 bg-[#0b0b0d] px-4 py-8 text-center text-zinc-500">
                  No snapshots saved yet. Click &ldquo;Save Snapshot&rdquo; to
                  record this scan&apos;s top folder sizes.
                </div>
              ) : (
                <div className="divide-y divide-zinc-800/70 rounded-lg border border-zinc-800/90 bg-[#0b0b0d]">
                  {snapshots.map((snap) => {
                    const sameRootAsScan =
                      snap.root_path.toLowerCase() ===
                      scanSummary.root_path.toLowerCase();
                    const peers = snapshots.filter(
                      (other) =>
                        other.id !== snap.id &&
                        other.root_path.toLowerCase() ===
                          snap.root_path.toLowerCase()
                    );
                    return (
                      <div
                        key={snap.id}
                        className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2.5"
                      >
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="font-medium text-zinc-100">
                              {snap.label ?? formatIsoTimestamp(snap.created_at)}
                            </span>
                            <span className="font-mono text-[11px] text-zinc-400 tabular-nums">
                              {formatBytes(snap.total_bytes)}
                            </span>
                            <span className="font-mono text-[11px] text-zinc-500">
                              {snap.root_path}
                            </span>
                          </div>
                          <div className="text-[11px] text-zinc-500 tabular-nums">
                            {formatIsoTimestamp(snap.created_at)} ·{" "}
                            {snap.folder_count} folders ·{" "}
                            {formatNumber(snap.total_files)} files
                          </div>
                        </div>

                        <div className="flex flex-wrap items-center gap-1.5">
                          {sameRootAsScan && (
                            <button
                              type="button"
                              onClick={() =>
                                void handleCompareWithCurrent(snap.id)
                              }
                              className="rounded border border-zinc-700 bg-zinc-900 px-2.5 py-1 text-xs font-medium text-zinc-200 hover:bg-zinc-800"
                            >
                              Compare with Current
                            </button>
                          )}
                          {peers.length > 0 && (
                            <select
                              value={
                                compareBaselineId.startsWith(`${snap.id}:`)
                                  ? compareBaselineId
                                  : ""
                              }
                              onChange={(e) => {
                                const val = e.target.value;
                                if (!val) return;
                                setCompareBaselineId(val);
                                const otherId = val.split(":")[1];
                                if (otherId) {
                                  void handleCompareTwoSnapshots(otherId, snap.id);
                                }
                              }}
                              className="rounded border border-zinc-800 bg-zinc-950 px-2 py-1 text-xs text-zinc-300 focus:border-zinc-600 focus:outline-none"
                            >
                              <option value="">Compare vs older…</option>
                              {peers.map((peer) => (
                                <option
                                  key={peer.id}
                                  value={`${snap.id}:${peer.id}`}
                                >
                                  {peer.label ??
                                    formatIsoTimestamp(peer.created_at)}
                                </option>
                              ))}
                            </select>
                          )}
                          {confirmDeleteSnapId === snap.id ? (
                            <div className="inline-flex items-center gap-1">
                              <button
                                type="button"
                                onClick={() =>
                                  void handleDeleteSnapshot(snap.id)
                                }
                                className="rounded bg-rose-600 px-2 py-1 text-[11px] font-semibold text-white hover:bg-rose-500"
                              >
                                Confirm Remove
                              </button>
                              <button
                                type="button"
                                onClick={() => setConfirmDeleteSnapId(null)}
                                className="rounded border border-zinc-700 bg-zinc-900 px-2 py-1 text-[11px] text-zinc-300 hover:bg-zinc-800"
                              >
                                Cancel
                              </button>
                            </div>
                          ) : (
                            <button
                              type="button"
                              onClick={() => setConfirmDeleteSnapId(snap.id)}
                              className="rounded border border-zinc-800 bg-zinc-900 px-2.5 py-1 text-xs text-zinc-400 hover:bg-zinc-800 hover:text-zinc-200"
                            >
                              Delete
                            </button>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}

              {snapshotDiff && (
                <div className="overflow-hidden rounded-lg border border-zinc-800/90 bg-[#0b0b0d]">
                  <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-800 px-3.5 py-2.5">
                    <div>
                      <span className="font-semibold text-zinc-100">
                        {snapshotDiff.older_label} -&gt;{" "}
                        {snapshotDiff.newer_label}
                      </span>
                      <span className="ml-3 font-mono text-zinc-400 tabular-nums">
                        {formatBytes(snapshotDiff.older_total_bytes)} -&gt;{" "}
                        {formatBytes(snapshotDiff.newer_total_bytes)}
                      </span>
                    </div>
                    <span
                      className={`font-mono font-semibold tabular-nums ${
                        snapshotDiff.total_delta_bytes > 0
                          ? "text-rose-300"
                          : snapshotDiff.total_delta_bytes < 0
                          ? "text-emerald-300"
                          : "text-zinc-400"
                      }`}
                    >
                      {snapshotDiff.total_delta_bytes > 0 ? "+" : ""}
                      {snapshotDiff.total_delta_bytes < 0 ? "-" : ""}
                      {formatBytes(Math.abs(snapshotDiff.total_delta_bytes))}
                    </span>
                  </div>

                  {snapshotDiff.entries.length === 0 ? (
                    <div className="px-4 py-6 text-center text-zinc-500">
                      No folder size differences recorded.
                    </div>
                  ) : (
                    <div className="max-h-96 overflow-y-auto">
                      <table className="w-full border-collapse text-left text-xs">
                        <thead>
                          <tr className="border-b border-zinc-800/90 bg-zinc-950 text-[11px] font-medium text-zinc-500">
                            <th className="px-3 py-2">Folder</th>
                            <th className="w-20 px-3 py-2">Status</th>
                            <th className="w-24 px-3 py-2 text-right">Before</th>
                            <th className="w-24 px-3 py-2 text-right">After</th>
                            <th className="w-24 px-3 py-2 text-right">Delta</th>
                            <th className="w-24 px-3 py-2 text-right">Actions</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-zinc-800/60">
                          {snapshotDiff.entries.map((entry) => (
                            <tr key={entry.path} className="hover:bg-zinc-800/35">
                              <td className="max-w-md px-3 py-2">
                                <div className="truncate font-medium text-zinc-200">
                                  {entry.name}
                                </div>
                                <div className="truncate font-mono text-[11px] text-zinc-500">
                                  {entry.path}
                                </div>
                              </td>
                              <td className="px-3 py-2 capitalize">
                                <span
                                  className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${
                                    entry.status === "grown"
                                      ? "bg-rose-500/15 text-rose-300"
                                      : entry.status === "shrunk"
                                      ? "bg-emerald-500/15 text-emerald-300"
                                      : entry.status === "new"
                                      ? "bg-amber-500/15 text-amber-300"
                                      : "bg-zinc-800 text-zinc-400"
                                  }`}
                                >
                                  {entry.status}
                                </span>
                              </td>
                              <td className="px-3 py-2 text-right font-mono text-zinc-400 tabular-nums">
                                {formatBytes(entry.before_bytes)}
                              </td>
                              <td className="px-3 py-2 text-right font-mono text-zinc-200 tabular-nums">
                                {formatBytes(entry.after_bytes)}
                              </td>
                              <td
                                className={`px-3 py-2 text-right font-mono font-medium tabular-nums ${
                                  entry.delta_bytes > 0
                                    ? "text-rose-300"
                                    : entry.delta_bytes < 0
                                    ? "text-emerald-300"
                                    : "text-zinc-400"
                                }`}
                              >
                                {entry.delta_bytes > 0 ? "+" : ""}
                                {entry.delta_bytes < 0 ? "-" : ""}
                                {formatBytes(Math.abs(entry.delta_bytes))}
                              </td>
                              <td className="px-3 py-2 text-right">
                                <div className="inline-flex items-center gap-1.5">
                                  {entry.status !== "removed" && (
                                    <button
                                      type="button"
                                      title="Open in File Explorer"
                                      onClick={() => void handleReveal(entry.path)}
                                      className="rounded p-1 text-zinc-500 hover:bg-zinc-800 hover:text-zinc-200"
                                    >
                                      <ExternalLink className="h-3.5 w-3.5" />
                                    </button>
                                  )}
                                  {entry.status !== "removed" &&
                                    entry.path.toLowerCase().startsWith(
                                      scanSummary.root_path.toLowerCase()
                                    ) && (
                                      <button
                                        type="button"
                                        onClick={() => {
                                          onNavigateFolder(entry.path);
                                          setSubTab("folders");
                                        }}
                                        className="rounded border border-zinc-700 bg-zinc-900 px-2 py-0.5 text-[11px] text-zinc-200 hover:bg-zinc-800"
                                      >
                                        Open
                                      </button>
                                    )}
                                </div>
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </div>
              )}
            </div>
          )}
        </div>
      ) : (
        !isScanning && (
          <div className="rounded-lg border border-zinc-800/80 bg-zinc-900/20 px-6 py-14 text-center text-xs text-zinc-500">
            Select a drive or browse a folder above to start a read-only scan.
          </div>
        )
      )}

      <ContextMenu
        open={Boolean(menuState)}
        x={menuState?.x ?? 0}
        y={menuState?.y ?? 0}
        items={
          menuState
            ? ([
                ...(menuState.item.is_dir
                  ? [
                      {
                        id: "open",
                        label: "Open Folder",
                        onSelect: () => onNavigateFolder(menuState.item.path),
                      },
                    ]
                  : []),
                {
                  id: "stage",
                  label: stagedPaths.has(menuState.item.path)
                    ? "Unstage Item"
                    : "Stage to Review Queue",
                  disabled: menuState.isProtected,
                  onSelect: () => onToggleStage(menuState.item),
                },
                ...(!menuState.item.is_dir &&
                menuState.item.path.toLowerCase().endsWith(".dglock") &&
                onOpenLockedContainer
                  ? [
                      {
                        id: "open_dglock",
                        label: "Open in File Lock (Enter Key)…",
                        onSelect: () =>
                          onOpenLockedContainer(menuState.item.path),
                      },
                    ]
                  : onRequestLockItem
                  ? [
                      {
                        id: "lock_dual_keys",
                        label: "Lock with Dual Keys (.dglock)…",
                        disabled: menuState.isProtected,
                        onSelect: () => onRequestLockItem(menuState.item),
                      },
                    ]
                  : []),
                {
                  id: "reveal",
                  label: "Open in File Explorer",
                  onSelect: () => void handleReveal(menuState.item.path),
                },
                {
                  id: "copy",
                  label: "Copy Full Path",
                  onSelect: () => {
                    void navigator.clipboard?.writeText(menuState.item.path);
                  },
                },
                {
                  id: "delete",
                  label: "Delete (Review & Confirm)…",
                  danger: true,
                  disabled: menuState.isProtected,
                  onSelect: () => onRequestDeleteItem(menuState.item),
                },
              ] satisfies ContextMenuAction[])
            : []
        }
        onClose={() => setMenuState(null)}
      />
    </div>
  );
}
