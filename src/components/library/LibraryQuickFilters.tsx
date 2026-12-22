import { useShallow } from "zustand/react/shallow";
import type { LibraryNovelSummary } from "../../db/queries/novel";
import { useTranslation } from "../../i18n";
import { useLibraryStore } from "../../store/library";
import { canonicalNovelStatusLabel } from "../novel/novel-detail-model";
import { ChipButton } from "../ChipButton";
import { IconButton } from "../IconButton";
import { SelectIcon } from "../ui/icons";
import { useLibraryFilterFlags } from "./LibraryViewOptions";

export interface LibraryQuickFilterSource {
  active: boolean;
  label?: string | null;
  onClear?: () => void;
}

export interface LibraryQuickFilterSelection {
  active?: boolean;
  disabled?: boolean;
  onToggle: () => void;
}

interface LibraryQuickFiltersProps {
  counts: LibraryNovelSummary;
  onClear: () => void;
  selection?: LibraryQuickFilterSelection;
  source: LibraryQuickFilterSource;
}

/**
 * One-tap Unread and Downloaded filters, active filter chips, and Clear.
 * All other filter, sort, and display options live in the app bar's View options button.
 */
export function LibraryQuickFilters({
  counts,
  onClear,
  selection,
  source,
}: LibraryQuickFiltersProps) {
  const { t } = useTranslation();
  const flags = useLibraryFilterFlags(counts);
  const {
    selectedStatuses,
    selectedTags,
    setTagMatchMode,
    tagMatchMode,
    toggleStatus,
    toggleTag,
  } = useLibraryStore(
    useShallow((s) => ({
      selectedStatuses: s.selectedStatuses,
      selectedTags: s.selectedTags,
      setTagMatchMode: s.setTagMatchMode,
      tagMatchMode: s.tagMatchMode,
      toggleStatus: s.toggleStatus,
      toggleTag: s.toggleTag,
    })),
  );
  const quickFlags = flags.filter((flag) => flag.id === "unread" || flag.id === "downloaded");
  const activeExtraFlags = flags.filter(
    (flag) => flag.id !== "unread" && flag.id !== "downloaded" && flag.active,
  );
  const activeCount =
    flags.filter((flag) => flag.active).length +
    (source.active ? 1 : 0) +
    selectedStatuses.length +
    selectedTags.length;
  const selectionActive = selection?.active ?? false;
  const selectionDisabled = selection?.disabled ?? false;

  return (
    <div className="norea-library-filter-row">
      <div
        aria-label={t("library.filters.label")}
        className="norea-library-chips"
        role="group"
      >
        {quickFlags.map((flag) => (
          <ChipButton
            className="norea-library-chip"
            key={flag.id}
            onClick={() => flag.set(!flag.active)}
            selected={flag.active}
          >
            {t(flag.labelKey)}
          </ChipButton>
        ))}
        {activeExtraFlags.map((flag) => (
          <ChipButton
            className="norea-library-chip"
            key={flag.id}
            onClick={() => flag.set(false)}
            selected
          >
            {t(flag.labelKey)}
          </ChipButton>
        ))}
        {source.active && source.label ? (
          <ChipButton
            className="norea-library-chip"
            key="source"
            onClick={() => source.onClear?.()}
            selected
          >
            {source.label}
          </ChipButton>
        ) : null}
        {selectedStatuses.map((status) => (
          <ChipButton
            className="norea-library-chip"
            key={`status:${status}`}
            onClick={() => toggleStatus(status)}
            selected
          >
            {canonicalNovelStatusLabel(status, t)}
          </ChipButton>
        ))}
        {selectedTags.length >= 2 ? (
          <ChipButton
            aria-label={t(
              tagMatchMode === "or"
                ? "library.tagFilters.switchToAnd"
                : "library.tagFilters.switchToOr",
            )}
            className="norea-library-chip"
            key="tag-match-mode"
            onClick={() =>
              setTagMatchMode(tagMatchMode === "or" ? "and" : "or")
            }
            tone="accent"
          >
            {t(
              tagMatchMode === "or"
                ? "library.tagFilters.quickOr"
                : "library.tagFilters.quickAnd",
            )}
          </ChipButton>
        ) : null}
        {selectedTags.map((tag) => (
          <ChipButton
            className="norea-library-chip"
            key={`tag:${tag}`}
            onClick={() => toggleTag(tag)}
            selected
          >
            {tag}
          </ChipButton>
        ))}
        {activeCount > 0 ? (
          <ChipButton className="norea-library-chip" onClick={onClear}>
            {t("common.clear")}
          </ChipButton>
        ) : null}
      </div>
      {selection ? (
        <IconButton
          active={selectionActive}
          aria-pressed={selectionActive}
          disabled={selectionDisabled}
          label={t(selectionActive ? "selection.exit" : "library.selection.start")}
          onClick={selection.onToggle}
          size="lg"
        >
          <SelectIcon />
        </IconButton>
      ) : null}
    </div>
  );
}
