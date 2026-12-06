import { useCallback, useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  AppWindow,
  ExternalLink,
  FolderSearch,
  Lock,
  RefreshCw,
  Search,
  X,
} from "lucide-react";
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
  scanAppLeftovers,
} from "../lib/tauri";

interface AppManagerProps {
  stagedPaths: Set<string>;
  onToggleStage: (item: StagedItem) => void;
  onRefreshAudit: () => void;
}

export function AppManager({
  stagedPaths,
  onToggleStage,
  onRefreshAudit,
}: AppManagerProps) {
  const [apps, setApps] = useState<InstalledApp[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [sourceFilter, setSourceFilter] = useState<string>("all");

  // Supervised uninstall confirmation state
  const [confirmApp, setConfirmApp] = useState<InstalledApp | null>(null);
  const [confirmChecked, setConfirmChecked] = useState(false);
  const [launching, setLaunching] = useState(false);
  const [launchResult, setLaunchResult] = useState<UninstallLaunchResult | null>(
    null
  );

  // Leftover scanner state
  const [leftoverTargetApp, setLeftoverTargetApp] =
    useState<InstalledApp | null>(null);
  const [scanningLeftovers, setScanningLeftovers] = useState(false);
  const [leftovers, setLeftovers] = useState<LeftoverCandidate[]>([]);

  const loadApps = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const list = await listInstalledApps();
      setApps(list);
    } catch (err) {
      setError(extractErrorMessage(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadApps();
  }, [loadApps]);

  const filteredApps = useMemo(() => {
    const q = search.trim().toLowerCase();
    return apps.filter((app) => {
      if (sourceFilter !== "all" && app.source !== sourceFilter) return false;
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

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h2 className="text-xl font-semibold tracking-tight text-zinc-100">
            Supervised App Manager
          </h2>
          <p className="mt-0.5 text-sm text-zinc-400">
            Inspect Win32 Registry &amp; MSIX/AppX apps, launch native
            interactive uninstallers under your supervision, and review orphaned
            leftovers.
          </p>
        </div>

        <button
          type="button"
          onClick={() => void loadApps()}
          disabled={loading}
          className="inline-flex items-center gap-2 rounded-lg border border-zinc-800 bg-zinc-900 px-3.5 py-2 text-sm font-medium text-zinc-200 transition-colors hover:bg-zinc-800 disabled:opacity-50"
        >
          <RefreshCw className={`h-4 w-4 ${loading ? "animate-spin" : ""}`} />
          Refresh Apps
        </button>
      </div>

      {error && (
        <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 px-4 py-3 text-sm text-rose-200">
          {error}
        </div>
      )}

      {launchResult && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-emerald-500/30 bg-emerald-500/10 p-4">
          <div className="text-xs text-zinc-200">
            <div className="font-semibold text-emerald-300">
              {launchResult.message}
            </div>
            <div className="mt-1 font-mono text-[11px] text-zinc-400">
              Command: {launchResult.launched_command}
            </div>
          </div>
          {leftoverTargetApp && (
            <button
              type="button"
              onClick={() => void handleScanLeftovers(leftoverTargetApp)}
              className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-emerald-500"
            >
              <FolderSearch className="h-3.5 w-3.5" />
              Scan Post-Uninstall Leftovers
            </button>
          )}
        </div>
      )}

      {/* Leftover Scanner Panel */}
      {leftoverTargetApp && (
        <div className="rounded-xl border border-zinc-700 bg-zinc-900/70 p-4">
          <div className="flex items-center justify-between gap-2">
            <div>
              <h3 className="text-sm font-semibold text-zinc-100">
                Leftover Candidates for {leftoverTargetApp.name}
              </h3>
              <p className="text-xs text-zinc-400">
                Review matching AppData / ProgramData / install folders and
                check items to stage into the Review Queue.
              </p>
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => void handleScanLeftovers(leftoverTargetApp)}
                disabled={scanningLeftovers}
                className="rounded-lg border border-zinc-700 bg-zinc-800 px-2.5 py-1 text-xs font-medium text-zinc-200 hover:bg-zinc-700"
              >
                {scanningLeftovers ? "Scanning…" : "Rescan"}
              </button>
              <button
                type="button"
                onClick={() => {
                  setLeftoverTargetApp(null);
                  setLeftovers([]);
                }}
                className="rounded p-1 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-200"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
          </div>

          {scanningLeftovers ? (
            <div className="py-6 text-center text-xs text-zinc-400">
              Scanning AppData &amp; ProgramData for orphaned directories…
            </div>
          ) : leftovers.length === 0 ? (
            <div className="py-5 text-center text-xs text-zinc-500">
              No matching leftover directories found.
            </div>
          ) : (
            <div className="mt-3 divide-y divide-zinc-800/80 rounded-lg border border-zinc-800 bg-zinc-950/60">
              {leftovers.map((item) => {
                const staged = stagedPaths.has(item.path);
                return (
                  <div
                    key={item.path}
                    className="flex items-center justify-between gap-3 px-3.5 py-2.5"
                  >
                    <div className="flex min-w-0 items-center gap-3">
                      {item.is_protected ? (
                        <span
                          title={item.protection_reason ?? "Protected"}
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
                              path: item.path,
                              name: `${leftoverTargetApp.name} leftover: ${item.name}`,
                              size: item.size_bytes,
                              is_dir: true,
                              source: "app_leftover",
                            })
                          }
                          className="h-4 w-4 rounded border-zinc-700 bg-zinc-950 accent-emerald-500"
                        />
                      )}
                      <div className="min-w-0">
                        <div className="truncate font-mono text-xs text-zinc-200">
                          {item.path}
                        </div>
                        <div className="text-[11px] text-zinc-500">
                          {item.matched_reason} · {formatNumber(item.file_count)}{" "}
                          files
                        </div>
                      </div>
                    </div>
                    <span className="shrink-0 font-mono text-xs font-semibold text-amber-300 tabular-nums">
                      {formatBytes(item.size_bytes)}
                    </span>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* Search & Filter */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-zinc-800 bg-zinc-900/60 p-3.5">
        <div className="relative flex-1 min-w-[240px]">
          <Search className="pointer-events-none absolute left-3 top-2.5 h-4 w-4 text-zinc-500" />
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search installed applications or publishers…"
            className="w-full rounded-lg border border-zinc-800 bg-zinc-950 py-2 pl-9 pr-3 text-sm text-zinc-100 placeholder:text-zinc-500 focus:border-emerald-500 focus:outline-none"
          />
        </div>

        <div className="flex items-center gap-1.5">
          {[
            { id: "all", label: `All (${apps.length})` },
            { id: "win32_registry", label: "Win32" },
            { id: "msix_appx", label: "MSIX / AppX" },
          ].map((tab) => (
            <button
              key={tab.id}
              type="button"
              onClick={() => setSourceFilter(tab.id)}
              className={`rounded-lg px-3 py-1.5 text-xs font-semibold transition-colors ${
                sourceFilter === tab.id
                  ? "bg-zinc-800 text-zinc-100"
                  : "text-zinc-400 hover:text-zinc-200"
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>
      </div>

      {/* Apps Table */}
      <div className="overflow-hidden rounded-xl border border-zinc-800 bg-zinc-900/40">
        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-left text-sm">
            <thead>
              <tr className="border-b border-zinc-800/80 bg-zinc-950/60 text-xs font-medium text-zinc-400">
                <th className="px-4 py-2.5">Application &amp; Publisher</th>
                <th className="w-28 px-3 py-2.5">Type</th>
                <th className="w-28 px-3 py-2.5 text-right">Est. Size</th>
                <th className="w-48 px-3 py-2.5">Activity / Install</th>
                <th className="w-56 px-3 py-2.5 text-right">
                  Supervised Actions
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-zinc-800/60">
              {loading && apps.length === 0 ? (
                <tr>
                  <td
                    colSpan={5}
                    className="px-4 py-12 text-center text-sm text-zinc-400"
                  >
                    Enumerating installed applications…
                  </td>
                </tr>
              ) : filteredApps.length === 0 ? (
                <tr>
                  <td
                    colSpan={5}
                    className="px-4 py-12 text-center text-sm text-zinc-500"
                  >
                    No applications match your filter.
                  </td>
                </tr>
              ) : (
                filteredApps.map((app) => (
                  <tr
                    key={app.id}
                    className="transition-colors hover:bg-zinc-800/40"
                  >
                    <td className="max-w-md px-4 py-2.5">
                      <div className="flex items-center gap-2">
                        <AppWindow className="h-4 w-4 shrink-0 text-emerald-400" />
                        <span className="truncate font-medium text-zinc-100">
                          {app.name}
                        </span>
                        {app.version && (
                          <span className="rounded bg-zinc-800 px-1.5 py-0.5 font-mono text-[10px] text-zinc-400">
                            {app.version}
                          </span>
                        )}
                      </div>
                      <div className="mt-0.5 truncate pl-6 text-xs text-zinc-500">
                        {app.publisher ?? "Unknown publisher"}
                      </div>
                    </td>
                    <td className="px-3 py-2.5">
                      <span className="rounded bg-zinc-800 px-2 py-0.5 text-[11px] font-medium text-zinc-300">
                        {app.source === "win32_registry" ? "Win32" : "AppX"}
                      </span>
                    </td>
                    <td className="px-3 py-2.5 text-right font-mono text-xs font-semibold text-zinc-200 tabular-nums">
                      {app.estimated_size_bytes > 0
                        ? formatBytes(app.estimated_size_bytes)
                        : "—"}
                    </td>
                    <td className="px-3 py-2.5 text-xs text-zinc-400">
                      <div>{app.install_date ?? "—"}</div>
                      {app.last_used_heuristic && (
                        <div className="text-[11px] text-zinc-500">
                          {app.last_used_heuristic}
                        </div>
                      )}
                    </td>
                    <td className="px-3 py-2.5 text-right">
                      <div className="inline-flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => void handleScanLeftovers(app)}
                          className="rounded-lg border border-zinc-700 bg-zinc-900 px-2.5 py-1 text-xs font-medium text-zinc-300 hover:bg-zinc-800"
                        >
                          Leftovers
                        </button>
                        {app.can_uninstall_interactively &&
                        app.uninstall_string ? (
                          <button
                            type="button"
                            onClick={() => handleOpenUninstallConfirm(app)}
                            className="inline-flex items-center gap-1 rounded-lg bg-amber-500/15 px-2.5 py-1 text-xs font-semibold text-amber-300 ring-1 ring-amber-500/30 hover:bg-amber-500/25"
                          >
                            <ExternalLink className="h-3 w-3" />
                            Uninstall…
                          </button>
                        ) : (
                          <span
                            title="Use Windows Settings → Installed Apps for Store/AppX packages"
                            className="px-2 py-1 text-[11px] text-zinc-500"
                          >
                            Settings App
                          </span>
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

      {/* Supervised Uninstaller Launch Modal */}
      {confirmApp && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-xs"
          role="dialog"
          aria-modal="true"
        >
          <div className="w-full max-w-lg overflow-hidden rounded-2xl border border-zinc-700 bg-zinc-950 shadow-2xl">
            <div className="flex items-center justify-between border-b border-zinc-800 bg-zinc-900/90 px-6 py-4">
              <div className="flex items-center gap-3">
                <AlertTriangle className="h-5 w-5 text-amber-400" />
                <h3 className="text-base font-semibold text-zinc-100">
                  Launch Supervised Uninstaller
                </h3>
              </div>
              <button
                type="button"
                onClick={() => !launching && setConfirmApp(null)}
                className="rounded p-1 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100"
              >
                <X className="h-5 w-5" />
              </button>
            </div>

            <div className="space-y-4 p-6 text-xs text-zinc-300">
              <p className="leading-relaxed">
                DiskGate will launch the native interactive uninstaller for{" "}
                <span className="font-semibold text-zinc-100">
                  {confirmApp.name}
                </span>
                . No silent or unattended flags are used—you remain in full
                control of the vendor&apos;s uninstall wizard.
              </p>

              <div className="rounded-lg border border-zinc-800 bg-zinc-900/60 p-3">
                <div className="text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
                  Uninstall Command
                </div>
                <div className="mt-1 break-all font-mono text-zinc-200">
                  {confirmApp.uninstall_string}
                </div>
              </div>

              <label className="flex cursor-pointer items-start gap-2.5 rounded-xl border border-zinc-800 bg-zinc-900/70 p-3">
                <input
                  type="checkbox"
                  checked={confirmChecked}
                  onChange={(e) => setConfirmChecked(e.target.checked)}
                  className="mt-0.5 h-4 w-4 rounded border-zinc-600 bg-zinc-950 accent-emerald-500"
                />
                <span>
                  I confirm launching this application&apos;s interactive
                  uninstaller and logging the launch to the Audit Log.
                </span>
              </label>
            </div>

            <div className="flex items-center justify-end gap-2 border-t border-zinc-800 bg-zinc-900/80 px-6 py-4">
              <button
                type="button"
                onClick={() => setConfirmApp(null)}
                disabled={launching}
                className="rounded-lg border border-zinc-700 bg-zinc-900 px-4 py-2 text-sm font-medium text-zinc-300 hover:bg-zinc-800"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => void handleConfirmLaunch()}
                disabled={!confirmChecked || launching}
                className="rounded-lg bg-amber-500 px-4 py-2 text-sm font-semibold text-zinc-950 hover:bg-amber-400 disabled:opacity-40"
              >
                {launching ? "Launching…" : "Launch Uninstaller"}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
