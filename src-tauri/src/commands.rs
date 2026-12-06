use crate::error::AppError;
use crate::safety::executor::{
    default_audit_log_path, execute_cleanup_plan as run_cleanup_plan, read_audit_log,
    AuditLogEntry, CleanupPlan, CleanupReport,
};
use crate::safety::guard::{preview_path_status, PathSafetyStatus};
use crate::scanner::{
    get_children, list_drives, scan_directory, DriveInfo, FolderListing, ScanSummary, ScannerState,
};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use tauri::Emitter;

struct ScanningResetGuard {
    flag: Arc<AtomicBool>,
}

impl Drop for ScanningResetGuard {
    fn drop(&mut self) {
        self.flag.store(false, Ordering::SeqCst);
    }
}

#[tauri::command]
pub fn get_drives() -> Result<Vec<DriveInfo>, AppError> {
    Ok(list_drives())
}

#[tauri::command]
pub async fn start_scan(
    app: tauri::AppHandle,
    state: tauri::State<'_, ScannerState>,
    path: String,
) -> Result<ScanSummary, AppError> {
    if path.trim().is_empty() {
        return Err(AppError::InvalidInput("Scan path cannot be empty".to_string()));
    }

    if state
        .is_scanning
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        return Err(AppError::ScanInProgress);
    }

    let _reset_guard = ScanningResetGuard {
        flag: Arc::clone(&state.is_scanning),
    };

    state.cancel_flag.store(false, Ordering::SeqCst);

    let cancel_flag = Arc::clone(&state.cancel_flag);
    let last_index = Arc::clone(&state.last_index);
    let target = PathBuf::from(&path);

    let result = tauri::async_runtime::spawn_blocking(move || {
        scan_directory(&target, &cancel_flag, |progress| {
            let _ = app.emit("scan:progress", progress);
        })
    })
    .await
    .map_err(|e| AppError::Internal(format!("Scanner task failed: {}", e)))?;

    let (summary, index) = result?;

    let mut guard = last_index
        .write()
        .map_err(|_| AppError::Internal("Failed to acquire scan index lock".to_string()))?;
    *guard = Some(index);

    Ok(summary)
}

#[tauri::command]
pub fn cancel_scan(state: tauri::State<'_, ScannerState>) -> Result<(), AppError> {
    state.cancel_flag.store(true, Ordering::SeqCst);
    Ok(())
}

#[tauri::command]
pub fn get_folder_children(
    state: tauri::State<'_, ScannerState>,
    path: String,
) -> Result<FolderListing, AppError> {
    let guard = state
        .last_index
        .read()
        .map_err(|_| AppError::Internal("Failed to acquire scan index lock".to_string()))?;

    let index = guard
        .as_ref()
        .ok_or_else(|| AppError::NotFound("No scan results available. Run a scan first.".to_string()))?;

    get_children(index, &path)
}

#[tauri::command]
pub fn preview_path_safety(path: String) -> PathSafetyStatus {
    preview_path_status(std::path::Path::new(&path))
}

#[tauri::command]
pub fn execute_cleanup_plan(plan: CleanupPlan) -> Result<CleanupReport, AppError> {
    let audit_path = default_audit_log_path()?;
    run_cleanup_plan(plan, &audit_path)
}

#[tauri::command]
pub fn get_audit_log(limit: Option<usize>) -> Result<Vec<AuditLogEntry>, AppError> {
    let audit_path = default_audit_log_path()?;
    read_audit_log(&audit_path, limit)
}

#[tauri::command]
pub fn get_audit_log_path() -> Result<String, AppError> {
    let audit_path = default_audit_log_path()?;
    Ok(audit_path.to_string_lossy().to_string())
}
