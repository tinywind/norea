import { Loader } from "@mantine/core";
import type { MouseEvent, ReactNode } from "react";
import { useTranslation } from "../../i18n";
import { useLongPress } from "../../lib/use-long-press";
import { CheckIcon } from "../ui/icons";

const LONG_PRESS_MS = 500;

export interface SelectableWorkCardSelection {
  /** Enters selection mode with this work when idle, or toggles it while selecting. */
  onSelect: () => void;
  selected: boolean;
  selectionMode: boolean;
  /** Shows the pointer-hover select ring on cover-grid cards when not selecting. */
  showHoverToggle?: boolean;
}

interface SelectableWorkCardProps {
  /** The cover and text inside the card's primary button. */
  children: ReactNode;
  /** The primary button's class, matching each grid or list row look. */
  className: string;
  disabled?: boolean;
  name: string;
  onOpen: () => void;
  pending?: boolean;
  selection: SelectableWorkCardSelection;
}

/**
 * Work card or row matching the library's interaction model: tap opens (or toggles
 * while selecting), long-press enters or toggles selection mode, and fine pointers
 * reveal a hover selection ring on cover cards.
 */
export function SelectableWorkCard({
  children,
  className,
  disabled = false,
  name,
  onOpen,
  pending = false,
  selection,
}: SelectableWorkCardProps) {
  const { t } = useTranslation();
  const { onSelect, selected, selectionMode, showHoverToggle = false } = selection;
  const longPress = useLongPress(disabled ? undefined : onSelect, LONG_PRESS_MS);

  return (
    <div
      className="norea-selectable-work-card"
      data-pending={pending ? "true" : undefined}
    >
      <button
        {...longPress.handlers}
        aria-busy={pending || undefined}
        aria-label={
          selectionMode ? t("library.selection.selectNamed", { name }) : undefined
        }
        aria-pressed={selectionMode ? selected : undefined}
        className={className}
        data-pressing={longPress.pressing ? "true" : undefined}
        data-selected={selected ? "true" : undefined}
        disabled={disabled && !selectionMode}
        onClick={(event: MouseEvent<HTMLButtonElement>) => {
          if (longPress.consumeFired()) {
            event.preventDefault();
            return;
          }
          if (selectionMode) {
            onSelect();
            return;
          }
          onOpen();
        }}
        onContextMenu={(event) => {
          event.preventDefault();
        }}
        type="button"
      >
        {children}
      </button>
      {pending ? (
        <span
          aria-label={t("quickAdd.adding", { name })}
          className="norea-quick-add-pending"
          role="status"
        >
          <Loader color="currentColor" size="sm" />
        </span>
      ) : null}
      {!selectionMode && showHoverToggle && !disabled && !pending ? (
        <button
          aria-label={t("library.selection.selectNamed", { name })}
          className="norea-selectable-work-select-toggle norea-state-layer"
          onClick={onSelect}
          tabIndex={-1}
          type="button"
        >
          <CheckIcon size="1rem" />
        </button>
      ) : null}
    </div>
  );
}
