use crate::analyzer::similar::{resolve_scan_roots, should_prune_dir};
use crate::error::AppError;
use crate::safety::guard::{
    is_symlink_or_junction, normalize_windows_path, preview_path_status, strip_verbatim_prefix,
};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Instant, UNIX_EPOCH};

const MAX_HYGIENE_RESULTS: usize = 5_000;
const MAX_EMPTY_SCAN_DEPTH: usize = 64;
const MAX_SHORTCUT_SCAN_DEPTH: usize = 8;

#[derive(Default)]
pub struct HygieneScannerState {
    pub cancel_flag: Arc<AtomicBool>,
    pub is_scanning: Arc<AtomicBool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HygieneItem {
    pub path: String,
    pub name: String,
    pub kind: String,
    pub detail: String,
    pub size_bytes: u64,
    pub modified_at: Option<i64>,
    pub is_dir: bool,
    pub is_protected: bool,
    pub is_git_repo: bool,
    pub protection_reason: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HygieneScanResult {
    pub mode: String,
    pub roots: Vec<String>,
    pub items_examined: u64,
    pub duration_ms: u64,
    pub items: Vec<HygieneItem>,
}

fn system_time_to_unix_secs(st: Option<std::time::SystemTime>) -> Option<i64> {
    st.and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_secs() as i64)
}

fn build_hygiene_item(
    path: &Path,
    kind: &str,
    detail: String,
    size_bytes: u64,
    modified_at: Option<i64>,
    is_dir: bool,
) -> HygieneItem {
    let display_path = strip_verbatim_prefix(&path.to_string_lossy());
    let name = path
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| display_path.clone());
    let safety = preview_path_status(path);

    HygieneItem {
        path: display_path,
        name,
        kind: kind.to_string(),
        detail,
        size_bytes,
        modified_at,
        is_dir,
        is_protected: !safety.allowed && !safety.is_git_repo,
        is_git_repo: safety.is_git_repo,
        protection_reason: safety.reason,
    }
}

fn inspect_empty_dir_recursive(
    dir: &Path,
    depth: usize,
    skip_system_dirs: bool,
    prune_ancestor_subpaths: bool,
    cancel_flag: &AtomicBool,
    examined: &mut u64,
    out_items: &mut Vec<HygieneItem>,
) -> Result<bool, AppError> {
    if cancel_flag.load(Ordering::Relaxed) {
        return Err(AppError::ScanCancelled);
    }
    if out_items.len() >= MAX_HYGIENE_RESULTS || depth > MAX_EMPTY_SCAN_DEPTH {
        return Ok(false);
    }

    let meta = match fs::symlink_metadata(dir) {
        Ok(m) => m,
        Err(_) => return Ok(false),
    };
    if !meta.is_dir() || is_symlink_or_junction(dir, &meta) {
        return Ok(false);
    }

    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;
        if (meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT) != 0 {
            return Ok(false);
        }
    }

    let dir_name = dir
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_default();
    if depth > 0 && dir_name.eq_ignore_ascii_case(".git") {
        return Ok(false);
    }
    if depth > 0
        && skip_system_dirs
        && (prune_ancestor_subpaths && should_prune_dir(dir, &dir_name)
            || !prune_ancestor_subpaths && should_prune_dir(Path::new(&dir_name), &dir_name))
    {
        return Ok(false);
    }

    *examined = examined.saturating_add(1);

    let entries = match fs::read_dir(dir) {
        Ok(rd) => rd,
        Err(_) => return Ok(false),
    };

    let mut all_children_empty = true;
    let mut subdir_count = 0usize;
    let mut local_candidates: Vec<HygieneItem> = Vec::new();

    for entry_res in entries {
        if cancel_flag.load(Ordering::Relaxed) {
            return Err(AppError::ScanCancelled);
        }
        let Ok(entry) = entry_res else {
            all_children_empty = false;
            continue;
        };
        let Ok(ft) = entry.file_type() else {
            all_children_empty = false;
            continue;
        };
        let child_path = entry.path();
        if ft.is_symlink() {
            all_children_empty = false;
            continue;
        }

        if ft.is_dir() {
            subdir_count += 1;
            let mut sub_candidates = Vec::new();
            let sub_empty = inspect_empty_dir_recursive(
                &child_path,
                depth + 1,
                skip_system_dirs,
                prune_ancestor_subpaths,
                cancel_flag,
                examined,
                &mut sub_candidates,
            )?;
            if !sub_empty {
                all_children_empty = false;
            }
            local_candidates.extend(sub_candidates);
        } else {
            *examined = examined.saturating_add(1);
            all_children_empty = false;
        }
    }

    let safety = preview_path_status(dir);
    let can_report_self = depth > 0 && safety.allowed && !safety.is_git_repo;

    if all_children_empty && can_report_self {
        let detail = if subdir_count == 0 {
            "Empty directory (0 files)".to_string()
        } else {
            format!("Contains {} empty subfolder(s) only", subdir_count)
        };
        let mtime = system_time_to_unix_secs(meta.modified().ok());
        out_items.push(build_hygiene_item(
            dir,
            "empty_folder",
            detail,
            0,
            mtime,
            true,
        ));
        return Ok(true);
    }

    let remaining_cap = MAX_HYGIENE_RESULTS.saturating_sub(out_items.len());
    if remaining_cap > 0 {
        out_items.extend(local_candidates.into_iter().take(remaining_cap));
    }

    Ok(false)
}

