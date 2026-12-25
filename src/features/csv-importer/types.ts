/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * PART 1 — FOR HUMANS: The shared shapes used by the spreadsheet import feature.
 * PART 2 — FOR AI / DEVELOPERS:
 *
 * Schema-Agnostic CSV Importer Contracts (`@features/csv-importer/types.ts`).
 */

import type { DelimitedTableTruncation } from '@engine/codecs/archiveAndCsvUtils';

export type { DelimitedTableTruncation };

export type CsvFieldType = 'string' | 'number' | 'integer' | 'boolean' | 'date' | 'enum';

export interface CsvFieldDefinition<TFieldKey extends string = string> {
  readonly key: TFieldKey;
  readonly label: string;
  readonly aliases: readonly string[];
  readonly type?: CsvFieldType;
  readonly required?: boolean;
  readonly enumValues?: readonly string[];
  readonly defaultValue?: unknown;
  readonly normalize?: (rawValue: string, row: Record<string, string>) => unknown;
  readonly validate?: (value: unknown, row: Record<string, string>) => string | null;
}

export interface CsvRecordMapContext {
  readonly rowIndex: number;
  readonly rawRow: Record<string, string>;
  readonly unmappedColumns: Record<string, string>;
}

export interface CsvSchemaConfig<TRecord, TFieldKey extends string = string> {
  readonly schemaId: string;
  readonly fields: readonly CsvFieldDefinition<TFieldKey>[];
  readonly mapRecord: (
    mappedValues: Partial<Record<TFieldKey, unknown>>,
    context: CsvRecordMapContext
  ) => TRecord;
  readonly validateRecord?: (record: TRecord, rowIndex: number) => string[];
  readonly maxRows?: number;
  readonly maxBytes?: number;
}

export type CsvColumnOverrideValue<TFieldKey extends string = string> = TFieldKey | '__ignore__';

export interface CsvColumnMapping<TFieldKey extends string = string> {
  readonly header: string;
  readonly normalizedHeader: string;
  readonly assignedField: TFieldKey | '';
  readonly autoMatchedField: TFieldKey | '';
  readonly isOverride: boolean;
  readonly sampleValues: string[];
}

export interface CsvRowIssue {
  /**
   * 1-based data-row index for validation issues. Parse-level warnings (refused or truncated
   * rows/cells) use 0 and name the file line in `message`, since they may not correspond to
   * any imported record.
   */
  readonly rowIndex: number;
  readonly field?: string;
  readonly severity: 'error' | 'warning';
  readonly message: string;
}

export interface CsvImportOptions<TFieldKey extends string = string> {
  readonly columnOverrides?: Record<string, CsvColumnOverrideValue<TFieldKey>>;
  readonly skipInvalidRows?: boolean;
  readonly dryRun?: boolean;
}

export interface CsvSaveBatchResult {
  readonly savedCount: number;
  readonly skippedCount?: number;
  readonly errors?: string[];
}

export type CsvSaveRecordsCallback<TRecord> = (
  records: TRecord[]
) => Promise<CsvSaveBatchResult | void>;

export interface CsvImportResult<TRecord, TFieldKey extends string = string> {
  readonly ok: boolean;
  readonly schemaId: string;
  readonly headers: string[];
  readonly columns: CsvColumnMapping<TFieldKey>[];
  /** Data rows read, including overflow rows refused whole; blank rows are counted separately. */
  readonly totalRows: number;
  readonly validRecords: TRecord[];
  readonly issues: CsvRowIssue[];
  readonly savedCount: number;
  /** Rows not imported: invalid rows plus overflow rows refused whole. */
  readonly skippedRowCount: number;
  readonly dryRun: boolean;
  /**
   * Parse-level losses in plain words: refused overflow rows, cells cut at the
   * 20,000-character cap, headers cut at 200. Also mirrored into `issues` as warnings.
   * Empty means nothing was dropped or cut; a preview must show these when non-empty.
   */
  readonly warnings: string[];
  /** Body rows that held no value at all. */
  readonly blankRowCount: number;
  /** Per-truncation detail (capped list; the counts below stay exact). */
  readonly truncations: DelimitedTableTruncation[];
  readonly truncatedCellCount: number;
  readonly truncatedHeaderCount: number;
  readonly refusedOverflowRowCount: number;
  readonly droppedOverflowCellCount: number;
}
