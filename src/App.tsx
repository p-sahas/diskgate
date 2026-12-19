import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ArrowLeft, ArrowRight, Maximize2, X } from "lucide-react";
import { AppManager } from "./components/AppManager";
import { AuditLog } from "./components/AuditLog";
import {
  ConfirmationModal,
  type ConfirmExecuteOptions,
} from "./components/ConfirmationModal";
import { DriveOverview } from "./components/DriveOverview";
import { DuplicateFinder } from "./components/DuplicateFinder";
import { ErrorBoundary } from "./components/ErrorBoundary";
import {
  FileLockManager,
  type LockTargetDraft,
} from "./components/FileLockManager";
import { HygieneScanner } from "./components/HygieneScanner";
import { MemoryManager } from "./components/MemoryManager";
import { ReviewQueue } from "./components/ReviewQueue";
import { Sidebar } from "./components/Sidebar";
import { SmartCleanup } from "./components/SmartCleanup";
import { StartupManager } from "./components/StartupManager";
import { StorageExplorer } from "./components/StorageExplorer";
import { formatBytes } from "./lib/format";
import {
  cancelScan,
  executeCleanupPlan,
  extractErrorMessage,
  getAppMeta,
  getAuditLog,
  getAuditLogPath,
  getDrives,
  getFolderChildren,
  listenCleanupProgress,
  listenScanProgress,
  pickFolderDialog,
  refreshScannedFolder,
  startScan,
} from "./lib/tauri";
import type {
  AppMeta,
  AuditLogEntry,
  CleanupItemOutcome,
  CleanupProgress,
  CleanupReport,
  DeleteMode,
  DriveInfo,
  FolderListing,
  NavTab,
  ScanProgress,
  ScanSummary,
  StagedItem,
} from "./types/diskgate";

interface NavEntry {
  tab: NavTab;
  explorerPath?: string;
}

const TAB_LABELS: Record<NavTab, string> = {
  overview: "Drives",
  explorer: "Explorer",
  cleanup: "Packages & Cache",
  duplicates: "Duplicates & Similar",
  hygiene: "Empty & Broken",
  apps: "Applications",
  startup: "Startup",
  memory: "Memory",
  filelock: "File Lock",
  queue: "Review Queue",
  audit: "Audit Log",
};

