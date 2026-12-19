import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { open } from "@tauri-apps/plugin-dialog";
import type {
  AppErrorPayload,
  AppMeta,
  AuditLogEntry,
  CleanupPlan,
  CleanupProgress,
  CleanupReport,
  CleanupRulesFile,
  CrashLogSnapshot,
  DriveInfo,
  DuplicateProgress,
  DuplicateScanResult,
  FolderListing,
  HygieneScanResult,
  InstalledApp,
  LeftoverCandidate,
  LockedItemRecord,
  LockPathRequest,
  MemoryActionReport,
  MemorySnapshot,
  PathSafetyStatus,
  RefreshFolderResult,
  ScanAnalytics,
  ScanProgress,
  ScanSummary,
  SimilarScanOptions,
  SimilarScanResult,
  SmartCleanupProgress,
  SmartScanResult,
  SnapshotDiffResult,
  SnapshotSummary,
  StandbyClearResult,
  StartupItem,
  SubmitLockKeyResult,
  UninstallLaunchResult,
} from "../types/diskgate";

export function extractErrorMessage(err: unknown): string {
  if (typeof err === "string") return err;
  if (err && typeof err === "object") {
    const maybe = err as Partial<AppErrorPayload>;
    if (typeof maybe.message === "string") {
      return maybe.code ? `[${maybe.code}] ${maybe.message}` : maybe.message;
    }
    if (err instanceof Error) return err.message;
  }
  return "An unexpected error occurred.";
}

export async function getDrives(): Promise<DriveInfo[]> {
  return invoke<DriveInfo[]>("get_drives");
}

export async function startScan(path: string): Promise<ScanSummary> {
  return invoke<ScanSummary>("start_scan", { path });
}

export async function cancelScan(): Promise<void> {
  return invoke<void>("cancel_scan");
}

export async function getFolderChildren(path: string): Promise<FolderListing> {
  return invoke<FolderListing>("get_folder_children", { path });
}

export async function refreshScannedFolder(
  path: string
): Promise<RefreshFolderResult> {
  return invoke<RefreshFolderResult>("refresh_scanned_folder", { path });
}

export async function previewPathSafety(path: string): Promise<PathSafetyStatus> {
  return invoke<PathSafetyStatus>("preview_path_safety", { path });
}

export async function checkStagedGitRepos(paths: string[]): Promise<string[]> {
  return invoke<string[]>("check_staged_git_repos", { paths });
}

export async function executeCleanupPlan(plan: CleanupPlan): Promise<CleanupReport> {
  return invoke<CleanupReport>("execute_cleanup_plan", { plan });
}

export async function getAuditLog(limit?: number): Promise<AuditLogEntry[]> {
  return invoke<AuditLogEntry[]>("get_audit_log", { limit: limit ?? null });
}

export async function getAuditLogPath(): Promise<string> {
  return invoke<string>("get_audit_log_path");
}

// Phase 2
export async function getCleanupRules(): Promise<CleanupRulesFile> {
  return invoke<CleanupRulesFile>("get_cleanup_rules");
}

export async function scanSmartCleanup(
  searchRoots?: string[],
  ignoreMinAge = false,
  disabledRuleIds?: string[]
): Promise<SmartScanResult> {
  return invoke<SmartScanResult>("scan_smart_cleanup", {
    searchRoots: searchRoots && searchRoots.length > 0 ? searchRoots : null,
    ignoreMinAge,
    disabledRuleIds:
      disabledRuleIds && disabledRuleIds.length > 0 ? disabledRuleIds : null,
  });
}

export async function cancelSmartCleanup(): Promise<void> {
  return invoke<void>("cancel_smart_cleanup");
}

// Phase 3
export async function listInstalledApps(): Promise<InstalledApp[]> {
  return invoke<InstalledApp[]>("list_installed_apps");
}

