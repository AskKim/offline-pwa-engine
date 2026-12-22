/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * PART 1 — FOR HUMANS: The low-level spreadsheet reader: it handles quoted fields, different separators and messy values.
 * PART 2 — FOR AI / DEVELOPERS:
 *
 * Schema-Agnostic Delimited Table Parser & Value Normalizers (`@features/csv-importer/csvParser.ts`).
 */

import { bytesToUtf8String } from '@engine/binaryEncoding';
import {
  normalizeColumnKey,
  normalizeFlexibleDateIso,
  parseDelimitedTable,
} from '@engine/codecs/archiveAndCsvUtils';

export { normalizeColumnKey as normalizeHeaderKey };

const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const DEFAULT_MAX_CSV_BYTES = 50 * 1024 * 1024;
const DEFAULT_MAX_CSV_ROWS = 200_000;

export interface ParsedCsvTable {
  headers: string[];
  rows: Array<Record<string, string>>;
}

export function isSafeHeaderKey(key: string): boolean {
  return Boolean(key) && !DANGEROUS_KEYS.has(key);
}

export function decodeCsvInput(input: string | Uint8Array): string {
  if (typeof input === 'string') {
    return input.charCodeAt(0) === 0xfeff ? input.slice(1) : input;
  }
  if (input.byteLength >= 3 && input[0] === 0xef && input[1] === 0xbb && input[2] === 0xbf) {
    return bytesToUtf8String(input.subarray(3));
  }
  const text = bytesToUtf8String(input);
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

export function parseCsvTable(
  input: string | Uint8Array,
  limits: { maxBytes?: number; maxRows?: number } = {}
): ParsedCsvTable {
  const maxBytes = limits.maxBytes ?? DEFAULT_MAX_CSV_BYTES;
  const maxRows = limits.maxRows ?? DEFAULT_MAX_CSV_ROWS;
  const { headers, rows } = parseDelimitedTable(input, {
    maxBytes,
    maxRows,
    payloadByteLimitMessage: (limit) => `CSV payload exceeds maximum byte limit (${limit})`,
    textByteLimitMessage: (limit) => `CSV text exceeds maximum byte limit (${limit})`,
    rowLimitMessage: (limit) => `CSV table exceeds maximum row limit (${limit})`,
    eofQuoteMessage: (rowNumber) =>
      `CSV ends inside a quoted field opened on row ${rowNumber}: add the closing quote or remove it.`,
    skipPreamble: false,
    overflowRowPolicy: 'truncate',
    headerCleaner: (cell) => cell.replace(/[\r\n\t\u0000-\u001f]+/g, ' ').trim().slice(0, 200),
    cellCleaner: (value) => value.replace(/\u0000/g, '').trim(),
    textLimitCheck: 'normalized',
  });
  return { headers, rows };
}

/**
 * Parses an imported number without silently rescaling it. A comma is a thousands separator only
 * when it groups three digits (`1,234`); otherwise it is the decimal mark a European export writes
 * (`12,5`), and a dot used the same way (`1.234,56`) is a grouping dot. Stripping every comma, as
 * this used to, turned a quoted `"12,5"` into 125 with no row error.
 *
 * A dot is a grouping mark only where grouping is unambiguous: either the value carries a decimal
 * comma as well (`1.234,56`) or it has two or more groups (`1.234.567`). A lone dot triplet
 * (`1.234`) is the US decimal form — the same default this function already gives a comma triplet
 * (`1,234` stays 1234) — because reading it as a thousand turned a 1.234 lb weight into 1,234 lb
 * with no row error (IMP-589). A European export writing `12.345` for 12345 therefore reads as
 * 12.345; separating those needs a locale setting the importer does not have.
 */
export function parseCsvNumber(raw: string): number {
  const s = raw.trim().replace(/\s+/g, '');
  if (!s) return NaN;
  if (/^[+-]?\d{1,3}(,\d{3})+(\.\d+)?$/.test(s)) return Number(s.replace(/,/g, ''));
  if (/^[+-]?\d{1,3}(\.\d{3})+,\d+$/.test(s)) return Number(s.replace(/\./g, '').replace(',', '.'));
  if (/^[+-]?\d{1,3}(?:\.\d{3}){2,}$/.test(s)) return Number(s.replace(/\./g, ''));
  if (/^[+-]?\d+,\d+$/.test(s)) return Number(s.replace(',', '.'));
  return Number(s);
}

export function normalizeDateStringIso(raw: string): string {
  return normalizeFlexibleDateIso(raw);
}
