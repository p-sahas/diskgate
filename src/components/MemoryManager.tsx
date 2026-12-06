import { useCallback, useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  Cpu,
  Lock,
  RefreshCw,
  Scissors,
  ShieldCheck,
  Skull,
  Sparkles,
  X,
} from "lucide-react";
import type {
  MemoryActionReport,
  MemorySnapshot,
  ProcessItem,
  StandbyClearResult,
} from "../types/diskgate";
import { formatBytes } from "../lib/format";
import {
  clearStandbyList,
  extractErrorMessage,
  getMemorySnapshot,
  terminateProcesses,
  trimWorkingSets,
} from "../lib/tauri";

interface MemoryManagerProps {
  onRefreshAudit: () => void;
}

type PendingMemoryAction =
  | { kind: "trim"; targets: ProcessItem[] }
  | { kind: "terminate"; targets: ProcessItem[] }
  | { kind: "standby" };

export function MemoryManager({ onRefreshAudit }: MemoryManagerProps) {
  const [snapshot, setSnapshot] = useState<MemorySnapshot | null>(null);
  const [loading, setLoading] = useState(false);
  const [autoRefresh, setAutoRefresh] = useState(false);
  const [search, setSearch] = useState("");
  const [expandedGroups, setExpandedGroups] = useState<Set<string>>(new Set());
  const [selectedPids, setSelectedPids] = useState<Set<number>>(new Set());

  const [pendingAction, setPendingAction] =
    useState<PendingMemoryAction | null>(null);
  const [confirmChecked, setConfirmChecked] = useState(false);
  const [executing, setExecuting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [lastReport, setLastReport] = useState<MemoryActionReport | null>(null);
  const [lastStandby, setLastStandby] = useState<StandbyClearResult | null>(
    null
  );

  const loadSnapshot = useCallback(async () => {
    setLoading(true);
    try {
      const data = await getMemorySnapshot();
      setSnapshot(data);
    } catch (err) {
      setError(extractErrorMessage(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadSnapshot();
  }, [loadSnapshot]);

  useEffect(() => {
    if (!autoRefresh) return;
    const id = window.setInterval(() => {
      void loadSnapshot();
    }, 3000);
    return () => window.clearInterval(id);
  }, [autoRefresh, loadSnapshot]);

  const filteredGroups = useMemo(() => {
    const groups = snapshot?.groups ?? [];
    const q = search.trim().toLowerCase();
    if (!q) return groups;
    return groups.filter((g) => g.name.toLowerCase().includes(q));
  }, [snapshot, search]);

  const selectedProcessItems = useMemo(() => {
    if (!snapshot) return [];
    const items: ProcessItem[] = [];
    for (const g of snapshot.groups) {
      for (const p of g.processes) {
        if (selectedPids.has(p.pid) && !p.is_protected) {
          items.push(p);
        }
      }
    }
    return items;
  }, [snapshot, selectedPids]);

  const toggleGroupExpand = (name: string) => {
    setExpandedGroups((prev) => {
      const next = new Set(prev);
      if (next.has(name)) next.delete(name);
      else next.add(name);
      return next;
    });
  };

  const togglePid = (pid: number) => {
    setSelectedPids((prev) => {
      const next = new Set(prev);
      if (next.has(pid)) next.delete(pid);
      else next.add(pid);
      return next;
    });
  };

  const toggleGroupSelection = (pids: number[], isProtected: boolean) => {
    if (isProtected) return;
    setSelectedPids((prev) => {
      const next = new Set(prev);
      const allSelected = pids.every((id) => next.has(id));
      if (allSelected) {
        pids.forEach((id) => next.delete(id));
      } else {
        pids.forEach((id) => next.add(id));
      }
      return next;
    });
  };

  const openModal = (action: PendingMemoryAction) => {
    setPendingAction(action);
    setConfirmChecked(false);
    setError(null);
  };

  const handleConfirmExecute = async () => {
    if (!pendingAction) return;
    setExecuting(true);
    setError(null);
    try {
      if (pendingAction.kind === "trim") {
        const report = await trimWorkingSets(
          pendingAction.targets.map((p) => p.pid),
          true
        );
        setLastReport(report);
        setLastStandby(null);
      } else if (pendingAction.kind === "terminate") {
        const report = await terminateProcesses(
          pendingAction.targets.map((p) => p.pid),
          true
        );
        setLastReport(report);
        setLastStandby(null);
        setSelectedPids(new Set());
      } else {
        const res = await clearStandbyList(true);
        setLastStandby(res);
        setLastReport(null);
      }
      setPendingAction(null);
      onRefreshAudit();
      await loadSnapshot();
    } catch (err) {
      setError(extractErrorMessage(err));
    } finally {
      setExecuting(false);
    }
  };

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h2 className="text-xl font-semibold tracking-tight text-zinc-100">
            Memory (RAM) Manager
          </h2>
          <p className="mt-0.5 text-sm text-zinc-400">
            Live physical RAM &amp; swap telemetry, safe working-set trimming,
            and supervised process termination protected by the system-process
            denylist.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {snapshot && (
            <span
              className={`rounded-lg px-2.5 py-1.5 text-xs font-semibold ${
                snapshot.is_elevated
                  ? "bg-emerald-500/15 text-emerald-300 ring-1 ring-emerald-500/30"
                  : "bg-zinc-900 text-zinc-400 ring-1 ring-zinc-800"
              }`}
            >
              {snapshot.is_elevated ? "Admin Elevated" : "Standard User"}
            </span>
          )}

          <label className="inline-flex cursor-pointer items-center gap-2 rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-1.5 text-xs font-medium text-zinc-300">
            <input
              type="checkbox"
              checked={autoRefresh}
              onChange={(e) => setAutoRefresh(e.target.checked)}
              className="h-3.5 w-3.5 accent-emerald-500"
            />
            Auto-refresh (3s)
          </label>

          <button
            type="button"
            onClick={() => void loadSnapshot()}
            disabled={loading}
            className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-2 text-sm font-medium text-zinc-200 hover:bg-zinc-800 disabled:opacity-50"
          >
            <RefreshCw className={`h-4 w-4 ${loading ? "animate-spin" : ""}`} />
            Refresh
          </button>
        </div>
      </div>

      {error && (
        <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 px-4 py-3 text-sm text-rose-200">
          {error}
        </div>
      )}

      {/* RAM & Swap Telemetry Cards */}
      {snapshot && (
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
          <div className="rounded-xl border border-zinc-800 bg-zinc-900/60 p-5">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2 text-sm font-semibold text-zinc-100">
                <Cpu className="h-4 w-4 text-emerald-400" />
                Physical RAM
              </div>
              <span className="font-mono text-sm font-semibold text-zinc-100 tabular-nums">
                {snapshot.ram_usage_percent.toFixed(1)}%
              </span>
            </div>
            <div className="mt-3 h-2.5 w-full overflow-hidden rounded-full bg-zinc-800">
              <div
                className={`h-full rounded-full ${
                  snapshot.ram_usage_percent > 85
                    ? "bg-rose-500"
                    : snapshot.ram_usage_percent > 70
                    ? "bg-amber-500"
                    : "bg-emerald-500"
                }`}
                style={{
                  width: `${Math.min(100, snapshot.ram_usage_percent)}%`,
                }}
              />
            </div>
            <div className="mt-2 flex items-center justify-between text-xs text-zinc-400 tabular-nums">
              <span>
                Used: {formatBytes(snapshot.used_ram_bytes)} /{" "}
                {formatBytes(snapshot.total_ram_bytes)}
              </span>
              <span className="text-emerald-400">
                Available: {formatBytes(snapshot.available_ram_bytes)}
              </span>
            </div>
          </div>

          <div className="rounded-xl border border-zinc-800 bg-zinc-900/60 p-5">
            <div className="flex items-center justify-between">
              <div className="text-sm font-semibold text-zinc-100">
                Swap / Pagefile &amp; Standby
              </div>
              <span className="font-mono text-xs text-zinc-400 tabular-nums">
                {snapshot.process_count} processes
              </span>
            </div>
            <div className="mt-3 h-2.5 w-full overflow-hidden rounded-full bg-zinc-800">
              <div
                className="h-full rounded-full bg-sky-500"
                style={{
                  width: `${Math.min(100, snapshot.swap_usage_percent)}%`,
                }}
              />
            </div>
            <div className="mt-2 flex items-center justify-between text-xs text-zinc-400 tabular-nums">
              <span>
                Swap: {formatBytes(snapshot.used_swap_bytes)} /{" "}
                {formatBytes(snapshot.total_swap_bytes)}
              </span>
              <button
                type="button"
                disabled={!snapshot.is_elevated}
                title={
                  snapshot.is_elevated
                    ? "Purge Windows Standby List (requires confirmation)"
                    : "Launch DiskGate as Administrator to enable Standby List clearing"
                }
                onClick={() => openModal({ kind: "standby" })}
                className="inline-flex items-center gap-1 rounded border border-zinc-700 bg-zinc-800 px-2.5 py-1 text-[11px] font-semibold text-zinc-200 hover:bg-zinc-700 disabled:cursor-not-allowed disabled:opacity-40"
              >
                <Sparkles className="h-3 w-3 text-sky-400" />
                Clear Standby List…
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Action Report Banners */}
      {lastReport && (
        <div className="rounded-xl border border-zinc-700 bg-zinc-900/80 p-4 text-xs">
          <div className="font-semibold text-zinc-100">
            Memory Action Complete ({lastReport.action})
          </div>
          <div className="mt-1 text-zinc-400 tabular-nums">
            {lastReport.succeeded} succeeded · {lastReport.blocked} blocked by
            Safety Gate · {lastReport.failed} failed ·{" "}
            <span className="font-semibold text-emerald-400">
              {formatBytes(lastReport.total_reclaimed_bytes)} reclaimed
            </span>
          </div>
        </div>
      )}

      {lastStandby && (
        <div className="rounded-xl border border-emerald-500/30 bg-emerald-500/10 p-4 text-xs text-zinc-200">
          <span className="font-semibold text-emerald-300">
            {lastStandby.message}
          </span>{" "}
          Available RAM:{" "}
          <span className="font-mono">
            {formatBytes(lastStandby.before_available_bytes)} →{" "}
            {formatBytes(lastStandby.after_available_bytes)}
          </span>
        </div>
      )}

      {/* Supervised Controls Bar */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-zinc-800 bg-zinc-900/60 p-3.5">
        <input
          type="text"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="Filter process groups…"
          className="w-64 rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-1.5 text-sm text-zinc-100 placeholder:text-zinc-500 focus:border-emerald-500 focus:outline-none"
        />

        <div className="flex flex-wrap items-center gap-2">
          <span className="text-xs text-zinc-400 tabular-nums">
            {selectedProcessItems.length} selected
          </span>
          <button
            type="button"
            disabled={selectedProcessItems.length === 0}
            onClick={() =>
              openModal({ kind: "trim", targets: selectedProcessItems })
            }
            className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-500/40 bg-emerald-500/10 px-3 py-1.5 text-xs font-semibold text-emerald-300 hover:bg-emerald-500/20 disabled:cursor-not-allowed disabled:opacity-40"
          >
            <Scissors className="h-3.5 w-3.5" />
            Trim Working Set…
          </button>
          <button
            type="button"
            disabled={selectedProcessItems.length === 0}
            onClick={() =>
              openModal({ kind: "terminate", targets: selectedProcessItems })
            }
            className="inline-flex items-center gap-1.5 rounded-lg bg-rose-600/90 px-3 py-1.5 text-xs font-semibold text-white hover:bg-rose-500 disabled:cursor-not-allowed disabled:opacity-40"
          >
            <Skull className="h-3.5 w-3.5" />
            End Selected Process(es)…
          </button>
        </div>
      </div>

      {/* Grouped Process Table */}
      <div className="overflow-hidden rounded-xl border border-zinc-800 bg-zinc-900/40">
        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-left text-sm">
            <thead>
              <tr className="border-b border-zinc-800/80 bg-zinc-950/60 text-xs font-medium text-zinc-400">
                <th className="w-10 px-3 py-2.5 text-center">Select</th>
                <th className="px-3 py-2.5">Process / Group</th>
                <th className="w-24 px-3 py-2.5 text-right">PIDs</th>
                <th className="w-32 px-3 py-2.5 text-right">Working Set</th>
                <th className="w-32 px-3 py-2.5 text-right">Virtual</th>
                <th className="w-28 px-3 py-2.5">Safety</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-zinc-800/60">
              {filteredGroups.map((group) => {
                const expanded = expandedGroups.has(group.name);
                const allSelected =
                  !group.is_protected &&
                  group.pids.length > 0 &&
                  group.pids.every((id) => selectedPids.has(id));
                return (
                  <>
                    <tr
                      key={group.name}
                      className="transition-colors hover:bg-zinc-800/40"
                    >
                      <td className="px-3 py-2 text-center">
                        <input
                          type="checkbox"
                          checked={allSelected}
                          disabled={group.is_protected}
                          title={
                            group.is_protected
                              ? group.protection_reason ??
                                "Protected system process"
                              : "Select all PIDs in group"
                          }
                          onChange={() =>
                            toggleGroupSelection(group.pids, group.is_protected)
                          }
                          className="h-4 w-4 rounded border-zinc-700 bg-zinc-950 accent-emerald-500 disabled:cursor-not-allowed disabled:opacity-40"
                        />
                      </td>
                      <td className="px-3 py-2">
                        <button
                          type="button"
                          onClick={() => toggleGroupExpand(group.name)}
                          className="flex items-center gap-2 font-medium text-zinc-100 hover:text-emerald-300"
                        >
                          {expanded ? (
                            <ChevronDown className="h-4 w-4 text-zinc-500" />
                          ) : (
                            <ChevronRight className="h-4 w-4 text-zinc-500" />
                          )}
                          <span>{group.name}</span>
                        </button>
                      </td>
                      <td className="px-3 py-2 text-right text-xs text-zinc-400 tabular-nums">
                        {group.process_count}
                      </td>
                      <td className="px-3 py-2 text-right font-mono text-xs font-semibold text-amber-300 tabular-nums">
                        {formatBytes(group.total_memory_bytes)}
                      </td>
                      <td className="px-3 py-2 text-right font-mono text-xs text-zinc-400 tabular-nums">
                        {formatBytes(group.total_virtual_bytes)}
                      </td>
                      <td className="px-3 py-2">
                        {group.is_protected ? (
                          <span
                            title={
                              group.protection_reason ?? "Protected process"
                            }
                            className="inline-flex items-center gap-1 rounded bg-rose-500/15 px-1.5 py-0.5 text-[11px] font-medium text-rose-300 ring-1 ring-rose-500/30"
                          >
                            <Lock className="h-3 w-3" />
                            Protected
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-1 rounded bg-zinc-800 px-1.5 py-0.5 text-[11px] text-zinc-400">
                            <ShieldCheck className="h-3 w-3 text-emerald-400" />
                            User App
                          </span>
                        )}
                      </td>
                    </tr>
                    {expanded &&
                      group.processes.map((proc) => (
                        <tr
                          key={proc.pid}
                          className="bg-zinc-950/60 text-xs hover:bg-zinc-900/60"
                        >
                          <td className="px-3 py-1.5 text-center">
                            <input
                              type="checkbox"
                              checked={selectedPids.has(proc.pid)}
                              disabled={proc.is_protected}
                              onChange={() => togglePid(proc.pid)}
                              className="h-3.5 w-3.5 rounded border-zinc-700 bg-zinc-950 accent-emerald-500 disabled:opacity-40"
                            />
                          </td>
                          <td className="max-w-md px-3 py-1.5 pl-10 font-mono text-zinc-400">
                            <div className="truncate">
                              PID {proc.pid}
                              {proc.exe_path ? ` · ${proc.exe_path}` : ""}
                            </div>
                          </td>
                          <td className="px-3 py-1.5 text-right text-zinc-500 tabular-nums">
                            {proc.cpu_percent.toFixed(1)}% CPU
                          </td>
                          <td className="px-3 py-1.5 text-right font-mono text-zinc-300 tabular-nums">
                            {formatBytes(proc.memory_bytes)}
                          </td>
                          <td className="px-3 py-1.5 text-right font-mono text-zinc-500 tabular-nums">
                            {formatBytes(proc.virtual_memory_bytes)}
                          </td>
                          <td className="px-3 py-1.5 text-zinc-500">
                            {proc.is_protected ? "Locked" : "Selectable"}
                          </td>
                        </tr>
                      ))}
                  </>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>

      {/* Supervised Memory Action Confirmation Modal */}
      {pendingAction && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-xs"
          role="dialog"
          aria-modal="true"
        >
          <div className="w-full max-w-xl overflow-hidden rounded-2xl border border-zinc-700 bg-zinc-950 shadow-2xl">
            <div className="flex items-center justify-between border-b border-zinc-800 bg-zinc-900/90 px-6 py-4">
              <div className="flex items-center gap-3">
                <AlertTriangle
                  className={`h-5 w-5 ${
                    pendingAction.kind === "terminate"
                      ? "text-rose-400"
                      : "text-amber-400"
                  }`}
                />
                <h3 className="text-base font-semibold text-zinc-100">
                  {pendingAction.kind === "trim"
                    ? "Confirm Working-Set Trim"
                    : pendingAction.kind === "terminate"
                    ? "Confirm Process Termination"
                    : "Confirm Standby List Clear (Admin)"}
                </h3>
              </div>
              <button
                type="button"
                onClick={() => !executing && setPendingAction(null)}
                className="rounded p-1 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100"
              >
                <X className="h-5 w-5" />
              </button>
            </div>

            <div className="space-y-4 p-6 text-xs text-zinc-300">
              {pendingAction.kind === "standby" ? (
                <p className="leading-relaxed">
                  DiskGate will invoke Win32{" "}
                  <span className="font-mono text-zinc-100">
                    NtSetSystemInformation(MemoryPurgeStandbyList)
                  </span>{" "}
                  to release cached standby pages. Running processes are not
                  terminated, and the action will be logged to the Audit Log.
                </p>
              ) : (
                <>
                  <p className="leading-relaxed">
                    {pendingAction.kind === "trim"
                      ? "Win32 EmptyWorkingSet will ask Windows to page inactive working-set memory out without closing the selected processes."
                      : "Selected processes will be terminated immediately via Win32 TerminateProcess. Unsaved data in those applications may be lost."}
                  </p>
                  <div className="max-h-52 divide-y divide-zinc-800 overflow-y-auto rounded-xl border border-zinc-800 bg-zinc-900/50">
                    {pendingAction.targets.map((t) => (
                      <div
                        key={t.pid}
                        className="flex items-center justify-between px-3.5 py-2"
                      >
                        <span className="font-mono text-zinc-200">
                          {t.name} (PID {t.pid})
                        </span>
                        <span className="font-mono text-amber-300 tabular-nums">
                          {formatBytes(t.memory_bytes)}
                        </span>
                      </div>
                    ))}
                  </div>
                </>
              )}

              <label className="flex cursor-pointer items-start gap-2.5 rounded-xl border border-zinc-800 bg-zinc-900/70 p-3">
                <input
                  type="checkbox"
                  checked={confirmChecked}
                  onChange={(e) => setConfirmChecked(e.target.checked)}
                  className="mt-0.5 h-4 w-4 rounded border-zinc-600 bg-zinc-950 accent-emerald-500"
                />
                <span>
                  I have reviewed this action and confirm executing it under
                  supervision (logged to Audit Log).
                </span>
              </label>
            </div>

            <div className="flex items-center justify-end gap-2 border-t border-zinc-800 bg-zinc-900/80 px-6 py-4">
              <button
                type="button"
                onClick={() => setPendingAction(null)}
                disabled={executing}
                className="rounded-lg border border-zinc-700 bg-zinc-900 px-4 py-2 text-sm font-medium text-zinc-300 hover:bg-zinc-800"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => void handleConfirmExecute()}
                disabled={!confirmChecked || executing}
                className={`rounded-lg px-4 py-2 text-sm font-semibold text-white disabled:opacity-40 ${
                  pendingAction.kind === "terminate"
                    ? "bg-rose-600 hover:bg-rose-500"
                    : "bg-emerald-600 hover:bg-emerald-500"
                }`}
              >
                {executing ? "Executing…" : "Confirm & Execute"}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
