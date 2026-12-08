use crate::analyzer::{DuplicateFileEntry, DuplicateProgress};
use crate::error::AppError;
use crate::safety::guard::{normalize_windows_path, preview_path_status, strip_verbatim_prefix};
use crate::scanner::list_drives;
use jwalk::WalkDir;
use rayon::prelude::*;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::fs::File;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::{Instant, UNIX_EPOCH};

const MAX_GROUPS_RETURNED: usize = 300;
const MAX_TEXT_FILE_BYTES: u64 = 10 * 1024 * 1024;
const TEXT_SAMPLE_BYTES: usize = 128 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SimilarFileEntry {
    pub path: String,
    pub name: String,
    pub size: u64,
    pub modified_at: Option<i64>,
    pub similarity_percent: u8,
    pub detail: Option<String>,
    pub is_protected: bool,
    pub is_git_repo: bool,
    pub protection_reason: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SimilarGroup {
    pub id: String,
    pub mode: String,
    pub reason: String,
    pub avg_similarity: u8,
    pub potential_savings_bytes: u64,
    pub files: Vec<SimilarFileEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SimilarScanResult {
    pub roots: Vec<String>,
    pub mode: String,
    pub min_size_bytes: u64,
    pub similarity_threshold: u8,
    pub files_examined: u64,
    pub candidates_analyzed: u64,
    pub total_savings_bytes: u64,
    pub duration_ms: u64,
    pub groups: Vec<SimilarGroup>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SimilarScanOptions {
    pub paths: Vec<String>,
    pub mode: String,
    pub min_size_bytes: u64,
    #[serde(default = "default_similarity_threshold")]
    pub similarity_threshold: u8,
    #[serde(default = "default_skip_system_dirs")]
    pub skip_system_dirs: bool,
}

fn default_similarity_threshold() -> u8 {
    90
}

fn default_skip_system_dirs() -> bool {
    true
}

#[derive(Clone)]
pub(crate) struct WalkedFile {
    pub path: PathBuf,
    pub display_path: String,
    pub name: String,
    pub size: u64,
    pub modified_at: Option<i64>,
}

const PRUNED_DIR_NAMES: &[&str] = &[
    "windows",
    "program files",
    "program files (x86)",
    "programdata",
    "$recycle.bin",
    "system volume information",
    "recovery",
    "winsxs",
    "msocache",
    "config.msi",
    "perflogs",
    "windowsapps",
    "node_modules",
    ".git",
    ".venv",
    "venv",
    "__pycache__",
    "target",
    ".cargo",
    ".npm",
    ".pnpm-store",
    ".gradle",
    ".m2",
    "site-packages",
];

const PRUNED_PATH_SUBSTRINGS: &[&str] = &[
    r"\appdata\local\temp",
    r"\appdata\local\packages",
    r"\appdata\local\microsoft\edge\user data",
    r"\appdata\local\google\chrome\user data",
    r"\appdata\local\mozilla\firefox\profiles",
];

pub(crate) fn should_prune_dir(path: &Path, name: &str) -> bool {
    let name_lower = name.to_ascii_lowercase();
    if PRUNED_DIR_NAMES.contains(&name_lower.as_str()) {
        return true;
    }
    let full_lower = strip_verbatim_prefix(&path.to_string_lossy())
        .replace('/', r"\")
        .to_ascii_lowercase();
    PRUNED_PATH_SUBSTRINGS
        .iter()
        .any(|sub| full_lower.contains(sub))
}

pub fn resolve_scan_roots(raw_paths: &[String]) -> Result<Vec<PathBuf>, AppError> {
    let mut expanded = Vec::new();
    let mut seen = HashSet::new();

    for raw in raw_paths {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        if trimmed == "__ALL_DRIVES__" {
            let drives = list_drives();
            let mut chosen: Vec<String> = drives
                .iter()
                .filter(|d| !d.is_removable)
                .map(|d| d.mount_point.clone())
                .collect();
            if chosen.is_empty() {
                chosen = drives.into_iter().map(|d| d.mount_point).collect();
            }
            for mp in chosen {
                let norm = normalize_windows_path(&mp);
                if seen.insert(norm) {
                    expanded.push(PathBuf::from(mp));
                }
            }
        } else {
            let p = PathBuf::from(trimmed);
            if !p.exists() {
                return Err(AppError::NotFound(trimmed.to_string()));
            }
            if !p.is_dir() {
                return Err(AppError::InvalidInput(format!(
                    "Scan target '{}' is not a directory",
                    trimmed
                )));
            }
            let norm = normalize_windows_path(&p.to_string_lossy());
            if seen.insert(norm) {
                expanded.push(p);
            }
        }
    }

    if expanded.is_empty() {
        return Err(AppError::InvalidInput(
            "Select at least one valid folder or drive to scan".to_string(),
        ));
    }

    Ok(expanded)
}

pub(crate) struct WalkConfig<'a> {
    pub min_size_bytes: u64,
    pub max_size_bytes: Option<u64>,
    pub skip_system_dirs: bool,
    pub stage_label: &'a str,
    pub started: Instant,
}

pub(crate) fn walk_candidate_files<P, F>(
    roots: &[PathBuf],
    cfg: &WalkConfig<'_>,
    cancel_flag: &AtomicBool,
    mut file_filter: P,
    mut on_progress: F,
) -> Result<(Vec<WalkedFile>, u64), AppError>
where
    P: FnMut(&str) -> bool,
    F: FnMut(DuplicateProgress),
{
    let mut files_examined = 0u64;
    let mut collected = Vec::new();
    let mut last_emit = Instant::now();

    on_progress(DuplicateProgress {
        stage: cfg.stage_label.to_string(),
        files_examined: 0,
        candidates_hashed: 0,
        total_candidates: 0,
        bytes_hashed: 0,
        elapsed_ms: cfg.started.elapsed().as_millis() as u64,
    });

    for root in roots {
        if cancel_flag.load(Ordering::Relaxed) {
            return Err(AppError::ScanCancelled);
        }
        let root_norm = normalize_windows_path(&root.to_string_lossy());
        let threads = std::thread::available_parallelism()
            .map(|n| n.get().clamp(2, 4))
            .unwrap_or(4);
        let mut walker = WalkDir::new(root)
            .follow_links(false)
            .skip_hidden(false)
            .parallelism(jwalk::Parallelism::RayonNewPool(threads));

        if cfg.skip_system_dirs {
            let root_norm_owned = root_norm.clone();
            walker = walker.process_read_dir(move |_depth, dir_path, _state, children| {
                let dir_norm = normalize_windows_path(&dir_path.to_string_lossy());
                children.retain(|res| {
                    let Ok(entry) = res else {
                        return false;
                    };
                    if entry.file_type().is_dir() {
                        let name = entry.file_name().to_string_lossy();
                        let child_path = entry.path();
                        let child_norm = normalize_windows_path(&child_path.to_string_lossy());
                        // Never prune the explicitly chosen scan root itself
                        if child_norm != root_norm_owned && should_prune_dir(&child_path, &name) {
                            return false;
                        }
                    }
                    let _ = &dir_norm;
                    true
                });
            });
        }

        for (idx, entry_res) in walker.into_iter().enumerate() {
            if idx % 256 == 0 && cancel_flag.load(Ordering::Relaxed) {
                return Err(AppError::ScanCancelled);
            }
            let Ok(entry) = entry_res else {
                continue;
            };
            if entry.file_type().is_dir() {
                continue;
            }
            files_examined = files_examined.saturating_add(1);

            let name = entry.file_name().to_string_lossy().to_string();
            if !file_filter(&name) {
                if last_emit.elapsed().as_millis() >= 100 {
                    on_progress(DuplicateProgress {
                        stage: cfg.stage_label.to_string(),
                        files_examined,
                        candidates_hashed: collected.len() as u64,
                        total_candidates: 0,
                        bytes_hashed: 0,
                        elapsed_ms: cfg.started.elapsed().as_millis() as u64,
                    });
                    last_emit = Instant::now();
                }
                continue;
            }

            let Ok(meta) = entry.metadata() else {
                continue;
            };
            let size = meta.len();
            if size == 0 || size < cfg.min_size_bytes {
                continue;
            }
            if let Some(max_sz) = cfg.max_size_bytes {
                if size > max_sz {
                    continue;
                }
            }

            let path = entry.path();
            let display_path = strip_verbatim_prefix(&path.to_string_lossy());
            let modified_at = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_secs() as i64);

            collected.push(WalkedFile {
                path,
                display_path,
                name,
                size,
                modified_at,
            });

            if last_emit.elapsed().as_millis() >= 100 {
                on_progress(DuplicateProgress {
                    stage: cfg.stage_label.to_string(),
                    files_examined,
                    candidates_hashed: collected.len() as u64,
                    total_candidates: 0,
                    bytes_hashed: 0,
                    elapsed_ms: cfg.started.elapsed().as_millis() as u64,
                });
                last_emit = Instant::now();
            }
        }
    }

    Ok((collected, files_examined))
}

fn to_duplicate_file_entry(f: &WalkedFile) -> DuplicateFileEntry {
    let safety = preview_path_status(Path::new(&f.display_path));
    DuplicateFileEntry {
        path: f.display_path.clone(),
        name: f.name.clone(),
        modified_at: f.modified_at,
        is_protected: !safety.allowed && !safety.is_git_repo,
        is_git_repo: safety.is_git_repo,
        protection_reason: safety.reason,
    }
}

pub(crate) fn group_exact_file_ref(f: &WalkedFile) -> DuplicateFileEntry {
    to_duplicate_file_entry(f)
}

fn to_similar_entry(
    file: &WalkedFile,
    similarity_percent: u8,
    detail: Option<String>,
) -> SimilarFileEntry {
    let safety = preview_path_status(Path::new(&file.display_path));
    SimilarFileEntry {
        path: file.display_path.clone(),
        name: file.name.clone(),
        size: file.size,
        modified_at: file.modified_at,
        similarity_percent,
        detail,
        is_protected: !safety.allowed && !safety.is_git_repo,
        is_git_repo: safety.is_git_repo,
        protection_reason: safety.reason,
    }
}

pub(crate) fn threshold_to_max_hamming(threshold: u8) -> u32 {
    let clamped = threshold.clamp(75, 99);
    let max_d = ((100u32 - clamped as u32) * 64) / 100;
    max_d.clamp(1, 10)
}

fn hamming_to_similarity(dist: u32) -> u8 {
    let pct = 100u32.saturating_sub((dist * 100) / 64);
    pct.min(100) as u8
}

// 11 disjoint bands covering all 64 bits: guarantees 100% recall up to Hamming distance 10
const BIT_BANDS: [(u32, u64); 11] = [
    (0, 0x3F),
    (6, 0x3F),
    (12, 0x3F),
    (18, 0x3F),
    (24, 0x3F),
    (30, 0x3F),
    (36, 0x3F),
    (42, 0x3F),
    (48, 0x3F),
    (54, 0x1F),
    (59, 0x1F),
];

#[derive(Clone)]
pub(crate) struct HashedCandidate<M> {
    pub file: WalkedFile,
    pub hash: u64,
    pub priority: u64,
    pub detail: Option<String>,
    pub meta: M,
}

/// Clusters 64-bit hashes within `max_dist` Hamming distance using multi-band pigeonhole bucketing.
pub(crate) fn cluster_64bit_hashes<M, C>(
    mut candidates: Vec<HashedCandidate<M>>,
    max_dist: u32,
    compat: C,
) -> Vec<Vec<(usize, u8, HashedCandidate<M>)>>
where
    C: Fn(&HashedCandidate<M>, &HashedCandidate<M>) -> bool,
{
    candidates.sort_by(|a, b| {
        b.priority
            .cmp(&a.priority)
            .then_with(|| a.file.display_path.cmp(&b.file.display_path))
    });

    let mut band_tables: Vec<HashMap<u16, Vec<usize>>> =
        vec![HashMap::new(); BIT_BANDS.len()];
    for (idx, item) in candidates.iter().enumerate() {
        for (band_idx, &(shift, mask)) in BIT_BANDS.iter().enumerate() {
            let key = ((item.hash >> shift) & mask) as u16;
            band_tables[band_idx].entry(key).or_default().push(idx);
        }
    }

    let mut assigned = vec![false; candidates.len()];
    let mut raw_clusters: Vec<Vec<(usize, u8)>> = Vec::new();
    let mut seen_peers = HashSet::new();

    for i in 0..candidates.len() {
        if assigned[i] {
            continue;
        }
        seen_peers.clear();
        for (band_idx, &(shift, mask)) in BIT_BANDS.iter().enumerate() {
            let key = ((candidates[i].hash >> shift) & mask) as u16;
            if let Some(bucket) = band_tables[band_idx].get(&key) {
                for &j in bucket {
                    if j != i && !assigned[j] {
                        seen_peers.insert(j);
                    }
                }
            }
        }

        let mut matches: Vec<(usize, u8)> = Vec::new();
        for &j in &seen_peers {
            let dist = (candidates[i].hash ^ candidates[j].hash).count_ones();
            if dist <= max_dist && compat(&candidates[i], &candidates[j]) {
                matches.push((j, hamming_to_similarity(dist)));
            }
        }

        if !matches.is_empty() {
            assigned[i] = true;
            matches.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
            for &(j, _) in &matches {
                assigned[j] = true;
            }
            let mut cluster = Vec::with_capacity(1 + matches.len());
            cluster.push((i, 100));
            cluster.extend(matches);
            raw_clusters.push(cluster);
        }
    }

    let mut wrapped: Vec<Option<HashedCandidate<M>>> = candidates.into_iter().map(Some).collect();
    raw_clusters
        .into_iter()
        .map(|cluster| {
            cluster
                .into_iter()
                .filter_map(|(idx, sim)| wrapped[idx].take().map(|c| (idx, sim, c)))
                .collect()
        })
        .filter(|c: &Vec<_>| c.len() > 1)
        .collect()
}

// --- Image Perceptual Hash (dHash) via Windows Imaging Component (WIC) ---

fn is_image_file(name: &str) -> bool {
    let Some(ext) = Path::new(name).extension().and_then(|e| e.to_str()) else {
        return false;
    };
    matches!(
        ext.to_ascii_lowercase().as_str(),
        "jpg" | "jpeg" | "png" | "webp" | "bmp" | "gif" | "tif" | "tiff" | "ico" | "heic" | "heif"
    )
}

#[cfg(windows)]
mod wic_dhash {
    use std::cell::RefCell;
    use std::os::windows::ffi::OsStrExt;
    use std::path::Path;
    use windows::core::PCWSTR;
    use windows::Win32::Foundation::{GENERIC_READ, S_FALSE, S_OK};
    use windows::Win32::Graphics::Imaging::{
        CLSID_WICImagingFactory, GUID_WICPixelFormat8bppGray, IWICImagingFactory, IWICPalette,
        WICBitmapDitherTypeNone, WICBitmapInterpolationModeFant, WICBitmapPaletteTypeMedianCut,
        WICDecodeMetadataCacheOnDemand,
    };
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_INPROC_SERVER,
        COINIT_MULTITHREADED,
    };

    struct ComSession {
        should_uninit: bool,
    }

    impl Drop for ComSession {
        fn drop(&mut self) {
            if self.should_uninit {
                // SAFETY: Paired cleanly with an earlier successful `CoInitializeEx` on this thread.
                unsafe { CoUninitialize() };
            }
        }
    }

    struct ThreadWic {
        factory: Option<IWICImagingFactory>,
        _com: ComSession,
    }

    thread_local! {
        static THREAD_WIC: RefCell<Option<ThreadWic>> = const { RefCell::new(None) };
    }

    fn with_thread_factory<R>(f: impl FnOnce(&IWICImagingFactory) -> Option<R>) -> Option<R> {
        THREAD_WIC.with(|cell| {
            let mut slot = cell.borrow_mut();
            if slot.is_none() {
                // SAFETY: Initializes COM MTA once on the current worker thread; dropped via `ComSession`.
                let hr = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
                let should_uninit = hr == S_OK || hr == S_FALSE;
                // SAFETY: COM is initialized on this thread (or already initialized in a compatible apartment).
                let factory = unsafe {
                    CoCreateInstance::<_, IWICImagingFactory>(
                        &CLSID_WICImagingFactory,
                        None,
                        CLSCTX_INPROC_SERVER,
                    )
                }
                .ok();
                *slot = Some(ThreadWic {
                    factory,
                    _com: ComSession { should_uninit },
                });
            }
            let factory = slot.as_ref()?.factory.as_ref()?;
            f(factory)
        })
    }

    pub fn compute_dhash(path: &Path) -> Option<(u64, u32, u32)> {
        let wide: Vec<u16> = path
            .as_os_str()
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();

        with_thread_factory(|factory| {
            // SAFETY: `wide` is null-terminated UTF-16 outliving this call and WIC pointers come from COM factory.
            unsafe {
                let decoder = factory
                    .CreateDecoderFromFilename(
                        PCWSTR(wide.as_ptr()),
                        None,
                        GENERIC_READ,
                        WICDecodeMetadataCacheOnDemand,
                    )
                    .ok()?;
                let frame = decoder.GetFrame(0).ok()?;
                let mut width = 0u32;
                let mut height = 0u32;
                frame.GetSize(&mut width, &mut height).ok()?;
                if width < 32 || height < 32 {
                    return None;
                }

                let scaler = factory.CreateBitmapScaler().ok()?;
                scaler
                    .Initialize(&frame, 9, 8, WICBitmapInterpolationModeFant)
                    .ok()?;

                let converter = factory.CreateFormatConverter().ok()?;
                converter
                    .Initialize(
                        &scaler,
                        &GUID_WICPixelFormat8bppGray,
                        WICBitmapDitherTypeNone,
                        None::<&IWICPalette>,
                        0.0,
                        WICBitmapPaletteTypeMedianCut,
                    )
                    .ok()?;

                let mut pixels = [0u8; 72];
                converter
                    .CopyPixels(std::ptr::null(), 9, &mut pixels)
                    .ok()?;

                let mut hash = 0u64;
                for row in 0..8 {
                    let row_start = row * 9;
                    for col in 0..8 {
                        if pixels[row_start + col] > pixels[row_start + col + 1] {
                            let bit = row * 8 + col;
                            hash |= 1u64 << bit;
                        }
                    }
                }

                if hash == 0 || hash == u64::MAX {
                    return None;
                }

                Some((hash, width, height))
            }
        })
    }
}

#[cfg(not(windows))]
mod wic_dhash {
    use std::path::Path;
    pub fn compute_dhash(_path: &Path) -> Option<(u64, u32, u32)> {
        None
    }
}

fn run_similar_images<F>(
    roots: &[PathBuf],
    opts: &SimilarScanOptions,
    cancel_flag: &AtomicBool,
    mut on_progress: F,
) -> Result<SimilarScanResult, AppError>
where
    F: FnMut(DuplicateProgress),
{
    let started = Instant::now();
    let (walked, files_examined) = walk_candidate_files(
        roots,
        &WalkConfig {
            min_size_bytes: opts.min_size_bytes,
            max_size_bytes: None,
            skip_system_dirs: opts.skip_system_dirs,
            stage_label: "Scanning drive for images",
            started,
        },
        cancel_flag,
        is_image_file,
        &mut on_progress,
    )?;

    let total_candidates = walked.len() as u64;
    on_progress(DuplicateProgress {
        stage: "Computing perceptual image hashes".to_string(),
        files_examined,
        candidates_hashed: 0,
        total_candidates,
        bytes_hashed: 0,
        elapsed_ms: started.elapsed().as_millis() as u64,
    });

    let hashed_count = AtomicU64::new(0);
    let hashed: Vec<HashedCandidate<(u32, u32)>> = walked
        .into_par_iter()
        .filter_map(|file| {
            if cancel_flag.load(Ordering::Relaxed) {
                return None;
            }
            let (hash, w, h) = wic_dhash::compute_dhash(&file.path)?;
            hashed_count.fetch_add(1, Ordering::Relaxed);
            let priority = (w as u64).saturating_mul(h as u64).max(file.size);
            Some(HashedCandidate {
                detail: Some(format!("{}x{}", w, h)),
                file,
                hash,
                priority,
                meta: (w, h),
            })
        })
        .collect();

    if cancel_flag.load(Ordering::Relaxed) {
        return Err(AppError::ScanCancelled);
    }

    let analyzed = hashed.len() as u64;
    on_progress(DuplicateProgress {
        stage: "Clustering similar images".to_string(),
        files_examined,
        candidates_hashed: analyzed,
        total_candidates,
        bytes_hashed: 0,
        elapsed_ms: started.elapsed().as_millis() as u64,
    });

    let max_dist = threshold_to_max_hamming(opts.similarity_threshold);
    let clusters = cluster_64bit_hashes(hashed, max_dist, |a, b| {
        let ratio_a = a.meta.0 as f64 / (a.meta.1.max(1) as f64);
        let ratio_b = b.meta.0 as f64 / (b.meta.1.max(1) as f64);
        (ratio_a / ratio_b).max(ratio_b / ratio_a) <= 2.0
    });

    build_similar_result(
        roots,
        &opts.mode,
        opts.min_size_bytes,
        opts.similarity_threshold,
        files_examined,
        analyzed,
        started,
        clusters,
        "Perceptually similar images",
    )
}

// --- Similar Filenames / Versions ---

const STRIPPABLE_SUFFIX_WORDS: &[&str] = &[
    "copy", "final", "old", "new", "backup", "bak", "draft", "edited", "revised", "dup",
    "duplicate",
];

const BOILERPLATE_STEMS: &[&str] = &[
    "readme", "license", "index", "main", "config", "settings", "package", "tsconfig", "cargo",
    "makefile", "dockerfile", "desktop", "thumbs", "init", "setup", "install", "update", "data",
    "test", "tests",
];

fn is_version_or_copy_token(tok: &str) -> bool {
    if STRIPPABLE_SUFFIX_WORDS.contains(&tok) {
        return true;
    }
    if tok.chars().all(|c| c.is_ascii_digit()) && tok.len() <= 3 {
        return true;
    }
    if let Some(rest) = tok.strip_prefix('v') {
        return !rest.is_empty() && rest.chars().all(|c| c.is_ascii_digit() || c == '.');
    }
    false
}

pub(crate) fn normalize_similar_stem(filename: &str) -> Option<(String, String)> {
    let path = Path::new(filename);
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty())?;
    let stem = path
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();

    let spaced: String = stem
        .chars()
        .map(|ch| match ch {
            '_' | '-' | '.' | '(' | ')' | '[' | ']' => ' ',
            c => c,
        })
        .collect();

    let mut tokens: Vec<&str> = spaced.split_whitespace().collect();
    while tokens.len() > 1 {
        if let Some(&last) = tokens.last() {
            if is_version_or_copy_token(last) {
                tokens.pop();
                continue;
            }
        }
        break;
    }

    let normalized = tokens.join(" ");
    if normalized.len() < 4 || BOILERPLATE_STEMS.contains(&normalized.as_str()) {
        return None;
    }

    Some((ext, normalized))
}

