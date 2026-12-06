pub mod commands;
pub mod error;
pub mod safety;
pub mod scanner;

use scanner::ScannerState;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(ScannerState::default())
        .invoke_handler(tauri::generate_handler![
            commands::get_drives,
            commands::start_scan,
            commands::cancel_scan,
            commands::get_folder_children,
            commands::preview_path_safety,
            commands::execute_cleanup_plan,
            commands::get_audit_log,
            commands::get_audit_log_path,
        ])
        .run(tauri::generate_context!())
        .unwrap_or_else(|err| {
            eprintln!("error while running DiskGate application: {}", err);
            std::process::exit(1);
        });
}
