use super::chapter_media_blocking;
use super::manifest::is_safe_manifest_media_file_name;
use super::media::{
    open_archive_reader_with_reported_len, regular_file_len, ArchiveReaderOpenError,
};
use super::paths::{
    media_root, safe_relative_storage_path, validate_chapter_dir_under_storage_root,
    CHAPTER_CONTENT_HTML_FILE, CHAPTER_CONTENT_PDF_FILE, CHAPTER_MEDIA_MANIFEST_FILE,
    CHAPTER_PARTIAL_CONTENT_FILE, MAX_CHAPTER_MEDIA_MANIFEST_BYTES, MEDIA_ARCHIVE_FILE,
};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet},
    fs::{self, File},
    io::{self, Read},
    path::{Path, PathBuf},
};
use tauri::AppHandle;
use zip::ZipArchive;

const MAX_ENTRY: u64 = 256 * 1024 * 1024;
const MAX_ARCHIVE: u64 = 512 * 1024 * 1024;
const MAX_TOTAL: u64 = 2 * 1024 * 1024 * 1024;
const MAX_FILES: usize = 100_000;
const PAYLOAD_NAMES: &[&str] = &[
    CHAPTER_CONTENT_HTML_FILE,
    CHAPTER_CONTENT_PDF_FILE,
    CHAPTER_PARTIAL_CONTENT_FILE,
    "content.html.tmp",
    "content.pdf.tmp",
    ".chapter-content.partial.tmp",
    MEDIA_ARCHIVE_FILE,
    "media.zip.tmp",
    "media.zip.tmp.zip",
    "media.zip.bak",
    "media.zip.rollback",
];

#[derive(Clone, Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PayloadDigest {
    pub sha256: String,
    pub bytes: u64,
}
#[derive(Clone, Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredAsset {
    pub key: String,
    pub sha256: String,
    pub bytes: u64,
}
#[derive(Clone, Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChapterPayloadSnapshot {
    pub body: Option<PayloadDigest>,
    pub expected_asset_keys: Option<Vec<String>>,
    pub stored_assets: Vec<StoredAsset>,
    pub payload_hash: Option<String>,
    pub fingerprint: String,
    pub payload_bytes: u64,
    pub content_bytes: u64,
    pub media_bytes: u64,
    pub media_complete: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct CachedChapterPayloadDigest {
    pub storage_dir: String,
    pub storage_signature: String,
    pub body_sha256: String,
    pub body_bytes: u64,
    pub payload_hash: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct ResolvedChapterPayloadDigest {
    pub storage_dir: String,
    pub storage_signature: String,
    pub body_sha256: String,
    pub body_bytes: u64,
    pub payload_hash: String,
    pub cache_hit: bool,
}

pub(crate) fn compute_payload_hash(
    body: Option<&PayloadDigest>,
    expected_asset_keys: Option<&[String]>,
    stored_assets: &[StoredAsset],
) -> String {
    let sorted_expected = expected_asset_keys.map(|keys| {
        let mut cloned = keys.to_vec();
        cloned.sort();
        cloned
    });
    let mut sorted_stored: Vec<&StoredAsset> = stored_assets.iter().collect();
    sorted_stored.sort_by(|left, right| left.key.cmp(&right.key));
    let canonical = serde_json::json!([
        body.map(|item| serde_json::json!([item.sha256, item.bytes])),
        sorted_expected,
        sorted_stored
            .into_iter()
            .map(|asset| serde_json::json!([asset.key, asset.sha256, asset.bytes]))
            .collect::<Vec<_>>(),
    ]);
    let encoded = serde_json::to_string(&canonical).expect("canonical payload hash json");
    Sha256::digest(encoded.as_bytes())
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

fn format_file_stat_signature(relative: &str, meta: &fs::Metadata) -> String {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        format!(
            "{relative}:{}:{}:{}:{}:{}:{}:{}",
            meta.dev(),
            meta.ino(),
            meta.len(),
            meta.mtime(),
            meta.mtime_nsec(),
            meta.ctime(),
            meta.ctime_nsec()
        )
    }
    #[cfg(not(unix))]
    {
        let (secs, nanos) = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|d| (d.as_secs(), d.subsec_nanos()))
            .unwrap_or((0, 0));
        format!("{relative}:{}:{secs}:{nanos}", meta.len())
    }
}

