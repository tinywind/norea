import { formatUserCategoryName } from "../UserCategoryName";
import { Skeleton, VisuallyHidden } from "@mantine/core";
import { memo, useMemo, type CSSProperties, type MouseEvent } from "react";
import type { LibraryNovel } from "../../db/queries/novel";
import type { DownloadGoalOfflineState } from "../../lib/download-goals/goal-offline-state";
import { useTranslation, type TranslationKey } from "../../i18n";
import { useLongPress } from "../../lib/use-long-press";
import { useNovelCoverSource } from "../../lib/use-novel-cover-source";
import type { LibraryDisplayMode } from "../../store/library";
import { ConsoleCover } from "../ConsolePrimitives";
import { ChapterCountBadges, CoverReadingProgress, DownloadedBadge, readingPercent, UnreadBadge } from "../ChapterCountBadges";
import { CheckIcon } from "../ui/icons";
import { ListRow } from "../ui/ListRow";

const LONG_PRESS_MS = 500;
const SKELETON_ITEMS = 12;
const LIBRARY_GRID_COLUMNS_CSS_VAR = "--norea-library-grid-columns";

export interface LibraryGridDisplayOptions {
  displayMode: LibraryDisplayMode;
  novelsPerRow: number;
  showDownloadBadges: boolean;
  showNumberBadges: boolean;
  showUnreadBadges: boolean;
}

export interface LibraryGridSelection {
  selectedIds?: ReadonlySet<number>;
  /** Taps toggle selection and every item shows its check state. */
  selectionMode?: boolean;
}

export interface LibraryGridActions {
  onActivate?: (id: number) => void;
  onLongPress?: (id: number) => void;
}

interface LibraryGridProps {
  actions?: LibraryGridActions;
  display: LibraryGridDisplayOptions;
  novels: readonly LibraryNovel[];
  /** Offline state of novels with a download goal in effect, shown on the downloaded badge. */
  offlineStates?: ReadonlyMap<number, DownloadGoalOfflineState>;
  /** Currently active category tab; omitted from item labels so the tab's own category is not repeated. */
  selectedCategoryId?: number | null;
  selection?: LibraryGridSelection;
}

interface LibraryItemDisplayOptions {
  displayMode: LibraryDisplayMode;
  showDownloadBadges: boolean;
  showNumberBadges: boolean;
  showUnreadBadges: boolean;
}

interface LibraryItemSelection {
  selected: boolean;
  selectionMode: boolean;
}

const ITEM_SELECTION_STATE = {
  idle: { selected: false, selectionMode: false },
  idleSelected: { selected: true, selectionMode: false },
  selectingUnchecked: { selected: false, selectionMode: true },
  selectingChecked: { selected: true, selectionMode: true },
} as const satisfies Record<string, LibraryItemSelection>;

function getItemSelectionState(selectionMode: boolean, selected: boolean): LibraryItemSelection {
  if (selectionMode) {
    return selected
      ? ITEM_SELECTION_STATE.selectingChecked
      : ITEM_SELECTION_STATE.selectingUnchecked;
  }
  return selected
    ? ITEM_SELECTION_STATE.idleSelected
    : ITEM_SELECTION_STATE.idle;
}

export function LibraryGrid({
  actions,
  display,
  novels,
  offlineStates,
  selectedCategoryId = null,
  selection,
}: LibraryGridProps) {
  const { displayMode, novelsPerRow, showDownloadBadges, showNumberBadges, showUnreadBadges } =
    display;
  const selectedIds = selection?.selectedIds;
  const selectionMode = selection?.selectionMode ?? false;
  const onActivate = actions?.onActivate;
  const onLongPress = actions?.onLongPress;

  // Preserve memoized item equality across renders when callers construct fresh option bags.
  const itemDisplay = useMemo<LibraryItemDisplayOptions>(
    () => ({
      displayMode,
      showDownloadBadges,
      showNumberBadges,
      showUnreadBadges,
    }),
    [displayMode, showDownloadBadges, showNumberBadges, showUnreadBadges],
  );
  const itemActions = useMemo<LibraryGridActions>(
    () => ({
      onActivate,
      onLongPress,
    }),
    [onActivate, onLongPress],
  );

  if (displayMode === "list") {
    return (
      <ul className="norea-library-list">
        {novels.map((novel, index) => (
          <li key={novel.id}>
            <LibraryListRow
              actions={itemActions}
              display={itemDisplay}
              index={index}
              novel={novel}
              offlineState={offlineStates?.get(novel.id)}
              selectedCategoryId={selectedCategoryId}
              selection={getItemSelectionState(selectionMode, selectedIds?.has(novel.id) ?? false)}
            />
          </li>
        ))}
      </ul>
    );
  }

  return (
    <ul
      className="norea-library-grid"
      data-mode={displayMode}
      style={
        {
          [LIBRARY_GRID_COLUMNS_CSS_VAR]: novelsPerRow,
        } as CSSProperties
      }
    >
      {novels.map((novel, index) => (
        <li className="norea-library-grid-item" key={novel.id}>
          <LibraryCard
            actions={itemActions}
            display={itemDisplay}
            index={index}
            novel={novel}
            offlineState={offlineStates?.get(novel.id)}
            selectedCategoryId={selectedCategoryId}
            selection={getItemSelectionState(selectionMode, selectedIds?.has(novel.id) ?? false)}
          />
          {selectionMode || !onLongPress ? null : (
            <SelectToggle name={novel.name} onSelect={() => onLongPress(novel.id)} />
          )}
        </li>
      ))}
    </ul>
  );
}

