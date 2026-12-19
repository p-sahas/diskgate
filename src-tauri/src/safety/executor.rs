use crate::error::AppError;
use crate::safety::guard::{
    is_symlink_or_junction, normalize_windows_path, validate_path_for_deletion, GuardOptions,
};
use chrono::Utc;
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::fs::{self, OpenOptions};
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;

#[cfg(windows)]
use std::os::windows::ffi::OsStrExt;

fn default_delete_mode() -> String {
    "recycle_bin".to_string()
}

static PLAN_COUNTER: AtomicU64 = AtomicU64::new(1);

#[derive(Default)]
pub struct CleanupState {
    pub is_running: Arc<AtomicBool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CleanupProgress {
    pub completed: usize,
    pub total: usize,
    pub current_path: String,
    pub mode: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CleanupItem {
    pub path: String,
    pub expected_size_bytes: u64,
    pub is_dir: bool,
    pub source: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CleanupPlan {
    pub items: Vec<CleanupItem>,
    pub confirmed_by_user: bool,
    #[serde(default)]
    pub allow_git_override: bool,
    #[serde(default = "default_delete_mode")]
    pub delete_mode: String,
    #[serde(default)]
    pub force_confirmed: bool,
    #[serde(default)]
    pub schedule_reboot_if_locked: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CleanupItemOutcome {
    pub path: String,
    pub size_bytes: u64,
    pub status: String,
    pub error: Option<String>,
    pub timestamp: String,
    #[serde(default)]
    pub is_dir: bool,
    #[serde(default)]
    pub failure_code: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CleanupReport {
    pub plan_id: String,
    pub executed_at: String,
    pub total_requested: usize,
    pub succeeded: usize,
    pub blocked: usize,
    pub failed: usize,
    pub bytes_freed: u64,
    pub outcomes: Vec<CleanupItemOutcome>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AuditLogEntry {
    pub id: String,
    pub timestamp: String,
    pub plan_id: String,
    pub action: String,
    pub path: String,
    pub size_bytes: u64,
    pub status: String,
    pub error: Option<String>,
    pub source: String,
}

pub fn default_audit_log_path() -> Result<PathBuf, AppError> {
    let base = dirs::data_local_dir().ok_or_else(|| {
        AppError::Internal("Could not resolve local application data directory".to_string())
    })?;
    Ok(base.join("DiskGate").join("audit_log.jsonl"))
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CrashLogSnapshot {
    pub path: String,
    pub lines: Vec<String>,
    pub size_bytes: u64,
}

pub fn default_crash_log_path() -> Result<PathBuf, AppError> {
    let base = dirs::data_local_dir().ok_or_else(|| {
        AppError::Internal("Could not resolve local application data directory".to_string())
    })?;
    Ok(base.join("DiskGate").join("crash.log"))
}

pub(crate) fn append_crash_log_to(log_path: &Path, context: &str, message: &str) {
    if let Some(parent) = log_path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    if let Ok(mut file) = OpenOptions::new().create(true).append(true).open(log_path) {
        let ts = Utc::now().to_rfc3339();
        let _ = writeln!(file, "{} [{}] {}", ts, context, message);
    }
}

pub fn append_crash_log(context: &str, message: &str) {
    if let Ok(log_path) = default_crash_log_path() {
        append_crash_log_to(&log_path, context, message);
    }
}

pub(crate) fn read_crash_log_from(
    log_path: &Path,
    limit: usize,
) -> Result<CrashLogSnapshot, AppError> {
    let display_path = log_path.to_string_lossy().to_string();
    if !log_path.exists() {
        return Ok(CrashLogSnapshot {
            path: display_path,
            lines: Vec::new(),
            size_bytes: 0,
        });
    }

    let size_bytes = fs::metadata(log_path).map(|m| m.len()).unwrap_or(0);
    let file = fs::File::open(log_path)?;
    let reader = BufReader::new(file);
    let mut all_lines = Vec::new();
    for line in reader.lines().map_while(Result::ok) {
        let trimmed = line.trim_end().to_string();
        if !trimmed.is_empty() {
            all_lines.push(trimmed);
        }
    }

    // Return newest entries first up to limit
    all_lines.reverse();
    if limit > 0 {
        all_lines.truncate(limit);
    }

    Ok(CrashLogSnapshot {
        path: display_path,
        lines: all_lines,
        size_bytes,
    })
}

pub(crate) fn clear_crash_log_at(
    log_path: &Path,
    confirmed_by_user: bool,
) -> Result<(), AppError> {
    if !confirmed_by_user {
        return Err(AppError::SafetyViolation {
            path: log_path.to_string_lossy().to_string(),
            reason: "Clearing crash diagnostics requires explicit confirmation".to_string(),
        });
    }
    if log_path.exists() {
        fs::write(log_path, "")?;
    }
    Ok(())
}

pub fn read_crash_log(limit: usize) -> Result<CrashLogSnapshot, AppError> {
    let path = default_crash_log_path()?;
    read_crash_log_from(&path, limit)
}

pub fn clear_crash_log(confirmed_by_user: bool) -> Result<(), AppError> {
    let path = default_crash_log_path()?;
    clear_crash_log_at(&path, confirmed_by_user)
}

pub(crate) fn extract_panic_message(payload: &(dyn std::any::Any + Send)) -> String {
    if let Some(s) = payload.downcast_ref::<&str>() {
        (*s).to_string()
    } else if let Some(s) = payload.downcast_ref::<String>() {
        s.clone()
    } else {
        "Unknown internal panic".to_string()
    }
}

#[cfg(windows)]
pub(crate) struct StaComGuard {
    should_uninit: bool,
}

#[cfg(windows)]
impl StaComGuard {
    pub(crate) fn enter() -> Self {
        use windows::Win32::System::Com::{
            CoInitializeEx, COINIT_APARTMENTTHREADED, COINIT_DISABLE_OLE1DDE,
        };
        // SAFETY: Initializes an STA COM apartment for the current thread; paired conditionally in `Drop`.
        let hr = unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE) };
        Self {
            should_uninit: hr.is_ok(),
        }
    }
}

#[cfg(windows)]
impl Drop for StaComGuard {
    fn drop(&mut self) {
        if self.should_uninit {
            // SAFETY: Balanced with the matching successful `CoInitializeEx` call on this exact thread.
            unsafe { windows::Win32::System::Com::CoUninitialize() };
        }
    }
}

fn append_audit_entry(audit_log_path: &Path, entry: &AuditLogEntry) -> Result<(), AppError> {
    if let Some(parent) = audit_log_path.parent() {
        fs::create_dir_all(parent)?;
    }
    let mut file = OpenOptions::new()
        .create(true)
        .append(true)
        .open(audit_log_path)?;
    let line = serde_json::to_string(entry)?;
    writeln!(file, "{}", line)?;
    Ok(())
}

#[cfg(windows)]
fn to_wide_null(path: &Path) -> Vec<u16> {
    path.as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect()
}

fn clear_readonly_attributes(path: &Path) {
    #[cfg(windows)]
    {
        let wide = to_wide_null(path);
        // SAFETY: `wide` is a valid null-terminated UTF-16 path slice passed for the duration of the call.
        unsafe {
            windows_sys::Win32::Storage::FileSystem::SetFileAttributesW(
                wide.as_ptr(),
                windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_NORMAL,
            );
        }
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if let Ok(meta) = fs::symlink_metadata(path) {
            let mut perms = meta.permissions();
            let mode = perms.mode();
            if (mode & 0o200) == 0 {
                perms.set_mode(mode | 0o200);
                let _ = fs::set_permissions(path, perms);
            }
        }
    }
}

pub(crate) fn force_remove_tree(root: &Path) -> std::io::Result<()> {
    const MAX_TREE_DEPTH: usize = 512;
    let mut stack: Vec<(PathBuf, bool, usize)> = vec![(root.to_path_buf(), false, 0)];

    while let Some((current, visited_children, depth)) = stack.pop() {
        if visited_children {
            clear_readonly_attributes(&current);
            fs::remove_dir(&current)?;
            continue;
        }

        let meta = fs::symlink_metadata(&current)?;
        clear_readonly_attributes(&current);

        if is_symlink_or_junction(&current, &meta) {
            if meta.is_dir() {
                fs::remove_dir(&current)?;
            } else {
                fs::remove_file(&current)?;
            }
            continue;
        }

        #[cfg(windows)]
        {
            use std::os::windows::fs::MetadataExt;
            const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;
            if meta.is_dir() && (meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT) != 0 {
                fs::remove_dir(&current)?;
                continue;
            }
        }

        if meta.is_dir() {
            if depth >= MAX_TREE_DEPTH {
                return Err(std::io::Error::other(
                    "Maximum directory nesting depth exceeded",
                ));
            }

            let mut children = Vec::new();
            for entry_res in fs::read_dir(&current)? {
                let entry = entry_res?;
                children.push(entry.path());
            }

            stack.push((current, true, depth));
            for child in children {
                stack.push((child, false, depth + 1));
            }
        } else {
            fs::remove_file(&current)?;
        }
    }

    Ok(())
}

#[cfg(windows)]
fn schedule_delete_on_reboot(path: &Path) -> Result<(), String> {
    if !crate::memory::is_process_elevated() {
        return Err("Scheduling delete-on-reboot requires Administrator privileges".to_string());
    }
    let wide = to_wide_null(path);
    // SAFETY: `wide` is a valid null-terminated UTF-16 string and `lpNewFileName` is NULL as documented for `MOVEFILE_DELAY_UNTIL_REBOOT`.
    let ok = unsafe {
        windows_sys::Win32::Storage::FileSystem::MoveFileExW(
            wide.as_ptr(),
            std::ptr::null(),
            windows_sys::Win32::Storage::FileSystem::MOVEFILE_DELAY_UNTIL_REBOOT,
        )
    };
    if ok == 0 {
        Err(std::io::Error::last_os_error().to_string())
    } else {
        Ok(())
    }
}

#[cfg(not(windows))]
fn schedule_delete_on_reboot(_path: &Path) -> Result<(), String> {
    Err("Delete-on-reboot scheduling is only supported on Windows".to_string())
}

struct AuditWriteCtx<'a> {
    audit_log_path: &'a Path,
    plan_id: &'a str,
    action: &'a str,
    outcomes: Vec<CleanupItemOutcome>,
}

struct RecordOutcome<'a> {
    idx: usize,
    item: &'a CleanupItem,
    size_bytes: u64,
    status: &'a str,
    error: Option<String>,
    failure_code: Option<&'a str>,
}

impl<'a> AuditWriteCtx<'a> {
    fn record(&mut self, rec: RecordOutcome<'_>) -> Result<(), AppError> {
        let ts = Utc::now().to_rfc3339();
        let entry_id = format!("{}-{}", self.plan_id, rec.idx);
        let outcome = CleanupItemOutcome {
            path: rec.item.path.clone(),
            size_bytes: rec.size_bytes,
            status: rec.status.to_string(),
            error: rec.error.clone(),
            timestamp: ts.clone(),
            is_dir: rec.item.is_dir,
            failure_code: rec.failure_code.map(str::to_string),
        };
        let log_entry = AuditLogEntry {
            id: entry_id,
            timestamp: ts,
            plan_id: self.plan_id.to_string(),
            action: self.action.to_string(),
            path: rec.item.path.clone(),
            size_bytes: rec.size_bytes,
            status: rec.status.to_string(),
            error: rec.error,
            source: rec.item.source.clone(),
        };
        append_audit_entry(self.audit_log_path, &log_entry)?;
        self.outcomes.push(outcome);
        Ok(())
    }
}

fn is_covered_by_ancestor(norm_path: &str, dir_norms: &HashSet<String>) -> bool {
    let mut slice = norm_path;
    while let Some(pos) = slice.rfind('\\') {
        if pos == 0 {
            break;
        }
        let parent = &slice[..pos];
        if parent.len() == 2 && parent.ends_with(':') {
            break;
        }
        if dir_norms.contains(parent) {
            return true;
        }
        slice = parent;
    }
    false
}

fn format_bytes_human(bytes: u64) -> String {
    const UNITS: &[&str] = &["B", "KiB", "MiB", "GiB", "TiB"];
    if bytes == 0 {
        return "0 B".to_string();
    }
    let mut val = bytes as f64;
    let mut idx = 0usize;
    while val >= 1024.0 && idx + 1 < UNITS.len() {
        val /= 1024.0;
        idx += 1;
    }
    if idx == 0 {
        format!("{} B", bytes)
    } else {
        format!("{:.1} {}", val, UNITS[idx])
    }
}

fn extract_drive_root(path: &Path) -> Option<String> {
    let clean = crate::safety::guard::strip_verbatim_prefix(&path.to_string_lossy());
    let bytes = clean.as_bytes();
    if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        let letter = (bytes[0] as char).to_ascii_uppercase();
        return Some(format!(r"{}:\", letter));
    }
    None
}

pub(crate) fn classify_trash_error(raw_err: &str, trash_path: &Path) -> (&'static str, String) {
    let lower = raw_err.to_ascii_lowercase();
    let is_bin_capacity_or_path = lower.contains("80270022")
        || lower.contains("2150039586")
        || lower.contains("80270023")
        || lower.contains("80270024")
        || lower.contains("too large")
        || lower.contains("too big")
        || lower.contains("recycle bin")
        || trash_path.to_string_lossy().len() >= 255;

    if is_bin_capacity_or_path {
        (
            "recycle_bin_too_large",
            format!(
                "Windows Recycle Bin could not accept this item (too large, bin full, or path exceeds 259 chars). Retry with Force Delete (Permanent) to erase it. ({})",
                raw_err
            ),
        )
    } else {
        (
            "trash_error",
            AppError::TrashError(raw_err.to_string()).to_string(),
        )
    }
}

/// Executes a user-confirmed cleanup plan.
/// Defaults strictly to moving items to the OS Recycle Bin via `trash::delete`.
/// Opt-in `delete_mode = "force_permanent"` requires `force_confirmed = true`.
pub fn execute_cleanup_plan(
    plan: CleanupPlan,
    audit_log_path: &Path,
) -> Result<CleanupReport, AppError> {
    execute_cleanup_plan_with_progress(plan, audit_log_path, |_| {})
}

pub fn execute_cleanup_plan_with_progress<F>(
    plan: CleanupPlan,
    audit_log_path: &Path,
    mut on_progress: F,
) -> Result<CleanupReport, AppError>
where
    F: FnMut(CleanupProgress),
{
    if !plan.confirmed_by_user {
        return Err(AppError::SafetyViolation {
            path: "<cleanup_plan>".to_string(),
            reason: "Cleanup execution requires explicit user confirmation (confirmed_by_user = true)".to_string(),
        });
    }

    if plan.items.is_empty() {
        return Err(AppError::InvalidInput(
            "Cleanup plan contains no items".to_string(),
        ));
    }

    let mode = if plan.delete_mode.trim().is_empty() {
        "recycle_bin"
    } else {
        plan.delete_mode.trim()
    };

    let is_force = match mode {
        "recycle_bin" => false,
        "force_permanent" => {
            if !plan.force_confirmed {
                return Err(AppError::SafetyViolation {
                    path: "<cleanup_plan>".to_string(),
                    reason: "Force permanent deletion requires explicit secondary confirmation (force_confirmed = true)".to_string(),
                });
            }
            true
        }
        other => {
            return Err(AppError::InvalidInput(format!(
                "Unsupported delete_mode '{}'",
                other
            )));
        }
    };

    let seq = PLAN_COUNTER.fetch_add(1, Ordering::Relaxed);
    let now = Utc::now();
    let plan_id = format!("plan-{}-{}", now.timestamp_millis(), seq);
    let executed_at = now.to_rfc3339();
    let action_name = if is_force {
        "force_delete"
    } else {
        "recycle_bin"
    };
    let total_items = plan.items.len();
    let mut audit_ctx = AuditWriteCtx {
        audit_log_path,
        plan_id: &plan_id,
        action: action_name,
        outcomes: Vec::with_capacity(total_items),
    };

    let guard_opts = GuardOptions {
        allow_git_override: plan.allow_git_override,
    };

    #[cfg(windows)]
    let _com_guard = (!is_force).then(StaComGuard::enter);

    let batch_dir_norms: HashSet<String> = plan
        .items
        .iter()
        .filter(|i| i.is_dir)
        .map(|i| normalize_windows_path(&i.path))
        .filter(|n| !n.is_empty())
        .collect();

    let mut seen_paths = HashSet::new();
    let mut succeeded = 0usize;
    let mut blocked = 0usize;
    let mut failed = 0usize;
    let mut bytes_freed = 0u64;

    for (idx, item) in plan.items.iter().enumerate() {
        on_progress(CleanupProgress {
            completed: idx,
            total: total_items,
            current_path: item.path.clone(),
            mode: mode.to_string(),
        });

        let norm = normalize_windows_path(&item.path);
        if norm.is_empty()
            || !seen_paths.insert(norm.clone())
            || is_covered_by_ancestor(&norm, &batch_dir_norms)
        {
            continue;
        }

        let validated = match validate_path_for_deletion(Path::new(&item.path), &guard_opts) {
            Ok(v) => v,
            Err(AppError::SafetyViolation { reason, .. }) => {
                blocked += 1;
                let code = if reason.contains("Directory contains a .git repository") {
                    "git_protected"
                } else {
                    "blocked"
                };
                audit_ctx.record(RecordOutcome {
                    idx,
                    item,
                    size_bytes: 0,
                    status: "blocked",
                    error: Some(reason),
                    failure_code: Some(code),
                })?;
                continue;
            }
            Err(AppError::NotFound(p)) => {
                failed += 1;
                audit_ctx.record(RecordOutcome {
                    idx,
                    item,
                    size_bytes: 0,
                    status: "failed",
                    error: Some(AppError::NotFound(p).to_string()),
                    failure_code: Some("path_not_found"),
                })?;
                continue;
            }
            Err(err) => {
                failed += 1;
                audit_ctx.record(RecordOutcome {
                    idx,
                    item,
                    size_bytes: 0,
                    status: "failed",
                    error: Some(err.to_string()),
                    failure_code: Some("io_error"),
                })?;
                continue;
            }
        };

        let size_bytes = if item.expected_size_bytes > 0 {
            item.expected_size_bytes
        } else if !validated.is_dir {
            fs::metadata(&validated.canonical_path)
                .map(|m| m.len())
                .unwrap_or(0)
        } else {
            0
        };

        if is_force {
            let force_attempt = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                force_remove_tree(&validated.canonical_path)
            }));
            match force_attempt {
                Ok(Ok(())) => {
                    succeeded += 1;
                    bytes_freed = bytes_freed.saturating_add(size_bytes);
                    audit_ctx.record(RecordOutcome {
                        idx,
                        item,
                        size_bytes,
                        status: "permanently_deleted",
                        error: None,
                        failure_code: None,
                    })?;
                }
                Ok(Err(err)) if plan.schedule_reboot_if_locked => {
                    match schedule_delete_on_reboot(&validated.trash_path) {
                        Ok(()) => {
                            succeeded += 1;
                            audit_ctx.record(RecordOutcome {
                                idx,
                                item,
                                size_bytes: 0,
                                status: "scheduled_delete_on_reboot",
                                error: Some(format!(
                                    "Locked right now ({}); scheduled deletion on next reboot",
                                    err
                                )),
                                failure_code: None,
                            })?;
                        }
                        Err(reboot_err) => {
                            failed += 1;
                            audit_ctx.record(RecordOutcome {
                                idx,
                                item,
                                size_bytes: 0,
                                status: "failed",
                                error: Some(format!(
                                    "Force delete failed ({}); reboot schedule failed ({})",
                                    err, reboot_err
                                )),
                                failure_code: Some("force_delete_failed"),
                            })?;
                        }
                    }
                }
                Ok(Err(err)) => {
                    failed += 1;
                    audit_ctx.record(RecordOutcome {
                        idx,
                        item,
                        size_bytes: 0,
                        status: "failed",
                        error: Some(err.to_string()),
                        failure_code: Some("force_delete_failed"),
                    })?;
                }
                Err(payload) => {
                    let panic_msg = extract_panic_message(&*payload);
                    append_crash_log("cleanup_item_panic", &format!("{}: {}", item.path, panic_msg));
                    failed += 1;
                    audit_ctx.record(RecordOutcome {
                        idx,
                        item,
                        size_bytes: 0,
                        status: "failed",
                        error: Some(format!(
                            "Internal error while force deleting item: {}",
                            panic_msg
                        )),
                        failure_code: Some("internal_panic"),
                    })?;
                }
            }
        } else {
            let mut recycle_preflight_err: Option<String> = None;
            if let Some(drive_root) = extract_drive_root(&validated.trash_path) {
                let (max_bytes, disabled) =
                    crate::scanner::query_drive_recycle_bin_limit(&drive_root);
                let drive_label = drive_root.trim_end_matches('\\');
                if disabled {
                    recycle_preflight_err = Some(format!(
                        "Recycle Bin is disabled on drive {}. Retry with Force Delete (Permanent) to erase it.",
                        drive_label
                    ));
                } else if let Some(limit) = max_bytes {
                    if limit > 0 && size_bytes > limit {
                        recycle_preflight_err = Some(format!(
                            "Item ({}) exceeds the Recycle Bin limit on drive {} ({}). Retry with Force Delete (Permanent) to erase it.",
                            format_bytes_human(size_bytes),
                            drive_label,
                            format_bytes_human(limit)
                        ));
                    }
                }
            }

            if let Some(msg) = recycle_preflight_err {
                failed += 1;
                audit_ctx.record(RecordOutcome {
                    idx,
                    item,
                    size_bytes: 0,
                    status: "failed",
                    error: Some(msg),
                    failure_code: Some("recycle_bin_too_large"),
                })?;
            } else {
                let trash_attempt = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                    trash::delete(&validated.trash_path)
                }));
                match trash_attempt {
                    Ok(Ok(())) => {
                        succeeded += 1;
                        bytes_freed = bytes_freed.saturating_add(size_bytes);
                        audit_ctx.record(RecordOutcome {
                            idx,
                            item,
                            size_bytes,
                            status: "moved_to_recycle_bin",
                            error: None,
                            failure_code: None,
                        })?;
                    }
                    Ok(Err(err)) => {
                        failed += 1;
                        let (code, msg) =
                            classify_trash_error(&err.to_string(), &validated.trash_path);
                        audit_ctx.record(RecordOutcome {
                            idx,
                            item,
                            size_bytes: 0,
                            status: "failed",
                            error: Some(msg),
                            failure_code: Some(code),
                        })?;
                    }
                    Err(payload) => {
                        let panic_msg = extract_panic_message(&*payload);
                        append_crash_log(
                            "cleanup_item_panic",
                            &format!("{}: {}", item.path, panic_msg),
                        );
                        failed += 1;
                        audit_ctx.record(RecordOutcome {
                            idx,
                            item,
                            size_bytes: 0,
                            status: "failed",
                            error: Some(format!(
                                "Internal error while recycling item: {}",
                                panic_msg
                            )),
                            failure_code: Some("internal_panic"),
                        })?;
                    }
                }
            }
        }
    }

    let outcomes = audit_ctx.outcomes;
    let total_requested = outcomes.len();

    on_progress(CleanupProgress {
        completed: total_items,
        total: total_items,
        current_path: String::new(),
        mode: mode.to_string(),
    });

    Ok(CleanupReport {
        plan_id,
        executed_at,
        total_requested,
        succeeded,
        blocked,
        failed,
        bytes_freed,
        outcomes,
    })
}

