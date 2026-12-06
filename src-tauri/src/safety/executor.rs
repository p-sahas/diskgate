use crate::error::AppError;
use crate::safety::guard::{normalize_windows_path, validate_path_for_deletion, GuardOptions};
use chrono::Utc;
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::fs::{self, OpenOptions};
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

static PLAN_COUNTER: AtomicU64 = AtomicU64::new(1);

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
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CleanupItemOutcome {
    pub path: String,
    pub size_bytes: u64,
    pub status: String,
    pub error: Option<String>,
    pub timestamp: String,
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

/// Executes a user-confirmed cleanup plan.
/// Phase 1 strictly routes all deletions to the OS Recycle Bin via `trash::delete`.
pub fn execute_cleanup_plan(
    plan: CleanupPlan,
    audit_log_path: &Path,
) -> Result<CleanupReport, AppError> {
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

    let seq = PLAN_COUNTER.fetch_add(1, Ordering::Relaxed);
    let now = Utc::now();
    let plan_id = format!("plan-{}-{}", now.timestamp_millis(), seq);
    let executed_at = now.to_rfc3339();

    let guard_opts = GuardOptions {
        allow_git_override: plan.allow_git_override,
    };

    let mut seen_paths = HashSet::new();
    let mut outcomes = Vec::with_capacity(plan.items.len());
    let mut succeeded = 0usize;
    let mut blocked = 0usize;
    let mut failed = 0usize;
    let mut bytes_freed = 0u64;

    for (idx, item) in plan.items.iter().enumerate() {
        let norm = normalize_windows_path(&item.path);
        if norm.is_empty() || !seen_paths.insert(norm) {
            continue;
        }

        let ts = Utc::now().to_rfc3339();
        let entry_id = format!("{}-{}", plan_id, idx);

        let validated = match validate_path_for_deletion(Path::new(&item.path), &guard_opts) {
            Ok(v) => v,
            Err(AppError::SafetyViolation { reason, .. }) => {
                blocked += 1;
                let outcome = CleanupItemOutcome {
                    path: item.path.clone(),
                    size_bytes: 0,
                    status: "blocked".to_string(),
                    error: Some(reason.clone()),
                    timestamp: ts.clone(),
                };
                let log_entry = AuditLogEntry {
                    id: entry_id,
                    timestamp: ts,
                    plan_id: plan_id.clone(),
                    action: "recycle_bin".to_string(),
                    path: item.path.clone(),
                    size_bytes: 0,
                    status: "blocked".to_string(),
                    error: Some(reason),
                    source: item.source.clone(),
                };
                append_audit_entry(audit_log_path, &log_entry)?;
                outcomes.push(outcome);
                continue;
            }
            Err(err) => {
                failed += 1;
                let msg = err.to_string();
                let outcome = CleanupItemOutcome {
                    path: item.path.clone(),
                    size_bytes: 0,
                    status: "failed".to_string(),
                    error: Some(msg.clone()),
                    timestamp: ts.clone(),
                };
                let log_entry = AuditLogEntry {
                    id: entry_id,
                    timestamp: ts,
                    plan_id: plan_id.clone(),
                    action: "recycle_bin".to_string(),
                    path: item.path.clone(),
                    size_bytes: 0,
                    status: "failed".to_string(),
                    error: Some(msg),
                    source: item.source.clone(),
                };
                append_audit_entry(audit_log_path, &log_entry)?;
                outcomes.push(outcome);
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

        match trash::delete(&validated.trash_path) {
            Ok(()) => {
                succeeded += 1;
                bytes_freed = bytes_freed.saturating_add(size_bytes);
                let outcome = CleanupItemOutcome {
                    path: item.path.clone(),
                    size_bytes,
                    status: "moved_to_recycle_bin".to_string(),
                    error: None,
                    timestamp: ts.clone(),
                };
                let log_entry = AuditLogEntry {
                    id: entry_id,
                    timestamp: ts,
                    plan_id: plan_id.clone(),
                    action: "recycle_bin".to_string(),
                    path: item.path.clone(),
                    size_bytes,
                    status: "moved_to_recycle_bin".to_string(),
                    error: None,
                    source: item.source.clone(),
                };
                append_audit_entry(audit_log_path, &log_entry)?;
                outcomes.push(outcome);
            }
            Err(err) => {
                failed += 1;
                let msg = AppError::TrashError(err.to_string()).to_string();
                let outcome = CleanupItemOutcome {
                    path: item.path.clone(),
                    size_bytes: 0,
                    status: "failed".to_string(),
                    error: Some(msg.clone()),
                    timestamp: ts.clone(),
                };
                let log_entry = AuditLogEntry {
                    id: entry_id,
                    timestamp: ts,
                    plan_id: plan_id.clone(),
                    action: "recycle_bin".to_string(),
                    path: item.path.clone(),
                    size_bytes: 0,
                    status: "failed".to_string(),
                    error: Some(msg),
                    source: item.source.clone(),
                };
                append_audit_entry(audit_log_path, &log_entry)?;
                outcomes.push(outcome);
            }
        }
    }

    let total_requested = outcomes.len();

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
}
