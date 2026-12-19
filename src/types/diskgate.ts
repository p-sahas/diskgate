export type NavTab =
  | "overview"
  | "explorer"
  | "cleanup"
  | "duplicates"
  | "hygiene"
  | "apps"
  | "startup"
  | "memory"
  | "filelock"
  | "queue"
  | "audit";

export interface DriveInfo {
  name: string;
  mount_point: string;
  file_system: string;
  disk_kind: string;
  total_bytes: number;
  available_bytes: number;
  used_bytes: number;
  usage_percent: number;
  is_removable: boolean;
  recycle_bin_max_bytes: number | null;
  recycle_bin_disabled: boolean;
}

export interface ScanProgress {
  root_path: string;
  files_scanned: number;
  dirs_scanned: number;
  bytes_scanned: number;
  current_path: string;
  elapsed_ms: number;
}

export interface FolderEntry {
  id: number;
  name: string;
  path: string;
  size: number;
  is_dir: boolean;
  file_count: number;
  percent_of_parent: number;
  modified_at: number | null;
  is_protected: boolean;
  is_git_repo: boolean;
  protection_reason: string | null;
}

export interface LargestFileEntry {
  name: string;
  path: string;
  size: number;
  modified_at: number | null;
  is_protected: boolean;
  is_git_repo: boolean;
  protection_reason: string | null;
}

export interface BreadcrumbItem {
  name: string;
  path: string;
}

export interface ScanSummary {
  root_path: string;
  total_bytes: number;
  total_files: number;
  total_dirs: number;
  skipped_entries: number;
  duration_ms: number;
  top_level_entries: FolderEntry[];
  largest_files: LargestFileEntry[];
}

export interface FolderListing {
  current_path: string;
  parent_path: string | null;
  total_size: number;
  breadcrumbs: BreadcrumbItem[];
  entries: FolderEntry[];
}

export interface RefreshFolderResult {
  summary: ScanSummary;
  listing: FolderListing;
}

export interface StartupItem {
  id: string;
  name: string;
  command: string;
  scope: string;
  location: string;
  file_path: string | null;
  enabled: boolean;
  is_missing_on_disk: boolean;
  is_protected: boolean;
  protection_reason: string | null;
  can_toggle: boolean;
  can_remove_registry: boolean;
}

export interface PathSafetyStatus {
  allowed: boolean;
  is_git_repo: boolean;
  reason: string | null;
}

export interface StagedItem {
  path: string;
  name: string;
  size: number;
  is_dir: boolean;
  source: string;
  is_git_repo?: boolean;
}

export interface CleanupItem {
  path: string;
  expected_size_bytes: number;
  is_dir: boolean;
  source: string;
}

export type DeleteMode = "recycle_bin" | "force_permanent";

export interface CleanupPlan {
  items: CleanupItem[];
  confirmed_by_user: boolean;
  allow_git_override: boolean;
  delete_mode: DeleteMode;
  force_confirmed: boolean;
  schedule_reboot_if_locked: boolean;
}

export interface CleanupItemOutcome {
  path: string;
  size_bytes: number;
  status: string;
  error: string | null;
  timestamp: string;
  is_dir?: boolean;
  failure_code?: string | null;
}

export interface CleanupReport {
  plan_id: string;
  executed_at: string;
  total_requested: number;
  succeeded: number;
  blocked: number;
  failed: number;
  bytes_freed: number;
  outcomes: CleanupItemOutcome[];
}

export interface CleanupProgress {
  completed: number;
  total: number;
  current_path: string;
  mode: string;
}

export interface AuditLogEntry {
  id: string;
  timestamp: string;
  plan_id: string;
  action: string;
  path: string;
  size_bytes: number;
  status: string;
  error: string | null;
  source: string;
}

export interface AppErrorPayload {
  code: string;
  message: string;
}

// --- Phase 2: Declarative Smart Cleanup ---

export interface CleanupRule {
  id: string;
  name: string;
  category: string;
  risk: string;
  description: string;
  paths: string[];
  match_dir_name: string | null;
  require_sibling_file: string | null;
  min_age_days: number | null;
}

