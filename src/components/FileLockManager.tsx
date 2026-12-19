import { useCallback, useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  ExternalLink,
  Eye,
  EyeOff,
  File,
  Folder,
  KeyRound,
  Lock,
  Unlock,
  X,
} from "lucide-react";
import type {
  LockedItemRecord,
  OriginalCleanupMode,
  PathSafetyStatus,
  StagedItem,
} from "../types/diskgate";
import { formatBytes } from "../lib/format";
import {
  checkStagedGitRepos,
  extractErrorMessage,
  importLockedContainer,
  listLockedItems,
  lockPathWithKeys,
  pickFileDialog,
  pickFolderDialog,
  previewPathSafety,
  pruneMissingLockedItem,
  revealInExplorer,
  submitLockedItemKey,
} from "../lib/tauri";
import { ContextMenu, type ContextMenuAction } from "./ContextMenu";

export interface LockTargetDraft {
  path: string;
  isDir?: boolean;
  sizeBytes?: number;
}

interface FileLockManagerProps {
  isActive: boolean;
  pendingLockTarget: LockTargetDraft | null;
  pendingOpenContainerPath: string | null;
  deletedBatch: { id: number; paths: string[] } | null;
  onConsumePendingLockTarget: () => void;
  onConsumePendingOpenContainer: () => void;
  onRequestDeleteLockedContainer: (item: StagedItem) => void;
  onRefreshAudit: () => void;
  onAfterFilesystemChange?: (affectedPath: string) => void;
}

const MIN_KEY_LEN = 4;

