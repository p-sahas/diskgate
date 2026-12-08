import { useMemo, useState } from "react";
import type { AuditLogEntry } from "../types/diskgate";
import { formatBytes, formatIsoTimestamp } from "../lib/format";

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
  const [categoryFilter, setCategoryFilter] = useState<string>("all");
  const [statusFilter, setStatusFilter] = useState<string>("all");
  const [search, setSearch] = useState<string>("");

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

      if (statusFilter === "succeeded" && !SUCCESS_STATUSES.has(entry.status)) {
        return false;
      }
      if (statusFilter === "blocked" && entry.status !== "blocked") {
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
    </div>
  );
}
