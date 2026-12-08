import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ExternalLink, X } from "lucide-react";
import type {
  InstalledApp,
  LeftoverCandidate,
  StagedItem,
  UninstallLaunchResult,
} from "../types/diskgate";
import { formatBytes, formatNumber } from "../lib/format";
import {
  extractErrorMessage,
  launchAppUninstaller,
  listInstalledApps,
  openWindowsAppsSettings,
  removeStaleAppEntry,
  revealInExplorer,
  scanAppLeftovers,
} from "../lib/tauri";

interface AppManagerProps {
  isActive: boolean;
  stagedPaths: Set<string>;
  onToggleStage: (item: StagedItem) => void;
  onRefreshAudit: () => void;
}

export function AppManager({
  isActive,
  stagedPaths,
  onToggleStage,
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

  const [leftoverTargetApp, setLeftoverTargetApp] =
    useState<InstalledApp | null>(null);
  const [scanningLeftovers, setScanningLeftovers] = useState(false);
  const [leftovers, setLeftovers] = useState<LeftoverCandidate[]>([]);

  const [staleConfirmApp, setStaleConfirmApp] = useState<InstalledApp | null>(
    null
  );
  const [staleConfirmChecked, setStaleConfirmChecked] = useState(false);
  const [removingStale, setRemovingStale] = useState(false);
  const [staleMessage, setStaleMessage] = useState<string | null>(null);
  const lastLoadedAtRef = useRef<number>(0);

  const loadApps = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const list = await listInstalledApps();
      setApps(list);
      lastLoadedAtRef.current = Date.now();
    } catch (err) {
      setError(extractErrorMessage(err));
    } finally {
      setLoading(false);
    }
  }, []);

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
      setLeftoverTargetApp(confirmApp);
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

  const handleScanLeftovers = async (app: InstalledApp) => {
    setLeftoverTargetApp(app);
    setScanningLeftovers(true);
    setError(null);
    try {
      const found = await scanAppLeftovers(
        app.name,
        app.publisher,
        app.install_location
      );
      setLeftovers(found);
    } catch (err) {
      setError(extractErrorMessage(err));
    } finally {
      setScanningLeftovers(false);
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
      setLeftoverTargetApp(staleConfirmApp);
      setStaleConfirmApp(null);
      onRefreshAudit();
      await loadApps();
    } catch (err) {
      setError(extractErrorMessage(err));
    } finally {
      setRemovingStale(false);
    }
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
          {leftoverTargetApp && (
            <button
              type="button"
              onClick={() => void handleScanLeftovers(leftoverTargetApp)}
              className="rounded-md bg-zinc-100 px-3 py-1.5 text-xs font-semibold text-zinc-950 hover:bg-white"
            >
              Scan Leftovers
            </button>
          )}
        </div>
      )}

      {leftoverTargetApp && (
        <div className="rounded-lg border border-zinc-700 bg-zinc-900/50 p-3.5">
          <div className="flex items-center justify-between gap-2">
            <div className="text-xs font-medium text-zinc-200">
              Leftovers for {leftoverTargetApp.name}
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => void handleScanLeftovers(leftoverTargetApp)}
                disabled={scanningLeftovers}
                className="rounded border border-zinc-700 bg-zinc-800 px-2.5 py-1 text-xs text-zinc-200 hover:bg-zinc-700"
              >
                {scanningLeftovers ? "Scanning…" : "Rescan"}
              </button>
              <button
                type="button"
                onClick={() => {
                  setLeftoverTargetApp(null);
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
                    className="flex items-center justify-between gap-3 px-3 py-2 text-xs"
                  >
                    <div className="flex min-w-0 items-center gap-2.5">
                      <input
                        type="checkbox"
                        checked={staged}
                        disabled={item.is_protected}
                        onChange={() =>
                          onToggleStage({
                            path: item.path,
                            name: `${leftoverTargetApp.name} leftover: ${item.name}`,
                            size: item.size_bytes,
                            is_dir: true,
                            source: "app_leftover",
                          })
                        }
                        className="h-3.5 w-3.5 rounded border-zinc-700 bg-zinc-950 accent-zinc-200 disabled:opacity-30"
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

      {/* Apps Table */}
      <div className="overflow-hidden rounded-lg border border-zinc-800/90 bg-zinc-900/20">
        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-left text-[13px]">
            <thead>
              <tr className="border-b border-zinc-800/90 bg-[#0b0b0d] text-[11px] font-medium text-zinc-500">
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
                    colSpan={5}
                    className="px-4 py-10 text-center text-xs text-zinc-500"
                  >
                    Loading installed applications…
                  </td>
                </tr>
              ) : filteredApps.length === 0 ? (
                <tr>
                  <td
                    colSpan={5}
                    className="px-4 py-10 text-center text-xs text-zinc-500"
                  >
                    No applications match your filter.
                  </td>
                </tr>
              ) : (
                filteredApps.map((app) => (
                  <tr key={app.id} className="hover:bg-zinc-800/35">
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
                ))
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
                  className="mt-0.5 h-3.5 w-3.5 accent-zinc-200"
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
    </div>
  );
}
