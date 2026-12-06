import { CheckCircle2, History, RefreshCw, ShieldAlert, XCircle } from "lucide-react";
import type { AuditLogEntry } from "../types/diskgate";
import { formatBytes, formatIsoTimestamp } from "../lib/format";

interface AuditLogProps {
  entries: AuditLogEntry[];
  logPath: string;
  loading: boolean;
  onRefresh: () => void;
}

export function AuditLog({
  entries,
  logPath,
  loading,
  onRefresh,
}: AuditLogProps) {
  const renderStatus = (status: string) => {
    if (status === "moved_to_recycle_bin") {
      return (
        <span className="inline-flex items-center gap-1 rounded bg-emerald-500/15 px-2 py-0.5 text-xs font-medium text-emerald-300">
          <CheckCircle2 className="h-3.5 w-3.5" />
          Moved to Recycle Bin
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
            Read-only history of every supervised cleanup action and safety
            block.
          </p>
          {logPath && (
            <p className="mt-1 font-mono text-[11px] text-zinc-500">
              Log file: {logPath}
            </p>
          )}
        </div>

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

      {entries.length > 0 ? (
        <div className="overflow-hidden rounded-xl border border-zinc-800 bg-zinc-900/40">
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-left text-sm">
              <thead>
                <tr className="border-b border-zinc-800/80 bg-zinc-950/60 text-xs font-medium text-zinc-400">
                  <th className="w-44 px-3.5 py-2.5">Timestamp</th>
                  <th className="w-44 px-3.5 py-2.5">Status</th>
                  <th className="w-24 px-3.5 py-2.5 text-right">Size</th>
                  <th className="px-3.5 py-2.5">Path &amp; Details</th>
                  <th className="w-32 px-3.5 py-2.5">Source</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-zinc-800/60">
                {entries.map((entry) => (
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
            No audit entries recorded yet
          </h3>
          <p className="mt-1 max-w-md text-sm text-zinc-400">
            Completed or blocked supervised cleanup actions will appear here.
          </p>
        </div>
      )}
    </div>
  );
}
