use crate::error::AppError;
use crate::safety::executor::record_audit_event;
use crate::safety::guard::{normalize_windows_path, preview_path_status, strip_verbatim_prefix};
use chrono::{DateTime, Utc};
use jwalk::WalkDir;
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct InstalledApp {
    pub id: String,
    pub name: String,
    pub publisher: Option<String>,
    pub version: Option<String>,
    pub install_date: Option<String>,
    pub estimated_size_bytes: u64,
    pub install_location: Option<String>,
    pub uninstall_string: Option<String>,
    pub source: String,
    pub can_uninstall_interactively: bool,
    pub last_used_heuristic: Option<String>,
    pub is_missing_on_disk: bool,
    pub missing_reason: Option<String>,
    pub registry_scope: Option<String>,
    pub registry_key_name: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedUninstallCommand {
    pub executable: String,
    pub args: Vec<String>,
    pub is_msiexec: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UninstallLaunchResult {
    pub app_name: String,
    pub launched_command: String,
    pub pid: Option<u32>,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LeftoverCandidate {
    pub path: String,
    pub name: String,
    pub size_bytes: u64,
    pub file_count: u64,
    pub matched_reason: String,
    pub is_protected: bool,
    pub protection_reason: Option<String>,
}

fn estimate_last_used_heuristic(install_location: Option<&str>) -> Option<String> {
    let loc = install_location?.trim();
    if loc.is_empty() {
        return None;
    }
    let dir = Path::new(loc);
    if !dir.is_dir() {
        return None;
    }

    let entries = fs::read_dir(dir).ok()?;
    let mut newest: Option<std::time::SystemTime> = None;

    for entry_res in entries.take(64) {
        let Ok(entry) = entry_res else {
            continue;
        };
        let path = entry.path();
        if path
            .extension()
            .and_then(|e| e.to_str())
            .map(|e| e.eq_ignore_ascii_case("exe"))
            .unwrap_or(false)
        {
            if let Ok(meta) = entry.metadata() {
                let candidate_time = meta.accessed().ok().or_else(|| meta.modified().ok());
                if let Some(t) = candidate_time {
                    newest = Some(match newest {
                        Some(prev) if prev > t => prev,
                        _ => t,
                    });
                }
            }
        }
    }

    newest.map(|t| {
        let dt: DateTime<Utc> = t.into();
        format!("Heuristic (install exe timestamp): {}", dt.format("%Y-%m-%d"))
    })
}

fn is_windows_drive_path(s: &str) -> bool {
    let b = s.as_bytes();
    b.len() >= 3 && b[0].is_ascii_alphabetic() && b[1] == b':' && (b[2] == b'\\' || b[2] == b'/')
}

pub(crate) fn detect_missing_on_disk(
    install_location: Option<&str>,
    uninstall_string: Option<&str>,
    source: &str,
) -> (bool, Option<String>) {
    if let Some(loc_raw) = install_location {
        let loc_clean = loc_raw.trim().trim_matches('"').trim();
        if is_windows_drive_path(loc_clean) && !Path::new(loc_clean).exists() {
            return (
                true,
                Some(format!("Install folder no longer exists: {}", loc_clean)),
            );
        }
    }

    if source == "win32_registry" {
        if let Some(u_raw) = uninstall_string {
            if let Ok(parsed) = parse_uninstall_command(u_raw) {
                let exe = parsed.executable.trim();
                let fname = Path::new(exe)
                    .file_name()
                    .and_then(|s| s.to_str())
                    .unwrap_or(exe)
                    .to_ascii_lowercase();
                let is_system_runner = matches!(
                    fname.as_str(),
                    "msiexec"
                        | "msiexec.exe"
                        | "rundll32"
                        | "rundll32.exe"
                        | "cmd"
                        | "cmd.exe"
                        | "powershell"
                        | "powershell.exe"
                        | "control"
                        | "control.exe"
                );
                if !is_system_runner && is_windows_drive_path(exe) && !Path::new(exe).exists() {
                    return (
                        true,
                        Some(format!("Uninstaller executable missing: {}", exe)),
                    );
                }
            }
        }
    }

    (false, None)
}

#[cfg(windows)]
fn read_win32_registry_apps() -> Vec<InstalledApp> {
    use winreg::enums::{HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE, KEY_READ, KEY_WOW64_64KEY};
    use winreg::RegKey;

    let mut apps = Vec::new();

    let roots = [
        (
            HKEY_LOCAL_MACHINE,
            r"SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall",
            "hklm_64",
        ),
        (
            HKEY_LOCAL_MACHINE,
            r"SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall",
            "hklm_32",
        ),
        (
            HKEY_CURRENT_USER,
            r"SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall",
            "hkcu",
        ),
    ];

    for (hive, subkey_path, scope) in roots {
        let root_key = RegKey::predef(hive);
        let Ok(uninstall_key) = root_key.open_subkey_with_flags(subkey_path, KEY_READ | KEY_WOW64_64KEY) else {
            continue;
        };

        for key_name_res in uninstall_key.enum_keys() {
            let Ok(key_name) = key_name_res else {
                continue;
            };
            let Ok(app_key) = uninstall_key.open_subkey_with_flags(&key_name, KEY_READ | KEY_WOW64_64KEY) else {
                continue;
            };

            let sys_component: u32 = app_key.get_value("SystemComponent").unwrap_or(0);
            if sys_component == 1 {
                continue;
            }
            if app_key.get_value::<String, _>("ParentKeyName").is_ok() {
                continue;
            }

            let Ok(name) = app_key.get_value::<String, _>("DisplayName") else {
                continue;
            };
            let name = name.trim().to_string();
            if name.is_empty() {
                continue;
            }

            let publisher = app_key
                .get_value::<String, _>("Publisher")
                .ok()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty());
            let version = app_key
                .get_value::<String, _>("DisplayVersion")
                .ok()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty());
            let install_date = app_key
                .get_value::<String, _>("InstallDate")
                .ok()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty());
            let estimated_kb: u32 = app_key.get_value("EstimatedSize").unwrap_or(0);
            let estimated_size_bytes = (estimated_kb as u64).saturating_mul(1024);

            let install_location = app_key
                .get_value::<String, _>("InstallLocation")
                .ok()
                .map(|s| strip_verbatim_prefix(s.trim()))
                .filter(|s| !s.is_empty());

            // Never use QuietUninstallString; only interactive UninstallString
            let uninstall_string = app_key
                .get_value::<String, _>("UninstallString")
                .ok()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty());

            let can_uninstall_interactively = uninstall_string.is_some();
            let last_used_heuristic = estimate_last_used_heuristic(install_location.as_deref());
            let (is_missing_on_disk, missing_reason) = detect_missing_on_disk(
                install_location.as_deref(),
                uninstall_string.as_deref(),
                "win32_registry",
            );

            apps.push(InstalledApp {
                id: format!("win32:{}:{}", scope, key_name),
                name,
                publisher,
                version,
                install_date,
                estimated_size_bytes,
                install_location,
                uninstall_string,
                source: "win32_registry".to_string(),
                can_uninstall_interactively,
                last_used_heuristic,
                is_missing_on_disk,
                missing_reason,
                registry_scope: Some(scope.to_string()),
                registry_key_name: Some(key_name),
            });
        }
    }

    apps
}

