/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { describe, expect, it } from 'vitest';
import {
  appendStorageForecastSample,
  computeStorageForecast,
  normalizeStorageForecastSamples,
  rankStorageContributors,
  STORAGE_FORECAST_MAX_SAMPLES,
  STORAGE_FORECAST_NOT_ENOUGH_HISTORY_LABEL,
  STORAGE_FORECAST_QUOTA_UNAVAILABLE_LABEL,
} from '../storageForecast';

const MB = 1024 * 1024;

describe('computeStorageForecast', () => {
  it('reports enough history honestly when only one sample exists', () => {
    const forecast = computeStorageForecast({
      samples: [{ atIso: '2026-12-01T00:00:00.000Z', usedBytes: 10 * MB }],
      quotaBytes: 100 * MB,
      nowIso: '2026-12-01T12:00:00.000Z',
    });
    expect(forecast.usedBytes).toBe(10 * MB);
    expect(forecast.freeBytes).toBe(90 * MB);
    expect(forecast.estimatedDaysLeft).toBeNull();
    expect(forecast.label).toBe(STORAGE_FORECAST_NOT_ENOUGH_HISTORY_LABEL);
  });

  it('reports enough history honestly for flat growth', () => {
    const forecast = computeStorageForecast({
      samples: [
        { atIso: '2026-12-01T00:00:00.000Z', usedBytes: 20 * MB },
        { atIso: '2026-12-11T00:00:00.000Z', usedBytes: 20 * MB },
      ],
      quotaBytes: 100 * MB,
      nowIso: '2026-12-11T00:00:00.000Z',
    });
    expect(forecast.bytesPerDay).toBe(0);
    expect(forecast.estimatedDaysLeft).toBeNull();
    expect(forecast.label).toBe(STORAGE_FORECAST_NOT_ENOUGH_HISTORY_LABEL);
  });

  it('reports enough history honestly when usage is shrinking', () => {
    const forecast = computeStorageForecast({
      samples: [
        { atIso: '2026-12-01T00:00:00.000Z', usedBytes: 50 * MB },
        { atIso: '2026-12-11T00:00:00.000Z', usedBytes: 30 * MB },
      ],
      quotaBytes: 100 * MB,
      nowIso: '2026-12-11T00:00:00.000Z',
    });
    expect(forecast.bytesPerDay).toBeLessThan(0);
    expect(forecast.estimatedDaysLeft).toBeNull();
    expect(forecast.label).toBe(STORAGE_FORECAST_NOT_ENOUGH_HISTORY_LABEL);
  });

  it('marks a zero quota as unavailable without inventing a window', () => {
    const forecast = computeStorageForecast({
      samples: [
        { atIso: '2026-12-01T00:00:00.000Z', usedBytes: 10 * MB },
        { atIso: '2026-12-11T00:00:00.000Z', usedBytes: 20 * MB },
      ],
      quotaBytes: 0,
      nowIso: '2026-12-11T00:00:00.000Z',
    });
    expect(forecast.freeBytes).toBeNull();
    expect(forecast.estimatedDaysLeft).toBeNull();
    expect(forecast.label).toBe(STORAGE_FORECAST_QUOTA_UNAVAILABLE_LABEL);
  });

  it('computes growing samples with a UTC date and readable estimate', () => {
    const forecast = computeStorageForecast({
      samples: [
        { atIso: '2026-12-01T00:00:00.000Z', usedBytes: 20 * MB },
        { atIso: '2026-12-11T00:00:00.000Z', usedBytes: 40 * MB },
      ],
      quotaBytes: 100 * MB,
      nowIso: '2026-12-11T00:00:00.000Z',
    });
    expect(forecast.bytesPerDay).toBeCloseTo(2 * MB, 5);
    expect(forecast.estimatedDaysLeft).toBeCloseTo(30, 5);
    expect(forecast.label).toContain('January 10, 2027');
    expect(forecast.label).toContain('about 30 days');
  });

  it('reports a full quota with zero days left', () => {
    const forecast = computeStorageForecast({
      samples: [
        { atIso: '2026-12-01T00:00:00.000Z', usedBytes: 50 * MB },
        { atIso: '2026-12-11T00:00:00.000Z', usedBytes: 100 * MB },
      ],
      quotaBytes: 100 * MB,
      nowIso: '2026-12-11T00:00:00.000Z',
    });
    expect(forecast.estimatedDaysLeft).toBe(0);
    expect(forecast.label).toContain('December 11, 2026');
    expect(forecast.label.endsWith('.')).toBe(false);
  });
});

describe('sample history helpers', () => {
  it('normalizes malformed entries and caps the history to the newest 30', () => {
    const raw: unknown[] = [];
    for (let i = 0; i < 40; i += 1) {
      const day = String((i % 28) + 1).padStart(2, '0');
      const month = String(Math.floor(i / 28) + 1).padStart(2, '0');
      raw.push({ atIso: `2026-${month}-${day}T00:00:00.000Z`, usedBytes: i });
    }
    raw.push({ atIso: 'not-a-date', usedBytes: 1 }, { atIso: '2026-12-01', usedBytes: -4 }, null);
    const clean = normalizeStorageForecastSamples(raw);
    expect(clean).toHaveLength(STORAGE_FORECAST_MAX_SAMPLES);
    expect(clean[clean.length - 1].usedBytes).toBe(39);
  });

  it('keeps one reading per day and updates that day when bytes change', () => {
    const first = appendStorageForecastSample(
      [],
      { atIso: '2026-12-10T08:00:00.000Z', usedBytes: 10 * MB },
      '2026-12-10T08:00:00.000Z'
    );
    const sameDaySameBytes = appendStorageForecastSample(
      first,
      { atIso: '2026-12-10T09:00:00.000Z', usedBytes: 10 * MB },
      '2026-12-10T09:00:00.000Z'
    );
    expect(sameDaySameBytes).toStrictEqual(first);

    const sameDayMore = appendStorageForecastSample(
      first,
      { atIso: '2026-12-10T10:00:00.000Z', usedBytes: 12 * MB },
      '2026-12-10T10:00:00.000Z'
    );
    expect(sameDayMore).toHaveLength(1);
    expect(sameDayMore[0].usedBytes).toBe(12 * MB);
  });
});

describe('rankStorageContributors', () => {
  it('sorts descending, keeps the top 5 and rolls the rest into Other', () => {
    const ranked = rankStorageContributors([
      { id: 'a', label: 'A', bytes: 10 },
      { id: 'b', label: 'B', bytes: 70 },
      { id: 'c', label: 'C', bytes: 40 },
      { id: 'd', label: 'D', bytes: 30 },
      { id: 'e', label: 'E', bytes: 20 },
      { id: 'f', label: 'F', bytes: 15 },
      { id: 'g', label: 'G', bytes: 5 },
    ]);
    expect(ranked.map((item) => item.id)).toEqual(['b', 'c', 'd', 'e', 'f', 'other']);
    expect(ranked[5].label).toBe('Other (2)');
    expect(ranked[5].bytes).toBe(15);
  });

  it('returns fewer rows without an Other bucket when 5 or fewer items exist', () => {
    const ranked = rankStorageContributors([
      { id: 'a', label: 'A', bytes: 1 },
      { id: 'b', label: 'B', bytes: 3 },
    ]);
    expect(ranked.map((item) => item.id)).toEqual(['b', 'a']);
  });
});
