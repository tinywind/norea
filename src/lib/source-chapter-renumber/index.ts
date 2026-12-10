import { invokeDbMutation, invokeDbQuery, type DbReadMode } from "../../db/ipc";
import { base64ToBytes, bytesToBase64 } from "../base64";
import { chapterStorageRelativeDir, novelStorageRelativeDir } from "../chapter-storage-path";
import type { ChapterStorageTransferPreparation } from "../chapter-storage-transfer";
import type { ChapterItem } from "../plugins/types";
import { isStorageId } from "../storage-id";
import { isTauriRuntime } from "../tauri-runtime";
import { workMetadataOperation } from "../work-metadata";
import { MAX_NOVEL_COVER_BYTES } from "../work-metadata/schema";

export const SOURCE_CHAPTER_RENUMBER_PREFIX = "norea-source-chapter-renumber:";
export const SERVER_CHAPTER_RENUMBER_PREFIX = "norea-content-chapter-number-reconciliation:";

export interface RenumberWork {
  id: number;
  pluginId: string;
  sourceNovelId: string;
  path: string;
}

export interface StoredRenumberChapter {
  id: number;
  path: string;
  chapterNumber: string | null;
  position: number;
  directory: string | null;
  isDownloaded: number;
  isStatelessPlaceholder?: boolean;
}

export interface ServerChapterNumberReconciliationPlan {
  changes: SourceChapterNumberChange[];
  supersededPlaceholderIds: number[];
}

export interface SourceRenumberWorkInspection {
  work: RenumberWork;
  hasComposition: boolean;
  pendingJournalPayloads: string[];
  storedChapters: StoredRenumberChapter[];
}

export interface FlushAndReadRenumberWorkResult {
  work: RenumberWork;
  storedChapters: StoredRenumberChapter[];
  metadataFingerprint: string | null;
}

export interface SourceChapterNumberChange {
  id: number;
  path: string;
  chapterNumber: string;
  nextPath: string;
  nextChapterNumber: string;
  sourceRelativeDir: string;
  targetRelativeDir: string;
  isDownloaded: boolean;
}

export interface ChapterNumberMapping {
  chapterPath: string;
  from: string;
  to: string;
}

export interface ServerChapterRenumberJob {
  version: 1;
  operationId: string;
  serverUrl: string;
  identity: { pluginId: string; novelId: string; novelPath: string };
  mappings: ChapterNumberMapping[];
  status: "pending" | "completed";
  createdAt: number;
  request?: {
    operationId: string;
    expectedWorkRevision: string;
    mappings: ChapterNumberMapping[];
  };
}

export interface ChapterRenumberCoverWrite { fileName: string; sha256: string }
export interface ChapterRenumberMetadataFile {
  path: string;
  body: string | null;
  sha256: string | null;
  nextSha256: string;
}

export interface SourceChapterRenumberJournal {
  version: 1 | 2;
  operationId: string;
  phase: "preparing" | "committed";
  work: RenumberWork;
  changes: SourceChapterNumberChange[];
  metadataBody: string | null;
  metadataFingerprint: string | null;
  serverUrl: string | null;
  preparation?: ChapterStorageTransferPreparation;
  metadataFiles?: ChapterRenumberMetadataFile[];
}

const DECIMAL_CHAPTER_NUMBER_PATTERN = /^\d+(?:\.\d+)?$/;

export const FULL_CATALOG_RENUMBER_REQUIRED_MESSAGE =
  "Chapter numbers changed. Refresh the complete chapter list before continuing.";

export class ChapterNumberReconciliationFullCatalogRequiredError extends Error {
  constructor(message = FULL_CATALOG_RENUMBER_REQUIRED_MESSAGE) {
    super(message);
    this.name = "ChapterNumberReconciliationFullCatalogRequiredError";
  }
}

