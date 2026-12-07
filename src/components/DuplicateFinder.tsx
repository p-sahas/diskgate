import { useEffect, useState } from "react";
import { ExternalLink, Trash2 } from "lucide-react";
import type {
  DriveInfo,
  DuplicateGroup,
  DuplicateProgress,
  DuplicateScanResult,
  StagedItem,
} from "../types/diskgate";
import {
  formatBytes,
  formatDuration,
  formatNumber,
  formatUnixSeconds,
} from "../lib/format";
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
  stagedCount: number;
  onToggleStage: (item: StagedItem) => void;
  onStageMany: (items: StagedItem[]) => void;
  onRequestDeleteItem: (item: StagedItem) => void;
  onOpenConfirmModal: () => void;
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
  stagedCount,
  onToggleStage,
  onStageMany,
  onRequestDeleteItem,
  onOpenConfirmModal,
}: DuplicateFinderProps) {
  const [targetPath, setTargetPath] = useState("");
  const [minSize, setMinSize] = useState<number>(1024 * 1024);
  const [scanning, setScanning] = useState(false);
  const [progress, setProgress] = useState<DuplicateProgress | null>(null);
  const [result, setResult] = useState<DuplicateScanResult | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!targetPath && drives.length > 0) {
      setTargetPath(drives[0].mount_point);
    }
  }, [drives, targetPath]);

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

  const handleReveal = async (filePath: string) => {
    setError(null);
    try {
      await revealInExplorer(filePath);
    } catch (err) {
      setError(extractErrorMessage(err));
    }
  };

  const stageDuplicatesKeepFirst = (group: DuplicateGroup) => {
    const extras: StagedItem[] = group.files
      .slice(1)
      .filter((f) => !f.is_protected && !f.is_git_repo)
      .map((f) => ({
        path: f.path,
        name: f.name,
        size: group.file_size,
        is_dir: false,
        source: "duplicate_finder",
        is_git_repo: f.is_git_repo,
      }));
    if (extras.length > 0) {
      onStageMany(extras);
    }
  };

  const effectiveTarget = targetPath || drives[0]?.mount_point || "C:\\";

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2 rounded-lg border border-zinc-800/90 bg-zinc-900/30 p-3">
        <input
          type="text"
          value={effectiveTarget}
          onChange={(e) => setTargetPath(e.target.value)}
          disabled={scanning}
          placeholder="Folder or drive path"
          className="min-w-[240px] flex-1 rounded-md border border-zinc-800 bg-[#0b0b0d] px-2.5 py-1.5 font-mono text-xs text-zinc-100 focus:border-zinc-600 focus:outline-none"
        />

        <select
          value={minSize}
          onChange={(e) => setMinSize(Number(e.target.value))}
          disabled={scanning}
          className="rounded-md border border-zinc-800 bg-[#0b0b0d] px-2.5 py-1.5 text-xs text-zinc-200 focus:border-zinc-600 focus:outline-none"
        >
          {MIN_SIZE_OPTIONS.map((opt) => (
            <option key={opt.value} value={opt.value}>
              Min {opt.label}
            </option>
          ))}
        </select>

        <button
          type="button"
          onClick={() => void handlePickFolder()}
          disabled={scanning}
          className="rounded-md border border-zinc-700 bg-zinc-900 px-3 py-1.5 text-xs font-medium text-zinc-200 hover:bg-zinc-800 disabled:opacity-40"
        >
          Browse…
        </button>

        {!scanning ? (
          <button
            type="button"
            onClick={() => void runScan(effectiveTarget)}
            disabled={!effectiveTarget.trim()}
            className="rounded-md bg-zinc-100 px-3.5 py-1.5 text-xs font-semibold text-zinc-950 hover:bg-white disabled:opacity-40"
          >
            Find Duplicates
          </button>
        ) : (
          <button
            type="button"
            onClick={() => void handleCancel()}
            className="rounded-md bg-rose-600 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-rose-500"
          >
            Cancel
          </button>
        )}

        <button
          type="button"
          onClick={onOpenConfirmModal}
          disabled={stagedCount === 0}
          className="inline-flex items-center gap-1.5 rounded-md bg-rose-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-rose-500 disabled:border disabled:border-zinc-800 disabled:bg-zinc-900 disabled:text-zinc-600"
        >
          <Trash2 className="h-3.5 w-3.5" />
          {stagedCount > 0 ? `Delete (${stagedCount})…` : "Delete"}
        </button>
      </div>

      {scanning && progress && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-zinc-800 bg-zinc-900/50 px-4 py-3 text-xs">
          <span className="font-medium text-zinc-200">{progress.stage}</span>
          <div className="flex flex-wrap items-center gap-4 font-mono text-zinc-400 tabular-nums">
            <span>{formatNumber(progress.files_examined)} files</span>
            {progress.total_candidates > 0 && (
              <span>
                {formatNumber(progress.candidates_hashed)} /{" "}
                {formatNumber(progress.total_candidates)} hashed
              </span>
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

      {result ? (
        <>
          <div className="flex flex-wrap items-center gap-6 rounded-lg border border-zinc-800/80 bg-zinc-900/20 px-4 py-2.5 text-xs text-zinc-400 tabular-nums">
            <span>
              Groups{" "}
              <strong className="font-mono font-medium text-zinc-100">
                {formatNumber(result.groups.length)}
              </strong>
            </span>
            <span>
              Wasted{" "}
              <strong className="font-mono font-medium text-zinc-100">
                {formatBytes(result.total_wasted_bytes)}
              </strong>
            </span>
            <span>
              Examined{" "}
              <strong className="font-mono font-medium text-zinc-100">
                {formatNumber(result.files_examined)}
              </strong>
            </span>
            <span>
              Time{" "}
              <strong className="font-mono font-medium text-zinc-200">
                {formatDuration(result.duration_ms)}
              </strong>
            </span>
          </div>

          {result.groups.length === 0 ? (
            <div className="rounded-lg border border-zinc-800/80 bg-zinc-900/20 px-6 py-10 text-center text-xs text-zinc-500">
              No duplicates found above {formatBytes(result.min_size_bytes)}.
            </div>
          ) : (
            <div className="space-y-3">
              {result.groups.map((group) => (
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
                      onClick={() => stageDuplicatesKeepFirst(group)}
                      className="rounded border border-zinc-700 bg-zinc-900 px-2.5 py-1 text-xs font-medium text-zinc-200 hover:bg-zinc-800"
                    >
                      Stage Extras (Keep 1st)
                    </button>
                  </div>

                  <div className="divide-y divide-zinc-800/60">
                    {group.files.map((file, idx) => {
                      const staged = stagedPaths.has(file.path);
                      return (
                        <div
                          key={file.path}
                          className={`flex items-center justify-between gap-3 px-3.5 py-1.5 text-xs ${
                            staged ? "bg-zinc-800/45" : ""
                          }`}
                        >
                          <div className="flex min-w-0 items-center gap-2.5">
                            <input
                              type="checkbox"
                              checked={staged}
                              disabled={file.is_protected}
                              title={
                                file.is_protected
                                  ? file.protection_reason ?? "Protected"
                                  : "Add to Review Queue"
                              }
                              onChange={() =>
                                onToggleStage({
                                  path: file.path,
                                  name: file.name,
                                  size: group.file_size,
                                  is_dir: false,
                                  source: "duplicate_finder",
                                  is_git_repo: file.is_git_repo,
                                })
                              }
                              className="h-3.5 w-3.5 rounded border-zinc-700 bg-zinc-950 accent-zinc-200 disabled:opacity-30"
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
                              className="rounded p-1 text-zinc-500 hover:bg-zinc-800 hover:text-zinc-200"
                            >
                              <ExternalLink className="h-3.5 w-3.5" />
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
                                  size: group.file_size,
                                  is_dir: false,
                                  source: "duplicate_finder",
                                  is_git_repo: file.is_git_repo,
                                })
                              }
                              className="rounded p-1 text-zinc-500 hover:bg-rose-500/15 hover:text-rose-400 disabled:opacity-25"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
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
      ) : (
        !scanning && (
          <div className="rounded-lg border border-zinc-800/80 bg-zinc-900/20 px-6 py-14 text-center text-xs text-zinc-500">
            Select a folder or drive to find identical files using exact size +{" "}
            <span className="font-mono text-zinc-400">blake3</span>.
          </div>
        )
      )}
    </div>
  );
}