/// Stat-only signature over all chapter payload files and `manifest.json`.
/// Returns `Ok(None)` when no non-empty chapter body exists on disk.
pub(crate) fn compute_storage_signature(dir: &Path) -> Result<Option<String>, String> {
    match fs::symlink_metadata(dir) {
        Ok(meta) if meta.file_type().is_dir() => {}
        Ok(_) => return Err("chapter path is not a regular directory".into()),
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(format!("inspect chapter directory: {e}")),
    }

    let mut entries: Vec<(String, fs::Metadata)> = Vec::new();
    let mut has_html = false;
    let mut has_pdf = false;
    let mut html_len = 0u64;
    let mut pdf_len = 0u64;
    let mut partial_len = 0u64;

    for name in PAYLOAD_NAMES
        .iter()
        .copied()
        .chain(std::iter::once(CHAPTER_MEDIA_MANIFEST_FILE))
    {
        let path = dir.join(name);
        match fs::symlink_metadata(&path) {
            Ok(meta) if meta.file_type().is_file() => {
                match name {
                    CHAPTER_CONTENT_HTML_FILE => {
                        has_html = true;
                        html_len = meta.len();
                    }
                    CHAPTER_CONTENT_PDF_FILE => {
                        has_pdf = true;
                        pdf_len = meta.len();
                    }
                    CHAPTER_PARTIAL_CONTENT_FILE => {
                        partial_len = meta.len();
                    }
                    _ => {}
                }
                entries.push((name.to_string(), meta));
            }
            Ok(_) => return Err(format!("not a regular file: {}", path.display())),
            Err(e) if e.kind() == io::ErrorKind::NotFound => {}
            Err(e) => return Err(format!("inspect {}: {e}", path.display())),
        }
    }

    if has_html && has_pdf {
        return Err("multiple published chapter bodies are present".into());
    }

    let active_body_len = if has_html {
        html_len
    } else if has_pdf {
        pdf_len
    } else {
        partial_len
    };
    if active_body_len == 0 {
        return Ok(None);
    }

    let media = dir.join("media");
    match fs::symlink_metadata(&media) {
        Ok(meta) if meta.file_type().is_dir() => {
            for entry in fs::read_dir(&media).map_err(|e| format!("read media directory: {e}"))? {
                let entry = entry.map_err(|e| format!("read media entry: {e}"))?;
                let name = entry.file_name().to_string_lossy().to_string();
                let base = name.strip_suffix(".part").unwrap_or(&name);
                if is_safe_manifest_media_file_name(base) && !base.starts_with('.') {
                    let path = entry.path();
                    match fs::symlink_metadata(&path) {
                        Ok(file_meta) if file_meta.file_type().is_file() => {
                            entries.push((format!("media/{name}"), file_meta));
                        }
                        Ok(_) => return Err(format!("not a regular file: {}", path.display())),
                        Err(e) if e.kind() == io::ErrorKind::NotFound => {}
                        Err(e) => return Err(format!("inspect {}: {e}", path.display())),
                    }
                }
                if entries.len() > MAX_FILES + 1 {
                    return Err("too many payload files".into());
                }
            }
        }
        Ok(_) => return Err("media directory is not a directory".into()),
        Err(e) if e.kind() == io::ErrorKind::NotFound => {}
        Err(e) => return Err(format!("inspect media directory: {e}")),
    }

    entries.sort_by(|left, right| left.0.cmp(&right.0));
    let signature = entries
        .iter()
        .map(|(relative, meta)| format_file_stat_signature(relative, meta))
        .collect::<Vec<_>>()
        .join("|");
    Ok(Some(signature))
}
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PayloadFileError {
    path: String,
    message: String,
}
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PayloadDeleteResult {
    snapshot: ChapterPayloadSnapshot,
    errors: Vec<PayloadFileError>,
}
#[derive(Clone, Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FastPayloadSnapshot {
    pub payload_bytes: u64,
    pub content_bytes: u64,
    pub media_bytes: u64,
    pub media_complete: bool,
}
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FastPayloadDeleteResult {
    pub bytes_freed: u64,
    pub snapshot: FastPayloadSnapshot,
    pub errors: Vec<PayloadFileError>,
}

fn digest_reader(mut reader: impl Read, limit: u64) -> Result<PayloadDigest, String> {
    let mut hasher = Sha256::new();
    let mut buffer = [0u8; 65536];
    let mut bytes = 0u64;
    loop {
        let n = reader
            .read(&mut buffer)
            .map_err(|e| format!("read payload: {e}"))?;
        if n == 0 {
            break;
        }
        bytes = bytes.checked_add(n as u64).ok_or("payload size overflow")?;
        if bytes > limit {
            return Err("payload exceeds size limit".into());
        }
        hasher.update(&buffer[..n]);
    }
    Ok(PayloadDigest {
        sha256: hasher
            .finalize()
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect(),
        bytes,
    })
}

fn regular_file(path: &Path) -> Result<Option<File>, String> {
    match fs::symlink_metadata(path) {
        Ok(meta) if meta.file_type().is_file() => File::open(path)
            .map(Some)
            .map_err(|e| format!("open {}: {e}", path.display())),
        Ok(_) => Err(format!("not a regular file: {}", path.display())),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(format!("inspect {}: {e}", path.display())),
    }
}