export async function launchAppUninstaller(
  appName: string,
  uninstallString: string,
  confirmedByUser: boolean
): Promise<UninstallLaunchResult> {
  return invoke<UninstallLaunchResult>("launch_app_uninstaller", {
    appName,
    uninstallString,
    confirmedByUser,
  });
}

export async function openWindowsAppsSettings(): Promise<void> {
  return invoke<void>("open_windows_apps_settings");
}

export async function removeStaleAppEntry(
  appName: string,
  registryScope: string,
  registryKeyName: string,
  confirmedByUser: boolean
): Promise<string> {
  return invoke<string>("remove_stale_app_entry", {
    appName,
    registryScope,
    registryKeyName,
    confirmedByUser,
  });
}

export async function scanAppLeftovers(
  appName: string,
  publisher: string | null,
  installLocation: string | null
): Promise<LeftoverCandidate[]> {
  return invoke<LeftoverCandidate[]>("scan_app_leftovers", {
    appName,
    publisher,
    installLocation,
  });
}

// Phase 4
export async function getMemorySnapshot(): Promise<MemorySnapshot> {
  return invoke<MemorySnapshot>("get_memory_snapshot");
}

export async function trimWorkingSets(
  pids: number[],
  confirmedByUser: boolean
): Promise<MemoryActionReport> {
  return invoke<MemoryActionReport>("trim_working_sets", {
    pids,
    confirmedByUser,
  });
}

export async function terminateProcesses(
  pids: number[],
  confirmedByUser: boolean
): Promise<MemoryActionReport> {
  return invoke<MemoryActionReport>("terminate_processes", {
    pids,
    confirmedByUser,
  });
}

export async function clearStandbyList(
  confirmedByUser: boolean
): Promise<StandbyClearResult> {
  return invoke<StandbyClearResult>("clear_standby_list", {
    confirmedByUser,
  });
}

// Startup Apps
export async function listStartupItems(): Promise<StartupItem[]> {
  return invoke<StartupItem[]>("list_startup_items");
}

export async function setStartupItemEnabled(
  name: string,
  scope: string,
  enabled: boolean,
  confirmedByUser: boolean
): Promise<string> {
  return invoke<string>("set_startup_item_enabled", {
    name,
    scope,
    enabled,
    confirmedByUser,
  });
}

export async function removeStartupRegistryEntry(
  name: string,
  scope: string,
  confirmedByUser: boolean
): Promise<string> {
  return invoke<string>("remove_startup_registry_entry", {
    name,
    scope,
    confirmedByUser,
  });
}

// Phase 5
export async function getScanAnalytics(path?: string): Promise<ScanAnalytics> {
  return invoke<ScanAnalytics>("get_scan_analytics", { path: path ?? null });
}

export async function findDuplicates(
  path: string,
  minSizeBytes: number,
  skipSystemDirs = true
): Promise<DuplicateScanResult> {
  return invoke<DuplicateScanResult>("find_duplicates", {
    path,
    minSizeBytes,
    skipSystemDirs,
  });
}

export async function findSimilarFiles(
  options: SimilarScanOptions
): Promise<SimilarScanResult> {
  return invoke<SimilarScanResult>("find_similar_files", { options });
}

export async function cancelDuplicateScan(): Promise<void> {
  return invoke<void>("cancel_duplicate_scan");
}

export async function revealInExplorer(path: string): Promise<void> {
  return invoke<void>("reveal_in_explorer", { path });
}

export async function getAppMeta(): Promise<AppMeta> {
  return invoke<AppMeta>("get_app_meta");
}

export async function scanEmptyFolders(
  path: string,
  skipSystemDirs = true
): Promise<HygieneScanResult> {
  return invoke<HygieneScanResult>("scan_empty_folders", {
    path,
    skipSystemDirs,
  });
}

export async function scanBrokenShortcuts(
  path?: string | null
): Promise<HygieneScanResult> {
  return invoke<HygieneScanResult>("scan_broken_shortcuts", {
    path: path ?? null,
  });
}

