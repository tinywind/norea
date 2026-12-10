use std::collections::{HashMap, HashSet};
use std::path::Path;

use serde::{Deserialize, Serialize};
use sqlx::{Row, SqliteConnection};
use tauri::{AppHandle, State};

use crate::chapter_media::{
    finalize_chapter_storage_transfer_at_root, is_storage_id, read_work_metadata_bytes_at,
    remove_work_metadata_file_at, restore_work_metadata_bytes_at,
    rollback_chapter_storage_transfer_at_root, ChapterStorageTransferOutcome,
    ChapterStorageTransferPreparation, ChapterStorageTransferPreparedEntry,
};
use crate::database::AppDatabase;

use super::chapter::{
    apply_source_chapter_number_changes_in_tx, assert_source_chapter_number_changes_supported,
    commit_source_chapter_renumber_in_tx, read_renumber_chapters_in_conn, RenumberWorkDto,
    SourceChapterNumberChangeDto, StoredRenumberChapterDto, SOURCE_CHAPTER_RENUMBER_PREFIX,
};
use super::chapter_composition::{canonical_chapter_number_str, get_chapter_composition_in_tx};
use super::novel_merge::{
    is_valid_hex_sha256, sha256_hex, to_chapter_storage_transfer_preparation,
    ChapterStorageTransferPreparationDto, MAX_NOVEL_COVER_BYTES, MAX_SAFE_INT_I64,
};
use super::tx::{with_write_tx, MetadataRoot, TxOptions};
use super::user_state::types::random_uuid_v4;
use super::work_metadata::{decode_base64, encode_base64, flush_dirty_in_tx};
use super::{DbMutationEnvelope, ReadMode};

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceRenumberWorkInspectionDto {
    pub work: RenumberWorkDto,
    pub has_composition: bool,
    pub pending_journal_payloads: Vec<String>,
    pub stored_chapters: Vec<StoredRenumberChapterDto>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FlushAndReadRenumberWorkInputDto {
    pub work_id: i64,
    pub plugin_id: String,
    pub path: String,
    pub source_novel_id: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FlushAndReadRenumberWorkResultDto {
    pub work: RenumberWorkDto,
    pub stored_chapters: Vec<StoredRenumberChapterDto>,
    pub metadata_fingerprint: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChapterRenumberMetadataFileDto {
    pub path: String,
    pub body: Option<String>,
    pub sha256: Option<String>,
    pub next_sha256: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateSourceChapterRenumberJournalInputDto {
    #[serde(default)]
    pub operation_id: Option<String>,
    pub work: RenumberWorkDto,
    pub changes: Vec<SourceChapterNumberChangeDto>,
    pub metadata_body: Option<String>,
    pub server_url: Option<String>,
    #[serde(default)]
    pub metadata_files: Option<Vec<ChapterRenumberMetadataFileDto>>,
    #[serde(default)]
    pub expected_fingerprint: Option<Option<String>>,
}

fn is_valid_cover_filename_ci(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    let Some(ext) = lower.strip_prefix("cover.") else {
        return false;
    };
    matches!(
        ext,
        "avif" | "bmp" | "gif" | "img" | "jpg" | "jpeg" | "png" | "svg" | "webp"
    )
}

fn validate_renumber_metadata_files(
    version: i64,
    work: &RenumberWorkDto,
    metadata_files: Option<&[ChapterRenumberMetadataFileDto]>,
) -> Result<(), String> {
    if (version == 1 && metadata_files.is_some())
        || (version == 2 && metadata_files.is_none_or(|files| files.len() != 1))
    {
        return Err("Stored chapter reconciliation metadata backup is invalid.".to_string());
    }
    let root = format!("contents/{}/{}", work.plugin_id, work.source_novel_id);
    for file in metadata_files.unwrap_or(&[]) {
        let expected_prefix = format!("{root}/");
        let Some(name) = file.path.strip_prefix(&expected_prefix) else {
            return Err("Stored chapter reconciliation cover identity is invalid.".to_string());
        };
        if !is_valid_cover_filename_ci(name) || !is_valid_hex_sha256(&file.next_sha256) {
            return Err("Stored chapter reconciliation cover identity is invalid.".to_string());
        }
        match (&file.body, &file.sha256) {
            (None, None) => {}
            (Some(_), Some(sha)) if is_valid_hex_sha256(sha) => {}
            _ => return Err("Stored chapter reconciliation cover identity is invalid.".to_string()),
        }
        if let Some(ref body) = file.body {
            if body.len() > MAX_NOVEL_COVER_BYTES.div_ceil(3) * 4 {
                return Err("Stored cover backup exceeds the byte limit.".to_string());
            }
            let bytes = decode_base64(body)
                .map_err(|_| "Stored cover backup encoding is invalid.".to_string())?;
            if bytes.len() > MAX_NOVEL_COVER_BYTES || encode_base64(&bytes) != *body {
                return Err("Stored cover backup encoding is invalid.".to_string());
            }
        }
    }
    Ok(())
}

pub async fn inspect_source_renumber_work_in_conn(
    conn: &mut SqliteConnection,
    plugin_id: &str,
    path: &str,
    source_novel_id: Option<&str>,
) -> Result<Option<SourceRenumberWorkInspectionDto>, String> {
    let mut row = sqlx::query(
        "SELECT id, plugin_id, source_novel_id, path FROM novel WHERE plugin_id = ?1 AND path = ?2",
    )
    .bind(plugin_id)
    .bind(path)
    .fetch_optional(&mut *conn)
    .await
    .map_err(|err| format!("db source renumber: lookup work: {err}"))?;

    if row.is_none() {
        if let Some(sid) = source_novel_id.map(str::trim).filter(|s| !s.is_empty()) {
            row = sqlx::query(
                "SELECT id, plugin_id, source_novel_id, path FROM novel \
                 WHERE plugin_id = ?1 AND lower(source_novel_id) = lower(?2)",
            )
            .bind(plugin_id)
            .bind(sid)
            .fetch_optional(&mut *conn)
            .await
            .map_err(|err| format!("db source renumber: lookup work by source id: {err}"))?;
        }
    }

    let Some(row) = row else {
        return Ok(None);
    };
    let Some(source_novel_id) = row.get::<Option<String>, _>("source_novel_id") else {
        return Ok(None);
    };
    let work = RenumberWorkDto {
        id: row.get("id"),
        plugin_id: row.get("plugin_id"),
        source_novel_id,
        path: row.get("path"),
    };
    let has_composition = get_chapter_composition_in_tx(conn, work.id).await?.is_some();
    let pending_journal_payloads: Vec<String> = sqlx::query_scalar(
        "SELECT payload FROM content_sync_cache \
         WHERE cache_key LIKE ?1 AND json_extract(payload, '$.work.id') = ?2 \
         ORDER BY cache_key",
    )
    .bind(format!("{SOURCE_CHAPTER_RENUMBER_PREFIX}%"))
    .bind(work.id)
    .fetch_all(&mut *conn)
    .await
    .map_err(|err| format!("db source renumber: list work journals: {err}"))?;
    let stored_chapters = read_renumber_chapters_in_conn(conn, work.id).await?;

    Ok(Some(SourceRenumberWorkInspectionDto {
        work,
        has_composition,
        pending_journal_payloads,
        stored_chapters,
    }))
}

pub async fn list_source_renumber_journals_in_conn(
    conn: &mut SqliteConnection,
    work_id: Option<i64>,
) -> Result<Vec<String>, String> {
    let prefix = format!("{SOURCE_CHAPTER_RENUMBER_PREFIX}%");
    let rows: Vec<String> = match work_id {
        Some(id) => sqlx::query_scalar(
            "SELECT payload FROM content_sync_cache \
             WHERE cache_key LIKE ?1 AND json_extract(payload, '$.work.id') = ?2 \
             ORDER BY cache_key",
        )
        .bind(prefix)
        .bind(id)
        .fetch_all(&mut *conn)
        .await
        .map_err(|err| format!("db source renumber: list filtered journals: {err}"))?,
        None => sqlx::query_scalar(
            "SELECT payload FROM content_sync_cache WHERE cache_key LIKE ?1 ORDER BY cache_key",
        )
        .bind(prefix)
        .fetch_all(&mut *conn)
        .await
        .map_err(|err| format!("db source renumber: list journals: {err}"))?,
    };
    Ok(rows)
}

pub async fn create_source_chapter_renumber_journal_in_tx(
    conn: &mut SqliteConnection,
    input: &CreateSourceChapterRenumberJournalInputDto,
) -> Result<SourceChapterRenumberJournalDto, String> {
    assert_source_chapter_number_changes_supported(&input.changes)?;
    if !is_storage_id(&input.work.plugin_id) || !is_storage_id(&input.work.source_novel_id) {
        return Err(
            "Stored chapter number reconciliation is invalid; existing files were retained."
                .to_string(),
        );
    }
    if let Some(ref files) = input.metadata_files {
        if files.len() > 1 {
            return Err("Chapter reconciliation supports one incoming cover target.".to_string());
        }
    }
    let metadata_files = input
        .metadata_files
        .as_ref()
        .filter(|files| !files.is_empty())
        .cloned();
    let version = if metadata_files.is_some() { 2 } else { 1 };
    validate_renumber_metadata_files(version, &input.work, metadata_files.as_deref())?;

    let cached_fp: Option<String> = sqlx::query_scalar(
        "SELECT fingerprint FROM work_metadata_file_cache WHERE novel_id = ?1",
    )
    .bind(input.work.id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(|err| format!("db source renumber: read metadata fingerprint: {err}"))?;

    if let Some(ref expected_fp) = input.expected_fingerprint {
        if &cached_fp != expected_fp {
            return Err(
                "The work changed before its chapter numbers could be reconciled.".to_string(),
            );
        }
    }

    let operation_id = match input.operation_id {
        Some(ref explicit) if !explicit.is_empty() => explicit.clone(),
        _ => random_uuid_v4()?,
    };

    let job = SourceChapterRenumberJournalDto {
        version,
        operation_id,
        phase: SourceChapterRenumberPhaseDto::Preparing,
        work: input.work.clone(),
        changes: input.changes.clone(),
        metadata_body: input.metadata_body.clone(),
        metadata_fingerprint: cached_fp,
        server_url: input.server_url.clone(),
        preparation: None,
        metadata_files,
    };
    save_source_chapter_renumber_journal_in_tx(conn, &job).await?;
    Ok(job)
}

pub async fn save_source_chapter_renumber_journal_in_tx(
    conn: &mut SqliteConnection,
    job: &SourceChapterRenumberJournalDto,
) -> Result<(), String> {
    validate_source_chapter_renumber_journal(job, false)?;
    let payload = serde_json::to_string(job)
        .map_err(|err| format!("db source renumber: encode journal: {err}"))?;
    sqlx::query(
        "INSERT INTO content_sync_cache(cache_key, payload) VALUES (?1, ?2) \
         ON CONFLICT(cache_key) DO UPDATE SET payload = excluded.payload",
    )
    .bind(format!("{SOURCE_CHAPTER_RENUMBER_PREFIX}{}", job.operation_id))
    .bind(payload)
    .execute(&mut *conn)
    .await
    .map_err(|err| format!("db source renumber: save journal: {err}"))?;
    Ok(())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SourceChapterRenumberPhaseDto {
    Preparing,
    Committed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceChapterRenumberJournalDto {
    pub version: i64,
    pub operation_id: String,
    pub phase: SourceChapterRenumberPhaseDto,
    pub work: RenumberWorkDto,
    pub changes: Vec<SourceChapterNumberChangeDto>,
    pub metadata_body: Option<String>,
    pub metadata_fingerprint: Option<String>,
    pub server_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preparation: Option<ChapterStorageTransferPreparationDto>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub metadata_files: Option<Vec<ChapterRenumberMetadataFileDto>>,
}

fn validate_renumber_preparation(
    job: &SourceChapterRenumberJournalDto,
    preparation: &ChapterStorageTransferPreparationDto,
) -> Result<(), String> {
    if preparation.token != job.operation_id || preparation.entries.len() != job.changes.len() {
        return Err("Chapter number storage receipt does not match its journal.".to_string());
    }
    let changes: HashMap<String, &SourceChapterNumberChangeDto> = job
        .changes
        .iter()
        .map(|change| (change.id.to_string(), change))
        .collect();
    let mut seen = HashSet::with_capacity(preparation.entries.len());
    for entry in &preparation.entries {
        let Some(change) = changes.get(&entry.entry_id) else {
            return Err(
                "Chapter number storage transfer could not preserve every existing download."
                    .to_string(),
            );
        };
        if !seen.insert(entry.entry_id.as_str())
            || entry.source_relative_dir != change.source_relative_dir
            || entry.target_relative_dir != change.target_relative_dir
            || entry.replaced_target
            || (entry.outcome != "copiedSource" && entry.outcome != "sourceNotDownloaded")
            || (entry.outcome == "sourceNotDownloaded" && change.is_downloaded)
        {
            return Err(
                "Chapter number storage transfer could not preserve every existing download."
                    .to_string(),
            );
        }
    }
    Ok(())
}

pub fn validate_source_chapter_renumber_journal(
    job: &SourceChapterRenumberJournalDto,
    require_committed_preparation: bool,
) -> Result<(), String> {
    let valid_op_id = !job.operation_id.is_empty()
        && job.operation_id.len() <= 128
        && job
            .operation_id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-');
    if !matches!(job.version, 1 | 2)
        || !valid_op_id
        || job.work.id <= 0
        || job.work.id > MAX_SAFE_INT_I64
        || !is_storage_id(&job.work.plugin_id)
        || !is_storage_id(&job.work.source_novel_id)
        || job.work.path.is_empty()
        || job.changes.is_empty()
    {
        return Err(
            "Stored chapter number reconciliation is invalid; existing files were retained."
                .to_string(),
        );
    }
    validate_renumber_metadata_files(job.version, &job.work, job.metadata_files.as_deref())?;
    let root = format!("contents/{}/{}", job.work.plugin_id, job.work.source_novel_id);
    let mut ids = HashSet::with_capacity(job.changes.len());
    let mut sources = HashSet::with_capacity(job.changes.len());
    let mut targets = HashSet::with_capacity(job.changes.len());
    let mut next_paths = HashSet::with_capacity(job.changes.len());
    for change in &job.changes {
        let from = canonical_chapter_number_str(&change.chapter_number);
        let to = canonical_chapter_number_str(&change.next_chapter_number);
        if change.id <= 0
            || change.id > MAX_SAFE_INT_I64
            || !ids.insert(change.id)
            || change.path.is_empty()
            || change.next_path.is_empty()
            || !next_paths.insert(change.next_path.as_str())
            || from.as_deref() != Some(change.chapter_number.as_str())
            || to.as_deref() != Some(change.next_chapter_number.as_str())
            || change.chapter_number == change.next_chapter_number
            || change.source_relative_dir != format!("{root}/{}", change.chapter_number)
            || change.target_relative_dir != format!("{root}/{}", change.next_chapter_number)
            || !sources.insert(change.source_relative_dir.as_str())
            || !targets.insert(change.target_relative_dir.as_str())
        {
            return Err(
                "Stored chapter number mapping is invalid; existing files were retained."
                    .to_string(),
            );
        }
    }
    assert_source_chapter_number_changes_supported(&job.changes)?;
    if let Some(ref preparation) = job.preparation {
        validate_renumber_preparation(job, preparation)?;
    }
    if job.phase == SourceChapterRenumberPhaseDto::Committed
        && require_committed_preparation
        && job.preparation.is_none()
    {
        return Err("Committed chapter number reconciliation has no storage receipt.".to_string());
    }
    Ok(())
}

pub fn parse_source_chapter_renumber_journal(
    payload: &str,
    require_committed_preparation: bool,
) -> Result<SourceChapterRenumberJournalDto, String> {
    let job: SourceChapterRenumberJournalDto = serde_json::from_str(payload).map_err(|_| {
        "Stored chapter number reconciliation is invalid; existing files were retained.".to_string()
    })?;
    validate_source_chapter_renumber_journal(&job, require_committed_preparation)?;
    Ok(job)
}

async fn verify_source_chapter_renumber_recovery_dto_in_conn(
    conn: &mut SqliteConnection,
    job: &SourceChapterRenumberJournalDto,
) -> Result<(), String> {
    let row = sqlx::query(
        "SELECT id, plugin_id, source_novel_id, path FROM novel WHERE id = ?1",
    )
    .bind(job.work.id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(|err| format!("db source renumber: verify work row: {err}"))?;

    let rows = read_renumber_chapters_in_conn(conn, job.work.id).await?;
    let committed = job.phase == SourceChapterRenumberPhaseDto::Committed;

    let work_matches = row.as_ref().is_some_and(|r| {
        let cur_plugin: String = r.get("plugin_id");
        let cur_source_id: Option<String> = r.get("source_novel_id");
        let cur_path: String = r.get("path");
        cur_plugin == job.work.plugin_id
            && cur_source_id.as_deref() == Some(job.work.source_novel_id.as_str())
            && cur_path == job.work.path
    });

    let changes_mismatch = job.changes.iter().any(|change| {
        let Some(row) = rows.iter().find(|cur| cur.id == change.id) else {
            return true;
        };
        let expected_path = if committed {
            &change.next_path
        } else {
            &change.path
        };
        let expected_number = if committed {
            &change.next_chapter_number
        } else {
            &change.chapter_number
        };
        let expected_dir = if committed {
            &change.target_relative_dir
        } else {
            &change.source_relative_dir
        };
        let actual_number = row
            .chapter_number
            .as_deref()
            .and_then(canonical_chapter_number_str);
        let dir_mismatch = if committed {
            row.directory.as_deref() != Some(expected_dir.as_str())
        } else {
            row.directory
                .as_deref()
                .is_some_and(|d| d != expected_dir.as_str())
        };
        row.path != *expected_path
            || actual_number.as_deref() != Some(expected_number.as_str())
            || dir_mismatch
    });

    if !work_matches || changes_mismatch {
        return Err(
            "Chapter number recovery does not match the current database. Existing files were retained."
                .to_string(),
        );
    }

    if !committed {
        let cached_fp: Option<String> = sqlx::query_scalar(
            "SELECT fingerprint FROM work_metadata_file_cache WHERE novel_id = ?1",
        )
        .bind(job.work.id)
        .fetch_optional(&mut *conn)
        .await
        .map_err(|err| format!("db source renumber: verify metadata fingerprint: {err}"))?;
        if cached_fp != job.metadata_fingerprint {
            return Err(
                "Work metadata changed after chapter reconciliation was prepared. Existing files were retained."
                    .to_string(),
            );
        }
    }

    Ok(())
}

#[cfg(test)]
pub async fn verify_source_chapter_renumber_recovery_in_conn(
    conn: &mut SqliteConnection,
    job: &SourceChapterRenumberJournalDto,
) -> Result<(), String> {
    validate_source_chapter_renumber_journal(job, false)?;
    verify_source_chapter_renumber_recovery_dto_in_conn(conn, job).await
}

fn inspect_renumber_metadata_files_at_root(
    root: &Path,
    job: &SourceChapterRenumberJournalDto,
    committed: bool,
) -> Result<Vec<(ChapterRenumberMetadataFileDto, Option<String>)>, String> {
    validate_renumber_metadata_files(job.version, &job.work, job.metadata_files.as_deref())?;
    let mut checked = Vec::new();
    for file in job.metadata_files.as_deref().unwrap_or(&[]) {
        if let Some(ref body_b64) = file.body {
            let bytes = decode_base64(body_b64)
                .map_err(|_| "Stored cover backup encoding is invalid.".to_string())?;
            if Some(sha256_hex(&bytes)) != file.sha256 {
                return Err(
                    "Stored cover backup does not match its digest. Existing files were retained."
                        .to_string(),
                );
            }
        }
        let current = read_work_metadata_bytes_at(root, &file.path).map_err(|err| {
            if err.contains("exceeds size limit") {
                "Current cover exceeds the recovery byte limit. Existing files were retained."
                    .to_string()
            } else {
                err
            }
        })?;
        let current_sha256 = current.as_deref().map(sha256_hex);
        let accepted = if committed {
            current_sha256.as_deref() == Some(file.next_sha256.as_str())
        } else {
            current_sha256 == file.sha256
                || current_sha256.as_deref() == Some(file.next_sha256.as_str())
        };
        if !accepted {
            return Err(
                "The cover changed outside chapter reconciliation. Existing files and the recovery backup were retained."
                    .to_string(),
            );
        }
        checked.push((file.clone(), current_sha256));
    }
    Ok(checked)
}

fn pending_renumber_rollback_preparation(
    job: &SourceChapterRenumberJournalDto,
) -> Result<ChapterStorageTransferPreparation, String> {
    if let Some(ref preparation) = job.preparation {
        return to_chapter_storage_transfer_preparation(preparation);
    }
    Ok(ChapterStorageTransferPreparation {
        token: job.operation_id.clone(),
        entries: job
            .changes
            .iter()
            .map(|change| ChapterStorageTransferPreparedEntry {
                entry_id: change.id.to_string(),
                source_relative_dir: change.source_relative_dir.clone(),
                target_relative_dir: change.target_relative_dir.clone(),
                outcome: ChapterStorageTransferOutcome::CopiedSource,
                replaced_target: false,
                content_file: Some(format!("{}/content.html", change.target_relative_dir)),
                content_bytes: 0,
                media_bytes: 0,
            })
            .collect(),
    })
}

fn finish_source_chapter_renumber_files_at_root(
    root: &Path,
    job: &SourceChapterRenumberJournalDto,
) -> Result<(), String> {
    let committed = job.phase == SourceChapterRenumberPhaseDto::Committed;
    let metadata_files = inspect_renumber_metadata_files_at_root(root, job, committed)?;
    if committed {
        let prep_dto = job.preparation.as_ref().ok_or_else(|| {
            "Committed chapter number reconciliation has no storage receipt.".to_string()
        })?;
        let preparation = to_chapter_storage_transfer_preparation(prep_dto)?;
        finalize_chapter_storage_transfer_at_root(root, &preparation)?;
    } else {
        let preparation = pending_renumber_rollback_preparation(job)?;
        rollback_chapter_storage_transfer_at_root(root, &preparation)?;
        for (file, current_sha256) in metadata_files {
            if current_sha256 == file.sha256 {
                continue;
            }
            match &file.body {
                None => remove_work_metadata_file_at(root, &file.path)?,
                Some(body_b64) => {
                    let bytes = decode_base64(body_b64)?;
                    restore_work_metadata_bytes_at(root, &file.path, &bytes)?;
                }
            }
        }
        let metadata_path = format!(
            "contents/{}/{}/novel.json",
            job.work.plugin_id, job.work.source_novel_id
        );
        match &job.metadata_body {
            None => remove_work_metadata_file_at(root, &metadata_path)?,
            Some(body_b64) => {
                let bytes = decode_base64(body_b64)?;
                restore_work_metadata_bytes_at(root, &metadata_path, &bytes)?;
            }
        }
    }
    Ok(())
}

pub async fn finish_source_chapter_renumber_at_root(
    db: &AppDatabase,
    storage_root: Option<&Path>,
    operation_id: &str,
) -> Result<DbMutationEnvelope<()>, String> {
    let job = {
        let mut conn = db
            .writer()
            .acquire()
            .await
            .map_err(|err| format!("db source renumber: acquire connection: {err}"))?;
        let payload: Option<String> =
            sqlx::query_scalar("SELECT payload FROM content_sync_cache WHERE cache_key = ?1")
                .bind(format!("{SOURCE_CHAPTER_RENUMBER_PREFIX}{operation_id}"))
                .fetch_optional(&mut *conn)
                .await
                .map_err(|err| format!("db source renumber: read journal: {err}"))?;
        let Some(payload) = payload else {
            return Ok(DbMutationEnvelope {
                value: (),
                effects: Default::default(),
            });
        };
        let job = parse_source_chapter_renumber_journal(&payload, true)?;
        if job.operation_id != operation_id {
            return Err(
                "Stored chapter number reconciliation is invalid; existing files were retained."
                    .to_string(),
            );
        }
        verify_source_chapter_renumber_recovery_dto_in_conn(&mut conn, &job).await?;
        job
    };

    let root = storage_root
        .ok_or_else(|| "Android media storage folder has not been selected.".to_string())?
        .to_path_buf();
    let job_for_fs = job.clone();
    tokio::task::spawn_blocking(move || {
        finish_source_chapter_renumber_files_at_root(&root, &job_for_fs)
    })
    .await
    .map_err(|err| format!("db source renumber: finish storage task: {err}"))??;

    let op_id = operation_id.to_string();
    with_write_tx(
        db.writer(),
        TxOptions {
            publish_metadata: false,
            notify_content_sync: false,
            ..Default::default()
        },
        move |conn, _ctx| {
            Box::pin(async move {
                sqlx::query("DELETE FROM content_sync_cache WHERE cache_key = ?1")
                    .bind(format!("{SOURCE_CHAPTER_RENUMBER_PREFIX}{op_id}"))
                    .execute(&mut *conn)
                    .await
                    .map_err(|err| format!("db source renumber: delete journal: {err}"))?;
                Ok(())
            })
        },
    )
    .await
}

pub async fn recover_source_chapter_renumbers_at_root(
    db: &AppDatabase,
    storage_root: Option<&Path>,
    work_id: Option<i64>,
) -> Result<DbMutationEnvelope<()>, String> {
    let payloads = {
        let mut conn = db
            .writer()
            .acquire()
            .await
            .map_err(|err| format!("db source renumber: acquire connection: {err}"))?;
        list_source_renumber_journals_in_conn(&mut conn, work_id).await?
    };
    if payloads.is_empty() {
        return Ok(DbMutationEnvelope {
            value: (),
            effects: Default::default(),
        });
    }
    let root = storage_root
        .ok_or_else(|| "Android media storage folder has not been selected.".to_string())?;
    for payload in payloads {
        let job = parse_source_chapter_renumber_journal(&payload, true)?;
        finish_source_chapter_renumber_at_root(db, Some(root), &job.operation_id).await?;
    }
    Ok(DbMutationEnvelope {
        value: (),
        effects: Default::default(),
    })
}

// --- Tauri Commands ---

#[tauri::command]
pub async fn db_source_renumber_inspect_work(
    db: State<'_, AppDatabase>,
    plugin_id: String,
    path: String,
    source_novel_id: Option<String>,
    read_mode: Option<ReadMode>,
) -> Result<Option<SourceRenumberWorkInspectionDto>, String> {
    let mut conn = db
        .pool_for(read_mode.unwrap_or_default())
        .acquire()
        .await
        .map_err(|err| format!("db source renumber: acquire connection: {err}"))?;
    inspect_source_renumber_work_in_conn(&mut conn, &plugin_id, &path, source_novel_id.as_deref())
        .await
}

#[tauri::command]
pub async fn db_source_renumber_read_chapters(
    db: State<'_, AppDatabase>,
    novel_id: i64,
    read_mode: Option<ReadMode>,
) -> Result<Vec<StoredRenumberChapterDto>, String> {
    let mut conn = db
        .pool_for(read_mode.unwrap_or_default())
        .acquire()
        .await
        .map_err(|err| format!("db source renumber: acquire connection: {err}"))?;
    read_renumber_chapters_in_conn(&mut conn, novel_id).await
}

#[tauri::command]
pub async fn db_source_renumber_list_journals(
    db: State<'_, AppDatabase>,
    work_id: Option<i64>,
    read_mode: Option<ReadMode>,
) -> Result<Vec<String>, String> {
    let mut conn = db
        .pool_for(read_mode.unwrap_or_default())
        .acquire()
        .await
        .map_err(|err| format!("db source renumber: acquire connection: {err}"))?;
    list_source_renumber_journals_in_conn(&mut conn, work_id).await
}

#[tauri::command]
pub async fn db_source_renumber_read_journal(
    db: State<'_, AppDatabase>,
    operation_id: String,
    read_mode: Option<ReadMode>,
) -> Result<Option<String>, String> {
    let mut conn = db
        .pool_for(read_mode.unwrap_or_default())
        .acquire()
        .await
        .map_err(|err| format!("db source renumber: acquire connection: {err}"))?;
    sqlx::query_scalar("SELECT payload FROM content_sync_cache WHERE cache_key = ?1")
        .bind(format!("{SOURCE_CHAPTER_RENUMBER_PREFIX}{operation_id}"))
        .fetch_optional(&mut *conn)
        .await
        .map_err(|err| format!("db source renumber: read journal: {err}"))
}

#[tauri::command]
pub async fn db_source_renumber_flush_and_read_work(
    app: AppHandle,
    db: State<'_, AppDatabase>,
    input: FlushAndReadRenumberWorkInputDto,
) -> Result<DbMutationEnvelope<FlushAndReadRenumberWorkResultDto>, String> {
    let metadata_root = MetadataRoot::App(app.clone());
    with_write_tx(
        db.writer(),
        TxOptions {
            publish_metadata: false,
            notify_content_sync: false,
            metadata_root: MetadataRoot::App(app),
            ..Default::default()
        },
        move |conn, ctx| {
            Box::pin(async move {
                let row = sqlx::query(
                    "SELECT id, plugin_id, source_novel_id, path FROM novel WHERE id = ?1",
                )
                .bind(input.work_id)
                .fetch_optional(&mut *conn)
                .await
                .map_err(|err| format!("db source renumber: verify work before flush: {err}"))?;
                let valid = row.as_ref().is_some_and(|r| {
                    r.get::<String, _>("plugin_id") == input.plugin_id
                        && r.get::<String, _>("path") == input.path
                        && r.get::<Option<String>, _>("source_novel_id").as_deref()
                            == Some(input.source_novel_id.as_str())
                });
                if !valid {
                    return Err(
                        "The work changed before its chapter numbers could be reconciled."
                            .to_string(),
                    );
                }
                flush_dirty_in_tx(&metadata_root, conn, ctx, None).await?;
                let stored_chapters = read_renumber_chapters_in_conn(conn, input.work_id).await?;
                let metadata_fingerprint: Option<String> = sqlx::query_scalar(
                    "SELECT fingerprint FROM work_metadata_file_cache WHERE novel_id = ?1",
                )
                .bind(input.work_id)
                .fetch_optional(&mut *conn)
                .await
                .map_err(|err| format!("db source renumber: read flushed fingerprint: {err}"))?;
                Ok(FlushAndReadRenumberWorkResultDto {
                    work: RenumberWorkDto {
                        id: input.work_id,
                        plugin_id: input.plugin_id,
                        source_novel_id: input.source_novel_id,
                        path: input.path,
                    },
                    stored_chapters,
                    metadata_fingerprint,
                })
            })
        },
    )
    .await
}

#[tauri::command]
pub async fn db_source_renumber_create_journal(
    db: State<'_, AppDatabase>,
    input: CreateSourceChapterRenumberJournalInputDto,
) -> Result<DbMutationEnvelope<SourceChapterRenumberJournalDto>, String> {
    with_write_tx(
        db.writer(),
        TxOptions {
            publish_metadata: false,
            notify_content_sync: false,
            ..Default::default()
        },
        move |conn, _ctx| {
            Box::pin(async move { create_source_chapter_renumber_journal_in_tx(conn, &input).await })
        },
    )
    .await
}

#[tauri::command]
pub async fn db_source_renumber_save_journal(
    db: State<'_, AppDatabase>,
    job: SourceChapterRenumberJournalDto,
) -> Result<DbMutationEnvelope<()>, String> {
    with_write_tx(
        db.writer(),
        TxOptions {
            publish_metadata: false,
            notify_content_sync: false,
            ..Default::default()
        },
        move |conn, _ctx| {
            Box::pin(async move { save_source_chapter_renumber_journal_in_tx(conn, &job).await })
        },
    )
    .await
}

#[tauri::command]
pub async fn db_source_renumber_apply_changes(
    app: AppHandle,
    db: State<'_, AppDatabase>,
    novel_id: i64,
    job: SourceChapterRenumberJournalDto,
) -> Result<DbMutationEnvelope<Vec<String>>, String> {
    let metadata_root = MetadataRoot::App(app.clone());
    with_write_tx(
        db.writer(),
        TxOptions::with_app_metadata(app),
        move |conn, ctx| {
            Box::pin(async move {
                let root = metadata_root.resolve()?;
                apply_source_chapter_number_changes_in_tx(
                    root.as_deref(),
                    conn,
                    ctx,
                    novel_id,
                    &job,
                )
                .await
            })
        },
    )
    .await
}

#[tauri::command]
pub async fn db_source_renumber_commit(
    db: State<'_, AppDatabase>,
    job: SourceChapterRenumberJournalDto,
) -> Result<DbMutationEnvelope<()>, String> {
    with_write_tx(
        db.writer(),
        TxOptions {
            publish_metadata: false,
            notify_content_sync: false,
            ..Default::default()
        },
        move |conn, _ctx| {
            Box::pin(async move { commit_source_chapter_renumber_in_tx(conn, &job).await })
        },
    )
    .await
}

#[tauri::command]
pub async fn db_source_renumber_finish(
    app: AppHandle,
    db: State<'_, AppDatabase>,
    operation_id: String,
) -> Result<DbMutationEnvelope<()>, String> {
    let root = crate::chapter_media::optional_media_root(&app)?;
    finish_source_chapter_renumber_at_root(db.inner(), root.as_deref(), &operation_id).await
}

#[tauri::command]
pub async fn db_source_renumber_recover(
    app: AppHandle,
    db: State<'_, AppDatabase>,
    work_id: Option<i64>,
) -> Result<DbMutationEnvelope<()>, String> {
    let root = crate::chapter_media::optional_media_root(&app)?;
    recover_source_chapter_renumbers_at_root(db.inner(), root.as_deref(), work_id).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::test_support::open_test_db;

    #[tokio::test]
    async fn source_renumber_inspect_create_and_verify_recovery_match_db_state() {
        let test_db = open_test_db().await;
        with_write_tx(test_db.db.writer(), TxOptions::default(), |conn, _ctx| {
            Box::pin(async move {
                sqlx::query(
                    "INSERT INTO novel (id, plugin_id, source_novel_id, path, name) \
                     VALUES (7, 'demo-plugin', 'book', '/book', 'Book')",
                )
                .execute(&mut *conn)
                .await
                .unwrap();
                sqlx::query(
                    "INSERT INTO chapter (id, novel_id, path, name, chapter_number, position, is_downloaded) \
                     VALUES (71, 7, 'norea-folder:1000', 'First', '1000', 1, 1)",
                )
                .execute(&mut *conn)
                .await
                .unwrap();
                sqlx::query(
                    "INSERT INTO work_metadata_file_cache (plugin_id, path, novel_id, directory, fingerprint) \
                     VALUES ('demo-plugin', '/book', 7, 'contents/demo-plugin/book', 'fp-1')",
                )
                .execute(&mut *conn)
                .await
                .unwrap();
                Ok(())
            })
        })
        .await
        .unwrap();

        let mut conn = test_db.db.writer().acquire().await.unwrap();
        let inspected =
            inspect_source_renumber_work_in_conn(&mut conn, "demo-plugin", "/book", None)
                .await
                .unwrap()
                .unwrap();
        assert_eq!(inspected.work.id, 7);
        assert!(!inspected.has_composition);
        assert_eq!(inspected.stored_chapters.len(), 1);
        let inspected_by_source_id = inspect_source_renumber_work_in_conn(
            &mut conn,
            "demo-plugin",
            "/renamed-book",
            Some("book"),
        )
        .await
        .unwrap()
        .unwrap();
        assert_eq!(inspected_by_source_id.work.id, 7);
        drop(conn);

        let change = SourceChapterNumberChangeDto {
            id: 71,
            path: "norea-folder:1000".to_string(),
            chapter_number: "1000".to_string(),
            next_path: "/chapter/1000".to_string(),
            next_chapter_number: "1".to_string(),
            source_relative_dir: "contents/demo-plugin/book/1000".to_string(),
            target_relative_dir: "contents/demo-plugin/book/1".to_string(),
            is_downloaded: true,
        };
        let created = with_write_tx(test_db.db.writer(), TxOptions::default(), {
            let work = inspected.work.clone();
            let change = change.clone();
            move |conn, _ctx| {
                Box::pin(async move {
                    create_source_chapter_renumber_journal_in_tx(
                        conn,
                        &CreateSourceChapterRenumberJournalInputDto {
                            operation_id: Some("op-1".to_string()),
                            work,
                            changes: vec![change],
                            metadata_body: None,
                            server_url: Some("https://content.test".to_string()),
                            metadata_files: None,
                            expected_fingerprint: Some(Some("fp-1".to_string())),
                        },
                    )
                    .await
                })
            }
        })
        .await
        .unwrap()
        .value;

        let mut conn = test_db.db.writer().acquire().await.unwrap();
        verify_source_chapter_renumber_recovery_in_conn(&mut conn, &created)
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn source_chapter_renumber_recovery_rolls_back_and_finalizes_covers_and_folders() {
        use crate::chapter_media::{
            prepare_chapter_storage_transfer_at_root, ChapterStorageTransferEntry,
        };
        let test_db = open_test_db().await;
        let root = test_db.dir.path().to_path_buf();
        let pool = test_db.db.writer();

        sqlx::query(
            "INSERT INTO novel (id, plugin_id, source_novel_id, path, name) \
             VALUES (7, 'source', 'book', '/book', 'Book')",
        )
        .execute(pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO chapter (id, novel_id, path, name, position, chapter_number, is_downloaded) \
             VALUES (11, 7, '/chapter/1000', 'First', 1, '1000', 1)",
        )
        .execute(pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO work_metadata_file_cache (plugin_id, path, novel_id, directory, fingerprint) \
             VALUES ('source', '/book', 7, 'contents/source/book', 'fp-before')",
        )
        .execute(pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO work_metadata_directory_cache (chapter_id, novel_id, directory) \
             VALUES (11, 7, 'contents/source/book/1000')",
        )
        .execute(pool)
        .await
        .unwrap();

        let old_meta = br#"{"schemaVersion":1,"identity":{"pluginId":"source","novelId":"book","novelPath":"/book"},"novel":{"name":"Book"},"chapters":{"1000":"First"}}"#;
        let old_cover = b"old-cover-bytes";
        let next_cover = b"next-cover-bytes";
        std::fs::create_dir_all(root.join("contents/source/book/1000")).unwrap();
        std::fs::write(
            root.join("contents/source/book/1000/content.html"),
            b"<p>ch1000</p>",
        )
        .unwrap();
        std::fs::write(root.join("contents/source/book/novel.json"), old_meta).unwrap();
        std::fs::write(root.join("contents/source/book/cover.png"), old_cover).unwrap();

        let op_id = "renumber-op-rollback".to_string();
        let prep = prepare_chapter_storage_transfer_at_root(
            &root,
            vec![ChapterStorageTransferEntry {
                entry_id: "11".to_string(),
                source_relative_dir: "contents/source/book/1000".to_string(),
                target_relative_dir: "contents/source/book/1".to_string(),
            }],
            &op_id,
            true,
            false,
        )
        .unwrap();

        let job_value: SourceChapterRenumberJournalDto = serde_json::from_value(serde_json::json!({
            "version": 2,
            "operationId": op_id,
            "phase": "preparing",
            "work": { "id": 7, "pluginId": "source", "sourceNovelId": "book", "path": "/book" },
            "changes": [{
                "id": 11,
                "path": "/chapter/1000",
                "chapterNumber": "1000",
                "nextPath": "/chapter/1000",
                "nextChapterNumber": "1",
                "sourceRelativeDir": "contents/source/book/1000",
                "targetRelativeDir": "contents/source/book/1",
                "isDownloaded": true
            }],
            "metadataBody": encode_base64(old_meta),
            "metadataFingerprint": "fp-before",
            "serverUrl": null,
            "preparation": {
                "token": prep.token,
                "entries": [{
                    "entryId": "11",
                    "sourceRelativeDir": "contents/source/book/1000",
                    "targetRelativeDir": "contents/source/book/1",
                    "outcome": "copiedSource",
                    "replacedTarget": false,
                    "contentFile": "contents/source/book/1/content.html",
                    "contentBytes": prep.entries[0].content_bytes,
                    "mediaBytes": prep.entries[0].media_bytes
                }]
            },
            "metadataFiles": [{
                "path": "contents/source/book/cover.png",
                "body": encode_base64(old_cover),
                "sha256": sha256_hex(old_cover),
                "nextSha256": sha256_hex(next_cover)
            }]
        }))
        .unwrap();
        with_write_tx(pool, TxOptions::default(), {
            let job_value = job_value.clone();
            move |conn, _ctx| {
                Box::pin(async move {
                    save_source_chapter_renumber_journal_in_tx(conn, &job_value).await
                })
            }
        })
        .await
        .unwrap();

        // Unexpected cover edit stops recovery without touching files or journal.
        std::fs::write(root.join("contents/source/book/cover.png"), b"foreign-cover").unwrap();
        let err = recover_source_chapter_renumbers_at_root(&test_db.db, Some(&root), None)
            .await
            .unwrap_err();
        assert!(err.contains("cover changed outside"));
        assert!(root.join("contents/source/book/1/content.html").is_file());
        assert!(root.join("contents/source/book/1000/content.html").is_file());

        // Expected intended cover + updated novel.json rolls back cleanly to pre-reconciliation state.
        std::fs::write(root.join("contents/source/book/cover.png"), next_cover).unwrap();
        std::fs::write(root.join("contents/source/book/novel.json"), b"{}").unwrap();
        recover_source_chapter_renumbers_at_root(&test_db.db, Some(&root), None)
            .await
            .unwrap();
        assert!(!root.join("contents/source/book/1").exists());
        assert_eq!(
            std::fs::read(root.join("contents/source/book/1000/content.html")).unwrap(),
            b"<p>ch1000</p>"
        );
        assert_eq!(
            std::fs::read(root.join("contents/source/book/cover.png")).unwrap(),
            old_cover
        );
        assert_eq!(
            std::fs::read(root.join("contents/source/book/novel.json")).unwrap(),
            old_meta
        );

        // 2. Committed renumber finalization removes old source copy and preserves target + new cover.
        let op_commit = "renumber-op-commit".to_string();
        let prep2 = prepare_chapter_storage_transfer_at_root(
            &root,
            vec![ChapterStorageTransferEntry {
                entry_id: "11".to_string(),
                source_relative_dir: "contents/source/book/1000".to_string(),
                target_relative_dir: "contents/source/book/1".to_string(),
            }],
            &op_commit,
            true,
            false,
        )
        .unwrap();
        std::fs::write(root.join("contents/source/book/cover.png"), next_cover).unwrap();
        let committed_job: SourceChapterRenumberJournalDto = serde_json::from_value(serde_json::json!({
            "version": 2,
            "operationId": op_commit,
            "phase": "committed",
            "work": { "id": 7, "pluginId": "source", "sourceNovelId": "book", "path": "/book" },
            "changes": [{
                "id": 11,
                "path": "/chapter/1000",
                "chapterNumber": "1000",
                "nextPath": "/chapter/1000",
                "nextChapterNumber": "1",
                "sourceRelativeDir": "contents/source/book/1000",
                "targetRelativeDir": "contents/source/book/1",
                "isDownloaded": true
            }],
            "metadataBody": encode_base64(old_meta),
            "metadataFingerprint": "fp-before",
            "serverUrl": null,
            "preparation": {
                "token": prep2.token,
                "entries": [{
                    "entryId": "11",
                    "sourceRelativeDir": "contents/source/book/1000",
                    "targetRelativeDir": "contents/source/book/1",
                    "outcome": "copiedSource",
                    "replacedTarget": false,
                    "contentFile": "contents/source/book/1/content.html",
                    "contentBytes": prep2.entries[0].content_bytes,
                    "mediaBytes": prep2.entries[0].media_bytes
                }]
            },
            "metadataFiles": [{
                "path": "contents/source/book/cover.png",
                "body": encode_base64(old_cover),
                "sha256": sha256_hex(old_cover),
                "nextSha256": sha256_hex(next_cover)
            }]
        }))
        .unwrap();
        with_write_tx(pool, TxOptions::default(), move |conn, _ctx| {
            Box::pin(async move {
                sqlx::query("UPDATE chapter SET chapter_number = '1' WHERE id = 11")
                    .execute(&mut *conn)
                    .await
                    .map_err(|err| err.to_string())?;
                sqlx::query(
                    "UPDATE work_metadata_directory_cache SET directory = 'contents/source/book/1' WHERE chapter_id = 11",
                )
                .execute(&mut *conn)
                .await
                .map_err(|err| err.to_string())?;
                save_source_chapter_renumber_journal_in_tx(conn, &committed_job).await
            })
        })
        .await
        .unwrap();

        recover_source_chapter_renumbers_at_root(&test_db.db, Some(&root), None)
            .await
            .unwrap();
        assert!(!root.join("contents/source/book/1000").exists());
        assert_eq!(
            std::fs::read(root.join("contents/source/book/1/content.html")).unwrap(),
            b"<p>ch1000</p>"
        );
        assert_eq!(
            std::fs::read(root.join("contents/source/book/cover.png")).unwrap(),
            next_cover
        );
        test_db.db.close().await;
    }

    #[tokio::test]
    async fn source_chapter_renumber_recovery_handles_overlapping_shifts_for_rollback_and_commit() {
        use crate::chapter_media::{
            prepare_chapter_storage_transfer_at_root, ChapterStorageTransferEntry,
        };
        let test_db = open_test_db().await;
        let root = test_db.dir.path().to_path_buf();
        let pool = test_db.db.writer();

        sqlx::query(
            "INSERT INTO novel (id, plugin_id, source_novel_id, path, name) \
             VALUES (9, 'source', 'shifted', '/shifted', 'Shifted')",
        )
        .execute(pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO chapter (id, novel_id, path, name, position, chapter_number, is_downloaded) VALUES \
             (91, 9, '/ch/1', 'One', 1, '1', 1), \
             (92, 9, '/ch/2', 'Two', 2, '2', 1)",
        )
        .execute(pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO work_metadata_file_cache (plugin_id, path, novel_id, directory, fingerprint) \
             VALUES ('source', '/shifted', 9, 'contents/source/shifted', 'fp-shift')",
        )
        .execute(pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO work_metadata_directory_cache (chapter_id, novel_id, directory) VALUES \
             (91, 9, 'contents/source/shifted/1'), \
             (92, 9, 'contents/source/shifted/2')",
        )
        .execute(pool)
        .await
        .unwrap();

        let old_meta = br#"{"schemaVersion":1,"identity":{"pluginId":"source","novelId":"shifted","novelPath":"/shifted"},"novel":{"name":"Shifted"},"chapters":{"1":"One","2":"Two"}}"#;
        std::fs::create_dir_all(root.join("contents/source/shifted/1")).unwrap();
        std::fs::create_dir_all(root.join("contents/source/shifted/2")).unwrap();
        std::fs::write(root.join("contents/source/shifted/1/content.html"), b"body-1").unwrap();
        std::fs::write(root.join("contents/source/shifted/2/content.html"), b"body-2").unwrap();
        std::fs::write(root.join("contents/source/shifted/novel.json"), old_meta).unwrap();

        let make_entries = || {
            vec![
                ChapterStorageTransferEntry {
                    entry_id: "91".to_string(),
                    source_relative_dir: "contents/source/shifted/1".to_string(),
                    target_relative_dir: "contents/source/shifted/2".to_string(),
                },
                ChapterStorageTransferEntry {
                    entry_id: "92".to_string(),
                    source_relative_dir: "contents/source/shifted/2".to_string(),
                    target_relative_dir: "contents/source/shifted/3".to_string(),
                },
            ]
        };

        // 1. Uncommitted overlapping shift rolls back completely to 1=body-1, 2=body-2, 3 absent.
        let op_rb = "overlap-shift-rb";
        let prep_rb = prepare_chapter_storage_transfer_at_root(&root, make_entries(), op_rb, true, false)
            .expect("prepare overlapping rollback");
        let rb_job: SourceChapterRenumberJournalDto = serde_json::from_value(serde_json::json!({
            "version": 1,
            "operationId": op_rb,
            "phase": "preparing",
            "work": { "id": 9, "pluginId": "source", "sourceNovelId": "shifted", "path": "/shifted" },
            "changes": [
                {
                    "id": 91, "path": "/ch/1", "chapterNumber": "1",
                    "nextPath": "/ch/1", "nextChapterNumber": "2",
                    "sourceRelativeDir": "contents/source/shifted/1",
                    "targetRelativeDir": "contents/source/shifted/2",
                    "isDownloaded": true
                },
                {
                    "id": 92, "path": "/ch/2", "chapterNumber": "2",
                    "nextPath": "/ch/2", "nextChapterNumber": "3",
                    "sourceRelativeDir": "contents/source/shifted/2",
                    "targetRelativeDir": "contents/source/shifted/3",
                    "isDownloaded": true
                }
            ],
            "metadataBody": encode_base64(old_meta),
            "metadataFingerprint": "fp-shift",
            "serverUrl": null,
            "preparation": {
                "token": prep_rb.token,
                "entries": prep_rb.entries.iter().map(|e| serde_json::json!({
                    "entryId": e.entry_id,
                    "sourceRelativeDir": e.source_relative_dir,
                    "targetRelativeDir": e.target_relative_dir,
                    "outcome": "copiedSource",
                    "replacedTarget": false,
                    "contentFile": e.content_file,
                    "contentBytes": e.content_bytes,
                    "mediaBytes": e.media_bytes
                })).collect::<Vec<_>>()
            }
        }))
        .unwrap();
        with_write_tx(pool, TxOptions::default(), move |conn, _ctx| {
            Box::pin(async move { save_source_chapter_renumber_journal_in_tx(conn, &rb_job).await })
        })
        .await
        .unwrap();

        recover_source_chapter_renumbers_at_root(&test_db.db, Some(&root), None)
            .await
            .expect("rollback overlapping shift journal");
        assert_eq!(std::fs::read(root.join("contents/source/shifted/1/content.html")).unwrap(), b"body-1");
        assert_eq!(std::fs::read(root.join("contents/source/shifted/2/content.html")).unwrap(), b"body-2");
        assert!(!root.join("contents/source/shifted/3").exists());

        // 2. Committed overlapping shift finalizes cleanly and is idempotent on repeated recovery.
        let op_cm = "overlap-shift-commit";
        let prep_cm = prepare_chapter_storage_transfer_at_root(&root, make_entries(), op_cm, true, false)
            .expect("prepare overlapping commit");
        let cm_job: SourceChapterRenumberJournalDto = serde_json::from_value(serde_json::json!({
            "version": 1,
            "operationId": op_cm,
            "phase": "committed",
            "work": { "id": 9, "pluginId": "source", "sourceNovelId": "shifted", "path": "/shifted" },
            "changes": [
                {
                    "id": 91, "path": "/ch/1", "chapterNumber": "1",
                    "nextPath": "/ch/1", "nextChapterNumber": "2",
                    "sourceRelativeDir": "contents/source/shifted/1",
                    "targetRelativeDir": "contents/source/shifted/2",
                    "isDownloaded": true
                },
                {
                    "id": 92, "path": "/ch/2", "chapterNumber": "2",
                    "nextPath": "/ch/2", "nextChapterNumber": "3",
                    "sourceRelativeDir": "contents/source/shifted/2",
                    "targetRelativeDir": "contents/source/shifted/3",
                    "isDownloaded": true
                }
            ],
            "metadataBody": encode_base64(old_meta),
            "metadataFingerprint": "fp-shift",
            "serverUrl": null,
            "preparation": {
                "token": prep_cm.token,
                "entries": prep_cm.entries.iter().map(|e| serde_json::json!({
                    "entryId": e.entry_id,
                    "sourceRelativeDir": e.source_relative_dir,
                    "targetRelativeDir": e.target_relative_dir,
                    "outcome": "copiedSource",
                    "replacedTarget": false,
                    "contentFile": e.content_file,
                    "contentBytes": e.content_bytes,
                    "mediaBytes": e.media_bytes
                })).collect::<Vec<_>>()
            }
        }))
        .unwrap();
        with_write_tx(pool, TxOptions::default(), move |conn, _ctx| {
            Box::pin(async move {
                sqlx::query("UPDATE chapter SET chapter_number = '2' WHERE id = 91")
                    .execute(&mut *conn)
                    .await
                    .map_err(|err| err.to_string())?;
                sqlx::query("UPDATE chapter SET chapter_number = '3' WHERE id = 92")
                    .execute(&mut *conn)
                    .await
                    .map_err(|err| err.to_string())?;
                sqlx::query(
                    "UPDATE work_metadata_directory_cache SET directory = 'contents/source/shifted/2' WHERE chapter_id = 91",
                )
                .execute(&mut *conn)
                .await
                .map_err(|err| err.to_string())?;
                sqlx::query(
                    "UPDATE work_metadata_directory_cache SET directory = 'contents/source/shifted/3' WHERE chapter_id = 92",
                )
                .execute(&mut *conn)
                .await
                .map_err(|err| err.to_string())?;
                save_source_chapter_renumber_journal_in_tx(conn, &cm_job).await
            })
        })
        .await
        .unwrap();

        recover_source_chapter_renumbers_at_root(&test_db.db, Some(&root), None)
            .await
            .expect("finalize overlapping shift journal");
        recover_source_chapter_renumbers_at_root(&test_db.db, Some(&root), None)
            .await
            .expect("idempotent second recovery");
        assert!(!root.join("contents/source/shifted/1").exists());
        assert_eq!(std::fs::read(root.join("contents/source/shifted/2/content.html")).unwrap(), b"body-1");
        assert_eq!(std::fs::read(root.join("contents/source/shifted/3/content.html")).unwrap(), b"body-2");

        test_db.db.close().await;
    }
}
