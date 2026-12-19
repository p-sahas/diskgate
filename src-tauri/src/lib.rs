pub mod analyzer;
pub mod app_manager;
pub mod cleaner;
pub mod commands;
pub mod error;
pub mod memory;
pub mod safety;
pub mod scanner;
pub mod startup;

use analyzer::hygiene::HygieneScannerState;
use analyzer::DuplicateScannerState;
use cleaner::SmartCleanupState;
use safety::executor::CleanupState;
use scanner::ScannerState;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    static PANIC_HOOK_ONCE: std::sync::Once = std::sync::Once::new();
    PANIC_HOOK_ONCE.call_once(|| {
        let prev_hook = std::panic::take_hook();
        std::panic::set_hook(Box::new(move |info| {
            let thread_name = std::thread::current()
                .name()
                .unwrap_or("unnamed")
                .to_string();
            let location = info
                .location()
                .map(|l| format!("{}:{}:{}", l.file(), l.line(), l.column()))
                .unwrap_or_else(|| "unknown".to_string());
            let payload = if let Some(s) = info.payload().downcast_ref::<&str>() {
                (*s).to_string()
            } else if let Some(s) = info.payload().downcast_ref::<String>() {
                s.clone()
            } else {
                "non-string panic payload".to_string()
            };
            let details = format!("thread='{}' at {} - {}", thread_name, location, payload);
            safety::executor::append_crash_log("panic", &details);
            prev_hook(info);
        }));
    });

    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(ScannerState::default())
        .manage(DuplicateScannerState::default())
        .manage(SmartCleanupState::default())
        .manage(CleanupState::default())
        .manage(HygieneScannerState::default())
        .invoke_handler(tauri::generate_handler![
            commands::get_drives,
            commands::start_scan,
            commands::cancel_scan,
            commands::get_folder_children,
            commands::refresh_scanned_folder,
            commands::preview_path_safety,
            commands::check_staged_git_repos,
            commands::execute_cleanup_plan,
            commands::get_audit_log,
            commands::get_audit_log_path,
            commands::get_cleanup_rules,
            commands::scan_smart_cleanup,
            commands::cancel_smart_cleanup,
            commands::list_installed_apps,
            commands::launch_app_uninstaller,
            commands::open_windows_apps_settings,
            commands::remove_stale_app_entry,
            commands::scan_app_leftovers,
            commands::get_memory_snapshot,
            commands::trim_working_sets,
            commands::terminate_processes,
            commands::clear_standby_list,
            commands::list_startup_items,
            commands::set_startup_item_enabled,
            commands::remove_startup_registry_entry,
            commands::get_scan_analytics,
            commands::find_duplicates,
            commands::find_similar_files,
            commands::cancel_duplicate_scan,
            commands::get_app_meta,
            commands::reveal_in_explorer,
            commands::scan_empty_folders,
            commands::scan_broken_shortcuts,
            commands::cancel_hygiene_scan,
            commands::save_scan_snapshot,
            commands::list_scan_snapshots,
            commands::compare_snapshot_with_current,
            commands::compare_two_snapshots,
            commands::delete_scan_snapshot,
            commands::get_crash_log,
            commands::clear_crash_log,
            commands::open_external_url,
            commands::list_locked_items,
            commands::lock_path_with_keys,
            commands::import_locked_container,
            commands::submit_locked_item_key,
            commands::prune_missing_locked_item,
        ])
        .run(tauri::generate_context!())
        .unwrap_or_else(|err| {
            eprintln!("error while running DiskGate application: {}", err);
            std::process::exit(1);
        });
}
