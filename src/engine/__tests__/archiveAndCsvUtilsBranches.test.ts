/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * PART 1 — FOR HUMANS: What a keeper's uploaded archive actually turns into — which files are read
 * as tables, which are kept as photos, which junk is dropped — and how a spreadsheet's awkward
 * quoting, headers, dates and weights come out the other side.
 * PART 2 — FOR AI / DEVELOPERS:
 *
 * `src/engine/__tests__/archiveAndCsvUtilsBranches.test.ts`
 *
 * The existing `textFormats`, `csvNumericAndTruncation` and `resilienceAndUniversalImport` suites
 * cover the bulk-reader happy paths and the IMP-589 refusals. This suite covers the arms they leave
 * dark: `extractVirtualEntries` (zip unpacking, nested depth, system junk, media and magic-header
 * detection, BOM text) plus the remaining table-parser and normaliser branches. Every assertion is
 * what a caller or a keeper reads from the returned entry / table, never an internal.
 */

import { describe, expect, it } from 'vitest';
import { strToU8, zipSync } from 'fflate';
import {
  decodeTextBytes,
  detectDelimiter,
  extractVirtualEntries,
  hasBinaryMagicHeader,
  normalizeColumnKey,
  normalizeFlexibleDateIso,
  parseDelimitedTable,
  parseFlexibleWeightToGrams,
} from '../codecs/archiveAndCsvUtils';

function ascii(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

describe('virtual archive entries', () => {
  it('unpacks a zip into text and photo entries and drops system junk', () => {
    const archive = zipSync({
      'herd/animals.csv': strToU8('name,tag\nMaple,1'),
      'herd/photos/maple.JPG': new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]),
      '__MACOSX/._animals.csv': strToU8('resource fork'),
      '.DS_Store': strToU8('finder junk'),
    });

    const entries = extractVirtualEntries([{ fileName: 'export.zip', bytes: archive }]);

    const table = entries.find((entry) => entry.entryPath === 'herd/animals.csv');
    expect(table).toMatchObject({
      archiveName: 'export.zip',
      baseName: 'animals.csv',
      extension: 'csv',
      isMediaOrBinary: false,
      textContent: 'name,tag\nMaple,1',
    });

    const photo = entries.find((entry) => entry.baseName === 'maple.JPG');
    expect(photo).toMatchObject({
      entryPath: 'herd/photos/maple.JPG',
      extension: 'jpg',
      mimeHint: 'image/jpeg',
      isMediaOrBinary: true,
    });
    expect(photo?.imageBytes?.byteLength).toBe(6);
    expect(photo?.textContent).toBeUndefined();

    expect(entries.map((entry) => entry.baseName)).not.toContain('._animals.csv');
    expect(entries.map((entry) => entry.baseName)).not.toContain('.DS_Store');
  });

  it('treats a text-named file with a binary magic header as a document, not a table', () => {
    const entries = extractVirtualEntries([
      { fileName: 'chart.txt', bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]) },
    ]);

    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ extension: 'txt', isMediaOrBinary: true });
    expect(entries[0].textContent).toBeUndefined();
  });

  it('unpacks nested zips up to the depth limit and keeps a deeper zip as a document', () => {
    const deepest = zipSync({ 'deep.csv': strToU8('tag\n1') });
    const levelTwo = zipSync({ 'c.zip': deepest });
    const levelOne = zipSync({ 'b.zip': levelTwo });
    const outer = zipSync({ 'a.zip': levelOne });

    const entries = extractVirtualEntries([{ fileName: 'outer.zip', bytes: outer }]);

    // outer(0) -> a.zip(1) -> b.zip(2) are unpacked; c.zip sits at depth 3 and is kept whole.
    expect(entries.map((entry) => entry.baseName)).toContain('c.zip');
    expect(entries.find((entry) => entry.baseName === 'c.zip')).toMatchObject({
      extension: 'zip',
      isMediaOrBinary: true,
    });
    expect(entries.map((entry) => entry.baseName)).not.toContain('deep.csv');
  });

  it('strips a UTF-8 BOM from a standalone CSV so the first header keeps its name', () => {
    const bytes = new Uint8Array([0xef, 0xbb, 0xbf, ...ascii('tag,weight\nA1,8')]);

    expect(decodeTextBytes(bytes)).toBe('tag,weight\nA1,8');
    const entries = extractVirtualEntries([{ fileName: 'herd.csv', bytes }]);
    expect(entries[0].textContent).toBe('tag,weight\nA1,8');
    expect(parseDelimitedTable(entries[0].textContent || '').headers).toEqual(['tag', 'weight']);
  });

  it('defaults a text entry with no extension to txt', () => {
    const entries = extractVirtualEntries([{ fileName: 'pedigree-readme', bytes: ascii('tag\nA1') }]);

    expect(entries[0]).toMatchObject({ extension: 'txt', isMediaOrBinary: false, baseName: 'pedigree-readme' });
  });

  it.each([
    ['empty', new Uint8Array(0)],
    ['short ZIP prefix', new Uint8Array([0x50, 0x4b])],
    ['short PDF prefix', new Uint8Array([0x25, 0x50, 0x44])],
    ['zero-filled bytes', new Uint8Array(16)],
    ['SQLite prefix shorter than its 16-byte magic', ascii('SQLi')],
    ['PK followed by a non-local-header marker', new Uint8Array([0x50, 0x4b, 0x05, 0x06])],
    ['wrong PDF signature', ascii('%PDG')],
  ])('refuses a short or wrong magic header: %s', (_name, bytes) => {
    expect(hasBinaryMagicHeader(bytes)).toBe(false);
  });
});

