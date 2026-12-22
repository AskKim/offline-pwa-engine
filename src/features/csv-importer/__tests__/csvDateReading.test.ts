/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */
import { describe, expect, it } from 'vitest';
import { normalizeFlexibleDateIso } from '@engine/codecs/archiveAndCsvUtils';
import { normalizeDateStringIso } from '../csvParser';

const cases = [
  ['03.05.2024', ''],
  ['13.05.2024', '2024-05-13'],
  ['05.13.2024', '2024-05-13'],
  ['31.12.2023', '2023-12-31'],
  ['04/01/2024', '2024-04-01'],
  ['5/6/24', '2024-05-06'],
  ['2023-02-30', ''],
  ['2023-01', ''],
  ['45123', '2023-07-16'],
  ['14 Nov 2025', '2025-11-14'],
] as const;

describe('CSV date reading', () => {
  it.each(cases)('reads %s as %s on the importer and the engine', (raw, expected) => {
    expect(normalizeDateStringIso(raw)).toBe(expected);
    expect(normalizeFlexibleDateIso(raw)).toBe(expected);
  });
});
