/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * PART 1 — FOR HUMANS: Tests that file readers and writers register cleanly, reject duplicate names, match incoming files, and isolate errors.
 * PART 2 — FOR AI / DEVELOPERS:
 *
 * Unit tests for `@engine/codecs/contentCodec.interface`.
 */

import { describe, expect, it } from 'vitest';
import {
  type ContentInputFile,
  type IContentExporter,
  type IContentImporter,
  createBufferedDiagnosticSink,
  createContentCodecRegistry,
} from '../index';

interface SampleRecord {
  readonly rows: number;
}

function makeFile(name: string, mimeType: string, text = ''): ContentInputFile {
  return {
    name,
    mimeType,
    bytes: new TextEncoder().encode(text),
  };
}

describe('createContentCodecRegistry', () => {
  it('registers importers and exporters and rejects duplicate ids', () => {
    const registry = createContentCodecRegistry<SampleRecord, SampleRecord>();

    const csvImporter: IContentImporter<SampleRecord> = {
      id: 'csv-v1',
      label: 'CSV Table',
      acceptExtensions: ['.csv'],
      acceptMimeTypes: ['text/csv'],
      canHandle: (file) => file.name.endsWith('.csv'),
      importContent: async () => ({
        ok: true,
        formatId: 'csv-v1',
        data: { rows: 2 },
        warnings: [],
      }),
    };

    const jsonExporter: IContentExporter<SampleRecord> = {
      id: 'json-v1',
      label: 'JSON Snapshot',
      extension: '.json',
      exportContent: async (input) => ({
        filename: 'snapshot.json',
        mimeType: 'application/json',
        bytes: new TextEncoder().encode(JSON.stringify(input)),
      }),
    };

    registry.registerImporter(csvImporter);
    registry.registerExporter(jsonExporter);

    expect(registry.listImporters()).toHaveLength(1);
    expect(registry.listExporters()).toHaveLength(1);
    expect(() => registry.registerImporter(csvImporter)).toThrow(/Duplicate content importer id/);
    expect(() => registry.registerExporter(jsonExporter)).toThrow(/Duplicate content exporter id/);
  });

  it('resolves a matching importer and returns a successful importFile outcome', async () => {
    const registry = createContentCodecRegistry<SampleRecord>();

    registry.registerImporter({
      id: 'csv-v1',
      label: 'CSV Table',
      acceptExtensions: ['.csv'],
      acceptMimeTypes: ['text/csv'],
      canHandle: (file) => file.name.endsWith('.csv') || file.mimeType === 'text/csv',
      importContent: async (file) => ({
        ok: true,
        formatId: 'csv-v1',
        data: { rows: file.bytes.length },
        warnings: ['trimmed trailing blank line'],
      }),
    });

    const input = makeFile('records.csv', 'text/csv', 'a,b');
    const resolved = registry.resolveImporter(input);
    expect(resolved?.id).toBe('csv-v1');

    const outcome = await registry.importFile(input);
    expect(outcome).toEqual({
      ok: true,
      formatId: 'csv-v1',
      data: { rows: 3 },
      warnings: ['trimmed trailing blank line'],
    });
  });

  it('refuses unsupported file formats cleanly', async () => {
    const registry = createContentCodecRegistry<SampleRecord>();
    const outcome = await registry.importFile(makeFile('unknown.bin', 'application/octet-stream'));

    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.formatId).toBe('unsupported');
      expect(outcome.reason).toContain('unknown.bin');
    }
  });

  it('isolates unexpected importer exceptions and logs them to IDiagnosticSink', async () => {
    const buffered = createBufferedDiagnosticSink(10);
    const registry = createContentCodecRegistry<SampleRecord>(buffered.sink);

    registry.registerImporter({
      id: 'broken-zip',
      label: 'Broken Archive',
      acceptExtensions: ['.zip'],
      canHandle: (file) => file.name.endsWith('.zip'),
      importContent: async () => {
        throw new Error('corrupt central directory');
      },
    });

    const outcome = await registry.importFile(makeFile('backup.zip', 'application/zip'));

    expect(outcome).toEqual({
      ok: false,
      formatId: 'broken-zip',
      reason: 'corrupt central directory',
    });
    expect(buffered.entries()).toHaveLength(1);
    expect(buffered.entries()[0]).toMatchObject({
      level: 'error',
      category: 'content-codec',
      message: 'corrupt central directory',
      context: {
        formatId: 'broken-zip',
        filename: 'backup.zip',
        mimeType: 'application/zip',
      },
    });
  });
});