#[cfg(not(windows))]
fn read_win32_registry_apps() -> Vec<InstalledApp> {
    Vec::new()
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "PascalCase")]
struct RawAppxEntry {
    name: Option<String>,
    package_full_name: Option<String>,
    publisher: Option<String>,
    version: Option<String>,
    install_location: Option<String>,
}

#[cfg(windows)]
fn read_appx_packages() -> Vec<InstalledApp> {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;

    let ps_cmd = "Get-AppxPackage | Where-Object { -not $_.IsFramework -and -not $_.NonRemovable } | Select-Object Name, PackageFullName, Publisher, Version, InstallLocation | ConvertTo-Json -Compress";
    let Ok(output) = Command::new("powershell")
        .args(["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", ps_cmd])
        .creation_flags(CREATE_NO_WINDOW)
        .output()
    else {
        return Vec::new();
    };

    if !output.status.success() {
        return Vec::new();
    }

    let stdout = String::from_utf8_lossy(&output.stdout);
    let trimmed = stdout.trim();
    if trimmed.is_empty() {
        return Vec::new();
    }

    let parsed_entries: Vec<RawAppxEntry> = if trimmed.starts_with('[') {
        serde_json::from_str(trimmed).unwrap_or_default()
    } else if trimmed.starts_with('{') {
        serde_json::from_str::<RawAppxEntry>(trimmed)
            .map(|one| vec![one])
            .unwrap_or_default()
    } else {
        Vec::new()
    };

    parsed_entries
        .into_iter()
        .filter_map(|raw| {
            let name = raw.name?.trim().to_string();
            if name.is_empty() {
                return None;
            }
            let full_name = raw.package_full_name.unwrap_or_else(|| name.clone());
            let install_location = raw
                .install_location
                .map(|s| strip_verbatim_prefix(s.trim()))
                .filter(|s| !s.is_empty());
            let last_used_heuristic = estimate_last_used_heuristic(install_location.as_deref());
            let (is_missing_on_disk, missing_reason) =
                detect_missing_on_disk(install_location.as_deref(), None, "msix_appx");

            Some(InstalledApp {
                id: format!("appx:{}", full_name),
                name,
                publisher: raw.publisher.map(|s| s.trim().to_string()).filter(|s| !s.is_empty()),
                version: raw.version.map(|s| s.trim().to_string()).filter(|s| !s.is_empty()),
                install_date: None,
                estimated_size_bytes: 0,
                install_location,
                uninstall_string: None,
                source: "msix_appx".to_string(),
                can_uninstall_interactively: false,
                last_used_heuristic,
                is_missing_on_disk,
                missing_reason,
                registry_scope: None,
                registry_key_name: None,
            })
        })
        .collect()
}

