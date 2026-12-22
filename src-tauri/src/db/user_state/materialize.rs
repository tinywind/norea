use std::collections::{HashMap, HashSet};
use std::path::Path;

use serde_json::Value as JsonValue;
use sqlx::{Row, SqliteConnection};

use crate::db::chapter_composition::{
    get_chapter_composition_in_tx, materialize_chapter_composition_in_tx,
    set_chapter_composition_in_tx, ChapterCompositionV1Dto,
};
use crate::db::tx::TxContext;

use super::core::{
    canonical_entity_in_tx, has_user_state_schema_in_tx, intent_from_row, non_empty_source_id,
    promote_private_work_identities_in_tx, resolve_category_alias_in_tx, IntentRow,
};
use super::stored_chapter::{has_composition_in_tx, resolve_stored_chapter_reference_in_tx};
use super::types::{
    fold_ascii, is_local_user_state_entity, merge_user_state_composition,
    parse_stored_chapter_path, parse_user_state_entity, parse_user_state_record,
    stored_chapter_number, user_state_entity_key, user_state_work_key, user_state_work_key_parts,
    ParsedUserStateRecord, UserStateApplyEffectsDto, UserStateChapterReferenceDto,
    UserStateEntityDto, UserStateResumeEffectDto, UserStateValueDto, UserStateWorkReferenceDto,
    USER_STATE_PRELINK_BASE_REVISION,
};

#[derive(Debug, Clone)]
pub struct DeferredUserStateError {
    pub reason: String,
    pub detail: String,
}

impl DeferredUserStateError {
    pub fn new(reason: impl Into<String>, detail: Option<String>) -> Self {
        let r = reason.into();
        let d = detail.unwrap_or_else(|| r.clone());
        Self {
            reason: r,
            detail: d,
        }
    }
}

#[derive(Debug)]
pub enum MaterializeError {
    Deferred(DeferredUserStateError),
    Fatal(String),
}

impl From<String> for MaterializeError {
    fn from(value: String) -> Self {
        Self::Fatal(value)
    }
}

#[derive(Debug, Clone)]
pub struct LocalWork {
    pub id: i64,
    pub plugin_id: String,
    pub source_novel_id: Option<String>,
    pub path: String,
}

pub async fn find_user_state_work_in_tx(
    conn: &mut SqliteConnection,
    work: &UserStateWorkReferenceDto,
) -> Result<Option<LocalWork>, MaterializeError> {
    let rows = match &work.source_novel_id {
        None => sqlx::query(
            "SELECT id, plugin_id, source_novel_id, path FROM novel \
             WHERE plugin_id = ?1 AND path = ?2",
        )
        .bind(&work.plugin_id)
        .bind(&work.novel_path)
        .fetch_all(&mut *conn)
        .await
        .map_err(|err| format!("db user state: lookup work by path: {err}"))?,
        Some(source_id) => sqlx::query(
            "SELECT id, plugin_id, source_novel_id, path FROM novel \
             WHERE plugin_id = ?1 AND lower(source_novel_id) = lower(?2)",
        )
        .bind(&work.plugin_id)
        .bind(source_id)
        .fetch_all(&mut *conn)
        .await
        .map_err(|err| format!("db user state: lookup work by id: {err}"))?,
    };
    if rows.len() > 1 {
        return Err(MaterializeError::Deferred(DeferredUserStateError::new(
            "ambiguous-work-identity",
            None,
        )));
    }
    Ok(rows.into_iter().next().map(|r| LocalWork {
        id: r.get("id"),
        plugin_id: r.get("plugin_id"),
        source_novel_id: non_empty_source_id(r.get("source_novel_id")),
        path: r.get("path"),
    }))
}

/// Composition entry ids by chapter path for the works one projection pass touches. Without it, every
/// composed chapter's record parses its work's whole composition again.
#[derive(Debug, Default)]
pub struct CompositionEntryCache(HashMap<i64, HashMap<String, Option<String>>>);

impl CompositionEntryCache {
    async fn entry_id_in_tx(
        &mut self,
        conn: &mut SqliteConnection,
        novel_id: i64,
        chapter_path: &str,
    ) -> Result<Option<String>, String> {
        if !self.0.contains_key(&novel_id) {
            let rows = sqlx::query(
                "SELECT json_extract(entry.value, '$.path') AS path, \
                        json_extract(entry.value, '$.id') AS id \
                 FROM novel_chapter_composition c, json_each(c.payload, '$.entries') entry \
                 WHERE c.novel_id = ?1",
            )
            .bind(novel_id)
            .fetch_all(&mut *conn)
            .await
            .map_err(|err| format!("db user state: load composition entries: {err}"))?;
            let mut entries: HashMap<String, Option<String>> = HashMap::with_capacity(rows.len());
            for row in rows {
                if let Some(path) = row.get::<Option<String>, _>("path") {
                    entries.entry(path).or_insert_with(|| row.get("id"));
                }
            }
            self.0.insert(novel_id, entries);
        }
        Ok(self.0[&novel_id].get(chapter_path).cloned().flatten())
    }

    fn forget(&mut self, novel_id: i64) {
        self.0.remove(&novel_id);
    }
}

async fn find_chapter_in_tx(
    root: Option<&Path>,
    conn: &mut SqliteConnection,
    novel_id: i64,
    chapter: &UserStateChapterReferenceDto,
    skipped_chapter_ids: &HashSet<i64>,
    composition_entries: Option<&mut CompositionEntryCache>,
) -> Result<i64, MaterializeError> {
    if parse_stored_chapter_path(&chapter.chapter_path).is_some() {
        let resolved = resolve_stored_chapter_reference_in_tx(
            root,
            conn,
            novel_id,
            chapter,
            skipped_chapter_ids,
        )
        .await?;
        return resolved.ok_or_else(|| {
            MaterializeError::Deferred(DeferredUserStateError::new(
                "stored-chapter-mismatch",
                None,
            ))
        });
    }
    if chapter.chapter_path.starts_with("norea-folder:")
        || chapter.chapter_path.starts_with("local-folder:")
    {
        return Err(MaterializeError::Deferred(DeferredUserStateError::new(
            "missing-chapter-identity",
            None,
        )));
    }
    let id: Option<i64> =
        sqlx::query_scalar("SELECT id FROM chapter WHERE novel_id = ?1 AND path = ?2")
            .bind(novel_id)
            .bind(&chapter.chapter_path)
            .fetch_optional(&mut *conn)
            .await
            .map_err(|err| format!("db user state: lookup chapter: {err}"))?;
    let Some(chapter_id) = id else {
        return Err(MaterializeError::Deferred(DeferredUserStateError::new(
            "missing-chapter",
            None,
        )));
    };
    if chapter.chapter_path.starts_with("norea-composed:")
        || chapter.chapter_path.starts_with("norea-source:")
    {
        let entry_id: Option<String> = match composition_entries {
            Some(cache) => {
                cache
                    .entry_id_in_tx(conn, novel_id, &chapter.chapter_path)
                    .await?
            }
            None => sqlx::query_scalar(
                "SELECT json_extract(entry.value, '$.id') \
                 FROM novel_chapter_composition c, json_each(c.payload, '$.entries') entry \
                 WHERE c.novel_id = ?1 AND json_extract(entry.value, '$.path') = ?2",
            )
            .bind(novel_id)
            .bind(&chapter.chapter_path)
            .fetch_optional(&mut *conn)
            .await
            .map_err(|err| format!("db user state: check chapter ownership: {err}"))?,
        };
        if chapter.composition_entry_id.is_none() || entry_id != chapter.composition_entry_id {
            return Err(MaterializeError::Deferred(DeferredUserStateError::new(
                "chapter-ownership-mismatch",
                None,
            )));
        }
    }
    Ok(chapter_id)
}

