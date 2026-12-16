use crate::error::AppError;
use crate::safety::guard::normalize_windows_path;
use crate::scanner::ScanIndex;
use chrono::Utc;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, VecDeque};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

const MAX_SAVED_SNAPSHOTS: usize = 30;
const MAX_SNAPSHOT_FOLDERS: usize = 250;
const MAX_SNAPSHOT_DEPTH: usize = 3;
static SNAPSHOT_SEQ: AtomicU64 = AtomicU64::new(1);

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SnapshotFolderRecord {
    pub path: String,
    pub name: String,
    pub size_bytes: u64,
    pub file_count: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ScanSnapshot {
    pub id: String,
    pub created_at: String,
    pub root_path: String,
    pub total_bytes: u64,
    pub total_files: u64,
    pub total_dirs: u64,
    pub label: Option<String>,
    pub folders: Vec<SnapshotFolderRecord>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SnapshotSummary {
    pub id: String,
    pub created_at: String,
    pub root_path: String,
    pub total_bytes: u64,
    pub total_files: u64,
    pub total_dirs: u64,
    pub label: Option<String>,
    pub folder_count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FolderDeltaEntry {
    pub path: String,
    pub name: String,
    pub before_bytes: u64,
    pub after_bytes: u64,
    pub delta_bytes: i64,
    pub status: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SnapshotDiffResult {
    pub root_path: String,
    pub older_label: String,
    pub newer_label: String,
    pub older_total_bytes: u64,
    pub newer_total_bytes: u64,
    pub total_delta_bytes: i64,
    pub entries: Vec<FolderDeltaEntry>,
}

pub fn default_snapshots_path() -> Result<PathBuf, AppError> {
    let base = dirs::data_local_dir().ok_or_else(|| {
        AppError::Internal("Could not resolve local application data directory".to_string())
    })?;
    Ok(base.join("DiskGate").join("snapshots.json"))
}

pub fn build_snapshot_from_index(
    index: &ScanIndex,
    label: Option<String>,
) -> Result<ScanSnapshot, AppError> {
    let root_norm = normalize_windows_path(&index.root_path);
    let &root_id = index
        .path_to_id
        .get(&root_norm)
        .ok_or_else(|| AppError::NotFound("Scan root not found in scan index".to_string()))?;
    let root_node = &index.nodes[root_id];

    let mut folders: Vec<SnapshotFolderRecord> = Vec::new();
    let mut queue: VecDeque<(usize, usize)> = VecDeque::new();
    queue.push_back((root_id, 0));

    while let Some((nid, depth)) = queue.pop_front() {
        if depth >= MAX_SNAPSHOT_DEPTH {
            continue;
        }
        let Some(children) = index.children_by_id.get(&nid) else {
            continue;
        };
        for &cid in children {
            let Some(node) = index.nodes.get(cid) else {
                continue;
            };
            if !node.is_dir || node.path.is_empty() {
                continue;
            }
            folders.push(SnapshotFolderRecord {
                path: node.path.clone(),
                name: node.name.clone(),
                size_bytes: node.size,
                file_count: node.file_count,
            });
            queue.push_back((cid, depth + 1));
        }
    }

    folders.sort_by(|a, b| {
        b.size_bytes
            .cmp(&a.size_bytes)
            .then_with(|| a.path.cmp(&b.path))
    });
    folders.truncate(MAX_SNAPSHOT_FOLDERS);

    let mut total_dirs = 0u64;
    for node in &index.nodes {
        if node.is_dir && !node.path.is_empty() {
            total_dirs = total_dirs.saturating_add(1);
        }
    }

    let now = Utc::now();
    let seq = SNAPSHOT_SEQ.fetch_add(1, Ordering::Relaxed);
    let clean_label = label
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());

    Ok(ScanSnapshot {
        id: format!("snap-{}-{}", now.timestamp_millis(), seq),
        created_at: now.to_rfc3339(),
        root_path: index.root_path.clone(),
        total_bytes: root_node.size,
        total_files: root_node.file_count,
        total_dirs,
        label: clean_label,
        folders,
    })
}

fn to_summary(s: &ScanSnapshot) -> SnapshotSummary {
    SnapshotSummary {
        id: s.id.clone(),
        created_at: s.created_at.clone(),
        root_path: s.root_path.clone(),
        total_bytes: s.total_bytes,
        total_files: s.total_files,
        total_dirs: s.total_dirs,
        label: s.label.clone(),
        folder_count: s.folders.len(),
    }
}

pub(crate) fn load_snapshots_from(path: &Path) -> Result<Vec<ScanSnapshot>, AppError> {
    if !path.exists() {
        return Ok(Vec::new());
    }
    let text = fs::read_to_string(path)?;
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return Ok(Vec::new());
    }
    serde_json::from_str::<Vec<ScanSnapshot>>(trimmed)
        .map_err(|e| AppError::Serialization(format!("Invalid snapshots.json: {}", e)))
}

fn write_snapshots_to(path: &Path, snapshots: &[ScanSnapshot]) -> Result<(), AppError> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let json = serde_json::to_string_pretty(snapshots)?;
    fs::write(path, json)?;
    Ok(())
}

pub(crate) fn save_snapshot_to(
    path: &Path,
    snapshot: ScanSnapshot,
) -> Result<SnapshotSummary, AppError> {
    let mut existing = load_snapshots_from(path).unwrap_or_default();
    let summary = to_summary(&snapshot);
    existing.insert(0, snapshot);
    existing.truncate(MAX_SAVED_SNAPSHOTS);
    write_snapshots_to(path, &existing)?;
    Ok(summary)
}

pub(crate) fn list_snapshots_from(path: &Path) -> Result<Vec<SnapshotSummary>, AppError> {
    let list = load_snapshots_from(path)?;
    Ok(list.iter().map(to_summary).collect())
}

pub(crate) fn delete_snapshot_from(path: &Path, snapshot_id: &str) -> Result<bool, AppError> {
    let mut list = load_snapshots_from(path)?;
    let before = list.len();
    list.retain(|s| s.id != snapshot_id);
    if list.len() == before {
        return Ok(false);
    }
    write_snapshots_to(path, &list)?;
    Ok(true)
}

pub fn save_snapshot(snapshot: ScanSnapshot) -> Result<SnapshotSummary, AppError> {
    let path = default_snapshots_path()?;
    save_snapshot_to(&path, snapshot)
}

pub fn list_snapshots() -> Result<Vec<SnapshotSummary>, AppError> {
    let path = default_snapshots_path()?;
    list_snapshots_from(&path)
}

pub fn get_snapshot_by_id(snapshot_id: &str) -> Result<ScanSnapshot, AppError> {
    let path = default_snapshots_path()?;
    let list = load_snapshots_from(&path)?;
    list.into_iter()
        .find(|s| s.id == snapshot_id)
        .ok_or_else(|| AppError::NotFound(format!("Snapshot '{}' not found", snapshot_id)))
}

pub fn delete_snapshot(snapshot_id: &str) -> Result<bool, AppError> {
    let path = default_snapshots_path()?;
    delete_snapshot_from(&path, snapshot_id)
}

fn signed_byte_delta(before: u64, after: u64) -> i64 {
    let diff = after as i128 - before as i128;
    diff.clamp(i64::MIN as i128, i64::MAX as i128) as i64
}

fn display_snapshot_label(snap: &ScanSnapshot) -> String {
    if let Some(ref lbl) = snap.label {
        if !lbl.trim().is_empty() {
            return lbl.clone();
        }
    }
    snap.created_at.clone()
}

pub fn diff_snapshots(
    older: &ScanSnapshot,
    newer: &ScanSnapshot,
) -> Result<SnapshotDiffResult, AppError> {
    let older_root = normalize_windows_path(&older.root_path);
    let newer_root = normalize_windows_path(&newer.root_path);
    if older_root != newer_root {
        return Err(AppError::InvalidInput(format!(
            "Cannot compare snapshots with different roots ('{}' vs '{}')",
            older.root_path, newer.root_path
        )));
    }

    let mut older_map: HashMap<String, &SnapshotFolderRecord> = HashMap::new();
    for rec in &older.folders {
        let norm = normalize_windows_path(&rec.path);
        older_map.entry(norm).or_insert(rec);
    }

    let mut newer_map: HashMap<String, &SnapshotFolderRecord> = HashMap::new();
    for rec in &newer.folders {
        let norm = normalize_windows_path(&rec.path);
        newer_map.entry(norm).or_insert(rec);
    }

    let mut entries = Vec::new();
    for (norm, new_rec) in &newer_map {
        if let Some(old_rec) = older_map.get(norm) {
            if new_rec.size_bytes != old_rec.size_bytes {
                let delta = signed_byte_delta(old_rec.size_bytes, new_rec.size_bytes);
                let status = if delta > 0 { "grown" } else { "shrunk" };
                entries.push(FolderDeltaEntry {
                    path: new_rec.path.clone(),
                    name: new_rec.name.clone(),
                    before_bytes: old_rec.size_bytes,
                    after_bytes: new_rec.size_bytes,
                    delta_bytes: delta,
                    status: status.to_string(),
                });
            }
        } else if new_rec.size_bytes > 0 {
            entries.push(FolderDeltaEntry {
                path: new_rec.path.clone(),
                name: new_rec.name.clone(),
                before_bytes: 0,
                after_bytes: new_rec.size_bytes,
                delta_bytes: signed_byte_delta(0, new_rec.size_bytes),
                status: "new".to_string(),
            });
        }
    }

    for (norm, old_rec) in &older_map {
        if !newer_map.contains_key(norm) && old_rec.size_bytes > 0 {
            entries.push(FolderDeltaEntry {
                path: old_rec.path.clone(),
                name: old_rec.name.clone(),
                before_bytes: old_rec.size_bytes,
                after_bytes: 0,
                delta_bytes: signed_byte_delta(old_rec.size_bytes, 0),
                status: "removed".to_string(),
            });
        }
    }

    entries.sort_by(|a, b| {
        b.delta_bytes
            .unsigned_abs()
            .cmp(&a.delta_bytes.unsigned_abs())
            .then_with(|| a.path.cmp(&b.path))
    });
    entries.truncate(MAX_SNAPSHOT_FOLDERS);

    Ok(SnapshotDiffResult {
        root_path: newer.root_path.clone(),
        older_label: display_snapshot_label(older),
        newer_label: display_snapshot_label(newer),
        older_total_bytes: older.total_bytes,
        newer_total_bytes: newer.total_bytes,
        total_delta_bytes: signed_byte_delta(older.total_bytes, newer.total_bytes),
        entries,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    fn sample_snapshot(
        id: &str,
        label: Option<&str>,
        total_bytes: u64,
        folders: Vec<(&str, &str, u64)>,
    ) -> ScanSnapshot {
        ScanSnapshot {
            id: id.to_string(),
            created_at: "2026-12-16T00:00:00Z".to_string(),
            root_path: r"C:\Work".to_string(),
            total_bytes,
            total_files: 100,
            total_dirs: 10,
            label: label.map(str::to_string),
            folders: folders
                .into_iter()
                .map(|(path, name, size_bytes)| SnapshotFolderRecord {
                    path: path.to_string(),
                    name: name.to_string(),
                    size_bytes,
                    file_count: 10,
                })
                .collect(),
        }
    }

    #[test]
    fn saves_lists_diffs_and_deletes_snapshots() {
        let tmp = TempDir::new().unwrap();
        let store = tmp.path().join("snapshots.json");

        let s1 = sample_snapshot(
            "snap-1",
            Some("Baseline"),
            1_000,
            vec![
                (r"C:\Work\Alpha", "Alpha", 400),
                (r"C:\Work\Beta", "Beta", 400),
                (r"C:\Work\Gone", "Gone", 200),
            ],
        );
        let s2 = sample_snapshot(
            "snap-2",
            Some("After Build"),
            1_550,
            vec![
                (r"C:\Work\Alpha", "Alpha", 950),
                (r"C:\Work\Beta", "Beta", 250),
                (r"C:\Work\Added", "Added", 350),
            ],
        );

        save_snapshot_to(&store, s1.clone()).unwrap();
        save_snapshot_to(&store, s2.clone()).unwrap();

        let listed = list_snapshots_from(&store).unwrap();
        assert_eq!(listed.len(), 2);
        assert_eq!(listed[0].id, "snap-2");
        assert_eq!(listed[1].id, "snap-1");

        let diff = diff_snapshots(&s1, &s2).unwrap();
        assert_eq!(diff.total_delta_bytes, 550);
        assert_eq!(diff.entries.len(), 4);

        let by_name: HashMap<&str, &FolderDeltaEntry> = diff
            .entries
            .iter()
            .map(|e| (e.name.as_str(), e))
            .collect();
        assert_eq!(by_name["Alpha"].status, "grown");
        assert_eq!(by_name["Alpha"].delta_bytes, 550);
        assert_eq!(by_name["Added"].status, "new");
        assert_eq!(by_name["Added"].delta_bytes, 350);
        assert_eq!(by_name["Gone"].status, "removed");
        assert_eq!(by_name["Gone"].delta_bytes, -200);
        assert_eq!(by_name["Beta"].status, "shrunk");
        assert_eq!(by_name["Beta"].delta_bytes, -150);

        assert!(delete_snapshot_from(&store, "snap-1").unwrap());
        assert!(!delete_snapshot_from(&store, "snap-1").unwrap());
        assert_eq!(list_snapshots_from(&store).unwrap().len(), 1);
    }
}
