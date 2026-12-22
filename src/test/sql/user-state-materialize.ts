import { getChapterComposition, materializeChapterComposition, setChapterComposition } from "./chapter-composition";
import {
  assertUserStateAvailableInDb, canonicalEntity, hasUserStateSchema, intentFromRow, nonEmptySourceId, promotePrivateWorkIdentitiesInDb,
  requestUserStateDeferredApply, requireBinding, resolveCategoryAlias, USER_STATE_PRELINK_BASE_REVISION,
  type IntentRow, type UserStateDb,
} from "./user-state-core";
import {
  isLocalUserStateEntity, parseUserStateEntity, parseUserStateRecord, userStateEntityKey, userStateWorkKey, type UserStateApplyEffects, type UserStateBinding,
  type UserStateChapterReference, type UserStateRecord, type UserStateValueMap, type UserStateWorkReference,
} from "../../lib/user-state/types";
import { mergeUserStateComposition } from "../user-state/composition";
import { parseStoredChapterPath, storedChapterNumber } from "../user-state/stored-chapter";
import { purgeAndSettleLocalUserStateInDb, settleHeldSourceRecordsInDb } from "./user-state-ledger";
import { resolveStoredChapterReferenceInDb } from "./user-state-stored-chapter";
import type { ChapterCompositionV1 } from "../../lib/chapter-composition";

export class DeferredUserState extends Error {
  constructor(readonly reason: string, detail?: string) { super(detail ?? reason); }
}
interface LocalWork { id: number; pluginId: string; sourceNovelId: string | null; path: string }
export async function findUserStateWorkInDb(db: UserStateDb, work: UserStateWorkReference): Promise<LocalWork | null> {
  const rows = work.sourceNovelId === null
    ? await db.select<LocalWork[]>(
      "SELECT id,plugin_id AS pluginId,source_novel_id AS sourceNovelId,path FROM novel WHERE plugin_id=$1 AND path=$2",
      [work.pluginId, work.novelPath])
    : await db.select<LocalWork[]>(
      "SELECT id,plugin_id AS pluginId,source_novel_id AS sourceNovelId,path FROM novel WHERE plugin_id=$1 AND lower(source_novel_id)=lower($2)",
      [work.pluginId, work.sourceNovelId]);
  if (rows.length > 1) throw new DeferredUserState("ambiguous-work-identity");
  const row = rows[0];
  return row ? { ...row, sourceNovelId: nonEmptySourceId(row.sourceNovelId) } : null;
}
async function findChapter(db: UserStateDb, novelId: number, chapter: UserStateChapterReference): Promise<number> {
  if (parseStoredChapterPath(chapter.chapterPath)) {
    const id = await resolveStoredChapterReferenceInDb(db, novelId, chapter);
    if (id === null) throw new DeferredUserState("stored-chapter-mismatch");
    return id;
  }
  if (/^(?:norea|local)-folder:/.test(chapter.chapterPath)) throw new DeferredUserState("missing-chapter-identity");
  const [row] = await db.select<{ id: number }[]>("SELECT id FROM chapter WHERE novel_id=$1 AND path=$2", [novelId, chapter.chapterPath]);
  if (!row) throw new DeferredUserState("missing-chapter");
  if (/^norea-(?:composed|source):/.test(chapter.chapterPath)) {
    const [entry] = await db.select<{ id: string }[]>(`SELECT json_extract(entry.value,'$.id') AS id
      FROM novel_chapter_composition c,json_each(c.payload,'$.entries') entry
      WHERE c.novel_id=$1 AND json_extract(entry.value,'$.path')=$2`, [novelId, chapter.chapterPath]);
    if (!chapter.compositionEntryId || entry?.id !== chapter.compositionEntryId) throw new DeferredUserState("chapter-ownership-mismatch");
  }
  return row.id;
}

/** Kept separate so source refresh and a personal document can be combined before ownership validation. */
export async function applySharedCompositionInDb(db: UserStateDb, novelId: number, shared: ChapterCompositionV1, namespace = ""): Promise<UserStateApplyEffects> {
  const current = await getChapterComposition(db, novelId);
  const [work] = await db.select<{ pluginId: string; sourceNovelId: string | null }[]>("SELECT plugin_id AS pluginId,source_novel_id AS sourceNovelId FROM novel WHERE id=$1", [novelId]);
  const sourceNovelId = nonEmptySourceId(work?.sourceNovelId);
  if (!work || !sourceNovelId) throw new DeferredUserState("missing-work-identity");
  const composition = mergeUserStateComposition(shared, current, { pluginId: work.pluginId, sourceNovelId });
  await materializeChapterComposition(db, novelId, composition);
  await setChapterComposition(db, novelId, composition);
  return reapplyComposedChapterUserStateInDb(db, namespace, { pluginId: work.pluginId, sourceNovelId });
}

async function hasCompositionInDb(db: UserStateDb, novelId: number): Promise<boolean> {
  const [row] = await db.select<{ present: number }[]>(
    "SELECT 1 AS present FROM novel_chapter_composition WHERE novel_id=$1 LIMIT 1",
    [novelId],
  );
  return !!row;
}

