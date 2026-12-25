/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * PART 1 — FOR HUMANS: The shared shapes used by the spreadsheet export feature.
 * PART 2 — FOR AI / DEVELOPERS:
 *
 * Schema-Agnostic CSV Exporter Contracts (`@features/csv-exporter/types.ts`).
 */

export interface CsvExportColumn<TRecord> {
  readonly key: string;
  readonly header: string;
  readonly format: (record: TRecord) => unknown;
}

export interface CsvExportSchema<TRecord> {
  readonly schemaId: string;
  readonly columns: readonly CsvExportColumn<TRecord>[];
  readonly includeBom?: boolean;
  readonly lineEnding?: '\r\n' | '\n';
}

export interface CsvExportOptions {
  readonly filePrefix?: string;
  readonly segment?: string;
  readonly dateSlug?: string;
}

/**
 * One cell the export cap cut short. The cap stays as a safety guard, but a cut is always
 * counted in `CsvExportOutput` and named in its `warnings` — an export must never silently
 * lose the end of a keeper's note. The detail list is capped; the counts stay exact.
 */
export interface CsvExportTruncation {
  readonly kind: 'cell' | 'header';
  /** 0 for the header row, otherwise the 1-based data row. */
  readonly rowNumber: number;
  readonly columnIndex: number;
  readonly columnKey: string;
  readonly header: string;
  /** Cleaned length before the cap. */
  readonly originalLength: number;
  /** Length actually written. */
  readonly keptLength: number;
  /** The cap that was applied. */
  readonly maxLength: number;
}

export interface CsvExportOutput {
  readonly schemaId: string;
  readonly filename: string;
  readonly csvText: string;
  readonly bytes: Uint8Array;
  readonly rowCount: number;
  readonly columnCount: number;
  /**
   * Keeper-readable warnings for anything the export cut. Empty means the file holds every
   * value whole; a caller handing the file to the keeper must show these when non-empty.
   */
  readonly warnings: string[];
  /** Per-truncation detail, capped at 100 entries; counts below stay exact past the cap. */
  readonly truncations: CsvExportTruncation[];
  /** Data cells cut at the export cap. */
  readonly truncatedCellCount: number;
  /** Header cells cut at the export cap. */
  readonly truncatedHeaderCount: number;
}
