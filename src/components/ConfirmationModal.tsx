import { useEffect, useState } from "react";
import { File, Folder, X } from "lucide-react";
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
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="confirm-modal-title"
    >
      <div className="flex max-h-[85vh] w-full max-w-2xl flex-col overflow-hidden rounded-xl border border-zinc-700 bg-[#111113] shadow-2xl">
        <div className="flex items-center justify-between border-b border-zinc-800 px-5 py-3.5">
          <div>
            <h3
              id="confirm-modal-title"
              className="text-sm font-semibold text-zinc-100"
            >
              Confirm Move to Recycle Bin
            </h3>
            <p className="text-xs text-zinc-400 tabular-nums">
              {items.length} item(s) · {formatBytes(totalBytes)}
            </p>
          </div>

          <button
            type="button"
            onClick={onCancel}
            disabled={executing}
            className="rounded p-1 text-zinc-500 hover:bg-zinc-800 hover:text-zinc-200 disabled:opacity-40"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="flex-1 space-y-3.5 overflow-y-auto p-5">
          <p className="text-xs text-zinc-300">
            All paths below will be moved to the{" "}
            <strong className="text-zinc-100">Windows Recycle Bin</strong>{" "}
            (not permanently deleted) after Safety Gate verification.
          </p>

          <div className="max-h-60 divide-y divide-zinc-800/80 overflow-y-auto rounded-lg border border-zinc-800 bg-[#0b0b0d]">
            {items.map((item) => (
              <div
                key={item.path}
                className="flex items-center justify-between gap-3 px-3 py-1.5 text-xs"
              >
                <div className="flex min-w-0 items-center gap-2">
                  {item.is_dir ? (
                    <Folder className="h-3.5 w-3.5 shrink-0 text-zinc-400" />
                  ) : (
                    <File className="h-3.5 w-3.5 shrink-0 text-zinc-600" />
                  )}
                  <span className="truncate font-mono text-zinc-200">
                    {item.path}
                  </span>
                </div>
                <span className="shrink-0 font-mono text-zinc-400 tabular-nums">
                  {formatBytes(item.size)}
                </span>
              </div>
            ))}
          </div>

          {errorMessage && (
            <div className="rounded border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-200">
              {errorMessage}
            </div>
          )}

          <label className="flex cursor-pointer items-start gap-2.5 rounded-lg border border-zinc-800 bg-[#0b0b0d] p-3 text-xs text-zinc-300">
            <input
              type="checkbox"
              checked={checked}
              disabled={executing}
              onChange={(e) => setChecked(e.target.checked)}
              className="mt-0.5 h-3.5 w-3.5 accent-zinc-200"
            />
            <span>
              I have reviewed every path above and confirm moving{" "}
              <strong className="text-zinc-100">{items.length}</strong> item(s)
              to the Recycle Bin.
            </span>
          </label>
        </div>

        <div className="flex items-center justify-end gap-2 border-t border-zinc-800 px-5 py-3.5">
          <button
            type="button"
            onClick={onCancel}
            disabled={executing}
            className="rounded-md border border-zinc-700 bg-zinc-900 px-3.5 py-1.5 text-xs font-medium text-zinc-300 hover:bg-zinc-800 disabled:opacity-40"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={onConfirmExecute}
            disabled={!checked || executing || items.length === 0}
            className="rounded-md bg-zinc-100 px-3.5 py-1.5 text-xs font-semibold text-zinc-950 hover:bg-white disabled:opacity-40"
          >
            {executing
              ? "Moving…"
              : `Move ${items.length} Item(s) to Recycle Bin`}
          </button>
        </div>
      </div>
    </div>
  );
}
