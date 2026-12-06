use std::{
    fs::{self, File, OpenOptions},
    io::{Read, Write},
    path::{Path, PathBuf},
    time::{SystemTime, UNIX_EPOCH},
};

#[cfg(not(target_os = "android"))]
use std::{
    collections::HashMap,
    sync::Mutex,
    time::{Duration, Instant},
};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
#[cfg(not(target_os = "android"))]
use tauri::Emitter;
use tauri::{AppHandle, Manager, State};
#[cfg(not(target_os = "android"))]
use tauri_plugin_opener::OpenerExt;

use crate::native_stream::{self, NativeStreamState};

const BYTES_PER_MIB: u64 = 1024 * 1024;
const MAX_UPDATE_BYTES: u64 = 512 * BYTES_PER_MIB;
const MAX_UPDATE_ZIP_ENTRIES: usize = 10_000;
const MAX_UPDATE_ZIP_ENTRY_BYTES: u64 = 256 * BYTES_PER_MIB;
const MAX_UPDATE_ZIP_TOTAL_UNCOMPRESSED_BYTES: u64 = 2 * 1024 * BYTES_PER_MIB;
const MAX_UPDATE_ZIP_COMPRESSION_RATIO: u64 = 100;
const UPDATE_DOWNLOAD_DIR: &str = "Norea Updates";
const STAGED_DEV_UPDATE_DIR: &str = "staged-dev";
const STAGED_DEV_MANIFEST_FILE: &str = "staged.json";
const UPDATE_HANDLE_DOMAIN: &str = "update";
#[cfg(not(target_os = "android"))]
const DEV_UPDATE_DOWNLOAD_PROGRESS_EVENT: &str = "dev-update-download-progress";
#[cfg(not(target_os = "android"))]
const DEV_UPDATE_PROGRESS_EMIT_INTERVAL: Duration = Duration::from_millis(150);

