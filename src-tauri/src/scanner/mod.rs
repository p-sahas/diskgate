use crate::error::AppError;
use crate::safety::guard::{normalize_windows_path, preview_path_status, strip_verbatim_prefix};
use jwalk::WalkDir;
use serde::{Deserialize, Serialize};
use std::cmp::Reverse;
use std::collections::{BinaryHeap, HashMap};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, RwLock};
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
    pub protection_reason: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LargestFileEntry {
    pub name: String,
    pub path: String,
    pub size: u64,
    pub modified_at: Option<i64>,
    pub is_protected: bool,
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

        let mount_point = disk.mount_point().to_string_lossy().to_string();
        let raw_name = disk.name().to_string_lossy().trim().to_string();
        let name = if raw_name.is_empty() {
            format!("Local Disk ({})", mount_point.trim_end_matches('\\'))
        } else {
            raw_name
        };

        let file_system = disk.file_system().to_string_lossy().to_string();
        let disk_kind = format!("{:?}", disk.kind());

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
        });
    }

    drives.sort_by(|a, b| a.mount_point.cmp(&b.mount_point));
    drives
}

fn system_time_to_unix_secs(st: Option<std::time::SystemTime>) -> Option<i64> {
    st.and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_secs() as i64)
}

fn display_name_for_path(path: &Path) -> String {
    if let Some(name) = path.file_name() {
        let s = name.to_string_lossy().to_string();
        if !s.is_empty() {
            return s;
        }
    }
    strip_verbatim_prefix(&path.to_string_lossy())
}

