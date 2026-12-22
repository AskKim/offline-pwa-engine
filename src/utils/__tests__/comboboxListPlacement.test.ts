/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { describe, expect, it } from 'vitest';
import {
  COMBOBOX_LIST_MAX_HEIGHT_PX,
  chooseComboboxListPlacement,
} from '../comboboxListPlacement';

describe('chooseComboboxListPlacement', () => {
  it('opens downward at the five-row cap when there is room below', () => {
    const result = chooseComboboxListPlacement({
      fieldTop: 30,
      fieldBottom: 72,
      bandTop: 0,
      bandBottom: 410,
    });
    expect(result.placement).toBe('bottom');
    expect(result.maxHeight).toBe(COMBOBOX_LIST_MAX_HEIGHT_PX);
  });

  it('opens upward when there is no room below and the list would hit the footer', () => {
    const result = chooseComboboxListPlacement({
      fieldTop: 300,
      fieldBottom: 342,
      bandTop: 0,
      bandBottom: 410,
    });
    expect(result.placement).toBe('top');
    expect(result.maxHeight).toBe(COMBOBOX_LIST_MAX_HEIGHT_PX);
  });

  it('caps the list to the room left when neither side fits five rows', () => {
    const result = chooseComboboxListPlacement({
      fieldTop: 100,
      fieldBottom: 142,
      bandTop: 0,
      bandBottom: 250,
    });
    expect(result.placement).toBe('bottom');
    expect(result.maxHeight).toBe(104);
  });
});