#[derive(Default)]
pub struct DevUpdateDownloadState {
    #[cfg(not(target_os = "android"))]
    active: Mutex<HashMap<String, tokio::sync::watch::Sender<bool>>>,
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct StagedDevUpdateMetadata {
    pub asset_name: String,
    pub display_name: String,
    pub download_file_name: String,
    pub sha256: String,
    pub size: u64,
    pub run_id: Option<String>,
    pub run_attempt: Option<String>,
    pub head_sha: Option<String>,
    pub remote_time: Option<String>,
    pub downloaded_at: u64,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct StagedDevUpdateInfo {
    #[serde(flatten)]
    pub metadata: StagedDevUpdateMetadata,
    pub installer_path: String,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct StagedDevUpdateRecord {
    metadata: StagedDevUpdateMetadata,
    installer_file_name: String,
    installer_size: u64,
    installer_sha256: String,
}

#[cfg(not(target_os = "android"))]
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct DevUpdateDownloadProgressEvent {
    task_id: String,
    received_bytes: u64,
    total_bytes: u64,
}

#[derive(Debug, Clone, Copy)]
struct UpdateZipLimits {
    max_entries: usize,
    max_entry_bytes: u64,
    max_total_uncompressed_bytes: u64,
    max_compression_ratio: u64,
}

impl UpdateZipLimits {
    const DEFAULT: Self = Self {
        max_entries: MAX_UPDATE_ZIP_ENTRIES,
        max_entry_bytes: MAX_UPDATE_ZIP_ENTRY_BYTES,
        max_total_uncompressed_bytes: MAX_UPDATE_ZIP_TOTAL_UNCOMPRESSED_BYTES,
        max_compression_ratio: MAX_UPDATE_ZIP_COMPRESSION_RATIO,
    };
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BuildInfo {
    app_version: String,
    build_channel: Option<&'static str>,
    build_time: Option<&'static str>,
    build_version: Option<&'static str>,
    git_sha: Option<&'static str>,
    github_run_attempt: Option<&'static str>,
    github_run_id: Option<&'static str>,
    platform: String,
    target_arch: &'static str,
    target_family: &'static str,
    target_os: &'static str,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateInstallMetadata {
    size: u64,
    sha256: String,
    signature: Option<String>,
    signing_key_id: Option<String>,
}

#[tauri::command]
pub fn get_build_info(app: AppHandle) -> BuildInfo {
    BuildInfo {
        app_version: app.package_info().version.to_string(),
        build_channel: empty_to_none(option_env!("NOREA_BUILD_CHANNEL")),
        build_time: empty_to_none(option_env!("NOREA_BUILD_TIME")),
        build_version: empty_to_none(option_env!("NOREA_BUILD_VERSION")),
        git_sha: empty_to_none(option_env!("NOREA_GIT_SHA"))
            .or_else(|| empty_to_none(option_env!("NOREA_LOCAL_GIT_SHA"))),
        github_run_attempt: empty_to_none(option_env!("NOREA_GITHUB_RUN_ATTEMPT")),
        github_run_id: empty_to_none(option_env!("NOREA_GITHUB_RUN_ID")),
        platform: current_platform(),
        target_arch: std::env::consts::ARCH,
        target_family: std::env::consts::FAMILY,
        target_os: std::env::consts::OS,
    }
}

#[tauri::command]
pub async fn download_and_open_update(
    app: AppHandle,
    url: String,
    file_name: String,
    metadata: UpdateInstallMetadata,
) -> Result<String, String> {
    ensure_supported_update_platform()?;
    if !is_allowed_update_url(&url) {
        return Err("unsupported update host".to_string());
    }

    let updates_dir = update_download_dir(&app)?;
    fs::create_dir_all(&updates_dir)
        .map_err(|err| format!("update directory unavailable: {err}"))?;
    let temp_path = download_update_to_temp_file(&url, &updates_dir, &file_name, &metadata).await?;
    let result = save_and_open_update_file(app, &file_name, &temp_path, &metadata);
    let _ = fs::remove_file(temp_path);
    result
}

#[cfg(not(target_os = "android"))]
async fn download_update_to_temp_file(
    url: &str,
    updates_dir: &Path,
    file_name: &str,
    metadata: &UpdateInstallMetadata,
) -> Result<PathBuf, String> {
    validate_update_metadata(metadata)?;
    let mut network = crate::network::subscribe();
    crate::network::require_online()?;
    let request = reqwest::Client::new()
        .get(url)
        .header(reqwest::header::USER_AGENT, "Norea")
        .send();
    let response = tokio::select! {
        biased;
        _ = network.changed() => return Err("Internet connection changed; retry the download".to_string()),
        result = request => result.map_err(|err| format!("download request failed: {err}"))?,
    };

    if !response.status().is_success() {
        return Err(format!(
            "download failed with HTTP {}",
            response.status().as_u16()
        ));
    }

    if let Some(content_length) = response.content_length() {
        validate_update_size(content_length)?;
        validate_expected_size(content_length, metadata.size)?;
    }

    let (mut temp_file, temp_path) = create_temp_download_file(updates_dir, file_name)?;
    let result = tokio::select! {
        biased;
        _ = network.changed() => Err("Internet connection changed; retry the download".to_string()),
        result = stream_response_to_file(response, &mut temp_file, metadata) => result,
    };
    match result {
        Ok(()) => Ok(temp_path),
        Err(err) => {
            let _ = fs::remove_file(&temp_path);
            Err(err)
        }
    }
}

#[cfg(target_os = "android")]
async fn download_update_to_temp_file(
    _url: &str,
    _updates_dir: &Path,
    _file_name: &str,
    _metadata: &UpdateInstallMetadata,
) -> Result<PathBuf, String> {
    Err("native update downloads are disabled on Android".to_string())
}

#[tauri::command]
pub fn open_downloaded_update_handle(
    app: AppHandle,
    state: State<'_, NativeStreamState>,
    handle: String,
    file_name: String,
    metadata: UpdateInstallMetadata,
) -> Result<String, String> {
    ensure_supported_update_platform()?;
    let source_path =
        native_stream::take_finished_path(&app, &state, &handle, Some(UPDATE_HANDLE_DOMAIN))?;
    let result = save_and_open_update_file(app, &file_name, &source_path, &metadata);
    let _ = fs::remove_file(source_path);
    result
}

#[tauri::command]
pub async fn download_and_stage_dev_update(
    app: AppHandle,
    download_state: State<'_, DevUpdateDownloadState>,
    task_id: String,
    url: String,
    file_name: String,
    metadata: UpdateInstallMetadata,
    staged_metadata: StagedDevUpdateMetadata,
) -> Result<StagedDevUpdateInfo, String> {
    ensure_supported_update_platform()?;
    if !is_allowed_update_url(&url) {
        return Err("unsupported update host".to_string());
    }

    let staged_dir = staged_dev_update_dir(&app)?;
    fs::create_dir_all(&staged_dir)
        .map_err(|err| format!("update directory unavailable: {err}"))?;
    let temp_path = download_staged_dev_update_to_temp_file(
        &app,
        &download_state,
        &task_id,
        &url,
        &staged_dir,
        &file_name,
        &metadata,
    )
    .await?;
    let result = stage_dev_update_file_in_dir(
        &staged_dir,
        &file_name,
        &temp_path,
        &metadata,
        &staged_metadata,
        std::env::consts::OS,
        std::env::consts::ARCH,
    );
    let _ = fs::remove_file(temp_path);
    result
}

#[tauri::command]
pub fn cancel_dev_update_download(
    download_state: State<'_, DevUpdateDownloadState>,
    task_id: String,
) -> Result<(), String> {
    #[cfg(not(target_os = "android"))]
    {
        if let Ok(active) = download_state.active.lock() {
            if let Some(cancel_tx) = active.get(&task_id) {
                let _ = cancel_tx.send(true);
            }
        }
    }
    #[cfg(target_os = "android")]
    {
        let _ = (download_state, task_id);
    }
    Ok(())
}

#[tauri::command]
pub fn stage_downloaded_dev_update_handle(
    app: AppHandle,
    state: State<'_, NativeStreamState>,
    handle: String,
    file_name: String,
    metadata: UpdateInstallMetadata,
    staged_metadata: StagedDevUpdateMetadata,
) -> Result<StagedDevUpdateInfo, String> {
    ensure_supported_update_platform()?;
    let source_path =
        native_stream::take_finished_path(&app, &state, &handle, Some(UPDATE_HANDLE_DOMAIN))?;
    let staged_dir = staged_dev_update_dir(&app)?;
    let result = stage_dev_update_file_in_dir(
        &staged_dir,
        &file_name,
        &source_path,
        &metadata,
        &staged_metadata,
        std::env::consts::OS,
        std::env::consts::ARCH,
    );
    let _ = fs::remove_file(source_path);
    result
}

#[tauri::command]
pub fn get_staged_dev_update(app: AppHandle) -> Result<Option<StagedDevUpdateInfo>, String> {
    let staged_dir = staged_dev_update_dir(&app)?;
    read_staged_dev_update_in_dir(&staged_dir).map(|entry| {
        entry.map(|(record, installer_path)| StagedDevUpdateInfo {
            metadata: record.metadata,
            installer_path: installer_path.to_string_lossy().to_string(),
        })
    })
}

#[tauri::command]
pub fn install_staged_dev_update(app: AppHandle) -> Result<String, String> {
    ensure_supported_update_platform()?;
    let staged_dir = staged_dev_update_dir(&app)?;
    let Some((record, installer_path)) = read_staged_dev_update_in_dir(&staged_dir)? else {
        return Err("No downloaded dev update is ready to install.".to_string());
    };
    let installer_metadata = UpdateInstallMetadata {
        size: record.installer_size,
        sha256: record.installer_sha256.clone(),
        signature: None,
        signing_key_id: None,
    };
    if let Err(err) = verify_update_file(&installer_path, &installer_metadata) {
        let _ = clear_staged_dev_update_dir(&staged_dir);
        return Err(err);
    }
    open_installer(&app, &installer_path)?;
    Ok(installer_path.to_string_lossy().to_string())
}

#[tauri::command]
pub fn clear_staged_dev_update(app: AppHandle) -> Result<(), String> {
    let staged_dir = staged_dev_update_dir(&app)?;
    clear_staged_dev_update_dir(&staged_dir)
}

#[cfg(not(target_os = "android"))]
struct ActiveDevUpdateDownloadGuard<'a> {
    state: &'a DevUpdateDownloadState,
    task_id: String,
}

#[cfg(not(target_os = "android"))]
impl Drop for ActiveDevUpdateDownloadGuard<'_> {
    fn drop(&mut self) {
        if let Ok(mut active) = self.state.active.lock() {
            active.remove(&self.task_id);
        }
    }
}

#[cfg(not(target_os = "android"))]
async fn download_staged_dev_update_to_temp_file(
    app: &AppHandle,
    download_state: &DevUpdateDownloadState,
    task_id: &str,
    url: &str,
    staged_dir: &Path,
    file_name: &str,
    metadata: &UpdateInstallMetadata,
) -> Result<PathBuf, String> {
    validate_update_metadata(metadata)?;
    let (cancel_tx, mut cancel_rx) = tokio::sync::watch::channel(false);
    {
        let mut active = download_state
            .active
            .lock()
            .map_err(|_| "dev update download state unavailable".to_string())?;
        if let Some(previous) = active.insert(task_id.to_string(), cancel_tx) {
            let _ = previous.send(true);
        }
    }
    let _guard = ActiveDevUpdateDownloadGuard {
        state: download_state,
        task_id: task_id.to_string(),
    };

    let mut network = crate::network::subscribe();
    crate::network::require_online()?;
    let request = reqwest::Client::new()
        .get(url)
        .header(reqwest::header::USER_AGENT, "Norea")
        .send();
    let response = tokio::select! {
        biased;
        _ = cancel_rx.changed() => return Err("Download was cancelled.".to_string()),
        _ = network.changed() => return Err("Internet connection changed; retry the download".to_string()),
        result = request => result.map_err(|err| format!("download request failed: {err}"))?,
    };

    if !response.status().is_success() {
        return Err(format!(
            "download failed with HTTP {}",
            response.status().as_u16()
        ));
    }

    if let Some(content_length) = response.content_length() {
        validate_update_size(content_length)?;
        validate_expected_size(content_length, metadata.size)?;
    }

    let (mut temp_file, temp_path) = create_temp_download_file(staged_dir, file_name)?;
    let result = tokio::select! {
        biased;
        _ = cancel_rx.changed() => Err("Download was cancelled.".to_string()),
        _ = network.changed() => Err("Internet connection changed; retry the download".to_string()),
        result = stream_response_to_file_with_progress(
            app,
            task_id,
            response,
            &mut temp_file,
            metadata,
        ) => result,
    };
    match result {
        Ok(()) => Ok(temp_path),
        Err(err) => {
            let _ = fs::remove_file(&temp_path);
            Err(err)
        }
    }
}

#[cfg(target_os = "android")]
async fn download_staged_dev_update_to_temp_file(
    _app: &AppHandle,
    _download_state: &DevUpdateDownloadState,
    _task_id: &str,
    _url: &str,
    _staged_dir: &Path,
    _file_name: &str,
    _metadata: &UpdateInstallMetadata,
) -> Result<PathBuf, String> {
    Err("native update downloads are disabled on Android".to_string())
}

fn staged_dev_update_dir(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(update_download_dir(app)?.join(STAGED_DEV_UPDATE_DIR))
}

fn stage_dev_update_file_in_dir(
    staged_dir: &Path,
    file_name: &str,
    source_path: &Path,
    metadata: &UpdateInstallMetadata,
    staged_metadata: &StagedDevUpdateMetadata,
    target_os: &str,
    target_arch: &str,
) -> Result<StagedDevUpdateInfo, String> {
    verify_update_file(source_path, metadata)?;
    let normalized_sha = normalize_sha256(&metadata.sha256)?;
    let staged_sha = normalize_sha256(&staged_metadata.sha256)?;
    if staged_sha != normalized_sha {
        return Err("staged update SHA-256 does not match metadata".to_string());
    }
    validate_expected_size(staged_metadata.size, metadata.size)?;
    fs::create_dir_all(staged_dir)
        .map_err(|err| format!("update directory unavailable: {err}"))?;

    let prefix = &normalized_sha[..12];
    let archive_file_name = format!("{prefix}-{}", sanitize_file_name(file_name));
    let (mut archive_temp_file, archive_temp_path) =
        create_temp_download_file(staged_dir, &archive_file_name)?;
    let mut source =
        File::open(source_path).map_err(|err| format!("update source open failed: {err}"))?;
    let copy_result = copy_with_limit(&mut source, &mut archive_temp_file, MAX_UPDATE_BYTES)
        .and_then(|copied| validate_expected_size(copied, metadata.size));
    drop(archive_temp_file);
    if let Err(err) = copy_result {
        let _ = fs::remove_file(&archive_temp_path);
        return Err(err);
    }

    let archive_path = staged_dir.join(&archive_file_name);
    if let Err(err) = replace_file(&archive_temp_path, &archive_path) {
        let _ = fs::remove_file(&archive_temp_path);
        return Err(err);
    }

    let is_archive = is_zip_archive_file(&archive_path)?;
    let (installer_file_name, installer_path, installer_size, installer_sha256) =
        if installer_priority_for(target_os, target_arch, file_name).is_some() || !is_archive {
            (
                archive_file_name,
                archive_path,
                metadata.size,
                normalized_sha.clone(),
            )
        } else {
            let extract_dir = create_temp_extract_dir(staged_dir, prefix)?;
            let extracted = extract_installer_from_zip_for_platform_with_limits(
                &archive_path,
                &extract_dir,
                UpdateZipLimits::DEFAULT,
                target_os,
                target_arch,
            );
            let _ = fs::remove_file(&archive_path);
            let extracted_path = match extracted {
                Ok(path) => path,
                Err(err) => {
                    let _ = fs::remove_dir_all(&extract_dir);
                    return Err(err);
                }
            };
            let extracted_name = extracted_path
                .file_name()
                .and_then(|name| name.to_str())
                .map(sanitize_file_name)
                .ok_or_else(|| "extracted installer name is invalid".to_string())?;
            let final_name = format!("{prefix}-{extracted_name}");
            let final_path = staged_dir.join(&final_name);
            let replace_res = replace_file(&extracted_path, &final_path);
            let _ = fs::remove_dir_all(&extract_dir);
            replace_res?;
            let (size, sha256) = compute_update_file_digest(&final_path)?;
            (final_name, final_path, size, sha256)
        };

    let mut normalized_metadata = staged_metadata.clone();
    normalized_metadata.sha256 = normalized_sha;

    let record = StagedDevUpdateRecord {
        metadata: normalized_metadata.clone(),
        installer_file_name: installer_file_name.clone(),
        installer_size,
        installer_sha256,
    };
    let manifest_bytes = serde_json::to_vec(&record)
        .map_err(|err| format!("staged update metadata encode failed: {err}"))?;
    let (mut manifest_temp_file, manifest_temp_path) =
        create_temp_download_file(staged_dir, STAGED_DEV_MANIFEST_FILE)?;
    let write_res = manifest_temp_file
        .write_all(&manifest_bytes)
        .and_then(|()| manifest_temp_file.flush())
        .map_err(|err| format!("staged update metadata save failed: {err}"));
    drop(manifest_temp_file);
    if let Err(err) = write_res {
        let _ = fs::remove_file(&manifest_temp_path);
        return Err(err);
    }
    let manifest_path = staged_dir.join(STAGED_DEV_MANIFEST_FILE);
    if let Err(err) = replace_file(&manifest_temp_path, &manifest_path) {
        let _ = fs::remove_file(&manifest_temp_path);
        return Err(err);
    }

    cleanup_superseded_staged_files(staged_dir, &installer_file_name);

    Ok(StagedDevUpdateInfo {
        metadata: normalized_metadata,
        installer_path: installer_path.to_string_lossy().to_string(),
    })
}

fn read_staged_dev_update_in_dir(
    staged_dir: &Path,
) -> Result<Option<(StagedDevUpdateRecord, PathBuf)>, String> {
    let manifest_path = staged_dir.join(STAGED_DEV_MANIFEST_FILE);
    let raw = match fs::read_to_string(&manifest_path) {
        Ok(content) => content,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(err) => return Err(format!("staged update metadata read failed: {err}")),
    };
    let Ok(record) = serde_json::from_str::<StagedDevUpdateRecord>(&raw) else {
        let _ = fs::remove_file(&manifest_path);
        return Ok(None);
    };
    if record.installer_file_name.is_empty()
        || record.installer_file_name == STAGED_DEV_MANIFEST_FILE
        || sanitize_file_name(&record.installer_file_name) != record.installer_file_name
        || validate_update_size(record.installer_size).is_err()
        || normalize_sha256(&record.installer_sha256).is_err()
    {
        let _ = fs::remove_file(&manifest_path);
        return Ok(None);
    }
    let installer_path = staged_dir.join(&record.installer_file_name);
    let Ok(file_meta) = fs::metadata(&installer_path) else {
        let _ = fs::remove_file(&manifest_path);
        return Ok(None);
    };
    if !file_meta.is_file() || file_meta.len() != record.installer_size {
        let _ = fs::remove_file(&manifest_path);
        return Ok(None);
    }
    Ok(Some((record, installer_path)))
}

fn clear_staged_dev_update_dir(staged_dir: &Path) -> Result<(), String> {
    match fs::remove_dir_all(staged_dir) {
        Ok(()) => Ok(()),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(err) => Err(format!("staged update cleanup failed: {err}")),
    }
}

fn cleanup_superseded_staged_files(staged_dir: &Path, active_installer_file_name: &str) {
    let Ok(entries) = fs::read_dir(staged_dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let Some(name) = path.file_name().and_then(|value| value.to_str()) else {
            continue;
        };
        if name == STAGED_DEV_MANIFEST_FILE
            || name == active_installer_file_name
            || name.ends_with(".tmp")
        {
            continue;
        }
        if path.is_dir() {
            let _ = fs::remove_dir_all(&path);
        } else {
            let _ = fs::remove_file(&path);
        }
    }
}

fn replace_file(source: &Path, target: &Path) -> Result<(), String> {
    match fs::rename(source, target) {
        Ok(()) => Ok(()),
        Err(first_err) => {
            if target.exists() {
                fs::remove_file(target)
                    .map_err(|err| format!("staged update replace remove failed: {err}"))?;
                fs::rename(source, target)
                    .map_err(|err| format!("staged update replace rename failed: {err}"))
            } else {
                Err(format!("staged update rename failed: {first_err}"))
            }
        }
    }
}

fn create_temp_extract_dir(staged_dir: &Path, prefix: &str) -> Result<PathBuf, String> {
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|err| format!("extract temp clock failed: {err}"))?
        .as_nanos();
    let pid = std::process::id();
    for attempt in 0..16 {
        let path = staged_dir.join(format!("extract-{prefix}.{pid}.{now}.{attempt}.tmp"));
        match fs::create_dir(&path) {
            Ok(()) => return Ok(path),
            Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(err) => return Err(format!("extract temp dir create failed: {err}")),
        }
    }
    Err("extract temp dir create failed: no unique directory name available".to_string())
}

fn save_and_open_update_file(
    app: AppHandle,
    file_name: &str,
    source_path: &Path,
    metadata: &UpdateInstallMetadata,
) -> Result<String, String> {
    verify_update_file(source_path, metadata)?;
    let updates_dir = update_download_dir(&app)?;
    fs::create_dir_all(&updates_dir)
        .map_err(|err| format!("update directory unavailable: {err}"))?;

    let archive_path = updates_dir.join(sanitize_file_name(file_name));
    copy_file_with_limit(source_path, &archive_path, metadata.size)?;
    open_update_artifact(&app, file_name, &archive_path, &updates_dir)
}

fn open_update_artifact(
    app: &AppHandle,
    file_name: &str,
    archive_path: &Path,
    updates_dir: &Path,
) -> Result<String, String> {
    let is_archive = is_zip_archive_file(archive_path)?;
    let installer_path = if is_installer_file_name(file_name) {
        archive_path.to_path_buf()
    } else if is_archive {
        extract_installer_from_zip(&archive_path, &updates_dir)?
    } else {
        archive_path.to_path_buf()
    };

    open_installer(app, &installer_path)?;

    Ok(installer_path.to_string_lossy().to_string())
}

fn update_download_dir(app: &AppHandle) -> Result<PathBuf, String> {
    #[cfg(target_os = "android")]
    {
        Ok(app
            .path()
            .app_cache_dir()
            .map_err(|err| format!("app cache directory unavailable: {err}"))?
            .join(UPDATE_DOWNLOAD_DIR))
    }

    #[cfg(not(target_os = "android"))]
    {
        Ok(app
            .path()
            .download_dir()
            .map_err(|err| format!("downloads directory unavailable: {err}"))?
            .join(UPDATE_DOWNLOAD_DIR))
    }
}

#[cfg(not(target_os = "android"))]
fn open_installer(app: &AppHandle, installer_path: &Path) -> Result<(), String> {
    app.opener()
        .open_path(installer_path.to_string_lossy().to_string(), None::<&str>)
        .map_err(|err| format!("installer open failed: {err}"))
}

#[cfg(target_os = "android")]
fn open_installer(_app: &AppHandle, installer_path: &Path) -> Result<(), String> {
    let (size, sha256) = compute_update_file_digest(installer_path)?;
    crate::android_content_io::install_update_apk(installer_path, size, &sha256)
}

fn compute_update_file_digest(path: &Path) -> Result<(u64, String), String> {
    let file_size = fs::metadata(path)
        .map_err(|err| format!("installer metadata read failed: {err}"))?
        .len();
    validate_update_size(file_size)?;

    let mut file = File::open(path).map_err(|err| format!("installer open failed: {err}"))?;
    let mut hasher = Sha256::new();
    let mut total = 0u64;
    let mut buffer = [0u8; 64 * 1024];
    loop {
        let read = file
            .read(&mut buffer)
            .map_err(|err| format!("installer read failed: {err}"))?;
        if read == 0 {
            break;
        }
        let read_u64 =
            u64::try_from(read).map_err(|_| "installer read size overflow".to_string())?;
        total = total
            .checked_add(read_u64)
            .ok_or_else(|| "installer size overflow".to_string())?;
        validate_update_size(total)?;
        hasher.update(&buffer[..read]);
    }
    validate_expected_size(total, file_size)?;
    let sha256 = hasher
        .finalize()
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect::<String>();
    Ok((total, sha256))
}

fn empty_to_none(value: Option<&'static str>) -> Option<&'static str> {
    value.and_then(|item| {
        let trimmed = item.trim();
        if trimmed.is_empty() {
            None
        } else {
            Some(trimmed)
        }
    })
}

fn current_platform() -> String {
    let os = std::env::consts::OS;
    let arch = match std::env::consts::ARCH {
        "x86_64" => "x64",
        "aarch64" => "arm64",
        other => other,
    };

    if os == "android" {
        return match std::env::consts::ARCH {
            "aarch64" => "android-arm64".to_string(),
            "x86_64" => "android-x86_64".to_string(),
            other => format!("android-{other}"),
        };
    }

    format!("{os}-{arch}")
}

fn ensure_supported_update_platform() -> Result<(), String> {
    match std::env::consts::OS {
        "windows" | "android" => Ok(()),
        os => Err(format!("updates are unavailable on {os}")),
    }
}

fn is_allowed_update_url(url: &str) -> bool {
    let Ok(parsed) = reqwest::Url::parse(url) else {
        return false;
    };
    if parsed.scheme() != "https"
        || !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.fragment().is_some()
    {
        return false;
    }

    match parsed.host_str() {
        Some("github.com") => parsed.path().starts_with("/tinywind/norea/"),
        Some("api.github.com") => parsed.path().starts_with("/repos/tinywind/norea/"),
        _ => false,
    }
}

fn sanitize_file_name(file_name: &str) -> String {
    let sanitized: String = file_name
        .chars()
        .map(|character| match character {
            '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|' => '-',
            item if item.is_control() => '-',
            item => item,
        })
        .collect();
    let trimmed = sanitized.trim_matches(['.', ' ', '-']);

    if trimmed.is_empty() {
        "norea-update".to_string()
    } else {
        trimmed.to_string()
    }
}

fn is_zip_archive_file(path: &Path) -> Result<bool, String> {
    let mut file = File::open(path).map_err(|err| format!("artifact open failed: {err}"))?;
    let mut header = [0u8; 4];
    let read = file
        .read(&mut header)
        .map_err(|err| format!("artifact header read failed: {err}"))?;
    Ok(is_zip_archive_header(&header[..read]))
}

fn is_zip_archive_header(bytes: &[u8]) -> bool {
    bytes.starts_with(b"PK\x03\x04")
        || bytes.starts_with(b"PK\x05\x06")
        || bytes.starts_with(b"PK\x07\x08")
}

fn is_installer_file_name(file_name: &str) -> bool {
    installer_priority(file_name).is_some()
}

fn extract_installer_from_zip(zip_path: &Path, updates_dir: &Path) -> Result<PathBuf, String> {
    extract_installer_from_zip_for_platform_with_limits(
        zip_path,
        updates_dir,
        UpdateZipLimits::DEFAULT,
        std::env::consts::OS,
        std::env::consts::ARCH,
    )
}

fn extract_installer_from_zip_for_platform_with_limits(
    zip_path: &Path,
    updates_dir: &Path,
    limits: UpdateZipLimits,
    target_os: &str,
    target_arch: &str,
) -> Result<PathBuf, String> {
    let zip_file = File::open(zip_path).map_err(|err| format!("artifact open failed: {err}"))?;
    let mut archive =
        zip::ZipArchive::new(zip_file).map_err(|err| format!("artifact unzip failed: {err}"))?;

    if archive.len() > limits.max_entries {
        return Err(format!(
            "artifact has {} entries, which exceeds the {} entry limit",
            archive.len(),
            limits.max_entries
        ));
    }

    let mut selected_index: Option<(usize, u8)> = None;
    let mut total_uncompressed = 0u64;
    for index in 0..archive.len() {
        let entry = archive
            .by_index(index)
            .map_err(|err| format!("artifact entry read failed: {err}"))?;
        validate_zip_entry_metadata(&entry, limits)?;
        total_uncompressed = add_update_zip_total(total_uncompressed, entry.size(), limits)?;
        let name = entry
            .name()
            .map_err(|err| format!("artifact entry name decode failed: {err}"))?;
        if entry.is_dir() {
            normalize_safe_zip_entry_path(&name)?;
            continue;
        }
        let entry_name = safe_zip_entry_file_name(&name)?;
        let Some(priority) = installer_priority_for(target_os, target_arch, &entry_name) else {
            continue;
        };
        if selected_index
            .map(|(_, selected_priority)| priority < selected_priority)
            .unwrap_or(true)
        {
            selected_index = Some((index, priority));
        }
    }

    let (index, _) = selected_index.ok_or_else(|| {
        "artifact did not contain a supported installer for this platform".to_string()
    })?;
    let mut entry = archive
        .by_index(index)
        .map_err(|err| format!("installer entry read failed: {err}"))?;
    validate_zip_entry_metadata(&entry, limits)?;
    let name = entry
        .name()
        .map_err(|err| format!("installer entry name decode failed: {err}"))?;
    let entry_name = safe_zip_entry_file_name(&name)?;
    let target_path = updates_dir.join(sanitize_file_name(&entry_name));
    let mut output =
        File::create(&target_path).map_err(|err| format!("installer create failed: {err}"))?;
    let copied = copy_with_limit(&mut entry, &mut output, limits.max_entry_bytes)?;
    validate_expected_size(copied, entry.size())?;

    Ok(target_path)
}

fn validate_update_metadata(metadata: &UpdateInstallMetadata) -> Result<(), String> {
    validate_update_size(metadata.size)?;
    normalize_sha256(&metadata.sha256)?;
    let _ = metadata.signature.as_deref();
    let _ = metadata.signing_key_id.as_deref();
    Ok(())
}

fn verify_update_file(path: &Path, metadata: &UpdateInstallMetadata) -> Result<(), String> {
    validate_update_metadata(metadata)?;
    let file_size = fs::metadata(path)
        .map_err(|err| format!("update metadata read failed: {err}"))?
        .len();
    validate_update_size(file_size)?;
    validate_expected_size(file_size, metadata.size)?;

    let mut file = File::open(path).map_err(|err| format!("update open failed: {err}"))?;
    let mut hasher = Sha256::new();
    let mut total = 0u64;
    let mut buffer = [0u8; 64 * 1024];
    loop {
        let read = file
            .read(&mut buffer)
            .map_err(|err| format!("update read failed: {err}"))?;
        if read == 0 {
            break;
        }
        let read_u64 = u64::try_from(read).map_err(|_| "update read size overflow".to_string())?;
        total = total
            .checked_add(read_u64)
            .ok_or_else(|| "update size overflow".to_string())?;
        validate_update_size(total)?;
        hasher.update(&buffer[..read]);
    }
    validate_expected_size(total, metadata.size)?;
    let actual_sha256 = hasher
        .finalize()
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect::<String>();
    validate_expected_sha256(&actual_sha256, &metadata.sha256)
}

#[cfg(not(target_os = "android"))]
async fn stream_response_to_file(
    response: reqwest::Response,
    output: &mut File,
    metadata: &UpdateInstallMetadata,
) -> Result<(), String> {
    stream_response_to_file_inner(response, output, metadata, |_, _| {}).await
}

#[cfg(not(target_os = "android"))]
async fn stream_response_to_file_with_progress(
    app: &AppHandle,
    task_id: &str,
    response: reqwest::Response,
    output: &mut File,
    metadata: &UpdateInstallMetadata,
) -> Result<(), String> {
    let mut last_emit = Instant::now()
        .checked_sub(DEV_UPDATE_PROGRESS_EMIT_INTERVAL)
        .unwrap_or_else(Instant::now);
    stream_response_to_file_inner(response, output, metadata, |received_bytes, total_bytes| {
        if received_bytes >= total_bytes || last_emit.elapsed() >= DEV_UPDATE_PROGRESS_EMIT_INTERVAL
        {
            last_emit = Instant::now();
            let _ = app.emit(
                DEV_UPDATE_DOWNLOAD_PROGRESS_EVENT,
                DevUpdateDownloadProgressEvent {
                    task_id: task_id.to_string(),
                    received_bytes,
                    total_bytes,
                },
            );
        }
    })
    .await
}

#[cfg(not(target_os = "android"))]
async fn stream_response_to_file_inner<F>(
    mut response: reqwest::Response,
    output: &mut File,
    metadata: &UpdateInstallMetadata,
    mut on_progress: F,
) -> Result<(), String>
where
    F: FnMut(u64, u64),
{
    let mut hasher = Sha256::new();
    let mut total = 0u64;

    loop {
        let Some(chunk) = response
            .chunk()
            .await
            .map_err(|err| format!("download read failed: {err}"))?
        else {
            break;
        };
        let chunk_len =
            u64::try_from(chunk.len()).map_err(|_| "download chunk size overflow".to_string())?;
        total = total
            .checked_add(chunk_len)
            .ok_or_else(|| "download size overflow".to_string())?;
        validate_update_size(total)?;
        output
            .write_all(&chunk)
            .map_err(|err| format!("download save failed: {err}"))?;
        hasher.update(&chunk);
        on_progress(total, metadata.size);
    }

    output
        .flush()
        .map_err(|err| format!("download flush failed: {err}"))?;
    validate_expected_size(total, metadata.size)?;
    let actual_sha256 = hasher
        .finalize()
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect::<String>();
    validate_expected_sha256(&actual_sha256, &metadata.sha256)
}

fn validate_update_size(size: u64) -> Result<(), String> {
    if size > MAX_UPDATE_BYTES {
        return Err(format!(
            "update is {size} bytes, which exceeds the {MAX_UPDATE_BYTES} byte limit"
        ));
    }
    Ok(())
}

fn validate_expected_size(actual: u64, expected: u64) -> Result<(), String> {
    if actual != expected {
        return Err("update size does not match metadata".to_string());
    }
    Ok(())
}

fn validate_expected_sha256(actual: &str, expected: &str) -> Result<(), String> {
    let expected = normalize_sha256(expected)?;
    if actual != expected {
        return Err("update SHA-256 does not match metadata".to_string());
    }
    Ok(())
}

fn normalize_sha256(value: &str) -> Result<String, String> {
    let normalized = value.trim().to_ascii_lowercase();
    if normalized.len() != 64 || !normalized.chars().all(|ch| ch.is_ascii_hexdigit()) {
        return Err("update metadata SHA-256 is invalid".to_string());
    }
    Ok(normalized)
}

fn create_temp_download_file(
    updates_dir: &Path,
    file_name: &str,
) -> Result<(File, PathBuf), String> {
    let sanitized = sanitize_file_name(file_name);
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|err| format!("download temp clock failed: {err}"))?
        .as_nanos();
    let pid = std::process::id();

    for attempt in 0..16 {
        let path = updates_dir.join(format!("{sanitized}.{pid}.{now}.{attempt}.tmp"));
        match OpenOptions::new().write(true).create_new(true).open(&path) {
            Ok(file) => return Ok((file, path)),
            Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(err) => return Err(format!("download temp create failed: {err}")),
        }
    }

    Err("download temp create failed: no unique file name available".to_string())
}

fn copy_file_with_limit(source: &Path, target: &Path, expected_size: u64) -> Result<(), String> {
    let mut input =
        File::open(source).map_err(|err| format!("update source open failed: {err}"))?;
    let mut output = File::create(target).map_err(|err| format!("download save failed: {err}"))?;
    let copied = copy_with_limit(&mut input, &mut output, MAX_UPDATE_BYTES)?;
    validate_expected_size(copied, expected_size)
}

fn copy_with_limit<R: Read, W: Write>(
    input: &mut R,
    output: &mut W,
    max_bytes: u64,
) -> Result<u64, String> {
    let mut buffer = [0u8; 64 * 1024];
    let mut total = 0u64;
    loop {
        let read = input
            .read(&mut buffer)
            .map_err(|err| format!("update copy read failed: {err}"))?;
        if read == 0 {
            break;
        }
        let read_u64 = u64::try_from(read).map_err(|_| "update copy size overflow".to_string())?;
        let next = total
            .checked_add(read_u64)
            .ok_or_else(|| "update copy size overflow".to_string())?;
        if next > max_bytes {
            return Err(format!("update stream exceeds the {max_bytes} byte limit"));
        }
        output
            .write_all(&buffer[..read])
            .map_err(|err| format!("update copy write failed: {err}"))?;
        total = next;
    }
    output
        .flush()
        .map_err(|err| format!("update copy flush failed: {err}"))?;
    Ok(total)
}

fn validate_zip_entry_metadata<R: Read>(
    entry: &zip::read::ZipFile<'_, R>,
    limits: UpdateZipLimits,
) -> Result<(), String> {
    if is_zip_symlink(entry.unix_mode()) {
        return Err("artifact contains an unsafe symlink entry".to_string());
    }
    if entry.size() > limits.max_entry_bytes {
        return Err(format!(
            "artifact entry is {} bytes, which exceeds the {} byte limit",
            entry.size(),
            limits.max_entry_bytes
        ));
    }
    validate_zip_compression_ratio(entry.compressed_size(), entry.size(), limits)
}

fn validate_zip_compression_ratio(
    compressed_size: u64,
    uncompressed_size: u64,
    limits: UpdateZipLimits,
) -> Result<(), String> {
    if uncompressed_size == 0 {
        return Ok(());
    }
    if compressed_size == 0 {
        return Err("artifact entry has an invalid compressed size".to_string());
    }
    let max_uncompressed = compressed_size.saturating_mul(limits.max_compression_ratio);
    if uncompressed_size > max_uncompressed {
        return Err("artifact entry compression ratio is too high".to_string());
    }
    Ok(())
}

fn add_update_zip_total(
    total: u64,
    entry_size: u64,
    limits: UpdateZipLimits,
) -> Result<u64, String> {
    let next = total
        .checked_add(entry_size)
        .ok_or_else(|| "artifact uncompressed size overflow".to_string())?;
    if next > limits.max_total_uncompressed_bytes {
        return Err(format!(
            "artifact total uncompressed size is {next} bytes, which exceeds the {} byte limit",
            limits.max_total_uncompressed_bytes
        ));
    }
    Ok(next)
}

fn safe_zip_entry_file_name(name: &str) -> Result<String, String> {
    let normalized = normalize_safe_zip_entry_path(name)?;
    if normalized.ends_with('/') {
        return Err("artifact entry name is invalid".to_string());
    }
    normalized
        .rsplit('/')
        .next()
        .map(ToString::to_string)
        .ok_or_else(|| "artifact entry name is invalid".to_string())
}

fn normalize_safe_zip_entry_path(name: &str) -> Result<String, String> {
    if name.contains('\0') {
        return Err("artifact contains an unsafe entry name".to_string());
    }
    let normalized = name.replace('\\', "/");
    if normalized.starts_with('/') || normalized.contains(':') {
        return Err("artifact contains an unsafe entry name".to_string());
    }
    let path = normalized.trim_end_matches('/');
    if path.is_empty() {
        return Err("artifact contains an unsafe entry name".to_string());
    }
    for segment in path.split('/') {
        if segment.is_empty() || segment == "." || segment == ".." {
            return Err("artifact contains an unsafe entry name".to_string());
        }
    }
    Ok(normalized)
}

fn is_zip_symlink(unix_mode: Option<u32>) -> bool {
    unix_mode
        .map(|mode| mode & 0o170000 == 0o120000)
        .unwrap_or(false)
}

fn installer_priority(name: &str) -> Option<u8> {
    installer_priority_for(std::env::consts::OS, std::env::consts::ARCH, name)
}

fn installer_priority_for(target_os: &str, target_arch: &str, name: &str) -> Option<u8> {
    let lower_name = name.to_ascii_lowercase();

    match target_os {
        "windows" if lower_name.ends_with(".exe") => Some(0),
        "windows" if lower_name.ends_with(".msi") => Some(1),
        "android" => android_apk_priority(target_arch, &lower_name),
        _ => None,
    }
}

fn android_apk_priority(target_arch: &str, name: &str) -> Option<u8> {
    if !name.ends_with(".apk") {
        return None;
    }

    if is_current_android_arch_apk(target_arch, name) {
        return Some(0);
    }
    if is_universal_android_apk(name) {
        return Some(1);
    }
    if is_other_android_arch_apk(target_arch, name) {
        return None;
    }

    Some(2)
}

fn is_current_android_arch_apk(target_arch: &str, name: &str) -> bool {
    match target_arch {
        "aarch64" => name.contains("arm64") || name.contains("aarch64"),
        "x86_64" => name.contains("x86_64") || name.contains("x64"),
        "arm" => name.contains("armeabi") || name.contains("armv7"),
        "x86" => name.contains("x86") && !name.contains("x86_64"),
        _ => false,
    }
}

fn is_other_android_arch_apk(target_arch: &str, name: &str) -> bool {
    let known_arch = [
        "arm64", "aarch64", "armeabi", "armv7", "x86_64", "x64", "x86",
    ];
    known_arch.iter().any(|token| name.contains(token))
        && !is_current_android_arch_apk(target_arch, name)
}

fn is_universal_android_apk(name: &str) -> bool {
    name.contains("universal") || name.contains("fat")
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{BufWriter, Cursor};
    use tempfile::tempdir;
    use zip::write::SimpleFileOptions;
    use zip::{CompressionMethod, ZipWriter};

    fn test_zip_limits() -> UpdateZipLimits {
        UpdateZipLimits {
            max_entries: 8,
            max_entry_bytes: 16,
            max_total_uncompressed_bytes: 64,
            max_compression_ratio: MAX_UPDATE_ZIP_COMPRESSION_RATIO,
        }
    }

    fn write_zip(path: &Path, entries: &[(&str, &[u8])]) {
        let file = File::create(path).expect("create zip");
        let mut zip = ZipWriter::new(BufWriter::new(file));
        let options = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
        for (name, body) in entries {
            zip.start_file(*name, options).expect("start file");
            zip.write_all(body).expect("write body");
        }
        zip.finish().expect("finish zip");
    }

    fn installer_fixture_names() -> (&'static str, &'static str) {
        ("norea.exe", "norea.msi")
    }

    fn extract_test_installer(
        zip_path: &Path,
        output_dir: &Path,
        limits: UpdateZipLimits,
    ) -> Result<PathBuf, String> {
        extract_installer_from_zip_for_platform_with_limits(
            zip_path, output_dir, limits, "windows", "x86_64",
        )
    }

    #[test]
    fn update_url_allowlist_parses_scheme_host_and_path() {
        assert!(is_allowed_update_url(
            "https://github.com/tinywind/norea/releases/download/v0.1.0/norea.zip"
        ));
        assert!(is_allowed_update_url(
            "https://api.github.com/repos/tinywind/norea/releases/latest"
        ));
        assert!(!is_allowed_update_url(
            "http://github.com/tinywind/norea/releases/download/v0.1.0/norea.zip"
        ));
        assert!(!is_allowed_update_url(
            "https://github.com.evil/tinywind/norea/releases/download/v0.1.0/norea.zip"
        ));
        assert!(!is_allowed_update_url(
            "https://user@github.com/tinywind/norea/releases/download/v0.1.0/norea.zip"
        ));
        assert!(!is_allowed_update_url(
            "https://github.com/tinywind/not-norea/releases/download/v0.1.0/norea.zip"
        ));
    }

    #[test]
    fn copy_with_limit_rejects_oversized_download_stream() {
        let mut input = Cursor::new(vec![1, 2, 3, 4, 5]);
        let mut output = Vec::new();

        let result = copy_with_limit(&mut input, &mut output, 4);

        assert!(result.is_err());
        let err = result.unwrap_err();
        assert!(err.contains("limit"), "error was: {err}");
        assert!(output.is_empty());
    }

    #[test]
    fn validate_update_size_rejects_oversized_updates() {
        let error = validate_update_size(MAX_UPDATE_BYTES + 1).unwrap_err();

        assert!(error.contains("exceeds"));
    }

    #[test]
    fn validate_zip_compression_ratio_rejects_suspicious_entries() {
        let error = validate_zip_compression_ratio(
            1,
            MAX_UPDATE_ZIP_COMPRESSION_RATIO + 1,
            UpdateZipLimits::DEFAULT,
        )
        .unwrap_err();

        assert!(error.contains("compression ratio"));
    }

    #[test]
    fn zip_extraction_selects_highest_priority_installer_entry() {
        let (preferred, fallback) = installer_fixture_names();
        let dir = tempdir().expect("tempdir");
        let zip_path = dir.path().join("artifact.zip");
        write_zip(
            &zip_path,
            &[(fallback, b"fallback"), (preferred, b"preferred")],
        );

        let extracted = extract_test_installer(&zip_path, dir.path(), test_zip_limits())
            .expect("extract installer");

        assert_eq!(
            extracted.file_name().and_then(|name| name.to_str()),
            Some(preferred)
        );
        assert_eq!(fs::read(extracted).expect("read extracted"), b"preferred");
    }

    #[test]
    fn zip_extraction_rejects_traversal_installer_entry() {
        let (preferred, _) = installer_fixture_names();
        let dir = tempdir().expect("tempdir");
        let zip_path = dir.path().join("artifact.zip");
        let traversal = format!("../{preferred}");
        write_zip(&zip_path, &[(traversal.as_str(), b"installer")]);

        let result = extract_test_installer(&zip_path, dir.path(), test_zip_limits());

        assert!(result.is_err());
        let err = result.unwrap_err();
        assert!(err.contains("unsafe entry name"), "error was: {err}");
    }

    #[test]
    fn zip_extraction_rejects_oversized_selected_entry() {
        let (preferred, _) = installer_fixture_names();
        let dir = tempdir().expect("tempdir");
        let zip_path = dir.path().join("artifact.zip");
        let body = vec![0; 5];
        write_zip(&zip_path, &[(preferred, body.as_slice())]);
        let limits = UpdateZipLimits {
            max_entry_bytes: 4,
            ..test_zip_limits()
        };

        let result = extract_test_installer(&zip_path, dir.path(), limits);

        assert!(result.is_err());
        let err = result.unwrap_err();
        assert!(err.contains("byte limit"), "error was: {err}");
    }

    #[test]
    fn zip_extraction_rejects_excessive_entry_count() {
        let (preferred, _) = installer_fixture_names();
        let dir = tempdir().expect("tempdir");
        let zip_path = dir.path().join("artifact.zip");
        write_zip(&zip_path, &[("README.txt", b"readme"), (preferred, b"ok")]);
        let limits = UpdateZipLimits {
            max_entries: 1,
            ..test_zip_limits()
        };

        let result = extract_test_installer(&zip_path, dir.path(), limits);

        assert!(result.is_err());
        let err = result.unwrap_err();
        assert!(err.contains("entry limit"), "error was: {err}");
    }

    #[test]
    fn zip_extraction_rejects_excessive_total_uncompressed_size() {
        let (preferred, _) = installer_fixture_names();
        let dir = tempdir().expect("tempdir");
        let zip_path = dir.path().join("artifact.zip");
        write_zip(
            &zip_path,
            &[("README.txt", b"readme"), (preferred, b"installer")],
        );
        let limits = UpdateZipLimits {
            max_entry_bytes: 16,
            max_total_uncompressed_bytes: 6,
            ..test_zip_limits()
        };

        let result = extract_test_installer(&zip_path, dir.path(), limits);

        assert!(result.is_err());
        let err = result.unwrap_err();
        assert!(err.contains("total uncompressed"), "error was: {err}");
    }

    fn sha256_of(bytes: &[u8]) -> String {
        Sha256::digest(bytes)
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect()
    }

    fn staged_metadata_for(
        file_name: &str,
        display_name: &str,
        run_id: &str,
        bytes: &[u8],
    ) -> (UpdateInstallMetadata, StagedDevUpdateMetadata) {
        let sha256 = sha256_of(bytes);
        let size = bytes.len() as u64;
        (
            UpdateInstallMetadata {
                size,
                sha256: sha256.clone(),
                signature: None,
                signing_key_id: None,
            },
            StagedDevUpdateMetadata {
                asset_name: file_name.to_string(),
                display_name: display_name.to_string(),
                download_file_name: file_name.to_string(),
                sha256,
                size,
                run_id: Some(run_id.to_string()),
                run_attempt: Some("1".to_string()),
                head_sha: Some(format!("head-{run_id}")),
                remote_time: Some("2026-12-06T00:00:00Z".to_string()),
                downloaded_at: 1_796_500_000_000,
            },
        )
    }

    #[test]
    fn staging_replaces_previous_dev_build_and_preserves_it_when_new_verification_fails() {
        let dir = tempdir().expect("tempdir");
        let staged_dir = dir.path().join("staged-dev");
        let first_bytes = b"first-dev-apk-payload";
        let first_source = dir.path().join("first.apk");
        fs::write(&first_source, first_bytes).expect("write first");
        let (first_meta, first_staged) =
            staged_metadata_for("norea-arm64.apk", "#100", "100", first_bytes);

        let staged_one = stage_dev_update_file_in_dir(
            &staged_dir,
            "norea-arm64.apk",
            &first_source,
            &first_meta,
            &first_staged,
            "android",
            "aarch64",
        )
        .expect("stage first build");
        let first_installer = PathBuf::from(&staged_one.installer_path);
        assert!(first_installer.is_file());

        // A corrupted replacement fails before touching the existing staged build.
        let bad_source = dir.path().join("bad.apk");
        fs::write(&bad_source, b"tampered-bytes").expect("write bad");
        let (expected_meta, expected_staged) =
            staged_metadata_for("norea-arm64.apk", "#101", "101", b"real-second-apk");
        let bad_result = stage_dev_update_file_in_dir(
            &staged_dir,
            "norea-arm64.apk",
            &bad_source,
            &expected_meta,
            &expected_staged,
            "android",
            "aarch64",
        );
        assert!(bad_result.is_err());
        let (still_first, still_path) = read_staged_dev_update_in_dir(&staged_dir)
            .expect("read staged")
            .expect("first build still staged");
        assert_eq!(still_first.metadata.run_id.as_deref(), Some("100"));
        assert_eq!(still_path, first_installer);

        // A valid newer build replaces the staged build and deletes the old APK.
        let second_bytes = b"second-dev-apk-payload-newer";
        let second_source = dir.path().join("second.apk");
        fs::write(&second_source, second_bytes).expect("write second");
        let (second_meta, second_staged) =
            staged_metadata_for("norea-arm64.apk", "#102", "102", second_bytes);
        let staged_two = stage_dev_update_file_in_dir(
            &staged_dir,
            "norea-arm64.apk",
            &second_source,
            &second_meta,
            &second_staged,
            "android",
            "aarch64",
        )
        .expect("stage second build");
        let second_installer = PathBuf::from(&staged_two.installer_path);
        assert!(second_installer.is_file());
        assert!(!first_installer.exists(), "superseded staged APK should be removed");

        let (current, current_path) = read_staged_dev_update_in_dir(&staged_dir)
            .expect("read replaced")
            .expect("second build staged");
        assert_eq!(current.metadata.run_id.as_deref(), Some("102"));
        assert_eq!(current_path, second_installer);

        // Removing the installer file causes read_staged_dev_update_in_dir to clean up stale metadata.
        fs::remove_file(&second_installer).expect("delete installer");
        assert!(read_staged_dev_update_in_dir(&staged_dir)
            .expect("read missing")
            .is_none());
        assert!(!staged_dir.join(STAGED_DEV_MANIFEST_FILE).exists());
    }
}