export function canonicalChapterNumber(value: unknown): string | null {
  if ((typeof value !== "string" && typeof value !== "number") ||
      !DECIMAL_CHAPTER_NUMBER_PATTERN.test(String(value))) return null;
  const number = Number(value);
  return Number.isFinite(number) && DECIMAL_CHAPTER_NUMBER_PATTERN.test(String(number)) ? String(number) : null;
}

function byKey<T>(rows: readonly T[], key: (row: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const row of rows) {
    const value = key(row);
    groups.set(value, [...(groups.get(value) ?? []), row]);
  }
  return groups;
}

function only<T>(rows: readonly T[] | undefined): T | undefined {
  if (rows && rows.length > 1) throw new Error("Source chapter identity is ambiguous; no chapter numbers were changed.");
  return rows?.[0];
}

function collectSourceChapterNumberChanges(
  work: RenumberWork,
  stored: readonly StoredRenumberChapter[],
  incoming: readonly Pick<ChapterItem, "path" | "chapterNumber" | "sourceChapterId">[],
): SourceChapterNumberChange[] {
  if (!incoming.length) return [];
  const paths = byKey(stored, chapter => chapter.path);
  const incomingPaths = byKey(incoming, chapter => chapter.path);
  const sourceIds = byKey(incoming.filter(chapter => canonicalChapterNumber(chapter.sourceChapterId) !== null),
    chapter => canonicalChapterNumber(chapter.sourceChapterId)!);
  const numbers = incoming.map(chapter => chapter.chapterNumber);
  const minimum = numbers.reduce((value, number) => Math.min(value, number), Infinity);
  const maximum = numbers.reduce((value, number) => Math.max(value, number), -Infinity);
  const matchedIds = new Set<number>();
  const changes: SourceChapterNumberChange[] = [];
  for (const chapter of incoming) {
    if ((incomingPaths.get(chapter.path)?.length ?? 0) !== 1) {
      throw new Error("Source chapter paths are not unique; no chapter numbers were changed.");
    }
    const nextNumber = canonicalChapterNumber(chapter.chapterNumber);
    if (nextNumber === null) throw new Error("Source chapter number is invalid.");
    let matched = only(paths.get(chapter.path));
    if (!matched) {
      const current = only(paths.get("norea-folder:" + nextNumber));
      if (current && canonicalChapterNumber(current.chapterNumber) === nextNumber) matched = current;
    }
    const sourceId = canonicalChapterNumber(chapter.sourceChapterId);
    if (!matched && sourceId !== null && (Number(sourceId) < minimum || Number(sourceId) > maximum)) {
      if (sourceIds.get(sourceId)?.length !== 1) {
        throw new Error("Source chapter IDs are ambiguous; no chapter numbers were changed.");
      }
      const legacy = only(paths.get("norea-folder:" + sourceId));
      if (legacy && canonicalChapterNumber(legacy.chapterNumber) === sourceId) matched = legacy;
    }
    if (!matched) continue;
    if (matchedIds.has(matched.id)) throw new Error("Several source chapters match one stored chapter.");
    matchedIds.add(matched.id);
    const previousNumber = canonicalChapterNumber(matched.chapterNumber);
    if (previousNumber === null || previousNumber === nextNumber) continue;
    if (stored.filter(row => canonicalChapterNumber(row.chapterNumber) === previousNumber).length !== 1) {
      throw new Error("A previous chapter number is ambiguous; no chapter numbers were changed.");
    }
    const sourceRelativeDir = chapterStorageRelativeDir(
      { pluginId: work.pluginId, sourceNovelId: work.sourceNovelId },
      { chapterNumber: previousNumber, position: matched.position },
    );
    if (matched.directory && matched.directory !== sourceRelativeDir) {
      throw new Error("A stored chapter directory does not match its number; no chapter numbers were changed.");
    }
    const targetRelativeDir = chapterStorageRelativeDir(
      { pluginId: work.pluginId, sourceNovelId: work.sourceNovelId },
      { chapterNumber: nextNumber, position: 1 },
    );
    changes.push({
      id: matched.id, path: matched.path, chapterNumber: previousNumber,
      nextPath: chapter.path, nextChapterNumber: nextNumber,
      sourceRelativeDir, targetRelativeDir, isDownloaded: Boolean(matched.isDownloaded),
    });
  }
  return changes;
}

