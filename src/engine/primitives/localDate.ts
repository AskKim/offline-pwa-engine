/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * PART 1 — FOR HUMANS: Keeps the clock-skew offset and turns one Date into the local calendar day as `YYYY-MM-DD`.
 * PART 2 — FOR AI / DEVELOPERS:
 *
 * Clock-skew offset and local calendar date formatter (`@engine/primitives/localDate.ts`).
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

let coreClockSkewMs = 0;

/**
 * Sets the active device clock-skew offset (serverMs - localDeviceMs) so `nowEpochMs` and callers
 * that use it follow the corrected clock the host reports. A null, undefined or non-finite value
 * clears the offset.
 */
export function setCoreClockSkewMs(skewMs: number | null | undefined): void {
  coreClockSkewMs =
    typeof skewMs === 'number' && Number.isFinite(skewMs) ? Math.round(skewMs) : 0;
}

/** Returns the recorded clock-skew offset in milliseconds. */
export function getCoreClockSkewMs(): number {
  return coreClockSkewMs;
}

/** Returns the current UTC epoch milliseconds adjusted for any recorded clock skew. */
export function nowEpochMs(): number {
  return Date.now() + coreClockSkewMs;
}
