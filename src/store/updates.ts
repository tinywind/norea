import { create } from "zustand";
import type { LibraryUpdatesScope } from "../db/queries/chapter";
import type {
  UpdateCheckFailure,
  UpdateCheckResult,
} from "../lib/updates/check-library-updates";

export interface UpdateCheckSummary {
  checkedNovels: number;
  deferredNovels: number;
  failures: UpdateCheckFailure[];
  newChapters: number;
  skippedNovels: number;
}

type UpdateCheckSummaryInput = Pick<
  UpdateCheckResult,
  "checkedNovels" | "deferredNovels" | "failures" | "newChapters" | "skippedNovels"
>;

interface UpdatesState {
  /** "new": chapters found by checks; "backlog": every unread chapter. */
  view: LibraryUpdatesScope;
  lastCheckResult: UpdateCheckSummary | null;
  /** A retry of some novels keeps the earlier failures of the novels it did not retry. */
  applyCheckResult: (
    result: UpdateCheckSummaryInput,
    retriedNovelIds?: readonly number[],
  ) => void;
  setView: (view: LibraryUpdatesScope) => void;
}

function toSummary(result: UpdateCheckSummaryInput): UpdateCheckSummary {
  return {
    checkedNovels: result.checkedNovels,
    deferredNovels: result.deferredNovels,
    failures: result.failures,
    newChapters: result.newChapters,
    skippedNovels: result.skippedNovels,
  };
}

export const useUpdatesStore = create<UpdatesState>((set) => ({
  view: "new",
  lastCheckResult: null,
  applyCheckResult: (result, retriedNovelIds) =>
    set((state) => {
      const summary = toSummary(result);
      return {
        lastCheckResult:
          retriedNovelIds && state.lastCheckResult
            ? {
                ...summary,
                failures: [
                  ...state.lastCheckResult.failures.filter(
                    (failure) => !retriedNovelIds.includes(failure.novelId),
                  ),
                  ...summary.failures,
                ],
              }
            : summary,
      };
    }),
  setView: (view) =>
    set((state) => (state.view === view ? state : { view })),
}));