/**
 * Checks whether a partial or full incoming chapter slice matches any stored chapter at a
 * different number, without validating target occupancy against chapters outside the slice.
 */
export function hasSourceChapterNumberChanges(
  work: RenumberWork,
  stored: readonly StoredRenumberChapter[],
  incoming: readonly Pick<ChapterItem, "path" | "chapterNumber" | "sourceChapterId">[],
): boolean {
  return collectSourceChapterNumberChanges(work, stored, incoming).length > 0;
}

/** Exact paths win. Numeric source IDs only recover old, out-of-range folder placeholders. */
export function planSourceChapterNumberChanges(
  work: RenumberWork,
  stored: readonly StoredRenumberChapter[],
  incoming: readonly Pick<ChapterItem, "path" | "chapterNumber" | "sourceChapterId">[],
): SourceChapterNumberChange[] {
  const changes = collectSourceChapterNumberChanges(work, stored, incoming);
  if (!changes.length) return [];
  assertSourceChapterNumberChangesSupported(changes);
  const changedIds = new Set(changes.map(change => change.id));
  const targets = new Set<string>();
  const targetDirs = new Set<string>();
  for (const change of changes) {
    if (targets.has(change.nextChapterNumber) || targetDirs.has(change.targetRelativeDir)) {
      throw new Error("Chapter number changes target the same chapter number; no chapter numbers were changed.");
    }
    targets.add(change.nextChapterNumber);
    targetDirs.add(change.targetRelativeDir);
    if (stored.some(chapter => chapter.id !== change.id && (
      chapter.path === change.nextPath ||
      (!changedIds.has(chapter.id) && (
        canonicalChapterNumber(chapter.chapterNumber) === change.nextChapterNumber ||
        chapter.directory === change.targetRelativeDir
      ))
    ))) {
      throw new Error("A chapter number or path is already assigned; no chapter numbers were changed.");
    }
  }
  return changes;
}

/** Server proofs may bind a legacy folder only by its exact, unique old number. */
export function assertChapterNumberMappings(mappings: readonly ChapterNumberMapping[]): void {
  const from = new Set<string>();
  const to = new Set<string>();
  const paths = new Set<string>();
  for (const mapping of mappings) {
    if (!mapping || typeof mapping.chapterPath !== "string" ||
        typeof mapping.from !== "string" || typeof mapping.to !== "string" ||
        mapping.from === mapping.to || from.has(mapping.from) || to.has(mapping.to) ||
        paths.has(mapping.chapterPath)) {
      throw new Error("Server chapter number mapping is invalid or ambiguous.");
    }
    from.add(mapping.from); to.add(mapping.to); paths.add(mapping.chapterPath);
  }
  assertSourceChapterNumberChangesSupported(mappings.map(mapping => ({
    chapterNumber: mapping.from, nextChapterNumber: mapping.to, nextPath: mapping.chapterPath,
  })));
}

