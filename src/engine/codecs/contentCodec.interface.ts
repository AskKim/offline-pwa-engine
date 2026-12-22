/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * PART 1 — FOR HUMANS: A shared plug-in list for file readers and writers so new import and export formats snap into one standard contract.
 * PART 2 — FOR AI / DEVELOPERS:
 *
 * Content-Agnostic Pluggable Importer / Exporter & Codec Registry Surface
 * (`@engine/codecs/contentCodec.interface.ts`).
 *
 * V4 pre-split prep (Part 4/5): defines `IContentImporter`, `IContentExporter`,
 * and `createContentCodecRegistry` so file formats and share-intake handlers
 * plug into one contract with duplicate-id protection and diagnostic error
 * isolation. Zero DOM globals, zero domain terms.
 */

import type { IDiagnosticSink } from '../primitives/diagnosticSink';

export interface ContentInputFile {
  readonly name: string;
  readonly mimeType: string;
  readonly bytes: Uint8Array;
}

export type ContentImportOutcome<TResult> =
  | {
      readonly ok: true;
      readonly formatId: string;
      readonly data: TResult;
      readonly warnings: readonly string[];
    }
  | {
      readonly ok: false;
      readonly formatId: string;
      readonly reason: string;
    };

export interface IContentImporter<TResult = unknown, TOptions = Record<string, unknown>> {
  readonly id: string;
  readonly label: string;
  readonly acceptExtensions: readonly string[];
  readonly acceptMimeTypes?: readonly string[];
  canHandle(file: ContentInputFile): boolean;
  importContent(file: ContentInputFile, options?: TOptions): Promise<ContentImportOutcome<TResult>>;
}

export interface ContentExportArtifact {
  readonly filename: string;
  readonly mimeType: string;
  readonly bytes: Uint8Array;
}

export interface IContentExporter<TInput = unknown, TOptions = Record<string, unknown>> {
  readonly id: string;
  readonly label: string;
  readonly extension: string;
  exportContent(input: TInput, options?: TOptions): Promise<ContentExportArtifact>;
}

export interface ContentCodecRegistry<TImport = unknown, TExport = unknown> {
  registerImporter(importer: IContentImporter<TImport>): void;
  registerExporter(exporter: IContentExporter<TExport>): void;
  resolveImporter(file: ContentInputFile): IContentImporter<TImport> | undefined;
  listImporters(): readonly IContentImporter<TImport>[];
  listExporters(): readonly IContentExporter<TExport>[];
  importFile(
    file: ContentInputFile,
    options?: Record<string, unknown>
  ): Promise<ContentImportOutcome<TImport>>;
}

function formatErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function createContentCodecRegistry<TImport = unknown, TExport = unknown>(
  sink?: IDiagnosticSink
): ContentCodecRegistry<TImport, TExport> {
  const importers = new Map<string, IContentImporter<TImport>>();
  const exporters = new Map<string, IContentExporter<TExport>>();

  const registerImporter = (importer: IContentImporter<TImport>): void => {
    const id = importer.id.trim();
    if (!id) {
      throw new Error('Content importer id must be a non-empty string.');
    }
    if (importers.has(id)) {
      throw new Error(`Duplicate content importer id: "${id}".`);
    }
    importers.set(id, importer);
  };

  const registerExporter = (exporter: IContentExporter<TExport>): void => {
    const id = exporter.id.trim();
    if (!id) {
      throw new Error('Content exporter id must be a non-empty string.');
    }
    if (exporters.has(id)) {
      throw new Error(`Duplicate content exporter id: "${id}".`);
    }
    exporters.set(id, exporter);
  };

  const resolveImporter = (file: ContentInputFile): IContentImporter<TImport> | undefined => {
    for (const importer of importers.values()) {
      try {
        if (importer.canHandle(file)) {
          return importer;
        }
      } catch (error) {
        // Isolate a failing predicate so other registered importers can still be checked.
        sink?.log({
          level: 'error',
          category: 'content-codec',
          message: `Importer "${importer.id}" canHandle() failed: ${formatErrorMessage(error)}`,
          timestampUtc: new Date().toISOString(),
          context: {
            formatId: importer.id,
            filename: file.name,
            mimeType: file.mimeType,
          },
        });
      }
    }
    return undefined;
  };

  const listImporters = (): readonly IContentImporter<TImport>[] => Array.from(importers.values());

  const listExporters = (): readonly IContentExporter<TExport>[] => Array.from(exporters.values());

  const importFile = async (
    file: ContentInputFile,
    options?: Record<string, unknown>
  ): Promise<ContentImportOutcome<TImport>> => {
    const importer = resolveImporter(file);
    if (!importer) {
      return {
        ok: false,
        formatId: 'unsupported',
        reason: `No registered importer can handle "${file.name}" (${file.mimeType || 'unknown MIME type'}).`,
      };
    }

    try {
      return await importer.importContent(file, options);
    } catch (error) {
      const reason = formatErrorMessage(error);
      // Isolate unexpected importer failures and report them to the diagnostic sink instead of crashing callers.
      sink?.log({
        level: 'error',
        category: 'content-codec',
        message: reason,
        timestampUtc: new Date().toISOString(),
        context: {
          formatId: importer.id,
          filename: file.name,
          mimeType: file.mimeType,
        },
      });
      return {
        ok: false,
        formatId: importer.id,
        reason,
      };
    }
  };

  return {
    registerImporter,
    registerExporter,
    resolveImporter,
    listImporters,
    listExporters,
    importFile,
  };
}