fn payload_paths(dir: &Path) -> Result<Vec<PathBuf>, String> {
    let mut paths = Vec::new();
    for name in PAYLOAD_NAMES {
        let path = dir.join(name);
        if regular_file(&path)?.is_some() {
            paths.push(path);
        }
    }
    let media = dir.join("media");
    match fs::symlink_metadata(&media) {
        Ok(meta) if meta.file_type().is_dir() => {
            for entry in fs::read_dir(&media).map_err(|e| format!("read media directory: {e}"))? {
                let entry = entry.map_err(|e| format!("read media entry: {e}"))?;
                let name = entry.file_name().to_string_lossy().to_string();
                let base = name.strip_suffix(".part").unwrap_or(&name);
                if is_safe_manifest_media_file_name(base) && !base.starts_with('.') {
                    if regular_file(&entry.path())?.is_some() {
                        paths.push(entry.path());
                    }
                }
                if paths.len() > MAX_FILES {
                    return Err("too many payload files".into());
                }
            }
        }
        Ok(_) => return Err("media directory is not a directory".into()),
        Err(e) if e.kind() == io::ErrorKind::NotFound => {}
        Err(e) => return Err(format!("inspect media directory: {e}")),
    }
    paths.sort();
    Ok(paths)
}

fn fingerprint(dir: &Path, paths: &[PathBuf]) -> Result<(String, u64), String> {
    let mut hash = Sha256::new();
    let canonical_dir =
        fs::canonicalize(dir).map_err(|e| format!("resolve chapter directory: {e}"))?;
    hash.update(b"present\0");
    hash.update(canonical_dir.to_string_lossy().as_bytes());
    let mut bytes = 0u64;
    let mut all = paths.to_vec();
    let manifest = dir.join(CHAPTER_MEDIA_MANIFEST_FILE);
    if regular_file(&manifest)?.is_some() {
        all.push(manifest);
    }
    all.sort();
    for path in all {
        let relative = path
            .strip_prefix(dir)
            .map_err(|e| e.to_string())?
            .to_string_lossy()
            .replace('\\', "/");
        let file = regular_file(&path)?.ok_or("payload changed during inspection")?;
        let limit = if relative == CHAPTER_MEDIA_MANIFEST_FILE {
            MAX_CHAPTER_MEDIA_MANIFEST_BYTES
        } else if relative.contains(MEDIA_ARCHIVE_FILE) {
            MAX_ARCHIVE
        } else {
            MAX_TOTAL
        };
        let digest = digest_reader(file, limit)?;
        if relative != CHAPTER_MEDIA_MANIFEST_FILE {
            bytes = bytes
                .checked_add(digest.bytes)
                .ok_or("payload size overflow")?;
            if bytes > MAX_TOTAL {
                return Err("payload exceeds total size limit".into());
            }
        }
        hash.update((relative.len() as u64).to_be_bytes());
        hash.update(relative.as_bytes());
        hash.update(digest.bytes.to_be_bytes());
        hash.update(digest.sha256.as_bytes());
    }
    Ok((
        hash.finalize()
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect(),
        bytes,
    ))
}

fn declarations(dir: &Path) -> Result<Option<Vec<String>>, String> {
    let Some(file) = regular_file(&dir.join(CHAPTER_MEDIA_MANIFEST_FILE))? else {
        return Ok(None);
    };
    if file.metadata().map_err(|e| e.to_string())?.len() > MAX_CHAPTER_MEDIA_MANIFEST_BYTES {
        return Ok(None);
    }
    let value: serde_json::Value = match serde_json::from_reader(file) {
        Ok(v) => v,
        Err(_) => return Ok(None),
    };
    if value["version"].as_u64() != Some(1)
        || value["complete"].as_bool().is_none()
        || value["updatedAt"].as_u64().is_none()
    {
        return Ok(None);
    }
    let Some(files) = value["media"]["files"].as_array() else {
        return Ok(None);
    };
    if files.len() > MAX_FILES {
        return Ok(None);
    }
    let mut keys = Vec::new();
    let mut names = HashSet::new();
    let mut urls = HashSet::new();
    for file in files {
        let Some(name) = file["fileName"].as_str() else {
            return Ok(None);
        };
        let Some(path) = file["path"].as_str() else {
            return Ok(None);
        };
        let Some(url) = file["sourceUrl"].as_str() else {
            return Ok(None);
        };
        if file["bytes"]
            .as_u64()
            .filter(|v| *v <= 9_007_199_254_740_991)
            .is_none()
            || file["updatedAt"]
                .as_u64()
                .filter(|v| *v <= 9_007_199_254_740_991)
                .is_none()
            || !matches!(file["status"].as_str(), Some("stored" | "remote"))
            || !urls.insert(url.to_string())
            || !is_safe_manifest_media_file_name(name)
            || !name
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || b"._-".contains(&c))
            || name.starts_with('.')
            || name.to_ascii_lowercase().ends_with(".part")
            || (!path.is_empty() && path != format!("media/{name}"))
            || !names.insert(name.to_ascii_lowercase())
        {
            return Ok(None);
        }
        keys.push(format!("media/{name}"));
    }
    keys.sort();
    Ok(Some(keys))
}