export function planServerChapterNumberReconciliation(
  work: RenumberWork,
  stored: readonly StoredRenumberChapter[],
  mappings: readonly ChapterNumberMapping[],
): ServerChapterNumberReconciliationPlan {
  assertChapterNumberMappings(mappings);
  const byFrom = new Map(mappings.map(mapping => [mapping.from, mapping]));
  const byPath = new Map(mappings.map(mapping => [mapping.chapterPath, mapping]));
  const byNumber = new Map<string, StoredRenumberChapter[]>();
  const storedByPath = new Map<string, StoredRenumberChapter[]>();
  for (const row of stored) {
    const number = canonicalChapterNumber(row.chapterNumber);
    if (number !== null) {
      const list = byNumber.get(number);
      if (list) list.push(row);
      else byNumber.set(number, [row]);
    }
    const pathList = storedByPath.get(row.path);
    if (pathList) pathList.push(row);
    else storedByPath.set(row.path, [row]);
  }
  const supersededPlaceholderIds: number[] = [];
  const supersededIdSet = new Set<number>();
  for (const mapping of mappings) {
    const fromRows = byNumber.get(mapping.from);
    const toRows = byNumber.get(mapping.to);
    if (fromRows?.length !== 1 || toRows?.length !== 1) continue;
    const fromRow = fromRows[0]!;
    const toRow = toRows[0]!;
    if (fromRow.id === toRow.id) continue;
    if (fromRow.path !== "norea-folder:" + mapping.from) continue;
    if (fromRow.isDownloaded || !fromRow.isStatelessPlaceholder) continue;
    const targetMatchesPath = toRow.path === mapping.chapterPath && (storedByPath.get(mapping.chapterPath)?.length ?? 0) === 1;
    const targetMatchesPlaceholder = !byFrom.has(mapping.to) && toRow.path === "norea-folder:" + mapping.to && (storedByPath.get(mapping.chapterPath)?.length ?? 0) === 0;
    if (!targetMatchesPath && !targetMatchesPlaceholder) continue;
    const expectedSourceDir = chapterStorageRelativeDir(
      { pluginId: work.pluginId, sourceNovelId: work.sourceNovelId },
      { chapterNumber: mapping.from, position: fromRow.position },
    );
    if (fromRow.directory && fromRow.directory !== expectedSourceDir) continue;
    supersededIdSet.add(fromRow.id);
    supersededPlaceholderIds.push(fromRow.id);
  }
  const remaining = supersededIdSet.size ? stored.filter(row => !supersededIdSet.has(row.id)) : stored;
  const satisfiedFrom = new Set<string>();
  for (const row of remaining) {
    const pathMapping = byPath.get(row.path);
    if (pathMapping && canonicalChapterNumber(row.chapterNumber) === pathMapping.to) {
      satisfiedFrom.add(pathMapping.from);
    }
  }
  const original = new Map(remaining.map(row => [row.id, row]));
  const translated = remaining.map(row => {
    const number = canonicalChapterNumber(row.chapterNumber);
    const pathMapping = byPath.get(row.path);
    if (pathMapping) {
      if (number !== pathMapping.from && number !== pathMapping.to) {
        throw new Error("Server chapter mapping does not match the stored chapter number.");
      }
      if (number === pathMapping.to) return row;
    }
    const mapping = number === null ? undefined : byFrom.get(number);
    if (!mapping) return row;
    if (row.path !== mapping.chapterPath && row.path !== "norea-folder:" + mapping.from) {
      if (satisfiedFrom.has(mapping.from)) return row;
      throw new Error("Server chapter mapping conflicts with a stored source path.");
    }
    return { ...row, path: mapping.chapterPath };
  });
  const changes = planSourceChapterNumberChanges(work, translated, mappings.map(mapping => ({
    path: mapping.chapterPath, chapterNumber: Number(mapping.to), sourceChapterId: mapping.from,
  }))).map(change => ({ ...change, path: original.get(change.id)!.path }));
  return { changes, supersededPlaceholderIds };
}

export function planServerChapterNumberChanges(
  work: RenumberWork,
  stored: readonly StoredRenumberChapter[],
  mappings: readonly ChapterNumberMapping[],
): SourceChapterNumberChange[] {
  return planServerChapterNumberReconciliation(work, stored, mappings).changes;
}

