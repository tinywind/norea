use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use sqlx::{QueryBuilder, Row, Sqlite, SqliteConnection, SqlitePool};
use tauri::{AppHandle, Emitter, Runtime, State};

use crate::chapter_media::{clear_downloaded_chapter_artifacts, ChapterMediaClearContext};
use crate::database::AppDatabase;
use crate::db::tx::{with_write_tx, MetadataRoot, TxOptions};
use crate::db::{DbMutationEffects, DbMutationEnvelope, ReadMode};

const DOWNLOAD_CACHE_DELETE_PROGRESS_EVENT: &str = "download-cache-delete-progress";
const DELETE_BATCH_SIZE: usize = 50;

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadCacheDeleteWorkRequest {
    id: String,
    scope: String,
    target_ids: Vec<i64>,
    title: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadCacheDeleteWork {
    id: String,
    scope: String,
    target_ids: Vec<i64>,
    title: Option<String>,
    status: String,
    total: i64,
    completed: i64,
    failed: i64,
    error: Option<String>,
    cancel_requested: bool,
    created_at_ms: i64,
    updated_at_ms: i64,
    started_at_ms: Option<i64>,
    finished_at_ms: Option<i64>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadCacheDeleteResult {
    work_id: String,
    total: i64,
    deleted: i64,
    failed: i64,
    cancelled: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct DownloadCacheDeleteProgressEvent {
    work_id: String,
    status: String,
    total: i64,
    completed: i64,
    failed: i64,
    error: Option<String>,
}

#[derive(Debug, Clone)]
struct DownloadCacheChapterRow {
    chapter_id: i64,
    novel_id: i64,
    source_id: String,
    source_novel_id: Option<String>,
    novel_name: String,
    chapter_number: Option<String>,
    chapter_name: String,
    chapter_position: i64,
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis().min(i64::MAX as u128) as i64)
        .unwrap_or(0)
}

fn is_supported_scope(scope: &str) -> bool {
    matches!(scope, "chapter" | "novel" | "all")
}

fn normalize_target_ids(scope: &str, target_ids: Vec<i64>) -> Result<Vec<i64>, String> {
    if !is_supported_scope(scope) {
        return Err(format!(
            "download cache: unsupported delete scope '{scope}'"
        ));
    }
    if scope == "all" {
        return Ok(Vec::new());
    }
    let mut ids: Vec<i64> = target_ids.into_iter().filter(|id| *id > 0).collect();
    ids.sort_unstable();
    ids.dedup();
    if ids.is_empty() {
        return Err("download cache: delete target ids are empty".to_string());
    }
    Ok(ids)
}

fn parse_target_ids(raw: &str) -> Result<Vec<i64>, String> {
    serde_json::from_str(raw).map_err(|err| format!("download cache: parse target ids: {err}"))
}

fn work_tx_options() -> TxOptions {
    TxOptions {
        remote_content_sync: false,
        notify_content_sync: false,
        busy_begin_retries: 3,
        publish_metadata: false,
        ..TxOptions::default()
    }
}

fn work_from_row(row: sqlx::sqlite::SqliteRow) -> Result<DownloadCacheDeleteWork, String> {
    let target_ids_json: String = row
        .try_get("target_ids_json")
        .map_err(|err| format!("download cache: read work targets: {err}"))?;
    Ok(DownloadCacheDeleteWork {
        id: row
            .try_get("id")
            .map_err(|err| format!("download cache: read work id: {err}"))?,
        scope: row
            .try_get("scope")
            .map_err(|err| format!("download cache: read work scope: {err}"))?,
        target_ids: parse_target_ids(&target_ids_json)?,
        title: row
            .try_get("title")
            .map_err(|err| format!("download cache: read work title: {err}"))?,
        status: row
            .try_get("status")
            .map_err(|err| format!("download cache: read work status: {err}"))?,
        total: row
            .try_get("total")
            .map_err(|err| format!("download cache: read work total: {err}"))?,
        completed: row
            .try_get("completed")
            .map_err(|err| format!("download cache: read work completed: {err}"))?,
        failed: row
            .try_get("failed")
            .map_err(|err| format!("download cache: read work failed: {err}"))?,
        error: row
            .try_get("error")
            .map_err(|err| format!("download cache: read work error: {err}"))?,
        cancel_requested: row
            .try_get::<i64, _>("cancel_requested")
            .map_err(|err| format!("download cache: read work cancel flag: {err}"))?
            == 1,
        created_at_ms: row
            .try_get("created_at_ms")
            .map_err(|err| format!("download cache: read work created time: {err}"))?,
        updated_at_ms: row
            .try_get("updated_at_ms")
            .map_err(|err| format!("download cache: read work updated time: {err}"))?,
        started_at_ms: row
            .try_get("started_at_ms")
            .map_err(|err| format!("download cache: read work started time: {err}"))?,
        finished_at_ms: row
            .try_get("finished_at_ms")
            .map_err(|err| format!("download cache: read work finished time: {err}"))?,
    })
}

async fn get_work(
    executor: impl sqlx::Executor<'_, Database = Sqlite>,
    work_id: &str,
) -> Result<DownloadCacheDeleteWork, String> {
    let row = sqlx::query(
        r#"
        SELECT
          id,
          scope,
          target_ids_json,
          title,
          status,
          total,
          completed,
          failed,
          error,
          cancel_requested,
          created_at_ms,
          updated_at_ms,
          started_at_ms,
          finished_at_ms
        FROM download_cache_work
        WHERE id = ?1
        "#,
    )
    .bind(work_id)
    .fetch_optional(executor)
    .await
    .map_err(|err| format!("download cache: load work: {err}"))?;
    match row {
        Some(row) => work_from_row(row),
        None => Err("download cache: delete work not found".to_string()),
    }
}

fn push_target_filter(
    query: &mut QueryBuilder<Sqlite>,
    scope: &str,
    target_ids: &[i64],
) -> Result<(), String> {
    match scope {
        "all" => Ok(()),
        "chapter" => {
            if target_ids.is_empty() {
                return Err("download cache: chapter delete target ids are empty".to_string());
            }
            query.push(" AND c.id IN (");
            let mut separated = query.separated(", ");
            for id in target_ids {
                separated.push_bind(*id);
            }
            separated.push_unseparated(")");
            Ok(())
        }
        "novel" => {
            if target_ids.is_empty() {
                return Err("download cache: novel delete target ids are empty".to_string());
            }
            query.push(" AND c.novel_id IN (");
            let mut separated = query.separated(", ");
            for id in target_ids {
                separated.push_bind(*id);
            }
            separated.push_unseparated(")");
            Ok(())
        }
        _ => Err(format!(
            "download cache: unsupported delete scope '{scope}'"
        )),
    }
}

async fn select_target_chapters(
    pool: &SqlitePool,
    work: &DownloadCacheDeleteWork,
) -> Result<Vec<DownloadCacheChapterRow>, String> {
    let mut query = QueryBuilder::<Sqlite>::new(
        r#"
        SELECT
          c.id             AS chapter_id,
          c.novel_id       AS novel_id,
          n.plugin_id      AS source_id,
          n.source_novel_id AS source_novel_id,
          n.name           AS novel_name,
          c.chapter_number AS chapter_number,
          c.name           AS chapter_name,
          c.position       AS chapter_position
        FROM chapter c
        JOIN novel n ON n.id = c.novel_id
        WHERE n.is_local = 0
          AND (c.is_downloaded = 1 OR c.content_bytes > 0 OR c.media_repair_needed = 1)
        "#,
    );
    push_target_filter(&mut query, &work.scope, &work.target_ids)?;
    query.push(" ORDER BY c.novel_id, c.position, c.id");

    let rows = query
        .build()
        .fetch_all(pool)
        .await
        .map_err(|err| format!("download cache: select target chapters: {err}"))?;

    rows.into_iter()
        .map(|row| {
            Ok(DownloadCacheChapterRow {
                chapter_id: row
                    .try_get("chapter_id")
                    .map_err(|err| format!("download cache: read chapter id: {err}"))?,
                novel_id: row
                    .try_get("novel_id")
                    .map_err(|err| format!("download cache: read novel id: {err}"))?,
                source_id: row
                    .try_get("source_id")
                    .map_err(|err| format!("download cache: read source id: {err}"))?,
                source_novel_id: row
                    .try_get::<Option<String>, _>("source_novel_id")
                    .map_err(|err| format!("download cache: read plugin-owned novel id: {err}"))?,
                novel_name: row
                    .try_get("novel_name")
                    .map_err(|err| format!("download cache: read novel name: {err}"))?,
                chapter_number: row
                    .try_get("chapter_number")
                    .map_err(|err| format!("download cache: read chapter number: {err}"))?,
                chapter_name: row
                    .try_get("chapter_name")
                    .map_err(|err| format!("download cache: read chapter name: {err}"))?,
                chapter_position: row
                    .try_get("chapter_position")
                    .map_err(|err| format!("download cache: read chapter position: {err}"))?,
            })
        })
        .collect()
}

async fn mark_work_running(pool: &SqlitePool, work_id: &str, total: i64) -> Result<bool, String> {
    let now = now_ms();
    sqlx::query(
        r#"
        UPDATE download_cache_work
        SET
          status = 'running',
          total = ?2,
          completed = 0,
          failed = 0,
          error = NULL,
          cancel_requested = 0,
          started_at_ms = COALESCE(started_at_ms, ?3),
          finished_at_ms = NULL,
          updated_at_ms = ?3
        WHERE id = ?1
          AND status IN ('queued', 'running')
          AND cancel_requested = 0
        "#,
    )
    .bind(work_id)
    .bind(total)
    .bind(now)
    .execute(pool)
    .await
    .map(|result| result.rows_affected() > 0)
    .map_err(|err| format!("download cache: mark work running: {err}"))
}

async fn update_work_progress(
    executor: impl sqlx::Executor<'_, Database = Sqlite>,
    work_id: &str,
    completed: i64,
    failed: i64,
) -> Result<(), String> {
    sqlx::query(
        r#"
        UPDATE download_cache_work
        SET completed = ?2,
            failed = ?3,
            updated_at_ms = ?4
        WHERE id = ?1
        "#,
    )
    .bind(work_id)
    .bind(completed)
    .bind(failed)
    .bind(now_ms())
    .execute(executor)
    .await
    .map(|_| ())
    .map_err(|err| format!("download cache: update work progress: {err}"))
}

async fn finish_work(
    pool: &SqlitePool,
    work_id: &str,
    status: &str,
    completed: i64,
    failed: i64,
    error: Option<&str>,
) -> Result<(), String> {
    let now = now_ms();
    sqlx::query(
        r#"
        UPDATE download_cache_work
        SET
          status = ?2,
          completed = ?3,
          failed = ?4,
          error = ?5,
          finished_at_ms = ?6,
          updated_at_ms = ?6
        WHERE id = ?1
        "#,
    )
    .bind(work_id)
    .bind(status)
    .bind(completed)
    .bind(failed)
    .bind(error)
    .bind(now)
    .execute(pool)
    .await
    .map(|_| ())
    .map_err(|err| format!("download cache: finish work: {err}"))
}

async fn cancel_requested(pool: &SqlitePool, work_id: &str) -> Result<bool, String> {
    let row = sqlx::query("SELECT cancel_requested FROM download_cache_work WHERE id = ?1")
        .bind(work_id)
        .fetch_optional(pool)
        .await
        .map_err(|err| format!("download cache: read cancel flag: {err}"))?;
    Ok(row
        .and_then(|row| row.try_get::<i64, _>("cancel_requested").ok())
        .unwrap_or(0)
        == 1)
}

async fn mark_chapters_deleted_in_tx(
    conn: &mut SqliteConnection,
    chapter_ids: &[i64],
) -> Result<i64, String> {
    if chapter_ids.is_empty() {
        return Ok(0);
    }

    let mut query = QueryBuilder::<Sqlite>::new(
        r#"
        UPDATE chapter
        SET
          content_bytes = 0,
          media_bytes = 0,
          media_repair_needed = 0,
          media_bytes_checked_at = NULL,
          is_downloaded = 0,
          updated_at = unixepoch()
        WHERE id IN (
        "#,
    );
    let mut separated = query.separated(", ");
    for chapter_id in chapter_ids {
        separated.push_bind(*chapter_id);
    }
    separated.push_unseparated(")");

    query
        .build()
        .execute(&mut *conn)
        .await
        .map(|result| result.rows_affected().min(i64::MAX as u64) as i64)
        .map_err(|err| format!("download cache: mark chapters deleted: {err}"))
}

async fn clear_artifact_batch<R: Runtime>(
    app: AppHandle<R>,
    rows: Vec<DownloadCacheChapterRow>,
) -> Result<(Vec<i64>, Vec<String>), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let mut deleted = Vec::new();
        let mut errors = Vec::new();
        for row in rows {
            let context = ChapterMediaClearContext {
                chapter_id: row.chapter_id,
                novel_id: Some(row.novel_id),
                source_id: Some(row.source_id),
                novel_name: Some(row.novel_name),
                source_novel_id: row.source_novel_id,
                chapter_number: row.chapter_number,
                chapter_name: Some(row.chapter_name),
                chapter_position: Some(row.chapter_position),
            };
            match clear_downloaded_chapter_artifacts(&app, &context) {
                Ok(()) => deleted.push(row.chapter_id),
                Err(error) => errors.push(format!("chapter {}: {error}", row.chapter_id)),
            }
        }
        (deleted, errors)
    })
    .await
    .map_err(|err| format!("download cache: artifact worker: {err}"))
}