pub fn scan_empty_folders(
    target_path: &str,
    skip_system_dirs: bool,
    cancel_flag: &AtomicBool,
) -> Result<HygieneScanResult, AppError> {
    let started = Instant::now();
    let roots = resolve_scan_roots(&[target_path.to_string()])?;
    let mut items_examined = 0u64;
    let mut items = Vec::new();
    let mut seen = HashSet::new();

    for root in &roots {
        if cancel_flag.load(Ordering::Relaxed) {
            return Err(AppError::ScanCancelled);
        }
        let mut root_items = Vec::new();
        let prune_ancestor_subpaths = !should_prune_dir(root, "");
        let _ = inspect_empty_dir_recursive(
            root,
            0,
            skip_system_dirs,
            prune_ancestor_subpaths,
            cancel_flag,
            &mut items_examined,
            &mut root_items,
        )?;
        for item in root_items {
            if items.len() >= MAX_HYGIENE_RESULTS {
                break;
            }
            let norm = normalize_windows_path(&item.path);
            if seen.insert(norm) {
                items.push(item);
            }
        }
    }

    items.sort_by_key(|a| a.path.to_ascii_lowercase());

    Ok(HygieneScanResult {
        mode: "empty_folders".to_string(),
        roots: roots
            .into_iter()
            .map(|p| strip_verbatim_prefix(&p.to_string_lossy()))
            .collect(),
        items_examined,
        duration_ms: started.elapsed().as_millis() as u64,
        items,
    })
}

fn read_u16_le(bytes: &[u8], offset: usize) -> Option<u16> {
    let slice = bytes.get(offset..offset.checked_add(2)?)?;
    Some(u16::from_le_bytes([slice[0], slice[1]]))
}

fn read_u32_le(bytes: &[u8], offset: usize) -> Option<u32> {
    let slice = bytes.get(offset..offset.checked_add(4)?)?;
    Some(u32::from_le_bytes([slice[0], slice[1], slice[2], slice[3]]))
}

fn read_c_ansi(bytes: &[u8], start: usize) -> Option<String> {
    let tail = bytes.get(start..)?;
    let end = tail.iter().position(|&b| b == 0).unwrap_or(tail.len());
    Some(String::from_utf8_lossy(&tail[..end]).to_string())
}

fn read_c_utf16(bytes: &[u8], start: usize) -> Option<String> {
    let tail = bytes.get(start..)?;
    let mut code_units = Vec::new();
    let mut i = 0usize;
    while i + 1 < tail.len() {
        let cu = u16::from_le_bytes([tail[i], tail[i + 1]]);
        if cu == 0 {
            break;
        }
        code_units.push(cu);
        i += 2;
    }
    Some(String::from_utf16_lossy(&code_units))
}

fn is_local_drive_target(target: &str) -> bool {
    let b = target.as_bytes();
    b.len() >= 3 && b[0].is_ascii_alphabetic() && b[1] == b':' && (b[2] == b'\\' || b[2] == b'/')
}

