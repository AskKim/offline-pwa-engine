/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Regression for audits #4 F3 / #5 F-2: CSV import silently truncated overflow rows, cells over
 * the 20,000-character cap, and headers over 200 characters, and the feature wrapper discarded
 * the engine parser's warnings. Nothing may be dropped without a count and a keeper-readable
 * warning in the result.
 */

import { describe, expect, it } from 'vitest';
import { parseDelimitedTable } from '@engine/codecs/archiveAndCsvUtils';
import { parseCsvTable } from '../csvParser';
import { parseAndValidateCsv } from '../csvImporter';
import type { CsvSchemaConfig } from '../types';

const longCell = 'x'.repeat(25_000);
const longHeader = 'h'.repeat(250);

describe('parseDelimitedTable: truncation is counted and warned, never silent', () => {
  it('reports a cell cut at the 20,000-character cap with its location', () => {
    const table = parseDelimitedTable(`name,note\nMaple,${longCell}`);
    expect(table.rows[0].note).toHaveLength(20_000);
    expect(table.truncatedCellCount).toBe(1);
    expect(table.truncations).toContainEqual(
      expect.objectContaining({
        kind: 'cell',
        rowNumber: 2,
        header: 'note',
        originalLength: 25_000,
        keptLength: 20_000,
        maxLength: 20_000,
      })
    );
    expect(table.warnings.join(' ')).toMatch(/1 cell.*20,000|20,000.*1 cell/);
  });

  it('reports a header cut at 200 characters', () => {
    const table = parseDelimitedTable(`${longHeader},tag\nMaple,1`);
    expect(table.headers[0]).toHaveLength(200);
    expect(table.truncatedHeaderCount).toBe(1);
    expect(table.truncations).toContainEqual(
      expect.objectContaining({ kind: 'header', originalLength: 250, keptLength: 200, maxLength: 200 })
    );
    expect(table.warnings.join(' ')).toMatch(/header/);
  });

  it('refuse policy: overflow row is refused, counted, and warned by line', () => {
    const table = parseDelimitedTable('a,b\n1,2,3,4\n5,6');
    expect(table.rows).toEqual([{ a: '5', b: '6' }]);
    expect(table.refusedOverflowRowCount).toBe(1);
    expect(table.droppedOverflowCellCount).toBe(4);
    expect(table.truncations).toContainEqual(
      expect.objectContaining({ kind: 'overflow-row', rowNumber: 2, cellCount: 4, headerCellCount: 2 })
    );
    expect(table.warnings).toHaveLength(1);
  });

  it('truncate policy: extra cells are dropped only with a count and a warning', () => {
    const table = parseDelimitedTable('a,b\n1,2,3,4', { overflowRowPolicy: 'truncate' });
    expect(table.rows).toEqual([{ a: '1', b: '2' }]);
    expect(table.refusedOverflowRowCount).toBe(0);
    expect(table.droppedOverflowCellCount).toBe(2);
    expect(table.warnings.join(' ')).toMatch(/row 2/);
    expect(table.warnings.join(' ')).toMatch(/2 extra cells|dropped/);
  });

  it('a clean table reports zero truncations and no warnings', () => {
    const table = parseDelimitedTable('a,b\n1,2');
    expect(table.truncations).toEqual([]);
    expect(table.truncatedCellCount).toBe(0);
    expect(table.truncatedHeaderCount).toBe(0);
    expect(table.refusedOverflowRowCount).toBe(0);
    expect(table.droppedOverflowCellCount).toBe(0);
    expect(table.warnings).toEqual([]);
  });

  it('honours caller-raised caps instead of truncating', () => {
    const table = parseDelimitedTable(`name,note\nMaple,${longCell}`, { maxCellLength: 30_000 });
    expect(table.rows[0].note).toHaveLength(25_000);
    expect(table.truncatedCellCount).toBe(0);
  });
});

describe('parseCsvTable: the feature wrapper surfaces what the engine reports', () => {
  it('refuses overflow rows instead of silently truncating them', () => {
    const table = parseCsvTable('a,b\n1,2,3,4\n5,6');
    expect(table.rows).toEqual([{ a: '5', b: '6' }]);
    expect(table.refusedOverflowRowCount).toBe(1);
    expect(table.droppedOverflowCellCount).toBe(4);
    expect(table.warnings.join(' ')).toMatch(/row 2/);
  });

  it('caps cells at 20,000 and says so', () => {
    const table = parseCsvTable(`name,note\nMaple,${longCell}`);
    expect(table.rows[0].note).toHaveLength(20_000);
    expect(table.truncatedCellCount).toBe(1);
    expect(table.warnings.length).toBeGreaterThan(0);
  });

  it('caps headers at 200 and says so, and counts blank rows', () => {
    const table = parseCsvTable(`${longHeader},tag\n,,\nMaple,1`);
    expect(table.headers[0]).toHaveLength(200);
    expect(table.truncatedHeaderCount).toBe(1);
    expect(table.blankRowCount).toBe(1);
    expect(table.warnings.join(' ')).toMatch(/header/);
  });
});

describe('parseAndValidateCsv: parse losses reach issues and counts', () => {
  const schema: CsvSchemaConfig<{ name: string; note: string }> = {
    schemaId: 'records',
    fields: [
      { key: 'name', label: 'Name', aliases: ['name'], required: true },
      { key: 'note', label: 'Note', aliases: ['note'] },
    ],
    mapRecord: (values) => ({
      name: String(values.name ?? ''),
      note: String(values.note ?? ''),
    }),
  };

  it('overflow row: refused, warned in issues, counted in total and skipped', () => {
    const result = parseAndValidateCsv('name,note\nMaple,ok,extra\nBirch,fine', schema);
    expect(result.validRecords).toEqual([{ name: 'Birch', note: 'fine' }]);
    expect(result.refusedOverflowRowCount).toBe(1);
    expect(result.skippedRowCount).toBe(1);
    expect(result.totalRows).toBe(2);
    expect(result.warnings.join(' ')).toMatch(/row 2/);
    expect(result.issues).toContainEqual(
      expect.objectContaining({ severity: 'warning', message: expect.stringMatching(/row 2/) })
    );
    expect(result.ok).toBe(true);
  });

  it('every row refused is not ok', () => {
    const result = parseAndValidateCsv('name,note\nMaple,ok,extra', schema);
    expect(result.validRecords).toEqual([]);
    expect(result.ok).toBe(false);
  });

  it('truncated cell: record kept, warning and count in the result', () => {
    const result = parseAndValidateCsv(`name,note\nMaple,${longCell}`, schema);
    expect(result.validRecords[0].note).toHaveLength(20_000);
    expect(result.truncatedCellCount).toBe(1);
    expect(result.issues.some((issue) => issue.severity === 'warning')).toBe(true);
    expect(result.ok).toBe(true);
  });

  it('clean import carries empty warnings and zero counts', () => {
    const result = parseAndValidateCsv('name,note\nMaple,ok', schema);
    expect(result.warnings).toEqual([]);
    expect(result.truncatedCellCount).toBe(0);
    expect(result.refusedOverflowRowCount).toBe(0);
    expect(result.blankRowCount).toBe(0);
    expect(result.totalRows).toBe(1);
  });
});