pub fn scan_directory<F>(
    root: &Path,
    cancel_flag: &AtomicBool,
    mut on_progress: F,
) -> Result<(ScanSummary, ScanIndex), AppError>
where
    F: FnMut(ScanProgress),
{
    if !root.exists() {
        return Err(AppError::NotFound(root.display().to_string()));
    }
    if !root.is_dir() {
        return Err(AppError::InvalidInput(format!(
            "Scan target '{}' is not a directory",
            root.display()
        )));
    }

    let root_display = strip_verbatim_prefix(&root.to_string_lossy());
    let root_norm = normalize_windows_path(&root_display);
    let started = Instant::now();
    let mut last_emit = Instant::now();

    let mut nodes: Vec<FileNode> = Vec::with_capacity(4096);
    let mut depths: Vec<usize> = Vec::with_capacity(4096);
    let mut parent_norms: Vec<Option<String>> = Vec::with_capacity(4096);
    let mut path_to_id: HashMap<String, usize> = HashMap::with_capacity(4096);

    // Pre-insert root node at index 0
    nodes.push(FileNode {
        id: 0,
        parent_id: None,
        name: display_name_for_path(root),
        path: root_display.clone(),
        size: 0,
        is_dir: true,
        file_count: 0,
        modified_at: std::fs::metadata(root)
            .ok()
            .and_then(|m| system_time_to_unix_secs(m.modified().ok())),
    });
    depths.push(0);
    parent_norms.push(None);
    path_to_id.insert(root_norm.clone(), 0);

    let mut files_scanned: u64 = 0;
    let mut dirs_scanned: u64 = 1;
    let mut bytes_scanned: u64 = 0;
    let mut skipped_entries: u64 = 0;
    type HeapFileEntry = (u64, String, String, Option<i64>);
    let mut top_files_heap: BinaryHeap<Reverse<HeapFileEntry>> =
        BinaryHeap::with_capacity(101);

    let walker = WalkDir::new(root)
        .skip_hidden(false)
        .follow_links(false)
        .parallelism(jwalk::Parallelism::RayonNewPool(0));

    for (iter_idx, entry_res) in walker.into_iter().enumerate() {
        if iter_idx % 256 == 0 && cancel_flag.load(Ordering::Relaxed) {
            return Err(AppError::ScanCancelled);
        }

        let entry = match entry_res {
            Ok(e) => e,
            Err(_) => {
                skipped_entries += 1;
                continue;
            }
        };

        if entry.depth == 0 {
            continue;
        }

        let entry_path = entry.path();
        let entry_display = strip_verbatim_prefix(&entry_path.to_string_lossy());
        let entry_norm = normalize_windows_path(&entry_display);
        if entry_norm.is_empty() || path_to_id.contains_key(&entry_norm) {
            continue;
        }

        let parent_norm = normalize_windows_path(&entry.parent_path().to_string_lossy());
        let is_dir = entry.file_type().is_dir();

        let (file_size, modified_at) = match entry.metadata() {
            Ok(meta) => {
                let sz = if is_dir { 0 } else { meta.len() };
                let mtime = system_time_to_unix_secs(meta.modified().ok());
                (sz, mtime)
            }
            Err(_) => {
                skipped_entries += 1;
                (0, None)
            }
        };

        let name = entry.file_name().to_string_lossy().to_string();

        if is_dir {
            dirs_scanned += 1;
        } else {
            files_scanned += 1;
            bytes_scanned = bytes_scanned.saturating_add(file_size);

            if top_files_heap.len() < 100 {
                top_files_heap.push(Reverse((
                    file_size,
                    entry_display.clone(),
                    name.clone(),
                    modified_at,
                )));
            } else if let Some(&Reverse((min_sz, _, _, _))) = top_files_heap.peek() {
                if file_size > min_sz {
                    top_files_heap.pop();
                    top_files_heap.push(Reverse((
                        file_size,
                        entry_display.clone(),
                        name.clone(),
                        modified_at,
                    )));
                }
            }
        }

        let parent_id = path_to_id.get(&parent_norm).copied();
        let id = nodes.len();
        path_to_id.insert(entry_norm, id);
        nodes.push(FileNode {
            id,
            parent_id,
            name,
            path: entry_display.clone(),
            size: file_size,
            is_dir,
            file_count: if is_dir { 0 } else { 1 },
            modified_at,
        });
        depths.push(entry.depth);
        parent_norms.push(Some(parent_norm));

        if last_emit.elapsed().as_millis() >= 100 {
            if cancel_flag.load(Ordering::Relaxed) {
                return Err(AppError::ScanCancelled);
            }
            on_progress(ScanProgress {
                root_path: root_display.clone(),
                files_scanned,
                dirs_scanned,
                bytes_scanned,
                current_path: entry_display,
                elapsed_ms: started.elapsed().as_millis() as u64,
            });
            last_emit = Instant::now();
        }
    }

    if cancel_flag.load(Ordering::Relaxed) {
        return Err(AppError::ScanCancelled);
    }

    // Resolve any parent_id that might have been yielded out of order and build children map
    let mut children_by_id: HashMap<usize, Vec<usize>> = HashMap::new();
    for id in 1..nodes.len() {
        if nodes[id].parent_id.is_none() {
            if let Some(ref pnorm) = parent_norms[id] {
                nodes[id].parent_id = path_to_id.get(pnorm).copied();
            }
        }
        if let Some(pid) = nodes[id].parent_id {
            children_by_id.entry(pid).or_default().push(id);
        }
    }

    // Deterministic bottom-up rollup sorted by depth descending
    let mut order: Vec<usize> = (1..nodes.len()).collect();
    order.sort_unstable_by(|&a, &b| depths[b].cmp(&depths[a]));

    for id in order {
        if let Some(pid) = nodes[id].parent_id {
            let child_size = nodes[id].size;
            let child_files = nodes[id].file_count;
            nodes[pid].size = nodes[pid].size.saturating_add(child_size);
            nodes[pid].file_count = nodes[pid].file_count.saturating_add(child_files);
        }
    }

    let duration_ms = started.elapsed().as_millis() as u64;

    on_progress(ScanProgress {
        root_path: root_display.clone(),
        files_scanned,
        dirs_scanned,
        bytes_scanned,
        current_path: root_display.clone(),
        elapsed_ms: duration_ms,
    });

    // Extract Top 100 largest files sorted descending
    let mut raw_largest: Vec<(u64, String, String, Option<i64>)> = top_files_heap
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
                is_protected: !safety.allowed,
                protection_reason: safety.reason,
            }
        })
        .collect();

    let total_bytes = nodes[0].size;
    let index = ScanIndex {
        root_path: root_display.clone(),
        nodes,
        path_to_id,
        children_by_id,
    };

    let root_listing = get_children(&index, &root_display)?;

    let summary = ScanSummary {
        root_path: root_display,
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
                        is_protected: !safety.allowed,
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
}
