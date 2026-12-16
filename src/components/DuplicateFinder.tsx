import { useEffect, useRef, useState } from "react";
import { ExternalLink, Trash2 } from "lucide-react";
import type {
  DriveInfo,
  DuplicateFileEntry,
  DuplicateGroup,
  DuplicateProgress,
  DuplicateScanResult,
  SimilarFileEntry,
  SimilarGroup,
  SimilarMode,
  SimilarScanResult,
  StagedItem,
} from "../types/diskgate";
import {
  formatBytes,
  formatDuration,
  formatNumber,
  formatUnixSeconds,
} from "../lib/format";
import {
  clearShiftTextSelection,
  computeRangeIndices,
  shouldIgnoreRowClick,
} from "../lib/selection";
import {
  cancelDuplicateScan,
  extractErrorMessage,
  findDuplicates,
  findSimilarFiles,
  listenDuplicateProgress,
  pickFolderDialog,
  revealInExplorer,
} from "../lib/tauri";

import { ContextMenu, type ContextMenuAction } from "./ContextMenu";

interface DuplicateFinderProps {
  drives: DriveInfo[];
  stagedPaths: Set<string>;
  stagedCount: number;
  deletedBatch: { id: number; paths: string[] } | null;
  onToggleStage: (item: StagedItem) => void;
  onStageMany: (items: StagedItem[]) => void;
  onUnstageMany: (paths: string[]) => void;
  onClearStaged: () => void;
  onRequestDeleteItem: (item: StagedItem) => void;
  onOpenConfirmModal: () => void;
}

const GROUPS_PAGE_SIZE = 50;

const MIN_SIZE_OPTIONS = [
  { label: "10 KB+", value: 10 * 1024 },
  { label: "100 KB+", value: 100 * 1024 },
  { label: "1 MB+", value: 1024 * 1024 },
  { label: "10 MB+", value: 10 * 1024 * 1024 },
  { label: "50 MB+", value: 50 * 1024 * 1024 },
];

const MODE_TABS: Array<{ id: SimilarMode; label: string; hint: string }> = [
  {
    id: "exact",
    label: "Exact Duplicates",
    hint: "Byte-identical files via size + BLAKE3 content hash",
  },
  {
    id: "similar_images",
    label: "Similar Images",
    hint: "Visually similar photos (resized, re-saved, or edited) via perceptual dHash",
  },
  {
    id: "similar_names",
    label: "Similar Names",
    hint: "Repeated downloads & versioned files like report (1).pdf or report_v2.pdf",
  },
  {
    id: "similar_text",
    label: "Similar Text",
    hint: "Near-duplicate notes, logs, configs, and source files via SimHash",
  },
];

const SIMILARITY_OPTIONS = [
  { label: "95% (Strict)", value: 95 },
  { label: "90% (Balanced)", value: 90 },
  { label: "85% (Loose)", value: 85 },
];

