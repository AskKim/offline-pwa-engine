/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * PART 1 — FOR HUMANS: Reads common file formats with no extra dependencies: ZIP archives, spreadsheets (CSV and TSV), and their units.
 * PART 2 — FOR AI / DEVELOPERS:
 *
 * Pure TypeScript Multi-ZIP Unpacker, RFC-4180 CSV/TSV Parser & Unit Normalizers.
 *
 * CROSS-PLATFORM MIGRATION GUARDRAIL:
 * Uses `fflate` (pure JS `Uint8Array` unzip) and standard `TextDecoder` with zero browser DOM
 * dependencies so multi-ZIP imports run identically on Web and React Native / Expo.
 */

import {
  hasBinaryMagicHeader,
  isSafeRecordKey,
  MAX_CSV_ROWS,
  MAX_CSV_TEXT_BYTES,
  MAX_ZIP_ARCHIVE_BYTES,
  MAX_ZIP_ENTRY_BYTES,
  MAX_ZIP_ENTRY_COUNT,
  MAX_ZIP_UNCOMPRESSED_TOTAL_BYTES,
  safeUnzipArchive,
  sanitizePlainText,
  sanitizeSingleLineText,
  validateUploadFileSize,
} from '@engine/primitives/sanitization';
import { bytesToUtf8String, utf8StringToBytes } from '../binaryEncoding';
import { gramsFromKilograms, gramsFromOunces, gramsFromPounds, gramsFromPoundsOunces } from '../primitives/weightUnits';
import type { RawArchiveInput, VirtualArchiveEntry } from '@engine/primitives/genericRegistries';

export { hasBinaryMagicHeader };

const TEXT_EXTENSIONS = new Set([
  'csv',
  'tsv',
  'txt',
  'json',
  'xml',
  'htm',
  'html',
  'ped',
]);

const IMPORTABLE_IMAGE_MIMES: Record<string, string> = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  jfif: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  avif: 'image/avif',
  gif: 'image/gif',
  bmp: 'image/bmp',
  heic: 'image/heic',
  heif: 'image/heif',
};

const MEDIA_OR_BINARY_EXTENSIONS = new Set([
  ...Object.keys(IMPORTABLE_IMAGE_MIMES),
  'tif',
  'tiff',
  'dng',
  'raw',
  'svg',
  'pdf',
  'doc',
  'docx',
  'xls',
  'xlsx',
  'xpedx',
  'sqlite',
  'sqlite3',
  'db',
  'mp4',
  'mov',
]);

function getExtension(path: string): string {
  const clean = path.split('?')[0];
  const dotIdx = clean.lastIndexOf('.');
  if (dotIdx === -1 || dotIdx === clean.length - 1) return '';
  return clean.slice(dotIdx + 1).toLowerCase();
}

function getBaseName(path: string): string {
  const normalized = path.replace(/\\/g, '/');
  const parts = normalized.split('/');
  return parts[parts.length - 1] || normalized;
}

function isSystemJunkPath(path: string): boolean {
  const normalized = path.replace(/\\/g, '/');
  if (normalized.endsWith('/')) return true;
  if (normalized.includes('__MACOSX/')) return true;
  const base = getBaseName(normalized);
  if (!base || base === '.DS_Store' || base.startsWith('._')) return true;
  return false;
}

function stripBom(raw: string): string {
  return raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
}

function detectUnbommedUtf16(bytes: Uint8Array): 'utf-16le' | 'utf-16be' | null {
  const sampleLen = Math.min(bytes.length, 512);
  if (sampleLen < 6) return null;
  let evenNulls = 0;
  let oddNulls = 0;
  let evenPrintable = 0;
  let oddPrintable = 0;
  for (let i = 0; i < sampleLen; i++) {
    const b = bytes[i];
    if (i % 2 === 0) {
      if (b === 0) evenNulls++;
      else if (b >= 0x20 && b <= 0x7e) evenPrintable++;
    } else {
      if (b === 0) oddNulls++;
      else if (b >= 0x20 && b <= 0x7e) oddPrintable++;
    }
  }
  const pairs = sampleLen / 2;
  if (oddNulls >= pairs * 0.6 && evenPrintable >= pairs * 0.5 && evenNulls < pairs * 0.1) {
    return 'utf-16le';
  }
  if (evenNulls >= pairs * 0.6 && oddPrintable >= pairs * 0.5 && oddNulls < pairs * 0.1) {
    return 'utf-16be';
  }
  return null;
}

function textDecoderAvailable(): boolean {
  return typeof TextDecoder === 'function';
}

