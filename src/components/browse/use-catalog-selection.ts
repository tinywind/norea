import { useCallback, useEffect, useState } from "react";
import { useOverlayBackNavigation } from "../../lib/android-back-navigation";

interface CatalogSelectionOptions<T> {
  active: boolean;
  items: readonly T[];
  keyOf: (item: T) => string;
  /** Changing the scope clears the current selection and leaves selection mode. */
  scopeKey: string;
}

/**
 * Loaded-catalog selection matching the library's selection lifecycle:
 * toggling an item while idle enters selection mode and automatically leaves it
 * when the last item is unchecked; entering explicitly keeps selection open until Exit.
 */
export function useCatalogSelection<T>({
  active,
  items,
  keyOf,
  scopeKey,
}: CatalogSelectionOptions<T>) {
  const [selected, setSelected] = useState<ReadonlyMap<string, T>>(() => new Map());
  const [selecting, setSelecting] = useState(false);
  const selectionMode = selecting || selected.size > 0;

  const exit = useCallback(() => {
    setSelected(new Map());
    setSelecting(false);
  }, []);

  useEffect(() => {
    setSelected(new Map());
    setSelecting(false);
  }, [scopeKey]);

  useEffect(() => {
    if (!active) {
      setSelected(new Map());
      setSelecting(false);
    }
  }, [active]);

  useOverlayBackNavigation(active && selectionMode, exit);

  const enter = useCallback(
    (item?: T) => {
      setSelecting(true);
      if (item) {
        setSelected((current) => new Map(current).set(keyOf(item), item));
      }
    },
    [keyOf],
  );

  const toggle = useCallback(
    (item: T) => {
      const key = keyOf(item);
      setSelected((current) => {
        const next = new Map(current);
        if (next.has(key)) next.delete(key);
        else next.set(key, item);
        return next;
      });
    },
    [keyOf],
  );

  const selectAll = useCallback(() => {
    setSelecting(true);
    setSelected(new Map(items.map((item) => [keyOf(item), item])));
  }, [items, keyOf]);

  const deselectAll = useCallback(() => {
    setSelected(new Map());
  }, []);

  const allSelected =
    items.length > 0 &&
    selected.size >= items.length &&
    items.every((item) => selected.has(keyOf(item)));

  return {
    allSelected,
    deselectAll,
    enter,
    exit,
    selectAll,
    selected,
    selectionMode,
    toggle,
  };
}
