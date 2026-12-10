import { useEffect, useMemo, useRef, useState } from "react";
import { ExternalLink, Trash2, X } from "lucide-react";
import type {
  CleanupCandidate,
  SmartCleanupProgress,
  SmartScanResult,
  StagedItem,
} from "../types/diskgate";
import { formatBytes, formatDuration, formatNumber } from "../lib/format";
import {
  clearShiftTextSelection,
  computeRangeIndices,
  getSelectionSummary,
  shouldIgnoreRowClick,
} from "../lib/selection";
import {
  cancelSmartCleanup,
  extractErrorMessage,
  listenSmartCleanupProgress,
  pickFolderDialog,
  revealInExplorer,
  scanSmartCleanup,
} from "../lib/tauri";
import { TriStateCheckbox } from "./TriStateCheckbox";

interface SmartCleanupProps {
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

const STORAGE_KEY_ROOTS = "diskgate.smartCleanupRoots";
const PAGE_SIZE = 100;

export function SmartCleanup({
  stagedPaths,
  stagedCount,
  deletedBatch,
  onToggleStage,
  onStageMany,
  onUnstageMany,
  onClearStaged,
  onRequestDeleteItem,
  onOpenConfirmModal,
}: SmartCleanupProps) {
  const [searchRoots, setSearchRoots] = useState<string[]>(() => {
    try {
      const saved = window.localStorage.getItem(STORAGE_KEY_ROOTS);
      if (saved) {
        const parsed = JSON.parse(saved);
        if (Array.isArray(parsed)) return parsed.filter((s) => typeof s === "string");
      }
    } catch {
      // Ignore storage error
    }
    return [];
  });
  const [ignoreMinAge, setIgnoreMinAge] = useState<boolean>(true);
  const [scanning, setScanning] = useState(false);
  const [progress, setProgress] = useState<SmartCleanupProgress | null>(null);
  const [result, setResult] = useState<SmartScanResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [categoryFilter, setCategoryFilter] = useState<string>("all");
  const [visibleLimit, setVisibleLimit] = useState<number>(PAGE_SIZE);
  const lastAnchorRef = useRef<number | null>(null);

  useEffect(() => {
    let unlisten: (() => void) | undefined;
    void listenSmartCleanupProgress((p) => {
      setProgress(p);
    }).then((fn) => {
      unlisten = fn;
    });
    return () => {
      if (unlisten) unlisten();
    };
  }, []);

  useEffect(() => {
    if (!deletedBatch || deletedBatch.paths.length === 0) return;
    const removed = new Set(deletedBatch.paths.map((p) => p.toLowerCase()));
    setResult((prev) => {
      if (!prev) return prev;
      const remaining = prev.candidates.filter(
        (c) => !removed.has(c.path.toLowerCase())
      );
      if (remaining.length === prev.candidates.length) return prev;
      const total_reclaimable_bytes = remaining.reduce(
        (acc, c) => acc + c.size_bytes,
        0
      );
      return { ...prev, candidates: remaining, total_reclaimable_bytes };
    });
  }, [deletedBatch]);

  useEffect(() => {
    setVisibleLimit(PAGE_SIZE);
    lastAnchorRef.current = null;
  }, [categoryFilter, result]);

  useEffect(() => {
    try {
      window.localStorage.setItem(
        STORAGE_KEY_ROOTS,
        JSON.stringify(searchRoots)
      );
    } catch {
      // Ignore storage error
    }
  }, [searchRoots]);

  const handleScan = async (rootsOverride?: string[]) => {
    setScanning(true);
    setError(null);
    setProgress({
      rules_done: 0,
      total_rules: 0,
      current_rule: "Initializing cleanup rules…",
      current_path: "",
      candidates_found: 0,
      bytes_found: 0,
      elapsed_ms: 0,
    });
    try {
      const res = await scanSmartCleanup(
        rootsOverride ?? searchRoots,
        ignoreMinAge
      );
      setResult(res);
    } catch (err) {
      setError(extractErrorMessage(err));
    } finally {
      setScanning(false);
    }
  };

  const handleCancel = async () => {
    try {
      await cancelSmartCleanup();
    } catch (err) {
      setError(extractErrorMessage(err));
    }
  };

  const handleAddRoot = async () => {
    try {
      const picked = await pickFolderDialog(
        "Select Project Folder to Scan for node_modules, venv, target"
      );
      if (picked && !searchRoots.includes(picked)) {
        setSearchRoots((prev) => [...prev, picked]);
      }
    } catch (err) {
      setError(extractErrorMessage(err));
    }
  };

  const handleReveal = async (targetPath: string) => {
    setError(null);
    try {
      await revealInExplorer(targetPath);
    } catch (err) {
      setError(extractErrorMessage(err));
    }
  };

  const filteredCandidates = useMemo(() => {
    const list = result?.candidates ?? [];
    if (categoryFilter === "all") return list;
    return list.filter((c) => c.category === categoryFilter);
  }, [result, categoryFilter]);

  const stageAllSafe = () => {
    if (!result) return;
    const safeItems: StagedItem[] = result.candidates
      .filter(
        (c) =>
          c.risk.toLowerCase() === "safe" && !c.is_protected && !c.is_git_repo
      )
      .map((c) => ({
        path: c.path,
        name: `${c.rule_name}: ${c.path.split("\\").pop() ?? c.path}`,
        size: c.size_bytes,
        is_dir: c.is_dir,
        source: `smart_cleanup:${c.rule_id}`,
        is_git_repo: c.is_git_repo,
      }));
    if (safeItems.length > 0) {
      onStageMany(safeItems);
    }
  };

  const toStagedItem = (c: CleanupCandidate): StagedItem => ({
    path: c.path,
    name: `${c.rule_name}: ${c.path.split("\\").pop() ?? c.path}`,
    size: c.size_bytes,
    is_dir: c.is_dir,
    source: `smart_cleanup:${c.rule_id}`,
    is_git_repo: c.is_git_repo,
  });

  const selection = useMemo(
    () =>
      getSelectionSummary(
        filteredCandidates,
        (c) => !c.is_protected,
        (c) => stagedPaths.has(c.path)
      ),
    [filteredCandidates, stagedPaths]
  );

  const handleToggleAllVisible = () => {
    const eligible = filteredCandidates.filter((c) => !c.is_protected);
    if (eligible.length === 0) return;
    if (selection.allSelected) {
      onUnstageMany(eligible.map((c) => c.path));
    } else {
      onStageMany(eligible.map(toStagedItem));
    }
  };

  const handleSelectRow = (
    index: number,
    c: CleanupCandidate,
    shiftKey: boolean
  ) => {
    if (c.is_protected) return;
    clearShiftTextSelection(shiftKey);
    const anchor = lastAnchorRef.current;
    if (shiftKey && anchor !== null) {
      const [start, end] = computeRangeIndices(anchor, index);
      const range = filteredCandidates
        .slice(start, end + 1)
        .filter((item) => !item.is_protected);
      const shouldStage = !stagedPaths.has(c.path);
      if (shouldStage) {
        onStageMany(range.map(toStagedItem));
      } else {
        onUnstageMany(range.map((item) => item.path));
      }
    } else {
      onToggleStage(toStagedItem(c));
    }
    lastAnchorRef.current = index;
  };

  const categories = [
    { id: "all", label: "All" },
    { id: "dev_cache", label: "Packages & Caches" },
    { id: "dev_bloat", label: "node_modules / venv / target" },
    { id: "browser_cache", label: "Browsers" },
    { id: "os_junk", label: "OS Temp" },
    { id: "ml_cache", label: "ML Weights" },
  ];

  return (
    <div className="space-y-4">
      {/* Controls */}
      <div className="flex flex-wrap items-center justify-between gap-2.5 rounded-lg border border-zinc-800/90 bg-zinc-900/30 p-3">
        <div className="flex flex-wrap items-center gap-2">
          {!scanning ? (
            <button
              type="button"
              onClick={() => void handleScan()}
              className="h-9 rounded-md bg-zinc-100 px-4 text-[13px] font-semibold text-zinc-950 hover:bg-white"
            >
              Scan Packages &amp; Caches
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
            onClick={() => void handleAddRoot()}
            disabled={scanning}
            className="h-9 rounded-md border border-zinc-700 bg-zinc-900 px-3.5 text-[13px] font-medium text-zinc-200 hover:bg-zinc-800 disabled:opacity-40"
          >
            + Add Project Folder
          </button>

          <label className="inline-flex h-9 cursor-pointer items-center gap-2 rounded-md border border-zinc-800 bg-[#0b0b0d] px-3 text-xs text-zinc-300">
            <input
              type="checkbox"
              checked={ignoreMinAge}
              onChange={(e) => setIgnoreMinAge(e.target.checked)}
              className="h-4 w-4 accent-zinc-200"
            />
            Include recent (ignore min age)
          </label>
        </div>

        {result && (
          <div className="flex items-center gap-4 text-xs text-zinc-400 tabular-nums">
            <span>
              Candidates{" "}
              <strong className="font-mono font-medium text-zinc-100">
                {result.candidates.length}
              </strong>
            </span>
            <span>
              Reclaimable{" "}
              <strong className="font-mono font-medium text-zinc-100">
                {formatBytes(result.total_reclaimable_bytes)}
              </strong>
            </span>
          </div>
        )}
      </div>

      {/* Custom Project Roots */}
      {searchRoots.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5 text-xs">
          <span className="text-zinc-500">Project roots:</span>
          {searchRoots.map((root) => (
            <span
              key={root}
              className="inline-flex items-center gap-1.5 rounded border border-zinc-800 bg-zinc-900 px-2 py-0.5 font-mono text-[11px] text-zinc-300"
            >
              {root}
              <button
                type="button"
                onClick={() =>
                  setSearchRoots((prev) => prev.filter((r) => r !== root))
                }
                className="text-zinc-500 hover:text-zinc-200"
              >
                <X className="h-3 w-3" />
              </button>
            </span>
          ))}
        </div>
      )}

      {error && (
        <div className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-3.5 py-2.5 text-xs text-rose-200">
          {error}
        </div>
      )}

      {scanning && progress && (
        <div className="space-y-2 rounded-lg border border-zinc-800 bg-zinc-900/50 px-4 py-3 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="font-medium text-zinc-200">
              Scanning:{" "}
              <span className="text-zinc-400">{progress.current_rule}</span>
            </span>
            <div className="flex flex-wrap items-center gap-4 font-mono text-zinc-400 tabular-nums">
              {progress.total_rules > 0 && (
                <span>
                  {progress.rules_done} / {progress.total_rules} rules
                </span>
              )}
              <span>{formatNumber(progress.candidates_found)} found</span>
              <span>{formatBytes(progress.bytes_found)}</span>
              <span>{formatDuration(progress.elapsed_ms)}</span>
            </div>
          </div>
          <div className="h-1.5 overflow-hidden rounded-full bg-zinc-800">
            <div
              className="h-full bg-zinc-200 transition-all duration-150"
              style={{
                width: `${
                  progress.total_rules > 0
                    ? Math.max(
                        6,
                        Math.round(
                          (progress.rules_done / progress.total_rules) * 100
                        )
                      )
                    : 10
                }%`,
              }}
            />
          </div>
          {progress.current_path && (
            <div className="truncate font-mono text-[11px] text-zinc-500">
              {progress.current_path}
            </div>
          )}
        </div>
      )}

      {result ? (
        <div className="overflow-hidden rounded-lg border border-zinc-800/90 bg-zinc-900/20">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-800/90 bg-[#111113] px-3 py-2">
            <div className="flex flex-wrap items-center gap-1">
              {categories.map((cat) => (
                <button
                  key={cat.id}
                  type="button"
                  onClick={() => setCategoryFilter(cat.id)}
                  className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors ${
                    categoryFilter === cat.id
                      ? "bg-zinc-800 text-zinc-100"
                      : "text-zinc-400 hover:text-zinc-200"
                  }`}
                >
                  {cat.label}
                </button>
              ))}
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {selection.selectedCount > 0 && (
                <span className="text-xs text-zinc-300 tabular-nums">
                  {selection.selectedCount} selected
                </span>
              )}
              {selection.selectedCount > 0 &&
                selection.selectedCount < stagedCount && (
                  <button
                    type="button"
                    onClick={() =>
                      onUnstageMany(
                        filteredCandidates
                          .filter((c) => stagedPaths.has(c.path))
                          .map((c) => c.path)
                      )
                    }
                    className="h-8 rounded-md border border-zinc-800 bg-zinc-900 px-2.5 text-xs font-medium text-zinc-400 hover:bg-zinc-800 hover:text-zinc-200"
                  >
                    Deselect View
                  </button>
                )}
              {stagedCount > 0 && (
                <button
                  type="button"
                  onClick={onClearStaged}
                  className="h-8 rounded-md border border-zinc-800 bg-zinc-900 px-2.5 text-xs font-medium text-zinc-400 hover:bg-zinc-800 hover:text-zinc-200"
                >
                  Clear
                </button>
              )}
              <button
                type="button"
                onClick={stageAllSafe}
                className="h-8 rounded-md border border-zinc-700 bg-zinc-900 px-3 text-xs font-medium text-zinc-200 hover:bg-zinc-800"
              >
                Stage All Safe
              </button>
              <button
                type="button"
                onClick={onOpenConfirmModal}
                disabled={stagedCount === 0}
                className="inline-flex h-8 items-center gap-1.5 rounded-md bg-rose-600 px-3 text-xs font-semibold text-white hover:bg-rose-500 disabled:border disabled:border-zinc-800 disabled:bg-zinc-900 disabled:text-zinc-600"
              >
                <Trash2 className="h-4 w-4" />
                {stagedCount > 0 ? `Delete (${stagedCount})…` : "Delete"}
              </button>
            </div>
          </div>

          {filteredCandidates.length > 0 ? (
            <>
              <div className="overflow-x-auto">
                <table className="w-full border-collapse text-left text-[13px]">
                  <thead>
                    <tr className="border-b border-zinc-800/90 bg-[#0b0b0d] text-[11px] font-medium text-zinc-500">
                      <th className="w-10 px-3 py-2.5 text-center">
                        <TriStateCheckbox
                          checked={selection.allSelected}
                          indeterminate={selection.someSelected}
                          disabled={selection.selectableCount === 0}
                          title={
                            selection.allSelected
                              ? `Deselect all ${selection.selectableCount} item(s) in category`
                              : `Select all ${selection.selectableCount} non-protected item(s) in category`
                          }
                          ariaLabel="Select all cleanup targets in category"
                          onChange={handleToggleAllVisible}
                        />
                      </th>
                      <th className="px-3 py-2.5">Target</th>
                      <th className="w-20 px-3 py-2.5">Risk</th>
                      <th className="w-28 px-3 py-2.5 text-right">Size</th>
                      <th className="w-20 px-3 py-2.5 text-right">Files</th>
                      <th className="w-16 px-3 py-2.5 text-right">Age</th>
                      <th className="w-24 px-3 py-2.5 text-right">Actions</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-zinc-800/60">
                    {filteredCandidates.slice(0, visibleLimit).map((c, idx) => {
                      const staged = stagedPaths.has(c.path);
                      return (
                        <tr
                          key={c.path}
                          onClick={(e) => {
                            if (shouldIgnoreRowClick(e.target)) return;
                            handleSelectRow(idx, c, e.shiftKey);
                          }}
                          className={`hover:bg-zinc-800/35 ${
                            c.is_protected ? "" : "cursor-pointer"
                          } ${staged ? "bg-zinc-800/45" : ""}`}
                        >
                          <td className="px-3 py-2 text-center">
                            <input
                              type="checkbox"
                              checked={staged}
                              disabled={c.is_protected}
                              title={
                                c.is_protected
                                  ? c.protection_reason ?? "Protected"
                                  : "Select item (Shift+Click for range)"
                              }
                              onClick={(e) => {
                                e.stopPropagation();
                                handleSelectRow(idx, c, e.shiftKey);
                              }}
                              onChange={() => {}}
                              className="h-4 w-4 rounded border-zinc-700 bg-zinc-950 accent-zinc-200 disabled:opacity-30"
                            />
                          </td>
                          <td className="max-w-xl px-3 py-2">
                            <div className="flex items-center gap-2">
                              <span className="font-medium text-zinc-100">
                                {c.rule_name}
                              </span>
                              {c.is_git_repo && (
                                <span
                                  title={
                                    c.protection_reason ??
                                    "Git repository (.git override required on execute)"
                                  }
                                  className="rounded border border-amber-500/30 bg-amber-500/10 px-1.5 py-0.5 text-[10px] font-medium text-amber-300"
                                >
                                  Git
                                </span>
                              )}
                              {c.is_protected && (
                                <span
                                  title={c.protection_reason ?? "Protected"}
                                  className="text-[11px] text-rose-400"
                                >
                                  Protected
                                </span>
                              )}
                            </div>
                            <div className="truncate font-mono text-[11px] text-zinc-500">
                              {c.path}
                            </div>
                          </td>
                          <td className="px-3 py-2 text-xs capitalize text-zinc-300">
                            {c.risk}
                          </td>
                          <td className="px-3 py-2 text-right font-mono text-xs text-zinc-200 tabular-nums">
                            {formatBytes(c.size_bytes)}
                          </td>
                          <td className="px-3 py-2 text-right font-mono text-xs text-zinc-400 tabular-nums">
                            {formatNumber(c.file_count)}
                          </td>
                          <td className="px-3 py-2 text-right font-mono text-xs text-zinc-500 tabular-nums">
                            {c.age_days !== null ? `${c.age_days}d` : "-"}
                          </td>
                          <td className="px-3 py-2 text-right">
                            <div className="inline-flex items-center gap-1.5">
                              <button
                                type="button"
                                title="Open in File Explorer"
                                onClick={() => void handleReveal(c.path)}
                                className="rounded p-1.5 text-zinc-500 hover:bg-zinc-800 hover:text-zinc-200"
                              >
                                <ExternalLink className="h-4 w-4" />
                              </button>
                              <button
                                type="button"
                                disabled={c.is_protected}
                                title={
                                  c.is_protected
                                    ? c.protection_reason ?? "Protected"
                                    : "Delete (Review & Confirm)"
                                }
                                onClick={() => onRequestDeleteItem(toStagedItem(c))}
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
              {filteredCandidates.length > visibleLimit && (
                <div className="flex items-center justify-between border-t border-zinc-800/90 bg-[#111113] px-4 py-2.5 text-xs text-zinc-400">
                  <span className="tabular-nums">
                    Showing {visibleLimit} of {filteredCandidates.length} targets
                  </span>
                  <button
                    type="button"
                    onClick={() => setVisibleLimit((n) => n + PAGE_SIZE)}
                    className="rounded-md border border-zinc-700 bg-zinc-900 px-3 py-1.5 text-xs font-medium text-zinc-200 hover:bg-zinc-800"
                  >
                    Show {Math.min(PAGE_SIZE, filteredCandidates.length - visibleLimit)}{" "}
                    more
                  </button>
                </div>
              )}
            </>
          ) : (
            <div className="px-6 py-10 text-center text-xs text-zinc-500">
              No targets found in this category.
            </div>
          )}
        </div>
      ) : (
        !scanning && (
          <div className="rounded-lg border border-zinc-800/80 bg-zinc-900/20 px-6 py-14 text-center text-xs text-zinc-500">
            Click &ldquo;Scan Packages &amp; Caches&rdquo; to detect{" "}
            <span className="font-mono text-zinc-400">
              npm / pnpm / pip / uv / cargo / node_modules / .venv / venv / target
            </span>{" "}
            read-only.
          </div>
        )
      )}
    </div>
  );
}
