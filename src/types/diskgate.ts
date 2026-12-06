export type NavTab = "overview" | "explorer" | "queue" | "audit";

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
  protection_reason: string | null;
}

export interface LargestFileEntry {
  name: string;
  path: string;
  size: number;
  modified_at: number | null;
  is_protected: boolean;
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
}

export interface CleanupItem {
  path: string;
  expected_size_bytes: number;
  is_dir: boolean;
  source: string;
}

export interface CleanupPlan {
  items: CleanupItem[];
  confirmed_by_user: boolean;
  allow_git_override: boolean;
}

export interface CleanupItemOutcome {
  path: string;
  size_bytes: number;
  status: string;
  error: string | null;
  timestamp: string;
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
