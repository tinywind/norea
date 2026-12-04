use serde::{Deserialize, Serialize};
use sqlx::{AssertSqlSafe, Row, SqliteConnection};
use tauri::State;

use crate::database::AppDatabase;

use super::novel::{non_content_tx_options, OVERRIDE_STATUS_SQL};
use super::tx::with_write_tx;
use super::{DbMutationEnvelope, ReadMode};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NovelFreshnessDto {
    pub novel_id: i64,
    pub last_checked_at: Option<i64>,
    pub last_success_at: Option<i64>,
    pub consecutive_failures: i64,
    pub last_new_chapter_at: Option<i64>,
    pub cover_fetched_at: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckCandidateDto {
    pub novel_id: i64,
    pub plugin_id: String,
    pub status: Option<String>,
    pub last_read_at: Option<i64>,
    pub last_checked_at: Option<i64>,
    pub consecutive_failures: i64,
    pub total_chapters: i64,
    pub unread_chapters: i64,
    pub has_goal: bool,
    pub status_override: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceCheckCountDto {
    pub plugin_id: String,
    pub count: i64,
}

pub async fn get_novel_freshness_in_conn(
    conn: &mut SqliteConnection,
    novel_id: i64,
) -> Result<Option<NovelFreshnessDto>, String> {
    let row = sqlx::query(
        "SELECT novel_id, last_checked_at, last_success_at, consecutive_failures, \
                last_new_chapter_at, cover_fetched_at \
         FROM novel_freshness WHERE novel_id = ?1",
    )
    .bind(novel_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(|err| format!("db novel freshness: get: {err}"))?;

    Ok(row.map(|r| NovelFreshnessDto {
        novel_id: r.get("novel_id"),
        last_checked_at: r.get("last_checked_at"),
        last_success_at: r.get("last_success_at"),
        consecutive_failures: r.get("consecutive_failures"),
        last_new_chapter_at: r.get("last_new_chapter_at"),
        cover_fetched_at: r.get("cover_fetched_at"),
    }))
}

pub async fn record_novel_check_in_tx(
    conn: &mut SqliteConnection,
    novel_id: i64,
    ok: bool,
    new_chapters: i64,
    now_seconds: i64,
) -> Result<(), String> {
    if ok {
        sqlx::query(
            "INSERT INTO novel_freshness \
               (novel_id, last_checked_at, last_success_at, consecutive_failures, last_new_chapter_at) \
             SELECT ?1, ?2, ?2, 0, CASE WHEN ?3 > 0 THEN ?2 END \
             WHERE EXISTS (SELECT 1 FROM novel WHERE id = ?1) \
             ON CONFLICT(novel_id) DO UPDATE SET \
               last_checked_at = excluded.last_checked_at, \
               last_success_at = excluded.last_success_at, \
               consecutive_failures = 0, \
               last_new_chapter_at = COALESCE(excluded.last_new_chapter_at, last_new_chapter_at)",
        )
        .bind(novel_id)
        .bind(now_seconds)
        .bind(new_chapters)
        .execute(&mut *conn)
        .await
        .map_err(|err| format!("db novel freshness: record success: {err}"))?;
    } else {
        sqlx::query(
            "INSERT INTO novel_freshness (novel_id, last_checked_at, consecutive_failures) \
             SELECT ?1, ?2, 1 WHERE EXISTS (SELECT 1 FROM novel WHERE id = ?1) \
             ON CONFLICT(novel_id) DO UPDATE SET \
               last_checked_at = excluded.last_checked_at, \
               consecutive_failures = consecutive_failures + 1",
        )
        .bind(novel_id)
        .bind(now_seconds)
        .execute(&mut *conn)
        .await
        .map_err(|err| format!("db novel freshness: record failure: {err}"))?;
    }
    Ok(())
}

pub async fn record_novel_cover_fetched_in_tx(
    conn: &mut SqliteConnection,
    novel_id: i64,
    now_seconds: i64,
) -> Result<(), String> {
    sqlx::query(
        "INSERT INTO novel_freshness (novel_id, cover_fetched_at) \
         SELECT ?1, ?2 WHERE EXISTS (SELECT 1 FROM novel WHERE id = ?1) \
         ON CONFLICT(novel_id) DO UPDATE SET cover_fetched_at = excluded.cover_fetched_at",
    )
    .bind(novel_id)
    .bind(now_seconds)
    .execute(&mut *conn)
    .await
    .map_err(|err| format!("db novel freshness: record cover fetched: {err}"))?;
    Ok(())
}

pub async fn list_check_candidates_in_conn(
    conn: &mut SqliteConnection,
    active_since: Option<i64>,
) -> Result<Vec<CheckCandidateDto>, String> {
    let sql = format!(
        "SELECT n.id AS novelId, n.plugin_id AS pluginId, n.status, n.last_read_at AS lastReadAt, \
                f.last_checked_at AS lastCheckedAt, \
                COALESCE(f.consecutive_failures, 0) AS consecutiveFailures, \
                COALESCE(s.total_chapters, 0) AS totalChapters, \
                COALESCE(s.chapters_unread, 0) AS unreadChapters, \
                (?1 IS NOT NULL AND n.last_read_at >= ?1 AND (g.novel_id IS NULL OR g.kind <> 'none')) AS hasGoal, \
                {OVERRIDE_STATUS_SQL} AS statusOverride \
         FROM novel n \
         LEFT JOIN novel_freshness f ON f.novel_id = n.id \
         LEFT JOIN novel_stats s ON s.novel_id = n.id \
         LEFT JOIN novel_download_goal g ON g.novel_id = n.id \
         LEFT JOIN novel_override o ON o.novel_id = n.id \
         WHERE n.in_library = 1 AND n.is_local = 0 \
         ORDER BY n.id"
    );
    let rows = sqlx::query(AssertSqlSafe(sql))
        .bind(active_since)
        .fetch_all(&mut *conn)
        .await
        .map_err(|err| format!("db novel freshness: list check candidates: {err}"))?;

    Ok(rows
        .into_iter()
        .map(|r| CheckCandidateDto {
            novel_id: r.get("novelId"),
            plugin_id: r.get("pluginId"),
            status: r.get("status"),
            last_read_at: r.get("lastReadAt"),
            last_checked_at: r.get("lastCheckedAt"),
            consecutive_failures: r.get("consecutiveFailures"),
            total_chapters: r.get("totalChapters"),
            unread_chapters: r.get("unreadChapters"),
            has_goal: r.get::<i64, _>("hasGoal") != 0,
            status_override: r.get("statusOverride"),
        })
        .collect())
}

pub async fn count_recent_checks_by_source_in_conn(
    conn: &mut SqliteConnection,
    since_seconds: i64,
) -> Result<Vec<SourceCheckCountDto>, String> {
    let rows = sqlx::query(
        "SELECT n.plugin_id AS pluginId, COUNT(*) AS count \
         FROM novel_freshness f \
         JOIN novel n ON n.id = f.novel_id \
         WHERE f.last_checked_at >= ?1 \
         GROUP BY n.plugin_id",
    )
    .bind(since_seconds)
    .fetch_all(&mut *conn)
    .await
    .map_err(|err| format!("db novel freshness: count recent checks by source: {err}"))?;

    Ok(rows
        .into_iter()
        .map(|r| SourceCheckCountDto {
            plugin_id: r.get("pluginId"),
            count: r.get("count"),
        })
        .collect())
}

pub async fn get_latest_library_check_at_in_conn(
    conn: &mut SqliteConnection,
) -> Result<Option<i64>, String> {
    let checked_at: Option<i64> = sqlx::query_scalar(
        "SELECT MAX(f.last_checked_at) \
         FROM novel_freshness f \
         JOIN novel n ON n.id = f.novel_id \
         WHERE n.in_library = 1",
    )
    .fetch_one(&mut *conn)
    .await
    .map_err(|err| format!("db novel freshness: get latest library check at: {err}"))?;
    Ok(checked_at)
}

// --- Tauri Commands ---

#[tauri::command]
pub async fn db_novel_freshness_get(
    db: State<'_, AppDatabase>,
    novel_id: i64,
    mode: Option<ReadMode>,
) -> Result<Option<NovelFreshnessDto>, String> {
    let mut conn = db
        .pool_for(mode.unwrap_or(ReadMode::Committed))
        .acquire()
        .await
        .map_err(|err| format!("db novel freshness: acquire connection: {err}"))?;
    get_novel_freshness_in_conn(&mut conn, novel_id).await
}

#[tauri::command]
pub async fn db_novel_freshness_record_check(
    db: State<'_, AppDatabase>,
    novel_id: i64,
    ok: bool,
    new_chapters: Option<i64>,
    now_seconds: i64,
) -> Result<DbMutationEnvelope<()>, String> {
    with_write_tx(
        db.pool_for(ReadMode::Queued),
        non_content_tx_options(),
        move |conn, _ctx| {
            Box::pin(async move {
                record_novel_check_in_tx(conn, novel_id, ok, new_chapters.unwrap_or(0), now_seconds)
                    .await
            })
        },
    )
    .await
}

#[tauri::command]
pub async fn db_novel_freshness_record_cover_fetched(
    db: State<'_, AppDatabase>,
    novel_id: i64,
    now_seconds: i64,
) -> Result<DbMutationEnvelope<()>, String> {
    with_write_tx(
        db.pool_for(ReadMode::Queued),
        non_content_tx_options(),
        move |conn, _ctx| {
            Box::pin(async move {
                record_novel_cover_fetched_in_tx(conn, novel_id, now_seconds).await
            })
        },
    )
    .await
}

#[tauri::command]
pub async fn db_novel_freshness_list_candidates(
    db: State<'_, AppDatabase>,
    active_since: Option<i64>,
    mode: Option<ReadMode>,
) -> Result<Vec<CheckCandidateDto>, String> {
    let mut conn = db
        .pool_for(mode.unwrap_or(ReadMode::Committed))
        .acquire()
        .await
        .map_err(|err| format!("db novel freshness: acquire connection: {err}"))?;
    list_check_candidates_in_conn(&mut conn, active_since).await
}

#[tauri::command]
pub async fn db_novel_freshness_count_recent_by_source(
    db: State<'_, AppDatabase>,
    since_seconds: i64,
    mode: Option<ReadMode>,
) -> Result<Vec<SourceCheckCountDto>, String> {
    let mut conn = db
        .pool_for(mode.unwrap_or(ReadMode::Committed))
        .acquire()
        .await
        .map_err(|err| format!("db novel freshness: acquire connection: {err}"))?;
    count_recent_checks_by_source_in_conn(&mut conn, since_seconds).await
}

#[tauri::command]
pub async fn db_novel_freshness_get_latest_library_check_at(
    db: State<'_, AppDatabase>,
    mode: Option<ReadMode>,
) -> Result<Option<i64>, String> {
    let mut conn = db
        .pool_for(mode.unwrap_or(ReadMode::Committed))
        .acquire()
        .await
        .map_err(|err| format!("db novel freshness: acquire connection: {err}"))?;
    get_latest_library_check_at_in_conn(&mut conn).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::novel_download_goal::{set_novel_download_goal_in_tx, NovelDownloadGoalDto};
    use crate::db::test_support::open_test_db;

    #[tokio::test]
    async fn novel_freshness_records_checks_covers_counts_and_candidates() {
        let harness = open_test_db().await;
        let pool = harness.db.writer();

        sqlx::query(
            "INSERT INTO novel (id, plugin_id, source_novel_id, path, name, in_library, is_local, last_read_at) \
             VALUES (50, 'src', 's50', '/s50', 'Source 50', 1, 0, 1000)",
        )
        .execute(pool)
        .await
        .unwrap();

        with_write_tx(pool, non_content_tx_options(), |conn, _ctx| {
            Box::pin(async move {
                record_novel_check_in_tx(conn, 50, true, 3, 2000).await?;
                record_novel_cover_fetched_in_tx(conn, 50, 2100).await?;
                set_novel_download_goal_in_tx(
                    conn,
                    50,
                    Some(&NovelDownloadGoalDto::KeepAhead { count: 5 }),
                    3000,
                )
                .await?;
                Ok(())
            })
        })
        .await
        .unwrap();

        let mut conn = pool.acquire().await.unwrap();
        let fresh = get_novel_freshness_in_conn(&mut conn, 50)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(fresh.last_new_chapter_at, Some(2000));
        assert_eq!(fresh.cover_fetched_at, Some(2100));
        assert_eq!(fresh.consecutive_failures, 0);
        assert_eq!(
            get_latest_library_check_at_in_conn(&mut conn).await.unwrap(),
            Some(2000)
        );
        let candidates = list_check_candidates_in_conn(&mut conn, Some(900))
            .await
            .unwrap();
        assert_eq!(candidates.len(), 1);
        assert!(candidates[0].has_goal);

        let counts = count_recent_checks_by_source_in_conn(&mut conn, 1500)
            .await
            .unwrap();
        assert_eq!(
            counts,
            vec![SourceCheckCountDto {
                plugin_id: "src".to_string(),
                count: 1,
            }]
        );
    }

    #[tokio::test]
    async fn committed_freshness_reads_do_not_block_behind_active_writer_transaction() {
        let harness = open_test_db().await;
        sqlx::query(
            "INSERT INTO novel (id, plugin_id, source_novel_id, path, name, in_library, is_local, last_read_at) \
             VALUES (51, 'src', 's51', '/s51', 'Source 51', 1, 0, 1000)",
        )
        .execute(harness.db.writer())
        .await
        .unwrap();
        with_write_tx(harness.db.writer(), non_content_tx_options(), |conn, _ctx| {
            Box::pin(async move { record_novel_check_in_tx(conn, 51, true, 1, 2000).await })
        })
        .await
        .unwrap();

        let active_tx = harness
            .db
            .writer()
            .begin_with("BEGIN IMMEDIATE")
            .await
            .unwrap();

        let read_result = tokio::time::timeout(std::time::Duration::from_secs(2), async {
            let mut reader = harness
                .db
                .pool_for(ReadMode::Committed)
                .acquire()
                .await
                .unwrap();
            let freshness = get_novel_freshness_in_conn(&mut reader, 51).await.unwrap();
            let candidates = list_check_candidates_in_conn(&mut reader, Some(900))
                .await
                .unwrap();
            let counts = count_recent_checks_by_source_in_conn(&mut reader, 1500)
                .await
                .unwrap();
            let latest = get_latest_library_check_at_in_conn(&mut reader)
                .await
                .unwrap();
            (freshness, candidates, counts, latest)
        })
        .await
        .expect("committed freshness reads must not block behind an active writer transaction");

        assert_eq!(read_result.0.unwrap().last_checked_at, Some(2000));
        assert_eq!(read_result.1.len(), 1);
        assert_eq!(read_result.2.len(), 1);
        assert_eq!(read_result.3, Some(2000));

        active_tx.rollback().await.unwrap();
    }
}