function isValidUtf8(bytes: Uint8Array): boolean {
  let i = 0;
  while (i < bytes.byteLength) {
    const byte = bytes[i];
    if (byte <= 0x7f) {
      i += 1;
      continue;
    }
    let needed = 0;
    let min = 0;
    let code = 0;
    if (byte >= 0xc2 && byte <= 0xdf) {
      needed = 1;
      min = 0x80;
      code = byte & 0x1f;
    } else if (byte >= 0xe0 && byte <= 0xef) {
      needed = 2;
      min = 0x800;
      code = byte & 0x0f;
    } else if (byte >= 0xf0 && byte <= 0xf4) {
      needed = 3;
      min = 0x10000;
      code = byte & 0x07;
    } else {
      return false;
    }
    if (i + needed >= bytes.byteLength) return false;
    for (let k = 1; k <= needed; k += 1) {
      const next = bytes[i + k];
      if ((next & 0xc0) !== 0x80) return false;
      code = (code << 6) | (next & 0x3f);
    }
    if (code < min || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return false;
    i += needed + 1;
  }
  return true;
}

function decodeUtf8Bytes(bytes: Uint8Array, fatal: boolean): string {
  if (!textDecoderAvailable()) {
    if (fatal && !isValidUtf8(bytes)) {
      throw new Error('Invalid UTF-8 byte sequence');
    }
    return bytesToUtf8String(bytes);
  }
  return new TextDecoder('utf-8', { fatal }).decode(bytes);
}

function decodeUtf16LeBytes(bytes: Uint8Array): string {
  if (textDecoderAvailable()) {
    try {
      return new TextDecoder('utf-16le', { fatal: false }).decode(bytes);
    } catch {
      // Fall through to the hand decoder below when the runtime rejects the label.
    }
  }
  const length = bytes.byteLength - (bytes.byteLength % 2);
  const chars: string[] = [];
  for (let i = 0; i < length; i += 2) {
    chars.push(String.fromCharCode(bytes[i] | (bytes[i + 1] << 8)));
  }
  return chars.join('');
}

function swapBytePairs(bytes: Uint8Array): Uint8Array {
  const length = bytes.byteLength - (bytes.byteLength % 2);
  const swapped = new Uint8Array(length);
  for (let i = 0; i < length; i += 2) {
    swapped[i] = bytes[i + 1];
    swapped[i + 1] = bytes[i];
  }
  return swapped;
}

function decodeUtf16BeBytes(bytes: Uint8Array): string {
  if (textDecoderAvailable()) {
    try {
      return new TextDecoder('utf-16be', { fatal: false }).decode(bytes);
    } catch {
      // Fall through to the byte-swapped decoder below when utf-16be is unsupported.
    }
  }
  return decodeUtf16LeBytes(swapBytePairs(bytes));
}

// Windows-1252 code points for bytes 0x80 to 0x9F; every other byte maps to itself.
const WINDOWS_1252_HIGH = [
  0x20ac, 0x81, 0x201a, 0x0192, 0x201e, 0x2026, 0x2020, 0x2021, 0x02c6, 0x2030, 0x0160, 0x2039,
  0x0152, 0x8d, 0x017d, 0x8f, 0x90, 0x2018, 0x2019, 0x201c, 0x201d, 0x2022, 0x2013, 0x2014,
  0x02dc, 0x2122, 0x0161, 0x203a, 0x0153, 0x9d, 0x017e, 0x0178,
];

function decodeWindows1252Bytes(bytes: Uint8Array): string {
  if (textDecoderAvailable()) {
    try {
      return new TextDecoder('windows-1252', { fatal: false }).decode(bytes);
    } catch {
      // Fall through to the hand decoder below when the runtime lacks this label.
    }
  }
  const chars: string[] = [];
  for (let i = 0; i < bytes.byteLength; i += 1) {
    const byte = bytes[i];
    chars.push(
      String.fromCharCode(
        byte >= 0x80 && byte <= 0x9f ? WINDOWS_1252_HIGH[byte - 0x80] : byte
      )
    );
  }
  return chars.join('');
}

/**
 * Decodes raw file bytes cleanly across UTF-8 (with or without BOM), UTF-16LE/BE (BOM or heuristic),
 * and legacy Windows-1252 / Latin-1 exports from desktop spreadsheet programs (e.g. Excel CSV).
 * Runs with or without a global `TextDecoder`, so the same import works on a runtime that has none.
 */
export function decodeTextBytes(bytes: Uint8Array): string {
  if (bytes.byteLength === 0) return '';

  // UTF-8 BOM: EF BB BF
  if (bytes.byteLength >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return stripBom(decodeUtf8Bytes(bytes.subarray(3), false));
  }

  // UTF-16LE BOM: FF FE
  if (bytes.byteLength >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    try {
      return stripBom(decodeUtf16LeBytes(bytes.subarray(2)));
    } catch {
      // UTF-16LE decoder rejected these bytes: try the next BOM branch, then plain UTF-8 below
    }
  }

  // UTF-16BE BOM: FE FF
  if (bytes.byteLength >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    try {
      return stripBom(decodeUtf16BeBytes(bytes.subarray(2)));
    } catch {
      // Byte-swap fallback keeps a big-endian export readable on any runtime.
      const aligned = bytes.subarray(2, bytes.byteLength - ((bytes.byteLength - 2) % 2));
      return stripBom(decodeUtf16LeBytes(swapBytePairs(aligned)));
    }
  }

  // Un-BOMmed UTF-16 heuristic
  const utf16Hint = detectUnbommedUtf16(bytes);
  if (utf16Hint) {
    try {
      return stripBom(
        utf16Hint === 'utf-16be' ? decodeUtf16BeBytes(bytes) : decodeUtf16LeBytes(bytes)
      );
    } catch {
      // Fallback: byte-swap decode when the big-endian path rejects these bytes.
      if (utf16Hint === 'utf-16be') {
        return stripBom(decodeUtf16LeBytes(swapBytePairs(bytes)));
      }
    }
  }

  // Strict UTF-8 first, falling back to Windows-1252 when invalid multibyte sequences appear
  try {
    return stripBom(decodeUtf8Bytes(bytes, true));
  } catch {
    try {
      return stripBom(decodeWindows1252Bytes(bytes));
    } catch {
      // Fallback: non-fatal utf-8 decode when windows-1252 is unavailable.
      return stripBom(decodeUtf8Bytes(bytes, false));
    }
  }
}

function looksMostlyText(bytes: Uint8Array): boolean {
  if (bytes.byteLength === 0) return true;
  if (hasBinaryMagicHeader(bytes)) return false;

  // UTF-16 BOM or alternating NUL UTF-16 pattern
  if (
    bytes.byteLength >= 2 &&
    ((bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes[0] === 0xfe && bytes[1] === 0xff))
  ) {
    return true;
  }
  if (detectUnbommedUtf16(bytes)) return true;

  const sampleLen = Math.min(bytes.length, 512);
  let controlCount = 0;
  for (let i = 0; i < sampleLen; i++) {
    const b = bytes[i];
    if (b === 0) return false;
    if (b < 0x20 && b !== 0x09 && b !== 0x0a && b !== 0x0d) {
      controlCount++;
    }
  }
  return controlCount / sampleLen < 0.05;
}

/**
 * Unpacks one, two, or N uploaded `.zip` archives (including nested `.zip` archives if present)
 * alongside standalone `.csv`/`.json`/`.htm` files into a flat list of `VirtualArchiveEntry` items.
 * Binary photos/documents are flagged as `isMediaOrBinary: true` without wasting memory decoding them.
 */
export interface ExtractEntryOptions {
  /**
   * What to do with a zero-byte text entry instead of throwing. A refusal that names one file must
   * not end a drop of several (IMP-622), so the caller decides when it can absorb one.
   */
  onEmptyFile?: (fileName: string) => void;
}

export function extractVirtualEntries(
  inputs: RawArchiveInput[],
  maxDepth = 2,
  options: ExtractEntryOptions = {}
): VirtualArchiveEntry[] {
  const entries: VirtualArchiveEntry[] = [];
  let cumulativeEntries = 0;
  let cumulativeBytes = 0;

  const processBuffer = (archiveName: string, entryPath: string, bytes: Uint8Array, depth: number) => {
    if (isSystemJunkPath(entryPath)) return;
    cumulativeEntries++;
    if (cumulativeEntries > MAX_ZIP_ENTRY_COUNT) {
      throw new Error(
        `Import archives contain more than ${MAX_ZIP_ENTRY_COUNT.toLocaleString('en-US')} files and were rejected to protect memory.`
      );
    }

    const ext = getExtension(entryPath);
    const baseName = getBaseName(entryPath);

    // Unpack ZIP archives (and nested ZIPs up to maxDepth)
    if (ext === 'zip' && depth <= maxDepth) {
      const remainingBytes = Math.max(1024, MAX_ZIP_UNCOMPRESSED_TOTAL_BYTES - cumulativeBytes);
      const unzipped = safeUnzipArchive(bytes, {
        archiveName: entryPath || archiveName,
        maxArchiveBytes: MAX_ZIP_ARCHIVE_BYTES,
        maxEntries: MAX_ZIP_ENTRY_COUNT - cumulativeEntries + 1,
        maxEntryBytes: MAX_ZIP_ENTRY_BYTES,
        maxTotalUncompressedBytes: remainingBytes,
      });
      for (const [innerPath, innerBytes] of Object.entries(unzipped)) {
        processBuffer(archiveName, innerPath, innerBytes, depth + 1);
      }
      return;
    }

    cumulativeBytes += bytes.byteLength;
    if (cumulativeBytes > MAX_ZIP_UNCOMPRESSED_TOTAL_BYTES) {
      throw new Error(
        `Total extracted import data exceeded the rational ${Math.round(MAX_ZIP_UNCOMPRESSED_TOTAL_BYTES / (1024 * 1024))} MB limit.`
      );
    }

    if (MEDIA_OR_BINARY_EXTENSIONS.has(ext) || hasBinaryMagicHeader(bytes)) {
      const mimeHint = IMPORTABLE_IMAGE_MIMES[ext];
      entries.push({
        archiveName,
        entryPath,
        baseName,
        extension: ext,
        sizeBytes: bytes.byteLength,
        imageBytes: mimeHint ? bytes : undefined,
        mimeHint,
        isMediaOrBinary: true,
      });
      return;
    }

    if (TEXT_EXTENSIONS.has(ext) || looksMostlyText(bytes)) {
      if (bytes.byteLength === 0 && options.onEmptyFile) {
        options.onEmptyFile(entryPath || baseName);
        return;
      }
      const textLimitCheck = validateUploadFileSize(
        entryPath || archiveName,
        bytes.byteLength,
        MAX_CSV_TEXT_BYTES,
        'a tabular text / JSON import file'
      );
      if (!textLimitCheck.ok) {
        throw new Error(textLimitCheck.error);
      }
      entries.push({
        archiveName,
        entryPath,
        baseName,
        extension: ext || 'txt',
        sizeBytes: bytes.byteLength,
        textContent: decodeTextBytes(bytes),
        isMediaOrBinary: false,
      });
      return;
    }

    entries.push({
      archiveName,
      entryPath,
      baseName,
      extension: ext,
      sizeBytes: bytes.byteLength,
      isMediaOrBinary: true,
    });
  };

  for (const input of inputs) {
    // A caller that already unpacked this input hands its entries back here, so one `.ZIP` is
    // inflated once per import instead of once per reader.
    if (input.entries) {
      // Pre-unpacked entries count against the same caps: handing entries back
      // must not be a way around the entry-count or total-bytes ceilings.
      for (const entry of input.entries) {
        cumulativeEntries++;
        cumulativeBytes += entry.sizeBytes || entry.imageBytes?.byteLength || 0;
        if (cumulativeEntries > MAX_ZIP_ENTRY_COUNT || cumulativeBytes > MAX_ZIP_UNCOMPRESSED_TOTAL_BYTES) {
          throw new Error(
            `Import archives contain more than ${MAX_ZIP_ENTRY_COUNT.toLocaleString('en-US')} files or exceed the total size limit and were rejected to protect memory.`
          );
        }
        entries.push({ ...entry, archiveName: input.fileName });
      }
      continue;
    }
    processBuffer(input.fileName, input.fileName, input.bytes, 0);
  }

  return entries;
}

/**
 * One place the reader kept less than the file held. Truncation is a safety cap, never a silent
 * edit: every cut is counted in `ParsedDelimitedTable`, named in `warnings`, and detailed here
 * (the detail list itself is capped; the counts and warnings always carry the full totals).
 */
export interface DelimitedTableTruncation {
  kind: 'cell' | 'header' | 'overflow-row';
  /** 1-based line in the file where the truncated row or header starts. */
  rowNumber: number;
  /** 0-based column, for `cell` and `header` truncations. */
  columnIndex?: number;
  /** Final header name of the column, for `cell` truncations. */
  header?: string;
  /** Cleaned length before the cap, for `cell` and `header` truncations. */
  originalLength?: number;
  /** Length actually kept, for `cell` and `header` truncations. */
  keptLength?: number;
  /** The cap that was applied, for `cell` and `header` truncations. */
  maxLength?: number;
  /** Cells the row held, for `overflow-row` truncations. */
  cellCount?: number;
  /** Cells the header holds, for `overflow-row` truncations. */
  headerCellCount?: number;
  /**
   * Cells from this row that were not imported: the extra cells under the `truncate` policy,
   * or every cell of the row under `refuse`.
   */
  droppedCellCount?: number;
}

/** Detail entries kept in `truncations`; counts and warnings stay exact past this. */
export const MAX_DELIMITED_TABLE_TRUNCATION_DETAILS = 100;

/** Default per-cell character cap on import; a longer cell is cut and reported, never silently. */
export const DEFAULT_DELIMITED_TABLE_MAX_CELL_LENGTH = 20_000;

/** Default per-header character cap on import; a longer header is cut and reported. */
export const DEFAULT_DELIMITED_TABLE_MAX_HEADER_LENGTH = 200;

export interface ParsedDelimitedTable {
  headers: string[];
  rows: Array<Record<string, string>>;
  /**
   * Everything the reader refused or cut, in plain words and by line number. A row with more
   * cells than the header is not imported under the default policy: filling it by position
   * would move every later value one column left and invent a parent from the shifted cells
   * (IMP-624). Cells and headers over their caps are kept truncated and named here. A caller
   * that shows an import preview must show these warnings; an empty array means nothing was
   * dropped or cut.
   */
  warnings: string[];
  /** Rows in the body that held no value at all (a bare `,,` line), so a caller can count them. */
  blankRowCount: number;
  /** Per-truncation detail, capped at MAX_DELIMITED_TABLE_TRUNCATION_DETAILS entries. */
  truncations: DelimitedTableTruncation[];
  /** Body cells cut at `maxCellLength`. Exact even when `truncations` is capped. */
  truncatedCellCount: number;
  /** Headers cut at `maxHeaderLength`. Exact even when `truncations` is capped. */
  truncatedHeaderCount: number;
  /** Overflow rows refused whole under the `refuse` policy. */
  refusedOverflowRowCount: number;
  /** Cells not imported from overflow rows (extra cells, or whole refused rows). */
  droppedOverflowCellCount: number;
}

/**
 * Detects whether the sample text uses `,`, `;`, `\t`, or `|`, inspecting the first few lines
 * so a single-line title preamble doesn't skew delimiter detection.
 */
export function detectDelimiter(sampleText: string): string {
  const lines = sampleText.split('\n').slice(0, 6);
  const scoreLine = (line: string) => {
    let inQuotes = false;
    let commas = 0;
    let semis = 0;
    let tabs = 0;
    let pipes = 0;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (ch === '"') inQuotes = !inQuotes;
      else if (!inQuotes) {
        if (ch === ',') commas++;
        else if (ch === ';') semis++;
        else if (ch === '\t') tabs++;
        else if (ch === '|') pipes++;
      }
    }
    return { commas, semis, tabs, pipes };
  };

  // Prefer first line containing multiple delimiter candidates (skipping single-cell title lines)
  let best = { commas: 0, semis: 0, tabs: 0, pipes: 0 };
  for (const line of lines) {
    if (!line.trim()) continue;
    const s = scoreLine(line);
    if (s.tabs + s.semis + s.pipes + s.commas >= 2) {
      best = s;
      break;
    }
    if (s.tabs + s.semis + s.pipes + s.commas > best.tabs + best.semis + best.pipes + best.commas) {
      best = s;
    }
  }

  const { commas, semis, tabs, pipes } = best;
  if (tabs > commas && tabs >= semis && tabs >= pipes) return '\t';
  if (pipes > commas && pipes >= semis && pipes >= tabs) return '|';
  if (semis > commas && semis >= tabs) return ';';
  return ',';
}

