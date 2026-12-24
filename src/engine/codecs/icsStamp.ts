/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * PART 1 — FOR HUMANS: Formats RFC 5545 UTC timestamps for calendar exports.
 * PART 2 — FOR AI / DEVELOPERS: Shared engine codec for ICS date-time stamps; an instant with a
 * zone or offset normalizes to UTC, while a zone-less value stays literal.
 */

/** Formats an RFC 5545 UTC timestamp from an ISO instant; a zone-less value stays literal. */
export function formatUtcStamp(isoUtc?: string): string {
  const source = isoUtc || new Date().toISOString();
  // A value carrying an offset (`…+02:00`) or a zone is a real instant: convert it to UTC before
  // stripping separators, otherwise the stamp claims UTC while keeping the caller's local hour.
  if (/(?:[+-]\d{2}:\d{2}|Z)$/.test(source)) {
    const parsed = new Date(source);
    if (Number.isFinite(parsed.getTime())) {
      return parsed.toISOString().replace(/[-:]/g, '').replace(/\.\d+/, '');
    }
  }
  const clean = source.replace(/[-:]/g, '').replace(/\.\d+/, '');
  return clean.endsWith('Z') ? clean : `${clean}Z`;
}
