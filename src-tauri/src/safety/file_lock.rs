use crate::error::AppError;
use crate::safety::executor::{
    default_audit_log_path, force_remove_tree, record_audit_event,
};
use crate::safety::guard::{
    is_symlink_or_junction, normalize_windows_path, strip_verbatim_prefix,
    validate_path_for_deletion, GuardOptions,
};
use chrono::Utc;
use serde::{Deserialize, Serialize};
use std::fs::{self, File};
use std::io::{BufReader, BufWriter, Read, Seek, SeekFrom, Write};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

const MAGIC: &[u8; 8] = b"DGLOCK01";
const MAX_HEADER_BYTES: usize = 64 * 1024;
const STREAM_CHUNK_BYTES: usize = 64 * 1024;
const EOF_SENTINEL: u32 = 0x4447_454E; // "DGEN"
const DEFAULT_KDF_ROUNDS: u32 = 16_384;
const MIN_KDF_ROUNDS: u32 = 1_024;
const MAX_KDF_ROUNDS: u32 = 262_144;
const MIN_KEY_CHARS: usize = 4;

const KIND_TAG_FILE: u8 = 1;
const KIND_TAG_DIR: u8 = 2;
const ENTRY_TAG_DIR: u8 = 1;
const ENTRY_TAG_FILE: u8 = 2;