#[cfg(not(windows))]
fn read_appx_packages() -> Vec<InstalledApp> {
    Vec::new()
}

pub fn list_installed_apps() -> Result<Vec<InstalledApp>, AppError> {
    let mut combined = read_win32_registry_apps();
    combined.extend(read_appx_packages());

    let mut seen = HashSet::new();
    let mut deduped = Vec::with_capacity(combined.len());

    for app in combined {
        let key = format!(
            "{}::{}::{}",
            app.source,
            app.name.to_ascii_lowercase(),
            app.version.as_deref().unwrap_or("").to_ascii_lowercase()
        );
        if seen.insert(key) {
            deduped.push(app);
        }
    }

    deduped.sort_by(|a, b| {
        b.estimated_size_bytes
            .cmp(&a.estimated_size_bytes)
            .then_with(|| a.name.to_ascii_lowercase().cmp(&b.name.to_ascii_lowercase()))
    });

    Ok(deduped)
}

fn split_args_respecting_quotes(input: &str) -> Vec<String> {
    let mut args = Vec::new();
    let mut current = String::new();
    let mut in_quotes = false;

    for ch in input.chars() {
        match ch {
            '"' => {
                in_quotes = !in_quotes;
            }
            c if c.is_whitespace() && !in_quotes => {
                if !current.is_empty() {
                    args.push(std::mem::take(&mut current));
                }
            }
            c => current.push(c),
        }
    }
    if !current.is_empty() {
        args.push(current);
    }
    args
}

fn find_unquoted_metachar(input: &str) -> Option<&'static str> {
    if input.contains('\r') {
        return Some("\\r");
    }
    if input.contains('\n') {
        return Some("\\n");
    }
    let mut in_quotes = false;
    let chars: Vec<char> = input.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        let ch = chars[i];
        if ch == '"' {
            in_quotes = !in_quotes;
            i += 1;
            continue;
        }
        if !in_quotes {
            match ch {
                '&' => return Some("&"),
                '|' => return Some("|"),
                ';' => return Some(";"),
                '`' => return Some("`"),
                '>' => return Some(">"),
                '<' => return Some("<"),
                '$' if i + 1 < chars.len() && chars[i + 1] == '(' => return Some("$("),
                _ => {}
            }
        }
        i += 1;
    }
    None
}

