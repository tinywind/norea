import { isAbortError } from "../abort";
import { applySharedReaderState, useReaderStore } from "../../store/reader";
import { recordInstalledWorkMetadata } from "./works";
import type { InstalledNovelMetadata } from "../work-metadata";
import { contentServerRequest, ContentServerError, ContentServerTransportError, normalizeContentServerUrl } from "./client";
import { publishNovelMigrationSourceHold } from "./deletion-exclusions";
import {
  compactIncomingMigrationReceipts,
  completeAbsentIncomingMigrations,
  getIncomingMigrationCursor,
  incomingMigrationFromLineage,
  listIncomingMigrationSummaries,
  parseWorkMigrationFeedSummary,
  parseWorkMigrationLineage,
  readIncomingMigration,
  rememberIncomingMigrationPage,
  saveIncomingMigration,
  workMigrationSummaryFromLineage,
  type IncomingMigration,
  type IncomingMigrationSummary,
  type WorkMigrationFeedSummary,
  type WorkMigrationLineage,
} from "./migration-feed-state";
import {
  applyIncomingNovelMigration,
  IncomingNovelMigrationRetryableError,
  repairCompletedIncomingMigrationCovers,
  type ResolvedIncomingNovelMigration,
} from "./incoming-novel-migration";

const PAGE_SIZE = 5;
const SUMMARY_PAGE_SIZE = 100;

export interface IncomingMigrationSyncResult { applied: number; pending: number; error?: string; retryable?: boolean }

export class PendingIncomingMigrationError extends Error {
  constructor(readonly count: number, reason?: string, readonly retryable = false) {
    super(`Received work migration is pending for ${count} work(s). Existing local data were retained.${reason ? ` ${reason}` : ""}`);
    this.name = "PendingIncomingMigrationError";
  }
}

/** Follow approved active edges before touching local files, including clients that missed several migrations. */
export function resolveIncomingNovelMigration(entry: WorkMigrationLineage, entries: readonly WorkMigrationLineage[]): ResolvedIncomingNovelMigration {
  if (!entry.active || !entry.fullDecisionCoverage) throw new Error("The received migration does not contain an active, complete chapter decision list.");
  const bySource = new Map<string, WorkMigrationLineage[]>();
  for (const value of entries) {
    if (!value.active) continue;
    const found = bySource.get(value.sourceWork.id) ?? [];
    if (!found.some(previous => previous.operationId === value.operationId)) found.push(value);
    bySource.set(value.sourceWork.id, found);
  }
  const chain = [entry];
  const seen = new Set([entry.sourceWork.id]);
  let targetWork = entry.targetWork;
  let chapterDecisions = entry.chapterDecisions.map(decision => ({ ...decision }));
  for (;;) {
    if (seen.has(targetWork.id)) throw new Error("The received work migration history contains a cycle.");
    seen.add(targetWork.id);
    const successors = bySource.get(targetWork.id) ?? [];
    if (successors.length > 1) throw new Error("The received work migration history has conflicting targets.");
    const successor = successors[0];
    if (!successor) break;
    if (!successor.fullDecisionCoverage) throw new Error("A later work migration does not contain the complete chapter decisions.");
    if (successor.sourceWork.identity.pluginId !== targetWork.identity.pluginId ||
      successor.sourceWork.identity.novelId !== targetWork.identity.novelId ||
      successor.sourceWork.identity.novelPath !== targetWork.identity.novelPath) {
      throw new Error("A later work migration changed its source identity.");
    }
    const byPath = new Map(successor.chapterDecisions.map(decision => [decision.sourceChapterPath, decision]));
    const byNumber = new Map<string, typeof successor.chapterDecisions>();
    for (const next of successor.chapterDecisions) {
      if (next.sourceChapterNumber === null) continue;
      const number = String(Number(next.sourceChapterNumber));
      const found = byNumber.get(number) ?? [];
      found.push(next); byNumber.set(number, found);
    }
    const previousEdge = chain.at(-1)!;
    chapterDecisions = chapterDecisions.map(decision => {
      if (decision.targetChapterPath === null) return decision;
      let next = byPath.get(decision.targetChapterPath);
      if (!next && decision.targetChapterNumber !== null) {
        const number = String(Number(decision.targetChapterNumber));
        const candidates = byNumber.get(number) ?? [];
        const candidate = candidates.length === 1 ? candidates[0] : undefined;
        const alias = decision.targetChapterPath.startsWith("norea-folder:") || candidate?.sourceChapterPath.startsWith("norea-folder:");
        const beforePayload = previousEdge.mappings.find(mapping => mapping.target &&
          (mapping.target.chapterPath === decision.targetChapterPath || (mapping.target.chapterNumber !== null && String(Number(mapping.target.chapterNumber)) === number)));
        const afterPayload = candidate && successor.mappings.find(mapping => mapping.source.chapterPath === candidate.sourceChapterPath ||
          (mapping.source.chapterNumber !== null && String(Number(mapping.source.chapterNumber)) === number));
        const stablePayload = !beforePayload || !afterPayload || beforePayload.target?.id === afterPayload.source.id;
        const stableMetadata = targetWork.metadata.chapters[number] !== undefined &&
          targetWork.metadata.chapters[number] === successor.sourceWork.metadata.chapters[number];
        if (candidate && alias && decision.targetMetadataVerified && candidate.sourceMetadataVerified && stableMetadata && stablePayload) next = candidate;
      }
      if (!next) throw new Error("A later work migration does not explain an earlier mapped chapter.");
      return { ...decision, targetChapterPath: next.targetChapterPath, targetChapterNumber: next.targetChapterNumber,
        discardSourceContent: next.targetChapterPath !== null && (decision.discardSourceContent || next.discardSourceContent) ? true : undefined,
        targetMetadataVerified: next.targetMetadataVerified };
    });
    chain.push(successor);
    targetWork = successor.targetWork;
  }
  return { sourceWork: entry.sourceWork, targetWork, chapterDecisions, targetMappings: chain.at(-1)!.mappings, chain };
}

