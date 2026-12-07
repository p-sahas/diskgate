import { Fragment, useCallback, useEffect, useMemo, useState } from "react";
import { ChevronDown, ChevronRight, X } from "lucide-react";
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
  isActive: boolean;
  onRefreshAudit: () => void;
}

type PendingMemoryAction =
  | { kind: "trim"; targets: ProcessItem[] }
  | { kind: "terminate"; targets: ProcessItem[] }
  | { kind: "standby" };

export function MemoryManager({
  isActive,
  onRefreshAudit,
}: MemoryManagerProps) {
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
    if (!autoRefresh || !isActive) return;
    const id = window.setInterval(() => {
      void loadSnapshot();
    }, 3000);
    return () => window.clearInterval(id);
  }, [autoRefresh, isActive, loadSnapshot]);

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
    <div className="space-y-4">
      {error && (
        <div className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-3.5 py-2.5 text-xs text-rose-200">
          {error}
        </div>
      )}

      {/* RAM & Swap Telemetry */}
      {snapshot && (
        <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
          <div className="rounded-lg border border-zinc-800/90 bg-zinc-900/30 p-4">
            <div className="flex items-center justify-between text-xs">
              <span className="font-medium text-zinc-200">Physical RAM</span>
              <span className="font-mono text-zinc-300 tabular-nums">
                {snapshot.ram_usage_percent.toFixed(1)}%
              </span>
            </div>
            <div className="mt-2.5 h-1.5 w-full overflow-hidden rounded-full bg-zinc-800">
              <div
                className={`h-full rounded-full ${
                  snapshot.ram_usage_percent > 85
                    ? "bg-rose-500/80"
                    : "bg-zinc-300"
                }`}
                style={{
                  width: `${Math.min(100, snapshot.ram_usage_percent)}%`,
                }}
              />
            </div>
            <div className="mt-2 flex items-center justify-between font-mono text-[11px] text-zinc-500 tabular-nums">
              <span>
                {formatBytes(snapshot.used_ram_bytes)} /{" "}
                {formatBytes(snapshot.total_ram_bytes)}
              </span>
              <span>
                {formatBytes(snapshot.available_ram_bytes)} available
              </span>
            </div>
          </div>

          <div className="rounded-lg border border-zinc-800/90 bg-zinc-900/30 p-4">
            <div className="flex items-center justify-between text-xs">
              <span className="font-medium text-zinc-200">
                Swap / Standby
              </span>
              <span className="font-mono text-[11px] text-zinc-500 tabular-nums">
                {snapshot.process_count} processes ·{" "}
                {snapshot.is_elevated ? "Admin" : "Standard"}
              </span>
            </div>
            <div className="mt-2.5 h-1.5 w-full overflow-hidden rounded-full bg-zinc-800">
              <div
                className="h-full rounded-full bg-zinc-500"
                style={{
                  width: `${Math.min(100, snapshot.swap_usage_percent)}%`,
                }}
              />
            </div>
            <div className="mt-2 flex items-center justify-between text-[11px] text-zinc-500 tabular-nums">
              <span className="font-mono">
                Swap: {formatBytes(snapshot.used_swap_bytes)} /{" "}
                {formatBytes(snapshot.total_swap_bytes)}
              </span>
              <button
                type="button"
                disabled={!snapshot.is_elevated}
                title={
                  snapshot.is_elevated
                    ? "Clear Windows Standby List"
                    : "Requires Administrator privileges"
                }
                onClick={() => openModal({ kind: "standby" })}
                className="rounded border border-zinc-700 bg-zinc-900 px-2 py-0.5 text-[11px] text-zinc-300 hover:bg-zinc-800 disabled:opacity-40"
              >
                Clear Standby…
              </button>
            </div>
          </div>
        </div>
      )}

      {lastReport && (
        <div className="rounded-lg border border-zinc-700 bg-zinc-900/60 px-3.5 py-2.5 text-xs text-zinc-300 tabular-nums">
          <strong className="text-zinc-100">{lastReport.action}:</strong>{" "}
          {lastReport.succeeded} succeeded · {lastReport.blocked} blocked ·{" "}
          {lastReport.failed} failed ·{" "}
          {formatBytes(lastReport.total_reclaimed_bytes)} reclaimed
        </div>
      )}

      {lastStandby && (
        <div className="rounded-lg border border-zinc-700 bg-zinc-900/60 px-3.5 py-2.5 text-xs text-zinc-300 tabular-nums">
          {lastStandby.message}{" "}
          <span className="font-mono">
            {formatBytes(lastStandby.before_available_bytes)} →{" "}
            {formatBytes(lastStandby.after_available_bytes)}
          </span>
        </div>
      )}

      {/* Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2.5 rounded-lg border border-zinc-800/90 bg-zinc-900/30 p-3">
        <div className="flex flex-wrap items-center gap-2">
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Filter processes…"
            className="w-56 rounded-md border border-zinc-800 bg-[#0b0b0d] px-2.5 py-1.5 text-xs text-zinc-100 placeholder:text-zinc-600 focus:border-zinc-600 focus:outline-none"
          />

          <label className="inline-flex cursor-pointer items-center gap-1.5 text-xs text-zinc-400">
            <input
              type="checkbox"
              checked={autoRefresh}
              onChange={(e) => setAutoRefresh(e.target.checked)}
              className="h-3.5 w-3.5 accent-zinc-200"
            />
            Auto (3s)
          </label>

          <button
            type="button"
            onClick={() => void loadSnapshot()}
            disabled={loading}
            className="rounded-md border border-zinc-800 bg-zinc-900 px-2.5 py-1.5 text-xs text-zinc-300 hover:bg-zinc-800 disabled:opacity-40"
          >
            {loading ? "Refreshing…" : "Refresh"}
          </button>
        </div>

        <div className="flex items-center gap-2">
          <span className="font-mono text-xs text-zinc-500 tabular-nums">
            {selectedProcessItems.length} selected
          </span>
          <button
            type="button"
            disabled={selectedProcessItems.length === 0}
            onClick={() =>
              openModal({ kind: "trim", targets: selectedProcessItems })
            }
            className="rounded-md border border-zinc-700 bg-zinc-900 px-3 py-1.5 text-xs font-medium text-zinc-200 hover:bg-zinc-800 disabled:opacity-35"
          >
            Trim Working Set…
          </button>
          <button
            type="button"
            disabled={selectedProcessItems.length === 0}
            onClick={() =>
              openModal({ kind: "terminate", targets: selectedProcessItems })
            }
            className="rounded-md bg-rose-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-rose-500 disabled:opacity-35"
          >
            End Process…
          </button>
        </div>
      </div>

      {/* Process Table */}
      <div className="overflow-hidden rounded-lg border border-zinc-800/90 bg-zinc-900/20">
        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-left text-[13px]">
            <thead>
              <tr className="border-b border-zinc-800/90 bg-[#0b0b0d] text-[11px] font-medium text-zinc-500">
                <th className="w-9 px-3 py-2 text-center">Select</th>
                <th className="px-3 py-2">Process</th>
                <th className="w-20 px-3 py-2 text-right">PIDs</th>
                <th className="w-28 px-3 py-2 text-right">Working Set</th>
                <th className="w-28 px-3 py-2 text-right">Virtual</th>
                <th className="w-24 px-3 py-2 text-right">Status</th>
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
                  <Fragment key={group.name}>
                    <tr className="hover:bg-zinc-800/35">
                      <td className="px-3 py-1.5 text-center">
                        <input
                          type="checkbox"
                          checked={allSelected}
                          disabled={group.is_protected}
                          title={
                            group.is_protected
                              ? group.protection_reason ?? "Protected"
                              : "Select group"
                          }
                          onChange={() =>
                            toggleGroupSelection(group.pids, group.is_protected)
                          }
                          className="h-3.5 w-3.5 rounded border-zinc-700 bg-zinc-950 accent-zinc-200 disabled:opacity-30"
                        />
                      </td>
                      <td className="px-3 py-1.5">
                        <button
                          type="button"
                          onClick={() => toggleGroupExpand(group.name)}
                          className="flex items-center gap-1.5 text-zinc-100 hover:underline"
                        >
                          {expanded ? (
                            <ChevronDown className="h-3.5 w-3.5 text-zinc-500" />
                          ) : (
                            <ChevronRight className="h-3.5 w-3.5 text-zinc-500" />
                          )}
                          <span>{group.name}</span>
                        </button>
                      </td>
                      <td className="px-3 py-1.5 text-right font-mono text-xs text-zinc-400 tabular-nums">
                        {group.process_count}
                      </td>
                      <td className="px-3 py-1.5 text-right font-mono text-xs text-zinc-200 tabular-nums">
                        {formatBytes(group.total_memory_bytes)}
                      </td>
                      <td className="px-3 py-1.5 text-right font-mono text-xs text-zinc-500 tabular-nums">
                        {formatBytes(group.total_virtual_bytes)}
                      </td>
                      <td className="px-3 py-1.5 text-right text-xs">
                        {group.is_protected ? (
                          <span
                            title={group.protection_reason ?? "Protected"}
                            className="text-rose-400"
                          >
                            Protected
                          </span>
                        ) : (
                          <span className="text-zinc-500">User</span>
                        )}
                      </td>
                    </tr>
                    {expanded &&
                      group.processes.map((proc) => (
                        <tr
                          key={proc.pid}
                          className="bg-[#0b0b0d]/80 text-xs hover:bg-zinc-900/60"
                        >
                          <td className="px-3 py-1 text-center">
                            <input
                              type="checkbox"
                              checked={selectedPids.has(proc.pid)}
                              disabled={proc.is_protected}
                              onChange={() => togglePid(proc.pid)}
                              className="h-3 w-3 rounded border-zinc-700 bg-zinc-950 accent-zinc-200 disabled:opacity-30"
                            />
                          </td>
                          <td className="max-w-md px-3 py-1 pl-9 font-mono text-[11px] text-zinc-500">
                            <div className="truncate">
                              PID {proc.pid}
                              {proc.exe_path ? ` · ${proc.exe_path}` : ""}
                            </div>
                          </td>
                          <td className="px-3 py-1 text-right font-mono text-[11px] text-zinc-500 tabular-nums">
                            {proc.cpu_percent.toFixed(1)}%
                          </td>
                          <td className="px-3 py-1 text-right font-mono text-zinc-300 tabular-nums">
                            {formatBytes(proc.memory_bytes)}
                          </td>
                          <td className="px-3 py-1 text-right font-mono text-zinc-500 tabular-nums">
                            {formatBytes(proc.virtual_memory_bytes)}
                          </td>
                          <td className="px-3 py-1 text-right text-[11px] text-zinc-600">
                            {proc.is_protected ? "Locked" : "-"}
                          </td>
                        </tr>
                      ))}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>

      {/* Confirmation Modal */}
      {pendingAction && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4"
          role="dialog"
          aria-modal="true"
        >
          <div className="w-full max-w-lg overflow-hidden rounded-xl border border-zinc-700 bg-[#111113] shadow-2xl">
            <div className="flex items-center justify-between border-b border-zinc-800 px-5 py-3.5">
              <h3 className="text-sm font-semibold text-zinc-100">
                {pendingAction.kind === "trim"
                  ? "Confirm Working-Set Trim"
                  : pendingAction.kind === "terminate"
                  ? "Confirm Process Termination"
                  : "Confirm Standby List Clear"}
              </h3>
              <button
                type="button"
                onClick={() => !executing && setPendingAction(null)}
                className="rounded p-1 text-zinc-500 hover:bg-zinc-800 hover:text-zinc-200"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="space-y-3.5 p-5 text-xs text-zinc-300">
              {pendingAction.kind === "standby" ? (
                <p>
                  Invoke Win32{" "}
                  <span className="font-mono text-zinc-100">
                    NtSetSystemInformation(MemoryPurgeStandbyList)
                  </span>{" "}
                  to free standby pages. Running processes remain open.
                </p>
              ) : (
                <>
                  <p>
                    {pendingAction.kind === "trim"
                      ? "Trim inactive working-set pages without closing the selected processes."
                      : "Terminate the selected processes immediately. Unsaved work may be lost."}
                  </p>
                  <div className="max-h-48 divide-y divide-zinc-800 overflow-y-auto rounded border border-zinc-800 bg-[#0b0b0d]">
                    {pendingAction.targets.map((t) => (
                      <div
                        key={t.pid}
                        className="flex items-center justify-between px-3 py-1.5 font-mono"
                      >
                        <span className="text-zinc-200">
                          {t.name} (PID {t.pid})
                        </span>
                        <span className="text-zinc-400 tabular-nums">
                          {formatBytes(t.memory_bytes)}
                        </span>
                      </div>
                    ))}
                  </div>
                </>
              )}

              <label className="flex cursor-pointer items-start gap-2.5 rounded border border-zinc-800 bg-[#0b0b0d] p-3">
                <input
                  type="checkbox"
                  checked={confirmChecked}
                  onChange={(e) => setConfirmChecked(e.target.checked)}
                  className="mt-0.5 h-3.5 w-3.5 accent-zinc-200"
                />
                <span>
                  I confirm executing this action and logging it to the Audit
                  Log.
                </span>
              </label>
            </div>

            <div className="flex items-center justify-end gap-2 border-t border-zinc-800 px-5 py-3.5">
              <button
                type="button"
                onClick={() => setPendingAction(null)}
                disabled={executing}
                className="rounded-md border border-zinc-700 bg-zinc-900 px-3.5 py-1.5 text-xs font-medium text-zinc-300 hover:bg-zinc-800"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => void handleConfirmExecute()}
                disabled={!confirmChecked || executing}
                className={`rounded-md px-3.5 py-1.5 text-xs font-semibold disabled:opacity-40 ${
                  pendingAction.kind === "terminate"
                    ? "bg-rose-600 text-white hover:bg-rose-500"
                    : "bg-zinc-100 text-zinc-950 hover:bg-white"
                }`}
              >
                {executing ? "Executing…" : "Confirm"}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
