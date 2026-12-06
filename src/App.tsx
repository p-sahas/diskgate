import { useCallback, useEffect, useMemo, useState } from "react";
import { Recycle } from "lucide-react";
import { AppManager } from "./components/AppManager";
import { AuditLog } from "./components/AuditLog";
import { ConfirmationModal } from "./components/ConfirmationModal";
import { DriveOverview } from "./components/DriveOverview";
import { DuplicateFinder } from "./components/DuplicateFinder";
import { MemoryManager } from "./components/MemoryManager";
import { ReviewQueue } from "./components/ReviewQueue";
import { Sidebar } from "./components/Sidebar";
import { SmartCleanup } from "./components/SmartCleanup";
import { StorageExplorer } from "./components/StorageExplorer";
import { formatBytes } from "./lib/format";
import {
  cancelScan,
  executeCleanupPlan,
  extractErrorMessage,
  getAuditLog,
  getAuditLogPath,
  getDrives,
  getFolderChildren,
  listenScanProgress,
  pickFolderDialog,
  startScan,
} from "./lib/tauri";
import type {
  AuditLogEntry,
  CleanupReport,
  DriveInfo,
  FolderListing,
  NavTab,
  ScanProgress,
  ScanSummary,
  StagedItem,
} from "./types/diskgate";

