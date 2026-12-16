import { useEffect, useMemo, useRef, useState } from "react";
import { ExternalLink, FileWarning, Folder, Trash2 } from "lucide-react";
import type {
  DriveInfo,
  HygieneItem,
  HygieneScanResult,
  StagedItem,
} from "../types/diskgate";
import {
  formatBytes,
  formatDuration,
  formatNumber,
  formatUnixSeconds,
} from "../lib/format";
import {
  clearShiftTextSelection,
  computeRangeIndices,
  getSelectionSummary,
  shouldIgnoreRowClick,
} from "../lib/selection";
import {
  cancelHygieneScan,
  extractErrorMessage,
  pickFolderDialog,
  revealInExplorer,
  scanBrokenShortcuts,
  scanEmptyFolders,
} from "../lib/tauri";
import { ContextMenu, type ContextMenuAction } from "./ContextMenu";
import { TriStateCheckbox } from "./TriStateCheckbox";

type HygieneMode = "empty_folders" | "broken_shortcuts";

interface HygieneScannerProps {
  isActive: boolean;
  drives: DriveInfo[];
  stagedPaths: Set<string>;
  stagedCount: number;
  deletedBatch: { id: number; paths: string[] } | null;
  onToggleStage: (item: StagedItem) => void;
  onStageMany: (items: StagedItem[]) => void;
  onUnstageMany: (paths: string[]) => void;
  onClearStaged: () => void;
  onRequestDeleteItem: (item: StagedItem) => void;
  onOpenConfirmModal: () => void;
}

const PAGE_SIZE = 100;

