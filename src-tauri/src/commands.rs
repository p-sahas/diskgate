use crate::analyzer::hygiene::{
    scan_broken_shortcuts as run_scan_broken_shortcuts,
    scan_empty_folders as run_scan_empty_folders, HygieneScanResult, HygieneScannerState,
};
use crate::analyzer::similar::{
    find_similar_files_with_progress, resolve_scan_roots, SimilarScanOptions, SimilarScanResult,
};
use crate::analyzer::{
    analyze_scan_index, find_duplicates_multi_with_progress, DuplicateScanResult,
    DuplicateScannerState, ScanAnalytics,
};
use crate::app_manager::{
    launch_app_uninstaller as run_launch_uninstaller, list_installed_apps as fetch_installed_apps,
    open_external_url as launch_allowlisted_url,
    open_windows_apps_settings as launch_windows_apps_settings,
    remove_stale_app_entry as run_remove_stale_app_entry,
    scan_app_leftovers as find_app_leftovers, InstalledApp, LeftoverCandidate,
    UninstallLaunchResult,
};
use crate::cleaner::{
    load_cleanup_rules, scan_smart_cleanup_with_progress as run_smart_cleanup_with_progress,
    CleanupRulesFile, SmartCleanupState, SmartScanResult,
};
use crate::error::AppError;
use crate::memory::{
    clear_standby_list as run_clear_standby_list, get_memory_snapshot as collect_memory_snapshot,
    terminate_processes as run_terminate_processes, trim_working_sets as run_trim_working_sets,
    MemoryActionReport, MemorySnapshot, StandbyClearResult,
};
use crate::safety::executor::{
    append_crash_log, clear_crash_log as run_clear_crash_log, default_audit_log_path,
    execute_cleanup_plan_with_progress, extract_panic_message, read_audit_log,
    read_crash_log as run_read_crash_log, AuditLogEntry, CleanupPlan, CleanupReport,
    CleanupState, CrashLogSnapshot,
};
use crate::safety::file_lock::{
    import_locked_container as run_import_locked_container,
    list_locked_items as run_list_locked_items,
    lock_path_with_keys as run_lock_path_with_keys,
    prune_missing_locked_item as run_prune_missing_locked_item,
    submit_locked_item_key as run_submit_locked_item_key, LockPathRequest, LockedItemRecord,
    SubmitLockKeyResult,
};
use crate::safety::guard::{
    find_git_containing_paths, preview_path_status, PathSafetyStatus,
};
use crate::scanner::snapshots::{
    build_snapshot_from_index, delete_snapshot, diff_snapshots, get_snapshot_by_id,
    list_snapshots, save_snapshot, SnapshotDiffResult, SnapshotSummary,
};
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
pub async fn get_drives() -> Result<Vec<DriveInfo>, AppError> {
    tauri::async_runtime::spawn_blocking(list_drives)
        .await
        .map_err(|e| AppError::Internal(format!("Drive enumeration failed: {}", e)))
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
pub async fn get_folder_children(
    state: tauri::State<'_, ScannerState>,
    path: String,
) -> Result<FolderListing, AppError> {
    let last_index = Arc::clone(&state.last_index);
    tauri::async_runtime::spawn_blocking(move || {
        let guard = last_index
            .read()
            .map_err(|_| AppError::Internal("Failed to acquire scan index lock".to_string()))?;

        let index = guard.as_ref().ok_or_else(|| {
            AppError::NotFound("No scan results available. Run a scan first.".to_string())
        })?;

        get_children(index, &path)
    })
    .await
    .map_err(|e| AppError::Internal(format!("Folder lookup failed: {}", e)))?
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
pub async fn preview_path_safety(path: String) -> Result<PathSafetyStatus, AppError> {
    tauri::async_runtime::spawn_blocking(move || preview_path_status(std::path::Path::new(&path)))
        .await
        .map_err(|e| AppError::Internal(format!("Safety preview failed: {}", e)))
}

#[tauri::command]
pub async fn check_staged_git_repos(paths: Vec<String>) -> Result<Vec<String>, AppError> {
    tauri::async_runtime::spawn_blocking(move || find_git_containing_paths(&paths))
        .await
        .map_err(|e| AppError::Internal(format!("Git repository preflight failed: {}", e)))
}

#[tauri::command]
pub async fn execute_cleanup_plan(
    app: tauri::AppHandle,
    state: tauri::State<'_, CleanupState>,
    plan: CleanupPlan,
) -> Result<CleanupReport, AppError> {
    if state
        .is_running
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        return Err(AppError::InvalidInput(
            "A cleanup task is already running. Please wait for it to finish.".to_string(),
        ));
    }

    let _reset_guard = ScanningResetGuard {
        flag: Arc::clone(&state.is_running),
    };

    let audit_path = default_audit_log_path()?;
    tauri::async_runtime::spawn_blocking(move || {
        let handle = std::thread::Builder::new()
            .name("diskgate-cleanup".to_string())
            .stack_size(8 * 1024 * 1024)
            .spawn(move || {
                let attempt = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                    let mut last_emit: Option<std::time::Instant> = None;
                    execute_cleanup_plan_with_progress(plan, &audit_path, |progress| {
                        let should_emit = progress.completed == 0
                            || progress.completed >= progress.total
                            || last_emit
                                .map(|prev| prev.elapsed().as_millis() >= 80)
                                .unwrap_or(true);
                        if should_emit {
                            last_emit = Some(std::time::Instant::now());
                            let _ = app.emit("cleanup:progress", progress);
                        }
                    })
                }));

                match attempt {
                    Ok(res) => res,
                    Err(payload) => {
                        let msg = extract_panic_message(&*payload);
                        append_crash_log("cleanup_thread_panic", &msg);
                        Err(AppError::Internal(format!(
                            "Cleanup worker encountered an unexpected error: {}",
                            msg
                        )))
                    }
                }
            })
            .map_err(|e| AppError::Internal(format!("Failed to start cleanup thread: {}", e)))?;

        match handle.join() {
            Ok(res) => res,
            Err(payload) => {
                let msg = extract_panic_message(&*payload);
                append_crash_log("cleanup_join_panic", &msg);
                Err(AppError::Internal(format!(
                    "Cleanup thread terminated unexpectedly: {}",
                    msg
                )))
            }
        }
    })
    .await
    .map_err(|e| AppError::Internal(format!("Cleanup execution task failed: {}", e)))?
}

