/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */
import { describe, expect, it } from 'vitest';
import { parseCsvTable, parseCsvNumber } from '@features/csv-importer/csvParser';
import { parseAndValidateCsv } from '@features/csv-importer/csvImporter';

const schema = {
  schemaId: 'probe',
  fields: [
    { key: 'name', label: 'Name', type: 'string', required: true, aliases: ['name'] },
    { key: 'weight', label: 'Weight', type: 'number', aliases: ['weight'] },
  ],
  mapRecord: (values: Record<string, unknown>) => values,
} as never;

const weightOf = (cell: string) => {
  const result = parseAndValidateCsv(`name,weight\nA,${cell}\n`, schema as never);
  const row = result.validRecords[0] as Record<string, unknown> | undefined;
  return { weight: row?.weight, issues: result.issues.length };
};

/**
 * An inch mark inside an unquoted value is ordinary in measured notes (`5" pipe`), and a European
 * export quotes its decimals (`"12,5"`). Both used to be read wrong with no row error at all.
 */
describe('csv import reads inch marks and locale numbers correctly', () => {
  it('keeps every row when a value carries an inch mark', () => {
    const table = parseCsvTable('name,size\nAlpha,5" pipe\nBeta,3" pipe\n');
    expect(table.rows).toEqual([
      { name: 'Alpha', size: '5" pipe' },
      { name: 'Beta', size: '3" pipe' },
    ]);
  });

  it('treats a comma as a decimal mark unless it groups three digits', () => {
    expect(parseCsvNumber('12,5')).toBe(12.5);
    expect(parseCsvNumber('2,50')).toBe(2.5);
    expect(parseCsvNumber('1,234')).toBe(1234);
    expect(parseCsvNumber('1,234,567')).toBe(1234567);
    expect(parseCsvNumber('1.234,56')).toBe(1234.56);
    expect(parseCsvNumber('3.5')).toBe(3.5);
    expect(parseCsvNumber('1,23,4')).toBeNaN();
  });

  it('imports a quoted decimal comma without rescaling it', () => {
    expect(weightOf('"12,5"')).toEqual({ weight: 12.5, issues: 0 });
    expect(weightOf('"2,50"')).toEqual({ weight: 2.5, issues: 0 });
    expect(weightOf('"1,234"')).toEqual({ weight: 1234, issues: 0 });
  });

  it('rejects an unreadable number instead of importing a guess', () => {
    expect(weightOf('"1,23,4"')).toEqual({ weight: undefined, issues: 1 });
  });
});