fn emit_progress<R: Runtime>(
    app: &AppHandle<R>,
    work_id: &str,
    status: &str,
    total: i64,
    completed: i64,
    failed: i64,
    error: Option<String>,
) {
    let event = DownloadCacheDeleteProgressEvent {
        work_id: work_id.to_string(),
        status: status.to_string(),
        total,
        completed,
        failed,
        error,
    };
    if let Err(err) = app.emit(DOWNLOAD_CACHE_DELETE_PROGRESS_EVENT, event) {
        log::warn!("[download-cache] failed to emit delete progress: {err}");
    }
}

#[tauri::command]
pub async fn download_cache_delete_work_enqueue(
    db: State<'_, AppDatabase>,
    request: DownloadCacheDeleteWorkRequest,
) -> Result<DbMutationEnvelope<DownloadCacheDeleteWork>, String> {
    let work_id = request.id.trim().to_string();
    if work_id.is_empty() {
        return Err("download cache: delete work id is empty".to_string());
    }
    let scope = request.scope.trim().to_string();
    let target_ids = normalize_target_ids(&scope, request.target_ids)?;
    let target_ids_json = serde_json::to_string(&target_ids)
        .map_err(|err| format!("download cache: serialize target ids: {err}"))?;
    let title = request.title;
    let now = now_ms();

    with_write_tx(db.writer(), work_tx_options(), move |conn, _ctx| {
        Box::pin(async move {
            sqlx::query(
                r#"
                INSERT INTO download_cache_work (
                  id,
                  scope,
                  target_ids_json,
                  title,
                  status,
                  total,
                  completed,
                  failed,
                  error,
                  cancel_requested,
                  created_at_ms,
                  updated_at_ms,
                  started_at_ms,
                  finished_at_ms
                )
                VALUES (?1, ?2, ?3, ?4, 'queued', 0, 0, 0, NULL, 0, ?5, ?5, NULL, NULL)
                ON CONFLICT(id) DO UPDATE SET
                  scope = excluded.scope,
                  target_ids_json = excluded.target_ids_json,
                  title = excluded.title,
                  status = 'queued',
                  total = 0,
                  completed = 0,
                  failed = 0,
                  error = NULL,
                  cancel_requested = 0,
                  updated_at_ms = excluded.updated_at_ms,
                  started_at_ms = NULL,
                  finished_at_ms = NULL
                "#,
            )
            .bind(&work_id)
            .bind(&scope)
            .bind(target_ids_json)
            .bind(title)
            .bind(now)
            .execute(&mut *conn)
            .await
            .map_err(|err| format!("download cache: enqueue delete work: {err}"))?;

            get_work(&mut *conn, &work_id).await
        })
    })
    .await
}

