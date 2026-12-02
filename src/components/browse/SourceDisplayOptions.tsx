import { Radio, Stack } from "@mantine/core";
import { useId } from "react";
import { useTranslation } from "../../i18n";
import {
  LIBRARY_DISPLAY_MODE_LABEL_KEYS,
  LIBRARY_DISPLAY_MODES,
} from "../../lib/library-settings-options";
import {
  MAX_SOURCE_NOVELS_PER_ROW,
  MIN_SOURCE_NOVELS_PER_ROW,
  useBrowseStore,
} from "../../store/browse";
import type { LibraryDisplayMode } from "../../store/library";
import { IconButton } from "../IconButton";
import { MinusIcon, PlusIcon } from "../ui/icons";

interface CatalogDisplayOptionsProps {
  columnsLabelId: string;
  displayMode: LibraryDisplayMode;
  novelsPerRow: number;
  onDisplayModeChange: (mode: LibraryDisplayMode) => void;
  onNovelsPerRowChange: (novelsPerRow: number) => void;
  t: ReturnType<typeof useTranslation>["t"];
}

function renderCatalogDisplayOptions({
  columnsLabelId,
  displayMode,
  novelsPerRow,
  onDisplayModeChange,
  onNovelsPerRowChange,
  t,
}: CatalogDisplayOptionsProps) {
  const listMode = displayMode === "list";

  return (
    <Stack className="norea-source-display-options" gap="lg">
      <Radio.Group
        label={t("librarySettings.displayMode")}
        onChange={(value) => onDisplayModeChange(value as LibraryDisplayMode)}
        value={displayMode}
      >
        <Stack className="norea-source-option-list" gap={0}>
          {LIBRARY_DISPLAY_MODES.map((mode) => (
            <Radio
              key={mode}
              label={t(LIBRARY_DISPLAY_MODE_LABEL_KEYS[mode])}
              value={mode}
            />
          ))}
        </Stack>
      </Radio.Group>
      <div className="norea-source-stepper-row">
        <span className="norea-source-stepper-label" id={columnsLabelId}>
          {t("librarySettings.novelsPerRow")}
        </span>
        <div
          aria-labelledby={columnsLabelId}
          className="norea-source-stepper"
          role="group"
        >
          <IconButton
            disabled={listMode || novelsPerRow <= MIN_SOURCE_NOVELS_PER_ROW}
            label={t("library.viewOptions.fewerColumns")}
            onClick={() => onNovelsPerRowChange(novelsPerRow - 1)}
            size="lg"
          >
            <MinusIcon size="1.125rem" />
          </IconButton>
          <output aria-live="polite" className="norea-source-stepper-value">
            {novelsPerRow}
          </output>
          <IconButton
            disabled={listMode || novelsPerRow >= MAX_SOURCE_NOVELS_PER_ROW}
            label={t("library.viewOptions.moreColumns")}
            onClick={() => onNovelsPerRowChange(novelsPerRow + 1)}
            size="lg"
          >
            <PlusIcon size="1.125rem" />
          </IconButton>
        </div>
      </div>
    </Stack>
  );
}

export function SourceDisplayOptions() {
  const { t } = useTranslation();
  const columnsLabelId = useId();
  const displayMode = useBrowseStore((state) => state.sourceDisplayMode);
  const setDisplayMode = useBrowseStore((state) => state.setSourceDisplayMode);
  const novelsPerRow = useBrowseStore((state) => state.sourceNovelsPerRow);
  const setNovelsPerRow = useBrowseStore((state) => state.setSourceNovelsPerRow);

  return renderCatalogDisplayOptions({
    columnsLabelId,
    displayMode,
    novelsPerRow,
    onDisplayModeChange: setDisplayMode,
    onNovelsPerRowChange: setNovelsPerRow,
    t,
  });
}

export function ServerDisplayOptions() {
  const { t } = useTranslation();
  const columnsLabelId = useId();
  const displayMode = useBrowseStore((state) => state.serverDisplayMode);
  const setDisplayMode = useBrowseStore((state) => state.setServerDisplayMode);
  const novelsPerRow = useBrowseStore((state) => state.serverNovelsPerRow);
  const setNovelsPerRow = useBrowseStore((state) => state.setServerNovelsPerRow);

  return renderCatalogDisplayOptions({
    columnsLabelId,
    displayMode,
    novelsPerRow,
    onDisplayModeChange: setDisplayMode,
    onNovelsPerRowChange: setNovelsPerRow,
    t,
  });
}
