use crate::error::AppError;
use crate::safety::guard::{normalize_windows_path, preview_path_status, strip_verbatim_prefix};
use crate::scanner::ScanIndex;
use jwalk::WalkDir;
use rayon::prelude::*;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs::File;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Instant, SystemTime, UNIX_EPOCH};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ExtensionStat {
    pub extension: String,
    pub total_bytes: u64,
    pub file_count: u64,
    pub percent: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AgeBucketStat {
    pub label: String,
    pub total_bytes: u64,
    pub file_count: u64,
    pub percent: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TreemapNode {
    pub name: String,
    pub path: String,
    pub size: u64,
    pub is_dir: bool,
    pub percent: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ScanAnalytics {
    pub root_path: String,
    pub current_path: String,
    pub total_bytes: u64,
    pub extensions: Vec<ExtensionStat>,
    pub age_buckets: Vec<AgeBucketStat>,
    pub treemap: Vec<TreemapNode>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DuplicateFileEntry {
    pub path: String,
    pub name: String,
    pub modified_at: Option<i64>,
    pub is_protected: bool,
    pub is_git_repo: bool,
    pub protection_reason: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DuplicateGroup {
    pub hash: String,
    pub file_size: u64,
    pub wasted_bytes: u64,
    pub files: Vec<DuplicateFileEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DuplicateScanResult {
    pub root_path: String,
    pub min_size_bytes: u64,
    pub files_examined: u64,
    pub bytes_hashed: u64,
    pub total_wasted_bytes: u64,
    pub duration_ms: u64,
    pub groups: Vec<DuplicateGroup>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DuplicateProgress {
    pub stage: String,
    pub files_examined: u64,
    pub candidates_hashed: u64,
    pub total_candidates: u64,
    pub bytes_hashed: u64,
    pub elapsed_ms: u64,
}

#[derive(Default)]
pub struct DuplicateScannerState {
    pub cancel_flag: Arc<AtomicBool>,
    pub is_scanning: Arc<AtomicBool>,
}

pub fn get_treemap_for_path(
    index: &ScanIndex,
    target_path: &str,
) -> Result<(String, u64, Vec<TreemapNode>), AppError> {
    let norm = normalize_windows_path(target_path);
    let &node_id = index
        .path_to_id
        .get(&norm)
        .ok_or_else(|| AppError::NotFound(format!("Path '{}' not found in scan index", target_path)))?;

    let parent_node = &index.nodes[node_id];
    let parent_size = parent_node.size;

    let mut children: Vec<&crate::scanner::FileNode> = index
        .children_by_id
        .get(&node_id)
        .map(|ids| ids.iter().map(|&id| &index.nodes[id]).collect())
        .unwrap_or_default();

    children.sort_by_key(|a| std::cmp::Reverse(a.size));

    let mut treemap = Vec::new();
    let mut other_bytes = 0u64;

    for (idx, child) in children.into_iter().enumerate() {
        if child.size == 0 {
            continue;
        }
        if idx < 30 {
            let pct = if parent_size > 0 {
                (child.size as f64 / parent_size as f64) * 100.0
            } else {
                0.0
            };
            treemap.push(TreemapNode {
                name: child.name.clone(),
                path: child.path.clone(),
                size: child.size,
                is_dir: child.is_dir,
                percent: pct,
            });
        } else {
            other_bytes = other_bytes.saturating_add(child.size);
        }
    }

    if other_bytes > 0 {
        let pct = if parent_size > 0 {
            (other_bytes as f64 / parent_size as f64) * 100.0
        } else {
            0.0
        };
        treemap.push(TreemapNode {
            name: "Other (smaller items)".to_string(),
            path: parent_node.path.clone(),
            size: other_bytes,
            is_dir: false,
            percent: pct,
        });
    }

    Ok((parent_node.path.clone(), parent_size, treemap))
}

pub fn analyze_scan_index(
    index: &ScanIndex,
    target_path: Option<&str>,
) -> Result<ScanAnalytics, AppError> {
    let total_bytes = index.nodes.first().map(|n| n.size).unwrap_or(0);
    let now_secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);

    let mut ext_map: HashMap<String, (u64, u64)> = HashMap::new();
    let mut bucket_totals: [(u64, u64); 6] = [(0, 0); 6];
    let bucket_labels = [
        "< 7 days",
        "7–30 days",
        "30–90 days",
        "90–365 days",
        "> 1 year",
        "Unknown",
    ];

    for node in &index.nodes {
        if node.is_dir {
            continue;
        }

        let ext = Path::new(&node.name)
            .extension()
            .and_then(|e| e.to_str())
            .map(|e| format!(".{}", e.to_ascii_lowercase()))
            .unwrap_or_else(|| "(no ext)".to_string());

        let entry = ext_map.entry(ext).or_insert((0, 0));
        entry.0 = entry.0.saturating_add(node.size);
        entry.1 = entry.1.saturating_add(1);

        let bucket_idx = match node.modified_at {
            Some(mtime) if now_secs >= mtime => {
                let age_days = (now_secs - mtime) / 86_400;
                if age_days < 7 {
                    0
                } else if age_days < 30 {
                    1
                } else if age_days < 90 {
                    2
                } else if age_days < 365 {
                    3
                } else {
                    4
                }
            }
            Some(_) => 0,
            None => 5,
        };
        bucket_totals[bucket_idx].0 = bucket_totals[bucket_idx].0.saturating_add(node.size);
        bucket_totals[bucket_idx].1 = bucket_totals[bucket_idx].1.saturating_add(1);
    }

    let mut ext_vec: Vec<(String, u64, u64)> = ext_map
        .into_iter()
        .map(|(ext, (bytes, count))| (ext, bytes, count))
        .collect();
    ext_vec.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));

    let mut extensions = Vec::new();
    let mut other_ext_bytes = 0u64;
    let mut other_ext_count = 0u64;

    for (idx, (ext, bytes, count)) in ext_vec.into_iter().enumerate() {
        if idx < 15 {
            let pct = if total_bytes > 0 {
                (bytes as f64 / total_bytes as f64) * 100.0
            } else {
                0.0
            };
            extensions.push(ExtensionStat {
                extension: ext,
                total_bytes: bytes,
                file_count: count,
                percent: pct,
            });
        } else {
            other_ext_bytes = other_ext_bytes.saturating_add(bytes);
            other_ext_count = other_ext_count.saturating_add(count);
        }
    }

    if other_ext_bytes > 0 || other_ext_count > 0 {
        let pct = if total_bytes > 0 {
            (other_ext_bytes as f64 / total_bytes as f64) * 100.0
        } else {
            0.0
        };
        extensions.push(ExtensionStat {
            extension: "Other".to_string(),
            total_bytes: other_ext_bytes,
            file_count: other_ext_count,
            percent: pct,
        });
    }

    let age_buckets = bucket_labels
        .iter()
        .enumerate()
        .map(|(i, &label)| {
            let (bytes, count) = bucket_totals[i];
            let pct = if total_bytes > 0 {
                (bytes as f64 / total_bytes as f64) * 100.0
            } else {
                0.0
            };
            AgeBucketStat {
                label: label.to_string(),
                total_bytes: bytes,
                file_count: count,
                percent: pct,
            }
        })
        .collect();

    let treemap_target = target_path.unwrap_or(&index.root_path);
    let (current_path, _, treemap) = get_treemap_for_path(index, treemap_target)?;

    Ok(ScanAnalytics {
        root_path: index.root_path.clone(),
        current_path,
        total_bytes,
        extensions,
        age_buckets,
        treemap,
    })
}

#[derive(Clone)]
struct CandidateFile {
    path: PathBuf,
    display_path: String,
    name: String,
    size: u64,
    modified_at: Option<i64>,
}

fn hash_prefix_16kb(path: &Path) -> Option<[u8; 32]> {
    let mut file = File::open(path).ok()?;
    let mut buf = [0u8; 16 * 1024];
    let n = file.read(&mut buf).ok()?;
    Some(*blake3::hash(&buf[..n]).as_bytes())
}

fn hash_full_file(path: &Path, cancel_flag: &AtomicBool, bytes_hashed: &AtomicU64) -> Option<String> {
    let mut file = File::open(path).ok()?;
    let mut hasher = blake3::Hasher::new();
    let mut buf = [0u8; 64 * 1024];

    loop {
        if cancel_flag.load(Ordering::Relaxed) {
            return None;
        }
        let n = file.read(&mut buf).ok()?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
        bytes_hashed.fetch_add(n as u64, Ordering::Relaxed);
    }

    Some(hasher.finalize().to_hex().to_string())
}

pub fn find_duplicates_in_dir(
    root: &Path,
    min_size_bytes: u64,
    cancel_flag: &AtomicBool,
) -> Result<DuplicateScanResult, AppError> {
    find_duplicates_with_progress(root, min_size_bytes, cancel_flag, |_| {})
}

pub fn find_duplicates_with_progress<F>(
    root: &Path,
    min_size_bytes: u64,
    cancel_flag: &AtomicBool,
    mut on_progress: F,
) -> Result<DuplicateScanResult, AppError>
where
    F: FnMut(DuplicateProgress),
{
    if !root.exists() {
        return Err(AppError::NotFound(root.display().to_string()));
    }
    if !root.is_dir() {
        return Err(AppError::InvalidInput(format!(
            "Duplicate scan target '{}' is not a directory",
            root.display()
        )));
    }

    let started = Instant::now();
    let mut last_emit = Instant::now();
    let root_display = strip_verbatim_prefix(&root.to_string_lossy());
    let mut files_examined = 0u64;
    let mut by_size: HashMap<u64, Vec<CandidateFile>> = HashMap::new();

    on_progress(DuplicateProgress {
        stage: "Scanning files & grouping by size".to_string(),
        files_examined: 0,
        candidates_hashed: 0,
        total_candidates: 0,
        bytes_hashed: 0,
        elapsed_ms: 0,
    });

    // Pass 1: Walk directory and group by exact byte size
    for (idx, entry_res) in WalkDir::new(root)
        .follow_links(false)
        .skip_hidden(false)
        .parallelism(jwalk::Parallelism::RayonNewPool(0))
        .into_iter()
        .enumerate()
    {
        if idx % 256 == 0 && cancel_flag.load(Ordering::Relaxed) {
            return Err(AppError::ScanCancelled);
        }
        let Ok(entry) = entry_res else {
            continue;
        };
        if entry.file_type().is_dir() {
            continue;
        }
        let Ok(meta) = entry.metadata() else {
            continue;
        };
        files_examined = files_examined.saturating_add(1);
        let size = meta.len();
        if size == 0 || size < min_size_bytes {
            continue;
        }

        let path = entry.path();
        let display_path = strip_verbatim_prefix(&path.to_string_lossy());
        let name = entry.file_name().to_string_lossy().to_string();
        let modified_at = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_secs() as i64);

        by_size.entry(size).or_default().push(CandidateFile {
            path,
            display_path,
            name,
            size,
            modified_at,
        });

        if last_emit.elapsed().as_millis() >= 100 {
            on_progress(DuplicateProgress {
                stage: "Scanning files & grouping by size".to_string(),
                files_examined,
                candidates_hashed: 0,
                total_candidates: 0,
                bytes_hashed: 0,
                elapsed_ms: started.elapsed().as_millis() as u64,
            });
            last_emit = Instant::now();
        }
    }

    if cancel_flag.load(Ordering::Relaxed) {
        return Err(AppError::ScanCancelled);
    }

    let size_collisions: Vec<CandidateFile> = by_size
        .into_values()
        .filter(|group| group.len() > 1)
        .flatten()
        .collect();

    let prefix_total = size_collisions.len() as u64;
    on_progress(DuplicateProgress {
        stage: "Hashing 16 KB prefixes (BLAKE3)".to_string(),
        files_examined,
        candidates_hashed: 0,
        total_candidates: prefix_total,
        bytes_hashed: 0,
        elapsed_ms: started.elapsed().as_millis() as u64,
    });

    // Pass 2a: Hash first 16 KB of size-colliding files in parallel
    type PrefixHashEntry = ((u64, [u8; 32]), CandidateFile);
    let prefix_done = AtomicU64::new(0);
    let prefix_results: Vec<Option<PrefixHashEntry>> = size_collisions
        .into_par_iter()
        .map(|cand| {
            if cancel_flag.load(Ordering::Relaxed) {
                return None;
            }
            let prefix = hash_prefix_16kb(&cand.path)?;
            prefix_done.fetch_add(1, Ordering::Relaxed);
            Some(((cand.size, prefix), cand))
        })
        .collect();

    if cancel_flag.load(Ordering::Relaxed) {
        return Err(AppError::ScanCancelled);
    }

    let mut by_prefix: HashMap<(u64, [u8; 32]), Vec<CandidateFile>> = HashMap::new();
    for item in prefix_results.into_iter().flatten() {
        by_prefix.entry(item.0).or_default().push(item.1);
    }

    let full_hash_candidates: Vec<CandidateFile> = by_prefix
        .into_values()
        .filter(|group| group.len() > 1)
        .flatten()
        .collect();

    let full_total = full_hash_candidates.len() as u64;
    on_progress(DuplicateProgress {
        stage: "Full BLAKE3 content verification".to_string(),
        files_examined,
        candidates_hashed: prefix_done.load(Ordering::Relaxed),
        total_candidates: full_total,
        bytes_hashed: 0,
        elapsed_ms: started.elapsed().as_millis() as u64,
    });

    // Pass 2b: Stream-hash full files with blake3 in parallel
    let bytes_hashed = AtomicU64::new(0);
    let full_done = AtomicU64::new(0);
    let full_results: Vec<Option<((u64, String), CandidateFile)>> = full_hash_candidates
        .into_par_iter()
        .map(|cand| {
            if cancel_flag.load(Ordering::Relaxed) {
                return None;
            }
            let full_hex = hash_full_file(&cand.path, cancel_flag, &bytes_hashed)?;
            full_done.fetch_add(1, Ordering::Relaxed);
            Some(((cand.size, full_hex), cand))
        })
        .collect();

    if cancel_flag.load(Ordering::Relaxed) {
        return Err(AppError::ScanCancelled);
    }

    let hashed_total = bytes_hashed.load(Ordering::Relaxed);
    on_progress(DuplicateProgress {
        stage: "Finalizing duplicate groups".to_string(),
        files_examined,
        candidates_hashed: full_done.load(Ordering::Relaxed),
        total_candidates: full_total,
        bytes_hashed: hashed_total,
        elapsed_ms: started.elapsed().as_millis() as u64,
    });

    let mut by_full_hash: HashMap<(u64, String), Vec<CandidateFile>> = HashMap::new();
    for item in full_results.into_iter().flatten() {
        by_full_hash.entry(item.0).or_default().push(item.1);
    }

    let mut groups: Vec<DuplicateGroup> = by_full_hash
        .into_iter()
        .filter(|(_, files)| files.len() > 1)
        .map(|((file_size, hash), mut files)| {
            files.sort_by(|a, b| a.display_path.cmp(&b.display_path));
            let wasted_bytes = file_size.saturating_mul((files.len() as u64).saturating_sub(1));
            let entries = files
                .into_iter()
                .map(|f| {
                    let safety = preview_path_status(Path::new(&f.display_path));
                    DuplicateFileEntry {
                        path: f.display_path,
                        name: f.name,
                        modified_at: f.modified_at,
                        is_protected: !safety.allowed && !safety.is_git_repo,
                        is_git_repo: safety.is_git_repo,
                        protection_reason: safety.reason,
                    }
                })
                .collect();
            DuplicateGroup {
                hash,
                file_size,
                wasted_bytes,
                files: entries,
            }
        })
        .collect();

    groups.sort_by(|a, b| {
        b.wasted_bytes
            .cmp(&a.wasted_bytes)
            .then_with(|| a.hash.cmp(&b.hash))
    });

    let total_wasted_bytes = groups
        .iter()
        .fold(0u64, |acc, g| acc.saturating_add(g.wasted_bytes));

    Ok(DuplicateScanResult {
        root_path: root_display,
        min_size_bytes,
        files_examined,
        bytes_hashed: bytes_hashed.load(Ordering::Relaxed),
        total_wasted_bytes,
        duration_ms: started.elapsed().as_millis() as u64,
        groups,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::scanner::scan_directory;
    use std::fs;
    use tempfile::TempDir;

    #[test]
    fn finds_exact_duplicates_and_excludes_same_size_different_content() {
        let tmp = TempDir::new().unwrap();
        let sub = tmp.path().join("sub");
        fs::create_dir_all(&sub).unwrap();

        let payload_a = vec![b'A'; 4096];
        let payload_b = vec![b'B'; 4096]; // same size, different content
        let small = vec![b'C'; 32]; // below min_size_bytes

        fs::write(tmp.path().join("dup1.bin"), &payload_a).unwrap();
        fs::write(sub.join("dup2.bin"), &payload_a).unwrap();
        fs::write(tmp.path().join("diff_same_size.bin"), &payload_b).unwrap();
        fs::write(tmp.path().join("tiny1.bin"), &small).unwrap();
        fs::write(sub.join("tiny2.bin"), &small).unwrap();

        let cancel = AtomicBool::new(false);
        let result = find_duplicates_in_dir(tmp.path(), 1024, &cancel).unwrap();

        assert_eq!(result.groups.len(), 1);
        assert_eq!(result.groups[0].file_size, 4096);
        assert_eq!(result.groups[0].wasted_bytes, 4096);
        assert_eq!(result.groups[0].files.len(), 2);
        assert_eq!(result.total_wasted_bytes, 4096);
    }

    #[test]
    fn duplicate_scan_respects_cancellation_flag() {
        let tmp = TempDir::new().unwrap();
        fs::write(tmp.path().join("a.bin"), vec![1u8; 2048]).unwrap();
        let cancel = AtomicBool::new(true);
        let res = find_duplicates_in_dir(tmp.path(), 1, &cancel);
        assert!(matches!(res, Err(AppError::ScanCancelled)));
    }

    #[test]
    fn analyzes_scan_index_extensions_ages_and_treemap() {
        let tmp = TempDir::new().unwrap();
        let docs = tmp.path().join("docs");
        fs::create_dir_all(&docs).unwrap();
        fs::write(docs.join("report.pdf"), vec![0u8; 600]).unwrap();
        fs::write(tmp.path().join("archive.zip"), vec![1u8; 400]).unwrap();

        let cancel = AtomicBool::new(false);
        let (_, index) = scan_directory(tmp.path(), &cancel, |_| {}).unwrap();
        let analytics = analyze_scan_index(&index, None).unwrap();

        assert_eq!(analytics.total_bytes, 1000);
        assert_eq!(analytics.treemap.len(), 2);
        assert_eq!(analytics.treemap[0].name, "docs");
        assert_eq!(analytics.treemap[0].size, 600);
        assert_eq!(analytics.extensions[0].extension, ".pdf");
        assert_eq!(analytics.extensions[0].total_bytes, 600);
    }

    #[test]
    fn duplicate_scan_emits_progress_stages() {
        let tmp = TempDir::new().unwrap();
        let data = vec![7u8; 2048];
        fs::write(tmp.path().join("x.bin"), &data).unwrap();
        fs::write(tmp.path().join("y.bin"), &data).unwrap();

        let cancel = AtomicBool::new(false);
        let mut stages = Vec::new();
        let res = find_duplicates_with_progress(tmp.path(), 512, &cancel, |p| {
            stages.push(p.stage);
        })
        .unwrap();

        assert_eq!(res.groups.len(), 1);
        assert!(stages.len() >= 3);
    }
}
