use crate::cleaner::expand_env_vars;
use crate::error::AppError;
use crate::safety::executor::record_audit_event;
use crate::safety::guard::strip_verbatim_prefix;
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StartupItem {
    pub id: String,
    pub name: String,
    pub command: String,
    pub scope: String,
    pub location: String,
    pub file_path: Option<String>,
    pub enabled: bool,
    pub is_missing_on_disk: bool,
    pub is_protected: bool,
    pub protection_reason: Option<String>,
    pub can_toggle: bool,
    pub can_remove_registry: bool,
}

pub(crate) fn parse_startup_approved_enabled(bytes: &[u8]) -> bool {
    if bytes.is_empty() {
        return true;
    }
    (bytes[0] & 1) == 0
}

pub(crate) fn is_protected_startup_entry(name: &str, command: &str) -> Option<String> {
    let name_l = name.trim().to_ascii_lowercase();
    let cmd_l = command.trim().to_ascii_lowercase();

    if name_l.contains("securityhealth")
        || name_l.contains("windowsdefender")
        || name_l == "ctfmon"
        || cmd_l.contains("securityhealthsystray.exe")
        || cmd_l.contains("\\windows defender\\")
        || cmd_l.contains("\\windows\\system32\\ctfmon.exe")
    {
        return Some("Protected Windows system security or input component".to_string());
    }
    None
}

fn is_windows_drive_path(s: &str) -> bool {
    let b = s.as_bytes();
    b.len() >= 3 && b[0].is_ascii_alphabetic() && b[1] == b':' && (b[2] == b'\\' || b[2] == b'/')
}

pub(crate) fn extract_command_executable(raw_cmd: &str) -> Option<String> {
    let trimmed = raw_cmd.trim();
    if trimmed.is_empty() {
        return None;
    }
    let expanded = if trimmed.contains('%') {
        expand_env_vars(trimmed).unwrap_or_else(|| trimmed.to_string())
    } else {
        trimmed.to_string()
    };
    let expanded_trimmed = expanded.trim();

    let candidate = if let Some(after_quote) = expanded_trimmed.strip_prefix('"') {
        after_quote.split('"').next().unwrap_or("").trim().to_string()
    } else {
        let lower = expanded_trimmed.to_ascii_lowercase();
        let mut found = None;
        for ext in [".exe", ".bat", ".cmd", ".vbs", ".ps1", ".lnk", ".msc"] {
            if let Some(pos) = lower.find(ext) {
                let end = pos + ext.len();
                let next_ok = expanded_trimmed.as_bytes().get(end).is_none_or(|b| b.is_ascii_whitespace());
                if next_ok {
                    found = Some(expanded_trimmed[..end].trim().to_string());
                    break;
                }
            }
        }
        found.unwrap_or_else(|| {
            expanded_trimmed
                .split_whitespace()
                .next()
                .unwrap_or("")
                .to_string()
        })
    };

    let cleaned = strip_verbatim_prefix(candidate.trim());
    if cleaned.is_empty() {
        None
    } else {
        Some(cleaned)
    }
}

fn check_file_missing(file_path: Option<&str>) -> bool {
    let Some(raw) = file_path else {
        return false;
    };
    if is_windows_drive_path(raw) {
        !Path::new(raw).exists()
    } else {
        false
    }
}

#[cfg(windows)]
fn read_approved_map(
    hive: winreg::HKEY,
    approved_subkey: &str,
) -> std::collections::HashMap<String, bool> {
    use winreg::enums::{KEY_READ, KEY_WOW64_64KEY};
    use winreg::RegKey;

    let mut map = std::collections::HashMap::new();
    let root = RegKey::predef(hive);
    let Ok(key) = root.open_subkey_with_flags(approved_subkey, KEY_READ | KEY_WOW64_64KEY) else {
        return map;
    };

    for (name, val) in key.enum_values().flatten() {
        map.insert(name, parse_startup_approved_enabled(&val.bytes));
    }
    map
}