fn inspect_inventory(dir: &Path) -> Result<ChapterPayloadSnapshot, String> {
    if !dir.exists() {
        let mut ancestor = dir;
        while !ancestor.exists() {
            ancestor = ancestor.parent().ok_or("missing storage root")?;
        }
        let canonical = fs::canonicalize(ancestor)
            .map_err(|e| e.to_string())?
            .join(dir.strip_prefix(ancestor).map_err(|e| e.to_string())?);
        let mut hash = Sha256::new();
        hash.update(b"missing\0");
        hash.update(canonical.to_string_lossy().as_bytes());
        return Ok(ChapterPayloadSnapshot {
            body: None,
            expected_asset_keys: None,
            stored_assets: Vec::new(),
            payload_hash: None,
            fingerprint: hash
                .finalize()
                .iter()
                .map(|byte| format!("{byte:02x}"))
                .collect(),
            payload_bytes: 0,
            content_bytes: 0,
            media_bytes: 0,
            media_complete: true,
        });
    }
    let paths = payload_paths(dir)?;
    let (before, payload_bytes) = fingerprint(dir, &paths)?;
    if paths.contains(&dir.join(CHAPTER_CONTENT_HTML_FILE))
        && paths.contains(&dir.join(CHAPTER_CONTENT_PDF_FILE))
    {
        return Err("multiple published chapter bodies are present".into());
    }
    let body = [
        CHAPTER_CONTENT_HTML_FILE,
        CHAPTER_CONTENT_PDF_FILE,
        CHAPTER_PARTIAL_CONTENT_FILE,
    ]
    .iter()
    .map(|name| dir.join(name))
    .find(|path| paths.contains(path));
    let body = body
        .map(|p| digest_reader(regular_file(&p)?.ok_or("body disappeared")?, MAX_TOTAL))
        .transpose()?
        .filter(|body| body.bytes > 0);
    let mut keys = declarations(dir)?;
    let mut stored = HashMap::<String, StoredAsset>::new();
    {
        let archive_path = dir.join(MEDIA_ARCHIVE_FILE);
        if let Some(file) = regular_file(&archive_path)? {
            let reported_len = file.metadata().map_err(|e| e.to_string())?.len();
            let reader =
                open_archive_reader_with_reported_len(&archive_path, file, reported_len, MAX_ARCHIVE)
                    .map_err(|err| match err {
                        ArchiveReaderOpenError::TooLarge => {
                            "media archive exceeds size limit".to_string()
                        }
                        ArchiveReaderOpenError::Io(io_err) => io_err.to_string(),
                    })?;
            match ZipArchive::new(reader) {
                Ok(mut zip) => {
                    if zip.len() > MAX_FILES {
                        return Err("too many archive entries".into());
                    }
                    let archive_file =
                        regular_file(&archive_path)?.ok_or("archive disappeared")?;
                    let archive_reported_len = archive_file.metadata().map_err(|e| e.to_string())?.len();
                    let mut archive_reader = open_archive_reader_with_reported_len(
                        &archive_path,
                        archive_file,
                        archive_reported_len,
                        MAX_ARCHIVE,
                    )
                    .map_err(|err| match err {
                        ArchiveReaderOpenError::TooLarge => {
                            "media archive exceeds size limit".to_string()
                        }
                        ArchiveReaderOpenError::Io(io_err) => io_err.to_string(),
                    })?;
                    if !super::repair::repair_archive_duplicates(
                        &mut archive_reader,
                        zip.central_directory_start(),
                    )?
                    .is_empty()
                    {
                        keys = None;
                    }
                    let mut seen = HashSet::new();
                    let mut total = 0u64;
                    for i in 0..zip.len() {
                        let mut entry = match zip.by_index(i) {
                            Ok(v) => v,
                            Err(_) => {
                                keys = None;
                                break;
                            }
                        };
                        let name = match entry.name() {
                            Ok(name) => name.into_owned(),
                            Err(_) => {
                                keys = None;
                                break;
                            }
                        };
                        if !is_safe_manifest_media_file_name(&name)
                            || !seen.insert(name.to_ascii_lowercase())
                            || !entry.is_file()
                            || entry.is_symlink()
                        {
                            keys = None;
                            break;
                        }
                        total = total
                            .checked_add(entry.size())
                            .ok_or("archive size overflow")?;
                        if entry.size() > MAX_ENTRY || total > MAX_TOTAL {
                            return Err("archive exceeds expanded size limit".into());
                        }
                        let key = format!("media/{name}");
                        if let Ok(digest) = digest_reader(&mut entry, MAX_ENTRY) {
                            if digest.bytes == entry.size() && digest.bytes > 0 {
                                stored.insert(
                                    key.clone(),
                                    StoredAsset {
                                        key,
                                        sha256: digest.sha256,
                                        bytes: digest.bytes,
                                    },
                                );
                            }
                        }
                    }
                }
                Err(_) => keys = None,
            }
        }
        for path in &paths {
            if path.parent() != Some(dir.join("media").as_path()) {
                continue;
            }
            let name = path.file_name().unwrap().to_string_lossy();
            if name.ends_with(".part") {
                continue;
            }
            let key = format!("media/{name}");
            let digest = digest_reader(regular_file(path)?.ok_or("asset disappeared")?, MAX_ENTRY)?;
            if digest.bytes > 0 {
                if stored.get(&key).is_some_and(|existing| {
                    existing.sha256 != digest.sha256 || existing.bytes != digest.bytes
                }) {
                    keys = None;
                }
                stored.insert(
                    key.clone(),
                    StoredAsset {
                        key,
                        sha256: digest.sha256,
                        bytes: digest.bytes,
                    },
                );
            }
        }
    }
    let mut stored_assets: Vec<_> = stored.into_values().collect();
    stored_assets.sort_by(|a, b| a.key.cmp(&b.key));
    let content_bytes = body.as_ref().map_or(0, |item| item.bytes);
    let archive_path = dir.join(MEDIA_ARCHIVE_FILE);
    let media_bytes = regular_file(&archive_path)?
        .map(|file| {
            let metadata = file.metadata().map_err(|e| e.to_string())?;
            regular_file_len(&archive_path, &metadata, "inspect media archive size")
        })
        .transpose()?
        .unwrap_or(0);
    let stored_keys: HashSet<_> = stored_assets
        .iter()
        .map(|asset| asset.key.as_str())
        .collect();
    let media_complete = match &keys {
        Some(expected) => expected
            .iter()
            .all(|key| stored_keys.contains(key.as_str())),
        None => !dir.join(CHAPTER_MEDIA_MANIFEST_FILE).exists() && media_bytes == 0,
    };
    let paths_after = payload_paths(dir)?;
    let (after, _) = fingerprint(dir, &paths_after)?;
    if before != after {
        return Err("payload changed during inspection".into());
    }
    let payload_hash = body
        .as_ref()
        .map(|_| compute_payload_hash(body.as_ref(), keys.as_deref(), &stored_assets));
    Ok(ChapterPayloadSnapshot {
        body,
        expected_asset_keys: keys,
        stored_assets,
        payload_hash,
        fingerprint: after,
        payload_bytes,
        content_bytes,
        media_bytes,
        media_complete,
    })
}

