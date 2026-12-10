use crate::error::AppError;
use jwalk::WalkDir;
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::path::{Component, Path, PathBuf};

#[cfg(windows)]
use std::os::windows::fs::MetadataExt;

#[cfg(windows)]
const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;

#[derive(Debug, Clone, Default)]
pub struct GuardOptions {
    pub allow_git_override: bool,
}

#[derive(Debug, Clone)]
pub struct ValidatedPath {
    pub canonical_path: PathBuf,
    pub trash_path: PathBuf,
    pub normalized: String,
    pub is_dir: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PathSafetyStatus {
    pub allowed: bool,
    pub is_git_repo: bool,
    pub reason: Option<String>,
}

/// Strips Windows verbatim prefixes (`\\?\`, `\\?\UNC\`, `\\.\`) for display and Shell operations.
pub fn strip_verbatim_prefix(raw: &str) -> String {
    if let Some(rest) = raw.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{}", rest)
    } else if let Some(rest) = raw.strip_prefix(r"\\?\") {
        rest.to_string()
    } else if let Some(rest) = raw.strip_prefix(r"\\.\") {
        rest.to_string()
    } else {
        raw.to_string()
    }
}

/// Normalizes a Windows path string for deterministic, case-insensitive comparison.
/// Preserves UNC double-backslash prefixes and trailing backslash ONLY on drive roots (`c:\`).
pub fn normalize_windows_path(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return String::new();
    }

    let stripped = strip_verbatim_prefix(trimmed).replace('/', r"\");
    let is_unc = stripped.starts_with(r"\\");

    let mut collapsed = String::with_capacity(stripped.len());
    let mut prev_sep = false;

    for (idx, ch) in stripped.chars().enumerate() {
        if ch == '\\' {
            if (is_unc && idx < 2) || !prev_sep {
                collapsed.push(ch);
                prev_sep = true;
            }
        } else {
            collapsed.push(ch);
            prev_sep = false;
        }
    }

    let mut lower = collapsed.to_ascii_lowercase();

    // Trim trailing backslash unless it is a drive root like "c:\"
    while lower.ends_with('\\') && !is_drive_root_str(&lower) && lower != r"\\" {
        lower.pop();
    }

    // If someone passed "c:" without backslash, keep it normalized as "c:\" if drive-only
    if lower.len() == 2 && lower.as_bytes()[1] == b':' && lower.as_bytes()[0].is_ascii_alphabetic() {
        lower.push('\\');
    }

    lower
}

fn is_drive_root_str(norm: &str) -> bool {
    let bytes = norm.as_bytes();
    bytes.len() == 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && bytes[2] == b'\\'
}

fn is_unc_share_root(norm: &str) -> bool {
    if !norm.starts_with(r"\\") {
        return false;
    }
    let rest = &norm[2..];
    let parts: Vec<&str> = rest.split('\\').filter(|s| !s.is_empty()).collect();
    parts.len() <= 2
}

pub(crate) fn is_symlink_or_junction(path: &Path, meta: &std::fs::Metadata) -> bool {
    if meta.file_type().is_symlink() {
        return true;
    }
    #[cfg(windows)]
    {
        if (meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT) != 0 {
            return std::fs::read_link(path).is_ok();
        }
    }
    false
}

fn has_parent_dir_component(path: &Path) -> bool {
    path.components()
        .any(|c| matches!(c, Component::ParentDir))
}

fn has_git_component(norm: &str) -> bool {
    norm.split('\\').any(|seg| seg == ".git")
}