/// Parses a Windows `.lnk` (MS-SHLLINK) binary payload and extracts its local drive target path if present.
pub(crate) fn extract_lnk_local_target(bytes: &[u8]) -> Option<String> {
    const LINK_CLSID: [u8; 16] = [
        0x01, 0x14, 0x02, 0x00, 0x00, 0x00, 0x00, 0x00, 0xC0, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
        0x46,
    ];

    if bytes.len() < 76 {
        return None;
    }
    if read_u32_le(bytes, 0) != Some(0x4C) {
        return None;
    }
    if bytes.get(4..20) != Some(&LINK_CLSID) {
        return None;
    }

    let link_flags = read_u32_le(bytes, 20)?;
    let has_id_list = (link_flags & 0x01) != 0;
    let has_link_info = (link_flags & 0x02) != 0;
    if !has_link_info {
        return None;
    }

    let mut offset = 76usize;
    if has_id_list {
        let id_list_size = read_u16_le(bytes, offset)? as usize;
        offset = offset.checked_add(2 + id_list_size)?;
    }

    let link_info_size = read_u32_le(bytes, offset)? as usize;
    if link_info_size < 28 || offset.checked_add(link_info_size)? > bytes.len() {
        return None;
    }
    let link_info_header_size = read_u32_le(bytes, offset + 4)? as usize;
    let link_info_flags = read_u32_le(bytes, offset + 8)?;
    let has_vol_and_local_base = (link_info_flags & 0x01) != 0;
    if !has_vol_and_local_base {
        return None;
    }

    let local_base_ascii_off = read_u32_le(bytes, offset + 16)? as usize;
    let common_suffix_ascii_off = read_u32_le(bytes, offset + 24)? as usize;

    let mut base_path = if link_info_header_size >= 36 {
        let unicode_off = read_u32_le(bytes, offset + 28)? as usize;
        if unicode_off > 0 && unicode_off < link_info_size {
            read_c_utf16(bytes, offset + unicode_off).unwrap_or_default()
        } else {
            String::new()
        }
    } else {
        String::new()
    };

    if base_path.is_empty() && local_base_ascii_off > 0 && local_base_ascii_off < link_info_size {
        base_path = read_c_ansi(bytes, offset + local_base_ascii_off).unwrap_or_default();
    }

    let mut common_suffix = if link_info_header_size >= 36 {
        let unicode_suffix_off = read_u32_le(bytes, offset + 32)? as usize;
        if unicode_suffix_off > 0 && unicode_suffix_off < link_info_size {
            read_c_utf16(bytes, offset + unicode_suffix_off).unwrap_or_default()
        } else {
            String::new()
        }
    } else {
        String::new()
    };

    if common_suffix.is_empty()
        && common_suffix_ascii_off > 0
        && common_suffix_ascii_off < link_info_size
    {
        common_suffix = read_c_ansi(bytes, offset + common_suffix_ascii_off).unwrap_or_default();
    }

    let base_trimmed = base_path.trim().to_string();
    let suffix_trimmed = common_suffix.trim().trim_start_matches(['\\', '/']);
    let full = if base_trimmed.is_empty() {
        return None;
    } else if suffix_trimmed.is_empty() {
        base_trimmed
    } else if base_trimmed.ends_with(['\\', '/']) {
        format!("{}{}", base_trimmed, suffix_trimmed)
    } else {
        format!(r"{}\{}", base_trimmed, suffix_trimmed)
    };

    let clean = strip_verbatim_prefix(&full);
    if is_local_drive_target(&clean) {
        Some(clean)
    } else {
        None
    }
}

fn default_shortcut_roots() -> Vec<PathBuf> {
    let mut roots = Vec::new();
    let mut seen = HashSet::new();
    let mut push_if_dir = |p: PathBuf| {
        if p.is_dir() {
            let norm = normalize_windows_path(&p.to_string_lossy());
            if seen.insert(norm) {
                roots.push(p);
            }
        }
    };

    if let Some(desktop) = dirs::desktop_dir() {
        push_if_dir(desktop);
    }
    if let Ok(public_dir) = std::env::var("PUBLIC") {
        push_if_dir(PathBuf::from(public_dir).join("Desktop"));
    }
    if let Some(roaming) = dirs::data_dir() {
        push_if_dir(roaming.join("Microsoft").join("Windows").join("Start Menu"));
    }
    if let Ok(prog_data) = std::env::var("ProgramData") {
        push_if_dir(
            PathBuf::from(prog_data)
                .join("Microsoft")
                .join("Windows")
                .join("Start Menu"),
        );
    }

    roots
}