#[tauri::command]
pub async fn download_cache_delete_work_list_resumable(
    db: State<'_, AppDatabase>,
    read_mode: Option<ReadMode>,
) -> Result<Vec<DownloadCacheDeleteWork>, String> {
    let pool = db.pool_for(read_mode.unwrap_or(ReadMode::Committed));
    let rows = sqlx::query(
        r#"
        SELECT
          id,
          scope,
          target_ids_json,
          title,
          status,
          total,
          completed,
          failed,
          error,
          cancel_requested,
          created_at_ms,
          updated_at_ms,
          started_at_ms,
          finished_at_ms
        FROM download_cache_work
        WHERE status IN ('queued', 'running')
        ORDER BY created_at_ms, id
        "#,
    )
    .fetch_all(pool)
    .await
    .map_err(|err| format!("download cache: list resumable work: {err}"))?;

    rows.into_iter().map(work_from_row).collect()
}

#[tauri::command]
pub async fn download_cache_delete_work_cancel(
    db: State<'_, AppDatabase>,
    work_id: String,
) -> Result<DbMutationEnvelope<()>, String> {
    let trimmed_id = work_id.trim().to_string();
    let now = now_ms();
    with_write_tx(db.writer(), work_tx_options(), move |conn, _ctx| {
        Box::pin(async move {
            sqlx::query(
                r#"
                UPDATE download_cache_work
                SET
                  cancel_requested = 1,
                  status = 'cancelled',
                  finished_at_ms = ?2,
                  updated_at_ms = ?2
                WHERE id = ?1
                  AND status IN ('queued', 'running')
                "#,
            )
            .bind(trimmed_id)
            .bind(now)
            .execute(&mut *conn)
            .await
            .map(|_| ())
            .map_err(|err| format!("download cache: cancel delete work: {err}"))
        })
    })
    .await
}