export function assertSourceChapterNumberChangesSupported(changes: readonly Pick<SourceChapterNumberChange, "chapterNumber" | "nextChapterNumber" | "nextPath">[]): void {
  if (changes.length > 10_000) throw new Error("Chapter number reconciliation supports at most 10000 mappings.");
  for (const change of changes) {
    if (![change.chapterNumber, change.nextChapterNumber].every(value => canonicalChapterNumber(value) === value &&
        Number.isSafeInteger(Number(value)) && Number(value) > 0)) {
      throw new Error("Chapter number reconciliation requires positive safe integer numbers.");
    }
    if (!change.nextPath.trim() || change.nextPath.length > 4096 || change.nextPath.startsWith("norea-folder:")) {
      throw new Error("Chapter number reconciliation requires an actual source path of at most 4096 characters.");
    }
  }
}

export async function inspectSourceRenumberWork(
  pluginId: string,
  path: string,
  options?: { readMode?: DbReadMode; sourceNovelId?: string },
): Promise<SourceRenumberWorkInspection | null> {
  return invokeDbQuery<SourceRenumberWorkInspection | null>(
    "db_source_renumber_inspect_work",
    {
      pluginId,
      path,
      ...(options?.sourceNovelId ? { sourceNovelId: options.sourceNovelId } : {}),
      ...(options?.readMode ? { readMode: options.readMode } : {}),
    },
  );
}

export async function readRenumberChapters(
  novelId: number,
  readMode?: DbReadMode,
): Promise<StoredRenumberChapter[]> {
  return invokeDbQuery<StoredRenumberChapter[]>(
    "db_source_renumber_read_chapters",
    { novelId, ...(readMode ? { readMode } : {}) },
  );
}

export async function listSourceChapterRenumberJournals(
  workId?: number,
  readMode?: DbReadMode,
): Promise<string[]> {
  return invokeDbQuery<string[]>("db_source_renumber_list_journals", {
    workId: workId ?? null,
    ...(readMode ? { readMode } : {}),
  });
}

export async function flushAndReadRenumberWork(
  work: RenumberWork,
): Promise<FlushAndReadRenumberWorkResult> {
  return invokeDbMutation<FlushAndReadRenumberWorkResult>(
    "db_source_renumber_flush_and_read_work",
    {
      input: {
        workId: work.id,
        pluginId: work.pluginId,
        path: work.path,
        sourceNovelId: work.sourceNovelId,
      },
    },
  );
}

export function renumberJournalKey(operationId: string): string {
  return SOURCE_CHAPTER_RENUMBER_PREFIX + operationId;
}

function metadataPath(work: RenumberWork): string {
  return novelStorageRelativeDir({ pluginId: work.pluginId, sourceNovelId: work.sourceNovelId }) + "/novel.json";
}

const COVER_FILE_NAME = /^cover\.(?:avif|bmp|gif|img|jpe?g|png|svg|webp)$/i;
const SHA256 = /^[a-f0-9]{64}$/;

async function bodySha256(body: string): Promise<string> {
  const bytes = base64ToBytes(body);
  const digest = await crypto.subtle.digest("SHA-256", Uint8Array.from(bytes).buffer);
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
}

function validateMetadataFiles(job: SourceChapterRenumberJournal): void {
  if (job.version === 1 && job.metadataFiles !== undefined ||
      job.version === 2 && (!Array.isArray(job.metadataFiles) || job.metadataFiles.length !== 1)) {
    throw new Error("Stored chapter reconciliation metadata backup is invalid.");
  }
  const root = novelStorageRelativeDir({ pluginId: job.work.pluginId, sourceNovelId: job.work.sourceNovelId });
  for (const file of job.metadataFiles ?? []) {
    const name = typeof file?.path === "string" ? file.path.slice(root.length + 1) : "";
    if (!file || file.path !== root + "/" + name || !COVER_FILE_NAME.test(name) ||
        !SHA256.test(file.nextSha256) ||
        file.body === null && file.sha256 !== null ||
        file.body !== null && (typeof file.body !== "string" || typeof file.sha256 !== "string" || !SHA256.test(file.sha256))) {
      throw new Error("Stored chapter reconciliation cover identity is invalid.");
    }
    if (file.body !== null) {
      if (file.body.length > Math.ceil(MAX_NOVEL_COVER_BYTES / 3) * 4) throw new Error("Stored cover backup exceeds the byte limit.");
      try {
        const bytes = base64ToBytes(file.body);
        if (bytes.length > MAX_NOVEL_COVER_BYTES || bytesToBase64(bytes) !== file.body) throw new Error("Invalid encoding");
      } catch {
        throw new Error("Stored cover backup encoding is invalid.");
      }
    }
  }
}

