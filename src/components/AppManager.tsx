import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ExternalLink, Trash2, X } from "lucide-react";
import type {
  InstalledApp,
  LeftoverCandidate,
  StagedItem,
  UninstallLaunchResult,
} from "../types/diskgate";
import { formatBytes, formatNumber } from "../lib/format";
import {
  clearShiftTextSelection,
  computeRangeIndices,
  getSelectionSummary,
  shouldIgnoreRowClick,
} from "../lib/selection";
import {
  extractErrorMessage,
  launchAppUninstaller,
  listInstalledApps,
  openWindowsAppsSettings,
  removeStaleAppEntry,
  revealInExplorer,
  scanAppLeftovers,
} from "../lib/tauri";
import { TriStateCheckbox } from "./TriStateCheckbox";

interface AppManagerProps {
  isActive: boolean;
  stagedPaths: Set<string>;
  stagedCount: number;
  onToggleStage: (item: StagedItem) => void;
  onStageMany: (items: StagedItem[]) => void;
  onUnstageMany: (paths: string[]) => void;
  onOpenConfirmModal: () => void;
  onRefreshAudit: () => void;
}

interface UninstallQueueItem {
  app: InstalledApp;
  status: "pending" | "launched" | "skipped" | "failed";
  message?: string;
}

export function AppManager({
  isActive,
  stagedPaths,
  stagedCount,
  onToggleStage,
  onStageMany,
  onUnstageMany,
  onOpenConfirmModal,
  onRefreshAudit,
}: AppManagerProps) {
  const [apps, setApps] = useState<InstalledApp[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [sourceFilter, setSourceFilter] = useState<string>("all");

  const [confirmApp, setConfirmApp] = useState<InstalledApp | null>(null);
  const [confirmChecked, setConfirmChecked] = useState(false);
  const [launching, setLaunching] = useState(false);
  const [launchResult, setLaunchResult] = useState<UninstallLaunchResult | null>(
    null
  );

  const [leftoverTargets, setLeftoverTargets] = useState<InstalledApp[]>([]);
  const [leftoverTargetLabel, setLeftoverTargetLabel] = useState<string | null>(
    null
  );
  const [scanningLeftovers, setScanningLeftovers] = useState(false);
  const [leftovers, setLeftovers] = useState<LeftoverCandidate[]>([]);

  const [staleConfirmApp, setStaleConfirmApp] = useState<InstalledApp | null>(
    null
  );
  const [staleConfirmChecked, setStaleConfirmChecked] = useState(false);
  const [removingStale, setRemovingStale] = useState(false);
  const [staleMessage, setStaleMessage] = useState<string | null>(null);

  const [selectedAppIds, setSelectedAppIds] = useState<Set<string>>(new Set());
  const [batchUninstallTargets, setBatchUninstallTargets] = useState<
    InstalledApp[] | null
  >(null);
  const [batchUninstallChecked, setBatchUninstallChecked] = useState(false);
  const [batchLaunching, setBatchLaunching] = useState(false);
  const [uninstallQueue, setUninstallQueue] = useState<UninstallQueueItem[]>(
    []
  );

  const [batchStaleTargets, setBatchStaleTargets] = useState<
    InstalledApp[] | null
  >(null);
  const [batchStaleChecked, setBatchStaleChecked] = useState(false);
  const [batchStaleProgress, setBatchStaleProgress] = useState<{
    done: number;
    total: number;
  } | null>(null);

  const lastLoadedAtRef = useRef<number>(0);
  const lastAnchorRef = useRef<number | null>(null);

  const loadApps = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const list = await listInstalledApps();
      setApps(list);
      const validIds = new Set(list.map((a) => a.id));
      setSelectedAppIds((prev) => {
        if (prev.size === 0) return prev;
        let changed = false;
        const next = new Set<string>();
        for (const id of prev) {
          if (validIds.has(id)) {
            next.add(id);
          } else {
            changed = true;
          }
        }
        return changed ? next : prev;
      });
      lastLoadedAtRef.current = Date.now();
    } catch (err) {
      setError(extractErrorMessage(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    lastAnchorRef.current = null;
  }, [search, sourceFilter, apps]);

  useEffect(() => {
    void loadApps();
  }, [loadApps]);

  useEffect(() => {
    if (!isActive) return;
    const onFocus = () => {
      if (loading) return;
      if (Date.now() - lastLoadedAtRef.current < 2500) return;
      void loadApps();
    };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [isActive, loading, loadApps]);

  const missingCount = useMemo(
    () => apps.filter((a) => a.is_missing_on_disk).length,
    [apps]
  );

  const filteredApps = useMemo(() => {
    const q = search.trim().toLowerCase();
    return apps.filter((app) => {
      if (sourceFilter === "missing" && !app.is_missing_on_disk) return false;
      if (
        sourceFilter !== "all" &&
        sourceFilter !== "missing" &&
        app.source !== sourceFilter
      ) {
        return false;
      }
      if (!q) return true;
      return (
        app.name.toLowerCase().includes(q) ||
        (app.publisher?.toLowerCase().includes(q) ?? false)
      );
    });
  }, [apps, search, sourceFilter]);

  const appSelection = useMemo(
    () =>
      getSelectionSummary(
        filteredApps,
        () => true,
        (app) => selectedAppIds.has(app.id)
      ),
    [filteredApps, selectedAppIds]
  );

  const selectedApps = useMemo(
    () => apps.filter((app) => selectedAppIds.has(app.id)),
    [apps, selectedAppIds]
  );

  const uninstallableSelected = useMemo(
    () =>
      selectedApps.filter(
        (app) =>
          app.can_uninstall_interactively &&
          Boolean(app.uninstall_string) &&
          !app.is_missing_on_disk
      ),
    [selectedApps]
  );

  const staleSelected = useMemo(
    () =>
      selectedApps.filter(
        (app) =>
          app.is_missing_on_disk &&
          app.source === "win32_registry" &&
          Boolean(app.registry_scope) &&
          Boolean(app.registry_key_name)
      ),
    [selectedApps]
  );

  const appxSelected = useMemo(
    () => selectedApps.filter((app) => app.source === "msix_appx"),
    [selectedApps]
  );

  const handleToggleAllApps = () => {
    if (filteredApps.length === 0) return;
    setSelectedAppIds((prev) => {
      const next = new Set(prev);
      if (appSelection.allSelected) {
        for (const app of filteredApps) {
          next.delete(app.id);
        }
      } else {
        for (const app of filteredApps) {
          next.add(app.id);
        }
      }
      return next;
    });
  };

  const handleSelectAppRow = (
    index: number,
    app: InstalledApp,
    shiftKey: boolean
  ) => {
    clearShiftTextSelection(shiftKey);
    const anchor = lastAnchorRef.current;
    setSelectedAppIds((prev) => {
      const next = new Set(prev);
      if (shiftKey && anchor !== null) {
        const [start, end] = computeRangeIndices(anchor, index);
        const shouldSelect = !prev.has(app.id);
        for (const item of filteredApps.slice(start, end + 1)) {
          if (shouldSelect) {
            next.add(item.id);
          } else {
            next.delete(item.id);
          }
        }
      } else if (next.has(app.id)) {
        next.delete(app.id);
      } else {
        next.add(app.id);
      }
      return next;
    });
    lastAnchorRef.current = index;
  };

  const leftoverToStaged = (item: LeftoverCandidate): StagedItem => ({
    path: item.path,
    name: `${leftoverTargetLabel ?? "App"} leftover: ${item.name}`,
    size: item.size_bytes,
    is_dir: true,
    source: "app_leftover",
  });

  const leftoverSelection = useMemo(
    () =>
      getSelectionSummary(
        leftovers,
        (l) => !l.is_protected,
        (l) => stagedPaths.has(l.path)
      ),
    [leftovers, stagedPaths]
  );

  const handleToggleAllLeftovers = () => {
    const eligible = leftovers.filter((l) => !l.is_protected);
    if (eligible.length === 0) return;
    if (leftoverSelection.allSelected) {
      onUnstageMany(eligible.map((l) => l.path));
    } else {
      onStageMany(eligible.map(leftoverToStaged));
    }
  };

  const handleOpenUninstallConfirm = (app: InstalledApp) => {
    setConfirmApp(app);
    setConfirmChecked(false);
    setError(null);
  };

  const handleConfirmLaunch = async () => {
    if (!confirmApp || !confirmApp.uninstall_string) return;
    setLaunching(true);
    setError(null);
    try {
      const res = await launchAppUninstaller(
        confirmApp.name,
        confirmApp.uninstall_string,
        true
      );
      setLaunchResult(res);
      setLeftoverTargets([confirmApp]);
      setLeftoverTargetLabel(confirmApp.name);
      setConfirmApp(null);
      onRefreshAudit();
    } catch (err) {
      setError(extractErrorMessage(err));
    } finally {
      setLaunching(false);
    }
  };

  const handleOpenSettings = async () => {
    setError(null);
    try {
      await openWindowsAppsSettings();
    } catch (err) {
      setError(extractErrorMessage(err));
    }
  };

  const handleScanLeftoversForApps = async (
    targets: InstalledApp[],
    label?: string
  ) => {
    if (targets.length === 0) return;
    setLeftoverTargets(targets);
    setLeftoverTargetLabel(
      label ??
        (targets.length === 1
          ? targets[0].name
          : `${targets.length} selected applications`)
    );
    setScanningLeftovers(true);
    setError(null);
    try {
      const merged: LeftoverCandidate[] = [];
      const seenPaths = new Set<string>();
      for (const app of targets) {
        const found = await scanAppLeftovers(
          app.name,
          app.publisher,
          app.install_location
        );
        for (const item of found) {
          const key = item.path.toLowerCase();
          if (!seenPaths.has(key)) {
            seenPaths.add(key);
            merged.push(item);
          }
        }
      }
      merged.sort((a, b) => b.size_bytes - a.size_bytes);
      setLeftovers(merged);
    } catch (err) {
      setError(extractErrorMessage(err));
    } finally {
      setScanningLeftovers(false);
    }
  };

  const handleScanLeftovers = async (app: InstalledApp) => {
    await handleScanLeftoversForApps([app], app.name);
  };

  const handleReveal = async (targetPath: string) => {
    setError(null);
    try {
      await revealInExplorer(targetPath);
    } catch (err) {
      setError(extractErrorMessage(err));
    }
  };

  const handleOpenStaleConfirm = (app: InstalledApp) => {
    setStaleConfirmApp(app);
    setStaleConfirmChecked(false);
    setError(null);
  };

  const handleConfirmRemoveStale = async () => {
    if (
      !staleConfirmApp ||
      !staleConfirmApp.registry_scope ||
      !staleConfirmApp.registry_key_name
    ) {
      return;
    }
    setRemovingStale(true);
    setError(null);
    setStaleMessage(null);
    try {
      const msg = await removeStaleAppEntry(
        staleConfirmApp.name,
        staleConfirmApp.registry_scope,
        staleConfirmApp.registry_key_name,
        true
      );
      setStaleMessage(msg);
      setLeftoverTargets([staleConfirmApp]);
      setLeftoverTargetLabel(staleConfirmApp.name);
      setStaleConfirmApp(null);
      onRefreshAudit();
      await loadApps();
    } catch (err) {
      setError(extractErrorMessage(err));
    } finally {
      setRemovingStale(false);
    }
  };

  const handleOpenBatchUninstall = () => {
    if (uninstallableSelected.length === 0) return;
    setBatchUninstallTargets(uninstallableSelected);
    setBatchUninstallChecked(false);
    setError(null);
  };

  const launchQueueEntryAt = async (
    queue: UninstallQueueItem[],
    targetIdx: number
  ): Promise<UninstallQueueItem[]> => {
    const entry = queue[targetIdx];
    if (!entry || !entry.app.uninstall_string) return queue;
    try {
      const res = await launchAppUninstaller(
        entry.app.name,
        entry.app.uninstall_string,
        true
      );
      setLaunchResult(res);
      onRefreshAudit();
      return queue.map((item, idx) =>
        idx === targetIdx
          ? { ...item, status: "launched", message: res.message }
          : item
      );
    } catch (err) {
      const msg = extractErrorMessage(err);
      return queue.map((item, idx) =>
        idx === targetIdx ? { ...item, status: "failed", message: msg } : item
      );
    }
  };

  const handleConfirmBatchUninstall = async () => {
    if (!batchUninstallTargets || batchUninstallTargets.length === 0) return;
    setBatchLaunching(true);
    setError(null);
    const initialQueue: UninstallQueueItem[] = batchUninstallTargets.map(
      (app) => ({
        app,
        status: "pending",
      })
    );
    const launchedIds = new Set(batchUninstallTargets.map((a) => a.id));
    setBatchUninstallTargets(null);
    setSelectedAppIds((prev) => {
      const next = new Set(prev);
      for (const id of launchedIds) {
        next.delete(id);
      }
      return next;
    });

    const updated = await launchQueueEntryAt(initialQueue, 0);
    setUninstallQueue(updated);
    setBatchLaunching(false);
  };

  const nextPendingQueueIndex = uninstallQueue.findIndex(
    (q) => q.status === "pending"
  );
  const nextPendingQueueItem =
    nextPendingQueueIndex >= 0 ? uninstallQueue[nextPendingQueueIndex] : null;
  const launchedQueueApps = useMemo(
    () =>
      uninstallQueue
        .filter((q) => q.status === "launched")
        .map((q) => q.app),
    [uninstallQueue]
  );

  const handleLaunchNextInQueue = async () => {
    if (nextPendingQueueIndex < 0 || batchLaunching) return;
    setBatchLaunching(true);
    setError(null);
    const updated = await launchQueueEntryAt(
      uninstallQueue,
      nextPendingQueueIndex
    );
    setUninstallQueue(updated);
    setBatchLaunching(false);
  };

  const handleSkipNextInQueue = () => {
    if (nextPendingQueueIndex < 0 || batchLaunching) return;
    setUninstallQueue((prev) =>
      prev.map((item, idx) =>
        idx === nextPendingQueueIndex ? { ...item, status: "skipped" } : item
      )
    );
  };

  const handleOpenBatchStale = () => {
    if (staleSelected.length === 0) return;
    setBatchStaleTargets(staleSelected);
    setBatchStaleChecked(false);
    setError(null);
  };

  const handleConfirmBatchStale = async () => {
    if (!batchStaleTargets || batchStaleTargets.length === 0) return;
    setRemovingStale(true);
    setBatchStaleProgress({ done: 0, total: batchStaleTargets.length });
    setError(null);
    setStaleMessage(null);

    let succeeded = 0;
    const failures: string[] = [];
    const removedIds = new Set<string>();

    for (let i = 0; i < batchStaleTargets.length; i++) {
      const app = batchStaleTargets[i];
      setBatchStaleProgress({ done: i + 1, total: batchStaleTargets.length });
      if (!app.registry_scope || !app.registry_key_name) {
        failures.push(`${app.name}: missing registry scope or key`);
        continue;
      }
      try {
        await removeStaleAppEntry(
          app.name,
          app.registry_scope,
          app.registry_key_name,
          true
        );
        succeeded++;
        removedIds.add(app.id);
      } catch (err) {
        failures.push(`${app.name}: ${extractErrorMessage(err)}`);
      }
    }

    setBatchStaleTargets(null);
    setBatchStaleProgress(null);
    setRemovingStale(false);
    setSelectedAppIds((prev) => {
      const next = new Set(prev);
      for (const id of removedIds) {
        next.delete(id);
      }
      return next;
    });

    if (failures.length > 0) {
      setError(
        `Removed ${succeeded} stale entry/entries; ${failures.length} failed (${failures
          .slice(0, 3)
          .join("; ")})`
      );
    }
    if (succeeded > 0) {
      setStaleMessage(
        `Removed ${succeeded} stale software registry entry/entries and recorded them in the Audit Log.`
      );
    }

    onRefreshAudit();
    await loadApps();
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2.5 rounded-lg border border-zinc-800/90 bg-zinc-900/30 p-3">
        <input
          type="text"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="Search applications or publishers…"
          className="h-9 min-w-[220px] flex-1 rounded-md border border-zinc-800 bg-[#0b0b0d] px-3 text-[13px] text-zinc-100 placeholder:text-zinc-600 focus:border-zinc-600 focus:outline-none"
        />

        <div className="flex items-center gap-1.5">
          {[
            { id: "all", label: `All (${apps.length})` },
            { id: "missing", label: `Missing (${missingCount})` },
            { id: "win32_registry", label: "Win32" },
            { id: "msix_appx", label: "AppX" },
          ].map((tab) => (
            <button
              key={tab.id}
              type="button"
              onClick={() => setSourceFilter(tab.id)}
              className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors ${
                sourceFilter === tab.id
                  ? "bg-zinc-800 text-zinc-100"
                  : "text-zinc-400 hover:text-zinc-200"
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>

        <button
          type="button"
          onClick={() => void loadApps()}
          disabled={loading}
          className="h-9 rounded-md border border-zinc-700 bg-zinc-900 px-3.5 text-[13px] font-medium text-zinc-200 hover:bg-zinc-800 disabled:opacity-40"
        >
          {loading ? "Refreshing…" : "Refresh"}
        </button>
      </div>

      {error && (
        <div className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-3.5 py-2.5 text-xs text-rose-200">
          {error}
        </div>
      )}

      {staleMessage && (
        <div className="rounded-lg border border-zinc-700 bg-zinc-900/60 px-3.5 py-2.5 text-xs text-zinc-200">
          {staleMessage}
        </div>
      )}

      {launchResult && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-zinc-700 bg-zinc-900/60 p-3.5 text-xs">
          <div>
            <div className="font-medium text-zinc-100">
              {launchResult.message}
            </div>
            <div className="mt-1 font-mono text-[11px] text-zinc-500">
              {launchResult.launched_command}
            </div>
          </div>
          {leftoverTargets.length > 0 && (
            <button
              type="button"
              onClick={() => void handleScanLeftoversForApps(leftoverTargets)}
              className="rounded-md bg-zinc-100 px-3 py-1.5 text-xs font-semibold text-zinc-950 hover:bg-white"
            >
              Scan Leftovers
            </button>
          )}
        </div>
      )}

      {uninstallQueue.length > 0 && (
        <div className="space-y-3 rounded-lg border border-zinc-700 bg-zinc-900/50 p-3.5 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <div className="font-semibold text-zinc-100">
                Guided Uninstall Queue ({uninstallQueue.length})
              </div>
              <div className="text-[11px] text-zinc-400">
                Windows installers run sequentially to prevent simultaneous MSI
                conflicts. Complete each native wizard, then launch the next.
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {nextPendingQueueItem && (
                <>
                  <button
                    type="button"
                    disabled={batchLaunching}
                    onClick={() => void handleLaunchNextInQueue()}
                    className="rounded-md bg-zinc-100 px-3 py-1.5 text-xs font-semibold text-zinc-950 hover:bg-white disabled:opacity-40"
                  >
                    {batchLaunching
                      ? "Launching…"
                      : `Launch Next: ${nextPendingQueueItem.app.name}`}
                  </button>
                  <button
                    type="button"
                    disabled={batchLaunching}
                    onClick={handleSkipNextInQueue}
                    className="rounded border border-zinc-700 bg-zinc-900 px-2.5 py-1.5 text-xs font-medium text-zinc-300 hover:bg-zinc-800 disabled:opacity-40"
                  >
                    Skip Next
                  </button>
                </>
              )}
              {launchedQueueApps.length > 0 && (
                <button
                  type="button"
                  onClick={() =>
                    void handleScanLeftoversForApps(
                      launchedQueueApps,
                      `${launchedQueueApps.length} uninstalled app(s)`
                    )
                  }
                  className="rounded border border-zinc-700 bg-zinc-900 px-2.5 py-1.5 text-xs font-medium text-zinc-200 hover:bg-zinc-800"
                >
                  Scan Queue Leftovers
                </button>
              )}
              <button
                type="button"
                disabled={loading}
                onClick={() => void loadApps()}
                className="rounded border border-zinc-700 bg-zinc-900 px-2.5 py-1.5 text-xs font-medium text-zinc-200 hover:bg-zinc-800 disabled:opacity-40"
              >
                Refresh Apps
              </button>
              <button
                type="button"
                onClick={() => setUninstallQueue([])}
                className="rounded border border-zinc-800 bg-zinc-900 px-2.5 py-1.5 text-xs font-medium text-zinc-400 hover:bg-zinc-800 hover:text-zinc-200"
              >
                Close Queue
              </button>
            </div>
          </div>

          <div className="divide-y divide-zinc-800/80 rounded border border-zinc-800 bg-[#0b0b0d]">
            {uninstallQueue.map((entry, idx) => (
              <div
                key={entry.app.id}
                className="flex items-center justify-between gap-3 px-3 py-2"
              >
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <span className="font-mono text-[11px] text-zinc-500">
                      #{idx + 1}
                    </span>
                    <span className="truncate font-medium text-zinc-100">
                      {entry.app.name}
                    </span>
                  </div>
                  {entry.message && entry.status === "failed" && (
                    <div className="mt-0.5 truncate text-[11px] text-rose-300">
                      {entry.message}
                    </div>
                  )}
                </div>
                <span
                  className={`shrink-0 rounded border px-2 py-0.5 text-[11px] font-medium capitalize ${
                    entry.status === "launched"
                      ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-300"
                      : entry.status === "failed"
                      ? "border-rose-500/30 bg-rose-500/10 text-rose-300"
                      : entry.status === "skipped"
                      ? "border-zinc-700 bg-zinc-900 text-zinc-500"
                      : "border-zinc-700 bg-zinc-900 text-zinc-300"
                  }`}
                >
                  {entry.status}
                </span>
              </div>
            ))}
          </div>
        </div>
      )}

      {leftoverTargetLabel && (
        <div className="rounded-lg border border-zinc-700 bg-zinc-900/50 p-3.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2.5 text-xs font-medium text-zinc-200">
              {leftoverSelection.selectableCount > 0 && (
                <TriStateCheckbox
                  checked={leftoverSelection.allSelected}
                  indeterminate={leftoverSelection.someSelected}
                  title={
                    leftoverSelection.allSelected
                      ? "Deselect all leftovers"
                      : `Select all ${leftoverSelection.selectableCount} leftover folder(s)`
                  }
                  ariaLabel="Select all leftover folders"
                  onChange={handleToggleAllLeftovers}
                />
              )}
              <span>Leftovers for {leftoverTargetLabel}</span>
            </div>
            <div className="flex items-center gap-2">
              {stagedCount > 0 && (
                <button
                  type="button"
                  onClick={onOpenConfirmModal}
                  className="inline-flex items-center gap-1 rounded bg-rose-600 px-2.5 py-1 text-xs font-semibold text-white hover:bg-rose-500"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  Delete ({stagedCount})…
                </button>
              )}
              <button
                type="button"
                onClick={() => void handleScanLeftoversForApps(leftoverTargets)}
                disabled={scanningLeftovers || leftoverTargets.length === 0}
                className="rounded border border-zinc-700 bg-zinc-800 px-2.5 py-1 text-xs text-zinc-200 hover:bg-zinc-700"
              >
                {scanningLeftovers ? "Scanning…" : "Rescan"}
              </button>
              <button
                type="button"
                onClick={() => {
                  setLeftoverTargets([]);
                  setLeftoverTargetLabel(null);
                  setLeftovers([]);
                }}
                className="rounded p-1 text-zinc-500 hover:bg-zinc-800 hover:text-zinc-200"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>

          {scanningLeftovers ? (
            <div className="py-5 text-center text-xs text-zinc-500">
              Scanning AppData &amp; ProgramData…
            </div>
          ) : leftovers.length === 0 ? (
            <div className="py-4 text-center text-xs text-zinc-500">
              No matching leftover folders found.
            </div>
          ) : (
            <div className="mt-2.5 divide-y divide-zinc-800/80 rounded border border-zinc-800 bg-[#0b0b0d]">
              {leftovers.map((item) => {
                const staged = stagedPaths.has(item.path);
                return (
                  <div
                    key={item.path}
                    className={`flex items-center justify-between gap-3 px-3 py-2 text-xs ${
                      staged ? "bg-zinc-800/45" : ""
                    }`}
                  >
                    <div className="flex min-w-0 items-center gap-2.5">
                      <input
                        type="checkbox"
                        checked={staged}
                        disabled={item.is_protected}
                        onChange={() => onToggleStage(leftoverToStaged(item))}
                        className="h-4 w-4 rounded border-zinc-700 bg-zinc-950 accent-zinc-200 disabled:opacity-30"
                      />
                      <div className="min-w-0">
                        <div className="truncate font-mono text-zinc-200">
                          {item.path}
                        </div>
                        <div className="text-[11px] text-zinc-500">
                          {item.matched_reason} · {formatNumber(item.file_count)}{" "}
                          files
                        </div>
                      </div>
                    </div>
                    <div className="flex shrink-0 items-center gap-2">
                      <span className="font-mono text-zinc-300 tabular-nums">
                        {formatBytes(item.size_bytes)}
                      </span>
                      <button
                        type="button"
                        title="Open in File Explorer"
                        onClick={() => void handleReveal(item.path)}
                        className="rounded p-1 text-zinc-500 hover:bg-zinc-800 hover:text-zinc-200"
                      >
                        <ExternalLink className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* Bulk Action Bar */}
      {selectedApps.length > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-2.5 rounded-lg border border-zinc-700 bg-zinc-900/60 px-3.5 py-2.5 text-xs">
          <div className="flex flex-wrap items-center gap-2 text-zinc-300 tabular-nums">
            <span className="font-semibold text-zinc-100">
              {selectedApps.length} selected
            </span>
            {uninstallableSelected.length > 0 && (
              <span className="text-zinc-400">
                · {uninstallableSelected.length} uninstallable
              </span>
            )}
            {staleSelected.length > 0 && (
              <span className="text-amber-300">
                · {staleSelected.length} missing
              </span>
            )}
            {appxSelected.length > 0 && (
              <span className="text-zinc-400">
                · {appxSelected.length} AppX
              </span>
            )}
            <span className="text-zinc-500">· Shift+Click for range</span>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {uninstallableSelected.length > 0 && (
              <button
                type="button"
                onClick={handleOpenBatchUninstall}
                className="rounded-md bg-rose-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-rose-500"
              >
                Uninstall Selected ({uninstallableSelected.length})…
              </button>
            )}
            {staleSelected.length > 0 && (
              <button
                type="button"
                onClick={handleOpenBatchStale}
                className="rounded-md border border-amber-500/40 bg-amber-500/15 px-3 py-1.5 text-xs font-semibold text-amber-200 hover:bg-amber-500/25"
              >
                Remove Stale Entries ({staleSelected.length})…
              </button>
            )}
            <button
              type="button"
              disabled={scanningLeftovers}
              onClick={() => void handleScanLeftoversForApps(selectedApps)}
              className="rounded-md border border-zinc-700 bg-zinc-900 px-3 py-1.5 text-xs font-medium text-zinc-200 hover:bg-zinc-800 disabled:opacity-40"
            >
              Scan Leftovers ({selectedApps.length})
            </button>
            {appxSelected.length > 0 && (
              <button
                type="button"
                onClick={() => void handleOpenSettings()}
                className="rounded-md border border-zinc-700 bg-zinc-900 px-3 py-1.5 text-xs font-medium text-zinc-300 hover:bg-zinc-800"
              >
                Windows Settings
              </button>
            )}
            <button
              type="button"
              onClick={() => setSelectedAppIds(new Set())}
              className="rounded-md border border-zinc-800 bg-zinc-900 px-2.5 py-1.5 text-xs font-medium text-zinc-400 hover:bg-zinc-800 hover:text-zinc-200"
            >
              Clear
            </button>
          </div>
        </div>
      )}

      {/* Apps Table */}
      <div className="overflow-hidden rounded-lg border border-zinc-800/90 bg-zinc-900/20">
        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-left text-[13px]">
            <thead>
              <tr className="border-b border-zinc-800/90 bg-[#0b0b0d] text-[11px] font-medium text-zinc-500">
                <th className="w-10 px-3 py-2 text-center">
                  <TriStateCheckbox
                    checked={appSelection.allSelected}
                    indeterminate={appSelection.someSelected}
                    disabled={appSelection.selectableCount === 0}
                    title={
                      appSelection.allSelected
                        ? "Deselect all visible applications"
                        : `Select all ${appSelection.selectableCount} visible application(s)`
                    }
                    ariaLabel="Select all visible applications"
                    onChange={handleToggleAllApps}
                  />
                </th>
                <th className="px-3.5 py-2">Application</th>
                <th className="w-20 px-3 py-2">Type</th>
                <th className="w-24 px-3 py-2 text-right">Size</th>
                <th className="w-40 px-3 py-2">Installed</th>
                <th className="w-52 px-3 py-2 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-zinc-800/60">
              {loading && apps.length === 0 ? (
                <tr>
                  <td
                    colSpan={6}
                    className="px-4 py-10 text-center text-xs text-zinc-500"
                  >
                    Loading installed applications…
                  </td>
                </tr>
              ) : filteredApps.length === 0 ? (
                <tr>
                  <td
                    colSpan={6}
                    className="px-4 py-10 text-center text-xs text-zinc-500"
                  >
                    No applications match your filter.
                  </td>
                </tr>
              ) : (
                filteredApps.map((app, idx) => {
                  const selected = selectedAppIds.has(app.id);
                  return (
                    <tr
                      key={app.id}
                      onClick={(e) => {
                        if (shouldIgnoreRowClick(e.target)) return;
                        handleSelectAppRow(idx, app, e.shiftKey);
                      }}
                      className={`cursor-pointer hover:bg-zinc-800/35 ${
                        selected ? "bg-zinc-800/45" : ""
                      }`}
                    >
                      <td className="px-3 py-1.5 text-center">
                        <input
                          type="checkbox"
                          checked={selected}
                          title="Select application (Shift+Click for range)"
                          onClick={(e) => {
                            e.stopPropagation();
                            handleSelectAppRow(idx, app, e.shiftKey);
                          }}
                          onChange={() => {}}
                          className="h-4 w-4 rounded border-zinc-700 bg-zinc-950 accent-zinc-200"
                        />
                      </td>
                      <td className="max-w-md px-3.5 py-1.5">
                      <div className="flex items-center gap-2">
                        <span className="truncate font-medium text-zinc-100">
                          {app.name}
                        </span>
                        {app.version && (
                          <span className="font-mono text-[11px] text-zinc-500">
                            {app.version}
                          </span>
                        )}
                        {app.is_missing_on_disk && (
                          <span
                            title={
                              app.missing_reason ??
                              "Install folder or uninstaller missing from disk"
                            }
                            className="shrink-0 rounded border border-amber-500/30 bg-amber-500/10 px-1.5 py-0.5 text-[10px] font-medium text-amber-300"
                          >
                            Missing on Disk
                          </span>
                        )}
                      </div>
                      <div className="truncate text-xs text-zinc-500">
                        {app.is_missing_on_disk && app.missing_reason
                          ? app.missing_reason
                          : app.publisher ?? "Unknown publisher"}
                      </div>
                    </td>
                    <td className="px-3 py-1.5 text-xs text-zinc-400">
                      {app.source === "win32_registry" ? "Win32" : "AppX"}
                    </td>
                    <td className="px-3 py-1.5 text-right font-mono text-xs text-zinc-200 tabular-nums">
                      {app.estimated_size_bytes > 0
                        ? formatBytes(app.estimated_size_bytes)
                        : "-"}
                    </td>
                    <td className="px-3 py-1.5 text-xs text-zinc-500">
                      <div>{app.install_date ?? "-"}</div>
                      {app.last_used_heuristic && (
                        <div className="truncate text-[11px] text-zinc-600">
                          {app.last_used_heuristic}
                        </div>
                      )}
                    </td>
                    <td className="px-3 py-1.5 text-right">
                      <div className="inline-flex items-center gap-1.5">
                        {app.install_location && !app.is_missing_on_disk && (
                          <button
                            type="button"
                            title="Open install folder in Explorer"
                            onClick={() =>
                              void handleReveal(app.install_location!)
                            }
                            className="rounded p-1 text-zinc-500 hover:bg-zinc-800 hover:text-zinc-200"
                          >
                            <ExternalLink className="h-3.5 w-3.5" />
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => void handleScanLeftovers(app)}
                          className="rounded border border-zinc-800 bg-zinc-900 px-2 py-1 text-xs text-zinc-300 hover:bg-zinc-800"
                        >
                          Leftovers
                        </button>
                        {app.is_missing_on_disk &&
                        app.source === "win32_registry" &&
                        app.registry_scope &&
                        app.registry_key_name ? (
                          <button
                            type="button"
                            onClick={() => handleOpenStaleConfirm(app)}
                            className="rounded border border-amber-500/40 bg-amber-500/15 px-2.5 py-1 text-xs font-medium text-amber-200 hover:bg-amber-500/25"
                          >
                            Remove Entry…
                          </button>
                        ) : app.can_uninstall_interactively &&
                          app.uninstall_string ? (
                          <button
                            type="button"
                            onClick={() => handleOpenUninstallConfirm(app)}
                            className="rounded border border-zinc-700 bg-zinc-800 px-2.5 py-1 text-xs font-medium text-zinc-100 hover:bg-zinc-700"
                          >
                            Uninstall…
                          </button>
                        ) : (
                          <button
                            type="button"
                            onClick={() => void handleOpenSettings()}
                            className="rounded border border-zinc-800 bg-zinc-900 px-2 py-1 text-xs text-zinc-400 hover:bg-zinc-800 hover:text-zinc-200"
                          >
                            Settings
                          </button>
                        )}
                      </div>
                    </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Confirmation Modal */}
      {confirmApp && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4"
          role="dialog"
          aria-modal="true"
        >
          <div className="w-full max-w-lg overflow-hidden rounded-xl border border-zinc-700 bg-[#111113] shadow-2xl">
            <div className="flex items-center justify-between border-b border-zinc-800 px-5 py-3.5">
              <h3 className="text-sm font-semibold text-zinc-100">
                Launch Uninstaller
              </h3>
              <button
                type="button"
                onClick={() => !launching && setConfirmApp(null)}
                className="rounded p-1 text-zinc-500 hover:bg-zinc-800 hover:text-zinc-200"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="space-y-3.5 p-5 text-xs text-zinc-300">
              <p>
                Launch the native interactive uninstaller for{" "}
                <strong className="text-zinc-100">{confirmApp.name}</strong>.
              </p>

              <div className="rounded border border-zinc-800 bg-[#0b0b0d] p-3">
                <div className="text-[11px] text-zinc-500">Command</div>
                <div className="mt-1 break-all font-mono text-zinc-200">
                  {confirmApp.uninstall_string}
                </div>
              </div>

              <label className="flex cursor-pointer items-start gap-2.5 rounded border border-zinc-800 bg-[#0b0b0d] p-3">
                <input
                  type="checkbox"
                  checked={confirmChecked}
                  onChange={(e) => setConfirmChecked(e.target.checked)}
                  className="mt-0.5 h-3.5 w-3.5 accent-zinc-200"
                />
                <span>
                  I confirm launching this uninstaller and logging the event to
                  the Audit Log.
                </span>
              </label>
            </div>

            <div className="flex items-center justify-end gap-2 border-t border-zinc-800 px-5 py-3.5">
              <button
                type="button"
                onClick={() => setConfirmApp(null)}
                disabled={launching}
                className="rounded-md border border-zinc-700 bg-zinc-900 px-3.5 py-1.5 text-xs font-medium text-zinc-300 hover:bg-zinc-800"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => void handleConfirmLaunch()}
                disabled={!confirmChecked || launching}
                className="rounded-md bg-zinc-100 px-3.5 py-1.5 text-xs font-semibold text-zinc-950 hover:bg-white disabled:opacity-40"
              >
                {launching ? "Launching…" : "Launch Uninstaller"}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Stale Registry Removal Modal */}
      {staleConfirmApp && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4"
          role="dialog"
          aria-modal="true"
        >
          <div className="w-full max-w-lg overflow-hidden rounded-xl border border-zinc-700 bg-[#111113] shadow-2xl">
            <div className="flex items-center justify-between border-b border-zinc-800 px-5 py-3.5">
              <h3 className="text-sm font-semibold text-zinc-100">
                Remove Stale Software Entry
              </h3>
              <button
                type="button"
                onClick={() => !removingStale && setStaleConfirmApp(null)}
                className="rounded p-1 text-zinc-500 hover:bg-zinc-800 hover:text-zinc-200"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="space-y-3.5 p-5 text-xs text-zinc-300">
              <p>
                Remove the Windows Uninstall registry entry for{" "}
                <strong className="text-zinc-100">{staleConfirmApp.name}</strong>.
                This only removes the stale Add/Remove Programs listing because its
                files are already gone.
              </p>

              {staleConfirmApp.missing_reason && (
                <div className="rounded border border-amber-500/30 bg-amber-500/10 p-3 text-amber-200">
                  {staleConfirmApp.missing_reason}
                </div>
              )}

              <div className="rounded border border-zinc-800 bg-[#0b0b0d] p-3">
                <div className="text-[11px] text-zinc-500">Registry Key</div>
                <div className="mt-1 break-all font-mono text-zinc-200">
                  {staleConfirmApp.registry_scope} \{" "}
                  {staleConfirmApp.registry_key_name}
                </div>
              </div>

              <label className="flex cursor-pointer items-start gap-2.5 rounded border border-zinc-800 bg-[#0b0b0d] p-3">
                <input
                  type="checkbox"
                  checked={staleConfirmChecked}
                  onChange={(e) => setStaleConfirmChecked(e.target.checked)}
                  className="mt-0.5 h-4 w-4 accent-zinc-200"
                />
                <span>
                  I confirm removing this stale registry entry and logging the
                  action to the Audit Log.
                </span>
              </label>
            </div>

            <div className="flex items-center justify-end gap-2 border-t border-zinc-800 px-5 py-3.5">
              <button
                type="button"
                onClick={() => setStaleConfirmApp(null)}
                disabled={removingStale}
                className="rounded-md border border-zinc-700 bg-zinc-900 px-3.5 py-1.5 text-xs font-medium text-zinc-300 hover:bg-zinc-800"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => void handleConfirmRemoveStale()}
                disabled={!staleConfirmChecked || removingStale}
                className="rounded-md bg-amber-500 px-3.5 py-1.5 text-xs font-semibold text-zinc-950 hover:bg-amber-400 disabled:opacity-40"
              >
                {removingStale ? "Removing…" : "Remove Stale Entry"}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Batch Uninstall Confirmation Modal */}
      {batchUninstallTargets && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4"
          role="dialog"
          aria-modal="true"
        >
          <div className="flex max-h-[88vh] w-full max-w-2xl flex-col overflow-hidden rounded-xl border border-zinc-700 bg-[#111113] shadow-2xl">
            <div className="flex items-center justify-between border-b border-zinc-800 px-5 py-3.5">
              <div>
                <h3 className="text-sm font-semibold text-zinc-100">
                  Batch Interactive Uninstall ({batchUninstallTargets.length})
                </h3>
                <p className="text-xs text-zinc-400">
                  Launches each application&apos;s native uninstaller one at a
                  time with explicit supervision.
                </p>
              </div>
              <button
                type="button"
                onClick={() =>
                  !batchLaunching && setBatchUninstallTargets(null)
                }
                className="rounded p-1 text-zinc-500 hover:bg-zinc-800 hover:text-zinc-200"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="flex-1 space-y-3.5 overflow-y-auto p-5 text-xs text-zinc-300">
              <div className="max-h-60 divide-y divide-zinc-800/80 overflow-y-auto rounded-lg border border-zinc-800 bg-[#0b0b0d]">
                {batchUninstallTargets.map((app, idx) => (
                  <div key={app.id} className="space-y-1 px-3 py-2">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-medium text-zinc-100">
                        {idx + 1}. {app.name}
                      </span>
                      {app.version && (
                        <span className="font-mono text-[11px] text-zinc-500">
                          {app.version}
                        </span>
                      )}
                    </div>
                    <div className="break-all font-mono text-[11px] text-zinc-500">
                      {app.uninstall_string}
                    </div>
                  </div>
                ))}
              </div>

              <label className="flex cursor-pointer items-start gap-2.5 rounded-lg border border-zinc-800 bg-[#0b0b0d] p-3">
                <input
                  type="checkbox"
                  checked={batchUninstallChecked}
                  disabled={batchLaunching}
                  onChange={(e) => setBatchUninstallChecked(e.target.checked)}
                  className="mt-0.5 h-4 w-4 accent-zinc-200"
                />
                <span>
                  I confirm launching these{" "}
                  <strong className="text-zinc-100">
                    {batchUninstallTargets.length}
                  </strong>{" "}
                  native interactive uninstallers one by one and logging each
                  event to the Audit Log.
                </span>
              </label>
            </div>

            <div className="flex items-center justify-end gap-2 border-t border-zinc-800 px-5 py-3.5">
              <button
                type="button"
                onClick={() => setBatchUninstallTargets(null)}
                disabled={batchLaunching}
                className="rounded-md border border-zinc-700 bg-zinc-900 px-3.5 py-1.5 text-xs font-medium text-zinc-300 hover:bg-zinc-800"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => void handleConfirmBatchUninstall()}
                disabled={!batchUninstallChecked || batchLaunching}
                className="rounded-md bg-rose-600 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-rose-500 disabled:opacity-40"
              >
                {batchLaunching
                  ? "Starting…"
                  : `Start Guided Uninstall (${batchUninstallTargets.length})`}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Batch Stale Registry Removal Modal */}
      {batchStaleTargets && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4"
          role="dialog"
          aria-modal="true"
        >
          <div className="flex max-h-[88vh] w-full max-w-2xl flex-col overflow-hidden rounded-xl border border-zinc-700 bg-[#111113] shadow-2xl">
            <div className="flex items-center justify-between border-b border-zinc-800 px-5 py-3.5">
              <div>
                <h3 className="text-sm font-semibold text-zinc-100">
                  Remove {batchStaleTargets.length} Stale Software Entries
                </h3>
                <p className="text-xs text-zinc-400">
                  Clears orphaned Add/Remove Programs registry entries whose
                  files are already missing from disk.
                </p>
              </div>
              <button
                type="button"
                onClick={() => !removingStale && setBatchStaleTargets(null)}
                className="rounded p-1 text-zinc-500 hover:bg-zinc-800 hover:text-zinc-200"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="flex-1 space-y-3.5 overflow-y-auto p-5 text-xs text-zinc-300">
              <div className="max-h-60 divide-y divide-zinc-800/80 overflow-y-auto rounded-lg border border-zinc-800 bg-[#0b0b0d]">
                {batchStaleTargets.map((app) => (
                  <div key={app.id} className="space-y-1 px-3 py-2">
                    <div className="font-medium text-zinc-100">{app.name}</div>
                    {app.missing_reason && (
                      <div className="text-[11px] text-amber-300">
                        {app.missing_reason}
                      </div>
                    )}
                    <div className="break-all font-mono text-[11px] text-zinc-500">
                      {app.registry_scope} \ {app.registry_key_name}
                    </div>
                  </div>
                ))}
              </div>

              {removingStale && batchStaleProgress && (
                <div className="rounded border border-zinc-700 bg-[#0b0b0d] px-3 py-2 font-mono text-xs text-zinc-200">
                  Removing {batchStaleProgress.done} / {batchStaleProgress.total}
                  …
                </div>
              )}

              <label className="flex cursor-pointer items-start gap-2.5 rounded-lg border border-zinc-800 bg-[#0b0b0d] p-3">
                <input
                  type="checkbox"
                  checked={batchStaleChecked}
                  disabled={removingStale}
                  onChange={(e) => setBatchStaleChecked(e.target.checked)}
                  className="mt-0.5 h-4 w-4 accent-zinc-200"
                />
                <span>
                  I confirm removing these{" "}
                  <strong className="text-zinc-100">
                    {batchStaleTargets.length}
                  </strong>{" "}
                  stale registry entries and logging each action to the Audit
                  Log.
                </span>
              </label>
            </div>

            <div className="flex items-center justify-end gap-2 border-t border-zinc-800 px-5 py-3.5">
              <button
                type="button"
                onClick={() => setBatchStaleTargets(null)}
                disabled={removingStale}
                className="rounded-md border border-zinc-700 bg-zinc-900 px-3.5 py-1.5 text-xs font-medium text-zinc-300 hover:bg-zinc-800"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => void handleConfirmBatchStale()}
                disabled={!batchStaleChecked || removingStale}
                className="rounded-md bg-amber-500 px-3.5 py-1.5 text-xs font-semibold text-zinc-950 hover:bg-amber-400 disabled:opacity-40"
              >
                {removingStale
                  ? `Removing ${batchStaleProgress?.done ?? 0} / ${batchStaleProgress?.total ?? batchStaleTargets.length}…`
                  : `Remove ${batchStaleTargets.length} Stale Entries`}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