#[tauri::command]
pub async fn download_cache_delete_work_run(
    app: AppHandle,
    db: State<'_, AppDatabase>,
    work_id: String,
    clear_files: bool,
) -> Result<DbMutationEnvelope<DownloadCacheDeleteResult>, String> {
    let metadata_root = MetadataRoot::App(app.clone());
    run_download_cache_delete_work(app, db, work_id, clear_files, metadata_root).await
}

async fn run_download_cache_delete_work<R: Runtime>(
    app: AppHandle<R>,
    db: State<'_, AppDatabase>,
    work_id: String,
    clear_files: bool,
    metadata_root: MetadataRoot,
) -> Result<DbMutationEnvelope<DownloadCacheDeleteResult>, String> {
    let pool = db.writer().clone();
    let mut combined_effects = DbMutationEffects::default();
    let work = get_work(&pool, work_id.trim()).await?;
    if work.status == "cancelled" {
        return Ok(DbMutationEnvelope {
            value: DownloadCacheDeleteResult {
                work_id: work.id,
                total: work.total,
                deleted: work.completed.saturating_sub(work.failed),
                failed: work.failed,
                cancelled: true,
            },
            effects: combined_effects,
        });
    }

    let rows = select_target_chapters(&pool, &work).await?;
    let total = rows.len().min(i64::MAX as usize) as i64;
    if !mark_work_running(&pool, &work.id, total).await? {
        let current = get_work(&pool, &work.id).await?;
        if current.status == "cancelled" || current.cancel_requested {
            return Ok(DbMutationEnvelope {
                value: DownloadCacheDeleteResult {
                    work_id: current.id,
                    total: current.total,
                    deleted: current.completed.saturating_sub(current.failed),
                    failed: current.failed,
                    cancelled: true,
                },
                effects: combined_effects,
            });
        }
        return Err("download cache: delete work is not runnable".to_string());
    }
    emit_progress(&app, &work.id, "running", total, 0, 0, None);

    let mut completed = 0_i64;
    let mut deleted = 0_i64;
    let mut failed = 0_i64;
    let mut failures: Vec<String> = Vec::new();

    for batch in rows.chunks(DELETE_BATCH_SIZE) {
        if cancel_requested(&pool, &work.id).await? {
            finish_work(&pool, &work.id, "cancelled", completed, failed, None).await?;
            emit_progress(&app, &work.id, "cancelled", total, completed, failed, None);
            return Ok(DbMutationEnvelope {
                value: DownloadCacheDeleteResult {
                    work_id: work.id,
                    total,
                    deleted,
                    failed,
                    cancelled: true,
                },
                effects: combined_effects,
            });
        }

        let successful_ids = if clear_files {
            match clear_artifact_batch(app.clone(), batch.to_vec()).await {
                Ok((ids, errors)) => {
                    failures.extend(errors);
                    ids
                }
                Err(error) => {
                    failures.push(error);
                    Vec::new()
                }
            }
        } else {
            batch.iter().map(|row| row.chapter_id).collect()
        };

        let batch_len = batch.len().min(i64::MAX as usize) as i64;
        let batch_failed = (batch.len().saturating_sub(successful_ids.len())).min(i64::MAX as usize) as i64;
        let next_completed = completed + batch_len;
        let next_failed = failed + batch_failed;

        if !successful_ids.is_empty() {
            let work_id_for_tx = work.id.clone();
            let batch_envelope = with_write_tx(
                &pool,
                TxOptions {
                    metadata_root: metadata_root.clone(),
                    busy_begin_retries: 3,
                    ..TxOptions::default()
                },
                move |conn, _ctx| {
                    Box::pin(async move {
                        let batch_deleted =
                            mark_chapters_deleted_in_tx(conn, &successful_ids).await?;
                        update_work_progress(
                            &mut *conn,
                            &work_id_for_tx,
                            next_completed,
                            next_failed,
                        )
                        .await?;
                        Ok(batch_deleted)
                    })
                },
            )
            .await?;
            deleted += batch_envelope.value;
            combined_effects.merge(batch_envelope.effects);
            completed = next_completed;
            failed = next_failed;
        } else {
            completed = next_completed;
            failed = next_failed;
            update_work_progress(&pool, &work.id, completed, failed).await?;
        }
        emit_progress(&app, &work.id, "running", total, completed, failed, None);
    }

    let status = if failed > 0 { "failed" } else { "succeeded" };
    let error = if failures.is_empty() {
        None
    } else {
        Some(failures.join("; "))
    };
    finish_work(&pool, &work.id, status, completed, failed, error.as_deref()).await?;
    emit_progress(&app, &work.id, status, total, completed, failed, error);

    if failed > 0 {
        return Err(format!(
            "download cache: failed to delete {failed} chapters"
        ));
    }

    Ok(DbMutationEnvelope {
        value: DownloadCacheDeleteResult {
            work_id: work.id,
            total,
            deleted,
            failed,
            cancelled: false,
        },
        effects: combined_effects,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    use std::{
        env,
        ffi::OsString,
        fs,
        path::{Path, PathBuf},
        sync::Mutex,
    };

    use tauri::Manager;

    use crate::db::test_support::open_test_db;

    static ENV_LOCK: Mutex<()> = Mutex::new(());

    struct EnvGuard {
        key: &'static str,
        previous: Option<OsString>,
    }

    impl EnvGuard {
        fn set_path(key: &'static str, value: &Path) -> Self {
            let previous = env::var_os(key);
            env::set_var(key, value);
            Self { key, previous }
        }
    }

    impl Drop for EnvGuard {
        fn drop(&mut self) {
            match &self.previous {
                Some(value) => env::set_var(self.key, value),
                None => env::remove_var(self.key),
            }
        }
    }

    async fn seed_downloaded_novel(
        pool: &SqlitePool,
        novel_id: i64,
        source_novel_id: Option<&str>,
        chapter_count: i64,
    ) {
        sqlx::query(
            r#"
            INSERT INTO novel (id, plugin_id, path, source_novel_id, name, is_local)
            VALUES (?1, 'fixture-source', ?2, ?3, 'Fixture Novel', 0)
            "#,
        )
        .bind(novel_id)
        .bind(format!("fixture/novel/{novel_id}"))
        .bind(source_novel_id)
        .execute(pool)
        .await
        .expect("insert novel");

        for chapter_id in 1..=chapter_count {
            sqlx::query(
                r#"
                INSERT INTO chapter (
                  id,
                  novel_id,
                  path,
                  chapter_number,
                  name,
                  position,
                  is_downloaded,
                  content_bytes,
                  media_bytes,
                  media_repair_needed,
                  media_bytes_checked_at
                )
                VALUES (?1, ?2, ?3, ?4, ?5, ?1, 1, 100, 200, 1, 1234)
                "#,
            )
            .bind(chapter_id)
            .bind(novel_id)
            .bind(format!("/fixture/chapter/{chapter_id}"))
            .bind(chapter_id.to_string())
            .bind(format!("Chapter {chapter_id}"))
            .execute(pool)
            .await
            .expect("insert chapter");
        }

        sqlx::query("DELETE FROM work_metadata_dirty")
            .execute(pool)
            .await
            .expect("clear fixture dirty rows");
    }

    fn content_chapter_dir(media_root: &Path, chapter_id: i64) -> PathBuf {
        media_root
            .join("contents")
            .join("fixture-source")
            .join("fixture-novel")
            .join(chapter_id.to_string())
    }

    fn seed_cache_files(media_root: &Path, chapter_count: i64) -> (PathBuf, PathBuf) {
        let first_legacy_file = media_root.join("1").join("media").join("page.bin");
        let first_content_file = content_chapter_dir(media_root, 1).join("content.html");

        for chapter_id in 1..=chapter_count {
            let legacy_media_dir = media_root.join(chapter_id.to_string()).join("media");
            fs::create_dir_all(&legacy_media_dir).expect("create legacy media dir");
            fs::write(legacy_media_dir.join("page.bin"), [1, 2, 3]).expect("write legacy media");

            let content_dir = content_chapter_dir(media_root, chapter_id);
            fs::create_dir_all(&content_dir).expect("create content dir");
            fs::write(content_dir.join("content.html"), "<p>cached</p>")
                .expect("write content mirror");
            fs::write(content_dir.join("media.zip"), [4, 5, 6]).expect("write content media archive");
        }

        (first_legacy_file, first_content_file)
    }

    #[test]
    fn delete_work_run_clears_bulk_novel_cache_end_to_end() {
        let _env_lock = ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        tauri::async_runtime::block_on(async {
            let temp = tempfile::tempdir().expect("tempdir");
            let _data_guard = EnvGuard::set_path("XDG_DATA_HOME", &temp.path().join("data"));
            let _config_guard = EnvGuard::set_path("XDG_CONFIG_HOME", &temp.path().join("config"));
            let _cache_guard = EnvGuard::set_path("XDG_CACHE_HOME", &temp.path().join("cache"));

            let app = tauri::test::mock_app();
            let test_db = open_test_db().await;
            let pool = test_db.db.writer().clone();
            seed_downloaded_novel(&pool, 7, Some("fixture-novel"), 120).await;
            sqlx::query(
                r#"
                UPDATE chapter
                SET
                  is_downloaded = 0,
                  content_bytes = 0,
                  media_bytes = 0,
                  media_repair_needed = 0
                WHERE id = 120
                "#,
            )
            .execute(&pool)
            .await
            .expect("mark chapter as not downloaded");

            app.manage(test_db.db.clone());

            let media_root = app
                .path()
                .app_data_dir()
                .expect("app data dir")
                .join("chapter-media");
            let (legacy_file, content_file) = seed_cache_files(&media_root, 120);
            let unstored_content_file = content_chapter_dir(&media_root, 120).join("content.html");
            assert!(legacy_file.exists(), "fixture legacy cache should exist");
            assert!(content_file.exists(), "fixture content mirror should exist");
            assert!(unstored_content_file.exists(), "unstored fixture file should exist");

            let work = download_cache_delete_work_enqueue(
                app.state::<AppDatabase>(),
                DownloadCacheDeleteWorkRequest {
                    id: "e2e-delete-novel".to_string(),
                    scope: "novel".to_string(),
                    target_ids: vec![7],
                    title: Some("Fixture Novel".to_string()),
                },
            )
            .await
            .expect("enqueue delete work")
            .value;

            let resumable = download_cache_delete_work_list_resumable(
                app.state::<AppDatabase>(),
                None,
            )
            .await
            .expect("list resumable work on reader pool");
            assert_eq!(resumable.len(), 1);
            assert_eq!(resumable[0].id, work.id);

            let envelope = run_download_cache_delete_work(
                app.handle().clone(),
                app.state::<AppDatabase>(),
                work.id.clone(),
                true,
                MetadataRoot::Path(media_root.clone()),
            )
            .await
            .expect("run delete work");
            let result = envelope.value;

            assert_eq!(result.total, 119);
            assert_eq!(result.deleted, 119);
            assert_eq!(result.failed, 0);
            assert!(!result.cancelled);
            assert!(
                envelope.effects.content_sync_max_sequence.is_some_and(|seq| seq > 0),
                "batch chapter updates must report merged content_sync_max_sequence effects"
            );
            assert!(legacy_file.exists(), "unsupported folders must remain untouched");
            assert!(!content_file.exists(), "content mirror should be removed");
            assert!(unstored_content_file.exists(), "unstored chapter files must not be scanned or deleted");

            let downloaded_count: i64 =
                sqlx::query_scalar("SELECT count(*) FROM chapter WHERE is_downloaded = 1")
                    .fetch_one(&pool)
                    .await
                    .expect("count downloaded chapters");
            assert_eq!(downloaded_count, 0);

            let total_content_bytes: i64 =
                sqlx::query_scalar("SELECT sum(content_bytes) FROM chapter")
                    .fetch_one(&pool)
                    .await
                    .expect("sum content bytes");
            let total_media_bytes: i64 = sqlx::query_scalar("SELECT sum(media_bytes) FROM chapter")
                .fetch_one(&pool)
                .await
                .expect("sum media bytes");
            let repair_count: i64 =
                sqlx::query_scalar("SELECT count(*) FROM chapter WHERE media_repair_needed = 1")
                    .fetch_one(&pool)
                    .await
                    .expect("count repair flags");
            assert_eq!(total_content_bytes, 0);
            assert_eq!(total_media_bytes, 0);
            assert_eq!(repair_count, 0);

            let completed_work = get_work(&pool, "e2e-delete-novel")
                .await
                .expect("load completed work");
            assert_eq!(completed_work.status, "succeeded");
            assert_eq!(completed_work.total, 119);
            assert_eq!(completed_work.completed, 119);
            assert_eq!(completed_work.failed, 0);
            assert!(completed_work.finished_at_ms.is_some());

            let remaining_resumable = download_cache_delete_work_list_resumable(
                app.state::<AppDatabase>(),
                None,
            )
            .await
            .expect("list resumable after completion");
            assert!(remaining_resumable.is_empty());

            test_db.db.close().await;
        });
    }

    #[test]
    fn delete_work_run_handles_null_source_novel_id_and_cancel_returns_envelope() {
        let _env_lock = ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        tauri::async_runtime::block_on(async {
            let temp = tempfile::tempdir().expect("tempdir");
            let _data_guard = EnvGuard::set_path("XDG_DATA_HOME", &temp.path().join("data"));
            let _config_guard = EnvGuard::set_path("XDG_CONFIG_HOME", &temp.path().join("config"));
            let _cache_guard = EnvGuard::set_path("XDG_CACHE_HOME", &temp.path().join("cache"));

            let app = tauri::test::mock_app();
            let test_db = open_test_db().await;
            let pool = test_db.db.writer().clone();
            seed_downloaded_novel(&pool, 9, None, 2).await;
            app.manage(test_db.db.clone());

            let media_root = app
                .path()
                .app_data_dir()
                .expect("app data dir")
                .join("chapter-media");
            fs::create_dir_all(&media_root).expect("create media root");

            let work = download_cache_delete_work_enqueue(
                app.state::<AppDatabase>(),
                DownloadCacheDeleteWorkRequest {
                    id: "null-source-novel-id".to_string(),
                    scope: "novel".to_string(),
                    target_ids: vec![9],
                    title: Some("Null Source Novel ID".to_string()),
                },
            )
            .await
            .expect("enqueue work for novel with NULL source_novel_id")
            .value;

            let envelope = run_download_cache_delete_work(
                app.handle().clone(),
                app.state::<AppDatabase>(),
                work.id.clone(),
                true,
                MetadataRoot::Path(media_root),
            )
            .await
            .expect("bulk cache deletion must succeed when source_novel_id IS NULL");

            assert_eq!(envelope.value.total, 2);
            assert_eq!(envelope.value.deleted, 2);
            assert_eq!(envelope.value.failed, 0);
            assert!(!envelope.value.cancelled);
            assert!(envelope
                .effects
                .content_sync_max_sequence
                .is_some_and(|seq| seq > 0));

            let remaining: i64 = sqlx::query_scalar(
                "SELECT count(*) FROM chapter WHERE novel_id = 9 AND (is_downloaded = 1 OR content_bytes > 0)",
            )
            .fetch_one(test_db.db.reader())
            .await
            .expect("count remaining downloaded chapters");
            assert_eq!(remaining, 0);

            let cancel_work = download_cache_delete_work_enqueue(
                app.state::<AppDatabase>(),
                DownloadCacheDeleteWorkRequest {
                    id: "cancel-me".to_string(),
                    scope: "all".to_string(),
                    target_ids: vec![],
                    title: None,
                },
            )
            .await
            .expect("enqueue cancellable work")
            .value;
            download_cache_delete_work_cancel(
                app.state::<AppDatabase>(),
                cancel_work.id.clone(),
            )
            .await
            .expect("cancel work");
            let cancelled = get_work(test_db.db.reader(), &cancel_work.id)
                .await
                .expect("load cancelled work");
            assert_eq!(cancelled.status, "cancelled");
            assert!(cancelled.cancel_requested);

            test_db.db.close().await;
        });
    }
}
