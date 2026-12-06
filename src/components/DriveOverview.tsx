import { useState } from "react";
import {
  FolderOpen,
  HardDrive,
  Play,
  RefreshCw,
  ShieldCheck,
} from "lucide-react";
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
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h2 className="text-xl font-semibold tracking-tight text-zinc-100">
            Drive Overview
          </h2>
          <p className="mt-0.5 text-sm text-zinc-400">
            Select a volume or folder to run a strictly read-only parallel disk
            scan.
          </p>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => void onPickFolder()}
            disabled={isScanning}
            className="inline-flex items-center gap-2 rounded-lg border border-zinc-700 bg-zinc-900 px-3.5 py-2 text-sm font-medium text-zinc-200 transition-colors hover:bg-zinc-800 disabled:opacity-50"
          >
            <FolderOpen className="h-4 w-4 text-emerald-400" />
            Scan Custom Folder
          </button>
          <button
            type="button"
            onClick={onRefreshDrives}
            disabled={loadingDrives}
            className="inline-flex items-center gap-2 rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-2 text-sm font-medium text-zinc-300 transition-colors hover:bg-zinc-800 disabled:opacity-50"
          >
            <RefreshCw
              className={`h-4 w-4 ${loadingDrives ? "animate-spin" : ""}`}
            />
            Refresh
          </button>
        </div>
      </div>

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        <div className="rounded-xl border border-zinc-800/80 bg-zinc-900/50 p-4">
          <div className="text-xs font-medium text-zinc-400">
            Total Detected Capacity
          </div>
          <div className="mt-1 text-2xl font-semibold text-zinc-100 tabular-nums">
            {formatBytes(totalCapacity)}
          </div>
        </div>
        <div className="rounded-xl border border-zinc-800/80 bg-zinc-900/50 p-4">
          <div className="text-xs font-medium text-zinc-400">Used Space</div>
          <div className="mt-1 text-2xl font-semibold text-amber-300 tabular-nums">
            {formatBytes(totalUsed)}
          </div>
        </div>
        <div className="rounded-xl border border-zinc-800/80 bg-zinc-900/50 p-4">
          <div className="text-xs font-medium text-zinc-400">
            Available Free Space
          </div>
          <div className="mt-1 text-2xl font-semibold text-emerald-400 tabular-nums">
            {formatBytes(totalFree)}
          </div>
        </div>
      </div>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        {drives.map((drive) => {
          const pct = Math.min(100, Math.max(0, drive.usage_percent));
          const barColor =
            pct > 90
              ? "bg-rose-500"
              : pct > 75
              ? "bg-amber-500"
              : "bg-emerald-500";

          return (
            <div
              key={drive.mount_point}
              className="flex flex-col justify-between rounded-xl border border-zinc-800 bg-zinc-900/60 p-5 transition-colors hover:border-zinc-700"
            >
              <div>
                <div className="flex items-start justify-between gap-3">
                  <div className="flex items-center gap-3">
                    <div className="flex h-10 w-10 items-center justify-center rounded-lg bg-zinc-800 text-zinc-200">
                      <HardDrive className="h-5 w-5 text-emerald-400" />
                    </div>
                    <div>
                      <div className="flex items-center gap-2">
                        <h3 className="font-semibold text-zinc-100">
                          {drive.name}
                        </h3>
                        <span className="rounded bg-zinc-800 px-1.5 py-0.5 font-mono text-xs text-zinc-300">
                          {drive.mount_point}
                        </span>
                      </div>
                      <div className="mt-0.5 flex items-center gap-2 text-xs text-zinc-400">
                        <span>{drive.file_system || "Unknown FS"}</span>
                        <span>•</span>
                        <span>{drive.disk_kind}</span>
                        {drive.is_removable && (
                          <>
                            <span>•</span>
                            <span className="text-sky-400">Removable</span>
                          </>
                        )}
                      </div>
                    </div>
                  </div>

                  <button
                    type="button"
                    onClick={() => onScanPath(drive.mount_point)}
                    disabled={isScanning}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-semibold text-white transition-colors hover:bg-emerald-500 disabled:opacity-50"
                  >
                    <Play className="h-3.5 w-3.5" />
                    Scan Drive
                  </button>
                </div>

                <div className="mt-4">
                  <div className="mb-1.5 flex items-center justify-between text-xs">
                    <span className="text-zinc-300 tabular-nums">
                      {formatBytes(drive.used_bytes)} used of{" "}
                      {formatBytes(drive.total_bytes)}
                    </span>
                    <span className="font-semibold text-zinc-200 tabular-nums">
                      {pct.toFixed(1)}%
                    </span>
                  </div>
                  <div className="h-2.5 w-full overflow-hidden rounded-full bg-zinc-800">
                    <div
                      className={`h-full rounded-full transition-all ${barColor}`}
                      style={{ width: `${pct}%` }}
                    />
                  </div>
                  <div className="mt-1.5 text-xs text-zinc-400 tabular-nums">
                    {formatBytes(drive.available_bytes)} free
                  </div>
                </div>
              </div>
            </div>
          );
        })}
      </div>

      <form
        onSubmit={handleCustomSubmit}
        className="rounded-xl border border-zinc-800/80 bg-zinc-900/40 p-4"
      >
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
          <div className="flex-1">
            <label
              htmlFor="custom-scan-path"
              className="block text-xs font-medium text-zinc-400"
            >
              Or enter a specific directory path to scan (read-only)
            </label>
            <input
              id="custom-scan-path"
              type="text"
              value={customPath}
              onChange={(e) => setCustomPath(e.target.value)}
              placeholder="e.g. C:\Users\YourName\Projects or D:\Builds"
              className="mt-1.5 w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 font-mono text-sm text-zinc-100 placeholder:text-zinc-600 focus:border-emerald-500 focus:outline-none"
            />
          </div>
          <button
            type="submit"
            disabled={isScanning || !customPath.trim()}
            className="mt-2 inline-flex items-center justify-center gap-2 rounded-lg bg-zinc-800 px-4 py-2 text-sm font-medium text-zinc-100 transition-colors hover:bg-zinc-700 disabled:opacity-50 sm:mt-5"
          >
            <Play className="h-4 w-4 text-emerald-400" />
            Scan Path
          </button>
        </div>
      </form>

      <div className="flex items-start gap-3 rounded-xl border border-emerald-500/20 bg-emerald-500/5 p-4 text-xs text-zinc-300">
        <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-emerald-400" />
        <p className="leading-relaxed">
          DiskGate scans are strictly read-only. To clean any file or folder,
          stage it into the{" "}
          <span className="font-semibold text-zinc-100">Review Queue</span> and
          approve it inside the{" "}
          <span className="font-semibold text-zinc-100">
            Confirmation Modal
          </span>
          . Approved deletions are moved to the OS Recycle Bin and recorded in
          the local JSONL Audit Log.
        </p>
      </div>
    </div>
  );
}