async function uniqueChapterPathByNumberInDb(
  db: UserStateDb,
  novelId: number,
  chapterNumber: string,
): Promise<string | null> {
  const rows = await db.select<{ path: string; chapterNumber: string | null }[]>(
    "SELECT path,chapter_number AS chapterNumber FROM chapter WHERE novel_id=$1 AND CAST(chapter_number AS REAL)=CAST($2 AS REAL) ORDER BY id LIMIT 3",
    [novelId, chapterNumber],
  );
  let matched: string | null = null;
  for (const row of rows) {
    if (storedChapterNumber(row.chapterNumber) !== chapterNumber) continue;
    if (matched !== null) return null;
    matched = row.path;
  }
  return matched;
}

async function isPendingExplicitIntentInDb(
  db: UserStateDb,
  namespace: string,
  entityKey: string,
): Promise<boolean> {
  const [direct] = await db.select<{ present: number }[]>(
    `SELECT 1 AS present FROM user_state_intent i
     JOIN user_state_progress p ON p.entity_key=i.entity_key AND p.namespace=$1
     WHERE i.entity_key=$2 AND i.seed=0 AND p.base_revision<>$3
       AND i.sequence>p.acknowledged_sequence`,
    [namespace, entityKey, USER_STATE_PRELINK_BASE_REVISION],
  );
  return !!direct;
}

export interface HeldPendingIntents {
  keys: Set<string>;
  storedChapterKeys: Set<string>;
}

function storedChapterHoldKey(kind: "reading" | "bookmark", workKey: string, chapterNumber: string): string {
  return JSON.stringify([kind, workKey, chapterNumber]);
}

export async function loadHeldPendingIntentsInDb(
  db: UserStateDb,
  namespace: string,
): Promise<HeldPendingIntents> {
  const rows = await db.select<{ entityJson: string }[]>(
    `SELECT i.entity_json AS entityJson
     FROM user_state_intent i JOIN user_state_progress p ON p.entity_key=i.entity_key AND p.namespace=$1
     WHERE i.seed=0 AND p.base_revision<>$2 AND i.sequence>p.acknowledged_sequence
       AND COALESCE(json_extract(i.entity_json,'$.kind'),'')<>'library'
       AND COALESCE(json_extract(i.entity_json,'$.work.pluginId'),'')<>'local'`,
    [namespace, USER_STATE_PRELINK_BASE_REVISION],
  );
  const keys = new Set<string>();
  const storedChapterKeys = new Set<string>();
  if (!rows.length) return { keys, storedChapterKeys };

  const workByPath = new Map<string, { id: number; sourceNovelId: string | null } | null>();
  const workById = new Map<string, number | null>();
  const composedNovels = new Map<number, boolean>();

  for (const row of rows) {
    const entity = parseUserStateEntity(JSON.parse(row.entityJson));
    keys.add(userStateEntityKey(entity));
    const canon = await canonicalEntity(db, namespace, entity);
    keys.add(userStateEntityKey(canon));

    if (!("work" in canon)) continue;
    const work = canon.work;
    const workKeys = [userStateWorkKey(work)];
    let novelId: number | null = null;
    if (work.sourceNovelId !== null) {
      const idKey = JSON.stringify([work.pluginId, work.sourceNovelId.toLowerCase()]);
      if (workById.has(idKey)) {
        novelId = workById.get(idKey) ?? null;
      } else {
        const found = await db.select<{ id: number }[]>(
          "SELECT id FROM novel WHERE plugin_id=$1 AND lower(source_novel_id)=lower($2) LIMIT 2",
          [work.pluginId, work.sourceNovelId],
        );
        novelId = found.length === 1 ? found[0]!.id : null;
        workById.set(idKey, novelId);
      }
    } else {
      const pathKey = JSON.stringify([work.pluginId, work.novelPath]);
      let resolved = workByPath.get(pathKey);
      if (resolved === undefined) {
        const found = await db.select<{ id: number; sourceNovelId: string | null }[]>(
          "SELECT id,source_novel_id AS sourceNovelId FROM novel WHERE plugin_id=$1 AND path=$2 LIMIT 2",
          [work.pluginId, work.novelPath],
        );
        resolved = found.length === 1
          ? { id: found[0]!.id, sourceNovelId: nonEmptySourceId(found[0]!.sourceNovelId) }
          : null;
        workByPath.set(pathKey, resolved);
      }
      if (resolved) {
        novelId = resolved.id;
        if (resolved.sourceNovelId) {
          const upgradedWork = { ...work, sourceNovelId: resolved.sourceNovelId };
          keys.add(userStateEntityKey({ ...canon, work: upgradedWork }));
          workKeys.push(userStateWorkKey(upgradedWork));
        }
      }
    }

    if (canon.kind !== "reading" && canon.kind !== "bookmark") continue;
    const kind = canon.kind;
    let isComposed = false;
    if (novelId !== null) {
      const cached = composedNovels.get(novelId);
      if (cached !== undefined) {
        isComposed = cached;
      } else {
        isComposed = await hasCompositionInDb(db, novelId);
        composedNovels.set(novelId, isComposed);
      }
    }

    const chapterPath = canon.chapter.chapterPath;
    if (chapterPath.startsWith("norea-folder:")) {
      const num = storedChapterNumber(chapterPath.slice("norea-folder:".length));
      if (num !== null) {
        for (const wk of workKeys) storedChapterKeys.add(storedChapterHoldKey(kind, wk, num));
        if (novelId !== null && !isComposed) {
          const actualPath = await uniqueChapterPathByNumberInDb(db, novelId, num);
          if (actualPath && actualPath !== chapterPath) {
            for (const wk of workKeys) keys.add(JSON.stringify([kind, wk, actualPath]));
          }
        }
      }
    } else {
      const stored = parseStoredChapterPath(chapterPath);
      if (stored) {
        for (const wk of workKeys) {
          storedChapterKeys.add(storedChapterHoldKey(kind, wk, stored.chapterNumber));
          keys.add(JSON.stringify([kind, wk, stored.folderPath]));
        }
        if (novelId !== null && !isComposed) {
          const actualPath = await uniqueChapterPathByNumberInDb(db, novelId, stored.chapterNumber);
          if (actualPath) {
            for (const wk of workKeys) keys.add(JSON.stringify([kind, wk, actualPath]));
          }
        }
      } else if (!/^norea-(?:composed|source):/.test(chapterPath) && !chapterPath.startsWith("local-folder:")) {
        if (novelId !== null && !isComposed) {
          const [chRow] = await db.select<{ chapterNumber: string | null }[]>(
            "SELECT chapter_number AS chapterNumber FROM chapter WHERE novel_id=$1 AND path=$2",
            [novelId, chapterPath],
          );
          const num = storedChapterNumber(chRow?.chapterNumber ?? null);
          if (num !== null) {
            for (const wk of workKeys) storedChapterKeys.add(storedChapterHoldKey(kind, wk, num));
          }
        }
      }
    }
  }

  return { keys, storedChapterKeys };
}

