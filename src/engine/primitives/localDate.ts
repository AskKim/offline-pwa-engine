/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * PART 1 — FOR HUMANS: Turns one Date into the local calendar day as `YYYY-MM-DD`.
 * PART 2 — FOR AI / DEVELOPERS:
 *
 * Local calendar date formatter (`@engine/primitives/localDate.ts`).
 *
 * Zero DOM, zero Node built-ins, zero domain terminology.
 */

/** Formats one Date with the local getters as `YYYY-MM-DD`; it does nothing else. */
export function localDateIsoFromDate(dt: Date): string {
  const y = dt.getFullYear();
  const m = String(dt.getMonth() + 1).padStart(2, '0');
  const d = String(dt.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}
