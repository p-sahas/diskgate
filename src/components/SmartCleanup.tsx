import { useMemo, useState } from "react";
import {
  ExternalLink,
  FolderPlus,
  Lock,
  Play,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  X,
} from "lucide-react";
import type { CleanupCandidate, SmartScanResult, StagedItem } from "../types/diskgate";
import { formatBytes, formatNumber } from "../lib/format";
import {
  extractErrorMessage,
  pickFolderDialog,
  revealInExplorer,
  scanSmartCleanup,
} from "../lib/tauri";

interface SmartCleanupProps {
  stagedPaths: Set<string>;
  onToggleStage: (item: StagedItem) => void;
  onStageMany: (items: StagedItem[]) => void;
}

export function SmartCleanup({
  stagedPaths,
  onToggleStage,
  onStageMany,
}: SmartCleanupProps) {
  const [searchRoots, setSearchRoots] = useState<string[]>([]);
  const [scanning, setScanning] = useState(false);
  const [result, setResult] = useState<SmartScanResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [riskFilter, setRiskFilter] = useState<string>("all");

  const handleScan = async (rootsOverride?: string[]) => {
    setScanning(true);
    setError(null);
    try {
      const res = await scanSmartCleanup(rootsOverride ?? searchRoots);
      setResult(res);
    } catch (err) {
      setError(extractErrorMessage(err));
    } finally {
      setScanning(false);
    }
  };

  const handleAddRoot = async () => {
    try {
      const picked = await pickFolderDialog(
        "Select Project Root to Scan for Stale Caches"
      );
      if (picked && !searchRoots.includes(picked)) {
        setSearchRoots((prev) => [...prev, picked]);
      }
    } catch (err) {
      setError(extractErrorMessage(err));
    }
  };

  const filteredCandidates = useMemo(() => {
    const list = result?.candidates ?? [];
    if (riskFilter === "all") return list;
    return list.filter((c) => c.risk.toLowerCase() === riskFilter);
  }, [result, riskFilter]);

  const stageAllSafe = () => {
    if (!result) return;
    const safeItems: StagedItem[] = result.candidates
      .filter((c) => c.risk.toLowerCase() === "safe" && !c.is_protected)
      .map((c) => ({
        path: c.path,
        name: `${c.rule_name}: ${c.path.split("\\").pop() ?? c.path}`,
        size: c.size_bytes,
        is_dir: c.is_dir,
        source: `smart_cleanup:${c.rule_id}`,
      }));
    if (safeItems.length > 0) {
      onStageMany(safeItems);
    }
  };

  const renderRiskBadge = (risk: string) => {
    const r = risk.toLowerCase();
    if (r === "safe") {
      return (
        <span className="rounded bg-emerald-500/15 px-2 py-0.5 text-[11px] font-semibold text-emerald-300 ring-1 ring-emerald-500/30">
          Safe
        </span>
      );
    }
    if (r === "review") {
      return (
        <span className="rounded bg-amber-500/15 px-2 py-0.5 text-[11px] font-semibold text-amber-300 ring-1 ring-amber-500/30">
          Review
        </span>
      );
    }
    return (
      <span className="rounded bg-rose-500/15 px-2 py-0.5 text-[11px] font-semibold text-rose-300 ring-1 ring-rose-500/30">
        Caution
      </span>
    );
  };

  const toStagedItem = (c: CleanupCandidate): StagedItem => ({
    path: c.path,
    name: `${c.rule_name}: ${c.path.split("\\").pop() ?? c.path}`,
    size: c.size_bytes,
    is_dir: c.is_dir,
    source: `smart_cleanup:${c.rule_id}`,
  });

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h2 className="text-xl font-semibold tracking-tight text-zinc-100">
            Smart Cleanup (Supervised)
          </h2>
          <p className="mt-0.5 text-sm text-zinc-400">
            Read-only scan driven by{" "}
            <span className="font-mono text-zinc-300">
              rules/cleanup_rules.yaml
            </span>
            . Checked items move to the Review Queue first.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => void handleAddRoot()}
            disabled={scanning}
            className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-2 text-sm font-medium text-zinc-200 transition-colors hover:bg-zinc-800 disabled:opacity-50"
          >
            <FolderPlus className="h-4 w-4 text-emerald-400" />
            Add Dev Root
          </button>

          <button
            type="button"
            onClick={() => void handleScan()}
            disabled={scanning}
            className="inline-flex items-center gap-2 rounded-lg bg-emerald-600 px-4 py-2 text-sm font-semibold text-white transition-colors hover:bg-emerald-500 disabled:opacity-50"
          >
            {scanning ? (
              <RefreshCw className="h-4 w-4 animate-spin" />
            ) : (
              <Play className="h-4 w-4" />
            )}
            {scanning ? "Scanning Rules…" : "Scan Cleanup Targets"}
          </button>
        </div>
      </div>

      {/* Custom Search Roots */}
      {searchRoots.length > 0 && (
        <div className="flex flex-wrap items-center gap-2 rounded-xl border border-zinc-800 bg-zinc-900/50 p-3 text-xs">
          <span className="font-medium text-zinc-400">Custom Dev Roots:</span>
          {searchRoots.map((root) => (
            <span
              key={root}
              className="inline-flex items-center gap-1.5 rounded-md border border-zinc-700 bg-zinc-950 px-2.5 py-1 font-mono text-zinc-200"
            >
              {root}
              <button
                type="button"
                onClick={() =>
                  setSearchRoots((prev) => prev.filter((r) => r !== root))
                }
                className="text-zinc-500 hover:text-zinc-200"
              >
                <X className="h-3 w-3" />
              </button>
            </span>
          ))}
        </div>
      )}

      {error && (
        <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 px-4 py-3 text-sm text-rose-200">
          {error}
        </div>
      )}

      {result && (
        <>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <div className="rounded-xl border border-zinc-800/80 bg-zinc-900/50 p-4">
              <div className="text-xs text-zinc-400">Rules Evaluated</div>
              <div className="mt-1 text-2xl font-semibold text-zinc-100 tabular-nums">
                {result.rules_evaluated}
              </div>
            </div>
            <div className="rounded-xl border border-zinc-800/80 bg-zinc-900/50 p-4">
              <div className="text-xs text-zinc-400">Matching Candidates</div>
              <div className="mt-1 text-2xl font-semibold text-zinc-100 tabular-nums">
                {result.candidates.length}
              </div>
            </div>
            <div className="rounded-xl border border-zinc-800/80 bg-zinc-900/50 p-4">
              <div className="text-xs text-zinc-400">
                Total Reclaimable (Stageable)
              </div>
              <div className="mt-1 text-2xl font-semibold text-emerald-400 tabular-nums">
                {formatBytes(result.total_reclaimable_bytes)}
              </div>
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-zinc-800 bg-zinc-900/60 px-4 py-2.5">
            <div className="flex items-center gap-1.5">
              {["all", "safe", "review", "caution"].map((f) => (
                <button
                  key={f}
                  type="button"
                  onClick={() => setRiskFilter(f)}
                  className={`rounded-lg px-3 py-1 text-xs font-semibold capitalize transition-colors ${
                    riskFilter === f
                      ? "bg-zinc-800 text-zinc-100"
                      : "text-zinc-400 hover:text-zinc-200"
                  }`}
                >
                  {f}
                </button>
              ))}
            </div>

            <button
              type="button"
              onClick={stageAllSafe}
              className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-500/40 bg-emerald-500/10 px-3 py-1.5 text-xs font-semibold text-emerald-300 transition-colors hover:bg-emerald-500/20"
            >
              <ShieldCheck className="h-3.5 w-3.5" />
              Stage All Safe Items to Review Queue
            </button>
          </div>

          {filteredCandidates.length > 0 ? (
            <div className="overflow-hidden rounded-xl border border-zinc-800 bg-zinc-900/40">
              <div className="overflow-x-auto">
                <table className="w-full border-collapse text-left text-sm">
                  <thead>
                    <tr className="border-b border-zinc-800/80 bg-zinc-950/60 text-xs font-medium text-zinc-400">
                      <th className="w-10 px-3 py-2.5 text-center">Stage</th>
                      <th className="px-3 py-2.5">Rule &amp; Path</th>
                      <th className="w-24 px-3 py-2.5">Risk</th>
                      <th className="w-28 px-3 py-2.5 text-right">Size</th>
                      <th className="w-24 px-3 py-2.5 text-right">Files</th>
                      <th className="w-24 px-3 py-2.5 text-right">Age</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-zinc-800/60">
                    {filteredCandidates.map((c) => {
                      const staged = stagedPaths.has(c.path);
                      return (
                        <tr
                          key={c.path}
                          className={`transition-colors hover:bg-zinc-800/40 ${
                            staged ? "bg-amber-500/5" : ""
                          }`}
                        >
                          <td className="px-3 py-2.5 text-center">
                            {c.is_protected ? (
                              <span
                                title={
                                  c.protection_reason ?? "Protected by Safety Gate"
                                }
                                className="inline-flex justify-center text-rose-400"
                              >
                                <Lock className="h-4 w-4" />
                              </span>
                            ) : (
                              <input
                                type="checkbox"
                                checked={staged}
                                onChange={() => onToggleStage(toStagedItem(c))}
                                className="h-4 w-4 rounded border-zinc-700 bg-zinc-950 accent-emerald-500"
                              />
                            )}
                          </td>
                          <td className="max-w-xl px-3 py-2.5">
                            <div className="flex items-center gap-2">
                              <span className="font-medium text-zinc-100">
                                {c.rule_name}
                              </span>
                              <span className="rounded bg-zinc-800 px-1.5 py-0.5 text-[10px] font-mono text-zinc-400">
                                {c.category}
                              </span>
                            </div>
                            <div className="mt-0.5 flex items-center gap-1.5 font-mono text-xs text-zinc-300">
                              <span className="truncate">{c.path}</span>
                              <button
                                type="button"
                                title="Reveal in File Explorer"
                                onClick={() => void revealInExplorer(c.path)}
                                className="shrink-0 rounded p-0.5 text-zinc-500 transition-colors hover:bg-zinc-800 hover:text-zinc-200"
                              >
                                <ExternalLink className="h-3 w-3" />
                              </button>
                            </div>
                            <div className="mt-0.5 text-[11px] text-zinc-500">
                              {c.description}
                            </div>
                          </td>
                          <td className="px-3 py-2.5">{renderRiskBadge(c.risk)}</td>
                          <td className="px-3 py-2.5 text-right font-mono text-xs font-semibold text-amber-300 tabular-nums">
                            {formatBytes(c.size_bytes)}
                          </td>
                          <td className="px-3 py-2.5 text-right text-xs text-zinc-400 tabular-nums">
                            {formatNumber(c.file_count)}
                          </td>
                          <td className="px-3 py-2.5 text-right text-xs text-zinc-400 tabular-nums">
                            {c.age_days !== null ? `${c.age_days}d` : "—"}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          ) : (
            <div className="rounded-xl border border-dashed border-zinc-800 bg-zinc-900/20 px-6 py-12 text-center text-sm text-zinc-400">
              No cleanup candidates matched this filter.
            </div>
          )}
        </>
      )}

      {!result && !scanning && (
        <div className="flex flex-col items-center justify-center rounded-xl border border-dashed border-zinc-800 bg-zinc-900/20 px-6 py-16 text-center">
          <Sparkles className="h-10 w-10 text-zinc-600" />
          <h3 className="mt-3 text-base font-medium text-zinc-200">
            Ready to scan declarative cleanup targets
          </h3>
          <p className="mt-1 max-w-md text-sm text-zinc-400">
            Evaluates OS Temp, npm/pip caches, Hugging Face hub caches, and
            stale <span className="font-mono">node_modules</span> /{" "}
            <span className="font-mono">target</span> directories read-only.
          </p>
        </div>
      )}
    </div>
  );
}