export async function isRecordHeldByPendingIntentsInDb(
  db: UserStateDb,
  namespace: string,
  held: HeldPendingIntents,
  header: {
    entityKey: string;
    kind: string;
    pluginId: string | null;
    sourceNovelId: string | null;
    novelPath: string | null;
    categoryId: string | null;
    chapterPath: string | null;
  },
): Promise<boolean> {
  if (!held.keys.size && !held.storedChapterKeys.size) return false;
  if (held.keys.has(header.entityKey)) return true;
  if (header.categoryId) {
    const canonCatId = await resolveCategoryAlias(db, namespace, header.categoryId);
    if (header.kind === "category" && held.keys.has(userStateEntityKey({ kind: "category", categoryId: canonCatId }))) {
      return true;
    }
    if (header.kind === "membership" && header.pluginId) {
      const canonKey = userStateEntityKey({
        kind: "membership",
        work: {
          pluginId: header.pluginId,
          sourceNovelId: header.sourceNovelId,
          novelPath: header.novelPath ?? "",
          name: "",
        },
        categoryId: canonCatId,
      });
      if (held.keys.has(canonKey)) return true;
    }
  }
  if ((header.kind === "reading" || header.kind === "bookmark") && header.pluginId && header.chapterPath) {
    const stored = parseStoredChapterPath(header.chapterPath);
    if (stored) {
      const wk = userStateWorkKey({
        pluginId: header.pluginId,
        sourceNovelId: header.sourceNovelId,
        novelPath: header.novelPath ?? "",
        name: "",
      });
      if (held.storedChapterKeys.has(storedChapterHoldKey(header.kind, wk, stored.chapterNumber))) return true;
      if (held.keys.has(JSON.stringify([header.kind, wk, stored.folderPath]))) return true;
    }
  }
  return false;
}

export async function findPendingIntentKeysForRecordInDb(
  db: UserStateDb,
  namespace: string,
  record: UserStateRecord,
): Promise<string[]> {
  const key = userStateEntityKey(record.entity);
  const matched: string[] = [];
  const seen = new Set<string>();
  const pushKey = (candidate: string) => {
    if (!seen.has(candidate)) {
      seen.add(candidate);
      matched.push(candidate);
    }
  };

  if (await isPendingExplicitIntentInDb(db, namespace, key)) pushKey(key);
  if ("categoryId" in record.entity) {
    const rows = await db.select<IntentRow[]>(
      `SELECT i.sequence,i.entity_key AS entityKey,i.entity_json AS entityJson,i.value_json AS valueJson,i.seed
       FROM user_state_intent i JOIN user_state_progress p ON p.entity_key=i.entity_key AND p.namespace=$1
       WHERE i.seed=0 AND p.base_revision<>$3 AND i.sequence>p.acknowledged_sequence
         AND json_extract(i.entity_json,'$.kind')=$2`,
      [namespace, record.entity.kind, USER_STATE_PRELINK_BASE_REVISION],
    );
    for (const row of rows) {
      if (userStateEntityKey(await canonicalEntity(db, namespace, intentFromRow(row).entity)) === key) {
        pushKey(row.entityKey);
      }
    }
  }
  if (record.entity.kind === "reading" || record.entity.kind === "bookmark") {
    const kind = record.entity.kind;
    const workKey = userStateWorkKey(record.entity.work);
    let localWork: LocalWork | null = null;
    try {
      localWork = await findUserStateWorkInDb(db, record.entity.work);
    } catch (error) {
      if (!(error instanceof DeferredUserState)) throw error;
    }
    const stored = parseStoredChapterPath(record.entity.chapter.chapterPath);
    if (stored) {
      const folderKey = JSON.stringify([kind, workKey, stored.folderPath]);
      if (await isPendingExplicitIntentInDb(db, namespace, folderKey)) pushKey(folderKey);
      if (localWork && !await hasCompositionInDb(db, localWork.id)) {
        const actualPath = await uniqueChapterPathByNumberInDb(db, localWork.id, stored.chapterNumber);
        if (actualPath && actualPath !== stored.folderPath) {
          const actualKey = JSON.stringify([kind, workKey, actualPath]);
          if (await isPendingExplicitIntentInDb(db, namespace, actualKey)) pushKey(actualKey);
        }
      }
    } else if (!/^norea-(?:composed|source):/.test(record.entity.chapter.chapterPath) && !record.entity.chapter.chapterPath.startsWith("local-folder:")) {
      if (localWork && !await hasCompositionInDb(db, localWork.id)) {
        const [chRow] = await db.select<{ chapterNumber: string | null }[]>(
          "SELECT chapter_number AS chapterNumber FROM chapter WHERE novel_id=$1 AND path=$2",
          [localWork.id, record.entity.chapter.chapterPath],
        );
        const num = storedChapterNumber(chRow?.chapterNumber ?? null);
        if (num !== null) {
          const folderPath = `norea-folder:${num}`;
          if (folderPath !== record.entity.chapter.chapterPath) {
            const folderKey = JSON.stringify([kind, workKey, folderPath]);
            if (await isPendingExplicitIntentInDb(db, namespace, folderKey)) pushKey(folderKey);
          }
        }
      }
    }
  }
  return matched;
}