describe('delimited table parsing branches', () => {
  it('honours an Excel sep= first line over delimiter sniffing', () => {
    const table = parseDelimitedTable('sep=;\nname;tag\nMaple;1');

    expect(table.headers).toEqual(['name', 'tag']);
    expect(table.rows).toEqual([{ name: 'Maple', tag: '1' }]);
  });

  it('keeps commas, escaped quotes and newlines inside a quoted field', () => {
    const table = parseDelimitedTable(
      'name,notes\nMaple,"sire, dam"\nBirch,"line one\nline two"\nDoe,"she said ""hi"""'
    );

    expect(table.headers).toEqual(['name', 'notes']);
    expect(table.rows.map((row) => row.notes)).toEqual([
      'sire, dam',
      'line one\nline two',
      'she said "hi"',
    ]);
  });

  it('renames duplicate headers and replaces an unsafe or blank header with a positional name', () => {
    const table = parseDelimitedTable('tag,tag,__proto__,,weight\nA,B,C,D,E');

    expect(table.headers).toEqual(['tag', 'tag (2)', 'column_3', 'column_4', 'weight']);
    expect(table.rows).toHaveLength(1);
    expect(table.rows[0].tag).toBe('A');
    expect(table.rows[0]['tag (2)']).toBe('B');
    expect(table.rows[0].column_3).toBe('C');
    expect(table.rows[0].column_4).toBe('D');
    expect(table.rows[0].weight).toBe('E');
  });

  it('drops a row whose cells are all blank', () => {
    const table = parseDelimitedTable('name,tag\n,,\nMaple,1');

    expect(table.rows).toEqual([{ name: 'Maple', tag: '1' }]);
  });

  it('returns an empty table for whitespace-only input', () => {
    expect(parseDelimitedTable('   \n\t\n')).toEqual({
      headers: [],
      rows: [],
      warnings: [],
      blankRowCount: 0,
      truncations: [],
      truncatedCellCount: 0,
      truncatedHeaderCount: 0,
      refusedOverflowRowCount: 0,
      droppedOverflowCellCount: 0,
    });
  });
});

describe('column and unit normalisers', () => {
  it('normalises punctuation and the tag-number sign out of a header', () => {
    expect(normalizeColumnKey('Primary Tag #')).toBe('primarytagnumber');
    expect(normalizeColumnKey('  Ear ID * ')).toBe('earid');
  });

  it('refuses an impossible calendar date and reads Excel serials and day-first dates', () => {
    expect(normalizeFlexibleDateIso('2024-02-30')).toBe('');
    expect(normalizeFlexibleDateIso('2024-13-01')).toBe('');
    expect(normalizeFlexibleDateIso('45292')).toBe('2024-01-01');
    expect(normalizeFlexibleDateIso('31.12.2024')).toBe('2024-12-31');
    expect(normalizeFlexibleDateIso('2025/3/4')).toBe('2025-03-04');
  });

  it('reads pound-ounce, grouped and European-decimal weights as grams', () => {
    expect(parseFlexibleWeightToGrams('8 lbs 4 oz')).toBe(3742);
    expect(parseFlexibleWeightToGrams('1,234 lbs')).toBe(559733);
    expect(parseFlexibleWeightToGrams('1,234.5 lbs')).toBe(Math.round(1234.5 * 453.59237));
    expect(parseFlexibleWeightToGrams('12,5 kg')).toBe(12500);
    expect(parseFlexibleWeightToGrams('3850 g')).toBe(3850);
    expect(parseFlexibleWeightToGrams('8#')).toBe(3629);
    expect(parseFlexibleWeightToGrams('')).toBe(0);
  });
});

describe('shared W7 helper — detectDelimiter', () => {
  it('picks the same delimiter for comma, semicolon, tab and pipe samples', () => {
    expect(detectDelimiter('name,tag\nMaple,1')).toBe(',');
    expect(detectDelimiter('name;tag\nMaple;1')).toBe(';');
    expect(detectDelimiter('name\ttag\nMaple\t1')).toBe('\t');
    expect(detectDelimiter('name|tag\nMaple|1')).toBe('|');
    expect(detectDelimiter('Title only\nname;tag\nMaple;1')).toBe(';');
    expect(detectDelimiter('"a;b",c\n1,2')).toBe(',');
  });
});
