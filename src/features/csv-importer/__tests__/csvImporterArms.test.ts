/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Coverage arms for `csvImporter.ts`: duplicate header columns, a row shorter than its header,
 * an import where every row fails validation, column overrides, every field type, the save
 * callback outcomes and the feature module lifecycle.
 */
import { describe, expect, it, vi } from 'vitest';
import {
  createCsvImporterFeatureModule,
  parseAndValidateCsv,
  resolveColumnMappings,
  runCsvImport,
} from '../csvImporter';
import type { CsvFieldDefinition, CsvSchemaConfig } from '../types';

type Row = Record<string, unknown>;

const baseSchema = (overrides: Partial<CsvSchemaConfig<Row, string>> = {}): CsvSchemaConfig<Row, string> => ({
  schemaId: 'probe',
  fields: [
    { key: 'name', label: 'Name', aliases: ['name'], type: 'string', required: true },
    { key: 'weight', label: 'Weight', aliases: ['weight'], type: 'number' },
  ],
  mapRecord: (values) => ({ ...values }),
  ...overrides,
});

describe('csv importer: duplicate header columns', () => {
  it('renames the duplicate header and leaves it unmapped without an override', () => {
    const result = parseAndValidateCsv('name,name,weight\nAlpha,Beta,10\n', baseSchema());
    expect(result.headers).toEqual(['name', 'name (2)', 'weight']);
    expect(result.columns.map((column) => [column.header, column.assignedField])).toEqual([
      ['name', 'name'],
      ['name (2)', ''],
      ['weight', 'weight'],
    ]);
    expect(result.validRecords).toEqual([{ name: 'Alpha', weight: 10 }]);
    expect(result.issues).toEqual([]);
  });

  it('keeps the first non-empty value when an override maps both columns to one field', () => {
    const result = parseAndValidateCsv('name,name,weight\nAlpha,Beta,10\n', baseSchema(), {
      columnOverrides: { 'name (2)': 'name' },
    });
    expect(result.validRecords).toEqual([{ name: 'Alpha', weight: 10 }]);
    expect(result.issues).toEqual([]);
  });

  it('fills the field from the second duplicate column when the first is empty', () => {
    const result = parseAndValidateCsv('name,name,weight\n,Beta,10\n', baseSchema(), {
      columnOverrides: { 'name (2)': 'name' },
    });
    expect(result.validRecords).toEqual([{ name: 'Beta', weight: 10 }]);
    expect(result.issues).toEqual([]);
  });
});

describe('csv importer: a row shorter than its header', () => {
  it('reports the missing required cell instead of reading a value', () => {
    const schema = baseSchema({
      fields: [
        { key: 'name', label: 'Name', aliases: ['name'], type: 'string', required: true },
        { key: 'weight', label: 'Weight', aliases: ['weight'], type: 'number' },
        { key: 'note', label: 'Note', aliases: ['note'], type: 'string', required: true },
      ],
    });
    const result = parseAndValidateCsv('name,weight,note\nAlpha,10\n', schema);
    expect(result.validRecords).toEqual([]);
    expect(result.skippedRowCount).toBe(1);
    expect(result.issues).toEqual([
      { rowIndex: 1, field: 'note', severity: 'error', message: 'Required field "Note" is missing' },
    ]);
  });

  it('keeps a short row valid when the missing column is optional', () => {
    const schema = baseSchema({
      fields: [
        { key: 'name', label: 'Name', aliases: ['name'], type: 'string', required: true },
        { key: 'weight', label: 'Weight', aliases: ['weight'], type: 'number' },
        { key: 'note', label: 'Note', aliases: ['note'], type: 'string' },
      ],
    });
    const result = parseAndValidateCsv('name,weight,note\nAlpha,10\n', schema);
    expect(result.validRecords).toEqual([{ name: 'Alpha', weight: 10, note: '' }]);
    expect(result.issues).toEqual([]);
  });
});

