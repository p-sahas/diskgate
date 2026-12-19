import { useCallback, useEffect, useMemo, useState } from "react";
import type { AuditLogEntry, CrashLogSnapshot } from "../types/diskgate";
import { formatBytes, formatIsoTimestamp } from "../lib/format";
import { clearCrashLog, extractErrorMessage, getCrashLog } from "../lib/tauri";

interface AuditLogProps {
  entries: AuditLogEntry[];
  logPath: string;
  loading: boolean;
  onRefresh: () => void;
}

const SUCCESS_STATUSES = new Set([
  "moved_to_recycle_bin",
  "permanently_deleted",
  "scheduled_delete_on_reboot",
  "removed_stale_registry",
  "startup_enabled",
  "startup_disabled",
  "removed_startup_entry",
  "trimmed_working_set",
  "terminated",
  "cleared_standby_list",
  "launched_interactive",
  "locked_original_recycled",
  "locked_original_erased",
  "unlocked",
  "delete_authorized",
]);

function formatStatusLabel(status: string): string {
  switch (status) {
    case "moved_to_recycle_bin":
      return "Recycle Bin";
    case "permanently_deleted":
      return "Force Deleted";
    case "scheduled_delete_on_reboot":
      return "Delete on Reboot";
    case "removed_stale_registry":
      return "Removed Stale Entry";
    case "startup_enabled":
      return "Enabled Startup";
    case "startup_disabled":
      return "Disabled Startup";
    case "removed_startup_entry":
      return "Removed Startup Entry";
    case "trimmed_working_set":
      return "Trimmed RAM";
    case "terminated":
      return "Ended Process";
    case "cleared_standby_list":
      return "Cleared Standby";
    case "launched_interactive":
      return "Launched Uninstaller";
    case "locked_original_recycled":
      return "Locked (Recycled Orig)";
    case "locked_original_erased":
      return "Locked (Erased Orig)";
    case "unlocked":
      return "Unlocked";
    case "delete_authorized":
      return "Delete Key Verified";
    case "denied":
      return "Invalid Key";
    case "blocked":
      return "Blocked";
    case "failed":
      return "Failed";
    default:
      return status;
  }
}

