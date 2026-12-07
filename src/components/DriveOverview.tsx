import { useState } from "react";
import type { DriveInfo } from "../types/diskgate";
import { formatBytes } from "../lib/format";

interface DriveOverviewProps {
  drives: DriveInfo[];
  loadingDrives: boolean;
  isScanning: boolean;
  onRefreshDrives: () => void;
  onScanPath: (path: string) => void;
  onPickFolder: () => Promise<void>;
}

export function DriveOverview({
  drives,
  loadingDrives,
  isScanning,
  onRefreshDrives,
  onScanPath,
  onPickFolder,
}: DriveOverviewProps) {
  const [customPath, setCustomPath] = useState("");

  const handleCustomSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = customPath.trim();
    if (trimmed) {
      onScanPath(trimmed);
    }
  };

  const totalCapacity = drives.reduce((acc, d) => acc + d.total_bytes, 0);
  const totalUsed = drives.reduce((acc, d) => acc + d.used_bytes, 0);
  const totalFree = drives.reduce((acc, d) => acc + d.available_bytes, 0);

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-baseline gap-4 text-xs text-zinc-400 tabular-nums">
          <span>
            Total{" "}
            <strong className="font-mono font-medium text-zinc-200">
              {formatBytes(totalCapacity)}
            </strong>
          </span>
          <span>
            Used{" "}
            <strong className="font-mono font-medium text-zinc-200">
              {formatBytes(totalUsed)}
            </strong>
          </span>
          <span>
            Free{" "}
            <strong className="font-mono font-medium text-zinc-200">
              {formatBytes(totalFree)}
            </strong>
          </span>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => void onPickFolder()}
            disabled={isScanning}
            className="rounded-md border border-zinc-700 bg-zinc-900 px-3 py-1.5 text-xs font-medium text-zinc-200 transition-colors hover:bg-zinc-800 disabled:opacity-50"
          >
            Browse Folder…
          </button>
          <button
            type="button"
            onClick={onRefreshDrives}
            disabled={loadingDrives}
            className="rounded-md border border-zinc-800 bg-zinc-900/60 px-3 py-1.5 text-xs font-medium text-zinc-300 transition-colors hover:bg-zinc-800 disabled:opacity-50"
          >
            {loadingDrives ? "Refreshing…" : "Refresh"}
          </button>
        </div>
      </div>

      <div className="divide-y divide-zinc-800/80 overflow-hidden rounded-lg border border-zinc-800/90 bg-zinc-900/30">
        {drives.map((drive) => {
          const pct = Math.min(100, Math.max(0, drive.usage_percent));
          return (
            <div
              key={drive.mount_point}
              className="flex flex-col gap-3 p-4 sm:flex-row sm:items-center sm:justify-between"
            >
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2.5">
                  <span className="rounded bg-zinc-800 px-1.5 py-0.5 font-mono text-xs font-medium text-zinc-100">
                    {drive.mount_point}
                  </span>
                  <span className="text-[13px] font-medium text-zinc-100">
                    {drive.name}
                  </span>
                  <span className="text-xs text-zinc-500">
                    {drive.file_system || "Unknown"} · {drive.disk_kind}
                    {drive.is_removable ? " · Removable" : ""}
                  </span>
                </div>

                <div className="mt-2.5 flex items-center gap-3">
                  <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-zinc-800">
                    <div
                      className={`h-full rounded-full ${
                        pct > 90 ? "bg-rose-500/80" : "bg-zinc-300"
                      }`}
                      style={{ width: `${pct}%` }}
                    />
                  </div>
                  <span className="w-44 text-right font-mono text-xs text-zinc-400 tabular-nums">
                    {formatBytes(drive.used_bytes)} /{" "}
                    {formatBytes(drive.total_bytes)} ({pct.toFixed(0)}%)
                  </span>
                </div>
              </div>

              <button
                type="button"
                onClick={() => onScanPath(drive.mount_point)}
                disabled={isScanning}
                className="shrink-0 rounded-md bg-zinc-100 px-3.5 py-1.5 text-xs font-semibold text-zinc-950 transition-colors hover:bg-white disabled:opacity-40"
              >
                Scan
              </button>
            </div>
          );
        })}
      </div>

      <form
        onSubmit={handleCustomSubmit}
        className="flex items-center gap-2 rounded-lg border border-zinc-800/90 bg-zinc-900/30 p-3"
      >
        <input
          type="text"
          value={customPath}
          onChange={(e) => setCustomPath(e.target.value)}
          placeholder="Enter folder or drive path to scan (e.g. D:\Projects)"
          className="flex-1 rounded-md border border-zinc-800 bg-[#0b0b0d] px-3 py-1.5 font-mono text-xs text-zinc-100 placeholder:text-zinc-600 focus:border-zinc-600 focus:outline-none"
        />
        <button
          type="submit"
          disabled={isScanning || !customPath.trim()}
          className="rounded-md border border-zinc-700 bg-zinc-800 px-3.5 py-1.5 text-xs font-medium text-zinc-100 transition-colors hover:bg-zinc-700 disabled:opacity-40"
        >
          Scan Path
        </button>
      </form>
    </div>
  );
}
