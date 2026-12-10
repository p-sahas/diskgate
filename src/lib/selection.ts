export function computeRangeIndices(
  anchor: number | null,
  current: number
): [number, number] {
  if (anchor === null || anchor < 0) {
    return [current, current];
  }
  return anchor <= current ? [anchor, current] : [current, anchor];
}

export interface SelectionSummary {
  selectableCount: number;
  selectedCount: number;
  allSelected: boolean;
  someSelected: boolean;
}

export function getSelectionSummary<T>(
  items: T[],
  isSelectable: (item: T) => boolean,
  isSelected: (item: T) => boolean
): SelectionSummary {
  let selectableCount = 0;
  let selectedCount = 0;

  for (const item of items) {
    if (!isSelectable(item)) continue;
    selectableCount++;
    if (isSelected(item)) {
      selectedCount++;
    }
  }

  return {
    selectableCount,
    selectedCount,
    allSelected: selectableCount > 0 && selectedCount === selectableCount,
    someSelected: selectedCount > 0 && selectedCount < selectableCount,
  };
}

export function shouldIgnoreRowClick(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  return Boolean(target.closest("button, a, input, select, textarea, label"));
}

export function clearShiftTextSelection(shiftKey: boolean): void {
  if (!shiftKey) return;
  try {
    window.getSelection()?.removeAllRanges();
  } catch {
    // Ignore selection errors in restricted environments
  }
}