#[derive(Debug, Default)]
pub struct HeldPendingIntents {
    pub keys: HashSet<String>,
    pub stored_chapter_keys: HashSet<(&'static str, String, String)>,
}

async fn unique_chapter_path_by_number_in_tx(
    conn: &mut SqliteConnection,
    novel_id: i64,
    chapter_number: &str,
) -> Result<Option<String>, String> {
    let rows = sqlx::query(
        "SELECT path, chapter_number FROM chapter \
         WHERE novel_id = ?1 AND CAST(chapter_number AS REAL) = CAST(?2 AS REAL) \
         ORDER BY id LIMIT 3",
    )
    .bind(novel_id)
    .bind(chapter_number)
    .fetch_all(&mut *conn)
    .await
    .map_err(|err| format!("db user state: lookup chapter path by number: {err}"))?;
    let mut matched: Option<String> = None;
    for row in rows {
        let raw_num: Option<String> = row.get("chapter_number");
        if stored_chapter_number(raw_num.as_deref()).as_deref() != Some(chapter_number) {
            continue;
        }
        if matched.is_some() {
            return Ok(None);
        }
        matched = Some(row.get("path"));
    }
    Ok(matched)
}

async fn is_pending_explicit_intent_in_tx(
    conn: &mut SqliteConnection,
    namespace: &str,
    entity_key: &str,
) -> Result<bool, String> {
    let present: Option<i64> = sqlx::query_scalar(
        "SELECT 1 FROM user_state_intent i \
         JOIN user_state_progress p ON p.entity_key = i.entity_key AND p.namespace = ?1 \
         WHERE i.entity_key = ?2 AND i.seed = 0 AND p.base_revision <> ?3 \
           AND i.sequence > p.acknowledged_sequence",
    )
    .bind(namespace)
    .bind(entity_key)
    .bind(USER_STATE_PRELINK_BASE_REVISION)
    .fetch_optional(&mut *conn)
    .await
    .map_err(|err| format!("db user state: check pending record intent: {err}"))?;
    Ok(present.is_some())
}

impl HeldPendingIntents {
    pub async fn load_in_tx(
        conn: &mut SqliteConnection,
        namespace: &str,
    ) -> Result<Self, String> {
        let rows = sqlx::query(
            "SELECT i.entity_json FROM user_state_intent i \
             JOIN user_state_progress p ON p.entity_key = i.entity_key AND p.namespace = ?1 \
             WHERE i.seed = 0 AND p.base_revision <> ?2 AND i.sequence > p.acknowledged_sequence \
               AND COALESCE(json_extract(i.entity_json, '$.kind'), '') <> 'library' \
               AND COALESCE(json_extract(i.entity_json, '$.work.pluginId'), '') <> 'local'",
        )
        .bind(namespace)
        .bind(USER_STATE_PRELINK_BASE_REVISION)
        .fetch_all(&mut *conn)
        .await
        .map_err(|err| format!("db user state: load held intents: {err}"))?;

        if rows.is_empty() {
            return Ok(Self::default());
        }

        let mut held = Self::default();
        let mut work_by_path: HashMap<(String, String), Option<(i64, Option<String>)>> =
            HashMap::new();
        let mut work_by_id: HashMap<(String, String), Option<i64>> = HashMap::new();
        let mut composed_novels: HashMap<i64, bool> = HashMap::new();

        for row in rows {
            let entity_json: String = row.get("entity_json");
            let raw: JsonValue = serde_json::from_str(&entity_json)
                .map_err(|err| format!("db user state: parse held entity: {err}"))?;
            let ent = parse_user_state_entity(&raw)?;
            held.keys.insert(user_state_entity_key(&ent)?);
            let canon = canonical_entity_in_tx(conn, namespace, &ent).await?;
            held.keys.insert(user_state_entity_key(&canon)?);

            let Some(work) = canon.work() else {
                continue;
            };
            let mut work_keys = vec![user_state_work_key(work)];
            let novel_id = if let Some(ref sid) = work.source_novel_id {
                let cache_key = (work.plugin_id.clone(), fold_ascii(sid));
                if let Some(&cached) = work_by_id.get(&cache_key) {
                    cached
                } else {
                    let found_rows: Vec<i64> = sqlx::query_scalar(
                        "SELECT id FROM novel \
                         WHERE plugin_id = ?1 AND lower(source_novel_id) = lower(?2) LIMIT 2",
                    )
                    .bind(&work.plugin_id)
                    .bind(sid)
                    .fetch_all(&mut *conn)
                    .await
                    .map_err(|err| format!("db user state: lookup held work by id: {err}"))?;
                    let found = (found_rows.len() == 1).then_some(found_rows[0]);
                    work_by_id.insert(cache_key, found);
                    found
                }
            } else {
                let cache_key = (work.plugin_id.clone(), work.novel_path.clone());
                let resolved = if let Some(cached) = work_by_path.get(&cache_key) {
                    cached.clone()
                } else {
                    let found_rows = sqlx::query(
                        "SELECT id, source_novel_id FROM novel \
                         WHERE plugin_id = ?1 AND path = ?2 LIMIT 2",
                    )
                    .bind(&work.plugin_id)
                    .bind(&work.novel_path)
                    .fetch_all(&mut *conn)
                    .await
                    .map_err(|err| format!("db user state: lookup held work by path: {err}"))?;
                    let found = if found_rows.len() == 1 {
                        Some((
                            found_rows[0].get::<i64, _>("id"),
                            non_empty_source_id(found_rows[0].get("source_novel_id")),
                        ))
                    } else {
                        None
                    };
                    work_by_path.insert(cache_key, found.clone());
                    found
                };
                if let Some((nid, Some(ref upgraded_sid))) = resolved {
                    let mut upgraded_ent = canon.clone();
                    if let Some(target_work) = upgraded_ent.work_mut() {
                        target_work.source_novel_id = Some(upgraded_sid.clone());
                    }
                    held.keys.insert(user_state_entity_key(&upgraded_ent)?);
                    work_keys.push(user_state_work_key_parts(
                        &work.plugin_id,
                        Some(upgraded_sid),
                        &work.novel_path,
                    ));
                    Some(nid)
                } else {
                    resolved.map(|(nid, _)| nid)
                }
            };

            let (kind, chapter) = match &canon {
                UserStateEntityDto::Reading { chapter, .. } => ("reading", chapter),
                UserStateEntityDto::Bookmark { chapter, .. } => ("bookmark", chapter),
                _ => continue,
            };
            let is_composed = match novel_id {
                Some(nid) => {
                    if let Some(&cached) = composed_novels.get(&nid) {
                        cached
                    } else {
                        let comp = has_composition_in_tx(conn, nid).await?;
                        composed_novels.insert(nid, comp);
                        comp
                    }
                }
                None => false,
            };

            if let Some(raw_num) = chapter.chapter_path.strip_prefix("norea-folder:") {
                if let Some(num) = stored_chapter_number(Some(raw_num)) {
                    for wk in &work_keys {
                        held.stored_chapter_keys
                            .insert((kind, wk.clone(), num.clone()));
                    }
                    if let Some(nid) = novel_id.filter(|_| !is_composed) {
                        if let Some(actual_path) =
                            unique_chapter_path_by_number_in_tx(conn, nid, &num).await?
                        {
                            if actual_path != chapter.chapter_path {
                                for wk in &work_keys {
                                    let alias_key = serde_json::to_string(&(
                                        kind,
                                        wk.as_str(),
                                        actual_path.as_str(),
                                    ))
                                    .unwrap();
                                    held.keys.insert(alias_key);
                                }
                            }
                        }
                    }
                }
            } else if let Some(stored) = parse_stored_chapter_path(&chapter.chapter_path) {
                for wk in &work_keys {
                    held.stored_chapter_keys
                        .insert((kind, wk.clone(), stored.chapter_number.clone()));
                    let folder_key = serde_json::to_string(&(
                        kind,
                        wk.as_str(),
                        stored.folder_path.as_str(),
                    ))
                    .unwrap();
                    held.keys.insert(folder_key);
                }
                if let Some(nid) = novel_id.filter(|_| !is_composed) {
                    if let Some(actual_path) =
                        unique_chapter_path_by_number_in_tx(conn, nid, &stored.chapter_number)
                            .await?
                    {
                        for wk in &work_keys {
                            let alias_key =
                                serde_json::to_string(&(kind, wk.as_str(), actual_path.as_str()))
                                    .unwrap();
                            held.keys.insert(alias_key);
                        }
                    }
                }
            } else if !chapter.chapter_path.starts_with("norea-composed:")
                && !chapter.chapter_path.starts_with("norea-source:")
                && !chapter.chapter_path.starts_with("local-folder:")
            {
                if let Some(nid) = novel_id.filter(|_| !is_composed) {
                    let raw_num: Option<String> = sqlx::query_scalar(
                        "SELECT chapter_number FROM chapter WHERE novel_id = ?1 AND path = ?2",
                    )
                    .bind(nid)
                    .bind(&chapter.chapter_path)
                    .fetch_optional(&mut *conn)
                    .await
                    .map_err(|err| format!("db user state: lookup held chapter number: {err}"))?
                    .flatten();
                    if let Some(num) = stored_chapter_number(raw_num.as_deref()) {
                        for wk in &work_keys {
                            held.stored_chapter_keys
                                .insert((kind, wk.clone(), num.clone()));
                        }
                    }
                }
            }
        }

        Ok(held)
    }