/// Parses a Windows `UninstallString` without invoking a shell.
/// Rejects shell injection metacharacters outside quotes, expands `%ENV%` vars,
/// and forces `msiexec` into interactive uninstall (`/X`).
pub fn parse_uninstall_command(raw: &str) -> Result<ParsedUninstallCommand, AppError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(AppError::InvalidInput(
            "Uninstall command is empty".to_string(),
        ));
    }

    if let Some(forbidden) = find_unquoted_metachar(trimmed) {
        return Err(AppError::SafetyViolation {
            path: trimmed.to_string(),
            reason: format!(
                "Uninstall command contains unsafe shell metacharacter '{}'",
                forbidden
            ),
        });
    }

    let (raw_exe, raw_args) = if let Some(after_quote) = trimmed.strip_prefix('"') {
        let Some(end_quote) = after_quote.find('"') else {
            return Err(AppError::InvalidInput(
                "Malformed quoted executable in UninstallString".to_string(),
            ));
        };
        let exe = after_quote[..end_quote].trim().to_string();
        let rest = &after_quote[end_quote + 1..];
        (exe, split_args_respecting_quotes(rest))
    } else {
        let tokens = split_args_respecting_quotes(trimmed);
        if tokens.is_empty() {
            return Err(AppError::InvalidInput(
                "Uninstall command is empty".to_string(),
            ));
        }

        // Handle unquoted paths with spaces up to an `.exe` / `.msi` token
        let mut split_idx = 1usize;
        if !tokens[0].to_ascii_lowercase().ends_with(".exe") {
            for idx in 1..tokens.len() {
                if tokens[idx].to_ascii_lowercase().ends_with(".exe") {
                    let candidate = tokens[..=idx].join(" ");
                    let expanded_candidate = crate::cleaner::expand_env_vars(&candidate)
                        .unwrap_or_else(|| candidate.clone());
                    if Path::new(&expanded_candidate).exists() || tokens[0].contains('\\') {
                        split_idx = idx + 1;
                    }
                    break;
                }
            }
        }
        let exe = tokens[..split_idx].join(" ");
        let rest = tokens[split_idx..].to_vec();
        (exe, rest)
    };

    let executable = crate::cleaner::expand_env_vars(&raw_exe).unwrap_or(raw_exe);

    if executable.trim().is_empty() {
        return Err(AppError::InvalidInput(
            "Uninstall executable cannot be empty".to_string(),
        ));
    }

    let exe_file = Path::new(&executable)
        .file_name()
        .map(|n| n.to_string_lossy().to_ascii_lowercase())
        .unwrap_or_else(|| executable.to_ascii_lowercase());

    let is_msiexec = exe_file == "msiexec" || exe_file == "msiexec.exe";
    let executable = if is_msiexec && !executable.contains('\\') && !executable.contains('/') {
        std::env::var("SystemRoot")
            .map(|sr| format!(r"{}\System32\msiexec.exe", sr.trim_end_matches('\\')))
            .unwrap_or(executable)
    } else {
        executable
    };

    let mut clean_args = Vec::with_capacity(raw_args.len());
    for arg in raw_args {
        let lower = arg.to_ascii_lowercase();
        if is_msiexec {
            // Strip silent/unattended flags so the native interactive wizard runs under user supervision
            if matches!(
                lower.as_str(),
                "/qn" | "/qb" | "/qr" | "/quiet" | "/passive" | "-qn" | "-quiet" | "-passive"
            ) {
                continue;
            }
            if lower == "/i" || lower == "-i" {
                clean_args.push("/X".to_string());
                continue;
            }
            if let Some(rest) = arg.strip_prefix("/I").or_else(|| arg.strip_prefix("/i")) {
                clean_args.push(format!("/X{}", rest));
                continue;
            }
        }
        clean_args.push(arg);
    }

    Ok(ParsedUninstallCommand {
        executable,
        args: clean_args,
        is_msiexec,
    })
}

#[cfg(windows)]
fn shell_execute_open(target: &str, params: Option<&str>) -> Result<(), String> {
    use windows_sys::Win32::UI::Shell::ShellExecuteW;
    use windows_sys::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;

    fn to_wide(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(std::iter::once(0)).collect()
    }

    let target_w = to_wide(target);
    let params_w = params.filter(|p| !p.trim().is_empty()).map(to_wide);
    let params_ptr = params_w
        .as_ref()
        .map(|v| v.as_ptr())
        .unwrap_or(std::ptr::null());

    let verb_open = to_wide("open");
    // SAFETY: All wide string pointers are null-terminated and outlive the synchronous `ShellExecuteW` call.
    let res = unsafe {
        ShellExecuteW(
            std::ptr::null_mut(),
            verb_open.as_ptr(),
            target_w.as_ptr(),
            params_ptr,
            std::ptr::null(),
            SW_SHOWNORMAL,
        )
    } as isize;

    if res > 32 {
        return Ok(());
    }

    // Retry with UAC elevation prompt if Windows returned SE_ERR_ACCESSDENIED (5)
    if res == 5 {
        let verb_runas = to_wide("runas");
        // SAFETY: All wide string pointers are null-terminated and outlive the synchronous `ShellExecuteW` call.
        let elevated_res = unsafe {
            ShellExecuteW(
                std::ptr::null_mut(),
                verb_runas.as_ptr(),
                target_w.as_ptr(),
                params_ptr,
                std::ptr::null(),
                SW_SHOWNORMAL,
            )
        } as isize;
        if elevated_res > 32 {
            return Ok(());
        }
        return Err(format!(
            "ShellExecuteW('runas') failed with code {}",
            elevated_res
        ));
    }

    Err(format!("ShellExecuteW('open') failed with code {}", res))
}

#[cfg(windows)]
pub fn open_windows_apps_settings() -> Result<(), AppError> {
    shell_execute_open("ms-settings:appsfeatures", None).map_err(AppError::Io)
}

#[cfg(not(windows))]
pub fn open_windows_apps_settings() -> Result<(), AppError> {
    Err(AppError::InvalidInput(
        "Windows Settings is only available on Windows".to_string(),
    ))
}

