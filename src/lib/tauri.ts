import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { open } from "@tauri-apps/plugin-dialog";
import type {
  AppErrorPayload,
  AuditLogEntry,
  CleanupPlan,
  CleanupReport,
  DriveInfo,
  FolderListing,
  PathSafetyStatus,
  ScanProgress,
  ScanSummary,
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

export async function previewPathSafety(path: string): Promise<PathSafetyStatus> {
  return invoke<PathSafetyStatus>("preview_path_safety", { path });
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

export async function listenScanProgress(
  handler: (progress: ScanProgress) => void
): Promise<UnlistenFn> {
  return listen<ScanProgress>("scan:progress", (event) => {
    handler(event.payload);
  });
}

export async function pickFolderDialog(): Promise<string | null> {
  const selected = await open({
    directory: true,
    multiple: false,
    title: "Select Folder to Scan (Read-Only)",
  });
  if (typeof selected === "string") {
    return selected;
  }
  return null;
}
