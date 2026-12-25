/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Regression for audits #4 F3 / #5 F-2: CSV export cut cells at 32,000 characters with no count
 * or warning in CsvExportOutput, so a keeper's own export silently lost the end of a long note.
 * Also the first engine tests for exportRecordsToCsv / formula-cell escaping (audit #8).
 */

import { describe, expect, it } from 'vitest';
import { escapeCsvCellWithLimitReport } from '@engine/codecs/csvCells';
import { escapeCsvCell, exportRecordsToCsv } from '../csvExporter';
import type { CsvExportSchema } from '../types';

interface Row {
  name: string;
  note: string;
}

const schema: CsvExportSchema<Row> = {
  schemaId: 'records',
  columns: [
    { key: 'name', header: 'Name', format: (r) => r.name },
    { key: 'note', header: 'Note', format: (r) => r.note },
  ],
};

describe('exportRecordsToCsv: truncation is counted and warned, never silent', () => {
  it('reports a cell cut at the 32,000-character cap with its location', () => {
    const out = exportRecordsToCsv([{ name: 'Maple', note: 'x'.repeat(40_000) }], schema, {
      dateSlug: '2026-01-01',
    });
    expect(out.csvText).toContain('x'.repeat(32_000));
    expect(out.csvText).not.toContain('x'.repeat(32_001));
    expect(out.truncatedCellCount).toBe(1);
    expect(out.truncatedHeaderCount).toBe(0);
    expect(out.truncations).toContainEqual(
      expect.objectContaining({
        kind: 'cell',
        rowNumber: 1,
        columnKey: 'note',
        originalLength: 40_000,
        keptLength: 32_000,
        maxLength: 32_000,
      })
    );
    expect(out.warnings.join(' ')).toMatch(/1 cell/);
    expect(out.warnings.join(' ')).toMatch(/32,000/);
  });

  it('reports a truncated header separately from data cells', () => {
    const wide: CsvExportSchema<Row> = {
      schemaId: 'records',
      columns: [{ key: 'name', header: 'h'.repeat(40_000), format: (r) => r.name }],
    };
    const out = exportRecordsToCsv([{ name: 'Maple', note: '' }], wide);
    expect(out.truncatedHeaderCount).toBe(1);
    expect(out.truncatedCellCount).toBe(0);
    expect(out.truncations[0]).toMatchObject({ kind: 'header', rowNumber: 0, columnKey: 'name' });
    expect(out.warnings.join(' ')).toMatch(/header/);
  });

  it('a clean export reports zero truncations and no warnings', () => {
    const out = exportRecordsToCsv([{ name: 'Maple', note: 'short' }], schema);
    expect(out.truncations).toEqual([]);
    expect(out.truncatedCellCount).toBe(0);
    expect(out.warnings).toEqual([]);
    expect(out.rowCount).toBe(1);
    expect(out.columnCount).toBe(2);
  });

  it('counts every truncated cell even when the detail list is capped', () => {
    const rows = Array.from({ length: 150 }, (_, i) => ({
      name: `r${i}`,
      note: 'y'.repeat(33_000),
    }));
    const out = exportRecordsToCsv(rows, schema);
    expect(out.truncatedCellCount).toBe(150);
    expect(out.truncations.length).toBeLessThan(150);
    expect(out.warnings.join(' ')).toMatch(/150/);
  });
});

describe('escapeCsvCellWithLimitReport', () => {
  it('reports truncation against the caller cap', () => {
    const report = escapeCsvCellWithLimitReport('x'.repeat(25_000), 20_000);
    expect(report.truncated).toBe(true);
    expect(report.originalLength).toBe(25_000);
    expect(report.keptLength).toBe(20_000);
    expect(report.text).toHaveLength(20_000);
  });

  it('does not flag a cell at or under the cap, and keeps formula protection', () => {
    expect(escapeCsvCellWithLimitReport('=SUM(A1:A2)', 20_000)).toMatchObject({
      truncated: false,
      text: "'=SUM(A1:A2)",
    });
    expect(escapeCsvCell('=cmd')).toBe("'=cmd");
    expect(escapeCsvCell('-12.5')).toBe('-12.5');
    expect(escapeCsvCell('a,b')).toBe('"a,b"');
    expect(escapeCsvCell('say "hi"')).toBe('"say ""hi"""');
    // A malformed cap keeps nothing instead of disabling the guard.
    expect(escapeCsvCellWithLimitReport('abc', NaN)).toMatchObject({ truncated: true, text: '' });
  });
});