export interface CleanupRulesFile {
  version: number;
  rules: CleanupRule[];
}

export interface CleanupCandidate {
  rule_id: string;
  rule_name: string;
  category: string;
  risk: string;
  description: string;
  path: string;
  size_bytes: number;
  file_count: number;
  is_dir: boolean;
  age_days: number | null;
  is_protected: boolean;
  is_git_repo: boolean;
  protection_reason: string | null;
}

export interface SmartScanResult {
  rules_evaluated: number;
  search_roots: string[];
  total_reclaimable_bytes: number;
  candidates: CleanupCandidate[];
}

export interface SmartCleanupProgress {
  rules_done: number;
  total_rules: number;
  current_rule: string;
  current_path: string;
  candidates_found: number;
  bytes_found: number;
  elapsed_ms: number;
}

// --- Phase 3: Supervised App Manager ---

export interface InstalledApp {
  id: string;
  name: string;
  publisher: string | null;
  version: string | null;
  install_date: string | null;
  estimated_size_bytes: number;
  install_location: string | null;
  uninstall_string: string | null;
  source: string;
  can_uninstall_interactively: boolean;
  last_used_heuristic: string | null;
  is_missing_on_disk: boolean;
  missing_reason: string | null;
  registry_scope: string | null;
  registry_key_name: string | null;
}

export interface UninstallLaunchResult {
  app_name: string;
  launched_command: string;
  pid: number | null;
  message: string;
}

export interface LeftoverCandidate {
  path: string;
  name: string;
  size_bytes: number;
  file_count: number;
  matched_reason: string;
  is_protected: boolean;
  protection_reason: string | null;
}

// --- Phase 4: Supervised Memory (RAM) Manager ---

export interface ProcessItem {
  pid: number;
  name: string;
  exe_path: string | null;
  memory_bytes: number;
  virtual_memory_bytes: number;
  cpu_percent: number;
  is_protected: boolean;
  protection_reason: string | null;
}

export interface ProcessGroup {
  name: string;
  process_count: number;
  total_memory_bytes: number;
  total_virtual_bytes: number;
  pids: number[];
  is_protected: boolean;
  protection_reason: string | null;
  processes: ProcessItem[];
}

export interface MemorySnapshot {
  total_ram_bytes: number;
  used_ram_bytes: number;
  available_ram_bytes: number;
  ram_usage_percent: number;
  total_swap_bytes: number;
  used_swap_bytes: number;
  swap_usage_percent: number;
  is_elevated: boolean;
  process_count: number;
  groups: ProcessGroup[];
}

export interface MemoryItemOutcome {
  pid: number;
  name: string;
  status: string;
  before_bytes: number;
  after_bytes: number;
  reclaimed_bytes: number;
  error: string | null;
}

export interface MemoryActionReport {
  action: string;
  total_requested: number;
  succeeded: number;
  blocked: number;
  failed: number;
  total_reclaimed_bytes: number;
  outcomes: MemoryItemOutcome[];
}

export interface StandbyClearResult {
  cleared: boolean;
  before_available_bytes: number;
  after_available_bytes: number;
  message: String;
}

// --- Phase 5: Analytics & Duplicate Finder ---

export interface ExtensionStat {
  extension: string;
  total_bytes: number;
  file_count: number;
  percent: number;
}

export interface AgeBucketStat {
  label: string;
  total_bytes: number;
  file_count: number;
  percent: number;
}

export interface TreemapNode {
  name: string;
  path: string;
  size: number;
  is_dir: boolean;
  percent: number;
}

export interface ScanAnalytics {
  root_path: string;
  current_path: string;
  total_bytes: number;
  extensions: ExtensionStat[];
  age_buckets: AgeBucketStat[];
  treemap: TreemapNode[];
}

export interface DuplicateFileEntry {
  path: string;
  name: string;
  modified_at: number | null;
  is_protected: boolean;
  is_git_repo: boolean;
  protection_reason: string | null;
}

export interface DuplicateGroup {
  hash: string;
  file_size: number;
  wasted_bytes: number;
  files: DuplicateFileEntry[];
}