#[tauri::command]
pub async fn get_audit_log(limit: Option<usize>) -> Result<Vec<AuditLogEntry>, AppError> {
    let audit_path = default_audit_log_path()?;
    tauri::async_runtime::spawn_blocking(move || read_audit_log(&audit_path, limit))
        .await
        .map_err(|e| AppError::Internal(format!("Audit log read failed: {}", e)))?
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
    app: tauri::AppHandle,
    state: tauri::State<'_, SmartCleanupState>,
    search_roots: Option<Vec<String>>,
    ignore_min_age: Option<bool>,
    disabled_rule_ids: Option<Vec<String>>,
) -> Result<SmartScanResult, AppError> {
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
    let bypass_age = ignore_min_age.unwrap_or(false);

    tauri::async_runtime::spawn_blocking(move || {
        run_smart_cleanup_with_progress(
            search_roots,
            bypass_age,
            disabled_rule_ids,
            &cancel_flag,
            |progress| {
                let _ = app.emit("smart_cleanup:progress", progress);
            },
        )
    })
    .await
    .map_err(|e| AppError::Internal(format!("Smart cleanup scan failed: {}", e)))?
}

#[tauri::command]
pub fn cancel_smart_cleanup(state: tauri::State<'_, SmartCleanupState>) -> Result<(), AppError> {
    state.cancel_flag.store(true, Ordering::SeqCst);
    Ok(())
}

// --- Phase 3: Supervised App Manager & Leftover Scanner ---

#[tauri::command]
pub async fn list_installed_apps() -> Result<Vec<InstalledApp>, AppError> {
    tauri::async_runtime::spawn_blocking(fetch_installed_apps)
        .await
        .map_err(|e| AppError::Internal(format!("App enumeration failed: {}", e)))?
}

#[tauri::command]
pub async fn launch_app_uninstaller(
    app_name: String,
    uninstall_string: String,
    confirmed_by_user: bool,
) -> Result<UninstallLaunchResult, AppError> {
    let audit_path = default_audit_log_path()?;
    tauri::async_runtime::spawn_blocking(move || {
        run_launch_uninstaller(&app_name, &uninstall_string, confirmed_by_user, &audit_path)
    })
    .await
    .map_err(|e| AppError::Internal(format!("Uninstaller launch failed: {}", e)))?
}

#[tauri::command]
pub async fn open_windows_apps_settings() -> Result<(), AppError> {
    tauri::async_runtime::spawn_blocking(launch_windows_apps_settings)
        .await
        .map_err(|e| AppError::Internal(format!("Open settings failed: {}", e)))?
}

