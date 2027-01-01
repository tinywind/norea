use std::collections::{BTreeMap, HashMap, HashSet};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value as JsonValue};
use sqlx::{AssertSqlSafe, Row, SqliteConnection};
use tauri::{AppHandle, State};

use crate::database::AppDatabase;

use super::chapter_composition::get_chapter_composition_in_tx;
use super::novel::{
    get_novel_by_id_in_conn, reconcile_imported_novel_identity_in_tx, ImportedChapterIdentityDto,
    NovelDetailRecordDto,
};
use super::novel_merge::{
    immutable_summary_proof, is_valid_chapter_payload_inventory,
    normalize_content_server_url_strict, record_pending_novel_merge_in_tx,
    ChapterPayloadInventoryDto, ExplicitSourceContentDiscardDto, IncomingMigrationRecordDto,
    IncomingMigrationStatusDto, NovelMigrationTargetMetadataDto, RecordPendingNovelMergeInputDto,
    WorkMigrationSnapshotDto, WorkMigrationSummaryDto, INCOMING_MIGRATION_CACHE_PREFIX,
    NOVEL_MIGRATION_CACHE_PREFIX,
};
use super::tx::{with_write_tx, MetadataRoot, TxContext, TxOptions};
use super::user_state::{
    core::{
        chapter_reference_dto, chapter_work_dto, has_user_state_schema_in_tx, map_user_chapter_row,
        populate_user_chapter_composition_ids_in_tx, record_chapter_rows_in_tx,
        record_membership_in_tx, record_resume_cleared_in_tx, USER_CHAPTER_SELECT,
    },
    migration::{remap_unattempted_chapter_paths_in_tx, UserStateChapterPathBefore},
    types::{user_state_entity_key, UserStateEntityDto, UserStateWorkReferenceDto},
};
use super::work_metadata::canonical_json_value;
use super::{
    ChapterDirectoryUpdateDto, DbMutationEnvelope, ReadMode, WorkDirectoryUpdateDto,
};

const LOCAL_PLUGIN_ID: &str = "local";
const INCOMING_MIGRATION_CURSOR_PREFIX: &str = "norea-content-incoming-migration-cursor:";
pub const SERVER_CHAPTER_RENUMBER_PREFIX: &str = "norea-content-chapter-number-reconciliation:";
const CATALOG_CACHE_PREFIX: &str = "norea-content-catalog:";
const WORK_SYNC_CACHE_KEY_PREFIX: &str = "norea-content-works:";
const WORK_OVERRIDE_CACHE_PREFIX: &str = "norea-content-overrides:";
const WORK_DELETION_EXCLUSIONS_PREFIX: &str = "norea-content-work-deletions:";
const CHAPTER_DELETION_EXCLUSIONS_PREFIX: &str = "norea-content-deletions:";
const SERVER_NOVEL_SOURCE_PREFIX: &str = "norea-content-source:";
const SERVER_CHAPTER_SOURCE_PREFIX: &str = "norea-content-chapter-source:";
const COMPLETED_NOVEL_MIGRATION_PREFIX: &str = "norea-completed-migration:";
const INCOMING_COVER_REPAIR_PREFIX: &str = "norea-content-incoming-cover-repair:v1:";

fn canonical_finite_number_str(value: Option<&str>) -> Option<String> {
    let trimmed = value?.trim();
    if trimmed.is_empty() {
        return None;
    }
    let parsed: f64 = trimmed.parse().ok()?;
    if !parsed.is_finite() {
        return None;
    }
    if parsed == 0.0 {
        return Some("0".to_string());
    }
    Some(format!("{parsed}"))
}