export async function cancelHygieneScan(): Promise<void> {
  return invoke<void>("cancel_hygiene_scan");
}

export async function saveScanSnapshot(
  label?: string
): Promise<SnapshotSummary> {
  return invoke<SnapshotSummary>("save_scan_snapshot", {
    label: label?.trim() ? label.trim() : null,
  });
}

export async function listScanSnapshots(): Promise<SnapshotSummary[]> {
  return invoke<SnapshotSummary[]>("list_scan_snapshots");
}

export async function compareSnapshotWithCurrent(
  snapshotId: string
): Promise<SnapshotDiffResult> {
  return invoke<SnapshotDiffResult>("compare_snapshot_with_current", {
    snapshotId,
  });
}

export async function compareTwoSnapshots(
  olderId: string,
  newerId: string
): Promise<SnapshotDiffResult> {
  return invoke<SnapshotDiffResult>("compare_two_snapshots", {
    olderId,
    newerId,
  });
}

export async function deleteScanSnapshot(snapshotId: string): Promise<boolean> {
  return invoke<boolean>("delete_scan_snapshot", { snapshotId });
}

export async function getCrashLog(limit = 200): Promise<CrashLogSnapshot> {
  return invoke<CrashLogSnapshot>("get_crash_log", { limit });
}

export async function clearCrashLog(confirmedByUser: boolean): Promise<void> {
  return invoke<void>("clear_crash_log", { confirmedByUser });
}

export async function openExternalUrl(url: string): Promise<void> {
  return invoke<void>("open_external_url", { url });
}

export async function listLockedItems(): Promise<LockedItemRecord[]> {
  return invoke<LockedItemRecord[]>("list_locked_items");
}

export async function lockPathWithKeys(
  request: LockPathRequest
): Promise<LockedItemRecord> {
  return invoke<LockedItemRecord>("lock_path_with_keys", { request });
}

export async function importLockedContainer(
  path: string
): Promise<LockedItemRecord> {
  return invoke<LockedItemRecord>("import_locked_container", { path });
}

export async function submitLockedItemKey(
  path: string,
  candidateKey: string
): Promise<SubmitLockKeyResult> {
  return invoke<SubmitLockKeyResult>("submit_locked_item_key", {
    path,
    candidateKey,
  });
}

export async function pruneMissingLockedItem(lockId: string): Promise<boolean> {
  return invoke<boolean>("prune_missing_locked_item", { lockId });
}

export async function listenDuplicateProgress(
  handler: (progress: DuplicateProgress) => void
): Promise<UnlistenFn> {
  return listen<DuplicateProgress>("duplicate:progress", (event) => {
    handler(event.payload);
  });
}

export async function listenCleanupProgress(
  handler: (progress: CleanupProgress) => void
): Promise<UnlistenFn> {
  return listen<CleanupProgress>("cleanup:progress", (event) => {
    handler(event.payload);
  });
}

export async function listenScanProgress(
  handler: (progress: ScanProgress) => void
): Promise<UnlistenFn> {
  return listen<ScanProgress>("scan:progress", (event) => {
    handler(event.payload);
  });
}

export async function listenSmartCleanupProgress(
  handler: (progress: SmartCleanupProgress) => void
): Promise<UnlistenFn> {
  return listen<SmartCleanupProgress>("smart_cleanup:progress", (event) => {
    handler(event.payload);
  });
}

export async function pickFolderDialog(
  title = "Select Folder to Scan (Read-Only)"
): Promise<string | null> {
  const selected = await open({
    directory: true,
    multiple: false,
    title,
  });
  if (typeof selected === "string") {
    return selected;
  }
  return null;
}

export async function pickFileDialog(
  title = "Select File",
  filters?: Array<{ name: string; extensions: string[] }>
): Promise<string | null> {
  const selected = await open({
    directory: false,
    multiple: false,
    title,
    filters,
  });
  if (typeof selected === "string") {
    return selected;
  }
  return null;
}