#[cfg(windows)]
pub fn list_startup_items() -> Result<Vec<StartupItem>, AppError> {
    use winreg::enums::{HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE, KEY_READ, KEY_WOW64_64KEY};
    use winreg::RegKey;

    let mut items = Vec::new();

    let run_specs = [
        (
            HKEY_CURRENT_USER,
            "HKCU",
            r"SOFTWARE\Microsoft\Windows\CurrentVersion\Run",
            r"SOFTWARE\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run",
            "hkcu_run",
        ),
        (
            HKEY_LOCAL_MACHINE,
            "HKLM",
            r"SOFTWARE\Microsoft\Windows\CurrentVersion\Run",
            r"SOFTWARE\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run",
            "hklm_run_64",
        ),
        (
            HKEY_LOCAL_MACHINE,
            "HKLM (32-bit)",
            r"SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Run",
            r"SOFTWARE\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run32",
            "hklm_run_32",
        ),
    ];

    for (hive, hive_label, run_subkey, approved_subkey, scope) in run_specs {
        let approved = read_approved_map(hive, approved_subkey);
        let root = RegKey::predef(hive);
        let Ok(run_key) = root.open_subkey_with_flags(run_subkey, KEY_READ | KEY_WOW64_64KEY) else {
            continue;
        };

        for (name, val) in run_key.enum_values().flatten() {
            let trimmed_name = name.trim().to_string();
            if trimmed_name.is_empty() {
                continue;
            }
            let command = run_key
                .get_value::<String, _>(&name)
                .unwrap_or_else(|_| String::from_utf8_lossy(&val.bytes).trim_end_matches('\0').to_string());
            let file_path = extract_command_executable(&command);
            let is_missing_on_disk = check_file_missing(file_path.as_deref());
            let enabled = approved
                .iter()
                .find(|(k, _)| k.eq_ignore_ascii_case(&name))
                .map(|(_, &e)| e)
                .unwrap_or(true);
            let protection_reason = is_protected_startup_entry(&trimmed_name, &command);

            items.push(StartupItem {
                id: format!("startup:{}:{}", scope, trimmed_name),
                name: trimmed_name,
                command,
                scope: scope.to_string(),
                location: format!(r"{}\{}", hive_label, run_subkey),
                file_path,
                enabled,
                is_missing_on_disk,
                is_protected: protection_reason.is_some(),
                protection_reason,
                can_toggle: true,
                can_remove_registry: true,
            });
        }
    }

    let mut folder_specs: Vec<(winreg::HKEY, &str, &str, PathBuf)> = Vec::new();
    if let Some(roaming) = dirs::data_dir() {
        let p = roaming
            .join("Microsoft")
            .join("Windows")
            .join("Start Menu")
            .join("Programs")
            .join("Startup");
        folder_specs.push((
            HKEY_CURRENT_USER,
            r"SOFTWARE\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\StartupFolder",
            "user_startup_folder",
            p,
        ));
    }
    if let Ok(program_data) = std::env::var("ProgramData") {
        let p = PathBuf::from(program_data)
            .join("Microsoft")
            .join("Windows")
            .join("Start Menu")
            .join("Programs")
            .join("Startup");
        folder_specs.push((
            HKEY_LOCAL_MACHINE,
            r"SOFTWARE\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\StartupFolder",
            "common_startup_folder",
            p,
        ));
    }

    for (hive, approved_subkey, scope, dir_path) in folder_specs {
        if !dir_path.is_dir() {
            continue;
        }
        let approved = read_approved_map(hive, approved_subkey);
        let Ok(rd) = fs::read_dir(&dir_path) else {
            continue;
        };
        let location_display = strip_verbatim_prefix(&dir_path.to_string_lossy());

        for entry in rd.flatten() {
            let file_name = entry.file_name().to_string_lossy().to_string();
            if file_name.eq_ignore_ascii_case("desktop.ini") {
                continue;
            }
            let entry_path = entry.path();
            if !entry_path.is_file() {
                continue;
            }
            let full_display = strip_verbatim_prefix(&entry_path.to_string_lossy());
            let enabled = approved
                .iter()
                .find(|(k, _)| k.eq_ignore_ascii_case(&file_name))
                .map(|(_, &e)| e)
                .unwrap_or(true);
            let protection_reason = is_protected_startup_entry(&file_name, &full_display);

            items.push(StartupItem {
                id: format!("startup:{}:{}", scope, file_name),
                name: file_name,
                command: full_display.clone(),
                scope: scope.to_string(),
                location: location_display.clone(),
                file_path: Some(full_display),
                enabled,
                is_missing_on_disk: false,
                is_protected: protection_reason.is_some(),
                protection_reason,
                can_toggle: true,
                can_remove_registry: false,
            });
        }
    }

    items.sort_by(|a, b| {
        b.enabled
            .cmp(&a.enabled)
            .then_with(|| a.name.to_ascii_lowercase().cmp(&b.name.to_ascii_lowercase()))
    });

    Ok(items)
}