/// Opens only strictly allowlisted official DiskGate GitHub URLs in the default browser.
pub fn open_external_url(url: &str) -> Result<(), AppError> {
    let trimmed = url.trim();
    if !trimmed.starts_with("https://github.com/p-sahas/diskgate")
        || trimmed.chars().any(|c| c.is_whitespace() || c == '"')
    {
        return Err(AppError::SafetyViolation {
            path: trimmed.to_string(),
            reason: "External URL is outside the allowlisted DiskGate GitHub repository"
                .to_string(),
        });
    }

    #[cfg(windows)]
    {
        shell_execute_open(trimmed, None).map_err(AppError::Io)
    }

    #[cfg(not(windows))]
    {
        Err(AppError::InvalidInput(
            "Opening external URLs is only configured on Windows".to_string(),
        ))
    }
}

fn format_shell_params(args: &[String]) -> String {
    args.iter()
        .map(|arg| {
            if arg.contains(char::is_whitespace) && !arg.starts_with('"') {
                format!("\"{}\"", arg)
            } else {
                arg.clone()
            }
        })
        .collect::<Vec<_>>()
        .join(" ")
}

pub fn launch_app_uninstaller(
    app_name: &str,
    uninstall_string: &str,
    confirmed_by_user: bool,
    audit_log_path: &Path,
) -> Result<UninstallLaunchResult, AppError> {
    if !confirmed_by_user {
        return Err(AppError::SafetyViolation {
            path: app_name.to_string(),
            reason: "Launching an application uninstaller requires explicit user confirmation"
                .to_string(),
        });
    }

    let parsed = match parse_uninstall_command(uninstall_string) {
        Ok(cmd) => cmd,
        Err(err) => {
            let _ = record_audit_event(
                audit_log_path,
                "launch_uninstaller",
                uninstall_string,
                0,
                "blocked",
                Some(err.to_string()),
                "app_manager",
            );
            return Err(err);
        }
    };

    let params_str = format_shell_params(&parsed.args);
    let launched_command = if params_str.is_empty() {
        format!("\"{}\"", parsed.executable)
    } else {
        format!("\"{}\" {}", parsed.executable, params_str)
    };

    #[cfg(windows)]
    let launch_res: Result<Option<u32>, String> =
        shell_execute_open(&parsed.executable, Some(&params_str)).map(|()| None);

    #[cfg(not(windows))]
    let launch_res: Result<Option<u32>, String> = Command::new(&parsed.executable)
        .args(&parsed.args)
        .spawn()
        .map(|c| Some(c.id()))
        .map_err(|e| e.to_string());

    match launch_res {
        Ok(pid) => {
            record_audit_event(
                audit_log_path,
                "launch_uninstaller",
                &format!("{} :: {}", app_name, launched_command),
                0,
                "launched_interactive",
                None,
                "app_manager",
            )?;
            Ok(UninstallLaunchResult {
                app_name: app_name.to_string(),
                launched_command,
                pid,
                message: format!(
                    "Launched interactive uninstaller for '{}'. Follow the native wizard to complete removal.",
                    app_name
                ),
            })
        }
        Err(err) => {
            let msg = format!("Failed to launch '{}': {}", parsed.executable, err);
            let _ = record_audit_event(
                audit_log_path,
                "launch_uninstaller",
                &format!("{} :: {}", app_name, launched_command),
                0,
                "failed",
                Some(msg.clone()),
                "app_manager",
            );
            Err(AppError::Io(msg))
        }
    }
}

fn extract_match_tokens(app_name: &str, publisher: Option<&str>) -> Vec<String> {
    const STOPWORDS: &[&str] = &[
        "microsoft",
        "windows",
        "system",
        "common",
        "program",
        "corporation",
        "incorporated",
        "software",
        "technologies",
        "technology",
        "solutions",
        "holdings",
        "group",
        "limited",
        "apps",
        "application",
        "update",
        "installer",
        "runtime",
        "setup",
        "client",
        "server",
        "studio",
        "version",
    ];

    let mut tokens = Vec::new();
    let mut seen = HashSet::new();

    let combined_sources = [Some(app_name), publisher];
    for source in combined_sources.into_iter().flatten() {
        let cleaned: String = source
            .chars()
            .map(|c| if c.is_ascii_alphanumeric() { c } else { ' ' })
            .collect();

        // Full normalized phrase if reasonably specific
        let full_compact: String = source
            .chars()
            .filter(|c| c.is_ascii_alphanumeric())
            .collect::<String>()
            .to_ascii_lowercase();
        if full_compact.len() >= 4
            && !STOPWORDS.contains(&full_compact.as_str())
            && seen.insert(full_compact.clone())
        {
            tokens.push(full_compact);
        }

        for word in cleaned.split_whitespace() {
            let lower = word.to_ascii_lowercase();
            if lower.len() >= 4
                && !lower.chars().all(|c| c.is_ascii_digit())
                && !STOPWORDS.contains(&lower.as_str())
                && seen.insert(lower.clone())
            {
                tokens.push(lower);
            }
        }
    }

    tokens
}