fn collect_broken_shortcuts_in_dir(
    dir: &Path,
    depth: usize,
    cancel_flag: &AtomicBool,
    examined: &mut u64,
    seen_lnk: &mut HashSet<String>,
    items: &mut Vec<HygieneItem>,
) -> Result<(), AppError> {
    if cancel_flag.load(Ordering::Relaxed) {
        return Err(AppError::ScanCancelled);
    }
    if depth > MAX_SHORTCUT_SCAN_DEPTH || items.len() >= MAX_HYGIENE_RESULTS {
        return Ok(());
    }

    let entries = match fs::read_dir(dir) {
        Ok(rd) => rd,
        Err(_) => return Ok(()),
    };

    for entry_res in entries {
        if cancel_flag.load(Ordering::Relaxed) {
            return Err(AppError::ScanCancelled);
        }
        if items.len() >= MAX_HYGIENE_RESULTS {
            break;
        }
        let Ok(entry) = entry_res else {
            continue;
        };
        let Ok(ft) = entry.file_type() else {
            continue;
        };
        if ft.is_symlink() {
            continue;
        }
        let path = entry.path();
        if ft.is_dir() {
            collect_broken_shortcuts_in_dir(
                &path,
                depth + 1,
                cancel_flag,
                examined,
                seen_lnk,
                items,
            )?;
            continue;
        }

        let is_lnk = path
            .extension()
            .and_then(|e| e.to_str())
            .map(|e| e.eq_ignore_ascii_case("lnk"))
            .unwrap_or(false);
        if !is_lnk {
            continue;
        }

        *examined = examined.saturating_add(1);
        let norm = normalize_windows_path(&path.to_string_lossy());
        if !seen_lnk.insert(norm) {
            continue;
        }

        let Ok(bytes) = fs::read(&path) else {
            continue;
        };
        let Some(target) = extract_lnk_local_target(&bytes) else {
            continue;
        };

        if !Path::new(&target).exists() {
            let meta = fs::symlink_metadata(&path).ok();
            let size_bytes = meta.as_ref().map(|m| m.len()).unwrap_or(0);
            let mtime = system_time_to_unix_secs(meta.and_then(|m| m.modified().ok()));
            items.push(build_hygiene_item(
                &path,
                "broken_shortcut",
                format!("Missing target: {}", target),
                size_bytes,
                mtime,
                false,
            ));
        }
    }

    Ok(())
}