export interface DuplicateScanResult {
  root_path: string;
  min_size_bytes: number;
  files_examined: number;
  bytes_hashed: number;
  total_wasted_bytes: number;
  duration_ms: number;
  groups: DuplicateGroup[];
}

export interface DuplicateProgress {
  stage: string;
  files_examined: number;
  candidates_hashed: number;
  total_candidates: number;
  bytes_hashed: number;
  elapsed_ms: number;
}

export type SimilarMode =
  | "exact"
  | "similar_images"
  | "similar_names"
  | "similar_text";

export interface SimilarFileEntry {
  path: string;
  name: string;
  size: number;
  modified_at: number | null;
  similarity_percent: number;
  detail: string | null;
  is_protected: boolean;
  is_git_repo: boolean;
  protection_reason: string | null;
}

export interface SimilarGroup {
  id: string;
  mode: string;
  reason: string;
  avg_similarity: number;
  potential_savings_bytes: number;
  files: SimilarFileEntry[];
}

export interface SimilarScanResult {
  roots: string[];
  mode: string;
  min_size_bytes: number;
  similarity_threshold: number;
  files_examined: number;
  candidates_analyzed: number;
  total_savings_bytes: number;
  duration_ms: number;
  groups: SimilarGroup[];
}

export interface SimilarScanOptions {
  paths: string[];
  mode: Exclude<SimilarMode, "exact">;
  min_size_bytes: number;
  similarity_threshold: number;
  skip_system_dirs: boolean;
}

export interface AppMeta {
  version: string;
  is_elevated: boolean;
}

// --- v1.0.0: Empty Folders, Broken Shortcuts, Snapshots, Diagnostics & Updates ---

export interface HygieneItem {
  path: string;
  name: string;
  kind: "empty_folder" | "broken_shortcut" | string;
  detail: string;
  size_bytes: number;
  modified_at: number | null;
  is_dir: boolean;
  is_protected: boolean;
  is_git_repo: boolean;
  protection_reason: string | null;
}

export interface HygieneScanResult {
  mode: string;
  roots: string[];
  items_examined: number;
  duration_ms: number;
  items: HygieneItem[];
}

export interface SnapshotSummary {
  id: string;
  created_at: string;
  root_path: string;
  total_bytes: number;
  total_files: number;
  total_dirs: number;
  label: string | null;
  folder_count: number;
}

export interface FolderDeltaEntry {
  path: string;
  name: string;
  before_bytes: number;
  after_bytes: number;
  delta_bytes: number;
  status: "grown" | "shrunk" | "new" | "removed" | string;
}

export interface SnapshotDiffResult {
  root_path: string;
  older_label: string;
  newer_label: string;
  older_total_bytes: number;
  newer_total_bytes: number;
  total_delta_bytes: number;
  entries: FolderDeltaEntry[];
}

export interface CrashLogSnapshot {
  path: string;
  lines: string[];
  size_bytes: number;
}

export interface UpdateCheckResult {
  currentVersion: string;
  latestVersion: string;
  updateAvailable: boolean;
  releaseUrl: string;
  publishedAt: string | null;
}

// --- Dual-Key Encrypted File Lock (.dglock) ---

export type OriginalCleanupMode = "recycle_bin" | "permanent";

export interface LockedItemRecord {
  lock_id: string;
  display_name: string;
  locked_path: string;
  original_path: string;
  item_kind: "file" | "dir" | string;
  original_size_bytes: number;
  container_size_bytes: number;
  entry_count: number;
  locked_at: string;
  hint: string | null;
  exists_on_disk: boolean;
}

export interface LockPathRequest {
  path: string;
  unlock_key: string;
  delete_key: string;
  hint: string | null;
  confirmed_by_user: boolean;
  allow_git_override: boolean;
  original_cleanup_mode: OriginalCleanupMode;
  permanent_erase_confirmed: boolean;
}

export interface SubmitLockKeyResult {
  outcome: "unlocked" | "delete_key_matched" | string;
  lock_id: string;
  display_name: string;
  locked_path: string;
  restored_path: string | null;
  container_size_bytes: number;
  item_kind: "file" | "dir" | string;
}