/**
 * Caller-specific limits and wording for `parseDelimitedTable`. The defaults keep the engine
 * reader's own limits, messages and keeper-visible behaviour; the schema-agnostic feature wrapper
 * passes its exact limits, messages and pre-shared-parser reading rules here.
 */
export interface ParseDelimitedTableOptions {
  /** Maximum bytes of text, or of a byte input before decoding. Defaults to MAX_CSV_TEXT_BYTES. */
  maxBytes?: number;
  /** Maximum body rows. Defaults to MAX_CSV_ROWS. */
  maxRows?: number;
  /** Error text when a byte input is over `maxBytes`. */
  payloadByteLimitMessage?: (maxBytes: number) => string;
  /** Error text when the table text is over `maxBytes`. */
  textByteLimitMessage?: (maxBytes: number) => string;
  /** Error text when the body rows pass `maxRows`. */
  rowLimitMessage?: (maxRows: number) => string;
  /** Error text when the file ends inside a quoted field. */
  eofQuoteMessage?: (rowNumber: number) => string;
  /** Hold a single-cell title and look for the header below it. Defaults to true. */
  skipPreamble?: boolean;
  /**
   * Refuse a row with extra cells, or keep the row and drop the extra cells. Defaults to refuse.
   * Either way the row is counted and warned about; `truncate` never drops silently.
   */
  overflowRowPolicy?: 'refuse' | 'truncate';
  /**
   * Maximum characters kept per body cell, applied after `cellCleaner`. Defaults to
   * DEFAULT_DELIMITED_TABLE_MAX_CELL_LENGTH (20,000). A longer cell is cut and reported in
   * `truncations`/`warnings`; raise the cap explicitly to keep longer cells whole.
   */
  maxCellLength?: number;
  /**
   * Maximum characters kept per header, applied after `headerCleaner`. Defaults to
   * DEFAULT_DELIMITED_TABLE_MAX_HEADER_LENGTH (200). A longer header is cut and reported.
   */
  maxHeaderLength?: number;
  /** Header-cell cleanup before the key guard and duplicate naming. */
  headerCleaner?: (cell: string) => string;
  /** Body-cell cleanup before trimming. */
  cellCleaner?: (value: string) => string;
  /** Check the text length before normalization, or after decode and trim. Defaults to raw. */
  textLimitCheck?: 'raw' | 'normalized';
}