export function App() {
  const [navHistory, setNavHistory] = useState<NavEntry[]>([{ tab: "overview" }]);
  const [navIndex, setNavIndex] = useState(0);
  const navIndexRef = useRef(0);
  navIndexRef.current = navIndex;

  const activeEntry = navHistory[navIndex] ?? { tab: "overview" };
  const activeTab = activeEntry.tab;

  const [drives, setDrives] = useState<DriveInfo[]>([]);
  const [loadingDrives, setLoadingDrives] = useState(false);

  const [isScanning, setIsScanning] = useState(false);
  const [scanProgress, setScanProgress] = useState<ScanProgress | null>(null);
  const [scanSummary, setScanSummary] = useState<ScanSummary | null>(null);
  const [currentListing, setCurrentListing] = useState<FolderListing | null>(
    null
  );
  const [scanError, setScanError] = useState<string | null>(null);

  const [stagedItems, setStagedItems] = useState<StagedItem[]>([]);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [confirmInitialMode, setConfirmInitialMode] =
    useState<DeleteMode>("recycle_bin");
  const [confirmMinimized, setConfirmMinimized] = useState(false);
  const confirmMinimizedRef = useRef(false);
  confirmMinimizedRef.current = confirmMinimized;
  const [executingCleanup, setExecutingCleanup] = useState(false);
  const [activeDeleteItems, setActiveDeleteItems] = useState<StagedItem[]>([]);
  const [activeDeleteMode, setActiveDeleteMode] =
    useState<DeleteMode>("recycle_bin");
  const [cleanupProgress, setCleanupProgress] =
    useState<CleanupProgress | null>(null);
  const [cleanupError, setCleanupError] = useState<string | null>(null);
  const [lastReport, setLastReport] = useState<CleanupReport | null>(null);
  const [cleanupDoneBanner, setCleanupDoneBanner] =
    useState<CleanupReport | null>(null);
  const [deletedBatch, setDeletedBatch] = useState<{
    id: number;
    paths: string[];
  } | null>(null);
  const [pendingLockTarget, setPendingLockTarget] =
    useState<LockTargetDraft | null>(null);
  const [pendingOpenContainerPath, setPendingOpenContainerPath] = useState<
    string | null
  >(null);

  const [auditEntries, setAuditEntries] = useState<AuditLogEntry[]>([]);
  const [auditLogPath, setAuditLogPath] = useState("");
  const [loadingAudit, setLoadingAudit] = useState(false);
  const [appMeta, setAppMeta] = useState<AppMeta>({
    version: "1.0.0",
    is_elevated: false,
  });

  const stagedPaths = useMemo(
    () => new Set(stagedItems.map((i) => i.path)),
    [stagedItems]
  );

  const stagedBytes = useMemo(
    () => stagedItems.reduce((acc, i) => acc + i.size, 0),
    [stagedItems]
  );

  const pushNav = useCallback((entry: NavEntry) => {
    setNavHistory((prev) => {
      const idx = navIndexRef.current;
      const current = prev[idx];
      if (
        current &&
        current.tab === entry.tab &&
        current.explorerPath === entry.explorerPath
      ) {
        return prev;
      }
      const sliced = prev.slice(0, idx + 1);
      const next = [...sliced, entry];
      navIndexRef.current = next.length - 1;
      setNavIndex(next.length - 1);
      return next;
    });
  }, []);

  const canGoBack = navIndex > 0;
  const canGoForward = navIndex < navHistory.length - 1;

  const goBack = useCallback(() => {
    setNavIndex((idx) => {
      if (idx <= 0) return idx;
      const target = navHistory[idx - 1];
      if (target?.tab === "explorer" && target.explorerPath) {
        void getFolderChildren(target.explorerPath)
          .then((listing) => setCurrentListing(listing))
          .catch(() => {});
      }
      return idx - 1;
    });
  }, [navHistory]);

  const goForward = useCallback(() => {
    setNavIndex((idx) => {
      if (idx >= navHistory.length - 1) return idx;
      const target = navHistory[idx + 1];
      if (target?.tab === "explorer" && target.explorerPath) {
        void getFolderChildren(target.explorerPath)
          .then((listing) => setCurrentListing(listing))
          .catch(() => {});
      }
      return idx + 1;
    });
  }, [navHistory]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.altKey && e.key === "ArrowLeft") {
        e.preventDefault();
        goBack();
      } else if (e.altKey && e.key === "ArrowRight") {
        e.preventDefault();
        goForward();
      }
    };
    const onMouseUp = (e: MouseEvent) => {
      if (e.button === 3) {
        e.preventDefault();
        goBack();
      } else if (e.button === 4) {
        e.preventDefault();
        goForward();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("mouseup", onMouseUp);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("mouseup", onMouseUp);
    };
  }, [goBack, goForward]);

  useEffect(() => {
    const onDeleteShortcut = (e: KeyboardEvent) => {
      if (e.key !== "Delete" || e.ctrlKey || e.metaKey || e.altKey) return;
      if (confirmOpen || executingCleanup || stagedItems.length === 0) return;
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable)
      ) {
        return;
      }
      e.preventDefault();
      setCleanupError(null);
      setConfirmInitialMode("recycle_bin");
      setConfirmMinimized(false);
      setConfirmOpen(true);
    };
    window.addEventListener("keydown", onDeleteShortcut);
    return () => window.removeEventListener("keydown", onDeleteShortcut);
  }, [confirmOpen, executingCleanup, stagedItems.length]);

  const selectTab = useCallback(
    (tab: NavTab) => {
      pushNav({
        tab,
        explorerPath:
          tab === "explorer" ? currentListing?.current_path : undefined,
      });
    },
    [pushNav, currentListing?.current_path]
  );

  const loadDrives = useCallback(async () => {
    setLoadingDrives(true);
    try {
      const list = await getDrives();
      setDrives(list);
    } catch (err) {
      setScanError(extractErrorMessage(err));
    } finally {
      setLoadingDrives(false);
    }
  }, []);

  const loadAudit = useCallback(async () => {
    setLoadingAudit(true);
    try {
      const [entries, path] = await Promise.all([
        getAuditLog(200),
        getAuditLogPath(),
      ]);
      setAuditEntries(entries);
      setAuditLogPath(path);
    } catch {
      // Non-fatal if audit file does not exist yet
    } finally {
      setLoadingAudit(false);
    }
  }, []);

  useEffect(() => {
    void loadDrives();
    void loadAudit();
    void getAppMeta()
      .then((meta) => setAppMeta(meta))
      .catch(() => {});

    let unlistenScan: (() => void) | undefined;
    let unlistenCleanup: (() => void) | undefined;
    void listenScanProgress((progress) => {
      setScanProgress(progress);
    }).then((fn) => {
      unlistenScan = fn;
    });
    void listenCleanupProgress((progress) => {
      setCleanupProgress(progress);
    }).then((fn) => {
      unlistenCleanup = fn;
    });

    return () => {
      if (unlistenScan) unlistenScan();
      if (unlistenCleanup) unlistenCleanup();
    };
  }, [loadDrives, loadAudit]);

  const handleScanPath = useCallback(
    async (path: string) => {
      pushNav({ tab: "explorer", explorerPath: path });
      setIsScanning(true);
      setScanError(null);
      setScanProgress({
        root_path: path,
        files_scanned: 0,
        dirs_scanned: 0,
        bytes_scanned: 0,
        current_path: path,
        elapsed_ms: 0,
      });

      try {
        const summary = await startScan(path);
        setScanSummary(summary);
        const rootListing = await getFolderChildren(summary.root_path);
        setCurrentListing(rootListing);
        pushNav({ tab: "explorer", explorerPath: rootListing.current_path });
      } catch (err) {
        setScanError(extractErrorMessage(err));
      } finally {
        setIsScanning(false);
      }
    },
    [pushNav]
  );

  const handleCancelScan = useCallback(async () => {
    try {
      await cancelScan();
    } catch (err) {
      setScanError(extractErrorMessage(err));
    }
  }, []);

  const handlePickFolder = useCallback(async () => {
    try {
      const picked = await pickFolderDialog();
      if (picked) {
        await handleScanPath(picked);
      }
    } catch (err) {
      setScanError(extractErrorMessage(err));
    }
  }, [handleScanPath]);

  const handleNavigateFolder = useCallback(
    async (path: string) => {
      try {
        const listing = await getFolderChildren(path);
        setCurrentListing(listing);
        pushNav({ tab: "explorer", explorerPath: listing.current_path });
      } catch (err) {
        setScanError(extractErrorMessage(err));
      }
    },
    [pushNav]
  );

  const handleRefreshCurrentFolder = useCallback(
    async (path: string) => {
      setScanError(null);
      try {
        const refreshed = await refreshScannedFolder(path);
        setScanSummary(refreshed.summary);
        setCurrentListing(refreshed.listing);
      } catch (err) {
        setScanError(extractErrorMessage(err));
      }
    },
    []
  );

  const handleToggleStage = useCallback((item: StagedItem) => {
    setStagedItems((prev) => {
      const exists = prev.some((i) => i.path === item.path);
      if (exists) {
        return prev.filter((i) => i.path !== item.path);
      }
      return [...prev, item];
    });
  }, []);

  const handleStageMany = useCallback((items: StagedItem[]) => {
    setStagedItems((prev) => {
      const seen = new Set(prev.map((i) => i.path));
      const additions = items.filter((i) => !seen.has(i.path));
      return additions.length > 0 ? [...prev, ...additions] : prev;
    });
  }, []);

  const handleRemoveStaged = useCallback((path: string) => {
    setStagedItems((prev) => prev.filter((i) => i.path !== path));
  }, []);

  const handleUnstageMany = useCallback((paths: string[]) => {
    if (paths.length === 0) return;
    const targetSet = new Set(paths);
    setStagedItems((prev) => prev.filter((i) => !targetSet.has(i.path)));
  }, []);

  const handleClearStaged = useCallback(() => {
    setStagedItems([]);
  }, []);

  const handleOpenConfirmModal = useCallback(() => {
    if (executingCleanup) {
      setConfirmMinimized(false);
      setConfirmOpen(true);
      return;
    }
    setCleanupError(null);
    setConfirmInitialMode("recycle_bin");
    setConfirmMinimized(false);
    setConfirmOpen(true);
  }, [executingCleanup]);

  const handleRequestDeleteItem = useCallback(
    (item: StagedItem) => {
      setStagedItems((prev) => {
        if (prev.some((i) => i.path === item.path)) {
          return prev;
        }
        return [...prev, item];
      });
      if (!executingCleanup) {
        setCleanupError(null);
        setConfirmInitialMode("recycle_bin");
      }
      setConfirmMinimized(false);
      setConfirmOpen(true);
    },
    [executingCleanup]
  );

  const handleRequestLockItem = useCallback(
    (item: StagedItem) => {
      setPendingLockTarget({
        path: item.path,
        isDir: item.is_dir,
        sizeBytes: item.size,
      });
      selectTab("filelock");
    },
    [selectTab]
  );

  const handleOpenLockedContainer = useCallback(
    (path: string) => {
      setPendingOpenContainerPath(path);
      selectTab("filelock");
    },
    [selectTab]
  );

  const handleAfterFileLockFsChange = useCallback(
    (affectedParentPath: string) => {
      void loadDrives();
      if (!scanSummary?.root_path) return;
      const rootLower = scanSummary.root_path
        .replace(/[\\/]+$/, "")
        .toLowerCase();
      const targetLower = affectedParentPath
        .replace(/[\\/]+$/, "")
        .toLowerCase();
      if (
        targetLower === rootLower ||
        targetLower.startsWith(`${rootLower}\\`)
      ) {
        void refreshScannedFolder(affectedParentPath)
          .then((refreshed) => {
            setScanSummary(refreshed.summary);
            if (
              currentListing?.current_path &&
              currentListing.current_path
                .replace(/[\\/]+$/, "")
                .toLowerCase() === targetLower
            ) {
              setCurrentListing(refreshed.listing);
            }
          })
          .catch(() => {});
      }
    },
    [loadDrives, scanSummary?.root_path, currentListing?.current_path]
  );

  const handleRetryFailedForceDelete = useCallback(
    (outcomes: CleanupItemOutcome[]) => {
      if (executingCleanup || outcomes.length === 0) return;
      const retryItems: StagedItem[] = outcomes.map((o) => {
        const clean = o.path.replace(/[\\/]+$/, "");
        const baseName = clean.split(/[\\/]/).pop() || o.path;
        return {
          path: o.path,
          name: baseName,
          size: o.size_bytes,
          is_dir: Boolean(o.is_dir),
          source: "retry_force_delete",
        };
      });
      setStagedItems((prev) => {
        const byPath = new Map(prev.map((i) => [i.path.toLowerCase(), i]));
        for (const item of retryItems) {
          byPath.set(item.path.toLowerCase(), item);
        }
        return Array.from(byPath.values());
      });
      setCleanupDoneBanner(null);
      setCleanupError(null);
      setConfirmInitialMode("force_permanent");
      setConfirmMinimized(false);
      setConfirmOpen(true);
    },
    [executingCleanup]
  );

  const handleRetryBlockedGitOverride = useCallback(
    (outcomes: CleanupItemOutcome[]) => {
      if (executingCleanup || outcomes.length === 0) return;
      const retryItems: StagedItem[] = outcomes.map((o) => {
        const clean = o.path.replace(/[\\/]+$/, "");
        const baseName = clean.split(/[\\/]/).pop() || o.path;
        return {
          path: o.path,
          name: baseName,
          size: o.size_bytes,
          is_dir: true,
          source: "retry_git_override",
          is_git_repo: true,
        };
      });
      setStagedItems((prev) => {
        const byPath = new Map(prev.map((i) => [i.path.toLowerCase(), i]));
        for (const item of retryItems) {
          byPath.set(item.path.toLowerCase(), item);
        }
        return Array.from(byPath.values());
      });
      setCleanupDoneBanner(null);
      setCleanupError(null);
      setConfirmInitialMode("recycle_bin");
      setConfirmMinimized(false);
      setConfirmOpen(true);
    },
    [executingCleanup]
  );

  const handleConfirmCleanup = useCallback(
    async (opts: ConfirmExecuteOptions) => {
      if (executingCleanup || stagedItems.length === 0) return;
      const previousPath = currentListing?.current_path;
      const batchItems = [...stagedItems];
      const submittedPaths = new Set(batchItems.map((i) => i.path));

      setActiveDeleteItems(batchItems);
      setActiveDeleteMode(opts.deleteMode);
      setCleanupDoneBanner(null);
      setExecutingCleanup(true);
      setCleanupProgress({
        completed: 0,
        total: batchItems.length,
        current_path: batchItems[0]?.path ?? "",
        mode: opts.deleteMode,
      });
      setCleanupError(null);

      try {
        const report = await executeCleanupPlan({
          items: batchItems.map((item) => ({
            path: item.path,
            expected_size_bytes: item.size,
            is_dir: item.is_dir,
            source: item.source,
          })),
          confirmed_by_user: true,
          allow_git_override: opts.allowGitOverride,
          delete_mode: opts.deleteMode,
          force_confirmed: opts.forceConfirmed,
          schedule_reboot_if_locked: opts.scheduleRebootIfLocked,
        });

        setLastReport(report);
        const removed = report.outcomes
          .filter(
            (o) =>
              o.status === "moved_to_recycle_bin" ||
              o.status === "permanently_deleted" ||
              o.status === "scheduled_delete_on_reboot"
          )
          .map((o) => o.path);
        if (removed.length > 0) {
          setDeletedBatch((prev) => ({
            id: (prev?.id ?? 0) + 1,
            paths: removed,
          }));
        }

        setStagedItems((prev) =>
          prev.filter((i) => !submittedPaths.has(i.path))
        );
        setExecutingCleanup(false);
        setCleanupProgress(null);
        setActiveDeleteItems([]);
        setConfirmOpen(false);

        if (confirmMinimizedRef.current) {
          setConfirmMinimized(false);
          setCleanupDoneBanner(report);
        } else {
          setConfirmMinimized(false);
          selectTab("queue");
        }

        await Promise.all([loadAudit(), loadDrives()]);

        if (scanSummary?.root_path) {
          const refreshTarget = previousPath ?? scanSummary.root_path;
          try {
            const refreshed = await refreshScannedFolder(refreshTarget);
            setScanSummary(refreshed.summary);
            setCurrentListing(refreshed.listing);
          } catch {
            // Ignore post-cleanup refresh failure rather than triggering a heavy full-drive rescan
          }
        }
      } catch (err) {
        setCleanupError(extractErrorMessage(err));
        setExecutingCleanup(false);
        setCleanupProgress(null);
        setActiveDeleteItems([]);
        setConfirmMinimized(false);
        setConfirmOpen(true);
      }
    },
    [
      executingCleanup,
      stagedItems,
      currentListing?.current_path,
      selectTab,
      loadAudit,
      loadDrives,
      scanSummary,
    ]
  );

  return (
    <div className="flex h-screen w-screen overflow-hidden bg-[#0b0b0d] text-zinc-200">
      <Sidebar
        activeTab={activeTab}
        onSelectTab={selectTab}
        stagedCount={stagedItems.length}
        stagedBytes={stagedBytes}
        isScanning={isScanning}
        appVersion={appMeta.version}
        isElevated={appMeta.is_elevated}
      />

      <div className="flex min-w-0 flex-1 flex-col">
        {/* Top Navigation Bar with Back / Forward */}
        <header className="flex h-13 shrink-0 items-center justify-between border-b border-zinc-800/90 bg-[#0b0b0d] px-5">
          <div className="flex min-w-0 items-center gap-3">
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={goBack}
                disabled={!canGoBack}
                title="Back (Alt+Left)"
                className="inline-flex h-8 items-center gap-1 rounded-md border border-zinc-800 bg-zinc-900 px-2.5 text-xs text-zinc-300 hover:bg-zinc-800 hover:text-zinc-100 disabled:opacity-30"
              >
                <ArrowLeft className="h-4 w-4" />
              </button>
              <button
                type="button"
                onClick={goForward}
                disabled={!canGoForward}
                title="Forward (Alt+Right)"
                className="inline-flex h-8 items-center gap-1 rounded-md border border-zinc-800 bg-zinc-900 px-2.5 text-xs text-zinc-300 hover:bg-zinc-800 hover:text-zinc-100 disabled:opacity-30"
              >
                <ArrowRight className="h-4 w-4" />
              </button>
            </div>

            <span className="text-sm font-semibold text-zinc-100">
              {TAB_LABELS[activeTab]}
            </span>

            {activeTab === "explorer" && currentListing?.current_path && (
              <span className="truncate font-mono text-xs text-zinc-500">
                {currentListing.current_path}
              </span>
            )}
          </div>

          <div className="flex items-center gap-2">
            {executingCleanup && confirmMinimized && (
              <button
                type="button"
                onClick={() => setConfirmMinimized(false)}
                title="Expand deletion progress"
                className="inline-flex h-8 items-center gap-2 rounded-md border border-zinc-700 bg-zinc-900 px-3 text-xs font-medium text-zinc-100 hover:bg-zinc-800 tabular-nums"
              >
                <span
                  className={`h-2 w-2 animate-pulse rounded-full ${
                    activeDeleteMode === "force_permanent"
                      ? "bg-rose-500"
                      : "bg-zinc-200"
                  }`}
                />
                <span>
                  {activeDeleteMode === "force_permanent"
                    ? "Force deleting"
                    : "Recycling"}{" "}
                  {(() => {
                    const total =
                      cleanupProgress?.total ?? activeDeleteItems.length;
                    const done = Math.min(
                      (cleanupProgress?.completed ?? 0) + 1,
                      total
                    );
                    return `${done} / ${total}`;
                  })()}
                </span>
              </button>
            )}

            {stagedItems.length > 0 && activeTab !== "queue" && (
              <>
                <button
                  type="button"
                  onClick={handleClearStaged}
                  className="h-8 rounded-md border border-zinc-800 bg-zinc-900 px-2.5 text-xs font-medium text-zinc-400 hover:bg-zinc-800 hover:text-zinc-200"
                >
                  Clear
                </button>
                <button
                  type="button"
                  onClick={() => selectTab("queue")}
                  className="h-8 rounded-md border border-zinc-700 bg-zinc-900 px-3 text-xs font-medium text-zinc-200 hover:bg-zinc-800 tabular-nums"
                >
                  Queue: {stagedItems.length} ({formatBytes(stagedBytes)})
                </button>
                <button
                  type="button"
                  onClick={handleOpenConfirmModal}
                  className="h-8 rounded-md bg-rose-600 px-3.5 text-xs font-semibold text-white hover:bg-rose-500"
                >
                  Delete ({stagedItems.length})…
                </button>
              </>
            )}
          </div>
        </header>

        {/* Keep-alive Tab Views wrapped in ErrorBoundary */}
        <main className="min-h-0 flex-1 overflow-y-auto p-5">
          <ErrorBoundary onReset={() => selectTab("overview")}>
            <div className={activeTab === "overview" ? "block" : "hidden"}>
            <DriveOverview
              drives={drives}
              loadingDrives={loadingDrives}
              isScanning={isScanning}
              onRefreshDrives={() => void loadDrives()}
              onScanPath={(path) => void handleScanPath(path)}
              onPickFolder={handlePickFolder}
            />
          </div>

          <div className={activeTab === "explorer" ? "block" : "hidden"}>
            <StorageExplorer
              isActive={activeTab === "explorer"}
              drives={drives}
              isScanning={isScanning}
              progress={scanProgress}
              scanSummary={scanSummary}
              currentListing={currentListing}
              scanError={scanError}
              stagedPaths={stagedPaths}
              stagedCount={stagedItems.length}
              stagedBytes={stagedBytes}
              onScanPath={(path) => void handleScanPath(path)}
              onRefreshFolder={(path) => void handleRefreshCurrentFolder(path)}
              onCancelScan={() => void handleCancelScan()}
              onPickFolder={handlePickFolder}
              onNavigateFolder={(path) => void handleNavigateFolder(path)}
              onToggleStage={handleToggleStage}
              onStageMany={handleStageMany}
              onUnstageMany={handleUnstageMany}
              onClearStaged={handleClearStaged}
              onRequestDeleteItem={handleRequestDeleteItem}
              onOpenConfirmModal={handleOpenConfirmModal}
              onRequestLockItem={handleRequestLockItem}
              onOpenLockedContainer={handleOpenLockedContainer}
            />
          </div>

          <div className={activeTab === "cleanup" ? "block" : "hidden"}>
            <SmartCleanup
              isActive={activeTab === "cleanup"}
              stagedPaths={stagedPaths}
              stagedCount={stagedItems.length}
              deletedBatch={deletedBatch}
              onToggleStage={handleToggleStage}
              onStageMany={handleStageMany}
              onUnstageMany={handleUnstageMany}
              onClearStaged={handleClearStaged}
              onRequestDeleteItem={handleRequestDeleteItem}
              onOpenConfirmModal={handleOpenConfirmModal}
            />
          </div>

          <div className={activeTab === "duplicates" ? "block" : "hidden"}>
            <DuplicateFinder
              drives={drives}
              stagedPaths={stagedPaths}
              stagedCount={stagedItems.length}
              deletedBatch={deletedBatch}
              onToggleStage={handleToggleStage}
              onStageMany={handleStageMany}
              onUnstageMany={handleUnstageMany}
              onClearStaged={handleClearStaged}
              onRequestDeleteItem={handleRequestDeleteItem}
              onOpenConfirmModal={handleOpenConfirmModal}
            />
          </div>

          <div className={activeTab === "hygiene" ? "block" : "hidden"}>
            <HygieneScanner
              isActive={activeTab === "hygiene"}
              drives={drives}
              stagedPaths={stagedPaths}
              stagedCount={stagedItems.length}
              deletedBatch={deletedBatch}
              onToggleStage={handleToggleStage}
              onStageMany={handleStageMany}
              onUnstageMany={handleUnstageMany}
              onClearStaged={handleClearStaged}
              onRequestDeleteItem={handleRequestDeleteItem}
              onOpenConfirmModal={handleOpenConfirmModal}
            />
          </div>

          <div className={activeTab === "apps" ? "block" : "hidden"}>
            <AppManager
              isActive={activeTab === "apps"}
              stagedPaths={stagedPaths}
              stagedCount={stagedItems.length}
              onToggleStage={handleToggleStage}
              onStageMany={handleStageMany}
              onUnstageMany={handleUnstageMany}
              onOpenConfirmModal={handleOpenConfirmModal}
              onRefreshAudit={() => void loadAudit()}
            />
          </div>

          <div className={activeTab === "startup" ? "block" : "hidden"}>
            <StartupManager
              isActive={activeTab === "startup"}
              onStageMany={handleStageMany}
              onRequestDeleteItem={handleRequestDeleteItem}
              onOpenConfirmModal={handleOpenConfirmModal}
              onRefreshAudit={() => void loadAudit()}
            />
          </div>

          <div className={activeTab === "memory" ? "block" : "hidden"}>
            <MemoryManager
              isActive={activeTab === "memory"}
              onRefreshAudit={() => void loadAudit()}
            />
          </div>

          <div className={activeTab === "filelock" ? "block" : "hidden"}>
            <FileLockManager
              isActive={activeTab === "filelock"}
              pendingLockTarget={pendingLockTarget}
              pendingOpenContainerPath={pendingOpenContainerPath}
              deletedBatch={deletedBatch}
              onConsumePendingLockTarget={() => setPendingLockTarget(null)}
              onConsumePendingOpenContainer={() =>
                setPendingOpenContainerPath(null)
              }
              onRequestDeleteLockedContainer={handleRequestDeleteItem}
              onRefreshAudit={() => void loadAudit()}
              onAfterFilesystemChange={handleAfterFileLockFsChange}
            />
          </div>

          <div className={activeTab === "queue" ? "block" : "hidden"}>
            <ReviewQueue
              items={stagedItems}
              lastReport={lastReport}
              onRemoveItem={handleRemoveStaged}
              onClearQueue={() => setStagedItems([])}
              onOpenConfirmModal={handleOpenConfirmModal}
              onRetryFailedForceDelete={handleRetryFailedForceDelete}
              onRetryBlockedGitOverride={handleRetryBlockedGitOverride}
              onGoToAuditLog={() => {
                void loadAudit();
                selectTab("audit");
              }}
            />
          </div>

          <div className={activeTab === "audit" ? "block" : "hidden"}>
            <AuditLog
              entries={auditEntries}
              logPath={auditLogPath}
              loading={loadingAudit}
              onRefresh={() => void loadAudit()}
            />
          </div>
          </ErrorBoundary>
        </main>
      </div>

      <ConfirmationModal
        open={confirmOpen}
        minimized={confirmMinimized}
        items={executingCleanup ? activeDeleteItems : stagedItems}
        drives={drives}
        initialDeleteMode={confirmInitialMode}
        executing={executingCleanup}
        progress={cleanupProgress}
        errorMessage={cleanupError}
        onMinimize={() => setConfirmMinimized(true)}
        onCancel={() => {
          if (!executingCleanup) {
            setConfirmMinimized(false);
            setConfirmOpen(false);
          }
        }}
        onConfirmExecute={(opts) => void handleConfirmCleanup(opts)}
      />

      {executingCleanup && confirmMinimized && (
        <div className="fixed bottom-4 right-4 z-40 w-80 rounded-xl border border-zinc-700 bg-[#111113] p-3.5 text-xs shadow-2xl">
          <div className="flex items-center justify-between gap-2">
            <span className="font-semibold text-zinc-100">
              {activeDeleteMode === "force_permanent"
                ? "Force deleting items…"
                : "Moving to Recycle Bin…"}
            </span>
            <button
              type="button"
              onClick={() => {
                setConfirmMinimized(false);
                setConfirmOpen(true);
              }}
              className="inline-flex items-center gap-1 rounded border border-zinc-700 bg-zinc-900 px-2 py-0.5 text-[11px] font-medium text-zinc-200 hover:bg-zinc-800"
            >
              <Maximize2 className="h-3 w-3" />
              Expand
            </button>
          </div>
          <div className="mt-1.5 flex items-center justify-between text-[11px] text-zinc-400 tabular-nums">
            <span className="truncate pr-2 font-mono">
              {cleanupProgress?.current_path || "Working…"}
            </span>
            <span className="shrink-0 font-mono">
              {(() => {
                const total =
                  cleanupProgress?.total ?? activeDeleteItems.length;
                const done = Math.min(
                  (cleanupProgress?.completed ?? 0) + 1,
                  total
                );
                return `${done} / ${total}`;
              })()}
            </span>
          </div>
          <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-zinc-800">
            <div
              className={`h-full transition-all duration-200 ${
                activeDeleteMode === "force_permanent"
                  ? "bg-rose-500"
                  : "bg-zinc-200"
              }`}
              style={{
                width: `${
                  cleanupProgress && cleanupProgress.total > 0
                    ? Math.max(
                        8,
                        Math.round(
                          (cleanupProgress.completed / cleanupProgress.total) *
                            100
                        )
                      )
                    : 15
                }%`,
              }}
            />
          </div>
        </div>
      )}

      {!executingCleanup && cleanupDoneBanner && (
        <div className="fixed bottom-4 right-4 z-40 w-80 rounded-xl border border-zinc-700 bg-[#111113] p-3.5 text-xs shadow-2xl">
          <div className="flex items-start justify-between gap-2">
            <div>
              <div className="font-semibold text-zinc-100">
                Cleanup complete
              </div>
              <div className="mt-1 text-zinc-400 tabular-nums">
                {cleanupDoneBanner.succeeded} succeeded
                {cleanupDoneBanner.failed > 0
                  ? ` · ${cleanupDoneBanner.failed} failed`
                  : ""}
                {cleanupDoneBanner.blocked > 0
                  ? ` · ${cleanupDoneBanner.blocked} blocked`
                  : ""}{" "}
                · {formatBytes(cleanupDoneBanner.bytes_freed)} freed
              </div>
            </div>
            <button
              type="button"
              onClick={() => setCleanupDoneBanner(null)}
              aria-label="Dismiss cleanup notice"
              className="rounded p-1 text-zinc-500 hover:bg-zinc-800 hover:text-zinc-200"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
          <div className="mt-2.5 flex flex-wrap items-center justify-end gap-2">
            {cleanupDoneBanner.outcomes.some(
              (o) =>
                o.status === "blocked" &&
                (o.failure_code === "git_protected" ||
                  Boolean(o.error?.includes("Directory contains a .git repository")))
            ) && (
              <button
                type="button"
                onClick={() => {
                  const gitBlocked = cleanupDoneBanner.outcomes.filter(
                    (o) =>
                      o.status === "blocked" &&
                      (o.failure_code === "git_protected" ||
                        Boolean(
                          o.error?.includes("Directory contains a .git repository")
                        ))
                  );
                  handleRetryBlockedGitOverride(gitBlocked);
                }}
                className="rounded border border-amber-500/40 bg-amber-500/15 px-2.5 py-1 text-[11px] font-semibold text-amber-200 hover:bg-amber-500/25"
              >
                Override .git (
                {
                  cleanupDoneBanner.outcomes.filter(
                    (o) =>
                      o.status === "blocked" &&
                      (o.failure_code === "git_protected" ||
                        Boolean(
                          o.error?.includes("Directory contains a .git repository")
                        ))
                  ).length
                }
                )…
              </button>
            )}
            {cleanupDoneBanner.outcomes.some(
              (o) => o.status === "failed" && o.failure_code !== "path_not_found"
            ) && (
              <button
                type="button"
                onClick={() => {
                  const retryable = cleanupDoneBanner.outcomes.filter(
                    (o) =>
                      o.status === "failed" &&
                      o.failure_code !== "path_not_found"
                  );
                  handleRetryFailedForceDelete(retryable);
                }}
                className="rounded border border-rose-500/50 bg-rose-600 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-rose-500"
              >
                Retry Failed (Force)…
              </button>
            )}
            <button
              type="button"
              onClick={() => {
                void loadAudit();
                selectTab("queue");
                setCleanupDoneBanner(null);
              }}
              className="rounded border border-zinc-700 bg-zinc-900 px-2.5 py-1 text-[11px] font-medium text-zinc-200 hover:bg-zinc-800"
            >
              View Report
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

export default App;
