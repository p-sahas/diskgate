import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ExternalLink, Trash2, X } from "lucide-react";
import type { StagedItem, StartupItem } from "../types/diskgate";
import {
  extractErrorMessage,
  listStartupItems,
  removeStartupRegistryEntry,
  revealInExplorer,
  setStartupItemEnabled,
} from "../lib/tauri";

interface StartupManagerProps {
  isActive: boolean;
  onRequestDeleteItem: (item: StagedItem) => void;
  onRefreshAudit: () => void;
}

type StatusFilter = "all" | "enabled" | "disabled" | "missing";

function formatScopeLabel(scope: string): string {
  switch (scope) {
    case "hkcu_run":
      return "User Run Key";
    case "hklm_run_64":
      return "Machine Run Key";
    case "hklm_run_32":
      return "Machine Run (32-bit)";
    case "user_startup_folder":
      return "User Startup Folder";
    case "common_startup_folder":
      return "All Users Startup Folder";
    default:
      return scope;
  }
}

export function StartupManager({
  isActive,
  onRequestDeleteItem,
  onRefreshAudit,
}: StartupManagerProps) {
  const [items, setItems] = useState<StartupItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [actionMessage, setActionMessage] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState<StatusFilter>("all");

  const [pendingToggle, setPendingToggle] = useState<StartupItem | null>(null);
  const [pendingRemove, setPendingRemove] = useState<StartupItem | null>(null);
  const [confirmChecked, setConfirmChecked] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const lastLoadedAtRef = useRef<number>(0);

  const loadStartup = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const list = await listStartupItems();
      setItems(list);
      lastLoadedAtRef.current = Date.now();
    } catch (err) {
      setError(extractErrorMessage(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadStartup();
  }, [loadStartup]);

  useEffect(() => {
    if (!isActive) return;
    const onFocus = () => {
      if (loading) return;
      if (Date.now() - lastLoadedAtRef.current < 2500) return;
      void loadStartup();
    };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [isActive, loading, loadStartup]);

  const counts = useMemo(() => {
    let enabled = 0;
    let disabled = 0;
    let missing = 0;
    for (const it of items) {
      if (it.enabled) enabled++;
      else disabled++;
      if (it.is_missing_on_disk) missing++;
    }
    return { enabled, disabled, missing };
  }, [items]);

  const filteredItems = useMemo(() => {
    const q = search.trim().toLowerCase();
    return items.filter((item) => {
      if (filter === "enabled" && !item.enabled) return false;
      if (filter === "disabled" && item.enabled) return false;
      if (filter === "missing" && !item.is_missing_on_disk) return false;
      if (!q) return true;
      return (
        item.name.toLowerCase().includes(q) ||
        item.command.toLowerCase().includes(q) ||
        item.location.toLowerCase().includes(q)
      );
    });
  }, [items, search, filter]);

  const handleReveal = async (filePath: string) => {
    setError(null);
    try {
      await revealInExplorer(filePath);
    } catch (err) {
      setError(extractErrorMessage(err));
    }
  };

  const handleConfirmToggle = async () => {
    if (!pendingToggle) return;
    setSubmitting(true);
    setError(null);
    setActionMessage(null);
    try {
      const msg = await setStartupItemEnabled(
        pendingToggle.name,
        pendingToggle.scope,
        !pendingToggle.enabled,
        true
      );
      setActionMessage(msg);
      setPendingToggle(null);
      onRefreshAudit();
      await loadStartup();
    } catch (err) {
      setError(extractErrorMessage(err));
    } finally {
      setSubmitting(false);
    }
  };

  const handleConfirmRemove = async () => {
    if (!pendingRemove) return;
    setSubmitting(true);
    setError(null);
    setActionMessage(null);
    try {
      const msg = await removeStartupRegistryEntry(
        pendingRemove.name,
        pendingRemove.scope,
        true
      );
      setActionMessage(msg);
      setPendingRemove(null);
      onRefreshAudit();
      await loadStartup();
    } catch (err) {
      setError(extractErrorMessage(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2.5 rounded-lg border border-zinc-800/90 bg-zinc-900/30 p-3">
        <input
          type="text"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="Filter startup items or commands…"
          className="h-9 min-w-[220px] flex-1 rounded-md border border-zinc-800 bg-[#0b0b0d] px-3 text-[13px] text-zinc-100 placeholder:text-zinc-600 focus:border-zinc-600 focus:outline-none"
        />

        <div className="flex flex-wrap items-center gap-1.5">
          {[
            { id: "all", label: `All (${items.length})` },
            { id: "enabled", label: `Enabled (${counts.enabled})` },
            { id: "disabled", label: `Disabled (${counts.disabled})` },
            { id: "missing", label: `Missing (${counts.missing})` },
          ].map((tab) => (
            <button
              key={tab.id}
              type="button"
              onClick={() => setFilter(tab.id as StatusFilter)}
              className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors ${
                filter === tab.id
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
          onClick={() => void loadStartup()}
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

      {actionMessage && (
        <div className="rounded-lg border border-zinc-700 bg-zinc-900/60 px-3.5 py-2.5 text-xs text-zinc-200">
          {actionMessage}
        </div>
      )}

      <div className="overflow-hidden rounded-lg border border-zinc-800/90 bg-zinc-900/20">
        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-left text-[13px]">
            <thead>
              <tr className="border-b border-zinc-800/90 bg-[#0b0b0d] text-[11px] font-medium text-zinc-500">
                <th className="px-3.5 py-2">Startup Entry</th>
                <th className="w-44 px-3 py-2">Source</th>
                <th className="w-24 px-3 py-2">State</th>
                <th className="w-44 px-3 py-2 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-zinc-800/60">
              {loading && items.length === 0 ? (
                <tr>
                  <td
                    colSpan={4}
                    className="px-4 py-10 text-center text-xs text-zinc-500"
                  >
                    Loading Windows startup entries…
                  </td>
                </tr>
              ) : filteredItems.length === 0 ? (
                <tr>
                  <td
                    colSpan={4}
                    className="px-4 py-10 text-center text-xs text-zinc-500"
                  >
                    No startup items match your filter.
                  </td>
                </tr>
              ) : (
                filteredItems.map((item) => (
                  <tr key={item.id} className="hover:bg-zinc-800/35">
                    <td className="max-w-lg px-3.5 py-1.5">
                      <div className="flex items-center gap-2">
                        <span className="truncate font-medium text-zinc-100">
                          {item.name}
                        </span>
                        {item.is_missing_on_disk && (
                          <span className="shrink-0 rounded border border-amber-500/30 bg-amber-500/10 px-1.5 py-0.5 text-[10px] font-medium text-amber-300">
                            Missing on Disk
                          </span>
                        )}
                        {item.is_protected && (
                          <span
                            title={item.protection_reason ?? "Protected"}
                            className="shrink-0 text-[11px] text-rose-400"
                          >
                            Protected
                          </span>
                        )}
                      </div>
                      <div className="truncate font-mono text-[11px] text-zinc-500">
                        {item.command}
                      </div>
                    </td>
                    <td className="px-3 py-1.5 text-xs text-zinc-400">
                      <div>{formatScopeLabel(item.scope)}</div>
                      <div className="truncate font-mono text-[10px] text-zinc-600">
                        {item.location}
                      </div>
                    </td>
                    <td className="px-3 py-1.5 text-xs">
                      <span
                        className={
                          item.enabled
                            ? "text-emerald-400"
                            : "text-zinc-500"
                        }
                      >
                        {item.enabled ? "Enabled" : "Disabled"}
                      </span>
                    </td>
                    <td className="px-3 py-1.5 text-right">
                      <div className="inline-flex items-center gap-1.5">
                        {item.file_path && !item.is_missing_on_disk && (
                          <button
                            type="button"
                            title="Open target in File Explorer"
                            onClick={() => void handleReveal(item.file_path!)}
                            className="rounded p-1 text-zinc-500 hover:bg-zinc-800 hover:text-zinc-200"
                          >
                            <ExternalLink className="h-3.5 w-3.5" />
                          </button>
                        )}
                        {item.can_toggle && (
                          <button
                            type="button"
                            disabled={item.is_protected && item.enabled}
                            title={
                              item.is_protected && item.enabled
                                ? item.protection_reason ?? "Protected"
                                : item.enabled
                                ? "Disable startup item"
                                : "Enable startup item"
                            }
                            onClick={() => {
                              setPendingToggle(item);
                              setConfirmChecked(false);
                              setError(null);
                            }}
                            className="rounded border border-zinc-700 bg-zinc-900 px-2.5 py-1 text-xs font-medium text-zinc-200 hover:bg-zinc-800 disabled:opacity-30"
                          >
                            {item.enabled ? "Disable…" : "Enable…"}
                          </button>
                        )}
                        {item.can_remove_registry ? (
                          <button
                            type="button"
                            disabled={item.is_protected}
                            title={
                              item.is_protected
                                ? item.protection_reason ?? "Protected"
                                : "Remove registry startup entry"
                            }
                            onClick={() => {
                              setPendingRemove(item);
                              setConfirmChecked(false);
                              setError(null);
                            }}
                            className="rounded p-1 text-zinc-500 hover:bg-rose-500/15 hover:text-rose-400 disabled:opacity-25"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        ) : (
                          item.file_path && (
                            <button
                              type="button"
                              disabled={item.is_protected}
                              title="Delete Startup Folder item (Review & Confirm)"
                              onClick={() =>
                                onRequestDeleteItem({
                                  path: item.file_path!,
                                  name: item.name,
                                  size: 0,
                                  is_dir: false,
                                  source: "startup_folder",
                                })
                              }
                              className="rounded p-1 text-zinc-500 hover:bg-rose-500/15 hover:text-rose-400 disabled:opacity-25"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </button>
                          )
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

      {/* Toggle Confirmation Modal */}
      {pendingToggle && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4"
          role="dialog"
          aria-modal="true"
        >
          <div className="w-full max-w-lg overflow-hidden rounded-xl border border-zinc-700 bg-[#111113] shadow-2xl">
            <div className="flex items-center justify-between border-b border-zinc-800 px-5 py-3.5">
              <h3 className="text-sm font-semibold text-zinc-100">
                {pendingToggle.enabled
                  ? "Disable Startup Item"
                  : "Enable Startup Item"}
              </h3>
              <button
                type="button"
                onClick={() => !submitting && setPendingToggle(null)}
                className="rounded p-1 text-zinc-500 hover:bg-zinc-800 hover:text-zinc-200"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="space-y-3.5 p-5 text-xs text-zinc-300">
              <p>
                {pendingToggle.enabled ? "Disable" : "Enable"}{" "}
                <strong className="text-zinc-100">{pendingToggle.name}</strong> at
                Windows sign-in via StartupApproved registry state.
              </p>

              <div className="rounded border border-zinc-800 bg-[#0b0b0d] p-3">
                <div className="text-[11px] text-zinc-500">Command</div>
                <div className="mt-1 break-all font-mono text-zinc-200">
                  {pendingToggle.command}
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
                  I confirm updating this Windows startup state and recording it in
                  the Audit Log.
                </span>
              </label>
            </div>

            <div className="flex items-center justify-end gap-2 border-t border-zinc-800 px-5 py-3.5">
              <button
                type="button"
                onClick={() => setPendingToggle(null)}
                disabled={submitting}
                className="rounded-md border border-zinc-700 bg-zinc-900 px-3.5 py-1.5 text-xs font-medium text-zinc-300 hover:bg-zinc-800"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => void handleConfirmToggle()}
                disabled={!confirmChecked || submitting}
                className="rounded-md bg-zinc-100 px-3.5 py-1.5 text-xs font-semibold text-zinc-950 hover:bg-white disabled:opacity-40"
              >
                {submitting
                  ? "Updating…"
                  : pendingToggle.enabled
                  ? "Disable"
                  : "Enable"}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Remove Registry Entry Confirmation Modal */}
      {pendingRemove && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4"
          role="dialog"
          aria-modal="true"
        >
          <div className="w-full max-w-lg overflow-hidden rounded-xl border border-zinc-700 bg-[#111113] shadow-2xl">
            <div className="flex items-center justify-between border-b border-zinc-800 px-5 py-3.5">
              <h3 className="text-sm font-semibold text-zinc-100">
                Remove Startup Registry Entry
              </h3>
              <button
                type="button"
                onClick={() => !submitting && setPendingRemove(null)}
                className="rounded p-1 text-zinc-500 hover:bg-zinc-800 hover:text-zinc-200"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="space-y-3.5 p-5 text-xs text-zinc-300">
              <p>
                Remove the Run registry value{" "}
                <strong className="text-zinc-100">{pendingRemove.name}</strong>.
                This does not delete the application executable on disk.
              </p>

              <div className="rounded border border-zinc-800 bg-[#0b0b0d] p-3">
                <div className="text-[11px] text-zinc-500">
                  {pendingRemove.location}
                </div>
                <div className="mt-1 break-all font-mono text-zinc-200">
                  {pendingRemove.command}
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
                  I confirm removing this startup registry entry and logging the
                  action to the Audit Log.
                </span>
              </label>
            </div>

            <div className="flex items-center justify-end gap-2 border-t border-zinc-800 px-5 py-3.5">
              <button
                type="button"
                onClick={() => setPendingRemove(null)}
                disabled={submitting}
                className="rounded-md border border-zinc-700 bg-zinc-900 px-3.5 py-1.5 text-xs font-medium text-zinc-300 hover:bg-zinc-800"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => void handleConfirmRemove()}
                disabled={!confirmChecked || submitting}
                className="rounded-md bg-rose-600 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-rose-500 disabled:opacity-40"
              >
                {submitting ? "Removing…" : "Remove Entry"}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