/** Decodes a string or UTF-8 byte table input and strips one leading byte-order mark. */
function decodeDelimitedTableInput(input: string | Uint8Array): string {
  if (typeof input === 'string') return stripBom(input);
  if (input.byteLength >= 3 && input[0] === 0xef && input[1] === 0xbb && input[2] === 0xbf) {
    return bytesToUtf8String(input.subarray(3));
  }
  return stripBom(bytesToUtf8String(input));
}

/** A caller cap counts only when it is a usable length; anything else keeps the default guard. */
function capOrDefault(cap: number | undefined, fallback: number): number {
  if (cap === undefined) return fallback;
  if (cap === Number.POSITIVE_INFINITY) return cap;
  return Number.isFinite(cap) && cap >= 0 ? Math.floor(cap) : fallback;
}

/**
 * Single-pass RFC-4180 compliant CSV / TSV / pipe parser supporting quoted multi-line notes,
 * escaped `""`, optional Excel `sep=,` first line, title preamble skipping, prototype-key defense,
 * and EOF row-limit enforcement.
 */
export function parseDelimitedTable(
  rawInput: string | Uint8Array,
  options: ParseDelimitedTableOptions = {}
): ParsedDelimitedTable {
  const maxBytes = options.maxBytes ?? MAX_CSV_TEXT_BYTES;
  const maxRows = options.maxRows ?? MAX_CSV_ROWS;
  const payloadByteLimitMessage =
    options.payloadByteLimitMessage ??
    ((limit: number) => `CSV payload exceeds maximum byte limit (${limit})`);
  const textByteLimitMessage =
    options.textByteLimitMessage ??
    ((limit: number) =>
      `Text table is over the ${Math.round(limit / (1024 * 1024))} MB limit and cannot be imported.`);
  const rowLimitMessage =
    options.rowLimitMessage ??
    ((limit: number) =>
      `Spreadsheet table exceeds the ${limit.toLocaleString('en-US')}-row safety limit.`);
  const eofQuoteMessage =
    options.eofQuoteMessage ??
    ((rowNumber: number) =>
      `Spreadsheet table ends inside a quoted field opened on row ${rowNumber}: add the closing quote or remove it.`);
  const skipPreamble = options.skipPreamble ?? true;
  const overflowRowPolicy = options.overflowRowPolicy ?? 'refuse';
  const maxCellLength = capOrDefault(options.maxCellLength, DEFAULT_DELIMITED_TABLE_MAX_CELL_LENGTH);
  const maxHeaderLength = capOrDefault(
    options.maxHeaderLength,
    DEFAULT_DELIMITED_TABLE_MAX_HEADER_LENGTH
  );
  // The default cleaners no longer cap: the caps below are enforced after cleaning, whichever
  // cleaner ran, so a cut is always measured and reported instead of happening inside a helper.
  const headerCleaner =
    options.headerCleaner ?? ((cell: string) => sanitizeSingleLineText(cell, Number.POSITIVE_INFINITY));
  const cellCleaner =
    options.cellCleaner ??
    ((value: string) => sanitizePlainText(value, Number.POSITIVE_INFINITY).trim());
  const textLimitCheck = options.textLimitCheck ?? 'raw';

  let rawText: string;
  if (rawInput instanceof Uint8Array) {
    if (rawInput.byteLength > maxBytes) throw new Error(payloadByteLimitMessage(maxBytes));
    rawText = decodeDelimitedTableInput(rawInput);
  } else {
    rawText = rawInput;
  }
  const utf8ByteLength = (value: string): number =>
    value.length * 3 <= maxBytes ? value.length : utf8StringToBytes(value).byteLength;
  if (typeof rawInput === 'string' && textLimitCheck === 'raw' && utf8ByteLength(rawText) > maxBytes) {
    throw new Error(textByteLimitMessage(maxBytes));
  }
  let text = rawText.replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();
  if (
    (textLimitCheck === 'normalized' || rawInput instanceof Uint8Array) &&
    utf8ByteLength(text) > maxBytes
  ) {
    throw new Error(textByteLimitMessage(maxBytes));
  }
  const rows: Array<Record<string, string>> = [];
  const warnings: string[] = [];
  const truncations: DelimitedTableTruncation[] = [];
  let blankRowCount = 0;
  let truncatedCellCount = 0;
  let truncatedHeaderCount = 0;
  let refusedOverflowRowCount = 0;
  let overflowRowCount = 0;
  let droppedOverflowCellCount = 0;
  let firstTruncatedCell: DelimitedTableTruncation | null = null;
  let firstTruncatedHeader: DelimitedTableTruncation | null = null;

  const recordTruncation = (detail: DelimitedTableTruncation) => {
    if (truncations.length < MAX_DELIMITED_TABLE_TRUNCATION_DETAILS) truncations.push(detail);
  };

  /** Cuts `value` at `maxLength` without splitting a surrogate pair, reporting the cut. */
  const capValue = (
    value: string,
    maxLength: number,
    detail: Omit<DelimitedTableTruncation, 'originalLength' | 'keptLength' | 'maxLength'>
  ): string => {
    if (value.length <= maxLength) return value;
    let kept = value.slice(0, maxLength);
    const lastCode = kept.charCodeAt(kept.length - 1);
    if (lastCode >= 0xd800 && lastCode <= 0xdbff) kept = kept.slice(0, -1);
    const full: DelimitedTableTruncation = {
      ...detail,
      originalLength: value.length,
      keptLength: kept.length,
      maxLength,
    };
    recordTruncation(full);
    if (detail.kind === 'cell') {
      truncatedCellCount++;
      if (!firstTruncatedCell) firstTruncatedCell = full;
    } else if (detail.kind === 'header') {
      truncatedHeaderCount++;
      if (!firstTruncatedHeader) firstTruncatedHeader = full;
    }
    return kept;
  };

  const buildResult = (resultHeaders: string[]): ParsedDelimitedTable => {
    // Cell/header cuts are summarised once with exact totals: one warning per cut cell would
    // bury the keeper (and the result) when a whole column is over the cap.
    if (truncatedCellCount > 0 && firstTruncatedCell) {
      const first: DelimitedTableTruncation = firstTruncatedCell;
      warnings.push(
        `${truncatedCellCount} ${truncatedCellCount === 1 ? 'cell was' : 'cells were'} longer than the ${maxCellLength.toLocaleString('en-US')}-character import limit and ${truncatedCellCount === 1 ? 'was' : 'were'} cut short (first at row ${first.rowNumber}, column "${first.header ?? ''}", ${first.originalLength?.toLocaleString('en-US')} characters) — the full text was not imported`
      );
    }
    if (truncatedHeaderCount > 0 && firstTruncatedHeader) {
      const first: DelimitedTableTruncation = firstTruncatedHeader;
      warnings.push(
        `${truncatedHeaderCount} ${truncatedHeaderCount === 1 ? 'header was' : 'headers were'} longer than the ${maxHeaderLength.toLocaleString('en-US')}-character import limit and ${truncatedHeaderCount === 1 ? 'was' : 'were'} cut short (first at row ${first.rowNumber}, ${first.originalLength?.toLocaleString('en-US')} characters)`
      );
    }
    const totalTruncations = truncatedCellCount + truncatedHeaderCount + overflowRowCount;
    if (totalTruncations > truncations.length) {
      warnings.push(
        `only the first ${truncations.length} truncation details are listed; the counts cover all ${totalTruncations}`
      );
    }
    return {
      headers: resultHeaders,
      rows,
      warnings,
      blankRowCount,
      truncations,
      truncatedCellCount,
      truncatedHeaderCount,
      refusedOverflowRowCount,
      droppedOverflowCellCount,
    };
  };

  if (!text) return buildResult([]);

  let forcedDelimiter: string | null = null;
  if (/^sep=[,;\t|]\n/i.test(text)) {
    forcedDelimiter = text[4];
    text = text.slice(6);
  }

  const delimiter = forcedDelimiter || detectDelimiter(text.slice(0, 4096));

  let headers: string[] | null = null;
  let preambleCandidate: string[] | null = null;
  let preambleCandidateLine = 1;
  let preambleCheckCount = 0;

  const finalizeHeaders = (cells: string[], lineNumber: number): string[] => {
    const seenCounts = new Map<string, number>();
    return cells.map((h, idx) => {
      const cleaned = headerCleaner(h);
      const capped = capValue(cleaned, maxHeaderLength, {
        kind: 'header',
        rowNumber: lineNumber,
        columnIndex: idx,
      });
      const clean = capped || `column_${idx + 1}`;
      const base = isSafeRecordKey(clean) ? clean : `column_${idx + 1}`;
      const count = seenCounts.get(base) || 0;
      seenCounts.set(base, count + 1);
      return count === 0 ? base : `${base} (${count + 1})`;
    });
  };

  const pushRowObject = (hdrs: string[], values: string[], lineNumber: number) => {
    if (rows.length >= maxRows) {
      throw new Error(rowLimitMessage(maxRows));
    }
    // Filling by position used to drop the overflow, so an unquoted comma moved every later value
    // one column left and invented a parent from the shifted cells (IMP-624). A row with more
    // cells than the header is refused by its line number, and the rows beside it still import.
    if (values.length > hdrs.length) {
      overflowRowCount++;
      const extraCount = values.length - hdrs.length;
      if (overflowRowPolicy === 'refuse') {
        refusedOverflowRowCount++;
        droppedOverflowCellCount += values.length;
        recordTruncation({
          kind: 'overflow-row',
          rowNumber: lineNumber,
          cellCount: values.length,
          headerCellCount: hdrs.length,
          droppedCellCount: values.length,
        });
        warnings.push(
          `row ${lineNumber} has ${values.length} cells but the header has ${hdrs.length}, so the row was not imported — check for a comma that is not inside quotes`
        );
        return;
      }
      droppedOverflowCellCount += extraCount;
      recordTruncation({
        kind: 'overflow-row',
        rowNumber: lineNumber,
        cellCount: values.length,
        headerCellCount: hdrs.length,
        droppedCellCount: extraCount,
      });
      warnings.push(
        `row ${lineNumber} has ${values.length} cells but the header has ${hdrs.length}, so ${extraCount} extra ${extraCount === 1 ? 'cell was' : 'cells were'} dropped — check for a comma that is not inside quotes`
      );
    }
    const obj: Record<string, string> = Object.create(null);
    let hasValue = false;
    for (let c = 0; c < hdrs.length; c++) {
      const key = hdrs[c];
      if (!isSafeRecordKey(key)) continue;
      const val = capValue(cellCleaner(values[c] ?? ''), maxCellLength, {
        kind: 'cell',
        rowNumber: lineNumber,
        columnIndex: c,
        header: key,
      });
      if (val !== '') hasValue = true;
      obj[key] = val;
    }
    if (hasValue) rows.push(obj);
    else blankRowCount++;
  };

  const commitParsedRow = (rowCells: string[], lineNumber: number) => {
    if (!rowCells.some((cell) => cell.length > 0)) {
      // A line of bare commas is a body row that names nobody. It is counted, not pushed, so the
      // caller can say how many rows were left behind (IMP-623). A blank line before the header is
      // not a row and is not counted.
      if (headers) blankRowCount++;
      return;
    }

    if (!headers) {
      if (!skipPreamble) {
        headers = finalizeHeaders(rowCells, lineNumber);
        return;
      }
      const nonEmptyCount = rowCells.filter((c) => c.length > 0).length;
      // If line 1 looks like a single-cell report title ("Quarterly Export - 2025"), hold it briefly
      // to see if one of the next 3 rows is the actual multi-column header line.
      if (!preambleCandidate && nonEmptyCount === 1 && rowCells.length === 1 && preambleCheckCount < 3) {
        preambleCandidate = rowCells;
        preambleCandidateLine = lineNumber;
        preambleCheckCount++;
        return;
      }
      if (preambleCandidate) {
        if (nonEmptyCount >= 2) {
          headers = finalizeHeaders(rowCells, lineNumber);
          preambleCandidate = null;
          return;
        }
        if (preambleCheckCount < 3) {
          preambleCandidate = rowCells;
          preambleCandidateLine = lineNumber;
          preambleCheckCount++;
          return;
        }
        headers = finalizeHeaders(preambleCandidate, preambleCandidateLine);
        preambleCandidate = null;
        pushRowObject(headers, rowCells, lineNumber);
        return;
      }
      headers = finalizeHeaders(rowCells, lineNumber);
      return;
    }

    pushRowObject(headers, rowCells, lineNumber);
  };

  let currentRow: string[] = [];
  let currentCell = '';
  let inQuotes = false;
  let justClosedQuote = false;
  let warnedTrailingQuoteText = false;
  let quoteOpenedAtRow = 0;
  let newlinesSeen = 0;
  // The line a row starts on, so a refusal can name it the way the keeper sees it in the file. An
  // Excel `sep=` line is already gone from the text, so it still counts as line 1.
  let currentRowStartLine = forcedDelimiter ? 2 : 1;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          currentCell += '"';
          i++;
        } else {
          inQuotes = false;
          justClosedQuote = true;
        }
      } else {
        if (ch === '\n') newlinesSeen++;
        currentCell += ch;
      }
    } else {
      if (ch === '"' && currentCell === '') {
        // Only a quote at the very start of a field opens a quoted region. A quote inside an
        // unquoted value — an inch mark in a note (`5" pipe`), a stray speech mark — used to open
        // one that never closed, so the rest of the file was swallowed into that cell and the
        // whole import was refused (IMP-621). The schema-agnostic reader has had this rule since
        // IMP-589; this one now matches it.
        inQuotes = true;
        quoteOpenedAtRow = newlinesSeen + 1;
      } else if (ch === delimiter) {
        currentRow.push(currentCell.trim());
        currentCell = '';
        justClosedQuote = false;
      } else if (ch === '\n') {
        currentRow.push(currentCell.trim());
        currentCell = '';
        justClosedQuote = false;
        commitParsedRow(currentRow, currentRowStartLine);
        currentRow = [];
        newlinesSeen++;
        currentRowStartLine = newlinesSeen + 1;
      } else {
        if (justClosedQuote && ch !== ' ' && ch !== '\t' && !warnedTrailingQuoteText) {
          warnedTrailingQuoteText = true;
          warnings.push(
            'some cells have text after the closing quote; that text was kept with the cell — check the quoted values in the file'
          );
        }
        currentCell += ch;
      }
    }
  }
  if (inQuotes) {
    // A truncated file used to be imported as a plausible row with its delimiter swallowed into the
    // last cell; the CSV importer now refuses the same input (IMP-589).
    throw new Error(eofQuoteMessage(quoteOpenedAtRow));
  }
  currentRow.push(currentCell.trim());
  commitParsedRow(currentRow, currentRowStartLine);

  if (!headers) {
    if (preambleCandidate) {
      return buildResult(finalizeHeaders(preambleCandidate, preambleCandidateLine));
    }
    return buildResult([]);
  }

  return buildResult(headers);
}