export async function hasPendingUserStateForRecordInDb(db: UserStateDb, namespace: string, record: UserStateRecord): Promise<boolean> {
  return (await findPendingIntentKeysForRecordInDb(db, namespace, record)).length > 0;
}

async function isSupersededChapterRecordInDb(
  db: UserStateDb,
  namespace: string,
  kind: "reading" | "bookmark",
  work: UserStateWorkReference,
  chapterId: number,
  recordChapterPath: string,
  recordRevision: number,
): Promise<boolean> {
  if (!namespace) return false;
  const [chapterRow] = await db.select<{ novelId: number; path: string; chapterNumber: string | null }[]>(
    "SELECT novel_id AS novelId,path,chapter_number AS chapterNumber FROM chapter WHERE id=$1",
    [chapterId],
  );
  if (!chapterRow) return false;
  const workKey = userStateWorkKey(work);
  if (parseStoredChapterPath(recordChapterPath)) {
    if (chapterRow.path !== recordChapterPath) {
      const actualKey = JSON.stringify([kind, workKey, chapterRow.path]);
      const [newer] = await db.select<{ present: number }[]>(
        "SELECT 1 AS present FROM user_state_record WHERE namespace=$1 AND entity_key=$2 AND revision>$3 LIMIT 1",
        [namespace, actualKey, recordRevision],
      );
      if (newer) return true;
    }
    return false;
  }
  if (/^norea-(?:composed|source):/.test(recordChapterPath) || recordChapterPath.startsWith("local-folder:") || await hasCompositionInDb(db, chapterRow.novelId)) {
    return false;
  }
  const num = storedChapterNumber(chapterRow.chapterNumber);
  if (num === null) return false;
  const encodedWk = JSON.stringify(workKey);
  const lower = `["${kind}",${encodedWk},"norea-stored:`;
  const upper = `["${kind}",${encodedWk},"norea-stored;`;
  const rows = await db.select<{ chapterPath: string | null }[]>(
    `SELECT json_extract(payload,'$.entity.chapter.chapterPath') AS chapterPath
     FROM user_state_record
     WHERE namespace=$1 AND entity_key>=$2 AND entity_key<$3 AND revision>$4`,
    [namespace, lower, upper, recordRevision],
  );
  return rows.some(row => row.chapterPath !== null && parseStoredChapterPath(row.chapterPath)?.chapterNumber === num);
}

async function categoryLocalIdInDb(db: UserStateDb, namespace: string, categoryId: string): Promise<number | null> {
  const canonical = await resolveCategoryAlias(db, namespace, categoryId);
  const owners = await db.select<{ localId: number }[]>(`WITH RECURSIVE owners(category_id) AS (
    SELECT $2 UNION SELECT a.alias_id FROM user_state_alias a JOIN owners o ON a.canonical_id=o.category_id WHERE a.namespace=$1)
    SELECT DISTINCT m.local_id AS localId FROM user_state_category m JOIN owners o ON o.category_id=m.category_id
    JOIN category c ON c.id=m.local_id`, [namespace, canonical]);
  if (owners.length > 1) throw new DeferredUserState("ambiguous-category-identity");
  const localId = owners[0]?.localId ?? null;
  if (localId !== null) await db.execute("INSERT INTO user_state_category(category_id,local_id) VALUES($1,$2) ON CONFLICT(category_id) DO UPDATE SET local_id=excluded.local_id WHERE local_id IS NULL", [canonical, localId]);
  return localId;
}

export async function materializeUserStateRecordInDb(db: UserStateDb, namespace: string, record: UserStateRecord): Promise<UserStateApplyEffects> {
  return (await materializeUserStateRecordWithOptionsInDb(db, namespace, record, false)).effects;
}

