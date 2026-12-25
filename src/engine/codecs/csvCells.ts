/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * PART 1 — FOR HUMANS: Escapes one spreadsheet cell, and strips unsafe characters out of plain text, without loading anything else.
 * PART 2 — FOR AI / DEVELOPERS:
 *
 * Dependency-Free Cell Text Codec (`@engine/codecs/csvCells`).
 *
 * The RFC-4180 CSV cell escaper and the two sanitizers it composes live here with no `fflate`,
 * DOM or Node imports. `codecs/textFormats.ts` re-exports these symbols from here without
 * importing `sanitization.ts`, and `primitives/sanitization.ts` also re-exports them, so there is
 * still exactly one implementation of each and a boot-reachable cell escaper stays out of the
 * `fflate` zip vendor chunk.
 */

/** UTF-8 Byte Order Mark so spreadsheet apps decode UTF-8 characters properly. */
export const CSV_UTF8_BOM = '\uFEFF';

/** Default per-cell character cap preserved from the Alpha 2 CSV exporter. */
export const DEFAULT_CSV_CELL_MAX_LENGTH = 20_000;

/**
 * Strips NUL bytes, unsafe C0/C1 control characters (preserving `\t`, `\n`, `\r`),
 * bidirectional overrides, and unpaired UTF-16 surrogates, while keeping valid emojis.
 */
export function sanitizePlainText(value: unknown, maxLen = 20_000): string {
  if (value === null || value === undefined) return '';
  const raw = String(value);
  let out = '';

  for (let i = 0; i < raw.length && out.length < maxLen; i++) {
    const code = raw.charCodeAt(i);

    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 < raw.length) {
        const low = raw.charCodeAt(i + 1);
        if (low >= 0xdc00 && low <= 0xdfff) {
          if (out.length + 2 > maxLen) break;
          out += raw[i] + raw[i + 1];
          i++;
        }
      }
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      continue;
    }

    if (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) {
      continue;
    }
    if (code === 0x7f || (code >= 0x80 && code <= 0x9f)) {
      continue;
    }
    if ((code >= 0x202a && code <= 0x202e) || (code >= 0x2066 && code <= 0x2069)) {
      continue;
    }

    out += raw[i];
  }

  return out;
}

/**
 * Neutralizes spreadsheet formula injection prefixes (`=`, `+`, `-`, `@`, `\t`, `\r`)
 * per OWASP CSV Injection guidelines while preserving purely negative numbers (`-12.5`).
 */
export function sanitizeCsvFormulaCell(rawText: string): string {
  const value = String(rawText ?? '');
  if (!value) return '';
  if (/^\s*-\d+(?:\.\d+)?\s*$/.test(value)) {
    return value;
  }
  const firstChar = value[0];
  // Zero-width/BOM prefixes are invisible in a spreadsheet but some parsers
  // skip them before deciding a cell is a formula (Helium 1.4); '|' starts a
  // formula in older Lotus/Excel dialects.
  const trimmedFirst = value.replace(/^[\s\uFEFF\u200B\u200C\u200D\u2060]+/, '')[0];
  if (
    firstChar === '=' ||
    firstChar === '+' ||
    firstChar === '-' ||
    firstChar === '@' ||
    firstChar === '|' ||
    firstChar === '\t' ||
    firstChar === '\r' ||
    trimmedFirst === '=' ||
    trimmedFirst === '+' ||
    trimmedFirst === '-' ||
    trimmedFirst === '@' ||
    trimmedFirst === '|'
  ) {
    return `'${value}`;
  }
  return value;
}

/** What one escaped cell kept, and whether the cap cut it. */
export interface CsvCellEscapeReport {
  /** The escaped cell text, ready to join into a row. */
  text: string;
  /** True when the cleaned value was longer than the cap and its tail was dropped. */
  truncated: boolean;
  /** Cleaned length before the cap (control characters already stripped). */
  originalLength: number;
  /** Cleaned length kept, before any formula-prefix apostrophe or quoting. */
  keptLength: number;
  /** The cap that was applied. */
  maxLength: number;
}

/**
 * Escapes a single CSV cell per RFC 4180 with formula-injection and control-character protection,
 * keeping at most `maxLength` characters, and reports whether the cap cut the value. Exporters
 * must use this form (or aggregate it) so a cut cell is counted and warned about, never silent.
 */
export function escapeCsvCellWithLimitReport(
  value: unknown,
  maxLength: number
): CsvCellEscapeReport {
  const cleaned = sanitizePlainText(String(value ?? ''), Number.POSITIVE_INFINITY);
  // A malformed cap keeps nothing rather than silently disabling the guard.
  const cap =
    maxLength === Number.POSITIVE_INFINITY
      ? maxLength
      : Number.isFinite(maxLength) && maxLength > 0
        ? Math.floor(maxLength)
        : 0;
  let kept = cleaned;
  if (cleaned.length > cap) {
    kept = cleaned.slice(0, cap);
    const lastCode = kept.charCodeAt(kept.length - 1);
    if (lastCode >= 0xd800 && lastCode <= 0xdbff) kept = kept.slice(0, -1);
  }
  const safe = sanitizeCsvFormulaCell(kept);
  const text =
    safe.includes(',') || safe.includes('"') || safe.includes('\n') || safe.includes('\r')
      ? `"${safe.replace(/"/g, '""')}"`
      : safe;
  return {
    text,
    truncated: kept.length < cleaned.length,
    originalLength: cleaned.length,
    keptLength: kept.length,
    maxLength: cap,
  };
}

/**
 * Escapes a single CSV cell per RFC 4180 with formula-injection and control-character protection,
 * keeping at most `maxLength` characters of the raw value. String-only convenience form: it
 * cannot report a cut, so anywhere a keeper's data is exported use
 * `escapeCsvCellWithLimitReport` and surface `truncated`.
 */
export function escapeCsvCellWithLimit(value: unknown, maxLength: number): string {
  return escapeCsvCellWithLimitReport(value, maxLength).text;
}

/**
 * Single-argument escaper using the default cap; safe to pass directly to `Array.prototype.map`.
 * Like `escapeCsvCellWithLimit`, it cannot report a cut — see the report form for exports.
 */
export function escapeCsvCell(value: unknown): string {
  return escapeCsvCellWithLimit(value, DEFAULT_CSV_CELL_MAX_LENGTH);
}