function pageValue(
  value: unknown,
  after: number,
  maxItems: number,
  summaryView: boolean,
): { items: WorkMigrationFeedSummary[]; cursor: number; hasMore: boolean } {
  if (!value || typeof value !== "object" || !("items" in value) || !Array.isArray(value.items) || value.items.length > maxItems ||
    !("cursor" in value) || !Number.isSafeInteger(value.cursor) || Number(value.cursor) < after ||
    !("hasMore" in value) || typeof value.hasMore !== "boolean") throw new Error("Invalid work migration page.");
  const items = value.items.map(item =>
    summaryView ? parseWorkMigrationFeedSummary(item) : workMigrationSummaryFromLineage(parseWorkMigrationLineage(item)),
  );
  let previous = after;
  for (const item of items) {
    if (item.sequence <= previous || item.sequence > Number(value.cursor)) throw new Error("Work migration events are out of order.");
    previous = item.sequence;
  }
  if (value.hasMore && (!items.length || Number(value.cursor) <= after)) throw new Error("Work migration pagination did not advance.");
  return { items, cursor: Number(value.cursor), hasMore: value.hasMore };
}

async function rememberPage(server: string, items: readonly WorkMigrationFeedSummary[], cursor: number): Promise<void> {
  await rememberIncomingMigrationPage(server, items, cursor);
  for (const entry of items) if (entry.active) publishNovelMigrationSourceHold(server, entry.sourceWork.identity);
}

async function refreshReceivedMigration(
  server: string,
  token: string,
  record: IncomingMigration,
  summaryFeed: boolean,
  assertCurrent: () => void,
  signal: AbortSignal,
): Promise<{ record: IncomingMigration; lineage: WorkMigrationLineage }> {
  signal.throwIfAborted(); assertCurrent();
  const path = `/work-migrations/${encodeURIComponent(record.operationId)}${summaryFeed ? "?view=replay" : ""}`;
  const value = await contentServerRequest<unknown>(server, path, { token, signal });
  signal.throwIfAborted(); assertCurrent();
  const entry = parseWorkMigrationLineage(value);
  if (entry.operationId !== record.operationId || entry.sequence < record.sequence) throw new Error("The current work migration history moved backwards.");
  const next = incomingMigrationFromLineage(server, entry, record);
  await saveIncomingMigration(next);
  return { record: next, lineage: entry };
}

function collectReachableActiveOperationIds(
  initialTargetWorkId: string,
  summaries: readonly IncomingMigrationSummary[],
): string[] {
  const bySource = new Map<string, IncomingMigrationSummary[]>();
  for (const item of summaries) {
    if (!item.lineage.active) continue;
    const list = bySource.get(item.lineage.sourceWork.id) ?? [];
    list.push(item);
    bySource.set(item.lineage.sourceWork.id, list);
  }
  const visitedWorks = new Set<string>();
  const operationIds = new Set<string>();
  const queue = [initialTargetWorkId];
  while (queue.length) {
    const workId = queue.pop()!;
    if (visitedWorks.has(workId)) continue;
    visitedWorks.add(workId);
    for (const successor of bySource.get(workId) ?? []) {
      operationIds.add(successor.operationId);
      queue.push(successor.lineage.targetWork.id);
    }
  }
  return [...operationIds];
}