pub(crate) fn resolved_payload_dir_at(root: &Path, chapter_dir: &str) -> Result<PathBuf, String> {
    let relative = safe_relative_storage_path(chapter_dir)?;
    let dir = root.join(&relative);
    let backup = dir.with_file_name(format!(
        ".{}.norea-sync-backup",
        dir.file_name()
            .ok_or("invalid chapter name")?
            .to_string_lossy()
    ));
    match fs::symlink_metadata(&backup) {
        Ok(_) => return Err("chapter recovery backup requires resolution before cleanup".into()),
        Err(e) if e.kind() == io::ErrorKind::NotFound => {}
        Err(e) => return Err(format!("inspect chapter recovery backup: {e}")),
    }
    let mut current = root.to_path_buf();
    if !fs::metadata(root)
        .map_err(|e| format!("inspect storage root: {e}"))?
        .is_dir()
    {
        return Err("storage root is not a directory".into());
    }
    for component in relative.components() {
        current.push(component);
        match fs::symlink_metadata(&current) {
            Ok(metadata) if metadata.file_type().is_dir() => {}
            Ok(_) => return Err("chapter path is not a regular directory".into()),
            Err(e) if e.kind() == io::ErrorKind::NotFound => break,
            Err(e) => return Err(format!("inspect chapter path: {e}")),
        }
    }
    if dir.exists() {
        validate_chapter_dir_under_storage_root(root, &dir)?;
    }
    Ok(dir)
}

pub(crate) fn inspect_payload_inventory_at(
    root: &Path,
    chapter_dir: &str,
) -> Result<ChapterPayloadSnapshot, String> {
    inspect_inventory(&resolved_payload_dir_at(root, chapter_dir)?)
}

pub(crate) fn inspect_or_reuse_payload_digest_at(
    root: &Path,
    chapter_dir: &str,
    cached: Option<&CachedChapterPayloadDigest>,
) -> Result<Option<ResolvedChapterPayloadDigest>, String> {
    let dir = resolved_payload_dir_at(root, chapter_dir)?;
    let Some(sig_before) = compute_storage_signature(&dir)? else {
        return Ok(None);
    };
    if let Some(entry) = cached {
        if entry.storage_dir == chapter_dir && entry.storage_signature == sig_before {
            return Ok(Some(ResolvedChapterPayloadDigest {
                storage_dir: entry.storage_dir.clone(),
                storage_signature: entry.storage_signature.clone(),
                body_sha256: entry.body_sha256.clone(),
                body_bytes: entry.body_bytes,
                payload_hash: entry.payload_hash.clone(),
                cache_hit: true,
            }));
        }
    }
    let snapshot = inspect_inventory(&dir)?;
    let (Some(body), Some(payload_hash)) = (snapshot.body, snapshot.payload_hash) else {
        return Ok(None);
    };
    let storage_signature = compute_storage_signature(&dir)?.unwrap_or(sig_before);
    Ok(Some(ResolvedChapterPayloadDigest {
        storage_dir: chapter_dir.to_string(),
        storage_signature,
        body_sha256: body.sha256,
        body_bytes: body.bytes,
        payload_hash,
        cache_hit: false,
    }))
}