/** Placeholder items in the current display mode while the library loads. */
export function LibraryGridSkeleton({
  displayMode,
  label,
  novelsPerRow,
}: {
  displayMode: LibraryDisplayMode;
  label: string;
  novelsPerRow: number;
}) {
  const items = Array.from({ length: SKELETON_ITEMS }, (_, index) => index);
  return (
    <div aria-busy="true" aria-label={label} role="status">
      {displayMode === "list" ? (
        <ul aria-hidden="true" className="norea-library-list">
          {items.map((index) => (
            <li className="norea-library-skeleton-row" key={index}>
              <Skeleton height="3.75rem" radius="sm" width="2.5rem" />
              <span className="norea-library-skeleton-lines">
                <Skeleton height="0.75rem" radius="sm" width="60%" />
                <Skeleton height="0.625rem" radius="sm" width="35%" />
              </span>
            </li>
          ))}
        </ul>
      ) : (
        <ul
          aria-hidden="true"
          className="norea-library-grid"
          data-mode={displayMode}
          style={{ [LIBRARY_GRID_COLUMNS_CSS_VAR]: novelsPerRow } as CSSProperties}
        >
          {items.map((index) => (
            <li className="norea-library-skeleton-card" key={index}>
              <Skeleton className="norea-library-skeleton-cover" radius="sm" />
              {displayMode === "comfortable" ? (
                <>
                  <Skeleton height="0.75rem" radius="sm" width="85%" />
                  <Skeleton height="0.625rem" radius="sm" width="50%" />
                </>
              ) : null}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

interface LibraryItemProps {
  actions: LibraryGridActions;
  display: LibraryItemDisplayOptions;
  index: number;
  novel: LibraryNovel;
  offlineState: DownloadGoalOfflineState | undefined;
  selectedCategoryId: number | null;
  selection: LibraryItemSelection;
}

/**
 * Selects a card with a pointer that can hover. It stays out of the tab
 * order: keyboard users enter selection mode from the overflow menu.
 */
function SelectToggle({ name, onSelect }: { name: string; onSelect: () => void }) {
  const { t } = useTranslation();
  return (
    <button
      aria-label={t("library.selection.selectNamed", { name })}
      className="norea-library-select-toggle norea-state-layer"
      onClick={onSelect}
      tabIndex={-1}
      type="button"
    >
      <CheckIcon size="1rem" />
    </button>
  );
}

function SelectionCheck({ selected }: { selected: boolean }) {
  return (
    <span
      aria-hidden="true"
      className="norea-library-check"
      data-checked={selected ? "true" : undefined}
    >
      {selected ? <CheckIcon size="1rem" /> : null}
    </span>
  );
}

/** Click and long-press handlers for a library item button. */
function useLibraryItemPress(
  novelId: number,
  onActivate?: (id: number) => void,
  onLongPress?: (id: number) => void,
) {
  const longPress = useLongPress(
    onLongPress ? () => onLongPress(novelId) : undefined,
    LONG_PRESS_MS,
  );

  return {
    ...longPress.handlers,
    "data-pressing": longPress.pressing ? "true" : undefined,
    onClick: (event: MouseEvent<HTMLButtonElement>) => {
      if (longPress.consumeFired()) {
        event.preventDefault();
        return;
      }
      onActivate?.(novelId);
    },
  };
}

const LibraryCard = memo(function LibraryCard({
  actions,
  display,
  index,
  novel,
  offlineState,
  selectedCategoryId,
  selection,
}: LibraryItemProps) {
  const { displayMode, showDownloadBadges, showNumberBadges, showUnreadBadges } = display;
  const { selected, selectionMode } = selection;
  const { t } = useTranslation();
  const press = useLibraryItemPress(novel.id, actions.onActivate, actions.onLongPress);
  const coverSource = useNovelCoverSource(novel, { allowSourceFallback: true });
  const progress = readingPercent(novel.readingProgress);
  const coverOnly = displayMode === "cover-only";
  const author = getCreatorLabel(novel, t);
  const categoryText = formatVisibleCategories(novel, selectedCategoryId);

  return (
    <button
      aria-pressed={selectionMode ? selected : undefined}
      className="norea-library-card norea-state-layer"
      data-selected={selected ? "true" : undefined}
      type="button"
      {...press}
    >
      <span className="norea-library-card-cover">
        <span aria-hidden={coverOnly ? undefined : true}>
          <ConsoleCover alt={novel.name} height="auto" src={coverSource} width="100%" />
        </span>
        {coverOnly ? (
          <LibraryBadges
            display={display}
            index={index}
            novel={novel}
            offlineState={offlineState}
          />
        ) : showUnreadBadges && novel.chaptersUnread > 0 ? (
          <UnreadBadge count={novel.chaptersUnread} />
        ) : null}
        <CoverReadingProgress decorative progress={progress} />
        {selectionMode ? <SelectionCheck selected={selected} /> : null}
        {displayMode === "compact" ? (
          <span className="norea-library-card-overlay">
            <span className="norea-library-card-title">{novel.name}</span>
          </span>
        ) : null}
      </span>
      {displayMode === "comfortable" ? (
        <span className="norea-library-card-text">
          <span className="norea-library-card-title">{novel.name}</span>
          <span className="norea-library-card-author">{author}</span>
        </span>
      ) : null}
      {!coverOnly ? (
        <span className="norea-library-card-meta">
          {showNumberBadges ? <NumberBadge index={index} /> : null}
          {showDownloadBadges ? <DownloadedBadge count={novel.chaptersDownloaded} state={offlineState} /> : null}
          {categoryText ? (
            <span
              aria-label={t("categories.listLabel", { categories: categoryText })}
              className="norea-library-card-categories norea-user-category-name"
              title={categoryText}
            >
              {categoryText}
            </span>
          ) : null}
        </span>
      ) : null}
      {progress > 0 ? (
        <VisuallyHidden>{t("library.grid.readPercent", { progress })}</VisuallyHidden>
      ) : null}
    </button>
  );
});

const LibraryListRow = memo(function LibraryListRow({
  actions,
  display,
  index,
  novel,
  offlineState,
  selectedCategoryId,
  selection,
}: LibraryItemProps) {
  const { selected, selectionMode } = selection;
  const { t } = useTranslation();
  const press = useLibraryItemPress(novel.id, actions.onActivate, actions.onLongPress);
  const coverSource = useNovelCoverSource(novel, { allowSourceFallback: true });
  const progress = readingPercent(novel.readingProgress);
  const categoryText = formatVisibleCategories(novel, selectedCategoryId);

  return (
    <ListRow
      aria-pressed={selectionMode ? selected : undefined}
      className="norea-library-row"
      leading={
        <span aria-hidden="true" className="norea-library-row-cover">
          <ConsoleCover alt={novel.name} height={60} src={coverSource} width={40} />
          {selectionMode ? <SelectionCheck selected={selected} /> : null}
        </span>
      }
      selected={selected}
      subtitle={
        <>
          <span className="norea-library-row-author">{getCreatorLabel(novel, t)}</span>
          {categoryText ? (
            <span
              aria-label={t("categories.listLabel", { categories: categoryText })}
              className="norea-library-row-categories norea-user-category-name"
              title={categoryText}
            >
              {categoryText}
            </span>
          ) : null}
          <span
            aria-hidden="true"
            className="norea-library-row-progress"
            style={{ "--norea-library-progress": `${progress}%` } as CSSProperties}
          />
          <VisuallyHidden>{t("library.grid.readPercent", { progress })}</VisuallyHidden>
        </>
      }
      title={novel.name}
      trailing={
        <LibraryBadges
          display={display}
          index={index}
          novel={novel}
          offlineState={offlineState}
        />
      }
      {...press}
    />
  );
});

interface LibraryBadgesProps {
  display: LibraryItemDisplayOptions;
  index: number;
  novel: LibraryNovel;
  offlineState: DownloadGoalOfflineState | undefined;
}

function LibraryBadges({ display, index, novel, offlineState }: LibraryBadgesProps) {
  return (
    <span className="norea-library-badges">
      {display.showNumberBadges ? <NumberBadge index={index} /> : null}
      <ChapterCountBadges
        downloaded={novel.chaptersDownloaded}
        unread={novel.chaptersUnread}
        offlineState={offlineState}
        showDownloaded={display.showDownloadBadges}
        showUnread={display.showUnreadBadges}
      />
    </span>
  );
}

function NumberBadge({ index }: { index: number }) {
  return <span aria-hidden="true" className="norea-library-badge" data-kind="number">{index + 1}</span>;
}

function formatVisibleCategories(
  novel: LibraryNovel,
  selectedCategoryId: number | null,
): string {
  const categories = novel.categories;
  if (!categories || categories.length === 0) return "";
  return categories
    .filter((category) => selectedCategoryId === null || category.id !== selectedCategoryId)
    .map((category) => formatUserCategoryName(category.name))
    .join(", ");
}

function getCreatorLabel(
  novel: LibraryNovel,
  t: (key: TranslationKey) => string,
) {
  return (
    novel.author?.trim() ||
    (novel.isLocal ? t("library.grid.local") : (novel.pluginName ?? novel.pluginId))
  );
}