#[cfg(not(windows))]
pub fn list_startup_items() -> Result<Vec<StartupItem>, AppError> {
    Ok(Vec::new())
}

pub(crate) fn validate_startup_target(
    name: &str,
    scope: &str,
    confirmed_by_user: bool,
    check_protected: bool,
) -> Result<(), AppError> {
    if !confirmed_by_user {
        return Err(AppError::SafetyViolation {
            path: format!("{}:{}", scope, name),
            reason: "Startup modifications require explicit user confirmation (confirmed_by_user = true)".to_string(),
        });
    }
    if name.trim().is_empty() || name.contains('\0') {
        return Err(AppError::SafetyViolation {
            path: name.to_string(),
            reason: "Startup entry name cannot be empty or contain NUL bytes".to_string(),
        });
    }
    if !matches!(
        scope,
        "hkcu_run"
            | "hklm_run_64"
            | "hklm_run_32"
            | "user_startup_folder"
            | "common_startup_folder"
    ) {
        return Err(AppError::InvalidInput(format!(
            "Unsupported startup scope '{}'",
            scope
        )));
    }
    if check_protected {
        if let Some(reason) = is_protected_startup_entry(name, "") {
            return Err(AppError::SafetyViolation {
                path: name.to_string(),
                reason,
            });
        }
    }
    Ok(())
}

#[cfg(windows)]
pub fn set_startup_item_enabled(
    name: &str,
    scope: &str,
    enabled: bool,
    confirmed_by_user: bool,
    audit_log_path: &Path,
) -> Result<String, AppError> {
    use winreg::enums::{HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE, KEY_READ, KEY_WOW64_64KEY, KEY_WRITE, REG_BINARY};
    use winreg::{RegKey, RegValue};

    validate_startup_target(name, scope, confirmed_by_user, !enabled)?;

    let (hive, hive_label, approved_subkey) = match scope {
        "hkcu_run" => (
            HKEY_CURRENT_USER,
            "HKCU",
            r"SOFTWARE\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run",
        ),
        "hklm_run_64" => (
            HKEY_LOCAL_MACHINE,
            "HKLM",
            r"SOFTWARE\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run",
        ),
        "hklm_run_32" => (
            HKEY_LOCAL_MACHINE,
            "HKLM",
            r"SOFTWARE\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run32",
        ),
        "user_startup_folder" => (
            HKEY_CURRENT_USER,
            "HKCU",
            r"SOFTWARE\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\StartupFolder",
        ),
        "common_startup_folder" => (
            HKEY_LOCAL_MACHINE,
            "HKLM",
            r"SOFTWARE\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\StartupFolder",
        ),
        other => {
            return Err(AppError::InvalidInput(format!(
                "Unsupported startup scope '{}'",
                other
            )));
        }
    };

    let action = if enabled { "startup_enable" } else { "startup_disable" };
    let status = if enabled { "startup_enabled" } else { "startup_disabled" };
    let target = format!(r"{} [{}]", name, scope);

    let root = RegKey::predef(hive);
    let (approved_key, _) = match root
        .create_subkey_with_flags(approved_subkey, KEY_READ | KEY_WRITE | KEY_WOW64_64KEY)
    {
        Ok(res) => res,
        Err(err) => {
            let msg = if err.kind() == std::io::ErrorKind::PermissionDenied {
                format!(
                    "Permission denied modifying {}\\{}. Relaunch DiskGate as Administrator for machine-wide startup items.",
                    hive_label, approved_subkey
                )
            } else {
                format!("Failed to open StartupApproved registry key: {}", err)
            };
            let _ = record_audit_event(
                audit_log_path,
                action,
                &target,
                0,
                "failed",
                Some(msg.clone()),
                "startup_manager",
            );
            return Err(AppError::Io(msg));
        }
    };

    let mut bytes = [0u8; 12];
    bytes[0] = if enabled { 0x02 } else { 0x03 };
    let val = RegValue {
        bytes: std::borrow::Cow::Borrowed(&bytes),
        vtype: REG_BINARY,
    };

    if let Err(err) = approved_key.set_raw_value(name, &val) {
        let msg = format!("Failed to update startup state for '{}': {}", name, err);
        let _ = record_audit_event(
            audit_log_path,
            action,
            &target,
            0,
            "failed",
            Some(msg.clone()),
            "startup_manager",
        );
        return Err(AppError::Io(msg));
    }

    record_audit_event(
        audit_log_path,
        action,
        &target,
        0,
        status,
        None,
        "startup_manager",
    )?;

    Ok(format!(
        "{} startup item '{}'",
        if enabled { "Enabled" } else { "Disabled" },
        name
    ))
}