fn name_similarity_percent(a: &str, b: &str) -> u8 {
    if a.eq_ignore_ascii_case(b) {
        return 100;
    }
    let a_lower = a.to_ascii_lowercase();
    let b_lower = b.to_ascii_lowercase();
    let common = a_lower
        .bytes()
        .zip(b_lower.bytes())
        .take_while(|(x, y)| x == y)
        .count();
    let max_len = a_lower.len().max(b_lower.len()).max(1);
    let score = 80 + ((common * 19) / max_len);
    score.min(99) as u8
}

fn run_similar_names<F>(
    roots: &[PathBuf],
    opts: &SimilarScanOptions,
    cancel_flag: &AtomicBool,
    mut on_progress: F,
) -> Result<SimilarScanResult, AppError>
where
    F: FnMut(DuplicateProgress),
{
    let started = Instant::now();
    let (walked, files_examined) = walk_candidate_files(
        roots,
        &WalkConfig {
            min_size_bytes: opts.min_size_bytes,
            max_size_bytes: None,
            skip_system_dirs: opts.skip_system_dirs,
            stage_label: "Scanning drive for similar filenames",
            started,
        },
        cancel_flag,
        |name| normalize_similar_stem(name).is_some(),
        &mut on_progress,
    )?;

    let total_candidates = walked.len() as u64;
    on_progress(DuplicateProgress {
        stage: "Grouping similar names & versions".to_string(),
        files_examined,
        candidates_hashed: total_candidates,
        total_candidates,
        bytes_hashed: 0,
        elapsed_ms: started.elapsed().as_millis() as u64,
    });

    let mut buckets: HashMap<(String, String), Vec<WalkedFile>> = HashMap::new();
    for file in walked {
        if let Some(key) = normalize_similar_stem(&file.name) {
            buckets.entry(key).or_default().push(file);
        }
    }

    let mut groups: Vec<SimilarGroup> = Vec::new();
    for ((ext, stem), mut files) in buckets {
        if files.len() < 2 {
            continue;
        }
        files.sort_by(|a, b| {
            b.size
                .cmp(&a.size)
                .then_with(|| a.display_path.cmp(&b.display_path))
        });

        let distinct_names: HashSet<String> =
            files.iter().map(|f| f.name.to_ascii_lowercase()).collect();
        if distinct_names.len() == 1 {
            let max_s = files.first().map(|f| f.size).unwrap_or(0);
            let min_s = files.last().map(|f| f.size).unwrap_or(1).max(1);
            if max_s / min_s > 4 {
                continue;
            }
        }

        let anchor_name = files[0].name.clone();
        let total_size: u64 = files.iter().map(|f| f.size).sum();
        let potential_savings_bytes = total_size.saturating_sub(files[0].size);

        let entries: Vec<SimilarFileEntry> = files
            .iter()
            .enumerate()
            .map(|(i, f)| {
                let sim = if i == 0 {
                    100
                } else {
                    name_similarity_percent(&anchor_name, &f.name)
                };
                to_similar_entry(f, sim, None)
            })
            .collect();

        let sum_sim: u32 = entries.iter().map(|e| e.similarity_percent as u32).sum();
        let avg_similarity = (sum_sim / entries.len() as u32) as u8;

        groups.push(SimilarGroup {
            id: format!("name:{}:{}", stem, ext),
            mode: opts.mode.clone(),
            reason: format!("Similar name: {}.{}", stem, ext),
            avg_similarity,
            potential_savings_bytes,
            files: entries,
        });
    }

    groups.sort_by(|a, b| {
        b.potential_savings_bytes
            .cmp(&a.potential_savings_bytes)
            .then_with(|| b.files.len().cmp(&a.files.len()))
    });
    groups.truncate(MAX_GROUPS_RETURNED);

    let total_savings_bytes: u64 = groups.iter().map(|g| g.potential_savings_bytes).sum();

    Ok(SimilarScanResult {
        roots: roots
            .iter()
            .map(|r| strip_verbatim_prefix(&r.to_string_lossy()))
            .collect(),
        mode: opts.mode.clone(),
        min_size_bytes: opts.min_size_bytes,
        similarity_threshold: opts.similarity_threshold,
        files_examined,
        candidates_analyzed: total_candidates,
        total_savings_bytes,
        duration_ms: started.elapsed().as_millis() as u64,
        groups,
    })
}

