/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * PART 1 — FOR HUMANS: Turns a short history of browser storage readings into a calm, honest
 * forecast: how much space is used, how fast it grew, and when it might fill up — or a plain
 * "not enough growth history yet" when the readings cannot support a date.
 * PART 2 — FOR AI / DEVELOPERS:
 *
 * Pure TypeScript Storage Forecast (`src/domain/storageForecast.ts`).
 *
 * ZERO browser DOM, `localStorage`, or Node APIs: the screen reads and writes its 30-entry history
 * through the safe storage probe, and this module only validates, appends and computes.
 *
 * Honesty rules:
 * - Fewer than 2 valid samples, an invalid time span, or growth <= 0 never invents a fill-up date.
 * - A missing or non-positive quota reports the quota as unavailable instead of guessing one.
 * - Calendar date math uses `Date.UTC(y, m - 1, d + offset)` on the `YYYY-MM-DD` prefix.
 */

export const STORAGE_FORECAST_MAX_SAMPLES = 30;
const STORAGE_FORECAST_TOP_CONTRIBUTORS = 5;
export const STORAGE_FORECAST_QUOTA_UNAVAILABLE_LABEL =
  'Storage quota unavailable in this browser. Use Backup Copies to free space.';
export const STORAGE_FORECAST_NOT_ENOUGH_HISTORY_LABEL = 'Not enough growth history yet';

const MS_PER_DAY = 86_400_000;
const YMD_PREFIX = /^(\d{4})-(\d{2})-(\d{2})/;
const MONTH_NAMES = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
] as const;

/** One storage reading: when it was taken and how many bytes the site used. */
export interface StorageForecastSample {
  readonly atIso: string;
  readonly usedBytes: number;
}

/** One ranked space contributor shown under the forecast. */
export interface StorageContributorItem {
  readonly id: string;
  readonly label: string;
  readonly bytes: number;
  readonly kind?: 'photo' | 'record' | 'other';
}

/** A ranked contributor row; the final row may be the rolled-up `Other` bucket. */
interface StorageContributor extends StorageContributorItem {
  readonly bytes: number;
}

/** The computed forecast and its plain-English sentence. */
interface StorageForecast {
  readonly usedBytes: number;
  readonly freeBytes: number | null;
  readonly bytesPerDay: number;
  readonly estimatedDaysLeft: number | null;
  readonly label: string;
}

/** Input to `computeStorageForecast`. */
interface StorageForecastInput {
  readonly samples: readonly StorageForecastSample[];
  readonly quotaBytes: number;
  readonly nowIso: string;
}

function isValidSample(sample: unknown): sample is StorageForecastSample {
  if (!sample || typeof sample !== 'object') return false;
  const candidate = sample as { atIso?: unknown; usedBytes?: unknown };
  if (typeof candidate.atIso !== 'string' || candidate.atIso.trim() === '') return false;
  const used = Number(candidate.usedBytes);
  return Number.isFinite(used) && used >= 0;
}

function validSampleTimestampMs(sample: StorageForecastSample): number | null {
  const ms = Date.parse(sample.atIso);
  return Number.isFinite(ms) ? ms : null;
}

function addDaysToYmd(ymd: string, days: number): string | null {
  const match = YMD_PREFIX.exec(ymd);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const stamp = new Date(Date.UTC(year, month - 1, day + Math.round(days)));
  if (!Number.isFinite(stamp.getTime())) return null;
  const y = stamp.getUTCFullYear();
  const m = stamp.getUTCMonth();
  const d = stamp.getUTCDate();
  return `${MONTH_NAMES[m]} ${d}, ${y}`;
}

function formatDayCount(days: number): string {
  const rounded = Math.max(0, Math.round(days));
  if (rounded < 1) return 'less than a day';
  return rounded === 1 ? 'about 1 day' : `about ${rounded} days`;
}

/**
 * Keeps only valid samples in time order, capped to the newest 30 readings.
 */
export function normalizeStorageForecastSamples(raw: unknown): StorageForecastSample[] {
  if (!Array.isArray(raw)) return [];
  const withTime = raw
    .filter(isValidSample)
    .map((sample) => ({ sample, ms: validSampleTimestampMs(sample) }))
    .filter((entry): entry is { sample: StorageForecastSample; ms: number } => entry.ms !== null)
    .sort((a, b) => a.ms - b.ms);
  const kept = withTime.slice(-STORAGE_FORECAST_MAX_SAMPLES);
  return kept.map((entry) => ({
    atIso: entry.sample.atIso,
    usedBytes: Math.max(0, Number(entry.sample.usedBytes) || 0),
  }));
}

/**
 * Appends one reading to the history, keeping at most one reading per UTC day and the newest
 * 30 entries. Returns the same array when the reading adds nothing (same day, same bytes).
 */
