import { useState } from "react";
import { ExternalLink, File, Folder, X } from "lucide-react";
import type {
  CleanupItemOutcome,
  CleanupReport,
  StagedItem,
} from "../types/diskgate";
import { formatBytes } from "../lib/format";
import { extractErrorMessage, revealInExplorer } from "../lib/tauri";

interface ReviewQueueProps {
  items: StagedItem[];
  lastReport: CleanupReport | null;
  onRemoveItem: (path: string) => void;
  onClearQueue: () => void;
  onOpenConfirmModal: () => void;
  onRetryFailedForceDelete: (outcomes: CleanupItemOutcome[]) => void;
  onRetryBlockedGitOverride: (outcomes: CleanupItemOutcome[]) => void;
  onGoToAuditLog: () => void;
}

export function ReviewQueue({
  items,
  lastReport,
  onRemoveItem,
  onClearQueue,
  onOpenConfirmModal,
  onRetryFailedForceDelete,
  onRetryBlockedGitOverride,
  onGoToAuditLog,
}: ReviewQueueProps) {
  const [error, setError] = useState<string | null>(null);
  const totalBytes = items.reduce((acc, item) => acc + item.size, 0);
  const retryableFailures = (lastReport?.outcomes ?? []).filter(
    (o) => o.status === "failed" && o.failure_code !== "path_not_found"
  );
  const gitBlockedOutcomes = (lastReport?.outcomes ?? []).filter(
    (o) =>
      o.status === "blocked" &&
      (o.failure_code === "git_protected" ||
        Boolean(o.error?.includes("Directory contains a .git repository")))
  );

  const handleReveal = async (targetPath: string) => {
    setError(null);
    try {
      await revealInExplorer(targetPath);
    } catch (err) {
      setError(extractErrorMessage(err));
    }
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-zinc-800/90 bg-zinc-900/30 p-3">
        <div className="text-xs text-zinc-400">
          Staged items are moved to the{" "}
          <strong className="font-medium text-zinc-200">
            Windows Recycle Bin
          </strong>{" "}
          after explicit confirmation.
        </div>

        {items.length > 0 && (
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onClearQueue}
              className="h-9 rounded-md border border-zinc-700 bg-zinc-900 px-3.5 text-[13px] font-medium text-zinc-300 hover:bg-zinc-800"
            >
              Clear
            </button>
            <button
              type="button"
              onClick={onOpenConfirmModal}
              className="h-9 rounded-md bg-rose-600 px-4 text-[13px] font-semibold text-white hover:bg-rose-500"
            >
              Delete {items.length} Item(s)…
            </button>
          </div>
        )}
      </div>

      {error && (
        <div className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-3.5 py-2.5 text-xs text-rose-200">
          {error}
        </div>
      )}

      {lastReport && (
        <div className="rounded-lg border border-zinc-700 bg-zinc-900/60 p-3.5 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="text-zinc-200 tabular-nums">
              <strong>{lastReport.plan_id}:</strong> {lastReport.succeeded}{" "}
              succeeded · {lastReport.blocked} blocked · {lastReport.failed}{" "}
              failed ·{" "}
              <span className="font-mono">
                {formatBytes(lastReport.bytes_freed)}
              </span>{" "}
              freed
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {gitBlockedOutcomes.length > 0 && (
                <button
                  type="button"
                  onClick={() => onRetryBlockedGitOverride(gitBlockedOutcomes)}
                  className="rounded border border-amber-500/40 bg-amber-500/15 px-3 py-1 text-xs font-semibold text-amber-200 hover:bg-amber-500/25"
                >
                  Override &amp; Retry {gitBlockedOutcomes.length} .git Item(s)…
                </button>
              )}
              {retryableFailures.length > 0 && (
                <button
                  type="button"
                  onClick={() => onRetryFailedForceDelete(retryableFailures)}
                  className="rounded border border-rose-500/50 bg-rose-600 px-3 py-1 text-xs font-semibold text-white hover:bg-rose-500"
                >
                  Retry {retryableFailures.length} Failed with Force Delete…
                </button>
              )}
              <button
                type="button"
                onClick={onGoToAuditLog}
                className="rounded border border-zinc-700 bg-zinc-800 px-2.5 py-1 text-xs text-zinc-200 hover:bg-zinc-700"
              >
                View Audit Log
              </button>
            </div>
          </div>
          {lastReport.outcomes.some((o) => o.error) && (
            <div className="mt-2 max-h-56 space-y-1 overflow-y-auto border-t border-zinc-800 pt-2 text-rose-300">
              {lastReport.outcomes
                .filter((o) => o.error)
                .map((o) => (
                  <div key={o.path}>
                    <span className="font-mono">{o.path}</span>: {o.error}
                  </div>
                ))}
            </div>
          )}
        </div>
      )}

      {items.length > 0 ? (
        <div className="overflow-hidden rounded-lg border border-zinc-800/90 bg-zinc-900/20">
          <div className="flex items-center justify-between border-b border-zinc-800/90 bg-[#111113] px-3.5 py-2 text-xs text-zinc-400 tabular-nums">
            <span>{items.length} item(s) staged</span>
            <span className="font-mono text-zinc-200">
              {formatBytes(totalBytes)}
            </span>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-left text-[13px]">
              <thead>
                <tr className="border-b border-zinc-800/90 bg-[#0b0b0d] text-[11px] font-medium text-zinc-500">
                  <th className="px-3.5 py-2">Path</th>
                  <th className="w-20 px-3 py-2">Type</th>
                  <th className="w-24 px-3 py-2 text-right">Size</th>
                  <th className="w-36 px-3 py-2">Source</th>
                  <th className="w-20 px-3 py-2 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-zinc-800/60">
                {items.map((item) => (
                  <tr key={item.path} className="hover:bg-zinc-800/35">
                    <td className="px-3.5 py-1.5">
                      <div className="flex items-center gap-2">
                        {item.is_dir ? (
                          <Folder className="h-3.5 w-3.5 shrink-0 text-zinc-400" />
                        ) : (
                          <File className="h-3.5 w-3.5 shrink-0 text-zinc-600" />
                        )}
                        <span className="break-all font-mono text-xs text-zinc-200">
                          {item.path}
                        </span>
                        {item.is_git_repo && (
                          <span className="shrink-0 rounded border border-amber-500/30 bg-amber-500/10 px-1.5 py-0.5 text-[10px] font-medium text-amber-300">
                            Git
                          </span>
                        )}
                      </div>
                    </td>
                    <td className="px-3 py-1.5 text-xs text-zinc-400">
                      {item.is_dir ? "Folder" : "File"}
                    </td>
                    <td className="px-3 py-1.5 text-right font-mono text-xs text-zinc-200 tabular-nums">
                      {formatBytes(item.size)}
                    </td>
                    <td className="px-3 py-1.5 text-xs text-zinc-500">
                      {item.source}
                    </td>
                    <td className="px-3 py-1.5 text-right">
                      <div className="inline-flex items-center gap-1">
                        <button
                          type="button"
                          title="Open in File Explorer"
                          onClick={() => void handleReveal(item.path)}
                          className="rounded p-1.5 text-zinc-500 hover:bg-zinc-800 hover:text-zinc-200"
                        >
                          <ExternalLink className="h-4 w-4" />
                        </button>
                        <button
                          type="button"
                          onClick={() => onRemoveItem(item.path)}
                          title="Remove from queue"
                          className="rounded p-1.5 text-zinc-500 hover:bg-zinc-800 hover:text-zinc-200"
                        >
                          <X className="h-4 w-4" />
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      ) : (
        <div className="rounded-lg border border-zinc-800/80 bg-zinc-900/20 px-6 py-14 text-center text-xs text-zinc-500">
          Review Queue is empty. Check items in Explorer, Packages &amp; Cache,
          Duplicates, or Applications to stage them.
        </div>
      )}
    </div>
  );
}