#[cfg(not(windows))]
pub fn set_startup_item_enabled(
    _name: &str,
    _scope: &str,
    _enabled: bool,
    confirmed_by_user: bool,
    _audit_log_path: &Path,
) -> Result<String, AppError> {
    if !confirmed_by_user {
        return Err(AppError::SafetyViolation {
            path: "startup".to_string(),
            reason: "Confirmation required".to_string(),
        });
    }
    Err(AppError::InvalidInput(
        "Windows startup management is only supported on Windows".to_string(),
    ))
}

#[cfg(windows)]
pub fn remove_startup_registry_entry(
    name: &str,
    scope: &str,
    confirmed_by_user: bool,
    audit_log_path: &Path,
) -> Result<String, AppError> {
    use winreg::enums::{HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE, KEY_READ, KEY_WOW64_64KEY, KEY_WRITE};
    use winreg::RegKey;

    validate_startup_target(name, scope, confirmed_by_user, true)?;

    let (hive, hive_label, run_subkey, approved_subkey) = match scope {
        "hkcu_run" => (
            HKEY_CURRENT_USER,
            "HKCU",
            r"SOFTWARE\Microsoft\Windows\CurrentVersion\Run",
            r"SOFTWARE\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run",
        ),
        "hklm_run_64" => (
            HKEY_LOCAL_MACHINE,
            "HKLM",
            r"SOFTWARE\Microsoft\Windows\CurrentVersion\Run",
            r"SOFTWARE\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run",
        ),
        "hklm_run_32" => (
            HKEY_LOCAL_MACHINE,
            "HKLM",
            r"SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Run",
            r"SOFTWARE\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run32",
        ),
        _ => {
            return Err(AppError::InvalidInput(format!(
                "Registry removal is only supported for Run keys (got '{}')",
                scope
            )));
        }
    };

    let target = format!(r"{} [{}\{}]", name, hive_label, run_subkey);
    let root = RegKey::predef(hive);
    let run_key = match root.open_subkey_with_flags(run_subkey, KEY_READ | KEY_WRITE | KEY_WOW64_64KEY) {
        Ok(k) => k,
        Err(err) => {
            let msg = if err.kind() == std::io::ErrorKind::PermissionDenied {
                format!(
                    "Permission denied opening {}\\{}. Relaunch DiskGate as Administrator.",
                    hive_label, run_subkey
                )
            } else {
                format!("Failed to open Run key: {}", err)
            };
            let _ = record_audit_event(
                audit_log_path,
                "remove_startup_entry",
                &target,
                0,
                "failed",
                Some(msg.clone()),
                "startup_manager",
            );
            return Err(AppError::Io(msg));
        }
    };

    if let Err(err) = run_key.delete_value(name) {
        let msg = if err.kind() == std::io::ErrorKind::PermissionDenied {
            format!(
                "Permission denied deleting startup value '{}'. Relaunch DiskGate as Administrator.",
                name
            )
        } else {
            format!("Failed to delete startup value '{}': {}", name, err)
        };
        let _ = record_audit_event(
            audit_log_path,
            "remove_startup_entry",
            &target,
            0,
            "failed",
            Some(msg.clone()),
            "startup_manager",
        );
        return Err(AppError::Io(msg));
    }

    // Best-effort cleanup of companion StartupApproved override value
    if let Ok(approved_key) =
        root.open_subkey_with_flags(approved_subkey, KEY_READ | KEY_WRITE | KEY_WOW64_64KEY)
    {
        let _ = approved_key.delete_value(name);
    }

    record_audit_event(
        audit_log_path,
        "remove_startup_entry",
        &target,
        0,
        "removed_startup_entry",
        None,
        "startup_manager",
    )?;

    Ok(format!("Removed startup entry '{}'", name))
}