fn collect_protected_user_roots() -> HashSet<String> {
    let mut roots = HashSet::new();

    let candidates: Vec<Option<PathBuf>> = vec![
        dirs::home_dir(),
        dirs::desktop_dir(),
        dirs::document_dir(),
        dirs::picture_dir(),
        dirs::download_dir(),
        dirs::video_dir(),
        dirs::audio_dir(),
        dirs::data_local_dir(),
        dirs::data_dir(),
        dirs::config_dir(),
        std::env::var_os("USERPROFILE").map(PathBuf::from),
        std::env::var_os("LOCALAPPDATA").map(PathBuf::from),
        std::env::var_os("APPDATA").map(PathBuf::from),
    ];

    for p in candidates.into_iter().flatten() {
        let norm = normalize_windows_path(&p.to_string_lossy());
        if !norm.is_empty() {
            roots.insert(norm);
        }
    }

    if let Some(home) = dirs::home_dir().or_else(|| std::env::var_os("USERPROFILE").map(PathBuf::from)) {
        let appdata = home.join("AppData");
        let locallow = appdata.join("LocalLow");
        roots.insert(normalize_windows_path(&appdata.to_string_lossy()));
        roots.insert(normalize_windows_path(&locallow.to_string_lossy()));
    }

    roots
}

fn collect_protected_program_roots() -> HashSet<String> {
    let mut roots = HashSet::new();
    for fixed in [r"c:\program files", r"c:\program files (x86)", r"c:\programdata"] {
        roots.insert(fixed.to_string());
    }
    for env_key in ["ProgramFiles", "ProgramFiles(x86)", "ProgramW6432", "ProgramData"] {
        if let Some(val) = std::env::var_os(env_key) {
            let norm = normalize_windows_path(&val.to_string_lossy());
            if !norm.is_empty() {
                roots.insert(norm);
            }
        }
    }
    roots
}

fn collect_windows_roots() -> Vec<String> {
    let mut roots = vec![r"c:\windows".to_string()];
    for env_key in ["SystemRoot", "WINDIR"] {
        if let Some(val) = std::env::var_os(env_key) {
            let norm = normalize_windows_path(&val.to_string_lossy());
            if !norm.is_empty() && !roots.contains(&norm) {
                roots.push(norm);
            }
        }
    }
    roots
}

