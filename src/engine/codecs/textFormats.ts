/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * PART 1 — FOR HUMANS: Writes small standard text formats correctly, such as iCalendar entries and spreadsheet rows.
 * PART 2 — FOR AI / DEVELOPERS:
 *
 * Shared Pure Text-Format Encoders (`@engine/codecs/textFormats`).
 *
 * Single source of truth for RFC-4180 CSV cell escaping and RFC-5545 iCalendar text/alarm/folding
 * encoding, consumed by both `@features/*` modules and the Alpha 2 domain facades so the two
 * code paths can never drift. Zero domain terms, zero DOM dependencies.
 */

/**
 * CSV cell escaping lives in `./csvCells` so boot-reachable importers do not pull this module's
 * downstream sanitization graph (and its `fflate` import) into the boot closure.
 */
export {
  CSV_UTF8_BOM,
  DEFAULT_CSV_CELL_MAX_LENGTH,
  escapeCsvCell,
  escapeCsvCellWithLimit,
} from './csvCells';

/** Escapes RFC 5545 text values (backslashes, newlines, semicolons, commas). */
export function escapeIcsText(value: string): string {
  return String(value ?? '')
    .replace(/\\/g, '\\\\')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/\n/g, '\\n')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,');
}

/** Formats an RFC 5545 `VALARM` `TRIGGER` duration for `minutesBefore` >= 0. */
export function formatIcsAlarmTrigger(minutesBefore: number): string {
  const safeMinutes = Math.max(0, Math.round(Number(minutesBefore) || 0));
  if (safeMinutes === 0) return 'PT0S';
  if (safeMinutes % 1440 === 0) return `-P${safeMinutes / 1440}D`;
  if (safeMinutes % 60 === 0) return `-PT${safeMinutes / 60}H`;
  return `-PT${safeMinutes}M`;
}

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

/** RFC 5545 §3.1 caps a content line at 75 octets, excluding its CRLF. */
export const ICS_MAX_CONTENT_LINE_OCTETS = 75;

/**
 * UTF-8 octet length of one code point (RFC 3629), computed without an encoder: this module is
 * boot-reachable, and importing the binary-encoding helper would split it into its own boot chunk.
 */
function utf8OctetLength(codePoint: string): number {
  const value = codePoint.codePointAt(0) ?? 0;
  if (value <= 0x7f) return 1;
  if (value <= 0x7ff) return 2;
  if (value <= 0xffff) return 3;
  return 4;
}

/**
 * Folds every RFC 5545 content line to the 75-octet cap, never splitting a UTF-8 sequence: the split
 * point moves back to the last whole code point that still fits, and the remainder continues on a
 * line that begins with exactly one space. The caller joins the result with CRLF.
 *
 * Both calendar builders share this one implementation (the content-agnostic `@features/ics-calendar`
 * builder and the caller-supplied `calendarExport` facade) so a folding fix can never land on only
 * one of the two paths again.
 */
export function foldIcsContentLines(lines: readonly string[]): string[] {
  const folded: string[] = [];
  for (const line of lines) {
    let chunk = '';
    let chunkBytes = 0;
    for (const codePoint of line) {
      const size = utf8OctetLength(codePoint);
      if (chunkBytes + size > ICS_MAX_CONTENT_LINE_OCTETS) {
        folded.push(chunk);
        chunk = ` ${codePoint}`;
        chunkBytes = 1 + size;
      } else {
        chunk += codePoint;
        chunkBytes += size;
      }
    }
    folded.push(chunk);
  }
  return folded;
}
