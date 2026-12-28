/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * PART 1 — FOR HUMANS: Writes records out as a spreadsheet, without knowing which columns or fields the app happens to use.
 * PART 2 — FOR AI / DEVELOPERS:
 *
 * Schema-Agnostic CSV Exporter Engine (`@features/csv-exporter/csvExporter.ts`).
 *
 * Pure TypeScript RFC-4180 CSV serializer with UTF-8 BOM and formula-injection sanitization.
 * Zero domain terms, zero DOM dependencies, zero cross-feature imports.
 */

import { utf8StringToBytes } from '@engine/binaryEncoding';
import {
  CSV_UTF8_BOM,
  escapeCsvCellWithLimit,
  escapeCsvCellWithLimitReport,
  type CsvCellEscapeReport,
} from '@engine/codecs/textFormats';
import { localDateIsoFromDate, nowEpochMs, slugifySegment } from '@engine/primitives';
import { createFeatureModule } from '../featureModule.interface';
import type { IFeatureModule } from '../featureModule.interface';
import type {
  CsvExportOptions,
  CsvExportOutput,
  CsvExportSchema,
  CsvExportTruncation,
} from './types';

export { CSV_UTF8_BOM };

/** Feature-level cell cap (higher than the Alpha 2 domain default). */
const FEATURE_CSV_CELL_MAX_LENGTH = 32_000;

/**
 * Escapes a single CSV cell (RFC-4180 + formula-injection protection) via the shared engine
 * encoder, keeping at most 32,000 characters. String-only form: it cannot report a cut, so
 * `exportRecordsToCsv` uses `escapeCsvCellWithReport` and surfaces every truncation.
 */
export function escapeCsvCell(value: unknown): string {
  return escapeCsvCellWithLimit(value, FEATURE_CSV_CELL_MAX_LENGTH);
}

/** `escapeCsvCell` with the truncation report, at the same 32,000-character cap. */
export function escapeCsvCellWithReport(value: unknown): CsvCellEscapeReport {
  return escapeCsvCellWithLimitReport(value, FEATURE_CSV_CELL_MAX_LENGTH);
}

/** Detail entries kept in `CsvExportOutput.truncations`; counts and warnings stay exact. */
const MAX_EXPORT_TRUNCATION_DETAILS = 100;

/**
 * The keeper's local calendar day as `YYYY-MM-DD`, using the shared clock-skew helpers so the
 * default follows the same adjusted clock as the app's `todayDateIso()`: a keeper exporting at
 * 8 PM gets today's date, not the UTC date that is already tomorrow. A host records its server
 * skew with `setCoreClockSkewMs`; with no skew this is the device's local day.
 */
function localDateSlug(): string {
  return localDateIsoFromDate(new Date(nowEpochMs()));
}

/**
 * Builds a deterministic, URL- and filename-safe CSV export filename with a date slug.
 *
 * @param prefix Leading domain or entity slug (e.g. 'records')
 * @param segment Optional sub-category or filter segment
 * @param dateSlug Optional ISO date string (defaults to the keeper's local calendar day)
 * @returns Clean filename string ending in .csv
 */
export function buildDatedCsvFilename(
  prefix: string,
  segment?: string,
  dateSlug?: string
): string {
  const baseSlug = slugifySegment(prefix, 'data');
  const stamp = slugifySegment(dateSlug || localDateSlug(), 'export');
  if (segment && segment.trim()) {
    return `${baseSlug}-${slugifySegment(segment, 'subset')}-export-${stamp}.csv`;
  }
  return `${baseSlug}-export-${stamp}.csv`;
}

/**
 * Serializes typed records into an RFC-4180 CSV output package with optional UTF-8 BOM.
 *
 * @param records Readonly array of records to export
 * @param schema Column definitions, formatters, and line-ending configuration
 * @param options Export overrides (filename, date slug, subset segment)
 * @returns CsvExportOutput containing filename, csvText, binary bytes, row/column counts, and
 *   `warnings`/`truncations` naming every cell the 32,000-character cap cut. Check `warnings`
 *   before handing the file over: non-empty means the export does not hold every value whole.
 */
