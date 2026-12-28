/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * The default CSV date slug follows the recorded clock-skew offset, while a caller's dateSlug
 * and the `YYYY-MM-DD` filename shape stay unchanged.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { localDateIsoFromDate, setCoreClockSkewMs } from '@engine/primitives';
import { buildDatedCsvFilename, exportRecordsToCsv } from '../csvExporter';
import type { CsvExportSchema } from '../types';

const schema: CsvExportSchema<{ name: string }> = {
  schemaId: 'records',
  columns: [{ key: 'name', header: 'Name', format: (r) => r.name }],
};

describe('CSV export default date slug', () => {
  afterEach(() => {
    setCoreClockSkewMs(0);
    vi.useRealTimers();
  });

  it('follows the recorded skew-adjusted local day in the same filename shape', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-15T02:00:00Z'));
    const skewMs = 26 * 60 * 60 * 1000;
    setCoreClockSkewMs(skewMs);
    const rawDay = localDateIsoFromDate(new Date(Date.now()));
    const adjustedDay = localDateIsoFromDate(new Date(Date.now() + skewMs));
    expect(adjustedDay).not.toBe(rawDay);
    expect(buildDatedCsvFilename('inventory')).toBe(`inventory-export-${adjustedDay}.csv`);
    expect(exportRecordsToCsv([{ name: 'Maple' }], schema).filename).toBe(
      `records-export-${adjustedDay}.csv`
    );
  });

  it('keeps a caller dateSlug as supplied', () => {
    setCoreClockSkewMs(26 * 60 * 60 * 1000);
    expect(buildDatedCsvFilename('inventory', 'rabbit', '2026-01-01')).toBe(
      'inventory-rabbit-export-2026-01-01.csv'
    );
  });
});
