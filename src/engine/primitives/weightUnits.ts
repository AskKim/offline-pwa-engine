/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * PART 1 — FOR HUMANS: The one place that says how many grams are in a pound and an ounce, and how a
 * pound figure is turned into grams. Every weight the app reads, stores, prints or exports goes
 * through here, so 10 lb is 4,536 g wherever it is read, printed or exported, with no second
 * constant anywhere.
 *
 * PART 2 — FOR AI / DEVELOPERS:
 *
 * Weight unit constants and conversions for the whole tree, in `src/engine/primitives`.
 *
 * It lives in the engine because the engine's own CSV and archive codecs need it and the engine may
 * not import the app's domain layer. The app's weight helper re-exports nothing from here: it imports
 * these symbols, so the app and the engine share one constant instead of two that drift (the engine
 * used to carry `28.3495231` beside the app's `28.349523125`).
 *
 * The rounding rule, stated once:
 *   - **A stored weight is whole grams.** `gramsFromPounds` and `gramsFromPoundsOunces` round with
 *     `Math.round`, so 10 lb stores 4,536 g (4,535.9237 → 4,536) and 10 lb 4 oz stores 4,649 g.
 *   - **Every pound figure is computed from those whole grams**, never from the decimal pounds a
 *     person typed, so a value shown after a round trip is the value that will be shown again.
 *   - **Pounds are displayed to one decimal place** (`10.0 lbs`) by `formatWeight`. The ARBA `lbs.oz`
 *     dot form is not a decimal — its two digits are ounces — and pound-per-day rates keep their own
 *     three-decimal convention, because a rate of 0.1 lb/day is not a weight.
 *
 * No React, no DOM, no storage, no clock.
 */

/** Grams in one international avoirdupois pound (exact by definition). */
export const GRAMS_PER_POUND = 453.59237;

/** Grams in one international avoirdupois ounce (exact by definition: 1/16 lb). */
export const GRAMS_PER_OUNCE = 28.349523125;

/** Whole grams from a decimal pound figure, using the one rounding rule. */
export function gramsFromPounds(pounds: number): number {
  if (!Number.isFinite(pounds) || pounds <= 0) return 0;
  return Math.round(pounds * GRAMS_PER_POUND);
}

/** Whole grams from pounds and ounces, using the one rounding rule. */
export function gramsFromPoundsOunces(pounds: number, ounces: number): number {
  if (!Number.isFinite(pounds) || !Number.isFinite(ounces)) return 0;
  const total = pounds + ounces / 16;
  if (total <= 0) return 0;
  return Math.round(total * GRAMS_PER_POUND);
}

/** Whole grams from a decimal ounce figure, using the one rounding rule. */
export function gramsFromOunces(ounces: number): number {
  if (!Number.isFinite(ounces) || ounces <= 0) return 0;
  return Math.round(ounces * GRAMS_PER_OUNCE);
}

/** Raw decimal pounds for a gram count; the caller decides how many decimals to show. */
export function poundsFromGrams(grams: number): number {
  return grams / GRAMS_PER_POUND;
}

/** Raw decimal ounces for a gram count; the caller decides how many decimals to show. */
export function ouncesFromGrams(grams: number): number {
  return grams / GRAMS_PER_OUNCE;
}

/** Whole grams from a kilogram figure. Kept here so a mass conversion never hard-codes a factor. */
export function gramsFromKilograms(kilograms: number): number {
  if (!Number.isFinite(kilograms) || kilograms <= 0) return 0;
  return Math.round(kilograms * 1000);
}