function isRetryableDatabaseError(error: unknown): boolean {
  if (error == null) return false;
  const message = error instanceof Error ? error.message : String(error);
  return /(?:pool timed out|database is (?:locked|busy)|SQLITE_(?:BUSY|LOCKED)|code:\s*(?:5|6)\b)/i.test(message);
}

function summaryFromIncomingMigration(record: IncomingMigration): IncomingMigrationSummary {
  return {
    version: record.version,
    serverUrl: record.serverUrl,
    operationId: record.operationId,
    sequence: record.sequence,
    source: record.source,
    target: record.target,
    status: record.status,
    lineage: {
      ...(record.lineage.legacyOperationId === undefined ? {} : { legacyOperationId: record.lineage.legacyOperationId }),
      active: record.lineage.active,
      sourceWork: { id: record.lineage.sourceWork.id, identity: record.lineage.sourceWork.identity },
      targetWork: { id: record.lineage.targetWork.id, identity: record.lineage.targetWork.identity },
    },
    ...(record.error === undefined ? {} : { error: record.error }),
  };
}

/** Persist every source hold before ordinary metadata or body uploads can restore an old work. */
export async function syncIncomingNovelMigrations(
  serverUrl: string,
  token: string,
  assertCurrent: () => void = () => undefined,
  retryBlocked = true,
  signal = new AbortController().signal,
): Promise<IncomingMigrationSyncResult> {
  const server = normalizeContentServerUrl(serverUrl);
  signal.throwIfAborted(); assertCurrent();
  const capabilities = await contentServerRequest<{
    workMigrationLineageVersion?: number;
    workMigrationFeedSummaryVersion?: number;
  }>(server, "/capabilities", { token, signal });
  if (capabilities.workMigrationLineageVersion !== 1) throw new Error("Update the content server before synchronizing work migrations.");
  const summaryFeed = capabilities.workMigrationFeedSummaryVersion === 1;
  await compactIncomingMigrationReceipts(server);
  let cursor = await getIncomingMigrationCursor(server);
  const pageLimit = summaryFeed ? SUMMARY_PAGE_SIZE : PAGE_SIZE;
  for (;;) {
    signal.throwIfAborted(); assertCurrent();
    const raw = await contentServerRequest<unknown>(
      server,
      `/work-migrations?after=${cursor}&limit=${pageLimit}${summaryFeed ? "&view=summary" : ""}`,
      { token, signal },
    );
    const page = pageValue(raw, cursor, pageLimit, summaryFeed);
    signal.throwIfAborted(); assertCurrent();
    await rememberPage(server, page.items, page.cursor);
    cursor = page.cursor;
    if (!page.hasMore) break;
  }
  let applied = 0;
  const installedTargets = new Map<string, InstalledNovelMetadata>();
  const allSummaries = await listIncomingMigrationSummaries(server, true);
  const summariesByOperationId = new Map(allSummaries.map(summary => [summary.operationId, summary]));
  const pendingSummaries = allSummaries
    .filter(summary => summary.status !== "completed" && summary.status !== "inactive")
    .sort((left, right) => left.sequence - right.sequence);
  const eligiblePending = pendingSummaries.filter(
    summary => !(summary.status === "blocked" && !retryBlocked && !isRetryableDatabaseError(summary.error)),
  );
  const completedAbsent = new Set(
    eligiblePending.length
      ? await completeAbsentIncomingMigrations(
          server,
          eligiblePending.map(summary => summary.operationId),
        )
      : [],
  );
  for (const operationId of completedAbsent) {
    applied++;
    const previous = summariesByOperationId.get(operationId);
    if (previous) {
      summariesByOperationId.set(operationId, { ...previous, status: "completed", error: undefined });
    }
  }
  for (const savedSummary of eligiblePending) {
    if (completedAbsent.has(savedSummary.operationId)) continue;
    const saved = await readIncomingMigration(server, savedSummary.operationId);
    if (!saved || (saved.status === "blocked" && !retryBlocked && !isRetryableDatabaseError(saved.error))) continue;
    let record = saved;
    try {
      const refreshedRoot = await refreshReceivedMigration(server, token, record, summaryFeed, assertCurrent, signal);
      record = refreshedRoot.record;
      summariesByOperationId.set(record.operationId, summaryFromIncomingMigration(record));
      if (record.status === "inactive" || record.status === "completed") continue;
      const loadedLineages = new Map<string, WorkMigrationLineage>([
        [refreshedRoot.lineage.operationId, refreshedRoot.lineage],
      ]);
      let resolved: ResolvedIncomingNovelMigration;
      for (;;) {
        const reachableIds = collectReachableActiveOperationIds(
          refreshedRoot.lineage.targetWork.id,
          [...summariesByOperationId.values()],
        ).filter(operationId => operationId !== record.operationId);
        const missingIds = reachableIds.filter(operationId => !loadedLineages.has(operationId));
        if (!missingIds.length) {
          resolved = resolveIncomingNovelMigration(refreshedRoot.lineage, [...loadedLineages.values()]);
          break;
        }
        for (const edgeId of missingIds) {
          const next = await readIncomingMigration(server, edgeId);
          if (!next) throw new Error("A later work migration is not saved locally.");
          const refreshedEdge = await refreshReceivedMigration(server, token, next, summaryFeed, assertCurrent, signal);
          summariesByOperationId.set(refreshedEdge.record.operationId, summaryFromIncomingMigration(refreshedEdge.record));
          loadedLineages.set(refreshedEdge.lineage.operationId, refreshedEdge.lineage);
        }
      }
      record = { ...record, status: "pending", error: undefined };
      await saveIncomingMigration(record);
      summariesByOperationId.set(record.operationId, summaryFromIncomingMigration(record));
      const expected = record;
      const commitChain = resolved.chain.map(workMigrationSummaryFromLineage);
      const assertLineageCurrent = async () => {
        signal.throwIfAborted(); assertCurrent();
        for (const edge of resolved.chain) {
          const path = `/work-migrations/${encodeURIComponent(edge.operationId)}${summaryFeed ? "?view=summary" : ""}`;
          const raw = await contentServerRequest<unknown>(server, path, { token, signal });
          const current = summaryFeed ? parseWorkMigrationFeedSummary(raw) : parseWorkMigrationLineage(raw);
          if (!current.active || current.sequence !== edge.sequence || current.operationId !== edge.operationId) {
            throw new Error("The server changed this work migration while local data were being prepared.");
          }
          // HTTP validation must not query the serialized database while a caller owns a transaction.
          // The complete saved chain is checked again using the raw commit connection below.
          incomingMigrationFromLineage(server, current, incomingMigrationFromLineage(server, edge));
        }
        signal.throwIfAborted(); assertCurrent();
      };
      const result = await applyIncomingNovelMigration(server, token, resolved, {
        signal,
        assertCurrent: () => { signal.throwIfAborted(); assertCurrent(); },
        beforeCommit: assertLineageCurrent,
        incomingMigrationCommit: {
          serverUrl: server,
          expectedOperationId: expected.operationId,
          expectedSequence: expected.sequence,
          chain: commitChain,
        },
      });
      if (result) {
        applySharedReaderState(() => useReaderStore.getState().mergeNovelReaderState({
          sourceNovelId: result.sourceNovelId, targetNovelId: result.targetNovelId,
          chapterIdMap: result.chapterIdMap, preferredLastReadChapterId: result.preferredLastReadChapterId,
        }));
        if (result.installedTargetMetadata) installedTargets.set(resolved.targetWork.id, result.installedTargetMetadata);
      }
      applied++;
      summariesByOperationId.set(record.operationId, { ...summaryFromIncomingMigration(record), status: "completed", error: undefined });
    } catch (error) {
      signal.throwIfAborted(); assertCurrent();
      if (isAbortError(error)) throw error;
      const status =
        error instanceof ContentServerTransportError ||
        error instanceof IncomingNovelMigrationRetryableError ||
        (error instanceof ContentServerError && (error.status >= 500 || error.status === 408 || error.status === 429)) ||
        isRetryableDatabaseError(error)
          ? "failed"
          : "blocked";
      const failedRecord: IncomingMigration = { ...record, status, error: error instanceof Error ? error.message : String(error) };
      await saveIncomingMigration(failedRecord);
      summariesByOperationId.set(failedRecord.operationId, summaryFromIncomingMigration(failedRecord));
    }
  }
  for (const installed of installedTargets.values()) {
    assertCurrent(); signal.throwIfAborted();
    await recordInstalledWorkMetadata(server, installed, installed.metadata.cover !== null);
  }
  const finalSummaries = await listIncomingMigrationSummaries(server, true);
  const repairedCovers = await repairCompletedIncomingMigrationCovers(
    server,
    token,
    finalSummaries,
    assertCurrent,
    signal,
  );
  if ((applied || repairedCovers) && typeof window !== "undefined") window.dispatchEvent(new Event("norea-content-state-changed"));
  const pending = finalSummaries.filter(record => record.status !== "completed" && record.status !== "inactive");
  return {
    applied,
    pending: pending.length,
    ...(pending.length
      ? {
          error: pending[0]?.error,
          retryable: pending.some(
            record =>
              record.status === "pending" ||
              record.status === "failed" ||
              (record.status === "blocked" && isRetryableDatabaseError(record.error)),
          ),
        }
      : {}),
  };
}
