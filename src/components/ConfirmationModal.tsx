import { useEffect, useState } from "react";
import { AlertTriangle, File, Folder, Recycle, X } from "lucide-react";
import type { StagedItem } from "../types/diskgate";
import { formatBytes } from "../lib/format";

interface ConfirmationModalProps {
  open: boolean;
  items: StagedItem[];
  executing: boolean;
  errorMessage: string | null;
  onCancel: () => void;
  onConfirmExecute: () => void;
}

export function ConfirmationModal({
  open,
  items,
  executing,
  errorMessage,
  onCancel,
  onConfirmExecute,
}: ConfirmationModalProps) {
  const [checked, setChecked] = useState(false);

  useEffect(() => {
    if (open) {
      setChecked(false);
    }
  }, [open]);

  if (!open) return null;

  const totalBytes = items.reduce((acc, item) => acc + item.size, 0);

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-xs"
      role="dialog"
      aria-modal="true"
      aria-labelledby="confirm-modal-title"
    >
      <div className="flex max-h-[85vh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl border border-zinc-700 bg-zinc-950 shadow-2xl">
        {/* Header */}
        <div className="flex items-center justify-between border-b border-zinc-800 bg-zinc-900/90 px-6 py-4">
          <div className="flex items-center gap-3">
            <div className="flex h-9 w-9 items-center justify-center rounded-lg bg-amber-500/15 ring-1 ring-amber-500/40">
              <AlertTriangle className="h-5 w-5 text-amber-400" />
            </div>
            <div>
              <h3
                id="confirm-modal-title"
                className="text-base font-semibold text-zinc-100"
              >
                Confirm Supervised Cleanup
              </h3>
              <p className="text-xs text-zinc-400">
                Target Action: Move to Windows Recycle Bin
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={onCancel}
            disabled={executing}
            className="rounded-lg p-1.5 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100 disabled:opacity-50"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 space-y-4 overflow-y-auto p-6">
          <div className="flex items-start gap-3 rounded-xl border border-emerald-500/30 bg-emerald-500/10 p-3.5">
            <Recycle className="mt-0.5 h-5 w-5 shrink-0 text-emerald-400" />
            <div className="text-xs leading-relaxed text-zinc-200">
              All items listed below will be{" "}
              <span className="font-semibold text-emerald-300">
                moved to the Windows Recycle Bin
              </span>{" "}
              (not permanently deleted) and verified by the DiskGate Safety
              Gate before removal.
            </div>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div className="rounded-lg border border-zinc-800 bg-zinc-900/60 px-4 py-2.5">
              <div className="text-xs text-zinc-400">Items to Move</div>
              <div className="mt-0.5 text-lg font-semibold text-zinc-100 tabular-nums">
                {items.length}
              </div>
            </div>
            <div className="rounded-lg border border-zinc-800 bg-zinc-900/60 px-4 py-2.5">
              <div className="text-xs text-zinc-400">Total Space to Free</div>
              <div className="mt-0.5 text-lg font-semibold text-amber-300 tabular-nums">
                {formatBytes(totalBytes)}
              </div>
            </div>
          </div>

          <div>
            <div className="mb-2 text-xs font-semibold uppercase tracking-wider text-zinc-400">
              Queued Paths ({items.length})
            </div>
            <div className="max-h-60 divide-y divide-zinc-800/80 overflow-y-auto rounded-xl border border-zinc-800 bg-zinc-900/40">
              {items.map((item) => (
                <div
                  key={item.path}
                  className="flex items-center justify-between gap-3 px-3.5 py-2"
                >
                  <div className="flex min-w-0 items-center gap-2">
                    {item.is_dir ? (
                      <Folder className="h-4 w-4 shrink-0 text-amber-400" />
                    ) : (
                      <File className="h-4 w-4 shrink-0 text-zinc-500" />
                    )}
                    <span className="truncate font-mono text-xs text-zinc-200">
                      {item.path}
                    </span>
                  </div>
                  <span className="shrink-0 font-mono text-xs text-zinc-400 tabular-nums">
                    {formatBytes(item.size)}
                  </span>
                </div>
              ))}
            </div>
          </div>

          {errorMessage && (
            <div className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-3.5 py-2.5 text-xs text-rose-200">
              {errorMessage}
            </div>
          )}

          <label className="flex cursor-pointer items-start gap-2.5 rounded-xl border border-zinc-800 bg-zinc-900/70 p-3.5 text-xs text-zinc-200">
            <input
              type="checkbox"
              checked={checked}
              disabled={executing}
              onChange={(e) => setChecked(e.target.checked)}
              className="mt-0.5 h-4 w-4 rounded border-zinc-600 bg-zinc-950 accent-emerald-500"
            />
            <span>
              I have reviewed every path above and confirm moving these{" "}
              <span className="font-semibold text-zinc-100">
                {items.length}
              </span>{" "}
              item(s) to the Recycle Bin.
            </span>
          </label>
        </div>

        {/* Footer */}
        <div className="flex items-center justify-end gap-2.5 border-t border-zinc-800 bg-zinc-900/80 px-6 py-4">
          <button
            type="button"
            onClick={onCancel}
            disabled={executing}
            className="rounded-lg border border-zinc-700 bg-zinc-900 px-4 py-2 text-sm font-medium text-zinc-300 transition-colors hover:bg-zinc-800 disabled:opacity-50"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={onConfirmExecute}
            disabled={!checked || executing || items.length === 0}
            className="inline-flex items-center gap-2 rounded-lg bg-emerald-600 px-4 py-2 text-sm font-semibold text-white transition-colors hover:bg-emerald-500 disabled:cursor-not-allowed disabled:opacity-40"
          >
            <Recycle className="h-4 w-4" />
            {executing
              ? "Moving to Recycle Bin…"
              : `Move ${items.length} Item(s) to Recycle Bin`}
          </button>
        </div>
      </div>
    </div>
  );
}