describe('csv importer: every row fails validation', () => {
  it('returns no valid records and reports every row', () => {
    const result = parseAndValidateCsv('name,weight\n,abc\n,def\n', baseSchema());
    expect(result.ok).toBe(false);
    expect(result.validRecords).toEqual([]);
    expect(result.skippedRowCount).toBe(2);
    expect(result.issues).toHaveLength(4);
  });

  it('does not call the save callback when no row is valid', async () => {
    const saveRecords = vi.fn(async () => ({ savedCount: 99 }));
    const result = await runCsvImport('name,weight\n,abc\n,def\n', baseSchema(), saveRecords);
    expect(saveRecords).not.toHaveBeenCalled();
    expect(result.savedCount).toBe(0);
    expect(result.ok).toBe(false);
  });

  it('clears valid records when skipInvalidRows is false and any row has an error', () => {
    const result = parseAndValidateCsv('name,weight\nAlpha,10\n,abc\n', baseSchema(), {
      skipInvalidRows: false,
    });
    expect(result.ok).toBe(false);
    expect(result.validRecords).toEqual([]);
    expect(result.skippedRowCount).toBe(1);
  });

  it('keeps valid records when skipInvalidRows is false and no row has an error', () => {
    const result = parseAndValidateCsv('name,weight\nAlpha,10\n', baseSchema(), {
      skipInvalidRows: false,
    });
    expect(result.ok).toBe(true);
    expect(result.validRecords).toEqual([{ name: 'Alpha', weight: 10 }]);
  });

  it('accepts an empty table as ok', () => {
    const result = parseAndValidateCsv('', baseSchema());
    expect(result.ok).toBe(true);
    expect(result.totalRows).toBe(0);
  });
});

describe('csv importer: column mappings and overrides', () => {
  it('resolves labels, aliases, overrides, unsafe headers and sample values', () => {
    const fields: CsvFieldDefinition<string>[] = [
      { key: 'name', label: 'Full Name', aliases: ['name', 'title', 'title'], type: 'string' },
      { key: 'name', label: 'Other', aliases: [], type: 'string' },
      { key: 'age', label: '', aliases: [''], type: 'integer' },
    ];
    const rows: Array<Record<string, string>> = [
      { 'Full Name': 'A', title: 'A', extra: 'x', __proto__: 'p', ignored: 'i' },
      { title: 'B', extra: 'x' },
      { 'Full Name': 'C', title: 'C', extra: 'y' },
      { 'Full Name': 'D', title: 'D', extra: 'z' },
      { 'Full Name': 'E', title: 'E', extra: 'w' },
    ];
    const mappings = resolveColumnMappings(
      ['Full Name', 'title', 'extra', '__proto__', 'ignored', 'bad'],
      rows,
      fields,
      {
        'Full Name': 'name',
        extra: '__ignore__',
        ignored: 'age',
        bad: 'nope',
      }
    );

    expect(mappings).toEqual([
      {
        header: 'Full Name',
        normalizedHeader: 'fullname',
        assignedField: 'name',
        autoMatchedField: 'name',
        isOverride: false,
        sampleValues: ['A', 'C', 'D'],
      },
      {
        header: 'title',
        normalizedHeader: 'title',
        assignedField: 'name',
        autoMatchedField: 'name',
        isOverride: false,
        sampleValues: ['A', 'B', 'C'],
      },
      {
        header: 'extra',
        normalizedHeader: 'extra',
        assignedField: '',
        autoMatchedField: '',
        isOverride: true,
        sampleValues: ['x', 'y', 'z'],
      },
      {
        header: '__proto__',
        normalizedHeader: 'proto',
        assignedField: '',
        autoMatchedField: '',
        isOverride: false,
        sampleValues: [],
      },
      {
        header: 'ignored',
        normalizedHeader: 'ignored',
        assignedField: 'age',
        autoMatchedField: '',
        isOverride: true,
        sampleValues: ['i'],
      },
      {
        header: 'bad',
        normalizedHeader: 'bad',
        assignedField: '',
        autoMatchedField: '',
        isOverride: false,
        sampleValues: [],
      },
    ]);
  });

  it('passes unmapped columns with values to mapRecord and leaves empty ones out', () => {
    const seen: Array<Record<string, string>> = [];
    const schema = baseSchema({
      mapRecord: (values, context) => {
        seen.push(context.unmappedColumns);
        return { ...values };
      },
    });
    const result = parseAndValidateCsv('name,weight,extra\nAlpha,10,kept\nBeta,20,\n', schema);
    expect(result.validRecords).toHaveLength(2);
    expect(seen).toEqual([{ extra: 'kept' }, {}]);
  });
});

