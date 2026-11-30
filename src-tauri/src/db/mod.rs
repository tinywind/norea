pub mod category;
pub mod chapter;
pub mod chapter_composition;
pub mod chapter_digest;
pub mod content_sync;
pub mod download;
pub mod maintenance;
pub mod novel;
pub mod novel_download_goal;
pub mod novel_freshness;
pub mod novel_merge;
pub mod novel_override;
pub mod repository;
pub mod source_renumber;
pub mod tx;
pub mod user_state;
pub mod vpn;
pub mod work_metadata;

#[cfg(test)]
pub mod test_support;

use serde::{Deserialize, Serialize};
use sqlx::Row;

pub fn decode_sqlite_f64(row: &sqlx::sqlite::SqliteRow, column: &str) -> f64 {
    row.try_get::<f64, _>(column)
        .unwrap_or_else(|_| row.get::<i64, _>(column) as f64)
}

pub fn decode_sqlite_opt_f64(row: &sqlx::sqlite::SqliteRow, column: &str) -> Option<f64> {
    row.try_get::<Option<f64>, _>(column)
        .unwrap_or_else(|_| row.get::<Option<i64>, _>(column).map(|v| v as f64))
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ReadMode {
    #[default]
    Queued,
    Committed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum UserStateCommitPriority {
    Normal,
    Reading,
}

impl UserStateCommitPriority {
    pub fn merge(self, next: Self) -> Self {
        // Normal priority has a shorter debounce (1.5s) than reading progress (20s),
        // so normal wins when both occur inside the same transaction.
        match (self, next) {
            (Self::Normal, _) | (_, Self::Normal) => Self::Normal,
            (Self::Reading, Self::Reading) => Self::Reading,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkDirectoryUpdateDto {
    pub novel_id: i64,
    pub plugin_id: String,
    pub novel_path: String,
    pub directory: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fingerprint: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChapterDirectoryUpdateDto {
    pub chapter_id: i64,
    pub directory: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbMutationEffects {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub user_state_priority: Option<UserStateCommitPriority>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub user_state_ledger_changed: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub user_state_deferred_ready: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub user_state_deferred_novel_ids: Vec<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub content_sync_max_sequence: Option<i64>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub work_metadata_changed: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub cover_changed_novel_ids: Vec<i64>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub work_directories: Vec<WorkDirectoryUpdateDto>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub chapter_directories: Vec<ChapterDirectoryUpdateDto>,
}

impl DbMutationEffects {
    pub fn merge(&mut self, next: DbMutationEffects) {
        if let Some(priority) = next.user_state_priority {
            self.user_state_priority = Some(match self.user_state_priority {
                Some(existing) => existing.merge(priority),
                None => priority,
            });
        }
        self.user_state_ledger_changed |= next.user_state_ledger_changed;
        self.user_state_deferred_ready |= next.user_state_deferred_ready;
        for novel_id in next.user_state_deferred_novel_ids {
            if !self.user_state_deferred_novel_ids.contains(&novel_id) {
                self.user_state_deferred_novel_ids.push(novel_id);
            }
        }
        if let Some(seq) = next.content_sync_max_sequence {
            self.content_sync_max_sequence = Some(
                self.content_sync_max_sequence
                    .map_or(seq, |prev| prev.max(seq)),
            );
        }
        self.work_metadata_changed |= next.work_metadata_changed;
        for novel_id in next.cover_changed_novel_ids {
            if !self.cover_changed_novel_ids.contains(&novel_id) {
                self.cover_changed_novel_ids.push(novel_id);
            }
        }
        self.work_directories.extend(next.work_directories);
        self.chapter_directories.extend(next.chapter_directories);
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbMutationEnvelope<T> {
    pub value: T,
    pub effects: DbMutationEffects,
}
