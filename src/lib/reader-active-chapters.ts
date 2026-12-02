export interface ActiveReaderSession {
  novelId: number;
  chapterId: number;
}

const activeIds = new Set<number>();
const listeners = new Set<(removedIds: readonly number[]) => void>();
let activeSession: ActiveReaderSession | null = null;
const sessionListeners = new Set<(session: ActiveReaderSession | null) => void>();

function notifySessionListeners(): void {
  const snapshot = activeSession ? { ...activeSession } : null;
  for (const listener of sessionListeners) {
    listener(snapshot);
  }
}

/** Records the chapters currently displayed or pre-rendered by the active reader page. */
export function setActiveReaderChapters(
  ids: readonly number[],
  novelId?: number | null,
): void {
  const next = new Set<number>();
  let primaryChapterId: number | null = null;
  for (const id of ids) {
    if (Number.isInteger(id) && id > 0) {
      if (primaryChapterId === null) primaryChapterId = id;
      next.add(id);
    }
  }
  const removed: number[] = [];
  for (const id of activeIds) {
    if (!next.has(id)) removed.push(id);
  }
  activeIds.clear();
  for (const id of next) activeIds.add(id);

  const nextNovelId =
    next.size === 0
      ? null
      : novelId !== undefined
        ? Number.isInteger(novelId) && novelId !== null && novelId > 0
          ? novelId
          : null
        : activeSession?.novelId ?? null;
  const nextSession =
    nextNovelId !== null && primaryChapterId !== null
      ? { novelId: nextNovelId, chapterId: primaryChapterId }
      : null;
  const sessionChanged =
    activeSession?.novelId !== nextSession?.novelId ||
    activeSession?.chapterId !== nextSession?.chapterId;
  activeSession = nextSession;

  if (removed.length > 0) {
    for (const listener of listeners) listener(removed);
  }
  if (sessionChanged) {
    notifySessionListeners();
  }
}

export function clearActiveReaderChapters(): void {
  setActiveReaderChapters([], null);
}

export function getActiveReaderChapterIds(): ReadonlySet<number> {
  return new Set(activeIds);
}

export function getActiveReaderSession(): ActiveReaderSession | null {
  return activeSession ? { ...activeSession } : null;
}

export function getActiveReaderNovelId(): number | null {
  return activeSession?.novelId ?? null;
}

export function getActiveReaderChapterId(): number | null {
  return activeSession?.chapterId ?? null;
}

/** Notifies listeners whenever one or more chapters leave the active reader protection set. */
export function subscribeActiveReaderChapters(
  listener: (removedIds: readonly number[]) => void,
): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Notifies listeners whenever the active reader opens a novel/chapter or closes. */
export function subscribeActiveReaderSession(
  listener: (session: ActiveReaderSession | null) => void,
): () => void {
  sessionListeners.add(listener);
  return () => {
    sessionListeners.delete(listener);
  };
}
