use crate::error::AppError;
use crate::safety::executor::record_audit_event;
use crate::safety::guard::{is_process_protected, strip_verbatim_prefix, validate_process_action};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::path::Path;
use sysinfo::{Pid, ProcessRefreshKind, ProcessesToUpdate, System};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProcessItem {
    pub pid: u32,
    pub name: String,
    pub exe_path: Option<String>,
    pub memory_bytes: u64,
    pub virtual_memory_bytes: u64,
    pub cpu_percent: f32,
    pub is_protected: bool,
    pub protection_reason: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProcessGroup {
    pub name: String,
    pub process_count: usize,
    pub total_memory_bytes: u64,
    pub total_virtual_bytes: u64,
    pub pids: Vec<u32>,
    pub is_protected: bool,
    pub protection_reason: Option<String>,
    pub processes: Vec<ProcessItem>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MemorySnapshot {
    pub total_ram_bytes: u64,
    pub used_ram_bytes: u64,
    pub available_ram_bytes: u64,
    pub ram_usage_percent: f64,
    pub total_swap_bytes: u64,
    pub used_swap_bytes: u64,
    pub swap_usage_percent: f64,
    pub is_elevated: bool,
    pub process_count: usize,
    pub groups: Vec<ProcessGroup>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MemoryItemOutcome {
    pub pid: u32,
    pub name: String,
    pub status: String,
    pub before_bytes: u64,
    pub after_bytes: u64,
    pub reclaimed_bytes: u64,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MemoryActionReport {
    pub action: String,
    pub total_requested: usize,
    pub succeeded: usize,
    pub blocked: usize,
    pub failed: usize,
    pub total_reclaimed_bytes: u64,
    pub outcomes: Vec<MemoryItemOutcome>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StandbyClearResult {
    pub cleared: bool,
    pub before_available_bytes: u64,
    pub after_available_bytes: u64,
    pub message: String,
}

#[cfg(windows)]
mod win32 {
    use windows_sys::Win32::Foundation::{CloseHandle, GetLastError, HANDLE, LUID};
    use windows_sys::Win32::Security::{
        AdjustTokenPrivileges, GetTokenInformation, LookupPrivilegeValueW, TokenElevation,
        LUID_AND_ATTRIBUTES, SE_PRIVILEGE_ENABLED, TOKEN_ADJUST_PRIVILEGES, TOKEN_ELEVATION,
        TOKEN_PRIVILEGES, TOKEN_QUERY,
    };
    use windows_sys::Win32::System::LibraryLoader::{GetModuleHandleW, GetProcAddress};
    use windows_sys::Win32::System::ProcessStatus::K32EmptyWorkingSet;
    use windows_sys::Win32::System::Threading::{
        GetCurrentProcess, OpenProcess, OpenProcessToken, TerminateProcess,
        PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SET_QUOTA, PROCESS_TERMINATE,
    };

    /// RAII wrapper around a Win32 `HANDLE` that closes it on drop.
    pub struct OwnedHandle(HANDLE);

    impl OwnedHandle {
        pub fn new(handle: HANDLE) -> Option<Self> {
            if handle.is_null() {
                None
            } else {
                Some(Self(handle))
            }
        }

        pub fn raw(&self) -> HANDLE {
            self.0
        }
    }

    impl Drop for OwnedHandle {
        fn drop(&mut self) {
            if !self.0.is_null() {
                // SAFETY: `self.0` is a valid non-null Win32 handle owned exclusively by this wrapper.
                unsafe {
                    CloseHandle(self.0);
                }
            }
        }
    }

    fn to_wide_null(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(std::iter::once(0)).collect()
    }

    pub fn is_elevated() -> bool {
        let mut raw_token: HANDLE = std::ptr::null_mut();
        // SAFETY: `GetCurrentProcess()` returns a pseudo-handle requiring no closing, and
        // `raw_token` receives the opened process token which is wrapped in `OwnedHandle`.
        let opened = unsafe {
            OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut raw_token)
        };
        if opened == 0 {
            return false;
        }
        let Some(token) = OwnedHandle::new(raw_token) else {
            return false;
        };

        let mut elevation = TOKEN_ELEVATION { TokenIsElevated: 0 };
        let mut return_len: u32 = 0;
        let size = std::mem::size_of::<TOKEN_ELEVATION>() as u32;

        // SAFETY: `token.raw()` is a valid token handle, `elevation` is a properly aligned
        // output struct of size `size`, and `return_len` receives the written byte count.
        let ok = unsafe {
            GetTokenInformation(
                token.raw(),
                TokenElevation,
                (&mut elevation as *mut TOKEN_ELEVATION).cast(),
                size,
                &mut return_len,
            )
        };

        ok != 0 && elevation.TokenIsElevated != 0
    }

    pub fn empty_working_set_pid(pid: u32) -> Result<(), String> {
        // SAFETY: `OpenProcess` is called with valid access flags and a user-validated non-system PID.
        let raw_handle = unsafe {
            OpenProcess(
                PROCESS_SET_QUOTA | PROCESS_QUERY_LIMITED_INFORMATION,
                0,
                pid,
            )
        };
        let Some(handle) = OwnedHandle::new(raw_handle) else {
            // SAFETY: `GetLastError` reads the calling thread's last Win32 error code.
            let code = unsafe { GetLastError() };
            return Err(format!("OpenProcess failed (Win32 error {})", code));
        };

        // SAFETY: `handle.raw()` is a valid process handle opened with `PROCESS_SET_QUOTA`.
        let ok = unsafe { K32EmptyWorkingSet(handle.raw()) };
        if ok == 0 {
            // SAFETY: `GetLastError` reads the calling thread's last Win32 error code.
            let code = unsafe { GetLastError() };
            return Err(format!("K32EmptyWorkingSet failed (Win32 error {})", code));
        }
        Ok(())
    }

    pub fn terminate_pid(pid: u32) -> Result<(), String> {
        // SAFETY: `OpenProcess` is called with `PROCESS_TERMINATE` on a guard-validated PID.
        let raw_handle = unsafe { OpenProcess(PROCESS_TERMINATE, 0, pid) };
        let Some(handle) = OwnedHandle::new(raw_handle) else {
            // SAFETY: `GetLastError` reads the calling thread's last Win32 error code.
            let code = unsafe { GetLastError() };
            return Err(format!("OpenProcess failed (Win32 error {})", code));
        };

        // SAFETY: `handle.raw()` is a valid process handle opened with `PROCESS_TERMINATE`.
        let ok = unsafe { TerminateProcess(handle.raw(), 1) };
        if ok == 0 {
            // SAFETY: `GetLastError` reads the calling thread's last Win32 error code.
            let code = unsafe { GetLastError() };
            return Err(format!("TerminateProcess failed (Win32 error {})", code));
        }
        Ok(())
    }

    pub fn purge_standby_list() -> Result<(), String> {
        // Step 1: Enable SeProfileSingleProcessPrivilege on current process token
        let mut raw_token: HANDLE = std::ptr::null_mut();
        // SAFETY: Opens the current process token with query and adjust privileges access.
        let opened = unsafe {
            OpenProcessToken(
                GetCurrentProcess(),
                TOKEN_ADJUST_PRIVILEGES | TOKEN_QUERY,
                &mut raw_token,
            )
        };
        if opened == 0 {
            // SAFETY: Reads thread-local Win32 error code.
            let code = unsafe { GetLastError() };
            return Err(format!("OpenProcessToken failed (Win32 error {})", code));
        }
        let Some(token) = OwnedHandle::new(raw_token) else {
            return Err("Process token handle was null".to_string());
        };

        let priv_name = to_wide_null("SeProfileSingleProcessPrivilege");
        let mut luid = LUID {
            LowPart: 0,
            HighPart: 0,
        };
        // SAFETY: `priv_name` is a null-terminated UTF-16 string and `luid` is valid writable memory.
        let looked_up = unsafe { LookupPrivilegeValueW(std::ptr::null(), priv_name.as_ptr(), &mut luid) };
        if looked_up == 0 {
            // SAFETY: Reads thread-local Win32 error code.
            let code = unsafe { GetLastError() };
            return Err(format!("LookupPrivilegeValueW failed (Win32 error {})", code));
        }

        let tp = TOKEN_PRIVILEGES {
            PrivilegeCount: 1,
            Privileges: [LUID_AND_ATTRIBUTES {
                Luid: luid,
                Attributes: SE_PRIVILEGE_ENABLED,
            }],
        };

        // SAFETY: `token.raw()` is valid and `tp` holds 1 `LUID_AND_ATTRIBUTES` entry.
        let adjusted = unsafe {
            AdjustTokenPrivileges(
                token.raw(),
                0,
                &tp,
                std::mem::size_of::<TOKEN_PRIVILEGES>() as u32,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
            )
        };
        // SAFETY: Reads thread-local Win32 error code to verify privilege was actually assigned.
        let adj_err = unsafe { GetLastError() };
        if adjusted == 0 || adj_err != 0 {
            return Err(format!(
                "AdjustTokenPrivileges failed for SeProfileSingleProcessPrivilege (Win32 error {})",
                adj_err
            ));
        }

        // Step 2: Resolve NtSetSystemInformation from ntdll.dll and issue SystemMemoryListInformation (80)
        // with MemoryPurgeStandbyList (4).
        let ntdll_name = to_wide_null("ntdll.dll");
        // SAFETY: `ntdll.dll` is always mapped in every Win32 process; `GetModuleHandleW` does not increment refcount.
        let ntdll = unsafe { GetModuleHandleW(ntdll_name.as_ptr()) };
        if ntdll.is_null() {
            return Err("Could not obtain handle to ntdll.dll".to_string());
        }

        let proc_name = b"NtSetSystemInformation\0";
        // SAFETY: `ntdll` is valid and `proc_name` is a null-terminated ASCII export name.
        let proc_addr = unsafe { GetProcAddress(ntdll, proc_name.as_ptr()) };
        let Some(func_ptr) = proc_addr else {
            return Err("NtSetSystemInformation export not found in ntdll.dll".to_string());
        };

        type NtSetSystemInfoFn =
            unsafe extern "system" fn(i32, *mut core::ffi::c_void, u32) -> i32;

        // SAFETY: `func_ptr` is the exact `NtSetSystemInformation` entry point with the `system` ABI
        // signature `(SYSTEM_INFORMATION_CLASS, PVOID, ULONG) -> NTSTATUS`.
        let nt_set_sys_info: NtSetSystemInfoFn = unsafe { std::mem::transmute(func_ptr) };

        const SYSTEM_MEMORY_LIST_INFORMATION: i32 = 80;
        let mut command: i32 = 4; // MemoryPurgeStandbyList

        // SAFETY: `command` is a 4-byte aligned `i32` matching length 4 for class 80.
        let status = unsafe {
            nt_set_sys_info(
                SYSTEM_MEMORY_LIST_INFORMATION,
                (&mut command as *mut i32).cast(),
                std::mem::size_of::<i32>() as u32,
            )
        };

        if status < 0 {
            return Err(format!(
                "NtSetSystemInformation(MemoryPurgeStandbyList) returned NTSTATUS 0x{:08X}",
                status as u32
            ));
        }

        Ok(())
    }
}

#[cfg(not(windows))]
mod win32 {
    pub fn is_elevated() -> bool {
        false
    }
    pub fn empty_working_set_pid(_pid: u32) -> Result<(), String> {
        Err("Working set trimming is only supported on Windows".to_string())
    }
    pub fn terminate_pid(_pid: u32) -> Result<(), String> {
        Err("Win32 process termination is only supported on Windows".to_string())
    }
    pub fn purge_standby_list() -> Result<(), String> {
        Err("Standby list clearing is only supported on Windows".to_string())
    }
}

pub fn is_process_elevated() -> bool {
    win32::is_elevated()
}

pub fn get_memory_snapshot() -> Result<MemorySnapshot, AppError> {
    let mut sys = System::new();
    sys.refresh_memory();
    sys.refresh_processes_specifics(
        ProcessesToUpdate::All,
        true,
        ProcessRefreshKind::nothing().with_memory().with_cpu().with_exe(sysinfo::UpdateKind::OnlyIfNotSet),
    );

    let total_ram_bytes = sys.total_memory();
    let available_ram_bytes = sys.available_memory();
    let used_ram_bytes = sys.used_memory();
    let ram_usage_percent = if total_ram_bytes > 0 {
        (used_ram_bytes as f64 / total_ram_bytes as f64) * 100.0
    } else {
        0.0
    };

    let total_swap_bytes = sys.total_swap();
    let used_swap_bytes = sys.used_swap();
    let swap_usage_percent = if total_swap_bytes > 0 {
        (used_swap_bytes as f64 / total_swap_bytes as f64) * 100.0
    } else {
        0.0
    };

    let mut grouped: HashMap<String, Vec<ProcessItem>> = HashMap::new();
    let mut process_count = 0usize;

    for (pid, proc_info) in sys.processes() {
        process_count += 1;
        let pid_u32 = pid.as_u32();
        let name = proc_info.name().to_string_lossy().to_string();
        let exe_path = proc_info
            .exe()
            .map(|p| strip_verbatim_prefix(&p.to_string_lossy()));
        let (is_protected, protection_reason) = is_process_protected(pid_u32, &name);

        let item = ProcessItem {
            pid: pid_u32,
            name: name.clone(),
            exe_path,
            memory_bytes: proc_info.memory(),
            virtual_memory_bytes: proc_info.virtual_memory(),
            cpu_percent: proc_info.cpu_usage(),
            is_protected,
            protection_reason,
        };

        grouped.entry(name.to_ascii_lowercase()).or_default().push(item);
    }

    let mut groups: Vec<ProcessGroup> = grouped
        .into_values()
        .map(|mut procs| {
            procs.sort_by_key(|a| std::cmp::Reverse(a.memory_bytes));
            let display_name = procs
                .first()
                .map(|p| p.name.clone())
                .unwrap_or_else(|| "Unknown".to_string());
            let total_memory_bytes = procs
                .iter()
                .fold(0u64, |acc, p| acc.saturating_add(p.memory_bytes));
            let total_virtual_bytes = procs
                .iter()
                .fold(0u64, |acc, p| acc.saturating_add(p.virtual_memory_bytes));
            let pids: Vec<u32> = procs.iter().map(|p| p.pid).collect();
            let protected_entry = procs.iter().find(|p| p.is_protected);
            let is_protected = protected_entry.is_some();
            let protection_reason = protected_entry.and_then(|p| p.protection_reason.clone());

            ProcessGroup {
                name: display_name,
                process_count: procs.len(),
                total_memory_bytes,
                total_virtual_bytes,
                pids,
                is_protected,
                protection_reason,
                processes: procs,
            }
        })
        .collect();

    groups.sort_by(|a, b| {
        b.total_memory_bytes
            .cmp(&a.total_memory_bytes)
            .then_with(|| a.name.to_ascii_lowercase().cmp(&b.name.to_ascii_lowercase()))
    });

    Ok(MemorySnapshot {
        total_ram_bytes,
        used_ram_bytes,
        available_ram_bytes,
        ram_usage_percent,
        total_swap_bytes,
        used_swap_bytes,
        swap_usage_percent,
        is_elevated: is_process_elevated(),
        process_count,
        groups,
    })
}

fn read_pid_info(sys: &System, pid_u32: u32) -> (String, u64) {
    let pid = Pid::from_u32(pid_u32);
    if let Some(p) = sys.process(pid) {
        (p.name().to_string_lossy().to_string(), p.memory())
    } else {
        (format!("PID {}", pid_u32), 0)
    }
}

pub fn trim_working_sets(
    pids: Vec<u32>,
    confirmed_by_user: bool,
    audit_log_path: &Path,
) -> Result<MemoryActionReport, AppError> {
    if !confirmed_by_user {
        return Err(AppError::SafetyViolation {
            path: "<memory:trim_working_sets>".to_string(),
            reason: "Working-set trimming requires explicit user confirmation".to_string(),
        });
    }
    if pids.is_empty() {
        return Err(AppError::InvalidInput("No PIDs selected to trim".to_string()));
    }

    let mut sys = System::new();
    sys.refresh_processes_specifics(
        ProcessesToUpdate::All,
        true,
        ProcessRefreshKind::nothing().with_memory(),
    );

    let mut seen = HashSet::new();
    let mut outcomes = Vec::with_capacity(pids.len());
    let mut succeeded = 0usize;
    let mut blocked = 0usize;
    let mut failed = 0usize;
    let mut total_reclaimed_bytes = 0u64;

    for pid in pids {
        if !seen.insert(pid) {
            continue;
        }
        let (name, before_bytes) = read_pid_info(&sys, pid);
        let target_label = format!("pid:{} ({})", pid, name);

        if let Err(err) = validate_process_action(pid, &name, "trim_working_set") {
            blocked += 1;
            let msg = err.to_string();
            record_audit_event(
                audit_log_path,
                "trim_working_set",
                &target_label,
                0,
                "blocked",
                Some(msg.clone()),
                "memory_manager",
            )?;
            outcomes.push(MemoryItemOutcome {
                pid,
                name,
                status: "blocked".to_string(),
                before_bytes,
                after_bytes: before_bytes,
                reclaimed_bytes: 0,
                error: Some(msg),
            });
            continue;
        }

        match win32::empty_working_set_pid(pid) {
            Ok(()) => {
                sys.refresh_processes_specifics(
                    ProcessesToUpdate::Some(&[Pid::from_u32(pid)]),
                    true,
                    ProcessRefreshKind::nothing().with_memory(),
                );
                let (_, after_bytes) = read_pid_info(&sys, pid);
                let reclaimed = before_bytes.saturating_sub(after_bytes);
                succeeded += 1;
                total_reclaimed_bytes = total_reclaimed_bytes.saturating_add(reclaimed);
                record_audit_event(
                    audit_log_path,
                    "trim_working_set",
                    &target_label,
                    reclaimed,
                    "trimmed_working_set",
                    None,
                    "memory_manager",
                )?;
                outcomes.push(MemoryItemOutcome {
                    pid,
                    name,
                    status: "trimmed_working_set".to_string(),
                    before_bytes,
                    after_bytes,
                    reclaimed_bytes: reclaimed,
                    error: None,
                });
            }
            Err(err_msg) => {
                failed += 1;
                record_audit_event(
                    audit_log_path,
                    "trim_working_set",
                    &target_label,
                    0,
                    "failed",
                    Some(err_msg.clone()),
                    "memory_manager",
                )?;
                outcomes.push(MemoryItemOutcome {
                    pid,
                    name,
                    status: "failed".to_string(),
                    before_bytes,
                    after_bytes: before_bytes,
                    reclaimed_bytes: 0,
                    error: Some(err_msg),
                });
            }
        }
    }

    Ok(MemoryActionReport {
        action: "trim_working_set".to_string(),
        total_requested: outcomes.len(),
        succeeded,
        blocked,
        failed,
        total_reclaimed_bytes,
        outcomes,
    })
}

pub fn terminate_processes(
    pids: Vec<u32>,
    confirmed_by_user: bool,
    audit_log_path: &Path,
) -> Result<MemoryActionReport, AppError> {
    if !confirmed_by_user {
        return Err(AppError::SafetyViolation {
            path: "<memory:terminate_processes>".to_string(),
            reason: "Process termination requires explicit user confirmation".to_string(),
        });
    }
    if pids.is_empty() {
        return Err(AppError::InvalidInput(
            "No PIDs selected to terminate".to_string(),
        ));
    }

    let mut sys = System::new();
    sys.refresh_processes_specifics(
        ProcessesToUpdate::All,
        true,
        ProcessRefreshKind::nothing().with_memory(),
    );

    let mut seen = HashSet::new();
    let mut outcomes = Vec::with_capacity(pids.len());
    let mut succeeded = 0usize;
    let mut blocked = 0usize;
    let mut failed = 0usize;
    let mut total_reclaimed_bytes = 0u64;

    for pid in pids {
        if !seen.insert(pid) {
            continue;
        }
        let (name, before_bytes) = read_pid_info(&sys, pid);
        let target_label = format!("pid:{} ({})", pid, name);

        if let Err(err) = validate_process_action(pid, &name, "terminate_process") {
            blocked += 1;
            let msg = err.to_string();
            record_audit_event(
                audit_log_path,
                "terminate_process",
                &target_label,
                0,
                "blocked",
                Some(msg.clone()),
                "memory_manager",
            )?;
            outcomes.push(MemoryItemOutcome {
                pid,
                name,
                status: "blocked".to_string(),
                before_bytes,
                after_bytes: before_bytes,
                reclaimed_bytes: 0,
                error: Some(msg),
            });
            continue;
        }

        match win32::terminate_pid(pid) {
            Ok(()) => {
                succeeded += 1;
                total_reclaimed_bytes = total_reclaimed_bytes.saturating_add(before_bytes);
                record_audit_event(
                    audit_log_path,
                    "terminate_process",
                    &target_label,
                    before_bytes,
                    "terminated",
                    None,
                    "memory_manager",
                )?;
                outcomes.push(MemoryItemOutcome {
                    pid,
                    name,
                    status: "terminated".to_string(),
                    before_bytes,
                    after_bytes: 0,
                    reclaimed_bytes: before_bytes,
                    error: None,
                });
            }
            Err(err_msg) => {
                failed += 1;
                record_audit_event(
                    audit_log_path,
                    "terminate_process",
                    &target_label,
                    0,
                    "failed",
                    Some(err_msg.clone()),
                    "memory_manager",
                )?;
                outcomes.push(MemoryItemOutcome {
                    pid,
                    name,
                    status: "failed".to_string(),
                    before_bytes,
                    after_bytes: before_bytes,
                    reclaimed_bytes: 0,
                    error: Some(err_msg),
                });
            }
        }
    }

    Ok(MemoryActionReport {
        action: "terminate_process".to_string(),
        total_requested: outcomes.len(),
        succeeded,
        blocked,
        failed,
        total_reclaimed_bytes,
        outcomes,
    })
}

pub fn clear_standby_list(
    confirmed_by_user: bool,
    audit_log_path: &Path,
) -> Result<StandbyClearResult, AppError> {
    if !confirmed_by_user {
        return Err(AppError::SafetyViolation {
            path: "<memory:standby_list>".to_string(),
            reason: "Clearing the Standby List requires explicit user confirmation".to_string(),
        });
    }

    if !is_process_elevated() {
        let msg = "Standby List clearing requires DiskGate to be launched as Administrator".to_string();
        let _ = record_audit_event(
            audit_log_path,
            "clear_standby_list",
            "Windows Standby List",
            0,
            "blocked",
            Some(msg.clone()),
            "memory_manager",
        );
        return Err(AppError::SafetyViolation {
            path: "<memory:standby_list>".to_string(),
            reason: msg,
        });
    }

    let mut sys = System::new();
    sys.refresh_memory();
    let before_avail = sys.available_memory();

    match win32::purge_standby_list() {
        Ok(()) => {
            sys.refresh_memory();
            let after_avail = sys.available_memory();
            let delta = after_avail.saturating_sub(before_avail);
            record_audit_event(
                audit_log_path,
                "clear_standby_list",
                "Windows Standby List",
                delta,
                "cleared_standby_list",
                None,
                "memory_manager",
            )?;
            Ok(StandbyClearResult {
                cleared: true,
                before_available_bytes: before_avail,
                after_available_bytes: after_avail,
                message: "Successfully cleared Windows Standby List.".to_string(),
            })
        }
        Err(err_msg) => {
            let _ = record_audit_event(
                audit_log_path,
                "clear_standby_list",
                "Windows Standby List",
                0,
                "failed",
                Some(err_msg.clone()),
                "memory_manager",
            );
            Err(AppError::Internal(err_msg))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::safety::executor::read_audit_log;
    use tempfile::TempDir;

    #[test]
    fn memory_snapshot_returns_valid_telemetry() {
        let snap = get_memory_snapshot().unwrap();
        assert!(snap.total_ram_bytes > 0);
        assert!(snap.process_count > 0);
        assert!(!snap.groups.is_empty());
    }

    #[test]
    fn rejects_unconfirmed_memory_actions() {
        let tmp = TempDir::new().unwrap();
        let audit_path = tmp.path().join("audit.jsonl");

        assert!(matches!(
            trim_working_sets(vec![12345], false, &audit_path),
            Err(AppError::SafetyViolation { .. })
        ));
        assert!(matches!(
            terminate_processes(vec![12345], false, &audit_path),
            Err(AppError::SafetyViolation { .. })
        ));
        assert!(matches!(
            clear_standby_list(false, &audit_path),
            Err(AppError::SafetyViolation { .. })
        ));
    }

    #[test]
    fn blocks_protected_pids_and_audits() {
        let tmp = TempDir::new().unwrap();
        let audit_path = tmp.path().join("audit.jsonl");
        let self_pid = std::process::id();

        let report = terminate_processes(vec![0, 4, self_pid], true, &audit_path).unwrap();
        assert_eq!(report.total_requested, 3);
        assert_eq!(report.blocked, 3);
        assert_eq!(report.succeeded, 0);

        let logs = read_audit_log(&audit_path, None).unwrap();
        assert_eq!(logs.len(), 3);
        assert!(logs.iter().all(|l| l.status == "blocked"));
    }
}