function formatIsoTimestamp(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString(undefined, {
    year: "numeric",
    month: "short",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function parentDirectoryOf(rawPath: string): string {
  const cleaned = rawPath.replace(/[\\/]+$/, "");
  const idx = Math.max(cleaned.lastIndexOf("\\"), cleaned.lastIndexOf("/"));
  if (idx <= 0) return cleaned;
  const parent = cleaned.slice(0, idx);
  return /^[a-zA-Z]:$/.test(parent) ? `${parent}\\` : parent;
}

export function FileLockManager({
  isActive,
  pendingLockTarget,
  pendingOpenContainerPath,
  deletedBatch,
  onConsumePendingLockTarget,
  onConsumePendingOpenContainer,
  onRequestDeleteLockedContainer,
  onRefreshAudit,
  onAfterFilesystemChange,
}: FileLockManagerProps) {
  const [items, setItems] = useState<LockedItemRecord[]>([]);
  const [loading, setLoading] = useState(false);
  const [filterText, setFilterText] = useState("");
  const [errorBanner, setErrorBanner] = useState<string | null>(null);
  const [successBanner, setSuccessBanner] = useState<{
    message: string;
    revealPath?: string;
  } | null>(null);

  // Lock Modal state
  const [lockTarget, setLockTarget] = useState<LockTargetDraft | null>(null);
  const [safetyStatus, setSafetyStatus] = useState<PathSafetyStatus | null>(
    null
  );
  const [hasNestedGit, setHasNestedGit] = useState(false);
  const [allowGitOverride, setAllowGitOverride] = useState(false);
  const [unlockKey, setUnlockKey] = useState("");
  const [unlockKeyConfirm, setUnlockKeyConfirm] = useState("");
  const [deleteKey, setDeleteKey] = useState("");
  const [deleteKeyConfirm, setDeleteKeyConfirm] = useState("");
  const [showLockKeys, setShowLockKeys] = useState(false);
  const [hint, setHint] = useState("");
  const [cleanupMode, setCleanupMode] =
    useState<OriginalCleanupMode>("recycle_bin");
  const [permanentConfirmed, setPermanentConfirmed] = useState(false);
  const [keysSavedConfirmed, setKeysSavedConfirmed] = useState(false);
  const [locking, setLocking] = useState(false);
  const [lockModalError, setLockModalError] = useState<string | null>(null);

  // Enter Key Modal state
  const [keyPromptItem, setKeyPromptItem] = useState<LockedItemRecord | null>(
    null
  );
  const [candidateKey, setCandidateKey] = useState("");
  const [showCandidateKey, setShowCandidateKey] = useState(false);
  const [submittingKey, setSubmittingKey] = useState(false);
  const [keyPromptError, setKeyPromptError] = useState<string | null>(null);

  // Context Menu state
  const [menuState, setMenuState] = useState<{
    x: number;
    y: number;
    item: LockedItemRecord;
  } | null>(null);

  const refreshItems = useCallback(async () => {
    setLoading(true);
    try {
      const list = await listLockedItems();
      setItems(list);
    } catch (err) {
      setErrorBanner(extractErrorMessage(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refreshItems();
  }, [refreshItems]);

  useEffect(() => {
    if (isActive) {
      void refreshItems();
    }
  }, [isActive, refreshItems]);

  // Refresh & auto-prune list entries when a .dglock container was deleted through ConfirmationModal
  useEffect(() => {
    if (!deletedBatch || deletedBatch.paths.length === 0) return;
    const deletedLower = new Set(
      deletedBatch.paths.map((p) => p.toLowerCase())
    );
    void (async () => {
      const current = await listLockedItems().catch(() => [] as LockedItemRecord[]);
      for (const rec of current) {
        if (!rec.exists_on_disk && deletedLower.has(rec.locked_path.toLowerCase())) {
          await pruneMissingLockedItem(rec.lock_id).catch(() => false);
        }
      }
      await refreshItems();
    })();
  }, [deletedBatch, refreshItems]);

  const openLockModalFor = useCallback((draft: LockTargetDraft) => {
    setLockTarget(draft);
    setSafetyStatus(null);
    setHasNestedGit(false);
    setAllowGitOverride(false);
    setUnlockKey("");
    setUnlockKeyConfirm("");
    setDeleteKey("");
    setDeleteKeyConfirm("");
    setShowLockKeys(false);
    setHint("");
    setCleanupMode("recycle_bin");
    setPermanentConfirmed(false);
    setKeysSavedConfirmed(false);
    setLockModalError(null);
  }, []);

  const openEnterKeyModalFor = useCallback((item: LockedItemRecord) => {
    setKeyPromptItem(item);
    setCandidateKey("");
    setShowCandidateKey(false);
    setKeyPromptError(null);
  }, []);

  useEffect(() => {
    if (!pendingLockTarget) return;
    openLockModalFor(pendingLockTarget);
    onConsumePendingLockTarget();
  }, [pendingLockTarget, openLockModalFor, onConsumePendingLockTarget]);

  useEffect(() => {
    if (!pendingOpenContainerPath) return;
    const targetPath = pendingOpenContainerPath;
    onConsumePendingOpenContainer();
    void (async () => {
      setErrorBanner(null);
      try {
        const record = await importLockedContainer(targetPath);
        await refreshItems();
        openEnterKeyModalFor(record);
      } catch (err) {
        setErrorBanner(extractErrorMessage(err));
      }
    })();
  }, [
    pendingOpenContainerPath,
    onConsumePendingOpenContainer,
    refreshItems,
    openEnterKeyModalFor,
  ]);

  // Pre-flight safety & nested .git check when Lock Modal opens
  useEffect(() => {
    if (!lockTarget) return;
    let active = true;
    void previewPathSafety(lockTarget.path)
      .then((status) => {
        if (!active) return;
        setSafetyStatus(status);
      })
      .catch(() => {});

    void checkStagedGitRepos([lockTarget.path])
      .then((matches) => {
        if (!active) return;
        setHasNestedGit(matches.length > 0);
      })
      .catch(() => {});

    return () => {
      active = false;
    };
  }, [lockTarget]);

  const handlePickFileToLock = async () => {
    setErrorBanner(null);
    const chosen = await pickFileDialog("Select File to Lock with Dual Keys");
    if (!chosen) return;
    if (chosen.toLowerCase().endsWith(".dglock")) {
      setErrorBanner(
        "Selected file is already a .dglock container. Use 'Import .dglock' or 'Enter Key' instead."
      );
      return;
    }
    openLockModalFor({ path: chosen, isDir: false });
  };

  const handlePickFolderToLock = async () => {
    setErrorBanner(null);
    const chosen = await pickFolderDialog(
      "Select Folder to Lock with Dual Keys"
    );
    if (!chosen) return;
    openLockModalFor({ path: chosen, isDir: true });
  };

  const handleImportContainer = async () => {
    setErrorBanner(null);
    const chosen = await pickFileDialog("Import Existing .dglock Container", [
      { name: "DiskGate Locked Container", extensions: ["dglock"] },
    ]);
    if (!chosen) return;
    try {
      const rec = await importLockedContainer(chosen);
      await refreshItems();
      setSuccessBanner({
        message: `Imported locked container '${rec.display_name}'. Click 'Enter Key' to unlock or authorize deletion.`,
        revealPath: rec.locked_path,
      });
    } catch (err) {
      setErrorBanner(extractErrorMessage(err));
    }
  };

  const lockValidationMessage = useMemo(() => {
    if (!lockTarget) return null;
    if (safetyStatus && !safetyStatus.allowed && !safetyStatus.is_git_repo) {
      return safetyStatus.reason || "Protected system path cannot be locked.";
    }
    const gitDetected = Boolean(safetyStatus?.is_git_repo || hasNestedGit);
    if (gitDetected && !allowGitOverride) {
      return "Directory contains a .git repository. Enable the Git override checkbox below to proceed.";
    }
    if (unlockKey.trim().length < MIN_KEY_LEN) {
      return `Unlock Key must be at least ${MIN_KEY_LEN} non-whitespace characters.`;
    }
    if (unlockKey !== unlockKeyConfirm) {
      return "Unlock Key confirmation does not match.";
    }
    if (deleteKey.trim().length < MIN_KEY_LEN) {
      return `Delete Key must be at least ${MIN_KEY_LEN} non-whitespace characters.`;
    }
    if (deleteKey !== deleteKeyConfirm) {
      return "Delete Key confirmation does not match.";
    }
    if (unlockKey === deleteKey) {
      return "Unlock Key and Delete Key must be different.";
    }
    if (cleanupMode === "permanent" && !permanentConfirmed) {
      return "Confirm permanent erasure of the unencrypted original, or keep Recycle Bin mode.";
    }
    if (!keysSavedConfirmed) {
      return "Confirm that you have saved both keys before encrypting.";
    }
    return null;
  }, [
    lockTarget,
    safetyStatus,
    hasNestedGit,
    allowGitOverride,
    unlockKey,
    unlockKeyConfirm,
    deleteKey,
    deleteKeyConfirm,
    cleanupMode,
    permanentConfirmed,
    keysSavedConfirmed,
  ]);

  const handleConfirmLock = async () => {
    if (!lockTarget || locking || lockValidationMessage) return;
    setLocking(true);
    setLockModalError(null);
    try {
      const record = await lockPathWithKeys({
        path: lockTarget.path,
        unlock_key: unlockKey,
        delete_key: deleteKey,
        hint: hint.trim() ? hint.trim() : null,
        confirmed_by_user: true,
        allow_git_override: allowGitOverride,
        original_cleanup_mode: cleanupMode,
        permanent_erase_confirmed:
          cleanupMode === "permanent" ? permanentConfirmed : false,
      });
      const parentDir = parentDirectoryOf(record.locked_path);
      setLockTarget(null);
      setUnlockKey("");
      setUnlockKeyConfirm("");
      setDeleteKey("");
      setDeleteKeyConfirm("");
      await refreshItems();
      onRefreshAudit();
      onAfterFilesystemChange?.(parentDir);
      setSuccessBanner({
        message: `Encrypted '${record.display_name}' into ${record.locked_path}.`,
        revealPath: record.locked_path,
      });
    } catch (err) {
      setLockModalError(extractErrorMessage(err));
      onRefreshAudit();
    } finally {
      setLocking(false);
    }
  };

  const handleSubmitKey = async () => {
    if (!keyPromptItem || submittingKey || !candidateKey.trim()) return;
    setSubmittingKey(true);
    setKeyPromptError(null);
    try {
      const res = await submitLockedItemKey(
        keyPromptItem.locked_path,
        candidateKey
      );
      onRefreshAudit();
      if (res.outcome === "unlocked") {
        const restored = res.restored_path ?? keyPromptItem.original_path;
        const parentDir = parentDirectoryOf(restored);
        setKeyPromptItem(null);
        setCandidateKey("");
        await refreshItems();
        onAfterFilesystemChange?.(parentDir);
        setSuccessBanner({
          message: `Unlocked and restored '${res.display_name}' to ${restored}.`,
          revealPath: restored,
        });
      } else if (res.outcome === "delete_key_matched") {
        const lockedPath = res.locked_path;
        const baseName =
          lockedPath.replace(/[\\/]+$/, "").split(/[\\/]/).pop() ||
          `${res.display_name}.dglock`;
        setKeyPromptItem(null);
        setCandidateKey("");
        onRequestDeleteLockedContainer({
          path: lockedPath,
          name: baseName,
          size: res.container_size_bytes,
          is_dir: false,
          source: "file_lock_delete_key",
        });
      }
    } catch (err) {
      onRefreshAudit();
      setKeyPromptError(extractErrorMessage(err));
    } finally {
      setSubmittingKey(false);
    }
  };

  const handlePruneMissing = async (item: LockedItemRecord) => {
    setErrorBanner(null);
    try {
      await pruneMissingLockedItem(item.lock_id);
      await refreshItems();
    } catch (err) {
      setErrorBanner(extractErrorMessage(err));
    }
  };

  const handleReveal = async (path: string) => {
    try {
      await revealInExplorer(path);
    } catch (err) {
      setErrorBanner(extractErrorMessage(err));
    }
  };

  const filteredItems = useMemo(() => {
    const q = filterText.trim().toLowerCase();
    if (!q) return items;
    return items.filter(
      (i) =>
        i.display_name.toLowerCase().includes(q) ||
        i.locked_path.toLowerCase().includes(q) ||
        (i.hint && i.hint.toLowerCase().includes(q))
    );
  }, [items, filterText]);

  const activeCount = useMemo(
    () => items.filter((i) => i.exists_on_disk).length,
    [items]
  );
  const totalProtectedBytes = useMemo(
    () =>
      items
        .filter((i) => i.exists_on_disk)
        .reduce((acc, i) => acc + i.original_size_bytes, 0),
    [items]
  );

  const gitWarningVisible = Boolean(
    safetyStatus?.is_git_repo || hasNestedGit
  );
  const hardBlockedByGuard = Boolean(
    safetyStatus && !safetyStatus.allowed && !safetyStatus.is_git_repo
  );

  return (
    <div className="space-y-4">
      {/* Top Action Bar */}
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => void handlePickFileToLock()}
            className="inline-flex h-8 items-center gap-1.5 rounded-md bg-zinc-100 px-3 text-xs font-semibold text-zinc-950 hover:bg-white"
          >
            <Lock className="h-3.5 w-3.5" />
            Lock File…
          </button>
          <button
            type="button"
            onClick={() => void handlePickFolderToLock()}
            className="inline-flex h-8 items-center gap-1.5 rounded-md border border-zinc-700 bg-zinc-900 px-3 text-xs font-medium text-zinc-200 hover:bg-zinc-800"
          >
            <Folder className="h-3.5 w-3.5" />
            Lock Folder…
          </button>
          <button
            type="button"
            onClick={() => void handleImportContainer()}
            className="inline-flex h-8 items-center gap-1.5 rounded-md border border-zinc-800 bg-zinc-900/70 px-3 text-xs font-medium text-zinc-300 hover:bg-zinc-800 hover:text-zinc-100"
          >
            Import .dglock…
          </button>
          <button
            type="button"
            onClick={() => void refreshItems()}
            disabled={loading}
            className="h-8 rounded-md border border-zinc-800 bg-zinc-900/70 px-2.5 text-xs text-zinc-400 hover:bg-zinc-800 hover:text-zinc-200 disabled:opacity-50"
          >
            {loading ? "Refreshing…" : "Refresh"}
          </button>
        </div>

        <input
          type="text"
          value={filterText}
          onChange={(e) => setFilterText(e.target.value)}
          placeholder="Filter locked items…"
          className="h-8 w-56 rounded-md border border-zinc-800 bg-zinc-950 px-2.5 text-xs text-zinc-200 placeholder-zinc-500 focus:border-zinc-600 focus:outline-none"
        />
      </div>

      {/* Dual-Key Info Strip */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-zinc-800/90 bg-zinc-900/40 px-4 py-2.5 text-xs text-zinc-400">
        <div>
          Each <span className="font-mono text-zinc-200">.dglock</span>{" "}
          container uses two separate keys: the{" "}
          <span className="font-medium text-zinc-200">Unlock Key</span>{" "}
          decrypts and restores the item, while the{" "}
          <span className="font-medium text-zinc-200">Delete Key</span> routes
          the container to DiskGate&apos;s confirmed deletion modal.
        </div>
        <div className="flex shrink-0 items-center gap-4 text-[11px] tabular-nums">
          <span>
            Active Locks{" "}
            <strong className="font-mono text-zinc-100">{activeCount}</strong>
          </span>
          <span>
            Protected{" "}
            <strong className="font-mono text-zinc-100">
              {formatBytes(totalProtectedBytes)}
            </strong>
          </span>
        </div>
      </div>

      {errorBanner && (
        <div className="flex items-start justify-between gap-3 rounded-lg border border-rose-500/30 bg-rose-500/10 px-3.5 py-2.5 text-xs text-rose-200">
          <span>{errorBanner}</span>
          <button
            type="button"
            onClick={() => setErrorBanner(null)}
            className="shrink-0 text-rose-300 hover:text-white"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {successBanner && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3.5 py-2.5 text-xs text-emerald-200">
          <span className="min-w-0 break-all">{successBanner.message}</span>
          <div className="flex shrink-0 items-center gap-2">
            {successBanner.revealPath && (
              <button
                type="button"
                onClick={() =>
                  void handleReveal(successBanner.revealPath as string)
                }
                className="rounded border border-emerald-500/30 bg-emerald-500/15 px-2 py-0.5 text-[11px] font-medium text-emerald-100 hover:bg-emerald-500/25"
              >
                Show in Explorer
              </button>
            )}
            <button
              type="button"
              onClick={() => setSuccessBanner(null)}
              className="text-emerald-300 hover:text-white"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>
      )}

      {/* Locked Items Table */}
      {filteredItems.length === 0 ? (
        <div className="rounded-lg border border-zinc-800/80 bg-zinc-900/20 px-6 py-14 text-center text-xs text-zinc-500">
          {items.length === 0
            ? "No locked items yet. Click 'Lock File…', 'Lock Folder…', or right-click any file or folder in Explorer to encrypt it with an Unlock Key and a Delete Key."
            : "No locked items match your filter."}
        </div>
      ) : (
        <div className="overflow-hidden rounded-lg border border-zinc-800/90 bg-[#111113]">
          <table className="w-full border-collapse text-left text-xs">
            <thead>
              <tr className="border-b border-zinc-800/90 bg-zinc-900/50 text-[11px] font-medium text-zinc-400">
                <th className="px-3.5 py-2.5">Locked Item</th>
                <th className="w-28 px-3 py-2.5">Type</th>
                <th className="w-28 px-3 py-2.5 text-right">Original</th>
                <th className="w-28 px-3 py-2.5 text-right">Container</th>
                <th className="w-36 px-3 py-2.5">Locked At</th>
                <th className="w-28 px-3 py-2.5">Status</th>
                <th className="w-40 px-3.5 py-2.5 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-zinc-800/60">
              {filteredItems.map((item) => (
                <tr
                  key={item.lock_id}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    setMenuState({ x: e.clientX, y: e.clientY, item });
                  }}
                  className="hover:bg-zinc-800/35"
                >
                  <td className="max-w-md px-3.5 py-2.5">
                    <div className="flex items-center gap-2">
                      {item.item_kind === "dir" ? (
                        <Folder className="h-3.5 w-3.5 shrink-0 text-zinc-400" />
                      ) : (
                        <File className="h-3.5 w-3.5 shrink-0 text-zinc-400" />
                      )}
                      <span className="truncate font-medium text-zinc-100">
                        {item.display_name}
                      </span>
                      {item.hint && (
                        <span
                          title={`Hint: ${item.hint}`}
                          className="max-w-[180px] truncate rounded border border-zinc-700/80 bg-zinc-900 px-1.5 py-0.5 text-[10px] text-zinc-400"
                        >
                          Hint: {item.hint}
                        </span>
                      )}
                    </div>
                    <div
                      title={item.locked_path}
                      className="mt-0.5 truncate font-mono text-[11px] text-zinc-500"
                    >
                      {item.locked_path}
                    </div>
                  </td>
                  <td className="px-3 py-2.5 text-zinc-400 tabular-nums">
                    {item.item_kind === "dir"
                      ? `Folder (${item.entry_count})`
                      : "File"}
                  </td>
                  <td className="px-3 py-2.5 text-right font-mono text-zinc-300 tabular-nums">
                    {formatBytes(item.original_size_bytes)}
                  </td>
                  <td className="px-3 py-2.5 text-right font-mono text-zinc-400 tabular-nums">
                    {formatBytes(item.container_size_bytes)}
                  </td>
                  <td className="px-3 py-2.5 text-[11px] text-zinc-400 tabular-nums">
                    {formatIsoTimestamp(item.locked_at)}
                  </td>
                  <td className="px-3 py-2.5">
                    {item.exists_on_disk ? (
                      <span className="inline-flex items-center gap-1 rounded border border-emerald-500/30 bg-emerald-500/10 px-2 py-0.5 text-[10px] font-medium text-emerald-300">
                        <Lock className="h-2.5 w-2.5" />
                        Encrypted
                      </span>
                    ) : (
                      <span className="inline-flex items-center rounded border border-amber-500/30 bg-amber-500/10 px-2 py-0.5 text-[10px] font-medium text-amber-300">
                        Missing
                      </span>
                    )}
                  </td>
                  <td className="px-3.5 py-2.5 text-right">
                    <div className="inline-flex items-center justify-end gap-1.5">
                      {item.exists_on_disk ? (
                        <>
                          <button
                            type="button"
                            onClick={() => openEnterKeyModalFor(item)}
                            className="inline-flex h-7 items-center gap-1 rounded border border-zinc-700 bg-zinc-900 px-2.5 text-[11px] font-medium text-zinc-100 hover:bg-zinc-800"
                          >
                            <KeyRound className="h-3 w-3" />
                            Enter Key…
                          </button>
                          <button
                            type="button"
                            title="Show .dglock in File Explorer"
                            onClick={() => void handleReveal(item.locked_path)}
                            className="inline-flex h-7 w-7 items-center justify-center rounded border border-zinc-800 bg-zinc-900/70 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-200"
                          >
                            <ExternalLink className="h-3.5 w-3.5" />
                          </button>
                        </>
                      ) : (
                        <button
                          type="button"
                          onClick={() => void handlePruneMissing(item)}
                          className="h-7 rounded border border-zinc-700 bg-zinc-900 px-2.5 text-[11px] font-medium text-zinc-300 hover:bg-zinc-800"
                        >
                          Remove Entry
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

      {/* Lock File / Folder Modal */}
      {lockTarget && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4">
          <div className="w-full max-w-lg rounded-xl border border-zinc-700/90 bg-[#111113] shadow-2xl">
            <div className="flex items-center justify-between border-b border-zinc-800 px-5 py-3.5">
              <div className="flex items-center gap-2">
                <Lock className="h-4 w-4 text-zinc-200" />
                <h2 className="text-sm font-semibold text-zinc-100">
                  Lock with Dual Keys (.dglock)
                </h2>
              </div>
              <button
                type="button"
                disabled={locking}
                onClick={() => setLockTarget(null)}
                className="rounded p-1 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100 disabled:opacity-40"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="max-h-[78vh] space-y-3.5 overflow-y-auto px-5 py-4 text-xs">
              <div className="rounded-lg border border-zinc-800 bg-zinc-950/80 px-3.5 py-2.5">
                <div className="flex items-center justify-between text-[11px] text-zinc-400">
                  <span>
                    Target{" "}
                    {lockTarget.isDir === true
                      ? "Folder"
                      : lockTarget.isDir === false
                      ? "File"
                      : "Item"}
                  </span>
                  {typeof lockTarget.sizeBytes === "number" &&
                    lockTarget.sizeBytes > 0 && (
                      <span className="font-mono text-zinc-300 tabular-nums">
                        {formatBytes(lockTarget.sizeBytes)}
                      </span>
                    )}
                </div>
                <div className="mt-1 break-all font-mono text-xs text-zinc-100">
                  {lockTarget.path}
                </div>
              </div>

              {hardBlockedByGuard && (
                <div className="flex items-start gap-2 rounded-lg border border-rose-500/40 bg-rose-500/10 p-3 text-xs text-rose-200">
                  <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-rose-400" />
                  <div>
                    <div className="font-semibold">Protected Path Blocked</div>
                    <div className="mt-0.5 text-rose-200/90">
                      {safetyStatus?.reason ||
                        "DiskGate's non-bypassable denylist blocks locking this path."}
                    </div>
                  </div>
                </div>
              )}

              {!hardBlockedByGuard && gitWarningVisible && (
                <div className="space-y-2 rounded-lg border border-amber-500/40 bg-amber-500/10 p-3 text-xs text-amber-200">
                  <div className="flex items-start gap-2">
                    <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-300" />
                    <div>
                      <div className="font-semibold">
                        Git Repository Detected
                      </div>
                      <div className="mt-0.5 text-amber-200/90">
                        This directory contains a <code>.git</code> repository.
                        Locking it will pack the entire repository into an
                        encrypted <code>.dglock</code> file.
                      </div>
                    </div>
                  </div>
                  <label className="flex cursor-pointer items-center gap-2 pt-0.5 font-medium text-amber-100">
                    <input
                      type="checkbox"
                      checked={allowGitOverride}
                      onChange={(e) => setAllowGitOverride(e.target.checked)}
                      className="rounded border-amber-400/50 bg-zinc-950"
                    />
                    <span>
                      Override Git protection and lock this repository
                    </span>
                  </label>
                </div>
              )}

              {/* Key Fields */}
              <div className="flex items-center justify-between pt-0.5">
                <span className="text-[11px] font-medium text-zinc-300">
                  Dual Passkeys (minimum {MIN_KEY_LEN} characters, must differ)
                </span>
                <button
                  type="button"
                  onClick={() => setShowLockKeys((v) => !v)}
                  className="inline-flex items-center gap-1 text-[11px] text-zinc-400 hover:text-zinc-200"
                >
                  {showLockKeys ? (
                    <>
                      <EyeOff className="h-3 w-3" /> Hide keys
                    </>
                  ) : (
                    <>
                      <Eye className="h-3 w-3" /> Show keys
                    </>
                  )}
                </button>
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div className="space-y-1">
                  <label className="block text-[11px] font-medium text-emerald-300">
                    1. Unlock Key (decrypt &amp; restore)
                  </label>
                  <input
                    type={showLockKeys ? "text" : "password"}
                    value={unlockKey}
                    onChange={(e) => setUnlockKey(e.target.value)}
                    disabled={locking || hardBlockedByGuard}
                    placeholder="Enter Unlock Key"
                    autoComplete="new-password"
                    className="h-8 w-full rounded-md border border-zinc-700 bg-zinc-950 px-2.5 text-xs text-zinc-100 placeholder-zinc-500 focus:border-zinc-500 focus:outline-none"
                  />
                </div>
                <div className="space-y-1">
                  <label className="block text-[11px] font-medium text-zinc-400">
                    Confirm Unlock Key
                  </label>
                  <input
                    type={showLockKeys ? "text" : "password"}
                    value={unlockKeyConfirm}
                    onChange={(e) => setUnlockKeyConfirm(e.target.value)}
                    disabled={locking || hardBlockedByGuard}
                    placeholder="Repeat Unlock Key"
                    autoComplete="new-password"
                    className="h-8 w-full rounded-md border border-zinc-700 bg-zinc-950 px-2.5 text-xs text-zinc-100 placeholder-zinc-500 focus:border-zinc-500 focus:outline-none"
                  />
                </div>

                <div className="space-y-1">
                  <label className="block text-[11px] font-medium text-rose-300">
                    2. Delete Key (route to delete modal)
                  </label>
                  <input
                    type={showLockKeys ? "text" : "password"}
                    value={deleteKey}
                    onChange={(e) => setDeleteKey(e.target.value)}
                    disabled={locking || hardBlockedByGuard}
                    placeholder="Enter separate Delete Key"
                    autoComplete="new-password"
                    className="h-8 w-full rounded-md border border-zinc-700 bg-zinc-950 px-2.5 text-xs text-zinc-100 placeholder-zinc-500 focus:border-zinc-500 focus:outline-none"
                  />
                </div>
                <div className="space-y-1">
                  <label className="block text-[11px] font-medium text-zinc-400">
                    Confirm Delete Key
                  </label>
                  <input
                    type={showLockKeys ? "text" : "password"}
                    value={deleteKeyConfirm}
                    onChange={(e) => setDeleteKeyConfirm(e.target.value)}
                    disabled={locking || hardBlockedByGuard}
                    placeholder="Repeat Delete Key"
                    autoComplete="new-password"
                    className="h-8 w-full rounded-md border border-zinc-700 bg-zinc-950 px-2.5 text-xs text-zinc-100 placeholder-zinc-500 focus:border-zinc-500 focus:outline-none"
                  />
                </div>
              </div>

              <div className="space-y-1">
                <label className="block text-[11px] font-medium text-zinc-400">
                  Optional Label / Hint (stored in plaintext header; never write
                  your keys here)
                </label>
                <input
                  type="text"
                  maxLength={140}
                  value={hint}
                  onChange={(e) => setHint(e.target.value)}
                  disabled={locking || hardBlockedByGuard}
                  placeholder="e.g. Tax archive 2026"
                  className="h-8 w-full rounded-md border border-zinc-800 bg-zinc-950 px-2.5 text-xs text-zinc-200 placeholder-zinc-500 focus:border-zinc-600 focus:outline-none"
                />
              </div>

              {/* Original Plaintext Cleanup Mode */}
              <div className="space-y-2 pt-1">
                <div className="text-[11px] font-medium text-zinc-300">
                  Original Unencrypted Item Handling (after .dglock verification)
                </div>
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  <label
                    className={`flex cursor-pointer items-start gap-2 rounded-lg border p-2.5 ${
                      cleanupMode === "recycle_bin"
                        ? "border-zinc-500 bg-zinc-800/60 text-zinc-100"
                        : "border-zinc-800 bg-zinc-950/60 text-zinc-400"
                    }`}
                  >
                    <input
                      type="radio"
                      name="origCleanup"
                      checked={cleanupMode === "recycle_bin"}
                      onChange={() => {
                        setCleanupMode("recycle_bin");
                        setPermanentConfirmed(false);
                      }}
                      disabled={locking || hardBlockedByGuard}
                      className="mt-0.5"
                    />
                    <div>
                      <div className="font-medium">
                        Move original to Recycle Bin
                      </div>
                      <div className="mt-0.5 text-[11px] text-zinc-400">
                        Safe default. Empty Recycle Bin when ready to remove the
                        plaintext copy.
                      </div>
                    </div>
                  </label>

                  <label
                    className={`flex cursor-pointer items-start gap-2 rounded-lg border p-2.5 ${
                      cleanupMode === "permanent"
                        ? "border-rose-500/60 bg-rose-500/10 text-rose-100"
                        : "border-zinc-800 bg-zinc-950/60 text-zinc-400"
                    }`}
                  >
                    <input
                      type="radio"
                      name="origCleanup"
                      checked={cleanupMode === "permanent"}
                      onChange={() => setCleanupMode("permanent")}
                      disabled={locking || hardBlockedByGuard}
                      className="mt-0.5"
                    />
                    <div>
                      <div className="font-medium">
                        Erase original permanently
                      </div>
                      <div className="mt-0.5 text-[11px] text-zinc-400">
                        Bypasses Recycle Bin once the encrypted .dglock file is
                        synced to disk.
                      </div>
                    </div>
                  </label>
                </div>

                {cleanupMode === "permanent" && (
                  <label className="flex cursor-pointer items-center gap-2 rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-[11px] text-rose-200">
                    <input
                      type="checkbox"
                      checked={permanentConfirmed}
                      onChange={(e) => setPermanentConfirmed(e.target.checked)}
                      disabled={locking}
                    />
                    <span>
                      I confirm permanently erasing the unencrypted original
                      after the .dglock container is verified.
                    </span>
                  </label>
                )}
              </div>

              <label className="flex cursor-pointer items-start gap-2 rounded-lg border border-zinc-800 bg-zinc-900/50 px-3 py-2.5 text-[11px] text-zinc-200">
                <input
                  type="checkbox"
                  checked={keysSavedConfirmed}
                  onChange={(e) => setKeysSavedConfirmed(e.target.checked)}
                  disabled={locking || hardBlockedByGuard}
                  className="mt-0.5"
                />
                <span>
                  I saved both the <strong>Unlock Key</strong> and the{" "}
                  <strong>Delete Key</strong>. Encrypted contents cannot be
                  decrypted with the Delete Key or recovered if the Unlock Key
                  is lost.
                </span>
              </label>

              {lockValidationMessage && (
                <div className="text-[11px] text-zinc-400">
                  {lockValidationMessage}
                </div>
              )}

              {lockModalError && (
                <div className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-200">
                  {lockModalError}
                </div>
              )}
            </div>

            <div className="flex items-center justify-end gap-2 border-t border-zinc-800 px-5 py-3">
              <button
                type="button"
                disabled={locking}
                onClick={() => setLockTarget(null)}
                className="h-8 rounded-md border border-zinc-700 bg-zinc-900 px-3 text-xs font-medium text-zinc-300 hover:bg-zinc-800 disabled:opacity-40"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={
                  locking || hardBlockedByGuard || Boolean(lockValidationMessage)
                }
                onClick={() => void handleConfirmLock()}
                className="inline-flex h-8 items-center gap-1.5 rounded-md bg-zinc-100 px-3.5 text-xs font-semibold text-zinc-950 hover:bg-white disabled:opacity-40"
              >
                <Lock className="h-3.5 w-3.5" />
                {locking ? "Encrypting…" : "Encrypt & Lock"}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Dual-Key Entry Modal (Unlock Key OR Delete Key) */}
      {keyPromptItem && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4">
          <div className="w-full max-w-md rounded-xl border border-zinc-700/90 bg-[#111113] shadow-2xl">
            <div className="flex items-center justify-between border-b border-zinc-800 px-5 py-3.5">
              <div className="flex items-center gap-2">
                <Unlock className="h-4 w-4 text-zinc-200" />
                <h2 className="text-sm font-semibold text-zinc-100">
                  Enter Key for {keyPromptItem.display_name}
                </h2>
              </div>
              <button
                type="button"
                disabled={submittingKey}
                onClick={() => setKeyPromptItem(null)}
                className="rounded p-1 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100 disabled:opacity-40"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <form
              onSubmit={(e) => {
                e.preventDefault();
                void handleSubmitKey();
              }}
              className="space-y-3.5 px-5 py-4 text-xs"
            >
              <div className="rounded-lg border border-zinc-800 bg-zinc-950/80 px-3 py-2">
                <div className="flex items-center justify-between text-[11px] text-zinc-400">
                  <span>
                    {keyPromptItem.item_kind === "dir"
                      ? `Encrypted Folder (${keyPromptItem.entry_count} items)`
                      : "Encrypted File"}
                  </span>
                  <span className="font-mono text-zinc-300 tabular-nums">
                    {formatBytes(keyPromptItem.container_size_bytes)}
                  </span>
                </div>
                <div className="mt-1 break-all font-mono text-[11px] text-zinc-300">
                  {keyPromptItem.locked_path}
                </div>
                {keyPromptItem.hint && (
                  <div className="mt-1.5 text-[11px] text-zinc-400">
                    Hint:{" "}
                    <span className="text-zinc-200">{keyPromptItem.hint}</span>
                  </div>
                )}
              </div>

              <div className="space-y-1.5">
                <div className="flex items-center justify-between">
                  <label className="text-[11px] font-medium text-zinc-300">
                    Enter Unlock Key or Delete Key
                  </label>
                  <button
                    type="button"
                    onClick={() => setShowCandidateKey((v) => !v)}
                    className="inline-flex items-center gap-1 text-[11px] text-zinc-400 hover:text-zinc-200"
                  >
                    {showCandidateKey ? (
                      <>
                        <EyeOff className="h-3 w-3" /> Hide
                      </>
                    ) : (
                      <>
                        <Eye className="h-3 w-3" /> Show
                      </>
                    )}
                  </button>
                </div>
                <input
                  type={showCandidateKey ? "text" : "password"}
                  autoFocus
                  value={candidateKey}
                  onChange={(e) => setCandidateKey(e.target.value)}
                  disabled={submittingKey}
                  placeholder="Type Unlock Key or Delete Key…"
                  className="h-9 w-full rounded-md border border-zinc-700 bg-zinc-950 px-3 text-xs text-zinc-100 placeholder-zinc-500 focus:border-zinc-500 focus:outline-none"
                />
              </div>

              <div className="rounded-lg border border-zinc-800/80 bg-zinc-900/40 px-3 py-2 text-[11px] text-zinc-400">
                <div>
                  <strong className="text-zinc-200">Unlock Key:</strong>{" "}
                  verifies integrity, decrypts, and restores{" "}
                  <span className="font-mono text-zinc-300">
                    {keyPromptItem.display_name}
                  </span>
                  .
                </div>
                <div className="mt-1">
                  <strong className="text-zinc-200">Delete Key:</strong> stages
                  this <span className="font-mono">.dglock</span> container and
                  opens DiskGate&apos;s confirmed deletion modal.
                </div>
              </div>

              {keyPromptError && (
                <div className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-200">
                  {keyPromptError}
                </div>
              )}

              <div className="flex items-center justify-end gap-2 pt-1">
                <button
                  type="button"
                  disabled={submittingKey}
                  onClick={() => setKeyPromptItem(null)}
                  className="h-8 rounded-md border border-zinc-700 bg-zinc-900 px-3 text-xs font-medium text-zinc-300 hover:bg-zinc-800 disabled:opacity-40"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={submittingKey || !candidateKey.trim()}
                  className="inline-flex h-8 items-center gap-1.5 rounded-md bg-zinc-100 px-3.5 text-xs font-semibold text-zinc-950 hover:bg-white disabled:opacity-40"
                >
                  <KeyRound className="h-3.5 w-3.5" />
                  {submittingKey ? "Verifying…" : "Verify Key"}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      <ContextMenu
        open={Boolean(menuState)}
        x={menuState?.x ?? 0}
        y={menuState?.y ?? 0}
        items={
          menuState
            ? ([
                {
                  id: "enter_key",
                  label: "Enter Unlock or Delete Key…",
                  disabled: !menuState.item.exists_on_disk,
                  onSelect: () => openEnterKeyModalFor(menuState.item),
                },
                {
                  id: "reveal",
                  label: "Open in File Explorer",
                  disabled: !menuState.item.exists_on_disk,
                  onSelect: () => void handleReveal(menuState.item.locked_path),
                },
                {
                  id: "copy_locked",
                  label: "Copy .dglock Path",
                  onSelect: () => {
                    void navigator.clipboard?.writeText(
                      menuState.item.locked_path
                    );
                  },
                },
                {
                  id: "copy_original",
                  label: "Copy Original Path",
                  onSelect: () => {
                    void navigator.clipboard?.writeText(
                      menuState.item.original_path
                    );
                  },
                },
                ...(!menuState.item.exists_on_disk
                  ? [
                      {
                        id: "prune",
                        label: "Remove Missing Entry",
                        onSelect: () => void handlePruneMissing(menuState.item),
                      },
                    ]
                  : []),
              ] satisfies ContextMenuAction[])
            : []
        }
        onClose={() => setMenuState(null)}
      />
    </div>
  );
}