export function appendStorageForecastSample(
  samples: readonly StorageForecastSample[],
  sample: StorageForecastSample,
  nowIso: string = sample.atIso
): StorageForecastSample[] {
  const clean = normalizeStorageForecastSamples(samples);
  if (!isValidSample(sample)) return clean;
  const nextSample: StorageForecastSample = {
    atIso: sample.atIso,
    usedBytes: Math.max(0, Number(sample.usedBytes) || 0),
  };
  const dayKey = nowIso.slice(0, 10);
  const last = clean[clean.length - 1];
  if (last && last.atIso.slice(0, 10) === dayKey && dayKey.length > 0) {
    if (last.usedBytes === nextSample.usedBytes) return clean;
    return [...clean.slice(0, -1), nextSample].slice(-STORAGE_FORECAST_MAX_SAMPLES);
  }
  return [...clean, nextSample].slice(-STORAGE_FORECAST_MAX_SAMPLES);
}

/**
 * Computes the storage forecast from the sample history and the browser quota.
 *
 * Never fabricates a fill-up date: fewer than 2 valid samples, a zero time span, or bytes per day
 * at or below zero all produce `estimatedDaysLeft: null` with the honest "not enough history" label.
 */
export function computeStorageForecast({
  samples,
  quotaBytes,
  nowIso,
}: StorageForecastInput): StorageForecast {
  const clean = normalizeStorageForecastSamples(samples);
  const latest = clean[clean.length - 1];
  const usedBytes = latest ? latest.usedBytes : 0;
  const quota = Number(quotaBytes);
  const quotaAvailable = Number.isFinite(quota) && quota > 0;

  if (!quotaAvailable) {
    return {
      usedBytes,
      freeBytes: null,
      bytesPerDay: 0,
      estimatedDaysLeft: null,
      label: STORAGE_FORECAST_QUOTA_UNAVAILABLE_LABEL,
    };
  }

  const freeBytes = Math.max(0, quota - usedBytes);
  const first = clean[0];
  const last = clean[clean.length - 1];

  if (clean.length < 2 || !first || !last) {
    return {
      usedBytes,
      freeBytes,
      bytesPerDay: 0,
      estimatedDaysLeft: null,
      label: STORAGE_FORECAST_NOT_ENOUGH_HISTORY_LABEL,
    };
  }

  const firstMs = validSampleTimestampMs(first);
  const lastMs = validSampleTimestampMs(last);
  if (firstMs === null || lastMs === null) {
    return {
      usedBytes,
      freeBytes,
      bytesPerDay: 0,
      estimatedDaysLeft: null,
      label: STORAGE_FORECAST_NOT_ENOUGH_HISTORY_LABEL,
    };
  }

  const spanDays = (lastMs - firstMs) / MS_PER_DAY;
  if (!Number.isFinite(spanDays) || spanDays <= 0) {
    return {
      usedBytes,
      freeBytes,
      bytesPerDay: 0,
      estimatedDaysLeft: null,
      label: STORAGE_FORECAST_NOT_ENOUGH_HISTORY_LABEL,
    };
  }

  const bytesPerDay = (last.usedBytes - first.usedBytes) / spanDays;
  if (!Number.isFinite(bytesPerDay) || bytesPerDay <= 0) {
    return {
      usedBytes,
      freeBytes,
      bytesPerDay: Number.isFinite(bytesPerDay) ? bytesPerDay : 0,
      estimatedDaysLeft: null,
      label: STORAGE_FORECAST_NOT_ENOUGH_HISTORY_LABEL,
    };
  }

  const estimatedDaysLeft = Math.max(0, freeBytes / bytesPerDay);
  const dateText = addDaysToYmd(nowIso, estimatedDaysLeft);
  const label =
    estimatedDaysLeft > 36_500
      ? 'At the recent growth rate, this browser has more than 100 years of space left'
      : dateText !== null
        ? `At the recent growth rate, this browser fills up around ${dateText} (${formatDayCount(estimatedDaysLeft)})`
        : `At the recent growth rate, this browser has space for ${formatDayCount(estimatedDaysLeft)}`;

  return {
    usedBytes,
    freeBytes,
    bytesPerDay,
    estimatedDaysLeft,
    label,
  };
}

/**
 * Ranks contributors by bytes, highest first, keeping the top 5 and rolling the rest into `Other`.
 */
export function rankStorageContributors(
  items: readonly StorageContributorItem[]
): StorageContributor[] {
  const valid = items
    .filter((item) => item && typeof item.id === 'string' && typeof item.label === 'string')
    .map((item) => ({
      id: item.id,
      label: item.label,
      bytes: Math.max(0, Number(item.bytes) || 0),
      kind: item.kind,
    }))
    .sort((a, b) => b.bytes - a.bytes || a.label.localeCompare(b.label) || a.id.localeCompare(b.id));

  if (valid.length <= STORAGE_FORECAST_TOP_CONTRIBUTORS) return valid;

  const top = valid.slice(0, STORAGE_FORECAST_TOP_CONTRIBUTORS);
  const rest = valid.slice(STORAGE_FORECAST_TOP_CONTRIBUTORS);
  const otherBytes = rest.reduce((sum, item) => sum + item.bytes, 0);
  return [
    ...top,
    {
      id: 'other',
      label: `Other (${rest.length})`,
      bytes: otherBytes,
      kind: 'other',
    },
  ];
}
