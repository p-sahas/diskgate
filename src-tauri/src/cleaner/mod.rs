use crate::error::AppError;
use crate::safety::guard::{normalize_windows_path, preview_path_status, strip_verbatim_prefix};
use jwalk::WalkDir;
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

const EMBEDDED_RULES_YAML: &str = include_str!("../../../rules/cleanup_rules.yaml");

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CleanupRulesFile {
    pub version: u32,
    pub rules: Vec<CleanupRule>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CleanupRule {
    pub id: String,
    pub name: String,
    pub category: String,
    pub risk: String,
    pub description: String,
    #[serde(default)]
    pub paths: Vec<String>,
    pub match_dir_name: Option<String>,
    pub require_sibling_file: Option<String>,
    pub min_age_days: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CleanupCandidate {
    pub rule_id: String,
    pub rule_name: String,
    pub category: String,
    pub risk: String,
    pub description: String,
    pub path: String,
    pub size_bytes: u64,
    pub file_count: u64,
    pub is_dir: bool,
    pub age_days: Option<u64>,
    pub is_protected: bool,
    pub is_git_repo: bool,
    pub protection_reason: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SmartScanResult {
    pub rules_evaluated: usize,
    pub search_roots: Vec<String>,
    pub total_reclaimable_bytes: u64,
    pub candidates: Vec<CleanupCandidate>,
}

/// Expands `%ENV_VAR%` tokens using the current process environment.
/// Returns `None` if a referenced variable is unset or empty.
pub fn expand_env_vars(input: &str) -> Option<String> {
    let mut out = String::with_capacity(input.len());
    let mut rest = input;

    while let Some(start) = rest.find('%') {
        out.push_str(&rest[..start]);
        let after_start = &rest[start + 1..];
        if let Some(end) = after_start.find('%') {
            let var_name = &after_start[..end];
            if var_name.is_empty() {
                out.push('%');
            } else {
                let val = std::env::var(var_name).ok()?;
                if val.trim().is_empty() {
                    return None;
                }
                out.push_str(&val);
            }
            rest = &after_start[end + 1..];
        } else {
            out.push('%');
            out.push_str(after_start);
            rest = "";
            break;
        }
    }
    out.push_str(rest);
    Some(out)
}

pub fn load_cleanup_rules() -> Result<CleanupRulesFile, AppError> {
    let candidate_paths = [
        PathBuf::from("rules/cleanup_rules.yaml"),
        PathBuf::from("../rules/cleanup_rules.yaml"),
    ];

    for p in &candidate_paths {
        if p.exists() {
            if let Ok(contents) = fs::read_to_string(p) {
                if let Ok(parsed) = serde_yaml::from_str::<CleanupRulesFile>(&contents) {
                    return Ok(parsed);
                }
            }
        }
    }

    serde_yaml::from_str::<CleanupRulesFile>(EMBEDDED_RULES_YAML).map_err(|e| {
        AppError::Serialization(format!("Failed to parse cleanup_rules.yaml: {}", e))
    })
}

fn default_project_search_roots() -> Vec<PathBuf> {
    let mut roots = Vec::new();
    let mut seen = HashSet::new();

    const DEV_SUBDIRS: &[&str] = &[
        "Projects",
        "Development",
        "source",
        "dev",
        "Code",
        "workspace",
        "repos",
    ];

    let mut try_push = |candidate: PathBuf| {
        if candidate.is_dir() {
            let norm = normalize_windows_path(&candidate.to_string_lossy());
            if seen.insert(norm) {
                roots.push(candidate);
            }
        }
    };

    if let Some(home) = dirs::home_dir() {
        for sub in DEV_SUBDIRS {
            try_push(home.join(sub));
        }
        try_push(home.join("Documents"));
    }

    for drive in crate::scanner::list_drives() {
        if drive.is_removable {
            continue;
        }
        let mount = PathBuf::from(&drive.mount_point);
        for sub in DEV_SUBDIRS {
            try_push(mount.join(sub));
        }
    }

    roots
}

fn entry_age_days(path: &Path) -> Option<u64> {
    let meta = fs::symlink_metadata(path).ok()?;
    let modified = meta.modified().ok()?;
    let elapsed = SystemTime::now()
        .duration_since(modified)
        .unwrap_or(Duration::ZERO);
    Some(elapsed.as_secs() / 86_400)
}

fn compute_target_size(path: &Path) -> (u64, u64, bool) {
    let Ok(meta) = fs::symlink_metadata(path) else {
        return (0, 0, false);
    };
    if !meta.is_dir() {
        return (meta.len(), 1, false);
    }

    let mut total_bytes: u64 = 0;
    let mut file_count: u64 = 0;

    for entry in WalkDir::new(path)
        .follow_links(false)
        .skip_hidden(false)
        .parallelism(jwalk::Parallelism::RayonNewPool(0))
        .into_iter()
        .flatten()
    {
        if !entry.file_type().is_dir() {
            if let Ok(m) = entry.metadata() {
                total_bytes = total_bytes.saturating_add(m.len());
                file_count = file_count.saturating_add(1);
            }
        }
    }

    (total_bytes, file_count, true)
}

fn resolve_rule_paths(pattern: &str) -> Vec<PathBuf> {
    let Some(expanded) = expand_env_vars(pattern) else {
        return Vec::new();
    };
    let normalized_slashes = expanded.replace('/', r"\");

    if let Some(dir_part) = normalized_slashes
        .strip_suffix(r"\*")
        .or_else(|| normalized_slashes.strip_suffix("/*"))
    {
        let parent = Path::new(dir_part);
        if !parent.is_dir() {
            return Vec::new();
        }
        let Ok(rd) = fs::read_dir(parent) else {
            return Vec::new();
        };
        return rd.filter_map(|e| e.ok().map(|entry| entry.path())).collect();
    }

    if normalized_slashes.contains('*') || normalized_slashes.contains('?') {
        if let Ok(paths) = glob::glob(&normalized_slashes) {
            return paths.filter_map(|r| r.ok()).collect();
        }
        return Vec::new();
    }

    let direct = PathBuf::from(&normalized_slashes);
    if direct.exists() {
        vec![direct]
    } else {
        Vec::new()
    }
}

fn push_candidate(
    rule: &CleanupRule,
    target: &Path,
    ignore_min_age: bool,
    seen_paths: &mut HashSet<String>,
    out: &mut Vec<CleanupCandidate>,
) {
    let display_path = strip_verbatim_prefix(&target.to_string_lossy()).replace('/', r"\");
    let norm = normalize_windows_path(&display_path);
    if norm.is_empty() || !seen_paths.insert(norm) {
        return;
    }

    let age_days = entry_age_days(target);
    if !ignore_min_age {
        if let Some(min_days) = rule.min_age_days {
            if let Some(age) = age_days {
                if age < min_days {
                    return;
                }
            } else {
                return;
            }
        }
    }

    let (size_bytes, file_count, is_dir) = compute_target_size(target);
    if size_bytes == 0 && file_count == 0 && !is_dir {
        return;
    }

    let safety = preview_path_status(target);
    out.push(CleanupCandidate {
        rule_id: rule.id.clone(),
        rule_name: rule.name.clone(),
        category: rule.category.clone(),
        risk: rule.risk.clone(),
        description: rule.description.clone(),
        path: display_path,
        size_bytes,
        file_count,
        is_dir,
        age_days,
        is_protected: !safety.allowed && !safety.is_git_repo,
        is_git_repo: safety.is_git_repo,
        protection_reason: safety.reason,
    });
}

/// Evaluates `rules` read-only against the local machine and provided search roots.
pub fn scan_rules_with_roots(
    rules_file: &CleanupRulesFile,
    search_roots: Option<Vec<String>>,
    ignore_min_age: bool,
) -> Result<SmartScanResult, AppError> {
    let roots: Vec<PathBuf> = match search_roots {
        Some(list) if !list.is_empty() => list
            .into_iter()
            .map(|s| PathBuf::from(s.trim()))
            .filter(|p| p.is_dir())
            .collect(),
        _ => default_project_search_roots(),
    };

    let mut candidates = Vec::new();
    let mut seen_paths = HashSet::new();

    for rule in &rules_file.rules {
        for pat in &rule.paths {
            for target in resolve_rule_paths(pat) {
                push_candidate(rule, &target, ignore_min_age, &mut seen_paths, &mut candidates);
            }
        }

        if let Some(ref target_dir_name) = rule.match_dir_name {
            let target_name_lower = target_dir_name.to_ascii_lowercase();
            let sibling_req = rule.require_sibling_file.clone();

            for root in &roots {
                let target_lower = target_name_lower.clone();
                let walker = WalkDir::new(root)
                    .max_depth(6)
                    .follow_links(false)
                    .skip_hidden(false)
                    .process_read_dir(move |_depth, _path, _state, children| {
                        children.retain(|res| {
                            let Ok(entry) = res else {
                                return false;
                            };
                            let name = entry.file_name().to_string_lossy().to_ascii_lowercase();
                            !matches!(
                                name.as_str(),
                                ".git" | "appdata" | "windows" | "$recycle.bin"
                            )
                        });
                        for res in children.iter_mut().flatten() {
                            let name = res.file_name().to_string_lossy().to_ascii_lowercase();
                            if name == target_lower {
                                // Do not descend inside a matched node_modules or target directory
                                res.read_children_path = None;
                            }
                        }
                    });

                for entry_res in walker {
                    let Ok(entry) = entry_res else {
                        continue;
                    };
                    if entry.depth == 0 || !entry.file_type().is_dir() {
                        continue;
                    }
                    let name = entry.file_name().to_string_lossy();
                    if !name.eq_ignore_ascii_case(target_dir_name) {
                        continue;
                    }
                    let entry_path = entry.path();
                    if let Some(ref req_file) = sibling_req {
                        let has_sibling = entry_path.join(req_file).exists()
                            || entry_path
                                .parent()
                                .map(|p| p.join(req_file).exists())
                                .unwrap_or(false);
                        if !has_sibling {
                            continue;
                        }
                    }

                    push_candidate(rule, &entry_path, ignore_min_age, &mut seen_paths, &mut candidates);
                }
            }
        }
    }

    candidates.sort_by(|a, b| {
        b.size_bytes
            .cmp(&a.size_bytes)
            .then_with(|| a.path.cmp(&b.path))
    });

    let total_reclaimable_bytes = candidates
        .iter()
        .filter(|c| !c.is_protected)
        .fold(0u64, |acc, c| acc.saturating_add(c.size_bytes));

    let search_root_strings = roots
        .into_iter()
        .map(|p| strip_verbatim_prefix(&p.to_string_lossy()))
        .collect();

    Ok(SmartScanResult {
        rules_evaluated: rules_file.rules.len(),
        search_roots: search_root_strings,
        total_reclaimable_bytes,
        candidates,
    })
}

pub fn scan_smart_cleanup(
    search_roots: Option<Vec<String>>,
    ignore_min_age: bool,
) -> Result<SmartScanResult, AppError> {
    let rules_file = load_cleanup_rules()?;
    scan_rules_with_roots(&rules_file, search_roots, ignore_min_age)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    #[test]
    fn loads_embedded_cleanup_rules_yaml() {
        let rules_file = load_cleanup_rules().unwrap();
        assert_eq!(rules_file.version, 1);
        assert!(rules_file.rules.len() >= 6);
        assert!(rules_file
            .rules
            .iter()
            .any(|r| r.id == "windows_user_temp" && r.risk == "safe"));
        assert!(rules_file
            .rules
            .iter()
            .any(|r| r.id == "stale_rust_target"
                && r.require_sibling_file.as_deref() == Some("Cargo.toml")));
    }

    #[test]
    fn expands_environment_variables() {
        std::env::set_var("DISKGATE_TEST_VAR", r"C:\Temp\DiskGateTest");
        let expanded = expand_env_vars("%DISKGATE_TEST_VAR%/cache").unwrap();
        assert_eq!(expanded, r"C:\Temp\DiskGateTest/cache");
        assert!(expand_env_vars("%DISKGATE_MISSING_VAR_XYZ%/foo").is_none());
    }

    #[test]
    fn detects_match_dir_name_with_sibling_file_requirement() {
        let tmp = TempDir::new().unwrap();

        // Rust project WITH Cargo.toml + target/
        let rust_proj = tmp.path().join("rust_app");
        let valid_target = rust_proj.join("target");
        fs::create_dir_all(&valid_target).unwrap();
        fs::write(rust_proj.join("Cargo.toml"), "[package]\nname = \"demo\"\n").unwrap();
        fs::write(valid_target.join("debug.bin"), vec![1u8; 512]).unwrap();

        // Random folder named target/ WITHOUT Cargo.toml
        let non_rust = tmp.path().join("other_app");
        let invalid_target = non_rust.join("target");
        fs::create_dir_all(&invalid_target).unwrap();
        fs::write(invalid_target.join("keep.bin"), vec![2u8; 512]).unwrap();

        // node_modules directory
        let js_proj = tmp.path().join("web_app");
        let nm = js_proj.join("node_modules");
        fs::create_dir_all(nm.join("pkg")).unwrap();
        fs::write(nm.join("pkg").join("index.js"), vec![3u8; 256]).unwrap();

        let rules_file = CleanupRulesFile {
            version: 1,
            rules: vec![
                CleanupRule {
                    id: "test_target".to_string(),
                    name: "Test Target".to_string(),
                    category: "dev_bloat".to_string(),
                    risk: "review".to_string(),
                    description: "Rust target".to_string(),
                    paths: vec![],
                    match_dir_name: Some("target".to_string()),
                    require_sibling_file: Some("Cargo.toml".to_string()),
                    min_age_days: Some(0),
                },
                CleanupRule {
                    id: "test_nm".to_string(),
                    name: "Test node_modules".to_string(),
                    category: "dev_bloat".to_string(),
                    risk: "review".to_string(),
                    description: "JS deps".to_string(),
                    paths: vec![],
                    match_dir_name: Some("node_modules".to_string()),
                    require_sibling_file: None,
                    min_age_days: Some(0),
                },
            ],
        };

        let result = scan_rules_with_roots(
            &rules_file,
            Some(vec![tmp.path().to_string_lossy().to_string()]),
            false,
        )
        .unwrap();

        assert_eq!(result.candidates.len(), 2);
        assert!(result
            .candidates
            .iter()
            .any(|c| c.rule_id == "test_target" && c.size_bytes == 512));
        assert!(result
            .candidates
            .iter()
            .any(|c| c.rule_id == "test_nm" && c.size_bytes == 256));
    }

    #[test]
    fn ignore_min_age_surfaces_fresh_dev_directories() {
        let tmp = TempDir::new().unwrap();
        let nm = tmp.path().join("app").join("node_modules");
        fs::create_dir_all(&nm).unwrap();
        fs::write(nm.join("a.js"), vec![1u8; 128]).unwrap();

        let rules_file = CleanupRulesFile {
            version: 1,
            rules: vec![CleanupRule {
                id: "stale_nm".to_string(),
                name: "Stale node_modules".to_string(),
                category: "dev_bloat".to_string(),
                risk: "review".to_string(),
                description: "JS".to_string(),
                paths: vec![],
                match_dir_name: Some("node_modules".to_string()),
                require_sibling_file: None,
                min_age_days: Some(30),
            }],
        };

        let stale_only = scan_rules_with_roots(
            &rules_file,
            Some(vec![tmp.path().to_string_lossy().to_string()]),
            false,
        )
        .unwrap();
        assert!(stale_only.candidates.is_empty());

        let all_ages = scan_rules_with_roots(
            &rules_file,
            Some(vec![tmp.path().to_string_lossy().to_string()]),
            true,
        )
        .unwrap();
        assert_eq!(all_ages.candidates.len(), 1);
    }
}
