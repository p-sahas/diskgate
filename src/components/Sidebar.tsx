import {
  AppWindow,
  CopyCheck,
  Cpu,
  FolderSearch,
  HardDrive,
  History,
  ListChecks,
  ShieldCheck,
  Sparkles,
} from "lucide-react";
import type { NavTab } from "../types/diskgate";
import { formatBytes } from "../lib/format";

interface SidebarProps {
  activeTab: NavTab;
  onSelectTab: (tab: NavTab) => void;
  stagedCount: number;
  stagedBytes: number;
  isScanning: boolean;
}

interface NavGroup {
  heading: string;
  items: Array<{
    id: NavTab;
    label: string;
    icon: typeof HardDrive;
    badge?: string;
  }>;
}

export function Sidebar({
  activeTab,
  onSelectTab,
  stagedCount,
  stagedBytes,
  isScanning,
}: SidebarProps) {
  const groups: NavGroup[] = [
    {
      heading: "Storage",
      items: [
        { id: "overview", label: "Drive Overview", icon: HardDrive },
        { id: "explorer", label: "Storage Explorer", icon: FolderSearch },
        { id: "cleanup", label: "Smart Cleanup", icon: Sparkles },
        { id: "duplicates", label: "Duplicate Finder", icon: CopyCheck },
      ],
    },
    {
      heading: "System",
      items: [
        { id: "apps", label: "App Manager", icon: AppWindow },
        { id: "memory", label: "Memory (RAM)", icon: Cpu },
      ],
    },
    {
      heading: "Supervision",
      items: [
        {
          id: "queue",
          label: "Review Queue",
          icon: ListChecks,
          badge: stagedCount > 0 ? String(stagedCount) : undefined,
        },
        { id: "audit", label: "Audit Log", icon: History },
      ],
    },
  ];

  return (
    <aside className="flex h-full w-64 shrink-0 flex-col border-r border-zinc-800/80 bg-zinc-950">
      <div className="flex items-center gap-3 border-b border-zinc-800/80 px-5 py-4">
        <div className="flex h-9 w-9 items-center justify-center rounded-lg bg-emerald-500/15 ring-1 ring-emerald-500/40">
          <ShieldCheck className="h-5 w-5 text-emerald-400" />
        </div>
        <div>
          <h1 className="text-base font-semibold tracking-tight text-zinc-100">
            DiskGate
          </h1>
          <p className="text-[11px] font-medium text-zinc-400">
            Supervised Disk &amp; RAM
          </p>
        </div>
      </div>

      <nav className="flex-1 space-y-4 overflow-y-auto p-3">
        {groups.map((group) => (
          <div key={group.heading}>
            <div className="mb-1 px-3 text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
              {group.heading}
            </div>
            <div className="space-y-0.5">
              {group.items.map((item) => {
                const Icon = item.icon;
                const active = activeTab === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => onSelectTab(item.id)}
                    className={`flex w-full items-center justify-between rounded-lg px-3 py-2 text-left text-sm font-medium transition-colors ${
                      active
                        ? "bg-zinc-800/90 text-zinc-100 ring-1 ring-zinc-700"
                        : "text-zinc-400 hover:bg-zinc-900 hover:text-zinc-200"
                    }`}
                  >
                    <span className="flex items-center gap-2.5">
                      <Icon
                        className={`h-4 w-4 ${
                          active ? "text-emerald-400" : "text-zinc-500"
                        }`}
                      />
                      {item.label}
                    </span>
                    {item.badge && (
                      <span className="rounded-full bg-amber-500/20 px-2 py-0.5 text-xs font-semibold text-amber-300 tabular-nums">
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

      <div className="space-y-3 border-t border-zinc-800/80 p-4">
        {stagedCount > 0 && (
          <button
            type="button"
            onClick={() => onSelectTab("queue")}
            className="w-full rounded-lg border border-amber-500/30 bg-amber-500/10 p-3 text-left transition-colors hover:bg-amber-500/15"
          >
            <div className="text-xs font-semibold text-amber-300">
              {stagedCount} {stagedCount === 1 ? "item" : "items"} staged
            </div>
            <div className="mt-0.5 text-xs text-zinc-300 tabular-nums">
              {formatBytes(stagedBytes)} queued for review
            </div>
          </button>
        )}

        <div className="rounded-lg border border-zinc-800 bg-zinc-900/60 p-3">
          <div className="flex items-center gap-2 text-xs font-semibold text-emerald-400">
            <ShieldCheck className="h-3.5 w-3.5" />
            <span>Safety Gate Active</span>
          </div>
          <p className="mt-1 text-[11px] leading-relaxed text-zinc-400">
            Recycle Bin default · Protected paths &amp; system PIDs locked ·
            Supervised only.
          </p>
          {isScanning && (
            <div className="mt-2 flex items-center gap-1.5 text-[11px] font-medium text-sky-400">
              <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-sky-400" />
              Read-only scan running…
            </div>
          )}
        </div>
      </div>
    </aside>
  );
}
