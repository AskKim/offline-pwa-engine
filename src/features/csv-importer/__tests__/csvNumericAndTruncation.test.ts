/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Regression for IMP-589. A lone dot triplet was read as a thousands group, so a US `1.234` weight
 * imported a thousand times too heavy; a file whose last field opened a quote it never closed was
 * imported as a plausible row; and the engine weight parser dropped the grouping comma entirely.
 */

import { describe, expect, it } from 'vitest';
import { parseCsvNumber, parseCsvTable } from '../csvParser';
import { parseDelimitedTable, parseFlexibleWeightToGrams } from '@engine/codecs/archiveAndCsvUtils';

describe('parseCsvNumber: a lone dot triplet is a decimal point', () => {
  it('reads 1.234 as one point two three four', () => {
    expect(parseCsvNumber('1.234')).toBe(1.234);
    expect(parseCsvNumber('12.345')).toBe(12.345);
    expect(parseCsvNumber(' 1.234 ')).toBe(1.234);
  });

  it('keeps the unambiguous grouping forms', () => {
    expect(parseCsvNumber('1.234,56')).toBe(1234.56);
    expect(parseCsvNumber('1.234.567')).toBe(1234567);
    expect(parseCsvNumber('1,234')).toBe(1234);
    expect(parseCsvNumber('1,234.5')).toBe(1234.5);
    expect(parseCsvNumber('12,5')).toBe(12.5);
    expect(parseCsvNumber('1,2345')).toBe(1.2345);
    expect(parseCsvNumber('3.5')).toBe(3.5);
    expect(parseCsvNumber('0.5')).toBe(0.5);
  });

  it('still refuses an arrangement it cannot read', () => {
    expect(parseCsvNumber('1,23,4')).toBeNaN();
    expect(parseCsvNumber('')).toBeNaN();
  });
});

describe('parseCsvTable: a quote left open at the end of the file fails', () => {
  it('throws instead of importing a truncated field', () => {
    expect(() => parseCsvTable('name,id\n"abc,1\n')).toThrow(/ends inside a quoted field/);
    expect(() => parseCsvTable('name,id\n"abc')).toThrow(/ends inside a quoted field/);
  });

  it('names the row the quote was opened on', () => {
    expect(() => parseCsvTable('name,id\nAlpha,1\n"abc,2\n')).toThrow(/row 3/);
  });

  it('keeps every legitimately quoted file importing', () => {
    expect(parseCsvTable('name,id\n"abc,1",2\n').rows[0]).toEqual({ name: 'abc,1', id: '2' });
    expect(parseCsvTable('name,id\n"A ""B""",2\n').rows[0]).toEqual({ name: 'A "B"', id: '2' });
    expect(parseCsvTable('name,id\n"Widget, ""Gadget""\nJr",A1\n').rows[0]).toEqual({
      name: 'Widget, "Gadget"\nJr',
      id: 'A1',
    });
  });

  it('keeps a file that ends mid-row without an open quote importing', () => {
    expect(parseCsvTable('name,id\nAlpha')).toEqual({ headers: ['name', 'id'], rows: [{ name: 'Alpha', id: '' }], warnings: [], blankRowCount: 0, truncations: [], truncatedCellCount: 0, truncatedHeaderCount: 0, refusedOverflowRowCount: 0, droppedOverflowCellCount: 0 });
  });
});

describe('parseCsvTable: delimiter detection after W7 merge', () => {
  it('keeps comma, semicolon, tab and pipe detection on the shared engine helper', () => {
    expect(parseCsvTable('name;tag\nMaple;1')).toEqual({ headers: ['name', 'tag'], rows: [{ name: 'Maple', tag: '1' }], warnings: [], blankRowCount: 0, truncations: [], truncatedCellCount: 0, truncatedHeaderCount: 0, refusedOverflowRowCount: 0, droppedOverflowCellCount: 0 });
    expect(parseCsvTable('name\ttag\nMaple\t1')).toEqual({ headers: ['name', 'tag'], rows: [{ name: 'Maple', tag: '1' }], warnings: [], blankRowCount: 0, truncations: [], truncatedCellCount: 0, truncatedHeaderCount: 0, refusedOverflowRowCount: 0, droppedOverflowCellCount: 0 });
    expect(parseCsvTable('name|tag\nMaple|1')).toEqual({ headers: ['name', 'tag'], rows: [{ name: 'Maple', tag: '1' }], warnings: [], blankRowCount: 0, truncations: [], truncatedCellCount: 0, truncatedHeaderCount: 0, refusedOverflowRowCount: 0, droppedOverflowCellCount: 0 });
    expect(parseDelimitedTable('name;tag\nMaple;1')).toMatchObject({ headers: ['name', 'tag'] });
  });
});