fn resolved_dir(app: &AppHandle, chapter_dir: &str) -> Result<PathBuf, String> {
    let root = media_root(app)?;
    resolved_payload_dir_at(&root, chapter_dir)
}

#[tauri::command]
pub async fn chapter_payload_inventory(
    app: AppHandle,
    chapter_dir: String,
) -> Result<ChapterPayloadSnapshot, String> {
    chapter_media_blocking("inspect payload inventory", move || {
        inspect_inventory(&resolved_dir(&app, &chapter_dir)?)
    })
    .await
}

#[tauri::command]
pub async fn chapter_payload_delete(
    app: AppHandle,
    chapter_dir: String,
    expected_fingerprint: String,
) -> Result<PayloadDeleteResult, String> {
    chapter_media_blocking("delete chapter payload", move || {
        delete_inventory(&resolved_dir(&app, &chapter_dir)?, &expected_fingerprint)
    })
    .await
}

#[tauri::command]
pub async fn chapter_payload_delete_fast(
    app: AppHandle,
    chapter_dir: String,
) -> Result<FastPayloadDeleteResult, String> {
    chapter_media_blocking("delete chapter payload fast", move || {
        delete_inventory_fast(&resolved_dir(&app, &chapter_dir)?)
    })
    .await
}

fn sum_payload_bytes(paths: &[PathBuf]) -> Result<u64, String> {
    let mut total = 0u64;
    for path in paths {
        let len = match fs::symlink_metadata(path) {
            Ok(metadata) if metadata.is_file() && !metadata.file_type().is_symlink() => {
                metadata.len()
            }
            Ok(_) => return Err("payload file is not a regular file".into()),
            Err(e) if e.kind() == io::ErrorKind::NotFound => 0,
            Err(e) => return Err(format!("inspect payload size: {e}")),
        };
        total = total.checked_add(len).ok_or("payload size overflow")?;
    }
    Ok(total)
}

fn regular_file_size_or_zero(path: &Path) -> Result<u64, String> {
    match fs::symlink_metadata(path) {
        Ok(metadata) if metadata.is_file() && !metadata.file_type().is_symlink() => {
            Ok(metadata.len())
        }
        Ok(_) => Err("payload file is not a regular file".into()),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(0),
        Err(e) => Err(format!("inspect payload size: {e}")),
    }
}

fn delete_inventory_fast(dir: &Path) -> Result<FastPayloadDeleteResult, String> {
    let before_paths = payload_paths(dir)?;
    let before_bytes = sum_payload_bytes(&before_paths)?;
    let mut errors = Vec::new();
    for path in before_paths {
        match fs::remove_file(&path) {
            Ok(()) => {}
            Err(e) if e.kind() == io::ErrorKind::NotFound => {}
            Err(e) => errors.push(PayloadFileError {
                path: path
                    .strip_prefix(dir)
                    .unwrap_or(&path)
                    .to_string_lossy()
                    .into_owned(),
                message: e.to_string(),
            }),
        }
    }
    let after_paths = payload_paths(dir)?;
    let after_bytes = sum_payload_bytes(&after_paths)?;
    let html_bytes = regular_file_size_or_zero(&dir.join(CHAPTER_CONTENT_HTML_FILE))?;
    let pdf_bytes = regular_file_size_or_zero(&dir.join(CHAPTER_CONTENT_PDF_FILE))?;
    let content_bytes = html_bytes.max(pdf_bytes);
    let media_bytes = regular_file_size_or_zero(&dir.join(MEDIA_ARCHIVE_FILE))?;
    let media_complete = content_bytes > 0
        && !dir.join(CHAPTER_MEDIA_MANIFEST_FILE).exists()
        && media_bytes == 0;
    Ok(FastPayloadDeleteResult {
        bytes_freed: before_bytes.saturating_sub(after_bytes),
        snapshot: FastPayloadSnapshot {
            payload_bytes: after_bytes,
            content_bytes,
            media_bytes,
            media_complete,
        },
        errors,
    })
}