fn compute_dir_size_fast(dir: &Path) -> (u64, u64) {
    let mut size = 0u64;
    let mut files = 0u64;
    for entry in WalkDir::new(dir)
        .follow_links(false)
        .skip_hidden(false)
        .parallelism(jwalk::Parallelism::Serial)
        .into_iter()
        .flatten()
    {
        if !entry.file_type().is_dir() {
            if let Ok(meta) = entry.metadata() {
                size = size.saturating_add(meta.len());
                files = files.saturating_add(1);
            }
        }
    }
    (size, files)
}

pub fn find_leftovers_in_dirs(
    app_name: &str,
    publisher: Option<&str>,
    install_location: Option<&str>,
    base_dirs: &[(&str, PathBuf)],
) -> Result<Vec<LeftoverCandidate>, AppError> {
    let tokens = extract_match_tokens(app_name, publisher);
    if tokens.is_empty() && install_location.is_none() {
        return Ok(Vec::new());
    }

    let mut candidates = Vec::new();
    let mut seen_paths = HashSet::new();

    // Check explicit install_location if it still exists on disk
    if let Some(loc) = install_location {
        let trimmed = loc.trim();
        if !trimmed.is_empty() {
            let loc_path = Path::new(trimmed);
            if loc_path.is_dir() {
                let display = strip_verbatim_prefix(&loc_path.to_string_lossy());
                let norm = normalize_windows_path(&display);
                if seen_paths.insert(norm) {
                    let (size_bytes, file_count) = compute_dir_size_fast(loc_path);
                    let safety = preview_path_status(loc_path);
                    candidates.push(LeftoverCandidate {
                        path: display,
                        name: loc_path
                            .file_name()
                            .map(|n| n.to_string_lossy().to_string())
                            .unwrap_or_else(|| app_name.to_string()),
                        size_bytes,
                        file_count,
                        matched_reason: "Remaining install directory".to_string(),
                        is_protected: !safety.allowed,
                        protection_reason: safety.reason,
                    });
                }
            }
        }
    }

    for (label, base_dir) in base_dirs {
        if !base_dir.is_dir() {
            continue;
        }
        let Ok(entries) = fs::read_dir(base_dir) else {
            continue;
        };

        for entry_res in entries {
            let Ok(entry) = entry_res else {
                continue;
            };
            let path = entry.path();
            if !path.is_dir() {
                continue;
            }
            let folder_name = entry.file_name().to_string_lossy().to_string();
            let folder_compact: String = folder_name
                .chars()
                .filter(|c| c.is_ascii_alphanumeric())
                .collect::<String>()
                .to_ascii_lowercase();

            if folder_compact.len() < 3 {
                continue;
            }

            let matched_token = tokens.iter().find(|tok| folder_compact.contains(tok.as_str()));
            if let Some(tok) = matched_token {
                let display = strip_verbatim_prefix(&path.to_string_lossy());
                let norm = normalize_windows_path(&display);
                if seen_paths.insert(norm) {
                    let (size_bytes, file_count) = compute_dir_size_fast(&path);
                    let safety = preview_path_status(&path);
                    candidates.push(LeftoverCandidate {
                        path: display,
                        name: folder_name,
                        size_bytes,
                        file_count,
                        matched_reason: format!("{} folder matched '{}'", label, tok),
                        is_protected: !safety.allowed,
                        protection_reason: safety.reason,
                    });
                }
            }
        }
    }

    candidates.sort_by_key(|a| std::cmp::Reverse(a.size_bytes));
    Ok(candidates)
}

pub fn scan_app_leftovers(
    app_name: &str,
    publisher: Option<&str>,
    install_location: Option<&str>,
) -> Result<Vec<LeftoverCandidate>, AppError> {
    let mut base_dirs: Vec<(&str, PathBuf)> = Vec::new();
    if let Some(roaming) = dirs::data_dir() {
        base_dirs.push(("AppData\\Roaming", roaming));
    }
    if let Some(local) = dirs::data_local_dir() {
        base_dirs.push(("AppData\\Local", local));
    }
    if let Ok(program_data) = std::env::var("ProgramData") {
        let p = PathBuf::from(program_data);
        if p.is_dir() {
            base_dirs.push(("ProgramData", p));
        }
    }

    find_leftovers_in_dirs(app_name, publisher, install_location, &base_dirs)
}