export function DuplicateFinder({
  drives,
  stagedPaths,
  stagedCount,
  deletedBatch,
  onToggleStage,
  onStageMany,
  onUnstageMany,
  onClearStaged,
  onRequestDeleteItem,
  onOpenConfirmModal,
}: DuplicateFinderProps) {
  const [mode, setMode] = useState<SimilarMode>("exact");
  const [targetPath, setTargetPath] = useState("__ALL_DRIVES__");
  const [minSize, setMinSize] = useState<number>(1024 * 1024);
  const [similarityThreshold, setSimilarityThreshold] = useState<number>(90);
  const [skipSystemDirs, setSkipSystemDirs] = useState<boolean>(true);
  const [groupLimit, setGroupLimit] = useState<number>(GROUPS_PAGE_SIZE);

  const [scanning, setScanning] = useState(false);
  const [progress, setProgress] = useState<DuplicateProgress | null>(null);
  const [exactResult, setExactResult] = useState<DuplicateScanResult | null>(
    null
  );
  const [similarResult, setSimilarResult] = useState<SimilarScanResult | null>(
    null
  );
  const [error, setError] = useState<string | null>(null);
  const [menuState, setMenuState] = useState<{
    x: number;
    y: number;
    item: StagedItem;
    isProtected: boolean;
  } | null>(null);
  const groupAnchorRef = useRef<Map<string, number>>(new Map());

  useEffect(() => {
    setGroupLimit(GROUPS_PAGE_SIZE);
    groupAnchorRef.current.clear();
  }, [mode, exactResult, similarResult]);

  useEffect(() => {
    if (!deletedBatch || deletedBatch.paths.length === 0) return;
    const removed = new Set(deletedBatch.paths.map((p) => p.toLowerCase()));
    setExactResult((prev) => {
      if (!prev) return prev;
      const groups = prev.groups
        .map((g) => {
          const files = g.files.filter((f) => !removed.has(f.path.toLowerCase()));
          return {
            ...g,
            files,
            wasted_bytes: g.file_size * Math.max(0, files.length - 1),
          };
        })
        .filter((g) => g.files.length > 1);
      const total_wasted_bytes = groups.reduce((acc, g) => acc + g.wasted_bytes, 0);
      return { ...prev, groups, total_wasted_bytes };
    });
    setSimilarResult((prev) => {
      if (!prev) return prev;
      const groups = prev.groups
        .map((g) => {
          const files = g.files.filter((f) => !removed.has(f.path.toLowerCase()));
          const keep = files[0]?.size ?? 0;
          const total = files.reduce((acc, f) => acc + f.size, 0);
          return {
            ...g,
            files,
            potential_savings_bytes: Math.max(0, total - keep),
          };
        })
        .filter((g) => g.files.length > 1);
      const total_savings_bytes = groups.reduce(
        (acc, g) => acc + g.potential_savings_bytes,
        0
      );
      return { ...prev, groups, total_savings_bytes };
    });
  }, [deletedBatch]);

  useEffect(() => {
    let unlisten: (() => void) | undefined;
    void listenDuplicateProgress((p) => {
      setProgress(p);
    }).then((fn) => {
      unlisten = fn;
    });
    return () => {
      if (unlisten) unlisten();
    };
  }, []);

  const handleModeChange = (nextMode: SimilarMode) => {
    if (scanning) return;
    setMode(nextMode);
    setError(null);
    if (nextMode === "similar_images" || nextMode === "similar_text") {
      if (minSize >= 1024 * 1024) {
        setMinSize(10 * 1024);
      }
    } else if (nextMode === "exact" && minSize < 100 * 1024) {
      setMinSize(1024 * 1024);
    }
  };

  const runScan = async (pathToScan: string) => {
    setScanning(true);
    setError(null);
    setProgress({
      stage:
        mode === "exact"
          ? "Starting exact duplicate scan…"
          : "Starting whole-drive similarity scan…",
      files_examined: 0,
      candidates_hashed: 0,
      total_candidates: 0,
      bytes_hashed: 0,
      elapsed_ms: 0,
    });
    try {
      if (mode === "exact") {
        const res = await findDuplicates(pathToScan, minSize, skipSystemDirs);
        setExactResult(res);
      } else {
        const res = await findSimilarFiles({
          paths: [pathToScan],
          mode,
          min_size_bytes: minSize,
          similarity_threshold: similarityThreshold,
          skip_system_dirs: skipSystemDirs,
        });
        setSimilarResult(res);
      }
    } catch (err) {
      setError(extractErrorMessage(err));
    } finally {
      setScanning(false);
    }
  };

  const handlePickFolder = async () => {
    try {
      const picked = await pickFolderDialog(
        "Select Folder or Drive to Scan"
      );
      if (picked) {
        setTargetPath(picked);
        await runScan(picked);
      }
    } catch (err) {
      setError(extractErrorMessage(err));
    }
  };

  const handleCancel = async () => {
    try {
      await cancelDuplicateScan();
    } catch (err) {
      setError(extractErrorMessage(err));
    }
  };

  const handleReveal = async (filePath: string) => {
    setError(null);
    try {
      await revealInExplorer(filePath);
    } catch (err) {
      setError(extractErrorMessage(err));
    }
  };

  const duplicateFileToStaged = (
    group: DuplicateGroup,
    f: DuplicateFileEntry
  ): StagedItem => ({
    path: f.path,
    name: f.name,
    size: group.file_size,
    is_dir: false,
    source: "duplicate_finder",
    is_git_repo: f.is_git_repo,
  });

  const similarFileToStaged = (
    group: SimilarGroup,
    f: SimilarFileEntry
  ): StagedItem => ({
    path: f.path,
    name: f.name,
    size: f.size,
    is_dir: false,
    source: `similar_finder:${group.mode}`,
    is_git_repo: f.is_git_repo,
  });

  const toggleDuplicatesKeepFirst = (group: DuplicateGroup) => {
    const eligible = group.files
      .slice(1)
      .filter((f) => !f.is_protected && !f.is_git_repo);
    if (eligible.length === 0) return;
    const allStaged = eligible.every((f) => stagedPaths.has(f.path));
    if (allStaged) {
      onUnstageMany(eligible.map((f) => f.path));
    } else {
      onStageMany(eligible.map((f) => duplicateFileToStaged(group, f)));
    }
  };

  const toggleSimilarKeepFirst = (group: SimilarGroup) => {
    const eligible = group.files
      .slice(1)
      .filter((f) => !f.is_protected && !f.is_git_repo);
    if (eligible.length === 0) return;
    const allStaged = eligible.every((f) => stagedPaths.has(f.path));
    if (allStaged) {
      onUnstageMany(eligible.map((f) => f.path));
    } else {
      onStageMany(eligible.map((f) => similarFileToStaged(group, f)));
    }
  };

  const stageAllExactExtras = () => {
    if (!exactResult) return;
    const items: StagedItem[] = [];
    for (const group of exactResult.groups) {
      for (const f of group.files.slice(1)) {
        if (!f.is_protected && !f.is_git_repo) {
          items.push(duplicateFileToStaged(group, f));
        }
      }
    }
    if (items.length > 0) {
      onStageMany(items);
    }
  };

  const stageAllSimilarExtras = () => {
    if (!similarResult) return;
    const items: StagedItem[] = [];
    for (const group of similarResult.groups) {
      for (const f of group.files.slice(1)) {
        if (!f.is_protected && !f.is_git_repo) {
          items.push(similarFileToStaged(group, f));
        }
      }
    }
    if (items.length > 0) {
      onStageMany(items);
    }
  };

  const handleSelectExactRow = (
    group: DuplicateGroup,
    index: number,
    file: DuplicateFileEntry,
    shiftKey: boolean
  ) => {
    if (file.is_protected) return;
    clearShiftTextSelection(shiftKey);
    const key = `exact:${group.hash}`;
    const anchor = groupAnchorRef.current.get(key) ?? null;
    if (shiftKey && anchor !== null) {
      const [start, end] = computeRangeIndices(anchor, index);
      const range = group.files
        .slice(start, end + 1)
        .filter((f) => !f.is_protected);
      const shouldStage = !stagedPaths.has(file.path);
      if (shouldStage) {
        onStageMany(range.map((f) => duplicateFileToStaged(group, f)));
      } else {
        onUnstageMany(range.map((f) => f.path));
      }
    } else {
      onToggleStage(duplicateFileToStaged(group, file));
    }
    groupAnchorRef.current.set(key, index);
  };

  const handleSelectSimilarRow = (
    group: SimilarGroup,
    index: number,
    file: SimilarFileEntry,
    shiftKey: boolean
  ) => {
    if (file.is_protected) return;
    clearShiftTextSelection(shiftKey);
    const key = `similar:${group.id}`;
    const anchor = groupAnchorRef.current.get(key) ?? null;
    if (shiftKey && anchor !== null) {
      const [start, end] = computeRangeIndices(anchor, index);
      const range = group.files
        .slice(start, end + 1)
        .filter((f) => !f.is_protected);
      const shouldStage = !stagedPaths.has(file.path);
      if (shouldStage) {
        onStageMany(range.map((f) => similarFileToStaged(group, f)));
      } else {
        onUnstageMany(range.map((f) => f.path));
      }
    } else {
      onToggleStage(similarFileToStaged(group, file));
    }
    groupAnchorRef.current.set(key, index);
  };

  const effectiveTarget = targetPath || "__ALL_DRIVES__";
  const isCustomPath =
    effectiveTarget !== "__ALL_DRIVES__" &&
    !drives.some((d) => d.mount_point === effectiveTarget);
  const currentModeInfo = MODE_TABS.find((t) => t.id === mode) ?? MODE_TABS[0];

  const showSimilarResults =
    mode !== "exact" && similarResult && similarResult.mode === mode;

  return (
    <div className="space-y-4">
      {/* Mode Switcher */}
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-zinc-800/90 bg-zinc-900/30 px-3 py-2.5">
        <div className="flex flex-wrap items-center gap-1.5">
          {MODE_TABS.map((tab) => (
            <button
              key={tab.id}
              type="button"
              disabled={scanning}
              onClick={() => handleModeChange(tab.id)}
              className={`rounded-md px-3 py-1.5 text-[13px] font-medium transition-colors disabled:opacity-50 ${
                mode === tab.id
                  ? "bg-zinc-100 text-zinc-950"
                  : "text-zinc-400 hover:bg-zinc-800/60 hover:text-zinc-200"
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>
        <span className="text-xs text-zinc-500">{currentModeInfo.hint}</span>
      </div>

      {/* Scan Controls */}
      <div className="space-y-2.5 rounded-lg border border-zinc-800/90 bg-zinc-900/30 p-3">
        <div className="flex flex-wrap items-center gap-2">
          <select
            value={effectiveTarget}
            onChange={(e) => setTargetPath(e.target.value)}
            disabled={scanning}
            className="h-9 min-w-[240px] flex-1 rounded-md border border-zinc-800 bg-[#0b0b0d] px-3 text-[13px] text-zinc-100 focus:border-zinc-600 focus:outline-none"
          >
            <option value="__ALL_DRIVES__">All Local Drives</option>
            {drives.map((d) => (
              <option key={d.mount_point} value={d.mount_point}>
                {d.mount_point} {d.name} ({formatBytes(d.used_bytes)} used)
              </option>
            ))}
            {isCustomPath && (
              <option value={effectiveTarget}>{effectiveTarget}</option>
            )}
          </select>

          <button
            type="button"
            onClick={() => void handlePickFolder()}
            disabled={scanning}
            className="h-9 rounded-md border border-zinc-700 bg-zinc-900 px-3.5 text-[13px] font-medium text-zinc-200 hover:bg-zinc-800 disabled:opacity-40"
          >
            Browse…
          </button>

          {!scanning ? (
            <button
              type="button"
              onClick={() => void runScan(effectiveTarget)}
              disabled={!effectiveTarget.trim()}
              className="h-9 rounded-md bg-zinc-100 px-4 text-[13px] font-semibold text-zinc-950 hover:bg-white disabled:opacity-40"
            >
              {mode === "exact" ? "Find Duplicates" : "Find Similar"}
            </button>
          ) : (
            <button
              type="button"
              onClick={() => void handleCancel()}
              className="h-9 rounded-md bg-rose-600 px-4 text-[13px] font-semibold text-white hover:bg-rose-500"
            >
              Cancel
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

        <div className="flex flex-wrap items-center gap-2.5 text-xs">
          <select
            value={minSize}
            onChange={(e) => setMinSize(Number(e.target.value))}
            disabled={scanning}
            className="h-8 rounded-md border border-zinc-800 bg-[#0b0b0d] px-2.5 text-xs text-zinc-200 focus:border-zinc-600 focus:outline-none"
          >
            {MIN_SIZE_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>
                Min {opt.label}
              </option>
            ))}
          </select>

          {(mode === "similar_images" || mode === "similar_text") && (
            <select
              value={similarityThreshold}
              onChange={(e) => setSimilarityThreshold(Number(e.target.value))}
              disabled={scanning}
              className="h-8 rounded-md border border-zinc-800 bg-[#0b0b0d] px-2.5 text-xs text-zinc-200 focus:border-zinc-600 focus:outline-none"
            >
              {SIMILARITY_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>
          )}

          <label className="inline-flex h-8 cursor-pointer items-center gap-2 rounded-md border border-zinc-800 bg-[#0b0b0d] px-3 text-xs text-zinc-300">
            <input
              type="checkbox"
              checked={skipSystemDirs}
              disabled={scanning}
              onChange={(e) => setSkipSystemDirs(e.target.checked)}
              className="h-4 w-4 accent-zinc-200"
            />
            Skip OS &amp; cache folders
          </label>
        </div>
      </div>

      {scanning && progress && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-zinc-800 bg-zinc-900/50 px-4 py-3 text-xs">
          <span className="font-medium text-zinc-200">{progress.stage}</span>
          <div className="flex flex-wrap items-center gap-4 font-mono text-zinc-400 tabular-nums">
            <span>{formatNumber(progress.files_examined)} files</span>
            {progress.total_candidates > 0 ? (
              <span>
                {formatNumber(progress.candidates_hashed)} /{" "}
                {formatNumber(progress.total_candidates)} processed
              </span>
            ) : (
              progress.candidates_hashed > 0 && (
                <span>{formatNumber(progress.candidates_hashed)} matched</span>
              )
            )}
            {progress.bytes_hashed > 0 && (
              <span>{formatBytes(progress.bytes_hashed)}</span>
            )}
            <span>{formatDuration(progress.elapsed_ms)}</span>
          </div>
        </div>
      )}

      {error && (
        <div className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-3.5 py-2.5 text-xs text-rose-200">
          {error}
        </div>
      )}

      {/* Results: Exact Duplicates */}
      {mode === "exact" ? (
        exactResult ? (
          <>
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-zinc-800/80 bg-zinc-900/20 px-4 py-2.5 text-xs text-zinc-400 tabular-nums">
              <div className="flex flex-wrap items-center gap-6">
                <span>
                  Groups{" "}
                  <strong className="font-mono font-medium text-zinc-100">
                    {formatNumber(exactResult.groups.length)}
                  </strong>
                </span>
                <span>
                  Wasted{" "}
                  <strong className="font-mono font-medium text-zinc-100">
                    {formatBytes(exactResult.total_wasted_bytes)}
                  </strong>
                </span>
                <span>
                  Examined{" "}
                  <strong className="font-mono font-medium text-zinc-100">
                    {formatNumber(exactResult.files_examined)}
                  </strong>
                </span>
                <span>
                  Time{" "}
                  <strong className="font-mono font-medium text-zinc-200">
                    {formatDuration(exactResult.duration_ms)}
                  </strong>
                </span>
              </div>

              {exactResult.groups.length > 0 && (
                <div className="flex items-center gap-2">
                  {stagedCount > 0 && (
                    <button
                      type="button"
                      onClick={onClearStaged}
                      className="rounded border border-zinc-800 bg-zinc-900 px-2.5 py-1 text-xs font-medium text-zinc-400 hover:bg-zinc-800 hover:text-zinc-200"
                    >
                      Clear
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={stageAllExactExtras}
                    className="rounded border border-zinc-700 bg-zinc-900 px-3 py-1 text-xs font-medium text-zinc-200 hover:bg-zinc-800"
                  >
                    Select All Extras (Keep 1st)
                  </button>
                </div>
              )}
            </div>

            {exactResult.groups.length === 0 ? (
              <div className="rounded-lg border border-zinc-800/80 bg-zinc-900/20 px-6 py-10 text-center text-xs text-zinc-500">
                No exact duplicates found above{" "}
                {formatBytes(exactResult.min_size_bytes)}.
              </div>
            ) : (
              <div className="space-y-3">
                {exactResult.groups.slice(0, groupLimit).map((group) => {
                  const eligibleExtras = group.files
                    .slice(1)
                    .filter((f) => !f.is_protected && !f.is_git_repo);
                  const allExtrasStaged =
                    eligibleExtras.length > 0 &&
                    eligibleExtras.every((f) => stagedPaths.has(f.path));

                  return (
                    <div
                      key={group.hash}
                      className="overflow-hidden rounded-lg border border-zinc-800/90 bg-zinc-900/20"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-800/90 bg-[#111113] px-3.5 py-2 text-xs">
                        <div className="flex items-center gap-3 font-mono tabular-nums">
                          <span className="font-medium text-zinc-100">
                            {group.files.length} copies
                          </span>
                          <span className="text-zinc-400">
                            {formatBytes(group.file_size)} each
                          </span>
                          <span className="text-zinc-300">
                            {formatBytes(group.wasted_bytes)} wasted
                          </span>
                          <span className="hidden text-[11px] text-zinc-600 sm:inline">
                            {group.hash.slice(0, 12)}
                          </span>
                        </div>

                        <button
                          type="button"
                          disabled={eligibleExtras.length === 0}
                          onClick={() => toggleDuplicatesKeepFirst(group)}
                          className="rounded border border-zinc-700 bg-zinc-900 px-2.5 py-1 text-xs font-medium text-zinc-200 hover:bg-zinc-800 disabled:opacity-40"
                        >
                          {allExtrasStaged
                            ? "Deselect Extras"
                            : "Stage Extras (Keep 1st)"}
                        </button>
                      </div>

                      <div className="divide-y divide-zinc-800/60">
                        {group.files.map((file, idx) => {
                          const staged = stagedPaths.has(file.path);
                          return (
                            <div
                              key={file.path}
                              onClick={(e) => {
                                if (shouldIgnoreRowClick(e.target)) return;
                                handleSelectExactRow(
                                  group,
                                  idx,
                                  file,
                                  e.shiftKey
                                );
                              }}
                              onContextMenu={(e) => {
                                e.preventDefault();
                                setMenuState({
                                  x: e.clientX,
                                  y: e.clientY,
                                  item: duplicateFileToStaged(group, file),
                                  isProtected: file.is_protected,
                                });
                              }}
                              className={`flex items-center justify-between gap-3 px-3.5 py-1.5 text-xs hover:bg-zinc-800/35 ${
                                file.is_protected ? "" : "cursor-pointer"
                              } ${staged ? "bg-zinc-800/45" : ""}`}
                            >
                              <div className="flex min-w-0 items-center gap-2.5">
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
                                    handleSelectExactRow(
                                      group,
                                      idx,
                                      file,
                                      e.shiftKey
                                    );
                                  }}
                                  onChange={() => {}}
                                  className="h-4 w-4 rounded border-zinc-700 bg-zinc-950 accent-zinc-200 disabled:opacity-30"
                                />
                                <span className="truncate font-mono text-zinc-200">
                                  {file.path}
                                </span>
                                {idx === 0 && (
                                  <span className="rounded bg-zinc-800 px-1.5 py-0.5 text-[10px] text-zinc-400">
                                    1st
                                  </span>
                                )}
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
                              </div>
                              <div className="flex shrink-0 items-center gap-2">
                                <span className="text-zinc-500 tabular-nums">
                                  {formatUnixSeconds(file.modified_at)}
                                </span>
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
                                    onRequestDeleteItem(
                                      duplicateFileToStaged(group, file)
                                    )
                                  }
                                  className="rounded p-1.5 text-zinc-500 hover:bg-rose-500/15 hover:text-rose-400 disabled:opacity-25"
                                >
                                  <Trash2 className="h-4 w-4" />
                                </button>
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  );
                })}
                {exactResult.groups.length > groupLimit && (
                  <div className="flex items-center justify-between rounded-lg border border-zinc-800/90 bg-[#111113] px-4 py-2.5 text-xs text-zinc-400">
                    <span className="tabular-nums">
                      Showing {groupLimit} of {exactResult.groups.length} groups
                    </span>
                    <button
                      type="button"
                      onClick={() => setGroupLimit((n) => n + GROUPS_PAGE_SIZE)}
                      className="rounded-md border border-zinc-700 bg-zinc-900 px-3 py-1.5 text-xs font-medium text-zinc-200 hover:bg-zinc-800"
                    >
                      Show {Math.min(GROUPS_PAGE_SIZE, exactResult.groups.length - groupLimit)} more
                    </button>
                  </div>
                )}
              </div>
            )}
          </>
        ) : (
          !scanning && (
            <div className="rounded-lg border border-zinc-800/80 bg-zinc-900/20 px-6 py-14 text-center text-xs text-zinc-500">
              Select a drive, <strong className="text-zinc-300">All Local Drives</strong>, or browse to a folder to find exact duplicates using size +{" "}
              <span className="font-mono text-zinc-400">blake3</span>.
            </div>
          )
        )
      ) : showSimilarResults ? (
        <>
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-zinc-800/80 bg-zinc-900/20 px-4 py-2.5 text-xs text-zinc-400 tabular-nums">
            <div className="flex flex-wrap items-center gap-6">
              <span>
                Groups{" "}
                <strong className="font-mono font-medium text-zinc-100">
                  {formatNumber(similarResult.groups.length)}
                </strong>
              </span>
              <span>
                Potential Savings{" "}
                <strong className="font-mono font-medium text-zinc-100">
                  {formatBytes(similarResult.total_savings_bytes)}
                </strong>
              </span>
              <span>
                Analyzed{" "}
                <strong className="font-mono font-medium text-zinc-100">
                  {formatNumber(similarResult.candidates_analyzed)}
                </strong>{" "}
                of {formatNumber(similarResult.files_examined)} files
              </span>
              <span>
                Time{" "}
                <strong className="font-mono font-medium text-zinc-200">
                  {formatDuration(similarResult.duration_ms)}
                </strong>
              </span>
            </div>

            {similarResult.groups.length > 0 && (
              <div className="flex items-center gap-2">
                {stagedCount > 0 && (
                  <button
                    type="button"
                    onClick={onClearStaged}
                    className="rounded border border-zinc-800 bg-zinc-900 px-2.5 py-1 text-xs font-medium text-zinc-400 hover:bg-zinc-800 hover:text-zinc-200"
                  >
                    Clear
                  </button>
                )}
                <button
                  type="button"
                  onClick={stageAllSimilarExtras}
                  className="rounded border border-zinc-700 bg-zinc-900 px-3 py-1 text-xs font-medium text-zinc-200 hover:bg-zinc-800"
                >
                  Select All Extras (Keep 1st)
                </button>
              </div>
            )}
          </div>

          {similarResult.groups.length === 0 ? (
            <div className="rounded-lg border border-zinc-800/80 bg-zinc-900/20 px-6 py-10 text-center text-xs text-zinc-500">
              No similar files found matching these settings.
            </div>
          ) : (
            <div className="space-y-3">
              {similarResult.groups.slice(0, groupLimit).map((group) => {
                const eligibleExtras = group.files
                  .slice(1)
                  .filter((f) => !f.is_protected && !f.is_git_repo);
                const allExtrasStaged =
                  eligibleExtras.length > 0 &&
                  eligibleExtras.every((f) => stagedPaths.has(f.path));

                return (
                  <div
                    key={group.id}
                    className="overflow-hidden rounded-lg border border-zinc-800/90 bg-zinc-900/20"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-800/90 bg-[#111113] px-3.5 py-2 text-xs">
                      <div className="flex flex-wrap items-center gap-3 tabular-nums">
                        <span className="font-medium text-zinc-100">
                          {group.reason}
                        </span>
                        <span className="font-mono text-zinc-400">
                          {group.files.length} files
                        </span>
                        <span className="font-mono text-zinc-300">
                          {formatBytes(group.potential_savings_bytes)} recoverable
                        </span>
                      </div>

                      <button
                        type="button"
                        disabled={eligibleExtras.length === 0}
                        onClick={() => toggleSimilarKeepFirst(group)}
                        className="rounded border border-zinc-700 bg-zinc-900 px-2.5 py-1 text-xs font-medium text-zinc-200 hover:bg-zinc-800 disabled:opacity-40"
                      >
                        {allExtrasStaged
                          ? "Deselect Extras"
                          : "Stage Extras (Keep 1st)"}
                      </button>
                    </div>

                    <div className="divide-y divide-zinc-800/60">
                      {group.files.map((file, idx) => {
                        const staged = stagedPaths.has(file.path);
                        return (
                          <div
                            key={file.path}
                            onClick={(e) => {
                              if (shouldIgnoreRowClick(e.target)) return;
                              handleSelectSimilarRow(
                                group,
                                idx,
                                file,
                                e.shiftKey
                              );
                            }}
                            onContextMenu={(e) => {
                              e.preventDefault();
                              setMenuState({
                                x: e.clientX,
                                y: e.clientY,
                                item: similarFileToStaged(group, file),
                                isProtected: file.is_protected,
                              });
                            }}
                            className={`flex items-center justify-between gap-3 px-3.5 py-1.5 text-xs hover:bg-zinc-800/35 ${
                              file.is_protected ? "" : "cursor-pointer"
                            } ${staged ? "bg-zinc-800/45" : ""}`}
                          >
                            <div className="flex min-w-0 items-center gap-2.5">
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
                                  handleSelectSimilarRow(
                                    group,
                                    idx,
                                    file,
                                    e.shiftKey
                                  );
                                }}
                                onChange={() => {}}
                                className="h-4 w-4 rounded border-zinc-700 bg-zinc-950 accent-zinc-200 disabled:opacity-30"
                              />
                              <span className="truncate font-mono text-zinc-200">
                                {file.path}
                              </span>
                              {idx === 0 && (
                                <span className="rounded bg-zinc-800 px-1.5 py-0.5 text-[10px] text-zinc-400">
                                  1st
                                </span>
                              )}
                              <span className="shrink-0 rounded border border-zinc-700 bg-zinc-900 px-1.5 py-0.5 font-mono text-[10px] text-zinc-300 tabular-nums">
                                {file.similarity_percent}%
                              </span>
                              {file.detail && (
                                <span className="shrink-0 rounded bg-zinc-800/80 px-1.5 py-0.5 font-mono text-[10px] text-zinc-400">
                                  {file.detail}
                                </span>
                              )}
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
                            </div>
                            <div className="flex shrink-0 items-center gap-2.5">
                              <span className="font-mono text-zinc-300 tabular-nums">
                                {formatBytes(file.size)}
                              </span>
                              <span className="text-zinc-500 tabular-nums">
                                {formatUnixSeconds(file.modified_at)}
                              </span>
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
                                  onRequestDeleteItem(
                                    similarFileToStaged(group, file)
                                  )
                                }
                                className="rounded p-1.5 text-zinc-500 hover:bg-rose-500/15 hover:text-rose-400 disabled:opacity-25"
                              >
                                <Trash2 className="h-4 w-4" />
                              </button>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                );
              })}
              {similarResult.groups.length > groupLimit && (
                <div className="flex items-center justify-between rounded-lg border border-zinc-800/90 bg-[#111113] px-4 py-2.5 text-xs text-zinc-400">
                  <span className="tabular-nums">
                    Showing {groupLimit} of {similarResult.groups.length} groups
                  </span>
                  <button
                    type="button"
                    onClick={() => setGroupLimit((n) => n + GROUPS_PAGE_SIZE)}
                    className="rounded-md border border-zinc-700 bg-zinc-900 px-3 py-1.5 text-xs font-medium text-zinc-200 hover:bg-zinc-800"
                  >
                    Show {Math.min(GROUPS_PAGE_SIZE, similarResult.groups.length - groupLimit)} more
                  </button>
                </div>
              )}
            </div>
          )}
        </>
      ) : (
        !scanning && (
          <div className="rounded-lg border border-zinc-800/80 bg-zinc-900/20 px-6 py-14 text-center text-xs text-zinc-500">
            Select <strong className="text-zinc-300">All Local Drives</strong> or a drive/folder and click{" "}
            <strong className="text-zinc-300">Find Similar</strong> to scan with system-noise folders automatically skipped.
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
                {
                  id: "stage",
                  label: stagedPaths.has(menuState.item.path)
                    ? "Unstage File"
                    : "Stage to Review Queue",
                  disabled: menuState.isProtected,
                  onSelect: () => onToggleStage(menuState.item),
                },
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
