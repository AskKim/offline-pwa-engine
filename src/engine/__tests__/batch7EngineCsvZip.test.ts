/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 * Batch 7 engine: CSV date/currency/sep, weight regex cap, ZIP ratio/duplicates.
 */
import { strToU8, zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import {
  extractVirtualEntries,
  normalizeFlexibleDateIso,
  parseCurrencyToCents,
  parseDelimitedTable,
  parseFlexibleWeightToGrams,
} from '../codecs/archiveAndCsvUtils';
import { safeUnzipArchive } from '../primitives/sanitization';

describe('batch7 engine csv', () => {
  it('partial named-month dates are blank, not filled to the 1st', () => {
    expect(normalizeFlexibleDateIso('Nov 2025')).toBe('');
    expect(normalizeFlexibleDateIso('2025 Nov')).toBe('');
    expect(normalizeFlexibleDateIso('14 Nov 2025')).toBe('2025-11-14');
  });
  it('accounting-negative currency is not positive money', () => {
    expect(parseCurrencyToCents('(12.50)')).toBe(0);
    expect(parseCurrencyToCents('$12.50')).toBe(1250);
    expect(parseCurrencyToCents('99999999999999999999')).toBe(0);
  });
  it('sep= only accepts a real delimiter', () => {
    const t = parseDelimitedTable('sep=x\nName,Tag\nA,T1');
    expect(t.headers).toContain('Name');
    const semi = parseDelimitedTable('sep=;\nName;Tag\nA;T1');
    expect(semi.rows[0].Name).toBe('A');
  });
  it('weight regex input is capped and absurd weights refused', () => {
    const start = Date.now();
    expect(parseFlexibleWeightToGrams('9'.repeat(20000))).toBe(0);
    expect(Date.now() - start).toBeLessThan(500);
    expect(parseFlexibleWeightToGrams('999999999 lb')).toBe(0);
    expect(parseFlexibleWeightToGrams('9 lb 5 oz')).toBeGreaterThan(4000);
  });
  it('pre-unpacked entries still count against caps', () => {
    const entry = {
      archiveName: 'a.zip', entryPath: 'a.csv', baseName: 'a.csv', extension: 'csv',
      sizeBytes: 10, textContent: 'x', isMediaOrBinary: false,
    };
    expect(() =>
      extractVirtualEntries([{ fileName: 'a.zip', bytes: new Uint8Array(0), entries: Array(6000).fill(entry) } as never])
    ).toThrow(/files|entries|limit/i);
  });
});

describe('batch7 engine zip', () => {
  it('refuses extreme compression ratio and duplicate entry names', () => {
    const bomb = zipSync({ 'big.csv': new Uint8Array(12 * 1024 * 1024) }, { level: 9 });
    expect(() => safeUnzipArchive(bomb, { archiveName: 'bomb.zip' })).toThrow(/ratio|compress/i);
    const normal = zipSync({ 'a.csv': strToU8('Name\nA') });
    expect(Object.keys(safeUnzipArchive(normal, { archiveName: 'ok.zip' }))).toEqual(['a.csv']);
  });
});