// --- Similar Text / Documents via 64-bit SimHash ---

fn is_text_candidate_file(name: &str) -> bool {
    let Some(ext) = Path::new(name).extension().and_then(|e| e.to_str()) else {
        return false;
    };
    matches!(
        ext.to_ascii_lowercase().as_str(),
        "txt"
            | "md"
            | "csv"
            | "json"
            | "xml"
            | "yaml"
            | "yml"
            | "toml"
            | "log"
            | "html"
            | "css"
            | "js"
            | "ts"
            | "tsx"
            | "py"
            | "rs"
            | "sql"
            | "ini"
            | "cfg"
    )
}

pub(crate) fn compute_text_simhash(path: &Path) -> Option<u64> {
    let mut file = File::open(path).ok()?;
    let mut buf = vec![0u8; TEXT_SAMPLE_BYTES];
    let n = file.read(&mut buf).ok()?;
    if n == 0 {
        return None;
    }
    let slice = &buf[..n];
    if slice.contains(&0) {
        return None;
    }

    let text = String::from_utf8_lossy(slice).to_ascii_lowercase();
    let words: Vec<&str> = text
        .split(|c: char| !c.is_ascii_alphanumeric())
        .filter(|w| !w.is_empty())
        .collect();

    if words.len() < 16 {
        return None;
    }

    let mut weights = [0i64; 64];
    for window in words.windows(3) {
        let mut hasher = blake3::Hasher::new();
        hasher.update(window[0].as_bytes());
        hasher.update(b"\x1f");
        hasher.update(window[1].as_bytes());
        hasher.update(b"\x1f");
        hasher.update(window[2].as_bytes());
        let digest = hasher.finalize();
        let h = u64::from_le_bytes(digest.as_bytes()[..8].try_into().ok()?);

        for (bit, slot) in weights.iter_mut().enumerate() {
            if (h >> bit) & 1 == 1 {
                *slot += 1;
            } else {
                *slot -= 1;
            }
        }
    }

    let mut out = 0u64;
    for (bit, &w) in weights.iter().enumerate() {
        if w >= 0 {
            out |= 1u64 << bit;
        }
    }
    Some(out)
}