export function App() {
  const [activeTab, setActiveTab] = useState<NavTab>("overview");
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
  const [executingCleanup, setExecutingCleanup] = useState(false);
  const [cleanupError, setCleanupError] = useState<string | null>(null);
  const [lastReport, setLastReport] = useState<CleanupReport | null>(null);

  const [auditEntries, setAuditEntries] = useState<AuditLogEntry[]>([]);
  const [auditLogPath, setAuditLogPath] = useState("");
  const [loadingAudit, setLoadingAudit] = useState(false);

  const stagedPaths = useMemo(
    () => new Set(stagedItems.map((i) => i.path)),
    [stagedItems]
  );

  const stagedBytes = useMemo(
    () => stagedItems.reduce((acc, i) => acc + i.size, 0),
    [stagedItems]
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

    let unlisten: (() => void) | undefined;
    void listenScanProgress((progress) => {
      setScanProgress(progress);
    }).then((fn) => {
      unlisten = fn;
    });

    return () => {
      if (unlisten) unlisten();
    };
  }, [loadDrives, loadAudit]);

  const handleScanPath = useCallback(async (path: string) => {
    setActiveTab("explorer");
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
    } catch (err) {
      setScanError(extractErrorMessage(err));
    } finally {
      setIsScanning(false);
    }
  }, []);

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

  const handleNavigateFolder = useCallback(async (path: string) => {
    try {
      const listing = await getFolderChildren(path);
      setCurrentListing(listing);
    } catch (err) {
      setScanError(extractErrorMessage(err));
    }
  }, []);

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

  const handleConfirmCleanup = useCallback(async () => {
    if (stagedItems.length === 0) return;
    setExecutingCleanup(true);
    setCleanupError(null);

    try {
      const report = await executeCleanupPlan({
        items: stagedItems.map((item) => ({
          path: item.path,
          expected_size_bytes: item.size,
          is_dir: item.is_dir,
          source: item.source,
        })),
        confirmed_by_user: true,
        allow_git_override: false,
      });

      setLastReport(report);
      setStagedItems([]);
      setConfirmOpen(false);
      setActiveTab("queue");
      await Promise.all([loadAudit(), loadDrives()]);

      if (scanSummary?.root_path) {
        try {
          const updated = await startScan(scanSummary.root_path);
          setScanSummary(updated);
          const rootListing = await getFolderChildren(updated.root_path);
          setCurrentListing(rootListing);
        } catch {
          // Ignore post-cleanup refresh failure
        }
      }
    } catch (err) {
      setCleanupError(extractErrorMessage(err));
    } finally {
      setExecutingCleanup(false);
    }
  }, [stagedItems, loadAudit, loadDrives, scanSummary]);

  return (
    <div className="flex h-screen w-screen overflow-hidden bg-zinc-950 text-zinc-100">
      <Sidebar
        activeTab={activeTab}
        onSelectTab={setActiveTab}
        stagedCount={stagedItems.length}
        stagedBytes={stagedBytes}
        isScanning={isScanning}
      />

      <div className="flex min-w-0 flex-1 flex-col">
        <main className="flex-1 overflow-y-auto p-6">
          {activeTab === "overview" && (
            <DriveOverview
              drives={drives}
              loadingDrives={loadingDrives}
              isScanning={isScanning}
              onRefreshDrives={() => void loadDrives()}
              onScanPath={(path) => void handleScanPath(path)}
              onPickFolder={handlePickFolder}
            />
          )}

          {activeTab === "explorer" && (
            <StorageExplorer
              drives={drives}
              isScanning={isScanning}
              progress={scanProgress}
              scanSummary={scanSummary}
              currentListing={currentListing}
              scanError={scanError}
              stagedPaths={stagedPaths}
              onScanPath={(path) => void handleScanPath(path)}
              onCancelScan={() => void handleCancelScan()}
              onPickFolder={handlePickFolder}
              onNavigateFolder={(path) => void handleNavigateFolder(path)}
              onToggleStage={handleToggleStage}
            />
          )}

          {activeTab === "cleanup" && (
            <SmartCleanup
              stagedPaths={stagedPaths}
              onToggleStage={handleToggleStage}
              onStageMany={handleStageMany}
            />
          )}

          {activeTab === "duplicates" && (
            <DuplicateFinder
              drives={drives}
              stagedPaths={stagedPaths}
              onToggleStage={handleToggleStage}
              onStageMany={handleStageMany}
            />
          )}

          {activeTab === "apps" && (
            <AppManager
              stagedPaths={stagedPaths}
              onToggleStage={handleToggleStage}
              onRefreshAudit={() => void loadAudit()}
            />
          )}

          {activeTab === "memory" && (
            <MemoryManager onRefreshAudit={() => void loadAudit()} />
          )}

          {activeTab === "queue" && (
            <ReviewQueue
              items={stagedItems}
              lastReport={lastReport}
              onRemoveItem={handleRemoveStaged}
              onClearQueue={() => setStagedItems([])}
              onOpenConfirmModal={() => {
                setCleanupError(null);
                setConfirmOpen(true);
              }}
              onGoToAuditLog={() => {
                void loadAudit();
                setActiveTab("audit");
              }}
            />
          )}

          {activeTab === "audit" && (
            <AuditLog
              entries={auditEntries}
              logPath={auditLogPath}
              loading={loadingAudit}
              onRefresh={() => void loadAudit()}
            />
          )}
        </main>

        {/* Persistent Staging Bar */}
        {stagedItems.length > 0 && activeTab !== "queue" && (
          <div className="flex items-center justify-between border-t border-amber-500/30 bg-zinc-900/95 px-6 py-3">
            <div className="flex items-center gap-3 text-sm">
              <span className="rounded-full bg-amber-500/20 px-2.5 py-0.5 text-xs font-semibold text-amber-300 tabular-nums">
                {stagedItems.length} staged
              </span>
              <span className="text-zinc-300 tabular-nums">
                {formatBytes(stagedBytes)} queued for supervised review
              </span>
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => setActiveTab("queue")}
                className="rounded-lg border border-zinc-700 bg-zinc-800 px-3 py-1.5 text-xs font-medium text-zinc-200 hover:bg-zinc-700"
              >
                Open Review Queue
              </button>
              <button
                type="button"
                onClick={() => {
                  setCleanupError(null);
                  setConfirmOpen(true);
                }}
                className="inline-flex items-center gap-1.5 rounded-lg bg-amber-500 px-3.5 py-1.5 text-xs font-semibold text-zinc-950 hover:bg-amber-400"
              >
                <Recycle className="h-3.5 w-3.5" />
                Review &amp; Confirm…
              </button>
            </div>
          </div>
        )}
      </div>

      <ConfirmationModal
        open={confirmOpen}
        items={stagedItems}
        executing={executingCleanup}
        errorMessage={cleanupError}
        onCancel={() => {
          if (!executingCleanup) setConfirmOpen(false);
        }}
        onConfirmExecute={() => void handleConfirmCleanup()}
      />
    </div>
  );
}

export default App;