/// Checks a normalized lowercase Windows path against the hardcoded Protected Path Denylist.
/// Returns `Ok(())` if the path passes the denylist, or `Err(reason)` if blocked.
pub fn check_denylist_normalized(norm: &str) -> Result<(), String> {
    if norm.is_empty() {
        return Err("Path cannot be empty".to_string());
    }

    // 1. Drive roots and UNC share roots
    if is_drive_root_str(norm) || is_unc_share_root(norm) {
        return Err("Drive roots and network share roots are strictly protected".to_string());
    }

    // 2. Any .git path segment
    if has_git_component(norm) {
        return Err("Paths inside a .git repository directory are strictly protected".to_string());
    }

    // 3. Windows system root (except strict children of <Windows>\Temp\)
    for win_root in collect_windows_roots() {
        let win_prefix = format!(r"{}\", win_root);
        let temp_root = format!(r"{}\temp", win_root);
        let temp_prefix = format!(r"{}\", temp_root);

        if norm == win_root {
            return Err("Windows system directory is strictly protected".to_string());
        }
        if norm.starts_with(&win_prefix) {
            if norm.starts_with(&temp_prefix) {
                // Strict child of Windows\Temp is allowed by denylist
                continue;
            }
            if norm == temp_root {
                return Err("Windows Temp root directory itself is protected; select items inside it instead".to_string());
            }
            return Err("Files and directories inside the Windows system directory are strictly protected".to_string());
        }
    }

    // 4. Program Files & ProgramData root levels
    let program_roots = collect_protected_program_roots();
    if program_roots.contains(norm) {
        return Err("Program Files and ProgramData root directories are strictly protected".to_string());
    }

    // 5. Critical system folders on any drive
    if norm.len() >= 3 && norm.as_bytes()[1] == b':' && norm.as_bytes()[2] == b'\\' {
        let after_drive = &norm[3..];
        let critical_top_folders = [
            "$recycle.bin",
            "system volume information",
            "recovery",
            "perflogs",
            "boot",
            "efi",
        ];
        for folder in critical_top_folders {
            if after_drive == folder || after_drive.starts_with(&format!(r"{}\", folder)) {
                return Err(format!(
                    "System-protected volume directory '{}' cannot be modified",
                    folder
                ));
            }
        }

        // <drive>:\users and immediate <drive>:\users\<username> root
        if after_drive == "users" {
            return Err("The Users root directory is strictly protected".to_string());
        }
        if let Some(rest) = after_drive.strip_prefix(r"users\") {
            if !rest.is_empty() && !rest.contains('\\') {
                return Err("User profile root directories are strictly protected".to_string());
            }
        }
    }

    // 6. Dynamically resolved user profile and standard user shell folder roots
    let user_roots = collect_protected_user_roots();
    if user_roots.contains(norm) {
        return Err("User profile and standard personal root folders (Desktop, Documents, Pictures, Downloads, AppData) are strictly protected".to_string());
    }

    Ok(())
}

/// Checks whether a directory contains any `.git` directory anywhere inside it (without following symlinks).
fn directory_contains_git(dir: &Path) -> Result<bool, AppError> {
    if dir.join(".git").exists() {
        return Ok(true);
    }

    for entry_res in WalkDir::new(dir)
        .follow_links(false)
        .skip_hidden(false)
        .parallelism(jwalk::Parallelism::Serial)
    {
        let entry = match entry_res {
            Ok(e) => e,
            Err(_) => continue,
        };
        if entry.file_name().to_string_lossy().eq_ignore_ascii_case(".git") {
            return Ok(true);
        }
    }

    Ok(false)
}

/// Fast bounded preflight check returning which directory paths in `paths` contain a `.git` repo
/// (up to depth 6 / 25,000 entries per folder so huge caches never stall the confirmation dialog).
pub fn find_git_containing_paths(paths: &[String]) -> Vec<String> {
    const MAX_PREFLIGHT_DEPTH: usize = 6;
    const MAX_PREFLIGHT_ENTRIES: usize = 25_000;

    let mut matched = Vec::new();
    for raw in paths {
        let raw_path = Path::new(raw);
        let lookup = match std::fs::symlink_metadata(raw_path) {
            Ok(m) if m.is_dir() => Some(raw_path.to_path_buf()),
            Ok(_) => None,
            Err(_) => {
                #[cfg(windows)]
                {
                    to_windows_verbatim_path(raw).filter(|vp| {
                        std::fs::symlink_metadata(vp)
                            .map(|m| m.is_dir())
                            .unwrap_or(false)
                    })
                }
                #[cfg(not(windows))]
                {
                    None
                }
            }
        };

        let Some(dir) = lookup else {
            continue;
        };

        if dir.join(".git").exists() {
            matched.push(raw.clone());
            continue;
        }

        let mut found_git = false;
        for entry_res in WalkDir::new(&dir)
            .follow_links(false)
            .skip_hidden(false)
            .max_depth(MAX_PREFLIGHT_DEPTH)
            .parallelism(jwalk::Parallelism::Serial)
            .into_iter()
            .take(MAX_PREFLIGHT_ENTRIES)
        {
            let Ok(entry) = entry_res else {
                continue;
            };
            if entry.file_name().to_string_lossy().eq_ignore_ascii_case(".git") {
                found_git = true;
                break;
            }
        }

        if found_git {
            matched.push(raw.clone());
        }
    }

    matched
}

/// Checks ancestors and target for symlinks/junctions, ensuring none resolve into a protected path
/// or fail to resolve (dangling reparse point).
fn verify_no_unsafe_reparse_points(path: &Path) -> Result<(), AppError> {
    let mut current = PathBuf::new();
    for component in path.components() {
        current.push(component);

        // Skip prefix/root components like `C:` or `\`
        if matches!(component, Component::Prefix(_) | Component::RootDir) {
            continue;
        }

        let meta = std::fs::symlink_metadata(&current).map_err(|e| AppError::SafetyViolation {
            path: path.display().to_string(),
            reason: format!("Unable to inspect path metadata at '{}': {}", current.display(), e),
        })?;

        if is_symlink_or_junction(&current, &meta) {
            let resolved = std::fs::canonicalize(&current).map_err(|e| AppError::SafetyViolation {
                path: path.display().to_string(),
                reason: format!(
                    "Dangling or unresolvable symlink/junction detected at '{}': {}",
                    current.display(),
                    e
                ),
            })?;
            let resolved_norm = normalize_windows_path(&resolved.to_string_lossy());
            if let Err(reason) = check_denylist_normalized(&resolved_norm) {
                return Err(AppError::SafetyViolation {
                    path: path.display().to_string(),
                    reason: format!(
                        "Symlink/junction at '{}' resolves into protected location: {}",
                        current.display(),
                        reason
                    ),
                });
            }

            // Also verify the full target canonicalized path
            let full_resolved = std::fs::canonicalize(path).map_err(|e| AppError::SafetyViolation {
                path: path.display().to_string(),
                reason: format!(
                    "Cannot canonicalize path traversed through symlink/junction: {}",
                    e
                ),
            })?;
            let full_norm = normalize_windows_path(&full_resolved.to_string_lossy());
            if let Err(reason) = check_denylist_normalized(&full_norm) {
                return Err(AppError::SafetyViolation {
                    path: path.display().to_string(),
                    reason: format!(
                        "Target resolves through symlink/junction into protected location: {}",
                        reason
                    ),
                });
            }
        }
    }

    Ok(())
}

#[cfg(windows)]
fn to_windows_verbatim_path(raw: &str) -> Option<PathBuf> {
    if raw.starts_with(r"\\?\") {
        return None;
    }
    let replaced = raw.replace('/', r"\");
    let bytes = replaced.as_bytes();
    if bytes.len() >= 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && bytes[2] == b'\\'
    {
        return Some(PathBuf::from(format!(r"\\?\{}", replaced)));
    }
    None
}

/// Validates a path against all safety invariants before any deletion is permitted.
pub fn validate_path_for_deletion(
    raw_path: &Path,
    opts: &GuardOptions,
) -> Result<ValidatedPath, AppError> {
    let raw_str = raw_path.to_string_lossy().to_string();
    if raw_str.trim().is_empty() {
        return Err(AppError::InvalidInput("Path cannot be empty".to_string()));
    }

    if !raw_path.is_absolute() {
        return Err(AppError::SafetyViolation {
            path: raw_str,
            reason: "Relative paths are not allowed for deletion".to_string(),
        });
    }

    if has_parent_dir_component(raw_path) {
        return Err(AppError::SafetyViolation {
            path: raw_str,
            reason: "Parent directory traversal ('..') is strictly forbidden".to_string(),
        });
    }

    let raw_norm = normalize_windows_path(&raw_str);
    if let Err(reason) = check_denylist_normalized(&raw_norm) {
        return Err(AppError::SafetyViolation {
            path: raw_str,
            reason,
        });
    }

    // Check target existence without following symlinks; on Windows retry with `\\?\` verbatim
    // path so paths > 260 chars or segments with trailing spaces/dots resolve reliably.
    let (lookup_path, meta) = match std::fs::symlink_metadata(raw_path) {
        Ok(m) => (raw_path.to_path_buf(), m),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            #[cfg(windows)]
            {
                if let Some(verbatim) = to_windows_verbatim_path(&raw_str) {
                    if let Ok(vm) = std::fs::symlink_metadata(&verbatim) {
                        (verbatim, vm)
                    } else {
                        return Err(AppError::NotFound(raw_str));
                    }
                } else {
                    return Err(AppError::NotFound(raw_str));
                }
            }
            #[cfg(not(windows))]
            {
                return Err(AppError::NotFound(raw_str));
            }
        }
        Err(e) => return Err(AppError::Io(e.to_string())),
    };

    verify_no_unsafe_reparse_points(&lookup_path)?;

    let canonical_path = std::fs::canonicalize(&lookup_path).map_err(|e| AppError::SafetyViolation {
        path: raw_str.clone(),
        reason: format!("Failed to canonicalize target path: {}", e),
    })?;

    let canonical_norm = normalize_windows_path(&canonical_path.to_string_lossy());
    if let Err(reason) = check_denylist_normalized(&canonical_norm) {
        return Err(AppError::SafetyViolation {
            path: raw_str,
            reason,
        });
    }

    let is_dir = meta.is_dir();

    if is_dir
        && !opts.allow_git_override
        && directory_contains_git(&canonical_path)?
    {
        return Err(AppError::SafetyViolation {
            path: raw_str,
            reason: "Directory contains a .git repository. Deletion is blocked unless explicitly overridden.".to_string(),
        });
    }

    // Windows Shell IFileOperation (used by `trash::delete`) prefers non-verbatim paths under MAX_PATH.
    let stripped = strip_verbatim_prefix(&canonical_path.to_string_lossy());
    let trash_path = if stripped.len() < 260 {
        PathBuf::from(stripped)
    } else {
        canonical_path.clone()
    };

    Ok(ValidatedPath {
        canonical_path,
        trash_path,
        normalized: canonical_norm,
        is_dir,
    })
}

/// Fast read-only safety status preview for UI display (does not recurse deeply into large trees).
pub fn preview_path_status(path: &Path) -> PathSafetyStatus {
    let raw_str = path.to_string_lossy().to_string();
    if raw_str.trim().is_empty() || !path.is_absolute() || has_parent_dir_component(path) {
        return PathSafetyStatus {
            allowed: false,
            is_git_repo: false,
            reason: Some("Invalid or relative path".to_string()),
        };
    }

    let norm = normalize_windows_path(&raw_str);
    if let Err(reason) = check_denylist_normalized(&norm) {
        return PathSafetyStatus {
            allowed: false,
            is_git_repo: has_git_component(&norm),
            reason: Some(reason),
        };
    }

    if let Ok(meta) = std::fs::symlink_metadata(path) {
        if is_symlink_or_junction(path, &meta) {
            if let Ok(resolved) = std::fs::canonicalize(path) {
                let resolved_norm = normalize_windows_path(&resolved.to_string_lossy());
                if let Err(reason) = check_denylist_normalized(&resolved_norm) {
                    return PathSafetyStatus {
                        allowed: false,
                        is_git_repo: false,
                        reason: Some(format!("Symlink/junction to protected path: {}", reason)),
                    };
                }
            } else {
                return PathSafetyStatus {
                    allowed: false,
                    is_git_repo: false,
                    reason: Some("Unresolvable symlink or junction".to_string()),
                };
            }
        }

        if meta.is_dir() && path.join(".git").exists() {
            return PathSafetyStatus {
                allowed: false,
                is_git_repo: true,
                reason: Some("Protected Git repository (.git)".to_string()),
            };
        }
    }

    PathSafetyStatus {
        allowed: true,
        is_git_repo: false,
        reason: None,
    }
}

/// Hardcoded critical Windows & self-protection process denylist (lowercase).
const PROTECTED_PROCESS_NAMES: &[&str] = &[
    "system",
    "registry",
    "memory compression",
    "secure system",
    "idle",
    "system idle process",
    "smss.exe",
    "csrss.exe",
    "wininit.exe",
    "services.exe",
    "lsass.exe",
    "lsaiso.exe",
    "winlogon.exe",
    "svchost.exe",
    "dwm.exe",
    "explorer.exe",
    "fontdrvhost.exe",
    "sihost.exe",
    "taskhostw.exe",
    "runtimebroker.exe",
    "ctfmon.exe",
    "audiodg.exe",
    "spoolsv.exe",
    "msmpeng.exe",
    "nissrv.exe",
    "securityhealthservice.exe",
    "searchindexer.exe",
    "wudfhost.exe",
    "dashost.exe",
    "dllhost.exe",
    "conhost.exe",
    "diskgate.exe",
];

/// Checks whether a process PID/name is protected from supervised memory actions or termination.
pub fn is_process_protected(pid: u32, process_name: &str) -> (bool, Option<String>) {
    if pid == 0 || pid == 4 {
        return (
            true,
            Some(format!("Kernel/system PID {} is strictly protected", pid)),
        );
    }

    if pid == std::process::id() {
        return (
            true,
            Some("DiskGate's own process is strictly protected".to_string()),
        );
    }

    let lower = process_name.trim().to_ascii_lowercase();
    if lower.is_empty() {
        return (true, Some("Unnamed system process is protected".to_string()));
    }

    let with_exe = if lower.ends_with(".exe") {
        lower.clone()
    } else {
        format!("{}.exe", lower)
    };
    let without_exe = lower.strip_suffix(".exe").unwrap_or(&lower);

    for &protected in PROTECTED_PROCESS_NAMES {
        let prot_no_exe = protected.strip_suffix(".exe").unwrap_or(protected);
        if lower == protected || with_exe == protected || without_exe == prot_no_exe {
            return (
                true,
                Some(format!(
                    "Critical Windows/application process '{}' is protected by Safety Gate",
                    process_name
                )),
            );
        }
    }

    (false, None)
}

/// Validates a process target before any supervised memory trim or termination executes.
pub fn validate_process_action(
    pid: u32,
    process_name: &str,
    action: &str,
) -> Result<(), AppError> {
    let (protected, reason) = is_process_protected(pid, process_name);
    if protected {
        return Err(AppError::SafetyViolation {
            path: format!("pid:{} ({})", pid, process_name),
            reason: reason.unwrap_or_else(|| {
                format!("Process '{}' is protected against '{}'", process_name, action)
            }),
        });
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use tempfile::TempDir;

    #[test]
    fn rejects_drive_roots() {
        for root in [r"C:\", r"D:\", r"c:/", r"C:"] {
            let norm = normalize_windows_path(root);
            assert!(
                check_denylist_normalized(&norm).is_err(),
                "Expected drive root '{}' to be rejected",
                root
            );
        }
    }

    #[test]
    fn rejects_windows_system_paths_and_allows_windows_temp_children() {
        for blocked in [
            r"C:\Windows",
            r"C:\Windows\System32",
            r"C:\Windows\System32\cmd.exe",
            r"C:\Windows\Temp",
            r"c:/windows/temp/",
        ] {
            let norm = normalize_windows_path(blocked);
            assert!(
                check_denylist_normalized(&norm).is_err(),
                "Expected '{}' to be blocked",
                blocked
            );
        }

        let safe_temp_child = normalize_windows_path(r"C:\Windows\Temp\safe_test_file.tmp");
        assert!(
            check_denylist_normalized(&safe_temp_child).is_ok(),
            "Expected child of C:\\Windows\\Temp to pass denylist"
        );
    }

    #[test]
    fn rejects_program_and_system_volume_roots() {
        for blocked in [
            r"C:\Program Files",
            r"C:\Program Files (x86)",
            r"C:\ProgramData",
            r"C:\Users",
            r"C:\$Recycle.Bin",
            r"D:\System Volume Information",
            r"C:\Recovery",
        ] {
            let norm = normalize_windows_path(blocked);
            assert!(
                check_denylist_normalized(&norm).is_err(),
                "Expected '{}' to be blocked",
                blocked
            );
        }
    }

    #[test]
    fn rejects_dynamic_user_roots() {
        let candidates = [
            dirs::home_dir(),
            dirs::desktop_dir(),
            dirs::document_dir(),
            dirs::download_dir(),
            dirs::picture_dir(),
            dirs::data_local_dir(),
            dirs::data_dir(),
        ];

        for dir in candidates.into_iter().flatten() {
            let norm = normalize_windows_path(&dir.to_string_lossy());
            assert!(
                check_denylist_normalized(&norm).is_err(),
                "Expected user root '{}' to be blocked",
                dir.display()
            );
        }
    }

    #[test]
    fn rejects_parent_traversal() {
        let path = Path::new(r"C:\Temp\foo\..\bar");
        let res = validate_path_for_deletion(path, &GuardOptions::default());
        assert!(matches!(res, Err(AppError::SafetyViolation { .. })));
    }

    #[test]
    fn rejects_git_directories_unless_overridden() {
        let tmp = TempDir::new().unwrap();
        let repo = tmp.path().join("my_project");
        let nested_git = repo.join("sub").join(".git");
        fs::create_dir_all(&nested_git).unwrap();
        fs::write(nested_git.join("HEAD"), "ref: refs/heads/main\n").unwrap();

        let opts = GuardOptions {
            allow_git_override: false,
        };
        let blocked = validate_path_for_deletion(&repo, &opts);
        assert!(
            matches!(blocked, Err(AppError::SafetyViolation { .. })),
            "Expected .git-containing directory to be blocked"
        );

        let override_opts = GuardOptions {
            allow_git_override: true,
        };
        let allowed = validate_path_for_deletion(&repo, &override_opts);
        assert!(
            allowed.is_ok(),
            "Expected .git-containing directory to be allowed when override is true: {:?}",
            allowed
        );

        // Even with override, the .git folder itself remains strictly protected
        let git_direct = validate_path_for_deletion(&nested_git, &override_opts);
        assert!(matches!(git_direct, Err(AppError::SafetyViolation { .. })));
    }

    #[test]
    fn finds_nested_git_repos_for_preflight() {
        let tmp = TempDir::new().unwrap();
        let with_nested = tmp.path().join("IntelliJIdea2025.3");
        let nested_git = with_nested.join("settingsSync").join(".git");
        fs::create_dir_all(&nested_git).unwrap();
        fs::write(nested_git.join("HEAD"), "ref: refs/heads/main\n").unwrap();

        let plain_dir = tmp.path().join("PlainFolder");
        fs::create_dir_all(&plain_dir).unwrap();
        fs::write(plain_dir.join("notes.txt"), "clean").unwrap();

        let input = vec![
            with_nested.to_string_lossy().to_string(),
            plain_dir.to_string_lossy().to_string(),
        ];
        let found = find_git_containing_paths(&input);
        assert_eq!(found, vec![with_nested.to_string_lossy().to_string()]);
    }

    #[test]
    fn allows_regular_temp_file_and_dir() {
        let tmp = TempDir::new().unwrap();
        let folder = tmp.path().join("cache_dir");
        fs::create_dir_all(&folder).unwrap();
        let file = folder.join("artifact.bin");
        fs::write(&file, b"hello world").unwrap();

        let validated_file = validate_path_for_deletion(&file, &GuardOptions::default()).unwrap();
        assert!(!validated_file.is_dir);

        let validated_dir = validate_path_for_deletion(&folder, &GuardOptions::default()).unwrap();
        assert!(validated_dir.is_dir);
    }

    #[cfg(windows)]
    #[test]
    fn rejects_junction_pointing_to_protected_windows_dir() {
        let tmp = TempDir::new().unwrap();
        let junction_path = tmp.path().join("sys32_link");
        let target = Path::new(r"C:\Windows\System32");
        if !target.exists() {
            return;
        }

        let status = std::process::Command::new("cmd")
            .args([
                "/C",
                "mklink",
                "/J",
                &junction_path.to_string_lossy(),
                &target.to_string_lossy(),
            ])
            .output();

        let Ok(out) = status else {
            return;
        };
        if !out.status.success() || !junction_path.exists() {
            return;
        }

        let res_direct = validate_path_for_deletion(&junction_path, &GuardOptions::default());
        assert!(
            matches!(res_direct, Err(AppError::SafetyViolation { .. })),
            "Junction pointing to System32 must be rejected"
        );

        let child_via_junction = junction_path.join("cmd.exe");
        if child_via_junction.exists() {
            let res_child =
                validate_path_for_deletion(&child_via_junction, &GuardOptions::default());
            assert!(
                matches!(res_child, Err(AppError::SafetyViolation { .. })),
                "Child traversed through junction to System32 must be rejected"
            );
        }

        let _ = fs::remove_dir(&junction_path);
    }

    #[test]
    fn rejects_protected_system_and_self_processes() {
        assert!(validate_process_action(0, "System Idle Process", "terminate").is_err());
        assert!(validate_process_action(4, "System", "terminate").is_err());
        assert!(
            validate_process_action(std::process::id(), "diskgate.exe", "trim").is_err(),
            "Self PID must be protected"
        );

        for proc_name in [
            "lsass.exe",
            "LSASS.EXE",
            "svchost.exe",
            "svchost",
            "explorer.exe",
            "winlogon.exe",
            "dwm.exe",
            "DiskGate.exe",
        ] {
            let res = validate_process_action(99999, proc_name, "terminate");
            assert!(
                matches!(res, Err(AppError::SafetyViolation { .. })),
                "Expected critical process '{}' to be rejected",
                proc_name
            );
        }

        assert!(validate_process_action(12345, "notepad.exe", "trim").is_ok());
    }
}