/**
 * Normalizes a column header for resilient matching (`"Primary Tag #"` -> `"primarytag"`).
 */
export function normalizeColumnKey(header: string): string {
  return header
    .toLowerCase()
    .replace(/#/g, 'number')
    .replace(/[^a-z0-9]+/g, '');
}

function validateAndFormatYmd(year: number, month: number, day: number): string {
  if (year < 1850 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) {
    return '';
  }
  const verify = new Date(Date.UTC(year, month - 1, day));
  if (
    verify.getUTCFullYear() === year &&
    verify.getUTCMonth() === month - 1 &&
    verify.getUTCDate() === day
  ) {
    return `${String(year)}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  }
  return '';
}

/**
 * Normalizes diverse date strings (`YYYY-MM-DD`, `MM/DD/YYYY`, `DD.MM.YYYY`, `M/D/YY`,
 * `DD-MMM-YYYY`, Excel serial dates like `45123`, ISO-8601) into canonical `YYYY-MM-DD`
 * (or `""` if empty/invalid).
 */
export function normalizeFlexibleDateIso(raw: string | undefined): string {
  const s = (raw || '').trim();
  if (!s) return '';

  // Half a date is not a date. The `Date.parse` fallback below fills a missing day or month with the
  // first one, which turned a spreadsheet cell cut at `2023-01` into 1 January the keeper never
  // wrote. A partial date is answered blank, exactly like an impossible one.
  if (/^\d{4}(?:[-/.]\d{1,2})?$/.test(s) || /^\d{1,2}[-/.]\d{4}$/.test(s)) return '';

  // Already YYYY-MM-DD or ISO-8601 timestamp (validate real calendar month/day!)
  const isoMatch = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:$|T|\s)/);
  if (isoMatch) {
    return validateAndFormatYmd(Number(isoMatch[1]), Number(isoMatch[2]), Number(isoMatch[3]));
  }

  // Excel serial date numbers (days since 1899-12-30, typical record dates 1954..2099 => ~20000..73050)
  if (/^\d{5}(?:\.\d+)?$/.test(s)) {
    const serial = Math.floor(Number(s));
    if (serial >= 10000 && serial <= 80000) {
      const d = new Date(Date.UTC(1899, 11, 30 + serial));
      return validateAndFormatYmd(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate());
    }
  }

  // Slash, dash, or dot numeric dates: M/D/YYYY, M/D/YY, DD.MM.YYYY, YYYY/M/D, YYYY.M.D
  const numericMatch = s.match(/^(\d{1,4})[/. -](\d{1,2})[/. -](\d{1,4})(?:\s.*)?$/);
  if (numericMatch) {
    const [, p1, p2, p3] = numericMatch;
    if (/^\d{4}$/.test(p1)) {
      const formatted = validateAndFormatYmd(Number(p1), Number(p2), Number(p3));
      if (formatted) return formatted;
    }
    if (/^\d{2,4}$/.test(p3)) {
      let year = Number(p3);
      if (p3.length === 2) {
        year += year > 40 ? 1900 : 2000;
      }
      let month = Number(p1);
      let day = Number(p2);
      // Bea's rule, 2026-12-21: a dot date with both parts 12 or under is left blank and reported, never guessed.
      // Dot-notation (DD.MM.YYYY) defaults European day-first unless middle > 12; slash defaults US unless first > 12
      const isDotStyle = s.includes('.');
      if (isUnsettledDotDate(s)) {
        return '';
      }
      if (isDotStyle && day <= 12 && month <= 31 && Number(p2) <= 12 && Number(p1) > 12) {
        const tmp = month;
        month = day;
        day = tmp;
      } else if (month > 12 && day <= 12) {
        const tmp = month;
        month = day;
        day = tmp;
      }
      const formatted = validateAndFormatYmd(year, month, day);
      if (formatted) return formatted;
    }
  }

  // A named month and year with no day is half a date too: Date.parse would
  // fill in the 1st, a day the keeper never wrote.
  if (/^(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?\s+\d{4}$/i.test(s) ||
      /^\d{4}\s+(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?$/i.test(s)) {
    return '';
  }
  // Named month dates like "14 Nov 2025" or "Nov 14, 2025". Date.parse invents
  // a year for "1/2" or "Nov 14" (Helium 5.6), so the fallback only runs when
  // the cell itself states a four-digit year.
  if (!/(?:^|\D)(?:18[5-9]\d|19\d\d|20\d\d|21\d\d)(?:\D|$)/.test(s)) return '';
  const parsedMs = Date.parse(s);
  if (!Number.isNaN(parsedMs)) {
    const d = new Date(parsedMs);
    const hasExplicitTz = /(?:GMT|UTC|Z|[+-]\d{2}:?\d{2})\s*$/i.test(s);
    const yyyy = hasExplicitTz ? d.getUTCFullYear() : d.getFullYear();
    if (yyyy >= 1850 && yyyy <= 2100) {
      const mm = (hasExplicitTz ? d.getUTCMonth() : d.getMonth()) + 1;
      const dd = hasExplicitTz ? d.getUTCDate() : d.getDate();
      return validateAndFormatYmd(yyyy, mm, dd);
    }
  }

  return '';
}

/**
 * True when a dot date has both first and second parts 12 or under and a four-digit year. Such a
 * date is left blank and reported as a date the file does not settle, never guessed.
 */
export function isUnsettledDotDate(raw: string | undefined): boolean {
  const match = (raw || '').trim().match(/^(\d{1,2})\.(\d{1,2})\.(\d{4})(?:\s.*)?$/);
  if (!match) return false;
  const first = Number(match[1]);
  const second = Number(match[2]);
  return first >= 1 && first <= 12 && second >= 1 && second <= 12;
}

/**
 * Whether a numeric date could be read either way round. `04/01/2024` is 1 April in the US and
 * 4 January in most of the rest of the world, and the reader has to pick one, so a keeper must be
 * told the order was a guess rather than a reading.
 */
export function isAmbiguousDayMonthDate(raw: string | undefined): boolean {
  const match = (raw || '').trim().match(/^(\d{1,2})[/.-](\d{1,2})[/.-]\d{2,4}(?:\s.*)?$/);
  if (!match) return false;
  const first = Number(match[1]);
  const second = Number(match[2]);
  return first >= 1 && first <= 12 && second >= 1 && second <= 12;
}

/**
 * Parses weights like `"8.5"`, `"8#"`, `"8 lbs 4 oz"`, `"42 kg"`, `"3850 g"` + optional unit column into integer grams.
 */
export function parseFlexibleWeightToGrams(
  rawWeight: string | undefined,
  rawUnit?: string
): number {
  const s = (rawWeight || '').trim().toLowerCase();
  if (!s) return 0;
  // A weight cell is short. The unanchored lb/oz pattern rescans every start
  // position, so a 20,000-digit cell took over a second; anything this long
  // is not a weight a keeper typed.
  if (s.length > 128) return 0;
  const capped = (grams: number) => (grams > 5_000_000 ? 0 : grams);
  // A negative weight is not a weight; the unanchored lb/oz pattern below
  // would otherwise read "-8 lb 4 oz" as positive.
  if (/^-/.test(s)) return 0;

  // Check compound "8 lb 4 oz", "8 lbs. 4 oz.", or shorthand "7#6" / "10#15"
  const lbOz = s.match(
    /(\d+(?:\.\d+)?)\s*(?:(?:#\s*(\d+(?:\.\d+)?)(?:\s*(?:oz\.?|ounce|ounces))?)|(?:lb\.?|lbs\.?|pound|pounds)\s*(\d+(?:\.\d+)?)\s*(?:oz\.?|ounce|ounces))/
  );
  if (lbOz) {
    const lbs = Number(lbOz[1]);
    const oz = Number(lbOz[2] ?? lbOz[3]);
    if (Number.isFinite(lbs) && Number.isFinite(oz) && lbs >= 0 && oz >= 0) {
      return capped(gramsFromPoundsOunces(lbs, oz));
    }
  }

  // A comma is a grouping mark only when it groups exactly three digits (`1,234`); otherwise it is
  // the decimal mark a European export writes (`12,5`). Before this, the number pattern stopped at
  // the comma, so `1,234` parsed as 1 — a thousandth of the stated measure (IMP-589).
  const numMatch = s.match(/-?\d{1,3}(?:,\d{3})+(?:\.\d+)?|-?\d+,\d+|-?\d+(?:\.\d+)?/);
  if (!numMatch) return 0;
  const token = numMatch[0];
  const normalized = token.includes(',')
    ? /^-?\d{1,3}(?:,\d{3})+/.test(token)
      ? token.replace(/,/g, '')
      : token.replace(',', '.')
    : token;
  const val = Number(normalized);
  if (!Number.isFinite(val) || val <= 0) return 0;

  const unitHint = `${s} ${(rawUnit || '').toLowerCase()}`;
  if (/\bkg\b|kilogram/.test(unitHint)) {
    return capped(gramsFromKilograms(val));
  }
  if (/\b(?:g|gm|gram|grams|gramme|grammes)\b/.test(unitHint) && !/\bkg/.test(unitHint)) {
    return capped(Math.round(val));
  }
  if (/\b(?:oz|ounce|ounces)\b/.test(unitHint) && !/\b(?:lb|lbs)\b/.test(unitHint)) {
    return capped(gramsFromOunces(val));
  }
  // Default US imperial convention is pounds (`lbs` / `#`) unless explicitly metric
  return capped(gramsFromPounds(val));
}

/**
 * Reads a money cell into integer minor units (cents).
 *
 * A spreadsheet writes money as a person sees it — `$1,200.50`, `1 200,50 €`, `(12.50)` for a
 * credit, `12.5` — so a bare `Number.parseFloat` is wrong twice over: it stops at a grouping comma
 * (`1,200` answered 1) and answers `NaN` for a currency symbol. The separator rule mirrors
 * `parseFlexibleWeightToGrams`: a lone comma groups only when it groups three digits, and when both
 * marks are present the last one is the decimal mark. Empty, unreadable, non-finite and negative
 * cells answer `0`, the same "no amount" answer the record editor's own parser gives.
 */
export function parseCurrencyToCents(raw: string | undefined): number {
  const clean = (raw || '').trim();
  if (!clean) return 0;
  // An exponent is not money, and stripping the `e` would turn `1e400` into a plausible `1400`.
  if (/\d\s*[eE]\s*[+-]?\d/.test(clean)) return 0;
  // Accounting parentheses are a credit/negative: stripping them would turn
  // money owed into money held, so the cell reads as no amount instead.
  if (/^\(.*\)$/.test(clean)) return 0;
  // "$.50" is fifty cents: keep a leading decimal mark instead of dropping
  // it and reading the 50 as dollars.
  const tokenMatch = clean.replace(/[^\d.,-]/g, '').match(/-?(?:\d[\d.,]*|[.,]\d+)/);
  if (!tokenMatch) return 0;
  const token = tokenMatch[0].replace(/[.,]+$/, '');
  if (!/\d/.test(token)) return 0;

  const lastComma = token.lastIndexOf(',');
  const lastDot = token.lastIndexOf('.');
  let normalized = token;
  if (lastComma >= 0 && lastDot >= 0) {
    normalized =
      lastComma > lastDot
        ? token.replace(/\./g, '').replace(/,/g, '.')
        : token.replace(/,/g, '');
  } else if (lastComma >= 0) {
    normalized = /^-?\d{1,3}(?:,\d{3})+$/.test(token)
      ? token.replace(/,/g, '')
      : token.replace(/,/g, '.');
  } else if ((token.match(/\./g) || []).length > 1) {
    normalized = token.replace(/\./g, '');
  }

  const value = Number(normalized);
  if (!Number.isFinite(value) || value <= 0) return 0;
  const cents = Math.round(value * 100);
  return cents > Number.MAX_SAFE_INTEGER ? 0 : cents;
}

/**
 * Reads a Yes/No cell into a boolean, or `undefined` when the cell does not state one.
 *
 * An unrecognised value is deliberately not `false`: a column headed `Archived` that says `maybe`
 * must leave the record's own flag alone rather than silently un-archiving it.
 */
export function parseBooleanCell(raw: string | undefined): boolean | undefined {
  const clean = (raw || '').trim().toLowerCase();
  if (!clean) return undefined;
  if (clean === 'yes' || clean === 'y' || clean === 'true' || clean === '1') return true;
  if (clean === 'no' || clean === 'n' || clean === 'false' || clean === '0') return false;
  return undefined;
}