static LOCK_SEQ: AtomicU64 = AtomicU64::new(1);

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct VaultPublicHeader {
    pub version: u32,
    pub lock_id: String,
    pub item_kind: String, // "file" | "dir"
    pub display_name: String,
    pub original_size_bytes: u64,
    pub entry_count: u64,
    pub locked_at: String,
    pub hint: Option<String>,
    pub kdf_rounds: u32,
    pub unlock_salt_hex: String,
    pub wrapped_master_key_hex: String,
    pub unlock_tag_hex: String,
    pub delete_salt_hex: String,
    pub delete_tag_hex: String,
    pub stream_nonce_hex: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LockedItemRecord {
    pub lock_id: String,
    pub display_name: String,
    pub locked_path: String,
    pub original_path: String,
    pub item_kind: String, // "file" | "dir"
    pub original_size_bytes: u64,
    pub container_size_bytes: u64,
    pub entry_count: u64,
    pub locked_at: String,
    pub hint: Option<String>,
    pub exists_on_disk: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
struct LockedItemsStore {
    items: Vec<LockedItemRecord>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LockPathRequest {
    pub path: String,
    pub unlock_key: String,
    pub delete_key: String,
    pub hint: Option<String>,
    pub confirmed_by_user: bool,
    #[serde(default)]
    pub allow_git_override: bool,
    /// "recycle_bin" (default) or "permanent"
    #[serde(default = "default_original_cleanup_mode")]
    pub original_cleanup_mode: String,
    #[serde(default)]
    pub permanent_erase_confirmed: bool,
}

fn default_original_cleanup_mode() -> String {
    "recycle_bin".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SubmitLockKeyResult {
    /// "unlocked" | "delete_key_matched"
    pub outcome: String,
    pub lock_id: String,
    pub display_name: String,
    pub locked_path: String,
    pub restored_path: Option<String>,
    pub container_size_bytes: u64,
    pub item_kind: String,
}

pub fn default_locked_registry_path() -> Result<PathBuf, AppError> {
    let base = dirs::data_local_dir().ok_or_else(|| {
        AppError::Internal("Could not resolve local application data directory".to_string())
    })?;
    Ok(base.join("DiskGate").join("locked_items.json"))
}

fn diskgate_data_dir_norm() -> Option<String> {
    dirs::data_local_dir().map(|base| {
        normalize_windows_path(&base.join("DiskGate").to_string_lossy())
    })
}

fn random_32() -> Result<[u8; 32], AppError> {
    let mut buf = [0u8; 32];
    getrandom::fill(&mut buf)
        .map_err(|e| AppError::Internal(format!("OS CSPRNG unavailable: {}", e)))?;
    Ok(buf)
}

fn encode_hex_32(bytes: &[u8; 32]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(64);
    for &b in bytes {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}

fn decode_hex_32(hex: &str) -> Result<[u8; 32], AppError> {
    if hex.len() != 64 {
        return Err(AppError::Serialization(
            "Invalid 32-byte hex field length in .dglock header".to_string(),
        ));
    }
    let mut out = [0u8; 32];
    let bytes = hex.as_bytes();
    for i in 0..32 {
        let hi = from_hex_nibble(bytes[i * 2])?;
        let lo = from_hex_nibble(bytes[i * 2 + 1])?;
        out[i] = (hi << 4) | lo;
    }
    Ok(out)
}

fn from_hex_nibble(b: u8) -> Result<u8, AppError> {
    match b {
        b'0'..=b'9' => Ok(b - b'0'),
        b'a'..=b'f' => Ok(b - b'a' + 10),
        b'A'..=b'F' => Ok(b - b'A' + 10),
        _ => Err(AppError::Serialization(
            "Invalid hexadecimal character in .dglock header".to_string(),
        )),
    }
}

fn constant_time_eq_32(a: &[u8; 32], b: &[u8; 32]) -> bool {
    let mut diff = 0u8;
    for i in 0..32 {
        diff |= a[i] ^ b[i];
    }
    diff == 0
}

fn derive_kdf_key(domain: &str, salt: &[u8; 32], passphrase: &str, rounds: u32) -> [u8; 32] {
    let mut seed_input = Vec::with_capacity(32 + passphrase.len());
    seed_input.extend_from_slice(salt);
    seed_input.extend_from_slice(passphrase.as_bytes());
    let mut state = blake3::derive_key(domain, &seed_input);

    let mut block = [0u8; 1024];
    {
        let mut init_xof = blake3::Hasher::new_keyed(&state);
        init_xof.update(salt);
        init_xof.finalize_xof().fill(&mut block);
    }

    for r in 0..rounds {
        let mut h = blake3::Hasher::new_keyed(&state);
        h.update(&r.to_le_bytes());
        h.update(salt);
        h.update(&block);
        state = *h.finalize().as_bytes();
        let offset = ((r as usize) & 31) * 32;
        block[offset..offset + 32].copy_from_slice(&state);
    }

    state
}

fn compute_unlock_slot(
    unlock_salt: &[u8; 32],
    unlock_key: &str,
    rounds: u32,
) -> ([u8; 32], [u8; 32]) {
    let kdf = derive_kdf_key("diskgate.filelock.v1.unlock", unlock_salt, unlock_key, rounds);
    let wrap_key = blake3::derive_key("diskgate.filelock.v1.unlock.wrap", &kdf);
    let mac_key = blake3::derive_key("diskgate.filelock.v1.unlock.mac", &kdf);
    (wrap_key, mac_key)
}

fn compute_delete_tag(
    delete_salt: &[u8; 32],
    delete_key: &str,
    lock_id: &str,
    rounds: u32,
) -> [u8; 32] {
    let kdf = derive_kdf_key("diskgate.filelock.v1.delete", delete_salt, delete_key, rounds);
    let mac_key = blake3::derive_key("diskgate.filelock.v1.delete.mac", &kdf);
    *blake3::keyed_hash(&mac_key, lock_id.as_bytes()).as_bytes()
}

fn derive_stream_keys(master_key: &[u8; 32], stream_nonce: &[u8; 32]) -> ([u8; 32], [u8; 32]) {
    let mut combined = [0u8; 64];
    combined[..32].copy_from_slice(master_key);
    combined[32..].copy_from_slice(stream_nonce);
    let enc_key = blake3::derive_key("diskgate.filelock.v1.payload.enc", &combined);
    let mac_key = blake3::derive_key("diskgate.filelock.v1.payload.mac", &combined);
    (enc_key, mac_key)
}

struct CipherWriter<W: Write> {
    inner: W,
    xof: blake3::OutputReader,
    mac: blake3::Hasher,
    keystream_buf: Vec<u8>,
}

impl<W: Write> CipherWriter<W> {
    fn new(
        mut inner: W,
        master_key: &[u8; 32],
        stream_nonce: &[u8; 32],
        header_bytes: &[u8],
    ) -> Result<Self, AppError> {
        if header_bytes.len() > MAX_HEADER_BYTES {
            return Err(AppError::InvalidInput(
                "Vault header exceeds maximum allowed size".to_string(),
            ));
        }
        let header_len_bytes = (header_bytes.len() as u32).to_le_bytes();
        inner.write_all(MAGIC)?;
        inner.write_all(&header_len_bytes)?;
        inner.write_all(header_bytes)?;

        let (enc_key, mac_key) = derive_stream_keys(master_key, stream_nonce);
        let mut xof_hasher = blake3::Hasher::new_keyed(&enc_key);
        xof_hasher.update(stream_nonce);
        let xof = xof_hasher.finalize_xof();

        let mut mac = blake3::Hasher::new_keyed(&mac_key);
        mac.update(MAGIC);
        mac.update(&header_len_bytes);
        mac.update(header_bytes);

        Ok(Self {
            inner,
            xof,
            mac,
            keystream_buf: vec![0u8; STREAM_CHUNK_BYTES],
        })
    }

    fn finish(mut self) -> Result<W, AppError> {
        let tag = *self.mac.finalize().as_bytes();
        self.inner.write_all(&tag)?;
        self.inner.flush()?;
        Ok(self.inner)
    }
}

impl<W: Write> Write for CipherWriter<W> {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        for chunk in buf.chunks(STREAM_CHUNK_BYTES) {
            let ks = &mut self.keystream_buf[..chunk.len()];
            self.xof.fill(ks);
            for (k_byte, &p_byte) in ks.iter_mut().zip(chunk.iter()) {
                *k_byte ^= p_byte;
            }
            self.inner.write_all(ks)?;
            self.mac.update(ks);
        }
        Ok(buf.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        self.inner.flush()
    }
}

struct CipherReader<R: Read> {
    inner: R,
    xof: blake3::OutputReader,
    keystream_buf: Vec<u8>,
}

impl<R: Read> CipherReader<R> {
    fn new(inner: R, master_key: &[u8; 32], stream_nonce: &[u8; 32]) -> Self {
        let (enc_key, _) = derive_stream_keys(master_key, stream_nonce);
        let mut xof_hasher = blake3::Hasher::new_keyed(&enc_key);
        xof_hasher.update(stream_nonce);
        Self {
            inner,
            xof: xof_hasher.finalize_xof(),
            keystream_buf: vec![0u8; STREAM_CHUNK_BYTES],
        }
    }
}

impl<R: Read> Read for CipherReader<R> {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        let cap = buf.len().min(STREAM_CHUNK_BYTES);
        let n = self.inner.read(&mut buf[..cap])?;
        if n > 0 {
            let ks = &mut self.keystream_buf[..n];
            self.xof.fill(ks);
            for (b, &k) in buf[..n].iter_mut().zip(ks.iter()) {
                *b ^= k;
            }
        }
        Ok(n)
    }
}

fn write_u8<W: Write>(w: &mut W, v: u8) -> Result<(), AppError> {
    w.write_all(&[v])?;
    Ok(())
}

fn write_u32<W: Write>(w: &mut W, v: u32) -> Result<(), AppError> {
    w.write_all(&v.to_le_bytes())?;
    Ok(())
}

fn write_u64<W: Write>(w: &mut W, v: u64) -> Result<(), AppError> {
    w.write_all(&v.to_le_bytes())?;
    Ok(())
}

fn write_str<W: Write>(w: &mut W, s: &str) -> Result<(), AppError> {
    let bytes = s.as_bytes();
    if bytes.len() > (u32::MAX as usize) {
        return Err(AppError::InvalidInput("String exceeds u32 length".to_string()));
    }
    write_u32(w, bytes.len() as u32)?;
    w.write_all(bytes)?;
    Ok(())
}

fn read_u8<R: Read>(r: &mut R) -> Result<u8, AppError> {
    let mut b = [0u8; 1];
    r.read_exact(&mut b)?;
    Ok(b[0])
}

fn read_u32<R: Read>(r: &mut R) -> Result<u32, AppError> {
    let mut b = [0u8; 4];
    r.read_exact(&mut b)?;
    Ok(u32::from_le_bytes(b))
}

fn read_u64<R: Read>(r: &mut R) -> Result<u64, AppError> {
    let mut b = [0u8; 8];
    r.read_exact(&mut b)?;
    Ok(u64::from_le_bytes(b))
}

fn read_str<R: Read>(r: &mut R, max_len: usize) -> Result<String, AppError> {
    let len = read_u32(r)? as usize;
    if len == 0 || len > max_len {
        return Err(AppError::Serialization(
            "Invalid path string length inside encrypted payload".to_string(),
        ));
    }
    let mut buf = vec![0u8; len];
    r.read_exact(&mut buf)?;
    String::from_utf8(buf).map_err(|_| {
        AppError::Serialization("Non-UTF8 path string inside encrypted payload".to_string())
    })
}

fn validate_single_basename(name: &str) -> Result<(), AppError> {
    if name.is_empty()
        || name == "."
        || name == ".."
        || name.contains('/')
        || name.contains('\\')
        || name.contains(':')
        || name.contains('\0')
    {
        return Err(AppError::SafetyViolation {
            path: name.to_string(),
            reason: "Invalid root basename inside encrypted container".to_string(),
        });
    }
    Ok(())
}

fn sanitize_relative_archive_path(rel: &str) -> Result<PathBuf, AppError> {
    if rel.is_empty() || rel.contains('\0') || rel.contains('\\') || rel.contains(':') {
        return Err(AppError::SafetyViolation {
            path: rel.to_string(),
            reason: "Invalid relative path inside encrypted container".to_string(),
        });
    }
    let p = Path::new(rel);
    let mut out = PathBuf::new();
    for comp in p.components() {
        match comp {
            Component::Normal(seg) => {
                let s = seg.to_string_lossy();
                if s.is_empty() || s == "." || s == ".." {
                    return Err(AppError::SafetyViolation {
                        path: rel.to_string(),
                        reason: "Disallowed relative segment inside encrypted container".to_string(),
                    });
                }
                out.push(seg);
            }
            _ => {
                return Err(AppError::SafetyViolation {
                    path: rel.to_string(),
                    reason: "Path traversal component rejected inside encrypted container"
                        .to_string(),
                });
            }
        }
    }
    if out.as_os_str().is_empty() {
        return Err(AppError::SafetyViolation {
            path: rel.to_string(),
            reason: "Empty relative path inside encrypted container".to_string(),
        });
    }
    Ok(out)
}

struct DirArchiveItem {
    is_dir: bool,
    rel_path: String,
    full_path: PathBuf,
    size_bytes: u64,
}

fn collect_directory_entries(root: &Path) -> Result<(Vec<DirArchiveItem>, u64), AppError> {
    let mut stack = vec![(root.to_path_buf(), String::new())];
    let mut items = Vec::new();
    let mut total_bytes = 0u64;

    while let Some((dir_path, rel_prefix)) = stack.pop() {
        let mut children: Vec<fs::DirEntry> = Vec::new();
        for entry_res in fs::read_dir(&dir_path)? {
            children.push(entry_res?);
        }
        children.sort_by_key(|e| e.file_name());

        for child in children {
            let child_path = child.path();
            let meta = fs::symlink_metadata(&child_path)?;
            if is_symlink_or_junction(&child_path, &meta) {
                return Err(AppError::SafetyViolation {
                    path: strip_verbatim_prefix(&child_path.to_string_lossy()),
                    reason: "Cannot lock directories containing symlinks or NTFS junctions"
                        .to_string(),
                });
            }
            let name = child.file_name().to_string_lossy().to_string();
            validate_single_basename(&name)?;
            let rel = if rel_prefix.is_empty() {
                name
            } else {
                format!("{}/{}", rel_prefix, name)
            };

            if meta.is_dir() {
                items.push(DirArchiveItem {
                    is_dir: true,
                    rel_path: rel.clone(),
                    full_path: child_path.clone(),
                    size_bytes: 0,
                });
                stack.push((child_path, rel));
            } else if meta.is_file() {
                let sz = meta.len();
                total_bytes = total_bytes.saturating_add(sz);
                items.push(DirArchiveItem {
                    is_dir: false,
                    rel_path: rel,
                    full_path: child_path,
                    size_bytes: sz,
                });
            }
        }
    }

    Ok((items, total_bytes))
}

fn validate_keys(unlock_key: &str, delete_key: &str) -> Result<(), AppError> {
    if unlock_key.trim().chars().count() < MIN_KEY_CHARS {
        return Err(AppError::InvalidInput(format!(
            "Unlock Key must be at least {} non-whitespace characters.",
            MIN_KEY_CHARS
        )));
    }
    if delete_key.trim().chars().count() < MIN_KEY_CHARS {
        return Err(AppError::InvalidInput(format!(
            "Delete Key must be at least {} non-whitespace characters.",
            MIN_KEY_CHARS
        )));
    }
    if unlock_key == delete_key {
        return Err(AppError::InvalidInput(
            "Unlock Key and Delete Key must be different.".to_string(),
        ));
    }
    Ok(())
}

pub fn read_public_header(dglock_path: &Path) -> Result<(VaultPublicHeader, Vec<u8>, u64), AppError> {
    let meta = fs::metadata(dglock_path).map_err(|e| {
        if e.kind() == std::io::ErrorKind::NotFound {
            AppError::NotFound(dglock_path.to_string_lossy().to_string())
        } else {
            AppError::Io(e.to_string())
        }
    })?;
    if !meta.is_file() {
        return Err(AppError::InvalidInput(
            "Selected .dglock target is not a regular file.".to_string(),
        ));
    }
    let total_len = meta.len();
    if total_len < 8 + 4 + 2 + 32 {
        return Err(AppError::InvalidInput(
            "File is too small to be a valid DiskGate .dglock container.".to_string(),
        ));
    }

    let mut file = File::open(dglock_path)?;
    let mut magic_buf = [0u8; 8];
    file.read_exact(&mut magic_buf)?;
    if &magic_buf != MAGIC {
        return Err(AppError::InvalidInput(
            "File does not have a valid DiskGate .dglock header.".to_string(),
        ));
    }

    let mut len_buf = [0u8; 4];
    file.read_exact(&mut len_buf)?;
    let header_len = u32::from_le_bytes(len_buf) as usize;
    if header_len == 0 || header_len > MAX_HEADER_BYTES {
        return Err(AppError::Serialization(
            "Invalid .dglock header length.".to_string(),
        ));
    }
    if total_len < (12 + header_len + 32) as u64 {
        return Err(AppError::Serialization(
            "Truncated .dglock container.".to_string(),
        ));
    }

    let mut header_bytes = vec![0u8; header_len];
    file.read_exact(&mut header_bytes)?;
    let header: VaultPublicHeader = serde_json::from_slice(&header_bytes)?;
    if header.version != 1 {
        return Err(AppError::InvalidInput(format!(
            "Unsupported .dglock format version {}.",
            header.version
        )));
    }
    if header.kdf_rounds < MIN_KDF_ROUNDS || header.kdf_rounds > MAX_KDF_ROUNDS {
        return Err(AppError::Serialization(
            "Out-of-range KDF rounds in .dglock header.".to_string(),
        ));
    }

    Ok((header, header_bytes, total_len))
}

fn load_registry_from(registry_path: &Path) -> Result<LockedItemsStore, AppError> {
    if !registry_path.exists() {
        return Ok(LockedItemsStore::default());
    }
    let raw = fs::read_to_string(registry_path)?;
    if raw.trim().is_empty() {
        return Ok(LockedItemsStore::default());
    }
    let store: LockedItemsStore = serde_json::from_str(&raw)?;
    Ok(store)
}

fn save_registry_to(registry_path: &Path, store: &LockedItemsStore) -> Result<(), AppError> {
    if let Some(parent) = registry_path.parent() {
        fs::create_dir_all(parent)?;
    }
    let json = serde_json::to_string_pretty(store)?;
    let tmp_path = registry_path.with_extension("json.tmp");
    fs::write(&tmp_path, json)?;
    fs::rename(&tmp_path, registry_path)?;
    Ok(())
}

fn upsert_registry_record(
    registry_path: &Path,
    record: LockedItemRecord,
) -> Result<(), AppError> {
    let mut store = load_registry_from(registry_path).unwrap_or_default();
    let norm_locked = normalize_windows_path(&record.locked_path);
    store.items.retain(|existing| {
        existing.lock_id != record.lock_id
            && normalize_windows_path(&existing.locked_path) != norm_locked
    });
    store.items.insert(0, record);
    save_registry_to(registry_path, &store)
}

fn remove_registry_record_by_path_or_id(
    registry_path: &Path,
    lock_id: &str,
    locked_path: &str,
) -> Result<(), AppError> {
    let mut store = load_registry_from(registry_path).unwrap_or_default();
    let norm_locked = normalize_windows_path(locked_path);
    store.items.retain(|existing| {
        existing.lock_id != lock_id
            && normalize_windows_path(&existing.locked_path) != norm_locked
    });
    save_registry_to(registry_path, &store)
}

pub fn list_locked_items_at(registry_path: &Path) -> Result<Vec<LockedItemRecord>, AppError> {
    let store = load_registry_from(registry_path)?;
    let mut out = Vec::with_capacity(store.items.len());
    for mut item in store.items {
        let p = Path::new(&item.locked_path);
        if let Ok(meta) = fs::metadata(p) {
            item.exists_on_disk = meta.is_file();
            item.container_size_bytes = meta.len();
        } else {
            item.exists_on_disk = false;
        }
        out.push(item);
    }
    Ok(out)
}

pub fn list_locked_items() -> Result<Vec<LockedItemRecord>, AppError> {
    let reg = default_locked_registry_path()?;
    list_locked_items_at(&reg)
}

pub fn prune_missing_locked_item_at(
    registry_path: &Path,
    lock_id: &str,
) -> Result<bool, AppError> {
    let mut store = load_registry_from(registry_path)?;
    let before = store.items.len();
    for item in &store.items {
        if item.lock_id == lock_id && Path::new(&item.locked_path).exists() {
            return Err(AppError::SafetyViolation {
                path: item.locked_path.clone(),
                reason: "Locked .dglock container still exists on disk. Enter the Unlock Key or Delete Key to process it.".to_string(),
            });
        }
    }
    store.items.retain(|i| i.lock_id != lock_id);
    let removed = store.items.len() < before;
    if removed {
        save_registry_to(registry_path, &store)?;
    }
    Ok(removed)
}

pub fn prune_missing_locked_item(lock_id: &str) -> Result<bool, AppError> {
    let reg = default_locked_registry_path()?;
    prune_missing_locked_item_at(&reg, lock_id)
}

pub fn import_locked_container_at(
    dglock_raw_path: &str,
    registry_path: &Path,
) -> Result<LockedItemRecord, AppError> {
    let cleaned = strip_verbatim_prefix(dglock_raw_path.trim());
    let path = PathBuf::from(&cleaned);
    let (header, _, total_len) = read_public_header(&path)?;
    let canonical = fs::canonicalize(&path).unwrap_or(path);
    let display_locked = strip_verbatim_prefix(&canonical.to_string_lossy());
    let parent = canonical
        .parent()
        .map(|p| p.to_path_buf())
        .unwrap_or_else(|| PathBuf::from("."));
    let inferred_original = strip_verbatim_prefix(&parent.join(&header.display_name).to_string_lossy());

    let record = LockedItemRecord {
        lock_id: header.lock_id,
        display_name: header.display_name,
        locked_path: display_locked,
        original_path: inferred_original,
        item_kind: header.item_kind,
        original_size_bytes: header.original_size_bytes,
        container_size_bytes: total_len,
        entry_count: header.entry_count,
        locked_at: header.locked_at,
        hint: header.hint,
        exists_on_disk: true,
    };
    upsert_registry_record(registry_path, record.clone())?;
    Ok(record)
}

pub fn import_locked_container(dglock_raw_path: &str) -> Result<LockedItemRecord, AppError> {
    let reg = default_locked_registry_path()?;
    import_locked_container_at(dglock_raw_path, &reg)
}

pub fn lock_path_with_keys(req: LockPathRequest) -> Result<LockedItemRecord, AppError> {
    let reg = default_locked_registry_path()?;
    let audit = default_audit_log_path()?;
    lock_path_with_keys_internal(req, DEFAULT_KDF_ROUNDS, &reg, &audit)
}

pub(crate) fn lock_path_with_keys_internal(
    req: LockPathRequest,
    kdf_rounds: u32,
    registry_path: &Path,
    audit_log_path: &Path,
) -> Result<LockedItemRecord, AppError> {
    if !req.confirmed_by_user {
        return Err(AppError::SafetyViolation {
            path: req.path,
            reason: "File locking requires explicit user confirmation.".to_string(),
        });
    }
    validate_keys(&req.unlock_key, &req.delete_key)?;

    let cleanup_mode = req.original_cleanup_mode.as_str();
    if cleanup_mode != "recycle_bin" && cleanup_mode != "permanent" {
        return Err(AppError::InvalidInput(format!(
            "Unsupported original cleanup mode '{}'.",
            cleanup_mode
        )));
    }
    if cleanup_mode == "permanent" && !req.permanent_erase_confirmed {
        return Err(AppError::SafetyViolation {
            path: req.path,
            reason: "Permanent removal of original plaintext requires explicit opt-in confirmation."
                .to_string(),
        });
    }

    let trimmed_raw = req.path.trim();
    if trimmed_raw.to_ascii_lowercase().ends_with(".dglock") {
        return Err(AppError::InvalidInput(
            "Target is already a .dglock encrypted container.".to_string(),
        ));
    }

    let validated = validate_path_for_deletion(
        Path::new(trimmed_raw),
        &GuardOptions {
            allow_git_override: req.allow_git_override,
        },
    )?;

    if let Some(dg_dir) = diskgate_data_dir_norm() {
        if validated.normalized == dg_dir
            || validated.normalized.starts_with(&format!(r"{}\", dg_dir))
        {
            return Err(AppError::SafetyViolation {
                path: strip_verbatim_prefix(&validated.trash_path.to_string_lossy()),
                reason: "DiskGate's own configuration and audit directory cannot be locked."
                    .to_string(),
            });
        }
    }

    let source_path = &validated.canonical_path;
    let display_original = strip_verbatim_prefix(&validated.trash_path.to_string_lossy());
    let root_name = source_path
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .ok_or_else(|| AppError::InvalidInput("Could not determine target filename.".to_string()))?;
    validate_single_basename(&root_name)?;

    let parent_dir = validated
        .trash_path
        .parent()
        .ok_or_else(|| AppError::InvalidInput("Target path has no parent directory.".to_string()))?;

    let final_dglock_path = parent_dir.join(format!("{}.dglock", root_name));
    if final_dglock_path.exists() {
        return Err(AppError::InvalidInput(format!(
            "Locked container '{}' already exists. Unlock or move it first.",
            final_dglock_path.to_string_lossy()
        )));
    }

    let seq = LOCK_SEQ.fetch_add(1, Ordering::Relaxed);
    let now = Utc::now();
    let lock_id = format!("lock-{}-{}", now.timestamp_millis(), seq);
    let tmp_dglock_path = parent_dir.join(format!(".{}.{}.dglock.tmp", root_name, lock_id));

    let (dir_entries, original_size_bytes, entry_count, item_kind) = if validated.is_dir {
        let (entries, total_bytes) = collect_directory_entries(source_path)?;
        let count = entries.len() as u64;
        (Some(entries), total_bytes, count, "dir".to_string())
    } else {
        let sz = fs::metadata(source_path)?.len();
        (None, sz, 1u64, "file".to_string())
    };

    let master_key = random_32()?;
    let unlock_salt = random_32()?;
    let delete_salt = random_32()?;
    let stream_nonce = random_32()?;

    let (wrap_key, unlock_mac_key) =
        compute_unlock_slot(&unlock_salt, &req.unlock_key, kdf_rounds);
    let mut wrapped_master_key = [0u8; 32];
    for i in 0..32 {
        wrapped_master_key[i] = master_key[i] ^ wrap_key[i];
    }
    let unlock_tag = *blake3::keyed_hash(&unlock_mac_key, &wrapped_master_key).as_bytes();
    let delete_tag = compute_delete_tag(&delete_salt, &req.delete_key, &lock_id, kdf_rounds);

    let clean_hint = req
        .hint
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.chars().take(140).collect::<String>());

    let locked_at = now.to_rfc3339();
    let header = VaultPublicHeader {
        version: 1,
        lock_id: lock_id.clone(),
        item_kind: item_kind.clone(),
        display_name: root_name.clone(),
        original_size_bytes,
        entry_count,
        locked_at: locked_at.clone(),
        hint: clean_hint.clone(),
        kdf_rounds,
        unlock_salt_hex: encode_hex_32(&unlock_salt),
        wrapped_master_key_hex: encode_hex_32(&wrapped_master_key),
        unlock_tag_hex: encode_hex_32(&unlock_tag),
        delete_salt_hex: encode_hex_32(&delete_salt),
        delete_tag_hex: encode_hex_32(&delete_tag),
        stream_nonce_hex: encode_hex_32(&stream_nonce),
    };
    let header_bytes = serde_json::to_vec(&header)?;

    let write_res = (|| -> Result<(), AppError> {
        let out_file = File::create(&tmp_dglock_path)?;
        let buf_writer = BufWriter::with_capacity(STREAM_CHUNK_BYTES, out_file);
        let mut cipher =
            CipherWriter::new(buf_writer, &master_key, &stream_nonce, &header_bytes)?;

        write_str(&mut cipher, &root_name)?;
        if let Some(entries) = dir_entries {
            write_u8(&mut cipher, KIND_TAG_DIR)?;
            write_u64(&mut cipher, entries.len() as u64)?;
            for entry in entries {
                if entry.is_dir {
                    write_u8(&mut cipher, ENTRY_TAG_DIR)?;
                    write_str(&mut cipher, &entry.rel_path)?;
                } else {
                    write_u8(&mut cipher, ENTRY_TAG_FILE)?;
                    write_str(&mut cipher, &entry.rel_path)?;
                    write_u64(&mut cipher, entry.size_bytes)?;
                    let mut src = File::open(&entry.full_path)?;
                    copy_exact_bytes(&mut src, &mut cipher, entry.size_bytes)?;
                }
            }
        } else {
            write_u8(&mut cipher, KIND_TAG_FILE)?;
            write_u64(&mut cipher, original_size_bytes)?;
            let mut src = File::open(source_path)?;
            copy_exact_bytes(&mut src, &mut cipher, original_size_bytes)?;
        }

        write_u32(&mut cipher, EOF_SENTINEL)?;
        let buf_writer = cipher.finish()?;
        let out_file = buf_writer
            .into_inner()
            .map_err(|e| AppError::Io(e.error().to_string()))?;
        out_file.sync_all()?;
        Ok(())
    })();

    if let Err(err) = write_res {
        let _ = fs::remove_file(&tmp_dglock_path);
        return Err(err);
    }

    // Verify public header parses cleanly before touching original plaintext
    if let Err(err) = read_public_header(&tmp_dglock_path) {
        let _ = fs::remove_file(&tmp_dglock_path);
        return Err(err);
    }

    if let Err(err) = fs::rename(&tmp_dglock_path, &final_dglock_path) {
        let _ = fs::remove_file(&tmp_dglock_path);
        return Err(AppError::Io(err.to_string()));
    }

    // Remove plaintext original using requested cleanup mode; roll back container if removal fails
    let remove_orig_res: Result<(), AppError> = if cleanup_mode == "permanent" {
        force_remove_tree(source_path).map_err(|e| AppError::Io(e.to_string()))
    } else {
        #[cfg(windows)]
        let _com = crate::safety::executor::StaComGuard::enter();
        trash::delete(&validated.trash_path).map_err(|e| {
            AppError::TrashError(format!(
                "Could not move original item to Recycle Bin ({}). Close apps using the item or opt into permanent original removal.",
                e
            ))
        })
    };

    if let Err(err) = remove_orig_res {
        let _ = fs::remove_file(&final_dglock_path);
        let _ = record_audit_event(
            audit_log_path,
            "file_lock",
            &display_original,
            original_size_bytes,
            "failed",
            Some(err.to_string()),
            "file_lock",
        );
        return Err(err);
    }

    let container_size_bytes = fs::metadata(&final_dglock_path)
        .map(|m| m.len())
        .unwrap_or(0);
    let display_locked = strip_verbatim_prefix(&final_dglock_path.to_string_lossy());

    let record = LockedItemRecord {
        lock_id,
        display_name: root_name,
        locked_path: display_locked.clone(),
        original_path: display_original,
        item_kind,
        original_size_bytes,
        container_size_bytes,
        entry_count,
        locked_at,
        hint: clean_hint,
        exists_on_disk: true,
    };

    upsert_registry_record(registry_path, record.clone())?;
    let _ = record_audit_event(
        audit_log_path,
        "file_lock",
        &display_locked,
        original_size_bytes,
        if cleanup_mode == "permanent" {
            "locked_original_erased"
        } else {
            "locked_original_recycled"
        },
        None,
        "file_lock",
    );

    Ok(record)
}

fn copy_exact_bytes<R: Read, W: Write>(
    reader: &mut R,
    writer: &mut W,
    expected_len: u64,
) -> Result<(), AppError> {
    let mut remaining = expected_len;
    let mut buf = vec![0u8; STREAM_CHUNK_BYTES];
    while remaining > 0 {
        let to_read = (remaining as usize).min(STREAM_CHUNK_BYTES);
        let n = reader.read(&mut buf[..to_read])?;
        if n == 0 {
            return Err(AppError::Io(
                "Source file changed size while streaming into encrypted container.".to_string(),
            ));
        }
        writer.write_all(&buf[..n])?;
        remaining -= n as u64;
    }
    Ok(())
}

fn verify_full_container_mac(
    dglock_path: &Path,
    master_key: &[u8; 32],
    stream_nonce: &[u8; 32],
    header_bytes: &[u8],
    total_len: u64,
) -> Result<u64, AppError> {
    let prefix_len = 12u64 + (header_bytes.len() as u64);
    if total_len < prefix_len + 32 {
        return Err(AppError::Serialization(
            "Truncated .dglock container.".to_string(),
        ));
    }
    let ciphertext_len = total_len - prefix_len - 32;
    let (_, mac_key) = derive_stream_keys(master_key, stream_nonce);
    let mut mac = blake3::Hasher::new_keyed(&mac_key);
    mac.update(MAGIC);
    mac.update(&(header_bytes.len() as u32).to_le_bytes());
    mac.update(header_bytes);

    let mut file = File::open(dglock_path)?;
    file.seek(SeekFrom::Start(prefix_len))?;

    let mut remaining = ciphertext_len;
    let mut buf = vec![0u8; STREAM_CHUNK_BYTES];
    while remaining > 0 {
        let to_read = (remaining as usize).min(STREAM_CHUNK_BYTES);
        file.read_exact(&mut buf[..to_read])?;
        mac.update(&buf[..to_read]);
        remaining -= to_read as u64;
    }

    let mut stored_tag = [0u8; 32];
    file.read_exact(&mut stored_tag)?;
    let computed_tag = *mac.finalize().as_bytes();

    if !constant_time_eq_32(&computed_tag, &stored_tag) {
        return Err(AppError::SafetyViolation {
            path: strip_verbatim_prefix(&dglock_path.to_string_lossy()),
            reason: "Integrity check failed: locked container is corrupted or tampered with."
                .to_string(),
        });
    }

    Ok(ciphertext_len)
}

pub fn submit_locked_item_key(
    dglock_raw_path: &str,
    candidate_key: &str,
) -> Result<SubmitLockKeyResult, AppError> {
    let reg = default_locked_registry_path()?;
    let audit = default_audit_log_path()?;
    submit_locked_item_key_internal(dglock_raw_path, candidate_key, &reg, &audit)
}

pub(crate) fn submit_locked_item_key_internal(
    dglock_raw_path: &str,
    candidate_key: &str,
    registry_path: &Path,
    audit_log_path: &Path,
) -> Result<SubmitLockKeyResult, AppError> {
    if candidate_key.trim().is_empty() {
        return Err(AppError::InvalidInput("Please enter a key.".to_string()));
    }

    let cleaned = strip_verbatim_prefix(dglock_raw_path.trim());
    let dglock_path = PathBuf::from(&cleaned);
    let (header, header_bytes, total_len) = read_public_header(&dglock_path)?;
    let canonical_dglock = fs::canonicalize(&dglock_path).unwrap_or(dglock_path.clone());
    let display_locked = strip_verbatim_prefix(&canonical_dglock.to_string_lossy());

    let unlock_salt = decode_hex_32(&header.unlock_salt_hex)?;
    let wrapped_master_key = decode_hex_32(&header.wrapped_master_key_hex)?;
    let expected_unlock_tag = decode_hex_32(&header.unlock_tag_hex)?;
    let delete_salt = decode_hex_32(&header.delete_salt_hex)?;
    let expected_delete_tag = decode_hex_32(&header.delete_tag_hex)?;
    let stream_nonce = decode_hex_32(&header.stream_nonce_hex)?;

    // Always evaluate both slots so execution timing does not distinguish Unlock vs Delete vs Invalid
    let (cand_wrap_key, cand_unlock_mac_key) =
        compute_unlock_slot(&unlock_salt, candidate_key, header.kdf_rounds);
    let cand_unlock_tag =
        *blake3::keyed_hash(&cand_unlock_mac_key, &wrapped_master_key).as_bytes();
    let cand_delete_tag = compute_delete_tag(
        &delete_salt,
        candidate_key,
        &header.lock_id,
        header.kdf_rounds,
    );

    let is_unlock = constant_time_eq_32(&cand_unlock_tag, &expected_unlock_tag);
    let is_delete = constant_time_eq_32(&cand_delete_tag, &expected_delete_tag);

    if is_delete && !is_unlock {
        let _ = record_audit_event(
            audit_log_path,
            "file_lock_delete_key",
            &display_locked,
            total_len,
            "delete_authorized",
            None,
            "file_lock",
        );
        return Ok(SubmitLockKeyResult {
            outcome: "delete_key_matched".to_string(),
            lock_id: header.lock_id,
            display_name: header.display_name,
            locked_path: display_locked,
            restored_path: None,
            container_size_bytes: total_len,
            item_kind: header.item_kind,
        });
    }

    if !is_unlock {
        let _ = record_audit_event(
            audit_log_path,
            "file_lock_auth",
            &display_locked,
            total_len,
            "denied",
            Some("Incorrect key supplied".to_string()),
            "file_lock",
        );
        return Err(AppError::InvalidInput(
            "Incorrect key: matched neither the Unlock Key nor the Delete Key.".to_string(),
        ));
    }

    // Unwrap master content key and verify full container MAC before restoring anything
    let mut master_key = [0u8; 32];
    for i in 0..32 {
        master_key[i] = wrapped_master_key[i] ^ cand_wrap_key[i];
    }

    let ciphertext_len = verify_full_container_mac(
        &canonical_dglock,
        &master_key,
        &stream_nonce,
        &header_bytes,
        total_len,
    )?;

    let parent_dir = canonical_dglock.parent().ok_or_else(|| {
        AppError::InvalidInput("Locked container path has no parent directory.".to_string())
    })?;

    let prefix_len = 12u64 + (header_bytes.len() as u64);
    let mut file = File::open(&canonical_dglock)?;
    file.seek(SeekFrom::Start(prefix_len))?;
    let limited = BufReader::with_capacity(STREAM_CHUNK_BYTES, file).take(ciphertext_len);
    let mut cipher = CipherReader::new(limited, &master_key, &stream_nonce);

    let root_name = read_str(&mut cipher, 1024)?;
    validate_single_basename(&root_name)?;

    let target_restore_path = parent_dir.join(&root_name);
    let display_restored = strip_verbatim_prefix(&target_restore_path.to_string_lossy());
    if target_restore_path.exists() {
        return Err(AppError::InvalidInput(format!(
            "Destination '{}' already exists. Move or rename the existing item before unlocking.",
            display_restored
        )));
    }

    let staging_path = parent_dir.join(format!(".diskgate-restore-{}.tmp", header.lock_id));
    if staging_path.exists() {
        let _ = force_remove_tree(&staging_path);
    }

    let extract_res = (|| -> Result<(), AppError> {
        let kind_tag = read_u8(&mut cipher)?;
        match kind_tag {
            KIND_TAG_FILE => {
                let file_len = read_u64(&mut cipher)?;
                let out_file = File::create(&staging_path)?;
                let mut writer = BufWriter::with_capacity(STREAM_CHUNK_BYTES, out_file);
                copy_exact_bytes(&mut cipher, &mut writer, file_len)?;
                writer.flush()?;
                let out_file = writer
                    .into_inner()
                    .map_err(|e| AppError::Io(e.error().to_string()))?;
                out_file.sync_all()?;
            }
            KIND_TAG_DIR => {
                fs::create_dir_all(&staging_path)?;
                let count = read_u64(&mut cipher)?;
                for _ in 0..count {
                    let entry_tag = read_u8(&mut cipher)?;
                    let rel_str = read_str(&mut cipher, 4096)?;
                    let safe_rel = sanitize_relative_archive_path(&rel_str)?;
                    let dest = staging_path.join(safe_rel);
                    match entry_tag {
                        ENTRY_TAG_DIR => {
                            fs::create_dir_all(&dest)?;
                        }
                        ENTRY_TAG_FILE => {
                            let file_len = read_u64(&mut cipher)?;
                            if let Some(p) = dest.parent() {
                                fs::create_dir_all(p)?;
                            }
                            let out_file = File::create(&dest)?;
                            let mut writer = BufWriter::with_capacity(STREAM_CHUNK_BYTES, out_file);
                            copy_exact_bytes(&mut cipher, &mut writer, file_len)?;
                            writer.flush()?;
                            let out_file = writer
                                .into_inner()
                                .map_err(|e| AppError::Io(e.error().to_string()))?;
                            out_file.sync_all()?;
                        }
                        other => {
                            return Err(AppError::Serialization(format!(
                                "Unknown archive entry tag {} in encrypted payload.",
                                other
                            )));
                        }
                    }
                }
            }
            other => {
                return Err(AppError::Serialization(format!(
                    "Unknown root item tag {} in encrypted payload.",
                    other
                )));
            }
        }

        let sentinel = read_u32(&mut cipher)?;
        if sentinel != EOF_SENTINEL {
            return Err(AppError::Serialization(
                "Encrypted payload end-of-stream sentinel mismatch.".to_string(),
            ));
        }
        Ok(())
    })();

    if let Err(err) = extract_res {
        let _ = force_remove_tree(&staging_path);
        return Err(err);
    }

    if let Err(err) = fs::rename(&staging_path, &target_restore_path) {
        let _ = force_remove_tree(&staging_path);
        return Err(AppError::Io(err.to_string()));
    }

    // Restored target is safely on disk; remove the .dglock container and update registry + audit log
    fs::remove_file(&canonical_dglock)?;
    let _ = remove_registry_record_by_path_or_id(
        registry_path,
        &header.lock_id,
        &display_locked,
    );
    let _ = record_audit_event(
        audit_log_path,
        "file_unlock",
        &display_restored,
        header.original_size_bytes,
        "unlocked",
        None,
        "file_lock",
    );

    Ok(SubmitLockKeyResult {
        outcome: "unlocked".to_string(),
        lock_id: header.lock_id,
        display_name: header.display_name,
        locked_path: display_locked,
        restored_path: Some(display_restored),
        container_size_bytes: total_len,
        item_kind: header.item_kind,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::safety::executor::read_audit_log;
    use tempfile::TempDir;

    const TEST_ROUNDS: u32 = 1_024;

    #[test]
    fn locks_and_unlocks_single_file_round_trip() {
        let tmp = TempDir::new().unwrap();
        let reg_path = tmp.path().join("locked_items.json");
        let audit_path = tmp.path().join("audit.jsonl");
        let secret_file = tmp.path().join("contract_2026.txt");
        let payload = b"Confidential project milestone notes - 1234567890";
        fs::write(&secret_file, payload).unwrap();

        let locked = lock_path_with_keys_internal(
            LockPathRequest {
                path: secret_file.to_string_lossy().to_string(),
                unlock_key: "alpha-unlock-99".to_string(),
                delete_key: "omega-delete-77".to_string(),
                hint: Some("Work contract".to_string()),
                confirmed_by_user: true,
                allow_git_override: false,
                original_cleanup_mode: "permanent".to_string(),
                permanent_erase_confirmed: true,
            },
            TEST_ROUNDS,
            &reg_path,
            &audit_path,
        )
        .unwrap();

        assert!(!secret_file.exists());
        let dglock_path = PathBuf::from(&locked.locked_path);
        assert!(dglock_path.exists());
        let raw_cipher = fs::read(&dglock_path).unwrap();
        assert!(!raw_cipher
            .windows(payload.len())
            .any(|window| window == payload));

        let listed = list_locked_items_at(&reg_path).unwrap();
        assert_eq!(listed.len(), 1);
        assert!(listed[0].exists_on_disk);

        // Wrong key is rejected and audited
        let wrong = submit_locked_item_key_internal(
            &locked.locked_path,
            "wrong-passphrase",
            &reg_path,
            &audit_path,
        );
        assert!(matches!(wrong, Err(AppError::InvalidInput(_))));
        assert!(dglock_path.exists());

        // Delete key authorizes review modal without decrypting or modifying container
        let del_match = submit_locked_item_key_internal(
            &locked.locked_path,
            "omega-delete-77",
            &reg_path,
            &audit_path,
        )
        .unwrap();
        assert_eq!(del_match.outcome, "delete_key_matched");
        assert!(del_match.restored_path.is_none());
        assert!(dglock_path.exists());
        assert!(!secret_file.exists());

        // Unlock key restores exact original bytes and removes .dglock
        let unlocked = submit_locked_item_key_internal(
            &locked.locked_path,
            "alpha-unlock-99",
            &reg_path,
            &audit_path,
        )
        .unwrap();
        assert_eq!(unlocked.outcome, "unlocked");
        assert!(!dglock_path.exists());
        assert!(secret_file.exists());
        assert_eq!(fs::read(&secret_file).unwrap(), payload);
        assert!(list_locked_items_at(&reg_path).unwrap().is_empty());

        let logs = read_audit_log(&audit_path, None).unwrap();
        assert_eq!(logs.len(), 4);
    }

    #[test]
    fn locks_and_unlocks_nested_directory_with_empty_subdirs() {
        let tmp = TempDir::new().unwrap();
        let reg_path = tmp.path().join("locked_items.json");
        let audit_path = tmp.path().join("audit.jsonl");

        let folder = tmp.path().join("vault_bundle");
        let sub_a = folder.join("docs").join("2026");
        let sub_empty = folder.join("empty_folder");
        fs::create_dir_all(&sub_a).unwrap();
        fs::create_dir_all(&sub_empty).unwrap();
        fs::write(folder.join("root.bin"), [1u8, 2, 3, 4, 255, 0, 128]).unwrap();
        fs::write(sub_a.join("notes.md"), b"# Private roadmap").unwrap();

        let locked = lock_path_with_keys_internal(
            LockPathRequest {
                path: folder.to_string_lossy().to_string(),
                unlock_key: "dir-unlock-key".to_string(),
                delete_key: "dir-delete-key".to_string(),
                hint: None,
                confirmed_by_user: true,
                allow_git_override: false,
                original_cleanup_mode: "permanent".to_string(),
                permanent_erase_confirmed: true,
            },
            TEST_ROUNDS,
            &reg_path,
            &audit_path,
        )
        .unwrap();

        assert!(!folder.exists());
        assert_eq!(locked.item_kind, "dir");

        let unlocked = submit_locked_item_key_internal(
            &locked.locked_path,
            "dir-unlock-key",
            &reg_path,
            &audit_path,
        )
        .unwrap();
        assert_eq!(unlocked.outcome, "unlocked");
        assert!(sub_empty.is_dir());
        assert_eq!(
            fs::read(folder.join("root.bin")).unwrap(),
            vec![1u8, 2, 3, 4, 255, 0, 128]
        );
        assert_eq!(
            fs::read(sub_a.join("notes.md")).unwrap(),
            b"# Private roadmap"
        );
    }

    #[test]
    fn detects_tampered_ciphertext_and_rejects_same_keys_or_protected_paths() {
        let tmp = TempDir::new().unwrap();
        let reg_path = tmp.path().join("locked_items.json");
        let audit_path = tmp.path().join("audit.jsonl");
        let file_path = tmp.path().join("tamper_test.txt");
        fs::write(&file_path, b"Integrity protected payload").unwrap();

        // Identical unlock & delete keys must fail
        let same_key_err = lock_path_with_keys_internal(
            LockPathRequest {
                path: file_path.to_string_lossy().to_string(),
                unlock_key: "duplicate-key".to_string(),
                delete_key: "duplicate-key".to_string(),
                hint: None,
                confirmed_by_user: true,
                allow_git_override: false,
                original_cleanup_mode: "permanent".to_string(),
                permanent_erase_confirmed: true,
            },
            TEST_ROUNDS,
            &reg_path,
            &audit_path,
        );
        assert!(matches!(same_key_err, Err(AppError::InvalidInput(_))));

        // Protected Windows system path must be blocked
        #[cfg(windows)]
        {
            let sys_err = lock_path_with_keys_internal(
                LockPathRequest {
                    path: r"C:\Windows\System32".to_string(),
                    unlock_key: "valid-unlock".to_string(),
                    delete_key: "valid-delete".to_string(),
                    hint: None,
                    confirmed_by_user: true,
                    allow_git_override: false,
                    original_cleanup_mode: "recycle_bin".to_string(),
                    permanent_erase_confirmed: false,
                },
                TEST_ROUNDS,
                &reg_path,
                &audit_path,
            );
            assert!(matches!(sys_err, Err(AppError::SafetyViolation { .. })));
        }

        let locked = lock_path_with_keys_internal(
            LockPathRequest {
                path: file_path.to_string_lossy().to_string(),
                unlock_key: "good-unlock".to_string(),
                delete_key: "good-delete".to_string(),
                hint: None,
                confirmed_by_user: true,
                allow_git_override: false,
                original_cleanup_mode: "permanent".to_string(),
                permanent_erase_confirmed: true,
            },
            TEST_ROUNDS,
            &reg_path,
            &audit_path,
        )
        .unwrap();

        // Flip 1 bit near the ciphertext body (before trailing 32-byte MAC)
        let mut bytes = fs::read(&locked.locked_path).unwrap();
        let target_idx = bytes.len() - 40;
        bytes[target_idx] ^= 0x01;
        fs::write(&locked.locked_path, &bytes).unwrap();

        let tampered = submit_locked_item_key_internal(
            &locked.locked_path,
            "good-unlock",
            &reg_path,
            &audit_path,
        );
        assert!(matches!(tampered, Err(AppError::SafetyViolation { .. })));
        assert!(!file_path.exists());
    }
}