export function parseSourceChapterRenumberJournal(payload: string): SourceChapterRenumberJournal {
  const job = JSON.parse(payload) as SourceChapterRenumberJournal;
  if (![1, 2].includes(job.version) || typeof job.operationId !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(job.operationId) ||
      !["preparing", "committed"].includes(job.phase) || !job.work || !Number.isSafeInteger(job.work.id) || job.work.id <= 0 ||
      !isStorageId(job.work.pluginId) || !isStorageId(job.work.sourceNovelId) || typeof job.work.path !== "string" || !job.work.path ||
      !Array.isArray(job.changes) || !job.changes.length ||
      (job.metadataBody !== null && typeof job.metadataBody !== "string") ||
      (job.metadataFingerprint !== null && typeof job.metadataFingerprint !== "string") ||
      (job.serverUrl !== null && typeof job.serverUrl !== "string")) {
    throw new Error("Stored chapter number reconciliation is invalid; existing files were retained.");
  }
  validateMetadataFiles(job);
  const ids = new Set<number>();
  const sources = new Set<string>();
  const targets = new Set<string>();
  const nextPaths = new Set<string>();
  for (const change of job.changes) {
    const from = canonicalChapterNumber(change.chapterNumber);
    const to = canonicalChapterNumber(change.nextChapterNumber);
    const root = novelStorageRelativeDir({ pluginId: job.work.pluginId, sourceNovelId: job.work.sourceNovelId });
    if (!Number.isSafeInteger(change.id) || change.id <= 0 || ids.has(change.id) ||
        typeof change.path !== "string" || !change.path || typeof change.nextPath !== "string" || !change.nextPath ||
        nextPaths.has(change.nextPath) ||
        from === null || to === null || from === to || from !== change.chapterNumber || to !== change.nextChapterNumber ||
        change.sourceRelativeDir !== root + "/" + from || change.targetRelativeDir !== root + "/" + to ||
        typeof change.isDownloaded !== "boolean" || sources.has(change.sourceRelativeDir) || targets.has(change.targetRelativeDir)) {
      throw new Error("Stored chapter number mapping is invalid; existing files were retained.");
    }
    ids.add(change.id); sources.add(change.sourceRelativeDir); targets.add(change.targetRelativeDir); nextPaths.add(change.nextPath);
  }
  assertSourceChapterNumberChangesSupported(job.changes);
  if (job.preparation) validateRenumberPreparation(job, job.preparation);
  if (job.phase === "committed" && isTauriRuntime() && !job.preparation) {
    throw new Error("Committed chapter number reconciliation has no storage receipt.");
  }
  return job;
}

export function validateRenumberPreparation(job: SourceChapterRenumberJournal, preparation: ChapterStorageTransferPreparation): void {
  if (preparation.token !== job.operationId || preparation.entries.length !== job.changes.length) {
    throw new Error("Chapter number storage receipt does not match its journal.");
  }
  const changes = new Map(job.changes.map(change => [String(change.id), change]));
  const seen = new Set<string>();
  for (const entry of preparation.entries) {
    const change = changes.get(entry.entryId);
    if (!change || seen.has(entry.entryId) || entry.sourceRelativeDir !== change.sourceRelativeDir ||
        entry.targetRelativeDir !== change.targetRelativeDir || entry.replacedTarget ||
        (entry.outcome !== "copiedSource" && entry.outcome !== "sourceNotDownloaded") ||
        (entry.outcome === "sourceNotDownloaded" && change.isDownloaded)) {
      throw new Error("Chapter number storage transfer could not preserve every existing download.");
    }
    seen.add(entry.entryId);
  }
}

