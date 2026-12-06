import {
  CheckCircle2,
  ExternalLink,
  File,
  Folder,
  Recycle,
  ShieldAlert,
  Trash2,
  X,
} from "lucide-react";
import type { CleanupReport, StagedItem } from "../types/diskgate";
import { formatBytes } from "../lib/format";
import { revealInExplorer } from "../lib/tauri";

interface ReviewQueueProps {
  items: StagedItem[];
  lastReport: CleanupReport | null;
  onRemoveItem: (path: string) => void;
  onClearQueue: () => void;
  onOpenConfirmModal: () => void;
  onGoToAuditLog: () => void;
}

export function ReviewQueue({
  items,
  lastReport,
  onRemoveItem,
  onClearQueue,
  onOpenConfirmModal,
  onGoToAuditLog,
}: ReviewQueueProps) {
  const totalBytes = items.reduce((acc, item) => acc + item.size, 0);

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h2 className="text-xl font-semibold tracking-tight text-zinc-100">
            Review Queue (Staging)
          </h2>
          <p className="mt-0.5 text-sm text-zinc-400">
            Inspect every staged path before opening the mandatory confirmation
            dialog. Nothing is deleted until you confirm.
          </p>
        </div>

        <div className="flex items-center gap-2">
          {items.length > 0 && (
            <>
              <button
                type="button"
                onClick={onClearQueue}
                className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-2 text-sm font-medium text-zinc-300 transition-colors hover:bg-zinc-800"
              >
                <Trash2 className="h-4 w-4 text-zinc-400" />
                Clear Queue
              </button>
              <button
                type="button"
                onClick={onOpenConfirmModal}
                className="inline-flex items-center gap-2 rounded-lg bg-amber-500 px-4 py-2 text-sm font-semibold text-zinc-950 transition-colors hover:bg-amber-400"
              >
                <Recycle className="h-4 w-4" />
                Review &amp; Confirm Cleanup…
              </button>
            </>
          )}
        </div>
      </div>

      {/* Recycle Bin Notice */}
      <div className="flex items-start gap-3 rounded-xl border border-emerald-500/25 bg-emerald-500/5 p-4">
        <Recycle className="mt-0.5 h-5 w-5 shrink-0 text-emerald-400" />
        <div className="text-xs leading-relaxed text-zinc-300">
          <span className="font-semibold text-emerald-300">
            Soft Delete Default:
          </span>{" "}
          Approved items are moved to the{" "}
          <span className="font-semibold text-zinc-100">
            Windows Recycle Bin
          </span>{" "}
          (not permanently unlinked) and validated against the Rust Protected
          Path Denylist before execution.
        </div>
      </div>

      {/* Latest Report Banner */}
      {lastReport && (
        <div className="rounded-xl border border-zinc-700 bg-zinc-900/80 p-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2.5">
              <CheckCircle2 className="h-5 w-5 text-emerald-400" />
              <div>
                <div className="text-sm font-semibold text-zinc-100">
                  Cleanup Plan Executed ({lastReport.plan_id})
                </div>
                <div className="mt-0.5 text-xs text-zinc-400 tabular-nums">
                  {lastReport.succeeded} moved to Recycle Bin ·{" "}
                  {lastReport.blocked} blocked by Safety Gate ·{" "}
                  {lastReport.failed} failed ·{" "}
                  <span className="font-semibold text-emerald-400">
                    {formatBytes(lastReport.bytes_freed)} freed
                  </span>
                </div>
              </div>
            </div>
            <button
              type="button"
              onClick={onGoToAuditLog}
              className="rounded-lg border border-zinc-700 bg-zinc-800 px-3 py-1.5 text-xs font-medium text-zinc-200 hover:bg-zinc-700"
            >
              View in Audit Log
            </button>
          </div>
          {lastReport.outcomes.some((o) => o.error) && (
            <div className="mt-3 space-y-1 border-t border-zinc-800 pt-2.5">
              {lastReport.outcomes
                .filter((o) => o.error)
                .map((o) => (
                  <div
                    key={o.path}
                    className="flex items-start gap-2 text-xs text-rose-300"
                  >
                    <ShieldAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                    <span>
                      <span className="font-mono">{o.path}</span>: {o.error}
                    </span>
                  </div>
                ))}
            </div>
          )}
        </div>
      )}

      {/* Summary & Table */}
      {items.length > 0 ? (
        <div className="overflow-hidden rounded-xl border border-zinc-800 bg-zinc-900/40">
          <div className="flex items-center justify-between border-b border-zinc-800 bg-zinc-900/80 px-4 py-3 text-xs">
            <span className="font-medium text-zinc-300">
              Staged Items:{" "}
              <span className="font-semibold text-zinc-100 tabular-nums">
                {items.length}
              </span>
            </span>
            <span className="font-medium text-zinc-300">
              Total Estimated Space to Free:{" "}
              <span className="font-mono font-semibold text-amber-300 tabular-nums">
                {formatBytes(totalBytes)}
              </span>
            </span>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-left text-sm">
              <thead>
                <tr className="border-b border-zinc-800/80 bg-zinc-950/60 text-xs font-medium text-zinc-400">
                  <th className="px-4 py-2.5">Exact Full Path</th>
                  <th className="w-24 px-3 py-2.5">Type</th>
                  <th className="w-28 px-3 py-2.5 text-right">Size</th>
                  <th className="w-36 px-3 py-2.5">Source</th>
                  <th className="w-16 px-3 py-2.5 text-center">Remove</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-zinc-800/60">
                {items.map((item) => (
                  <tr
                    key={item.path}
                    className="transition-colors hover:bg-zinc-800/40"
                  >
                    <td className="px-4 py-2.5">
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex min-w-0 items-center gap-2">
                          {item.is_dir ? (
                            <Folder className="h-4 w-4 shrink-0 text-amber-400" />
                          ) : (
                            <File className="h-4 w-4 shrink-0 text-zinc-500" />
                          )}
                          <span className="font-mono text-xs text-zinc-100 break-all">
                            {item.path}
                          </span>
                        </div>
                        <button
                          type="button"
                          title="Reveal in File Explorer"
                          onClick={() => void revealInExplorer(item.path)}
                          className="shrink-0 rounded p-1 text-zinc-500 transition-colors hover:bg-zinc-800 hover:text-zinc-200"
                        >
                          <ExternalLink className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    </td>
                    <td className="px-3 py-2.5 text-xs text-zinc-400">
                      {item.is_dir ? "Folder" : "File"}
                    </td>
                    <td className="px-3 py-2.5 text-right font-mono text-xs font-semibold text-zinc-200 tabular-nums">
                      {formatBytes(item.size)}
                    </td>
                    <td className="px-3 py-2.5 text-xs text-zinc-400">
                      {item.source}
                    </td>
                    <td className="px-3 py-2.5 text-center">
                      <button
                        type="button"
                        onClick={() => onRemoveItem(item.path)}
                        title="Unstage item"
                        className="rounded p-1 text-zinc-400 transition-colors hover:bg-zinc-800 hover:text-zinc-100"
                      >
                        <X className="h-4 w-4" />
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      ) : (
        <div className="flex flex-col items-center justify-center rounded-xl border border-dashed border-zinc-800 bg-zinc-900/20 px-6 py-16 text-center">
          <Recycle className="h-10 w-10 text-zinc-600" />
          <h3 className="mt-3 text-base font-medium text-zinc-200">
            Review Queue is empty
          </h3>
          <p className="mt-1 max-w-md text-sm text-zinc-400">
            Check files or folders in Storage Explorer to stage them here for
            supervised review.
          </p>
        </div>
      )}
    </div>
  );
}