export function HygieneScanner({
  isActive,
  drives,
  stagedPaths,
  stagedCount,
  deletedBatch,
  onToggleStage,
  onStageMany,
  onUnstageMany,
  onClearStaged,
  onRequestDeleteItem,
  onOpenConfirmModal,
}: HygieneScannerProps) {
  const [mode, setMode] = useState<HygieneMode>("empty_folders");
  const [emptyTarget, setEmptyTarget] = useState<string>("__ALL_DRIVES__");
  const [shortcutTarget, setShortcutTarget] = useState<string>("__DEFAULT__");
  const [skipSystemDirs, setSkipSystemDirs] = useState<boolean>(true);
  const [filterText, setFilterText] = useState<string>("");
  const [visibleLimit, setVisibleLimit] = useState<number>(PAGE_SIZE);

  const [scanning, setScanning] = useState(false);
  const [result, setResult] = useState<HygieneScanResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [menuState, setMenuState] = useState<{
    x: number;
    y: number;
    item: HygieneItem;
  } | null>(null);

  const lastAnchorRef = useRef<number | null>(null);

  useEffect(() => {
    setVisibleLimit(PAGE_SIZE);
    lastAnchorRef.current = null;
  }, [mode, filterText, result]);

  useEffect(() => {
    if (!deletedBatch || deletedBatch.paths.length === 0) return;
    const removed = new Set(deletedBatch.paths.map((p) => p.toLowerCase()));
    setResult((prev) => {
      if (!prev) return prev;
      const remaining = prev.items.filter(
        (it) => !removed.has(it.path.toLowerCase())
      );
      if (remaining.length === prev.items.length) return prev;
      return { ...prev, items: remaining };
    });
  }, [deletedBatch]);

  const toStagedItem = (item: HygieneItem): StagedItem => ({
    path: item.path,
    name: item.name,
    size: item.size_bytes,
    is_dir: item.is_dir,
    source: `hygiene:${item.kind}`,
    is_git_repo: item.is_git_repo,
  });

  const displayedItems = useMemo(() => {
    if (!result || result.mode !== mode) return [];
    const q = filterText.trim().toLowerCase();
    if (!q) return result.items;
    return result.items.filter(
      (it) =>
        it.path.toLowerCase().includes(q) ||
        it.detail.toLowerCase().includes(q) ||
        it.name.toLowerCase().includes(q)
    );
  }, [result, mode, filterText]);

  const selection = useMemo(
    () =>
      getSelectionSummary(
        displayedItems,
        (it) => !it.is_protected,
        (it) => stagedPaths.has(it.path)
      ),
    [displayedItems, stagedPaths]
  );

  const handleToggleAll = () => {
    const eligible = displayedItems.filter((it) => !it.is_protected);
    if (eligible.length === 0) return;
    if (selection.allSelected) {
      onUnstageMany(eligible.map((it) => it.path));
    } else {
      onStageMany(eligible.map(toStagedItem));
    }
  };

  useEffect(() => {
    if (!isActive) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.key.toLowerCase() !== "a") return;
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.isContentEditable)
      ) {
        return;
      }
      const eligible = displayedItems.filter((it) => !it.is_protected);
      if (eligible.length === 0) return;
      e.preventDefault();
      onStageMany(eligible.map(toStagedItem));
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isActive, displayedItems, onStageMany]);

  const handleScan = async (overrideTarget?: string) => {
    setScanning(true);
    setError(null);
    try {
      if (mode === "empty_folders") {
        const res = await scanEmptyFolders(
          overrideTarget ?? emptyTarget,
          skipSystemDirs
        );
        setResult(res);
      } else {
        const chosen = overrideTarget ?? shortcutTarget;
        const res = await scanBrokenShortcuts(
          chosen === "__DEFAULT__" ? null : chosen
        );
        setResult(res);
      }
    } catch (err) {
      setError(extractErrorMessage(err));
    } finally {
      setScanning(false);
    }
  };

  const handleBrowse = async () => {
    try {
      const picked = await pickFolderDialog(
        mode === "empty_folders"
          ? "Select Folder to Scan for Empty Directories"
          : "Select Folder to Scan for Broken .lnk Shortcuts"
      );
      if (!picked) return;
      if (mode === "empty_folders") {
        setEmptyTarget(picked);
      } else {
        setShortcutTarget(picked);
      }
      await handleScan(picked);
    } catch (err) {
      setError(extractErrorMessage(err));
    }
  };

  const handleCancel = async () => {
    try {
      await cancelHygieneScan();
    } catch (err) {
      setError(extractErrorMessage(err));
    }
  };

  const handleReveal = async (targetPath: string) => {
    setError(null);
    try {
      await revealInExplorer(targetPath);
    } catch (err) {
      setError(extractErrorMessage(err));
    }
  };

  const handleSelectRow = (
    index: number,
    item: HygieneItem,
    shiftKey: boolean
  ) => {
    if (item.is_protected) return;
    clearShiftTextSelection(shiftKey);
    const anchor = lastAnchorRef.current;
    if (shiftKey && anchor !== null) {
      const [start, end] = computeRangeIndices(anchor, index);
      const range = displayedItems
        .slice(start, end + 1)
        .filter((it) => !it.is_protected);
      const shouldStage = !stagedPaths.has(item.path);
      if (shouldStage) {
        onStageMany(range.map(toStagedItem));
      } else {
        onUnstageMany(range.map((it) => it.path));
      }
    } else {
      onToggleStage(toStagedItem(item));
    }
    lastAnchorRef.current = index;
  };

  const isCustomEmptyTarget =
    emptyTarget !== "__ALL_DRIVES__" &&
    !drives.some((d) => d.mount_point === emptyTarget);

  const menuActions: ContextMenuAction[] = menuState
    ? [
        {
          id: "stage",
          label: stagedPaths.has(menuState.item.path)
            ? "Unstage Item"
            : "Stage to Review Queue",
          disabled: menuState.item.is_protected,
          onSelect: () => onToggleStage(toStagedItem(menuState.item)),
        },
        {
          id: "reveal",
          label: "Open in File Explorer",
          onSelect: () => void handleReveal(menuState.item.path),
        },
        {
          id: "copy",
          label: "Copy Full Path",
          onSelect: () => {
            void navigator.clipboard?.writeText(menuState.item.path);
          },
        },
        {
          id: "delete",
          label: "Delete (Review & Confirm)…",
          danger: true,
          disabled: menuState.item.is_protected,
          onSelect: () => onRequestDeleteItem(toStagedItem(menuState.item)),
        },
      ]
    : [];

  return (
    <div className="space-y-4">
      {/* Mode Switcher */}
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-zinc-800/90 bg-zinc-900/30 px-3 py-2.5">
        <div className="flex items-center gap-1.5">
          {(
            [
              {
                id: "empty_folders",
                label: "Empty Folders",
                hint: "Finds outermost empty folders (no files inside) read-only",
              },
              {
                id: "broken_shortcuts",
                label: "Broken Shortcuts",
                hint: "Finds .lnk shortcuts pointing to missing local executables or folders",
              },
            ] as const
          ).map((tab) => (
            <button
              key={tab.id}
              type="button"
              disabled={scanning}
              onClick={() => {
                setMode(tab.id);
                setError(null);
              }}
              className={`rounded-md px-3 py-1.5 text-[13px] font-medium transition-colors disabled:opacity-50 ${
                mode === tab.id
                  ? "bg-zinc-100 text-zinc-950"
                  : "text-zinc-400 hover:bg-zinc-800/60 hover:text-zinc-200"
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>

        <span className="text-xs text-zinc-500">
          {mode === "empty_folders"
            ? "Reports outermost empty folders only"
            : "Checks Desktop & Start Menu or chosen folder"}
        </span>
      </div>

      {/* Scan Controls */}
      <div className="flex flex-wrap items-center justify-between gap-2.5 rounded-lg border border-zinc-800/90 bg-zinc-900/30 p-3">
        <div className="flex flex-wrap items-center gap-2">
          {mode === "empty_folders" ? (
            <select
              value={emptyTarget}
              onChange={(e) => setEmptyTarget(e.target.value)}
              disabled={scanning}
              className="h-9 min-w-[230px] rounded-md border border-zinc-800 bg-[#0b0b0d] px-3 text-[13px] text-zinc-100 focus:border-zinc-600 focus:outline-none"
            >
              <option value="__ALL_DRIVES__">All Local Drives</option>
              {drives.map((d) => (
                <option key={d.mount_point} value={d.mount_point}>
                  {d.mount_point} {d.name} ({formatBytes(d.used_bytes)} used)
                </option>
              ))}
              {isCustomEmptyTarget && (
                <option value={emptyTarget}>{emptyTarget}</option>
              )}
            </select>
          ) : (
            <select
              value={shortcutTarget}
              onChange={(e) => setShortcutTarget(e.target.value)}
              disabled={scanning}
              className="h-9 min-w-[230px] rounded-md border border-zinc-800 bg-[#0b0b0d] px-3 text-[13px] text-zinc-100 focus:border-zinc-600 focus:outline-none"
            >
              <option value="__DEFAULT__">Desktop &amp; Start Menu (Default)</option>
              {shortcutTarget !== "__DEFAULT__" && (
                <option value={shortcutTarget}>{shortcutTarget}</option>
              )}
            </select>
          )}

          <button
            type="button"
            onClick={() => void handleBrowse()}
            disabled={scanning}
            className="h-9 rounded-md border border-zinc-700 bg-zinc-900 px-3.5 text-[13px] font-medium text-zinc-200 hover:bg-zinc-800 disabled:opacity-40"
          >
            Browse…
          </button>

          {!scanning ? (
            <button
              type="button"
              onClick={() => void handleScan()}
              className="h-9 rounded-md bg-zinc-100 px-4 text-[13px] font-semibold text-zinc-950 hover:bg-white"
            >
              {mode === "empty_folders"
                ? "Scan Empty Folders"
                : "Scan Shortcuts"}
            </button>
          ) : (
            <button
              type="button"
              onClick={() => void handleCancel()}
              className="h-9 rounded-md bg-rose-600 px-4 text-[13px] font-semibold text-white hover:bg-rose-500"
            >
              Cancel
            </button>
          )}

          {mode === "empty_folders" && (
            <label className="inline-flex h-9 cursor-pointer items-center gap-2 rounded-md border border-zinc-800 bg-[#0b0b0d] px-3 text-xs text-zinc-300">
              <input
                type="checkbox"
                checked={skipSystemDirs}
                disabled={scanning}
                onChange={(e) => setSkipSystemDirs(e.target.checked)}
                className="h-4 w-4 accent-zinc-200"
              />
              Skip OS &amp; cache folders
            </label>
          )}

          <button
            type="button"
            onClick={onOpenConfirmModal}
            disabled={stagedCount === 0}
            className="inline-flex h-9 items-center gap-1.5 rounded-md bg-rose-600 px-3.5 text-[13px] font-semibold text-white hover:bg-rose-500 disabled:border disabled:border-zinc-800 disabled:bg-zinc-900 disabled:text-zinc-600"
          >
            <Trash2 className="h-4 w-4" />
            {stagedCount > 0 ? `Delete (${stagedCount})…` : "Delete"}
          </button>
        </div>

        <input
          type="text"
          value={filterText}
          onChange={(e) => setFilterText(e.target.value)}
          placeholder="Filter results…"
          className="h-9 w-52 rounded-md border border-zinc-800 bg-[#0b0b0d] px-3 text-[13px] text-zinc-100 placeholder:text-zinc-600 focus:border-zinc-600 focus:outline-none"
        />
      </div>

      {scanning && (
        <div className="rounded-lg border border-zinc-800 bg-zinc-900/50 px-4 py-3 text-xs text-zinc-300">
          Scanning {mode === "empty_folders" ? "for empty folders" : "Windows .lnk shortcuts"}…
        </div>
      )}

      {error && (
        <div className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-3.5 py-2.5 text-xs text-rose-200">
          {error}
        </div>
      )}

      {result && result.mode === mode ? (
        <>
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-zinc-800/80 bg-zinc-900/20 px-4 py-2.5 text-xs text-zinc-400 tabular-nums">
            <div className="flex flex-wrap items-center gap-6">
              <span>
                Found{" "}
                <strong className="font-mono font-medium text-zinc-100">
                  {formatNumber(displayedItems.length)}
                </strong>
              </span>
              <span>
                Examined{" "}
                <strong className="font-mono font-medium text-zinc-100">
                  {formatNumber(result.items_examined)}
                </strong>
              </span>
              <span>
                Time{" "}
                <strong className="font-mono font-medium text-zinc-200">
                  {formatDuration(result.duration_ms)}
                </strong>
              </span>
            </div>

            <div className="flex items-center gap-2">
              {selection.selectedCount > 0 && (
                <span className="text-zinc-300">
                  {selection.selectedCount} selected
                </span>
              )}
              {stagedCount > 0 && (
                <button
                  type="button"
                  onClick={onClearStaged}
                  className="rounded border border-zinc-800 bg-zinc-900 px-2.5 py-1 text-xs font-medium text-zinc-400 hover:bg-zinc-800 hover:text-zinc-200"
                >
                  Clear
                </button>
              )}
            </div>
          </div>

          {displayedItems.length === 0 ? (
            <div className="rounded-lg border border-zinc-800/80 bg-zinc-900/20 px-6 py-12 text-center text-xs text-zinc-500">
              {mode === "empty_folders"
                ? "No non-protected empty folders found."
                : "No broken .lnk shortcuts found."}
            </div>
          ) : (
            <div className="overflow-hidden rounded-lg border border-zinc-800/90 bg-zinc-900/20">
              <div className="overflow-x-auto">
                <table className="w-full border-collapse text-left text-[13px]">
                  <thead>
                    <tr className="border-b border-zinc-800/90 bg-[#0b0b0d] text-[11px] font-medium text-zinc-500">
                      <th className="w-10 px-3 py-2 text-center">
                        <TriStateCheckbox
                          checked={selection.allSelected}
                          indeterminate={selection.someSelected}
                          disabled={selection.selectableCount === 0}
                          title={
                            selection.allSelected
                              ? "Deselect all visible items"
                              : `Select all ${selection.selectableCount} item(s)`
                          }
                          ariaLabel="Select all visible hygiene items"
                          onChange={handleToggleAll}
                        />
                      </th>
                      <th className="px-3 py-2">Path &amp; Detail</th>
                      <th className="w-24 px-3 py-2">Modified</th>
                      <th className="w-24 px-3 py-2 text-right">Actions</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-zinc-800/60">
                    {displayedItems.slice(0, visibleLimit).map((item, idx) => {
                      const staged = stagedPaths.has(item.path);
                      return (
                        <tr
                          key={item.path}
                          onClick={(e) => {
                            if (shouldIgnoreRowClick(e.target)) return;
                            handleSelectRow(idx, item, e.shiftKey);
                          }}
                          onContextMenu={(e) => {
                            e.preventDefault();
                            setMenuState({
                              x: e.clientX,
                              y: e.clientY,
                              item,
                            });
                          }}
                          className={`hover:bg-zinc-800/35 ${
                            item.is_protected ? "" : "cursor-pointer"
                          } ${staged ? "bg-zinc-800/45" : ""}`}
                        >
                          <td className="px-3 py-2 text-center">
                            <input
                              type="checkbox"
                              checked={staged}
                              disabled={item.is_protected}
                              title={
                                item.is_protected
                                  ? item.protection_reason ?? "Protected"
                                  : "Select item (Shift+Click for range)"
                              }
                              onClick={(e) => {
                                e.stopPropagation();
                                handleSelectRow(idx, item, e.shiftKey);
                              }}
                              onChange={() => {}}
                              className="h-4 w-4 rounded border-zinc-700 bg-zinc-950 accent-zinc-200 disabled:opacity-30"
                            />
                          </td>
                          <td className="max-w-2xl px-3 py-2">
                            <div className="flex items-center gap-2">
                              {item.is_dir ? (
                                <Folder className="h-3.5 w-3.5 shrink-0 text-zinc-400" />
                              ) : (
                                <FileWarning className="h-3.5 w-3.5 shrink-0 text-amber-400" />
                              )}
                              <span className="truncate font-mono text-xs text-zinc-100">
                                {item.path}
                              </span>
                            </div>
                            <div className="mt-0.5 truncate text-[11px] text-zinc-500">
                              {item.detail}
                            </div>
                          </td>
                          <td className="px-3 py-2 text-xs text-zinc-500 tabular-nums">
                            {formatUnixSeconds(item.modified_at)}
                          </td>
                          <td className="px-3 py-2 text-right">
                            <div className="inline-flex items-center gap-1.5">
                              <button
                                type="button"
                                title="Open in File Explorer"
                                onClick={() => void handleReveal(item.path)}
                                className="rounded p-1.5 text-zinc-500 hover:bg-zinc-800 hover:text-zinc-200"
                              >
                                <ExternalLink className="h-4 w-4" />
                              </button>
                              <button
                                type="button"
                                disabled={item.is_protected}
                                title={
                                  item.is_protected
                                    ? item.protection_reason ?? "Protected"
                                    : "Delete (Review & Confirm)"
                                }
                                onClick={() =>
                                  onRequestDeleteItem(toStagedItem(item))
                                }
                                className="rounded p-1.5 text-zinc-500 hover:bg-rose-500/15 hover:text-rose-400 disabled:opacity-25"
                              >
                                <Trash2 className="h-4 w-4" />
                              </button>
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>

              {displayedItems.length > visibleLimit && (
                <div className="flex items-center justify-between border-t border-zinc-800/90 bg-[#111113] px-4 py-2.5 text-xs text-zinc-400">
                  <span className="tabular-nums">
                    Showing {visibleLimit} of {displayedItems.length} items
                  </span>
                  <button
                    type="button"
                    onClick={() => setVisibleLimit((n) => n + PAGE_SIZE)}
                    className="rounded-md border border-zinc-700 bg-zinc-900 px-3 py-1.5 text-xs font-medium text-zinc-200 hover:bg-zinc-800"
                  >
                    Show {Math.min(PAGE_SIZE, displayedItems.length - visibleLimit)}{" "}
                    more
                  </button>
                </div>
              )}
            </div>
          )}
        </>
      ) : (
        !scanning && (
          <div className="rounded-lg border border-zinc-800/80 bg-zinc-900/20 px-6 py-14 text-center text-xs text-zinc-500">
            {mode === "empty_folders"
              ? "Scan a drive or folder to find unused empty directories read-only."
              : "Scan Desktop & Start Menu (or a custom folder) for broken .lnk shortcuts read-only."}
          </div>
        )
      )}

      <ContextMenu
        open={Boolean(menuState)}
        x={menuState?.x ?? 0}
        y={menuState?.y ?? 0}
        items={menuActions}
        onClose={() => setMenuState(null)}
      />
    </div>
  );
}