async function materializeUserStateRecordWithOptionsInDb(
  db: UserStateDb,
  namespace: string,
  record: UserStateRecord,
  deferLastReadAt: boolean,
): Promise<{ effects: UserStateApplyEffects; touchedNovelId: number | null }> {
  const { entity } = record;
  const effects: UserStateApplyEffects = { resumes: [] };
  if (isLocalUserStateEntity(entity, record.value)) return { effects, touchedNovelId: null };
  if (entity.kind === "category") {
    const value = record.value as UserStateValueMap["category"];
    const categoryId = await resolveCategoryAlias(db, namespace, entity.categoryId);
    const mappedId = await categoryLocalIdInDb(db, namespace, categoryId);
    if (value.deleted) {
      if (mappedId) await db.execute("DELETE FROM category WHERE id=$1 AND is_system=0", [mappedId]);
      await db.execute("INSERT INTO user_state_category(category_id) VALUES($1) ON CONFLICT(category_id) DO NOTHING", [categoryId]);
      return { effects, touchedNovelId: null };
    }
    const [collision] = await db.select<{ id: number }[]>("SELECT id FROM category WHERE name=$1", [value.name]);
    if (collision && collision.id !== mappedId) {
      // Existing baselines can share the same exact-name category until their seed receipt supplies the alias.
      const [baseline] = await db.select<{ categoryId: string }[]>(`SELECT m.category_id AS categoryId FROM user_state_category m
        JOIN user_state_intent i ON json_extract(i.entity_json,'$.kind')='category' AND json_extract(i.entity_json,'$.categoryId')=m.category_id
        JOIN user_state_progress p ON p.entity_key=i.entity_key AND p.namespace=$2
        WHERE m.local_id=$1 AND m.category_id LIKE 'legacy-%' AND i.seed=1 AND i.sequence>p.acknowledged_sequence`, [collision.id, namespace]);
      if (!mappedId && baseline) {
        await db.execute("INSERT INTO user_state_category(category_id,local_id) VALUES($1,$2) ON CONFLICT(category_id) DO UPDATE SET local_id=excluded.local_id", [categoryId, collision.id]);
        await db.execute("UPDATE category SET sort=$2 WHERE id=$1", [collision.id, value.sort]);
        return { effects, touchedNovelId: null };
      }
      throw new DeferredUserState("category-name-conflict", value.name);
    }
    if (mappedId) await db.execute("UPDATE category SET name=$2,sort=$3 WHERE id=$1 AND is_system=0", [mappedId, value.name, value.sort]);
    else {
      const result = await db.execute("INSERT INTO category(name,sort,is_system) VALUES($1,$2,0)", [value.name, value.sort]);
      await db.execute("INSERT INTO user_state_category(category_id,local_id) VALUES($1,$2) ON CONFLICT(category_id) DO UPDATE SET local_id=excluded.local_id", [categoryId, result.lastInsertId]);
    }
    return { effects, touchedNovelId: null };
  }
  const work = await findUserStateWorkInDb(db, entity.work);
  // Shared user state is authoritative user data, not a content catalog. Never
  // invent a local novel/chapter just to project it. The durable record remains
  // stored and deferUserStateForNovelInDb() re-opens this projection when exact
  // content metadata later appears.
  if (!work) throw new DeferredUserState("missing-work");
  switch (entity.kind) {
    case "library":
      // Library membership is strictly device-local; remote library records never mutate local shelves.
      break;
    case "membership": {
      const value = record.value as UserStateValueMap["membership"];
      const categoryId = await resolveCategoryAlias(db, namespace, entity.categoryId);
      const categoryLocalId = await categoryLocalIdInDb(db, namespace, categoryId);
      const [state] = await db.select<{ payload: string; deletionRevision: number }[]>("SELECT payload,deletion_revision AS deletionRevision FROM user_state_record WHERE namespace=$1 AND entity_key=$2", [namespace, userStateEntityKey({ kind: "category", categoryId })]);
      const deleted = state && (parseUserStateRecord(JSON.parse(state.payload)).value as UserStateValueMap["category"]).deleted;
      if (value.included && (deleted || state && state.deletionRevision >= record.revision)) throw new DeferredUserState("category-deleted");
      if (!categoryLocalId) {
        if (!value.included) return { effects, touchedNovelId: null };
        throw new DeferredUserState("category-missing");
      }
      if (value.included) await db.execute("INSERT OR IGNORE INTO novel_category(novel_id,category_id) VALUES($1,$2)", [work.id, categoryLocalId]);
      else await db.execute("DELETE FROM novel_category WHERE novel_id=$1 AND category_id=$2", [work.id, categoryLocalId]);
      break;
    }
    case "reading": {
      const chapterId = await findChapter(db, work.id, entity.chapter);
      if (record.operationId !== "local-pending" && await isSupersededChapterRecordInDb(db, namespace, "reading", entity.work, chapterId, entity.chapter.chapterPath, record.revision)) {
        return { effects, touchedNovelId: null };
      }
      const value = record.value as UserStateValueMap["reading"];
      await db.execute("UPDATE chapter SET progress=$2,read_at=$3 WHERE id=$1", [chapterId, value.progress, value.readAt]);
      if (value.progress >= 100) effects.hasFinishedReading = true;
      if (deferLastReadAt) return { effects, touchedNovelId: work.id };
      await db.execute("UPDATE novel SET last_read_at=(SELECT MAX(read_at) FROM chapter WHERE novel_id=$1) WHERE id=$1", [work.id]);
      break;
    }
    case "bookmark": {
      const chapterId = await findChapter(db, work.id, entity.chapter);
      if (record.operationId !== "local-pending" && await isSupersededChapterRecordInDb(db, namespace, "bookmark", entity.work, chapterId, entity.chapter.chapterPath, record.revision)) {
        return { effects, touchedNovelId: null };
      }
      await db.execute("UPDATE chapter SET bookmark=$2 WHERE id=$1", [chapterId, (record.value as UserStateValueMap["bookmark"]).bookmarked ? 1 : 0]);
      break;
    }
    case "resume": {
      const value = record.value as UserStateValueMap["resume"];
      const chapterId = value.chapter ? await findChapter(db, work.id, value.chapter) : null;
      effects.resumes.push({ novelId: work.id, chapterId, anchor: value.anchor, openedAt: value.openedAt });
      break;
    }
    case "composition":
      effects.resumes.push(...(await applySharedCompositionInDb(db, work.id, (record.value as UserStateValueMap["composition"]).composition, namespace)).resumes);
      break;
  }
  return { effects, touchedNovelId: null };
}

