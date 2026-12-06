import { useEffect, useMemo, useState } from "react";
import {
  ArrowUp,
  ArrowUpDown,
  ChevronRight,
  ExternalLink,
  File,
  Folder,
  FolderOpen,
  Lock,
  Play,
  Square,
} from "lucide-react";
import type {
  DriveInfo,
  FolderEntry,
  FolderListing,
  LargestFileEntry,
  ScanAnalytics,
  ScanProgress,
  ScanSummary,
  StagedItem,
} from "../types/diskgate";
import {
  formatBytes,
  formatDuration,
  formatNumber,
  formatUnixSeconds,
} from "../lib/format";
import { getScanAnalytics, revealInExplorer } from "../lib/tauri";
import { TreemapChart } from "./TreemapChart";

type ExplorerSubTab = "folders" | "largest" | "analytics";
type SortField = "size" | "name" | "files";

interface StorageExplorerProps {
  drives: DriveInfo[];
  isScanning: boolean;
  progress: ScanProgress | null;
  scanSummary: ScanSummary | null;
  currentListing: FolderListing | null;
  scanError: string | null;
  stagedPaths: Set<string>;
  onScanPath: (path: string) => void;
  onCancelScan: () => void;
  onPickFolder: () => Promise<void>;
  onNavigateFolder: (path: string) => void;
  onToggleStage: (item: StagedItem) => void;
}