describe('csv importer: field coercion and validation', () => {
  it('coerces every field type and reports each refusal', () => {
    const schema: CsvSchemaConfig<Row, string> = {
      schemaId: 'types',
      fields: [
        {
          key: 'norm',
          label: 'Norm',
          aliases: ['norm'],
          normalize: (raw, row) => `${raw}|${row.extra ?? ''}`,
        },
        { key: 'strDef', label: 'StrDef', aliases: ['strdef'], type: 'string', defaultValue: 'fallback' },
        { key: 'strEmpty', label: 'StrEmpty', aliases: ['strempty'], type: 'string' },
        { key: 'num', label: 'Num', aliases: ['num'], type: 'number' },
        { key: 'int', label: 'Int', aliases: ['int'], type: 'integer' },
        { key: 'bool', label: 'Bool', aliases: ['bool'], type: 'boolean' },
        { key: 'date', label: 'Date', aliases: ['date'], type: 'date' },
        { key: 'en', label: 'En', aliases: ['en'], type: 'enum', enumValues: ['Alpha', 'Beta'] },
        { key: 'enFree', label: 'EnFree', aliases: ['enfree'], type: 'enum' },
        { key: 'plain', label: 'Plain', aliases: ['plain'] },
        {
          key: 'checked',
          label: 'Checked',
          aliases: ['checked'],
          type: 'string',
          validate: (value) => (value === 'ok' ? null : 'bad value'),
        },
        { key: 'req', label: 'Req', aliases: ['req'], type: 'string', required: true },
        { key: 'defMissing', label: 'DefMissing', aliases: ['defmissing'], type: 'string', defaultValue: 'd' },
      ],
      mapRecord: (values) => ({ ...values }),
    };
    const csv = [
      'norm,strdef,strempty,num,int,bool,date,en,enfree,plain,checked,req,extra',
      'a,,,12.5,3,true,2026-01-02,alpha,  free  ,  plain  ,ok,reqval,extraval',
      'b,set,set,abc,1.5,maybe,bad-date,gamma,free2,plain2,nope,,',
    ].join('\n');

    const result = parseAndValidateCsv(csv, schema);
    expect(result.validRecords).toEqual([
      {
        norm: 'a|extraval',
        strDef: 'fallback',
        strEmpty: '',
        num: 12.5,
        int: 3,
        bool: true,
        date: '2026-01-02',
        en: 'Alpha',
        enFree: 'free',
        plain: 'plain',
        checked: 'ok',
        req: 'reqval',
        defMissing: 'd',
      },
    ]);
    expect(result.skippedRowCount).toBe(1);
    expect(result.issues.map((issue) => [issue.field, issue.message])).toEqual([
      ['num', 'Field "Num" expects a valid number'],
      ['int', 'Field "Int" expects an integer'],
      ['bool', 'Field "Bool" expects a boolean value'],
      ['date', 'Field "Date" has an unrecognized date format'],
      ['en', 'Field "En" must be one of: Alpha, Beta'],
      ['checked', 'bad value'],
      ['req', 'Required field "Req" is missing'],
    ]);
  });

  it('reads every boolean spelling and refuses an unknown one', () => {
    const schema: CsvSchemaConfig<Row, string> = {
      schemaId: 'bool',
      fields: [{ key: 'flag', label: 'Flag', aliases: ['flag'], type: 'boolean' }],
      mapRecord: (values) => ({ ...values }),
    };
    const csv = ['flag', 'true', '1', 'yes', 'y', 'false', '0', 'no', 'n', 'maybe'].join('\n');
    const result = parseAndValidateCsv(csv, schema);
    expect(result.validRecords.map((row) => row.flag)).toEqual([
      true,
      true,
      true,
      true,
      false,
      false,
      false,
      false,
    ]);
    expect(result.issues).toEqual([
      { rowIndex: 9, field: 'flag', severity: 'error', message: 'Field "Flag" expects a boolean value' },
    ]);
  });

  it('refuses a non-finite integer and accepts a whole number', () => {
    const schema: CsvSchemaConfig<Row, string> = {
      schemaId: 'int',
      fields: [{ key: 'count', label: 'Count', aliases: ['count'], type: 'integer' }],
      mapRecord: (values) => ({ ...values }),
    };
    const result = parseAndValidateCsv('count\nabc\n7\n', schema);
    expect(result.validRecords).toEqual([{ count: 7 }]);
    expect(result.issues).toEqual([
      { rowIndex: 1, field: 'count', severity: 'error', message: 'Field "Count" expects an integer' },
    ]);
  });

  it('runs schema.validateRecord and adds its messages to the row errors', () => {
    const schema = baseSchema({
      validateRecord: (_record, rowIndex) => (rowIndex === 1 ? ['row one rejected'] : []),
    });
    const result = parseAndValidateCsv('name,weight\nAlpha,10\nBeta,20\n', schema);
    expect(result.validRecords).toEqual([{ name: 'Beta', weight: 20 }]);
    expect(result.issues).toEqual([
      { rowIndex: 1, severity: 'error', message: 'row one rejected' },
    ]);
  });
});