pub fn read_audit_log(
    audit_log_path: &Path,
    limit: Option<usize>,
) -> Result<Vec<AuditLogEntry>, AppError> {
    if !audit_log_path.exists() {
        return Ok(Vec::new());
    }

    let file = fs::File::open(audit_log_path)?;
    let reader = BufReader::new(file);
    let mut entries = Vec::new();

    for line_res in reader.lines() {
        let line = line_res?;
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        if let Ok(parsed) = serde_json::from_str::<AuditLogEntry>(trimmed) {
            entries.push(parsed);
        }
    }

    // Newest first
    entries.reverse();
    if let Some(max) = limit {
        entries.truncate(max);
    }

    Ok(entries)
}

/// Appends a single supervised action outcome (e.g. uninstaller launch or memory action) to the JSONL audit log.
pub fn record_audit_event(
    audit_log_path: &Path,
    action: &str,
    target: &str,
    size_bytes: u64,
    status: &str,
    error: Option<String>,
    source: &str,
) -> Result<(), AppError> {
    let seq = PLAN_COUNTER.fetch_add(1, Ordering::Relaxed);
    let now = Utc::now();
    let plan_id = format!("evt-{}-{}", now.timestamp_millis(), seq);
    let entry = AuditLogEntry {
        id: format!("{}-0", plan_id),
        timestamp: now.to_rfc3339(),
        plan_id,
        action: action.to_string(),
        path: target.to_string(),
        size_bytes,
        status: status.to_string(),
        error,
        source: source.to_string(),
    };
    append_audit_entry(audit_log_path, &entry)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    #[test]
    fn rejects_unconfirmed_cleanup_plan() {
        let tmp = TempDir::new().unwrap();
        let audit_path = tmp.path().join("audit.jsonl");

        let plan = CleanupPlan {
            items: vec![CleanupItem {
                path: tmp.path().join("dummy.txt").to_string_lossy().to_string(),
                expected_size_bytes: 10,
                is_dir: false,
                source: "test".to_string(),
            }],
            confirmed_by_user: false,
            allow_git_override: false,
            delete_mode: "recycle_bin".to_string(),
            force_confirmed: false,
            schedule_reboot_if_locked: false,
        };

        let res = execute_cleanup_plan(plan, &audit_path);
        assert!(matches!(res, Err(AppError::SafetyViolation { .. })));
        assert!(!audit_path.exists());
    }

    #[test]
    fn blocks_protected_path_and_writes_audit_log() {
        let tmp = TempDir::new().unwrap();
        let audit_path = tmp.path().join("audit.jsonl");

        let plan = CleanupPlan {
            items: vec![CleanupItem {
                path: r"C:\Windows\System32".to_string(),
                expected_size_bytes: 1024,
                is_dir: true,
                source: "storage_explorer".to_string(),
            }],
            confirmed_by_user: true,
            allow_git_override: false,
            delete_mode: "recycle_bin".to_string(),
            force_confirmed: false,
            schedule_reboot_if_locked: false,
        };

        let report = execute_cleanup_plan(plan, &audit_path).unwrap();
        assert_eq!(report.total_requested, 1);
        assert_eq!(report.blocked, 1);
        assert_eq!(report.succeeded, 0);
        assert_eq!(report.bytes_freed, 0);
        assert_eq!(report.outcomes[0].status, "blocked");

        let logs = read_audit_log(&audit_path, None).unwrap();
        assert_eq!(logs.len(), 1);
        assert_eq!(logs[0].status, "blocked");
        assert_eq!(logs[0].path, r"C:\Windows\System32");
    }

    #[test]
    fn force_delete_rejects_without_force_confirmed() {
        let tmp = TempDir::new().unwrap();
        let audit_path = tmp.path().join("audit.jsonl");

        let plan = CleanupPlan {
            items: vec![CleanupItem {
                path: tmp.path().join("dummy.txt").to_string_lossy().to_string(),
                expected_size_bytes: 10,
                is_dir: false,
                source: "test".to_string(),
            }],
            confirmed_by_user: true,
            allow_git_override: false,
            delete_mode: "force_permanent".to_string(),
            force_confirmed: false,
            schedule_reboot_if_locked: false,
        };

        let res = execute_cleanup_plan(plan, &audit_path);
        assert!(matches!(res, Err(AppError::SafetyViolation { .. })));
        assert!(!audit_path.exists());
    }

    #[test]
    fn force_delete_removes_readonly_tree_and_audits() {
        let tmp = TempDir::new().unwrap();
        let audit_path = tmp.path().join("audit.jsonl");
        let target_dir = tmp.path().join("stubborn_dir");
        fs::create_dir_all(&target_dir).unwrap();
        let ro_file = target_dir.join("readonly.txt");
        fs::write(&ro_file, b"locked content").unwrap();
        let mut perms = fs::metadata(&ro_file).unwrap().permissions();
        perms.set_readonly(true);
        fs::set_permissions(&ro_file, perms).unwrap();

        let plan = CleanupPlan {
            items: vec![CleanupItem {
                path: target_dir.to_string_lossy().to_string(),
                expected_size_bytes: 14,
                is_dir: true,
                source: "storage_explorer".to_string(),
            }],
            confirmed_by_user: true,
            allow_git_override: false,
            delete_mode: "force_permanent".to_string(),
            force_confirmed: true,
            schedule_reboot_if_locked: false,
        };

        let report = execute_cleanup_plan(plan, &audit_path).unwrap();
        assert_eq!(report.succeeded, 1);
        assert_eq!(report.blocked, 0);
        assert_eq!(report.failed, 0);
        assert_eq!(report.outcomes[0].status, "permanently_deleted");
        assert!(!target_dir.exists());

        let logs = read_audit_log(&audit_path, None).unwrap();
        assert_eq!(logs.len(), 1);
        assert_eq!(logs[0].action, "force_delete");
        assert_eq!(logs[0].status, "permanently_deleted");
    }

    #[test]
    fn force_delete_still_blocks_protected_system_path() {
        let tmp = TempDir::new().unwrap();
        let audit_path = tmp.path().join("audit.jsonl");

        let plan = CleanupPlan {
            items: vec![CleanupItem {
                path: r"C:\Windows\System32".to_string(),
                expected_size_bytes: 1024,
                is_dir: true,
                source: "storage_explorer".to_string(),
            }],
            confirmed_by_user: true,
            allow_git_override: false,
            delete_mode: "force_permanent".to_string(),
            force_confirmed: true,
            schedule_reboot_if_locked: true,
        };

        let report = execute_cleanup_plan(plan, &audit_path).unwrap();
        assert_eq!(report.blocked, 1);
        assert_eq!(report.succeeded, 0);
        assert_eq!(report.outcomes[0].status, "blocked");
        assert_eq!(report.outcomes[0].failure_code.as_deref(), Some("blocked"));
    }

    #[test]
    fn deduplicates_descendants_covered_by_staged_parent_directory() {
        let tmp = TempDir::new().unwrap();
        let audit_path = tmp.path().join("audit.jsonl");
        let parent_dir = tmp.path().join("course_pack");
        let child_dir = parent_dir.join("chapter1");
        fs::create_dir_all(&child_dir).unwrap();
        let child_file = child_dir.join("video.mp4");
        fs::write(&child_file, b"video bytes").unwrap();

        let plan = CleanupPlan {
            items: vec![
                CleanupItem {
                    path: parent_dir.to_string_lossy().to_string(),
                    expected_size_bytes: 11,
                    is_dir: true,
                    source: "storage_explorer".to_string(),
                },
                CleanupItem {
                    path: child_dir.to_string_lossy().to_string(),
                    expected_size_bytes: 11,
                    is_dir: true,
                    source: "storage_explorer".to_string(),
                },
                CleanupItem {
                    path: child_file.to_string_lossy().to_string(),
                    expected_size_bytes: 11,
                    is_dir: false,
                    source: "largest_files".to_string(),
                },
            ],
            confirmed_by_user: true,
            allow_git_override: false,
            delete_mode: "force_permanent".to_string(),
            force_confirmed: true,
            schedule_reboot_if_locked: false,
        };

        let report = execute_cleanup_plan(plan, &audit_path).unwrap();
        assert_eq!(report.total_requested, 1);
        assert_eq!(report.succeeded, 1);
        assert_eq!(report.failed, 0);
        assert!(!parent_dir.exists());
    }

    #[test]
    fn classifies_recycle_bin_capacity_and_long_path_errors() {
        let normal = Path::new(r"D:\Courses\file.mp4");
        let (code1, msg1) = classify_trash_error("HRESULT 0x80270022 while moving", normal);
        assert_eq!(code1, "recycle_bin_too_large");
        assert!(msg1.contains("Force Delete (Permanent)"));

        let (code2, _) = classify_trash_error("File is too large for Recycle Bin", normal);
        assert_eq!(code2, "recycle_bin_too_large");

        let long_str = format!(r"D:\{}", "a".repeat(260));
        let (code3, _) = classify_trash_error("Unknown COM failure", Path::new(&long_str));
        assert_eq!(code3, "recycle_bin_too_large");

        let (code4, _) = classify_trash_error("Sharing violation", normal);
        assert_eq!(code4, "trash_error");
    }

    #[test]
    fn blocks_nested_git_repo_with_git_protected_failure_code() {
        let tmp = TempDir::new().unwrap();
        let audit_path = tmp.path().join("audit.jsonl");
        let ide_dir = tmp.path().join("IntelliJIdea2025.3");
        let settings_git = ide_dir.join("settingsSync").join(".git");
        fs::create_dir_all(&settings_git).unwrap();
        fs::write(settings_git.join("HEAD"), "ref: refs/heads/main\n").unwrap();

        let plan = CleanupPlan {
            items: vec![CleanupItem {
                path: ide_dir.to_string_lossy().to_string(),
                expected_size_bytes: 100,
                is_dir: true,
                source: "storage_explorer".to_string(),
            }],
            confirmed_by_user: true,
            allow_git_override: false,
            delete_mode: "recycle_bin".to_string(),
            force_confirmed: false,
            schedule_reboot_if_locked: false,
        };

        let report = execute_cleanup_plan(plan, &audit_path).unwrap();
        assert_eq!(report.blocked, 1);
        assert_eq!(report.succeeded, 0);
        assert_eq!(report.outcomes[0].status, "blocked");
        assert_eq!(
            report.outcomes[0].failure_code.as_deref(),
            Some("git_protected")
        );
    }

    #[test]
    fn force_delete_handles_deeply_nested_directory_iteratively() {
        let tmp = TempDir::new().unwrap();
        let audit_path = tmp.path().join("audit.jsonl");
        let root_dir = tmp.path().join("deep_tree");
        let mut cursor = root_dir.clone();
        for level in 0..120 {
            cursor = cursor.join(format!("l{}", level));
        }
        fs::create_dir_all(&cursor).unwrap();
        fs::write(cursor.join("leaf.txt"), b"deep leaf").unwrap();

        let plan = CleanupPlan {
            items: vec![CleanupItem {
                path: root_dir.to_string_lossy().to_string(),
                expected_size_bytes: 9,
                is_dir: true,
                source: "storage_explorer".to_string(),
            }],
            confirmed_by_user: true,
            allow_git_override: false,
            delete_mode: "force_permanent".to_string(),
            force_confirmed: true,
            schedule_reboot_if_locked: false,
        };

        let report = execute_cleanup_plan(plan, &audit_path).unwrap();
        assert_eq!(report.succeeded, 1);
        assert_eq!(report.failed, 0);
        assert!(!root_dir.exists());
    }

    #[test]
    fn appends_reads_and_clears_crash_log_with_confirmation() {
        let tmp = TempDir::new().unwrap();
        let crash_path = tmp.path().join("crash.log");

        let empty = read_crash_log_from(&crash_path, 50).unwrap();
        assert!(empty.lines.is_empty());
        assert_eq!(empty.size_bytes, 0);

        append_crash_log_to(&crash_path, "panic", "first line");
        append_crash_log_to(&crash_path, "cleanup", "second line");

        let snap = read_crash_log_from(&crash_path, 50).unwrap();
        assert_eq!(snap.lines.len(), 2);
        assert!(snap.lines[0].contains("second line"));
        assert!(snap.lines[1].contains("first line"));
        assert!(snap.size_bytes > 0);

        let rejected = clear_crash_log_at(&crash_path, false);
        assert!(matches!(rejected, Err(AppError::SafetyViolation { .. })));

        clear_crash_log_at(&crash_path, true).unwrap();
        let cleared = read_crash_log_from(&crash_path, 50).unwrap();
        assert!(cleared.lines.is_empty());
    }
}
