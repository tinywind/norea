//! Backup archive pack / unpack.
//!
//! Current exports write a single entry:
//!
//! ```text
//! manifest.json
//! ```
//!
//! The manifest carries library, progress, category, repository, plugin,
//! and chapter download metadata. Chapter bodies and media stay in chapter
//! storage. Only the current manifest-only archive format is supported.

use std::collections::{HashMap, HashSet};
use std::fs::{self, File, OpenOptions};
use std::io::{BufReader, BufWriter, Cursor, Read, Seek, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use sqlx::{AssertSqlSafe, Row, Sqlite, SqlitePool};
use tauri::{AppHandle, Manager, State, async_runtime};
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipArchive, ZipWriter};

use crate::database::AppDatabase;

const BYTES_PER_MIB: u64 = 1024 * 1024;
const MANIFEST_ENTRY: &str = "manifest.json";
const MAX_BACKUP_ARCHIVE_BYTES: u64 = 2 * 1024 * BYTES_PER_MIB;
const MAX_BACKUP_ZIP_ENTRIES: usize = 1;
const MAX_BACKUP_MANIFEST_BYTES: u64 = 512 * BYTES_PER_MIB;
const MAX_BACKUP_TOTAL_UNCOMPRESSED_BYTES: u64 = 2 * 1024 * BYTES_PER_MIB;
const MAX_BACKUP_COMPRESSION_RATIO: u64 = 200;
const MIN_BACKUP_RATIO_CHECK_BYTES: u64 = BYTES_PER_MIB;
const BACKUP_EXPORT_NOVEL_PAGE_SIZE: i64 = 200;
const BACKUP_EXPORT_ROW_PAGE_SIZE: i64 = 2000;
const BACKUP_TEMP_DIR_NAME: &str = "backup-io";
static NEXT_BACKUP_TEMP_ID: AtomicU64 = AtomicU64::new(0);
/// Folder in the storage root that automatic backups are written to.
const AUTO_BACKUP_DIR: &str = "backups";
const AUTO_BACKUP_PREFIX: &str = "norea-auto-backup-";
const MAX_AUTO_BACKUP_KEEP: u32 = 50;
/// Error prefix the UI reads as "Backup folder unavailable" with a Choose folder action.
const AUTO_BACKUP_FOLDER_UNAVAILABLE: &str = "backup_publish_auto: storage folder unavailable";

#[derive(Debug, Clone, Copy)]
struct BackupArchiveLimits {
    max_entries: usize,
    max_manifest_bytes: u64,
    max_total_uncompressed_bytes: u64,
    max_compression_ratio: u64,
}

impl BackupArchiveLimits {
    const DEFAULT: Self = Self {
        max_entries: MAX_BACKUP_ZIP_ENTRIES,
        max_manifest_bytes: MAX_BACKUP_MANIFEST_BYTES,
        max_total_uncompressed_bytes: MAX_BACKUP_TOTAL_UNCOMPRESSED_BYTES,
        max_compression_ratio: MAX_BACKUP_COMPRESSION_RATIO,
    };
}

#[derive(Debug)]
struct BackupArchiveReadBudget {
    limits: BackupArchiveLimits,
    total_uncompressed_bytes: u64,
}

impl BackupArchiveReadBudget {
    fn new(limits: BackupArchiveLimits) -> Self {
        Self {
            limits,
            total_uncompressed_bytes: 0,
        }
    }

    fn validate_declared_entry(
        &mut self,
        name: &str,
        uncompressed_size: u64,
        compressed_size: u64,
    ) -> Result<(), String> {
        self.add_total_uncompressed(name, uncompressed_size)?;
        self.validate_compression_ratio(name, uncompressed_size, compressed_size)
    }

    fn validate_actual_entry_size(
        &mut self,
        name: &str,
        declared_size: u64,
        actual_size: u64,
    ) -> Result<(), String> {
        if actual_size > declared_size {
            self.add_total_uncompressed(name, actual_size - declared_size)?;
        }
        Ok(())
    }

    fn add_total_uncompressed(&mut self, name: &str, size: u64) -> Result<(), String> {
        let next_total = self
            .total_uncompressed_bytes
            .checked_add(size)
            .ok_or_else(|| {
                format!("backup_unpack: total uncompressed size overflow at entry '{name}'")
            })?;
        if next_total > self.limits.max_total_uncompressed_bytes {
            return Err(format!(
                "backup_unpack: total uncompressed size is {next_total} bytes, which exceeds the {} byte limit",
                self.limits.max_total_uncompressed_bytes
            ));
        }
        self.total_uncompressed_bytes = next_total;
        Ok(())
    }

    fn validate_compression_ratio(
        &self,
        name: &str,
        uncompressed_size: u64,
        compressed_size: u64,
    ) -> Result<(), String> {
        if uncompressed_size < MIN_BACKUP_RATIO_CHECK_BYTES {
            return Ok(());
        }
        if compressed_size == 0 {
            return Err(format!(
                "backup_unpack: entry '{name}' has an invalid zero compressed size"
            ));
        }
        let max_uncompressed = compressed_size.saturating_mul(self.limits.max_compression_ratio);
        if uncompressed_size > max_uncompressed {
            return Err(format!(
                "backup_unpack: entry '{name}' has an excessive compression ratio"
            ));
        }
        Ok(())
    }
}

/// Result of `backup_unpack`: the current manifest JSON.
#[derive(Debug, Serialize)]
pub struct UnpackedBackup {
    pub manifest_json: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupSettingDto {
    pub key: String,
    pub value: String,
}

fn is_backup_setting_key(key: &str) -> bool {
    matches!(
        key,
        "app-appearance-settings"
            | "app-notification-settings"
            | "browse-plugin-settings"
            | "download-goal-settings"
            | "download-recovery-settings"
            | "norea-library-settings"
            | "reader-settings"
    ) || key.starts_with("plugin-v2:")
        || key.starts_with("source-filters:")
}

fn filter_and_sort_backup_settings(settings: &[BackupSettingDto]) -> Vec<BackupSettingDto> {
    let mut filtered: Vec<BackupSettingDto> = settings
        .iter()
        .filter(|entry| is_backup_setting_key(&entry.key))
        .cloned()
        .collect();
    filtered.sort_by(|left, right| left.key.cmp(&right.key));
    filtered
}

fn normalize_chapter_content_type(value: &str) -> &'static str {
    match value {
        "html" => "html",
        "text" => "text",
        "pdf" => "pdf",
        "markdown" => "markdown",
        "epub" => "epub",
        _ => "html",
    }
}

fn is_known_chapter_content_type(value: &str) -> bool {
    matches!(value, "html" | "text" | "pdf" | "markdown" | "epub")
}

fn is_stored_chapter_content_type(value: &str) -> bool {
    matches!(value, "html" | "pdf" | "epub")
}

fn stored_chapter_content_type(value: &str) -> &'static str {
    match normalize_chapter_content_type(value) {
        "text" | "markdown" => "html",
        other => other,
    }
}

fn now_unix_secs() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs() as i64
}

struct TempFileGuard {
    path: PathBuf,
}

impl TempFileGuard {
    fn create_in(dir: &Path, prefix: &str) -> Result<(Self, File), String> {
        fs::create_dir_all(dir)
            .map_err(|err| format!("backup temp: create {}: {err}", dir.display()))?;
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis();
        for _ in 0..16 {
            let seq = NEXT_BACKUP_TEMP_ID.fetch_add(1, Ordering::Relaxed);
            let path = dir.join(format!("{prefix}-{stamp}-{seq}.tmp"));
            let mut options = OpenOptions::new();
            options.read(true).write(true).create_new(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                options.mode(0o600);
            }
            match options.open(&path) {
                Ok(file) => return Ok((Self { path }, file)),
                Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => continue,
                Err(err) => {
                    return Err(format!("backup temp: create {}: {err}", path.display()));
                }
            }
        }
        Err("backup temp: failed to allocate temporary file".to_string())
    }

    fn path(&self) -> &Path {
        &self.path
    }
}

impl Drop for TempFileGuard {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.path);
    }
}

pub fn cleanup_backup_temp_files_startup(app: &AppHandle) -> Result<(), String> {
    let dir = app
        .path()
        .app_cache_dir()
        .map_err(|err| format!("backup temp: resolve cache dir: {err}"))?
        .join(BACKUP_TEMP_DIR_NAME);
    let entries = match fs::read_dir(&dir) {
        Ok(entries) => entries,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(err) => return Err(format!("backup temp: read {}: {err}", dir.display())),
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_file() {
            let _ = fs::remove_file(path);
        }
    }
    Ok(())
}