#[cfg(not(windows))]
pub fn remove_startup_registry_entry(
    _name: &str,
    _scope: &str,
    confirmed_by_user: bool,
    _audit_log_path: &Path,
) -> Result<String, AppError> {
    if !confirmed_by_user {
        return Err(AppError::SafetyViolation {
            path: "startup".to_string(),
            reason: "Confirmation required".to_string(),
        });
    }
    Err(AppError::InvalidInput(
        "Windows startup management is only supported on Windows".to_string(),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    #[test]
    fn parses_startup_approved_bytes() {
        assert!(parse_startup_approved_enabled(&[]));
        assert!(parse_startup_approved_enabled(&[0x02, 0, 0, 0]));
        assert!(parse_startup_approved_enabled(&[0x06, 0, 0, 0]));
        assert!(!parse_startup_approved_enabled(&[0x03, 0, 0, 0]));
        assert!(!parse_startup_approved_enabled(&[0x01, 0, 0, 0]));
        assert!(!parse_startup_approved_enabled(&[0x07, 0, 0, 0]));
    }

    #[test]
    fn protects_critical_windows_startup_entries() {
        assert!(is_protected_startup_entry(
            "SecurityHealth",
            r"%windir%\system32\SecurityHealthSystray.exe"
        )
        .is_some());
        assert!(is_protected_startup_entry("ctfmon", r"C:\Windows\System32\ctfmon.exe").is_some());
        assert!(is_protected_startup_entry("Discord", r"C:\Users\demo\Update.exe --processStart Discord.exe").is_none());
    }

    #[test]
    fn extracts_quoted_and_unquoted_command_executables() {
        assert_eq!(
            extract_command_executable(r#""C:\Program Files\My App\app.exe" --minimized"#).as_deref(),
            Some(r"C:\Program Files\My App\app.exe")
        );
        assert_eq!(
            extract_command_executable(r"C:\Tools\Helper App\helper.exe /tray").as_deref(),
            Some(r"C:\Tools\Helper App\helper.exe")
        );
    }

    #[test]
    fn rejects_unconfirmed_or_protected_startup_actions() {
        let tmp = TempDir::new().unwrap();
        let audit_path = tmp.path().join("audit.jsonl");

        let res1 = set_startup_item_enabled("DemoApp", "hkcu_run", false, false, &audit_path);
        assert!(matches!(res1, Err(AppError::SafetyViolation { .. })));

        let res2 = remove_startup_registry_entry("DemoApp", "hkcu_run", false, &audit_path);
        assert!(matches!(res2, Err(AppError::SafetyViolation { .. })));

        let res3 = set_startup_item_enabled("SecurityHealth", "hklm_run_64", false, true, &audit_path);
        assert!(matches!(res3, Err(AppError::SafetyViolation { .. })));

        let res4 =
            remove_startup_registry_entry("DemoApp", "user_startup_folder", true, &audit_path);
        assert!(matches!(res4, Err(AppError::InvalidInput(_))));
    }
}
