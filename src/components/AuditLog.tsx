import { useMemo, useState } from "react";
import {
  CheckCircle2,
  Download,
  History,
  RefreshCw,
  Search,
  ShieldAlert,
  XCircle,
} from "lucide-react";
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
  "trimmed_working_set",
  "terminated",
  "cleared_standby_list",
  "launched_interactive",
]);

function formatStatusLabel(status: string): string {
  switch (status) {
    case "moved_to_recycle_bin":
      return "Moved to Recycle Bin";
    case "trimmed_working_set":
      return "Trimmed Working Set";
    case "terminated":
      return "Process Terminated";
    case "cleared_standby_list":
      return "Cleared Standby List";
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
      if (categoryFilter === "cleanup" && entry.action !== "recycle_bin") {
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
        entry.action !== "launch_uninstaller"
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
    const json = JSON.stringify(filteredEntries, null, 2);
    downloadBlob(json, "application/json", "diskgate-audit-log.json");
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
    downloadBlob([header, ...rows].join("\r\n"), "text/csv;charset=utf-8", "diskgate-audit-log.csv");
  };

  const renderStatus = (status: string) => {
    if (SUCCESS_STATUSES.has(status)) {
      return (
        <span className="inline-flex items-center gap-1 rounded bg-emerald-500/15 px-2 py-0.5 text-xs font-medium text-emerald-300">
          <CheckCircle2 className="h-3.5 w-3.5" />
          {formatStatusLabel(status)}
        </span>
      );
    }
    if (status === "blocked") {
      return (
        <span className="inline-flex items-center gap-1 rounded bg-amber-500/15 px-2 py-0.5 text-xs font-medium text-amber-300">
          <ShieldAlert className="h-3.5 w-3.5" />
          Blocked
        </span>
      );
    }
    return (
      <span className="inline-flex items-center gap-1 rounded bg-rose-500/15 px-2 py-0.5 text-xs font-medium text-rose-300">
        <XCircle className="h-3.5 w-3.5" />
        Failed
      </span>
    );
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h2 className="text-xl font-semibold tracking-tight text-zinc-100">
            Audit Log
          </h2>
          <p className="mt-0.5 text-sm text-zinc-400">
            Read-only history of every supervised cleanup, uninstaller launch,
            and memory action.
          </p>
          {logPath && (
            <p className="mt-1 font-mono text-[11px] text-zinc-500">
              Log file: {logPath}
            </p>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={handleExportCsv}
            disabled={filteredEntries.length === 0}
            className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-2 text-xs font-medium text-zinc-200 hover:bg-zinc-800 disabled:opacity-40"
          >
            <Download className="h-3.5 w-3.5 text-emerald-400" />
            Export CSV
          </button>
          <button
            type="button"
            onClick={handleExportJson}
            disabled={filteredEntries.length === 0}
            className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-2 text-xs font-medium text-zinc-200 hover:bg-zinc-800 disabled:opacity-40"
          >
            <Download className="h-3.5 w-3.5 text-sky-400" />
            Export JSON
          </button>
          <button
            type="button"
            onClick={onRefresh}
            disabled={loading}
            className="inline-flex items-center gap-2 rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-2 text-sm font-medium text-zinc-300 transition-colors hover:bg-zinc-800 disabled:opacity-50"
          >
            <RefreshCw className={`h-4 w-4 ${loading ? "animate-spin" : ""}`} />
            Refresh
          </button>
        </div>
      </div>

      {/* Filters Bar */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-zinc-800 bg-zinc-900/60 p-3">
        <div className="relative min-w-[220px] flex-1">
          <Search className="pointer-events-none absolute left-3 top-2.5 h-4 w-4 text-zinc-500" />
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search path, action, error, or source…"
            className="w-full rounded-lg border border-zinc-800 bg-zinc-950 py-1.5 pl-9 pr-3 text-sm text-zinc-100 placeholder:text-zinc-500 focus:border-emerald-500 focus:outline-none"
          />
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <select
            value={categoryFilter}
            onChange={(e) => setCategoryFilter(e.target.value)}
            className="rounded-lg border border-zinc-700 bg-zinc-950 px-2.5 py-1.5 text-xs text-zinc-200 focus:border-emerald-500 focus:outline-none"
          >
            <option value="all">All Actions</option>
            <option value="cleanup">File Cleanup</option>
            <option value="memory">Memory (RAM)</option>
            <option value="apps">App Uninstaller</option>
          </select>

          <select
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value)}
            className="rounded-lg border border-zinc-700 bg-zinc-950 px-2.5 py-1.5 text-xs text-zinc-200 focus:border-emerald-500 focus:outline-none"
          >
            <option value="all">All Statuses</option>
            <option value="succeeded">Succeeded</option>
            <option value="blocked">Blocked</option>
            <option value="failed">Failed</option>
          </select>
        </div>
      </div>

      {filteredEntries.length > 0 ? (
        <div className="overflow-hidden rounded-xl border border-zinc-800 bg-zinc-900/40">
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-left text-sm">
              <thead>
                <tr className="border-b border-zinc-800/80 bg-zinc-950/60 text-xs font-medium text-zinc-400">
                  <th className="w-44 px-3.5 py-2.5">Timestamp</th>
                  <th className="w-48 px-3.5 py-2.5">Status</th>
                  <th className="w-24 px-3.5 py-2.5 text-right">Size</th>
                  <th className="px-3.5 py-2.5">Target &amp; Details</th>
                  <th className="w-36 px-3.5 py-2.5">Source</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-zinc-800/60">
                {filteredEntries.map((entry) => (
                  <tr
                    key={entry.id}
                    className="transition-colors hover:bg-zinc-800/30"
                  >
                    <td className="px-3.5 py-2.5 text-xs text-zinc-400 tabular-nums">
                      {formatIsoTimestamp(entry.timestamp)}
                    </td>
                    <td className="px-3.5 py-2.5">
                      {renderStatus(entry.status)}
                    </td>
                    <td className="px-3.5 py-2.5 text-right font-mono text-xs text-zinc-200 tabular-nums">
                      {formatBytes(entry.size_bytes)}
                    </td>
                    <td className="px-3.5 py-2.5">
                      <div className="font-mono text-xs text-zinc-200 break-all">
                        {entry.path}
                      </div>
                      {entry.error && (
                        <div className="mt-0.5 text-[11px] text-rose-300">
                          {entry.error}
                        </div>
                      )}
                    </td>
                    <td className="px-3.5 py-2.5 text-xs text-zinc-400">
                      {entry.source}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      ) : (
        <div className="flex flex-col items-center justify-center rounded-xl border border-dashed border-zinc-800 bg-zinc-900/20 px-6 py-16 text-center">
          <History className="h-10 w-10 text-zinc-600" />
          <h3 className="mt-3 text-base font-medium text-zinc-200">
            {entries.length === 0
              ? "No audit entries recorded yet"
              : "No audit entries match your filters"}
          </h3>
          <p className="mt-1 max-w-md text-sm text-zinc-400">
            {entries.length === 0
              ? "Completed or blocked supervised cleanup, uninstaller, and memory actions will appear here."
              : "Try clearing the search query or changing the action/status filter."}
          </p>
        </div>
      )}
    </div>
  );
}
