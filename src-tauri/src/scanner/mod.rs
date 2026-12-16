pub mod snapshots;

use crate::error::AppError;
use crate::safety::guard::{
    is_symlink_or_junction, normalize_windows_path, preview_path_status, strip_verbatim_prefix,
};
use rayon::prelude::*;
use serde::{Deserialize, Serialize};
use std::cmp::Reverse;
use std::collections::{BinaryHeap, HashMap};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Instant, UNIX_EPOCH};
use sysinfo::Disks;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DriveInfo {
    pub name: String,
    pub mount_point: String,
    pub file_system: String,
    pub disk_kind: String,
    pub total_bytes: u64,
    pub available_bytes: u64,
    pub used_bytes: u64,
    pub usage_percent: f64,
    pub is_removable: bool,
    pub recycle_bin_max_bytes: Option<u64>,
    pub recycle_bin_disabled: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FileNode {
    pub id: usize,
    pub parent_id: Option<usize>,
    pub name: String,
    pub path: String,
    pub size: u64,
    pub is_dir: bool,
    pub file_count: u64,
    pub modified_at: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ScanProgress {
    pub root_path: String,
    pub files_scanned: u64,
    pub dirs_scanned: u64,
    pub bytes_scanned: u64,
    pub current_path: String,
    pub elapsed_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FolderEntry {
    pub id: usize,
    pub name: String,
    pub path: String,
    pub size: u64,
    pub is_dir: bool,
    pub file_count: u64,
    pub percent_of_parent: f64,
    pub modified_at: Option<i64>,
    pub is_protected: bool,
    pub is_git_repo: bool,
    pub protection_reason: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LargestFileEntry {
    pub name: String,
    pub path: String,
    pub size: u64,
    pub modified_at: Option<i64>,
    pub is_protected: bool,
    pub is_git_repo: bool,
    pub protection_reason: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BreadcrumbItem {
    pub name: String,
    pub path: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ScanSummary {
    pub root_path: String,
    pub total_bytes: u64,
    pub total_files: u64,
    pub total_dirs: u64,
    pub skipped_entries: u64,
    pub duration_ms: u64,
    pub top_level_entries: Vec<FolderEntry>,
    pub largest_files: Vec<LargestFileEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FolderListing {
    pub current_path: String,
    pub parent_path: Option<String>,
    pub total_size: u64,
    pub breadcrumbs: Vec<BreadcrumbItem>,
    pub entries: Vec<FolderEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RefreshFolderResult {
    pub summary: ScanSummary,
    pub listing: FolderListing,
}

#[derive(Debug, Clone)]
pub struct ScanIndex {
    pub root_path: String,
    pub nodes: Vec<FileNode>,
    pub path_to_id: HashMap<String, usize>,
    pub children_by_id: HashMap<usize, Vec<usize>>,
}

#[derive(Default)]
pub struct ScannerState {
    pub cancel_flag: Arc<AtomicBool>,
    pub is_scanning: Arc<AtomicBool>,
    pub last_index: Arc<RwLock<Option<ScanIndex>>>,
}

#[cfg(windows)]
pub fn query_drive_recycle_bin_limit(mount_point: &str) -> (Option<u64>, bool) {
    use winreg::enums::{HKEY_CURRENT_USER, KEY_READ};
    use winreg::RegKey;

    let clean = strip_verbatim_prefix(mount_point.trim()).replace('/', r"\");
    let root = if clean.len() >= 2 && clean.as_bytes()[1] == b':' {
        format!(r"{}:\", clean.chars().next().unwrap_or('C').to_ascii_uppercase())
    } else if clean.ends_with('\\') {
        clean
    } else {
        format!(r"{}\", clean)
    };

    let wide_root: Vec<u16> = root.encode_utf16().chain(std::iter::once(0)).collect();
    let mut volume_buf = [0u16; 128];

    // SAFETY: `wide_root` is null-terminated and `volume_buf` is a valid stack buffer of length 128 passed with its exact length.
    let ok = unsafe {
        windows_sys::Win32::Storage::FileSystem::GetVolumeNameForVolumeMountPointW(
            wide_root.as_ptr(),
            volume_buf.as_mut_ptr(),
            volume_buf.len() as u32,
        )
    };
    if ok == 0 {
        return (None, false);
    }

    let len = volume_buf
        .iter()
        .position(|&c| c == 0)
        .unwrap_or(volume_buf.len());
    let vol_name = String::from_utf16_lossy(&volume_buf[..len]);
    let (Some(start), Some(end)) = (vol_name.find('{'), vol_name.rfind('}')) else {
        return (None, false);
    };
    if end <= start {
        return (None, false);
    }
    let guid = &vol_name[start..=end];

    let subkey = format!(
        r"Software\Microsoft\Windows\CurrentVersion\Explorer\BitBucket\Volume\{}",
        guid
    );
    let Ok(key) = RegKey::predef(HKEY_CURRENT_USER).open_subkey_with_flags(&subkey, KEY_READ)
    else {
        return (None, false);
    };

    let nuke_on_delete: u32 = key.get_value("NukeOnDelete").unwrap_or(0);
    if nuke_on_delete != 0 {
        return (Some(0), true);
    }

    if let Ok(max_mb) = key.get_value::<u32, _>("MaxCapacity") {
        if max_mb > 0 {
            return (Some((max_mb as u64).saturating_mul(1024 * 1024)), false);
        }
    }

    (None, false)
}

#[cfg(not(windows))]
pub fn query_drive_recycle_bin_limit(_mount_point: &str) -> (Option<u64>, bool) {
    (None, false)
}

pub fn list_drives() -> Vec<DriveInfo> {
    let disks = Disks::new_with_refreshed_list();
    let mut drives = Vec::new();

    for disk in disks.list() {
        let total_bytes = disk.total_space();
        let available_bytes = disk.available_space();
        let used_bytes = total_bytes.saturating_sub(available_bytes);
        let usage_percent = if total_bytes > 0 {
            (used_bytes as f64 / total_bytes as f64) * 100.0
        } else {
            0.0
        };

        let mount_point = strip_verbatim_prefix(&disk.mount_point().to_string_lossy())
            .replace('/', r"\");
        let raw_name = disk.name().to_string_lossy().trim().to_string();
        let name = if raw_name.is_empty() {
            format!("Local Disk ({})", mount_point.trim_end_matches('\\'))
        } else {
            raw_name
        };

        let file_system = disk.file_system().to_string_lossy().to_string();
        let disk_kind = format!("{:?}", disk.kind());
        let (recycle_bin_max_bytes, recycle_bin_disabled) =
            query_drive_recycle_bin_limit(&mount_point);

        drives.push(DriveInfo {
            name,
            mount_point,
            file_system,
            disk_kind,
            total_bytes,
            available_bytes,
            used_bytes,
            usage_percent,
            is_removable: disk.is_removable(),
            recycle_bin_max_bytes,
            recycle_bin_disabled,
        });
    }

    drives.sort_by(|a, b| a.mount_point.cmp(&b.mount_point));
    drives
}

fn system_time_to_unix_secs(st: Option<std::time::SystemTime>) -> Option<i64> {
    st.and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_secs() as i64)
}

fn normalize_display_path(raw: &Path) -> String {
    let mut s = strip_verbatim_prefix(&raw.to_string_lossy()).replace('/', r"\");
    if s.len() == 2 && s.as_bytes()[1] == b':' && s.as_bytes()[0].is_ascii_alphabetic() {
        s.push('\\');
    } else {
        while s.ends_with('\\') && !(s.len() == 3 && s.as_bytes()[1] == b':') {
            s.pop();
        }
    }
    s
}

fn display_name_for_path(path: &Path) -> String {
    if let Some(name) = path.file_name() {
        let s = name.to_string_lossy().to_string();
        if !s.is_empty() {
            return s;
        }
    }
    normalize_display_path(path)
}

struct ScannedFile {
    name: String,
    path: String,
    size: u64,
    modified_at: Option<i64>,
}

struct ScannedSubtree {
    name: String,
    path: String,
    modified_at: Option<i64>,
    total_size: u64,
    total_files: u64,
    files: Vec<ScannedFile>,
    subdirs: Vec<ScannedSubtree>,
}

struct WalkCounters<'a, F: FnMut(ScanProgress) + Send> {
    root_display: &'a str,
    started: Instant,
    cancel_flag: &'a AtomicBool,
    files_scanned: AtomicU64,
    dirs_scanned: AtomicU64,
    bytes_scanned: AtomicU64,
    skipped_entries: AtomicU64,
    last_emit: Mutex<Instant>,
    on_progress: Mutex<&'a mut F>,
}

impl<'a, F: FnMut(ScanProgress) + Send> WalkCounters<'a, F> {
    fn maybe_emit(&self, current_path: &str) {
        let Ok(mut last) = self.last_emit.try_lock() else {
            return;
        };
        if last.elapsed().as_millis() < 120 {
            return;
        }
        *last = Instant::now();
        drop(last);

        if let Ok(mut cb) = self.on_progress.lock() {
            cb(ScanProgress {
                root_path: self.root_display.to_string(),
                files_scanned: self.files_scanned.load(Ordering::Relaxed),
                dirs_scanned: self.dirs_scanned.load(Ordering::Relaxed),
                bytes_scanned: self.bytes_scanned.load(Ordering::Relaxed),
                current_path: current_path.to_string(),
                elapsed_ms: self.started.elapsed().as_millis() as u64,
            });
        }
    }
}

fn scan_dir_recursive<F: FnMut(ScanProgress) + Send>(
    dir_path: &Path,
    name: String,
    display_path: String,
    modified_at: Option<i64>,
    depth: usize,
    ctx: &WalkCounters<'_, F>,
) -> Result<ScannedSubtree, AppError> {
    if ctx.cancel_flag.load(Ordering::Relaxed) {
        return Err(AppError::ScanCancelled);
    }

    if depth > 256 {
        ctx.skipped_entries.fetch_add(1, Ordering::Relaxed);
        return Ok(ScannedSubtree {
            name,
            path: display_path,
            modified_at,
            total_size: 0,
            total_files: 0,
            files: Vec::new(),
            subdirs: Vec::new(),
        });
    }

    let entries = match fs::read_dir(dir_path) {
        Ok(rd) => rd,
        Err(_) => {
            ctx.skipped_entries.fetch_add(1, Ordering::Relaxed);
            return Ok(ScannedSubtree {
                name,
                path: display_path,
                modified_at,
                total_size: 0,
                total_files: 0,
                files: Vec::new(),
                subdirs: Vec::new(),
            });
        }
    };

    let mut files = Vec::new();
    let mut pending_dirs: Vec<(PathBuf, String, String, Option<i64>)> = Vec::new();
    let mut local_size: u64 = 0;
    let mut local_files: u64 = 0;

    for entry_res in entries {
        if ctx.cancel_flag.load(Ordering::Relaxed) {
            return Err(AppError::ScanCancelled);
        }

        let Ok(entry) = entry_res else {
            ctx.skipped_entries.fetch_add(1, Ordering::Relaxed);
            continue;
        };

        let Ok(meta) = entry.metadata() else {
            ctx.skipped_entries.fetch_add(1, Ordering::Relaxed);
            continue;
        };

        let child_path = entry.path();
        if is_symlink_or_junction(&child_path, &meta) {
            ctx.skipped_entries.fetch_add(1, Ordering::Relaxed);
            continue;
        }

        let child_name = entry.file_name().to_string_lossy().to_string();
        let child_display = normalize_display_path(&child_path);
        let child_mtime = system_time_to_unix_secs(meta.modified().ok());

        if meta.is_dir() {
            ctx.dirs_scanned.fetch_add(1, Ordering::Relaxed);
            pending_dirs.push((child_path, child_name, child_display, child_mtime));
        } else {
            let sz = meta.len();
            local_size = local_size.saturating_add(sz);
            local_files = local_files.saturating_add(1);
            ctx.files_scanned.fetch_add(1, Ordering::Relaxed);
            ctx.bytes_scanned.fetch_add(sz, Ordering::Relaxed);

            if (local_files & 63) == 0 {
                ctx.maybe_emit(&child_display);
            }

            files.push(ScannedFile {
                name: child_name,
                path: child_display,
                size: sz,
                modified_at: child_mtime,
            });
        }
    }

    ctx.maybe_emit(&display_path);

    let subdirs: Vec<ScannedSubtree> = pending_dirs
        .into_par_iter()
        .map(|(p, n, d, m)| scan_dir_recursive(&p, n, d, m, depth + 1, ctx))
        .collect::<Result<Vec<_>, _>>()?;

    let mut total_size = local_size;
    let mut total_files = local_files;
    for sub in &subdirs {
        total_size = total_size.saturating_add(sub.total_size);
        total_files = total_files.saturating_add(sub.total_files);
    }

    Ok(ScannedSubtree {
        name,
        path: display_path,
        modified_at,
        total_size,
        total_files,
        files,
        subdirs,
    })
}

type HeapFileEntry = (u64, String, String, Option<i64>);

fn push_top_file(top_files_heap: &mut BinaryHeap<Reverse<HeapFileEntry>>, entry: HeapFileEntry) {
    if top_files_heap.len() < 100 {
        top_files_heap.push(Reverse(entry));
    } else if let Some(&Reverse((min_sz, _, _, _))) = top_files_heap.peek() {
        if entry.0 > min_sz {
            top_files_heap.pop();
            top_files_heap.push(Reverse(entry));
        }
    }
}

fn flatten_children_into(
    files: Vec<ScannedFile>,
    subdirs: Vec<ScannedSubtree>,
    dir_id: usize,
    nodes: &mut Vec<FileNode>,
    path_to_id: &mut HashMap<String, usize>,
    children_by_id: &mut HashMap<usize, Vec<usize>>,
    top_files_heap: &mut Option<&mut BinaryHeap<Reverse<HeapFileEntry>>>,
) {
    let mut direct_children = Vec::with_capacity(files.len() + subdirs.len());

    for file in files {
        if let Some(heap) = top_files_heap.as_deref_mut() {
            push_top_file(
                heap,
                (
                    file.size,
                    file.path.clone(),
                    file.name.clone(),
                    file.modified_at,
                ),
            );
        }

        let fid = nodes.len();
        nodes.push(FileNode {
            id: fid,
            parent_id: Some(dir_id),
            name: file.name,
            path: file.path,
            size: file.size,
            is_dir: false,
            file_count: 1,
            modified_at: file.modified_at,
        });
        direct_children.push(fid);
    }

    if !direct_children.is_empty() {
        children_by_id
            .entry(dir_id)
            .or_default()
            .extend(direct_children);
    }

    for sub in subdirs {
        flatten_subtree(
            sub,
            Some(dir_id),
            nodes,
            path_to_id,
            children_by_id,
            top_files_heap,
        );
    }
}

fn flatten_subtree(
    tree: ScannedSubtree,
    parent_id: Option<usize>,
    nodes: &mut Vec<FileNode>,
    path_to_id: &mut HashMap<String, usize>,
    children_by_id: &mut HashMap<usize, Vec<usize>>,
    top_files_heap: &mut Option<&mut BinaryHeap<Reverse<HeapFileEntry>>>,
) {
    let dir_id = nodes.len();
    let dir_norm = normalize_windows_path(&tree.path);
    path_to_id.insert(dir_norm, dir_id);

    nodes.push(FileNode {
        id: dir_id,
        parent_id,
        name: tree.name,
        path: tree.path,
        size: tree.total_size,
        is_dir: true,
        file_count: tree.total_files,
        modified_at: tree.modified_at,
    });

    if let Some(pid) = parent_id {
        children_by_id.entry(pid).or_default().push(dir_id);
    }

    flatten_children_into(
        tree.files,
        tree.subdirs,
        dir_id,
        nodes,
        path_to_id,
        children_by_id,
        top_files_heap,
    );
}

pub fn scan_directory<F>(
    root: &Path,
    cancel_flag: &AtomicBool,
    mut on_progress: F,
) -> Result<(ScanSummary, ScanIndex), AppError>
where
    F: FnMut(ScanProgress) + Send,
{
    let root_norm_input = normalize_display_path(root);
    let root_path = PathBuf::from(&root_norm_input);

    if !root_path.exists() {
        return Err(AppError::NotFound(root_norm_input));
    }
    if !root_path.is_dir() {
        return Err(AppError::InvalidInput(format!(
            "Scan target '{}' is not a directory",
            root_norm_input
        )));
    }

    let started = Instant::now();
    let root_mtime = fs::metadata(&root_path)
        .ok()
        .and_then(|m| system_time_to_unix_secs(m.modified().ok()));
    let root_name = display_name_for_path(&root_path);

    let (tree, files_scanned, dirs_scanned, bytes_scanned, skipped_entries) = {
        let counters = WalkCounters {
            root_display: &root_norm_input,
            started,
            cancel_flag,
            files_scanned: AtomicU64::new(0),
            dirs_scanned: AtomicU64::new(1),
            bytes_scanned: AtomicU64::new(0),
            skipped_entries: AtomicU64::new(0),
            last_emit: Mutex::new(started),
            on_progress: Mutex::new(&mut on_progress),
        };

        let tree = scan_dir_recursive(
            &root_path,
            root_name,
            root_norm_input.clone(),
            root_mtime,
            0,
            &counters,
        )?;

        (
            tree,
            counters.files_scanned.load(Ordering::Relaxed),
            counters.dirs_scanned.load(Ordering::Relaxed),
            counters.bytes_scanned.load(Ordering::Relaxed),
            counters.skipped_entries.load(Ordering::Relaxed),
        )
    };

    let duration_ms = started.elapsed().as_millis() as u64;

    on_progress(ScanProgress {
        root_path: root_norm_input.clone(),
        files_scanned,
        dirs_scanned,
        bytes_scanned,
        current_path: root_norm_input.clone(),
        elapsed_ms: duration_ms,
    });

    let total_nodes_est = (files_scanned + dirs_scanned).min(1_000_000) as usize;
    let mut nodes: Vec<FileNode> = Vec::with_capacity(total_nodes_est);
    let mut path_to_id: HashMap<String, usize> =
        HashMap::with_capacity((dirs_scanned as usize).min(250_000));
    let mut children_by_id: HashMap<usize, Vec<usize>> =
        HashMap::with_capacity((dirs_scanned as usize).min(250_000));
    let mut top_files_heap: BinaryHeap<Reverse<HeapFileEntry>> = BinaryHeap::with_capacity(101);
    let mut heap_opt = Some(&mut top_files_heap);

    flatten_subtree(
        tree,
        None,
        &mut nodes,
        &mut path_to_id,
        &mut children_by_id,
        &mut heap_opt,
    );

    let mut raw_largest: Vec<HeapFileEntry> = top_files_heap
        .into_iter()
        .map(|Reverse(tuple)| tuple)
        .collect();
    raw_largest.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)));

    let largest_files: Vec<LargestFileEntry> = raw_largest
        .into_iter()
        .map(|(size, path, name, modified_at)| {
            let safety = preview_path_status(Path::new(&path));
            LargestFileEntry {
                name,
                path,
                size,
                modified_at,
                is_protected: !safety.allowed && !safety.is_git_repo,
                is_git_repo: safety.is_git_repo,
                protection_reason: safety.reason,
            }
        })
        .collect();

    let total_bytes = nodes.first().map(|n| n.size).unwrap_or(0);
    let index = ScanIndex {
        root_path: root_norm_input.clone(),
        nodes,
        path_to_id,
        children_by_id,
    };

    let root_listing = get_children(&index, &root_norm_input)?;

    let summary = ScanSummary {
        root_path: root_norm_input,
        total_bytes,
        total_files: files_scanned,
        total_dirs: dirs_scanned,
        skipped_entries,
        duration_ms,
        top_level_entries: root_listing.entries,
        largest_files,
    };

    Ok((summary, index))
}

pub fn get_children(index: &ScanIndex, target_path: &str) -> Result<FolderListing, AppError> {
    let norm = normalize_windows_path(target_path);
    let &node_id = index
        .path_to_id
        .get(&norm)
        .ok_or_else(|| AppError::NotFound(format!("Path '{}' not in scan index", target_path)))?;

    let current_node = &index.nodes[node_id];
    let parent_size = current_node.size;

    let mut entries: Vec<FolderEntry> = index
        .children_by_id
        .get(&node_id)
        .map(|child_ids| {
            child_ids
                .iter()
                .map(|&cid| {
                    let child = &index.nodes[cid];
                    let pct = if parent_size > 0 {
                        (child.size as f64 / parent_size as f64) * 100.0
                    } else {
                        0.0
                    };
                    let safety = preview_path_status(Path::new(&child.path));
                    FolderEntry {
                        id: child.id,
                        name: child.name.clone(),
                        path: child.path.clone(),
                        size: child.size,
                        is_dir: child.is_dir,
                        file_count: child.file_count,
                        percent_of_parent: pct,
                        modified_at: child.modified_at,
                        is_protected: !safety.allowed && !safety.is_git_repo,
                        is_git_repo: safety.is_git_repo,
                        protection_reason: safety.reason,
                    }
                })
                .collect()
        })
        .unwrap_or_default();

    entries.sort_by(|a, b| {
        b.size
            .cmp(&a.size)
            .then_with(|| b.is_dir.cmp(&a.is_dir))
            .then_with(|| a.name.to_ascii_lowercase().cmp(&b.name.to_ascii_lowercase()))
    });

    // Build breadcrumbs from scan root down to current_node
    let mut breadcrumbs = Vec::new();
    let mut cursor = Some(node_id);
    while let Some(cid) = cursor {
        let n = &index.nodes[cid];
        breadcrumbs.push(BreadcrumbItem {
            name: n.name.clone(),
            path: n.path.clone(),
        });
        cursor = n.parent_id;
    }
    breadcrumbs.reverse();

    let parent_path = current_node
        .parent_id
        .map(|pid| index.nodes[pid].path.clone());

    Ok(FolderListing {
        current_path: current_node.path.clone(),
        parent_path,
        total_size: parent_size,
        breadcrumbs,
        entries,
    })
}

fn apply_signed_delta(base: u64, delta: i128) -> u64 {
    if delta >= 0 {
        base.saturating_add(delta as u64)
    } else {
        base.saturating_sub((-delta) as u64)
    }
}

/// Rescans a single indexed directory (or its closest existing ancestor within `index`)
/// and propagates size/file-count deltas up to the scan root.
pub fn refresh_subtree(
    index: &mut ScanIndex,
    target_path: &str,
    cancel_flag: &AtomicBool,
) -> Result<RefreshFolderResult, AppError> {
    let started = Instant::now();
    let mut candidate = PathBuf::from(normalize_display_path(Path::new(target_path)));

    let (target_id, resolved_display) = loop {
        let norm = normalize_windows_path(&candidate.to_string_lossy());
        if candidate.is_dir() {
            if let Some(&id) = index.path_to_id.get(&norm) {
                break (id, normalize_display_path(&candidate));
            }
        }
        let Some(parent) = candidate.parent() else {
            let root_norm = normalize_windows_path(&index.root_path);
            let &root_id = index
                .path_to_id
                .get(&root_norm)
                .ok_or_else(|| AppError::NotFound("Scan root not found in index".to_string()))?;
            if !Path::new(&index.root_path).is_dir() {
                return Err(AppError::NotFound(index.root_path.clone()));
            }
            break (root_id, index.root_path.clone());
        };
        candidate = parent.to_path_buf();
    };

    let target_dir = PathBuf::from(&resolved_display);
    let target_mtime = system_time_to_unix_secs(
        fs::metadata(&target_dir)
            .ok()
            .and_then(|m| m.modified().ok()),
    );
    let target_name = index.nodes[target_id].name.clone();

    let (new_tree, skipped_entries) = {
        let mut noop = |_p: ScanProgress| {};
        let counters = WalkCounters {
            root_display: &resolved_display,
            started,
            cancel_flag,
            files_scanned: AtomicU64::new(0),
            dirs_scanned: AtomicU64::new(1),
            bytes_scanned: AtomicU64::new(0),
            skipped_entries: AtomicU64::new(0),
            last_emit: Mutex::new(started),
            on_progress: Mutex::new(&mut noop),
        };
        let tree = scan_dir_recursive(
            &target_dir,
            target_name,
            resolved_display.clone(),
            target_mtime,
            0,
            &counters,
        )?;
        (tree, counters.skipped_entries.load(Ordering::Relaxed))
    };

    // Tombstone old descendants of `target_id` so stale entries cannot linger in searches or analytics
    let mut stack = index.children_by_id.remove(&target_id).unwrap_or_default();
    while let Some(desc_id) = stack.pop() {
        if let Some(sub_children) = index.children_by_id.remove(&desc_id) {
            stack.extend(sub_children);
        }
        let old_norm = normalize_windows_path(&index.nodes[desc_id].path);
        if !old_norm.is_empty() {
            index.path_to_id.remove(&old_norm);
        }
        let node = &mut index.nodes[desc_id];
        node.parent_id = None;
        node.is_dir = true;
        node.size = 0;
        node.file_count = 0;
        node.path.clear();
        node.name.clear();
    }

    let old_size = index.nodes[target_id].size;
    let old_files = index.nodes[target_id].file_count;

    index.nodes[target_id].size = new_tree.total_size;
    index.nodes[target_id].file_count = new_tree.total_files;
    index.nodes[target_id].modified_at = new_tree.modified_at;

    let mut no_heap: Option<&mut BinaryHeap<Reverse<HeapFileEntry>>> = None;
    flatten_children_into(
        new_tree.files,
        new_tree.subdirs,
        target_id,
        &mut index.nodes,
        &mut index.path_to_id,
        &mut index.children_by_id,
        &mut no_heap,
    );

    let size_delta = new_tree.total_size as i128 - old_size as i128;
    let files_delta = new_tree.total_files as i128 - old_files as i128;
    let mut ancestor_cursor = index.nodes[target_id].parent_id;
    while let Some(aid) = ancestor_cursor {
        let anc = &mut index.nodes[aid];
        anc.size = apply_signed_delta(anc.size, size_delta);
        anc.file_count = apply_signed_delta(anc.file_count, files_delta);
        ancestor_cursor = anc.parent_id;
    }

    let mut top_files_heap: BinaryHeap<Reverse<HeapFileEntry>> = BinaryHeap::with_capacity(101);
    let mut total_dirs = 0u64;
    for node in &index.nodes {
        if node.path.is_empty() {
            continue;
        }
        if node.is_dir {
            total_dirs = total_dirs.saturating_add(1);
        } else {
            push_top_file(
                &mut top_files_heap,
                (
                    node.size,
                    node.path.clone(),
                    node.name.clone(),
                    node.modified_at,
                ),
            );
        }
    }

    let mut raw_largest: Vec<HeapFileEntry> = top_files_heap
        .into_iter()
        .map(|Reverse(tuple)| tuple)
        .collect();
    raw_largest.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)));

    let largest_files: Vec<LargestFileEntry> = raw_largest
        .into_iter()
        .map(|(size, path, name, modified_at)| {
            let safety = preview_path_status(Path::new(&path));
            LargestFileEntry {
                name,
                path,
                size,
                modified_at,
                is_protected: !safety.allowed && !safety.is_git_repo,
                is_git_repo: safety.is_git_repo,
                protection_reason: safety.reason,
            }
        })
        .collect();

    let root_listing = get_children(index, &index.root_path)?;
    let current_listing = get_children(index, &resolved_display)?;
    let (total_bytes, total_files) = index
        .nodes
        .first()
        .map(|r| (r.size, r.file_count))
        .unwrap_or((0, 0));

    let summary = ScanSummary {
        root_path: index.root_path.clone(),
        total_bytes,
        total_files,
        total_dirs,
        skipped_entries,
        duration_ms: started.elapsed().as_millis() as u64,
        top_level_entries: root_listing.entries,
        largest_files,
    };

    Ok(RefreshFolderResult {
        summary,
        listing: current_listing,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use tempfile::TempDir;

    #[test]
    fn scans_nested_directory_and_rolls_up_sizes() {
        let tmp = TempDir::new().unwrap();
        let sub_a = tmp.path().join("alpha");
        let sub_b = tmp.path().join("beta");
        let nested = sub_a.join("deep");
        fs::create_dir_all(&nested).unwrap();
        fs::create_dir_all(&sub_b).unwrap();

        fs::write(tmp.path().join("root.bin"), vec![0u8; 100]).unwrap();
        fs::write(sub_a.join("a1.bin"), vec![1u8; 300]).unwrap();
        fs::write(nested.join("deep.bin"), vec![2u8; 700]).unwrap();
        fs::write(sub_b.join("b1.bin"), vec![3u8; 250]).unwrap();

        let cancel = AtomicBool::new(false);
        let mut progress_count = 0usize;
        let (summary, index) = scan_directory(tmp.path(), &cancel, |_| {
            progress_count += 1;
        })
        .unwrap();

        assert!(progress_count >= 1);
        assert_eq!(summary.total_bytes, 1350);
        assert_eq!(summary.total_files, 4);
        assert_eq!(summary.total_dirs, 4); // root, alpha, deep, beta

        // Top-level entries sorted by size descending: alpha (1000), beta (250), root.bin (100)
        assert_eq!(summary.top_level_entries.len(), 3);
        assert_eq!(summary.top_level_entries[0].name, "alpha");
        assert_eq!(summary.top_level_entries[0].size, 1000);
        assert_eq!(summary.top_level_entries[0].file_count, 2);
        assert_eq!(summary.top_level_entries[1].name, "beta");
        assert_eq!(summary.top_level_entries[1].size, 250);
        assert_eq!(summary.top_level_entries[2].name, "root.bin");
        assert_eq!(summary.top_level_entries[2].size, 100);

        // Largest files descending: 700, 300, 250, 100
        let sizes: Vec<u64> = summary.largest_files.iter().map(|f| f.size).collect();
        assert_eq!(sizes, vec![700, 300, 250, 100]);

        // Drill-down into alpha
        let alpha_listing = get_children(&index, &sub_a.to_string_lossy()).unwrap();
        assert_eq!(alpha_listing.total_size, 1000);
        assert_eq!(alpha_listing.entries.len(), 2);
        assert_eq!(alpha_listing.entries[0].name, "deep");
        assert_eq!(alpha_listing.entries[0].size, 700);
        assert_eq!(alpha_listing.breadcrumbs.len(), 2);
    }

    #[test]
    fn returns_scan_cancelled_when_flag_is_set() {
        let tmp = TempDir::new().unwrap();
        fs::write(tmp.path().join("file.txt"), b"abc").unwrap();

        let cancel = AtomicBool::new(true);
        let res = scan_directory(tmp.path(), &cancel, |_| {});
        assert!(matches!(res, Err(AppError::ScanCancelled)));
    }

    #[test]
    fn refreshes_single_subtree_and_rolls_up_deltas() {
        let tmp = TempDir::new().unwrap();
        let sub_a = tmp.path().join("alpha");
        let deep = sub_a.join("deep");
        let sub_b = tmp.path().join("beta");
        fs::create_dir_all(&deep).unwrap();
        fs::create_dir_all(&sub_b).unwrap();

        let deep_file = deep.join("deep.bin");
        fs::write(tmp.path().join("root.bin"), vec![0u8; 100]).unwrap();
        fs::write(sub_a.join("a1.bin"), vec![1u8; 300]).unwrap();
        fs::write(&deep_file, vec![2u8; 700]).unwrap();
        fs::write(sub_b.join("b1.bin"), vec![3u8; 250]).unwrap();

        let cancel = AtomicBool::new(false);
        let (summary, mut index) = scan_directory(tmp.path(), &cancel, |_| {}).unwrap();
        assert_eq!(summary.total_bytes, 1350);
        assert_eq!(summary.total_files, 4);

        // Delete 700-byte file and refresh only `alpha`
        fs::remove_file(&deep_file).unwrap();
        let refreshed =
            refresh_subtree(&mut index, &sub_a.to_string_lossy(), &cancel).unwrap();

        assert_eq!(refreshed.listing.total_size, 300);
        assert_eq!(refreshed.summary.total_bytes, 650);
        assert_eq!(refreshed.summary.total_files, 3);
        assert_eq!(
            refreshed.summary.largest_files.iter().map(|f| f.size).collect::<Vec<_>>(),
            vec![300, 250, 100]
        );
    }
}