#[tauri::command]
pub async fn remove_stale_app_entry(
    app_name: String,
    registry_scope: String,
    registry_key_name: String,
    confirmed_by_user: bool,
) -> Result<String, AppError> {
    let audit_path = default_audit_log_path()?;
    tauri::async_runtime::spawn_blocking(move || {
        run_remove_stale_app_entry(
            &app_name,
            &registry_scope,
            &registry_key_name,
            confirmed_by_user,
            &audit_path,
        )
    })
    .await
    .map_err(|e| AppError::Internal(format!("Stale entry cleanup failed: {}", e)))?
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
pub async fn trim_working_sets(
    pids: Vec<u32>,
    confirmed_by_user: bool,
) -> Result<MemoryActionReport, AppError> {
    let audit_path = default_audit_log_path()?;
    tauri::async_runtime::spawn_blocking(move || {
        run_trim_working_sets(pids, confirmed_by_user, &audit_path)
    })
    .await
    .map_err(|e| AppError::Internal(format!("Trim RAM task failed: {}", e)))?
}

#[tauri::command]
pub async fn terminate_processes(
    pids: Vec<u32>,
    confirmed_by_user: bool,
) -> Result<MemoryActionReport, AppError> {
    let audit_path = default_audit_log_path()?;
    tauri::async_runtime::spawn_blocking(move || {
        run_terminate_processes(pids, confirmed_by_user, &audit_path)
    })
    .await
    .map_err(|e| AppError::Internal(format!("Terminate process task failed: {}", e)))?
}

#[tauri::command]
pub async fn clear_standby_list(confirmed_by_user: bool) -> Result<StandbyClearResult, AppError> {
    let audit_path = default_audit_log_path()?;
    tauri::async_runtime::spawn_blocking(move || {
        run_clear_standby_list(confirmed_by_user, &audit_path)
    })
    .await
    .map_err(|e| AppError::Internal(format!("Standby list clear failed: {}", e)))?
}

// --- Startup Apps Manager ---

#[tauri::command]
pub async fn list_startup_items() -> Result<Vec<StartupItem>, AppError> {
    tauri::async_runtime::spawn_blocking(fetch_startup_items)
        .await
        .map_err(|e| AppError::Internal(format!("Startup scan failed: {}", e)))?
}

#[tauri::command]
pub async fn set_startup_item_enabled(
    name: String,
    scope: String,
    enabled: bool,
    confirmed_by_user: bool,
) -> Result<String, AppError> {
    let audit_path = default_audit_log_path()?;
    tauri::async_runtime::spawn_blocking(move || {
        run_set_startup_item_enabled(&name, &scope, enabled, confirmed_by_user, &audit_path)
    })
    .await
    .map_err(|e| AppError::Internal(format!("Startup update failed: {}", e)))?
}

#[tauri::command]
pub async fn remove_startup_registry_entry(
    name: String,
    scope: String,
    confirmed_by_user: bool,
) -> Result<String, AppError> {
    let audit_path = default_audit_log_path()?;
    tauri::async_runtime::spawn_blocking(move || {
        run_remove_startup_registry_entry(&name, &scope, confirmed_by_user, &audit_path)
    })
    .await
    .map_err(|e| AppError::Internal(format!("Startup entry removal failed: {}", e)))?
}

// --- Phase 5: Analytics & Two-Pass blake3 Duplicate Finder ---

#[tauri::command]
pub async fn get_scan_analytics(
    state: tauri::State<'_, ScannerState>,
    path: Option<String>,
) -> Result<ScanAnalytics, AppError> {
    let last_index = Arc::clone(&state.last_index);
    tauri::async_runtime::spawn_blocking(move || {
        let guard = last_index
            .read()
            .map_err(|_| AppError::Internal("Failed to acquire scan index lock".to_string()))?;

        let index = guard.as_ref().ok_or_else(|| {
            AppError::NotFound("No scan results available. Run a scan first.".to_string())
        })?;

        analyze_scan_index(index, path.as_deref())
    })
    .await
    .map_err(|e| AppError::Internal(format!("Analytics task failed: {}", e)))?
}

#[tauri::command]
pub async fn find_duplicates(
    app: tauri::AppHandle,
    state: tauri::State<'_, DuplicateScannerState>,
    path: String,
    min_size_bytes: u64,
    skip_system_dirs: Option<bool>,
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
    let roots = resolve_scan_roots(&[path])?;
    let prune_system = skip_system_dirs.unwrap_or(false);

    tauri::async_runtime::spawn_blocking(move || {
        find_duplicates_multi_with_progress(
            &roots,
            min_size_bytes,
            prune_system,
            &cancel_flag,
            |progress| {
                let _ = app.emit("duplicate:progress", progress);
            },
        )
    })
    .await
    .map_err(|e| AppError::Internal(format!("Duplicate scan task failed: {}", e)))?
}

#[tauri::command]
pub async fn find_similar_files(
    app: tauri::AppHandle,
    state: tauri::State<'_, DuplicateScannerState>,
    options: SimilarScanOptions,
) -> Result<SimilarScanResult, AppError> {
    if options.paths.is_empty() {
        return Err(AppError::InvalidInput(
            "Select at least one folder or drive to scan".to_string(),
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

    tauri::async_runtime::spawn_blocking(move || {
        find_similar_files_with_progress(&options, &cancel_flag, |progress| {
            let _ = app.emit("duplicate:progress", progress);
        })
    })
    .await
    .map_err(|e| AppError::Internal(format!("Similar file scan task failed: {}", e)))?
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

#[derive(Debug, Clone, serde::Serialize)]
pub struct AppMeta {
    pub version: String,
    pub is_elevated: bool,
}

#[tauri::command]
pub fn get_app_meta() -> AppMeta {
    AppMeta {
        version: env!("CARGO_PKG_VERSION").to_string(),
        is_elevated: crate::memory::is_process_elevated(),
    }
}

#[tauri::command]
pub async fn reveal_in_explorer(path: String) -> Result<(), AppError> {
    tauri::async_runtime::spawn_blocking(move || {
        let clean = normalize_explorer_target(&path)?;
        let target = std::path::Path::new(&clean);
        if !target.exists() {
            return Err(AppError::NotFound(clean));
        }

        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            let bytes = clean.as_bytes();
            let is_drive_root = bytes.len() == 3
                && bytes[0].is_ascii_alphabetic()
                && bytes[1] == b':'
                && bytes[2] == b'\\';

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
    })
    .await
    .map_err(|e| AppError::Internal(format!("Explorer launch failed: {}", e)))?
}

#[tauri::command]
pub async fn scan_empty_folders(
    state: tauri::State<'_, HygieneScannerState>,
    path: String,
    skip_system_dirs: Option<bool>,
) -> Result<HygieneScanResult, AppError> {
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
    let skip_sys = skip_system_dirs.unwrap_or(true);

    tauri::async_runtime::spawn_blocking(move || {
        run_scan_empty_folders(&path, skip_sys, &cancel_flag)
    })
    .await
    .map_err(|e| AppError::Internal(format!("Empty folder scan failed: {}", e)))?
}

#[tauri::command]
pub async fn scan_broken_shortcuts(
    state: tauri::State<'_, HygieneScannerState>,
    path: Option<String>,
) -> Result<HygieneScanResult, AppError> {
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

    tauri::async_runtime::spawn_blocking(move || {
        run_scan_broken_shortcuts(path.as_deref(), &cancel_flag)
    })
    .await
    .map_err(|e| AppError::Internal(format!("Broken shortcut scan failed: {}", e)))?
}

#[tauri::command]
pub fn cancel_hygiene_scan(state: tauri::State<'_, HygieneScannerState>) -> Result<(), AppError> {
    state.cancel_flag.store(true, Ordering::SeqCst);
    Ok(())
}

#[tauri::command]
pub async fn save_scan_snapshot(
    state: tauri::State<'_, ScannerState>,
    label: Option<String>,
) -> Result<SnapshotSummary, AppError> {
    let last_index = Arc::clone(&state.last_index);
    tauri::async_runtime::spawn_blocking(move || {
        let guard = last_index
            .read()
            .map_err(|_| AppError::Internal("Failed to acquire scan index lock".to_string()))?;
        let index = guard.as_ref().ok_or_else(|| {
            AppError::NotFound("No scan results available. Run a scan first.".to_string())
        })?;
        let snapshot = build_snapshot_from_index(index, label)?;
        save_snapshot(snapshot)
    })
    .await
    .map_err(|e| AppError::Internal(format!("Snapshot save failed: {}", e)))?
}

#[tauri::command]
pub async fn list_scan_snapshots() -> Result<Vec<SnapshotSummary>, AppError> {
    tauri::async_runtime::spawn_blocking(list_snapshots)
        .await
        .map_err(|e| AppError::Internal(format!("Snapshot list failed: {}", e)))?
}

#[tauri::command]
pub async fn compare_snapshot_with_current(
    state: tauri::State<'_, ScannerState>,
    snapshot_id: String,
) -> Result<SnapshotDiffResult, AppError> {
    let last_index = Arc::clone(&state.last_index);
    tauri::async_runtime::spawn_blocking(move || {
        let guard = last_index
            .read()
            .map_err(|_| AppError::Internal("Failed to acquire scan index lock".to_string()))?;
        let index = guard.as_ref().ok_or_else(|| {
            AppError::NotFound("No active scan results available to compare.".to_string())
        })?;
        let older = get_snapshot_by_id(&snapshot_id)?;
        let current = build_snapshot_from_index(index, Some("Current Scan".to_string()))?;
        diff_snapshots(&older, &current)
    })
    .await
    .map_err(|e| AppError::Internal(format!("Snapshot compare failed: {}", e)))?
}

#[tauri::command]
pub async fn compare_two_snapshots(
    older_id: String,
    newer_id: String,
) -> Result<SnapshotDiffResult, AppError> {
    tauri::async_runtime::spawn_blocking(move || {
        let older = get_snapshot_by_id(&older_id)?;
        let newer = get_snapshot_by_id(&newer_id)?;
        diff_snapshots(&older, &newer)
    })
    .await
    .map_err(|e| AppError::Internal(format!("Snapshot compare failed: {}", e)))?
}

#[tauri::command]
pub async fn delete_scan_snapshot(snapshot_id: String) -> Result<bool, AppError> {
    tauri::async_runtime::spawn_blocking(move || delete_snapshot(&snapshot_id))
        .await
        .map_err(|e| AppError::Internal(format!("Snapshot delete failed: {}", e)))?
}

#[tauri::command]
pub async fn get_crash_log(limit: Option<usize>) -> Result<CrashLogSnapshot, AppError> {
    tauri::async_runtime::spawn_blocking(move || run_read_crash_log(limit.unwrap_or(200)))
        .await
        .map_err(|e| AppError::Internal(format!("Crash log read failed: {}", e)))?
}

#[tauri::command]
pub async fn clear_crash_log(confirmed_by_user: bool) -> Result<(), AppError> {
    tauri::async_runtime::spawn_blocking(move || run_clear_crash_log(confirmed_by_user))
        .await
        .map_err(|e| AppError::Internal(format!("Crash log clear failed: {}", e)))?
}

#[tauri::command]
pub async fn open_external_url(url: String) -> Result<(), AppError> {
    tauri::async_runtime::spawn_blocking(move || launch_allowlisted_url(&url))
        .await
        .map_err(|e| AppError::Internal(format!("External URL launch failed: {}", e)))?
}

#[tauri::command]
pub async fn list_locked_items() -> Result<Vec<LockedItemRecord>, AppError> {
    tauri::async_runtime::spawn_blocking(run_list_locked_items)
        .await
        .map_err(|e| AppError::Internal(format!("List locked items failed: {}", e)))?
}

#[tauri::command]
pub async fn lock_path_with_keys(request: LockPathRequest) -> Result<LockedItemRecord, AppError> {
    tauri::async_runtime::spawn_blocking(move || run_lock_path_with_keys(request))
        .await
        .map_err(|e| AppError::Internal(format!("File lock task failed: {}", e)))?
}

#[tauri::command]
pub async fn import_locked_container(path: String) -> Result<LockedItemRecord, AppError> {
    tauri::async_runtime::spawn_blocking(move || run_import_locked_container(&path))
        .await
        .map_err(|e| AppError::Internal(format!("Import locked container failed: {}", e)))?
}

#[tauri::command]
pub async fn submit_locked_item_key(
    path: String,
    candidate_key: String,
) -> Result<SubmitLockKeyResult, AppError> {
    tauri::async_runtime::spawn_blocking(move || run_submit_locked_item_key(&path, &candidate_key))
        .await
        .map_err(|e| AppError::Internal(format!("Unlock or delete key check failed: {}", e)))?
}

#[tauri::command]
pub async fn prune_missing_locked_item(lock_id: String) -> Result<bool, AppError> {
    tauri::async_runtime::spawn_blocking(move || run_prune_missing_locked_item(&lock_id))
        .await
        .map_err(|e| AppError::Internal(format!("Prune locked item failed: {}", e)))?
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