export async function saveSourceChapterRenumberJournal(job: SourceChapterRenumberJournal): Promise<void> {
  await invokeDbMutation<void>("db_source_renumber_save_journal", { job });
}

export async function readSourceChapterRenumberJournal(
  operationId: string,
  readMode?: DbReadMode,
): Promise<SourceChapterRenumberJournal | null> {
  const payload = await invokeDbQuery<string | null>(
    "db_source_renumber_read_journal",
    { operationId, ...(readMode ? { readMode } : {}) },
  );
  return payload ? parseSourceChapterRenumberJournal(payload) : null;
}

export async function createSourceChapterRenumberJournal(
  work: RenumberWork,
  changes: SourceChapterNumberChange[],
  serverUrl: string | null,
  coverWrites: readonly ChapterRenumberCoverWrite[] = [],
  expectedFingerprint?: string | null,
): Promise<SourceChapterRenumberJournal> {
  assertSourceChapterNumberChangesSupported(changes);
  if (coverWrites.length > 1) throw new Error("Chapter reconciliation supports one incoming cover target.");
  const root = novelStorageRelativeDir({ pluginId: work.pluginId, sourceNovelId: work.sourceNovelId });
  const metadataFiles: ChapterRenumberMetadataFile[] = [];
  for (const write of coverWrites) {
    if (!COVER_FILE_NAME.test(write.fileName) || !SHA256.test(write.sha256)) throw new Error("Incoming chapter reconciliation cover is invalid.");
    const path = root + "/" + write.fileName;
    const snapshot = isTauriRuntime() ? await workMetadataOperation({ operation: "read", path }) : { body: null };
    const body = snapshot.body ?? null;
    if (body !== null && body.length > Math.ceil(MAX_NOVEL_COVER_BYTES / 3) * 4) throw new Error("Stored cover backup exceeds the byte limit.");
    metadataFiles.push({ path, body, sha256: body === null ? null : await bodySha256(body), nextSha256: write.sha256 });
  }
  const metadata = isTauriRuntime() ? await workMetadataOperation({ operation: "read", path: metadataPath(work) }) : { body: null };
  const raw = await invokeDbMutation<SourceChapterRenumberJournal>(
    "db_source_renumber_create_journal",
    {
      input: {
        operationId: crypto.randomUUID(),
        work,
        changes,
        metadataBody: metadata.body ?? null,
        serverUrl,
        ...(metadataFiles.length ? { metadataFiles } : {}),
        ...(expectedFingerprint !== undefined
          ? { expectedFingerprint }
          : {}),
      },
    },
  );
  return parseSourceChapterRenumberJournal(JSON.stringify(raw));
}

export async function applySourceChapterNumberChanges(
  novelId: number,
  job: SourceChapterRenumberJournal,
): Promise<void> {
  await invokeDbMutation<string[]>("db_source_renumber_apply_changes", {
    novelId,
    job,
  });
}

export async function commitSourceChapterRenumber(
  job: SourceChapterRenumberJournal,
): Promise<void> {
  await invokeDbMutation<void>("db_source_renumber_commit", { job });
}

/** Runs before storage scanning. The committed database phase decides which copy is authoritative. */
export async function recoverSourceChapterRenumbers(workId?: number): Promise<void> {
  await invokeDbMutation<void>("db_source_renumber_recover", {
    workId: workId ?? null,
  });
}

export async function finishSourceChapterRenumber(
  job: SourceChapterRenumberJournal,
): Promise<void> {
  await invokeDbMutation<void>("db_source_renumber_finish", {
    operationId: job.operationId,
  });
}