describe('parseDelimitedTable: the non-CSV import entry point has the same rule', () => {
  it('keeps legitimately quoted and mid-row files importing', () => {
    expect(parseDelimitedTable('name,id\n"abc,1",2\n').rows[0]).toEqual({ name: 'abc,1', id: '2' });
    expect(parseDelimitedTable('name,id\nAlpha').rows[0]).toEqual({ name: 'Alpha', id: '' });
  });
});

describe('R8 row 14: one shared delimited-table parser with both callers\' limits', () => {
  it('reads byte input in the engine copy with the feature limits and messages', () => {
    const bytes = new TextEncoder().encode('name;tag\nMaple;1\nBirch;2');
    const engine = parseDelimitedTable(bytes, {
      maxBytes: 200,
      maxRows: 2,
      payloadByteLimitMessage: (limit) => `CSV payload exceeds maximum byte limit (${limit})`,
      textByteLimitMessage: (limit) => `CSV text exceeds maximum byte limit (${limit})`,
      rowLimitMessage: (limit) => `CSV table exceeds maximum row limit (${limit})`,
    });
    expect(engine.headers).toEqual(['name', 'tag']);
    expect(engine.rows).toEqual([
      { name: 'Maple', tag: '1' },
      { name: 'Birch', tag: '2' },
    ]);
    expect(() =>
      parseDelimitedTable(bytes, {
        maxBytes: 4,
        payloadByteLimitMessage: (limit) => `CSV payload exceeds maximum byte limit (${limit})`,
      })
    ).toThrow('CSV payload exceeds maximum byte limit (4)');
    expect(() =>
      parseDelimitedTable(bytes, {
        maxRows: 1,
        rowLimitMessage: (limit) => `CSV table exceeds maximum row limit (${limit})`,
      })
    ).toThrow('CSV table exceeds maximum row limit (1)');
  });

  it('keeps the feature readings, limits and error text unchanged', () => {
    expect(parseCsvTable('name;tag\nMaple;1')).toEqual({
      headers: ['name', 'tag'],
      rows: [{ name: 'Maple', tag: '1' }],
      warnings: [],
      blankRowCount: 0,
      truncations: [],
      truncatedCellCount: 0,
      truncatedHeaderCount: 0,
      refusedOverflowRowCount: 0,
      droppedOverflowCellCount: 0,
    });
    expect(() => parseCsvTable(new Uint8Array(20), { maxBytes: 4 })).toThrow(
      'CSV payload exceeds maximum byte limit (4)'
    );
    expect(() => parseCsvTable('abcdefgh', { maxBytes: 4 })).toThrow(
      'CSV text exceeds maximum byte limit (4)'
    );
    expect(() => parseCsvTable('a\n1\n2', { maxRows: 1 })).toThrow(
      'CSV table exceeds maximum row limit (1)'
    );
    expect(() => parseCsvTable('a,b\n"open,2')).toThrow(
      'CSV ends inside a quoted field opened on row 2: add the closing quote or remove it.'
    );
    expect(parseCsvTable('Quarterly Export - 2025\nName,Tags\nAda,founder').headers).toEqual([
      'Quarterly Export - 2025',
    ]);
    expect(parseDelimitedTable('Quarterly Export - 2025\nName,Tags\nAda,founder').headers).toEqual([
      'Name',
      'Tags',
    ]);
    // Deliberate change (audits #4 F3 / #5 F-2): the feature reader now refuses an overflow
    // row like the engine default and surfaces the warning, instead of silently dropping the
    // extra cell and importing the shifted row.
    const overflow = parseCsvTable('name,tag\nMaple,1,extra');
    expect(overflow.rows).toEqual([]);
    expect(overflow.refusedOverflowRowCount).toBe(1);
    expect(overflow.warnings).toHaveLength(1);
    expect(parseDelimitedTable('name,tag\nMaple,1,extra').warnings).toHaveLength(1);
  });
});

describe('parseFlexibleWeightToGrams: a grouping comma is part of the number', () => {
  it('keeps the unambiguous forms unchanged', () => {
    expect(parseFlexibleWeightToGrams('1.234', 'lbs')).toBe(560);
    expect(parseFlexibleWeightToGrams('8.5', 'lbs')).toBe(3856);
    expect(parseFlexibleWeightToGrams('8 lbs 4 oz', '')).toBe(3742);
    expect(parseFlexibleWeightToGrams('3850', 'g')).toBe(3850);
    expect(parseFlexibleWeightToGrams('42', 'kg')).toBe(42000);
  });
});