export async function refreshUnattemptedUserStateIdentitiesInDb(db: UserStateDb, novelId?: number): Promise<void> {
  await promotePrivateWorkIdentitiesInDb(db);
  const rows = await db.select<IntentRow[]>("SELECT sequence,entity_key AS entityKey,entity_json AS entityJson,value_json AS valueJson,seed FROM user_state_intent WHERE json_type(entity_json,'$.work')='object' AND json_extract(entity_json,'$.work.sourceNovelId') IS NULL" +
    (novelId === undefined ? "" : " AND json_extract(entity_json,'$.work.pluginId')=(SELECT plugin_id FROM novel WHERE id=$1) AND json_extract(entity_json,'$.work.novelPath')=(SELECT path FROM novel WHERE id=$1)"), novelId === undefined ? [] : [novelId]);
  const works = new Map<string, { sourceNovelId: string | null; name: string } | null>();
  for (const row of rows) {
    const intent = intentFromRow(row);
    if (!("work" in intent.entity)) continue;
    const workKey = JSON.stringify([intent.entity.work.pluginId, intent.entity.work.novelPath]);
    if (!works.has(workKey)) {
      const [row] = await db.select<{ sourceNovelId: string | null; name: string }[]>("SELECT source_novel_id AS sourceNovelId,name FROM novel WHERE plugin_id=$1 AND path=$2", [intent.entity.work.pluginId, intent.entity.work.novelPath]);
      works.set(workKey, row ? { sourceNovelId: nonEmptySourceId(row.sourceNovelId), name: row.name } : null);
    }
    const work = works.get(workKey);
    if (!work?.sourceNovelId) continue;
    const [attempt] = await db.select<{ present: number }[]>(
      `SELECT 1 AS present FROM user_state_operation WHERE entity_key=$1
       UNION ALL
       SELECT 1 AS present FROM user_state_progress WHERE entity_key=$1 AND acknowledged_sequence>0
       LIMIT 1`,
      [row.entityKey],
    );
    if (attempt) continue; // Null identities never enter the wire; retain unexpected imported data for inspection.
    const entity = { ...intent.entity, work: { ...intent.entity.work, sourceNovelId: work.sourceNovelId, name: work.name } };
    const nextKey = userStateEntityKey(entity);
    await db.execute("DELETE FROM user_state_intent WHERE entity_key=$1", [row.entityKey]);
    await db.execute(`INSERT INTO user_state_intent(sequence,entity_key,entity_json,value_json,seed) VALUES($1,$2,$3,$4,$5)
      ON CONFLICT(entity_key) DO UPDATE SET sequence=excluded.sequence,entity_json=excluded.entity_json,value_json=excluded.value_json,seed=excluded.seed
      WHERE excluded.sequence>sequence`, [row.sequence, nextKey, JSON.stringify(entity), row.valueJson, row.seed]);
    await db.execute(`INSERT INTO user_state_progress(namespace,entity_key,local_sequence,acknowledged_sequence,base_revision)
      SELECT namespace,$2,local_sequence,acknowledged_sequence,base_revision FROM user_state_progress WHERE entity_key=$1
      ON CONFLICT(namespace,entity_key) DO UPDATE SET local_sequence=MAX(local_sequence,excluded.local_sequence)`, [row.entityKey, nextKey]);
    await db.execute("DELETE FROM user_state_intent WHERE entity_key=$1", [row.entityKey]);
    await db.execute("DELETE FROM user_state_progress WHERE entity_key=$1", [row.entityKey]);
  }
}