describe('csv importer: runCsvImport save outcomes', () => {
  it('returns without saving on a dry run', async () => {
    const saveRecords = vi.fn(async () => ({ savedCount: 1 }));
    const result = await runCsvImport('name,weight\nAlpha,10\n', baseSchema(), saveRecords, {
      dryRun: true,
    });
    expect(saveRecords).not.toHaveBeenCalled();
    expect(result.savedCount).toBe(0);
    expect(result.dryRun).toBe(true);
  });

  it('uses the record count when the callback returns nothing', async () => {
    const saveRecords = vi.fn(async () => undefined);
    const result = await runCsvImport('name,weight\nAlpha,10\nBeta,20\n', baseSchema(), saveRecords);
    expect(saveRecords).toHaveBeenCalledTimes(1);
    expect(result.savedCount).toBe(2);
    expect(result.ok).toBe(true);
    expect(result.skippedRowCount).toBe(0);
  });

  it('uses the callback saved and skipped counts when it reports them', async () => {
    const saveRecords = vi.fn(async () => ({ savedCount: 5, skippedCount: 2 }));
    const result = await runCsvImport('name,weight\nAlpha,10\n,abc\n', baseSchema(), saveRecords);
    expect(result.savedCount).toBe(5);
    expect(result.skippedRowCount).toBe(3);
    expect(result.ok).toBe(true);
  });

  it('falls back to the record count when savedCount is not a number', async () => {
    const saveRecords = vi.fn(async () => ({ savedCount: undefined as unknown as number }));
    const result = await runCsvImport('name,weight\nAlpha,10\n', baseSchema(), saveRecords);
    expect(result.savedCount).toBe(1);
  });

  it('turns callback errors into issues and marks the import not ok', async () => {
    const saveRecords = vi.fn(async () => ({ savedCount: 1, errors: ['store refused'] }));
    const result = await runCsvImport('name,weight\nAlpha,10\n', baseSchema(), saveRecords);
    expect(result.ok).toBe(false);
    expect(result.savedCount).toBe(1);
    expect(result.issues).toEqual([
      { rowIndex: 0, severity: 'error', message: 'store refused' },
    ]);
  });
});

describe('csv importer: feature module lifecycle', () => {
  it('tracks ready state and the last schema id', async () => {
    const module = createCsvImporterFeatureModule<Row, string>();
    expect(module.metadata.id).toBe('csv-importer');
    expect(module.getStateSnapshot?.()).toEqual({ ready: false, lastSchemaId: undefined });

    await module.initialize({ config: { schemaId: 'animals' } });
    expect(module.getStateSnapshot?.()).toEqual({ ready: true, lastSchemaId: 'animals' });

    await module.dispose?.();
    expect(module.getStateSnapshot?.()).toEqual({ ready: false, lastSchemaId: 'animals' });

    await module.initialize({});
    expect(module.getStateSnapshot?.()).toEqual({ ready: true, lastSchemaId: undefined });
  });
});
