/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * PART 1 — FOR HUMANS: Covers the weight-unit conversion guards that no engine test reached: a blank,
 * negative or impossible weight gives 0 grams, each supported unit converts to whole grams, and grams
 * convert back to raw decimal pounds and ounces.
 *
 * PART 2 — FOR AI / DEVELOPERS:
 *
 * Row M5 E7 of `docs/plans/workorder-coverage-repo-sweep-3.yaml`. The file has no string parser and no
 * unit words, so the row's three parser-shaped phrases do not apply here; these three cases cover the
 * seven dark statements instead: the early-return guards in `gramsFromPounds`, `gramsFromPoundsOunces`,
 * `gramsFromOunces` and `gramsFromKilograms`, plus the two reverse conversions.
 */

import { describe, expect, it } from 'vitest';
import {
  gramsFromKilograms,
  gramsFromOunces,
  gramsFromPounds,
  gramsFromPoundsOunces,
  ouncesFromGrams,
  poundsFromGrams,
} from '../primitives/weightUnits';

describe('weightUnits arms', () => {
  it('returns 0 grams for a blank, negative or non-finite weight', () => {
    expect(gramsFromPounds(0)).toBe(0);
    expect(gramsFromPounds(-5)).toBe(0);
    expect(gramsFromPounds(Number.NaN)).toBe(0);
    expect(gramsFromPounds(Number.POSITIVE_INFINITY)).toBe(0);
    expect(gramsFromPoundsOunces(0, 0)).toBe(0);
    expect(gramsFromPoundsOunces(-1, 8)).toBe(0);
    expect(gramsFromPoundsOunces(Number.NaN, 4)).toBe(0);
    expect(gramsFromPoundsOunces(10, Number.POSITIVE_INFINITY)).toBe(0);
    expect(gramsFromOunces(0)).toBe(0);
    expect(gramsFromOunces(-1)).toBe(0);
    expect(gramsFromOunces(Number.NaN)).toBe(0);
    expect(gramsFromKilograms(0)).toBe(0);
    expect(gramsFromKilograms(-2)).toBe(0);
    expect(gramsFromKilograms(Number.POSITIVE_INFINITY)).toBe(0);
  });

  it('converts each supported unit to whole grams', () => {
    expect(gramsFromPounds(10)).toBe(4536);
    expect(gramsFromPoundsOunces(10, 4)).toBe(4649);
    expect(gramsFromOunces(16)).toBe(454);
    expect(gramsFromKilograms(2.5)).toBe(2500);
  });

  it('converts grams back to raw decimal pounds and ounces', () => {
    expect(poundsFromGrams(4536)).toBeCloseTo(10, 3);
    expect(ouncesFromGrams(453.59237)).toBeCloseTo(16, 5);
  });
});