    pub fn is_empty(&self) -> bool {
        self.keys.is_empty() && self.stored_chapter_keys.is_empty()
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn holds_header(
        &self,
        conn: &mut SqliteConnection,
        namespace: &str,
        entity_key: &str,
        kind: &str,
        plugin_id: Option<&str>,
        source_novel_id: Option<&str>,
        novel_path: Option<&str>,
        category_id: Option<&str>,
        chapter_path: Option<&str>,
        alias_cache: &mut HashMap<String, String>,
    ) -> Result<bool, String> {
        if self.is_empty() {
            return Ok(false);
        }
        if self.keys.contains(entity_key) {
            return Ok(true);
        }
        if let Some(cat_id) = category_id {
            let canon_cat_id = if let Some(cached) = alias_cache.get(cat_id) {
                cached.clone()
            } else {
                let resolved = resolve_category_alias_in_tx(conn, namespace, cat_id).await?;
                alias_cache.insert(cat_id.to_string(), resolved.clone());
                resolved
            };
            let canon_key = if kind == "category" {
                user_state_entity_key(&UserStateEntityDto::Category {
                    category_id: canon_cat_id,
                })?
            } else if kind == "membership" {
                if let Some(pid) = plugin_id {
                    let work_ref = UserStateWorkReferenceDto {
                        plugin_id: pid.to_string(),
                        source_novel_id: source_novel_id.map(str::to_string),
                        novel_path: novel_path.unwrap_or("").to_string(),
                        name: String::new(),
                    };
                    user_state_entity_key(&UserStateEntityDto::Membership {
                        work: work_ref,
                        category_id: canon_cat_id,
                    })?
                } else {
                    entity_key.to_string()
                }
            } else {
                entity_key.to_string()
            };
            if self.keys.contains(&canon_key) {
                return Ok(true);
            }
        }
        if matches!(kind, "reading" | "bookmark") {
            if let (Some(pid), Some(ch_path)) = (plugin_id, chapter_path) {
                if let Some(stored) = parse_stored_chapter_path(ch_path) {
                    let work_key =
                        user_state_work_key_parts(pid, source_novel_id, novel_path.unwrap_or(""));
                    if self.stored_chapter_keys.contains(&(
                        if kind == "reading" {
                            "reading"
                        } else {
                            "bookmark"
                        },
                        work_key.clone(),
                        stored.chapter_number,
                    )) {
                        return Ok(true);
                    }
                    let folder_key =
                        serde_json::to_string(&(kind, work_key.as_str(), stored.folder_path.as_str()))
                            .unwrap();
                    if self.keys.contains(&folder_key) {
                        return Ok(true);
                    }
                }
            }
        }
        Ok(false)
    }
}

pub async fn find_pending_intent_keys_for_record_in_tx(
    conn: &mut SqliteConnection,
    namespace: &str,
    record: &ParsedUserStateRecord,
) -> Result<Vec<String>, String> {
    let key = user_state_entity_key(&record.entity)?;
    let mut matched: Vec<String> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    let mut push_key = |candidate: String| {
        if seen.insert(candidate.clone()) {
            matched.push(candidate);
        }
    };

    if is_pending_explicit_intent_in_tx(conn, namespace, &key).await? {
        push_key(key.clone());
    }

    if record.entity.category_id().is_some() {
        let kind = record.entity.kind();
        let rows = sqlx::query(
            "SELECT i.sequence, i.entity_key, i.entity_json, i.value_json, i.seed \
             FROM user_state_intent i \
             JOIN user_state_progress p ON p.entity_key = i.entity_key AND p.namespace = ?1 \
             WHERE i.seed = 0 AND p.base_revision <> ?3 AND i.sequence > p.acknowledged_sequence \
               AND json_extract(i.entity_json, '$.kind') = ?2",
        )
        .bind(namespace)
        .bind(kind)
        .bind(USER_STATE_PRELINK_BASE_REVISION)
        .fetch_all(&mut *conn)
        .await
        .map_err(|err| format!("db user state: check aliased pending intents: {err}"))?;
        for r in rows {
            let intent_row = IntentRow {
                sequence: r.get("sequence"),
                entity_key: r.get("entity_key"),
                entity_json: r.get("entity_json"),
                value_json: r.get("value_json"),
                seed: r.get("seed"),
            };
            let (ent, _) = intent_from_row(&intent_row)?;
            let canonical = canonical_entity_in_tx(conn, namespace, &ent).await?;
            if user_state_entity_key(&canonical)? == key {
                push_key(intent_row.entity_key);
            }
        }
    }

    if let (Some(work), Some(chapter)) = (record.entity.work(), record.entity.chapter()) {
        let kind = record.entity.kind();
        let work_key = user_state_work_key(work);
        let local_work = match find_user_state_work_in_tx(conn, work).await {
            Ok(found) => found,
            Err(MaterializeError::Deferred(_)) => None,
            Err(MaterializeError::Fatal(err)) => return Err(err),
        };
        if let Some(stored) = parse_stored_chapter_path(&chapter.chapter_path) {
            let folder_key =
                serde_json::to_string(&(kind, work_key.as_str(), stored.folder_path.as_str()))
                    .unwrap();
            if is_pending_explicit_intent_in_tx(conn, namespace, &folder_key).await? {
                push_key(folder_key);
            }
            if let Some(local) = local_work {
                if !has_composition_in_tx(conn, local.id).await? {
                    if let Some(actual_path) =
                        unique_chapter_path_by_number_in_tx(conn, local.id, &stored.chapter_number)
                            .await?
                    {
                        if actual_path != stored.folder_path {
                            let actual_key = serde_json::to_string(&(
                                kind,
                                work_key.as_str(),
                                actual_path.as_str(),
                            ))
                            .unwrap();
                            if is_pending_explicit_intent_in_tx(conn, namespace, &actual_key)
                                .await?
                            {
                                push_key(actual_key);
                            }
                        }
                    }
                }
            }
        } else if !chapter.chapter_path.starts_with("norea-composed:")
            && !chapter.chapter_path.starts_with("norea-source:")
            && !chapter.chapter_path.starts_with("local-folder:")
        {
            if let Some(local) = local_work {
                if !has_composition_in_tx(conn, local.id).await? {
                    let raw_num: Option<String> = sqlx::query_scalar(
                        "SELECT chapter_number FROM chapter WHERE novel_id = ?1 AND path = ?2",
                    )
                    .bind(local.id)
                    .bind(&chapter.chapter_path)
                    .fetch_optional(&mut *conn)
                    .await
                    .map_err(|err| format!("db user state: lookup pending chapter number: {err}"))?
                    .flatten();
                    if let Some(num) = stored_chapter_number(raw_num.as_deref()) {
                        let folder_path = format!("norea-folder:{num}");
                        if folder_path != chapter.chapter_path {
                            let folder_key = serde_json::to_string(&(
                                kind,
                                work_key.as_str(),
                                folder_path.as_str(),
                            ))
                            .unwrap();
                            if is_pending_explicit_intent_in_tx(conn, namespace, &folder_key)
                                .await?
                            {
                                push_key(folder_key);
                            }
                        }
                    }
                }
            }
        }
    }

    Ok(matched)
}

pub async fn has_pending_user_state_for_record_in_tx(
    conn: &mut SqliteConnection,
    namespace: &str,
    record: &ParsedUserStateRecord,
) -> Result<bool, String> {
    Ok(!find_pending_intent_keys_for_record_in_tx(conn, namespace, record)
        .await?
        .is_empty())
}

async fn is_superseded_chapter_record_in_tx(
    conn: &mut SqliteConnection,
    namespace: &str,
    kind: &str,
    work: &UserStateWorkReferenceDto,
    chapter_id: i64,
    record_chapter_path: &str,
    record_revision: i64,
) -> Result<bool, String> {
    if namespace.is_empty() {
        return Ok(false);
    }
    let row = sqlx::query("SELECT novel_id, path, chapter_number FROM chapter WHERE id = ?1")
        .bind(chapter_id)
        .fetch_optional(&mut *conn)
        .await
        .map_err(|err| format!("db user state: load chapter for superseded check: {err}"))?;
    let Some(row) = row else {
        return Ok(false);
    };
    let novel_id: i64 = row.get("novel_id");
    let actual_path: String = row.get("path");
    let chapter_number: Option<String> = row.get("chapter_number");
    let work_key = user_state_work_key(work);

    if parse_stored_chapter_path(record_chapter_path).is_some() {
        if actual_path != record_chapter_path {
            let actual_key =
                serde_json::to_string(&(kind, work_key.as_str(), actual_path.as_str())).unwrap();
            let newer: Option<i64> = sqlx::query_scalar(
                "SELECT 1 FROM user_state_record \
                 WHERE namespace = ?1 AND entity_key = ?2 AND revision > ?3 LIMIT 1",
            )
            .bind(namespace)
            .bind(&actual_key)
            .bind(record_revision)
            .fetch_optional(&mut *conn)
            .await
            .map_err(|err| format!("db user state: check newer canonical chapter record: {err}"))?;
            if newer.is_some() {
                return Ok(true);
            }
        }
        return Ok(false);
    }

    if record_chapter_path.starts_with("norea-composed:")
        || record_chapter_path.starts_with("norea-source:")
        || record_chapter_path.starts_with("local-folder:")
        || has_composition_in_tx(conn, novel_id).await?
    {
        return Ok(false);
    }

    let Some(num) = stored_chapter_number(chapter_number.as_deref()) else {
        return Ok(false);
    };
    let encoded_wk = serde_json::to_string(&work_key).unwrap();
    let lower = format!(r#"["{kind}",{encoded_wk},"norea-stored:"#);
    let upper = format!(r#"["{kind}",{encoded_wk},"norea-stored;"#);
    let stored_paths: Vec<Option<String>> = sqlx::query_scalar(
        "SELECT json_extract(payload, '$.entity.chapter.chapterPath') \
         FROM user_state_record \
         WHERE namespace = ?1 AND entity_key >= ?2 AND entity_key < ?3 AND revision > ?4",
    )
    .bind(namespace)
    .bind(&lower)
    .bind(&upper)
    .bind(record_revision)
    .fetch_all(&mut *conn)
    .await
    .map_err(|err| format!("db user state: check newer stored chapter record: {err}"))?;
    for ch_path in stored_paths.into_iter().flatten() {
        if parse_stored_chapter_path(&ch_path).is_some_and(|parsed| parsed.chapter_number == num) {
            return Ok(true);
        }
    }
    Ok(false)
}

async fn category_local_id_in_tx(
    conn: &mut SqliteConnection,
    namespace: &str,
    category_id: &str,
) -> Result<Option<i64>, MaterializeError> {
    let canonical = resolve_category_alias_in_tx(conn, namespace, category_id).await?;
    let owners: Vec<i64> = sqlx::query_scalar(
        "WITH RECURSIVE owners(category_id) AS ( \
           SELECT ?2 \
           UNION \
           SELECT a.alias_id FROM user_state_alias a \
           JOIN owners o ON a.canonical_id = o.category_id WHERE a.namespace = ?1 \
         ) \
         SELECT DISTINCT m.local_id FROM user_state_category m \
         JOIN owners o ON o.category_id = m.category_id \
         JOIN category c ON c.id = m.local_id",
    )
    .bind(namespace)
    .bind(&canonical)
    .fetch_all(&mut *conn)
    .await
    .map_err(|err| format!("db user state: resolve category local owner: {err}"))?;
    if owners.len() > 1 {
        return Err(MaterializeError::Deferred(DeferredUserStateError::new(
            "ambiguous-category-identity",
            None,
        )));
    }
    let local_id = owners.first().copied();
    if let Some(id) = local_id {
        sqlx::query(
            "INSERT INTO user_state_category(category_id, local_id) VALUES (?1, ?2) \
             ON CONFLICT(category_id) DO UPDATE SET local_id = excluded.local_id WHERE local_id IS NULL",
        )
        .bind(&canonical)
        .bind(id)
        .execute(&mut *conn)
        .await
        .map_err(|err| format!("db user state: cache category owner: {err}"))?;
    }
    Ok(local_id)
}

pub async fn apply_shared_composition_in_tx(
    root: Option<&Path>,
    conn: &mut SqliteConnection,
    novel_id: i64,
    shared: &ChapterCompositionV1Dto,
    namespace: &str,
    skipped_chapter_ids: &HashSet<i64>,
) -> Result<UserStateApplyEffectsDto, MaterializeError> {
    let current = get_chapter_composition_in_tx(conn, novel_id).await?;
    let work_row =
        sqlx::query("SELECT plugin_id, source_novel_id FROM novel WHERE id = ?1")
            .bind(novel_id)
            .fetch_optional(&mut *conn)
            .await
            .map_err(|err| format!("db user state: load composition work: {err}"))?;
    let Some(r) = work_row else {
        return Err(MaterializeError::Deferred(DeferredUserStateError::new(
            "missing-work-identity",
            None,
        )));
    };
    let plugin_id: String = r.get("plugin_id");
    let source_novel_id = non_empty_source_id(r.get("source_novel_id"));
    let Some(source_novel_id) = source_novel_id else {
        return Err(MaterializeError::Deferred(DeferredUserStateError::new(
            "missing-work-identity",
            None,
        )));
    };
    let composition = merge_user_state_composition(
        shared,
        current.as_ref(),
        &plugin_id,
        &source_novel_id,
    )?;
    materialize_chapter_composition_in_tx(root, conn, novel_id, &composition, &[]).await?;
    set_chapter_composition_in_tx(conn, novel_id, Some(&composition)).await?;
    reapply_composed_chapter_user_state_in_tx(
        root,
        conn,
        namespace,
        &plugin_id,
        &source_novel_id,
        skipped_chapter_ids,
    )
    .await
}

async fn reapply_composed_chapter_user_state_in_tx(
    root: Option<&Path>,
    conn: &mut SqliteConnection,
    namespace: &str,
    plugin_id: &str,
    source_novel_id: &str,
    skipped_chapter_ids: &HashSet<i64>,
) -> Result<UserStateApplyEffectsDto, MaterializeError> {
    let mut effects = UserStateApplyEffectsDto::default();
    let records: Vec<String> = sqlx::query_scalar(
        "SELECT payload FROM user_state_record WHERE namespace = ?1 \
         AND json_extract(payload, '$.entity.work.pluginId') = ?2 \
         AND lower(json_extract(payload, '$.entity.work.sourceNovelId')) = lower(?3) \
         AND json_extract(payload, '$.entity.kind') IN ('reading', 'bookmark', 'resume') \
         ORDER BY revision",
    )
    .bind(namespace)
    .bind(plugin_id)
    .bind(source_novel_id)
    .fetch_all(&mut *conn)
    .await
    .map_err(|err| format!("db user state: load composed work records: {err}"))?;

    let mut ordered_keys: Vec<String> = Vec::new();
    let mut effective: HashMap<String, (ParsedUserStateRecord, bool)> = HashMap::new();
    for payload in records {
        let raw: JsonValue = serde_json::from_str(&payload)
            .map_err(|err| format!("db user state: parse stored record: {err}"))?;
        let record = parse_user_state_record(&raw)?;
        let key = user_state_entity_key(&record.entity)?;
        if !effective.contains_key(&key) {
            ordered_keys.push(key.clone());
        }
        effective.insert(key, (record, false));
    }

    let intent_rows = sqlx::query(
        "SELECT i.sequence, i.entity_key, i.entity_json, i.value_json, i.seed \
         FROM user_state_intent i \
         JOIN user_state_progress p ON p.entity_key = i.entity_key AND p.namespace = ?1 \
         WHERE i.seed = 0 AND i.sequence > p.acknowledged_sequence \
           AND json_extract(i.entity_json, '$.work.pluginId') = ?2 \
           AND lower(json_extract(i.entity_json, '$.work.sourceNovelId')) = lower(?3) \
           AND json_extract(i.entity_json, '$.kind') IN ('reading', 'bookmark', 'resume')",
    )
    .bind(namespace)
    .bind(plugin_id)
    .bind(source_novel_id)
    .fetch_all(&mut *conn)
    .await
    .map_err(|err| format!("db user state: load composed work pending intents: {err}"))?;
    for r in intent_rows {
        let intent_row = IntentRow {
            sequence: r.get("sequence"),
            entity_key: r.get("entity_key"),
            entity_json: r.get("entity_json"),
            value_json: r.get("value_json"),
            seed: r.get("seed"),
        };
        let (entity, value) = intent_from_row(&intent_row)?;
        let key = intent_row.entity_key;
        if !effective.contains_key(&key) {
            ordered_keys.push(key.clone());
        }
        effective.insert(
            key,
            (
                ParsedUserStateRecord {
                    entity,
                    value,
                    revision: 1,
                    operation_id: "local-pending".to_string(),
                    updated_at: 0,
                    device_id: "local".to_string(),
                    device_name: String::new(),
                },
                true,
            ),
        );
    }

    // The composition is fixed while its chapter records are replayed.
    let mut composition_entries = CompositionEntryCache::default();
    for key in ordered_keys {
        let (record, is_local) = effective.remove(&key).unwrap();
        match materialize_user_state_record_with_options_in_tx(
            root,
            conn,
            namespace,
            &record,
            skipped_chapter_ids,
            false,
            Some(&mut composition_entries),
        )
        .await
        {
            Ok((next, _)) => {
                effects.resumes.extend(next.resumes);
                effects.has_finished_reading |= next.has_finished_reading;
                if !is_local {
                    sqlx::query(
                        "UPDATE user_state_record SET applied_revision = revision, \
                         deferred_reason = NULL, deferred_detail = NULL \
                         WHERE namespace = ?1 AND entity_key = ?2",
                    )
                    .bind(namespace)
                    .bind(&key)
                    .execute(&mut *conn)
                    .await
                    .map_err(|err| format!("db user state: mark composed record applied: {err}"))?;
                }
            }
            Err(MaterializeError::Deferred(deferred)) => {
                sqlx::query(
                    "UPDATE user_state_record SET applied_revision = 0, \
                     deferred_reason = ?3, deferred_detail = ?4 \
                     WHERE namespace = ?1 AND entity_key = ?2",
                )
                .bind(namespace)
                .bind(&key)
                .bind(&deferred.reason)
                .bind(&deferred.detail)
                .execute(&mut *conn)
                .await
                .map_err(|err| format!("db user state: mark composed record deferred: {err}"))?;
            }
            Err(MaterializeError::Fatal(err)) => return Err(MaterializeError::Fatal(err)),
        }
    }
    Ok(effects)
}

pub fn materialize_user_state_record_in_tx<'a>(
    root: Option<&'a Path>,
    conn: &'a mut SqliteConnection,
    namespace: &'a str,
    record: &'a ParsedUserStateRecord,
    skipped_chapter_ids: &'a HashSet<i64>,
) -> std::pin::Pin<
    Box<dyn std::future::Future<Output = Result<UserStateApplyEffectsDto, MaterializeError>> + Send + 'a>,
> {
    Box::pin(async move {
        materialize_user_state_record_with_options_in_tx(
            root,
            conn,
            namespace,
            record,
            skipped_chapter_ids,
            false,
            None,
        )
        .await
        .map(|(effects, _)| effects)
    })
}

pub fn materialize_user_state_record_with_options_in_tx<'a>(
    root: Option<&'a Path>,
    conn: &'a mut SqliteConnection,
    namespace: &'a str,
    record: &'a ParsedUserStateRecord,
    skipped_chapter_ids: &'a HashSet<i64>,
    defer_last_read_at: bool,
    mut composition_entries: Option<&'a mut CompositionEntryCache>,
) -> std::pin::Pin<
    Box<
        dyn std::future::Future<
                Output = Result<(UserStateApplyEffectsDto, Option<i64>), MaterializeError>,
            > + Send
            + 'a,
    >,
> {
    Box::pin(async move {
        let mut effects = UserStateApplyEffectsDto::default();
        if is_local_user_state_entity(&record.entity, Some(&record.value)) {
            return Ok((effects, None));
        }
        if let UserStateEntityDto::Category {
            category_id: raw_cat_id,
        } = &record.entity
        {
            let UserStateValueDto::Category(cat_val) = &record.value else {
                return Ok((effects, None));
            };
            let name = cat_val.name.as_str();
            let sort = cat_val.sort;
            let deleted = cat_val.deleted;
            let category_id = resolve_category_alias_in_tx(conn, namespace, raw_cat_id).await?;
            let mapped_id = category_local_id_in_tx(conn, namespace, &category_id).await?;
            if deleted {
                if let Some(id) = mapped_id {
                    sqlx::query("DELETE FROM category WHERE id = ?1 AND is_system = 0")
                        .bind(id)
                        .execute(&mut *conn)
                        .await
                        .map_err(|err| format!("db user state: delete category: {err}"))?;
                }
                sqlx::query(
                    "INSERT INTO user_state_category(category_id) VALUES (?1) ON CONFLICT(category_id) DO NOTHING",
                )
                .bind(&category_id)
                .execute(&mut *conn)
                .await
                .map_err(|err| format!("db user state: tombstone category mapping: {err}"))?;
                return Ok((effects, None));
            }
            let collision_id: Option<i64> =
                sqlx::query_scalar("SELECT id FROM category WHERE name = ?1")
                    .bind(name)
                    .fetch_optional(&mut *conn)
                    .await
                    .map_err(|err| format!("db user state: check category collision: {err}"))?;
            if let Some(col_id) = collision_id {
                if Some(col_id) != mapped_id {
                    let baseline: Option<String> = sqlx::query_scalar(
                        "SELECT m.category_id FROM user_state_category m \
                         JOIN user_state_intent i ON json_extract(i.entity_json, '$.kind') = 'category' \
                           AND json_extract(i.entity_json, '$.categoryId') = m.category_id \
                         JOIN user_state_progress p ON p.entity_key = i.entity_key AND p.namespace = ?2 \
                         WHERE m.local_id = ?1 AND m.category_id LIKE 'legacy-%' \
                           AND i.seed = 1 AND i.sequence > p.acknowledged_sequence",
                    )
                    .bind(col_id)
                    .bind(namespace)
                    .fetch_optional(&mut *conn)
                    .await
                    .map_err(|err| format!("db user state: check legacy category baseline: {err}"))?;
                    if mapped_id.is_none() && baseline.is_some() {
                        sqlx::query(
                            "INSERT INTO user_state_category(category_id, local_id) VALUES (?1, ?2) \
                             ON CONFLICT(category_id) DO UPDATE SET local_id = excluded.local_id",
                        )
                        .bind(&category_id)
                        .bind(col_id)
                        .execute(&mut *conn)
                        .await
                        .map_err(|err| format!("db user state: adopt baseline category: {err}"))?;
                        sqlx::query("UPDATE category SET sort = ?2 WHERE id = ?1")
                            .bind(col_id)
                            .bind(sort)
                            .execute(&mut *conn)
                            .await
                            .map_err(|err| format!("db user state: update baseline sort: {err}"))?;
                        return Ok((effects, None));
                    }
                    return Err(MaterializeError::Deferred(DeferredUserStateError::new(
                        "category-name-conflict",
                        Some(name.to_string()),
                    )));
                }
            }
            if let Some(id) = mapped_id {
                sqlx::query("UPDATE category SET name = ?2, sort = ?3 WHERE id = ?1 AND is_system = 0")
                    .bind(id)
                    .bind(name)
                    .bind(sort)
                    .execute(&mut *conn)
                    .await
                    .map_err(|err| format!("db user state: update category: {err}"))?;
            } else {
                let inserted =
                    sqlx::query("INSERT INTO category(name, sort, is_system) VALUES (?1, ?2, 0)")
                        .bind(name)
                        .bind(sort)
                        .execute(&mut *conn)
                        .await
                        .map_err(|err| format!("db user state: insert category: {err}"))?;
                sqlx::query(
                    "INSERT INTO user_state_category(category_id, local_id) VALUES (?1, ?2) \
                     ON CONFLICT(category_id) DO UPDATE SET local_id = excluded.local_id",
                )
                .bind(&category_id)
                .bind(inserted.last_insert_rowid())
                .execute(&mut *conn)
                .await
                .map_err(|err| format!("db user state: map inserted category: {err}"))?;
            }
            return Ok((effects, None));
        }

        let Some(work_ref) = record.entity.work() else {
            return Ok((effects, None));
        };
        let Some(work) = find_user_state_work_in_tx(conn, work_ref).await? else {
            return Err(MaterializeError::Deferred(DeferredUserStateError::new(
                "missing-work",
                None,
            )));
        };

        match (&record.entity, &record.value) {
            (UserStateEntityDto::Library { .. }, _) => {
                // Library membership is strictly device-local; historical remote library records
                // must never add or remove works on this device.
            }
            (
                UserStateEntityDto::Membership {
                    category_id: raw_cat_id,
                    ..
                },
                UserStateValueDto::Membership(membership_val),
            ) => {
                let included = membership_val.included;
                let category_id =
                    resolve_category_alias_in_tx(conn, namespace, raw_cat_id).await?;
                let category_local_id =
                    category_local_id_in_tx(conn, namespace, &category_id).await?;
                let cat_key = user_state_entity_key(&UserStateEntityDto::Category {
                    category_id: category_id.clone(),
                })?;
                let cat_state = sqlx::query(
                    "SELECT payload, deletion_revision FROM user_state_record \
                     WHERE namespace = ?1 AND entity_key = ?2",
                )
                .bind(namespace)
                .bind(&cat_key)
                .fetch_optional(&mut *conn)
                .await
                .map_err(|err| format!("db user state: check category state: {err}"))?;
                if let Some(ref st) = cat_state {
                    let payload: String = st.get("payload");
                    let del_rev: i64 = st.get("deletion_revision");
                    let raw_cat_rec: JsonValue = serde_json::from_str(&payload)
                        .map_err(|err| format!("db user state: parse category state: {err}"))?;
                    let cat_rec = parse_user_state_record(&raw_cat_rec)?;
                    let deleted = matches!(
                        cat_rec.value,
                        UserStateValueDto::Category(ref v) if v.deleted
                    );
                    if included && (deleted || del_rev >= record.revision) {
                        return Err(MaterializeError::Deferred(DeferredUserStateError::new(
                            "category-deleted",
                            None,
                        )));
                    }
                }
                let Some(local_cat_id) = category_local_id else {
                    if !included {
                        return Ok((effects, None));
                    }
                    return Err(MaterializeError::Deferred(DeferredUserStateError::new(
                        "category-missing",
                        None,
                    )));
                };
                if included {
                    sqlx::query(
                        "INSERT OR IGNORE INTO novel_category(novel_id, category_id) VALUES (?1, ?2)",
                    )
                    .bind(work.id)
                    .bind(local_cat_id)
                    .execute(&mut *conn)
                    .await
                    .map_err(|err| format!("db user state: insert membership: {err}"))?;
                } else {
                    sqlx::query(
                        "DELETE FROM novel_category WHERE novel_id = ?1 AND category_id = ?2",
                    )
                    .bind(work.id)
                    .bind(local_cat_id)
                    .execute(&mut *conn)
                    .await
                    .map_err(|err| format!("db user state: delete membership: {err}"))?;
                }
            }
            (UserStateEntityDto::Reading { chapter, .. }, UserStateValueDto::Reading(reading_val)) => {
                let chapter_id = find_chapter_in_tx(
                    root,
                    conn,
                    work.id,
                    chapter,
                    skipped_chapter_ids,
                    composition_entries.as_deref_mut(),
                )
                .await?;
                if record.operation_id != "local-pending"
                    && is_superseded_chapter_record_in_tx(
                        conn,
                        namespace,
                        "reading",
                        work_ref,
                        chapter_id,
                        &chapter.chapter_path,
                        record.revision,
                    )
                    .await?
                {
                    return Ok((effects, None));
                }
                let progress = reading_val.progress;
                let read_at = reading_val.read_at;
                sqlx::query("UPDATE chapter SET progress = ?2, read_at = ?3 WHERE id = ?1")
                    .bind(chapter_id)
                    .bind(progress)
                    .bind(read_at)
                    .execute(&mut *conn)
                    .await
                    .map_err(|err| format!("db user state: project reading: {err}"))?;
                if progress >= 100.0 {
                    effects.has_finished_reading = true;
                }
                if defer_last_read_at {
                    return Ok((effects, Some(work.id)));
                }
                sqlx::query(
                    "UPDATE novel SET last_read_at = (SELECT MAX(read_at) FROM chapter WHERE novel_id = ?1) \
                     WHERE id = ?1",
                )
                .bind(work.id)
                .execute(&mut *conn)
                .await
                .map_err(|err| format!("db user state: update novel last_read_at: {err}"))?;
            }
            (
                UserStateEntityDto::Bookmark { chapter, .. },
                UserStateValueDto::Bookmark(bookmark_val),
            ) => {
                let chapter_id = find_chapter_in_tx(
                    root,
                    conn,
                    work.id,
                    chapter,
                    skipped_chapter_ids,
                    composition_entries.as_deref_mut(),
                )
                .await?;
                if record.operation_id != "local-pending"
                    && is_superseded_chapter_record_in_tx(
                        conn,
                        namespace,
                        "bookmark",
                        work_ref,
                        chapter_id,
                        &chapter.chapter_path,
                        record.revision,
                    )
                    .await?
                {
                    return Ok((effects, None));
                }
                sqlx::query("UPDATE chapter SET bookmark = ?2 WHERE id = ?1")
                    .bind(chapter_id)
                    .bind(if bookmark_val.bookmarked { 1_i64 } else { 0_i64 })
                    .execute(&mut *conn)
                    .await
                    .map_err(|err| format!("db user state: project bookmark: {err}"))?;
            }
            (UserStateEntityDto::Resume { .. }, UserStateValueDto::Resume(resume_val)) => {
                let chapter_id = match &resume_val.chapter {
                    Some(ch_ref) => Some(
                        find_chapter_in_tx(
                            root,
                            conn,
                            work.id,
                            ch_ref,
                            skipped_chapter_ids,
                            composition_entries.as_deref_mut(),
                        )
                        .await?,
                    ),
                    None => None,
                };
                effects.resumes.push(UserStateResumeEffectDto {
                    novel_id: work.id,
                    chapter_id,
                    anchor: resume_val.anchor.clone(),
                    opened_at: resume_val.opened_at,
                });
            }
            (
                UserStateEntityDto::Composition { .. },
                UserStateValueDto::Composition(comp_val),
            ) => {
                if let Some(cache) = composition_entries.as_deref_mut() {
                    cache.forget(work.id);
                }
                let next = apply_shared_composition_in_tx(
                    root,
                    conn,
                    work.id,
                    &comp_val.composition,
                    namespace,
                    skipped_chapter_ids,
                )
                .await?;
                effects.resumes.extend(next.resumes);
                effects.has_finished_reading |= next.has_finished_reading;
            }
            _ => {}
        }
        Ok((effects, None))
    })
}

pub async fn refresh_unattempted_user_state_identities_in_tx(
    conn: &mut SqliteConnection,
    novel_id: Option<i64>,
) -> Result<(), String> {
    promote_private_work_identities_in_tx(conn).await?;
    let rows = match novel_id {
        None => sqlx::query(
            "SELECT sequence, entity_key, entity_json, value_json, seed \
             FROM user_state_intent \
             WHERE json_type(entity_json, '$.work') = 'object' \
               AND json_extract(entity_json, '$.work.sourceNovelId') IS NULL",
        )
        .fetch_all(&mut *conn)
        .await
        .map_err(|err| format!("db user state: load unattempted intents: {err}"))?,
        Some(id) => sqlx::query(
            "SELECT sequence, entity_key, entity_json, value_json, seed \
             FROM user_state_intent \
             WHERE json_type(entity_json, '$.work') = 'object' \
               AND json_extract(entity_json, '$.work.sourceNovelId') IS NULL \
               AND json_extract(entity_json, '$.work.pluginId') = (SELECT plugin_id FROM novel WHERE id = ?1) \
               AND json_extract(entity_json, '$.work.novelPath') = (SELECT path FROM novel WHERE id = ?1)",
        )
        .bind(id)
        .fetch_all(&mut *conn)
        .await
        .map_err(|err| format!("db user state: load novel unattempted intents: {err}"))?,
    };

    let mut works: HashMap<(String, String), Option<(Option<String>, String)>> = HashMap::new();
    for r in rows {
        let intent_row = IntentRow {
            sequence: r.get("sequence"),
            entity_key: r.get("entity_key"),
            entity_json: r.get("entity_json"),
            value_json: r.get("value_json"),
            seed: r.get("seed"),
        };
        let (mut entity, _) = intent_from_row(&intent_row)?;
        let Some(work_ref) = entity.work().cloned() else {
            continue;
        };
        let cache_key = (work_ref.plugin_id.clone(), work_ref.novel_path.clone());
        let resolved = if let Some(cached) = works.get(&cache_key) {
            cached.clone()
        } else {
            let found = sqlx::query(
                "SELECT source_novel_id, name FROM novel WHERE plugin_id = ?1 AND path = ?2",
            )
            .bind(&work_ref.plugin_id)
            .bind(&work_ref.novel_path)
            .fetch_optional(&mut *conn)
            .await
            .map_err(|err| format!("db user state: lookup upgraded work: {err}"))?
            .map(|row| {
                (
                    non_empty_source_id(row.get("source_novel_id")),
                    row.get::<String, _>("name"),
                )
            });
            works.insert(cache_key, found.clone());
            found
        };
        let Some((Some(source_novel_id), name)) = resolved else {
            continue;
        };
        let has_attempt: Option<i64> = sqlx::query_scalar(
            "SELECT 1 FROM user_state_operation WHERE entity_key = ?1 \
             UNION ALL \
             SELECT 1 FROM user_state_progress WHERE entity_key = ?1 AND acknowledged_sequence > 0 \
             LIMIT 1",
        )
        .bind(&intent_row.entity_key)
        .fetch_optional(&mut *conn)
        .await
        .map_err(|err| format!("db user state: check intent attempt: {err}"))?;
        if has_attempt.is_some() {
            continue;
        }
        if let Some(work_mut) = entity.work_mut() {
            work_mut.source_novel_id = Some(source_novel_id);
            work_mut.name = name;
        }
        let next_key = user_state_entity_key(&entity)?;
        let next_entity_json = serde_json::to_string(&entity)
            .map_err(|err| format!("db user state: serialize upgraded intent: {err}"))?;

        sqlx::query("DELETE FROM user_state_intent WHERE entity_key = ?1")
            .bind(&intent_row.entity_key)
            .execute(&mut *conn)
            .await
            .map_err(|err| format!("db user state: delete old unattempted intent: {err}"))?;
        sqlx::query(
            "INSERT INTO user_state_intent(sequence, entity_key, entity_json, value_json, seed) \
             VALUES (?1, ?2, ?3, ?4, ?5) \
             ON CONFLICT(entity_key) DO UPDATE SET \
               sequence = excluded.sequence, entity_json = excluded.entity_json, \
               value_json = excluded.value_json, seed = excluded.seed \
             WHERE excluded.sequence > sequence",
        )
        .bind(intent_row.sequence)
        .bind(&next_key)
        .bind(&next_entity_json)
        .bind(&intent_row.value_json)
        .bind(intent_row.seed)
        .execute(&mut *conn)
        .await
        .map_err(|err| format!("db user state: insert upgraded intent: {err}"))?;
        sqlx::query(
            "INSERT INTO user_state_progress(namespace, entity_key, local_sequence, acknowledged_sequence, base_revision) \
             SELECT namespace, ?2, local_sequence, acknowledged_sequence, base_revision \
             FROM user_state_progress WHERE entity_key = ?1 \
             ON CONFLICT(namespace, entity_key) DO UPDATE SET \
               local_sequence = MAX(local_sequence, excluded.local_sequence)",
        )
        .bind(&intent_row.entity_key)
        .bind(&next_key)
        .execute(&mut *conn)
        .await
        .map_err(|err| format!("db user state: migrate upgraded progress: {err}"))?;
        sqlx::query("DELETE FROM user_state_intent WHERE entity_key = ?1")
            .bind(&intent_row.entity_key)
            .execute(&mut *conn)
            .await
            .map_err(|err| format!("db user state: cleanup old intent: {err}"))?;
        sqlx::query("DELETE FROM user_state_progress WHERE entity_key = ?1")
            .bind(&intent_row.entity_key)
            .execute(&mut *conn)
            .await
            .map_err(|err| format!("db user state: cleanup old progress: {err}"))?;
    }
    Ok(())
}

pub async fn defer_user_state_for_novel_in_tx(
    conn: &mut SqliteConnection,
    ctx: &mut TxContext,
    novel_id: i64,
) -> Result<(), String> {
    if !has_user_state_schema_in_tx(conn).await? {
        return Ok(());
    }
    refresh_unattempted_user_state_identities_in_tx(conn, Some(novel_id)).await?;
    let work = sqlx::query("SELECT plugin_id, source_novel_id, path FROM novel WHERE id = ?1")
        .bind(novel_id)
        .fetch_optional(&mut *conn)
        .await
        .map_err(|err| format!("db user state: lookup deferred work: {err}"))?;
    if let Some(w) = work {
        let plugin_id: String = w.get("plugin_id");
        if plugin_id == "local" {
            return Ok(());
        }
        let source_novel_id = non_empty_source_id(w.get("source_novel_id"));
        let novel_path: String = w.get("path");
        let namespaces: Vec<String> =
            sqlx::query_scalar("SELECT DISTINCT namespace FROM user_state_record")
                .fetch_all(&mut *conn)
                .await
                .map_err(|err| format!("db user state: list deferred record namespaces: {err}"))?;
        if namespaces.is_empty() {
            return Ok(());
        }

        let mut work_key_needles: Vec<String> = Vec::with_capacity(2);
        if let Some(ref sid) = source_novel_id {
            let wk = user_state_work_key_parts(&plugin_id, Some(sid), &novel_path);
            work_key_needles.push(serde_json::to_string(&wk).unwrap());
        }
        let path_wk = user_state_work_key_parts(&plugin_id, None, &novel_path);
        work_key_needles.push(serde_json::to_string(&path_wk).unwrap());

        let mut exact_keys: Vec<String> = Vec::with_capacity(work_key_needles.len() * 2);
        let mut key_ranges: Vec<(String, String)> = Vec::with_capacity(work_key_needles.len() * 3);
        for encoded_wk in &work_key_needles {
            for kind in ["composition", "resume"] {
                exact_keys.push(format!(r#"["{kind}",{encoded_wk}]"#));
            }
            for kind in ["bookmark", "membership", "reading"] {
                key_ranges.push((
                    format!(r#"["{kind}",{encoded_wk},"#),
                    format!(r#"["{kind}",{encoded_wk}-"#),
                ));
            }
        }
        let encoded_exact_keys = serde_json::to_string(&exact_keys).unwrap();
        let single_plugin = serde_json::to_string(&plugin_id).unwrap();
        let double_plugin = serde_json::to_string(&single_plugin).unwrap();
        let plugin_needle = format!("[{},", &double_plugin[1..double_plugin.len() - 1]);
        let path_json_needle = serde_json::to_string(&novel_path).unwrap();

        let mut reopened_count: u64 = 0;
        for ns in &namespaces {
            let exact_res = sqlx::query(
                "UPDATE user_state_record \
                 SET applied_revision = 0, deferred_reason = NULL, deferred_detail = NULL \
                 WHERE namespace = ?1 \
                   AND entity_key IN (SELECT value FROM json_each(?2)) \
                   AND deferred_reason IS NOT NULL",
            )
            .bind(ns)
            .bind(&encoded_exact_keys)
            .execute(&mut *conn)
            .await
            .map_err(|err| format!("db user state: reopen exact deferred work records: {err}"))?;
            reopened_count = reopened_count.saturating_add(exact_res.rows_affected());

            for (lower, upper) in &key_ranges {
                let range_res = sqlx::query(
                    "UPDATE user_state_record \
                     SET applied_revision = 0, deferred_reason = NULL, deferred_detail = NULL \
                     WHERE namespace = ?1 \
                       AND entity_key >= ?2 AND entity_key < ?3 \
                       AND deferred_reason IS NOT NULL",
                )
                .bind(ns)
                .bind(lower)
                .bind(upper)
                .execute(&mut *conn)
                .await
                .map_err(|err| {
                    format!("db user state: reopen range deferred work records: {err}")
                })?;
                reopened_count = reopened_count.saturating_add(range_res.rows_affected());
            }

            let path_res = sqlx::query(
                "UPDATE user_state_record \
                 SET applied_revision = 0, deferred_reason = NULL, deferred_detail = NULL \
                 WHERE namespace = ?1 \
                   AND deferred_reason IS NOT NULL \
                   AND NOT (entity_key >= '[\"library\",' AND entity_key < '[\"library\"-') \
                   AND NOT (entity_key >= '[\"category\",' AND entity_key < '[\"category\"-') \
                   AND instr(entity_key, ?2) > 0 \
                   AND instr(payload, ?3) > 0 \
                   AND COALESCE(json_extract(payload, '$.entity.kind'), '') <> 'library' \
                   AND json_extract(payload, '$.entity.work.pluginId') = ?4 \
                   AND json_extract(payload, '$.entity.work.novelPath') = ?5",
            )
            .bind(ns)
            .bind(&plugin_needle)
            .bind(&path_json_needle)
            .bind(&plugin_id)
            .bind(&novel_path)
            .execute(&mut *conn)
            .await
            .map_err(|err| format!("db user state: reopen deferred work records: {err}"))?;
            reopened_count = reopened_count.saturating_add(path_res.rows_affected());
        }

        let mut has_waiting = reopened_count > 0;
        if !has_waiting {
            'wait_check: for ns in &namespaces {
                let exact_waiting = sqlx::query_scalar::<_, i64>(
                    "SELECT 1 FROM user_state_record \
                     WHERE namespace = ?1 \
                       AND entity_key IN (SELECT value FROM json_each(?2)) \
                       AND applied_revision < revision \
                     LIMIT 1",
                )
                .bind(ns)
                .bind(&encoded_exact_keys)
                .fetch_optional(&mut *conn)
                .await
                .map_err(|err| format!("db user state: check exact waiting work records: {err}"))?;
                if exact_waiting.is_some() {
                    has_waiting = true;
                    break 'wait_check;
                }
                for (lower, upper) in &key_ranges {
                    let range_waiting = sqlx::query_scalar::<_, i64>(
                        "SELECT 1 FROM user_state_record \
                         WHERE namespace = ?1 \
                           AND entity_key >= ?2 AND entity_key < ?3 \
                           AND applied_revision < revision \
                         LIMIT 1",
                    )
                    .bind(ns)
                    .bind(lower)
                    .bind(upper)
                    .fetch_optional(&mut *conn)
                    .await
                    .map_err(|err| {
                        format!("db user state: check range waiting work records: {err}")
                    })?;
                    if range_waiting.is_some() {
                        has_waiting = true;
                        break 'wait_check;
                    }
                }
                let path_waiting = sqlx::query_scalar::<_, i64>(
                    "SELECT 1 FROM user_state_record \
                     WHERE namespace = ?1 \
                       AND applied_revision < revision \
                       AND NOT (entity_key >= '[\"library\",' AND entity_key < '[\"library\"-') \
                       AND NOT (entity_key >= '[\"category\",' AND entity_key < '[\"category\"-') \
                       AND instr(entity_key, ?2) > 0 \
                       AND instr(payload, ?3) > 0 \
                       AND COALESCE(json_extract(payload, '$.entity.kind'), '') <> 'library' \
                       AND json_extract(payload, '$.entity.work.pluginId') = ?4 \
                       AND json_extract(payload, '$.entity.work.novelPath') = ?5 \
                     LIMIT 1",
                )
                .bind(ns)
                .bind(&plugin_needle)
                .bind(&path_json_needle)
                .bind(&plugin_id)
                .bind(&novel_path)
                .fetch_optional(&mut *conn)
                .await
                .map_err(|err| format!("db user state: check waiting work records: {err}"))?;
                if path_waiting.is_some() {
                    has_waiting = true;
                    break 'wait_check;
                }
            }
        }
        if has_waiting {
            ctx.record_user_state_deferred_novel(novel_id);
        }
    }
    Ok(())
}