pub fn scan_broken_shortcuts(
    custom_path: Option<&str>,
    cancel_flag: &AtomicBool,
) -> Result<HygieneScanResult, AppError> {
    let started = Instant::now();
    let roots = match custom_path.map(str::trim).filter(|s| !s.is_empty()) {
        Some(p) => resolve_scan_roots(&[p.to_string()])?,
        None => default_shortcut_roots(),
    };

    let mut items_examined = 0u64;
    let mut seen_lnk = HashSet::new();
    let mut items = Vec::new();

    for root in &roots {
        collect_broken_shortcuts_in_dir(
            root,
            0,
            cancel_flag,
            &mut items_examined,
            &mut seen_lnk,
            &mut items,
        )?;
    }

    items.sort_by_key(|a| a.path.to_ascii_lowercase());

    Ok(HygieneScanResult {
        mode: "broken_shortcuts".to_string(),
        roots: roots
            .into_iter()
            .map(|p| strip_verbatim_prefix(&p.to_string_lossy()))
            .collect(),
        items_examined,
        duration_ms: started.elapsed().as_millis() as u64,
        items,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    #[test]
    fn finds_outermost_empty_folder_and_ignores_non_empty() {
        let tmp = TempDir::new().unwrap();
        let empty_outer = tmp.path().join("empty_outer");
        let empty_inner = empty_outer.join("nested_empty");
        fs::create_dir_all(&empty_inner).unwrap();

        let mixed = tmp.path().join("mixed_parent");
        let mixed_empty = mixed.join("unused_sub");
        fs::create_dir_all(&mixed_empty).unwrap();
        fs::write(mixed.join("keep.txt"), b"hello").unwrap();

        let cancel = AtomicBool::new(false);
        let res =
            scan_empty_folders(&tmp.path().to_string_lossy(), true, &cancel).unwrap();

        let found_paths: Vec<String> = res
            .items
            .iter()
            .map(|i| normalize_windows_path(&i.path))
            .collect();
        assert_eq!(found_paths.len(), 2);
        assert!(found_paths.contains(&normalize_windows_path(&empty_outer.to_string_lossy())));
        assert!(!found_paths.contains(&normalize_windows_path(&empty_inner.to_string_lossy())));
        assert!(found_paths.contains(&normalize_windows_path(&mixed_empty.to_string_lossy())));
    }

    fn build_synthetic_lnk(local_base_path: &str) -> Vec<u8> {
        let mut buf = vec![0u8; 76];
        buf[0..4].copy_from_slice(&0x4Cu32.to_le_bytes());
        let clsid: [u8; 16] = [
            0x01, 0x14, 0x02, 0x00, 0x00, 0x00, 0x00, 0x00, 0xC0, 0x00, 0x00, 0x00, 0x00, 0x00,
            0x00, 0x46,
        ];
        buf[4..20].copy_from_slice(&clsid);
        // LinkFlags: HasLinkInfo (0x02)
        buf[20..24].copy_from_slice(&0x02u32.to_le_bytes());

        let mut path_bytes = local_base_path.as_bytes().to_vec();
        path_bytes.push(0);

        // LinkInfo header (28 bytes) + 1 zero byte suffix
        let link_info_header_size = 28u32;
        let local_base_off = link_info_header_size;
        let common_suffix_off = local_base_off + path_bytes.len() as u32;
        let link_info_size = common_suffix_off + 1;

        let mut info = vec![0u8; 28];
        info[0..4].copy_from_slice(&link_info_size.to_le_bytes());
        info[4..8].copy_from_slice(&link_info_header_size.to_le_bytes());
        info[8..12].copy_from_slice(&0x01u32.to_le_bytes()); // VolumeIDAndLocalBasePath
        info[16..20].copy_from_slice(&local_base_off.to_le_bytes());
        info[24..28].copy_from_slice(&common_suffix_off.to_le_bytes());

        buf.extend_from_slice(&info);
        buf.extend_from_slice(&path_bytes);
        buf.push(0);
        buf
    }

    #[test]
    fn parses_synthetic_lnk_local_base_path_and_detects_missing_target() {
        let tmp = TempDir::new().unwrap();
        let existing_target = tmp.path().join("alive.exe");
        fs::write(&existing_target, b"ok").unwrap();
        let missing_target = tmp.path().join("gone_forever.exe");

        let alive_lnk = tmp.path().join("Alive App.lnk");
        let broken_lnk = tmp.path().join("Dead App.lnk");
        fs::write(
            &alive_lnk,
            build_synthetic_lnk(&existing_target.to_string_lossy()),
        )
        .unwrap();
        fs::write(
            &broken_lnk,
            build_synthetic_lnk(&missing_target.to_string_lossy()),
        )
        .unwrap();

        let extracted = extract_lnk_local_target(&fs::read(&broken_lnk).unwrap()).unwrap();
        assert_eq!(
            normalize_windows_path(&extracted),
            normalize_windows_path(&missing_target.to_string_lossy())
        );

        let cancel = AtomicBool::new(false);
        let res =
            scan_broken_shortcuts(Some(&tmp.path().to_string_lossy()), &cancel).unwrap();
        assert_eq!(res.items.len(), 1);
        assert_eq!(res.items[0].kind, "broken_shortcut");
        assert_eq!(
            normalize_windows_path(&res.items[0].path),
            normalize_windows_path(&broken_lnk.to_string_lossy())
        );
        assert!(res.items[0].detail.starts_with("Missing target:"));
    }
}
