use std::collections::{HashMap, HashSet};

use serde::{Deserialize, Serialize};
use sqlx::{Row, SqliteConnection};
use tauri::State;

use crate::database::AppDatabase;

use super::novel::{non_content_tx_options, MAX_SAFE_INT_I64};
use super::tx::with_write_tx;
use super::{DbMutationEnvelope, ReadMode};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum NovelDownloadGoalDto {
    KeepAhead { count: i64 },
    AllRemaining,
    Entire,
    None,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredNovelDownloadGoalDto {
    pub novel_id: i64,
    pub goal: NovelDownloadGoalDto,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum DownloadGoalActiveFilterDto {
    None,
    Since { seconds: i64 },
    All,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadGoalNovelDto {
    pub id: i64,
    pub plugin_id: String,
    pub path: String,
    pub name: String,
    pub last_read_at: Option<i64>,
    pub goal: Option<NovelDownloadGoalDto>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NovelWithoutGoalDto {
    pub id: i64,
    pub plugin_id: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RememberedNovelChapterDto {
    pub novel_id: i64,
    pub chapter_id: i64,
}

fn parse_goal_row(kind: &str, count: Option<i64>) -> Option<NovelDownloadGoalDto> {
    match kind {
        "keep_ahead" => {
            let c = count?;
            if c > 0 && c <= MAX_SAFE_INT_I64 {
                Some(NovelDownloadGoalDto::KeepAhead { count: c })
            } else {
                None
            }
        }
        "all_remaining" => Some(NovelDownloadGoalDto::AllRemaining),
        "entire" => Some(NovelDownloadGoalDto::Entire),
        "none" => Some(NovelDownloadGoalDto::None),
        _ => None,
    }
}

fn goal_kind_and_count(goal: &NovelDownloadGoalDto) -> (&'static str, Option<i64>) {
    match goal {
        NovelDownloadGoalDto::KeepAhead { count } => ("keep_ahead", Some(*count)),
        NovelDownloadGoalDto::AllRemaining => ("all_remaining", None),
        NovelDownloadGoalDto::Entire => ("entire", None),
        NovelDownloadGoalDto::None => ("none", None),
    }
}

pub async fn get_novel_download_goal_in_conn(
    conn: &mut SqliteConnection,
    novel_id: i64,
) -> Result<Option<StoredNovelDownloadGoalDto>, String> {
    let row = sqlx::query(
        "SELECT novel_id, kind, count, updated_at FROM novel_download_goal WHERE novel_id = ?1",
    )
    .bind(novel_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(|err| format!("db novel goal: get: {err}"))?;

    Ok(row.and_then(|r| {
        let kind: String = r.get("kind");
        let count: Option<i64> = r.get("count");
        let goal = parse_goal_row(&kind, count)?;
        Some(StoredNovelDownloadGoalDto {
            novel_id: r.get("novel_id"),
            goal,
            updated_at: r.get("updated_at"),
        })
    }))
}

pub async fn list_novel_download_goals_in_conn(
    conn: &mut SqliteConnection,
) -> Result<Vec<StoredNovelDownloadGoalDto>, String> {
    let rows = sqlx::query(
        "SELECT novel_id, kind, count, updated_at FROM novel_download_goal ORDER BY novel_id",
    )
    .fetch_all(&mut *conn)
    .await
    .map_err(|err| format!("db novel goal: list: {err}"))?;

    Ok(rows
        .into_iter()
        .filter_map(|r| {
            let kind: String = r.get("kind");
            let count: Option<i64> = r.get("count");
            let goal = parse_goal_row(&kind, count)?;
            Some(StoredNovelDownloadGoalDto {
                novel_id: r.get("novel_id"),
                goal,
                updated_at: r.get("updated_at"),
            })
        })
        .collect())
}

pub async fn set_novel_download_goal_in_tx(
    conn: &mut SqliteConnection,
    novel_id: i64,
    goal: Option<&NovelDownloadGoalDto>,
    now: i64,
) -> Result<u64, String> {
    set_novel_download_goals_in_tx(conn, &[novel_id], goal, now).await
}

pub async fn set_novel_download_goals_in_tx(
    conn: &mut SqliteConnection,
    novel_ids: &[i64],
    goal: Option<&NovelDownloadGoalDto>,
    now: i64,
) -> Result<u64, String> {
    let mut seen = HashSet::new();
    let unique: Vec<i64> = novel_ids
        .iter()
        .copied()
        .filter(|id| seen.insert(*id))
        .collect();
    if unique.is_empty() {
        return Ok(0);
    }

    let mut total = 0u64;
    let Some(goal) = goal else {
        for chunk in unique.chunks(500) {
            let chunk_json = serde_json::to_string(chunk)
                .map_err(|err| format!("db novel goal: serialize novel ids: {err}"))?;
            let res = sqlx::query(
                "DELETE FROM novel_download_goal WHERE novel_id IN (SELECT value FROM json_each(?1))",
            )
            .bind(&chunk_json)
            .execute(&mut *conn)
            .await
            .map_err(|err| format!("db novel goal: delete many: {err}"))?;
            total += res.rows_affected();
        }
        return Ok(total);
    };

    let (kind, count) = goal_kind_and_count(goal);
    for chunk in unique.chunks(500) {
        let chunk_json = serde_json::to_string(chunk)
            .map_err(|err| format!("db novel goal: serialize novel ids: {err}"))?;
        let res = sqlx::query(
            "INSERT INTO novel_download_goal (novel_id, kind, count, updated_at) \
             SELECT id, ?1, ?2, ?3 FROM novel WHERE id IN (SELECT value FROM json_each(?4)) \
             ON CONFLICT(novel_id) DO UPDATE SET \
               kind = excluded.kind, \
               count = excluded.count, \
               updated_at = excluded.updated_at",
        )
        .bind(kind)
        .bind(count)
        .bind(now)
        .bind(&chunk_json)
        .execute(&mut *conn)
        .await
        .map_err(|err| format!("db novel goal: upsert many: {err}"))?;
        total += res.rows_affected();
    }
    Ok(total)
}

pub async fn list_download_goal_novels_in_conn(
    conn: &mut SqliteConnection,
    active_filter: DownloadGoalActiveFilterDto,
    novel_ids: Option<&[i64]>,
) -> Result<Vec<DownloadGoalNovelDto>, String> {
    let active_since: Option<i64> = match active_filter {
        DownloadGoalActiveFilterDto::None => return Ok(Vec::new()),
        DownloadGoalActiveFilterDto::Since { seconds } => Some(seconds),
        DownloadGoalActiveFilterDto::All => None,
    };
    let filtered_ids: Option<Vec<i64>> = novel_ids.map(|ids| {
        let mut seen = HashSet::new();
        ids.iter()
            .copied()
            .filter(|id| seen.insert(*id))
            .collect()
    });
    if filtered_ids.as_ref().is_some_and(|ids| ids.is_empty()) {
        return Ok(Vec::new());
    }

    let rows = match (active_since, filtered_ids) {
        (Some(since), Some(ref ids)) => {
            let ids_json = serde_json::to_string(ids)
                .map_err(|err| format!("db novel goal: serialize novel ids: {err}"))?;
            sqlx::query(
                "SELECT n.id, n.plugin_id AS pluginId, n.path, n.name, n.last_read_at AS lastReadAt, \
                        g.kind, g.count \
                 FROM novel n \
                 LEFT JOIN novel_download_goal g ON g.novel_id = n.id \
                 WHERE n.is_local = 0 AND n.in_library = 1 \
                   AND n.last_read_at >= ?1 \
                   AND (g.novel_id IS NULL OR g.kind <> 'none') \
                   AND n.id IN (SELECT value FROM json_each(?2)) \
                 ORDER BY COALESCE(n.last_read_at, 0) DESC, n.id",
            )
            .bind(since)
            .bind(&ids_json)
            .fetch_all(&mut *conn)
            .await
            .map_err(|err| format!("db novel goal: list goal novels by ids: {err}"))?
        }
        (Some(since), None) => sqlx::query(
            "SELECT n.id, n.plugin_id AS pluginId, n.path, n.name, n.last_read_at AS lastReadAt, \
                    g.kind, g.count \
             FROM novel n \
             LEFT JOIN novel_download_goal g ON g.novel_id = n.id \
             WHERE n.is_local = 0 AND n.in_library = 1 \
               AND n.last_read_at >= ?1 \
               AND (g.novel_id IS NULL OR g.kind <> 'none') \
             ORDER BY COALESCE(n.last_read_at, 0) DESC, n.id",
        )
        .bind(since)
        .fetch_all(&mut *conn)
        .await
        .map_err(|err| format!("db novel goal: list goal novels: {err}"))?,
        (None, Some(ref ids)) => {
            let ids_json = serde_json::to_string(ids)
                .map_err(|err| format!("db novel goal: serialize novel ids: {err}"))?;
            sqlx::query(
                "SELECT n.id, n.plugin_id AS pluginId, n.path, n.name, n.last_read_at AS lastReadAt, \
                        g.kind, g.count \
                 FROM novel n \
                 LEFT JOIN novel_download_goal g ON g.novel_id = n.id \
                 WHERE n.is_local = 0 AND n.in_library = 1 \
                   AND (g.novel_id IS NULL OR g.kind <> 'none') \
                   AND n.id IN (SELECT value FROM json_each(?1)) \
                 ORDER BY COALESCE(n.last_read_at, 0) DESC, n.id",
            )
            .bind(&ids_json)
            .fetch_all(&mut *conn)
            .await
            .map_err(|err| format!("db novel goal: list all goal novels by ids: {err}"))?
        }
        (None, None) => sqlx::query(
            "SELECT n.id, n.plugin_id AS pluginId, n.path, n.name, n.last_read_at AS lastReadAt, \
                    g.kind, g.count \
             FROM novel n \
             LEFT JOIN novel_download_goal g ON g.novel_id = n.id \
             WHERE n.is_local = 0 AND n.in_library = 1 \
               AND (g.novel_id IS NULL OR g.kind <> 'none') \
             ORDER BY COALESCE(n.last_read_at, 0) DESC, n.id",
        )
        .fetch_all(&mut *conn)
        .await
        .map_err(|err| format!("db novel goal: list all goal novels: {err}"))?,
    };

    let mut out = Vec::with_capacity(rows.len());
    for row in rows {
        let kind: Option<String> = row.get("kind");
        let count: Option<i64> = row.get("count");
        let goal = kind.as_deref().and_then(|k| parse_goal_row(k, count));
        if matches!(goal, Some(NovelDownloadGoalDto::None)) {
            continue;
        }
        out.push(DownloadGoalNovelDto {
            id: row.get("id"),
            plugin_id: row.get("pluginId"),
            path: row.get("path"),
            name: row.get("name"),
            last_read_at: row.get("lastReadAt"),
            goal,
        });
    }
    Ok(out)
}

pub async fn list_goal_novel_ids_for_scope_in_conn(
    conn: &mut SqliteConnection,
    scope: &str,
    ids: &[i64],
    active_filter: DownloadGoalActiveFilterDto,
) -> Result<Vec<i64>, String> {
    let active_since: Option<i64> = match active_filter {
        DownloadGoalActiveFilterDto::None => return Ok(Vec::new()),
        DownloadGoalActiveFilterDto::Since { seconds } => Some(seconds),
        DownloadGoalActiveFilterDto::All => None,
    };
    if scope == "all" {
        return match active_since {
            Some(since) => sqlx::query_scalar(
                "SELECT n.id FROM novel n \
                 LEFT JOIN novel_download_goal g ON g.novel_id = n.id \
                 WHERE n.in_library = 1 AND n.is_local = 0 \
                   AND n.last_read_at >= ?1 \
                   AND (g.novel_id IS NULL OR g.kind <> 'none') \
                 ORDER BY n.id",
            )
            .bind(since)
            .fetch_all(&mut *conn)
            .await
            .map_err(|err| format!("db novel goal: list scope all: {err}")),
            None => sqlx::query_scalar(
                "SELECT n.id FROM novel n \
                 LEFT JOIN novel_download_goal g ON g.novel_id = n.id \
                 WHERE n.in_library = 1 AND n.is_local = 0 \
                   AND (g.novel_id IS NULL OR g.kind <> 'none') \
                 ORDER BY n.id",
            )
            .fetch_all(&mut *conn)
            .await
            .map_err(|err| format!("db novel goal: list scope all unlimited: {err}")),
        };
    }

    let mut seen = HashSet::new();
    let unique: Vec<i64> = ids.iter().copied().filter(|id| seen.insert(*id)).collect();
    if unique.is_empty() {
        return Ok(Vec::new());
    }

    let mut found = HashSet::new();
    for chunk in unique.chunks(500) {
        let chunk_json = serde_json::to_string(chunk)
            .map_err(|err| format!("db novel goal: serialize scope chunk: {err}"))?;
        let rows: Vec<i64> = match (active_since, scope == "novel") {
            (Some(since), true) => sqlx::query_scalar(
                "SELECT n.id FROM novel n \
                 LEFT JOIN novel_download_goal g ON g.novel_id = n.id \
                 WHERE n.in_library = 1 AND n.is_local = 0 \
                   AND n.last_read_at >= ?1 \
                   AND (g.novel_id IS NULL OR g.kind <> 'none') \
                   AND n.id IN (SELECT value FROM json_each(?2))",
            )
            .bind(since)
            .bind(&chunk_json)
            .fetch_all(&mut *conn)
            .await
            .map_err(|err| format!("db novel goal: list scope {scope}: {err}"))?,
            (Some(since), false) => sqlx::query_scalar(
                "SELECT DISTINCT n.id FROM chapter c \
                 JOIN novel n ON n.id = c.novel_id \
                 LEFT JOIN novel_download_goal g ON g.novel_id = n.id \
                 WHERE n.in_library = 1 AND n.is_local = 0 \
                   AND n.last_read_at >= ?1 \
                   AND (g.novel_id IS NULL OR g.kind <> 'none') \
                   AND c.id IN (SELECT value FROM json_each(?2))",
            )
            .bind(since)
            .bind(&chunk_json)
            .fetch_all(&mut *conn)
            .await
            .map_err(|err| format!("db novel goal: list scope {scope}: {err}"))?,
            (None, true) => sqlx::query_scalar(
                "SELECT n.id FROM novel n \
                 LEFT JOIN novel_download_goal g ON g.novel_id = n.id \
                 WHERE n.in_library = 1 AND n.is_local = 0 \
                   AND (g.novel_id IS NULL OR g.kind <> 'none') \
                   AND n.id IN (SELECT value FROM json_each(?1))",
            )
            .bind(&chunk_json)
            .fetch_all(&mut *conn)
            .await
            .map_err(|err| format!("db novel goal: list scope {scope} unlimited: {err}"))?,
            (None, false) => sqlx::query_scalar(
                "SELECT DISTINCT n.id FROM chapter c \
                 JOIN novel n ON n.id = c.novel_id \
                 LEFT JOIN novel_download_goal g ON g.novel_id = n.id \
                 WHERE n.in_library = 1 AND n.is_local = 0 \
                   AND (g.novel_id IS NULL OR g.kind <> 'none') \
                   AND c.id IN (SELECT value FROM json_each(?1))",
            )
            .bind(&chunk_json)
            .fetch_all(&mut *conn)
            .await
            .map_err(|err| format!("db novel goal: list scope {scope} unlimited: {err}"))?,
        };
        found.extend(rows);
    }
    let mut sorted: Vec<i64> = found.into_iter().collect();
    sorted.sort_unstable();
    Ok(sorted)
}

pub async fn exclude_chapters_from_download_goals_in_tx(
    conn: &mut SqliteConnection,
    chapter_ids: &[i64],
    now: i64,
) -> Result<(), String> {
    let mut seen = HashSet::new();
    let unique: Vec<i64> = chapter_ids
        .iter()
        .copied()
        .filter(|id| seen.insert(*id))
        .collect();
    for chunk in unique.chunks(500) {
        let chunk_json = serde_json::to_string(chunk)
            .map_err(|err| format!("db novel goal: serialize excluded chapters: {err}"))?;
        sqlx::query(
            "INSERT INTO chapter_download_goal_exclusion (chapter_id, created_at) \
             SELECT id, ?1 FROM chapter WHERE id IN (SELECT value FROM json_each(?2)) \
             ON CONFLICT(chapter_id) DO NOTHING",
        )
        .bind(now)
        .bind(&chunk_json)
        .execute(&mut *conn)
        .await
        .map_err(|err| format!("db novel goal: exclude chapters: {err}"))?;
    }
    Ok(())
}

pub async fn list_download_goal_excluded_chapter_ids_in_conn(
    conn: &mut SqliteConnection,
    novel_id: i64,
) -> Result<Vec<i64>, String> {
    sqlx::query_scalar(
        "SELECT e.chapter_id \
         FROM chapter_download_goal_exclusion e \
         JOIN chapter c ON c.id = e.chapter_id \
         WHERE c.novel_id = ?1 \
         ORDER BY e.chapter_id",
    )
    .bind(novel_id)
    .fetch_all(&mut *conn)
    .await
    .map_err(|err| format!("db novel goal: list excluded chapters: {err}"))
}

pub async fn list_download_goal_excluded_chapter_ids_by_novels_in_conn(
    conn: &mut SqliteConnection,
    novel_ids: &[i64],
) -> Result<Vec<i64>, String> {
    let mut seen = HashSet::new();
    let unique: Vec<i64> = novel_ids
        .iter()
        .copied()
        .filter(|id| seen.insert(*id))
        .collect();
    if unique.is_empty() {
        return Ok(Vec::new());
    }
    let mut found = Vec::new();
    for chunk in unique.chunks(500) {
        let chunk_json = serde_json::to_string(chunk)
            .map_err(|err| format!("db novel goal: serialize excluded novel ids: {err}"))?;
        let rows: Vec<i64> = sqlx::query_scalar(
            "SELECT e.chapter_id \
             FROM chapter_download_goal_exclusion e \
             JOIN chapter c ON c.id = e.chapter_id \
             WHERE c.novel_id IN (SELECT value FROM json_each(?1)) \
             ORDER BY e.chapter_id",
        )
        .bind(&chunk_json)
        .fetch_all(&mut *conn)
        .await
        .map_err(|err| format!("db novel goal: list excluded chapters by novels: {err}"))?;
        found.extend(rows);
    }
    found.sort_unstable();
    Ok(found)
}

pub async fn resume_stopped_novel_download_goal_in_tx(
    conn: &mut SqliteConnection,
    novel_id: i64,
) -> Result<u64, String> {
    let res = sqlx::query(
        "DELETE FROM novel_download_goal WHERE novel_id = ?1 AND kind = 'none'",
    )
    .bind(novel_id)
    .execute(&mut *conn)
    .await
    .map_err(|err| format!("db novel goal: resume stopped goal: {err}"))?;
    Ok(res.rows_affected())
}

pub async fn resume_stopped_novel_download_goals_in_tx(
    conn: &mut SqliteConnection,
    novel_ids: &[i64],
) -> Result<Vec<i64>, String> {
    let mut seen = HashSet::new();
    let unique: Vec<i64> = novel_ids
        .iter()
        .copied()
        .filter(|id| seen.insert(*id))
        .collect();
    if unique.is_empty() {
        return Ok(Vec::new());
    }
    let mut resumed_set = HashSet::new();
    for chunk in unique.chunks(500) {
        let chunk_json = serde_json::to_string(chunk)
            .map_err(|err| format!("db novel goal: serialize resumed novel ids: {err}"))?;
        let rows: Vec<i64> = sqlx::query_scalar(
            "DELETE FROM novel_download_goal \
             WHERE kind = 'none' AND novel_id IN (SELECT value FROM json_each(?1)) \
             RETURNING novel_id",
        )
        .bind(&chunk_json)
        .fetch_all(&mut *conn)
        .await
        .map_err(|err| format!("db novel goal: resume stopped goals: {err}"))?;
        resumed_set.extend(rows);
    }
    Ok(unique
        .into_iter()
        .filter(|id| resumed_set.contains(id))
        .collect())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct GoalReadingAnchor {
    pub position: i64,
    pub id: i64,
    pub is_finished: bool,
}

/// Resolves the reading anchor `(position, id, is_finished)` for download-goal
/// windowing: the remembered chapter if it still belongs to `novel_id`, else
/// the latest chapter by `read_at` (tie-breaking earliest in reading order),
/// else the furthest finished chapter (`progress >= 100`) in reading order.
pub(crate) async fn resolve_goal_reading_anchor_in_conn(
    conn: &mut SqliteConnection,
    novel_id: i64,
    remembered_chapter_id: Option<i64>,
) -> Result<Option<GoalReadingAnchor>, String> {
    if let Some(remembered_id) = remembered_chapter_id {
        let row: Option<(i64, i64, i64)> = sqlx::query_as(
            "SELECT position, id, (progress >= 100) AS is_finished \
             FROM chapter WHERE novel_id = ?1 AND id = ?2 LIMIT 1",
        )
        .bind(novel_id)
        .bind(remembered_id)
        .fetch_optional(&mut *conn)
        .await
        .map_err(|err| format!("db novel goal: resolve remembered reading anchor: {err}"))?;
        if let Some((position, id, is_finished)) = row {
            return Ok(Some(GoalReadingAnchor {
                position,
                id,
                is_finished: is_finished != 0,
            }));
        }
    }

    let latest_read: Option<(i64, i64, i64)> = sqlx::query_as(
        "SELECT position, id, (progress >= 100) AS is_finished FROM chapter \
         WHERE novel_id = ?1 AND read_at IS NOT NULL \
         ORDER BY read_at DESC, position ASC, id ASC LIMIT 1",
    )
    .bind(novel_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(|err| format!("db novel goal: resolve read_at reading anchor: {err}"))?;
    if let Some((position, id, is_finished)) = latest_read {
        return Ok(Some(GoalReadingAnchor {
            position,
            id,
            is_finished: is_finished != 0,
        }));
    }

    let furthest_finished: Option<(i64, i64)> = sqlx::query_as(
        "SELECT position, id FROM chapter \
         WHERE novel_id = ?1 AND progress >= 100 \
         ORDER BY position DESC, id DESC LIMIT 1",
    )
    .bind(novel_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(|err| format!("db novel goal: resolve finished reading anchor: {err}"))?;
    Ok(furthest_finished.map(|(position, id)| GoalReadingAnchor {
        position,
        id,
        is_finished: true,
    }))
}

async fn list_active_goal_novel_ids_in_conn(
    conn: &mut SqliteConnection,
    active_filter: DownloadGoalActiveFilterDto,
    novel_ids: &[i64],
) -> Result<Vec<i64>, String> {
    let active_since: Option<i64> = match active_filter {
        DownloadGoalActiveFilterDto::None => return Ok(Vec::new()),
        DownloadGoalActiveFilterDto::Since { seconds } => Some(seconds),
        DownloadGoalActiveFilterDto::All => None,
    };
    let mut seen = HashSet::new();
    let unique: Vec<i64> = novel_ids
        .iter()
        .copied()
        .filter(|id| seen.insert(*id))
        .collect();
    if unique.is_empty() {
        return Ok(Vec::new());
    }
    let mut active = Vec::new();
    for chunk in unique.chunks(500) {
        let chunk_json = serde_json::to_string(chunk)
            .map_err(|err| format!("db novel goal: serialize active novel ids: {err}"))?;
        let rows: Vec<i64> = match active_since {
            Some(since) => sqlx::query_scalar(
                "SELECT n.id FROM novel n \
                 LEFT JOIN novel_download_goal g ON g.novel_id = n.id \
                 WHERE n.is_local = 0 AND n.in_library = 1 \
                   AND n.last_read_at >= ?1 \
                   AND (g.novel_id IS NULL OR g.kind <> 'none') \
                   AND n.id IN (SELECT value FROM json_each(?2)) \
                 ORDER BY n.id",
            )
            .bind(since)
            .bind(&chunk_json)
            .fetch_all(&mut *conn)
            .await
            .map_err(|err| format!("db novel goal: list active novel ids: {err}"))?,
            None => sqlx::query_scalar(
                "SELECT n.id FROM novel n \
                 LEFT JOIN novel_download_goal g ON g.novel_id = n.id \
                 WHERE n.is_local = 0 AND n.in_library = 1 \
                   AND (g.novel_id IS NULL OR g.kind <> 'none') \
                   AND n.id IN (SELECT value FROM json_each(?1)) \
                 ORDER BY n.id",
            )
            .bind(&chunk_json)
            .fetch_all(&mut *conn)
            .await
            .map_err(|err| format!("db novel goal: list active novel ids: {err}"))?,
        };
        active.extend(rows);
    }
    Ok(active)
}

pub async fn list_download_goal_protected_chapter_ids_in_conn(
    conn: &mut SqliteConnection,
    active_filter: DownloadGoalActiveFilterDto,
    goal: &NovelDownloadGoalDto,
    novel_ids: &[i64],
    remembered_chapters: &[RememberedNovelChapterDto],
) -> Result<Vec<i64>, String> {
    if matches!(goal, NovelDownloadGoalDto::None)
        || matches!(goal, NovelDownloadGoalDto::KeepAhead { count } if *count <= 0)
    {
        return Ok(Vec::new());
    }
    let active_novel_ids = list_active_goal_novel_ids_in_conn(conn, active_filter, novel_ids).await?;
    if active_novel_ids.is_empty() {
        return Ok(Vec::new());
    }

    if matches!(goal, NovelDownloadGoalDto::Entire) {
        let mut protected = Vec::new();
        for chunk in active_novel_ids.chunks(500) {
            let chunk_json = serde_json::to_string(chunk)
                .map_err(|err| format!("db novel goal: serialize protected novel ids: {err}"))?;
            let ids: Vec<i64> = sqlx::query_scalar(
                "SELECT id FROM chapter \
                 WHERE novel_id IN (SELECT value FROM json_each(?1)) \
                 ORDER BY id",
            )
            .bind(&chunk_json)
            .fetch_all(&mut *conn)
            .await
            .map_err(|err| format!("db novel goal: list entire protected chapters: {err}"))?;
            protected.extend(ids);
        }
        return Ok(protected);
    }

    let remembered: HashMap<i64, i64> = remembered_chapters
        .iter()
        .map(|entry| (entry.novel_id, entry.chapter_id))
        .collect();
    let mut protected = Vec::new();
    for novel_id in active_novel_ids {
        let anchor = resolve_goal_reading_anchor_in_conn(
            conn,
            novel_id,
            remembered.get(&novel_id).copied(),
        )
        .await?;
        let ids: Vec<i64> = match (goal, anchor) {
            (NovelDownloadGoalDto::KeepAhead { count }, Some(anchor)) if anchor.is_finished => {
                sqlx::query_scalar(
                    "SELECT id FROM chapter \
                     WHERE novel_id = ?1 AND (position > ?2 OR (position = ?2 AND id > ?3)) \
                     ORDER BY position ASC, id ASC LIMIT ?4",
                )
                .bind(novel_id)
                .bind(anchor.position)
                .bind(anchor.id)
                .bind(*count)
                .fetch_all(&mut *conn)
                .await
                .map_err(|err| format!("db novel goal: list keep_ahead protected chapters: {err}"))?
            }
            (NovelDownloadGoalDto::KeepAhead { count }, Some(anchor)) => sqlx::query_scalar(
                "SELECT id FROM chapter \
                 WHERE novel_id = ?1 AND (position > ?2 OR (position = ?2 AND id >= ?3)) \
                 ORDER BY position ASC, id ASC LIMIT ?4",
            )
            .bind(novel_id)
            .bind(anchor.position)
            .bind(anchor.id)
            .bind(count.saturating_add(1))
            .fetch_all(&mut *conn)
            .await
            .map_err(|err| format!("db novel goal: list keep_ahead protected chapters: {err}"))?,
            (NovelDownloadGoalDto::KeepAhead { count }, None) => sqlx::query_scalar(
                "SELECT id FROM chapter \
                 WHERE novel_id = ?1 \
                 ORDER BY position ASC, id ASC LIMIT ?2",
            )
            .bind(novel_id)
            .bind(*count)
            .fetch_all(&mut *conn)
            .await
            .map_err(|err| format!("db novel goal: list keep_ahead protected chapters: {err}"))?,
            (NovelDownloadGoalDto::AllRemaining, Some(anchor)) if anchor.is_finished => {
                sqlx::query_scalar(
                    "SELECT id FROM chapter \
                     WHERE novel_id = ?1 AND (position > ?2 OR (position = ?2 AND id > ?3)) \
                     ORDER BY position ASC, id ASC",
                )
                .bind(novel_id)
                .bind(anchor.position)
                .bind(anchor.id)
                .fetch_all(&mut *conn)
                .await
                .map_err(|err| format!("db novel goal: list remaining protected chapters: {err}"))?
            }
            (NovelDownloadGoalDto::AllRemaining, Some(anchor)) => sqlx::query_scalar(
                "SELECT id FROM chapter \
                 WHERE novel_id = ?1 AND (position > ?2 OR (position = ?2 AND id >= ?3)) \
                 ORDER BY position ASC, id ASC",
            )
            .bind(novel_id)
            .bind(anchor.position)
            .bind(anchor.id)
            .fetch_all(&mut *conn)
            .await
            .map_err(|err| format!("db novel goal: list remaining protected chapters: {err}"))?,
            (NovelDownloadGoalDto::AllRemaining, None) => sqlx::query_scalar(
                "SELECT id FROM chapter \
                 WHERE novel_id = ?1 \
                 ORDER BY position ASC, id ASC",
            )
            .bind(novel_id)
            .fetch_all(&mut *conn)
            .await
            .map_err(|err| format!("db novel goal: list remaining protected chapters: {err}"))?,
            (NovelDownloadGoalDto::Entire | NovelDownloadGoalDto::None, _) => Vec::new(),
        };
        protected.extend(ids);
    }
    Ok(protected)
}

pub async fn is_chapter_goal_protected_in_conn(
    conn: &mut SqliteConnection,
    active_filter: DownloadGoalActiveFilterDto,
    goal: &NovelDownloadGoalDto,
    novel_id: i64,
    chapter_id: i64,
    remembered_chapter_id: Option<i64>,
) -> Result<bool, String> {
    if matches!(goal, NovelDownloadGoalDto::None)
        || matches!(goal, NovelDownloadGoalDto::KeepAhead { count } if *count <= 0)
    {
        return Ok(false);
    }
    let active_since: Option<i64> = match active_filter {
        DownloadGoalActiveFilterDto::None => return Ok(false),
        DownloadGoalActiveFilterDto::Since { seconds } => Some(seconds),
        DownloadGoalActiveFilterDto::All => None,
    };
    let is_active: Option<i64> = match active_since {
        Some(since) => sqlx::query_scalar(
            "SELECT 1 FROM novel n \
             LEFT JOIN novel_download_goal g ON g.novel_id = n.id \
             WHERE n.id = ?1 AND n.is_local = 0 AND n.in_library = 1 \
               AND n.last_read_at >= ?2 \
               AND (g.novel_id IS NULL OR g.kind <> 'none') \
             LIMIT 1",
        )
        .bind(novel_id)
        .bind(since)
        .fetch_optional(&mut *conn)
        .await
        .map_err(|err| format!("db novel goal: check active goal novel: {err}"))?,
        None => sqlx::query_scalar(
            "SELECT 1 FROM novel n \
             LEFT JOIN novel_download_goal g ON g.novel_id = n.id \
             WHERE n.id = ?1 AND n.is_local = 0 AND n.in_library = 1 \
               AND (g.novel_id IS NULL OR g.kind <> 'none') \
             LIMIT 1",
        )
        .bind(novel_id)
        .fetch_optional(&mut *conn)
        .await
        .map_err(|err| format!("db novel goal: check active goal novel: {err}"))?,
    };
    if is_active.is_none() {
        return Ok(false);
    }

    let target: Option<(i64, i64)> = sqlx::query_as(
        "SELECT position, id FROM chapter WHERE id = ?1 AND novel_id = ?2 LIMIT 1",
    )
    .bind(chapter_id)
    .bind(novel_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(|err| format!("db novel goal: check protected target chapter: {err}"))?;
    let Some((target_pos, target_id)) = target else {
        return Ok(false);
    };

    if matches!(goal, NovelDownloadGoalDto::Entire) {
        return Ok(true);
    }

    let anchor = resolve_goal_reading_anchor_in_conn(conn, novel_id, remembered_chapter_id).await?;
    if let Some(anchor) = anchor {
        let in_range = if anchor.is_finished {
            target_pos > anchor.position || (target_pos == anchor.position && target_id > anchor.id)
        } else {
            target_pos > anchor.position
                || (target_pos == anchor.position && target_id >= anchor.id)
        };
        if !in_range {
            return Ok(false);
        }
    }

    match goal {
        NovelDownloadGoalDto::AllRemaining => Ok(true),
        NovelDownloadGoalDto::KeepAhead { count } => {
            let limit = match anchor {
                Some(anchor) if !anchor.is_finished => count.saturating_add(1),
                _ => *count,
            };
            let preceding: i64 = match anchor {
                Some(anchor) if anchor.is_finished => sqlx::query_scalar(
                    "SELECT COUNT(*) FROM ( \
                       SELECT 1 FROM chapter \
                       WHERE novel_id = ?1 \
                         AND (position > ?2 OR (position = ?2 AND id > ?3)) \
                         AND (position < ?4 OR (position = ?4 AND id < ?5)) \
                       LIMIT ?6 \
                     )",
                )
                .bind(novel_id)
                .bind(anchor.position)
                .bind(anchor.id)
                .bind(target_pos)
                .bind(target_id)
                .bind(limit)
                .fetch_one(&mut *conn)
                .await
                .map_err(|err| format!("db novel goal: count preceding window chapters: {err}"))?,
                Some(anchor) => sqlx::query_scalar(
                    "SELECT COUNT(*) FROM ( \
                       SELECT 1 FROM chapter \
                       WHERE novel_id = ?1 \
                         AND (position > ?2 OR (position = ?2 AND id >= ?3)) \
                         AND (position < ?4 OR (position = ?4 AND id < ?5)) \
                       LIMIT ?6 \
                     )",
                )
                .bind(novel_id)
                .bind(anchor.position)
                .bind(anchor.id)
                .bind(target_pos)
                .bind(target_id)
                .bind(limit)
                .fetch_one(&mut *conn)
                .await
                .map_err(|err| format!("db novel goal: count preceding window chapters: {err}"))?,
                None => sqlx::query_scalar(
                    "SELECT COUNT(*) FROM ( \
                       SELECT 1 FROM chapter \
                       WHERE novel_id = ?1 \
                         AND (position < ?2 OR (position = ?2 AND id < ?3)) \
                       LIMIT ?4 \
                     )",
                )
                .bind(novel_id)
                .bind(target_pos)
                .bind(target_id)
                .bind(limit)
                .fetch_one(&mut *conn)
                .await
                .map_err(|err| format!("db novel goal: count preceding window chapters: {err}"))?,
            };
            Ok(preceding < limit)
        }
        NovelDownloadGoalDto::Entire => Ok(true),
        NovelDownloadGoalDto::None => Ok(false),
    }
}

pub async fn list_library_novels_without_download_goal_in_conn(
    conn: &mut SqliteConnection,
) -> Result<Vec<NovelWithoutGoalDto>, String> {
    let rows = sqlx::query(
        "SELECT n.id, n.plugin_id AS pluginId \
         FROM novel n \
         LEFT JOIN novel_download_goal g ON g.novel_id = n.id \
         WHERE n.in_library = 1 AND n.is_local = 0 AND g.novel_id IS NULL \
         ORDER BY n.id",
    )
    .fetch_all(&mut *conn)
    .await
    .map_err(|err| format!("db novel goal: list library novels without goal: {err}"))?;

    Ok(rows
        .into_iter()
        .map(|r| NovelWithoutGoalDto {
            id: r.get("id"),
            plugin_id: r.get("pluginId"),
        })
        .collect())
}

// --- Tauri Commands ---

#[tauri::command]
pub async fn db_novel_goal_get(
    db: State<'_, AppDatabase>,
    novel_id: i64,
    mode: Option<ReadMode>,
) -> Result<Option<StoredNovelDownloadGoalDto>, String> {
    let mut conn = db
        .pool_for(mode.unwrap_or_default())
        .acquire()
        .await
        .map_err(|err| format!("db novel goal: acquire connection: {err}"))?;
    get_novel_download_goal_in_conn(&mut conn, novel_id).await
}

#[tauri::command]
pub async fn db_novel_goal_list(
    db: State<'_, AppDatabase>,
    mode: Option<ReadMode>,
) -> Result<Vec<StoredNovelDownloadGoalDto>, String> {
    let mut conn = db
        .pool_for(mode.unwrap_or_default())
        .acquire()
        .await
        .map_err(|err| format!("db novel goal: acquire connection: {err}"))?;
    list_novel_download_goals_in_conn(&mut conn).await
}

#[tauri::command]
pub async fn db_novel_goal_set(
    db: State<'_, AppDatabase>,
    novel_id: i64,
    goal: Option<NovelDownloadGoalDto>,
    now: i64,
) -> Result<DbMutationEnvelope<u64>, String> {
    with_write_tx(
        db.pool_for(ReadMode::Queued),
        non_content_tx_options(),
        move |conn, _ctx| {
            Box::pin(async move {
                set_novel_download_goal_in_tx(conn, novel_id, goal.as_ref(), now).await
            })
        },
    )
    .await
}

#[tauri::command]
pub async fn db_novel_goal_set_many(
    db: State<'_, AppDatabase>,
    novel_ids: Vec<i64>,
    goal: Option<NovelDownloadGoalDto>,
    now: i64,
) -> Result<DbMutationEnvelope<u64>, String> {
    with_write_tx(
        db.pool_for(ReadMode::Queued),
        non_content_tx_options(),
        move |conn, _ctx| {
            Box::pin(async move {
                set_novel_download_goals_in_tx(conn, &novel_ids, goal.as_ref(), now).await
            })
        },
    )
    .await
}

#[tauri::command]
pub async fn db_novel_goal_list_novels(
    db: State<'_, AppDatabase>,
    active_filter: DownloadGoalActiveFilterDto,
    novel_ids: Option<Vec<i64>>,
    mode: Option<ReadMode>,
) -> Result<Vec<DownloadGoalNovelDto>, String> {
    let mut conn = db
        .pool_for(mode.unwrap_or_default())
        .acquire()
        .await
        .map_err(|err| format!("db novel goal: acquire connection: {err}"))?;
    list_download_goal_novels_in_conn(&mut conn, active_filter, novel_ids.as_deref()).await
}

#[tauri::command]
pub async fn db_novel_goal_list_ids_for_scope(
    db: State<'_, AppDatabase>,
    scope: String,
    ids: Vec<i64>,
    active_filter: DownloadGoalActiveFilterDto,
    mode: Option<ReadMode>,
) -> Result<Vec<i64>, String> {
    let mut conn = db
        .pool_for(mode.unwrap_or_default())
        .acquire()
        .await
        .map_err(|err| format!("db novel goal: acquire connection: {err}"))?;
    list_goal_novel_ids_for_scope_in_conn(&mut conn, &scope, &ids, active_filter).await
}

#[tauri::command]
pub async fn db_novel_goal_exclude_chapters(
    db: State<'_, AppDatabase>,
    chapter_ids: Vec<i64>,
    now: i64,
) -> Result<DbMutationEnvelope<()>, String> {
    with_write_tx(
        db.pool_for(ReadMode::Queued),
        non_content_tx_options(),
        move |conn, _ctx| {
            Box::pin(async move {
                exclude_chapters_from_download_goals_in_tx(conn, &chapter_ids, now).await
            })
        },
    )
    .await
}

#[tauri::command]
pub async fn db_novel_goal_list_excluded_chapter_ids(
    db: State<'_, AppDatabase>,
    novel_id: i64,
    mode: Option<ReadMode>,
) -> Result<Vec<i64>, String> {
    let mut conn = db
        .pool_for(mode.unwrap_or_default())
        .acquire()
        .await
        .map_err(|err| format!("db novel goal: acquire connection: {err}"))?;
    list_download_goal_excluded_chapter_ids_in_conn(&mut conn, novel_id).await
}

#[tauri::command]
pub async fn db_novel_goal_list_excluded_chapter_ids_by_novels(
    db: State<'_, AppDatabase>,
    novel_ids: Vec<i64>,
    mode: Option<ReadMode>,
) -> Result<Vec<i64>, String> {
    let mut conn = db
        .pool_for(mode.unwrap_or_default())
        .acquire()
        .await
        .map_err(|err| format!("db novel goal: acquire connection: {err}"))?;
    list_download_goal_excluded_chapter_ids_by_novels_in_conn(&mut conn, &novel_ids).await
}

#[tauri::command]
pub async fn db_novel_goal_resume_stopped(
    db: State<'_, AppDatabase>,
    novel_id: i64,
) -> Result<DbMutationEnvelope<u64>, String> {
    with_write_tx(
        db.pool_for(ReadMode::Queued),
        non_content_tx_options(),
        move |conn, _ctx| {
            Box::pin(async move { resume_stopped_novel_download_goal_in_tx(conn, novel_id).await })
        },
    )
    .await
}

#[tauri::command]
pub async fn db_novel_goal_resume_stopped_many(
    db: State<'_, AppDatabase>,
    novel_ids: Vec<i64>,
) -> Result<DbMutationEnvelope<Vec<i64>>, String> {
    with_write_tx(
        db.pool_for(ReadMode::Queued),
        non_content_tx_options(),
        move |conn, _ctx| {
            Box::pin(async move {
                resume_stopped_novel_download_goals_in_tx(conn, &novel_ids).await
            })
        },
    )
    .await
}

#[tauri::command]
pub async fn db_novel_goal_list_protected_chapter_ids(
    db: State<'_, AppDatabase>,
    active_filter: DownloadGoalActiveFilterDto,
    goal: NovelDownloadGoalDto,
    novel_ids: Vec<i64>,
    remembered_chapters: Vec<RememberedNovelChapterDto>,
    mode: Option<ReadMode>,
) -> Result<Vec<i64>, String> {
    let mut conn = db
        .pool_for(mode.unwrap_or_default())
        .acquire()
        .await
        .map_err(|err| format!("db novel goal: acquire connection: {err}"))?;
    list_download_goal_protected_chapter_ids_in_conn(
        &mut conn,
        active_filter,
        &goal,
        &novel_ids,
        &remembered_chapters,
    )
    .await
}

#[tauri::command]
pub async fn db_novel_goal_is_chapter_protected(
    db: State<'_, AppDatabase>,
    active_filter: DownloadGoalActiveFilterDto,
    goal: NovelDownloadGoalDto,
    novel_id: i64,
    chapter_id: i64,
    remembered_chapter_id: Option<i64>,
    mode: Option<ReadMode>,
) -> Result<bool, String> {
    let mut conn = db
        .pool_for(mode.unwrap_or_default())
        .acquire()
        .await
        .map_err(|err| format!("db novel goal: acquire connection: {err}"))?;
    is_chapter_goal_protected_in_conn(
        &mut conn,
        active_filter,
        &goal,
        novel_id,
        chapter_id,
        remembered_chapter_id,
    )
    .await
}

#[tauri::command]
pub async fn db_novel_goal_list_library_without_goal(
    db: State<'_, AppDatabase>,
    mode: Option<ReadMode>,
) -> Result<Vec<NovelWithoutGoalDto>, String> {
    let mut conn = db
        .pool_for(mode.unwrap_or_default())
        .acquire()
        .await
        .map_err(|err| format!("db novel goal: acquire connection: {err}"))?;
    list_library_novels_without_download_goal_in_conn(&mut conn).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::test_support::open_test_db;

    #[tokio::test]
    async fn download_goal_single_item_filters_exclusions_and_resume_work() {
        let harness = open_test_db().await;
        let pool = harness.db.writer();

        sqlx::query(
            "INSERT INTO novel (id, plugin_id, source_novel_id, path, name, in_library, is_local, last_read_at) \
             VALUES (50, 'src', 's50', '/s50', 'Source 50', 1, 0, 1000)",
        )
        .execute(pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO chapter (id, novel_id, path, name, position) VALUES (500, 50, '/c500', 'C500', 1)",
        )
        .execute(pool)
        .await
        .unwrap();

        with_write_tx(pool, non_content_tx_options(), |conn, _ctx| {
            Box::pin(async move {
                set_novel_download_goal_in_tx(
                    conn,
                    50,
                    Some(&NovelDownloadGoalDto::KeepAhead { count: 5 }),
                    3000,
                )
                .await?;
                exclude_chapters_from_download_goals_in_tx(conn, &[500], 3100).await?;
                Ok(())
            })
        })
        .await
        .unwrap();

        let mut conn = pool.acquire().await.unwrap();
        let goal_novels = list_download_goal_novels_in_conn(
            &mut conn,
            DownloadGoalActiveFilterDto::Since { seconds: 900 },
            None,
        )
        .await
        .unwrap();
        assert_eq!(goal_novels.len(), 1);
        assert_eq!(
            goal_novels[0].goal,
            Some(NovelDownloadGoalDto::KeepAhead { count: 5 })
        );
        // Never-opened library novel (last_read_at IS NULL) is excluded by Since but included by All.
        sqlx::query(
            "INSERT INTO novel (id, plugin_id, path, name, in_library, is_local, last_read_at) \
             VALUES (51, 'src', '/unopened', 'Unopened Novel', 1, 0, NULL)",
        )
        .execute(&mut *conn)
        .await
        .unwrap();
        let since_only = list_download_goal_novels_in_conn(
            &mut conn,
            DownloadGoalActiveFilterDto::Since { seconds: 900 },
            None,
        )
        .await
        .unwrap();
        assert_eq!(since_only.iter().map(|n| n.id).collect::<Vec<_>>(), vec![50]);
        let all_novels = list_download_goal_novels_in_conn(
            &mut conn,
            DownloadGoalActiveFilterDto::All,
            None,
        )
        .await
        .unwrap();
        assert_eq!(
            all_novels.iter().map(|n| n.id).collect::<Vec<_>>(),
            vec![50, 51]
        );
        let scope_all = list_goal_novel_ids_for_scope_in_conn(
            &mut conn,
            "all",
            &[],
            DownloadGoalActiveFilterDto::All,
        )
        .await
        .unwrap();
        assert_eq!(scope_all, vec![50, 51]);
        let none_novels = list_download_goal_novels_in_conn(
            &mut conn,
            DownloadGoalActiveFilterDto::None,
            None,
        )
        .await
        .unwrap();
        assert!(none_novels.is_empty());
        assert_eq!(
            list_download_goal_excluded_chapter_ids_in_conn(&mut conn, 50)
                .await
                .unwrap(),
            vec![500]
        );
        assert_eq!(
            set_novel_download_goal_in_tx(
                &mut conn,
                999,
                Some(&NovelDownloadGoalDto::KeepAhead { count: 2 }),
                3200,
            )
            .await
            .unwrap(),
            0
        );
        assert_eq!(
            resume_stopped_novel_download_goal_in_tx(&mut conn, 50)
                .await
                .unwrap(),
            0
        );
        assert_eq!(
            set_novel_download_goal_in_tx(
                &mut conn,
                50,
                Some(&NovelDownloadGoalDto::None),
                3300,
            )
            .await
            .unwrap(),
            1
        );
        assert_eq!(
            resume_stopped_novel_download_goal_in_tx(&mut conn, 50)
                .await
                .unwrap(),
            1
        );
        assert_eq!(
            set_novel_download_goal_in_tx(&mut conn, 50, None, 3400)
                .await
                .unwrap(),
            0
        );
        assert_eq!(
            set_novel_download_goal_in_tx(
                &mut conn,
                50,
                Some(&NovelDownloadGoalDto::KeepAhead { count: 5 }),
                3500,
            )
            .await
            .unwrap(),
            1
        );
        assert_eq!(
            set_novel_download_goal_in_tx(&mut conn, 50, None, 3600)
                .await
                .unwrap(),
            1
        );
    }

    #[tokio::test]
    async fn download_goal_batch_operations_and_protection_match_single_item_semantics() {
        let harness = open_test_db().await;
        let pool = harness.db.writer();
        sqlx::query(
            "INSERT INTO novel (id, plugin_id, source_novel_id, path, name, in_library, is_local, last_read_at) \
             VALUES \
               (1, 'src', 'n1', '/n1', 'Novel 1', 1, 0, 1000), \
               (2, 'src', 'n2', '/n2', 'Novel 2', 1, 0, 500), \
               (3, 'src', 'n3', '/n3', 'Novel 3', 1, 0, 1000), \
               (4, 'local', 'l4', '/l4', 'Local 4', 1, 1, 1000)",
        )
        .execute(pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO chapter (id, novel_id, path, name, position, progress, read_at) \
             VALUES \
               (10, 1, '/1/1', 'C1', 1, 100, 100), \
               (11, 1, '/1/2', 'C2', 2, 100, 200), \
               (12, 1, '/1/3', 'C3', 3, 0, NULL), \
               (13, 1, '/1/4', 'C4', 4, 0, NULL), \
               (14, 1, '/1/5', 'C5', 5, 0, NULL), \
               (20, 2, '/2/1', 'C1', 1, 100, NULL), \
               (21, 2, '/2/2', 'C2', 2, 100, NULL), \
               (22, 2, '/2/3', 'C3', 3, 0, NULL), \
               (30, 3, '/3/1', 'C1', 1, 0, NULL), \
               (31, 3, '/3/2', 'C2', 2, 0, NULL)",
        )
        .execute(pool)
        .await
        .unwrap();

        let mut conn = pool.acquire().await.unwrap();
        // Bulk pause novels 1 and 3 (999 ignored), then resume stopped subset.
        let affected = set_novel_download_goals_in_tx(
            &mut conn,
            &[1, 3, 1, 999],
            Some(&NovelDownloadGoalDto::None),
            50,
        )
        .await
        .unwrap();
        assert_eq!(affected, 2);
        let resumed = resume_stopped_novel_download_goals_in_tx(&mut conn, &[3, 2, 1, 3])
            .await
            .unwrap();
        assert_eq!(resumed, vec![3, 1]);
        // Re-pause novel 3 so protection queries exclude it.
        set_novel_download_goals_in_tx(
            &mut conn,
            &[3],
            Some(&NovelDownloadGoalDto::None),
            60,
        )
        .await
        .unwrap();

        // Bulk excluded chapter ids across multiple novels.
        exclude_chapters_from_download_goals_in_tx(&mut conn, &[12, 22, 30], 70)
            .await
            .unwrap();
        let excluded = list_download_goal_excluded_chapter_ids_by_novels_in_conn(
            &mut conn,
            &[1, 2, 1],
        )
        .await
        .unwrap();
        assert_eq!(excluded, vec![12, 22]);

        // Goal protection: novel 1 has read_at anchor at 11 (or remembered 10);
        // novel 2 falls back to furthest finished chapter 21; novel 3 is paused; novel 4 is local.
        let keep_ahead = NovelDownloadGoalDto::KeepAhead { count: 2 };
        let filter = DownloadGoalActiveFilterDto::All;
        let protected = list_download_goal_protected_chapter_ids_in_conn(
            &mut conn,
            filter,
            &keep_ahead,
            &[1, 2, 3, 4],
            &[RememberedNovelChapterDto {
                novel_id: 1,
                chapter_id: 10,
            }],
        )
        .await
        .unwrap();
        assert_eq!(protected, vec![11, 12, 22]);

        // Targeted single-chapter protection matches list results exactly.
        assert!(!is_chapter_goal_protected_in_conn(&mut conn, filter, &keep_ahead, 1, 10, Some(10)).await.unwrap());
        assert!(is_chapter_goal_protected_in_conn(&mut conn, filter, &keep_ahead, 1, 11, Some(10)).await.unwrap());
        assert!(is_chapter_goal_protected_in_conn(&mut conn, filter, &keep_ahead, 1, 12, Some(10)).await.unwrap());
        assert!(!is_chapter_goal_protected_in_conn(&mut conn, filter, &keep_ahead, 1, 13, Some(10)).await.unwrap());
        // Without remembered chapter, novel 1 uses read_at=200 (chapter 11) so 12 and 13 are protected.
        assert!(is_chapter_goal_protected_in_conn(&mut conn, filter, &keep_ahead, 1, 13, None).await.unwrap());
        assert!(!is_chapter_goal_protected_in_conn(&mut conn, filter, &keep_ahead, 1, 14, None).await.unwrap());
        // Novel 2 falls back to furthest finished chapter 21 -> 22 is protected, 21 is not.
        assert!(!is_chapter_goal_protected_in_conn(&mut conn, filter, &keep_ahead, 2, 21, None).await.unwrap());
        assert!(is_chapter_goal_protected_in_conn(&mut conn, filter, &keep_ahead, 2, 22, None).await.unwrap());
        // Since filter excludes novel 2 (last_read_at=500 < 900).
        let since = DownloadGoalActiveFilterDto::Since { seconds: 900 };
        assert!(!is_chapter_goal_protected_in_conn(&mut conn, since, &keep_ahead, 2, 22, None).await.unwrap());
        // Paused novel 3 is not protected even under Entire.
        assert!(!is_chapter_goal_protected_in_conn(&mut conn, filter, &NovelDownloadGoalDto::Entire, 3, 30, None).await.unwrap());
        assert!(is_chapter_goal_protected_in_conn(&mut conn, filter, &NovelDownloadGoalDto::Entire, 1, 10, None).await.unwrap());

        // Partially-read anchor (progress < 100) is included in both KeepAhead and AllRemaining protection.
        sqlx::query("UPDATE chapter SET progress = 45, read_at = 300 WHERE id = 12")
            .execute(&mut *conn)
            .await
            .unwrap();
        let partial_keep_ahead = list_download_goal_protected_chapter_ids_in_conn(
            &mut conn,
            filter,
            &NovelDownloadGoalDto::KeepAhead { count: 1 },
            &[1],
            &[],
        )
        .await
        .unwrap();
        assert_eq!(partial_keep_ahead, vec![12, 13]);
        assert!(!is_chapter_goal_protected_in_conn(&mut conn, filter, &NovelDownloadGoalDto::KeepAhead { count: 1 }, 1, 11, None).await.unwrap());
        assert!(is_chapter_goal_protected_in_conn(&mut conn, filter, &NovelDownloadGoalDto::KeepAhead { count: 1 }, 1, 12, None).await.unwrap());
        assert!(is_chapter_goal_protected_in_conn(&mut conn, filter, &NovelDownloadGoalDto::KeepAhead { count: 1 }, 1, 13, None).await.unwrap());
        assert!(!is_chapter_goal_protected_in_conn(&mut conn, filter, &NovelDownloadGoalDto::KeepAhead { count: 1 }, 1, 14, None).await.unwrap());

        let partial_remaining = list_download_goal_protected_chapter_ids_in_conn(
            &mut conn,
            filter,
            &NovelDownloadGoalDto::AllRemaining,
            &[1],
            &[RememberedNovelChapterDto {
                novel_id: 1,
                chapter_id: 12,
            }],
        )
        .await
        .unwrap();
        assert_eq!(partial_remaining, vec![12, 13, 14]);
        assert!(!is_chapter_goal_protected_in_conn(&mut conn, filter, &NovelDownloadGoalDto::AllRemaining, 1, 11, Some(12)).await.unwrap());
        assert!(is_chapter_goal_protected_in_conn(&mut conn, filter, &NovelDownloadGoalDto::AllRemaining, 1, 12, Some(12)).await.unwrap());
        assert!(is_chapter_goal_protected_in_conn(&mut conn, filter, &NovelDownloadGoalDto::AllRemaining, 1, 14, Some(12)).await.unwrap());
    }
}