export function exportRecordsToCsv<TRecord>(
  records: readonly TRecord[],
  schema: CsvExportSchema<TRecord>,
  options: CsvExportOptions = {}
): CsvExportOutput {
  const lineEnding = schema.lineEnding ?? '\r\n';
  const includeBom = schema.includeBom !== false;

  const truncations: CsvExportTruncation[] = [];
  let truncatedCellCount = 0;
  let truncatedHeaderCount = 0;
  let firstTruncatedCell: CsvExportTruncation | null = null;
  let firstTruncatedHeader: CsvExportTruncation | null = null;

  const escapeTracked = (
    value: unknown,
    kind: 'cell' | 'header',
    rowNumber: number,
    columnIndex: number
  ): string => {
    const report = escapeCsvCellWithReport(value);
    if (report.truncated) {
      const col = schema.columns[columnIndex];
      const detail: CsvExportTruncation = {
        kind,
        rowNumber,
        columnIndex,
        columnKey: col.key,
        header: col.header.slice(0, 200),
        originalLength: report.originalLength,
        keptLength: report.keptLength,
        maxLength: report.maxLength,
      };
      if (truncations.length < MAX_EXPORT_TRUNCATION_DETAILS) truncations.push(detail);
      if (kind === 'cell') {
        truncatedCellCount++;
        if (!firstTruncatedCell) firstTruncatedCell = detail;
      } else {
        truncatedHeaderCount++;
        if (!firstTruncatedHeader) firstTruncatedHeader = detail;
      }
    }
    return report.text;
  };

  const headerLine = schema.columns
    .map((col, idx) => escapeTracked(col.header, 'header', 0, idx))
    .join(',');
  const dataLines = records.map((record, rowIdx) =>
    schema.columns.map((col, idx) => escapeTracked(col.format(record), 'cell', rowIdx + 1, idx)).join(',')
  );

  const warnings: string[] = [];
  if (truncatedCellCount > 0 && firstTruncatedCell) {
    const first: CsvExportTruncation = firstTruncatedCell;
    warnings.push(
      `${truncatedCellCount} ${truncatedCellCount === 1 ? 'cell was' : 'cells were'} longer than the ${FEATURE_CSV_CELL_MAX_LENGTH.toLocaleString('en-US')}-character export limit and ${truncatedCellCount === 1 ? 'was' : 'were'} cut short in this file (first at row ${first.rowNumber}, column "${first.header}", ${first.originalLength.toLocaleString('en-US')} characters) — the full text is still in the app, but not in this export`
    );
  }
  if (truncatedHeaderCount > 0 && firstTruncatedHeader) {
    const first: CsvExportTruncation = firstTruncatedHeader;
    warnings.push(
      `${truncatedHeaderCount} ${truncatedHeaderCount === 1 ? 'header was' : 'headers were'} longer than the ${FEATURE_CSV_CELL_MAX_LENGTH.toLocaleString('en-US')}-character export limit and ${truncatedHeaderCount === 1 ? 'was' : 'were'} cut short in this file (first: column "${first.columnKey}", ${first.originalLength.toLocaleString('en-US')} characters)`
    );
  }
  const totalTruncations = truncatedCellCount + truncatedHeaderCount;
  if (totalTruncations > truncations.length) {
    warnings.push(
      `only the first ${truncations.length} truncation details are listed; the counts cover all ${totalTruncations}`
    );
  }

  const body = [headerLine, ...dataLines].join(lineEnding);
  const csvText = includeBom ? `${CSV_UTF8_BOM}${body}` : body;

  return {
    schemaId: schema.schemaId,
    filename: buildDatedCsvFilename(
      options.filePrefix || schema.schemaId,
      options.segment,
      options.dateSlug
    ),
    csvText,
    bytes: utf8StringToBytes(csvText),
    rowCount: records.length,
    columnCount: schema.columns.length,
    warnings,
    truncations,
    truncatedCellCount,
    truncatedHeaderCount,
  };
}

export function createCsvExporterFeatureModule(): IFeatureModule<
  { schemaId?: string },
  { ready: boolean; lastSchemaId?: string }
> {
  return createFeatureModule<
    { schemaId?: string },
    { ready: boolean; lastSchemaId?: string }
  >({
    metadata: {
      id: 'csv-exporter',
      name: 'Schema-Agnostic CSV Exporter',
      version: '1.0.0',
      description: 'Reusable RFC-4180 tabular exporter with UTF-8 BOM and formula-cell sanitization.',
    },
    initialState: { lastSchemaId: undefined },
    applyConfig: (state, config) => {
      state.lastSchemaId = config?.schemaId;
    },
  });
}
