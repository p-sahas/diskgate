use crate::analyzer::{
    analyze_scan_index, find_duplicates_with_progress, DuplicateScanResult, DuplicateScannerState,
    ScanAnalytics,
};
use crate::app_manager::{
    launch_app_uninstaller as run_launch_uninstaller, list_installed_apps as fetch_installed_apps,
    open_windows_apps_settings as launch_windows_apps_settings,
    remove_stale_app_entry as run_remove_stale_app_entry,
    scan_app_leftovers as find_app_leftovers, InstalledApp, LeftoverCandidate,
    UninstallLaunchResult,
};
use crate::cleaner::{
    load_cleanup_rules, scan_smart_cleanup as run_smart_cleanup, CleanupRulesFile, SmartScanResult,
};
use crate::error::AppError;
use crate::memory::{
    clear_standby_list as run_clear_standby_list, get_memory_snapshot as collect_memory_snapshot,
    terminate_processes as run_terminate_processes, trim_working_sets as run_trim_working_sets,
    MemoryActionReport, MemorySnapshot, StandbyClearResult,
};
use crate::safety::executor::{
    default_audit_log_path, execute_cleanup_plan as run_cleanup_plan, read_audit_log,
    AuditLogEntry, CleanupPlan, CleanupReport,
};
use crate::safety::guard::{preview_path_status, PathSafetyStatus};
use crate::scanner::{
    get_children, list_drives, refresh_subtree, scan_directory, DriveInfo, FolderListing,
    RefreshFolderResult, ScanSummary, ScannerState,
};
use crate::startup::{
    list_startup_items as fetch_startup_items,
    remove_startup_registry_entry as run_remove_startup_registry_entry,
    set_startup_item_enabled as run_set_startup_item_enabled, StartupItem,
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
pub async fn refresh_scanned_folder(
    state: tauri::State<'_, ScannerState>,
    path: String,
) -> Result<RefreshFolderResult, AppError> {
    if path.trim().is_empty() {
        return Err(AppError::InvalidInput(
            "Refresh path cannot be empty".to_string(),
        ));
    }
    if state.is_scanning.load(Ordering::SeqCst) {
        return Err(AppError::ScanInProgress);
    }

    state.cancel_flag.store(false, Ordering::SeqCst);
    let last_index = Arc::clone(&state.last_index);
    let cancel_flag = Arc::clone(&state.cancel_flag);

    tauri::async_runtime::spawn_blocking(move || {
        let mut guard = last_index
            .write()
            .map_err(|_| AppError::Internal("Failed to acquire scan index lock".to_string()))?;
        let index = guard.as_mut().ok_or_else(|| {
            AppError::NotFound("No scan results available. Run a scan first.".to_string())
        })?;
        refresh_subtree(index, &path, &cancel_flag)
    })
    .await
    .map_err(|e| AppError::Internal(format!("Folder refresh task failed: {}", e)))?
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

// --- Phase 2: Declarative Smart Cleanup ---

#[tauri::command]
pub fn get_cleanup_rules() -> Result<CleanupRulesFile, AppError> {
    load_cleanup_rules()
}

#[tauri::command]
pub async fn scan_smart_cleanup(
    search_roots: Option<Vec<String>>,
    ignore_min_age: Option<bool>,
) -> Result<SmartScanResult, AppError> {
    let bypass_age = ignore_min_age.unwrap_or(false);
    tauri::async_runtime::spawn_blocking(move || run_smart_cleanup(search_roots, bypass_age))
        .await
        .map_err(|e| AppError::Internal(format!("Smart cleanup scan failed: {}", e)))?
}

// --- Phase 3: Supervised App Manager & Leftover Scanner ---

#[tauri::command]
pub async fn list_installed_apps() -> Result<Vec<InstalledApp>, AppError> {
    tauri::async_runtime::spawn_blocking(fetch_installed_apps)
        .await
        .map_err(|e| AppError::Internal(format!("App enumeration failed: {}", e)))?
}

#[tauri::command]
pub fn launch_app_uninstaller(
    app_name: String,
    uninstall_string: String,
    confirmed_by_user: bool,
) -> Result<UninstallLaunchResult, AppError> {
    let audit_path = default_audit_log_path()?;
    run_launch_uninstaller(&app_name, &uninstall_string, confirmed_by_user, &audit_path)
}

#[tauri::command]
pub fn open_windows_apps_settings() -> Result<(), AppError> {
    launch_windows_apps_settings()
}

#[tauri::command]
pub fn remove_stale_app_entry(
    app_name: String,
    registry_scope: String,
    registry_key_name: String,
    confirmed_by_user: bool,
) -> Result<String, AppError> {
    let audit_path = default_audit_log_path()?;
    run_remove_stale_app_entry(
        &app_name,
        &registry_scope,
        &registry_key_name,
        confirmed_by_user,
        &audit_path,
    )
}

#[tauri::command]
pub async fn scan_app_leftovers(
    app_name: String,
    publisher: Option<String>,
    install_location: Option<String>,
) -> Result<Vec<LeftoverCandidate>, AppError> {
    tauri::async_runtime::spawn_blocking(move || {
        find_app_leftovers(
            &app_name,
            publisher.as_deref(),
            install_location.as_deref(),
        )
    })
    .await
    .map_err(|e| AppError::Internal(format!("Leftover scan failed: {}", e)))?
}

// --- Phase 4: Supervised Memory (RAM) Manager ---

#[tauri::command]
pub async fn get_memory_snapshot() -> Result<MemorySnapshot, AppError> {
    tauri::async_runtime::spawn_blocking(collect_memory_snapshot)
        .await
        .map_err(|e| AppError::Internal(format!("Memory snapshot failed: {}", e)))?
}

#[tauri::command]
pub fn trim_working_sets(
    pids: Vec<u32>,
    confirmed_by_user: bool,
) -> Result<MemoryActionReport, AppError> {
    let audit_path = default_audit_log_path()?;
    run_trim_working_sets(pids, confirmed_by_user, &audit_path)
}

#[tauri::command]
pub fn terminate_processes(
    pids: Vec<u32>,
    confirmed_by_user: bool,
) -> Result<MemoryActionReport, AppError> {
    let audit_path = default_audit_log_path()?;
    run_terminate_processes(pids, confirmed_by_user, &audit_path)
}

#[tauri::command]
pub fn clear_standby_list(confirmed_by_user: bool) -> Result<StandbyClearResult, AppError> {
    let audit_path = default_audit_log_path()?;
    run_clear_standby_list(confirmed_by_user, &audit_path)
}

// --- Startup Apps Manager ---

#[tauri::command]
pub async fn list_startup_items() -> Result<Vec<StartupItem>, AppError> {
    tauri::async_runtime::spawn_blocking(fetch_startup_items)
        .await
        .map_err(|e| AppError::Internal(format!("Startup scan failed: {}", e)))?
}

#[tauri::command]
pub fn set_startup_item_enabled(
    name: String,
    scope: String,
    enabled: bool,
    confirmed_by_user: bool,
) -> Result<String, AppError> {
    let audit_path = default_audit_log_path()?;
    run_set_startup_item_enabled(&name, &scope, enabled, confirmed_by_user, &audit_path)
}

#[tauri::command]
pub fn remove_startup_registry_entry(
    name: String,
    scope: String,
    confirmed_by_user: bool,
) -> Result<String, AppError> {
    let audit_path = default_audit_log_path()?;
    run_remove_startup_registry_entry(&name, &scope, confirmed_by_user, &audit_path)
}

// --- Phase 5: Analytics & Two-Pass blake3 Duplicate Finder ---

#[tauri::command]
pub fn get_scan_analytics(
    state: tauri::State<'_, ScannerState>,
    path: Option<String>,
) -> Result<ScanAnalytics, AppError> {
    let guard = state
        .last_index
        .read()
        .map_err(|_| AppError::Internal("Failed to acquire scan index lock".to_string()))?;

    let index = guard
        .as_ref()
        .ok_or_else(|| AppError::NotFound("No scan results available. Run a scan first.".to_string()))?;

    analyze_scan_index(index, path.as_deref())
}

#[tauri::command]
pub async fn find_duplicates(
    app: tauri::AppHandle,
    state: tauri::State<'_, DuplicateScannerState>,
    path: String,
    min_size_bytes: u64,
) -> Result<DuplicateScanResult, AppError> {
    if path.trim().is_empty() {
        return Err(AppError::InvalidInput(
            "Duplicate scan path cannot be empty".to_string(),
        ));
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
    let target = PathBuf::from(&path);

    tauri::async_runtime::spawn_blocking(move || {
        find_duplicates_with_progress(&target, min_size_bytes, &cancel_flag, |progress| {
            let _ = app.emit("duplicate:progress", progress);
        })
    })
    .await
    .map_err(|e| AppError::Internal(format!("Duplicate scan task failed: {}", e)))?
}

#[tauri::command]
pub fn cancel_duplicate_scan(
    state: tauri::State<'_, DuplicateScannerState>,
) -> Result<(), AppError> {
    state.cancel_flag.store(true, Ordering::SeqCst);
    Ok(())
}

pub fn normalize_explorer_target(raw: &str) -> Result<String, AppError> {
    let mut clean = crate::safety::guard::strip_verbatim_prefix(raw.trim()).replace('/', r"\");
    if clean.is_empty() {
        return Err(AppError::InvalidInput("Path cannot be empty".to_string()));
    }
    if clean.contains('"') {
        return Err(AppError::SafetyViolation {
            path: clean,
            reason: "Path contains invalid quote character".to_string(),
        });
    }
    if clean.len() == 2 && clean.as_bytes()[1] == b':' && clean.as_bytes()[0].is_ascii_alphabetic() {
        clean.push('\\');
    } else {
        while clean.ends_with('\\') && !(clean.len() == 3 && clean.as_bytes()[1] == b':') {
            clean.pop();
        }
    }
    Ok(clean)
}

pub fn format_explorer_select_arg(clean_path: &str) -> String {
    format!("/select,\"{}\"", clean_path)
}

#[tauri::command]
pub fn reveal_in_explorer(path: String) -> Result<(), AppError> {
    let clean = normalize_explorer_target(&path)?;
    let target = std::path::Path::new(&clean);
    if !target.exists() {
        return Err(AppError::NotFound(clean));
    }

    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let bytes = clean.as_bytes();
        let is_drive_root =
            bytes.len() == 3 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' && bytes[2] == b'\\';

        if is_drive_root {
            std::process::Command::new("explorer.exe")
                .arg(&clean)
                .spawn()
                .map_err(|e| AppError::Io(format!("Failed to launch explorer.exe: {}", e)))?;
        } else {
            std::process::Command::new("explorer.exe")
                .raw_arg(format_explorer_select_arg(&clean))
                .spawn()
                .map_err(|e| AppError::Io(format!("Failed to launch explorer.exe: {}", e)))?;
        }
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn formats_explorer_select_arg_with_backslashes_and_quotes() {
        let normalized =
            normalize_explorer_target(r"\\?\C:/Users/Test Name/AppData/Local/cache/").unwrap();
        assert_eq!(normalized, r"C:\Users\Test Name\AppData\Local\cache");
        assert_eq!(
            format_explorer_select_arg(&normalized),
            r#"/select,"C:\Users\Test Name\AppData\Local\cache""#
        );
    }
}
