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
        { id: "overview", label: "Drives" },
        { id: "explorer", label: "Explorer" },
        { id: "cleanup", label: "Packages & Cache" },
        { id: "duplicates", label: "Duplicates" },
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
        {
          id: "queue",
          label: "Review Queue",
          badge: stagedCount > 0 ? String(stagedCount) : undefined,
        },
        { id: "audit", label: "Audit Log" },
      ],
    },
  ];

  return (
    <aside className="flex h-full w-52 shrink-0 flex-col border-r border-zinc-800/90 bg-[#111113]">
      <div className="flex h-11 items-center justify-between border-b border-zinc-800/90 px-4">
        <span className="text-[13px] font-semibold tracking-tight text-zinc-100">
          DiskGate
        </span>
        {isScanning && (
          <span className="text-[11px] text-zinc-400">Scanning…</span>
        )}
      </div>

      <nav className="flex-1 space-y-5 overflow-y-auto px-2.5 py-3">
        {groups.map((group) => (
          <div key={group.heading}>
            <div className="mb-1 px-2.5 text-[11px] font-medium text-zinc-500">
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
                    className={`flex w-full items-center justify-between rounded-md px-2.5 py-1.5 text-left text-[13px] transition-colors ${
                      active
                        ? "bg-zinc-800/90 font-medium text-zinc-100"
                        : "text-zinc-400 hover:bg-zinc-800/40 hover:text-zinc-200"
                    }`}
                  >
                    <span>{item.label}</span>
                    {item.badge && (
                      <span className="rounded bg-zinc-700/80 px-1.5 py-0.5 font-mono text-[11px] text-zinc-200 tabular-nums">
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

      <div className="border-t border-zinc-800/90 px-4 py-3 text-[11px] text-zinc-500">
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
          <span>Recycle Bin · Supervised</span>
        )}
      </div>
    </aside>
  );
}