pub(crate) fn validate_stale_registry_target(
    registry_scope: &str,
    registry_key_name: &str,
    confirmed_by_user: bool,
) -> Result<(), AppError> {
    if !confirmed_by_user {
        return Err(AppError::SafetyViolation {
            path: format!("{}:{}", registry_scope, registry_key_name),
            reason: "Removing a stale registry entry requires explicit user confirmation (confirmed_by_user = true)".to_string(),
        });
    }

    let trimmed_key = registry_key_name.trim();
    if trimmed_key.is_empty()
        || trimmed_key.contains('\\')
        || trimmed_key.contains('/')
        || trimmed_key.contains("..")
        || trimmed_key.contains('\0')
    {
        return Err(AppError::SafetyViolation {
            path: registry_key_name.to_string(),
            reason: "Invalid registry subkey name: path separators and traversal tokens are forbidden".to_string(),
        });
    }

    if !matches!(registry_scope, "hklm_64" | "hklm_32" | "hkcu") {
        return Err(AppError::InvalidInput(format!(
            "Unsupported registry scope '{}'",
            registry_scope
        )));
    }

    Ok(())
}

#[cfg(windows)]
pub fn remove_stale_app_entry(
    app_name: &str,
    registry_scope: &str,
    registry_key_name: &str,
    confirmed_by_user: bool,
    audit_log_path: &Path,
) -> Result<String, AppError> {
    use winreg::enums::{HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE, KEY_READ, KEY_WOW64_64KEY, KEY_WRITE};
    use winreg::RegKey;

    validate_stale_registry_target(registry_scope, registry_key_name, confirmed_by_user)?;

    let (hive, hive_label, subkey_path) = match registry_scope {
        "hklm_64" => (
            HKEY_LOCAL_MACHINE,
            "HKLM",
            r"SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall",
        ),
        "hklm_32" => (
            HKEY_LOCAL_MACHINE,
            "HKLM",
            r"SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall",
        ),
        "hkcu" => (
            HKEY_CURRENT_USER,
            "HKCU",
            r"SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall",
        ),
        other => {
            return Err(AppError::InvalidInput(format!(
                "Unsupported registry scope '{}'",
                other
            )));
        }
    };

    let full_key_desc = format!(r"{}\{}\{}", hive_label, subkey_path, registry_key_name);
    let audit_target = format!("{} [{}]", app_name, full_key_desc);

    let root_key = RegKey::predef(hive);
    let parent_res = root_key.open_subkey_with_flags(subkey_path, KEY_READ | KEY_WRITE | KEY_WOW64_64KEY);
    let parent_key = match parent_res {
        Ok(k) => k,
        Err(err) => {
            let msg = if err.kind() == std::io::ErrorKind::PermissionDenied {
                format!(
                    "Permission denied opening '{}'. Administrator privileges are required for machine-wide entries.",
                    full_key_desc
                )
            } else {
                format!("Failed to open registry parent '{}': {}", full_key_desc, err)
            };
            let _ = record_audit_event(
                audit_log_path,
                "remove_stale_registry",
                &audit_target,
                0,
                "failed",
                Some(msg.clone()),
                "app_manager",
            );
            return Err(AppError::Io(msg));
        }
    };

    if let Err(err) = parent_key.delete_subkey_all(registry_key_name) {
        let msg = if err.kind() == std::io::ErrorKind::PermissionDenied {
            format!(
                "Permission denied deleting '{}'. Relaunch DiskGate as Administrator to remove machine-wide entries.",
                full_key_desc
            )
        } else {
            format!("Failed to remove registry entry '{}': {}", full_key_desc, err)
        };
        let _ = record_audit_event(
            audit_log_path,
            "remove_stale_registry",
            &audit_target,
            0,
            "failed",
            Some(msg.clone()),
            "app_manager",
        );
        return Err(AppError::Io(msg));
    }

    record_audit_event(
        audit_log_path,
        "remove_stale_registry",
        &audit_target,
        0,
        "removed_stale_registry",
        None,
        "app_manager",
    )?;

    Ok(format!(
        "Removed stale registry entry for '{}' ({})",
        app_name, full_key_desc
    ))
}

