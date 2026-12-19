import { useState } from "react";
import type { NavTab, UpdateCheckResult } from "../types/diskgate";
import { formatBytes } from "../lib/format";
import { openExternalUrl } from "../lib/tauri";
import { checkForUpdates } from "../lib/updates";

interface SidebarProps {
  activeTab: NavTab;
  onSelectTab: (tab: NavTab) => void;
  stagedCount: number;
  stagedBytes: number;
  isScanning: boolean;
  appVersion: string;
  isElevated: boolean;
}

interface NavGroup {
  heading: string;
  items: Array<{
    id: NavTab;
    label: string;
    badge?: string;
  }>;
}

export function Sidebar({
  activeTab,
  onSelectTab,
  stagedCount,
  stagedBytes,
  isScanning,
  appVersion,
  isElevated,
}: SidebarProps) {
  const groups: NavGroup[] = [
    {
      heading: "Storage",
      items: [
        { id: "overview", label: "Drives" },
        { id: "explorer", label: "Explorer" },
        { id: "cleanup", label: "Packages & Cache" },
        { id: "duplicates", label: "Duplicates & Similar" },
        { id: "hygiene", label: "Empty & Broken" },
      ],
    },
    {
      heading: "System",
      items: [
        { id: "apps", label: "Applications" },
        { id: "startup", label: "Startup" },
        { id: "memory", label: "Memory" },
      ],
    },
    {
      heading: "Safety",
      items: [
        { id: "filelock", label: "File Lock" },
        {
          id: "queue",
          label: "Review Queue",
          badge: stagedCount > 0 ? String(stagedCount) : undefined,
        },
        { id: "audit", label: "Audit Log" },
      ],
    },
  ];

  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [updateInfo, setUpdateInfo] = useState<UpdateCheckResult | null>(null);
  const [updateError, setUpdateError] = useState<string | null>(null);

  const handleCheckUpdates = async () => {
    if (checkingUpdate) return;
    setCheckingUpdate(true);
    setUpdateError(null);
    try {
      const info = await checkForUpdates(appVersion);
      setUpdateInfo(info);
    } catch {
      setUpdateError("Offline or unavailable");
    } finally {
      setCheckingUpdate(false);
    }
  };

  return (
    <aside className="flex h-full w-56 shrink-0 flex-col border-r border-zinc-800/90 bg-[#111113]">
      <div className="flex h-13 items-center justify-between border-b border-zinc-800/90 px-4">
        <span className="text-sm font-semibold tracking-tight text-zinc-100">
          DiskGate
        </span>
        {isScanning && (
          <span className="text-[11px] text-zinc-400">Scanning…</span>
        )}
      </div>

      <nav className="flex-1 space-y-5 overflow-y-auto px-3 py-3.5">
        {groups.map((group) => (
          <div key={group.heading}>
            <div className="mb-1.5 px-3 text-[11px] font-medium uppercase tracking-wider text-zinc-500">
              {group.heading}
            </div>
            <div className="space-y-0.5">
              {group.items.map((item) => {
                const active = activeTab === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => onSelectTab(item.id)}
                    className={`flex w-full items-center justify-between rounded-md px-3 py-2.5 text-left text-[13.5px] transition-colors ${
                      active
                        ? "bg-zinc-800 font-medium text-white"
                        : "text-zinc-400 hover:bg-zinc-800/45 hover:text-zinc-200"
                    }`}
                  >
                    <span>{item.label}</span>
                    {item.badge && (
                      <span className="rounded bg-zinc-700/80 px-2 py-0.5 font-mono text-[11px] text-zinc-200 tabular-nums">
                        {item.badge}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          </div>
        ))}
      </nav>

      <div className="space-y-1.5 border-t border-zinc-800/90 px-4 py-3 text-[11px] text-zinc-500">
        {stagedCount > 0 ? (
          <button
            type="button"
            onClick={() => onSelectTab("queue")}
            className="w-full text-left text-zinc-300 hover:text-white"
          >
            {stagedCount} staged ·{" "}
            <span className="font-mono tabular-nums">
              {formatBytes(stagedBytes)}
            </span>
          </button>
        ) : (
          <div>Recycle Bin · Supervised</div>
        )}
        <div className="flex items-center justify-between text-[10px]">
          <span className="font-mono text-zinc-500">v{appVersion}</span>
          <span
            className={
              isElevated
                ? "rounded border border-emerald-500/30 bg-emerald-500/10 px-1.5 py-0.5 text-emerald-300"
                : "rounded border border-zinc-700 bg-zinc-900 px-1.5 py-0.5 text-zinc-400"
            }
          >
            {isElevated ? "Admin" : "Standard"}
          </span>
        </div>

        <div className="flex items-center justify-between pt-0.5 text-[10px]">
          {updateInfo?.updateAvailable ? (
            <button
              type="button"
              onClick={() => void openExternalUrl(updateInfo.releaseUrl)}
              className="font-medium text-emerald-300 hover:underline"
            >
              v{updateInfo.latestVersion} available
            </button>
          ) : (
            <button
              type="button"
              onClick={() => void handleCheckUpdates()}
              disabled={checkingUpdate}
              className="text-zinc-500 hover:text-zinc-300 disabled:opacity-50"
            >
              {checkingUpdate
                ? "Checking…"
                : updateError
                ? updateError
                : updateInfo
                ? "Up to date"
                : "Check Updates"}
            </button>
          )}
        </div>
      </div>
    </aside>
  );
}