fn run_similar_text<F>(
    roots: &[PathBuf],
    opts: &SimilarScanOptions,
    cancel_flag: &AtomicBool,
    mut on_progress: F,
) -> Result<SimilarScanResult, AppError>
where
    F: FnMut(DuplicateProgress),
{
    let started = Instant::now();
    let (walked, files_examined) = walk_candidate_files(
        roots,
        &WalkConfig {
            min_size_bytes: opts.min_size_bytes,
            max_size_bytes: Some(MAX_TEXT_FILE_BYTES),
            skip_system_dirs: opts.skip_system_dirs,
            stage_label: "Scanning drive for text & document files",
            started,
        },
        cancel_flag,
        is_text_candidate_file,
        &mut on_progress,
    )?;

    let total_candidates = walked.len() as u64;
    on_progress(DuplicateProgress {
        stage: "Computing SimHash content fingerprints".to_string(),
        files_examined,
        candidates_hashed: 0,
        total_candidates,
        bytes_hashed: 0,
        elapsed_ms: started.elapsed().as_millis() as u64,
    });

    let hashed_count = AtomicU64::new(0);
    let hashed: Vec<HashedCandidate<()>> = walked
        .into_par_iter()
        .filter_map(|file| {
            if cancel_flag.load(Ordering::Relaxed) {
                return None;
            }
            let hash = compute_text_simhash(&file.path)?;
            hashed_count.fetch_add(1, Ordering::Relaxed);
            let priority = file.size;
            Some(HashedCandidate {
                file,
                hash,
                priority,
                detail: None,
                meta: (),
            })
        })
        .collect();

    if cancel_flag.load(Ordering::Relaxed) {
        return Err(AppError::ScanCancelled);
    }

    let analyzed = hashed.len() as u64;
    on_progress(DuplicateProgress {
        stage: "Clustering near-duplicate text files".to_string(),
        files_examined,
        candidates_hashed: analyzed,
        total_candidates,
        bytes_hashed: 0,
        elapsed_ms: started.elapsed().as_millis() as u64,
    });

    let max_dist = threshold_to_max_hamming(opts.similarity_threshold);
    let clusters = cluster_64bit_hashes(hashed, max_dist, |a, b| {
        let max_s = a.file.size.max(b.file.size);
        let min_s = a.file.size.min(b.file.size).max(1);
        max_s / min_s <= 3
    });

    build_similar_result(
        roots,
        &opts.mode,
        opts.min_size_bytes,
        opts.similarity_threshold,
        files_examined,
        analyzed,
        started,
        clusters,
        "Similar text / code content",
    )
}