/** The legacy provenance MAX/OR merge cannot override an explicit shared or pending personal reset. */
async function reapplyComposedChapterUserStateInDb(db: UserStateDb, namespace: string, work: { pluginId: string; sourceNovelId: string }): Promise<UserStateApplyEffects> {
  const effects: UserStateApplyEffects = { resumes: [] };
  const records = await db.select<{ payload: string }[]>(`SELECT payload FROM user_state_record WHERE namespace=$1
    AND json_extract(payload,'$.entity.work.pluginId')=$2 AND lower(json_extract(payload,'$.entity.work.sourceNovelId'))=lower($3)
    AND json_extract(payload,'$.entity.kind') IN ('reading','bookmark','resume') ORDER BY revision`, [namespace, work.pluginId, work.sourceNovelId]);
  const effective = new Map<string, { record: UserStateRecord; local: boolean }>();
  for (const row of records) {
    const record = parseUserStateRecord(JSON.parse(row.payload));
    effective.set(userStateEntityKey(record.entity), { record, local: false });
  }
  const intents = await db.select<IntentRow[]>(`SELECT i.sequence,i.entity_key AS entityKey,i.entity_json AS entityJson,i.value_json AS valueJson,i.seed
    FROM user_state_intent i JOIN user_state_progress p ON p.entity_key=i.entity_key AND p.namespace=$1
    WHERE i.seed=0 AND i.sequence>p.acknowledged_sequence AND json_extract(i.entity_json,'$.work.pluginId')=$2
    AND lower(json_extract(i.entity_json,'$.work.sourceNovelId'))=lower($3) AND json_extract(i.entity_json,'$.kind') IN ('reading','bookmark','resume')`, [namespace, work.pluginId, work.sourceNovelId]);
  for (const row of intents) {
    const intent = intentFromRow(row);
    effective.set(row.entityKey, { record: { ...intent, revision: 1, operationId: "local-pending", updatedAt: 0, deviceId: "local", deviceName: "" }, local: true });
  }
  for (const [key, item] of effective) {
    try {
      effects.resumes.push(...(await materializeUserStateRecordInDb(db, namespace, item.record)).resumes);
      if (!item.local) await db.execute("UPDATE user_state_record SET applied_revision=revision,deferred_reason=NULL,deferred_detail=NULL WHERE namespace=$1 AND entity_key=$2", [namespace, key]);
    } catch (error) {
      if (!(error instanceof DeferredUserState)) throw error;
      await db.execute("UPDATE user_state_record SET applied_revision=0,deferred_reason=$3,deferred_detail=$4 WHERE namespace=$1 AND entity_key=$2", [namespace, key, error.reason, error.message]);
    }
  }
  return effects;
}

