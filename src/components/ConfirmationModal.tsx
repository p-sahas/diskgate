import { useEffect, useState } from "react";
import { AlertTriangle, File, Folder, Minus, X } from "lucide-react";
import type {
  CleanupProgress,
  DeleteMode,
  DriveInfo,
  StagedItem,
} from "../types/diskgate";
import { formatBytes } from "../lib/format";
import { checkStagedGitRepos } from "../lib/tauri";

export interface ConfirmExecuteOptions {
  allowGitOverride: boolean;
  deleteMode: DeleteMode;
  forceConfirmed: boolean;
  scheduleRebootIfLocked: boolean;
}

interface ConfirmationModalProps {
  open: boolean;
  minimized: boolean;
  items: StagedItem[];
  drives: DriveInfo[];
  initialDeleteMode?: DeleteMode;
  executing: boolean;
  progress: CleanupProgress | null;
  errorMessage: string | null;
  onMinimize: () => void;
  onCancel: () => void;
  onConfirmExecute: (options: ConfirmExecuteOptions) => void;
}

export function ConfirmationModal({
  open,
  minimized,
  items,
  drives,
  initialDeleteMode = "recycle_bin",
  executing,
  progress,
  errorMessage,
  onMinimize,
  onCancel,
  onConfirmExecute,
}: ConfirmationModalProps) {
  const [checked, setChecked] = useState(false);
  const [allowGitOverride, setAllowGitOverride] = useState(false);
  const [deleteMode, setDeleteMode] = useState<DeleteMode>("recycle_bin");
  const [forceConfirmed, setForceConfirmed] = useState(false);
  const [forceTyped, setForceTyped] = useState("");
  const [scheduleRebootIfLocked, setScheduleRebootIfLocked] = useState(false);
  const [detectedGitPaths, setDetectedGitPaths] = useState<Set<string>>(
    () => new Set()
  );
  const [checkingGit, setCheckingGit] = useState(false);

  useEffect(() => {
    if (open) {
      setChecked(false);
      setAllowGitOverride(false);
      setDeleteMode(initialDeleteMode);
      setForceConfirmed(false);
      setForceTyped("");
      setScheduleRebootIfLocked(false);
    }
  }, [open, initialDeleteMode]);

  useEffect(() => {
    if (!open || executing || items.length === 0) {
      setCheckingGit(false);
      if (!open) {
        setDetectedGitPaths(new Set());
      }
      return;
    }

    const dirPaths = items.filter((i) => i.is_dir).map((i) => i.path);
    if (dirPaths.length === 0) {
      setDetectedGitPaths(new Set());
      setCheckingGit(false);
      return;
    }

    let active = true;
    setCheckingGit(true);
    void checkStagedGitRepos(dirPaths)
      .then((matched) => {
        if (!active) return;
        setDetectedGitPaths(new Set(matched.map((p) => p.toLowerCase())));
      })
      .catch(() => {
        if (!active) return;
        setDetectedGitPaths(new Set());
      })
      .finally(() => {
        if (active) setCheckingGit(false);
      });

    return () => {
      active = false;
    };
  }, [open, executing, items]);

  useEffect(() => {
    if (!open || minimized) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        if (executing) {
          onMinimize();
        } else {
          onCancel();
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, minimized, executing, onMinimize, onCancel]);

  if (!open || minimized) return null;

  const totalBytes = items.reduce((acc, item) => acc + item.size, 0);
  const isItemGit = (item: StagedItem) =>
    Boolean(item.is_git_repo) ||
    /(?:^|\\)\.git(?:\\|$)/i.test(item.path) ||
    detectedGitPaths.has(item.path.toLowerCase());

  const hasGitItems = items.some(isItemGit);
  const isForceMode = deleteMode === "force_permanent";
  const forcePhraseValid = forceTyped.trim() === "DELETE";

  const recycleBinWarnings: string[] = [];
  if (!isForceMode && items.length > 0) {
    const bytesByDrive = new Map<string, number>();
    for (const item of items) {
      const m = /^([a-zA-Z]):[\\/]/.exec(item.path);
      if (!m) continue;
      const root = `${m[1].toUpperCase()}:\\`;
      bytesByDrive.set(root, (bytesByDrive.get(root) ?? 0) + item.size);
    }

    for (const [root, driveTotal] of bytesByDrive.entries()) {
      const matched = drives.find(
        (d) => d.mount_point.toUpperCase() === root
      );
      const label = root.slice(0, 2);
      if (matched?.recycle_bin_disabled) {
        recycleBinWarnings.push(
          `Recycle Bin is disabled on ${label}. Recycle Bin deletion will fail unless switched to Force Delete.`
        );
      } else if (
        matched &&
        matched.recycle_bin_max_bytes !== null &&
        matched.recycle_bin_max_bytes > 0 &&
        driveTotal > matched.recycle_bin_max_bytes
      ) {
        recycleBinWarnings.push(
          `Staged items on ${label} (${formatBytes(driveTotal)}) exceed the Recycle Bin capacity limit (${formatBytes(matched.recycle_bin_max_bytes)}).`
        );
      } else if (
        (!matched || matched.recycle_bin_max_bytes === null) &&
        driveTotal >= 4 * 1024 * 1024 * 1024
      ) {
        recycleBinWarnings.push(
          `Staged items on ${label} total ${formatBytes(driveTotal)}, which may exceed the Windows Recycle Bin size limit.`
        );
      }
    }
  }

  const canSubmit =
    !executing &&
    !checkingGit &&
    items.length > 0 &&
    checked &&
    (!hasGitItems || allowGitOverride) &&
    (!isForceMode || (forceConfirmed && forcePhraseValid));

  return (
    <div
      onClick={() => (executing ? onMinimize() : onCancel())}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="confirm-modal-title"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="flex max-h-[90vh] w-full max-w-2xl flex-col overflow-hidden rounded-xl border border-zinc-700 bg-[#111113] shadow-2xl"
      >
        <div className="flex items-center justify-between border-b border-zinc-800 px-5 py-3.5">
          <div>
            <h3
              id="confirm-modal-title"
              className="text-sm font-semibold text-zinc-100"
            >
              {isForceMode
                ? "Confirm Permanent Force Delete"
                : "Confirm Move to Recycle Bin"}
            </h3>
            <p className="text-xs text-zinc-400 tabular-nums">
              {items.length} item(s) · {formatBytes(totalBytes)}
            </p>
          </div>

          <div className="flex items-center gap-1">
            {executing && (
              <button
                type="button"
                onClick={onMinimize}
                title="Minimize to background"
                aria-label="Minimize deletion dialog"
                className="rounded p-1.5 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100"
              >
                <Minus className="h-4 w-4" />
              </button>
            )}
            <button
              type="button"
              onClick={onCancel}
              disabled={executing}
              className="rounded p-1.5 text-zinc-500 hover:bg-zinc-800 hover:text-zinc-200 disabled:opacity-40"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        <div className="flex-1 space-y-3.5 overflow-y-auto p-5">
          {/* Deletion Mode Selector (Soft Delete Default) */}
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <label
              className={`flex cursor-pointer items-start gap-2.5 rounded-lg border p-2.5 text-xs ${
                !isForceMode
                  ? "border-zinc-500 bg-zinc-900/70 text-zinc-100"
                  : "border-zinc-800 bg-[#0b0b0d] text-zinc-400"
              }`}
            >
              <input
                type="radio"
                name="delete-mode"
                value="recycle_bin"
                checked={!isForceMode}
                disabled={executing}
                onChange={() => {
                  setDeleteMode("recycle_bin");
                  setForceConfirmed(false);
                  setForceTyped("");
                  setScheduleRebootIfLocked(false);
                }}
                className="mt-0.5 accent-zinc-200"
              />
              <div>
                <div className="font-medium">Move to Recycle Bin</div>
                <div className="text-[11px] text-zinc-500">
                  Default safe &amp; reversible delete
                </div>
              </div>
            </label>

            <label
              className={`flex cursor-pointer items-start gap-2.5 rounded-lg border p-2.5 text-xs ${
                isForceMode
                  ? "border-rose-500/50 bg-rose-500/10 text-rose-100"
                  : "border-zinc-800 bg-[#0b0b0d] text-zinc-400"
              }`}
            >
              <input
                type="radio"
                name="delete-mode"
                value="force_permanent"
                checked={isForceMode}
                disabled={executing}
                onChange={() => setDeleteMode("force_permanent")}
                className="mt-0.5 accent-rose-500"
              />
              <div>
                <div className="font-medium">Force Delete (Permanent)</div>
                <div className="text-[11px] text-zinc-500">
                  Clears read-only/system flags; bypasses Recycle Bin
                </div>
              </div>
            </label>
          </div>

          {!isForceMode && recycleBinWarnings.length > 0 && (
            <div className="flex flex-wrap items-start justify-between gap-3 rounded-lg border border-amber-500/40 bg-amber-500/10 p-3 text-xs text-amber-100">
              <div className="flex min-w-0 flex-1 items-start gap-2">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-300" />
                <div className="space-y-1">
                  <div className="font-semibold text-amber-200">
                    Recycle Bin Capacity Warning
                  </div>
                  {recycleBinWarnings.map((w) => (
                    <div key={w} className="text-amber-100/90">
                      {w}
                    </div>
                  ))}
                </div>
              </div>
              {!executing && (
                <button
                  type="button"
                  onClick={() => setDeleteMode("force_permanent")}
                  className="shrink-0 rounded-md border border-amber-400/50 bg-amber-500/20 px-2.5 py-1 text-[11px] font-semibold text-amber-100 hover:bg-amber-500/30"
                >
                  Switch to Force Delete
                </button>
              )}
            </div>
          )}

          <div className="max-h-52 divide-y divide-zinc-800/80 overflow-y-auto rounded-lg border border-zinc-800 bg-[#0b0b0d]">
            {items.map((item) => {
              const isGit = isItemGit(item);
              return (
                <div
                  key={item.path}
                  className="flex items-center justify-between gap-3 px-3 py-1.5 text-xs"
                >
                  <div className="flex min-w-0 items-center gap-2">
                    {item.is_dir ? (
                      <Folder className="h-3.5 w-3.5 shrink-0 text-zinc-400" />
                    ) : (
                      <File className="h-3.5 w-3.5 shrink-0 text-zinc-600" />
                    )}
                    <span className="truncate font-mono text-zinc-200">
                      {item.path}
                    </span>
                    {isGit && (
                      <span className="shrink-0 rounded border border-amber-500/30 bg-amber-500/10 px-1.5 py-0.5 text-[10px] text-amber-300">
                        Git
                      </span>
                    )}
                  </div>
                  <span className="shrink-0 font-mono text-zinc-400 tabular-nums">
                    {formatBytes(item.size)}
                  </span>
                </div>
              );
            })}
          </div>

          {executing && (
            <div className="space-y-2 rounded-lg border border-zinc-700 bg-[#0b0b0d] p-3.5 text-xs">
              <div className="flex items-center justify-between text-zinc-200 tabular-nums">
                <span className="font-medium">
                  {isForceMode
                    ? "Force deleting items…"
                    : "Moving items to Recycle Bin…"}
                </span>
                <span className="font-mono text-zinc-400">
                  {progress
                    ? `${Math.min(progress.completed + 1, progress.total)} / ${progress.total}`
                    : `1 / ${items.length}`}
                </span>
              </div>
              <div className="h-1.5 overflow-hidden rounded-full bg-zinc-800">
                <div
                  className={`h-full transition-all duration-200 ${
                    isForceMode ? "bg-rose-500" : "bg-zinc-200"
                  }`}
                  style={{
                    width: `${
                      progress && progress.total > 0
                        ? Math.max(
                            8,
                            Math.round((progress.completed / progress.total) * 100)
                          )
                        : 15
                    }%`,
                  }}
                />
              </div>
              {progress?.current_path && (
                <div className="truncate font-mono text-[11px] text-zinc-500">
                  {progress.current_path}
                </div>
              )}
            </div>
          )}

          {errorMessage && (
            <div className="rounded border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-200">
              {errorMessage}
            </div>
          )}

          {checkingGit && !hasGitItems && (
            <div className="rounded border border-zinc-800 bg-[#0b0b0d] px-3 py-2 text-xs text-zinc-400">
              Checking folders for nested .git repositories…
            </div>
          )}

          {hasGitItems && (
            <label className="flex cursor-pointer items-start gap-2.5 rounded-lg border border-amber-500/35 bg-amber-500/10 p-3 text-xs text-amber-100">
              <input
                type="checkbox"
                checked={allowGitOverride}
                disabled={executing}
                onChange={(e) => setAllowGitOverride(e.target.checked)}
                className="mt-0.5 h-3.5 w-3.5 accent-amber-400"
              />
              <span>
                <strong className="font-semibold">Git Repository Override:</strong>{" "}
                One or more staged items contain <span className="font-mono">.git</span>{" "}
                version history. Confirm overriding Git repository protection.
              </span>
            </label>
          )}

          <label className="flex cursor-pointer items-start gap-2.5 rounded-lg border border-zinc-800 bg-[#0b0b0d] p-3 text-xs text-zinc-300">
            <input
              type="checkbox"
              checked={checked}
              disabled={executing}
              onChange={(e) => setChecked(e.target.checked)}
              className="mt-0.5 h-4 w-4 accent-zinc-200"
            />
            <span>
              I have reviewed every exact full path above and confirm processing{" "}
              <strong className="text-zinc-100">{items.length}</strong> item(s).
            </span>
          </label>

          {isForceMode && (
            <div className="space-y-2.5 rounded-lg border border-rose-500/40 bg-rose-500/10 p-3 text-xs text-rose-100">
              <div>
                <strong className="font-semibold">
                  Permanent Deletion Warning:
                </strong>{" "}
                Items will be erased directly without entering the Recycle Bin.
                Protected OS/root paths remain non-bypassably blocked.
              </div>

              <label className="flex cursor-pointer items-start gap-2">
                <input
                  type="checkbox"
                  checked={forceConfirmed}
                  disabled={executing}
                  onChange={(e) => setForceConfirmed(e.target.checked)}
                  className="mt-0.5 h-4 w-4 accent-rose-400"
                />
                <span>
                  I understand permanent deletion is irreversible and explicitly opt
                  in to Force Delete.
                </span>
              </label>

              <label className="flex cursor-pointer items-start gap-2 text-zinc-200">
                <input
                  type="checkbox"
                  checked={scheduleRebootIfLocked}
                  disabled={executing}
                  onChange={(e) => setScheduleRebootIfLocked(e.target.checked)}
                  className="mt-0.5 h-4 w-4 accent-rose-400"
                />
                <span>
                  If locked by another process, schedule deletion on next reboot
                  (requires Administrator)
                </span>
              </label>

              <div className="pt-1">
                <label className="block text-[11px] text-rose-200">
                  Type <span className="font-mono font-semibold">DELETE</span> to
                  unlock Force Delete:
                </label>
                <input
                  type="text"
                  value={forceTyped}
                  disabled={executing}
                  onChange={(e) => setForceTyped(e.target.value)}
                  placeholder="DELETE"
                  className="mt-1 w-full rounded border border-rose-500/40 bg-[#0b0b0d] px-2.5 py-1.5 font-mono text-xs text-zinc-100 placeholder:text-zinc-600 focus:border-rose-400 focus:outline-none"
                />
              </div>
            </div>
          )}
        </div>

        <div className="flex items-center justify-end gap-2 border-t border-zinc-800 px-5 py-3.5">
          {executing ? (
            <button
              type="button"
              onClick={onMinimize}
              className="inline-flex items-center gap-1.5 rounded-md border border-zinc-700 bg-zinc-900 px-4 py-2 text-[13px] font-medium text-zinc-200 hover:bg-zinc-800"
            >
              <Minus className="h-3.5 w-3.5" />
              Minimize
            </button>
          ) : (
            <button
              type="button"
              onClick={onCancel}
              className="rounded-md border border-zinc-700 bg-zinc-900 px-4 py-2 text-[13px] font-medium text-zinc-300 hover:bg-zinc-800"
            >
              Cancel
            </button>
          )}
          <button
            type="button"
            onClick={() =>
              onConfirmExecute({
                allowGitOverride: hasGitItems && allowGitOverride,
                deleteMode,
                forceConfirmed: isForceMode && forceConfirmed,
                scheduleRebootIfLocked: isForceMode && scheduleRebootIfLocked,
              })
            }
            disabled={!canSubmit}
            className={`rounded-md px-4 py-2 text-[13px] font-semibold disabled:opacity-40 ${
              isForceMode
                ? "bg-rose-600 text-white hover:bg-rose-500"
                : "bg-zinc-100 text-zinc-950 hover:bg-white"
            }`}
          >
            {executing
              ? isForceMode
                ? "Force Deleting…"
                : "Moving…"
              : isForceMode
              ? `Force Delete ${items.length} Item(s)`
              : `Move ${items.length} Item(s) to Recycle Bin`}
          </button>
        </div>
      </div>
    </div>
  );
}