#[allow(clippy::too_many_arguments)]
fn build_similar_result<M>(
    roots: &[PathBuf],
    mode: &str,
    min_size_bytes: u64,
    similarity_threshold: u8,
    files_examined: u64,
    candidates_analyzed: u64,
    started: Instant,
    clusters: Vec<Vec<(usize, u8, HashedCandidate<M>)>>,
    reason_prefix: &str,
) -> Result<SimilarScanResult, AppError> {
    let mut groups: Vec<SimilarGroup> = clusters
        .into_iter()
        .enumerate()
        .map(|(idx, cluster)| {
            let total_size: u64 = cluster.iter().map(|(_, _, c)| c.file.size).sum();
            let keep_size = cluster.first().map(|(_, _, c)| c.file.size).unwrap_or(0);
            let potential_savings_bytes = total_size.saturating_sub(keep_size);
            let sum_sim: u32 = cluster.iter().map(|(_, sim, _)| *sim as u32).sum();
            let avg_similarity = (sum_sim / cluster.len().max(1) as u32) as u8;
            let entries: Vec<SimilarFileEntry> = cluster
                .into_iter()
                .map(|(_, sim, c)| to_similar_entry(&c.file, sim, c.detail))
                .collect();

            SimilarGroup {
                id: format!("{}-{}", mode, idx),
                mode: mode.to_string(),
                reason: format!("{} ({}% avg match)", reason_prefix, avg_similarity),
                avg_similarity,
                potential_savings_bytes,
                files: entries,
            }
        })
        .collect();

    groups.sort_by(|a, b| {
        b.potential_savings_bytes
            .cmp(&a.potential_savings_bytes)
            .then_with(|| b.files.len().cmp(&a.files.len()))
    });
    groups.truncate(MAX_GROUPS_RETURNED);

    let total_savings_bytes: u64 = groups.iter().map(|g| g.potential_savings_bytes).sum();

    Ok(SimilarScanResult {
        roots: roots
            .iter()
            .map(|r| strip_verbatim_prefix(&r.to_string_lossy()))
            .collect(),
        mode: mode.to_string(),
        min_size_bytes,
        similarity_threshold,
        files_examined,
        candidates_analyzed,
        total_savings_bytes,
        duration_ms: started.elapsed().as_millis() as u64,
        groups,
    })
}