#[cfg(not(windows))]
pub fn remove_stale_app_entry(
    _app_name: &str,
    _registry_scope: &str,
    _registry_key_name: &str,
    confirmed_by_user: bool,
    _audit_log_path: &Path,
) -> Result<String, AppError> {
    if !confirmed_by_user {
        return Err(AppError::SafetyViolation {
            path: "registry".to_string(),
            reason: "Confirmation required".to_string(),
        });
    }
    Err(AppError::InvalidInput(
        "Windows registry cleanup is only supported on Windows".to_string(),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    #[test]
    fn parses_quoted_and_msiexec_uninstall_commands_safely() {
        let quoted = parse_uninstall_command(r#""C:\Program Files\Demo\uninstall.exe" /S --flag"#).unwrap();
        assert_eq!(quoted.executable, r"C:\Program Files\Demo\uninstall.exe");
        assert_eq!(quoted.args, vec!["/S", "--flag"]);
        assert!(!quoted.is_msiexec);

        let msi = parse_uninstall_command("MsiExec.exe /I{1234-5678} /qn").unwrap();
        assert!(msi.is_msiexec);
        assert_eq!(msi.args, vec!["/X{1234-5678}"]);
    }

    #[test]
    fn rejects_shell_injection_in_uninstall_command() {
        for bad in [
            r"C:\app\unins.exe & calc.exe",
            r"C:\app\unins.exe | powershell",
            r"C:\app\unins.exe; del C:\foo",
            r"C:\app\unins.exe > out.txt",
        ] {
            let res = parse_uninstall_command(bad);
            assert!(
                matches!(res, Err(AppError::SafetyViolation { .. })),
                "Expected injection string '{}' to be rejected",
                bad
            );
        }
    }

    #[test]
    fn allows_ampersand_inside_quoted_uninstall_path() {
        let parsed =
            parse_uninstall_command(r#""C:\Program Files\A&B Tools\uninstall.exe" /S"#).unwrap();
        assert_eq!(parsed.executable, r"C:\Program Files\A&B Tools\uninstall.exe");
        assert_eq!(parsed.args, vec!["/S"]);
    }

    #[test]
    fn finds_matching_leftover_folders_in_temp_dirs() {
        let tmp = TempDir::new().unwrap();
        let appdata = tmp.path().join("Roaming");
        let matching = appdata.join("AcmeEditor");
        let unrelated = appdata.join("OtherStuff");
        fs::create_dir_all(&matching).unwrap();
        fs::create_dir_all(&unrelated).unwrap();
        fs::write(matching.join("cache.dat"), vec![0u8; 400]).unwrap();
        fs::write(unrelated.join("keep.dat"), vec![0u8; 400]).unwrap();

        let results = find_leftovers_in_dirs(
            "Acme Editor 2.0",
            Some("Acme Corp"),
            None,
            &[("AppData\\Roaming", appdata)],
        )
        .unwrap();

        assert_eq!(results.len(), 1);
        assert_eq!(results[0].name, "AcmeEditor");
        assert_eq!(results[0].size_bytes, 400);
    }

    #[test]
    fn detects_missing_install_location_and_uninstaller_on_disk() {
        let tmp = TempDir::new().unwrap();
        let missing_dir = tmp.path().join("DeletedApp");
        let missing_exe = missing_dir.join("uninstall.exe");

        let (missing_loc, reason_loc) = detect_missing_on_disk(
            Some(&missing_dir.to_string_lossy()),
            None,
            "win32_registry",
        );
        assert!(missing_loc);
        assert!(reason_loc.unwrap_or_default().contains("Install folder"));

        let (missing_unins, reason_unins) = detect_missing_on_disk(
            None,
            Some(&format!("\"{}\" /S", missing_exe.to_string_lossy())),
            "win32_registry",
        );
        assert!(missing_unins);
        assert!(reason_unins.unwrap_or_default().contains("Uninstaller executable missing"));

        let (msi_missing, _) = detect_missing_on_disk(
            None,
            Some("MsiExec.exe /X{1234-5678}"),
            "win32_registry",
        );
        assert!(!msi_missing);
    }

    #[test]
    fn rejects_unconfirmed_or_unsafe_stale_registry_removal() {
        let tmp = TempDir::new().unwrap();
        let audit_path = tmp.path().join("audit.jsonl");

        let unconfirmed = remove_stale_app_entry(
            "GhostApp",
            "hkcu",
            "GhostAppKey",
            false,
            &audit_path,
        );
        assert!(matches!(unconfirmed, Err(AppError::SafetyViolation { .. })));

        for bad_key in ["", "foo\\bar", "../escape", "bad/slash"] {
            let res = remove_stale_app_entry("GhostApp", "hkcu", bad_key, true, &audit_path);
            assert!(matches!(res, Err(AppError::SafetyViolation { .. })));
        }

        let bad_scope = remove_stale_app_entry("GhostApp", "hkcr", "ValidKey", true, &audit_path);
        assert!(matches!(bad_scope, Err(AppError::InvalidInput(_))));
    }
}