fn assert_server_chapter_number_matches(
    current: Option<&str>,
    incoming: Option<&str>,
) -> Result<(), String> {
    let from = canonical_finite_number_str(current);
    let to = canonical_finite_number_str(incoming);
    if let (Some(f), Some(t)) = (from, to) {
        if f != t {
            return Err(
                "Synchronize the corrected work metadata before importing its chapters. Existing files were retained."
                    .to_string(),
            );
        }
    }
    Ok(())
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerChapterSummaryInputDto {
    pub chapter_path: String,
    pub name: String,
    pub position: i64,
    #[serde(default)]
    pub chapter_number: Option<String>,
    pub content_type: String,
    pub page: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ContentSyncChapterDto {
    pub chapter_id: i64,
    pub novel_id: i64,
    pub plugin_id: String,
    pub novel_path: String,
    pub source_novel_id: Option<String>,
    pub chapter_path: String,
    pub novel_name: String,
    pub author: Option<String>,
    pub summary: Option<String>,
    pub is_local: bool,
    pub chapter_name: String,
    pub chapter_number: Option<String>,
    pub position: i64,
    pub page: String,
    pub content_type: String,
    pub is_downloaded: bool,
    pub media_repair_needed: bool,
    pub is_download_queued: bool,
    pub content_bytes: i64,
    pub media_bytes: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ContentSyncChapterCursorDto {
    pub novel_id: i64,
    pub position: i64,
    pub chapter_id: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ContentSyncChaptersPageDto {
    pub rows: Vec<ContentSyncChapterDto>,
    pub next_cursor: Option<ContentSyncChapterCursorDto>,
    pub has_more: bool,
    pub total_count: Option<i64>,
}

const DEFAULT_CONTENT_SYNC_CHAPTER_PAGE_LIMIT: u32 = 250;
const MAX_CONTENT_SYNC_CHAPTER_PAGE_LIMIT: u32 = 1000;

fn clamp_content_sync_chapter_page_limit(limit: Option<u32>) -> i64 {
    i64::from(
        limit
            .unwrap_or(DEFAULT_CONTENT_SYNC_CHAPTER_PAGE_LIMIT)
            .clamp(1, MAX_CONTENT_SYNC_CHAPTER_PAGE_LIMIT),
    )
}

fn map_content_sync_chapter_row(row: &sqlx::sqlite::SqliteRow) -> ContentSyncChapterDto {
    ContentSyncChapterDto {
        chapter_id: row.get("chapterId"),
        novel_id: row.get("novelId"),
        plugin_id: row.get("pluginId"),
        novel_path: row.get("novelPath"),
        source_novel_id: row.get("sourceNovelId"),
        chapter_path: row.get("chapterPath"),
        novel_name: row.get("novelName"),
        author: row.get("author"),
        summary: row.get("summary"),
        is_local: row.get::<i64, _>("isLocal") != 0,
        chapter_name: row.get("chapterName"),
        chapter_number: row.get("chapterNumber"),
        position: row.get("position"),
        page: row.get("page"),
        content_type: row.get("contentType"),
        is_downloaded: row.get::<i64, _>("isDownloaded") != 0,
        media_repair_needed: row.get::<i64, _>("mediaRepairNeeded") != 0,
        is_download_queued: row.get::<i64, _>("isDownloadQueued") != 0,
        content_bytes: row.get("contentBytes"),
        media_bytes: row.get("mediaBytes"),
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MigrationWorkIdentityDto {
    pub plugin_id: String,
    pub novel_id: String,
    pub novel_path: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IncomingMigrationLineageWorkSummaryDto {
    pub id: String,
    pub identity: MigrationWorkIdentityDto,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IncomingMigrationLineageSummaryDto {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub legacy_operation_id: Option<String>,
    pub active: bool,
    pub source_work: IncomingMigrationLineageWorkSummaryDto,
    pub target_work: IncomingMigrationLineageWorkSummaryDto,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IncomingMigrationSummaryDto {
    pub version: i64,
    pub server_url: String,
    pub operation_id: String,
    pub sequence: i64,
    pub source: MigrationWorkIdentityDto,
    pub target: MigrationWorkIdentityDto,
    pub status: String,
    pub lineage: IncomingMigrationLineageSummaryDto,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PackageManifestIdentityDto {
    pub plugin_id: String,
    pub novel_id: String,
    pub novel_path: String,
    pub chapter_path: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PackageManifestChapterDto {
    pub name: String,
    pub position: i64,
    #[serde(default)]
    pub chapter_number: Option<String>,
    pub content_type: String,
    pub page: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PackageManifestInputDto {
    pub identity: PackageManifestIdentityDto,
    pub chapter: PackageManifestChapterDto,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportedContentMetadataDto {
    pub novel_id: i64,
    pub chapter_id: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ContentJournalEntryDto {
    pub sequence: i64,
    pub key: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ContentSyncCacheEntryDto {
    pub cache_key: String,
    pub payload: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeleteLocalNovelRecordsInputDto {
    pub id: i64,
    pub plugin_id: String,
    pub source_novel_id: Option<String>,
    pub path: String,
    #[serde(default)]
    pub record_user_state_removal: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NovelIdentityGuardInputDto {
    pub id: i64,
    pub plugin_id: String,
    pub source_novel_id: Option<String>,
    pub path: String,
}

pub async fn is_novel_migration_source_held_in_conn(
    conn: &mut SqliteConnection,
    server_url: &str,
    plugin_id: &str,
    novel_path: &str,
    novel_id: &str,
) -> Result<bool, String> {
    let trimmed = server_url.trim();
    if trimmed.is_empty() {
        return Ok(false);
    }
    let normalized = normalize_content_server_url_strict(trimmed, true)?;
    let raw_trimmed = trimmed.trim_end_matches('/').to_string();

    let held: i64 = sqlx::query_scalar(
        "SELECT EXISTS( \
           SELECT 1 FROM content_sync_cache \
           WHERE cache_key >= 'norea-content-novel-migration:' \
             AND cache_key < 'norea-content-novel-migration;' \
             AND rtrim(json_extract(payload, '$.serverUrl'), '/') IN (?1, ?5) \
             AND json_extract(payload, '$.source.pluginId') = ?2 \
             AND (json_extract(payload, '$.source.novelPath') = ?3 OR json_extract(payload, '$.source.novelId') = ?4) \
           UNION ALL \
           SELECT 1 FROM content_sync_cache \
           WHERE cache_key >= 'norea-content-incoming-migration:' \
             AND cache_key < 'norea-content-incoming-migration;' \
             AND rtrim(json_extract(payload, '$.serverUrl'), '/') IN (?1, ?5) \
             AND json_extract(payload, '$.status') <> 'inactive' \
             AND json_extract(payload, '$.source.pluginId') = ?2 \
             AND (json_extract(payload, '$.source.novelPath') = ?3 OR json_extract(payload, '$.source.novelId') = ?4) \
           UNION ALL \
           SELECT 1 FROM content_sync_cache \
           WHERE cache_key >= 'norea-content-chapter-number-reconciliation:' \
             AND cache_key < 'norea-content-chapter-number-reconciliation;' \
             AND rtrim(json_extract(payload, '$.serverUrl'), '/') IN (?1, ?5) \
             AND json_extract(payload, '$.status') = 'pending' \
             AND json_extract(payload, '$.identity.pluginId') = ?2 \
             AND (json_extract(payload, '$.identity.novelPath') = ?3 OR json_extract(payload, '$.identity.novelId') = ?4) \
         ) AS held",
    )
    .bind(&normalized)
    .bind(plugin_id)
    .bind(novel_path)
    .bind(novel_id)
    .bind(&raw_trimmed)
    .fetch_one(&mut *conn)
    .await
    .map_err(|err| format!("db content sync: check migration source hold: {err}"))?;

    Ok(held != 0)
}

pub async fn cache_server_chapters_in_tx(
    conn: &mut SqliteConnection,
    novel_id: i64,
    chapters: &[ServerChapterSummaryInputDto],
) -> Result<u64, String> {
    let novel_row = sqlx::query("SELECT plugin_id, path FROM novel WHERE id = ?1")
        .bind(novel_id)
        .fetch_optional(&mut *conn)
        .await
        .map_err(|err| format!("db content sync: load novel plugin id: {err}"))?;
    let novel_plugin_id: Option<String> = novel_row.as_ref().map(|r| r.get("plugin_id"));
    let novel_path: Option<String> = novel_row.as_ref().map(|r| r.get("path"));

    let existing_rows =
        sqlx::query("SELECT id, path, chapter_number FROM chapter WHERE novel_id = ?1")
            .bind(novel_id)
            .fetch_all(&mut *conn)
            .await
            .map_err(|err| format!("db content sync: list existing chapters: {err}"))?;

    let mut paths: HashSet<String> = HashSet::with_capacity(existing_rows.len());
    let mut id_by_path: HashMap<String, i64> = HashMap::with_capacity(existing_rows.len());
    let mut by_path: HashMap<String, Option<String>> = HashMap::with_capacity(existing_rows.len());
    let mut numbers: HashMap<String, Vec<String>> = HashMap::new();

    for row in existing_rows {
        let id: i64 = row.get("id");
        let path: String = row.get("path");
        let chapter_number: Option<String> = row.get("chapter_number");
        if let Some(canon) = canonical_finite_number_str(chapter_number.as_deref()) {
            numbers.entry(canon).or_default().push(path.clone());
        }
        paths.insert(path.clone());
        id_by_path.insert(path.clone(), id);
        by_path.insert(path, chapter_number);
    }

    let composition = get_chapter_composition_in_tx(conn, novel_id).await?;
    let included = composition.as_ref().map(|comp| {
        comp.entries
            .iter()
            .filter(|entry| entry.user.included)
            .map(|entry| (entry.path.clone(), entry))
            .collect::<HashMap<_, _>>()
    });

    struct IncomingRow {
        chapter_path: String,
        name: String,
        chapter_number: Option<String>,
        position: i64,
        page: String,
        content_type: String,
    }

    let mut incoming: Vec<IncomingRow> = Vec::new();
    let mut remapped_before: Vec<UserStateChapterPathBefore> = Vec::new();
    let is_local_plugin = novel_plugin_id.as_deref() == Some(LOCAL_PLUGIN_ID);
    let mut rows_affected: u64 = 0;

    for chapter in chapters {
        if let Some(ref inc) = included {
            if !inc.contains_key(&chapter.chapter_path) {
                continue;
            }
        }
        if paths.contains(&chapter.chapter_path) {
            let existing_num = by_path
                .get(&chapter.chapter_path)
                .and_then(|v| v.as_deref());
            assert_server_chapter_number_matches(existing_num, chapter.chapter_number.as_deref())?;
            continue;
        }
        let number = if !is_local_plugin {
            canonical_finite_number_str(chapter.chapter_number.as_deref())
        } else {
            None
        };
        if let Some(ref num) = number {
            if let Some(matches) = numbers.get(num) {
                if !matches.is_empty() {
                    if matches.len() > 1 {
                        return Err(
                            "Server chapter number matches multiple local chapters.".to_string()
                        );
                    }
                    let existing_path = matches[0].clone();
                    if composition.is_none()
                        && !is_local_plugin
                        && existing_path.starts_with("norea-folder:")
                        && !chapter.chapter_path.starts_with("norea-folder:")
                        && !paths.contains(&chapter.chapter_path)
                    {
                        let res = sqlx::query(
                            "UPDATE chapter SET path = ?1, page = CASE WHEN page = '' THEN ?2 ELSE page END \
                             WHERE novel_id = ?3 AND path = ?4",
                        )
                        .bind(&chapter.chapter_path)
                        .bind(&chapter.page)
                        .bind(novel_id)
                        .bind(&existing_path)
                        .execute(&mut *conn)
                        .await
                        .map_err(|err| format!("db content sync: upgrade placeholder chapter path: {err}"))?;
                        if res.rows_affected() > 0 {
                            rows_affected = rows_affected.saturating_add(res.rows_affected());
                            if let (Some(ref plugin_id), Some(ref n_path)) =
                                (&novel_plugin_id, &novel_path)
                            {
                                let has_target_state: i64 = sqlx::query_scalar(
                                    "SELECT EXISTS(SELECT 1 FROM work_metadata_reading_state \
                                     WHERE plugin_id = ?1 AND novel_path = ?2 AND chapter_path = ?3)",
                                )
                                .bind(plugin_id)
                                .bind(n_path)
                                .bind(&chapter.chapter_path)
                                .fetch_one(&mut *conn)
                                .await
                                .map_err(|err| {
                                    format!("db content sync: check reading state target path: {err}")
                                })?;
                                if has_target_state == 0 {
                                    sqlx::query(
                                        "UPDATE work_metadata_reading_state SET chapter_path = ?1 \
                                         WHERE plugin_id = ?2 AND novel_path = ?3 AND chapter_path = ?4",
                                    )
                                    .bind(&chapter.chapter_path)
                                    .bind(plugin_id)
                                    .bind(n_path)
                                    .bind(&existing_path)
                                    .execute(&mut *conn)
                                    .await
                                    .map_err(|err| {
                                        format!("db content sync: upgrade reading state chapter path: {err}")
                                    })?;
                                }
                            }
                            if let Some(chapter_id) = id_by_path.remove(&existing_path) {
                                remapped_before.push(UserStateChapterPathBefore {
                                    id: chapter_id,
                                    novel_id,
                                    path: existing_path.clone(),
                                });
                                id_by_path.insert(chapter.chapter_path.clone(), chapter_id);
                            }
                            paths.remove(&existing_path);
                            paths.insert(chapter.chapter_path.clone());
                            let existing_num = by_path.remove(&existing_path).flatten();
                            by_path.insert(chapter.chapter_path.clone(), existing_num);
                            numbers.insert(num.clone(), vec![chapter.chapter_path.clone()]);
                        }
                    }
                    continue;
                }
            }
        }

        if let Some(entry) = included
            .as_ref()
            .and_then(|inc| inc.get(&chapter.chapter_path))
        {
            assert_server_chapter_number_matches(
                Some(entry.storage_chapter_number.as_str()),
                chapter.chapter_number.as_deref(),
            )?;
            let source = entry
                .sources
                .get(entry.primary_source)
                .ok_or_else(|| "Chapter composition primary source is missing.".to_string())?;
            incoming.push(IncomingRow {
                chapter_path: chapter.chapter_path.clone(),
                name: entry
                    .user
                    .name
                    .clone()
                    .unwrap_or_else(|| source.name.clone()),
                chapter_number: chapter.chapter_number.clone(),
                position: entry.user.order,
                page: source.page.clone(),
                content_type: source.content_type.clone(),
            });
        } else {
            incoming.push(IncomingRow {
                chapter_path: chapter.chapter_path.clone(),
                name: chapter.name.clone(),
                chapter_number: chapter.chapter_number.clone(),
                position: chapter.position,
                page: chapter.page.clone(),
                content_type: chapter.content_type.clone(),
            });
        }
        paths.insert(chapter.chapter_path.clone());
        if let Some(num) = number {
            numbers.insert(num, vec![chapter.chapter_path.clone()]);
        }
    }

    if !remapped_before.is_empty() {
        remap_unattempted_chapter_paths_in_tx(conn, &remapped_before).await?;
    }

    for batch in incoming.chunks(100) {
        let values_sql: Vec<String> = (0..batch.len())
            .map(|idx| {
                let p = idx * 7 + 1;
                format!(
                    "(?{}, ?{}, ?{}, ?{}, ?{}, ?{}, ?{})",
                    p,
                    p + 1,
                    p + 2,
                    p + 3,
                    p + 4,
                    p + 5,
                    p + 6
                )
            })
            .collect();
        let sql = format!(
            "INSERT INTO chapter(novel_id, path, name, chapter_number, position, page, content_type) \
             VALUES {} ON CONFLICT(novel_id, path) DO NOTHING",
            values_sql.join(",")
        );
        let mut query = sqlx::query(AssertSqlSafe(sql));
        for item in batch {
            query = query
                .bind(novel_id)
                .bind(&item.chapter_path)
                .bind(&item.name)
                .bind(&item.chapter_number)
                .bind(item.position)
                .bind(&item.page)
                .bind(&item.content_type);
        }
        let res = query
            .execute(&mut *conn)
            .await
            .map_err(|err| format!("db content sync: insert cached server chapters: {err}"))?;
        rows_affected = rows_affected.saturating_add(res.rows_affected());
    }

    if rows_affected > 0 && composition.is_none() && !is_local_plugin {
        let ordered_rows = sqlx::query(
            "SELECT id, chapter_number, position FROM chapter WHERE novel_id = ?1 ORDER BY position ASC, id ASC",
        )
        .bind(novel_id)
        .fetch_all(&mut *conn)
        .await
        .map_err(|err| format!("db content sync: list chapters for ordinal alignment: {err}"))?;
        let parsed: Option<Vec<(i64, f64, i64)>> = ordered_rows
            .iter()
            .map(|row| {
                let ch_num: Option<String> = row.get("chapter_number");
                let canonical = canonical_finite_number_str(ch_num.as_deref())?;
                let num = canonical.parse::<f64>().ok().filter(|n| n.is_finite())?;
                Some((row.get::<i64, _>("id"), num, row.get::<i64, _>("position")))
            })
            .collect();
        if let Some(mut items) = parsed {
            items.sort_by(|lhs, rhs| lhs.1.total_cmp(&rhs.1).then_with(|| lhs.0.cmp(&rhs.0)));
            for (idx, (id, _num, current_pos)) in items.into_iter().enumerate() {
                let next_pos = (idx + 1) as i64;
                if current_pos != next_pos {
                    sqlx::query("UPDATE chapter SET position = ?1 WHERE id = ?2")
                        .bind(next_pos)
                        .bind(id)
                        .execute(&mut *conn)
                        .await
                        .map_err(|err| {
                            format!("db content sync: resequence chapter position: {err}")
                        })?;
                }
            }
        }
    }

    Ok(rows_affected)
}

pub async fn select_content_sync_chapters_in_conn(
    conn: &mut SqliteConnection,
    identities: Option<&[String]>,
    downloaded_only: bool,
    match_works: bool,
) -> Result<Vec<ContentSyncChapterDto>, String> {
    if let Some(ids) = identities {
        if ids.is_empty() {
            return Ok(Vec::new());
        }
        if ids.len() > 100 {
            let mut out = Vec::new();
            for chunk in ids.chunks(100) {
                out.extend(
                    select_content_sync_chapters_block_in_conn(
                        conn,
                        Some(chunk),
                        downloaded_only,
                        match_works,
                    )
                    .await?,
                );
            }
            return Ok(out);
        }
    }
    select_content_sync_chapters_block_in_conn(conn, identities, downloaded_only, match_works).await
}

async fn select_content_sync_chapters_block_in_conn(
    conn: &mut SqliteConnection,
    identities: Option<&[String]>,
    downloaded_only: bool,
    match_works: bool,
) -> Result<Vec<ContentSyncChapterDto>, String> {
    let columns: &[&str] = if match_works {
        &["plugin_id", "novel_path"]
    } else {
        &["plugin_id", "novel_path", "chapter_path"]
    };

    let mut targets: Vec<String> = Vec::new();
    let prefix = if let Some(ids) = identities {
        for raw in ids {
            let parsed: Vec<String> = serde_json::from_str(raw)
                .map_err(|err| format!("db content sync: invalid content identity JSON: {err}"))?;
            if parsed.len() < columns.len() {
                return Err("db content sync: content identity has too few segments".to_string());
            }
            targets.extend(parsed.into_iter().take(columns.len()));
        }
        let tuples: Vec<String> = (0..ids.len())
            .map(|i| {
                let slots: Vec<String> = (0..columns.len())
                    .map(|col| format!("?{}", i * columns.len() + col + 1))
                    .collect();
                format!("({})", slots.join(","))
            })
            .collect();
        format!(
            "WITH targets({}) AS (VALUES {}) ",
            columns.join(","),
            tuples.join(",")
        )
    } else {
        String::new()
    };

    let from = if identities.is_some() {
        if match_works {
            "targets t JOIN novel n ON n.plugin_id = t.plugin_id AND n.path = t.novel_path \
             JOIN chapter c ON c.novel_id = n.id"
        } else {
            "targets t JOIN novel n ON n.plugin_id = t.plugin_id AND n.path = t.novel_path \
             JOIN chapter c ON c.novel_id = n.id AND c.path = t.chapter_path"
        }
    } else {
        "chapter c JOIN novel n ON n.id = c.novel_id"
    };

    let where_clause = if downloaded_only {
        "WHERE (c.is_downloaded = 1 OR c.content_bytes > 0) "
    } else {
        ""
    };

    let sql = format!(
        "{prefix}SELECT \
           c.id AS chapterId, n.id AS novelId, n.plugin_id AS pluginId, n.path AS novelPath, \
           n.source_novel_id AS sourceNovelId, c.path AS chapterPath, n.name AS novelName, \
           n.author, n.summary, n.is_local AS isLocal, c.name AS chapterName, \
           c.chapter_number AS chapterNumber, c.position, c.page, \
           COALESCE(c.stored_content_type, c.content_type) AS contentType, \
           c.is_downloaded AS isDownloaded, c.media_repair_needed AS mediaRepairNeeded, \
           c.content_bytes AS contentBytes, c.media_bytes AS mediaBytes, \
           EXISTS(SELECT 1 FROM chapter_download_queue q WHERE q.chapter_id = c.id) AS isDownloadQueued \
         FROM {from} {where_clause}\
         ORDER BY n.id, c.position, c.id"
    );

    let mut query = sqlx::query(AssertSqlSafe(sql));
    for t in &targets {
        query = query.bind(t);
    }
    let rows = query
        .fetch_all(&mut *conn)
        .await
        .map_err(|err| format!("db content sync: select chapters: {err}"))?;

    Ok(rows.iter().map(map_content_sync_chapter_row).collect())
}

pub async fn select_content_sync_chapters_page_in_conn(
    conn: &mut SqliteConnection,
    downloaded_only: bool,
    exclude_local: bool,
    work_identities: Option<&[String]>,
    after: Option<&ContentSyncChapterCursorDto>,
    limit: Option<u32>,
) -> Result<ContentSyncChaptersPageDto, String> {
    if let Some(works) = work_identities {
        if works.is_empty() {
            return Ok(ContentSyncChaptersPageDto {
                rows: Vec::new(),
                next_cursor: None,
                has_more: false,
                total_count: after.is_none().then_some(0),
            });
        }
        if works.len() > 100 {
            return Err(
                "db content sync: work_identities page filter exceeds 100 entries".to_string(),
            );
        }
    }

    let page_limit = clamp_content_sync_chapter_page_limit(limit);
    let mut targets: Vec<String> = Vec::new();
    let prefix = if let Some(works) = work_identities {
        for raw in works {
            let parsed: Vec<String> = serde_json::from_str(raw)
                .map_err(|err| format!("db content sync: invalid content identity JSON: {err}"))?;
            if parsed.len() < 2 {
                return Err("db content sync: content identity has too few segments".to_string());
            }
            targets.extend(parsed.into_iter().take(2));
        }
        let tuples: Vec<String> = (0..works.len())
            .map(|i| format!("(?{},?{})", i * 2 + 1, i * 2 + 2))
            .collect();
        format!(
            "WITH targets(plugin_id,novel_path) AS (VALUES {}) ",
            tuples.join(",")
        )
    } else {
        String::new()
    };

    let from = if work_identities.is_some() {
        "targets t JOIN novel n ON n.plugin_id = t.plugin_id AND n.path = t.novel_path \
         JOIN chapter c ON c.novel_id = n.id"
    } else {
        "chapter c JOIN novel n ON n.id = c.novel_id"
    };

    let mut base_conditions: Vec<String> = Vec::new();
    if downloaded_only {
        base_conditions.push("(c.is_downloaded = 1 OR c.content_bytes > 0)".to_string());
    }
    if exclude_local {
        base_conditions.push("n.is_local = 0 AND n.plugin_id <> 'local'".to_string());
    }

    let total_count = if after.is_none() {
        let count_where = if base_conditions.is_empty() {
            String::new()
        } else {
            format!("WHERE {} ", base_conditions.join(" AND "))
        };
        let count_sql = format!("{prefix}SELECT COUNT(*) FROM {from} {count_where}");
        let mut count_query = sqlx::query_scalar::<_, i64>(AssertSqlSafe(count_sql));
        for t in &targets {
            count_query = count_query.bind(t);
        }
        Some(
            count_query
                .fetch_one(&mut *conn)
                .await
                .map_err(|err| format!("db content sync: count chapters: {err}"))?,
        )
    } else {
        None
    };

    let next_bind = targets.len() + 1;
    let mut page_conditions = base_conditions;
    let limit_bind = if after.is_some() {
        page_conditions.push(format!(
            "(c.novel_id, c.position, c.id) > (?{}, ?{}, ?{})",
            next_bind,
            next_bind + 1,
            next_bind + 2
        ));
        next_bind + 3
    } else {
        next_bind
    };
    let page_where = if page_conditions.is_empty() {
        String::new()
    } else {
        format!("WHERE {} ", page_conditions.join(" AND "))
    };

    let sql = format!(
        "{prefix}SELECT \
           c.id AS chapterId, n.id AS novelId, n.plugin_id AS pluginId, n.path AS novelPath, \
           n.source_novel_id AS sourceNovelId, c.path AS chapterPath, n.name AS novelName, \
           n.author, n.summary, n.is_local AS isLocal, c.name AS chapterName, \
           c.chapter_number AS chapterNumber, c.position, c.page, \
           COALESCE(c.stored_content_type, c.content_type) AS contentType, \
           c.is_downloaded AS isDownloaded, c.media_repair_needed AS mediaRepairNeeded, \
           c.content_bytes AS contentBytes, c.media_bytes AS mediaBytes, \
           EXISTS(SELECT 1 FROM chapter_download_queue q WHERE q.chapter_id = c.id) AS isDownloadQueued \
         FROM {from} {page_where}\
         ORDER BY c.novel_id, c.position, c.id \
         LIMIT ?{limit_bind}"
    );

    let mut query = sqlx::query(AssertSqlSafe(sql));
    for t in &targets {
        query = query.bind(t);
    }
    if let Some(cursor) = after {
        query = query
            .bind(cursor.novel_id)
            .bind(cursor.position)
            .bind(cursor.chapter_id);
    }
    query = query.bind(page_limit + 1);

    let raw_rows = query
        .fetch_all(&mut *conn)
        .await
        .map_err(|err| format!("db content sync: select chapters page: {err}"))?;

    let mut rows: Vec<ContentSyncChapterDto> =
        raw_rows.iter().map(map_content_sync_chapter_row).collect();
    let has_more = rows.len() as i64 > page_limit;
    if has_more {
        rows.truncate(page_limit as usize);
    }
    let next_cursor = if has_more {
        rows.last().map(|last| ContentSyncChapterCursorDto {
            novel_id: last.novel_id,
            position: last.position,
            chapter_id: last.chapter_id,
        })
    } else {
        None
    };

    Ok(ContentSyncChaptersPageDto {
        rows,
        next_cursor,
        has_more,
        total_count,
    })
}

pub async fn select_untracked_content_sync_chapters_page_in_conn(
    conn: &mut SqliteConnection,
    server_url: &str,
    after: Option<&ContentSyncChapterCursorDto>,
    limit: Option<u32>,
) -> Result<ContentSyncChaptersPageDto, String> {
    let page_limit = clamp_content_sync_chapter_page_limit(limit);
    let cache_key = format!("norea-content-catalog:{server_url}");

    let total_count = if after.is_none() {
        let count: i64 = sqlx::query_scalar(
            "WITH known(key) AS MATERIALIZED ( \
               SELECT entry.key \
               FROM content_sync_cache cache, json_each(cache.payload, '$.downloads') entry \
               WHERE cache.cache_key = ?1 \
             ) \
             SELECT COUNT(*) \
             FROM chapter c \
             JOIN novel n ON n.id = c.novel_id \
             LEFT JOIN known ON known.key = json_array(n.plugin_id, n.path, c.path) \
             WHERE n.source_novel_id IS NOT NULL \
               AND n.is_local = 0 \
               AND n.plugin_id <> 'local' \
               AND (c.is_downloaded = 1 OR c.content_bytes > 0) \
               AND known.key IS NULL",
        )
        .bind(&cache_key)
        .fetch_one(&mut *conn)
        .await
        .map_err(|err| format!("db content sync: count untracked chapters: {err}"))?;
        Some(count)
    } else {
        None
    };

    let raw_rows = if let Some(cursor) = after {
        sqlx::query(
            "WITH known(key) AS MATERIALIZED ( \
               SELECT entry.key \
               FROM content_sync_cache cache, json_each(cache.payload, '$.downloads') entry \
               WHERE cache.cache_key = ?1 \
             ) \
             SELECT \
               c.id AS chapterId, n.id AS novelId, n.plugin_id AS pluginId, n.path AS novelPath, \
               n.source_novel_id AS sourceNovelId, c.path AS chapterPath, n.name AS novelName, \
               n.author, n.summary, n.is_local AS isLocal, c.name AS chapterName, \
               c.chapter_number AS chapterNumber, c.position, c.page, \
               COALESCE(c.stored_content_type, c.content_type) AS contentType, \
               c.is_downloaded AS isDownloaded, c.media_repair_needed AS mediaRepairNeeded, \
               c.content_bytes AS contentBytes, c.media_bytes AS mediaBytes, \
               EXISTS(SELECT 1 FROM chapter_download_queue q WHERE q.chapter_id = c.id) AS isDownloadQueued \
             FROM chapter c \
             JOIN novel n ON n.id = c.novel_id \
             LEFT JOIN known ON known.key = json_array(n.plugin_id, n.path, c.path) \
             WHERE n.source_novel_id IS NOT NULL \
               AND n.is_local = 0 \
               AND n.plugin_id <> 'local' \
               AND (c.is_downloaded = 1 OR c.content_bytes > 0) \
               AND known.key IS NULL \
               AND (c.novel_id, c.position, c.id) > (?2, ?3, ?4) \
             ORDER BY c.novel_id, c.position, c.id \
             LIMIT ?5",
        )
        .bind(&cache_key)
        .bind(cursor.novel_id)
        .bind(cursor.position)
        .bind(cursor.chapter_id)
        .bind(page_limit + 1)
        .fetch_all(&mut *conn)
        .await
        .map_err(|err| format!("db content sync: list untracked chapters page: {err}"))?
    } else {
        sqlx::query(
            "WITH known(key) AS MATERIALIZED ( \
               SELECT entry.key \
               FROM content_sync_cache cache, json_each(cache.payload, '$.downloads') entry \
               WHERE cache.cache_key = ?1 \
             ) \
             SELECT \
               c.id AS chapterId, n.id AS novelId, n.plugin_id AS pluginId, n.path AS novelPath, \
               n.source_novel_id AS sourceNovelId, c.path AS chapterPath, n.name AS novelName, \
               n.author, n.summary, n.is_local AS isLocal, c.name AS chapterName, \
               c.chapter_number AS chapterNumber, c.position, c.page, \
               COALESCE(c.stored_content_type, c.content_type) AS contentType, \
               c.is_downloaded AS isDownloaded, c.media_repair_needed AS mediaRepairNeeded, \
               c.content_bytes AS contentBytes, c.media_bytes AS mediaBytes, \
               EXISTS(SELECT 1 FROM chapter_download_queue q WHERE q.chapter_id = c.id) AS isDownloadQueued \
             FROM chapter c \
             JOIN novel n ON n.id = c.novel_id \
             LEFT JOIN known ON known.key = json_array(n.plugin_id, n.path, c.path) \
             WHERE n.source_novel_id IS NOT NULL \
               AND n.is_local = 0 \
               AND n.plugin_id <> 'local' \
               AND (c.is_downloaded = 1 OR c.content_bytes > 0) \
               AND known.key IS NULL \
             ORDER BY c.novel_id, c.position, c.id \
             LIMIT ?2",
        )
        .bind(&cache_key)
        .bind(page_limit + 1)
        .fetch_all(&mut *conn)
        .await
        .map_err(|err| format!("db content sync: list untracked chapters page: {err}"))?
    };

    let mut rows: Vec<ContentSyncChapterDto> =
        raw_rows.iter().map(map_content_sync_chapter_row).collect();
    let has_more = rows.len() as i64 > page_limit;
    if has_more {
        rows.truncate(page_limit as usize);
    }
    let next_cursor = if has_more {
        rows.last().map(|last| ContentSyncChapterCursorDto {
            novel_id: last.novel_id,
            position: last.position,
            chapter_id: last.chapter_id,
        })
    } else {
        None
    };

    Ok(ContentSyncChaptersPageDto {
        rows,
        next_cursor,
        has_more,
        total_count,
    })
}

pub async fn import_content_metadata_in_tx(
    conn: &mut SqliteConnection,
    manifest: &PackageManifestInputDto,
    server_url: Option<&str>,
) -> Result<ImportedContentMetadataDto, String> {
    let identity = &manifest.identity;
    let chapter = &manifest.chapter;

    if let Some(url) = server_url {
        if is_novel_migration_source_held_in_conn(
            conn,
            url,
            &identity.plugin_id,
            &identity.novel_path,
            &identity.novel_id,
        )
        .await?
        {
            return Err(
                "The original work is held while its server migration completes.".to_string(),
            );
        }
    }

    let novel_row = sqlx::query(
        "SELECT id, source_novel_id FROM novel WHERE plugin_id = ?1 AND path = ?2",
    )
    .bind(&identity.plugin_id)
    .bind(&identity.novel_path)
    .fetch_optional(&mut *conn)
    .await
    .map_err(|err| format!("db content sync: load target novel for import: {err}"))?;

    let Some(novel_row) = novel_row else {
        return Err("Install the work metadata before downloading its chapters.".to_string());
    };
    let novel_id: i64 = novel_row.get("id");
    let source_novel_id: Option<String> = novel_row.get("source_novel_id");
    if source_novel_id.as_deref() != Some(identity.novel_id.as_str()) {
        return Err("Server chapter novel ID does not match the installed work.".to_string());
    }

    let composition = get_chapter_composition_in_tx(conn, novel_id).await?;
    if let Some(ref comp) = composition {
        let comp_entry = comp
            .entries
            .iter()
            .find(|entry| entry.path == identity.chapter_path);
        let valid = comp_entry.is_some_and(|entry| {
            entry.user.included
                && Some(entry.storage_chapter_number.as_str()) == chapter.chapter_number.as_deref()
        });
        if !valid {
            return Err(
                "The server chapter is excluded from the final chapter list or has a different storage identity."
                    .to_string(),
            );
        }
    }

    let current_chapter = sqlx::query(
        "SELECT chapter_number FROM chapter WHERE novel_id = ?1 AND path = ?2",
    )
    .bind(novel_id)
    .bind(&identity.chapter_path)
    .fetch_optional(&mut *conn)
    .await
    .map_err(|err| format!("db content sync: load current chapter for import: {err}"))?;

    if let Some(cur) = current_chapter {
        let cur_num: Option<String> = cur.get("chapter_number");
        assert_server_chapter_number_matches(
            cur_num.as_deref(),
            chapter.chapter_number.as_deref(),
        )?;
    }

    let trimmed_num = chapter
        .chapter_number
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    if composition.is_none()
        && identity.plugin_id != LOCAL_PLUGIN_ID
        && !identity.chapter_path.starts_with("norea-folder:")
    {
        if let Some(num) = trimmed_num {
            if num.parse::<f64>().is_ok_and(f64::is_finite) {
                let anchors = vec![ImportedChapterIdentityDto {
                    path: identity.chapter_path.clone(),
                    chapter_number: Some(num.to_string()),
                }];
                reconcile_imported_novel_identity_in_tx(
                    conn,
                    &identity.plugin_id,
                    &identity.novel_path,
                    &anchors,
                )
                .await?;
            }
        }
    }

    sqlx::query(
        "INSERT INTO chapter(novel_id, path, name, chapter_number, position, page, content_type) \
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7) \
         ON CONFLICT(novel_id, path) DO NOTHING",
    )
    .bind(novel_id)
    .bind(&identity.chapter_path)
    .bind(&chapter.name)
    .bind(&chapter.chapter_number)
    .bind(chapter.position)
    .bind(&chapter.page)
    .bind(&chapter.content_type)
    .execute(&mut *conn)
    .await
    .map_err(|err| format!("db content sync: insert imported chapter metadata: {err}"))?;

    let chapter_id: i64 =
        sqlx::query_scalar("SELECT id FROM chapter WHERE novel_id = ?1 AND path = ?2")
            .bind(novel_id)
            .bind(&identity.chapter_path)
            .fetch_one(&mut *conn)
            .await
            .map_err(|err| format!("db content sync: read imported chapter id: {err}"))?;

    Ok(ImportedContentMetadataDto {
        novel_id,
        chapter_id,
    })
}

fn incoming_receipt_key(server_url: &str, operation_id: &str) -> String {
    format!(
        "{INCOMING_MIGRATION_CACHE_PREFIX}{}",
        serde_json::to_string(&(server_url, operation_id)).unwrap()
    )
}

fn server_receipt_prefix(server_url: &str) -> String {
    let encoded = serde_json::to_string(&[server_url]).unwrap();
    format!(
        "{INCOMING_MIGRATION_CACHE_PREFIX}{},",
        &encoded[..encoded.len() - 1]
    )
}

fn prefix_upper_bound(prefix: &str) -> Option<String> {
    for (idx, ch) in prefix.char_indices().rev() {
        let code = ch as u32;
        let next = if code == 0xD7FF {
            Some('\u{E000}')
        } else if code < 0x10FFFF {
            char::from_u32(code + 1)
        } else {
            None
        };
        if let Some(next_ch) = next {
            let mut out = String::with_capacity(idx + next_ch.len_utf8());
            out.push_str(&prefix[..idx]);
            out.push(next_ch);
            return Some(out);
        }
    }
    None
}

fn validate_incoming_record_shape(
    record: &IncomingMigrationRecordDto,
) -> Result<(String, String, i64, IncomingMigrationStatusDto), String> {
    if record.version != 1 {
        return Err(
            "Incoming work migration is invalid: stored receipt. Synchronization was held."
                .to_string(),
        );
    }
    let server_url = normalize_content_server_url_strict(&record.server_url, true)?;
    if record.operation_id.is_empty() {
        return Err(
            "Incoming work migration is invalid: operation ID. Synchronization was held."
                .to_string(),
        );
    }
    if record.sequence <= 0 {
        return Err(
            "Incoming work migration is invalid: sequence. Synchronization was held.".to_string(),
        );
    }
    if record.lineage.operation_id != record.operation_id
        || record.lineage.sequence != record.sequence
        || (record.status == IncomingMigrationStatusDto::Inactive) != !record.lineage.active
        || record.source != record.lineage.source_work.identity
        || record.target != record.lineage.target_work.identity
    {
        return Err(
            "Incoming work migration is invalid: stored receipt. Synchronization was held."
                .to_string(),
        );
    }
    Ok((
        server_url,
        record.operation_id.clone(),
        record.sequence,
        record.status,
    ))
}

fn is_hex_sha256_str(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

fn is_uuid_str(value: &str) -> bool {
    if value.len() != 36 {
        return false;
    }
    value.bytes().enumerate().all(|(idx, b)| match idx {
        8 | 13 | 18 | 23 => b == b'-',
        _ => b.is_ascii_hexdigit(),
    })
}

fn valid_summary_identity(
    plugin_id: Option<String>,
    novel_id: Option<String>,
    novel_path: Option<String>,
) -> Result<MigrationWorkIdentityDto, String> {
    let invalid = || {
        "Incoming work migration is invalid: stored receipt. Synchronization was held.".to_string()
    };
    let plugin_id = plugin_id.filter(|s| !s.trim().is_empty() && s != LOCAL_PLUGIN_ID).ok_or_else(invalid)?;
    let novel_id = novel_id.filter(|s| !s.trim().is_empty()).ok_or_else(invalid)?;
    let novel_path = novel_path
        .filter(|s| !s.trim().is_empty() && !s.bytes().any(|b| b < 0x20 || b == 0x7f))
        .ok_or_else(invalid)?;
    Ok(MigrationWorkIdentityDto {
        plugin_id,
        novel_id,
        novel_path,
    })
}

#[derive(Default)]
enum RawJsonField {
    #[default]
    Missing,
    Present(JsonValue),
}

impl<'de> Deserialize<'de> for RawJsonField {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        JsonValue::deserialize(deserializer).map(Self::Present)
    }
}

impl RawJsonField {
    fn into_string(self) -> Option<String> {
        match self {
            Self::Present(JsonValue::String(value)) => Some(value),
            _ => None,
        }
    }

    fn as_str(&self) -> Option<&str> {
        match self {
            Self::Present(JsonValue::String(value)) => Some(value.as_str()),
            _ => None,
        }
    }

    fn as_i64(&self) -> Option<i64> {
        match self {
            Self::Present(JsonValue::Number(value)) => value.as_i64(),
            _ => None,
        }
    }

    fn as_bool(&self) -> Option<bool> {
        match self {
            Self::Present(JsonValue::Bool(value)) => Some(*value),
            _ => None,
        }
    }
}

#[derive(Deserialize)]
struct RawSummaryIdentity {
    #[serde(rename = "pluginId", default)]
    plugin_id: RawJsonField,
    #[serde(rename = "novelId", default)]
    novel_id: RawJsonField,
    #[serde(rename = "novelPath", default)]
    novel_path: RawJsonField,
}

#[derive(Deserialize)]
struct RawSummaryWork {
    #[serde(default)]
    id: RawJsonField,
    #[serde(default)]
    identity: Option<RawSummaryIdentity>,
}

#[derive(Deserialize)]
struct RawSummaryLineage {
    #[serde(rename = "operationId", default)]
    operation_id: RawJsonField,
    #[serde(default)]
    sequence: RawJsonField,
    #[serde(default)]
    active: RawJsonField,
    #[serde(rename = "legacyOperationId", default)]
    legacy_operation_id: RawJsonField,
    #[serde(rename = "sourceWork", default)]
    source_work: Option<RawSummaryWork>,
    #[serde(rename = "targetWork", default)]
    target_work: Option<RawSummaryWork>,
}

#[derive(Deserialize)]
struct RawSummaryPayload {
    #[serde(default)]
    version: RawJsonField,
    #[serde(rename = "serverUrl", default)]
    server_url: RawJsonField,
    #[serde(rename = "operationId", default)]
    operation_id: RawJsonField,
    #[serde(default)]
    sequence: RawJsonField,
    #[serde(default)]
    status: RawJsonField,
    #[serde(default)]
    error: RawJsonField,
    #[serde(default)]
    source: Option<RawSummaryIdentity>,
    #[serde(default)]
    target: Option<RawSummaryIdentity>,
    #[serde(default)]
    lineage: Option<RawSummaryLineage>,
}

pub async fn list_incoming_migration_summaries_in_conn(
    conn: &mut SqliteConnection,
    server: &str,
    include_completed: bool,
) -> Result<Vec<IncomingMigrationSummaryDto>, String> {
    let server_url = normalize_content_server_url_strict(server, true)?;
    let prefix = server_receipt_prefix(&server_url);
    let upper = prefix_upper_bound(&prefix)
        .expect("incoming receipt prefix ends with ASCII comma");
    let cache_keys: Vec<String> = sqlx::query_scalar(
        "SELECT cache_key FROM content_sync_cache \
         WHERE cache_key >= ?1 AND cache_key < ?2 \
         ORDER BY cache_key",
    )
    .bind(&prefix)
    .bind(&upper)
    .fetch_all(&mut *conn)
    .await
    .map_err(|err| format!("db content sync: list incoming migration summaries: {err}"))?;

    let invalid_receipt = || {
        "Incoming work migration is invalid: stored receipt. Synchronization was held.".to_string()
    };
    let parse_identity = |raw: Option<RawSummaryIdentity>| -> Result<MigrationWorkIdentityDto, String> {
        let raw = raw.ok_or_else(invalid_receipt)?;
        valid_summary_identity(
            raw.plugin_id.into_string(),
            raw.novel_id.into_string(),
            raw.novel_path.into_string(),
        )
    };
    let mut out = Vec::with_capacity(cache_keys.len());
    for cache_key in cache_keys {
        // Read and stream-parse one receipt payload at a time so multi-MB mappings/metadata
        // are skipped without materializing every stored receipt in memory simultaneously.
        let Some(payload) = sqlx::query_scalar::<_, String>(
            "SELECT payload FROM content_sync_cache WHERE cache_key = ?1",
        )
        .bind(&cache_key)
        .fetch_optional(&mut *conn)
        .await
        .map_err(|err| format!("db content sync: read incoming migration summary payload: {err}"))?
        else {
            continue;
        };
        let raw: RawSummaryPayload =
            serde_json::from_str(&payload).map_err(|_| invalid_receipt())?;
        drop(payload);

        let Some(lineage) = raw.lineage else {
            return Err(invalid_receipt());
        };
        if raw.version.as_i64() != Some(1) {
            return Err(invalid_receipt());
        }
        let raw_server = raw.server_url.into_string().ok_or_else(invalid_receipt)?;
        let row_server_url = normalize_content_server_url_strict(&raw_server, true)?;
        let operation_id = raw
            .operation_id
            .into_string()
            .filter(|s| is_uuid_str(s))
            .ok_or_else(|| {
                "Incoming work migration is invalid: operation ID. Synchronization was held."
                    .to_string()
            })?;
        let lineage_op = lineage.operation_id.as_str();
        let sequence = raw
            .sequence
            .as_i64()
            .filter(|&n| n > 0)
            .ok_or_else(|| {
                "Incoming work migration is invalid: sequence. Synchronization was held."
                    .to_string()
            })?;
        let lineage_seq = lineage.sequence.as_i64();
        let active = lineage.active.as_bool().ok_or_else(invalid_receipt)?;
        let status = raw
            .status
            .into_string()
            .filter(|s| {
                matches!(
                    s.as_str(),
                    "pending" | "failed" | "blocked" | "completed" | "inactive"
                )
            })
            .ok_or_else(invalid_receipt)?;
        if lineage_op != Some(operation_id.as_str())
            || lineage_seq != Some(sequence)
            || (status == "inactive") != !active
        {
            return Err(invalid_receipt());
        }
        if cache_key != incoming_receipt_key(&row_server_url, &operation_id)
            || row_server_url != server_url
        {
            return Err(
                "Incoming work migration is invalid: receipt cache identity. Synchronization was held."
                    .to_string(),
            );
        }
        let legacy_operation_id = match lineage.legacy_operation_id {
            RawJsonField::Missing => None,
            RawJsonField::Present(JsonValue::String(leg)) if is_uuid_str(&leg) => Some(leg),
            RawJsonField::Present(JsonValue::String(_)) => {
                return Err(
                    "Incoming work migration is invalid: legacy operation ID. Synchronization was held."
                        .to_string(),
                );
            }
            RawJsonField::Present(_) => return Err(invalid_receipt()),
        };
        let error = match raw.error {
            RawJsonField::Missing => None,
            RawJsonField::Present(JsonValue::String(text))
                if !text.trim().is_empty() && text.len() <= 16_384 =>
            {
                Some(text)
            }
            RawJsonField::Present(_) => return Err(invalid_receipt()),
        };
        let source = parse_identity(raw.source)?;
        let target = parse_identity(raw.target)?;
        let raw_source_work = lineage.source_work.ok_or_else(invalid_receipt)?;
        let raw_target_work = lineage.target_work.ok_or_else(invalid_receipt)?;
        let lineage_source = parse_identity(raw_source_work.identity)?;
        let lineage_target = parse_identity(raw_target_work.identity)?;
        let source_work_id = raw_source_work
            .id
            .into_string()
            .filter(|s| is_hex_sha256_str(s))
            .ok_or_else(invalid_receipt)?;
        let target_work_id = raw_target_work
            .id
            .into_string()
            .filter(|s| is_hex_sha256_str(s))
            .ok_or_else(invalid_receipt)?;
        if source != lineage_source
            || target != lineage_target
            || source_work_id == target_work_id
            || (source.plugin_id == target.plugin_id && source.novel_id == target.novel_id)
        {
            return Err(invalid_receipt());
        }
        if !include_completed && (status == "completed" || status == "inactive") {
            continue;
        }
        out.push(IncomingMigrationSummaryDto {
            version: 1,
            server_url: row_server_url,
            operation_id,
            sequence,
            source,
            target,
            status,
            lineage: IncomingMigrationLineageSummaryDto {
                legacy_operation_id,
                active,
                source_work: IncomingMigrationLineageWorkSummaryDto {
                    id: source_work_id,
                    identity: lineage_source,
                },
                target_work: IncomingMigrationLineageWorkSummaryDto {
                    id: target_work_id,
                    identity: lineage_target,
                },
            },
            error,
        });
    }
    out.sort_by(|left, right| {
        left.sequence
            .cmp(&right.sequence)
            .then_with(|| left.operation_id.cmp(&right.operation_id))
    });
    Ok(out)
}

pub async fn read_incoming_migrations_in_conn(
    conn: &mut SqliteConnection,
    server: &str,
    operation_ids: Option<&[String]>,
    include_completed: bool,
) -> Result<Vec<ContentSyncCacheEntryDto>, String> {
    let server_url = normalize_content_server_url_strict(server, true)?;
    let target_keys: Vec<String> = match operation_ids {
        Some(ids) => {
            let mut keys = Vec::with_capacity(ids.len());
            for op_id in ids {
                let key = incoming_receipt_key(&server_url, op_id);
                if !keys.contains(&key) {
                    keys.push(key);
                }
            }
            keys
        }
        None => list_incoming_migration_summaries_in_conn(conn, &server_url, include_completed)
            .await?
            .into_iter()
            .map(|summary| incoming_receipt_key(&server_url, &summary.operation_id))
            .collect(),
    };
    let mut entries = Vec::with_capacity(target_keys.len());
    for key in target_keys {
        let row = sqlx::query("SELECT cache_key, payload FROM content_sync_cache WHERE cache_key = ?1")
            .bind(&key)
            .fetch_optional(&mut *conn)
            .await
            .map_err(|err| format!("db content sync: read incoming migration payload: {err}"))?;
        if let Some(row) = row {
            entries.push(ContentSyncCacheEntryDto {
                cache_key: row.get("cache_key"),
                payload: row.get("payload"),
            });
        }
    }
    Ok(entries)
}

const LEGACY_INCOMING_RECEIPT_COMPACTION_BYTES: i64 = 4096;

fn merge_summary_into_previous_owned(
    server_url: &str,
    lineage: WorkMigrationSummaryDto,
    previous: Option<IncomingMigrationRecordDto>,
) -> Result<IncomingMigrationRecordDto, String> {
    if lineage.operation_id.is_empty() {
        return Err(
            "Incoming work migration is invalid: operation ID. Synchronization was held."
                .to_string(),
        );
    }
    if lineage.sequence <= 0 {
        return Err(
            "Incoming work migration is invalid: sequence. Synchronization was held.".to_string(),
        );
    }
    let next_proof = immutable_summary_proof(&lineage)?;

    let mut preserved_status = if lineage.active {
        IncomingMigrationStatusDto::Pending
    } else {
        IncomingMigrationStatusDto::Inactive
    };
    let mut preserved_error: Option<String> = None;

    if let Some(prev) = previous {
        let (prev_server, prev_op, prev_seq, prev_status) = validate_incoming_record_shape(&prev)?;
        if prev_server != server_url
            || prev_op != lineage.operation_id
            || immutable_summary_proof(&prev.lineage)? != next_proof
            || (prev.lineage.legacy_operation_id.is_some()
                && prev.lineage.legacy_operation_id != lineage.legacy_operation_id)
        {
            return Err(
                "Incoming work migration is invalid: immutable lineage changed. Synchronization was held."
                    .to_string(),
            );
        }
        if lineage.sequence < prev_seq {
            return Ok(prev);
        }
        if lineage.sequence == prev_seq && lineage.active != prev.lineage.active {
            return Err(
                "Incoming work migration is invalid: event state changed without a new sequence. Synchronization was held."
                    .to_string(),
            );
        }
        if lineage.active && prev_status != IncomingMigrationStatusDto::Inactive {
            preserved_error = prev.error;
            preserved_status = prev_status;
        }
    }

    Ok(IncomingMigrationRecordDto {
        version: 1,
        server_url: server_url.to_string(),
        operation_id: lineage.operation_id.clone(),
        sequence: lineage.sequence,
        source: lineage.source_work.identity.clone(),
        target: lineage.target_work.identity.clone(),
        status: preserved_status,
        lineage,
        error: preserved_error,
    })
}

async fn load_existing_incoming_migration_in_conn(
    conn: &mut SqliteConnection,
    key: &str,
) -> Result<Option<IncomingMigrationRecordDto>, String> {
    let existing_row =
        sqlx::query("SELECT cache_key, payload FROM content_sync_cache WHERE cache_key = ?1")
            .bind(key)
            .fetch_optional(&mut *conn)
            .await
            .map_err(|err| format!("db content sync: read existing incoming migration: {err}"))?;
    match existing_row {
        Some(row) => {
            let row_key: String = row.get("cache_key");
            let payload: String = row.get("payload");
            let parsed: IncomingMigrationRecordDto =
                serde_json::from_str(&payload).map_err(|_| {
                    "Incoming work migration is invalid: stored receipt. Synchronization was held."
                        .to_string()
                })?;
            let (p_srv, p_op, _, _) = validate_incoming_record_shape(&parsed)?;
            if row_key != incoming_receipt_key(&p_srv, &p_op) {
                return Err(
                    "Incoming work migration is invalid: receipt cache identity. Synchronization was held."
                        .to_string(),
                );
            }
            Ok(Some(parsed))
        }
        None => Ok(None),
    }
}

async fn write_incoming_migration_record_in_tx(
    conn: &mut SqliteConnection,
    key: &str,
    record: &IncomingMigrationRecordDto,
) -> Result<(), String> {
    let encoded = serde_json::to_string(record)
        .map_err(|err| format!("db content sync: encode incoming migration: {err}"))?;
    sqlx::query(
        "INSERT INTO content_sync_cache(cache_key, payload) VALUES (?1, ?2) \
         ON CONFLICT(cache_key) DO UPDATE SET payload = excluded.payload",
    )
    .bind(key)
    .bind(encoded)
    .execute(&mut *conn)
    .await
    .map_err(|err| format!("db content sync: write incoming migration: {err}"))?;
    Ok(())
}

pub async fn save_incoming_migration_owned_in_tx(
    conn: &mut SqliteConnection,
    mut proposed: IncomingMigrationRecordDto,
) -> Result<(), String> {
    let (server_url, operation_id, proposed_seq, proposed_status) =
        validate_incoming_record_shape(&proposed)?;
    proposed.server_url = server_url.clone();
    let key = incoming_receipt_key(&server_url, &operation_id);
    let previous = load_existing_incoming_migration_in_conn(conn, &key).await?;

    let selected = if let Some(prev) = previous {
        let (prev_server, prev_op, prev_seq, prev_status) = validate_incoming_record_shape(&prev)?;
        if prev_server != server_url
            || prev_op != operation_id
            || immutable_summary_proof(&prev.lineage)?
                != immutable_summary_proof(&proposed.lineage)?
            || (prev.lineage.legacy_operation_id.is_some()
                && prev.lineage.legacy_operation_id != proposed.lineage.legacy_operation_id)
        {
            return Err(
                "Incoming work migration is invalid: immutable lineage changed. Synchronization was held."
                    .to_string(),
            );
        }
        if proposed_seq < prev_seq {
            prev
        } else {
            if proposed_seq == prev_seq && proposed.lineage.active != prev.lineage.active {
                return Err(
                    "Incoming work migration is invalid: event state changed without a new sequence. Synchronization was held."
                        .to_string(),
                );
            }
            if prev_status == IncomingMigrationStatusDto::Completed
                && proposed_status != IncomingMigrationStatusDto::Inactive
            {
                proposed.status = IncomingMigrationStatusDto::Completed;
                proposed.error = None;
            }
            proposed
        }
    } else {
        proposed
    };

    write_incoming_migration_record_in_tx(conn, &key, &selected).await
}

pub async fn compact_incoming_migration_receipts_in_tx(
    conn: &mut SqliteConnection,
    server: &str,
) -> Result<u64, String> {
    let server_url = normalize_content_server_url_strict(server, true)?;
    let prefix = server_receipt_prefix(&server_url);
    let upper =
        prefix_upper_bound(&prefix).expect("incoming receipt prefix ends with ASCII comma");
    let oversized_keys: Vec<String> = sqlx::query_scalar(
        "SELECT cache_key FROM content_sync_cache \
         WHERE cache_key >= ?1 AND cache_key < ?2 \
           AND length(payload) > ?3 \
         ORDER BY cache_key",
    )
    .bind(&prefix)
    .bind(&upper)
    .bind(LEGACY_INCOMING_RECEIPT_COMPACTION_BYTES)
    .fetch_all(&mut *conn)
    .await
    .map_err(|err| format!("db content sync: find oversized incoming migrations: {err}"))?;

    let mut compacted: u64 = 0;
    for cache_key in oversized_keys {
        let Some(payload) = sqlx::query_scalar::<_, String>(
            "SELECT payload FROM content_sync_cache WHERE cache_key = ?1",
        )
        .bind(&cache_key)
        .fetch_optional(&mut *conn)
        .await
        .map_err(|err| format!("db content sync: read oversized incoming migration: {err}"))?
        else {
            continue;
        };
        let mut parsed: IncomingMigrationRecordDto =
            serde_json::from_str(&payload).map_err(|_| {
                "Incoming work migration is invalid: stored receipt. Synchronization was held."
                    .to_string()
            })?;
        drop(payload);
        let (p_srv, p_op, _, _) = validate_incoming_record_shape(&parsed)?;
        if p_srv != server_url || cache_key != incoming_receipt_key(&p_srv, &p_op) {
            return Err(
                "Incoming work migration is invalid: receipt cache identity. Synchronization was held."
                    .to_string(),
            );
        }
        parsed.server_url = p_srv;
        write_incoming_migration_record_in_tx(conn, &cache_key, &parsed).await?;
        compacted += 1;
    }
    Ok(compacted)
}

pub async fn complete_absent_incoming_migrations_in_tx(
    conn: &mut SqliteConnection,
    server: &str,
    operation_ids: &[String],
) -> Result<Vec<String>, String> {
    if operation_ids.is_empty() {
        return Ok(Vec::new());
    }
    let server_url = normalize_content_server_url_strict(server, true)?;
    let mut seen: HashSet<&str> = HashSet::with_capacity(operation_ids.len());
    let mut completed: Vec<String> = Vec::new();
    for op_id in operation_ids {
        if !seen.insert(op_id.as_str()) {
            continue;
        }
        if !is_uuid_str(op_id) {
            return Err(
                "Incoming work migration is invalid: operation ID. Synchronization was held."
                    .to_string(),
            );
        }
        let key = incoming_receipt_key(&server_url, op_id);
        let Some(mut record) = load_existing_incoming_migration_in_conn(conn, &key).await? else {
            continue;
        };
        if !record.lineage.active
            || !record.lineage.full_decision_coverage
            || !matches!(
                record.status,
                IncomingMigrationStatusDto::Pending
                    | IncomingMigrationStatusDto::Failed
                    | IncomingMigrationStatusDto::Blocked
            )
        {
            continue;
        }
        let source_exists: i64 = sqlx::query_scalar(
            "SELECT EXISTS( \
               SELECT 1 FROM novel \
               WHERE plugin_id = ?1 \
                 AND (path = ?2 OR (source_novel_id IS NOT NULL AND source_novel_id = ?3)) \
             )",
        )
        .bind(&record.source.plugin_id)
        .bind(&record.source.novel_path)
        .bind(&record.source.novel_id)
        .fetch_one(&mut *conn)
        .await
        .map_err(|err| format!("db content sync: check incoming migration source novel: {err}"))?;
        if source_exists != 0 {
            continue;
        }
        record.status = IncomingMigrationStatusDto::Completed;
        record.error = None;
        write_incoming_migration_record_in_tx(conn, &key, &record).await?;
        completed.push(op_id.clone());
    }
    Ok(completed)
}

fn parse_incoming_cursor_payload(payload: &str, server_url: &str) -> Result<i64, String> {
    let parsed: JsonValue = serde_json::from_str(payload).map_err(|_| {
        "Incoming work migration is invalid: stored cursor. Synchronization was held.".to_string()
    })?;
    let Some(obj) = parsed.as_object() else {
        return Err(
            "Incoming work migration is invalid: stored cursor. Synchronization was held."
                .to_string(),
        );
    };
    if obj.get("version").and_then(JsonValue::as_i64) != Some(1)
        || obj.get("serverUrl").and_then(JsonValue::as_str) != Some(server_url)
    {
        return Err(
            "Incoming work migration is invalid: stored cursor. Synchronization was held."
                .to_string(),
        );
    }
    let cursor = obj
        .get("cursor")
        .and_then(JsonValue::as_i64)
        .filter(|&c| c >= 0)
        .ok_or_else(|| {
            "Incoming work migration is invalid: cursor. Synchronization was held.".to_string()
        })?;
    Ok(cursor)
}

pub async fn get_incoming_migration_cursor_in_conn(
    conn: &mut SqliteConnection,
    server: &str,
) -> Result<i64, String> {
    let server_url = normalize_content_server_url_strict(server, true)?;
    let key = format!("{INCOMING_MIGRATION_CURSOR_PREFIX}{server_url}");
    let payload: Option<String> =
        sqlx::query_scalar("SELECT payload FROM content_sync_cache WHERE cache_key = ?1")
            .bind(&key)
            .fetch_optional(&mut *conn)
            .await
            .map_err(|err| format!("db content sync: read incoming migration cursor: {err}"))?;
    match payload {
        Some(raw) => parse_incoming_cursor_payload(&raw, &server_url),
        None => Ok(0),
    }
}

pub async fn save_incoming_migration_cursor_in_tx(
    conn: &mut SqliteConnection,
    server: &str,
    cursor: i64,
) -> Result<(), String> {
    if cursor < 0 {
        return Err(
            "Incoming work migration is invalid: cursor. Synchronization was held.".to_string(),
        );
    }
    let server_url = normalize_content_server_url_strict(server, true)?;
    let previous = get_incoming_migration_cursor_in_conn(conn, &server_url).await?;
    let key = format!("{INCOMING_MIGRATION_CURSOR_PREFIX}{server_url}");
    let payload = serde_json::to_string(&json!({
        "version": 1,
        "serverUrl": server_url,
        "cursor": previous.max(cursor),
    }))
    .unwrap();
    sqlx::query(
        "INSERT INTO content_sync_cache(cache_key, payload) VALUES (?1, ?2) \
         ON CONFLICT(cache_key) DO UPDATE SET payload = excluded.payload",
    )
    .bind(&key)
    .bind(payload)
    .execute(&mut *conn)
    .await
    .map_err(|err| format!("db content sync: save incoming migration cursor: {err}"))?;
    Ok(())
}

async fn remember_single_incoming_summary_in_tx(
    conn: &mut SqliteConnection,
    server_url: &str,
    entry: WorkMigrationSummaryDto,
    changed_sources: &mut HashSet<String>,
) -> Result<(), String> {
    if entry.operation_id.is_empty() {
        return Err(
            "Incoming work migration is invalid: operation ID. Synchronization was held."
                .to_string(),
        );
    }
    let key = incoming_receipt_key(server_url, &entry.operation_id);
    let old = load_existing_incoming_migration_in_conn(conn, &key).await?;
    let old_seq = old.as_ref().map_or(0, |v| v.sequence);
    if old.is_none() || entry.sequence > old_seq {
        if !entry.source_work.id.is_empty() {
            changed_sources.insert(entry.source_work.id.clone());
        }
    }
    let merged = merge_summary_into_previous_owned(server_url, entry, old)?;
    let (_, _, _, _) = validate_incoming_record_shape(&merged)?;
    write_incoming_migration_record_in_tx(conn, &key, &merged).await
}

pub async fn remember_incoming_migration_page_items_in_tx(
    conn: &mut SqliteConnection,
    server: &str,
    items: Vec<WorkMigrationSummaryDto>,
    cursor: i64,
) -> Result<(), String> {
    let server_url = normalize_content_server_url_strict(server, true)?;

    let mut changed_sources: HashSet<String> = HashSet::new();
    for entry in items {
        remember_single_incoming_summary_in_tx(conn, &server_url, entry, &mut changed_sources)
            .await?;
    }

    if !changed_sources.is_empty() {
        let summaries = list_incoming_migration_summaries_in_conn(conn, &server_url, true).await?;
        let mut successors: HashMap<String, Vec<String>> = HashMap::new();
        for summary in &summaries {
            if !summary.lineage.active {
                continue;
            }
            successors
                .entry(summary.lineage.source_work.id.clone())
                .or_default()
                .push(summary.lineage.target_work.id.clone());
        }

        for summary in &summaries {
            if summary.status != "blocked" {
                continue;
            }
            let mut remaining = vec![summary.lineage.target_work.id.clone()];
            let mut visited: HashSet<String> = HashSet::new();
            let mut affected = false;
            while let Some(id) = remaining.pop() {
                if affected {
                    break;
                }
                if !visited.insert(id.clone()) {
                    continue;
                }
                if changed_sources.contains(&id) {
                    affected = true;
                }
                if let Some(edges) = successors.get(&id) {
                    remaining.extend(edges.iter().cloned());
                }
            }
            if affected {
                let key = incoming_receipt_key(&server_url, &summary.operation_id);
                if let Some(mut reopened) =
                    load_existing_incoming_migration_in_conn(conn, &key).await?
                {
                    reopened.status = IncomingMigrationStatusDto::Pending;
                    reopened.error = None;
                    write_incoming_migration_record_in_tx(conn, &key, &reopened).await?;
                }
            }
        }
    }

    save_incoming_migration_cursor_in_tx(conn, &server_url, cursor).await?;
    Ok(())
}

pub async fn delete_local_novel_records_in_tx(
    conn: &mut SqliteConnection,
    ctx: &mut TxContext,
    input: &DeleteLocalNovelRecordsInputDto,
) -> Result<(), String> {
    let current = sqlx::query(
        "SELECT plugin_id, source_novel_id, path, name, last_read_at \
         FROM novel WHERE id = ?1",
    )
    .bind(input.id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(|err| format!("db content deletion: load novel for deletion: {err}"))?;

    let Some(current) = current else {
        return Ok(());
    };
    let cur_plugin: String = current.get("plugin_id");
    let cur_source_id: Option<String> = current.get("source_novel_id");
    let cur_path: String = current.get("path");
    let cur_name: String = current.get("name");
    let cur_last_read_at: Option<i64> = current.get("last_read_at");

    if cur_plugin != input.plugin_id
        || cur_source_id != input.source_novel_id
        || cur_path != input.path
    {
        return Err("Local work identity changed before deletion.".to_string());
    }

    if input.record_user_state_removal && has_user_state_schema_in_tx(conn).await? {
        let work_ref = UserStateWorkReferenceDto {
            plugin_id: cur_plugin.clone(),
            source_novel_id: cur_source_id.clone(),
            novel_path: cur_path.clone(),
            name: cur_name.clone(),
        };
        let category_ids: Vec<i64> = sqlx::query_scalar(
            "SELECT category_id FROM novel_category WHERE novel_id = ?1",
        )
        .bind(input.id)
        .fetch_all(&mut *conn)
        .await
        .map_err(|err| format!("db content deletion: list novel categories: {err}"))?;

        for cat_id in category_ids {
            record_membership_in_tx(conn, ctx, &[input.id], cat_id, false, false).await?;
        }

        let resume_key = user_state_entity_key(&UserStateEntityDto::Resume { work: work_ref })?;
        let has_resume_state = if cur_last_read_at.is_some() {
            true
        } else {
            let exists: i64 = sqlx::query_scalar(
                "SELECT EXISTS(SELECT 1 FROM user_state_intent WHERE entity_key = ?1) \
                 OR EXISTS(SELECT 1 FROM user_state_record WHERE entity_key = ?1) \
                 OR EXISTS(SELECT 1 FROM work_metadata_reading_state WHERE plugin_id = ?2 AND novel_path = ?3)",
            )
            .bind(&resume_key)
            .bind(&cur_plugin)
            .bind(&cur_path)
            .fetch_one(&mut *conn)
            .await
            .map_err(|err| format!("db content deletion: check resume user state: {err}"))?;
            exists != 0
        };
        if has_resume_state {
            record_resume_cleared_in_tx(conn, ctx, Some(&[input.id])).await?;
        }

        let chapter_sql = format!(
            "{USER_CHAPTER_SELECT} WHERE c.novel_id = ?1 \
             AND (c.progress > 0 OR c.read_at IS NOT NULL OR c.bookmark = 1)"
        );
        let raw_chapters = sqlx::query(AssertSqlSafe(chapter_sql))
            .bind(input.id)
            .fetch_all(&mut *conn)
            .await
            .map_err(|err| format!("db content deletion: list user state chapters: {err}"))?;
        let mut chapters: Vec<_> = raw_chapters.iter().map(map_user_chapter_row).collect();
        populate_user_chapter_composition_ids_in_tx(conn, &mut chapters).await?;

        if !chapters.is_empty() {
            let private_keys: HashSet<String> =
                sqlx::query_scalar("SELECT entity_key FROM user_state_private")
                    .fetch_all(&mut *conn)
                    .await
                    .map_err(|err| format!("db content deletion: list private user keys: {err}"))?
                    .into_iter()
                    .collect();

            let mut reading_resets = Vec::new();
            for row in &chapters {
                if row.progress > 0.0 || row.read_at.is_some() {
                    let key = user_state_entity_key(&UserStateEntityDto::Reading {
                        work: chapter_work_dto(row),
                        chapter: chapter_reference_dto(row),
                    })?;
                    if !private_keys.contains(&key) {
                        let mut reset = row.clone();
                        reset.progress = 0.0;
                        reset.read_at = None;
                        reading_resets.push(reset);
                    }
                }
            }
            if !reading_resets.is_empty() {
                record_chapter_rows_in_tx(conn, ctx, &reading_resets, "reading", false).await?;
            }

            let mut bookmark_resets = Vec::new();
            for row in &chapters {
                if row.bookmark != 0 {
                    let mut reset = row.clone();
                    reset.bookmark = 0;
                    bookmark_resets.push(reset);
                }
            }
            if !bookmark_resets.is_empty() {
                record_chapter_rows_in_tx(conn, ctx, &bookmark_resets, "bookmark", false).await?;
            }
        }
    }

    let chapter_ids: Vec<i64> =
        sqlx::query_scalar("SELECT id FROM chapter WHERE novel_id = ?1")
            .bind(input.id)
            .fetch_all(&mut *conn)
            .await
            .map_err(|err| format!("db content deletion: list chapter ids for cleanup: {err}"))?;

    sqlx::query(
        "DELETE FROM content_sync_cache \
         WHERE cache_key IN (SELECT 'norea-content-chapter-source:' || id FROM chapter WHERE novel_id = ?1)",
    )
    .bind(input.id)
    .execute(&mut *conn)
    .await
    .map_err(|err| format!("db content deletion: delete chapter download proofs: {err}"))?;

    sqlx::query("DELETE FROM novel WHERE id = ?1")
        .bind(input.id)
        .execute(&mut *conn)
        .await
        .map_err(|err| format!("db content deletion: delete novel: {err}"))?;

    if cur_plugin != "local" && has_user_state_schema_in_tx(conn).await? {
        sqlx::query(
            "UPDATE user_state_record \
             SET deferred_reason = 'missing-work', deferred_detail = NULL \
             WHERE applied_revision >= revision AND deferred_reason IS NULL \
               AND COALESCE(json_extract(payload, '$.entity.kind'), '') <> 'library' \
               AND json_extract(payload, '$.entity.work.pluginId') = ?1 \
               AND (json_extract(payload, '$.entity.work.novelPath') = ?3 \
                    OR (?2 IS NOT NULL AND lower(json_extract(payload, '$.entity.work.sourceNovelId')) = lower(?2)))",
        )
        .bind(&cur_plugin)
        .bind(&cur_source_id)
        .bind(&cur_path)
        .execute(&mut *conn)
        .await
        .map_err(|err| format!("db content deletion: park user state for deleted novel: {err}"))?;
    }

    sqlx::query(
        "DELETE FROM work_metadata_reading_state WHERE plugin_id = ?1 AND novel_path = ?2",
    )
    .bind(&input.plugin_id)
    .bind(&input.path)
    .execute(&mut *conn)
    .await
    .map_err(|err| format!("db content deletion: delete reading state: {err}"))?;

    sqlx::query("DELETE FROM content_sync_cache WHERE cache_key = ?1")
        .bind(format!("norea-content-source:{}", input.id))
        .execute(&mut *conn)
        .await
        .map_err(|err| format!("db content deletion: delete novel source cache: {err}"))?;

    ctx.record_work_directory(WorkDirectoryUpdateDto {
        novel_id: input.id,
        plugin_id: input.plugin_id.clone(),
        novel_path: input.path.clone(),
        directory: None,
        fingerprint: None,
    });
    for chapter_id in chapter_ids {
        ctx.record_chapter_directory(ChapterDirectoryUpdateDto {
            chapter_id,
            directory: None,
        });
    }

    Ok(())
}

// --- Tauri Commands ---

#[tauri::command]
pub async fn db_content_sync_cache_server_chapters(
    app: AppHandle,
    db: State<'_, AppDatabase>,
    novel_id: i64,
    chapters: Vec<ServerChapterSummaryInputDto>,
) -> Result<DbMutationEnvelope<u64>, String> {
    with_write_tx(
        db.writer(),
        TxOptions {
            remote_content_sync: true,
            metadata_root: MetadataRoot::App(app),
            ..TxOptions::default()
        },
        move |conn, ctx| {
            Box::pin(async move {
                let rows_affected = cache_server_chapters_in_tx(conn, novel_id, &chapters).await?;
                if rows_affected > 0 {
                    super::user_state::defer_user_state_for_novel_in_tx(conn, ctx, novel_id)
                        .await?;
                }
                Ok(rows_affected)
            })
        },
    )
    .await
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum UploadConflictPolicyDto {
    #[serde(rename = "prefer-complete")]
    PreferComplete,
    #[serde(rename = "keep-server")]
    KeepServer,
    #[serde(rename = "replace-server")]
    ReplaceServer,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ContentCatalogCacheDto {
    pub cursor: i64,
    #[serde(default)]
    pub tombstones: BTreeMap<String, bool>,
    #[serde(default)]
    pub uploaded: BTreeMap<String, String>,
    #[serde(default)]
    pub downloads: BTreeMap<String, bool>,
    #[serde(default)]
    pub excluded: Vec<String>,
    #[serde(default)]
    pub pending_uploads: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub local_cursor: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub upload_conflict_policy: Option<UploadConflictPolicyDto>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub includes_incomplete_chapters: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub local_discovery_version: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkSyncCacheDto {
    pub cursor: i64,
    pub fingerprints: BTreeMap<String, String>,
    pub file_versions: BTreeMap<String, String>,
    pub deleted: BTreeMap<String, bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkOverrideSyncCacheDto {
    pub cursor: i64,
    pub synced: BTreeMap<String, String>,
}

#[derive(Debug, Deserialize)]
#[serde(untagged)]
enum StoredWorkDeletionExclusionsDto {
    LegacyList(Vec<String>),
    Map(BTreeMap<String, Option<i64>>),
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerNovelSourceDto {
    pub server_url: String,
    pub work_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerChapterDownloadProofDto {
    pub chapter_id: i64,
    pub novel_id: i64,
    pub plugin_id: String,
    pub source_novel_id: Option<String>,
    pub novel_path: String,
    pub chapter_path: String,
    pub chapter_number: Option<String>,
    pub position: i64,
    pub server_url: String,
    pub fingerprint: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum NovelMigrationChapterDecisionKindDto {
    #[serde(rename = "copy-source")]
    CopySource,
    #[serde(rename = "keep-target")]
    KeepTarget,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NovelMigrationTargetChapterInfoDto {
    pub name: String,
    pub position: i64,
    pub page: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NovelMigrationChapterDto {
    pub source_chapter_path: String,
    pub source_chapter_number: Option<String>,
    pub target_chapter_path: Option<String>,
    pub target_chapter_number: Option<String>,
    pub decision: Option<NovelMigrationChapterDecisionKindDto>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub discard_source_content: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub explicit_source_discard: Option<ExplicitSourceContentDiscardDto>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub requires_target_upload: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expected_target_inventory: Option<ChapterPayloadInventoryDto>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_chapter: Option<NovelMigrationTargetChapterInfoDto>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NovelMigrationChapterDecisionDto {
    pub source_chapter_path: String,
    pub source_chapter_number: Option<String>,
    pub target_chapter_path: Option<String>,
    pub target_chapter_number: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub discard_source_content: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FinalizeWorkMigrationChapterRefDto {
    pub id: String,
    pub revision: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FinalizeWorkMigrationSourceDto {
    pub revision: String,
    pub chapters: Vec<FinalizeWorkMigrationChapterRefDto>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "decision")]
pub enum FinalizeWorkMigrationMappingDto {
    #[serde(rename = "copy-source", rename_all = "camelCase")]
    CopySource {
        source_chapter_id: String,
        target_chapter_id: String,
        target_revision: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        expected_target_inventory: Option<ChapterPayloadInventoryDto>,
    },
    #[serde(rename = "keep-target", rename_all = "camelCase")]
    KeepTarget {
        source_chapter_id: String,
        target_chapter_id: String,
        target_revision: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        expected_target_inventory: Option<ChapterPayloadInventoryDto>,
    },
    #[serde(rename = "delete-source", rename_all = "camelCase")]
    DeleteSource {
        source_chapter_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        explicit_source_discard: Option<ExplicitSourceContentDiscardDto>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FinalizeWorkMigrationRequestDto {
    pub operation_id: String,
    pub source: FinalizeWorkMigrationSourceDto,
    pub target: FinalizeWorkMigrationChapterRefDto,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub chapter_decisions: Option<Vec<NovelMigrationChapterDecisionDto>>,
    pub mappings: Vec<FinalizeWorkMigrationMappingDto>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum CopyWorkMigrationDecisionDto {
    #[serde(rename = "copy-source")]
    CopySource,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CopyWorkMigrationSourceDto {
    pub revision: String,
    pub chapter: FinalizeWorkMigrationChapterRefDto,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CopyWorkMigrationTargetChapterDto {
    pub chapter_path: String,
    pub chapter_number: Option<String>,
    pub name: String,
    pub position: i64,
    pub page: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CopyWorkMigrationTargetDto {
    pub id: String,
    pub revision: String,
    pub chapter: CopyWorkMigrationTargetChapterDto,
    pub expected_chapter: Option<FinalizeWorkMigrationChapterRefDto>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CopyWorkMigrationChapterRequestDto {
    pub decision: CopyWorkMigrationDecisionDto,
    pub source: CopyWorkMigrationSourceDto,
    pub target: CopyWorkMigrationTargetDto,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PendingNovelMigrationStatusDto {
    Pending,
    Failed,
    Blocked,
    Completed,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingNovelMigrationDto {
    pub version: i64,
    pub operation_id: String,
    pub server_url: String,
    pub source: MigrationWorkIdentityDto,
    pub target: MigrationWorkIdentityDto,
    pub target_local_novel_id: i64,
    pub chapters: Vec<NovelMigrationChapterDto>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_snapshot: Option<WorkMigrationSnapshotDto>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_metadata: Option<NovelMigrationTargetMetadataDto>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_cover_deletion_revision: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pending_copy_request: Option<CopyWorkMigrationChapterRequestDto>,
    pub status: PendingNovelMigrationStatusDto,
    pub created_at: i64,
    pub updated_at: i64,
    pub attempts: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub request: Option<FinalizeWorkMigrationRequestDto>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompletedNovelMigrationRequestDto {
    pub legacy_operation_id: String,
    pub legacy_request: FinalizeWorkMigrationRequestDto,
    pub current: FinalizeWorkMigrationRequestDto,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompletedNovelMigrationReconciliationDto {
    pub version: i64,
    pub completed: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub request: Option<CompletedNovelMigrationRequestDto>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IncomingCoverRepairCacheDto {
    pub checked: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChapterNumberMappingDto {
    pub chapter_path: String,
    pub from: String,
    pub to: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerChapterRenumberRequestDto {
    pub operation_id: String,
    pub expected_work_revision: String,
    pub mappings: Vec<ChapterNumberMappingDto>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ServerChapterRenumberStatusDto {
    Pending,
    Completed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerChapterRenumberJobDto {
    pub version: i64,
    pub operation_id: String,
    pub server_url: String,
    pub identity: MigrationWorkIdentityDto,
    pub mappings: Vec<ChapterNumberMappingDto>,
    pub status: ServerChapterRenumberStatusDto,
    pub created_at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub request: Option<ServerChapterRenumberRequestDto>,
}

fn valid_migration_work_identity(identity: &MigrationWorkIdentityDto) -> bool {
    !identity.plugin_id.trim().is_empty()
        && !identity.novel_id.trim().is_empty()
        && !identity.novel_path.trim().is_empty()
}

fn is_canonical_nonneg_chapter_number(value: &str) -> bool {
    if value.is_empty() || value.len() > 20 {
        return false;
    }
    let mut parts = value.split('.');
    let Some(int_part) = parts.next() else {
        return false;
    };
    if int_part.is_empty() || !int_part.bytes().all(|b| b.is_ascii_digit()) {
        return false;
    }
    if let Some(frac_part) = parts.next() {
        if frac_part.is_empty() || !frac_part.bytes().all(|b| b.is_ascii_digit()) {
            return false;
        }
    }
    if parts.next().is_some() {
        return false;
    }
    let Ok(parsed) = value.parse::<f64>() else {
        return false;
    };
    parsed.is_finite() && format!("{parsed}") == value
}

fn validate_pending_novel_migration(job: &PendingNovelMigrationDto) -> Result<String, String> {
    let invalid = || {
        "Stored novel migration is invalid. The source work remains protected.".to_string()
    };
    if job.version != 1
        || job.operation_id.is_empty()
        || !valid_migration_work_identity(&job.source)
        || !valid_migration_work_identity(&job.target)
    {
        return Err(invalid());
    }
    let normalized_server =
        normalize_content_server_url_strict(&job.server_url, true).map_err(|_| invalid())?;
    for chapter in &job.chapters {
        if let Some(discard) = chapter.discard_source_content {
            if !discard
                || chapter.decision.is_some()
                || chapter
                    .target_chapter_path
                    .as_deref()
                    .is_none_or(str::is_empty)
                || chapter.expected_target_inventory.is_some()
            {
                return Err(invalid());
            }
        }
        if let Some(ref explicit) = chapter.explicit_source_discard {
            if !explicit.approved_by_user
                || !is_valid_chapter_payload_inventory(&explicit.expected_source_inventory)
                || explicit.expected_source_inventory.body.is_none()
            {
                return Err(invalid());
            }
        }
        if let Some(requires_upload) = chapter.requires_target_upload {
            if !requires_upload
                || chapter.decision != Some(NovelMigrationChapterDecisionKindDto::CopySource)
                || chapter
                    .target_chapter_path
                    .as_deref()
                    .is_none_or(str::is_empty)
            {
                return Err(invalid());
            }
        }
    }
    if let Some(ref rev) = job.target_cover_deletion_revision {
        if rev.is_empty() {
            return Err(invalid());
        }
    }
    Ok(normalized_server)
}

fn validate_server_chapter_renumber_job(job: &ServerChapterRenumberJobDto) -> Result<(), String> {
    if job.version != 1
        || !is_uuid_str(&job.operation_id)
        || normalize_content_server_url_strict(&job.server_url, true).is_err()
        || !valid_migration_work_identity(&job.identity)
        || job.mappings.is_empty()
    {
        return Err(
            "Stored server chapter number reconciliation is invalid. Synchronization was held."
                .to_string(),
        );
    }
    let mut old_numbers = HashSet::with_capacity(job.mappings.len());
    let mut new_numbers = HashSet::with_capacity(job.mappings.len());
    let mut paths = HashSet::with_capacity(job.mappings.len());
    for mapping in &job.mappings {
        if mapping.chapter_path.is_empty()
            || !is_canonical_nonneg_chapter_number(&mapping.from)
            || !is_canonical_nonneg_chapter_number(&mapping.to)
            || mapping.from == mapping.to
            || !old_numbers.insert(mapping.from.as_str())
            || !new_numbers.insert(mapping.to.as_str())
            || !paths.insert(mapping.chapter_path.as_str())
        {
            return Err(
                "Stored server chapter number mapping is invalid. Synchronization was held."
                    .to_string(),
            );
        }
    }
    if let Some(ref req) = job.request {
        if req.operation_id != job.operation_id
            || req.expected_work_revision.is_empty()
            || req.mappings != job.mappings
        {
            return Err(
                "Stored server chapter number request does not match its mapping.".to_string(),
            );
        }
    }
    Ok(())
}

fn completed_migration_cache_key(server_url: &str, operation_id: &str) -> Result<String, String> {
    let normalized = normalize_content_server_url_strict(server_url, true)?;
    let encoded = serde_json::to_string(&(normalized, operation_id))
        .map_err(|err| format!("db content sync: encode completed migration key: {err}"))?;
    Ok(format!("{COMPLETED_NOVEL_MIGRATION_PREFIX}{encoded}"))
}

#[cfg(test)]
async fn read_cache_payload_in_conn(
    conn: &mut SqliteConnection,
    cache_key: &str,
) -> Result<Option<String>, String> {
    sqlx::query_scalar("SELECT payload FROM content_sync_cache WHERE cache_key = ?1")
        .bind(cache_key)
        .fetch_optional(&mut *conn)
        .await
        .map_err(|err| format!("db content sync: read cache: {err}"))
}

async fn write_cache_payload_in_tx(
    conn: &mut SqliteConnection,
    cache_key: &str,
    payload: &str,
) -> Result<(), String> {
    sqlx::query(
        "INSERT INTO content_sync_cache(cache_key, payload) VALUES (?1, ?2) \
         ON CONFLICT(cache_key) DO UPDATE SET payload = excluded.payload",
    )
    .bind(cache_key)
    .bind(payload)
    .execute(&mut *conn)
    .await
    .map_err(|err| format!("db content sync: write cache: {err}"))?;
    Ok(())
}

async fn read_cache_payload_from_pool(
    pool: &sqlx::SqlitePool,
    cache_key: &str,
) -> Result<Option<String>, String> {
    sqlx::query_scalar("SELECT payload FROM content_sync_cache WHERE cache_key = ?1")
        .bind(cache_key)
        .fetch_optional(pool)
        .await
        .map_err(|err| format!("db content sync: read cache: {err}"))
}

async fn write_cache_payload_in_pool(
    db: &AppDatabase,
    key: String,
    payload: String,
) -> Result<DbMutationEnvelope<()>, String> {
    with_write_tx(
        db.writer(),
        TxOptions {
            publish_metadata: false,
            notify_content_sync: false,
            ..TxOptions::default()
        },
        move |conn, _ctx| Box::pin(async move { write_cache_payload_in_tx(conn, &key, &payload).await }),
    )
    .await
}

fn catalog_cache_key(server_url: &str) -> Result<String, String> {
    let normalized = normalize_content_server_url_strict(server_url, true)?;
    Ok(format!("{CATALOG_CACHE_PREFIX}{normalized}"))
}

fn decode_catalog_cache(raw: &str) -> Result<ContentCatalogCacheDto, String> {
    serde_json::from_str(raw)
        .map_err(|err| format!("db content sync: invalid stored catalog cache: {err}"))
}

fn encode_catalog_cache(
    server_url: &str,
    cache: &ContentCatalogCacheDto,
) -> Result<(String, String), String> {
    let key = catalog_cache_key(server_url)?;
    let payload = serde_json::to_string(cache)
        .map_err(|err| format!("db content sync: encode catalog cache: {err}"))?;
    Ok((key, payload))
}

#[cfg(test)]
async fn read_catalog_cache_in_conn(
    conn: &mut SqliteConnection,
    server_url: &str,
) -> Result<Option<ContentCatalogCacheDto>, String> {
    let key = catalog_cache_key(server_url)?;
    let Some(raw) = read_cache_payload_in_conn(conn, &key).await? else {
        return Ok(None);
    };
    Ok(Some(decode_catalog_cache(&raw)?))
}

#[cfg(test)]
async fn write_catalog_cache_in_tx(
    conn: &mut SqliteConnection,
    server_url: &str,
    cache: &ContentCatalogCacheDto,
) -> Result<(), String> {
    let (key, payload) = encode_catalog_cache(server_url, cache)?;
    write_cache_payload_in_tx(conn, &key, &payload).await
}

fn work_cache_key(server_url: &str) -> Result<String, String> {
    let normalized = normalize_content_server_url_strict(server_url, true)?;
    Ok(format!("{WORK_SYNC_CACHE_KEY_PREFIX}{normalized}"))
}

fn decode_work_cache(raw: &str) -> Result<WorkSyncCacheDto, String> {
    serde_json::from_str(raw)
        .map_err(|err| format!("db content sync: invalid stored work cache: {err}"))
}

fn encode_work_cache(
    server_url: &str,
    cache: &WorkSyncCacheDto,
) -> Result<(String, String), String> {
    let key = work_cache_key(server_url)?;
    let payload = serde_json::to_string(cache)
        .map_err(|err| format!("db content sync: encode work cache: {err}"))?;
    Ok((key, payload))
}

#[cfg(test)]
async fn read_work_cache_in_conn(
    conn: &mut SqliteConnection,
    server_url: &str,
) -> Result<Option<WorkSyncCacheDto>, String> {
    let key = work_cache_key(server_url)?;
    let Some(raw) = read_cache_payload_in_conn(conn, &key).await? else {
        return Ok(None);
    };
    Ok(Some(decode_work_cache(&raw)?))
}

#[cfg(test)]
async fn write_work_cache_in_tx(
    conn: &mut SqliteConnection,
    server_url: &str,
    cache: &WorkSyncCacheDto,
) -> Result<(), String> {
    let (key, payload) = encode_work_cache(server_url, cache)?;
    write_cache_payload_in_tx(conn, &key, &payload).await
}

fn override_cache_key(server_url: &str) -> Result<String, String> {
    let normalized = normalize_content_server_url_strict(server_url, true)?;
    Ok(format!("{WORK_OVERRIDE_CACHE_PREFIX}{normalized}"))
}

fn decode_override_cache(raw: &str) -> Result<WorkOverrideSyncCacheDto, String> {
    serde_json::from_str(raw)
        .map_err(|err| format!("db content sync: invalid stored override cache: {err}"))
}

fn encode_override_cache(
    server_url: &str,
    cache: &WorkOverrideSyncCacheDto,
) -> Result<(String, String), String> {
    let key = override_cache_key(server_url)?;
    let payload = serde_json::to_string(cache)
        .map_err(|err| format!("db content sync: encode override cache: {err}"))?;
    Ok((key, payload))
}

#[cfg(test)]
async fn read_override_cache_in_conn(
    conn: &mut SqliteConnection,
    server_url: &str,
) -> Result<Option<WorkOverrideSyncCacheDto>, String> {
    let key = override_cache_key(server_url)?;
    let Some(raw) = read_cache_payload_in_conn(conn, &key).await? else {
        return Ok(None);
    };
    Ok(Some(decode_override_cache(&raw)?))
}

#[cfg(test)]
async fn write_override_cache_in_tx(
    conn: &mut SqliteConnection,
    server_url: &str,
    cache: &WorkOverrideSyncCacheDto,
) -> Result<(), String> {
    let (key, payload) = encode_override_cache(server_url, cache)?;
    write_cache_payload_in_tx(conn, &key, &payload).await
}

fn work_deletion_exclusions_key(server_url: &str) -> Result<String, String> {
    let normalized = normalize_content_server_url_strict(server_url, true)?;
    Ok(format!("{WORK_DELETION_EXCLUSIONS_PREFIX}{normalized}"))
}

fn decode_work_deletion_exclusions(
    raw: &str,
) -> Result<BTreeMap<String, Option<i64>>, String> {
    let parsed: StoredWorkDeletionExclusionsDto = serde_json::from_str(raw)
        .map_err(|err| format!("db content sync: invalid stored work deletion exclusions: {err}"))?;
    let mut map = BTreeMap::new();
    match parsed {
        StoredWorkDeletionExclusionsDto::LegacyList(items) => {
            for item in items {
                if !item.is_empty() {
                    map.insert(item, None);
                }
            }
        }
        StoredWorkDeletionExclusionsDto::Map(entries) => {
            for (dir, seq) in entries {
                if !dir.is_empty() {
                    map.insert(dir, seq);
                }
            }
        }
    }
    Ok(map)
}

fn encode_work_deletion_exclusions(
    server_url: &str,
    exclusions: &BTreeMap<String, Option<i64>>,
) -> Result<(String, String), String> {
    let key = work_deletion_exclusions_key(server_url)?;
    if exclusions.keys().any(|k| k.is_empty()) {
        return Err("db content sync: work deletion exclusion key must not be empty".to_string());
    }
    let payload = serde_json::to_string(exclusions)
        .map_err(|err| format!("db content sync: encode work deletion exclusions: {err}"))?;
    Ok((key, payload))
}

#[cfg(test)]
async fn read_work_deletion_exclusions_in_conn(
    conn: &mut SqliteConnection,
    server_url: &str,
) -> Result<Option<BTreeMap<String, Option<i64>>>, String> {
    let key = work_deletion_exclusions_key(server_url)?;
    let Some(raw) = read_cache_payload_in_conn(conn, &key).await? else {
        return Ok(None);
    };
    Ok(Some(decode_work_deletion_exclusions(&raw)?))
}

#[cfg(test)]
async fn write_work_deletion_exclusions_in_tx(
    conn: &mut SqliteConnection,
    server_url: &str,
    exclusions: &BTreeMap<String, Option<i64>>,
) -> Result<(), String> {
    let (key, payload) = encode_work_deletion_exclusions(server_url, exclusions)?;
    write_cache_payload_in_tx(conn, &key, &payload).await
}

fn chapter_deletion_exclusions_key(server_url: &str) -> Result<String, String> {
    let normalized = normalize_content_server_url_strict(server_url, true)?;
    Ok(format!("{CHAPTER_DELETION_EXCLUSIONS_PREFIX}{normalized}"))
}

fn decode_chapter_deletion_exclusions(raw: &str) -> Result<Vec<String>, String> {
    serde_json::from_str(raw).map_err(|err| {
        format!("db content sync: invalid stored chapter deletion exclusions: {err}")
    })
}

fn encode_chapter_deletion_exclusions(
    server_url: &str,
    exclusions: &[String],
) -> Result<(String, String), String> {
    let key = chapter_deletion_exclusions_key(server_url)?;
    let payload = serde_json::to_string(exclusions)
        .map_err(|err| format!("db content sync: encode chapter deletion exclusions: {err}"))?;
    Ok((key, payload))
}

#[cfg(test)]
async fn read_chapter_deletion_exclusions_in_conn(
    conn: &mut SqliteConnection,
    server_url: &str,
) -> Result<Option<Vec<String>>, String> {
    let key = chapter_deletion_exclusions_key(server_url)?;
    let Some(raw) = read_cache_payload_in_conn(conn, &key).await? else {
        return Ok(None);
    };
    Ok(Some(decode_chapter_deletion_exclusions(&raw)?))
}

#[cfg(test)]
async fn write_chapter_deletion_exclusions_in_tx(
    conn: &mut SqliteConnection,
    server_url: &str,
    exclusions: &[String],
) -> Result<(), String> {
    let (key, payload) = encode_chapter_deletion_exclusions(server_url, exclusions)?;
    write_cache_payload_in_tx(conn, &key, &payload).await
}

fn decode_novel_source(raw: &str) -> Result<ServerNovelSourceDto, String> {
    let mut parsed: ServerNovelSourceDto = serde_json::from_str(raw)
        .map_err(|_| "Stored content server novel source is invalid.".to_string())?;
    if parsed.work_id.trim().is_empty() {
        return Err("Stored content server novel source is invalid.".to_string());
    }
    parsed.server_url = normalize_content_server_url_strict(&parsed.server_url, true)
        .map_err(|_| "Stored content server novel source is invalid.".to_string())?;
    Ok(parsed)
}

fn encode_novel_source(
    novel_id: i64,
    source: &ServerNovelSourceDto,
) -> Result<(String, String), String> {
    if source.work_id.trim().is_empty() {
        return Err("Content server work ID is required.".to_string());
    }
    let normalized_source = ServerNovelSourceDto {
        server_url: normalize_content_server_url_strict(&source.server_url, true)?,
        work_id: source.work_id.clone(),
    };
    let key = format!("{SERVER_NOVEL_SOURCE_PREFIX}{novel_id}");
    let payload = serde_json::to_string(&normalized_source)
        .map_err(|err| format!("db content sync: encode novel source: {err}"))?;
    Ok((key, payload))
}

#[cfg(test)]
async fn read_novel_source_in_conn(
    conn: &mut SqliteConnection,
    novel_id: i64,
) -> Result<Option<ServerNovelSourceDto>, String> {
    let key = format!("{SERVER_NOVEL_SOURCE_PREFIX}{novel_id}");
    let Some(raw) = read_cache_payload_in_conn(conn, &key).await? else {
        return Ok(None);
    };
    Ok(Some(decode_novel_source(&raw)?))
}

#[cfg(test)]
async fn write_novel_source_in_tx(
    conn: &mut SqliteConnection,
    novel_id: i64,
    source: &ServerNovelSourceDto,
) -> Result<(), String> {
    let (key, payload) = encode_novel_source(novel_id, source)?;
    write_cache_payload_in_tx(conn, &key, &payload).await
}

fn encode_download_proof(
    proof: &ServerChapterDownloadProofDto,
) -> Result<(String, String), String> {
    let key = format!("{SERVER_CHAPTER_SOURCE_PREFIX}{}", proof.chapter_id);
    let payload = serde_json::to_string(proof)
        .map_err(|err| format!("db content sync: encode download proof: {err}"))?;
    Ok((key, payload))
}

#[cfg(test)]
async fn remember_download_proof_in_tx(
    conn: &mut SqliteConnection,
    proof: &ServerChapterDownloadProofDto,
) -> Result<(), String> {
    let (key, payload) = encode_download_proof(proof)?;
    write_cache_payload_in_tx(conn, &key, &payload).await
}

fn decode_novel_migrations(
    payloads: Vec<String>,
    normalized_server: &str,
    include_completed: bool,
) -> Result<Vec<PendingNovelMigrationDto>, String> {
    let mut out = Vec::new();
    for raw in payloads {
        let job: PendingNovelMigrationDto = serde_json::from_str(&raw).map_err(|_| {
            "Stored novel migration is invalid. The source work remains protected.".to_string()
        })?;
        let job_server = validate_pending_novel_migration(&job)?;
        if job_server == normalized_server
            && (include_completed || job.status != PendingNovelMigrationStatusDto::Completed)
        {
            out.push(job);
        }
    }
    Ok(out)
}

fn encode_novel_migration(
    mut job: PendingNovelMigrationDto,
) -> Result<(String, String), String> {
    let normalized = validate_pending_novel_migration(&job)?;
    job.server_url = normalized;
    let key = format!("{NOVEL_MIGRATION_CACHE_PREFIX}{}", job.operation_id);
    let payload = serde_json::to_string(&job)
        .map_err(|err| format!("db content sync: encode novel migration: {err}"))?;
    Ok((key, payload))
}

#[cfg(test)]
async fn list_novel_migrations_in_conn(
    conn: &mut SqliteConnection,
    server_url: &str,
    include_completed: bool,
) -> Result<Vec<PendingNovelMigrationDto>, String> {
    if server_url.trim().is_empty() {
        return Ok(Vec::new());
    }
    let normalized = normalize_content_server_url_strict(server_url, true)?;
    let payloads: Vec<String> = sqlx::query_scalar(
        "SELECT payload FROM content_sync_cache \
         WHERE cache_key LIKE ?1 ORDER BY cache_key",
    )
    .bind(format!("{NOVEL_MIGRATION_CACHE_PREFIX}%"))
    .fetch_all(&mut *conn)
    .await
    .map_err(|err| format!("db content sync: list novel migrations: {err}"))?;
    decode_novel_migrations(payloads, &normalized, include_completed)
}

#[cfg(test)]
async fn save_novel_migration_in_tx(
    conn: &mut SqliteConnection,
    job: PendingNovelMigrationDto,
) -> Result<(), String> {
    let (key, payload) = encode_novel_migration(job)?;
    write_cache_payload_in_tx(conn, &key, &payload).await
}

fn decode_completed_migration_reconciliation(
    raw: &str,
    operation_id: &str,
) -> Result<CompletedNovelMigrationReconciliationDto, String> {
    let parsed: CompletedNovelMigrationReconciliationDto = serde_json::from_str(raw)
        .map_err(|_| "The retained work migration reconciliation is invalid.".to_string())?;
    if parsed.version != 1
        || parsed
            .request
            .as_ref()
            .is_some_and(|req| req.legacy_operation_id != operation_id)
    {
        return Err("The retained work migration reconciliation is invalid.".to_string());
    }
    Ok(parsed)
}

fn encode_completed_migration_reconciliation(
    server_url: &str,
    operation_id: &str,
    record: &CompletedNovelMigrationReconciliationDto,
) -> Result<(String, String), String> {
    if record.version != 1
        || record
            .request
            .as_ref()
            .is_some_and(|req| req.legacy_operation_id != operation_id)
    {
        return Err("The retained work migration reconciliation is invalid.".to_string());
    }
    let key = completed_migration_cache_key(server_url, operation_id)?;
    let payload = serde_json::to_string(record).map_err(|err| {
        format!("db content sync: encode completed migration reconciliation: {err}")
    })?;
    Ok((key, payload))
}

#[cfg(test)]
async fn read_completed_migration_reconciliation_in_conn(
    conn: &mut SqliteConnection,
    server_url: &str,
    operation_id: &str,
) -> Result<Option<CompletedNovelMigrationReconciliationDto>, String> {
    let key = completed_migration_cache_key(server_url, operation_id)?;
    let Some(raw) = read_cache_payload_in_conn(conn, &key).await? else {
        return Ok(None);
    };
    Ok(Some(decode_completed_migration_reconciliation(
        &raw,
        operation_id,
    )?))
}

#[cfg(test)]
async fn write_completed_migration_reconciliation_in_tx(
    conn: &mut SqliteConnection,
    server_url: &str,
    operation_id: &str,
    record: &CompletedNovelMigrationReconciliationDto,
) -> Result<(), String> {
    let (key, payload) =
        encode_completed_migration_reconciliation(server_url, operation_id, record)?;
    write_cache_payload_in_tx(conn, &key, &payload).await
}

fn incoming_cover_repair_cache_key(server_url: &str) -> Result<String, String> {
    let normalized = normalize_content_server_url_strict(server_url, true)?;
    Ok(format!("{INCOMING_COVER_REPAIR_PREFIX}{normalized}"))
}

fn decode_incoming_cover_repair_cache(raw: &str) -> IncomingCoverRepairCacheDto {
    match serde_json::from_str::<IncomingCoverRepairCacheDto>(raw) {
        Ok(mut parsed) => {
            parsed.checked.retain(|item| !item.is_empty());
            parsed
        }
        Err(_) => IncomingCoverRepairCacheDto {
            checked: Vec::new(),
        },
    }
}

fn encode_incoming_cover_repair_cache(
    server_url: &str,
    cache: &IncomingCoverRepairCacheDto,
) -> Result<(String, String), String> {
    let key = incoming_cover_repair_cache_key(server_url)?;
    let payload = serde_json::to_string(cache)
        .map_err(|err| format!("db content sync: encode incoming cover repair cache: {err}"))?;
    Ok((key, payload))
}

#[cfg(test)]
async fn read_incoming_cover_repair_cache_in_conn(
    conn: &mut SqliteConnection,
    server_url: &str,
) -> Result<Option<IncomingCoverRepairCacheDto>, String> {
    let key = incoming_cover_repair_cache_key(server_url)?;
    let Some(raw) = read_cache_payload_in_conn(conn, &key).await? else {
        return Ok(None);
    };
    Ok(Some(decode_incoming_cover_repair_cache(&raw)))
}

#[cfg(test)]
async fn write_incoming_cover_repair_cache_in_tx(
    conn: &mut SqliteConnection,
    server_url: &str,
    cache: &IncomingCoverRepairCacheDto,
) -> Result<(), String> {
    let (key, payload) = encode_incoming_cover_repair_cache(server_url, cache)?;
    write_cache_payload_in_tx(conn, &key, &payload).await
}

fn decode_pending_renumber_reconciliations(
    payloads: Vec<String>,
) -> Result<Vec<ServerChapterRenumberJobDto>, String> {
    let mut out = Vec::with_capacity(payloads.len());
    for raw in payloads {
        let job: ServerChapterRenumberJobDto = serde_json::from_str(&raw).map_err(|_| {
            "Stored server chapter number reconciliation is invalid. Synchronization was held."
                .to_string()
        })?;
        validate_server_chapter_renumber_job(&job)?;
        out.push(job);
    }
    Ok(out)
}

fn encode_renumber_reconciliation(
    job: &ServerChapterRenumberJobDto,
) -> Result<(String, String), String> {
    validate_server_chapter_renumber_job(job)?;
    let key = format!("{SERVER_CHAPTER_RENUMBER_PREFIX}{}", job.operation_id);
    let payload = serde_json::to_string(job)
        .map_err(|err| format!("db content sync: encode renumber reconciliation: {err}"))?;
    Ok((key, payload))
}

#[cfg(test)]
async fn list_pending_renumber_reconciliations_in_conn(
    conn: &mut SqliteConnection,
) -> Result<Vec<ServerChapterRenumberJobDto>, String> {
    let payloads: Vec<String> = sqlx::query_scalar(
        "SELECT payload FROM content_sync_cache \
         WHERE cache_key LIKE ?1 AND json_extract(payload, '$.status') = 'pending' \
         ORDER BY json_extract(payload, '$.createdAt'), cache_key",
    )
    .bind(format!("{SERVER_CHAPTER_RENUMBER_PREFIX}%"))
    .fetch_all(&mut *conn)
    .await
    .map_err(|err| format!("db content sync: list pending renumber reconciliations: {err}"))?;
    decode_pending_renumber_reconciliations(payloads)
}

#[cfg(test)]
async fn save_renumber_reconciliation_in_tx(
    conn: &mut SqliteConnection,
    job: &ServerChapterRenumberJobDto,
) -> Result<(), String> {
    let (key, payload) = encode_renumber_reconciliation(job)?;
    write_cache_payload_in_tx(conn, &key, &payload).await
}

#[tauri::command]
pub async fn db_content_sync_read_catalog_cache(
    db: State<'_, AppDatabase>,
    server_url: String,
    read_mode: Option<ReadMode>,
) -> Result<Option<ContentCatalogCacheDto>, String> {
    let key = catalog_cache_key(&server_url)?;
    let Some(raw) =
        read_cache_payload_from_pool(db.pool_for(read_mode.unwrap_or(ReadMode::Committed)), &key)
            .await?
    else {
        return Ok(None);
    };
    Ok(Some(decode_catalog_cache(&raw)?))
}

#[tauri::command]
pub async fn db_content_sync_write_catalog_cache(
    db: State<'_, AppDatabase>,
    server_url: String,
    cache: ContentCatalogCacheDto,
) -> Result<DbMutationEnvelope<()>, String> {
    let (key, payload) = encode_catalog_cache(&server_url, &cache)?;
    write_cache_payload_in_pool(db.inner(), key, payload).await
}

#[tauri::command]
pub async fn db_content_sync_read_work_cache(
    db: State<'_, AppDatabase>,
    server_url: String,
    read_mode: Option<ReadMode>,
) -> Result<Option<WorkSyncCacheDto>, String> {
    let key = work_cache_key(&server_url)?;
    let Some(raw) =
        read_cache_payload_from_pool(db.pool_for(read_mode.unwrap_or(ReadMode::Committed)), &key)
            .await?
    else {
        return Ok(None);
    };
    Ok(Some(decode_work_cache(&raw)?))
}

#[tauri::command]
pub async fn db_content_sync_write_work_cache(
    db: State<'_, AppDatabase>,
    server_url: String,
    cache: WorkSyncCacheDto,
) -> Result<DbMutationEnvelope<()>, String> {
    let (key, payload) = encode_work_cache(&server_url, &cache)?;
    write_cache_payload_in_pool(db.inner(), key, payload).await
}

#[tauri::command]
pub async fn db_content_sync_read_override_cache(
    db: State<'_, AppDatabase>,
    server_url: String,
    read_mode: Option<ReadMode>,
) -> Result<Option<WorkOverrideSyncCacheDto>, String> {
    let key = override_cache_key(&server_url)?;
    let Some(raw) =
        read_cache_payload_from_pool(db.pool_for(read_mode.unwrap_or(ReadMode::Committed)), &key)
            .await?
    else {
        return Ok(None);
    };
    Ok(Some(decode_override_cache(&raw)?))
}

#[tauri::command]
pub async fn db_content_sync_write_override_cache(
    db: State<'_, AppDatabase>,
    server_url: String,
    cache: WorkOverrideSyncCacheDto,
) -> Result<DbMutationEnvelope<()>, String> {
    let (key, payload) = encode_override_cache(&server_url, &cache)?;
    write_cache_payload_in_pool(db.inner(), key, payload).await
}

#[tauri::command]
pub async fn db_content_sync_read_work_deletion_exclusions(
    db: State<'_, AppDatabase>,
    server_url: String,
    read_mode: Option<ReadMode>,
) -> Result<Option<BTreeMap<String, Option<i64>>>, String> {
    let key = work_deletion_exclusions_key(&server_url)?;
    let Some(raw) =
        read_cache_payload_from_pool(db.pool_for(read_mode.unwrap_or(ReadMode::Committed)), &key)
            .await?
    else {
        return Ok(None);
    };
    Ok(Some(decode_work_deletion_exclusions(&raw)?))
}

#[tauri::command]
pub async fn db_content_sync_write_work_deletion_exclusions(
    db: State<'_, AppDatabase>,
    server_url: String,
    exclusions: BTreeMap<String, Option<i64>>,
) -> Result<DbMutationEnvelope<()>, String> {
    let (key, payload) = encode_work_deletion_exclusions(&server_url, &exclusions)?;
    write_cache_payload_in_pool(db.inner(), key, payload).await
}

#[tauri::command]
pub async fn db_content_sync_read_chapter_deletion_exclusions(
    db: State<'_, AppDatabase>,
    server_url: String,
    read_mode: Option<ReadMode>,
) -> Result<Option<Vec<String>>, String> {
    let key = chapter_deletion_exclusions_key(&server_url)?;
    let Some(raw) =
        read_cache_payload_from_pool(db.pool_for(read_mode.unwrap_or(ReadMode::Committed)), &key)
            .await?
    else {
        return Ok(None);
    };
    Ok(Some(decode_chapter_deletion_exclusions(&raw)?))
}

#[tauri::command]
pub async fn db_content_sync_write_chapter_deletion_exclusions(
    db: State<'_, AppDatabase>,
    server_url: String,
    exclusions: Vec<String>,
) -> Result<DbMutationEnvelope<()>, String> {
    let (key, payload) = encode_chapter_deletion_exclusions(&server_url, &exclusions)?;
    write_cache_payload_in_pool(db.inner(), key, payload).await
}

#[tauri::command]
pub async fn db_content_sync_read_novel_source(
    db: State<'_, AppDatabase>,
    novel_id: i64,
    read_mode: Option<ReadMode>,
) -> Result<Option<ServerNovelSourceDto>, String> {
    let key = format!("{SERVER_NOVEL_SOURCE_PREFIX}{novel_id}");
    let Some(raw) =
        read_cache_payload_from_pool(db.pool_for(read_mode.unwrap_or(ReadMode::Committed)), &key)
            .await?
    else {
        return Ok(None);
    };
    Ok(Some(decode_novel_source(&raw)?))
}

#[tauri::command]
pub async fn db_content_sync_write_novel_source(
    db: State<'_, AppDatabase>,
    novel_id: i64,
    source: ServerNovelSourceDto,
) -> Result<DbMutationEnvelope<()>, String> {
    let (key, payload) = encode_novel_source(novel_id, &source)?;
    write_cache_payload_in_pool(db.inner(), key, payload).await
}

#[tauri::command]
pub async fn db_content_sync_remember_download_proof(
    db: State<'_, AppDatabase>,
    proof: ServerChapterDownloadProofDto,
) -> Result<DbMutationEnvelope<()>, String> {
    let (key, payload) = encode_download_proof(&proof)?;
    write_cache_payload_in_pool(db.inner(), key, payload).await
}

#[tauri::command]
pub async fn db_content_sync_clear_download_proof(
    db: State<'_, AppDatabase>,
    chapter_id: i64,
) -> Result<DbMutationEnvelope<()>, String> {
    with_write_tx(
        db.writer(),
        TxOptions {
            publish_metadata: false,
            notify_content_sync: false,
            ..TxOptions::default()
        },
        move |conn, _ctx| {
            Box::pin(async move {
                sqlx::query("DELETE FROM content_sync_cache WHERE cache_key = ?1")
                    .bind(format!("{SERVER_CHAPTER_SOURCE_PREFIX}{chapter_id}"))
                    .execute(&mut *conn)
                    .await
                    .map_err(|err| format!("db content sync: clear download proof: {err}"))?;
                Ok(())
            })
        },
    )
    .await
}

#[tauri::command]
pub async fn db_content_sync_list_novel_migrations(
    db: State<'_, AppDatabase>,
    server_url: String,
    include_completed: Option<bool>,
    read_mode: Option<ReadMode>,
) -> Result<Vec<PendingNovelMigrationDto>, String> {
    if server_url.trim().is_empty() {
        return Ok(Vec::new());
    }
    let normalized = normalize_content_server_url_strict(&server_url, true)?;
    let payloads: Vec<String> = sqlx::query_scalar(
        "SELECT payload FROM content_sync_cache \
         WHERE cache_key LIKE ?1 ORDER BY cache_key",
    )
    .bind(format!("{NOVEL_MIGRATION_CACHE_PREFIX}%"))
    .fetch_all(db.pool_for(read_mode.unwrap_or(ReadMode::Committed)))
    .await
    .map_err(|err| format!("db content sync: list novel migrations: {err}"))?;
    decode_novel_migrations(payloads, &normalized, include_completed.unwrap_or(false))
}

#[tauri::command]
pub async fn db_content_sync_save_novel_migration(
    db: State<'_, AppDatabase>,
    job: PendingNovelMigrationDto,
) -> Result<DbMutationEnvelope<()>, String> {
    let (key, payload) = encode_novel_migration(job)?;
    write_cache_payload_in_pool(db.inner(), key, payload).await
}

#[tauri::command]
pub async fn db_content_sync_read_completed_migration_reconciliation(
    db: State<'_, AppDatabase>,
    server_url: String,
    operation_id: String,
    read_mode: Option<ReadMode>,
) -> Result<Option<CompletedNovelMigrationReconciliationDto>, String> {
    let key = completed_migration_cache_key(&server_url, &operation_id)?;
    let Some(raw) =
        read_cache_payload_from_pool(db.pool_for(read_mode.unwrap_or(ReadMode::Committed)), &key)
            .await?
    else {
        return Ok(None);
    };
    Ok(Some(decode_completed_migration_reconciliation(
        &raw,
        &operation_id,
    )?))
}

#[tauri::command]
pub async fn db_content_sync_write_completed_migration_reconciliation(
    db: State<'_, AppDatabase>,
    server_url: String,
    operation_id: String,
    record: CompletedNovelMigrationReconciliationDto,
) -> Result<DbMutationEnvelope<()>, String> {
    let (key, payload) =
        encode_completed_migration_reconciliation(&server_url, &operation_id, &record)?;
    write_cache_payload_in_pool(db.inner(), key, payload).await
}

#[tauri::command]
pub async fn db_content_sync_read_incoming_cover_repair_cache(
    db: State<'_, AppDatabase>,
    server_url: String,
    read_mode: Option<ReadMode>,
) -> Result<Option<IncomingCoverRepairCacheDto>, String> {
    let key = incoming_cover_repair_cache_key(&server_url)?;
    let Some(raw) =
        read_cache_payload_from_pool(db.pool_for(read_mode.unwrap_or(ReadMode::Committed)), &key)
            .await?
    else {
        return Ok(None);
    };
    Ok(Some(decode_incoming_cover_repair_cache(&raw)))
}

#[tauri::command]
pub async fn db_content_sync_write_incoming_cover_repair_cache(
    db: State<'_, AppDatabase>,
    server_url: String,
    cache: IncomingCoverRepairCacheDto,
) -> Result<DbMutationEnvelope<()>, String> {
    let (key, payload) = encode_incoming_cover_repair_cache(&server_url, &cache)?;
    write_cache_payload_in_pool(db.inner(), key, payload).await
}

#[tauri::command]
pub async fn db_content_sync_list_pending_renumber_reconciliations(
    db: State<'_, AppDatabase>,
    read_mode: Option<ReadMode>,
) -> Result<Vec<ServerChapterRenumberJobDto>, String> {
    let payloads: Vec<String> = sqlx::query_scalar(
        "SELECT payload FROM content_sync_cache \
         WHERE cache_key LIKE ?1 AND json_extract(payload, '$.status') = 'pending' \
         ORDER BY json_extract(payload, '$.createdAt'), cache_key",
    )
    .bind(format!("{SERVER_CHAPTER_RENUMBER_PREFIX}%"))
    .fetch_all(db.pool_for(read_mode.unwrap_or(ReadMode::Committed)))
    .await
    .map_err(|err| format!("db content sync: list pending renumber reconciliations: {err}"))?;
    decode_pending_renumber_reconciliations(payloads)
}

#[tauri::command]
pub async fn db_content_sync_save_renumber_reconciliation(
    db: State<'_, AppDatabase>,
    job: ServerChapterRenumberJobDto,
) -> Result<DbMutationEnvelope<()>, String> {
    let (key, payload) = encode_renumber_reconciliation(&job)?;
    write_cache_payload_in_pool(db.inner(), key, payload).await
}

#[tauri::command]
pub async fn db_content_sync_list_chapters(
    db: State<'_, AppDatabase>,
    identities: Option<Vec<String>>,
    downloaded_only: Option<bool>,
    match_works: Option<bool>,
    read_mode: Option<ReadMode>,
) -> Result<Vec<ContentSyncChapterDto>, String> {
    let mut conn = db
        .pool_for(read_mode.unwrap_or(ReadMode::Committed))
        .acquire()
        .await
        .map_err(|err| format!("db content sync: acquire connection: {err}"))?;
    select_content_sync_chapters_in_conn(
        &mut conn,
        identities.as_deref(),
        downloaded_only.unwrap_or(false),
        match_works.unwrap_or(false),
    )
    .await
}

#[tauri::command]
pub async fn db_content_sync_list_untracked_chapters(
    db: State<'_, AppDatabase>,
    server_url: String,
) -> Result<Vec<ContentSyncChapterDto>, String> {
    let rows = sqlx::query(
        "WITH known(key) AS MATERIALIZED ( \
           SELECT entry.key \
           FROM content_sync_cache cache, json_each(cache.payload, '$.downloads') entry \
           WHERE cache.cache_key = ?1 \
         ) \
         SELECT \
           c.id AS chapterId, n.id AS novelId, n.plugin_id AS pluginId, n.path AS novelPath, \
           n.source_novel_id AS sourceNovelId, c.path AS chapterPath, n.name AS novelName, \
           n.author, n.summary, n.is_local AS isLocal, c.name AS chapterName, \
           c.chapter_number AS chapterNumber, c.position, c.page, \
           COALESCE(c.stored_content_type, c.content_type) AS contentType, \
           c.is_downloaded AS isDownloaded, c.media_repair_needed AS mediaRepairNeeded, \
           c.content_bytes AS contentBytes, c.media_bytes AS mediaBytes, \
           EXISTS(SELECT 1 FROM chapter_download_queue q WHERE q.chapter_id = c.id) AS isDownloadQueued \
         FROM chapter c \
         JOIN novel n ON n.id = c.novel_id \
         LEFT JOIN known ON known.key = json_array(n.plugin_id, n.path, c.path) \
         WHERE n.source_novel_id IS NOT NULL \
           AND n.is_local = 0 \
           AND n.plugin_id <> 'local' \
           AND (c.is_downloaded = 1 OR c.content_bytes > 0) \
           AND known.key IS NULL \
         ORDER BY n.id, c.position, c.id",
    )
    .bind(format!("norea-content-catalog:{server_url}"))
    .fetch_all(db.reader())
    .await
    .map_err(|err| format!("db content sync: list untracked chapters: {err}"))?;

    Ok(rows.iter().map(map_content_sync_chapter_row).collect())
}

#[tauri::command]
pub async fn db_content_sync_list_chapters_page(
    db: State<'_, AppDatabase>,
    downloaded_only: Option<bool>,
    exclude_local: Option<bool>,
    work_identities: Option<Vec<String>>,
    after: Option<ContentSyncChapterCursorDto>,
    limit: Option<u32>,
    read_mode: Option<ReadMode>,
) -> Result<ContentSyncChaptersPageDto, String> {
    let mut conn = db
        .pool_for(read_mode.unwrap_or(ReadMode::Committed))
        .acquire()
        .await
        .map_err(|err| format!("db content sync: acquire connection: {err}"))?;
    select_content_sync_chapters_page_in_conn(
        &mut conn,
        downloaded_only.unwrap_or(false),
        exclude_local.unwrap_or(false),
        work_identities.as_deref(),
        after.as_ref(),
        limit,
    )
    .await
}

#[tauri::command]
pub async fn db_content_sync_list_untracked_chapters_page(
    db: State<'_, AppDatabase>,
    server_url: String,
    after: Option<ContentSyncChapterCursorDto>,
    limit: Option<u32>,
    read_mode: Option<ReadMode>,
) -> Result<ContentSyncChaptersPageDto, String> {
    let mut conn = db
        .pool_for(read_mode.unwrap_or(ReadMode::Committed))
        .acquire()
        .await
        .map_err(|err| format!("db content sync: acquire connection: {err}"))?;
    select_untracked_content_sync_chapters_page_in_conn(
        &mut conn,
        &server_url,
        after.as_ref(),
        limit,
    )
    .await
}

#[tauri::command]
pub async fn db_content_sync_can_upload_chapter(
    db: State<'_, AppDatabase>,
    chapter_id: i64,
    read_mode: Option<ReadMode>,
) -> Result<bool, String> {
    let ready: i64 = sqlx::query_scalar(
        "SELECT EXISTS( \
           SELECT 1 FROM chapter c \
           JOIN novel n ON n.id = c.novel_id \
           WHERE c.id = ?1 \
             AND n.is_local = 0 \
             AND n.plugin_id <> 'local' \
             AND (c.is_downloaded = 1 OR c.content_bytes > 0) \
             AND NOT EXISTS(SELECT 1 FROM chapter_download_queue q WHERE q.chapter_id = c.id) \
         ) AS ready",
    )
    .bind(chapter_id)
    .fetch_one(db.pool_for(read_mode.unwrap_or(ReadMode::Committed)))
    .await
    .map_err(|err| format!("db content sync: check can upload chapter: {err}"))?;

    Ok(ready != 0)
}

#[tauri::command]
pub async fn db_content_sync_import_metadata(
    app: AppHandle,
    db: State<'_, AppDatabase>,
    manifest: PackageManifestInputDto,
    server_url: Option<String>,
) -> Result<DbMutationEnvelope<ImportedContentMetadataDto>, String> {
    with_write_tx(
        db.writer(),
        TxOptions {
            remote_content_sync: true,
            metadata_root: MetadataRoot::App(app),
            ..TxOptions::default()
        },
        move |conn, ctx| {
            Box::pin(async move {
                let imported =
                    import_content_metadata_in_tx(conn, &manifest, server_url.as_deref()).await?;
                super::user_state::defer_user_state_for_novel_in_tx(conn, ctx, imported.novel_id)
                    .await?;
                Ok(imported)
            })
        },
    )
    .await
}

#[tauri::command]
pub async fn db_content_sync_mark_installed(
    app: AppHandle,
    db: State<'_, AppDatabase>,
    chapter_id: i64,
    content_type: String,
    content_bytes: i64,
    media_bytes: i64,
    media_complete: bool,
) -> Result<DbMutationEnvelope<()>, String> {
    let envelope = with_write_tx(
        db.writer(),
        TxOptions {
            remote_content_sync: true,
            metadata_root: MetadataRoot::App(app.clone()),
            ..TxOptions::default()
        },
        move |conn, _ctx| {
            Box::pin(async move {
                let res = sqlx::query(
                    "UPDATE chapter \
                     SET is_downloaded = ?5, stored_content_type = ?2, content_bytes = ?3, \
                         media_bytes = ?4, media_repair_needed = ?6, \
                         media_bytes_checked_at = unixepoch(), updated_at = unixepoch() \
                     WHERE id = ?1",
                )
                .bind(chapter_id)
                .bind(content_type)
                .bind(content_bytes)
                .bind(media_bytes)
                .bind(i64::from(media_complete))
                .bind(i64::from(!media_complete))
                .execute(&mut *conn)
                .await
                .map_err(|err| format!("db content sync: mark chapter installed: {err}"))?;
                if res.rows_affected() != 1 {
                    return Err("Downloaded chapter no longer exists locally.".to_string());
                }
                Ok(())
            })
        },
    )
    .await?;
    super::chapter_digest::refresh_chapter_payload_digest_best_effort(&app, &db, chapter_id).await;
    Ok(envelope)
}

#[tauri::command]
pub async fn db_content_sync_journal_head(
    db: State<'_, AppDatabase>,
    read_mode: Option<ReadMode>,
) -> Result<i64, String> {
    sqlx::query_scalar("SELECT COALESCE(MAX(sequence), 0) AS sequence FROM content_sync_journal")
        .fetch_one(db.pool_for(read_mode.unwrap_or(ReadMode::Committed)))
        .await
        .map_err(|err| format!("db content sync: read journal head: {err}"))
}

#[tauri::command]
pub async fn db_content_sync_read_journal(
    db: State<'_, AppDatabase>,
    after: i64,
    through: i64,
    read_mode: Option<ReadMode>,
) -> Result<Vec<ContentJournalEntryDto>, String> {
    let rows = sqlx::query(
        "SELECT j.sequence, j.state_key AS key \
         FROM content_sync_journal j \
         JOIN ( \
           SELECT MAX(sequence) AS sequence \
           FROM content_sync_journal \
           WHERE sequence > ?1 AND sequence <= ?2 \
           GROUP BY state_key \
         ) latest ON latest.sequence = j.sequence \
         ORDER BY j.sequence",
    )
    .bind(after)
    .bind(through)
    .fetch_all(db.pool_for(read_mode.unwrap_or(ReadMode::Committed)))
    .await
    .map_err(|err| format!("db content sync: read journal entries: {err}"))?;

    Ok(rows
        .into_iter()
        .map(|r| ContentJournalEntryDto {
            sequence: r.get("sequence"),
            key: r.get("key"),
        })
        .collect())
}

/// Journal key prefix marking a chapter whose stored content was fetched from its source.
const SOURCE_DOWNLOAD_JOURNAL_PREFIX: &str = "source-download:";

async fn record_source_download_in_tx(
    conn: &mut SqliteConnection,
    chapter_id: i64,
) -> Result<u64, String> {
    let result = sqlx::query(
        "INSERT INTO content_sync_journal(state_key) \
         SELECT ?1 || json_array(n.plugin_id, n.path, c.path) \
         FROM chapter c JOIN novel n ON n.id = c.novel_id \
         WHERE c.id = ?2",
    )
    .bind(SOURCE_DOWNLOAD_JOURNAL_PREFIX)
    .bind(chapter_id)
    .execute(&mut *conn)
    .await
    .map_err(|err| format!("db content sync: record source download: {err}"))?;
    Ok(result.rows_affected())
}

/// Records that the chapter's stored content came from its source rather than the content server.
#[tauri::command]
pub async fn db_content_sync_record_source_download(
    db: State<'_, AppDatabase>,
    chapter_id: i64,
) -> Result<DbMutationEnvelope<u64>, String> {
    with_write_tx(db.writer(), TxOptions::default(), move |conn, _ctx| {
        Box::pin(async move { record_source_download_in_tx(conn, chapter_id).await })
    })
    .await
}

#[tauri::command]
pub async fn db_content_sync_is_migration_source_held(
    db: State<'_, AppDatabase>,
    server_url: String,
    identity: MigrationWorkIdentityDto,
    read_mode: Option<ReadMode>,
) -> Result<bool, String> {
    let mut conn = db
        .pool_for(read_mode.unwrap_or(ReadMode::Committed))
        .acquire()
        .await
        .map_err(|err| format!("db content sync: acquire connection: {err}"))?;
    is_novel_migration_source_held_in_conn(
        &mut conn,
        &server_url,
        &identity.plugin_id,
        &identity.novel_path,
        &identity.novel_id,
    )
    .await
}

#[tauri::command]
pub async fn db_content_sync_record_pending_novel_merge(
    db: State<'_, AppDatabase>,
    input: RecordPendingNovelMergeInputDto,
) -> Result<DbMutationEnvelope<String>, String> {
    with_write_tx(
        db.writer(),
        TxOptions {
            publish_metadata: false,
            notify_content_sync: false,
            ..TxOptions::default()
        },
        move |conn, _ctx| {
            Box::pin(async move { record_pending_novel_merge_in_tx(conn, &input).await })
        },
    )
    .await
}

#[tauri::command]
pub async fn db_content_sync_list_incoming_migration_summaries(
    db: State<'_, AppDatabase>,
    server_url: String,
    include_completed: Option<bool>,
    read_mode: Option<ReadMode>,
) -> Result<Vec<IncomingMigrationSummaryDto>, String> {
    let mut conn = db
        .pool_for(read_mode.unwrap_or_default())
        .acquire()
        .await
        .map_err(|err| format!("db content sync: acquire connection: {err}"))?;
    list_incoming_migration_summaries_in_conn(
        &mut conn,
        &server_url,
        include_completed.unwrap_or(false),
    )
    .await
}

#[tauri::command]
pub async fn db_content_sync_read_incoming_migrations(
    db: State<'_, AppDatabase>,
    server_url: String,
    operation_ids: Option<Vec<String>>,
    include_completed: Option<bool>,
    read_mode: Option<ReadMode>,
) -> Result<Vec<ContentSyncCacheEntryDto>, String> {
    let mut conn = db
        .pool_for(read_mode.unwrap_or_default())
        .acquire()
        .await
        .map_err(|err| format!("db content sync: acquire connection: {err}"))?;
    read_incoming_migrations_in_conn(
        &mut conn,
        &server_url,
        operation_ids.as_deref(),
        include_completed.unwrap_or(false),
    )
    .await
}

#[tauri::command]
pub async fn db_content_sync_save_incoming_migration(
    db: State<'_, AppDatabase>,
    record: IncomingMigrationRecordDto,
) -> Result<DbMutationEnvelope<()>, String> {
    with_write_tx(
        db.writer(),
        TxOptions {
            publish_metadata: false,
            notify_content_sync: false,
            ..TxOptions::default()
        },
        move |conn, _ctx| {
            Box::pin(async move { save_incoming_migration_owned_in_tx(conn, record).await })
        },
    )
    .await
}

#[tauri::command]
pub async fn db_content_sync_get_incoming_migration_cursor(
    db: State<'_, AppDatabase>,
    server_url: String,
    read_mode: Option<ReadMode>,
) -> Result<i64, String> {
    let mut conn = db
        .pool_for(read_mode.unwrap_or_default())
        .acquire()
        .await
        .map_err(|err| format!("db content sync: acquire connection: {err}"))?;
    get_incoming_migration_cursor_in_conn(&mut conn, &server_url).await
}

#[tauri::command]
pub async fn db_content_sync_save_incoming_migration_cursor(
    db: State<'_, AppDatabase>,
    server_url: String,
    cursor: i64,
) -> Result<DbMutationEnvelope<()>, String> {
    with_write_tx(
        db.writer(),
        TxOptions {
            publish_metadata: false,
            notify_content_sync: false,
            ..TxOptions::default()
        },
        move |conn, _ctx| {
            Box::pin(async move {
                save_incoming_migration_cursor_in_tx(conn, &server_url, cursor).await
            })
        },
    )
    .await
}

#[tauri::command]
pub async fn db_content_sync_remember_incoming_migration_page(
    db: State<'_, AppDatabase>,
    server_url: String,
    items: Vec<WorkMigrationSummaryDto>,
    cursor: i64,
) -> Result<DbMutationEnvelope<()>, String> {
    with_write_tx(
        db.writer(),
        TxOptions {
            publish_metadata: false,
            notify_content_sync: false,
            ..TxOptions::default()
        },
        move |conn, _ctx| {
            Box::pin(async move {
                remember_incoming_migration_page_items_in_tx(conn, &server_url, items, cursor).await
            })
        },
    )
    .await
}

#[tauri::command]
pub async fn db_content_sync_compact_incoming_migrations(
    db: State<'_, AppDatabase>,
    server_url: String,
) -> Result<DbMutationEnvelope<u64>, String> {
    with_write_tx(
        db.writer(),
        TxOptions {
            publish_metadata: false,
            notify_content_sync: false,
            ..TxOptions::default()
        },
        move |conn, _ctx| {
            Box::pin(async move { compact_incoming_migration_receipts_in_tx(conn, &server_url).await })
        },
    )
    .await
}

#[tauri::command]
pub async fn db_content_sync_complete_absent_incoming_migrations(
    db: State<'_, AppDatabase>,
    server_url: String,
    operation_ids: Vec<String>,
) -> Result<DbMutationEnvelope<Vec<String>>, String> {
    with_write_tx(
        db.writer(),
        TxOptions {
            publish_metadata: false,
            notify_content_sync: false,
            ..TxOptions::default()
        },
        move |conn, _ctx| {
            Box::pin(async move {
                complete_absent_incoming_migrations_in_tx(conn, &server_url, &operation_ids).await
            })
        },
    )
    .await
}

// --- Content Deletion Commands ---

#[tauri::command]
pub async fn db_content_deletion_list_stored_novel_ids(
    db: State<'_, AppDatabase>,
    read_mode: Option<ReadMode>,
) -> Result<Vec<i64>, String> {
    sqlx::query_scalar(
        "SELECT n.id FROM novel n \
         WHERE n.is_local = 0 \
           AND EXISTS( \
             SELECT 1 FROM chapter c \
             WHERE c.novel_id = n.id AND (c.is_downloaded = 1 OR c.media_repair_needed = 1) \
           )",
    )
    .fetch_all(db.pool_for(read_mode.unwrap_or_default()))
    .await
    .map_err(|err| format!("db content deletion: list stored novel ids: {err}"))
}

#[tauri::command]
pub async fn db_content_deletion_list_downloaded_chapter_ids(
    db: State<'_, AppDatabase>,
    novel_ids: Option<Vec<i64>>,
    read_mode: Option<ReadMode>,
) -> Result<Vec<i64>, String> {
    let pool = db.pool_for(read_mode.unwrap_or_default());
    let base = "SELECT c.id FROM chapter c JOIN novel n ON n.id = c.novel_id \
                WHERE n.is_local = 0 \
                  AND (c.is_downloaded = 1 OR c.content_bytes > 0 OR c.media_repair_needed = 1)";
    let Some(ids) = novel_ids else {
        return sqlx::query_scalar(AssertSqlSafe(format!("{base} ORDER BY c.id")))
            .fetch_all(pool)
            .await
            .map_err(|err| format!("db content deletion: list downloaded chapter ids: {err}"));
    };
    let mut unique: Vec<i64> = ids.into_iter().collect::<HashSet<_>>().into_iter().collect();
    unique.sort_unstable();
    let mut out = Vec::new();
    for chunk in unique.chunks(500) {
        let placeholders: Vec<String> = (1..=chunk.len()).map(|i| format!("?{i}")).collect();
        let sql = format!("{base} AND c.novel_id IN ({})", placeholders.join(","));
        let mut query = sqlx::query_scalar(AssertSqlSafe(sql));
        for &id in chunk {
            query = query.bind(id);
        }
        let rows: Vec<i64> = query
            .fetch_all(pool)
            .await
            .map_err(|err| format!("db content deletion: list downloaded chapter ids: {err}"))?;
        out.extend(rows);
    }
    out.sort_unstable();
    Ok(out)
}

#[tauri::command]
pub async fn db_content_deletion_find_local_novel(
    db: State<'_, AppDatabase>,
    plugin_id: String,
    source_novel_id: String,
    read_mode: Option<ReadMode>,
) -> Result<Option<NovelDetailRecordDto>, String> {
    let mut conn = db
        .pool_for(read_mode.unwrap_or_default())
        .acquire()
        .await
        .map_err(|err| format!("db content deletion: acquire connection: {err}"))?;
    let id: Option<i64> = sqlx::query_scalar(
        "SELECT id FROM novel WHERE plugin_id = ?1 AND source_novel_id = ?2",
    )
    .bind(plugin_id)
    .bind(source_novel_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(|err| format!("db content deletion: find local novel: {err}"))?;
    match id {
        Some(novel_id) => get_novel_by_id_in_conn(&mut conn, novel_id).await,
        None => Ok(None),
    }
}

#[tauri::command]
pub async fn db_content_deletion_delete_novel_records(
    app: AppHandle,
    db: State<'_, AppDatabase>,
    input: DeleteLocalNovelRecordsInputDto,
) -> Result<DbMutationEnvelope<()>, String> {
    with_write_tx(
        db.writer(),
        TxOptions::with_app_metadata(app),
        move |conn, ctx| {
            Box::pin(async move { delete_local_novel_records_in_tx(conn, ctx, &input).await })
        },
    )
    .await
}

fn verify_download_clear_row(
    row: &sqlx::sqlite::SqliteRow,
    expected: &NovelIdentityGuardInputDto,
    stage_error: &str,
) -> Result<(), String> {
    let plugin_id: String = row.get("plugin_id");
    let source_novel_id: Option<String> = row.get("source_novel_id");
    let path: String = row.get("path");
    let is_local: i64 = row.get("is_local");
    if plugin_id != expected.plugin_id
        || source_novel_id != expected.source_novel_id
        || path != expected.path
        || is_local != 0
    {
        return Err(stage_error.to_string());
    }
    Ok(())
}

#[tauri::command]
pub async fn db_content_deletion_verify_download_clear(
    db: State<'_, AppDatabase>,
    input: NovelIdentityGuardInputDto,
    read_mode: Option<ReadMode>,
) -> Result<bool, String> {
    let row = sqlx::query(
        "SELECT plugin_id, source_novel_id, path, is_local FROM novel WHERE id = ?1",
    )
    .bind(input.id)
    .fetch_optional(db.pool_for(read_mode.unwrap_or_default()))
    .await
    .map_err(|err| format!("db content deletion: verify download clear: {err}"))?;
    let Some(row) = row else {
        return Ok(false);
    };
    verify_download_clear_row(
        &row,
        &input,
        "Local work identity changed before download deletion.",
    )?;
    Ok(true)
}

async fn commit_download_clear_in_tx(
    conn: &mut SqliteConnection,
    ctx: &mut TxContext,
    input: &NovelIdentityGuardInputDto,
) -> Result<(), String> {
    let row = sqlx::query(
        "SELECT plugin_id, source_novel_id, path, is_local FROM novel WHERE id = ?1",
    )
    .bind(input.id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(|err| format!("db content deletion: re-verify download clear: {err}"))?;
    let Some(row) = row else {
        return Ok(());
    };
    verify_download_clear_row(
        &row,
        input,
        "Local work identity changed during download deletion.",
    )?;

    let chapter_ids: Vec<i64> =
        sqlx::query_scalar("SELECT id FROM chapter WHERE novel_id = ?1")
            .bind(input.id)
            .fetch_all(&mut *conn)
            .await
            .map_err(|err| format!("db content deletion: list cleared chapters: {err}"))?;

    // Remember explicitly deleted downloaded chapters so automatic download goals
    // do not re-download them if the work is later added back to the library.
    sqlx::query(
        "INSERT INTO chapter_download_goal_exclusion (chapter_id, created_at) \
         SELECT id, unixepoch() FROM chapter \
         WHERE novel_id = ?1 \
           AND (is_downloaded = 1 OR content_bytes > 0 OR media_bytes > 0 OR media_repair_needed = 1) \
         ON CONFLICT(chapter_id) DO NOTHING",
    )
    .bind(input.id)
    .execute(&mut *conn)
    .await
    .map_err(|err| {
        format!("db content deletion: exclude cleared chapters from download goals: {err}")
    })?;

    sqlx::query(
        "UPDATE chapter \
         SET is_downloaded = 0, content_bytes = 0, media_bytes = 0, \
             media_repair_needed = 0, media_bytes_checked_at = NULL, \
             updated_at = unixepoch() \
         WHERE novel_id = ?1",
    )
    .bind(input.id)
    .execute(&mut *conn)
    .await
    .map_err(|err| format!("db content deletion: clear chapter downloads: {err}"))?;

    sqlx::query("DELETE FROM work_metadata_directory_cache WHERE novel_id = ?1")
        .bind(input.id)
        .execute(&mut *conn)
        .await
        .map_err(|err| format!("db content deletion: clear chapter directory cache: {err}"))?;

    for table in [
        "work_metadata_file_cache",
        "work_metadata_sync_journal",
        "work_metadata_dirty",
    ] {
        sqlx::query(AssertSqlSafe(format!(
            "DELETE FROM {table} WHERE plugin_id = ?1 AND path = ?2"
        )))
        .bind(&input.plugin_id)
        .bind(&input.path)
        .execute(&mut *conn)
        .await
        .map_err(|err| format!("db content deletion: clear {table}: {err}"))?;
    }

    ctx.record_work_directory(WorkDirectoryUpdateDto {
        novel_id: input.id,
        plugin_id: input.plugin_id.clone(),
        novel_path: input.path.clone(),
        directory: None,
        fingerprint: None,
    });
    for chapter_id in chapter_ids {
        ctx.record_chapter_directory(ChapterDirectoryUpdateDto {
            chapter_id,
            directory: None,
        });
    }

    let _ = canonical_json_value;
    Ok(())
}

#[tauri::command]
pub async fn db_content_deletion_commit_download_clear(
    db: State<'_, AppDatabase>,
    input: NovelIdentityGuardInputDto,
) -> Result<DbMutationEnvelope<()>, String> {
    with_write_tx(
        db.writer(),
        TxOptions {
            publish_metadata: false,
            ..TxOptions::default()
        },
        move |conn, ctx| Box::pin(async move { commit_download_clear_in_tx(conn, ctx, &input).await }),
    )
    .await
}

#[tauri::command]
pub async fn db_content_deletion_list_novel_chapter_ids(
    db: State<'_, AppDatabase>,
    novel_id: i64,
    read_mode: Option<ReadMode>,
) -> Result<Vec<i64>, String> {
    sqlx::query_scalar("SELECT id FROM chapter WHERE novel_id = ?1")
        .bind(novel_id)
        .fetch_all(db.pool_for(read_mode.unwrap_or_default()))
        .await
        .map_err(|err| format!("db content deletion: list novel chapter ids: {err}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::test_support::open_test_db;

    #[tokio::test]
    async fn cache_server_chapters_and_import_metadata_work() {
        let test = open_test_db().await;
        let db = &test.db;
        let mut conn = db.writer().acquire().await.unwrap();

        sqlx::query(
            "INSERT INTO novel(id, plugin_id, path, source_novel_id, name, in_library) \
             VALUES (1, 'src', '/book', 'book-1', 'Book', 1)",
        )
        .execute(&mut *conn)
        .await
        .unwrap();

        let rows_affected = cache_server_chapters_in_tx(
            &mut conn,
            1,
            &[ServerChapterSummaryInputDto {
                chapter_path: "/ch-1".to_string(),
                name: "Chapter 1".to_string(),
                position: 0,
                chapter_number: Some("1".to_string()),
                content_type: "html".to_string(),
                page: "1".to_string(),
            }],
        )
        .await
        .unwrap();
        assert_eq!(rows_affected, 1);

        let mismatch = cache_server_chapters_in_tx(
            &mut conn,
            1,
            &[ServerChapterSummaryInputDto {
                chapter_path: "/ch-1".to_string(),
                name: "Chapter 1".to_string(),
                position: 0,
                chapter_number: Some("99".to_string()),
                content_type: "html".to_string(),
                page: "1".to_string(),
            }],
        )
        .await;
        assert!(mismatch
            .unwrap_err()
            .contains("Synchronize the corrected work metadata"));

        let imported = import_content_metadata_in_tx(
            &mut conn,
            &PackageManifestInputDto {
                identity: PackageManifestIdentityDto {
                    plugin_id: "src".to_string(),
                    novel_id: "book-1".to_string(),
                    novel_path: "/book".to_string(),
                    chapter_path: "/ch-2".to_string(),
                },
                chapter: PackageManifestChapterDto {
                    name: "Chapter 2".to_string(),
                    position: 1,
                    chapter_number: Some("2".to_string()),
                    content_type: "html".to_string(),
                    page: "1".to_string(),
                },
            },
            None,
        )
        .await
        .unwrap();
        assert_eq!(imported.novel_id, 1);

        sqlx::query(
            "INSERT INTO content_sync_cache(cache_key, payload) VALUES (?1, ?2)",
        )
        .bind("norea-content-novel-migration:op-1")
        .bind(
            json!({
                "serverUrl": "https://sync.example",
                "source": { "pluginId": "src", "novelId": "book-1", "novelPath": "/book" }
            })
            .to_string(),
        )
        .execute(&mut *conn)
        .await
        .unwrap();

        assert!(is_novel_migration_source_held_in_conn(
            &mut conn,
            "https://sync.example/",
            "src",
            "/book",
            "book-1",
        )
        .await
        .unwrap());
    }

    #[tokio::test]
    async fn record_source_download_journals_the_chapter_identity() {
        let test = open_test_db().await;
        let mut conn = test.db.writer().acquire().await.unwrap();
        sqlx::query(
            "INSERT INTO novel(id, plugin_id, path, source_novel_id, name, in_library) \
             VALUES (1, 'src', '/café', 'book-1', 'Book', 1)",
        )
        .execute(&mut *conn)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO chapter(id, novel_id, path, name, position) \
             VALUES (7, 1, '/café/ep-1', 'One', 1)",
        )
        .execute(&mut *conn)
        .await
        .unwrap();

        assert_eq!(record_source_download_in_tx(&mut conn, 7).await.unwrap(), 1);
        assert_eq!(record_source_download_in_tx(&mut conn, 8).await.unwrap(), 0);
        let key: String = sqlx::query_scalar(
            "SELECT state_key FROM content_sync_journal ORDER BY sequence DESC LIMIT 1",
        )
        .fetch_one(&mut *conn)
        .await
        .unwrap();
        assert_eq!(key, r#"source-download:["src","/café","/café/ep-1"]"#);
    }

    #[tokio::test]
    async fn delete_local_novel_records_records_user_state_and_cleans_up() {
        let test = open_test_db().await;
        let db = &test.db;
        sqlx::query(
            "INSERT INTO novel(id, plugin_id, path, source_novel_id, name, in_library, last_read_at) \
             VALUES (5, 'src', '/del-book', 'del-1', 'Delete Me', 1, 1700000000)",
        )
        .execute(db.writer())
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO chapter(id, novel_id, path, name, position, progress, bookmark, is_downloaded, content_bytes) \
             VALUES (50, 5, '/del-ch-1', 'Ch 1', 0, 75, 1, 1, 128)",
        )
        .execute(db.writer())
        .await
        .unwrap();

        let res = with_write_tx(
            db.writer(),
            TxOptions {
                publish_metadata: false,
                ..TxOptions::default()
            },
            |conn, ctx| {
                Box::pin(async move {
                    delete_local_novel_records_in_tx(
                        conn,
                        ctx,
                        &DeleteLocalNovelRecordsInputDto {
                            id: 5,
                            plugin_id: "src".to_string(),
                            source_novel_id: Some("del-1".to_string()),
                            path: "/del-book".to_string(),
                            record_user_state_removal: true,
                        },
                    )
                    .await
                })
            },
        )
        .await
        .unwrap();

        assert!(res.effects.user_state_ledger_changed);
        let remaining: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM novel WHERE id = 5")
            .fetch_one(db.reader())
            .await
            .unwrap();
        assert_eq!(remaining, 0);
    }

    #[tokio::test]
    async fn incoming_migration_summaries_and_page_streaming_preserve_invariants() {
        use super::super::novel_merge::{
            commit_incoming_migration_in_tx, IncomingMigrationCommitDto,
        };

        let test = open_test_db().await;
        let db = &test.db;
        let mut conn = db.writer().acquire().await.unwrap();
        let server = "https://content.test";
        let make_summary = |seq: i64, op: &str, src: (&str, &str), dst: (&str, &str), target_rev: &str| -> WorkMigrationSummaryDto {
            serde_json::from_value(json!({
                "sequence": seq,
                "operationId": op,
                "active": true,
                "fullDecisionCoverage": true,
                "deletedSource": { "revision": "a".repeat(64), "sequence": seq + 10 },
                "sourceWork": {
                    "id": src.1.repeat(64),
                    "revision": "a".repeat(64),
                    "identity": { "pluginId": src.0, "novelId": "work", "novelPath": "/work" }
                },
                "targetWork": {
                    "id": dst.1.repeat(64),
                    "revision": target_rev.repeat(64),
                    "identity": { "pluginId": dst.0, "novelId": "work", "novelPath": "/work" }
                }
            }))
            .unwrap()
        };

        let op1 = "11111111-2222-3333-4444-000000000001";
        let op2 = "11111111-2222-3333-4444-000000000002";
        let l1 = make_summary(1, op1, ("alpha", "1"), ("beta", "2"), "b");
        let l2 = make_summary(2, op2, ("beta", "2"), ("gamma", "3"), "b");

        remember_incoming_migration_page_items_in_tx(&mut conn, server, vec![l1.clone()], 1)
            .await
            .unwrap();

        // Mark op1 blocked, then verify op2 arriving reopens op1 to pending via lightweight summaries.
        let mut blocked = serde_json::from_str::<IncomingMigrationRecordDto>(
            &read_incoming_migrations_in_conn(&mut conn, server, Some(&[op1.to_string()]), true)
                .await
                .unwrap()[0]
                .payload,
        )
        .unwrap();
        blocked.status = IncomingMigrationStatusDto::Blocked;
        blocked.error = Some("Temporary block".to_string());
        save_incoming_migration_owned_in_tx(&mut conn, blocked)
            .await
            .unwrap();

        remember_incoming_migration_page_items_in_tx(&mut conn, server, vec![l2.clone()], 2)
            .await
            .unwrap();

        let pending_summaries =
            list_incoming_migration_summaries_in_conn(&mut conn, server, false)
                .await
                .unwrap();
        assert_eq!(pending_summaries.len(), 2);
        assert_eq!(pending_summaries[0].status, "pending");
        assert!(pending_summaries[0].error.is_none());

        // Commit op1 over the [l1, l2] chain, then verify include_completed=false omits op1 payload.
        commit_incoming_migration_in_tx(
            &mut conn,
            &IncomingMigrationCommitDto {
                server_url: server.to_string(),
                expected_operation_id: op1.to_string(),
                expected_sequence: 1,
                chain: vec![l1.clone(), l2.clone()],
                release_target_work: None,
            },
        )
        .await
        .unwrap();

        let remaining_payloads =
            read_incoming_migrations_in_conn(&mut conn, server, None, false)
                .await
                .unwrap();
        assert_eq!(remaining_payloads.len(), 1);
        assert!(remaining_payloads[0].cache_key.contains(op2));

        // Immutable summary mismatch must still be rejected.
        let mutated_l1 = make_summary(3, op1, ("alpha", "1"), ("beta", "2"), "f");
        let err = remember_incoming_migration_page_items_in_tx(
            &mut conn,
            server,
            vec![mutated_l1],
            3,
        )
        .await
        .unwrap_err();
        assert!(err.contains("immutable lineage"));

        // Corrupt cache key identity must fail closed even when querying include_completed=false.
        let bad_key = incoming_receipt_key(server, "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee");
        let completed_payload =
            read_incoming_migrations_in_conn(&mut conn, server, Some(&[op1.to_string()]), true)
                .await
                .unwrap()[0]
                .payload
                .clone();
        sqlx::query("INSERT INTO content_sync_cache(cache_key, payload) VALUES (?1, ?2)")
            .bind(&bad_key)
            .bind(completed_payload)
            .execute(&mut *conn)
            .await
            .unwrap();
        let identity_err = read_incoming_migrations_in_conn(&mut conn, server, None, false)
            .await
            .unwrap_err();
        assert!(identity_err.contains("receipt cache identity"));
    }

    #[tokio::test]
    async fn compact_and_complete_absent_incoming_migrations_preserve_safety_invariants() {
        let test = open_test_db().await;
        let mut conn = test.db.writer().acquire().await.unwrap();
        let server = "https://content.test";

        let op_absent = "11111111-2222-3333-4444-000000000011";
        let op_present_path = "11111111-2222-3333-4444-000000000012";
        let op_present_id = "11111111-2222-3333-4444-000000000013";
        let op_incomplete = "11111111-2222-3333-4444-000000000014";
        let op_inactive = "11111111-2222-3333-4444-000000000015";

        // Insert one oversized legacy full-lineage receipt (>4 KB) directly to test compaction.
        let legacy_key = incoming_receipt_key(server, op_absent);
        let padding = "x".repeat(8192);
        let legacy_payload = json!({
            "version": 1,
            "serverUrl": server,
            "operationId": op_absent,
            "sequence": 1,
            "status": "pending",
            "source": { "pluginId": "src-a", "novelId": "absent-1", "novelPath": "/absent-1" },
            "target": { "pluginId": "dst-a", "novelId": "target-1", "novelPath": "/target-1" },
            "lineage": {
                "sequence": 1,
                "operationId": op_absent,
                "active": true,
                "fullDecisionCoverage": true,
                "deletedSource": { "revision": "a".repeat(64), "sequence": 11 },
                "sourceWork": {
                    "id": "1".repeat(64),
                    "revision": "a".repeat(64),
                    "identity": { "pluginId": "src-a", "novelId": "absent-1", "novelPath": "/absent-1" },
                    "metadata": { "padding": padding }
                },
                "targetWork": {
                    "id": "2".repeat(64),
                    "revision": "b".repeat(64),
                    "identity": { "pluginId": "dst-a", "novelId": "target-1", "novelPath": "/target-1" },
                    "metadata": { "padding": "y".repeat(4096) }
                },
                "mappings": [],
                "chapterDecisions": []
            }
        });
        sqlx::query("INSERT INTO content_sync_cache(cache_key, payload) VALUES (?1, ?2)")
            .bind(&legacy_key)
            .bind(legacy_payload.to_string())
            .execute(&mut *conn)
            .await
            .unwrap();

        let compacted = compact_incoming_migration_receipts_in_tx(&mut conn, server)
            .await
            .unwrap();
        assert_eq!(compacted, 1);
        let stored_len: i64 = sqlx::query_scalar(
            "SELECT length(payload) FROM content_sync_cache WHERE cache_key = ?1",
        )
        .bind(&legacy_key)
        .fetch_one(&mut *conn)
        .await
        .unwrap();
        assert!(stored_len < 1024, "expected compact receipt <1 KB, got {stored_len}");
        assert_eq!(
            compact_incoming_migration_receipts_in_tx(&mut conn, server)
                .await
                .unwrap(),
            0
        );

        let make_summary = |seq: i64, op: &str, src_id: &str, src_path: &str, full: bool, active: bool| -> WorkMigrationSummaryDto {
            serde_json::from_value(json!({
                "sequence": seq,
                "operationId": op,
                "active": active,
                "fullDecisionCoverage": full,
                "deletedSource": { "revision": "a".repeat(64), "sequence": seq + 10 },
                "sourceWork": {
                    "id": format!("{seq:064x}"),
                    "revision": "a".repeat(64),
                    "identity": { "pluginId": "src-a", "novelId": src_id, "novelPath": src_path }
                },
                "targetWork": {
                    "id": format!("{:064x}", seq + 100),
                    "revision": "b".repeat(64),
                    "identity": { "pluginId": "dst-a", "novelId": format!("dst-{seq}"), "novelPath": format!("/dst-{seq}") }
                }
            }))
            .unwrap()
        };

        remember_incoming_migration_page_items_in_tx(
            &mut conn,
            server,
            vec![
                make_summary(2, op_present_path, "present-p", "/present-path", true, true),
                make_summary(3, op_present_id, "present-id", "/other-path", true, true),
                make_summary(4, op_incomplete, "incomplete-1", "/incomplete-1", false, true),
                make_summary(5, op_inactive, "inactive-1", "/inactive-1", true, false),
            ],
            5,
        )
        .await
        .unwrap();

        sqlx::query(
            "INSERT INTO novel(id, plugin_id, path, source_novel_id, name, in_library) VALUES \
             (10, 'src-a', '/present-path', 'other-id', 'Path Match', 1), \
             (11, 'src-a', '/moved-path', 'present-id', 'ID Match', 1)",
        )
        .execute(&mut *conn)
        .await
        .unwrap();

        let completed = complete_absent_incoming_migrations_in_tx(
            &mut conn,
            server,
            &[
                op_absent.to_string(),
                op_present_path.to_string(),
                op_present_id.to_string(),
                op_incomplete.to_string(),
                op_inactive.to_string(),
            ],
        )
        .await
        .unwrap();
        assert_eq!(completed, vec![op_absent.to_string()]);

        let summaries = list_incoming_migration_summaries_in_conn(&mut conn, server, true)
            .await
            .unwrap();
        let by_op: HashMap<&str, &str> = summaries
            .iter()
            .map(|s| (s.operation_id.as_str(), s.status.as_str()))
            .collect();
        assert_eq!(by_op.get(op_absent), Some(&"completed"));
        assert_eq!(by_op.get(op_present_path), Some(&"pending"));
        assert_eq!(by_op.get(op_present_id), Some(&"pending"));
        assert_eq!(by_op.get(op_incomplete), Some(&"pending"));
        assert_eq!(by_op.get(op_inactive), Some(&"inactive"));
    }

    #[tokio::test]
    async fn cache_server_chapters_upgrades_folder_placeholders_and_resequences_ordinals() {
        let test = open_test_db().await;
        let db = &test.db;
        let mut conn = db.writer().acquire().await.unwrap();

        sqlx::query(
            "INSERT INTO novel(id, plugin_id, path, source_novel_id, name, in_library) \
             VALUES (1, 'src', '/ordinal-work', 'book-1', 'Book', 1)",
        )
        .execute(&mut *conn)
        .await
        .unwrap();

        sqlx::query(
            "INSERT INTO chapter(novel_id, path, name, chapter_number, position, is_downloaded) VALUES \
             (1, 'norea-folder:1', 'Folder 1', '1', 1, 1), \
             (1, '/ch-48', 'Offline 48', '48', 2, 1)",
        )
        .execute(&mut *conn)
        .await
        .unwrap();

        sqlx::query(
            "INSERT INTO work_metadata_reading_state(plugin_id, novel_path, chapter_path, progress, bookmark, read_at) \
             VALUES ('src', '/ordinal-work', 'norea-folder:1', 40, 1, 1000)",
        )
        .execute(&mut *conn)
        .await
        .unwrap();

        let summary = |path: &str, name: &str, num: &str, pos: i64| ServerChapterSummaryInputDto {
            chapter_path: path.to_string(),
            name: name.to_string(),
            position: pos,
            chapter_number: Some(num.to_string()),
            content_type: "html".to_string(),
            page: "1".to_string(),
        };

        let rows_affected = cache_server_chapters_in_tx(
            &mut conn,
            1,
            &[
                summary("/ch-1", "Chapter 1", "1", 1),
                summary("/ch-46", "Chapter 46", "46", 46),
                summary("/ch-47", "Chapter 47", "47", 47),
            ],
        )
        .await
        .unwrap();
        assert_eq!(rows_affected, 3);

        let rows = sqlx::query(
            "SELECT path, chapter_number, position, is_downloaded FROM chapter WHERE novel_id = 1 ORDER BY position, id",
        )
        .fetch_all(&mut *conn)
        .await
        .unwrap();
        let actual: Vec<(String, Option<String>, i64, i64)> = rows
            .into_iter()
            .map(|r| (r.get("path"), r.get("chapter_number"), r.get("position"), r.get("is_downloaded")))
            .collect();
        assert_eq!(
            actual,
            vec![
                ("/ch-1".to_string(), Some("1".to_string()), 1, 1),
                ("/ch-46".to_string(), Some("46".to_string()), 2, 0),
                ("/ch-47".to_string(), Some("47".to_string()), 3, 0),
                ("/ch-48".to_string(), Some("48".to_string()), 4, 1),
            ]
        );

        let upgraded_state_path: String = sqlx::query_scalar(
            "SELECT chapter_path FROM work_metadata_reading_state WHERE plugin_id = 'src' AND novel_path = '/ordinal-work'",
        )
        .fetch_one(&mut *conn)
        .await
        .unwrap();
        assert_eq!(upgraded_state_path, "/ch-1");
    }

    #[tokio::test]
    async fn commit_download_clear_excludes_cleared_chapters_from_download_goals() {
        let test_db = open_test_db().await;
        let pool = test_db.db.writer();
        sqlx::query(
            "INSERT INTO novel(id, plugin_id, source_novel_id, path, name, in_library, is_local) \
             VALUES (1, 'src', 'work-1', '/work-1', 'Work 1', 0, 0)",
        )
        .execute(pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO chapter(id, novel_id, path, name, position, is_downloaded, content_bytes, media_bytes, media_repair_needed) VALUES \
             (11, 1, '/c1', 'Ch 1', 1, 1, 500, 0, 0), \
             (12, 1, '/c2', 'Ch 2', 2, 0, 0, 0, 0), \
             (13, 1, '/c3', 'Ch 3', 3, 0, 120, 0, 0), \
             (14, 1, '/c4', 'Ch 4', 4, 0, 0, 0, 1)",
        )
        .execute(pool)
        .await
        .unwrap();

        let input = NovelIdentityGuardInputDto {
            id: 1,
            plugin_id: "src".to_string(),
            source_novel_id: Some("work-1".to_string()),
            path: "/work-1".to_string(),
        };
        with_write_tx(
            pool,
            TxOptions {
                publish_metadata: false,
                ..TxOptions::default()
            },
            move |conn, ctx| Box::pin(async move { commit_download_clear_in_tx(conn, ctx, &input).await }),
        )
        .await
        .unwrap();

        let excluded: Vec<i64> = sqlx::query_scalar(
            "SELECT chapter_id FROM chapter_download_goal_exclusion ORDER BY chapter_id",
        )
        .fetch_all(pool)
        .await
        .unwrap();
        assert_eq!(excluded, vec![11, 13, 14]);

        let remaining_downloaded: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM chapter WHERE novel_id = 1 AND (is_downloaded = 1 OR content_bytes > 0 OR media_repair_needed = 1)",
        )
        .fetch_one(pool)
        .await
        .unwrap();
        assert_eq!(remaining_downloaded, 0);
    }

    #[test]
    fn prefix_upper_bound_computes_tight_utf8_range_bounds() {
        assert_eq!(prefix_upper_bound(""), None);
        assert_eq!(
            prefix_upper_bound(r#"norea-content-incoming-migration:["http://a","#),
            Some(r#"norea-content-incoming-migration:["http://a"-"#.to_string())
        );
        assert_eq!(
            prefix_upper_bound("norea-content-novel-migration:"),
            Some("norea-content-novel-migration;".to_string())
        );
        assert_eq!(
            prefix_upper_bound("a\u{D7FF}"),
            Some("a\u{E000}".to_string())
        );
        assert_eq!(
            prefix_upper_bound("a\u{10FFFF}"),
            Some("b".to_string())
        );
        assert_eq!(prefix_upper_bound("\u{10FFFF}"), None);
    }

    #[tokio::test]
    async fn incoming_migration_summary_uses_index_range_scan_and_rejects_malformed_fields() {
        let test = open_test_db().await;
        let mut conn = test.db.writer().acquire().await.unwrap();
        let server = "https://content.test";
        let prefix = server_receipt_prefix(server);
        let upper = prefix_upper_bound(&prefix).unwrap();

        let plan_rows = sqlx::query(
            "EXPLAIN QUERY PLAN \
             SELECT cache_key FROM content_sync_cache \
             WHERE cache_key >= ?1 AND cache_key < ?2 ORDER BY cache_key",
        )
        .bind(&prefix)
        .bind(&upper)
        .fetch_all(&mut *conn)
        .await
        .unwrap();
        let details: Vec<String> = plan_rows.into_iter().map(|r| r.get("detail")).collect();
        assert!(
            details.iter().any(|d| d.contains("SEARCH content_sync_cache USING COVERING INDEX")),
            "expected covering index range scan on cache_key, got: {details:?}"
        );

        // Non-matching prefix rows (including another server) must be ignored.
        sqlx::query("INSERT INTO content_sync_cache(cache_key, payload) VALUES (?1, ?2)")
            .bind(r#"norea-content-incoming-migration:["https://other.test","11111111-2222-3333-4444-000000000001"]"#)
            .bind("not-json")
            .execute(&mut *conn)
            .await
            .unwrap();
        assert!(list_incoming_migration_summaries_in_conn(&mut conn, server, true)
            .await
            .unwrap()
            .is_empty());

        // Null error or float version inside a matching server receipt must fail closed.
        let op_id = "11111111-2222-3333-4444-000000000099";
        let key = incoming_receipt_key(server, op_id);
        let src_id = "a".repeat(64);
        let tgt_id = "b".repeat(64);
        let bad_null_error = json!({
            "version": 1,
            "serverUrl": server,
            "operationId": op_id,
            "sequence": 1,
            "status": "failed",
            "error": null,
            "source": { "pluginId": "src", "novelId": "1", "novelPath": "/1" },
            "target": { "pluginId": "tgt", "novelId": "2", "novelPath": "/2" },
            "lineage": {
                "operationId": op_id,
                "sequence": 1,
                "active": true,
                "sourceWork": { "id": src_id, "identity": { "pluginId": "src", "novelId": "1", "novelPath": "/1" } },
                "targetWork": { "id": tgt_id, "identity": { "pluginId": "tgt", "novelId": "2", "novelPath": "/2" } },
            },
        });
        sqlx::query("INSERT INTO content_sync_cache(cache_key, payload) VALUES (?1, ?2)")
            .bind(&key)
            .bind(bad_null_error.to_string())
            .execute(&mut *conn)
            .await
            .unwrap();
        let err = list_incoming_migration_summaries_in_conn(&mut conn, server, true)
            .await
            .unwrap_err();
        assert!(err.contains("stored receipt"), "unexpected error: {err}");
    }

    #[tokio::test]
    async fn typed_content_sync_caches_preserve_keys_legacy_formats_and_reject_invalid_payloads() {
        let test = open_test_db().await;
        let mut conn = test.db.writer().acquire().await.unwrap();
        let server = "https://content.test/";
        let normalized = "https://content.test";

        // 1. Catalog cache round-trip + exact cache_key + invalid payload rejection.
        let catalog = ContentCatalogCacheDto {
            cursor: 72,
            tombstones: BTreeMap::from([("[\"src\",\"/w\",\"/c\"]".to_string(), true)]),
            uploaded: BTreeMap::from([("local".to_string(), "hash".to_string())]),
            downloads: BTreeMap::from([("local".to_string(), true)]),
            excluded: vec!["excluded".to_string()],
            pending_uploads: vec!["pending".to_string()],
            local_cursor: Some(9),
            upload_conflict_policy: Some(UploadConflictPolicyDto::ReplaceServer),
            includes_incomplete_chapters: Some(true),
            local_discovery_version: Some(1),
        };
        write_catalog_cache_in_tx(&mut conn, server, &catalog)
            .await
            .unwrap();
        assert_eq!(
            read_catalog_cache_in_conn(&mut conn, normalized)
                .await
                .unwrap(),
            Some(catalog)
        );
        let raw_catalog = read_cache_payload_in_conn(
            &mut conn,
            &format!("norea-content-catalog:{normalized}"),
        )
        .await
        .unwrap()
        .unwrap();
        assert!(raw_catalog.contains("\"uploadConflictPolicy\":\"replace-server\""));

        // 2. Work cache & override cache round-trip.
        let work_cache = WorkSyncCacheDto {
            cursor: 45,
            fingerprints: BTreeMap::from([("work".to_string(), "fp".to_string())]),
            file_versions: BTreeMap::from([("[\"src\",\"/b\"]".to_string(), "rev".to_string())]),
            deleted: BTreeMap::from([("removed".to_string(), true)]),
        };
        write_work_cache_in_tx(&mut conn, server, &work_cache)
            .await
            .unwrap();
        assert_eq!(
            read_work_cache_in_conn(&mut conn, normalized)
                .await
                .unwrap(),
            Some(work_cache)
        );

        let override_cache = WorkOverrideSyncCacheDto {
            cursor: 12,
            synced: BTreeMap::from([("work".to_string(), "fields-key".to_string())]),
        };
        write_override_cache_in_tx(&mut conn, server, &override_cache)
            .await
            .unwrap();
        assert_eq!(
            read_override_cache_in_conn(&mut conn, normalized)
                .await
                .unwrap(),
            Some(override_cache)
        );

        // 3. Work deletion exclusions support legacy JSON array on read and write JSON map.
        write_cache_payload_in_tx(
            &mut conn,
            &format!("norea-content-work-deletions:{normalized}"),
            r#"["contents/src/a",""]"#,
        )
        .await
        .unwrap();
        assert_eq!(
            read_work_deletion_exclusions_in_conn(&mut conn, server)
                .await
                .unwrap(),
            Some(BTreeMap::from([("contents/src/a".to_string(), None)]))
        );
        let next_work_exclusions = BTreeMap::from([
            ("contents/src/a".to_string(), None),
            ("contents/src/b".to_string(), Some(7)),
        ]);
        write_work_deletion_exclusions_in_tx(&mut conn, server, &next_work_exclusions)
            .await
            .unwrap();
        assert_eq!(
            read_work_deletion_exclusions_in_conn(&mut conn, normalized)
                .await
                .unwrap(),
            Some(next_work_exclusions)
        );

        // 4. Chapter deletion exclusions round-trip & invalid payload rejection.
        let chapter_exclusions = vec![r#"["src","work",["number",1]]"#.to_string()];
        write_chapter_deletion_exclusions_in_tx(&mut conn, server, &chapter_exclusions)
            .await
            .unwrap();
        assert_eq!(
            read_chapter_deletion_exclusions_in_conn(&mut conn, normalized)
                .await
                .unwrap(),
            Some(chapter_exclusions)
        );
        write_cache_payload_in_tx(
            &mut conn,
            &format!("norea-content-deletions:{normalized}"),
            r#"{"not":"an-array"}"#,
        )
        .await
        .unwrap();
        assert!(read_chapter_deletion_exclusions_in_conn(&mut conn, normalized)
            .await
            .is_err());

        // 5. Novel source & download proof round-trip + invalid rejection.
        write_novel_source_in_tx(
            &mut conn,
            7,
            &ServerNovelSourceDto {
                server_url: server.to_string(),
                work_id: "work-7".to_string(),
            },
        )
        .await
        .unwrap();
        assert_eq!(
            read_novel_source_in_conn(&mut conn, 7).await.unwrap(),
            Some(ServerNovelSourceDto {
                server_url: normalized.to_string(),
                work_id: "work-7".to_string(),
            })
        );
        write_cache_payload_in_tx(&mut conn, "norea-content-source:8", "{}")
            .await
            .unwrap();
        assert!(read_novel_source_in_conn(&mut conn, 8)
            .await
            .unwrap_err()
            .contains("Stored content server novel source is invalid."));

        remember_download_proof_in_tx(
            &mut conn,
            &ServerChapterDownloadProofDto {
                chapter_id: 99,
                novel_id: 7,
                plugin_id: "src".to_string(),
                source_novel_id: Some("w".to_string()),
                novel_path: "/w".to_string(),
                chapter_path: "/c".to_string(),
                chapter_number: Some("1".to_string()),
                position: 1,
                server_url: normalized.to_string(),
                fingerprint: "f".repeat(64),
            },
        )
        .await
        .unwrap();
        let proof_raw = read_cache_payload_in_conn(&mut conn, "norea-content-chapter-source:99")
            .await
            .unwrap()
            .unwrap();
        assert!(proof_raw.contains("\"chapterId\":99"));

        // 6. Pending novel migration + completed reconciliation round-trip (including all 3 mapping tags).
        let req = FinalizeWorkMigrationRequestDto {
            operation_id: "11111111-1111-4111-8111-111111111111".to_string(),
            source: FinalizeWorkMigrationSourceDto {
                revision: "rev-src".to_string(),
                chapters: vec![FinalizeWorkMigrationChapterRefDto {
                    id: "c1".to_string(),
                    revision: "r1".to_string(),
                }],
            },
            target: FinalizeWorkMigrationChapterRefDto {
                id: "target-work".to_string(),
                revision: "rev-tgt".to_string(),
            },
            chapter_decisions: None,
            mappings: vec![
                FinalizeWorkMigrationMappingDto::CopySource {
                    source_chapter_id: "c1".to_string(),
                    target_chapter_id: "t1".to_string(),
                    target_revision: "tr1".to_string(),
                    expected_target_inventory: None,
                },
                FinalizeWorkMigrationMappingDto::KeepTarget {
                    source_chapter_id: "c2".to_string(),
                    target_chapter_id: "t2".to_string(),
                    target_revision: "tr2".to_string(),
                    expected_target_inventory: None,
                },
                FinalizeWorkMigrationMappingDto::DeleteSource {
                    source_chapter_id: "c3".to_string(),
                    explicit_source_discard: None,
                },
            ],
        };
        let migration_job = PendingNovelMigrationDto {
            version: 1,
            operation_id: "11111111-1111-4111-8111-111111111111".to_string(),
            server_url: server.to_string(),
            source: MigrationWorkIdentityDto {
                plugin_id: "old".to_string(),
                novel_id: "o".to_string(),
                novel_path: "/o".to_string(),
            },
            target: MigrationWorkIdentityDto {
                plugin_id: "new".to_string(),
                novel_id: "n".to_string(),
                novel_path: "/n".to_string(),
            },
            target_local_novel_id: 42,
            chapters: vec![NovelMigrationChapterDto {
                source_chapter_path: "/o/1".to_string(),
                source_chapter_number: Some("1".to_string()),
                target_chapter_path: Some("/n/1".to_string()),
                target_chapter_number: Some("1".to_string()),
                decision: Some(NovelMigrationChapterDecisionKindDto::CopySource),
                discard_source_content: None,
                explicit_source_discard: None,
                requires_target_upload: Some(true),
                expected_target_inventory: None,
                target_chapter: None,
            }],
            source_snapshot: None,
            target_metadata: None,
            target_cover_deletion_revision: None,
            pending_copy_request: None,
            status: PendingNovelMigrationStatusDto::Pending,
            created_at: 100,
            updated_at: 200,
            attempts: 0,
            error: None,
            request: Some(req.clone()),
        };
        save_novel_migration_in_tx(&mut conn, migration_job.clone())
            .await
            .unwrap();
        let listed = list_novel_migrations_in_conn(&mut conn, normalized, false)
            .await
            .unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].server_url, normalized);
        assert_eq!(listed[0].request, Some(req.clone()));

        let reconciliation = CompletedNovelMigrationReconciliationDto {
            version: 1,
            completed: true,
            request: Some(CompletedNovelMigrationRequestDto {
                legacy_operation_id: migration_job.operation_id.clone(),
                legacy_request: req.clone(),
                current: req,
            }),
        };
        write_completed_migration_reconciliation_in_tx(
            &mut conn,
            server,
            &migration_job.operation_id,
            &reconciliation,
        )
        .await
        .unwrap();
        assert_eq!(
            read_completed_migration_reconciliation_in_conn(
                &mut conn,
                normalized,
                &migration_job.operation_id,
            )
            .await
            .unwrap(),
            Some(reconciliation)
        );

        // 7. Incoming cover repair cache tolerates corrupt stored JSON.
        write_cache_payload_in_tx(
            &mut conn,
            &format!("norea-content-incoming-cover-repair:v1:{normalized}"),
            "not-json",
        )
        .await
        .unwrap();
        assert_eq!(
            read_incoming_cover_repair_cache_in_conn(&mut conn, server)
                .await
                .unwrap(),
            Some(IncomingCoverRepairCacheDto { checked: vec![] })
        );
        write_incoming_cover_repair_cache_in_tx(
            &mut conn,
            server,
            &IncomingCoverRepairCacheDto {
                checked: vec!["op-1".to_string()],
            },
        )
        .await
        .unwrap();
        assert_eq!(
            read_incoming_cover_repair_cache_in_conn(&mut conn, normalized)
                .await
                .unwrap(),
            Some(IncomingCoverRepairCacheDto {
                checked: vec!["op-1".to_string()],
            })
        );

        // 8. Server chapter number reconciliation round-trip + invalid mapping rejection.
        let renumber_job = ServerChapterRenumberJobDto {
            version: 1,
            operation_id: "f0efc615-1b66-418e-9445-f0441dbbed67".to_string(),
            server_url: normalized.to_string(),
            identity: MigrationWorkIdentityDto {
                plugin_id: "src".to_string(),
                novel_id: "book".to_string(),
                novel_path: "/book".to_string(),
            },
            mappings: vec![ChapterNumberMappingDto {
                chapter_path: "/ch/1000".to_string(),
                from: "1000".to_string(),
                to: "1".to_string(),
            }],
            status: ServerChapterRenumberStatusDto::Pending,
            created_at: 100,
            request: None,
        };
        save_renumber_reconciliation_in_tx(&mut conn, &renumber_job)
            .await
            .unwrap();
        assert_eq!(
            list_pending_renumber_reconciliations_in_conn(&mut conn)
                .await
                .unwrap(),
            vec![renumber_job]
        );
    }

    #[tokio::test]
    async fn committed_catalog_cache_reads_do_not_block_behind_active_writer_transaction() {
        let test = open_test_db().await;
        let server = "https://content.example";
        let catalog = ContentCatalogCacheDto {
            cursor: 9,
            tombstones: BTreeMap::new(),
            uploaded: BTreeMap::from([(
                "[\"src\",\"/book\",\"/ch/1\"]".to_string(),
                "a".repeat(64),
            )]),
            downloads: BTreeMap::from([("[\"src\",\"/book\",\"/ch/1\"]".to_string(), true)]),
            excluded: vec![],
            pending_uploads: vec![],
            local_cursor: Some(4),
            upload_conflict_policy: Some(UploadConflictPolicyDto::PreferComplete),
            includes_incomplete_chapters: Some(true),
            local_discovery_version: Some(1),
        };
        let (key, payload) = encode_catalog_cache(server, &catalog).unwrap();
        write_cache_payload_in_pool(&test.db, key.clone(), payload)
            .await
            .unwrap();

        let active_tx = test
            .db
            .writer()
            .begin_with("BEGIN IMMEDIATE")
            .await
            .unwrap();

        let raw = tokio::time::timeout(
            std::time::Duration::from_secs(2),
            read_cache_payload_from_pool(test.db.pool_for(ReadMode::Committed), &key),
        )
        .await
        .expect("committed catalog cache read must not block behind active writer transaction")
        .unwrap()
        .expect("stored catalog cache payload");
        let decoded = decode_catalog_cache(&raw).unwrap();
        assert_eq!(decoded, catalog);

        active_tx.rollback().await.unwrap();
    }

    #[tokio::test]
    async fn paginated_content_sync_chapters_and_untracked_walk_keyset_without_gaps_or_duplicates() {
        let test = open_test_db().await;
        sqlx::raw_sql(
            "INSERT INTO novel(id, plugin_id, source_novel_id, path, name, is_local) VALUES \
               (1, 'src', 'w1', '/w1', 'Work 1', 0), \
               (2, 'src', 'w2', '/w2', 'Work 2', 0), \
               (3, 'local', 'local', 'local', 'Local Work', 1); \
             INSERT INTO chapter(id, novel_id, path, name, position, is_downloaded, content_bytes, media_repair_needed) VALUES \
               (10, 1, '/c1', 'One', 1, 1, 100, 0), \
               (11, 1, '/c2', 'Two', 2, 0, 0, 0), \
               (12, 1, '/c3', 'Three', 2, 1, 120, 0), \
               (13, 1, '/c4', 'Four', 2, 0, 80, 1), \
               (20, 2, '/c5', 'Five', 1, 1, 90, 0), \
               (21, 2, '/c6', 'Six', 2, 1, 95, 0), \
               (30, 3, '/local', 'Local', 1, 1, 50, 0);",
        )
        .execute(test.db.writer())
        .await
        .unwrap();

        let server = "https://content.example";
        let catalog = ContentCatalogCacheDto {
            cursor: 1,
            tombstones: BTreeMap::new(),
            uploaded: BTreeMap::new(),
            downloads: BTreeMap::from([
                ("[\"src\",\"/w1\",\"/c1\"]".to_string(), true),
                ("[\"src\",\"/w2\",\"/c5\"]".to_string(), true),
            ]),
            excluded: vec![],
            pending_uploads: vec![],
            local_cursor: Some(0),
            upload_conflict_policy: Some(UploadConflictPolicyDto::PreferComplete),
            includes_incomplete_chapters: Some(true),
            local_discovery_version: None,
        };
        let (key, payload) = encode_catalog_cache(server, &catalog).unwrap();
        write_cache_payload_in_pool(&test.db, key, payload)
            .await
            .unwrap();

        let mut conn = test.db.reader().acquire().await.unwrap();

        // Full downloaded non-local scan with page size 2 across tie positions and multiple novels.
        let mut seen = Vec::new();
        let mut after = None;
        let mut pages = 0;
        let mut total = None;
        loop {
            let page = select_content_sync_chapters_page_in_conn(
                &mut conn,
                true,
                true,
                None,
                after.as_ref(),
                Some(2),
            )
            .await
            .unwrap();
            if pages == 0 {
                total = page.total_count;
            } else {
                assert_eq!(page.total_count, None);
            }
            pages += 1;
            seen.extend(page.rows.iter().map(|r| r.chapter_id));
            if !page.has_more {
                assert!(page.next_cursor.is_none());
                break;
            }
            assert!(page.next_cursor.is_some());
            after = page.next_cursor;
        }
        assert_eq!(total, Some(5));
        assert_eq!(pages, 3);
        assert_eq!(seen, vec![10, 12, 13, 20, 21]);

        // Scoped work pagination.
        let work_filter = vec!["[\"src\",\"/w1\"]".to_string()];
        let w_page_1 = select_content_sync_chapters_page_in_conn(
            &mut conn,
            true,
            true,
            Some(&work_filter),
            None,
            Some(2),
        )
        .await
        .unwrap();
        assert_eq!(w_page_1.total_count, Some(3));
        assert!(w_page_1.has_more);
        assert_eq!(
            w_page_1.rows.iter().map(|r| r.chapter_id).collect::<Vec<_>>(),
            vec![10, 12]
        );
        let w_page_2 = select_content_sync_chapters_page_in_conn(
            &mut conn,
            true,
            true,
            Some(&work_filter),
            w_page_1.next_cursor.as_ref(),
            Some(2),
        )
        .await
        .unwrap();
        assert!(!w_page_2.has_more);
        assert_eq!(
            w_page_2.rows.iter().map(|r| r.chapter_id).collect::<Vec<_>>(),
            vec![13]
        );

        // Untracked chapter pagination excludes already-known downloads (10 and 20) and local work (30).
        let mut untracked = Vec::new();
        let mut u_after = None;
        let mut u_total = None;
        loop {
            let page = select_untracked_content_sync_chapters_page_in_conn(
                &mut conn,
                server,
                u_after.as_ref(),
                Some(2),
            )
            .await
            .unwrap();
            if u_after.is_none() {
                u_total = page.total_count;
            }
            untracked.extend(page.rows.iter().map(|r| r.chapter_id));
            if !page.has_more {
                break;
            }
            u_after = page.next_cursor;
        }
        assert_eq!(u_total, Some(3));
        assert_eq!(untracked, vec![12, 13, 21]);
    }
}