function escapeCsvField(value: string | number | null | undefined): string {
  const s = value === null || value === undefined ? "" : String(value);
  if (s.includes(",") || s.includes('"') || s.includes("\n") || s.includes("\r")) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

function downloadBlob(content: string, mimeType: string, filename: string) {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

export function AuditLog({
  entries,
  logPath,
  loading,
  onRefresh,
}: AuditLogProps) {
  const [subTab, setSubTab] = useState<"audit" | "diagnostics">("audit");
  const [categoryFilter, setCategoryFilter] = useState<string>("all");
  const [statusFilter, setStatusFilter] = useState<string>("all");
  const [search, setSearch] = useState<string>("");

  const [crashSnapshot, setCrashSnapshot] = useState<CrashLogSnapshot | null>(
    null
  );
  const [loadingCrash, setLoadingCrash] = useState(false);
  const [crashError, setCrashError] = useState<string | null>(null);
  const [confirmClearOpen, setConfirmClearOpen] = useState(false);
  const [confirmClearChecked, setConfirmClearChecked] = useState(false);
  const [clearingCrash, setClearingCrash] = useState(false);

  const loadCrashLog = useCallback(async () => {
    setLoadingCrash(true);
    setCrashError(null);
    try {
      const snap = await getCrashLog(200);
      setCrashSnapshot(snap);
    } catch (err) {
      setCrashError(extractErrorMessage(err));
    } finally {
      setLoadingCrash(false);
    }
  }, []);

  useEffect(() => {
    void loadCrashLog();
  }, [loadCrashLog]);

  const handleConfirmClearCrash = async () => {
    if (!confirmClearChecked) return;
    setClearingCrash(true);
    setCrashError(null);
    try {
      await clearCrashLog(true);
      setConfirmClearOpen(false);
      await loadCrashLog();
    } catch (err) {
      setCrashError(extractErrorMessage(err));
    } finally {
      setClearingCrash(false);
    }
  };

  const filteredEntries = useMemo(() => {
    const q = search.trim().toLowerCase();
    return entries.filter((entry) => {
      if (
        categoryFilter === "cleanup" &&
        !["recycle_bin", "force_delete"].includes(entry.action)
      ) {
        return false;
      }
      if (
        categoryFilter === "memory" &&
        !["trim_working_set", "terminate_process", "clear_standby_list"].includes(
          entry.action
        )
      ) {
        return false;
      }
      if (
        categoryFilter === "apps" &&
        !["launch_uninstaller", "remove_stale_registry"].includes(entry.action)
      ) {
        return false;
      }
      if (
        categoryFilter === "startup" &&
        !["startup_enable", "startup_disable", "remove_startup_entry"].includes(
          entry.action
        )
      ) {
        return false;
      }
      if (
        categoryFilter === "filelock" &&
        ![
          "file_lock",
          "file_unlock",
          "file_lock_delete_key",
          "file_lock_auth",
        ].includes(entry.action)
      ) {
        return false;
      }

      if (statusFilter === "succeeded" && !SUCCESS_STATUSES.has(entry.status)) {
        return false;
      }
      if (
        statusFilter === "blocked" &&
        entry.status !== "blocked" &&
        entry.status !== "denied"
      ) {
        return false;
      }
      if (statusFilter === "failed" && entry.status !== "failed") {
        return false;
      }

      if (q) {
        const hay = `${entry.path} ${entry.action} ${entry.source} ${entry.error ?? ""}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }

      return true;
    });
  }, [entries, categoryFilter, statusFilter, search]);

  const handleExportJson = () => {
    downloadBlob(
      JSON.stringify(filteredEntries, null, 2),
      "application/json",
      "diskgate-audit-log.json"
    );
  };

  const handleExportCsv = () => {
    const header = [
      "id",
      "timestamp",
      "plan_id",
      "action",
      "status",
      "size_bytes",
      "path",
      "source",
      "error",
    ].join(",");
    const rows = filteredEntries.map((e) =>
      [
        escapeCsvField(e.id),
        escapeCsvField(e.timestamp),
        escapeCsvField(e.plan_id),
        escapeCsvField(e.action),
        escapeCsvField(e.status),
        escapeCsvField(e.size_bytes),
        escapeCsvField(e.path),
        escapeCsvField(e.source),
        escapeCsvField(e.error),
      ].join(",")
    );
    downloadBlob(
      [header, ...rows].join("\r\n"),
      "text/csv;charset=utf-8",
      "diskgate-audit-log.csv"
    );
  };

  return (
    <div className="space-y-4">
      {/* Sub-tab Switcher */}
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-zinc-800/90 bg-zinc-900/30 px-3 py-2">
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => setSubTab("audit")}
            className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors ${
              subTab === "audit"
                ? "bg-zinc-100 text-zinc-950"
                : "text-zinc-400 hover:bg-zinc-800/60 hover:text-zinc-200"
            }`}
          >
            Audit History ({entries.length})
          </button>
          <button
            type="button"
            onClick={() => {
              setSubTab("diagnostics");
              void loadCrashLog();
            }}
            className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium transition-colors ${
              subTab === "diagnostics"
                ? "bg-zinc-100 text-zinc-950"
                : "text-zinc-400 hover:bg-zinc-800/60 hover:text-zinc-200"
            }`}
          >
            <span>Diagnostics &amp; Crash Log</span>
            {crashSnapshot && crashSnapshot.lines.length > 0 && (
              <span
                className={`rounded px-1.5 py-0.5 font-mono text-[10px] tabular-nums ${
                  subTab === "diagnostics"
                    ? "bg-zinc-900 text-zinc-100"
                    : "bg-amber-500/20 text-amber-300"
                }`}
              >
                {crashSnapshot.lines.length}
              </span>
            )}
          </button>
        </div>

        <span className="text-xs text-zinc-500">
          {subTab === "audit"
            ? "Append-only JSONL action record"
            : "Local panic & internal error diagnostics"}
        </span>
      </div>

      {subTab === "audit" ? (
        <>
          <div className="flex flex-wrap items-center justify-between gap-2.5 rounded-lg border border-zinc-800/90 bg-zinc-900/30 p-3">
        <div className="flex min-w-[200px] flex-1 flex-wrap items-center gap-2">
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Filter audit entries…"
            className="min-w-[180px] flex-1 rounded-md border border-zinc-800 bg-[#0b0b0d] px-2.5 py-1.5 text-xs text-zinc-100 placeholder:text-zinc-600 focus:border-zinc-600 focus:outline-none"
          />

          <select
            value={categoryFilter}
            onChange={(e) => setCategoryFilter(e.target.value)}
            className="rounded-md border border-zinc-800 bg-[#0b0b0d] px-2.5 py-1.5 text-xs text-zinc-200 focus:border-zinc-600 focus:outline-none"
          >
            <option value="all">All Actions</option>
            <option value="cleanup">File Cleanup</option>
            <option value="memory">Memory</option>
            <option value="apps">Uninstaller</option>
            <option value="startup">Startup</option>
            <option value="filelock">File Lock</option>
          </select>

          <select
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value)}
            className="rounded-md border border-zinc-800 bg-[#0b0b0d] px-2.5 py-1.5 text-xs text-zinc-200 focus:border-zinc-600 focus:outline-none"
          >
            <option value="all">All Statuses</option>
            <option value="succeeded">Succeeded</option>
            <option value="blocked">Blocked</option>
            <option value="failed">Failed</option>
          </select>
        </div>

        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={handleExportCsv}
            disabled={filteredEntries.length === 0}
            className="rounded-md border border-zinc-800 bg-zinc-900 px-2.5 py-1.5 text-xs text-zinc-300 hover:bg-zinc-800 disabled:opacity-40"
          >
            CSV
          </button>
          <button
            type="button"
            onClick={handleExportJson}
            disabled={filteredEntries.length === 0}
            className="rounded-md border border-zinc-800 bg-zinc-900 px-2.5 py-1.5 text-xs text-zinc-300 hover:bg-zinc-800 disabled:opacity-40"
          >
            JSON
          </button>
          <button
            type="button"
            onClick={onRefresh}
            disabled={loading}
            className="rounded-md border border-zinc-700 bg-zinc-900 px-3 py-1.5 text-xs font-medium text-zinc-200 hover:bg-zinc-800 disabled:opacity-40"
          >
            {loading ? "Refreshing…" : "Refresh"}
          </button>
        </div>
      </div>

      {logPath && (
        <div className="truncate font-mono text-[11px] text-zinc-500">
          {logPath}
        </div>
      )}

      {filteredEntries.length > 0 ? (
        <div className="overflow-hidden rounded-lg border border-zinc-800/90 bg-zinc-900/20">
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-left text-[13px]">
              <thead>
                <tr className="border-b border-zinc-800/90 bg-[#0b0b0d] text-[11px] font-medium text-zinc-500">
                  <th className="w-40 px-3.5 py-2">Timestamp</th>
                  <th className="w-36 px-3 py-2">Status</th>
                  <th className="w-24 px-3 py-2 text-right">Size</th>
                  <th className="px-3 py-2">Target</th>
                  <th className="w-32 px-3 py-2">Source</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-zinc-800/60">
                {filteredEntries.map((entry) => (
                  <tr key={entry.id} className="hover:bg-zinc-800/35">
                    <td className="px-3.5 py-1.5 font-mono text-[11px] text-zinc-500 tabular-nums">
                      {formatIsoTimestamp(entry.timestamp)}
                    </td>
                    <td className="px-3 py-1.5 text-xs">
                      <span
                        className={
                          SUCCESS_STATUSES.has(entry.status)
                            ? "text-zinc-200"
                            : entry.status === "blocked"
                            ? "text-amber-300"
                            : "text-rose-400"
                        }
                      >
                        {formatStatusLabel(entry.status)}
                      </span>
                    </td>
                    <td className="px-3 py-1.5 text-right font-mono text-xs text-zinc-300 tabular-nums">
                      {formatBytes(entry.size_bytes)}
                    </td>
                    <td className="px-3 py-1.5">
                      <div className="break-all font-mono text-xs text-zinc-200">
                        {entry.path}
                      </div>
                      {entry.error && (
                        <div className="mt-0.5 text-[11px] text-rose-400">
                          {entry.error}
                        </div>
                      )}
                    </td>
                    <td className="px-3 py-1.5 text-xs text-zinc-500">
                      {entry.source}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      ) : (
        <div className="rounded-lg border border-zinc-800/80 bg-zinc-900/20 px-6 py-14 text-center text-xs text-zinc-500">
          {entries.length === 0
            ? "No audit entries recorded yet."
            : "No audit entries match your filters."}
        </div>
      )}
        </>
      ) : (
        <div className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2.5 rounded-lg border border-zinc-800/90 bg-zinc-900/30 p-3 text-xs">
            <div className="min-w-0">
              <div className="font-mono text-[11px] text-zinc-400">
                {crashSnapshot?.path || "%LOCALAPPDATA%\\DiskGate\\crash.log"}
              </div>
              {crashSnapshot && (
                <div className="mt-0.5 text-zinc-500 tabular-nums">
                  {crashSnapshot.lines.length} line(s) ·{" "}
                  {formatBytes(crashSnapshot.size_bytes)}
                </div>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                disabled={!crashSnapshot || crashSnapshot.lines.length === 0}
                onClick={() => {
                  if (!crashSnapshot) return;
                  void navigator.clipboard?.writeText(
                    crashSnapshot.lines.join("\n")
                  );
                }}
                className="rounded-md border border-zinc-800 bg-zinc-900 px-2.5 py-1.5 text-xs text-zinc-300 hover:bg-zinc-800 disabled:opacity-40"
              >
                Copy
              </button>
              <button
                type="button"
                disabled={!crashSnapshot || crashSnapshot.lines.length === 0}
                onClick={() => {
                  if (!crashSnapshot) return;
                  downloadBlob(
                    crashSnapshot.lines.join("\r\n"),
                    "text/plain;charset=utf-8",
                    "diskgate-crash.log"
                  );
                }}
                className="rounded-md border border-zinc-800 bg-zinc-900 px-2.5 py-1.5 text-xs text-zinc-300 hover:bg-zinc-800 disabled:opacity-40"
              >
                Export .log
              </button>
              <button
                type="button"
                onClick={() => void loadCrashLog()}
                disabled={loadingCrash}
                className="rounded-md border border-zinc-700 bg-zinc-900 px-3 py-1.5 text-xs font-medium text-zinc-200 hover:bg-zinc-800 disabled:opacity-40"
              >
                {loadingCrash ? "Refreshing…" : "Refresh"}
              </button>
              <button
                type="button"
                disabled={!crashSnapshot || crashSnapshot.lines.length === 0}
                onClick={() => {
                  setConfirmClearChecked(false);
                  setConfirmClearOpen(true);
                }}
                className="rounded-md border border-rose-500/35 bg-rose-500/10 px-3 py-1.5 text-xs font-medium text-rose-200 hover:bg-rose-500/20 disabled:opacity-40"
              >
                Clear Log…
              </button>
            </div>
          </div>

          {crashError && (
            <div className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-3.5 py-2.5 text-xs text-rose-200">
              {crashError}
            </div>
          )}

          {crashSnapshot && crashSnapshot.lines.length > 0 ? (
            <div className="max-h-[420px] overflow-y-auto rounded-lg border border-zinc-800/90 bg-[#0b0b0d] p-3 font-mono text-[11px] leading-relaxed text-zinc-300">
              {crashSnapshot.lines.map((line, idx) => (
                <div
                  key={`${idx}-${line.slice(0, 24)}`}
                  className="border-b border-zinc-900/80 py-1 break-all last:border-b-0"
                >
                  {line}
                </div>
              ))}
            </div>
          ) : (
            <div className="rounded-lg border border-zinc-800/80 bg-zinc-900/20 px-6 py-14 text-center text-xs text-zinc-500">
              No crash or internal panic diagnostics recorded.
            </div>
          )}

          {confirmClearOpen && (
            <div
              className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4"
              role="dialog"
              aria-modal="true"
            >
              <div className="w-full max-w-md rounded-xl border border-zinc-700 bg-[#111113] p-5 text-xs text-zinc-300 shadow-2xl">
                <h3 className="text-sm font-semibold text-zinc-100">
                  Clear Crash Diagnostics Log
                </h3>
                <p className="mt-2 text-zinc-400">
                  This clears the entries inside{" "}
                  <span className="font-mono text-zinc-300">crash.log</span>.
                  Your Audit Log history remains untouched.
                </p>
                <label className="mt-3.5 flex cursor-pointer items-start gap-2.5 rounded border border-zinc-800 bg-[#0b0b0d] p-3">
                  <input
                    type="checkbox"
                    checked={confirmClearChecked}
                    onChange={(e) => setConfirmClearChecked(e.target.checked)}
                    className="mt-0.5 h-4 w-4 accent-zinc-200"
                  />
                  <span>I confirm clearing the local crash diagnostics log.</span>
                </label>
                <div className="mt-4 flex items-center justify-end gap-2">
                  <button
                    type="button"
                    disabled={clearingCrash}
                    onClick={() => setConfirmClearOpen(false)}
                    className="rounded-md border border-zinc-700 bg-zinc-900 px-3 py-1.5 text-xs font-medium text-zinc-300 hover:bg-zinc-800"
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    disabled={!confirmClearChecked || clearingCrash}
                    onClick={() => void handleConfirmClearCrash()}
                    className="rounded-md bg-rose-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-rose-500 disabled:opacity-40"
                  >
                    {clearingCrash ? "Clearing…" : "Clear Crash Log"}
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