fn delete_inventory(dir: &Path, expected_fingerprint: &str) -> Result<PayloadDeleteResult, String> {
    let snapshot = inspect_inventory(dir)?;
    if snapshot.fingerprint != expected_fingerprint {
        return Err("chapter payload changed since preview".into());
    }
    let mut errors = Vec::new();
    for path in payload_paths(dir)? {
        if let Err(e) = fs::remove_file(&path) {
            errors.push(PayloadFileError {
                path: path
                    .strip_prefix(dir)
                    .unwrap_or(&path)
                    .to_string_lossy()
                    .into_owned(),
                message: e.to_string(),
            });
        }
    }
    let snapshot = inspect_inventory(dir).map_err(|error| {
        let failures = errors
            .iter()
            .map(|failure| format!("{}: {}", failure.path, failure.message))
            .collect::<Vec<_>>()
            .join("; ");
        if failures.is_empty() {
            format!("post-delete inspection failed: {error}")
        } else {
            format!("post-delete inspection failed: {error}; deletion errors: {failures}")
        }
    })?;
    Ok(PayloadDeleteResult { snapshot, errors })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    #[test]
    fn rejects_multiple_published_bodies_and_ignores_empty_body() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join("content.html"), b"").unwrap();
        assert!(inspect_inventory(dir.path()).unwrap().body.is_none());
        fs::write(dir.path().join("content.pdf"), b"pdf").unwrap();
        assert!(inspect_inventory(dir.path()).is_err());
    }

    #[test]
    fn missing_chapter_has_empty_snapshot() {
        let dir = tempfile::tempdir().unwrap();
        let missing = dir.path().join("missing").join("chapter");
        let snapshot = inspect_inventory(&missing).unwrap();
        assert!(snapshot.body.is_none());
        assert_eq!(snapshot.payload_bytes, 0);
        assert!(snapshot.expected_asset_keys.is_none());
    }

    #[test]
    fn deletion_rejects_stale_snapshot_and_preserves_metadata() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join("manifest.json"), b"malformed but retained").unwrap();
        fs::write(dir.path().join("content.html"), b"first").unwrap();
        fs::write(dir.path().join("unrelated.txt"), b"keep").unwrap();
        let snapshot = inspect_inventory(dir.path()).unwrap();
        fs::write(dir.path().join("content.html"), b"other").unwrap();
        assert!(delete_inventory(dir.path(), &snapshot.fingerprint).is_err());
        let current = inspect_inventory(dir.path()).unwrap();
        let result = delete_inventory(dir.path(), &current.fingerprint).unwrap();
        assert!(result.errors.is_empty());
        assert_eq!(result.snapshot.payload_bytes, 0);
        assert_eq!(
            fs::read(dir.path().join("manifest.json")).unwrap(),
            b"malformed but retained"
        );
        assert_eq!(fs::read(dir.path().join("unrelated.txt")).unwrap(), b"keep");
    }

    #[test]
    fn rejects_corrupt_zip_entries_from_inventory() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join("content.html"), b"body").unwrap();
        fs::write(dir.path().join("manifest.json"), br#"{"version":1,"complete":false,"updatedAt":0,"media":{"files":[{"fileName":"a.png","path":"media/a.png","bytes":5,"sourceUrl":"https://example.test/a","status":"stored","updatedAt":0}]}}"#).unwrap();
        let path = dir.path().join("media.zip");
        let mut zip = zip::ZipWriter::new(File::create(&path).unwrap());
        zip.start_file(
            "a.png",
            zip::write::SimpleFileOptions::default()
                .compression_method(zip::CompressionMethod::Stored),
        )
        .unwrap();
        zip.write_all(b"image").unwrap();
        zip.finish().unwrap();
        let mut bytes = fs::read(&path).unwrap();
        let offset = bytes.windows(5).position(|part| part == b"image").unwrap();
        bytes[offset] ^= 1;
        fs::write(&path, bytes).unwrap();
        let snapshot = inspect_inventory(dir.path()).unwrap();
        assert_eq!(snapshot.expected_asset_keys.unwrap(), vec!["media/a.png"]);
        assert!(snapshot.stored_assets.is_empty());
        assert!(!snapshot.media_complete);
    }

    #[test]
    fn hashes_body_and_valid_declared_assets_without_writing() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join("content.html"), b"body").unwrap();
        fs::write(
            dir.path().join("manifest.json"),
            br#"{"version":1,"complete":false,"updatedAt":0,"media":{"files":[{"fileName":"a.png","path":"media/a.png","bytes":5,"sourceUrl":"https://example.test/a","status":"remote","updatedAt":0}]}}"#,
        )
        .unwrap();
        let file = File::create(dir.path().join("media.zip")).unwrap();
        let mut zip = zip::ZipWriter::new(file);
        zip.start_file("a.png", zip::write::SimpleFileOptions::default())
            .unwrap();
        zip.write_all(b"image").unwrap();
        zip.finish().unwrap();
        let snapshot = inspect_inventory(dir.path()).unwrap();
        assert_eq!(snapshot.body.unwrap().bytes, 4);
        assert_eq!(snapshot.expected_asset_keys.unwrap(), vec!["media/a.png"]);
        assert_eq!(snapshot.stored_assets[0].bytes, 5);
    }

    #[test]
    fn fast_delete_removes_payload_without_hashing_and_preserves_metadata() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join("manifest.json"), b"malformed-json-not-parsed").unwrap();
        fs::write(dir.path().join("content.html"), b"chapter-body").unwrap();
        fs::write(dir.path().join("media.zip"), b"not-a-valid-zip-never-decompressed").unwrap();
        fs::create_dir_all(dir.path().join("media")).unwrap();
        fs::write(dir.path().join("media/loose.png"), b"loose").unwrap();
        fs::write(dir.path().join("keep.txt"), b"keep").unwrap();

        let result = delete_inventory_fast(dir.path()).unwrap();
        assert!(result.errors.is_empty());
        assert_eq!(
            result.bytes_freed,
            (b"chapter-body".len()
                + b"not-a-valid-zip-never-decompressed".len()
                + b"loose".len()) as u64
        );
        assert_eq!(result.snapshot.payload_bytes, 0);
        assert_eq!(result.snapshot.content_bytes, 0);
        assert_eq!(result.snapshot.media_bytes, 0);
        assert!(!dir.path().join("content.html").exists());
        assert!(!dir.path().join("media.zip").exists());
        assert!(!dir.path().join("media/loose.png").exists());
        assert!(dir.path().join("manifest.json").exists());
        assert_eq!(fs::read(dir.path().join("keep.txt")).unwrap(), b"keep");
    }

    #[test]
    fn payload_hash_uses_codepoint_order_and_digest_cache_reuses_unchanged_files() {
        let root = tempfile::tempdir().unwrap();
        let chapter_rel = "contents/source/work/1";
        let chapter_dir = root.path().join(chapter_rel);
        fs::create_dir_all(&chapter_dir).unwrap();
        let body = b"<p>hello chapter 1</p>";
        let img_a = b"asset-a";
        let img_b = b"asset-B";
        let img_z = b"asset-Z";
        fs::write(chapter_dir.join("content.html"), body).unwrap();
        fs::write(
            chapter_dir.join("manifest.json"),
            br#"{"version":1,"complete":true,"updatedAt":1,"media":{"files":[{"fileName":"a.png","path":"media/a.png","sourceUrl":"https://example.test/a.png","status":"stored","bytes":7,"updatedAt":1},{"fileName":"Z.png","path":"media/Z.png","sourceUrl":"https://example.test/Z.png","status":"stored","bytes":7,"updatedAt":1},{"fileName":"B.png","path":"media/B.png","sourceUrl":"https://example.test/B.png","status":"stored","bytes":7,"updatedAt":1}]}}"#,
        )
        .unwrap();
        let archive_file = File::create(chapter_dir.join("media.zip")).unwrap();
        let mut zip = zip::ZipWriter::new(archive_file);
        for (name, bytes) in [("a.png", img_a), ("Z.png", img_z), ("B.png", img_b)] {
            zip.start_file(name, zip::write::SimpleFileOptions::default())
                .unwrap();
            zip.write_all(bytes).unwrap();
        }
        zip.finish().unwrap();

        let first = inspect_or_reuse_payload_digest_at(root.path(), chapter_rel, None)
            .unwrap()
            .unwrap();
        assert!(!first.cache_hit);
        let hex = |bytes: &[u8]| -> String {
            Sha256::digest(bytes)
                .iter()
                .map(|b| format!("{b:02x}"))
                .collect()
        };
        let expected_canonical = serde_json::to_string(&serde_json::json!([
            [hex(body), body.len()],
            ["media/B.png", "media/Z.png", "media/a.png"],
            [
                ["media/B.png", hex(img_b), img_b.len()],
                ["media/Z.png", hex(img_z), img_z.len()],
                ["media/a.png", hex(img_a), img_a.len()],
            ],
        ]))
        .unwrap();
        assert_eq!(first.payload_hash, hex(expected_canonical.as_bytes()));
        assert_eq!(first.body_sha256, hex(body));
        assert_eq!(first.body_bytes, body.len() as u64);

        // Reuse when storage signature is unchanged.
        let cached = CachedChapterPayloadDigest {
            storage_dir: first.storage_dir.clone(),
            storage_signature: first.storage_signature.clone(),
            body_sha256: first.body_sha256.clone(),
            body_bytes: first.body_bytes,
            payload_hash: first.payload_hash.clone(),
        };
        let reused = inspect_or_reuse_payload_digest_at(root.path(), chapter_rel, Some(&cached))
            .unwrap()
            .unwrap();
        assert!(reused.cache_hit);
        assert_eq!(reused.payload_hash, first.payload_hash);

        // Recompute when body changes.
        fs::write(chapter_dir.join("content.html"), b"<p>updated body content</p>").unwrap();
        let updated = inspect_or_reuse_payload_digest_at(root.path(), chapter_rel, Some(&cached))
            .unwrap()
            .unwrap();
        assert!(!updated.cache_hit);
        assert_ne!(updated.payload_hash, first.payload_hash);

        // Return None when body is removed.
        fs::remove_file(chapter_dir.join("content.html")).unwrap();
        assert!(
            inspect_or_reuse_payload_digest_at(root.path(), chapter_rel, Some(&cached))
                .unwrap()
                .is_none()
        );
    }
}