fn backup_temp_dir(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app
        .path()
        .app_cache_dir()
        .map_err(|err| format!("backup temp: resolve cache dir: {err}"))?
        .join(BACKUP_TEMP_DIR_NAME))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct BackupRestoreManifest {
    version: u32,
    #[serde(default)]
    exported_at: Option<i64>,
    novels: Vec<BackupRestoreNovel>,
    chapters: Vec<BackupRestoreChapter>,
    categories: Vec<BackupRestoreCategory>,
    novel_categories: Vec<BackupRestoreNovelCategory>,
    repositories: Vec<BackupRestoreRepository>,
    installed_plugins: Vec<BackupRestoreInstalledPlugin>,
    #[serde(default)]
    settings: Option<Vec<BackupSettingDto>>,
    vpn_gate_server_verdicts: Vec<BackupRestoreVpnGateServerVerdict>,
    download_goals: Vec<BackupRestoreNovelDownloadGoal>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct BackupRestoreNovelDownloadGoal {
    novel_id: i64,
    kind: BackupRestoreNovelDownloadGoalKind,
    count: Option<i64>,
    updated_at: i64,
}

#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(rename_all = "snake_case")]
enum BackupRestoreNovelDownloadGoalKind {
    KeepAhead,
    AllRemaining,
    Entire,
    None,
}

impl BackupRestoreNovelDownloadGoalKind {
    fn as_str(self) -> &'static str {
        match self {
            Self::KeepAhead => "keep_ahead",
            Self::AllRemaining => "all_remaining",
            Self::Entire => "entire",
            Self::None => "none",
        }
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct BackupRestoreNovel {
    id: i64,
    source_novel_id: Option<String>,
    plugin_id: String,
    path: String,
    name: String,
    cover: Option<String>,
    summary: Option<String>,
    author: Option<String>,
    artist: Option<String>,
    status: Option<String>,
    genres: Option<String>,
    rating: Option<f64>,
    in_library: bool,
    is_local: bool,
    created_at: i64,
    updated_at: i64,
    library_added_at: Option<i64>,
    last_read_at: Option<i64>,
    #[serde(default)]
    chapter_composition: Option<crate::db::chapter_composition::ChapterCompositionV1Dto>,
    #[serde(default, rename = "override")]
    work_override: Option<crate::db::novel_override::WorkOverridePayloadDto>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct BackupRestoreCache {
    files: Vec<BackupRestoreMetadataFile>,
    chapters: Vec<BackupRestoreChapterDirectory>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct BackupRestoreMetadataFile {
    plugin_id: String,
    path: String,
    novel_id: i64,
    directory: String,
    fingerprint: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct BackupRestoreChapterDirectory {
    chapter_id: i64,
    novel_id: i64,
    directory: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct BackupRestoreChapter {
    id: i64,
    novel_id: i64,
    path: String,
    name: String,
    chapter_number: Option<String>,
    position: i64,
    page: String,
    bookmark: bool,
    progress: i64,
    is_downloaded: bool,
    content_type: String,
    source_content_type: String,
    content: Option<String>,
    content_bytes: i64,
    media_bytes: i64,
    release_time: Option<String>,
    read_at: Option<i64>,
    // Require the current-format key even when the creation time is unknown.
    #[serde(deserialize_with = "Deserialize::deserialize")]
    created_at: Option<i64>,
    found_at: i64,
    found_by_check: bool,
    updated_at: i64,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct BackupRestoreCategory {
    id: i64,
    #[serde(default)]
    stable_id: Option<String>,
    name: String,
    sort: i64,
    is_system: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct BackupRestoreNovelCategory {
    id: i64,
    novel_id: i64,
    category_id: i64,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct BackupRestoreRepository {
    id: i64,
    url: String,
    name: Option<String>,
    added_at: i64,
    priority: i64,
    enabled: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct BackupRestoreInstalledPlugin {
    id: String,
    name: String,
    lang: String,
    version: String,
    icon_url: String,
    source_url: String,
    source_code: String,
    installed_at: i64,
    #[serde(deserialize_with = "Deserialize::deserialize")]
    repository_url: Option<String>,
}

#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(rename_all = "lowercase")]
enum BackupRestoreVpnGateServerVerdictValue {
    Works,
    Fails,
}

impl BackupRestoreVpnGateServerVerdictValue {
    fn as_str(self) -> &'static str {
        match self {
            Self::Works => "works",
            Self::Fails => "fails",
        }
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct BackupRestoreVpnGateServerVerdict {
    ip: String,
    verdict: BackupRestoreVpnGateServerVerdictValue,
    updated_at: i64,
}

fn bool_to_int(value: bool) -> i64 {
    if value { 1 } else { 0 }
}

async fn restore_vpn_gate_server_verdicts(
    tx: &mut sqlx::Transaction<'_, Sqlite>,
    verdicts: &[BackupRestoreVpnGateServerVerdict],
) -> Result<(), String> {
    for verdict in verdicts {
        if crate::plugin_vpn::saved_profiles::stored::validate_host(&verdict.ip).is_err() {
            return Err(format!(
                "backup_restore_snapshot: VPN server verdict host '{}' must be a canonical IPv4 address or a lowercase domain name",
                verdict.ip
            ));
        }
    }

    sqlx::query("DELETE FROM vpn_gate_server_verdict")
        .execute(&mut **tx)
        .await
        .map_err(|err| format!("backup_restore_snapshot: delete vpn_gate_server_verdict: {err}"))?;

    for verdict in verdicts {
        sqlx::query(
            "INSERT INTO vpn_gate_server_verdict (ip, verdict, updated_at)
             VALUES ($1, $2, $3)",
        )
        .bind(verdict.ip.as_str())
        .bind(verdict.verdict.as_str())
        .bind(verdict.updated_at)
        .execute(&mut **tx)
        .await
        .map_err(|err| format!("backup_restore_snapshot: insert vpn_gate_server_verdict: {err}"))?;
    }

    Ok(())
}

async fn restore_novel_download_goals(
    tx: &mut sqlx::Transaction<'_, Sqlite>,
    goals: &[BackupRestoreNovelDownloadGoal],
) -> Result<(), String> {
    sqlx::query("DELETE FROM novel_download_goal")
        .execute(&mut **tx)
        .await
        .map_err(|err| format!("backup_restore_snapshot: delete novel_download_goal: {err}"))?;
    for goal in goals {
        sqlx::query(
            "INSERT INTO novel_download_goal (novel_id, kind, count, updated_at) VALUES ($1, $2, $3, $4)",
        )
        .bind(goal.novel_id)
        .bind(goal.kind.as_str())
        .bind(goal.count)
        .bind(goal.updated_at)
        .execute(&mut **tx)
        .await
        .map_err(|err| format!("backup_restore_snapshot: insert novel_download_goal: {err}"))?;
    }
    Ok(())
}

fn validate_restore_repositories(repositories: &[BackupRestoreRepository]) -> Result<(), String> {
    let mut urls = std::collections::HashSet::new();
    for repository in repositories {
        if repository.priority < 1 {
            return Err(format!(
                "backup_restore_snapshot: repository {} has invalid priority {}",
                repository.id, repository.priority
            ));
        }
        if !urls.insert(repository.url.as_str()) {
            return Err(format!(
                "backup_restore_snapshot: repository URL {} is listed more than once",
                repository.url
            ));
        }
    }
    Ok(())
}

fn validate_restore_chapter_compositions(manifest: &BackupRestoreManifest) -> Result<(), String> {
    use crate::db::chapter_composition::{
        is_composition_storage_number, ChapterSourceSnapshotDto,
    };
    const MAX_SAFE_INTEGER: i64 = 9_007_199_254_740_991;
    fn text(value: &str) -> bool {
        !value.trim().is_empty() && value.chars().count() <= 4096
    }
    fn nullable_text(value: &Option<String>) -> bool {
        value.as_deref().is_none_or(text)
    }
    fn is_natural(value: i64) -> bool {
        (0..=MAX_SAFE_INTEGER).contains(&value)
    }
    fn source_valid(source: &ChapterSourceSnapshotDto) -> bool {
        [
            source.plugin_id.as_str(),
            source.novel_id.as_str(),
            source.novel_path.as_str(),
            source.chapter_path.as_str(),
            source.name.as_str(),
            source.page.as_str(),
        ]
        .into_iter()
        .all(text)
            && nullable_text(&source.chapter_number)
            && nullable_text(&source.release_time)
            && nullable_text(&source.source_chapter_id)
            && crate::chapter_media::is_plugin_storage_id(&source.plugin_id)
            && crate::chapter_media::is_storage_id(&source.novel_id)
            && !source.novel_path.starts_with("norea-folder:")
            && !source.novel_path.starts_with("//")
            && !source.novel_path.to_ascii_lowercase().starts_with("http://")
            && !source.novel_path.to_ascii_lowercase().starts_with("https://")
            && is_natural(source.position)
            && matches!(
                source.content_type.as_str(),
                "html" | "text" | "pdf" | "markdown" | "epub"
            )
    }
    for novel in &manifest.novels {
        let Some(composition) = &novel.chapter_composition else {
            continue;
        };
        let invalid = || {
            format!(
                "backup_restore_snapshot: invalid chapter composition for novel {}",
                novel.id
            )
        };
        let encoded_len = serde_json::to_vec(composition)
            .map_err(|_| invalid())?
            .len();
        if composition.version != 1
            || !is_natural(composition.updated_at)
            || encoded_len > 16 * 1024 * 1024
            || composition.entries.len() > 100_000
        {
            return Err(invalid());
        }
        let mut by_path = std::collections::HashMap::new();
        for chapter in manifest
            .chapters
            .iter()
            .filter(|chapter| chapter.novel_id == novel.id)
        {
            if by_path.insert(chapter.path.as_str(), chapter).is_some() {
                return Err(invalid());
            }
        }
        let mut ids = HashSet::new();
        let mut paths = HashSet::new();
        let mut numbers = HashSet::new();
        let mut orders = HashSet::new();
        let mut included_paths = HashSet::new();
        for entry in &composition.entries {
            if !text(&entry.id)
                || !text(&entry.path)
                || !is_composition_storage_number(&entry.storage_chapter_number)
            {
                return Err(invalid());
            }
            if !ids.insert(entry.id.as_str())
                || !paths.insert(entry.path.as_str())
                || !numbers.insert(entry.storage_chapter_number.as_str())
            {
                return Err(invalid());
            }
            if entry.sources.is_empty()
                || entry.sources.len() > 1000
                || entry.primary_source >= entry.sources.len()
                || entry.sources.iter().any(|source| !source_valid(source))
            {
                return Err(invalid());
            }
            if !is_natural(entry.user.order)
                || !nullable_text(&entry.user.name)
                || !nullable_text(&entry.user.chapter_number)
            {
                return Err(invalid());
            }
            if entry.user.included {
                if entry.user.order == 0 || !orders.insert(entry.user.order) {
                    return Err(invalid());
                }
                included_paths.insert(entry.path.as_str());
                let source = &entry.sources[entry.primary_source];
                let name = entry
                    .user
                    .name
                    .as_deref()
                    .unwrap_or(source.name.as_str());
                let chapter = by_path.get(entry.path.as_str()).ok_or_else(invalid)?;
                if chapter.chapter_number.as_deref() != Some(entry.storage_chapter_number.as_str())
                    || chapter.position != entry.user.order
                    || chapter.name != name
                    || chapter.source_content_type != source.content_type
                {
                    return Err(invalid());
                }
            }
        }
        if (1..=orders.len() as i64).any(|order| !orders.contains(&order))
            || manifest
                .chapters
                .iter()
                .any(|chapter| {
                    chapter.novel_id == novel.id && !included_paths.contains(chapter.path.as_str())
                })
        {
            return Err(invalid());
        }
    }
    Ok(())
}

fn validate_restore_overrides(manifest: &BackupRestoreManifest) -> Result<(), String> {
    for novel in &manifest.novels {
        let Some(stored) = &novel.work_override else { continue };
        crate::db::novel_override::validate_override_fields(&stored.fields).map_err(|err| {
            format!("backup_restore_snapshot: invalid override for novel {}: {err}", novel.id)
        })?;
    }
    Ok(())
}

fn validate_restore_category_identities(categories: &[BackupRestoreCategory]) -> Result<(), String> {
    let mut seen = std::collections::HashSet::new();
    for category in categories {
        if let Some(stable_id) = &category.stable_id {
            if category.is_system
                || stable_id.is_empty()
                || stable_id.len() > 128
                || !stable_id.bytes().all(|byte| byte.is_ascii_alphanumeric() || b"._:-".contains(&byte))
                || !seen.insert(stable_id)
            {
                return Err("backup_restore_snapshot: invalid or duplicate shared category identity".to_string());
            }
        }
    }
    Ok(())
}

async fn execute_restore_snapshot(
    tx: &mut sqlx::Transaction<'_, Sqlite>,
    manifest: BackupRestoreManifest,
    cache: &BackupRestoreCache,
) -> Result<(), String> {
    if manifest.version != 7 {
        return Err(format!(
            "backup_restore_snapshot: unsupported backup version {}",
            manifest.version
        ));
    }
    if manifest
        .chapters
        .iter()
        .any(|chapter| chapter.content.is_some())
    {
        return Err("backup_restore_snapshot: inline chapter bodies are not supported".to_string());
    }
    validate_restore_repositories(&manifest.repositories)?;
    validate_restore_category_identities(&manifest.categories)?;
    validate_restore_chapter_compositions(&manifest)?;
    validate_restore_overrides(&manifest)?;
    let fenced = sqlx::query("UPDATE user_state_restore_state SET paused=1,restored=1 WHERE id=1")
        .execute(&mut **tx)
        .await
        .map_err(|err| format!("backup_restore_snapshot: pause personal state sharing: {err}"))?;
    if fenced.rows_affected() != 1 {
        return Err("backup_restore_snapshot: personal state restore guard is missing".to_string());
    }
    sqlx::query("DELETE FROM novel_category")
        .execute(&mut **tx)
        .await
        .map_err(|err| format!("backup_restore_snapshot: delete novel_category: {err}"))?;
    sqlx::query("DELETE FROM chapter")
        .execute(&mut **tx)
        .await
        .map_err(|err| format!("backup_restore_snapshot: delete chapter: {err}"))?;
    sqlx::query("DELETE FROM novel_stats")
        .execute(&mut **tx)
        .await
        .map_err(|err| format!("backup_restore_snapshot: delete novel_stats: {err}"))?;
    sqlx::query("DELETE FROM novel")
        .execute(&mut **tx)
        .await
        .map_err(|err| format!("backup_restore_snapshot: delete novel: {err}"))?;
    sqlx::query("DELETE FROM category")
        .execute(&mut **tx)
        .await
        .map_err(|err| format!("backup_restore_snapshot: delete category: {err}"))?;
    sqlx::query("DELETE FROM repository")
        .execute(&mut **tx)
        .await
        .map_err(|err| format!("backup_restore_snapshot: delete repository: {err}"))?;
    sqlx::query("DELETE FROM repository_index_cache")
        .execute(&mut **tx)
        .await
        .map_err(|err| format!("backup_restore_snapshot: delete repository_index_cache: {err}"))?;
    sqlx::query("DELETE FROM installed_plugin")
        .execute(&mut **tx)
        .await
        .map_err(|err| format!("backup_restore_snapshot: delete installed_plugin: {err}"))?;
    restore_vpn_gate_server_verdicts(tx, &manifest.vpn_gate_server_verdicts).await?;

    for category in &manifest.categories {
        sqlx::query("INSERT INTO category (id, name, sort, is_system) VALUES ($1, $2, $3, $4)")
            .bind(category.id)
            .bind(&category.name)
            .bind(category.sort)
            .bind(bool_to_int(category.is_system))
            .execute(&mut **tx)
            .await
            .map_err(|err| format!("backup_restore_snapshot: insert category: {err}"))?;
        if let Some(stable_id) = &category.stable_id {
            sqlx::query("INSERT INTO user_state_category(category_id,local_id) VALUES($1,$2) ON CONFLICT(category_id) DO UPDATE SET local_id=excluded.local_id")
                .bind(stable_id)
                .bind(category.id)
                .execute(&mut **tx)
                .await
                .map_err(|err| format!("backup_restore_snapshot: restore shared category identity: {err}"))?;
        }
    }

    for repository in &manifest.repositories {
        sqlx::query(
            "INSERT INTO repository (id, url, name, added_at, priority, enabled)
             VALUES ($1, $2, $3, $4, $5, $6)",
        )
            .bind(repository.id)
            .bind(repository.url.as_str())
            .bind(repository.name.as_deref())
            .bind(repository.added_at)
            .bind(repository.priority)
            .bind(bool_to_int(repository.enabled))
            .execute(&mut **tx)
            .await
            .map_err(|err| format!("backup_restore_snapshot: insert repository: {err}"))?;
    }

    for plugin in &manifest.installed_plugins {
        sqlx::query(
            "INSERT INTO installed_plugin (
                id, name, lang, version, icon_url, source_url, source_code, installed_at, repository_url
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)",
        )
        .bind(plugin.id.as_str())
        .bind(plugin.name.as_str())
        .bind(plugin.lang.as_str())
        .bind(plugin.version.as_str())
        .bind(plugin.icon_url.as_str())
        .bind(plugin.source_url.as_str())
        .bind(plugin.source_code.as_str())
        .bind(plugin.installed_at)
        .bind(plugin.repository_url.as_deref())
        .execute(&mut **tx)
        .await
        .map_err(|err| format!("backup_restore_snapshot: insert installed_plugin: {err}"))?;
    }

    for novel in &manifest.novels {
        sqlx::query(
            "INSERT INTO novel (
                id, plugin_id, path, name, cover, summary, author, artist,
                status, genres, in_library, is_local,
                created_at, updated_at, library_added_at, last_read_at, rating, source_novel_id
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18)",
        )
        .bind(novel.id)
        .bind(novel.plugin_id.as_str())
        .bind(novel.path.as_str())
        .bind(novel.name.as_str())
        .bind(novel.cover.as_deref())
        .bind(novel.summary.as_deref())
        .bind(novel.author.as_deref())
        .bind(novel.artist.as_deref())
        .bind(novel.status.as_deref())
        .bind(novel.genres.as_deref())
        .bind(bool_to_int(novel.in_library))
        .bind(bool_to_int(novel.is_local))
        .bind(novel.created_at)
        .bind(novel.updated_at)
        .bind(novel.library_added_at)
        .bind(novel.last_read_at)
        .bind(novel.rating)
        .bind(novel.source_novel_id.as_deref())
        .execute(&mut **tx)
        .await
        .map_err(|err| format!("backup_restore_snapshot: insert novel: {err}"))?;
        if let Some(composition) = &novel.chapter_composition {
            let encoded = serde_json::to_string(composition)
                .map_err(|err| format!("backup_restore_snapshot: encode chapter composition: {err}"))?;
            sqlx::query("INSERT INTO novel_chapter_composition(novel_id,payload) VALUES($1,$2)")
                .bind(novel.id)
                .bind(encoded)
                .execute(&mut **tx)
                .await
                .map_err(|err| format!("backup_restore_snapshot: insert chapter composition: {err}"))?;
        }
        if let Some(stored) = &novel.work_override {
            crate::db::novel_override::save_novel_override_fields_in_conn(&mut **tx, novel.id, &stored.fields)
                .await
                .map_err(|err| format!("backup_restore_snapshot: insert override: {err}"))?;
        }
    }

    let stored_chapters: HashSet<_> = cache.chapters.iter()
        .map(|chapter| (chapter.novel_id, chapter.chapter_id)).collect();
    for chapter in &manifest.chapters {
        let restored_body = stored_chapters.contains(&(chapter.novel_id, chapter.id));
        let restored_downloaded = chapter.is_downloaded && restored_body;
        let restored_content_bytes = if restored_body {
            chapter.content_bytes
        } else {
            0
        };
        let restored_media_bytes = if restored_body {
            chapter.media_bytes
        } else {
            0
        };
        sqlx::query(
            "INSERT INTO chapter (
                id, novel_id, path, name, chapter_number, position, page,
                bookmark, progress, is_downloaded, content_bytes,
                media_bytes, media_repair_needed, content_type,
                stored_content_type, release_time, read_at, created_at,
                found_at, updated_at, found_by_check
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21)",
        )
        .bind(chapter.id)
        .bind(chapter.novel_id)
        .bind(chapter.path.as_str())
        .bind(chapter.name.as_str())
        .bind(chapter.chapter_number.as_deref())
        .bind(chapter.position)
        .bind(chapter.page.as_str())
        .bind(bool_to_int(chapter.bookmark))
        .bind(chapter.progress)
        .bind(bool_to_int(restored_downloaded))
        .bind(restored_content_bytes)
        .bind(restored_media_bytes)
        .bind(bool_to_int(restored_body && !restored_downloaded))
        .bind(chapter.source_content_type.as_str())
        .bind(if restored_body {
            Some(chapter.content_type.as_str())
        } else {
            None
        })
        .bind(chapter.release_time.as_deref())
        .bind(chapter.read_at)
        .bind(chapter.created_at)
        .bind(chapter.found_at)
        .bind(chapter.updated_at)
        .bind(bool_to_int(chapter.found_by_check))
        .execute(&mut **tx)
        .await
        .map_err(|err| format!("backup_restore_snapshot: insert chapter: {err}"))?;
    }

    for link in &manifest.novel_categories {
        sqlx::query("INSERT INTO novel_category (id, novel_id, category_id) VALUES ($1, $2, $3)")
            .bind(link.id)
            .bind(link.novel_id)
            .bind(link.category_id)
            .execute(&mut **tx)
            .await
            .map_err(|err| format!("backup_restore_snapshot: insert novel_category: {err}"))?;
    }

    restore_novel_download_goals(tx, &manifest.download_goals).await?;

    restore_metadata_cache(tx, cache).await
}

async fn restore_metadata_cache(
    tx: &mut sqlx::Transaction<'_, Sqlite>,
    cache: &BackupRestoreCache,
) -> Result<(), String> {
    for table in [
        "work_metadata_file_cache",
        "work_metadata_directory_cache",
        "work_metadata_reading_state",
        "chapter_download_queue",
        "download_cache_work",
        "vpn_download_plan",
        "vpn_download_profile_issue",
    ] {
        sqlx::query(AssertSqlSafe(format!("DELETE FROM {table}")))
            .execute(&mut **tx)
            .await
            .map_err(|err| format!("backup_restore_snapshot: clear {table}: {err}"))?;
    }
    sqlx::query("DELETE FROM content_sync_cache WHERE cache_key LIKE 'norea-content-source:%' OR cache_key LIKE 'norea-content-chapter-source:%'")
        .execute(&mut **tx)
        .await
        .map_err(|err| format!("backup_restore_snapshot: clear replaced novel source IDs: {err}"))?;
    for file in &cache.files {
        let result = sqlx::query(
            "INSERT INTO work_metadata_file_cache(plugin_id,path,novel_id,directory,fingerprint)
             SELECT $1,$2,$3,$4,$5 WHERE EXISTS(SELECT 1 FROM novel WHERE id=$3 AND plugin_id=$1 AND path=$2)",
        )
        .bind(&file.plugin_id)
        .bind(&file.path)
        .bind(file.novel_id)
        .bind(&file.directory)
        .bind(&file.fingerprint)
        .execute(&mut **tx)
        .await
        .map_err(|err| format!("backup_restore_snapshot: restore metadata cache: {err}"))?;
        if result.rows_affected() != 1 {
            return Err("backup_restore_snapshot: metadata cache identity mismatch".to_string());
        }
        sqlx::query(
            "INSERT INTO work_metadata_sync_journal(plugin_id,path,revision) VALUES($1,$2,1)
             ON CONFLICT(plugin_id,path) DO UPDATE SET revision=revision+1",
        )
        .bind(&file.plugin_id)
        .bind(&file.path)
        .execute(&mut **tx)
        .await
        .map_err(|err| format!("backup_restore_snapshot: mark retained metadata for sync: {err}"))?;
    }
    for chapter in &cache.chapters {
        let result = sqlx::query(
            "INSERT INTO work_metadata_directory_cache(chapter_id,novel_id,directory)
             SELECT $1,$2,$3 WHERE EXISTS(SELECT 1 FROM chapter WHERE id=$1 AND novel_id=$2 AND stored_content_type IS NOT NULL)",
        )
        .bind(chapter.chapter_id)
        .bind(chapter.novel_id)
        .bind(&chapter.directory)
        .execute(&mut **tx)
        .await
        .map_err(|err| format!("backup_restore_snapshot: restore chapter directories: {err}"))?;
        if result.rows_affected() != 1 {
            return Err("backup_restore_snapshot: chapter cache identity mismatch".to_string());
        }
    }
    sqlx::query(
        "INSERT INTO work_metadata_reading_state(plugin_id,novel_path,chapter_path,progress,bookmark,read_at)
         SELECT n.plugin_id,n.path,c.path,c.progress,c.bookmark,c.read_at FROM chapter c JOIN novel n ON n.id=c.novel_id",
    )
    .execute(&mut **tx)
    .await
    .map_err(|err| format!("backup_restore_snapshot: restore reading state cache: {err}"))?;
    sqlx::query("DELETE FROM work_metadata_dirty")
        .execute(&mut **tx)
        .await
        .map_err(|err| format!("backup_restore_snapshot: discard file publication: {err}"))?;
    sqlx::query("INSERT OR IGNORE INTO work_metadata_cache_state(id) VALUES(1)")
        .execute(&mut **tx)
        .await
        .map_err(|err| format!("backup_restore_snapshot: initialize metadata cache: {err}"))?;
    Ok(())
}

fn write_manifest_entry<W: Write + Seek>(
    zip: &mut ZipWriter<W>,
    manifest_json: &str,
    error_prefix: &str,
) -> Result<(), String> {
    let options = SimpleFileOptions::default()
        .compression_method(CompressionMethod::Deflated)
        .unix_permissions(0o644);
    zip.start_file(MANIFEST_ENTRY, options)
        .map_err(|err| format!("{error_prefix}: start manifest: {err}"))?;
    zip.write_all(manifest_json.as_bytes())
        .map_err(|err| format!("{error_prefix}: write manifest: {err}"))?;
    Ok(())
}

fn write_backup_zip_file<W: Write + Seek>(
    file: W,
    manifest_json: &str,
    error_prefix: &str,
) -> Result<(), String> {
    let mut zip = ZipWriter::new(BufWriter::new(file));
    write_manifest_entry(&mut zip, manifest_json, error_prefix)?;
    zip.finish()
        .map_err(|err| format!("{error_prefix}: finalize: {err}"))?;
    Ok(())
}

fn write_backup_zip(manifest_json: &str, output_path: &str) -> Result<(), String> {
    let trimmed = output_path.trim();
    if trimmed.starts_with("content://") {
        let bytes = backup_zip_bytes(manifest_json)?;
        let mut writer = crate::android_content_io::open_path_or_uri_write_truncate(trimmed)
            .map_err(|err| format!("backup_pack: failed to open '{trimmed}': {err}"))?;
        writer
            .write_all(&bytes)
            .and_then(|()| writer.flush())
            .map_err(|err| format!("backup_pack: failed to write '{trimmed}': {err}"))?;
        return Ok(());
    }
    let resolved = crate::android_content_io::resolve_filesystem_path(trimmed)?;
    let file = File::create(&resolved)
        .map_err(|err| format!("backup_pack: failed to create '{}': {err}", resolved.display()))?;
    write_backup_zip_file(file, manifest_json, "backup_pack")
}

fn backup_zip_bytes(manifest_json: &str) -> Result<Vec<u8>, String> {
    let mut zip = ZipWriter::new(Cursor::new(Vec::new()));
    write_manifest_entry(&mut zip, manifest_json, "backup_pack_bytes")?;
    let cursor = zip
        .finish()
        .map_err(|err| format!("backup_pack_bytes: finalize: {err}"))?;
    Ok(cursor.into_inner())
}

async fn backup_blocking<T, F>(operation: &'static str, task: F) -> Result<T, String>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T, String> + Send + 'static,
{
    async_runtime::spawn_blocking(task)
        .await
        .map_err(|err| format!("{operation}: blocking task failed: {err}"))?
}

/// Write a backup zip to `output_path`.
///
/// `manifest_json` should be the output of TS-side
/// `encodeBackupManifest(...)`; this command does not validate or
/// reshape it; the JS side owns the schema.
#[tauri::command]
pub async fn backup_pack(manifest_json: String, output_path: String) -> Result<(), String> {
    backup_blocking("backup_pack", move || {
        write_backup_zip(&manifest_json, &output_path)
    })
    .await
}

/// `norea-auto-backup-<yyyyMMddHHmmss>.zip`, the only names automatic backups
/// create and the only files their pruning may delete.
fn is_auto_backup_name(name: &str) -> bool {
    name.strip_prefix(AUTO_BACKUP_PREFIX)
        .and_then(|rest| rest.strip_suffix(".zip"))
        .is_some_and(|stamp| stamp.len() == 14 && stamp.bytes().all(|byte| byte.is_ascii_digit()))
}

/// Writes the archive under a temporary name, renames it into place, then
/// deletes the oldest automatic backups beyond `keep`. Other files in the
/// folder are never touched, and nothing is pruned when the write fails.
fn publish_auto_backup(
    dir: &Path,
    manifest_json: &str,
    file_name: &str,
    keep: u32,
) -> Result<Vec<String>, String> {
    if !is_auto_backup_name(file_name) {
        return Err(format!("backup_publish_auto: invalid file name {file_name}"));
    }
    if !(1..=MAX_AUTO_BACKUP_KEEP).contains(&keep) {
        return Err(format!("backup_publish_auto: invalid keep count {keep}"));
    }
    fs::create_dir_all(dir).map_err(|err| {
        let prefix = match err.kind() {
            std::io::ErrorKind::NotFound
            | std::io::ErrorKind::NotADirectory
            | std::io::ErrorKind::AlreadyExists
            | std::io::ErrorKind::PermissionDenied => AUTO_BACKUP_FOLDER_UNAVAILABLE,
            _ => "backup_publish_auto",
        };
        format!("{prefix}: create {}: {err}", dir.display())
    })?;
    let partial = dir.join(format!(".{file_name}.partial"));
    let file = File::create(&partial)
        .map_err(|err| format!("backup_publish_auto: create {}: {err}", partial.display()))?;
    let written = write_backup_zip_file(&file, manifest_json, "backup_publish_auto")
        .and_then(|()| file.sync_all().map_err(|err| format!("backup_publish_auto: sync: {err}")));
    drop(file);
    if let Err(err) = written.and_then(|()| {
        fs::rename(&partial, dir.join(file_name))
            .map_err(|err| format!("backup_publish_auto: publish {file_name}: {err}"))
    }) {
        let _ = fs::remove_file(&partial);
        return Err(err);
    }
    let mut names: Vec<String> = fs::read_dir(dir)
        .map_err(|err| format!("backup_publish_auto: list {}: {err}", dir.display()))?
        .filter_map(|entry| entry.ok()?.file_name().into_string().ok())
        .filter(|name| is_auto_backup_name(name))
        .collect();
    names.sort_unstable_by(|a, b| b.cmp(a));
    let pruned: Vec<String> = names.into_iter().skip(keep as usize).collect();
    for name in &pruned {
        fs::remove_file(dir.join(name))
            .map_err(|err| format!("backup_publish_auto: remove old backup {name}: {err}"))?;
    }
    Ok(pruned)
}

/// Publishes an automatic backup into `backups/` of the storage folder.
#[tauri::command]
pub async fn backup_publish_auto(
    app: AppHandle,
    manifest_json: String,
    file_name: String,
    keep: u32,
) -> Result<(), String> {
    backup_blocking("backup_publish_auto", move || {
        let root = crate::chapter_media::media_root(&app)
            .map_err(|err| format!("{AUTO_BACKUP_FOLDER_UNAVAILABLE}: {err}"))?;
        publish_auto_backup(&root.join(AUTO_BACKUP_DIR), &manifest_json, &file_name, keep).map(|_| ())
    })
    .await
}

#[tauri::command]
pub async fn backup_pack_bytes(manifest_json: String) -> Result<Vec<u8>, String> {
    backup_blocking("backup_pack_bytes", move || {
        backup_zip_bytes(&manifest_json)
    })
    .await
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupGatheredNovelDto {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub chapter_composition_payload: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub override_payload: Option<String>,
    pub id: i64,
    pub plugin_id: String,
    pub source_novel_id: Option<String>,
    pub path: String,
    pub name: String,
    pub cover: Option<String>,
    pub summary: Option<String>,
    pub author: Option<String>,
    pub artist: Option<String>,
    pub status: Option<String>,
    pub genres: Option<String>,
    pub rating: Option<f64>,
    pub in_library: bool,
    pub is_local: bool,
    pub created_at: i64,
    pub updated_at: i64,
    pub library_added_at: Option<i64>,
    pub last_read_at: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupGatheredChapterDto {
    pub id: i64,
    pub novel_id: i64,
    pub path: String,
    pub name: String,
    pub chapter_number: Option<String>,
    pub position: i64,
    pub page: String,
    pub bookmark: bool,
    pub progress: i64,
    pub is_downloaded: bool,
    pub source_content_type: String,
    pub stored_content_type: Option<String>,
    pub content_bytes: i64,
    pub media_bytes: i64,
    pub release_time: Option<String>,
    pub read_at: Option<i64>,
    pub created_at: Option<i64>,
    pub found_at: i64,
    pub found_by_check: bool,
    pub updated_at: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupGatheredCategoryDto {
    pub id: i64,
    pub name: String,
    pub sort: i64,
    pub is_system: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stable_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupGatheredNovelCategoryDto {
    pub id: i64,
    pub novel_id: i64,
    pub category_id: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupGatheredRepositoryDto {
    pub id: i64,
    pub url: String,
    pub name: Option<String>,
    pub added_at: i64,
    pub priority: i64,
    pub enabled: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupGatheredInstalledPluginDto {
    pub id: String,
    pub name: String,
    pub lang: String,
    pub version: String,
    pub icon_url: String,
    pub source_url: String,
    pub source_code: String,
    pub installed_at: i64,
    pub repository_url: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupGatheredVpnGateServerVerdictDto {
    pub ip: String,
    pub verdict: String,
    pub updated_at: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupGatheredNovelDownloadGoalDto {
    pub novel_id: i64,
    pub kind: String,
    pub count: Option<i64>,
    pub updated_at: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupGatheredSnapshotDto {
    pub novels: Vec<BackupGatheredNovelDto>,
    pub chapters: Vec<BackupGatheredChapterDto>,
    pub categories: Vec<BackupGatheredCategoryDto>,
    pub novel_categories: Vec<BackupGatheredNovelCategoryDto>,
    pub repositories: Vec<BackupGatheredRepositoryDto>,
    pub installed_plugins: Vec<BackupGatheredInstalledPluginDto>,
    pub vpn_gate_server_verdicts: Vec<BackupGatheredVpnGateServerVerdictDto>,
    pub download_goals: Vec<BackupGatheredNovelDownloadGoalDto>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CachedChapterDirectoryDto {
    pub plugin_id: String,
    pub novel_path: String,
    pub chapter_path: String,
    pub directory: String,
    pub stored_content_type: Option<String>,
    pub content_bytes: i64,
    pub media_bytes: i64,
}

async fn gather_backup_snapshot_in_tx(
    tx: &mut sqlx::Transaction<'_, Sqlite>,
) -> Result<BackupGatheredSnapshotDto, String> {
    let novel_rows = sqlx::query(
        "SELECT
            id,
            plugin_id,
            source_novel_id,
            path,
            name,
            cover,
            summary,
            author,
            artist,
            status,
            genres,
            rating,
            in_library,
            is_local,
            created_at,
            updated_at,
            library_added_at,
            last_read_at,
            (SELECT payload FROM novel_chapter_composition WHERE novel_id = novel.id) AS chapter_composition_payload,
            (SELECT payload FROM novel_override WHERE novel_id = novel.id) AS override_payload
         FROM novel
         ORDER BY id",
    )
    .fetch_all(&mut **tx)
    .await
    .map_err(|err| format!("backup_gather_snapshot: select novels: {err}"))?;

    let mut novels = Vec::with_capacity(novel_rows.len());
    for row in novel_rows {
        let plugin_id: String = row.get("plugin_id");
        let is_local_flag: i64 = row.get("is_local");
        novels.push(BackupGatheredNovelDto {
            chapter_composition_payload: row.get("chapter_composition_payload"),
            override_payload: row.get("override_payload"),
            id: row.get("id"),
            is_local: plugin_id == "local" && is_local_flag != 0,
            plugin_id,
            source_novel_id: row.get("source_novel_id"),
            path: row.get("path"),
            name: row.get("name"),
            cover: row.get("cover"),
            summary: row.get("summary"),
            author: row.get("author"),
            artist: row.get("artist"),
            status: row.get("status"),
            genres: row.get("genres"),
            rating: crate::db::decode_sqlite_opt_f64(&row, "rating"),
            in_library: row.get::<i64, _>("in_library") != 0,
            created_at: row.get("created_at"),
            updated_at: row.get("updated_at"),
            library_added_at: row.get("library_added_at"),
            last_read_at: row.get("last_read_at"),
        });
    }

    let chapter_rows = sqlx::query(
        "SELECT
            id,
            novel_id,
            path,
            name,
            chapter_number,
            position,
            page,
            bookmark,
            progress,
            is_downloaded,
            content_type,
            stored_content_type,
            content_bytes,
            media_bytes,
            release_time,
            read_at,
            created_at,
            found_at,
            found_by_check,
            updated_at
         FROM chapter
         ORDER BY id",
    )
    .fetch_all(&mut **tx)
    .await
    .map_err(|err| format!("backup_gather_snapshot: select chapters: {err}"))?;

    let mut chapters = Vec::with_capacity(chapter_rows.len());
    for row in chapter_rows {
        let progress = row
            .try_get::<i64, _>("progress")
            .unwrap_or_else(|_| crate::db::decode_sqlite_f64(&row, "progress") as i64);
        chapters.push(BackupGatheredChapterDto {
            id: row.get("id"),
            novel_id: row.get("novel_id"),
            path: row.get("path"),
            name: row.get("name"),
            chapter_number: row.get("chapter_number"),
            position: row.get("position"),
            page: row.get("page"),
            bookmark: row.get::<i64, _>("bookmark") != 0,
            progress,
            is_downloaded: row.get::<i64, _>("is_downloaded") != 0,
            source_content_type: row.get("content_type"),
            stored_content_type: row.get("stored_content_type"),
            content_bytes: row.get("content_bytes"),
            media_bytes: row.get("media_bytes"),
            release_time: row.get("release_time"),
            read_at: row.get("read_at"),
            created_at: row.get("created_at"),
            found_at: row.get("found_at"),
            found_by_check: row.get::<i64, _>("found_by_check") != 0,
            updated_at: row.get("updated_at"),
        });
    }

    let category_rows = sqlx::query(
        "SELECT id, name, sort, is_system
         FROM category
         ORDER BY id",
    )
    .fetch_all(&mut **tx)
    .await
    .map_err(|err| format!("backup_gather_snapshot: select categories: {err}"))?;

    let mut categories = Vec::with_capacity(category_rows.len());
    for row in category_rows {
        let id: i64 = row.get("id");
        let is_system = row.get::<i64, _>("is_system") != 0;
        let stable_id = if is_system {
            None
        } else {
            crate::db::user_state::core::stable_category_id_in_tx(tx, id, false).await?
        };
        categories.push(BackupGatheredCategoryDto {
            id,
            name: row.get("name"),
            sort: row.get("sort"),
            is_system,
            stable_id,
        });
    }

    let novel_category_rows = sqlx::query(
        "SELECT id, novel_id, category_id
         FROM novel_category
         ORDER BY id",
    )
    .fetch_all(&mut **tx)
    .await
    .map_err(|err| format!("backup_gather_snapshot: select novel_category: {err}"))?;

    let novel_categories = novel_category_rows
        .into_iter()
        .map(|row| BackupGatheredNovelCategoryDto {
            id: row.get("id"),
            novel_id: row.get("novel_id"),
            category_id: row.get("category_id"),
        })
        .collect();

    let repository_rows = sqlx::query(
        "SELECT id, url, name, added_at, priority, enabled
         FROM repository
         ORDER BY priority, id",
    )
    .fetch_all(&mut **tx)
    .await
    .map_err(|err| format!("backup_gather_snapshot: select repositories: {err}"))?;

    let repositories = repository_rows
        .into_iter()
        .map(|row| BackupGatheredRepositoryDto {
            id: row.get("id"),
            url: row.get("url"),
            name: row.get("name"),
            added_at: row.get("added_at"),
            priority: row.get("priority"),
            enabled: row.get::<i64, _>("enabled") != 0,
        })
        .collect();

    let installed_plugin_rows = sqlx::query(
        "SELECT
            id,
            name,
            lang,
            version,
            icon_url,
            source_url,
            source_code,
            installed_at,
            repository_url
         FROM installed_plugin
         ORDER BY installed_at DESC, id ASC",
    )
    .fetch_all(&mut **tx)
    .await
    .map_err(|err| format!("backup_gather_snapshot: select installed_plugin: {err}"))?;

    let installed_plugins = installed_plugin_rows
        .into_iter()
        .map(|row| BackupGatheredInstalledPluginDto {
            id: row.get("id"),
            name: row.get("name"),
            lang: row.get("lang"),
            version: row.get("version"),
            icon_url: row.get("icon_url"),
            source_url: row.get("source_url"),
            source_code: row.get("source_code"),
            installed_at: row.get("installed_at"),
            repository_url: row.get("repository_url"),
        })
        .collect();

    let verdict_rows = sqlx::query(
        "SELECT ip, verdict, updated_at
         FROM vpn_gate_server_verdict
         ORDER BY ip",
    )
    .fetch_all(&mut **tx)
    .await
    .map_err(|err| format!("backup_gather_snapshot: select vpn_gate_server_verdict: {err}"))?;

    let vpn_gate_server_verdicts = verdict_rows
        .into_iter()
        .map(|row| BackupGatheredVpnGateServerVerdictDto {
            ip: row.get("ip"),
            verdict: row.get("verdict"),
            updated_at: row.get("updated_at"),
        })
        .collect();

    let goal_rows = sqlx::query(
        "SELECT novel_id, kind, count, updated_at
         FROM novel_download_goal
         ORDER BY novel_id",
    )
    .fetch_all(&mut **tx)
    .await
    .map_err(|err| format!("backup_gather_snapshot: select novel_download_goal: {err}"))?;

    let download_goals = goal_rows
        .into_iter()
        .map(|row| BackupGatheredNovelDownloadGoalDto {
            novel_id: row.get("novel_id"),
            kind: row.get("kind"),
            count: row.get("count"),
            updated_at: row.get("updated_at"),
        })
        .collect();

    Ok(BackupGatheredSnapshotDto {
        novels,
        chapters,
        categories,
        novel_categories,
        repositories,
        installed_plugins,
        vpn_gate_server_verdicts,
        download_goals,
    })
}

async fn list_cached_chapter_directories_from_pool(
    pool: &SqlitePool,
) -> Result<Vec<CachedChapterDirectoryDto>, String> {
    let rows = sqlx::query(
        "SELECT
            n.plugin_id,
            n.path AS novel_path,
            c.path AS chapter_path,
            d.directory,
            c.stored_content_type,
            c.content_bytes,
            c.media_bytes
         FROM work_metadata_directory_cache d
         JOIN chapter c ON c.id = d.chapter_id
         JOIN novel n ON n.id = c.novel_id",
    )
    .fetch_all(pool)
    .await
    .map_err(|err| format!("backup_list_cached_chapter_directories: {err}"))?;

    Ok(rows
        .into_iter()
        .map(|row| CachedChapterDirectoryDto {
            plugin_id: row.get("plugin_id"),
            novel_path: row.get("novel_path"),
            chapter_path: row.get("chapter_path"),
            directory: row.get("directory"),
            stored_content_type: row.get("stored_content_type"),
            content_bytes: row.get("content_bytes"),
            media_bytes: row.get("media_bytes"),
        })
        .collect())
}

#[tauri::command]
pub async fn backup_gather_snapshot(
    db: State<'_, AppDatabase>,
) -> Result<BackupGatheredSnapshotDto, String> {
    let mut tx = db
        .writer()
        .begin_with("BEGIN IMMEDIATE")
        .await
        .map_err(|err| format!("backup_gather_snapshot: begin transaction: {err}"))?;

    match gather_backup_snapshot_in_tx(&mut tx).await {
        Ok(snapshot) => {
            tx.commit()
                .await
                .map_err(|err| format!("backup_gather_snapshot: commit transaction: {err}"))?;
            Ok(snapshot)
        }
        Err(error) => {
            let _ = tx.rollback().await;
            Err(error)
        }
    }
}

const MAX_PRE_CANCELLED_SCAN_IDS: usize = 256;

#[derive(Default)]
pub struct BackupRestoreScanState {
    active: Mutex<HashMap<String, Arc<AtomicBool>>>,
    pre_cancelled: Mutex<HashSet<String>>,
}

struct BackupScanRegistrationGuard<'a> {
    state: &'a BackupRestoreScanState,
    scan_id: String,
    flag: Arc<AtomicBool>,
}

impl Drop for BackupScanRegistrationGuard<'_> {
    fn drop(&mut self) {
        self.state.unregister(&self.scan_id, &self.flag);
    }
}

impl BackupRestoreScanState {
    fn register(&self, scan_id: &str) -> Arc<AtomicBool> {
        let mut active = self.active.lock().unwrap_or_else(|e| e.into_inner());
        let mut pre = self.pre_cancelled.lock().unwrap_or_else(|e| e.into_inner());
        let already_cancelled = pre.remove(scan_id);
        let flag = Arc::new(AtomicBool::new(already_cancelled));
        active.insert(scan_id.to_string(), Arc::clone(&flag));
        flag
    }

    fn unregister(&self, scan_id: &str, flag: &Arc<AtomicBool>) {
        let mut active = self.active.lock().unwrap_or_else(|e| e.into_inner());
        if active
            .get(scan_id)
            .is_some_and(|existing| Arc::ptr_eq(existing, flag))
        {
            active.remove(scan_id);
        }
    }

    pub fn cancel(&self, scan_id: &str) {
        let active = self.active.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(flag) = active.get(scan_id) {
            flag.store(true, Ordering::Release);
            return;
        }
        drop(active);
        let mut pre = self.pre_cancelled.lock().unwrap_or_else(|e| e.into_inner());
        if pre.len() >= MAX_PRE_CANCELLED_SCAN_IDS {
            pre.clear();
        }
        pre.insert(scan_id.to_string());
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupScannedStoredWorkDto {
    pub directory: String,
    pub metadata: crate::db::work_metadata::NovelMetadataV1Dto,
    pub cover_data_url: Option<String>,
    pub chapters: Vec<crate::db::work_metadata::StoredNovelChapterDto>,
    pub fingerprint: String,
}

pub(crate) fn scan_stored_works_at(
    root: &Path,
    cancelled: &AtomicBool,
) -> Result<Vec<BackupScannedStoredWorkDto>, String> {
    if cancelled.load(Ordering::Acquire) {
        return Err("Storage recovery cancelled.".to_string());
    }
    let paths = crate::chapter_media::list_work_metadata_files_at(root)?;
    let mut identities = HashSet::<(String, String)>::new();
    let mut scanned = Vec::new();
    for path in paths {
        if cancelled.load(Ordering::Acquire) {
            return Err("Storage recovery cancelled.".to_string());
        }
        let Some(bytes) = crate::chapter_media::read_work_metadata_bytes_at(root, &path)? else {
            continue;
        };
        let Ok((mut metadata, _)) = crate::db::work_metadata::parse_novel_metadata_bytes(&bytes)
        else {
            log::warn!("[work-metadata] skipped invalid metadata {path}");
            continue;
        };
        let directory = path
            .strip_suffix("/novel.json")
            .unwrap_or(&path)
            .to_string();
        let expected_directory = format!(
            "contents/{}/{}",
            metadata.identity.plugin_id, metadata.identity.novel_id
        );
        if directory != expected_directory {
            continue;
        }
        let identity = (
            metadata.identity.plugin_id.clone(),
            metadata.identity.novel_path.clone(),
        );
        if !identities.insert(identity) {
            return Err(format!("work metadata: duplicate work {path}"));
        }
        metadata.cover = crate::db::work_metadata::discover_stored_novel_cover_at(
            root,
            &directory,
            metadata.cover.as_ref(),
        )?;
        if cancelled.load(Ordering::Acquire) {
            return Err("Storage recovery cancelled.".to_string());
        }
        let cover_bytes =
            crate::db::work_metadata::read_stored_novel_cover_at(root, &directory, &metadata)?;
        let cover_data_url = match (
            cover_bytes,
            metadata
                .cover
                .as_ref()
                .and_then(|cover| cover.content_type.as_deref()),
        ) {
            (Some(data), Some(content_type)) => Some(format!(
                "data:{content_type};base64,{}",
                crate::db::work_metadata::encode_base64(&data)
            )),
            _ => None,
        };
        let chapters = crate::db::work_metadata::list_stored_novel_chapters_cancellable_at(
            root,
            &directory,
            Some(cancelled),
        )?;
        if cancelled.load(Ordering::Acquire) {
            return Err("Storage recovery cancelled.".to_string());
        }
        let fingerprint = crate::db::work_metadata::stored_novel_metadata_fingerprint(&metadata)?;
        scanned.push(BackupScannedStoredWorkDto {
            directory,
            metadata,
            cover_data_url,
            chapters,
            fingerprint,
        });
    }
    Ok(scanned)
}

#[tauri::command]
pub async fn backup_scan_stored_works(
    app: AppHandle,
    scan_state: State<'_, BackupRestoreScanState>,
    scan_id: String,
) -> Result<Vec<BackupScannedStoredWorkDto>, String> {
    let flag = scan_state.register(&scan_id);
    let _guard = BackupScanRegistrationGuard {
        state: &scan_state,
        scan_id,
        flag: Arc::clone(&flag),
    };
    let Some(root) = crate::chapter_media::optional_media_root(&app)? else {
        return Ok(Vec::new());
    };
    async_runtime::spawn_blocking(move || scan_stored_works_at(&root, &flag))
        .await
        .map_err(|err| format!("backup_scan_stored_works: scan task failed: {err}"))?
}

#[tauri::command]
pub async fn backup_cancel_stored_works_scan(
    scan_state: State<'_, BackupRestoreScanState>,
    scan_id: String,
) -> Result<(), String> {
    scan_state.cancel(&scan_id);
    Ok(())
}

#[tauri::command]
pub async fn backup_list_cached_chapter_directories(
    db: State<'_, AppDatabase>,
    read_mode: Option<crate::db::ReadMode>,
) -> Result<Vec<CachedChapterDirectoryDto>, String> {
    list_cached_chapter_directories_from_pool(db.pool_for(read_mode.unwrap_or_default())).await
}

#[tauri::command]
pub async fn backup_restore_snapshot(
    db: State<'_, AppDatabase>,
    manifest_json: String,
    cache_json: String,
) -> Result<crate::db::DbMutationEnvelope<()>, String> {
    let manifest: BackupRestoreManifest = serde_json::from_str(&manifest_json)
        .map_err(|err| format!("backup_restore_snapshot: parse manifest: {err}"))?;
    let cache: BackupRestoreCache = serde_json::from_str(&cache_json)
        .map_err(|err| format!("backup_restore_snapshot: parse storage cache: {err}"))?;
    let mut tx = db
        .writer()
        .begin_with("BEGIN IMMEDIATE")
        .await
        .map_err(|err| format!("backup_restore_snapshot: begin transaction: {err}"))?;

    if let Err(error) = crate::db::tx::recover_metadata_files_in_tx(db.writer(), &mut tx).await {
        let _ = tx.rollback().await;
        return Err(error);
    }

    if let Err(error) = execute_restore_snapshot(&mut tx, manifest, &cache).await {
        let _ = tx.rollback().await;
        return Err(error);
    }

    tx.commit()
        .await
        .map_err(|err| format!("backup_restore_snapshot: commit transaction: {err}"))?;
    // Return empty effects so restoreBackupSnapshot retains its explicit
    // post-commit directory restore, cover invalidation, and store rehydration order.
    Ok(crate::db::DbMutationEnvelope {
        value: (),
        effects: crate::db::DbMutationEffects::default(),
    })
}

/// Read the current manifest-only archive. Missing or extra entries are errors.
fn read_backup_archive<R: Read + Seek>(reader: R) -> Result<UnpackedBackup, String> {
    read_backup_archive_with_limits(reader, BackupArchiveLimits::DEFAULT)
}

fn ensure_entry_declared_size(
    name: &str,
    entry_kind: &str,
    size: u64,
    max_size: u64,
) -> Result<(), String> {
    if size > max_size {
        return Err(format!(
            "backup_unpack: {entry_kind} entry '{name}' is {size} bytes, which exceeds the {max_size} byte limit"
        ));
    }
    Ok(())
}

fn read_limited_bytes<R: Read>(
    reader: &mut R,
    max_bytes: u64,
    label: &str,
) -> Result<Vec<u8>, String> {
    let mut output = Vec::new();
    let mut total = 0_u64;
    let mut buffer = [0_u8; 8192];

    loop {
        let read = reader
            .read(&mut buffer)
            .map_err(|err| format!("backup_unpack: read {label}: {err}"))?;
        if read == 0 {
            break;
        }
        total = total
            .checked_add(read as u64)
            .ok_or_else(|| format!("backup_unpack: read {label}: byte count overflow"))?;
        if total > max_bytes {
            return Err(format!(
                "backup_unpack: {label} exceeds the {max_bytes} byte limit"
            ));
        }
        output.extend_from_slice(&buffer[..read]);
    }

    Ok(output)
}

fn read_limited_string<R: Read>(
    reader: &mut R,
    max_bytes: u64,
    label: &str,
) -> Result<String, String> {
    let bytes = read_limited_bytes(reader, max_bytes, label)?;
    String::from_utf8(bytes)
        .map_err(|err| format!("backup_unpack: {label} is not valid UTF-8: {err}"))
}

fn read_backup_archive_with_limits<R: Read + Seek>(
    reader: R,
    limits: BackupArchiveLimits,
) -> Result<UnpackedBackup, String> {
    let mut archive =
        ZipArchive::new(reader).map_err(|err| format!("backup_unpack: not a valid zip: {err}"))?;

    if archive.len() > limits.max_entries {
        return Err(format!(
            "backup_unpack: archive has {} entries, which exceeds the {} entry limit",
            archive.len(),
            limits.max_entries
        ));
    }

    let mut manifest_json: Option<String> = None;
    let mut budget = BackupArchiveReadBudget::new(limits);

    for index in 0..archive.len() {
        let mut entry = archive
            .by_index(index)
            .map_err(|err| format!("backup_unpack: read entry {index}: {err}"))?;
        let name = entry
            .name()
            .map_err(|err| format!("backup_unpack: read entry {index} name: {err}"))?
            .into_owned();
        if entry.is_dir() {
            continue;
        }
        let declared_size = entry.size();
        budget.validate_declared_entry(&name, declared_size, entry.compressed_size())?;

        if name == MANIFEST_ENTRY {
            ensure_entry_declared_size(
                &name,
                "manifest",
                declared_size,
                limits.max_manifest_bytes,
            )?;
            let buf = read_limited_string(&mut entry, limits.max_manifest_bytes, "manifest")?;
            budget.validate_actual_entry_size(&name, declared_size, buf.len() as u64)?;
            manifest_json = Some(buf);
            continue;
        }

        return Err(format!("backup_unpack: unsupported archive entry '{name}'"));
    }

    let manifest_json = manifest_json
        .ok_or_else(|| "backup_unpack: archive is missing manifest.json".to_string())?;

    Ok(UnpackedBackup { manifest_json })
}

#[tauri::command]
pub async fn backup_unpack(input_path: String) -> Result<UnpackedBackup, String> {
    backup_blocking("backup_unpack", move || unpack_backup_path(input_path)).await
}

fn ensure_backup_archive_size(size: u64) -> Result<(), String> {
    if size > MAX_BACKUP_ARCHIVE_BYTES {
        return Err(format!(
            "backup_unpack: archive is {size} bytes, which exceeds the {MAX_BACKUP_ARCHIVE_BYTES} byte limit"
        ));
    }
    Ok(())
}

fn unpack_backup_path(input_path: String) -> Result<UnpackedBackup, String> {
    let trimmed = input_path.trim();
    if trimmed.starts_with("content://") {
        let bytes = crate::android_content_io::read_path_or_uri_bounded(
            trimmed,
            MAX_BACKUP_ARCHIVE_BYTES,
        )
        .map_err(|err| format!("backup_unpack: failed to read '{trimmed}': {err}"))?;
        return read_backup_archive(Cursor::new(bytes));
    }
    let resolved = crate::android_content_io::resolve_filesystem_path(trimmed)?;
    let file = File::open(&resolved)
        .map_err(|err| format!("backup_unpack: failed to open '{}': {err}", resolved.display()))?;
    let metadata = file
        .metadata()
        .map_err(|err| format!("backup_unpack: failed to inspect '{}': {err}", resolved.display()))?;
    ensure_backup_archive_size(metadata.len())?;
    read_backup_archive(BufReader::new(file))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct BackupExportNovelDto {
    #[serde(skip_serializing_if = "Option::is_none")]
    chapter_composition: Option<crate::db::chapter_composition::ChapterCompositionV1Dto>,
    #[serde(rename = "override", skip_serializing_if = "Option::is_none")]
    work_override: Option<crate::db::novel_override::WorkOverridePayloadDto>,
    id: i64,
    plugin_id: String,
    source_novel_id: Option<String>,
    path: String,
    name: String,
    cover: Option<String>,
    summary: Option<String>,
    author: Option<String>,
    artist: Option<String>,
    status: Option<String>,
    genres: Option<String>,
    rating: Option<f64>,
    in_library: bool,
    is_local: bool,
    created_at: i64,
    updated_at: i64,
    library_added_at: Option<i64>,
    last_read_at: Option<i64>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct BackupExportChapterDto {
    id: i64,
    novel_id: i64,
    path: String,
    name: String,
    chapter_number: Option<String>,
    position: i64,
    page: String,
    bookmark: bool,
    progress: i64,
    is_downloaded: bool,
    source_content_type: &'static str,
    content_type: &'static str,
    content: Option<()>,
    content_bytes: i64,
    media_bytes: i64,
    release_time: Option<String>,
    read_at: Option<i64>,
    created_at: Option<i64>,
    found_at: i64,
    found_by_check: bool,
    updated_at: i64,
}

fn write_json_item<W: Write, T: Serialize>(
    writer: &mut W,
    wrote_any: &mut bool,
    item: &T,
    error_prefix: &str,
) -> Result<(), String> {
    if *wrote_any {
        writer
            .write_all(b",")
            .map_err(|err| format!("{error_prefix}: write separator: {err}"))?;
    }
    serde_json::to_writer(&mut *writer, item)
        .map_err(|err| format!("{error_prefix}: serialize manifest item: {err}"))?;
    *wrote_any = true;
    Ok(())
}

/// Streams a complete version-7 backup manifest from SQLite directly into `writer`
/// in bounded keyset pages so large libraries never materialize a monolithic JSON
/// string in Rust, Android JVM, or WebView memory.
async fn stream_backup_manifest_in_tx<W: Write>(
    tx: &mut sqlx::Transaction<'_, Sqlite>,
    writer: &mut W,
    exported_at: i64,
    settings: &[BackupSettingDto],
    error_prefix: &str,
) -> Result<(), String> {
    write!(
        writer,
        r#"{{"version":7,"exportedAt":{exported_at},"novels":["#
    )
    .map_err(|err| format!("{error_prefix}: write manifest header: {err}"))?;

    let mut last_novel_id = i64::MIN;
    let mut wrote_novel = false;
    loop {
        let novel_rows = sqlx::query(
            "SELECT
                id,
                plugin_id,
                source_novel_id,
                path,
                name,
                cover,
                summary,
                author,
                artist,
                status,
                genres,
                rating,
                in_library,
                is_local,
                created_at,
                updated_at,
                library_added_at,
                last_read_at,
                (SELECT payload FROM novel_chapter_composition WHERE novel_id = novel.id) AS chapter_composition_payload,
                (SELECT payload FROM novel_override WHERE novel_id = novel.id) AS override_payload
             FROM novel
             WHERE id > ?1
             ORDER BY id
             LIMIT ?2",
        )
        .bind(last_novel_id)
        .bind(BACKUP_EXPORT_NOVEL_PAGE_SIZE)
        .fetch_all(&mut **tx)
        .await
        .map_err(|err| format!("{error_prefix}: select novels: {err}"))?;

        if novel_rows.is_empty() {
            break;
        }
        for row in novel_rows {
            let id: i64 = row.get("id");
            last_novel_id = id;
            let plugin_id: String = row.get("plugin_id");
            let is_local_flag: i64 = row.get("is_local");
            let comp_raw: Option<String> = row.get("chapter_composition_payload");
            let chapter_composition = match comp_raw {
                Some(raw) => {
                    let parsed_val: serde_json::Value = serde_json::from_str(&raw).map_err(|err| {
                        format!("{error_prefix}: parse chapter composition for novel {id}: {err}")
                    })?;
                    Some(
                        crate::db::chapter_composition::parse_chapter_composition(&parsed_val)
                            .map_err(|err| {
                                format!(
                                    "{error_prefix}: validate chapter composition for novel {id}: {err}"
                                )
                            })?,
                    )
                }
                None => None,
            };
            let override_raw: Option<String> = row.get("override_payload");
            let work_override = match override_raw {
                Some(raw) => {
                    let stored: crate::db::novel_override::WorkOverridePayloadDto =
                        serde_json::from_str(&raw).map_err(|err| {
                            format!("{error_prefix}: parse override for novel {id}: {err}")
                        })?;
                    let normalized =
                        crate::db::novel_override::normalize_override_fields(&stored.fields)
                            .map_err(|err| {
                                format!("{error_prefix}: validate override for novel {id}: {err}")
                            })?;
                    if normalized.is_empty() {
                        None
                    } else {
                        Some(crate::db::novel_override::WorkOverridePayloadDto {
                            fields: normalized,
                        })
                    }
                }
                None => None,
            };
            let rating = crate::db::decode_sqlite_opt_f64(&row, "rating")
                .filter(|value| value.is_finite());
            let dto = BackupExportNovelDto {
                chapter_composition,
                work_override,
                id,
                is_local: plugin_id == "local" && is_local_flag != 0,
                plugin_id,
                source_novel_id: row.get("source_novel_id"),
                path: row.get("path"),
                name: row.get("name"),
                cover: row.get("cover"),
                summary: row.get("summary"),
                author: row.get("author"),
                artist: row.get("artist"),
                status: row.get("status"),
                genres: row.get("genres"),
                rating,
                in_library: row.get::<i64, _>("in_library") != 0,
                created_at: row.get("created_at"),
                updated_at: row.get("updated_at"),
                library_added_at: row.get("library_added_at"),
                last_read_at: row.get("last_read_at"),
            };
            write_json_item(writer, &mut wrote_novel, &dto, error_prefix)?;
        }
    }

    writer
        .write_all(br#"],"chapters":["#)
        .map_err(|err| format!("{error_prefix}: write chapters header: {err}"))?;
    let mut last_chapter_id = i64::MIN;
    let mut wrote_chapter = false;
    loop {
        let chapter_rows = sqlx::query(
            "SELECT
                id,
                novel_id,
                path,
                name,
                chapter_number,
                position,
                page,
                bookmark,
                progress,
                is_downloaded,
                content_type,
                stored_content_type,
                content_bytes,
                media_bytes,
                release_time,
                read_at,
                created_at,
                found_at,
                found_by_check,
                updated_at
             FROM chapter
             WHERE id > ?1
             ORDER BY id
             LIMIT ?2",
        )
        .bind(last_chapter_id)
        .bind(BACKUP_EXPORT_ROW_PAGE_SIZE)
        .fetch_all(&mut **tx)
        .await
        .map_err(|err| format!("{error_prefix}: select chapters: {err}"))?;

        if chapter_rows.is_empty() {
            break;
        }
        for row in chapter_rows {
            let id: i64 = row.get("id");
            last_chapter_id = id;
            let progress = row
                .try_get::<i64, _>("progress")
                .unwrap_or_else(|_| crate::db::decode_sqlite_f64(&row, "progress") as i64);
            let raw_source: String = row.get("content_type");
            let raw_stored: Option<String> = row.get("stored_content_type");
            let source_content_type = normalize_chapter_content_type(&raw_source);
            let content_type =
                stored_chapter_content_type(raw_stored.as_deref().unwrap_or(source_content_type));
            let dto = BackupExportChapterDto {
                id,
                novel_id: row.get("novel_id"),
                path: row.get("path"),
                name: row.get("name"),
                chapter_number: row.get("chapter_number"),
                position: row.get("position"),
                page: row.get("page"),
                bookmark: row.get::<i64, _>("bookmark") != 0,
                progress,
                is_downloaded: row.get::<i64, _>("is_downloaded") != 0,
                source_content_type,
                content_type,
                content: None,
                content_bytes: row.get("content_bytes"),
                media_bytes: row.get("media_bytes"),
                release_time: row.get("release_time"),
                read_at: row.get("read_at"),
                created_at: row.get("created_at"),
                found_at: row.get("found_at"),
                found_by_check: row.get::<i64, _>("found_by_check") != 0,
                updated_at: row.get("updated_at"),
            };
            write_json_item(writer, &mut wrote_chapter, &dto, error_prefix)?;
        }
    }

    writer
        .write_all(br#"],"categories":["#)
        .map_err(|err| format!("{error_prefix}: write categories header: {err}"))?;
    let category_rows = sqlx::query(
        "SELECT id, name, sort, is_system
         FROM category
         ORDER BY id",
    )
    .fetch_all(&mut **tx)
    .await
    .map_err(|err| format!("{error_prefix}: select categories: {err}"))?;
    let mut wrote_category = false;
    for row in category_rows {
        let id: i64 = row.get("id");
        let is_system = row.get::<i64, _>("is_system") != 0;
        let stable_id = if is_system {
            None
        } else {
            crate::db::user_state::core::stable_category_id_in_tx(tx, id, false).await?
        };
        let dto = BackupGatheredCategoryDto {
            id,
            name: row.get("name"),
            sort: row.get("sort"),
            is_system,
            stable_id,
        };
        write_json_item(writer, &mut wrote_category, &dto, error_prefix)?;
    }

    writer
        .write_all(br#"],"novelCategories":["#)
        .map_err(|err| format!("{error_prefix}: write novelCategories header: {err}"))?;
    let mut last_nc_id = i64::MIN;
    let mut wrote_nc = false;
    loop {
        let nc_rows = sqlx::query(
            "SELECT id, novel_id, category_id
             FROM novel_category
             WHERE id > ?1
             ORDER BY id
             LIMIT ?2",
        )
        .bind(last_nc_id)
        .bind(BACKUP_EXPORT_ROW_PAGE_SIZE)
        .fetch_all(&mut **tx)
        .await
        .map_err(|err| format!("{error_prefix}: select novel_category: {err}"))?;
        if nc_rows.is_empty() {
            break;
        }
        for row in nc_rows {
            let id: i64 = row.get("id");
            last_nc_id = id;
            let dto = BackupGatheredNovelCategoryDto {
                id,
                novel_id: row.get("novel_id"),
                category_id: row.get("category_id"),
            };
            write_json_item(writer, &mut wrote_nc, &dto, error_prefix)?;
        }
    }

    writer
        .write_all(br#"],"repositories":["#)
        .map_err(|err| format!("{error_prefix}: write repositories header: {err}"))?;
    let repo_rows = sqlx::query(
        "SELECT id, url, name, added_at, priority, enabled
         FROM repository
         ORDER BY priority, id",
    )
    .fetch_all(&mut **tx)
    .await
    .map_err(|err| format!("{error_prefix}: select repositories: {err}"))?;
    let mut wrote_repo = false;
    for row in repo_rows {
        let dto = BackupGatheredRepositoryDto {
            id: row.get("id"),
            url: row.get("url"),
            name: row.get("name"),
            added_at: row.get("added_at"),
            priority: row.get("priority"),
            enabled: row.get::<i64, _>("enabled") != 0,
        };
        write_json_item(writer, &mut wrote_repo, &dto, error_prefix)?;
    }

    writer
        .write_all(br#"],"installedPlugins":["#)
        .map_err(|err| format!("{error_prefix}: write installedPlugins header: {err}"))?;
    let plugin_rows = sqlx::query(
        "SELECT
            id,
            name,
            lang,
            version,
            icon_url,
            source_url,
            source_code,
            installed_at,
            repository_url
         FROM installed_plugin
         ORDER BY installed_at DESC, id ASC",
    )
    .fetch_all(&mut **tx)
    .await
    .map_err(|err| format!("{error_prefix}: select installed_plugin: {err}"))?;
    let mut wrote_plugin = false;
    for row in plugin_rows {
        let dto = BackupGatheredInstalledPluginDto {
            id: row.get("id"),
            name: row.get("name"),
            lang: row.get("lang"),
            version: row.get("version"),
            icon_url: row.get("icon_url"),
            source_url: row.get("source_url"),
            source_code: row.get("source_code"),
            installed_at: row.get("installed_at"),
            repository_url: row.get("repository_url"),
        };
        write_json_item(writer, &mut wrote_plugin, &dto, error_prefix)?;
    }

    writer
        .write_all(br#"],"settings":"#)
        .map_err(|err| format!("{error_prefix}: write settings header: {err}"))?;
    let filtered_settings = filter_and_sort_backup_settings(settings);
    serde_json::to_writer(&mut *writer, &filtered_settings)
        .map_err(|err| format!("{error_prefix}: serialize settings: {err}"))?;

    writer
        .write_all(br#","vpnGateServerVerdicts":["#)
        .map_err(|err| format!("{error_prefix}: write vpnGateServerVerdicts header: {err}"))?;
    let verdict_rows = sqlx::query(
        "SELECT ip, verdict, updated_at
         FROM vpn_gate_server_verdict
         ORDER BY ip",
    )
    .fetch_all(&mut **tx)
    .await
    .map_err(|err| format!("{error_prefix}: select vpn_gate_server_verdict: {err}"))?;
    let mut wrote_verdict = false;
    for row in verdict_rows {
        let dto = BackupGatheredVpnGateServerVerdictDto {
            ip: row.get("ip"),
            verdict: row.get("verdict"),
            updated_at: row.get("updated_at"),
        };
        write_json_item(writer, &mut wrote_verdict, &dto, error_prefix)?;
    }

    writer
        .write_all(br#"],"downloadGoals":["#)
        .map_err(|err| format!("{error_prefix}: write downloadGoals header: {err}"))?;
    let goal_rows = sqlx::query(
        "SELECT novel_id, kind, count, updated_at
         FROM novel_download_goal
         ORDER BY novel_id",
    )
    .fetch_all(&mut **tx)
    .await
    .map_err(|err| format!("{error_prefix}: select novel_download_goal: {err}"))?;
    let mut wrote_goal = false;
    for row in goal_rows {
        let dto = BackupGatheredNovelDownloadGoalDto {
            novel_id: row.get("novel_id"),
            kind: row.get("kind"),
            count: row.get("count"),
            updated_at: row.get("updated_at"),
        };
        write_json_item(writer, &mut wrote_goal, &dto, error_prefix)?;
    }

    writer
        .write_all(b"]}")
        .map_err(|err| format!("{error_prefix}: write manifest trailer: {err}"))?;
    Ok(())
}

async fn write_streamed_backup_zip_to_file(
    pool: &SqlitePool,
    file: File,
    exported_at: i64,
    settings: &[BackupSettingDto],
    error_prefix: &str,
) -> Result<(), String> {
    let mut zip = ZipWriter::new(BufWriter::with_capacity(64 * 1024, file));
    let options = SimpleFileOptions::default()
        .compression_method(CompressionMethod::Deflated)
        .unix_permissions(0o644);
    zip.start_file(MANIFEST_ENTRY, options)
        .map_err(|err| format!("{error_prefix}: start manifest: {err}"))?;

    let mut tx = pool
        .begin_with("BEGIN IMMEDIATE")
        .await
        .map_err(|err| format!("{error_prefix}: begin transaction: {err}"))?;
    let stream_res =
        stream_backup_manifest_in_tx(&mut tx, &mut zip, exported_at, settings, error_prefix).await;
    match stream_res {
        Ok(()) => {
            tx.commit()
                .await
                .map_err(|err| format!("{error_prefix}: commit transaction: {err}"))?;
        }
        Err(error) => {
            let _ = tx.rollback().await;
            return Err(error);
        }
    }

    let mut inner = zip
        .finish()
        .map_err(|err| format!("{error_prefix}: finalize: {err}"))?;
    inner
        .flush()
        .map_err(|err| format!("{error_prefix}: flush: {err}"))?;
    inner
        .get_ref()
        .sync_all()
        .map_err(|err| format!("{error_prefix}: sync: {err}"))?;
    Ok(())
}

async fn export_backup_to_path(
    pool: &SqlitePool,
    temp_dir: &Path,
    output_path: &str,
    settings: &[BackupSettingDto],
    exported_at: i64,
) -> Result<(), String> {
    let trimmed = output_path.trim().to_string();
    if trimmed.is_empty() {
        return Err("backup_export_to_file: output path is empty".to_string());
    }
    let (temp_guard, temp_file) = TempFileGuard::create_in(temp_dir, "export")?;
    write_streamed_backup_zip_to_file(
        pool,
        temp_file,
        exported_at,
        settings,
        "backup_export_to_file",
    )
    .await?;

    let temp_path = temp_guard.path().to_path_buf();
    backup_blocking("backup_export_to_file", move || {
        let mut src = File::open(&temp_path).map_err(|err| {
            format!(
                "backup_export_to_file: reopen temp archive '{}': {err}",
                temp_path.display()
            )
        })?;
        if trimmed.starts_with("content://") {
            let mut writer = crate::android_content_io::open_path_or_uri_write_truncate(&trimmed)
                .map_err(|err| format!("backup_export_to_file: failed to open '{trimmed}': {err}"))?;
            std::io::copy(&mut src, &mut writer)
                .and_then(|_| writer.flush())
                .map_err(|err| {
                    format!("backup_export_to_file: failed to write '{trimmed}': {err}")
                })?;
            return Ok(());
        }
        let resolved = crate::android_content_io::resolve_filesystem_path(&trimmed)?;
        let mut dst = File::create(&resolved).map_err(|err| {
            format!(
                "backup_export_to_file: failed to create '{}': {err}",
                resolved.display()
            )
        })?;
        std::io::copy(&mut src, &mut dst)
            .and_then(|_| dst.sync_all())
            .map_err(|err| {
                format!(
                    "backup_export_to_file: failed to write '{}': {err}",
                    resolved.display()
                )
            })?;
        Ok(())
    })
    .await
}

/// Streams a version-7 backup directly from SQLite into the target zip archive
/// without passing the manifest JSON across the WebView/JNI bridge.
#[tauri::command]
pub async fn backup_export_to_file(
    app: AppHandle,
    db: State<'_, AppDatabase>,
    output_path: String,
    settings: Vec<BackupSettingDto>,
    exported_at: Option<i64>,
) -> Result<(), String> {
    let temp_dir = backup_temp_dir(&app)?;
    let timestamp = exported_at.unwrap_or_else(now_unix_secs);
    export_backup_to_path(db.writer(), &temp_dir, &output_path, &settings, timestamp).await
}

async fn publish_auto_backup_streamed(
    pool: &SqlitePool,
    dir: &Path,
    settings: &[BackupSettingDto],
    file_name: &str,
    keep: u32,
    exported_at: i64,
) -> Result<Vec<String>, String> {
    if !is_auto_backup_name(file_name) {
        return Err(format!("backup_publish_auto: invalid file name {file_name}"));
    }
    if !(1..=MAX_AUTO_BACKUP_KEEP).contains(&keep) {
        return Err(format!("backup_publish_auto: invalid keep count {keep}"));
    }
    fs::create_dir_all(dir).map_err(|err| {
        let prefix = match err.kind() {
            std::io::ErrorKind::NotFound
            | std::io::ErrorKind::NotADirectory
            | std::io::ErrorKind::AlreadyExists
            | std::io::ErrorKind::PermissionDenied => AUTO_BACKUP_FOLDER_UNAVAILABLE,
            _ => "backup_publish_auto",
        };
        format!("{prefix}: create {}: {err}", dir.display())
    })?;
    let partial = dir.join(format!(".{file_name}.partial"));
    let file = File::create(&partial)
        .map_err(|err| format!("backup_publish_auto: create {}: {err}", partial.display()))?;
    if let Err(err) = write_streamed_backup_zip_to_file(
        pool,
        file,
        exported_at,
        settings,
        "backup_publish_auto",
    )
    .await
    {
        let _ = fs::remove_file(&partial);
        return Err(err);
    }
    if let Err(err) = fs::rename(&partial, dir.join(file_name))
        .map_err(|err| format!("backup_publish_auto: publish {file_name}: {err}"))
    {
        let _ = fs::remove_file(&partial);
        return Err(err);
    }
    let mut names: Vec<String> = fs::read_dir(dir)
        .map_err(|err| format!("backup_publish_auto: list {}: {err}", dir.display()))?
        .filter_map(|entry| entry.ok()?.file_name().into_string().ok())
        .filter(|name| is_auto_backup_name(name))
        .collect();
    names.sort_unstable_by(|a, b| b.cmp(a));
    let pruned: Vec<String> = names.into_iter().skip(keep as usize).collect();
    for name in &pruned {
        fs::remove_file(dir.join(name))
            .map_err(|err| format!("backup_publish_auto: remove old backup {name}: {err}"))?;
    }
    Ok(pruned)
}

/// Streams an automatic version-7 backup directly from SQLite into `backups/`
/// of the storage folder and prunes old automatic backups beyond `keep`.
#[tauri::command]
pub async fn backup_export_auto(
    app: AppHandle,
    db: State<'_, AppDatabase>,
    settings: Vec<BackupSettingDto>,
    file_name: String,
    keep: u32,
    exported_at: Option<i64>,
) -> Result<(), String> {
    let root = crate::chapter_media::media_root(&app)
        .map_err(|err| format!("{AUTO_BACKUP_FOLDER_UNAVAILABLE}: {err}"))?;
    let timestamp = exported_at.unwrap_or_else(now_unix_secs);
    publish_auto_backup_streamed(
        db.writer(),
        &root.join(AUTO_BACKUP_DIR),
        &settings,
        &file_name,
        keep,
        timestamp,
    )
    .await
    .map(|_| ())
}

struct BoundedCountingReader<R> {
    inner: R,
    max_bytes: u64,
    bytes_read: u64,
}

impl<R> BoundedCountingReader<R> {
    fn new(inner: R, max_bytes: u64) -> Self {
        Self {
            inner,
            max_bytes,
            bytes_read: 0,
        }
    }
}

impl<R: Read> Read for BoundedCountingReader<R> {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        let count = self.inner.read(buf)?;
        let next = self.bytes_read.checked_add(count as u64).ok_or_else(|| {
            std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                "backup_unpack: read manifest: byte count overflow",
            )
        })?;
        if next > self.max_bytes {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                format!(
                    "backup_unpack: manifest exceeds the {} byte limit",
                    self.max_bytes
                ),
            ));
        }
        self.bytes_read = next;
        Ok(count)
    }
}

fn read_backup_manifest_streaming_with_limits<R: Read + Seek>(
    reader: R,
    limits: BackupArchiveLimits,
) -> Result<BackupRestoreManifest, String> {
    let mut archive =
        ZipArchive::new(reader).map_err(|err| format!("backup_unpack: not a valid zip: {err}"))?;
    if archive.len() > limits.max_entries {
        return Err(format!(
            "backup_unpack: archive has {} entries, which exceeds the {} entry limit",
            archive.len(),
            limits.max_entries
        ));
    }

    let mut manifest: Option<BackupRestoreManifest> = None;
    let mut budget = BackupArchiveReadBudget::new(limits);

    for index in 0..archive.len() {
        let entry = archive
            .by_index(index)
            .map_err(|err| format!("backup_unpack: read entry {index}: {err}"))?;
        let name = entry
            .name()
            .map_err(|err| format!("backup_unpack: read entry {index} name: {err}"))?
            .into_owned();
        if entry.is_dir() {
            continue;
        }
        let declared_size = entry.size();
        budget.validate_declared_entry(&name, declared_size, entry.compressed_size())?;

        if name == MANIFEST_ENTRY {
            ensure_entry_declared_size(
                &name,
                "manifest",
                declared_size,
                limits.max_manifest_bytes,
            )?;
            let mut counting = BoundedCountingReader::new(entry, limits.max_manifest_bytes);
            let parsed: BackupRestoreManifest =
                serde_json::from_reader(BufReader::with_capacity(64 * 1024, &mut counting))
                    .map_err(|err| {
                        let msg = err.to_string();
                        if msg.contains("byte limit") || msg.contains("byte count overflow") {
                            msg
                        } else {
                            format!("Backup manifest is not valid JSON or has invalid fields: {err}")
                        }
                    })?;
            // Drain any trailing whitespace/bytes to enforce actual entry byte limits.
            let mut tail = [0u8; 1024];
            loop {
                let n = counting
                    .read(&mut tail)
                    .map_err(|err| format!("backup_unpack: read manifest: {err}"))?;
                if n == 0 {
                    break;
                }
            }
            budget.validate_actual_entry_size(&name, declared_size, counting.bytes_read)?;
            manifest = Some(parsed);
            continue;
        }

        return Err(format!("backup_unpack: unsupported archive entry '{name}'"));
    }

    manifest.ok_or_else(|| "backup_unpack: archive is missing manifest.json".to_string())
}

fn read_backup_manifest_from_path(
    input_path: &str,
    temp_dir: &Path,
) -> Result<BackupRestoreManifest, String> {
    let trimmed = input_path.trim();
    if trimmed.starts_with("content://") {
        let (temp_guard, mut temp_file) = TempFileGuard::create_in(temp_dir, "import")?;
        let src = crate::android_content_io::open_path_or_uri_read(trimmed)
            .map_err(|err| format!("backup_unpack: failed to read '{trimmed}': {err}"))?;
        let copied = std::io::copy(
            &mut src.take(MAX_BACKUP_ARCHIVE_BYTES.saturating_add(1)),
            &mut temp_file,
        )
        .map_err(|err| format!("backup_unpack: failed to read '{trimmed}': {err}"))?;
        ensure_backup_archive_size(copied)?;
        temp_file
            .flush()
            .map_err(|err| format!("backup_unpack: failed to buffer '{trimmed}': {err}"))?;
        drop(temp_file);
        let reopened = File::open(temp_guard.path())
            .map_err(|err| format!("backup_unpack: failed to reopen buffered archive: {err}"))?;
        return read_backup_manifest_streaming_with_limits(
            BufReader::with_capacity(64 * 1024, reopened),
            BackupArchiveLimits::DEFAULT,
        );
    }
    let resolved = crate::android_content_io::resolve_filesystem_path(trimmed)?;
    let file = File::open(&resolved)
        .map_err(|err| format!("backup_unpack: failed to open '{}': {err}", resolved.display()))?;
    let metadata = file
        .metadata()
        .map_err(|err| format!("backup_unpack: failed to inspect '{}': {err}", resolved.display()))?;
    ensure_backup_archive_size(metadata.len())?;
    read_backup_manifest_streaming_with_limits(
        BufReader::with_capacity(64 * 1024, file),
        BackupArchiveLimits::DEFAULT,
    )
}

fn validate_and_normalize_imported_manifest(
    manifest: &mut BackupRestoreManifest,
) -> Result<Vec<BackupSettingDto>, String> {
    if manifest.version != 7 {
        return Err(format!(
            "Unsupported backup version {}; expected 7.",
            manifest.version
        ));
    }
    if manifest.exported_at.is_none() {
        return Err("Backup manifest is missing exportedAt.".to_string());
    }
    let settings = manifest
        .settings
        .clone()
        .ok_or_else(|| "Backup manifest is missing settings.".to_string())?;
    validate_restore_repositories(&manifest.repositories)?;
    validate_restore_category_identities(&manifest.categories)?;
    for novel in &mut manifest.novels {
        if let Some(ref source_novel_id) = novel.source_novel_id {
            if !crate::chapter_media::is_storage_id(source_novel_id) {
                return Err(format!(
                    "Backup manifest novel {} has invalid sourceNovelId.",
                    novel.id
                ));
            }
        }
        if novel.rating.is_some_and(|r| !r.is_finite()) {
            return Err(format!(
                "Backup manifest novel {} has non-finite rating.",
                novel.id
            ));
        }
        if let Some(ref composition) = novel.chapter_composition {
            let value = serde_json::to_value(composition).map_err(|err| {
                format!(
                    "Backup manifest novel {} contains an invalid chapter composition: {err}",
                    novel.id
                )
            })?;
            crate::db::chapter_composition::parse_chapter_composition(&value).map_err(|err| {
                format!(
                    "Backup manifest novel {} contains an invalid chapter composition: {err}",
                    novel.id
                )
            })?;
        }
        if let Some(ref stored) = novel.work_override {
            let normalized = crate::db::novel_override::normalize_override_fields(&stored.fields)
                .map_err(|err| {
                format!(
                    "Backup manifest novel {} contains an invalid override: {err}",
                    novel.id
                )
            })?;
            novel.work_override = if normalized.is_empty() {
                None
            } else {
                Some(crate::db::novel_override::WorkOverridePayloadDto {
                    fields: normalized,
                })
            };
        }
    }
    for chapter in &manifest.chapters {
        if !is_known_chapter_content_type(&chapter.source_content_type) {
            return Err(format!(
                "Backup manifest chapter {} has unsupported sourceContentType '{}'.",
                chapter.id, chapter.source_content_type
            ));
        }
        if !is_stored_chapter_content_type(&chapter.content_type) {
            return Err(format!(
                "Backup manifest chapter {} has unsupported contentType '{}'.",
                chapter.id, chapter.content_type
            ));
        }
        if chapter.content.is_some() {
            return Err("Backup manifest inline chapter bodies are not supported.".to_string());
        }
    }
    for goal in &manifest.download_goals {
        let valid_count = match goal.kind {
            BackupRestoreNovelDownloadGoalKind::KeepAhead => goal.count.is_some_and(|c| c > 0),
            _ => goal.count.is_none(),
        };
        if !valid_count || goal.updated_at < 0 {
            return Err(format!(
                "Backup manifest download goal for novel {} is invalid.",
                goal.novel_id
            ));
        }
    }
    validate_restore_overrides(manifest)?;
    for verdict in &manifest.vpn_gate_server_verdicts {
        if crate::plugin_vpn::saved_profiles::stored::validate_host(&verdict.ip).is_err() {
            return Err(format!(
                "Backup manifest VPN server verdict host '{}' is invalid.",
                verdict.ip
            ));
        }
    }
    Ok(filter_and_sort_backup_settings(&settings))
}

fn backup_chapter_number_key(chapter: &BackupRestoreChapter) -> Option<u64> {
    let number = match chapter.chapter_number.as_deref() {
        Some(raw) => raw.trim().parse::<f64>().ok()?,
        None => chapter.position as f64,
    };
    if !number.is_finite() {
        return None;
    }
    // Canonicalize -0.0 to +0.0 so f64 bit keys match JS numeric equality.
    Some(if number == 0.0 { 0.0f64 } else { number }.to_bits())
}

fn parse_numeric_f64_key(raw: &str) -> Option<u64> {
    let number = raw.trim().parse::<f64>().ok()?;
    if !number.is_finite() {
        return None;
    }
    Some(if number == 0.0 { 0.0f64 } else { number }.to_bits())
}

fn local_chapter_directory_name(chapter: &BackupRestoreChapter) -> Option<String> {
    if let Some(ref raw) = chapter.chapter_number {
        crate::db::chapter_composition::canonical_chapter_number_str(raw)
    } else if chapter.position > 0 {
        crate::db::chapter_composition::canonical_chapter_number_i64(chapter.position)
    } else {
        None
    }
}

/// Mirrors `prepareBackupRestore` in `src/lib/backup/restore-plan.ts` natively in Rust
/// so stored works, cached chapter directories, and the restored manifest never cross
/// the Android WebView/JNI bridge.
fn prepare_backup_restore_plan(
    mut manifest: BackupRestoreManifest,
    entries: Vec<BackupScannedStoredWorkDto>,
    cached: Vec<CachedChapterDirectoryDto>,
    now: i64,
) -> Result<(BackupRestoreManifest, BackupRestoreCache), String> {
    let mut directories: HashMap<(String, String, String), String> =
        HashMap::with_capacity(cached.len());
    let mut cached_by_directory: HashMap<(String, String, String), CachedChapterDirectoryDto> =
        HashMap::with_capacity(cached.len());
    for row in cached {
        directories.insert(
            (
                row.plugin_id.clone(),
                row.novel_path.clone(),
                row.chapter_path.clone(),
            ),
            row.directory.clone(),
        );
        cached_by_directory.insert(
            (
                row.plugin_id.clone(),
                row.novel_path.clone(),
                row.directory.clone(),
            ),
            row,
        );
    }

    for chapter in &mut manifest.chapters {
        chapter.is_downloaded = false;
        chapter.content_bytes = 0;
        chapter.media_bytes = 0;
    }

    let mut next_novel_id = manifest
        .novels
        .iter()
        .map(|n| n.id)
        .max()
        .unwrap_or(0)
        .max(0)
        + 1;
    let mut next_chapter_id = manifest
        .chapters
        .iter()
        .map(|c| c.id)
        .max()
        .unwrap_or(0)
        .max(0)
        + 1;

    let mut novel_index_by_identity: HashMap<(String, String), usize> =
        HashMap::with_capacity(manifest.novels.len());
    for (idx, novel) in manifest.novels.iter().enumerate() {
        novel_index_by_identity.insert((novel.plugin_id.clone(), novel.path.clone()), idx);
    }

    let mut chapters_by_novel: HashMap<i64, Vec<BackupRestoreChapter>> = HashMap::new();
    for chapter in std::mem::take(&mut manifest.chapters) {
        chapters_by_novel
            .entry(chapter.novel_id)
            .or_default()
            .push(chapter);
    }

    let mut cache = BackupRestoreCache::default();

    for BackupScannedStoredWorkDto {
        directory,
        metadata,
        cover_data_url,
        chapters: scanned_chapters,
        fingerprint,
    } in entries
    {
        let plugin_id = metadata.identity.plugin_id.clone();
        let novel_path = metadata.identity.novel_path.clone();
        let novel_idx = if let Some(&idx) =
            novel_index_by_identity.get(&(plugin_id.clone(), novel_path.clone()))
        {
            idx
        } else {
            let idx = manifest.novels.len();
            let id = next_novel_id;
            next_novel_id += 1;
            manifest.novels.push(BackupRestoreNovel {
                id,
                source_novel_id: Some(metadata.identity.novel_id.clone()),
                plugin_id: plugin_id.clone(),
                path: novel_path.clone(),
                name: metadata.novel.name.clone(),
                cover: None,
                summary: None,
                author: None,
                artist: None,
                status: None,
                genres: None,
                rating: None,
                in_library: false,
                is_local: metadata.novel.is_local,
                created_at: now,
                updated_at: now,
                library_added_at: None,
                last_read_at: None,
                chapter_composition: None,
                work_override: None,
            });
            novel_index_by_identity.insert((plugin_id.clone(), novel_path.clone()), idx);
            idx
        };

        let novel = &mut manifest.novels[novel_idx];
        novel.name = metadata.novel.name.clone();
        novel.author = metadata.novel.author.clone();
        novel.artist = metadata.novel.artist.clone();
        novel.summary = metadata.novel.summary.clone();
        novel.status = metadata.novel.status.clone();
        novel.genres = metadata.novel.genres.clone();
        novel.rating = metadata.novel.rating;
        novel.is_local = metadata.novel.is_local;
        novel.source_novel_id = Some(metadata.identity.novel_id.clone());
        novel.cover = cover_data_url;
        if let Some(comp) = metadata.chapter_composition {
            novel.chapter_composition = Some(comp);
        }
        let novel_id = novel.id;
        let novel_composition = novel.chapter_composition.clone();

        let chapters = chapters_by_novel.entry(novel_id).or_default();

        let build_indices = |chapters: &[BackupRestoreChapter]| {
            let mut by_path: HashMap<String, usize> = HashMap::with_capacity(chapters.len());
            let mut by_number: HashMap<u64, Vec<usize>> = HashMap::new();
            let mut by_directory: HashMap<String, usize> = HashMap::new();
            for (idx, chapter) in chapters.iter().enumerate() {
                by_path.insert(chapter.path.clone(), idx);
                if let Some(num_key) = backup_chapter_number_key(chapter) {
                    by_number.entry(num_key).or_default().push(idx);
                }
                if let Some(stored_dir) =
                    directories.get(&(plugin_id.clone(), novel_path.clone(), chapter.path.clone()))
                {
                    by_directory.insert(stored_dir.clone(), idx);
                }
            }
            (by_path, by_number, by_directory)
        };

        let (mut by_path, mut by_number, mut by_directory) = build_indices(chapters);

        let push_new_chapter = |chapters: &mut Vec<BackupRestoreChapter>,
                                next_chapter_id: &mut i64,
                                path: String,
                                name: String,
                                number: String,
                                position: i64,
                                content_type: String|
         -> usize {
            let id = *next_chapter_id;
            *next_chapter_id += 1;
            let idx = chapters.len();
            chapters.push(BackupRestoreChapter {
                id,
                novel_id,
                path,
                name,
                chapter_number: Some(number),
                position,
                page: "1".to_string(),
                bookmark: false,
                progress: 0,
                is_downloaded: false,
                source_content_type: content_type.clone(),
                content_type,
                content: None,
                content_bytes: 0,
                media_bytes: 0,
                release_time: None,
                read_at: None,
                created_at: None,
                found_at: 0,
                found_by_check: false,
                updated_at: now,
            });
            idx
        };

        if let Some(ref composition) = novel_composition {
            let included =
                crate::db::chapter_composition::included_chapter_composition_entries(composition);
            let mut keep_ids: HashSet<i64> = HashSet::with_capacity(included.len());
            for entry in included {
                let source = &entry.sources[entry.primary_source];
                let num_key = parse_numeric_f64_key(&entry.storage_chapter_number);
                let existing_idx = by_path.get(&entry.path).copied().or_else(|| {
                    num_key.and_then(|k| {
                        by_number
                            .get(&k)
                            .and_then(|list| (list.len() == 1).then_some(list[0]))
                    })
                });
                let ch_idx = match existing_idx {
                    Some(idx) => idx,
                    None => {
                        let idx = push_new_chapter(
                            chapters,
                            &mut next_chapter_id,
                            entry.path.clone(),
                            entry
                                .user
                                .name
                                .clone()
                                .unwrap_or_else(|| source.name.clone()),
                            entry.storage_chapter_number.clone(),
                            entry.user.order,
                            "html".to_string(),
                        );
                        by_path.insert(entry.path.clone(), idx);
                        idx
                    }
                };
                let chapter = &mut chapters[ch_idx];
                chapter.path = entry.path.clone();
                chapter.name = entry
                    .user
                    .name
                    .clone()
                    .unwrap_or_else(|| source.name.clone());
                chapter.chapter_number = Some(entry.storage_chapter_number.clone());
                chapter.position = entry.user.order;
                chapter.page = source.page.clone();
                chapter.source_content_type = source.content_type.clone();
                chapter.content_type = stored_chapter_content_type(&source.content_type).to_string();
                chapter.release_time = source.release_time.clone();
                keep_ids.insert(chapter.id);
            }
            chapters.retain(|ch| keep_ids.contains(&ch.id));
            by_path.clear();
            by_number.clear();
            by_directory.clear();
            for (idx, chapter) in chapters.iter().enumerate() {
                by_path.insert(chapter.path.clone(), idx);
                if let Some(num_key) = backup_chapter_number_key(chapter) {
                    by_number.entry(num_key).or_default().push(idx);
                }
            }
        } else {
            let mut sorted_meta_chapters: Vec<(&str, &str)> = metadata
                .chapters
                .ordered_entries()
                .into_iter()
                .collect();
            sorted_meta_chapters.sort_by(|(a, _), (b, _)| {
                let fa = a.trim().parse::<f64>().unwrap_or(f64::NAN);
                let fb = b.trim().parse::<f64>().unwrap_or(f64::NAN);
                fa.partial_cmp(&fb).unwrap_or(std::cmp::Ordering::Equal)
            });
            for (index, (number, name)) in sorted_meta_chapters.into_iter().enumerate() {
                let num_key = parse_numeric_f64_key(number);
                let matches = num_key
                    .and_then(|k| by_number.get(&k))
                    .map(Vec::as_slice)
                    .unwrap_or(&[]);
                if matches.len() == 1 {
                    let chapter = &mut chapters[matches[0]];
                    chapter.name = name.to_string();
                    chapter.position = (index + 1) as i64;
                } else if matches.is_empty() {
                    let path = format!(
                        "{}:{number}",
                        if metadata.novel.is_local {
                            "local-folder"
                        } else {
                            "norea-folder"
                        }
                    );
                    let idx = push_new_chapter(
                        chapters,
                        &mut next_chapter_id,
                        path.clone(),
                        name.to_string(),
                        number.to_string(),
                        (index + 1) as i64,
                        "html".to_string(),
                    );
                    by_path.insert(path, idx);
                    if let Some(k) = num_key {
                        by_number.entry(k).or_default().push(idx);
                    }
                }
            }
        }

        let included_storage_numbers: Option<HashSet<String>> =
            novel_composition.as_ref().map(|comp| {
                crate::db::chapter_composition::included_chapter_composition_entries(comp)
                    .into_iter()
                    .map(|entry| entry.storage_chapter_number.clone())
                    .collect()
            });
        let stored_chapters: Vec<_> = scanned_chapters
            .into_iter()
            .filter(|ch| {
                included_storage_numbers
                    .as_ref()
                    .is_none_or(|allowed| allowed.contains(&ch.chapter_number))
            })
            .collect();
        let mut stored_counts: HashMap<u64, usize> = HashMap::new();
        for stored in &stored_chapters {
            if let Some(k) = parse_numeric_f64_key(&stored.chapter_number) {
                *stored_counts.entry(k).or_insert(0) += 1;
            }
        }

        let mut used_ids: HashSet<i64> = HashSet::new();
        for stored in stored_chapters {
            let absolute_directory = format!("{directory}/{}", stored.directory);
            let recovered_path = if metadata.novel.is_local {
                format!("local-folder:{}", stored.directory)
            } else {
                format!("norea-folder:{}", stored.chapter_number)
            };
            let exact = by_directory
                .get(&absolute_directory)
                .copied()
                .or_else(|| by_path.get(&recovered_path).copied());
            let num_key = parse_numeric_f64_key(&stored.chapter_number);
            let numbered = num_key
                .and_then(|k| by_number.get(&k))
                .cloned()
                .unwrap_or_default();
            let candidates: Vec<usize> = if metadata.novel.is_local {
                numbered
                    .into_iter()
                    .filter(|&idx| {
                        local_chapter_directory_name(&chapters[idx]).as_deref()
                            == Some(stored.directory.as_str())
                    })
                    .collect()
            } else {
                numbered
            };
            let candidate_idx = exact.or_else(|| (candidates.len() == 1).then_some(candidates[0]));
            let ambiguous_stored = !metadata.novel.is_local
                && num_key
                    .and_then(|k| stored_counts.get(&k))
                    .copied()
                    .unwrap_or(0)
                    > 1;
            if candidate_idx.is_some_and(|idx| used_ids.contains(&chapters[idx].id))
                || (exact.is_none() && (candidates.len() > 1 || ambiguous_stored))
            {
                continue;
            }
            let cached_original = cached_by_directory.get(&(
                plugin_id.clone(),
                novel_path.clone(),
                absolute_directory.clone(),
            ));
            let ch_idx = match candidate_idx {
                Some(idx) => idx,
                None => {
                    let path = cached_original
                        .map(|orig| orig.chapter_path.clone())
                        .unwrap_or(recovered_path);
                    let name = metadata
                        .chapters
                        .get(&stored.chapter_number)
                        .map(str::to_string)
                        .unwrap_or_else(|| stored.name.clone());
                    let pos = (chapters.len() + 1) as i64;
                    let idx = push_new_chapter(
                        chapters,
                        &mut next_chapter_id,
                        path.clone(),
                        name,
                        stored.chapter_number.clone(),
                        pos,
                        stored.content_type.clone(),
                    );
                    by_path.insert(path, idx);
                    if let Some(k) = num_key {
                        by_number.entry(k).or_default().push(idx);
                    }
                    idx
                }
            };
            let chapter = &mut chapters[ch_idx];
            chapter.is_downloaded = stored.media_complete;
            chapter.content_type = stored.content_type.clone();
            if let Some(orig) = cached_original {
                if orig.stored_content_type.as_deref() == Some(stored.content_type.as_str()) {
                    chapter.content_bytes = orig.content_bytes.max(0);
                    chapter.media_bytes = orig.media_bytes.max(0);
                }
            }
            used_ids.insert(chapter.id);
            cache.chapters.push(BackupRestoreChapterDirectory {
                chapter_id: chapter.id,
                novel_id,
                directory: absolute_directory,
            });
        }
        cache.files.push(BackupRestoreMetadataFile {
            plugin_id,
            path: novel_path,
            novel_id,
            directory,
            fingerprint,
        });
    }

    // Reassemble chapters preserving novel order for clean deterministic inserts.
    let mut all_chapters = Vec::new();
    for novel in &manifest.novels {
        if let Some(list) = chapters_by_novel.remove(&novel.id) {
            all_chapters.extend(list);
        }
    }
    for (_, list) in chapters_by_novel {
        all_chapters.extend(list);
    }
    manifest.chapters = all_chapters;

    Ok((manifest, cache))
}

async fn import_backup_from_path_internal(
    pool: &SqlitePool,
    storage_root: Option<&Path>,
    temp_dir: &Path,
    input_path: String,
    cancelled: Arc<AtomicBool>,
) -> Result<Vec<BackupSettingDto>, String> {
    if cancelled.load(Ordering::Acquire) {
        return Err("Storage recovery cancelled.".to_string());
    }
    let temp_dir_owned = temp_dir.to_path_buf();
    let mut manifest = backup_blocking("backup_import_from_file", move || {
        read_backup_manifest_from_path(&input_path, &temp_dir_owned)
    })
    .await?;
    let settings = validate_and_normalize_imported_manifest(&mut manifest)?;

    if cancelled.load(Ordering::Acquire) {
        return Err("Storage recovery cancelled.".to_string());
    }

    let scanned = match storage_root {
        Some(root) => {
            let root_owned = root.to_path_buf();
            let flag = Arc::clone(&cancelled);
            async_runtime::spawn_blocking(move || scan_stored_works_at(&root_owned, &flag))
                .await
                .map_err(|err| format!("backup_import_from_file: scan task failed: {err}"))??
        }
        None => Vec::new(),
    };
    if cancelled.load(Ordering::Acquire) {
        return Err("Storage recovery cancelled.".to_string());
    }
    let cached = list_cached_chapter_directories_from_pool(pool).await?;
    if cancelled.load(Ordering::Acquire) {
        return Err("Storage recovery cancelled.".to_string());
    }

    let (planned_manifest, planned_cache) =
        prepare_backup_restore_plan(manifest, scanned, cached, now_unix_secs())?;

    let mut tx = pool
        .begin_with("BEGIN IMMEDIATE")
        .await
        .map_err(|err| format!("backup_import_from_file: begin transaction: {err}"))?;

    if let Err(error) = crate::db::tx::recover_metadata_files_in_tx(pool, &mut tx).await {
        let _ = tx.rollback().await;
        return Err(error);
    }

    if let Err(error) = execute_restore_snapshot(&mut tx, planned_manifest, &planned_cache).await {
        let _ = tx.rollback().await;
        return Err(error);
    }

    tx.commit()
        .await
        .map_err(|err| format!("backup_import_from_file: commit transaction: {err}"))?;
    Ok(settings)
}

/// Reads and restores a version-7 backup archive directly in Rust, reconciling
/// existing storage files and returning only the portable app settings across IPC.
#[tauri::command]
pub async fn backup_import_from_file(
    app: AppHandle,
    db: State<'_, AppDatabase>,
    scan_state: State<'_, BackupRestoreScanState>,
    input_path: String,
    scan_id: Option<String>,
) -> Result<crate::db::DbMutationEnvelope<Vec<BackupSettingDto>>, String> {
    let temp_dir = backup_temp_dir(&app)?;
    let storage_root = crate::chapter_media::optional_media_root(&app)?;
    let (flag, _guard) = match scan_id {
        Some(id) => {
            let registered = scan_state.register(&id);
            let guard = BackupScanRegistrationGuard {
                state: &scan_state,
                scan_id: id,
                flag: Arc::clone(&registered),
            };
            (registered, Some(guard))
        }
        None => (Arc::new(AtomicBool::new(false)), None),
    };
    let settings = import_backup_from_path_internal(
        db.writer(),
        storage_root.as_deref(),
        &temp_dir,
        input_path,
        flag,
    )
    .await?;
    Ok(crate::db::DbMutationEnvelope {
        value: settings,
        effects: crate::db::DbMutationEffects::default(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use sqlx::sqlite::SqlitePoolOptions;
    use tempfile::tempdir;

    async fn vpn_gate_verdict_pool() -> sqlx::SqlitePool {
        let pool = SqlitePoolOptions::new()
            .max_connections(1)
            .connect("sqlite::memory:")
            .await
            .expect("connect");
        sqlx::query(
            "CREATE TABLE vpn_gate_server_verdict (
                ip TEXT PRIMARY KEY NOT NULL,
                verdict TEXT NOT NULL,
                updated_at INTEGER NOT NULL
            )",
        )
        .execute(&pool)
        .await
        .expect("create verdict table");
        pool
    }

    #[test]
    fn restore_manifest_rejects_an_unknown_vpn_gate_verdict() {
        let json = r#"{
            "version": 7,
            "installedPlugins": [],
            "downloadGoals": [],
            "novels": [],
            "chapters": [],
            "categories": [],
            "novelCategories": [],
            "repositories": [],
            "vpnGateServerVerdicts": [
                {"ip":"198.51.100.10","verdict":"unknown","updatedAt":1700000000}
            ]
        }"#;

        assert!(serde_json::from_str::<BackupRestoreManifest>(json).is_err());
    }

    #[tokio::test]
    async fn restore_vpn_gate_verdicts_replaces_rows_when_present() {
        let pool = vpn_gate_verdict_pool().await;
        sqlx::query(
            "INSERT INTO vpn_gate_server_verdict (ip, verdict, updated_at)
             VALUES ('198.51.100.10', 'works', 1700000000)",
        )
        .execute(&pool)
        .await
        .expect("seed verdict");
        let restored = vec![BackupRestoreVpnGateServerVerdict {
            ip: "203.0.113.20".to_string(),
            verdict: BackupRestoreVpnGateServerVerdictValue::Fails,
            updated_at: 1_700_000_001,
        }];
        let mut tx = pool.begin().await.expect("begin");

        restore_vpn_gate_server_verdicts(&mut tx, &restored)
            .await
            .expect("replace verdicts");
        tx.commit().await.expect("commit");

        let rows = sqlx::query_as::<_, (String, String, i64)>(
            "SELECT ip, verdict, updated_at FROM vpn_gate_server_verdict",
        )
        .fetch_all(&pool)
        .await
        .expect("select verdicts");
        assert_eq!(
            rows,
            vec![(
                "203.0.113.20".to_string(),
                "fails".to_string(),
                1_700_000_001,
            )]
        );
    }

    #[tokio::test]
    async fn restore_vpn_gate_verdicts_rejects_non_canonical_ipv4() {
        let pool = vpn_gate_verdict_pool().await;
        let restored = vec![BackupRestoreVpnGateServerVerdict {
            ip: "198.051.100.10".to_string(),
            verdict: BackupRestoreVpnGateServerVerdictValue::Works,
            updated_at: 1_700_000_000,
        }];
        let mut tx = pool.begin().await.expect("begin");

        let error = restore_vpn_gate_server_verdicts(&mut tx, &restored)
            .await
            .expect_err("reject non-canonical IPv4 address");

        assert!(error.contains("canonical IPv4 address"));
    }

    #[tokio::test]
    async fn restore_vpn_gate_verdicts_accepts_an_imported_profile_domain_host() {
        let pool = vpn_gate_verdict_pool().await;
        let restored = vec![BackupRestoreVpnGateServerVerdict {
            ip: "vpn.example.com".to_string(),
            verdict: BackupRestoreVpnGateServerVerdictValue::Works,
            updated_at: 1_700_000_000,
        }];
        let mut tx = pool.begin().await.expect("begin");

        restore_vpn_gate_server_verdicts(&mut tx, &restored)
            .await
            .expect("restore domain verdict");
        tx.commit().await.expect("commit");

        let host: String = sqlx::query_scalar("SELECT ip FROM vpn_gate_server_verdict")
            .fetch_one(&pool)
            .await
            .expect("select verdict");
        assert_eq!(host, "vpn.example.com");
    }

    async fn restore_pool() -> sqlx::SqlitePool {
        let pool = SqlitePoolOptions::new()
            .max_connections(1)
            .connect("sqlite::memory:")
            .await
            .expect("connect");
        for migration in crate::database::schema_migrations() {
            sqlx::raw_sql(migration.sql)
                .execute(&pool)
                .await
                .expect("apply registered migrations");
        }
        pool
    }

    fn restore_chapter_json(id: i64, downloaded: bool, content: Option<&str>) -> String {
        let content = content
            .map(|value| format!("\"{value}\""))
            .unwrap_or_else(|| "null".to_string());
        format!(
            r#"{{"id":{id},"novelId":1,"path":"/c/{id}","name":"Chapter {id}","chapterNumber":"{id}","position":{id},"page":"1","bookmark":false,"progress":40,"isDownloaded":{downloaded},"contentType":"html","sourceContentType":"text","content":{content},"contentBytes":1234,"mediaBytes":56,"releaseTime":null,"readAt":7,"createdAt":1,"foundAt":1,"foundByCheck":true,"updatedAt":1}}"#
        )
    }

    #[test]
    fn restore_chapter_requires_a_present_nullable_creation_time() {
        let mut chapter: serde_json::Value =
            serde_json::from_str(&restore_chapter_json(10, false, None)).expect("parse chapter");
        chapter["createdAt"] = serde_json::Value::Null;
        let restored: BackupRestoreChapter =
            serde_json::from_value(chapter.clone()).expect("parse unknown creation time");
        assert_eq!(restored.created_at, None);

        chapter.as_object_mut().expect("chapter object").remove("createdAt");
        assert!(serde_json::from_value::<BackupRestoreChapter>(chapter.clone())
            .unwrap_err().to_string().contains("missing field `createdAt`"));
        for value in [serde_json::json!("unknown"), serde_json::json!(true), serde_json::json!(1.5)] {
            chapter["createdAt"] = value;
            assert!(serde_json::from_value::<BackupRestoreChapter>(chapter.clone()).is_err());
        }
    }

    #[tokio::test]
    async fn restore_snapshot_preserves_nullable_chapter_creation_times() {
        let pool = restore_pool().await;
        sqlx::raw_sql(
            "INSERT INTO novel(id,plugin_id,path,name) VALUES(1,'demo','/n/1','Novel');
             INSERT INTO chapter(id,novel_id,path,name,position) VALUES(10,1,'norea-folder:1','Recovered chapter',1);
             INSERT INTO chapter(id,novel_id,path,name,position,created_at,found_at) VALUES(12,1,'/c/12','Source chapter',2,123,456);",
        ).execute(&pool).await.expect("seed recovered and source chapters");
        let timestamps: Vec<(i64, Option<i64>, i64, i64)> = sqlx::query_as(
            "SELECT id,created_at,found_at,updated_at FROM chapter ORDER BY id",
        ).fetch_all(&pool).await.expect("read original timestamps");
        assert_eq!(timestamps[0].1, None);
        assert_eq!(timestamps[0].2, 0);
        let chapters: Vec<serde_json::Value> = timestamps.iter().map(|(id, created_at, found_at, updated_at)| {
            let mut chapter: serde_json::Value = serde_json::from_str(&restore_chapter_json(*id, false, None))
                .expect("parse chapter");
            chapter["createdAt"] = serde_json::json!(created_at);
            chapter["foundAt"] = serde_json::json!(found_at);
            chapter["updatedAt"] = serde_json::json!(updated_at);
            chapter["foundByCheck"] = serde_json::json!(*id == 12);
            chapter
        }).collect();
        let manifest: BackupRestoreManifest = serde_json::from_value(serde_json::json!({
            "version": 7,
            "novels": [{ "id": 1, "pluginId": "demo", "path": "/n/1", "name": "Novel",
                "inLibrary": true, "isLocal": false, "createdAt": 1, "updatedAt": 1 }],
            "chapters": chapters, "categories": [], "novelCategories": [], "repositories": [],
            "installedPlugins": [], "vpnGateServerVerdicts": [], "downloadGoals": []
        })).expect("parse exported manifest");
        let mut tx = pool.begin().await.expect("begin");
        execute_restore_snapshot(&mut tx, manifest, &BackupRestoreCache::default())
            .await.expect("restore nullable creation time");
        tx.commit().await.expect("commit");

        let restored: Vec<(i64, Option<i64>, i64, i64)> = sqlx::query_as(
            "SELECT id,created_at,found_at,updated_at FROM chapter ORDER BY id",
        ).fetch_all(&pool).await.expect("read restored timestamps");
        assert_eq!(restored, timestamps);
        assert_eq!(sqlx::query_as::<_, (i64, i64)>("SELECT id,found_by_check FROM chapter ORDER BY id")
            .fetch_all(&pool).await.expect("read found-by-check flags"), [(10, 0), (12, 1)]);
        let mut missing_flag: serde_json::Value = serde_json::from_str(&restore_chapter_json(10, false, None)).expect("parse chapter");
        missing_flag.as_object_mut().expect("chapter object").remove("foundByCheck");
        assert!(serde_json::from_value::<BackupRestoreChapter>(missing_flag).is_err());
    }

    #[tokio::test]
    async fn restore_snapshot_keeps_incomplete_chapter_bodies_and_directory_mappings() {
        let pool = restore_pool().await;
        let json = format!(
            r#"{{
                "version": 7,
                "installedPlugins": [],
                "vpnGateServerVerdicts": [],
                "downloadGoals": [],
                "novels": [{{"id":1,"pluginId":"demo","path":"/n/1","name":"Novel","inLibrary":true,"isLocal":false,"createdAt":1,"updatedAt":1}}],
                "chapters": [{}],
                "categories": [],
                "novelCategories": [],
                "repositories": []
            }}"#,
            restore_chapter_json(10, false, None),
        );
        let manifest: BackupRestoreManifest = serde_json::from_str(&json).expect("parse manifest");
        let cache: BackupRestoreCache = serde_json::from_value(serde_json::json!({
            "files": [{ "pluginId": "demo", "path": "/n/1", "novelId": 1,
                "directory": "contents/demo/book", "fingerprint": "retained-fingerprint" }],
            "chapters": [{ "chapterId": 10, "novelId": 1, "directory": "contents/demo/book/10" }]
        })).expect("parse retained file cache");
        let mut tx = pool.begin().await.expect("begin");
        execute_restore_snapshot(&mut tx, manifest, &cache).await.expect("restore");
        tx.commit().await.expect("commit");

        let row: (i64, i64, Option<String>) = sqlx::query_as(
            "SELECT is_downloaded,media_repair_needed,stored_content_type FROM chapter WHERE id=10",
        ).fetch_one(&pool).await.expect("read chapter");
        assert_eq!(row, (0, 1, Some("html".to_string())));
        let directory: String = sqlx::query_scalar(
            "SELECT directory FROM work_metadata_directory_cache WHERE chapter_id=10",
        ).fetch_one(&pool).await.expect("read retained directory");
        assert_eq!(directory, "contents/demo/book/10");
    }

    #[tokio::test]
    async fn restore_snapshot_marks_only_inspected_files_downloaded() {
        let pool = restore_pool().await;
        for key in ["norea-content-source:1", "norea-content-chapter-source:10", "norea-content-work:http://server", "norea-content-catalog:http://server", "norea-content-device:http://server"] {
            sqlx::query("INSERT INTO content_sync_cache(cache_key,payload) VALUES($1,'{}')")
                .bind(key).execute(&pool).await.expect("seed sync cache");
        }
        let json = format!(
            r#"{{
                "version": 7,
                "installedPlugins": [],
                "vpnGateServerVerdicts": [],
                "downloadGoals": [],
                "novels": [{{"id":1,"pluginId":"demo","path":"/n/1","name":"Novel","inLibrary":true,"isLocal":false,"createdAt":1,"updatedAt":1}}],
                "chapters": [{}, {}],
                "categories": [],
                "novelCategories": [],
                "repositories": []
            }}"#,
            restore_chapter_json(10, true, None),
            restore_chapter_json(12, true, None),
        );
        let manifest: BackupRestoreManifest = serde_json::from_str(&json).expect("parse manifest");
        let cache: BackupRestoreCache = serde_json::from_value(serde_json::json!({
            "files": [{ "pluginId": "demo", "path": "/n/1", "novelId": 1,
                "directory": "contents/demo/Original", "fingerprint": "retained-fingerprint" }],
            "chapters": [{ "chapterId": 10, "novelId": 1, "directory": "contents/demo/Original/10-Original" }]
        })).expect("parse retained file cache");
        let mut tx = pool.begin().await.expect("begin");
        execute_restore_snapshot(&mut tx, manifest, &cache)
            .await
            .expect("restore");
        tx.commit().await.expect("commit");

        let rows = sqlx::query_as::<_, (i64, i64, i64, i64, Option<String>, i64)>(
            "SELECT id, is_downloaded, content_bytes, media_bytes, stored_content_type, progress
             FROM chapter
             ORDER BY id",
        )
        .fetch_all(&pool)
        .await
        .expect("read chapters");
        assert_eq!(
            rows,
            vec![
                (10, 1, 1234, 56, Some("html".to_string()), 40),
                (12, 0, 0, 0, None, 40),
            ]
        );
        let dirty: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM work_metadata_dirty")
            .fetch_one(&pool).await.expect("read publication queue");
        assert_eq!(dirty, 0);
        let directories: Vec<(i64, String)> = sqlx::query_as(
            "SELECT chapter_id,directory FROM work_metadata_directory_cache",
        ).fetch_all(&pool).await.expect("read retained directories");
        assert_eq!(directories, vec![(10, "contents/demo/Original/10-Original".to_string())]);
        let pending: i64 = sqlx::query_scalar(
            "SELECT revision FROM work_metadata_sync_journal WHERE plugin_id='demo' AND path='/n/1'",
        ).fetch_one(&pool).await.expect("read retained work revision");
        assert_eq!(pending, 1);
        let reading: Vec<i64> = sqlx::query_scalar("SELECT progress FROM work_metadata_reading_state ORDER BY chapter_path")
            .fetch_all(&pool).await.expect("read restored reading cache");
        assert_eq!(reading, vec![40, 40]);
        let cache_keys: Vec<String> = sqlx::query_scalar("SELECT cache_key FROM content_sync_cache ORDER BY cache_key")
            .fetch_all(&pool).await.expect("read retained sync cache");
        assert_eq!(cache_keys, vec!["norea-content-catalog:http://server", "norea-content-device:http://server", "norea-content-work:http://server"]);
    }

    #[tokio::test]
    async fn restore_snapshot_rolls_back_when_retained_cache_is_inconsistent() {
        let pool = restore_pool().await;
        sqlx::query("INSERT INTO novel(id,plugin_id,path,name,rating,in_library) VALUES(99,'demo','/original','Current original',4.5,1)")
            .execute(&pool).await.expect("seed original cache");
        sqlx::query("INSERT INTO work_metadata_sync_journal(plugin_id,path,revision) VALUES('demo','/original',7)")
            .execute(&pool).await.expect("seed pending revision");
        let manifest: BackupRestoreManifest = serde_json::from_value(serde_json::json!({
            "version": 7, "novels": [], "chapters": [], "categories": [], "novelCategories": [],
            "repositories": [], "installedPlugins": [], "vpnGateServerVerdicts": [], "downloadGoals": []
        })).expect("parse manifest");
        let cache: BackupRestoreCache = serde_json::from_value(serde_json::json!({
            "files": [{ "pluginId": "demo", "path": "/original", "novelId": 99,
                "directory": "contents/demo/Original", "fingerprint": "retained-fingerprint" }], "chapters": []
        })).expect("parse inconsistent cache");
        let mut tx = pool.begin().await.expect("begin");
        assert!(execute_restore_snapshot(&mut tx, manifest, &cache).await.unwrap_err().contains("identity mismatch"));
        tx.rollback().await.expect("rollback");
        let original: (String, f64, i64) = sqlx::query_as("SELECT name,rating,in_library FROM novel WHERE id=99")
            .fetch_one(&pool).await.expect("read original cache");
        assert_eq!(original, ("Current original".to_string(), 4.5, 1));
        let pending: i64 = sqlx::query_scalar("SELECT revision FROM work_metadata_sync_journal WHERE plugin_id='demo' AND path='/original'")
            .fetch_one(&pool).await.expect("read original pending revision");
        assert_eq!(pending, 7);
        assert_eq!(sqlx::query_as::<_, (i64, i64)>("SELECT paused,restored FROM user_state_restore_state WHERE id=1")
            .fetch_one(&pool).await.expect("read rolled-back restore guard"), (0, 0));
    }

    fn category_restore_manifest(categories: serde_json::Value) -> BackupRestoreManifest {
        serde_json::from_value(serde_json::json!({
            "version": 7, "novels": [], "chapters": [], "categories": categories,
            "novelCategories": [], "repositories": [], "installedPlugins": [],
            "vpnGateServerVerdicts": [], "downloadGoals": []
        })).expect("parse category manifest")
    }

    #[tokio::test]
    async fn restore_snapshot_pauses_sharing_without_rewriting_pending_edits() {
        let pool = restore_pool().await;
        sqlx::raw_sql("INSERT INTO user_state_workspace(server_url,namespace,workspace_id,epoch,cursor) VALUES('https://server.example','workspace:epoch','workspace','epoch',12);
            INSERT INTO user_state_intent(sequence,entity_key,entity_json,value_json,seed) VALUES(41,'saved-entity','{\"kind\":\"library\"}','{\"inLibrary\":false}',0);
            INSERT INTO user_state_progress(namespace,entity_key,local_sequence,acknowledged_sequence,base_revision) VALUES('workspace:epoch','saved-entity',41,35,12);
            INSERT INTO user_state_operation(operation_id,namespace,entity_key,intent_sequence,payload) VALUES('already-attempted','workspace:epoch','saved-entity',41,'immutable-request');
            INSERT INTO user_state_record(namespace,entity_key,revision,payload,applied_revision) VALUES('workspace:epoch','saved-entity',12,'shared-record',12);")
            .execute(&pool).await.expect("seed pending personal state");
        let mut tx = pool.begin().await.expect("begin");
        execute_restore_snapshot(&mut tx, category_restore_manifest(serde_json::json!([])), &BackupRestoreCache::default())
            .await.expect("restore");
        tx.commit().await.expect("commit");
        assert_eq!(sqlx::query_as::<_, (i64, i64)>("SELECT paused,restored FROM user_state_restore_state WHERE id=1")
            .fetch_one(&pool).await.expect("read restore guard"), (1, 1));
        assert_eq!(sqlx::query_as::<_, (i64, String)>("SELECT sequence,value_json FROM user_state_intent WHERE entity_key='saved-entity'")
            .fetch_one(&pool).await.expect("read saved intent"), (41, "{\"inLibrary\":false}".to_string()));
        assert_eq!(sqlx::query_as::<_, (String, String)>("SELECT payload,status FROM user_state_operation WHERE operation_id='already-attempted'")
            .fetch_one(&pool).await.expect("read attempted operation"), ("immutable-request".to_string(), "pending".to_string()));
        assert_eq!(sqlx::query_as::<_, (String, i64)>("SELECT payload,applied_revision FROM user_state_record WHERE entity_key='saved-entity'")
            .fetch_one(&pool).await.expect("read shared record"), ("shared-record".to_string(), 12));
        assert_eq!(sqlx::query_as::<_, (i64, i64, i64)>("SELECT local_sequence,acknowledged_sequence,base_revision FROM user_state_progress WHERE entity_key='saved-entity'")
            .fetch_one(&pool).await.expect("read pending progress"), (41, 35, 12));
    }

    #[tokio::test]
    async fn restore_snapshot_rebinds_categories_only_by_stable_identity() {
        let pool = restore_pool().await;
        sqlx::raw_sql("INSERT INTO category(id,name,sort,is_system) VALUES(7,'Unrelated',0,0),(9,'Renamed',1,0);
            INSERT INTO user_state_category(category_id,local_id) VALUES('category-unrelated',7),('category-known',9);")
            .execute(&pool).await.expect("seed category identities");
        let manifest = category_restore_manifest(serde_json::json!([
            { "id": 7, "name": "Restored name", "sort": 2, "isSystem": false, "stableId": "category-known" }
        ]));
        let mut tx = pool.begin().await.expect("begin");
        execute_restore_snapshot(&mut tx, manifest, &BackupRestoreCache::default()).await.expect("restore");
        tx.commit().await.expect("commit");
        assert_eq!(sqlx::query_as::<_, (String, Option<i64>)>(
            "SELECT category_id,local_id FROM user_state_category ORDER BY category_id")
            .fetch_all(&pool).await.expect("read category identities"),
            vec![("category-known".to_string(), Some(7)), ("category-unrelated".to_string(), None)]);
    }

    #[tokio::test]
    async fn restore_snapshot_does_not_guess_category_identity_for_older_backups() {
        let pool = restore_pool().await;
        sqlx::raw_sql("INSERT INTO category(id,name,sort,is_system) VALUES(7,'Same name',0,0);
            INSERT INTO user_state_category(category_id,local_id) VALUES('category-original',7);")
            .execute(&pool).await.expect("seed category identity");
        let manifest = category_restore_manifest(serde_json::json!([
            { "id": 7, "name": "Same name", "sort": 0, "isSystem": false }
        ]));
        let mut tx = pool.begin().await.expect("begin");
        execute_restore_snapshot(&mut tx, manifest, &BackupRestoreCache::default()).await.expect("restore older backup");
        tx.commit().await.expect("commit");
        let mapped: Option<i64> = sqlx::query_scalar("SELECT local_id FROM user_state_category WHERE category_id='category-original'")
            .fetch_one(&pool).await.expect("read category identity");
        assert_eq!(mapped, None);
    }

    #[tokio::test]
    async fn restore_snapshot_rejects_invalid_category_identities_before_replacement() {
        let pool = restore_pool().await;
        sqlx::query("INSERT INTO category(id,name,sort,is_system) VALUES(7,'Original',0,0)")
            .execute(&pool).await.expect("seed category");
        let cases = [
            serde_json::json!([
                { "id": 1, "name": "First", "sort": 0, "isSystem": false, "stableId": "duplicate" },
                { "id": 2, "name": "Second", "sort": 1, "isSystem": false, "stableId": "duplicate" }
            ]),
            serde_json::json!([{ "id": 1, "name": "Invalid", "sort": 0, "isSystem": false, "stableId": "../invalid" }]),
            serde_json::json!([{ "id": 1, "name": "System", "sort": 0, "isSystem": true, "stableId": "system" }]),
        ];
        for categories in cases {
            let mut tx = pool.begin().await.expect("begin");
            assert!(execute_restore_snapshot(&mut tx, category_restore_manifest(categories), &BackupRestoreCache::default())
                .await.unwrap_err().contains("category"));
            assert_eq!(sqlx::query_scalar::<_, String>("SELECT name FROM category WHERE id=7")
                .fetch_one(&mut *tx).await.expect("read original category"), "Original");
            tx.rollback().await.expect("rollback");
        }
    }

    #[tokio::test]
    async fn restore_snapshot_replaces_download_goals_with_the_backup_intent() {
        let pool = restore_pool().await;
        sqlx::raw_sql("INSERT INTO novel(id,plugin_id,path,name) VALUES(9,'demo','/old','Old');
            INSERT INTO novel_download_goal VALUES(9,'entire',NULL,5);").execute(&pool).await.expect("seed current goal");
        let novels: Vec<_> = [1, 2].into_iter().map(|id| serde_json::json!({ "id": id, "pluginId": "demo",
            "path": format!("/n/{id}"), "name": "Novel", "inLibrary": true, "isLocal": false, "createdAt": 1, "updatedAt": 1 })).collect();
        let manifest: BackupRestoreManifest = serde_json::from_value(serde_json::json!({
            "version": 7,
            "novels": novels,
            "chapters": [], "categories": [], "novelCategories": [], "repositories": [],
            "installedPlugins": [], "vpnGateServerVerdicts": [],
            "downloadGoals": [{ "novelId": 1, "kind": "keep_ahead", "count": 3, "updatedAt": 10 },
                { "novelId": 2, "kind": "none", "count": null, "updatedAt": 11 }]
        })).expect("parse manifest");
        let mut tx = pool.begin().await.expect("begin");
        execute_restore_snapshot(&mut tx, manifest, &BackupRestoreCache::default()).await.expect("restore");
        tx.commit().await.expect("commit");
        assert_eq!(sqlx::query_as::<_, (i64, String, Option<i64>, i64)>("SELECT novel_id,kind,count,updated_at FROM novel_download_goal ORDER BY novel_id")
            .fetch_all(&pool).await.expect("read goals"),
            [(1, "keep_ahead".to_string(), Some(3), 10), (2, "none".to_string(), None, 11)]);

        let invalid: BackupRestoreManifest = serde_json::from_value(serde_json::json!({
            "version": 7, "novels": [], "chapters": [], "categories": [], "novelCategories": [], "repositories": [],
            "installedPlugins": [], "vpnGateServerVerdicts": [],
            "downloadGoals": [{ "novelId": 1, "kind": "keep_ahead", "count": null, "updatedAt": 10 }]
        })).expect("parse manifest");
        let mut tx = pool.begin().await.expect("begin");
        assert!(execute_restore_snapshot(&mut tx, invalid, &BackupRestoreCache::default()).await.unwrap_err().contains("novel_download_goal"));
        tx.rollback().await.expect("rollback");
        assert!(serde_json::from_value::<BackupRestoreNovelDownloadGoal>(serde_json::json!({
            "novelId": 1, "kind": "next10", "count": null, "updatedAt": 1 })).is_err());
        let opt_out_with_count: BackupRestoreManifest = serde_json::from_value(serde_json::json!({
            "version": 7, "novels": [], "chapters": [], "categories": [], "novelCategories": [], "repositories": [],
            "installedPlugins": [], "vpnGateServerVerdicts": [],
            "downloadGoals": [{ "novelId": 1, "kind": "none", "count": 2, "updatedAt": 10 }]
        })).expect("parse manifest");
        let mut tx = pool.begin().await.expect("begin");
        assert!(execute_restore_snapshot(&mut tx, opt_out_with_count, &BackupRestoreCache::default()).await.unwrap_err().contains("novel_download_goal"));
        tx.rollback().await.expect("rollback");
        assert_eq!(sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM novel_download_goal").fetch_one(&pool).await.expect("count"), 2);
    }

    #[tokio::test]
    async fn restore_snapshot_restores_every_repository_with_order_and_plugin_publishers() {
        let pool = restore_pool().await;
        sqlx::raw_sql("INSERT INTO repository(id,url) VALUES(7,'https://current.test/plugins.json');
            INSERT INTO repository_index_cache(repo_url,items_json) VALUES('https://current.test/plugins.json','[]');")
            .execute(&pool).await.expect("seed current repository");
        let plugin = |id: &str, repository: serde_json::Value| serde_json::json!({ "id": id, "name": id, "lang": "en",
            "version": "1.0.0", "iconUrl": "", "sourceUrl": format!("https://first.test/{id}.js"),
            "sourceCode": "code", "installedAt": 1, "repositoryUrl": repository });
        let manifest = |repositories: serde_json::Value| -> BackupRestoreManifest {
            serde_json::from_value(serde_json::json!({
                "version": 7, "novels": [], "chapters": [], "categories": [], "novelCategories": [],
                "repositories": repositories,
                "installedPlugins": [plugin("bound", serde_json::json!("https://first.test/plugins.json")),
                    plugin("unknown", serde_json::Value::Null)],
                "vpnGateServerVerdicts": [], "downloadGoals": []
            })).expect("parse manifest")
        };
        let repositories = serde_json::json!([
            { "id": 1, "url": "https://first.test/plugins.json", "name": "First", "addedAt": 10, "priority": 1, "enabled": true },
            { "id": 2, "url": "https://second.test/plugins.json", "name": null, "addedAt": 20, "priority": 2, "enabled": false }
        ]);
        let mut tx = pool.begin().await.expect("begin");
        execute_restore_snapshot(&mut tx, manifest(repositories), &BackupRestoreCache::default()).await.expect("restore");
        tx.commit().await.expect("commit");
        assert_eq!(sqlx::query_as::<_, (i64, String, i64, i64)>("SELECT id,url,priority,enabled FROM repository ORDER BY priority")
            .fetch_all(&pool).await.expect("read repositories"), [
                (1, "https://first.test/plugins.json".to_string(), 1, 1),
                (2, "https://second.test/plugins.json".to_string(), 2, 0),
            ]);
        assert_eq!(sqlx::query_as::<_, (String, Option<String>)>("SELECT id,repository_url FROM installed_plugin ORDER BY id")
            .fetch_all(&pool).await.expect("read publishers"), [
                ("bound".to_string(), Some("https://first.test/plugins.json".to_string())),
                ("unknown".to_string(), None),
            ]);
        assert_eq!(sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM repository_index_cache").fetch_one(&pool).await.expect("count cache"), 0);

        for invalid in [
            serde_json::json!([
                { "id": 1, "url": "https://same.test/plugins.json", "name": null, "addedAt": 1, "priority": 1, "enabled": true },
                { "id": 2, "url": "https://same.test/plugins.json", "name": null, "addedAt": 1, "priority": 2, "enabled": true }
            ]),
            serde_json::json!([{ "id": 1, "url": "https://zero.test/plugins.json", "name": null, "addedAt": 1, "priority": 0, "enabled": true }]),
        ] {
            let mut tx = pool.begin().await.expect("begin");
            assert!(execute_restore_snapshot(&mut tx, manifest(invalid), &BackupRestoreCache::default()).await.is_err());
            tx.rollback().await.expect("rollback");
        }
        assert_eq!(sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM repository").fetch_one(&pool).await.expect("count kept"), 2);
        assert!(serde_json::from_value::<BackupRestoreRepository>(serde_json::json!({
            "id": 1, "url": "https://first.test/plugins.json", "name": null, "addedAt": 1, "priority": 1 })).is_err());
        assert!(serde_json::from_value::<BackupRestoreInstalledPlugin>(serde_json::json!({ "id": "x", "name": "x", "lang": "en",
            "version": "1", "iconUrl": "", "sourceUrl": "u", "sourceCode": "c", "installedAt": 1 })).is_err());
    }

    #[tokio::test]
    async fn restore_snapshot_rejects_obsolete_formats_before_replacing_rows() {
        let pool = restore_pool().await;
        sqlx::query("INSERT INTO category (id, name, sort, is_system) VALUES (99, 'Keep', 1, 0)")
            .execute(&pool)
            .await
            .expect("seed category");
        for (version, content) in [(1, None), (2, None), (3, None), (4, None), (5, None), (6, None), (7, Some("<p>old body</p>"))] {
            let json = format!(
                r#"{{"version":{version},"novels":[],"chapters":[{}],"categories":[],"novelCategories":[],"repositories":[],"installedPlugins":[],"vpnGateServerVerdicts":[],"downloadGoals":[]}}"#,
                restore_chapter_json(10, true, content),
            );
            let manifest = serde_json::from_str(&json).expect("parse obsolete manifest");
            let mut tx = pool.begin().await.expect("begin");
            let error = execute_restore_snapshot(&mut tx, manifest, &BackupRestoreCache::default())
                .await
                .expect_err("reject obsolete manifest");
            assert!(
                error.contains("unsupported backup version")
                    || error.contains("inline chapter bodies")
            );
            let retained =
                sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM category WHERE id=99")
                    .fetch_one(&mut *tx)
                    .await
                    .expect("read existing category");
            assert_eq!(retained, 1);
            tx.rollback().await.expect("rollback");
        }
    }

    #[test]
    fn auto_backup_publishes_atomically_and_prunes_only_its_own_oldest_files() {
        let dir = tempfile::tempdir().expect("tempdir");
        let backups = dir.path().join("backups");
        fs::create_dir_all(&backups).expect("create backups");
        for name in ["norea-auto-backup-20261101000000.zip", "norea-auto-backup-20261102000000.zip",
            "norea-backup-20261001000000.zip", "notes.txt", "norea-auto-backup-2026.zip"] {
            fs::write(backups.join(name), b"keep?").expect("seed");
        }
        let pruned = publish_auto_backup(&backups, r#"{"version":6}"#, "norea-auto-backup-20261103000000.zip", 2)
            .expect("publish");
        assert_eq!(pruned, ["norea-auto-backup-20261101000000.zip"]);
        let mut names: Vec<String> = fs::read_dir(&backups).unwrap()
            .map(|entry| entry.unwrap().file_name().into_string().unwrap()).collect();
        names.sort();
        assert_eq!(names, ["norea-auto-backup-2026.zip", "norea-auto-backup-20261102000000.zip",
            "norea-auto-backup-20261103000000.zip", "norea-backup-20261001000000.zip", "notes.txt"]);
        let published = unpack_backup_path(backups.join("norea-auto-backup-20261103000000.zip").to_string_lossy().into_owned())
            .expect("unpack published backup");
        assert_eq!(published.manifest_json, r#"{"version":6}"#);
    }

    #[test]
    fn auto_backup_rejects_foreign_names_and_keeps_old_backups_when_the_write_fails() {
        let dir = tempfile::tempdir().expect("tempdir");
        let backups = dir.path().join("backups");
        for name in ["../escape.zip", "norea-auto-backup-1.zip", "other.zip"] {
            assert!(publish_auto_backup(&backups, "{}", name, 5).is_err(), "{name}");
        }
        assert!(publish_auto_backup(&backups, "{}", "norea-auto-backup-20261103000000.zip", 0).is_err());
        fs::create_dir_all(&backups).expect("create backups");
        fs::write(backups.join("norea-auto-backup-20261101000000.zip"), b"old").expect("seed");
        fs::create_dir_all(backups.join("norea-auto-backup-20261103000000.zip")).expect("block target");
        assert!(publish_auto_backup(&backups, "{}", "norea-auto-backup-20261103000000.zip", 1).is_err());
        assert!(backups.join("norea-auto-backup-20261101000000.zip").is_file());
        assert!(!backups.join(".norea-auto-backup-20261103000000.zip.partial").exists());
    }

    #[test]
    fn auto_backup_reports_an_unreachable_storage_folder_as_unavailable() {
        let dir = tempfile::tempdir().expect("tempdir");
        let not_a_folder = dir.path().join("storage");
        fs::write(&not_a_folder, b"file").expect("seed file");
        for backups in [not_a_folder.clone(), not_a_folder.join(AUTO_BACKUP_DIR)] {
            let error = publish_auto_backup(
                &backups,
                "{}",
                "norea-auto-backup-20261103000000.zip",
                1,
            )
            .expect_err("a file in place of the storage folder");
            assert!(error.starts_with(AUTO_BACKUP_FOLDER_UNAVAILABLE), "{error}");
        }
    }

    fn test_limits() -> BackupArchiveLimits {
        BackupArchiveLimits {
            max_entries: 8,
            max_manifest_bytes: 16,
            max_total_uncompressed_bytes: 64,
            max_compression_ratio: MAX_BACKUP_COMPRESSION_RATIO,
        }
    }

    fn zip_bytes(entries: &[(&str, &[u8])]) -> Vec<u8> {
        let mut zip = ZipWriter::new(Cursor::new(Vec::new()));
        let options = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
        for (name, body) in entries {
            zip.start_file(*name, options).expect("start file");
            zip.write_all(body).expect("write file");
        }
        zip.finish().expect("finish").into_inner()
    }

    #[test]
    fn pack_then_unpack_round_trips_manifest_only() {
        let dir = tempdir().expect("tempdir");
        let zip_path = dir.path().join("backup.zip");
        let zip_path_str = zip_path.to_string_lossy().to_string();

        let manifest_json = r#"{"version":6,"exportedAt":1700000000}"#.to_string();

        write_backup_zip(&manifest_json, &zip_path_str).expect("pack");

        let unpacked = unpack_backup_path(zip_path_str).expect("unpack");
        assert_eq!(unpacked.manifest_json, manifest_json);
    }

    #[test]
    fn unpack_rejects_archive_without_manifest() {
        let dir = tempdir().expect("tempdir");
        let zip_path = dir.path().join("no-manifest.zip");

        let file = File::create(&zip_path).expect("create");
        let mut zip = ZipWriter::new(BufWriter::new(file));
        let options = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
        zip.add_directory("empty/", options).expect("start");
        zip.finish().expect("finish");

        let result = unpack_backup_path(zip_path.to_string_lossy().to_string());
        assert!(result.is_err());
        let err = result.unwrap_err();
        assert!(err.contains("manifest.json"), "error was: {err}");
    }

    #[test]
    fn unpack_rejects_archives_with_chapter_content_or_media() {
        for name in ["chapters/10.html", "chapter-media/10/image.png"] {
            let body = zip_bytes(&[(MANIFEST_ENTRY, br#"{}"#), (name, b"obsolete content")]);
            let result = read_backup_archive(Cursor::new(body));
            assert!(result.is_err(), "accepted obsolete entry: {name}");
        }
    }

    #[test]
    fn unpack_rejects_unknown_entries() {
        let body = zip_bytes(&[("README.txt", b"extra")]);
        let error = read_backup_archive(Cursor::new(body)).expect_err("reject unknown entry");
        assert!(error.contains("unsupported archive entry"));
    }

    #[test]
    fn unpack_rejects_oversized_manifest_entry() {
        let limits = BackupArchiveLimits {
            max_manifest_bytes: 4,
            ..test_limits()
        };
        let body = zip_bytes(&[(MANIFEST_ENTRY, br#"{"version":2}"#)]);

        let result = read_backup_archive_with_limits(Cursor::new(body), limits);

        assert!(result.is_err());
        let err = result.unwrap_err();
        assert!(err.contains("manifest"), "error was: {err}");
        assert!(err.contains("byte limit"), "error was: {err}");
    }

    #[test]
    fn unpack_rejects_excessive_entry_count() {
        let limits = BackupArchiveLimits {
            max_entries: 1,
            ..test_limits()
        };
        let body = zip_bytes(&[(MANIFEST_ENTRY, br#"{}"#), ("README.txt", b"extra")]);

        let result = read_backup_archive_with_limits(Cursor::new(body), limits);

        assert!(result.is_err());
        let err = result.unwrap_err();
        assert!(err.contains("entries"), "error was: {err}");
    }

    #[test]
    fn unpack_rejects_excessive_total_uncompressed_size() {
        let limits = BackupArchiveLimits {
            max_total_uncompressed_bytes: 6,
            ..test_limits()
        };
        let body = zip_bytes(&[(MANIFEST_ENTRY, br#"{"long":true}"#)]);

        let result = read_backup_archive_with_limits(Cursor::new(body), limits);

        assert!(result.is_err());
        let err = result.unwrap_err();
        assert!(err.contains("total uncompressed"), "error was: {err}");
    }

    #[test]
    fn unpack_rejects_excessive_compression_ratio() {
        let limits = BackupArchiveLimits {
            max_total_uncompressed_bytes: 2 * BYTES_PER_MIB,
            max_compression_ratio: 2,
            ..test_limits()
        };
        let manifest = vec![b' '; MIN_BACKUP_RATIO_CHECK_BYTES as usize];
        let body = zip_bytes(&[(MANIFEST_ENTRY, manifest.as_slice())]);

        let result = read_backup_archive_with_limits(Cursor::new(body), limits);

        assert!(result.is_err());
        let err = result.unwrap_err();
        assert!(err.contains("compression ratio"), "error was: {err}");
    }
    fn composed_restore_manifest() -> serde_json::Value {
        let mut chapter: serde_json::Value = serde_json::from_str(&restore_chapter_json(10, false, None)).unwrap();
        chapter["position"] = serde_json::json!(1);
        let composition = serde_json::json!({
            "version": 1, "updatedAt": 20,
            "entries": [{
                "id": "entry-10", "path": "/c/10", "storageChapterNumber": "10",
                "sources": [{
                    "pluginId": "demo", "novelId": "1", "novelPath": "/n/1", "chapterPath": "/raw/10",
                    "chapterNumber": "500", "name": "Source title", "position": 500, "page": "1",
                    "contentType": "text", "releaseTime": null
                }], "primarySource": 0,
                "user": { "included": true, "order": 1, "name": "Chapter 10", "chapterNumber": "1" }
            }, {
                "id": "entry-11", "path": "/c/11", "storageChapterNumber": "11",
                "sources": [{
                    "pluginId": "demo", "novelId": "1", "novelPath": "/n/1", "chapterPath": "/raw/11",
                    "chapterNumber": "501", "name": "Excluded title", "position": 501, "page": "1",
                    "contentType": "html", "releaseTime": null
                }], "primarySource": 0,
                "user": { "included": false, "order": 0, "name": null, "chapterNumber": null }
            }]
        });
        serde_json::json!({
            "version": 7,
            "novels": [{ "id": 1, "pluginId": "demo", "path": "/n/1", "name": "Novel",
                "inLibrary": true, "isLocal": false, "createdAt": 1, "updatedAt": 1,
                "chapterComposition": composition }],
            "chapters": [chapter], "categories": [], "novelCategories": [], "repositories": [],
            "installedPlugins": [], "vpnGateServerVerdicts": [], "downloadGoals": []
        })
    }

    #[tokio::test]
    async fn restore_snapshot_preserves_composition_provenance_and_excluded_entries() {
        let pool = restore_pool().await;
        let value = composed_restore_manifest();
        let expected = value["novels"][0]["chapterComposition"].clone();
        let manifest: BackupRestoreManifest = serde_json::from_value(value).unwrap();
        let mut tx = pool.begin().await.unwrap();
        execute_restore_snapshot(&mut tx, manifest, &BackupRestoreCache::default()).await.unwrap();
        tx.commit().await.unwrap();
        let payload: String = sqlx::query_scalar("SELECT payload FROM novel_chapter_composition WHERE novel_id=1")
            .fetch_one(&pool).await.unwrap();
        assert_eq!(serde_json::from_str::<serde_json::Value>(&payload).unwrap(), expected);
        let row: (String, i64, i64) = sqlx::query_as("SELECT chapter_number,position,progress FROM chapter WHERE id=10")
            .fetch_one(&pool).await.unwrap();
        assert_eq!(row, ("10".into(), 1, 40));
        assert_eq!(sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM chapter").fetch_one(&pool).await.unwrap(), 1);
    }

    #[tokio::test]
    async fn restore_snapshot_rejects_invalid_composition_before_replacing_any_rows() {
        let pool = restore_pool().await;
        sqlx::query("INSERT INTO novel(id,plugin_id,path,name) VALUES(99,'demo','/original','Original')")
            .execute(&pool).await.unwrap();
        let mut value = composed_restore_manifest();
        value["novels"][0]["chapterComposition"]["entries"][0]["user"]["order"] = serde_json::json!(2);
        let manifest: BackupRestoreManifest = serde_json::from_value(value).unwrap();
        let mut tx = pool.begin().await.unwrap();
        let error = execute_restore_snapshot(&mut tx, manifest, &BackupRestoreCache::default()).await.unwrap_err();
        assert!(error.contains("invalid chapter composition"));
        tx.rollback().await.unwrap();
        assert_eq!(sqlx::query_scalar::<_, String>("SELECT name FROM novel WHERE id=99").fetch_one(&pool).await.unwrap(), "Original");
    }

    fn override_restore_manifest(work_override: serde_json::Value) -> BackupRestoreManifest {
        let mut value = composed_restore_manifest();
        value["novels"][0]["override"] = work_override;
        serde_json::from_value(value).unwrap()
    }

    #[tokio::test]
    async fn restore_snapshot_replaces_overrides_with_the_backup_fields() {
        let pool = restore_pool().await;
        sqlx::raw_sql(
            "INSERT INTO novel(id,plugin_id,path,name) VALUES(1,'demo','/n/1','Original'),(99,'demo','/gone','Gone');
             INSERT INTO novel_override(novel_id,payload) VALUES
               (1,'{\"fields\":{\"completed\":{\"value\":false,\"updatedAt\":900}}}'),
               (99,'{\"fields\":{\"completed\":{\"value\":true,\"updatedAt\":900}}}');",
        )
        .execute(&pool).await.unwrap();
        let fields = serde_json::json!({ "fields": {
            "completed": { "value": true, "updatedAt": 30 },
            "futureField": { "value": "kept", "updatedAt": 40 }
        } });
        let mut tx = pool.begin().await.unwrap();
        execute_restore_snapshot(&mut tx, override_restore_manifest(fields.clone()), &BackupRestoreCache::default()).await.unwrap();
        tx.commit().await.unwrap();
        let rows: Vec<(i64, String)> = sqlx::query_as("SELECT novel_id,payload FROM novel_override")
            .fetch_all(&pool).await.unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].0, 1);
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(&rows[0].1).unwrap(),
            serde_json::json!({ "fields": {
                "futureField": { "value": "kept", "updatedAt": 40 },
                "status": { "value": "Completed", "updatedAt": 30 }
            } })
        );

        for absent in [serde_json::Value::Null, serde_json::json!({ "fields": {} })] {
            let mut tx = pool.begin().await.unwrap();
            execute_restore_snapshot(&mut tx, override_restore_manifest(absent), &BackupRestoreCache::default()).await.unwrap();
            tx.commit().await.unwrap();
            assert_eq!(sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM novel_override").fetch_one(&pool).await.unwrap(), 0);
        }
        let mut tx = pool.begin().await.unwrap();
        execute_restore_snapshot(&mut tx, serde_json::from_value(composed_restore_manifest()).unwrap(), &BackupRestoreCache::default())
            .await.expect("a backup without overrides restores");
        tx.commit().await.unwrap();
        assert_eq!(sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM novel_override").fetch_one(&pool).await.unwrap(), 0);
    }

    #[tokio::test]
    async fn restore_snapshot_rejects_invalid_overrides_before_replacing_any_rows() {
        let pool = restore_pool().await;
        sqlx::query("INSERT INTO novel(id,plugin_id,path,name) VALUES(99,'demo','/original','Original')")
            .execute(&pool).await.unwrap();
        let invalid = serde_json::json!({ "fields": { "completed": { "value": "yes", "updatedAt": 30 } } });
        let mut tx = pool.begin().await.unwrap();
        let error = execute_restore_snapshot(&mut tx, override_restore_manifest(invalid), &BackupRestoreCache::default()).await.unwrap_err();
        assert!(error.contains("invalid override for novel 1"));
        tx.rollback().await.unwrap();
        assert_eq!(sqlx::query_scalar::<_, String>("SELECT name FROM novel WHERE id=99").fetch_one(&pool).await.unwrap(), "Original");
    }

    #[tokio::test]
    async fn gather_snapshot_exports_all_tables_with_booleans_and_stable_category_ids() {
        let pool = restore_pool().await;
        sqlx::raw_sql(
            "INSERT INTO novel(id, plugin_id, source_novel_id, path, name, rating, in_library, is_local, created_at, updated_at, library_added_at)
             VALUES
                (1, 'demo', 'src-1', '/n/1', 'Remote Novel', 4.5, 1, 1, 100, 101, 102),
                (2, 'local', 'local-2', 'local-2', 'Local Novel', NULL, 0, 1, 200, 201, NULL);
             INSERT INTO novel_chapter_composition(novel_id, payload)
             VALUES (1, '{\"version\":1,\"updatedAt\":5,\"entries\":[]}');
             INSERT INTO novel_override(novel_id, payload)
             VALUES (1, '{\"fields\":{\"completed\":{\"value\":true,\"updatedAt\":7}}}');
             INSERT INTO chapter(id, novel_id, path, name, chapter_number, position, page, bookmark, progress, is_downloaded, content_type, stored_content_type, content_bytes, media_bytes, created_at, found_at, found_by_check, updated_at)
             VALUES (10, 1, '/c/1', 'Opening', '1', 1, '1', 1, 75, 1, 'text', 'html', 2048, 512, NULL, 0, 1, 150);
             INSERT INTO category(id, name, sort, is_system)
             VALUES (1, 'Default', 0, 1), (7, 'Favorites', 2, 0);
             INSERT INTO novel_category(id, novel_id, category_id) VALUES (3, 1, 7);
             INSERT INTO repository(id, url, name, added_at, priority, enabled)
             VALUES (4, 'https://repo.example/plugins.json', 'Main Repo', 300, 1, 1);
             INSERT INTO installed_plugin(id, name, lang, version, icon_url, source_url, source_code, installed_at, repository_url)
             VALUES ('demo', 'Demo', 'en', '1.0.0', 'https://repo.example/icon.png', 'https://repo.example/demo.js', 'module.exports={}', 400, 'https://repo.example/plugins.json');
             INSERT INTO vpn_gate_server_verdict(ip, verdict, updated_at)
             VALUES ('198.51.100.10', 'works', 500);
             INSERT INTO novel_download_goal(novel_id, kind, count, updated_at)
             VALUES (1, 'keep_ahead', 3, 600), (2, 'none', NULL, 601);",
        )
        .execute(&pool)
        .await
        .expect("seed backup tables");

        let mut tx = pool.begin().await.expect("begin");
        let snapshot = gather_backup_snapshot_in_tx(&mut tx)
            .await
            .expect("gather snapshot");
        tx.commit().await.expect("commit");

        assert_eq!(snapshot.novels.len(), 2);
        assert!(snapshot.novels[0].in_library);
        assert_eq!(snapshot.novels[0].rating, Some(4.5));
        // Non-local plugin must never report is_local = true even if integer column is 1.
        assert!(!snapshot.novels[0].is_local);
        assert_eq!(
            snapshot.novels[0].chapter_composition_payload.as_deref(),
            Some("{\"version\":1,\"updatedAt\":5,\"entries\":[]}")
        );
        assert_eq!(
            snapshot.novels[0].override_payload.as_deref(),
            Some("{\"fields\":{\"completed\":{\"value\":true,\"updatedAt\":7}}}")
        );
        assert!(!snapshot.novels[1].in_library);
        assert!(snapshot.novels[1].is_local);
        assert_eq!(snapshot.novels[1].rating, None);
        assert_eq!(snapshot.novels[1].override_payload, None);

        assert_eq!(snapshot.chapters.len(), 1);
        let ch = &snapshot.chapters[0];
        assert!(ch.bookmark);
        assert_eq!(ch.progress, 75);
        assert!(ch.is_downloaded);
        assert_eq!(ch.source_content_type, "text");
        assert_eq!(ch.stored_content_type.as_deref(), Some("html"));
        assert_eq!(ch.content_bytes, 2048);
        assert_eq!(ch.media_bytes, 512);
        assert_eq!(ch.created_at, None);
        assert!(ch.found_by_check);

        assert_eq!(snapshot.categories.len(), 2);
        assert!(snapshot.categories[0].is_system);
        assert_eq!(snapshot.categories[0].stable_id, None);
        assert!(!snapshot.categories[1].is_system);
        assert!(
            snapshot.categories[1]
                .stable_id
                .as_deref()
                .is_some_and(|id| id.starts_with("legacy-"))
        );

        assert_eq!(snapshot.novel_categories.len(), 1);
        assert_eq!(snapshot.repositories.len(), 1);
        assert!(snapshot.repositories[0].enabled);
        assert_eq!(snapshot.installed_plugins.len(), 1);
        assert_eq!(snapshot.vpn_gate_server_verdicts.len(), 1);
        assert_eq!(snapshot.download_goals.len(), 2);
        assert_eq!(snapshot.download_goals[0].count, Some(3));
        assert_eq!(snapshot.download_goals[1].count, None);
    }

    #[tokio::test]
    async fn list_cached_chapter_directories_joins_novel_and_chapter_metadata() {
        let pool = restore_pool().await;
        sqlx::raw_sql(
            "INSERT INTO novel(id, plugin_id, path, name) VALUES (1, 'source', '/book', 'Book');
             INSERT INTO chapter(id, novel_id, path, name, position, stored_content_type, content_bytes, media_bytes)
             VALUES (10, 1, '/c/1', 'Ch 1', 1, 'html', 28, 3);
             INSERT INTO work_metadata_directory_cache(chapter_id, novel_id, directory)
             VALUES (10, 1, 'contents/source/book/1');",
        )
        .execute(&pool)
        .await
        .expect("seed directory cache");

        let rows = list_cached_chapter_directories_from_pool(&pool)
            .await
            .expect("list cached chapter directories");
        assert_eq!(
            rows,
            vec![CachedChapterDirectoryDto {
                plugin_id: "source".to_string(),
                novel_path: "/book".to_string(),
                chapter_path: "/c/1".to_string(),
                directory: "contents/source/book/1".to_string(),
                stored_content_type: Some("html".to_string()),
                content_bytes: 28,
                media_bytes: 3,
            }]
        );
    }

    #[tokio::test]
    async fn restore_snapshot_clears_vpn_download_plans_and_profile_issues_and_preserves_rating() {
        let pool = restore_pool().await;
        sqlx::raw_sql(
            "INSERT INTO novel(id, plugin_id, path, name) VALUES (99, 'demo', '/old', 'Old');
             INSERT INTO chapter_download_queue(chapter_id, job_json, created_at_ms, updated_at_ms)
               VALUES (500, '{\"id\":500,\"vpnPlanId\":\"plan-1\",\"vpnRangeId\":\"range-1\"}', 1, 1);
             INSERT INTO download_cache_work(id, scope, target_ids_json, status, created_at_ms, updated_at_ms)
               VALUES ('work-1', 'all', '[]', 'queued', 1, 1);
             INSERT INTO vpn_download_plan(id, payload, revision)
               VALUES ('plan-1', '{\"id\":\"plan-1\",\"novelId\":99,\"chapterIds\":[500]}', 1);
             INSERT INTO vpn_download_profile_issue(batch_id, ip, profile_id, profile_hash, plan_id, range_id, generation, cause, recorded_at, excluded, revision)
               VALUES ('batch-1', '198.51.100.1', 'prof-1', 'hash-1', 'plan-1', 'range-1', 0, 'captcha', 10, 1, 1);",
        )
        .execute(&pool)
        .await
        .expect("seed pre-restore queue and vpn plan state");

        let manifest: BackupRestoreManifest = serde_json::from_value(serde_json::json!({
            "version": 7,
            "novels": [{
                "id": 1,
                "pluginId": "demo",
                "path": "/n/1",
                "name": "Rated Novel",
                "rating": 4.25,
                "inLibrary": true,
                "isLocal": false,
                "createdAt": 1,
                "updatedAt": 1
            }],
            "chapters": [],
            "categories": [],
            "novelCategories": [],
            "repositories": [],
            "installedPlugins": [],
            "vpnGateServerVerdicts": [],
            "downloadGoals": []
        }))
        .expect("parse restore manifest");

        let mut tx = pool.begin().await.expect("begin");
        execute_restore_snapshot(&mut tx, manifest, &BackupRestoreCache::default())
            .await
            .expect("restore");
        tx.commit().await.expect("commit");

        for table in [
            "chapter_download_queue",
            "download_cache_work",
            "vpn_download_plan",
            "vpn_download_profile_issue",
        ] {
            let count: i64 =
                sqlx::query_scalar(AssertSqlSafe(format!("SELECT COUNT(*) FROM {table}")))
                    .fetch_one(&pool)
                    .await
                    .expect("count table");
            assert_eq!(count, 0, "{table} must be cleared on portable backup restore");
        }

        let mut tx = pool.begin().await.expect("begin gather");
        let gathered = gather_backup_snapshot_in_tx(&mut tx)
            .await
            .expect("gather after restore");
        tx.commit().await.expect("commit gather");
        assert_eq!(gathered.novels.len(), 1);
        assert_eq!(gathered.novels[0].rating, Some(4.25));
    }

    #[test]
    fn backup_scan_stored_works_batches_metadata_covers_chapters_and_honors_cancellation() {
        let root = tempfile::tempdir().expect("tempdir");
        let work_dir = root.path().join("contents/source/book");
        fs::create_dir_all(work_dir.join("1")).expect("create chapter dir");
        fs::write(
            work_dir.join("novel.json"),
            br#"{"schemaVersion":1,"identity":{"pluginId":"source","novelId":"book","novelPath":"/book"},"novel":{"name":"Book","isLocal":false},"cover":{"fileName":"cover.png","contentType":"image/png"},"chapters":{"1":"Opening"}}"#,
        )
        .expect("write novel.json");
        fs::write(work_dir.join("cover.png"), [1u8, 4, 8, 0]).expect("write cover");
        fs::write(work_dir.join("1/content.html"), b"<p>Hello</p>").expect("write chapter");

        // Invalid metadata in another folder is skipped without failing the scan.
        let invalid_dir = root.path().join("contents/source/broken");
        fs::create_dir_all(&invalid_dir).expect("create invalid dir");
        fs::write(invalid_dir.join("novel.json"), b"not-json").expect("write broken");

        let flag = AtomicBool::new(false);
        let works = scan_stored_works_at(root.path(), &flag).expect("scan works");
        assert_eq!(works.len(), 1);
        let work = &works[0];
        assert_eq!(work.directory, "contents/source/book");
        assert_eq!(work.metadata.novel.name, "Book");
        assert_eq!(
            work.cover_data_url.as_deref(),
            Some("data:image/png;base64,AQQIAA==")
        );
        assert_eq!(work.chapters.len(), 1);
        assert_eq!(work.chapters[0].chapter_number, "1");
        assert_eq!(work.chapters[0].content_type, "html");
        assert!(work.chapters[0].media_complete);
        assert!(!work.fingerprint.is_empty());

        // Pre-cancelled flag stops immediately.
        let cancelled = AtomicBool::new(true);
        let err = scan_stored_works_at(root.path(), &cancelled).unwrap_err();
        assert!(err.contains("cancelled"), "unexpected error: {err}");
    }

    #[tokio::test]
    async fn streaming_export_and_import_round_trip_multi_page_library_with_storage_reconciliation() {
        let pool = restore_pool().await;
        let temp = tempdir().expect("tempdir");
        let export_temp = temp.path().join("temp");
        let storage_root = temp.path().join("storage");
        let zip_path = temp.path().join("streamed-backup.zip");

        sqlx::raw_sql(
            "INSERT INTO novel(id, plugin_id, source_novel_id, path, name, summary, author, rating, in_library, is_local, created_at, updated_at, library_added_at)
             VALUES
               (1, 'demo', 'book-1', '/n/1', 'Novel One', 'Summary', 'Author', 4.5, 1, 0, 100, 101, 102),
               (2, 'local', 'local', 'local', 'Local Book', NULL, NULL, NULL, 0, 1, 200, 201, NULL);
             INSERT INTO novel_override(novel_id, payload)
             VALUES (1, '{\"fields\":{\"completed\":{\"value\":true,\"updatedAt\":7}}}');
             INSERT INTO category(id, name, sort, is_system)
             VALUES (1, 'Default', 0, 1), (7, 'Favorites', 2, 0);
             INSERT INTO novel_category(id, novel_id, category_id) VALUES (3, 1, 7);
             INSERT INTO repository(id, url, name, added_at, priority, enabled)
             VALUES (4, 'https://repo.example/plugins.json', 'Main Repo', 300, 1, 1);
             INSERT INTO installed_plugin(id, name, lang, version, icon_url, source_url, source_code, installed_at, repository_url)
             VALUES ('demo', 'Demo', 'en', '1.0.0', 'https://repo.example/icon.png', 'https://repo.example/demo.js', 'module.exports={}', 400, 'https://repo.example/plugins.json');
             INSERT INTO vpn_gate_server_verdict(ip, verdict, updated_at)
             VALUES ('198.51.100.10', 'works', 500);
             INSERT INTO novel_download_goal(novel_id, kind, count, updated_at)
             VALUES (1, 'keep_ahead', 5, 600);",
        )
        .execute(&pool)
        .await
        .expect("seed library");

        // Insert 2,150 chapters to cross the 2,000-row streaming export page boundary.
        {
            let mut tx = pool.begin().await.expect("begin chapter seed");
            for idx in 1..=2150_i64 {
                sqlx::query(
                    "INSERT INTO chapter(id, novel_id, path, name, chapter_number, position, page, bookmark, progress, is_downloaded, content_type, stored_content_type, content_bytes, media_bytes, created_at, found_at, found_by_check, updated_at)
                     VALUES (?1, 1, ?2, ?3, ?4, ?1, '1', ?5, ?6, ?7, 'text', ?8, ?9, 0, ?10, ?11, 0, 150)",
                )
                .bind(idx)
                .bind(format!("/c/{idx}"))
                .bind(format!("Chapter {idx}"))
                .bind(idx.to_string())
                .bind(i64::from(idx == 1))
                .bind(if idx == 1 { 75 } else { 0 })
                .bind(i64::from(idx == 1))
                .bind(if idx == 1 { Some("html") } else { None })
                .bind(if idx == 1 { 256 } else { 0 })
                .bind(if idx == 1 { None } else { Some(1000 + idx) })
                .bind(if idx == 1 { 0 } else { 1000 + idx })
                .execute(&mut *tx)
                .await
                .expect("insert chapter");
            }
            tx.commit().await.expect("commit chapters");
        }

        let input_settings = vec![
            BackupSettingDto {
                key: "reader-settings".to_string(),
                value: r#"{"fontSize":18}"#.to_string(),
            },
            BackupSettingDto {
                key: "norea-content-device-token".to_string(),
                value: "secret-must-be-filtered".to_string(),
            },
        ];

        export_backup_to_path(
            &pool,
            &export_temp,
            zip_path.to_str().unwrap(),
            &input_settings,
            1_700_000_123,
        )
        .await
        .expect("stream export backup");

        // Verify exported zip contains valid version-7 JSON with filtered settings and all 2,150 chapters.
        let unpacked = unpack_backup_path(zip_path.to_string_lossy().into_owned())
            .expect("unpack streamed backup");
        let parsed_val: serde_json::Value =
            serde_json::from_str(&unpacked.manifest_json).expect("parse streamed manifest JSON");
        assert_eq!(parsed_val["version"], 7);
        assert_eq!(parsed_val["exportedAt"], 1_700_000_123);
        assert_eq!(parsed_val["chapters"].as_array().unwrap().len(), 2150);
        assert_eq!(parsed_val["chapters"][0]["sourceContentType"], "text");
        assert_eq!(parsed_val["chapters"][0]["contentType"], "html");
        assert!(parsed_val["chapters"][0]["content"].is_null());
        assert_eq!(
            parsed_val["settings"],
            serde_json::json!([{ "key": "reader-settings", "value": r#"{"fontSize":18}"# }])
        );
        // Legacy override field `completed` was normalized to `status`.
        assert_eq!(
            parsed_val["novels"][0]["override"]["fields"]["status"]["value"],
            "Completed"
        );

        // Prepare stored files on disk for novel 1 / chapter 1 so native import reconciles downloads.
        let work_dir = storage_root.join("contents/demo/book-1");
        fs::create_dir_all(work_dir.join("1")).expect("create chapter dir");
        fs::write(
            work_dir.join("novel.json"),
            br#"{"schemaVersion":1,"identity":{"pluginId":"demo","novelId":"book-1","novelPath":"/n/1"},"novel":{"name":"Current Disk Title","isLocal":false},"cover":null,"chapters":{"1":"Chapter 1 Disk"}}"#,
        )
        .expect("write novel.json");
        fs::write(work_dir.join("1/content.html"), b"<p>Stored body</p>").expect("write body");

        // Restore into a fresh database via the native streaming import path.
        let restored_pool = restore_pool().await;
        let restored_settings = import_backup_from_path_internal(
            &restored_pool,
            Some(&storage_root),
            &export_temp,
            zip_path.to_string_lossy().into_owned(),
            Arc::new(AtomicBool::new(false)),
        )
        .await
        .expect("stream import backup");

        assert_eq!(
            restored_settings,
            vec![BackupSettingDto {
                key: "reader-settings".to_string(),
                value: r#"{"fontSize":18}"#.to_string(),
            }]
        );
        let chapter_count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM chapter")
            .fetch_one(&restored_pool)
            .await
            .expect("count chapters");
        assert_eq!(chapter_count, 2150);
        let ch1: (String, i64, i64, i64, Option<String>) = sqlx::query_as(
            "SELECT name, bookmark, progress, is_downloaded, stored_content_type FROM chapter WHERE id = 1",
        )
        .fetch_one(&restored_pool)
        .await
        .expect("read ch1");
        assert_eq!(ch1, ("Chapter 1 Disk".to_string(), 1, 75, 1, Some("html".to_string())));
        let ch2_downloaded: i64 =
            sqlx::query_scalar("SELECT is_downloaded FROM chapter WHERE id = 2")
                .fetch_one(&restored_pool)
                .await
                .expect("read ch2");
        assert_eq!(ch2_downloaded, 0);
        let novel_name: String = sqlx::query_scalar("SELECT name FROM novel WHERE id = 1")
            .fetch_one(&restored_pool)
            .await
            .expect("read novel");
        assert_eq!(novel_name, "Current Disk Title");
        let paused: (i64, i64) =
            sqlx::query_as("SELECT paused, restored FROM user_state_restore_state WHERE id = 1")
                .fetch_one(&restored_pool)
                .await
                .expect("read restore fence");
        assert_eq!(paused, (1, 1));
        assert_eq!(
            sqlx::query_scalar::<_, String>(
                "SELECT directory FROM work_metadata_directory_cache WHERE chapter_id = 1"
            )
            .fetch_one(&restored_pool)
            .await
            .expect("read directory cache"),
            "contents/demo/book-1/1"
        );
    }

    #[tokio::test]
    async fn streaming_auto_backup_publishes_atomically_and_prunes_old_files() {
        let pool = restore_pool().await;
        sqlx::query("INSERT INTO novel(id, plugin_id, path, name) VALUES (1, 'demo', '/n/1', 'Novel')")
            .execute(&pool)
            .await
            .expect("seed novel");
        let dir = tempdir().expect("tempdir");
        let backups = dir.path().join("backups");
        fs::create_dir_all(&backups).expect("create backups");
        for name in [
            "norea-auto-backup-20261101000000.zip",
            "norea-auto-backup-20261102000000.zip",
            "norea-backup-20261001000000.zip",
        ] {
            fs::write(backups.join(name), b"keep").expect("seed old");
        }

        let pruned = publish_auto_backup_streamed(
            &pool,
            &backups,
            &[BackupSettingDto {
                key: "reader-settings".to_string(),
                value: "{}".to_string(),
            }],
            "norea-auto-backup-20261103000000.zip",
            2,
            1_700_000_000,
        )
        .await
        .expect("stream auto backup");
        assert_eq!(pruned, ["norea-auto-backup-20261101000000.zip"]);
        let unpacked = unpack_backup_path(
            backups
                .join("norea-auto-backup-20261103000000.zip")
                .to_string_lossy()
                .into_owned(),
        )
        .expect("unpack auto backup");
        let val: serde_json::Value =
            serde_json::from_str(&unpacked.manifest_json).expect("parse auto manifest");
        assert_eq!(val["version"], 7);
        assert_eq!(val["novels"].as_array().unwrap().len(), 1);
    }

    #[tokio::test]
    async fn streaming_import_rejects_malformed_or_cancelled_archive_without_mutating_db() {
        let pool = restore_pool().await;
        sqlx::query("INSERT INTO novel(id, plugin_id, path, name) VALUES (99, 'demo', '/keep', 'Keep')")
            .execute(&pool)
            .await
            .expect("seed existing novel");
        let dir = tempdir().expect("tempdir");
        let bad_zip = dir.path().join("bad.zip");
        // Missing exportedAt
        write_backup_zip(
            r#"{"version":7,"novels":[],"chapters":[],"categories":[],"novelCategories":[],"repositories":[],"installedPlugins":[],"settings":[],"vpnGateServerVerdicts":[],"downloadGoals":[]}"#,
            bad_zip.to_str().unwrap(),
        )
        .expect("write bad zip");

        let err = import_backup_from_path_internal(
            &pool,
            None,
            &dir.path().join("tmp"),
            bad_zip.to_string_lossy().into_owned(),
            Arc::new(AtomicBool::new(false)),
        )
        .await
        .unwrap_err();
        assert!(err.contains("exportedAt"), "{err}");

        // Pre-cancelled import leaves DB untouched.
        let cancel_err = import_backup_from_path_internal(
            &pool,
            None,
            &dir.path().join("tmp"),
            bad_zip.to_string_lossy().into_owned(),
            Arc::new(AtomicBool::new(true)),
        )
        .await
        .unwrap_err();
        assert!(cancel_err.contains("cancelled"), "{cancel_err}");

        // Existing novel must remain intact.
        let kept: String = sqlx::query_scalar("SELECT name FROM novel WHERE id = 99")
            .fetch_one(&pool)
            .await
            .expect("read kept novel");
        assert_eq!(kept, "Keep");
    }

}
