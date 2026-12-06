import { useEffect, useState } from "react";
import {
  CopyCheck,
  ExternalLink,
  FolderOpen,
  Lock,
  Play,
  Square,
  Trash2,
} from "lucide-react";
import type {
  DriveInfo,
  DuplicateGroup,
  DuplicateProgress,
  DuplicateScanResult,
  StagedItem,
} from "../types/diskgate";
import { formatBytes, formatDuration, formatNumber, formatUnixSeconds } from "../lib/format";
import {
  cancelDuplicateScan,
  extractErrorMessage,
  findDuplicates,
  listenDuplicateProgress,
  pickFolderDialog,
  revealInExplorer,
} from "../lib/tauri";

interface DuplicateFinderProps {
  drives: DriveInfo[];
  stagedPaths: Set<string>;
  onToggleStage: (item: StagedItem) => void;
  onStageMany: (items: StagedItem[]) => void;
}

const MIN_SIZE_OPTIONS = [
  { label: "100 KB+", value: 100 * 1024 },
  { label: "1 MB+", value: 1024 * 1024 },
  { label: "10 MB+", value: 10 * 1024 * 1024 },
  { label: "50 MB+", value: 50 * 1024 * 1024 },
];

export function DuplicateFinder({
  drives,
  stagedPaths,
  onToggleStage,
  onStageMany,
}: DuplicateFinderProps) {
  const [targetPath, setTargetPath] = useState(
    drives[0]?.mount_point ?? "C:\\"
  );
  const [minSize, setMinSize] = useState<number>(1024 * 1024);
  const [scanning, setScanning] = useState(false);
  const [progress, setProgress] = useState<DuplicateProgress | null>(null);
  const [result, setResult] = useState<DuplicateScanResult | null>(null);
  const [error, setError] = useState<string | null>(null);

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

  const runScan = async (pathToScan: string) => {
    setScanning(true);
    setError(null);
    setProgress({
      stage: "Starting duplicate scan…",
      files_examined: 0,
      candidates_hashed: 0,
      total_candidates: 0,
      bytes_hashed: 0,
      elapsed_ms: 0,
    });
    try {
      const res = await findDuplicates(pathToScan, minSize);
      setResult(res);
    } catch (err) {
      setError(extractErrorMessage(err));
    } finally {
      setScanning(false);
    }
  };

  const handlePickFolder = async () => {
    try {
      const picked = await pickFolderDialog(
        "Select Folder to Scan for Duplicates"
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

  const stageDuplicatesKeepFirst = (group: DuplicateGroup) => {
    const extras: StagedItem[] = group.files
      .slice(1)
      .filter((f) => !f.is_protected)
      .map((f) => ({
        path: f.path,
        name: f.name,
        size: group.file_size,
        is_dir: false,
        source: "duplicate_finder",
      }));
    if (extras.length > 0) {
      onStageMany(extras);
    }
  };

  return (
    <div className="space-y-5">
      <div>
        <h2 className="text-xl font-semibold tracking-tight text-zinc-100">
          Two-Pass Duplicate Finder (BLAKE3)
        </h2>
        <p className="mt-0.5 text-sm text-zinc-400">
          Groups files by exact byte size first, then hashes 16 KB prefixes and
          full contents with <span className="font-mono text-zinc-300">blake3</span>.
          Selected copies route through the Review Queue.
        </p>
      </div>

      <div className="flex flex-wrap items-center gap-2.5 rounded-xl border border-zinc-800 bg-zinc-900/60 p-3.5">
        <input
          type="text"
          value={targetPath}
          onChange={(e) => setTargetPath(e.target.value)}
          disabled={scanning}
          placeholder="Folder or drive path (e.g. C:\Users\...\Downloads)"
          className="min-w-[260px] flex-1 rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 font-mono text-sm text-zinc-100 focus:border-emerald-500 focus:outline-none"
        />

        <select
          value={minSize}
          onChange={(e) => setMinSize(Number(e.target.value))}
          disabled={scanning}
          className="rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-2 text-sm text-zinc-100 focus:border-emerald-500 focus:outline-none"
        >
          {MIN_SIZE_OPTIONS.map((opt) => (
            <option key={opt.value} value={opt.value}>
              Min Size: {opt.label}
            </option>
          ))}
        </select>

        <button
          type="button"
          onClick={() => void handlePickFolder()}
          disabled={scanning}
          className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-2 text-sm font-medium text-zinc-200 hover:bg-zinc-800 disabled:opacity-50"
        >
          <FolderOpen className="h-4 w-4 text-emerald-400" />
          Pick Folder
        </button>

        {!scanning ? (
          <button
            type="button"
            onClick={() => void runScan(targetPath)}
            disabled={!targetPath.trim()}
            className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-4 py-2 text-sm font-semibold text-white hover:bg-emerald-500 disabled:opacity-50"
          >
            <Play className="h-4 w-4" />
            Find Duplicates
          </button>
        ) : (
          <button
            type="button"
            onClick={() => void handleCancel()}
            className="inline-flex items-center gap-1.5 rounded-lg bg-rose-600 px-4 py-2 text-sm font-semibold text-white hover:bg-rose-500"
          >
            <Square className="h-3.5 w-3.5 fill-current" />
            Cancel
          </button>
        )}
      </div>

      {scanning && progress && (
        <div className="rounded-xl border border-sky-500/30 bg-sky-500/10 p-4">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <div className="flex items-center gap-2 font-semibold text-sky-300">
              <span className="h-2 w-2 animate-pulse rounded-full bg-sky-400" />
              {progress.stage}
            </div>
            <div className="flex flex-wrap items-center gap-4 text-zinc-300 tabular-nums">
              <span>Files: {formatNumber(progress.files_examined)}</span>
              {progress.total_candidates > 0 && (
                <span>
                  Hashed: {formatNumber(progress.candidates_hashed)} /{" "}
                  {formatNumber(progress.total_candidates)}
                </span>
              )}
              {progress.bytes_hashed > 0 && (
                <span>Data: {formatBytes(progress.bytes_hashed)}</span>
              )}
              <span>Elapsed: {formatDuration(progress.elapsed_ms)}</span>
            </div>
          </div>
        </div>
      )}

      {error && (
        <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 px-4 py-3 text-sm text-rose-200">
          {error}
        </div>
      )}

      {result && (
        <>
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            <div className="rounded-xl border border-zinc-800/80 bg-zinc-900/50 p-3.5">
              <div className="text-xs text-zinc-400">Duplicate Groups</div>
              <div className="mt-1 text-xl font-semibold text-zinc-100 tabular-nums">
                {formatNumber(result.groups.length)}
              </div>
            </div>
            <div className="rounded-xl border border-zinc-800/80 bg-zinc-900/50 p-3.5">
              <div className="text-xs text-zinc-400">Wasted Space</div>
              <div className="mt-1 text-xl font-semibold text-amber-300 tabular-nums">
                {formatBytes(result.total_wasted_bytes)}
              </div>
            </div>
            <div className="rounded-xl border border-zinc-800/80 bg-zinc-900/50 p-3.5">
              <div className="text-xs text-zinc-400">Files Examined</div>
              <div className="mt-1 text-xl font-semibold text-zinc-100 tabular-nums">
                {formatNumber(result.files_examined)}
              </div>
            </div>
            <div className="rounded-xl border border-zinc-800/80 bg-zinc-900/50 p-3.5">
              <div className="text-xs text-zinc-400">Scan Time</div>
              <div className="mt-1 text-xl font-semibold text-emerald-400 tabular-nums">
                {formatDuration(result.duration_ms)}
              </div>
            </div>
          </div>

          {result.groups.length === 0 ? (
            <div className="rounded-xl border border-dashed border-zinc-800 bg-zinc-900/20 px-6 py-12 text-center text-sm text-zinc-400">
              No duplicate files found above {formatBytes(result.min_size_bytes)}.
            </div>
          ) : (
            <div className="space-y-3">
              {result.groups.map((group) => (
                <div
                  key={group.hash}
                  className="overflow-hidden rounded-xl border border-zinc-800 bg-zinc-900/40"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-800 bg-zinc-900/80 px-4 py-2.5 text-xs">
                    <div className="flex items-center gap-3">
                      <span className="font-semibold text-zinc-100 tabular-nums">
                        {group.files.length} identical copies
                      </span>
                      <span className="font-mono text-zinc-400">
                        {formatBytes(group.file_size)} each
                      </span>
                      <span className="rounded bg-amber-500/15 px-2 py-0.5 font-semibold text-amber-300 tabular-nums">
                        {formatBytes(group.wasted_bytes)} wasted
                      </span>
                      <span className="hidden font-mono text-[11px] text-zinc-500 sm:inline">
                        blake3:{group.hash.slice(0, 12)}…
                      </span>
                    </div>

                    <button
                      type="button"
                      onClick={() => stageDuplicatesKeepFirst(group)}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-800 px-2.5 py-1 text-xs font-medium text-zinc-200 hover:bg-zinc-700"
                    >
                      <Trash2 className="h-3.5 w-3.5 text-amber-400" />
                      Stage Duplicates (Keep 1st)
                    </button>
                  </div>

                  <div className="divide-y divide-zinc-800/60">
                    {group.files.map((file, idx) => {
                      const staged = stagedPaths.has(file.path);
                      return (
                        <div
                          key={file.path}
                          className={`flex items-center justify-between gap-3 px-4 py-2 text-xs ${
                            staged ? "bg-amber-500/5" : ""
                          }`}
                        >
                          <div className="flex min-w-0 items-center gap-3">
                            {file.is_protected ? (
                              <span
                                title={file.protection_reason ?? "Protected"}
                                className="inline-flex shrink-0 text-rose-400"
                              >
                                <Lock className="h-4 w-4" />
                              </span>
                            ) : (
                              <input
                                type="checkbox"
                                checked={staged}
                                onChange={() =>
                                  onToggleStage({
                                    path: file.path,
                                    name: file.name,
                                    size: group.file_size,
                                    is_dir: false,
                                    source: "duplicate_finder",
                                  })
                                }
                                className="h-4 w-4 rounded border-zinc-700 bg-zinc-950 accent-emerald-500"
                              />
                            )}
                            <span className="truncate font-mono text-zinc-200">
                              {file.path}
                            </span>
                            {idx === 0 && (
                              <span className="rounded bg-zinc-800 px-1.5 py-0.5 text-[10px] text-zinc-400">
                                1st copy
                              </span>
                            )}
                          </div>
                          <div className="flex shrink-0 items-center gap-2">
                            <span className="text-zinc-500 tabular-nums">
                              {formatUnixSeconds(file.modified_at)}
                            </span>
                            <button
                              type="button"
                              title="Reveal in File Explorer"
                              onClick={() => void revealInExplorer(file.path)}
                              className="rounded p-1 text-zinc-500 transition-colors hover:bg-zinc-800 hover:text-zinc-200"
                            >
                              <ExternalLink className="h-3.5 w-3.5" />
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              ))}
            </div>
          )}
        </>
      )}

      {!result && !scanning && (
        <div className="flex flex-col items-center justify-center rounded-xl border border-dashed border-zinc-800 bg-zinc-900/20 px-6 py-16 text-center">
          <CopyCheck className="h-10 w-10 text-zinc-600" />
          <h3 className="mt-3 text-base font-medium text-zinc-200">
            Scan a folder or drive for duplicate files
          </h3>
          <p className="mt-1 max-w-md text-sm text-zinc-400">
            Uses exact size grouping + partial &amp; full{" "}
            <span className="font-mono">blake3</span> hashing so unique files
            are skipped in milliseconds.
          </p>
        </div>
      )}
    </div>
  );
}