export async function projectPendingUserStateInDb(
  db: UserStateDb, binding: UserStateBinding,
): Promise<UserStateApplyEffects> {
  const { namespace } = await requireBinding(db, binding);
  await assertUserStateAvailableInDb(db);
  const effects: UserStateApplyEffects = { resumes: [] };

  await purgeAndSettleLocalUserStateInDb(db);
  await refreshUnattemptedUserStateIdentitiesInDb(db);
  await settleHeldSourceRecordsInDb(db, namespace, binding.serverUrl);

  await db.execute(`UPDATE user_state_record
    SET applied_revision=revision,deferred_reason='missing-work',deferred_detail=NULL
    WHERE namespace=$1
      AND applied_revision<revision
      AND (deferred_reason IS NULL OR deferred_reason='projection-error')
      AND json_extract(payload,'$.entity.kind')<>'category'
      AND json_extract(payload,'$.entity.kind')<>'library'
      AND NOT EXISTS (
        SELECT 1 FROM novel n
        WHERE n.plugin_id=json_extract(user_state_record.payload,'$.entity.work.pluginId')
          AND n.plugin_id<>'local' AND n.is_local=0
          AND (CASE WHEN json_extract(user_state_record.payload,'$.entity.work.sourceNovelId') IS NULL
            THEN n.path=json_extract(user_state_record.payload,'$.entity.work.novelPath')
            ELSE lower(n.source_novel_id)=lower(json_extract(user_state_record.payload,'$.entity.work.sourceNovelId')) END)
      )`, [namespace]);

  const pendingRows = await db.select<{ entityKey: string; revision: number; payload: string }[]>(`
    SELECT entity_key AS entityKey,revision,payload FROM user_state_record
    WHERE namespace=$1 AND applied_revision<revision
      AND (deferred_reason IS NULL OR deferred_reason='projection-error')
    ORDER BY CASE json_extract(payload,'$.entity.kind') WHEN 'category' THEN 0 WHEN 'library' THEN 1 WHEN 'composition' THEN 2 ELSE 3 END,revision`,
    [namespace]);
  if (!pendingRows.length) return effects;

  const dirtyBefore = await db.select<{ pluginId: string; path: string }[]>(
    "SELECT plugin_id AS pluginId,path FROM work_metadata_dirty ORDER BY plugin_id,path",
  );
  const heldIntents = await loadHeldPendingIntentsInDb(db, namespace);

  let sawComposition = false;
  const touchedLastReadNovels = new Set<number>();
  for (const row of pendingRows) {
    const record = parseUserStateRecord(JSON.parse(row.payload));
    if (isLocalUserStateEntity(record.entity, record.value)) {
      await db.execute("UPDATE user_state_record SET applied_revision=revision,deferred_reason=NULL,deferred_detail=NULL WHERE namespace=$1 AND entity_key=$2 AND revision=$3",
        [namespace, row.entityKey, record.revision]);
      continue;
    }
    if (sawComposition) {
      const [current] = await db.select<{ appliedRevision: number }[]>(
        "SELECT applied_revision AS appliedRevision FROM user_state_record WHERE namespace=$1 AND entity_key=$2 AND revision=$3",
        [namespace, row.entityKey, record.revision],
      );
      if (!current || current.appliedRevision >= record.revision) continue;
    }
    if (await isRecordHeldByPendingIntentsInDb(db, namespace, heldIntents, {
      entityKey: row.entityKey,
      kind: record.entity.kind,
      pluginId: "work" in record.entity ? record.entity.work.pluginId : null,
      sourceNovelId: "work" in record.entity ? record.entity.work.sourceNovelId : null,
      novelPath: "work" in record.entity ? record.entity.work.novelPath : null,
      categoryId: "categoryId" in record.entity ? record.entity.categoryId : null,
      chapterPath: "chapter" in record.entity ? record.entity.chapter.chapterPath : null,
    })) {
      continue;
    }
    try {
      const { effects: next, touchedNovelId } = await materializeUserStateRecordWithOptionsInDb(db, namespace, record, true);
      if (record.entity.kind === "composition") sawComposition = true;
      if (touchedNovelId !== null) touchedLastReadNovels.add(touchedNovelId);
      effects.resumes.push(...next.resumes);
      if (next.hasFinishedReading) effects.hasFinishedReading = true;
      await db.execute("UPDATE user_state_record SET applied_revision=revision,deferred_reason=NULL,deferred_detail=NULL WHERE namespace=$1 AND entity_key=$2 AND revision=$3",
        [namespace, row.entityKey, record.revision]);
    } catch (error) {
      if (error instanceof DeferredUserState) {
        await db.execute("UPDATE user_state_record SET applied_revision=revision,deferred_reason=$4,deferred_detail=$5 WHERE namespace=$1 AND entity_key=$2 AND revision=$3",
          [namespace, row.entityKey, record.revision, error.reason, error.message.slice(0, 500)]);
      } else {
        await db.execute("UPDATE user_state_record SET deferred_reason='projection-error',deferred_detail=$4 WHERE namespace=$1 AND entity_key=$2 AND revision=$3",
          [namespace, row.entityKey, record.revision, String(error).slice(0, 500)]);
        console.warn("[user-state] stored shared state but could not project it into local content", error);
      }
    }
  }

  if (touchedLastReadNovels.size) {
    await db.execute(`UPDATE novel
      SET last_read_at=(SELECT MAX(read_at) FROM chapter WHERE novel_id=novel.id)
      WHERE id IN (SELECT value FROM json_each($1))`, [JSON.stringify([...touchedLastReadNovels])]);
  }

  await db.execute("DELETE FROM work_metadata_dirty");
  if (dirtyBefore.length) {
    await db.execute(`INSERT INTO work_metadata_dirty(plugin_id,path)
      SELECT json_extract(value,'$.pluginId'),json_extract(value,'$.path') FROM json_each($1) WHERE true
      ON CONFLICT(plugin_id,path) DO NOTHING`, [JSON.stringify(dirtyBefore)]);
  }
  return effects;
}

/** Metadata/import callers use this inside their existing transaction. */
export async function deferUserStateForNovelInDb(db: UserStateDb, novelId: number): Promise<void> {
  if (!await hasUserStateSchema(db)) return;
  await refreshUnattemptedUserStateIdentitiesInDb(db, novelId);
  const [work] = await db.select<{ pluginId: string; sourceNovelId: string | null; novelPath: string }[]>(
    "SELECT plugin_id AS pluginId,source_novel_id AS sourceNovelId,path AS novelPath FROM novel WHERE id=$1", [novelId]);
  if (work && work.pluginId !== "local") {
    const sourceNovelId = nonEmptySourceId(work.sourceNovelId);
    const reopened = await db.execute(`UPDATE user_state_record SET applied_revision=0,deferred_reason=NULL,deferred_detail=NULL WHERE
      deferred_reason IS NOT NULL AND
      COALESCE(json_extract(payload,'$.entity.kind'),'')<>'library' AND
      json_extract(payload,'$.entity.work.pluginId')=$1 AND
      (json_extract(payload,'$.entity.work.novelPath')=$3 OR
        ($2 IS NOT NULL AND lower(json_extract(payload,'$.entity.work.sourceNovelId'))=lower($2)))`,
      [work.pluginId, sourceNovelId, work.novelPath]);
    let hasWaiting = reopened.rowsAffected > 0;
    if (!hasWaiting) {
      const [waiting] = await db.select<{ waiting: number }[]>(
        `SELECT 1 AS waiting FROM user_state_record
         WHERE applied_revision<revision
           AND COALESCE(json_extract(payload,'$.entity.kind'),'')<>'library'
           AND json_extract(payload,'$.entity.work.pluginId')=$1
           AND (json_extract(payload,'$.entity.work.novelPath')=$3
             OR ($2 IS NOT NULL AND lower(json_extract(payload,'$.entity.work.sourceNovelId'))=lower($2)))
         LIMIT 1`,
        [work.pluginId, sourceNovelId, work.novelPath],
      );
      hasWaiting = Boolean(waiting);
    }
    if (hasWaiting) {
      requestUserStateDeferredApply(db);
    }
  }
}