export function StorageExplorer({
  drives,
  isScanning,
  progress,
  scanSummary,
  currentListing,
  scanError,
  stagedPaths,
  onScanPath,
  onCancelScan,
  onPickFolder,
  onNavigateFolder,
  onToggleStage,
}: StorageExplorerProps) {
  const [subTab, setSubTab] = useState<ExplorerSubTab>("folders");
  const [selectedDrive, setSelectedDrive] = useState<string>(
    drives[0]?.mount_point ?? "C:\\"
  );
  const [sortField, setSortField] = useState<SortField>("size");
  const [sortDesc, setSortDesc] = useState<boolean>(true);
  const [filterText, setFilterText] = useState<string>("");
  const [analytics, setAnalytics] = useState<ScanAnalytics | null>(null);

  useEffect(() => {
    if (!scanSummary || subTab !== "analytics") return;
    let active = true;
    void getScanAnalytics(currentListing?.current_path).then((res) => {
      if (active) setAnalytics(res);
    }).catch(() => {});
    return () => {
      active = false;
    };
  }, [scanSummary, subTab, currentListing?.current_path]);

  const activeDriveValue = useMemo(() => {
    if (scanSummary?.root_path) return scanSummary.root_path;
    return drives[0]?.mount_point ?? selectedDrive;
  }, [drives, scanSummary, selectedDrive]);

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

  const renderSafetyBadge = (isProtected: boolean, reason: string | null) => {
    if (!isProtected) {
      return (
        <span className="inline-flex items-center rounded bg-zinc-800 px-1.5 py-0.5 text-[11px] font-medium text-zinc-400">
          Stageable
        </span>
      );
    }
    return (
      <span
        title={reason ?? "Protected system or repository path"}
        className="inline-flex items-center gap-1 rounded bg-rose-500/15 px-1.5 py-0.5 text-[11px] font-medium text-rose-300 ring-1 ring-rose-500/30"
      >
        <Lock className="h-3 w-3" />
        Protected
      </span>
    );
  };

  const stageFolderEntry = (entry: FolderEntry) => {
    onToggleStage({
      path: entry.path,
      name: entry.name,
      size: entry.size,
      is_dir: entry.is_dir,
      source: "storage_explorer",
    });
  };

  const stageLargestFile = (file: LargestFileEntry) => {
    onToggleStage({
      path: file.path,
      name: file.name,
      size: file.size,
      is_dir: false,
      source: "largest_files",
    });
  };

  return (
    <div className="space-y-4">
      {/* Top Action Bar */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-zinc-800 bg-zinc-900/60 p-3.5">
        <div className="flex flex-wrap items-center gap-2">
          <select
            value={selectedDrive}
            onChange={(e) => setSelectedDrive(e.target.value)}
            disabled={isScanning}
            className="rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-2 text-sm text-zinc-100 focus:border-emerald-500 focus:outline-none"
          >
            {drives.map((d) => (
              <option key={d.mount_point} value={d.mount_point}>
                {d.mount_point} — {d.name} ({formatBytes(d.used_bytes)} used)
              </option>
            ))}
          </select>

          {!isScanning ? (
            <button
              type="button"
              onClick={() => onScanPath(selectedDrive)}
              className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3.5 py-2 text-sm font-semibold text-white transition-colors hover:bg-emerald-500"
            >
              <Play className="h-4 w-4" />
              Scan Drive
            </button>
          ) : (
            <button
              type="button"
              onClick={onCancelScan}
              className="inline-flex items-center gap-1.5 rounded-lg bg-rose-600 px-3.5 py-2 text-sm font-semibold text-white transition-colors hover:bg-rose-500"
            >
              <Square className="h-3.5 w-3.5 fill-current" />
              Cancel Scan
            </button>
          )}

          <button
            type="button"
            onClick={() => void onPickFolder()}
            disabled={isScanning}
            className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-2 text-sm font-medium text-zinc-200 transition-colors hover:bg-zinc-800 disabled:opacity-50"
          >
            <FolderOpen className="h-4 w-4 text-emerald-400" />
            Pick Folder
          </button>
        </div>

        <input
          type="text"
          value={filterText}
          onChange={(e) => setFilterText(e.target.value)}
          placeholder="Filter current view…"
          className="w-56 rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-1.5 text-sm text-zinc-100 placeholder:text-zinc-500 focus:border-emerald-500 focus:outline-none"
        />
      </div>

      {/* Live Progress Banner */}
      {isScanning && (
        <div className="rounded-xl border border-sky-500/30 bg-sky-500/10 p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-sm font-semibold text-sky-300">
              <span className="h-2 w-2 animate-pulse rounded-full bg-sky-400" />
              Scanning{" "}
              <span className="font-mono text-sky-200">
                {progress?.root_path ?? activeDriveValue}
              </span>
            </div>
            <div className="flex items-center gap-4 text-xs text-zinc-300 tabular-nums">
              <span>
                Files: {formatNumber(progress?.files_scanned ?? 0)}
              </span>
              <span>
                Folders: {formatNumber(progress?.dirs_scanned ?? 0)}
              </span>
              <span>Size: {formatBytes(progress?.bytes_scanned ?? 0)}</span>
              <span>
                Elapsed: {formatDuration(progress?.elapsed_ms ?? 0)}
              </span>
            </div>
          </div>
          {progress?.current_path && (
            <div className="mt-2 truncate font-mono text-xs text-zinc-400">
              {progress.current_path}
            </div>
          )}
        </div>
      )}

      {/* Error Banner */}
      {scanError && (
        <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 px-4 py-3 text-sm text-rose-200">
          {scanError}
        </div>
      )}

      {/* Summary Metrics Strip */}
      {scanSummary && (
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-5">
          <div className="rounded-lg border border-zinc-800/80 bg-zinc-900/50 px-3.5 py-2.5">
            <div className="text-[11px] text-zinc-400">Scanned Size</div>
            <div className="mt-0.5 text-base font-semibold text-zinc-100 tabular-nums">
              {formatBytes(scanSummary.total_bytes)}
            </div>
          </div>
          <div className="rounded-lg border border-zinc-800/80 bg-zinc-900/50 px-3.5 py-2.5">
            <div className="text-[11px] text-zinc-400">Files</div>
            <div className="mt-0.5 text-base font-semibold text-zinc-100 tabular-nums">
              {formatNumber(scanSummary.total_files)}
            </div>
          </div>
          <div className="rounded-lg border border-zinc-800/80 bg-zinc-900/50 px-3.5 py-2.5">
            <div className="text-[11px] text-zinc-400">Directories</div>
            <div className="mt-0.5 text-base font-semibold text-zinc-100 tabular-nums">
              {formatNumber(scanSummary.total_dirs)}
            </div>
          </div>
          <div className="rounded-lg border border-zinc-800/80 bg-zinc-900/50 px-3.5 py-2.5">
            <div className="text-[11px] text-zinc-400">Skipped (Locked)</div>
            <div className="mt-0.5 text-base font-semibold text-zinc-300 tabular-nums">
              {formatNumber(scanSummary.skipped_entries)}
            </div>
          </div>
          <div className="rounded-lg border border-zinc-800/80 bg-zinc-900/50 px-3.5 py-2.5">
            <div className="text-[11px] text-zinc-400">Scan Time</div>
            <div className="mt-0.5 text-base font-semibold text-emerald-400 tabular-nums">
              {formatDuration(scanSummary.duration_ms)}
            </div>
          </div>
        </div>
      )}

      {/* Sub-tabs */}
      {scanSummary ? (
        <div className="overflow-hidden rounded-xl border border-zinc-800 bg-zinc-900/40">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-800 bg-zinc-900/80 px-4 py-2.5">
            <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={() => setSubTab("folders")}
                className={`rounded-lg px-3 py-1.5 text-xs font-semibold transition-colors ${
                  subTab === "folders"
                    ? "bg-zinc-800 text-zinc-100"
                    : "text-zinc-400 hover:text-zinc-200"
                }`}
              >
                Folders &amp; Files
              </button>
              <button
                type="button"
                onClick={() => setSubTab("largest")}
                className={`rounded-lg px-3 py-1.5 text-xs font-semibold transition-colors ${
                  subTab === "largest"
                    ? "bg-zinc-800 text-zinc-100"
                    : "text-zinc-400 hover:text-zinc-200"
                }`}
              >
                Top 100 Largest Files ({scanSummary.largest_files.length})
              </button>
              <button
                type="button"
                onClick={() => setSubTab("analytics")}
                className={`rounded-lg px-3 py-1.5 text-xs font-semibold transition-colors ${
                  subTab === "analytics"
                    ? "bg-zinc-800 text-zinc-100"
                    : "text-zinc-400 hover:text-zinc-200"
                }`}
              >
                Visual Map &amp; Analytics
              </button>
            </div>

            {subTab !== "largest" && currentListing && (
              <div className="flex items-center gap-1.5 overflow-x-auto text-xs">
                {currentListing.parent_path && (
                  <button
                    type="button"
                    onClick={() =>
                      onNavigateFolder(currentListing.parent_path!)
                    }
                    className="inline-flex items-center gap-1 rounded border border-zinc-700 bg-zinc-950 px-2 py-1 text-zinc-300 hover:bg-zinc-800"
                  >
                    <ArrowUp className="h-3 w-3" />
                    Up
                  </button>
                )}
                {currentListing.breadcrumbs.map((bc, idx) => (
                  <div key={bc.path} className="flex items-center gap-1">
                    {idx > 0 && (
                      <ChevronRight className="h-3.5 w-3.5 text-zinc-600" />
                    )}
                    <button
                      type="button"
                      onClick={() => onNavigateFolder(bc.path)}
                      className={`rounded px-1.5 py-0.5 font-mono transition-colors ${
                        idx === currentListing.breadcrumbs.length - 1
                          ? "bg-zinc-800 font-semibold text-emerald-300"
                          : "text-zinc-400 hover:bg-zinc-800 hover:text-zinc-200"
                      }`}
                    >
                      {bc.name}
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>

          {subTab === "folders" ? (
            <div className="overflow-x-auto">
              <table className="w-full border-collapse text-left text-sm">
                <thead>
                  <tr className="border-b border-zinc-800/80 bg-zinc-950/60 text-xs font-medium text-zinc-400">
                    <th className="w-10 px-3 py-2.5 text-center">Stage</th>
                    <th className="px-3 py-2.5">
                      <button
                        type="button"
                        onClick={() => toggleSort("name")}
                        className="inline-flex items-center gap-1 hover:text-zinc-200"
                      >
                        Name
                        <ArrowUpDown className="h-3 w-3" />
                      </button>
                    </th>
                    <th className="w-32 px-3 py-2.5 text-right">
                      <button
                        type="button"
                        onClick={() => toggleSort("size")}
                        className="inline-flex items-center gap-1 hover:text-zinc-200"
                      >
                        Size
                        <ArrowUpDown className="h-3 w-3" />
                      </button>
                    </th>
                    <th className="w-40 px-3 py-2.5">Share of Folder</th>
                    <th className="w-24 px-3 py-2.5 text-right">
                      <button
                        type="button"
                        onClick={() => toggleSort("files")}
                        className="inline-flex items-center gap-1 hover:text-zinc-200"
                      >
                        Files
                        <ArrowUpDown className="h-3 w-3" />
                      </button>
                    </th>
                    <th className="w-28 px-3 py-2.5">Modified</th>
                    <th className="w-28 px-3 py-2.5">Safety</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-zinc-800/60">
                  {sortedEntries.length === 0 ? (
                    <tr>
                      <td
                        colSpan={7}
                        className="px-4 py-8 text-center text-sm text-zinc-500"
                      >
                        No entries in this folder match your filter.
                      </td>
                    </tr>
                  ) : (
                    sortedEntries.map((entry) => {
                      const staged = stagedPaths.has(entry.path);
                      const pct = Math.min(
                        100,
                        Math.max(0, entry.percent_of_parent)
                      );
                      return (
                        <tr
                          key={entry.path}
                          className={`transition-colors hover:bg-zinc-800/40 ${
                            staged ? "bg-amber-500/5" : ""
                          }`}
                        >
                          <td className="px-3 py-2 text-center">
                            <input
                              type="checkbox"
                              checked={staged}
                              disabled={entry.is_protected}
                              title={
                                entry.is_protected
                                  ? entry.protection_reason ??
                                    "Protected path cannot be staged"
                                  : "Add to Review Queue"
                              }
                              onChange={() => stageFolderEntry(entry)}
                              className="h-4 w-4 rounded border-zinc-700 bg-zinc-950 accent-emerald-500 disabled:cursor-not-allowed disabled:opacity-40"
                            />
                          </td>
                          <td className="max-w-md px-3 py-2">
                            {entry.is_dir ? (
                              <button
                                type="button"
                                onClick={() => onNavigateFolder(entry.path)}
                                className="flex items-center gap-2 text-left font-medium text-zinc-100 hover:text-emerald-300"
                              >
                                <Folder className="h-4 w-4 shrink-0 text-amber-400" />
                                <span className="truncate">{entry.name}</span>
                              </button>
                            ) : (
                              <div className="flex items-center gap-2 text-zinc-300">
                                <File className="h-4 w-4 shrink-0 text-zinc-500" />
                                <span className="truncate">{entry.name}</span>
                              </div>
                            )}
                          </td>
                          <td className="px-3 py-2 text-right font-mono text-xs font-semibold text-zinc-200 tabular-nums">
                            {formatBytes(entry.size)}
                          </td>
                          <td className="px-3 py-2">
                            <div className="flex items-center gap-2">
                              <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-zinc-800">
                                <div
                                  className="h-full rounded-full bg-emerald-500"
                                  style={{ width: `${pct}%` }}
                                />
                              </div>
                              <span className="w-11 text-right text-[11px] text-zinc-400 tabular-nums">
                                {pct.toFixed(1)}%
                              </span>
                            </div>
                          </td>
                          <td className="px-3 py-2 text-right text-xs text-zinc-400 tabular-nums">
                            {formatNumber(entry.file_count)}
                          </td>
                          <td className="px-3 py-2 text-xs text-zinc-400 tabular-nums">
                            {formatUnixSeconds(entry.modified_at)}
                          </td>
                          <td className="px-3 py-2">
                            <div className="flex items-center justify-between gap-1.5">
                              {renderSafetyBadge(
                                entry.is_protected,
                                entry.protection_reason
                              )}
                              <button
                                type="button"
                                title="Reveal in File Explorer"
                                onClick={() => void revealInExplorer(entry.path)}
                                className="rounded p-1 text-zinc-500 transition-colors hover:bg-zinc-800 hover:text-zinc-200"
                              >
                                <ExternalLink className="h-3.5 w-3.5" />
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
              <table className="w-full border-collapse text-left text-sm">
                <thead>
                  <tr className="border-b border-zinc-800/80 bg-zinc-950/60 text-xs font-medium text-zinc-400">
                    <th className="w-10 px-3 py-2.5 text-center">Stage</th>
                    <th className="w-12 px-3 py-2.5 text-right">#</th>
                    <th className="px-3 py-2.5">File &amp; Full Path</th>
                    <th className="w-32 px-3 py-2.5 text-right">Size</th>
                    <th className="w-28 px-3 py-2.5">Modified</th>
                    <th className="w-28 px-3 py-2.5">Safety</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-zinc-800/60">
                  {filteredLargest.map((file, idx) => {
                    const staged = stagedPaths.has(file.path);
                    return (
                      <tr
                        key={file.path}
                        className={`transition-colors hover:bg-zinc-800/40 ${
                          staged ? "bg-amber-500/5" : ""
                        }`}
                      >
                        <td className="px-3 py-2 text-center">
                          <input
                            type="checkbox"
                            checked={staged}
                            disabled={file.is_protected}
                            title={
                              file.is_protected
                                ? file.protection_reason ??
                                  "Protected path cannot be staged"
                                : "Add to Review Queue"
                            }
                            onChange={() => stageLargestFile(file)}
                            className="h-4 w-4 rounded border-zinc-700 bg-zinc-950 accent-emerald-500 disabled:cursor-not-allowed disabled:opacity-40"
                          />
                        </td>
                        <td className="px-3 py-2 text-right text-xs text-zinc-500 tabular-nums">
                          {idx + 1}
                        </td>
                        <td className="max-w-xl px-3 py-2">
                          <div className="font-medium text-zinc-100">
                            {file.name}
                          </div>
                          <div className="truncate font-mono text-[11px] text-zinc-400">
                            {file.path}
                          </div>
                        </td>
                        <td className="px-3 py-2 text-right font-mono text-xs font-semibold text-amber-300 tabular-nums">
                          {formatBytes(file.size)}
                        </td>
                        <td className="px-3 py-2 text-xs text-zinc-400 tabular-nums">
                          {formatUnixSeconds(file.modified_at)}
                        </td>
                        <td className="px-3 py-2">
                          <div className="flex items-center justify-between gap-1.5">
                            {renderSafetyBadge(
                              file.is_protected,
                              file.protection_reason
                            )}
                            <button
                              type="button"
                              title="Reveal in File Explorer"
                              onClick={() => void revealInExplorer(file.path)}
                              className="rounded p-1 text-zinc-500 transition-colors hover:bg-zinc-800 hover:text-zinc-200"
                            >
                              <ExternalLink className="h-3.5 w-3.5" />
                            </button>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          ) : (
            <div className="space-y-6 p-4">
              {analytics ? (
                <>
                  <TreemapChart
                    nodes={analytics.treemap}
                    onDrillDown={(p) => onNavigateFolder(p)}
                  />

                  <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
                    <div className="rounded-xl border border-zinc-800 bg-zinc-950/60 p-4">
                      <h4 className="mb-3 text-xs font-semibold uppercase tracking-wider text-zinc-400">
                        Top File Extensions
                      </h4>
                      <div className="space-y-2.5">
                        {analytics.extensions.slice(0, 10).map((ext) => (
                          <div key={ext.extension} className="space-y-1">
                            <div className="flex items-center justify-between text-xs">
                              <span className="font-mono text-zinc-200">
                                {ext.extension}{" "}
                                <span className="text-zinc-500">
                                  ({formatNumber(ext.file_count)})
                                </span>
                              </span>
                              <span className="font-mono text-zinc-300 tabular-nums">
                                {formatBytes(ext.total_bytes)} (
                                {ext.percent.toFixed(1)}%)
                              </span>
                            </div>
                            <div className="h-1.5 overflow-hidden rounded-full bg-zinc-800">
                              <div
                                className="h-full rounded-full bg-emerald-500"
                                style={{
                                  width: `${Math.min(100, ext.percent)}%`,
                                }}
                              />
                            </div>
                          </div>
                        ))}
                      </div>
                    </div>

                    <div className="rounded-xl border border-zinc-800 bg-zinc-950/60 p-4">
                      <h4 className="mb-3 text-xs font-semibold uppercase tracking-wider text-zinc-400">
                        File Age Distribution
                      </h4>
                      <div className="space-y-2.5">
                        {analytics.age_buckets.map((bucket) => (
                          <div key={bucket.label} className="space-y-1">
                            <div className="flex items-center justify-between text-xs">
                              <span className="text-zinc-200">
                                {bucket.label}{" "}
                                <span className="text-zinc-500">
                                  ({formatNumber(bucket.file_count)})
                                </span>
                              </span>
                              <span className="font-mono text-zinc-300 tabular-nums">
                                {formatBytes(bucket.total_bytes)} (
                                {bucket.percent.toFixed(1)}%)
                              </span>
                            </div>
                            <div className="h-1.5 overflow-hidden rounded-full bg-zinc-800">
                              <div
                                className="h-full rounded-full bg-sky-500"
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
                <div className="py-10 text-center text-xs text-zinc-400">
                  Computing storage analytics…
                </div>
              )}
            </div>
          )}
        </div>
      ) : (
        !isScanning && (
          <div className="flex flex-col items-center justify-center rounded-xl border border-dashed border-zinc-800 bg-zinc-900/20 px-6 py-16 text-center">
            <FolderOpen className="h-10 w-10 text-zinc-600" />
            <h3 className="mt-3 text-base font-medium text-zinc-200">
              No scan loaded yet
            </h3>
            <p className="mt-1 max-w-md text-sm text-zinc-400">
              Choose a drive above or pick a folder to inspect folder size
              rollups and the Top 100 largest files.
            </p>
          </div>
        )
      )}
    </div>
  );
}