pub fn find_similar_files_with_progress<F>(
    options: &SimilarScanOptions,
    cancel_flag: &AtomicBool,
    on_progress: F,
) -> Result<SimilarScanResult, AppError>
where
    F: FnMut(DuplicateProgress),
{
    let roots = resolve_scan_roots(&options.paths)?;
    let mut normalized_opts = options.clone();
    normalized_opts.similarity_threshold = normalized_opts.similarity_threshold.clamp(75, 99);

    match normalized_opts.mode.as_str() {
        "similar_images" => run_similar_images(&roots, &normalized_opts, cancel_flag, on_progress),
        "similar_names" => run_similar_names(&roots, &normalized_opts, cancel_flag, on_progress),
        "similar_text" => run_similar_text(&roots, &normalized_opts, cancel_flag, on_progress),
        other => Err(AppError::InvalidInput(format!(
            "Unsupported similarity scan mode '{}'",
            other
        ))),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use tempfile::TempDir;

    #[test]
    fn normalizes_version_and_copy_filenames() {
        assert_eq!(
            normalize_similar_stem("budget_report (1).pdf"),
            Some(("pdf".to_string(), "budget report".to_string()))
        );
        assert_eq!(
            normalize_similar_stem("budget_report_final_v2.pdf"),
            Some(("pdf".to_string(), "budget report".to_string()))
        );
        assert_eq!(
            normalize_similar_stem("project-slides - Copy.pptx"),
            Some(("pptx".to_string(), "project slides".to_string()))
        );
        assert_eq!(normalize_similar_stem("README.md"), None);
    }

    #[test]
    fn finds_similar_name_groups_in_temp_dir() {
        let tmp = TempDir::new().unwrap();
        let a = tmp.path().join("invoice_march.pdf");
        let b = tmp.path().join("invoice_march (1).pdf");
        let c = tmp.path().join("invoice_march_v2.pdf");
        let unrelated = tmp.path().join("vacation_notes.txt");

        fs::write(&a, vec![1u8; 500]).unwrap();
        fs::write(&b, vec![2u8; 450]).unwrap();
        fs::write(&c, vec![3u8; 480]).unwrap();
        fs::write(&unrelated, vec![4u8; 500]).unwrap();

        let opts = SimilarScanOptions {
            paths: vec![tmp.path().to_string_lossy().to_string()],
            mode: "similar_names".to_string(),
            min_size_bytes: 100,
            similarity_threshold: 90,
            skip_system_dirs: true,
        };
        let cancel = AtomicBool::new(false);
        let res = find_similar_files_with_progress(&opts, &cancel, |_| {}).unwrap();

        assert_eq!(res.groups.len(), 1);
        assert_eq!(res.groups[0].files.len(), 3);
        assert_eq!(res.groups[0].potential_savings_bytes, 930);
    }

    #[test]
    fn finds_similar_text_files_via_simhash() {
        let tmp = TempDir::new().unwrap();
        let base_words: Vec<String> = (0..120).map(|i| format!("token_{}", i)).collect();
        let doc1 = base_words.join(" ");
        let mut modified = base_words.clone();
        modified[10] = "changed_word".to_string();
        let doc2 = modified.join(" ");
        let doc3: String = (0..120).map(|i| format!("unrelated_alpha_{}", i * 7)).collect::<Vec<_>>().join(" ");

        fs::write(tmp.path().join("draft1.txt"), &doc1).unwrap();
        fs::write(tmp.path().join("draft2.txt"), &doc2).unwrap();
        fs::write(tmp.path().join("other.txt"), &doc3).unwrap();

        let opts = SimilarScanOptions {
            paths: vec![tmp.path().to_string_lossy().to_string()],
            mode: "similar_text".to_string(),
            min_size_bytes: 10,
            similarity_threshold: 90,
            skip_system_dirs: true,
        };
        let cancel = AtomicBool::new(false);
        let res = find_similar_files_with_progress(&opts, &cancel, |_| {}).unwrap();

        assert_eq!(res.groups.len(), 1);
        assert_eq!(res.groups[0].files.len(), 2);
    }

    #[test]
    fn clusters_64bit_hashes_within_hamming_threshold() {
        let make = |name: &str, hash: u64, size: u64| HashedCandidate {
            file: WalkedFile {
                path: PathBuf::from(format!(r"C:\tmp\{}", name)),
                display_path: format!(r"C:\tmp\{}", name),
                name: name.to_string(),
                size,
                modified_at: None,
            },
            hash,
            priority: size,
            detail: None,
            meta: (),
        };

        // 0b0 vs 0b1111 (Hamming distance 4 <= max_dist 6) should cluster; 0xFFFF_FFFF (distance 32) should not.
        let items = vec![
            make("a.bin", 0u64, 1000),
            make("b.bin", 0b1111u64, 900),
            make("c.bin", 0xFFFF_FFFFu64, 800),
        ];
        let clusters = cluster_64bit_hashes(items, 6, |_, _| true);
        assert_eq!(clusters.len(), 1);
        assert_eq!(clusters[0].len(), 2);
    }
}
