/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * PART 1 — FOR HUMANS: Chooses how tall a dropdown list may be and whether it opens below or above
 * its field, so the whole list stays in the visible band clear of a dialog footer.
 * PART 2 — FOR AI / DEVELOPERS: Pure geometry helpers for the shared combobox picker; the component
 * measures the DOM and passes the numbers here.
 */

/** One option row on a touch phone (WCAG 44 px target). */
const COMBOBOX_LIST_ROW_HEIGHT_PX = 44;
/** About five rows at a time; the rest scroll inside the list. */
const COMBOBOX_LIST_MAX_ROWS = 5;
/** Five 44 px rows plus the list's top and bottom border. */
export const COMBOBOX_LIST_MAX_HEIGHT_PX = COMBOBOX_LIST_ROW_HEIGHT_PX * COMBOBOX_LIST_MAX_ROWS + 2;
/** Gap between the field row and the list. */
const COMBOBOX_LIST_GAP_PX = 4;

export interface ComboboxListPlacementInput {
  fieldTop: number;
  fieldBottom: number;
  bandTop: number;
  bandBottom: number;
  gap?: number;
  maxHeight?: number;
}

export interface ComboboxListPlacement {
  placement: 'top' | 'bottom';
  maxHeight: number;
  spaceBelow: number;
  spaceAbove: number;
}

/**
 * Opens below when five rows fit there. When they do not, it opens upward if there is more room
 * above than below; otherwise it stays below and caps to the room that is left. Either way the
 * list never extends past the band's bottom (the footer top when a dialog footer is present).
 */
export function chooseComboboxListPlacement({
  fieldTop,
  fieldBottom,
  bandTop,
  bandBottom,
  gap = COMBOBOX_LIST_GAP_PX,
  maxHeight = COMBOBOX_LIST_MAX_HEIGHT_PX,
}: ComboboxListPlacementInput): ComboboxListPlacement {
  const cap = Math.max(0, maxHeight);
  const spaceBelow = Math.max(0, bandBottom - fieldBottom - gap);
  const spaceAbove = Math.max(0, fieldTop - bandTop - gap);
  const placement: 'top' | 'bottom' =
    spaceBelow >= cap ? 'bottom' : spaceAbove > spaceBelow ? 'top' : 'bottom';
  const available = placement === 'top' ? spaceAbove : spaceBelow;
  return {
    placement,
    maxHeight: Math.min(cap, available),
    spaceBelow,
    spaceAbove,
  };
}
