/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * PART 1 — FOR HUMANS: Cleans up risky input - text, HTML, links, spreadsheet formulas - so opening a shared file cannot harm the app.
 * PART 2 — FOR AI / DEVELOPERS:
 *
 * Pure Content-Agnostic Text, HTML, URL, ZIP-Bomb, SQLite Header & CSV Formula Sanitization Primitives
 * (`@engine/primitives/sanitization.ts`).
 *
 * Zero DOM, zero Node built-ins, zero domain terminology.
 */

import { Unzip, UnzipInflate, UnzipPassThrough, strFromU8 } from 'fflate';
import { sanitizePlainText } from '../codecs/csvCells';

export { sanitizeCsvFormulaCell, sanitizePlainText } from '../codecs/csvCells';

export const MAX_PHOTO_UPLOAD_BYTES = 50 * 1024 * 1024;
export const MAX_PHOTO_BATCH_COUNT = 50;
export const MAX_IMAGE_PIXEL_DIMENSION = 16_384;
export const MAX_IMAGE_TOTAL_PIXELS = 100_000_000;

export const MAX_JSON_BACKUP_BYTES = 150 * 1024 * 1024;
export const MAX_DELTA_JSON_BYTES = 50 * 1024 * 1024;
export const MAX_DELTA_BATCH_FILES = 50;
export const MAX_DELTA_BATCH_TOTAL_BYTES = 100 * 1024 * 1024;
export const MAX_DELTA_OPERATIONS = 100_000;

export const MAX_ZIP_ARCHIVE_BYTES = 250 * 1024 * 1024;
export const MAX_EXTERNAL_IMPORT_FILES = 20;
export const MAX_EXTERNAL_IMPORT_TOTAL_BYTES = 300 * 1024 * 1024;

export const MAX_ZIP_ENTRY_BYTES = 150 * 1024 * 1024;
export const MAX_ZIP_UNCOMPRESSED_TOTAL_BYTES = 400 * 1024 * 1024;
export const MAX_ZIP_ENTRY_COUNT = 5_000;

export const MAX_CSV_TEXT_BYTES = 50 * 1024 * 1024;
export const MAX_CSV_ROWS = 200_000;
export const MAX_SQLITE_DB_BYTES = 250 * 1024 * 1024;

const SQLITE_HEADER_MAGIC = 'SQLite format 3\0';
const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export function isSafeObjectKey(key: string): boolean {
  return Boolean(key) && !DANGEROUS_KEYS.has(key);
}

export function isSafeRecordKey(key: unknown): key is string {
  return typeof key === 'string' && key.length > 0 && !DANGEROUS_KEYS.has(key);
}

export function formatReadableByteLimit(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes >= 1024 * 1024) {
    const mb = bytes / (1024 * 1024);
    return `${mb >= 10 || Number.isInteger(mb) ? Math.round(mb) : mb.toFixed(1)} MB`;
  }
  if (bytes >= 1024) {
    return `${Math.round(bytes / 1024)} KB`;
  }
  return `${Math.round(bytes)} B`;
}

export function sanitizeSingleLineText(value: unknown, maxLen = 500): string {
  return sanitizePlainText(value, maxLen)
    .replace(/[\r\n\t]+/g, ' ')
    .trim();
}

export function validateUploadFileSize(
  fileName: string,
  byteSize: number,
  maxBytes: number,
  kindLabel: string
): { ok: true } | { ok: false; error: string } {
  const safeName = sanitizeSingleLineText(fileName || 'selected file', 180) || 'selected file';
  if (!Number.isFinite(byteSize) || byteSize < 0) {
    return {
      ok: false,
      error: `Could not read "${safeName}": file size is not valid. Pick the file again.`,
    };
  }
  if (byteSize === 0) {
    return {
      ok: false,
      error: `File "${safeName}" is empty (0 bytes). Pick another file.`,
    };
  }
  if (byteSize > maxBytes) {
    return {
      ok: false,
      error: `File "${safeName}" is ${formatReadableByteLimit(byteSize)}, which is over the ${formatReadableByteLimit(maxBytes)} limit for ${kindLabel}. Check that you selected the intended file.`,
    };
  }
  return { ok: true };
}

export function hasBinaryMagicHeader(bytes: Uint8Array): boolean {
  if (bytes.byteLength >= 4) {
    // PDF: %PDF
    if (bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46) {
      return true;
    }
    // PNG: 89 50 4E 47
    if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
      return true;
    }
    // ZIP/XLSX/DOCX: PK 03 04
    if (bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04) {
      return true;
    }
    // OLE2 (.xls / .doc): D0 CF 11 E0
    if (bytes[0] === 0xd0 && bytes[1] === 0xcf && bytes[2] === 0x11 && bytes[3] === 0xe0) {
      return true;
    }
  }
  // SQLite 3
  if (
    bytes.byteLength >= 16 &&
    bytes[0] === 0x53 &&
    bytes[1] === 0x51 &&
    bytes[2] === 0x4c &&
    bytes[3] === 0x69
  ) {
    return true;
  }
  return false;
}

export function validateSqliteFileHeader(
  bytes: Uint8Array,
  fileName = 'database.sqlite'
): { ok: true } | { ok: false; error: string } {
  const safeName = sanitizeSingleLineText(fileName || 'database.sqlite', 180) || 'database.sqlite';
  const sizeCheck = validateUploadFileSize(
    safeName,
    bytes.byteLength,
    MAX_SQLITE_DB_BYTES,
    'a SQLite database'
  );
  if (!sizeCheck.ok) return sizeCheck;

  if (bytes.byteLength < 100) {
    return {
      ok: false,
      error: `File "${safeName}" is too small (${bytes.byteLength} bytes) for a SQLite backup. Pick a full .SQLITE backup.`,
    };
  }

  for (let i = 0; i < SQLITE_HEADER_MAGIC.length; i++) {
    if (bytes[i] !== SQLITE_HEADER_MAGIC.charCodeAt(i)) {
      return {
        ok: false,
        error: `File "${safeName}" does not have a valid SQLite 3 database header. Select a .sqlite or .db file exported by this app.`,
      };
    }
  }

  // A file cut short keeps its header, so the header's own page count is the cheap proof that
  // every page arrived. A page count of 0 means "not known yet" (an empty database), and extra
  // trailing bytes are still complete: only a short file is refused.
  const pageSizeRaw = (bytes[16] << 8) | bytes[17];
  const pageSize = pageSizeRaw === 1 ? 65536 : pageSizeRaw;
  const pageCount =
    ((bytes[28] << 24) >>> 0) + (bytes[29] << 16) + (bytes[30] << 8) + bytes[31];
  if (pageSize >= 512 && pageCount > 0 && bytes.byteLength < pageSize * pageCount) {
    return {
      ok: false,
      error: `File "${safeName}" is cut short: its header names ${pageSize * pageCount} bytes and the file holds ${bytes.byteLength}. Select the complete backup file.`,
    };
  }

  return { ok: true };
}

export interface SafeUnzipOptions {
  archiveName?: string;
  maxArchiveBytes?: number;
  maxEntries?: number;
  maxEntryBytes?: number;
  maxTotalUncompressedBytes?: number;
  entryFilter?: (entryPath: string) => boolean;
}

interface CentralDirectoryRecord {
  uncompressedSize: number;
  compressedSize: number;
  crc: number;
}

function readCentralDirectory(bytes: Uint8Array): Map<string, CentralDirectoryRecord[]> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const min = Math.max(0, bytes.byteLength - 22 - 0xffff);
  let eocd = -1;
  for (let i = bytes.byteLength - 22; i >= min; i--) {
    if (view.getUint32(i, true) !== 0x06054b50) continue;
    if (i + 22 + view.getUint16(i + 20, true) === bytes.byteLength) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error('ZIP archive has no end-of-central-directory record.');
  const entryCount = view.getUint16(eocd + 10, true);
  const centralSize = view.getUint32(eocd + 12, true);
  const centralOffset = view.getUint32(eocd + 16, true);
  const centralEnd = centralOffset + centralSize;
  if (centralEnd > eocd || centralEnd > bytes.byteLength) {
    throw new Error('ZIP archive has no usable central directory.');
  }
  const records = new Map<string, CentralDirectoryRecord[]>();
  let offset = centralOffset;
  for (let i = 0; i < entryCount; i++) {
    if (offset + 46 > centralEnd || view.getUint32(offset, true) !== 0x02014b50) {
      throw new Error('ZIP archive has a damaged central directory.');
    }
    const flags = view.getUint16(offset + 8, true);
    const crc = view.getUint32(offset + 16, true);
    const compressedSize = view.getUint32(offset + 20, true);
    const uncompressedSize = view.getUint32(offset + 24, true);
    const nameLength = view.getUint16(offset + 28, true);
    const extraLength = view.getUint16(offset + 30, true);
    const commentLength = view.getUint16(offset + 32, true);
    const nameStart = offset + 46;
    const nextOffset = nameStart + nameLength + extraLength + commentLength;
    if (nextOffset > centralEnd) throw new Error('ZIP archive has a damaged central directory.');
    const name = strFromU8(
      bytes.subarray(nameStart, nameStart + nameLength),
      !(flags & 0x800)
    );
    const list = records.get(name);
    const record = { uncompressedSize, compressedSize, crc };
    if (list) list.push(record);
    else records.set(name, [record]);
    offset = nextOffset;
  }
  return records;
}

export function safeUnzipArchive(
  bytes: Uint8Array,
  options: SafeUnzipOptions = {}
): Record<string, Uint8Array> {
  const archiveName =
    sanitizeSingleLineText(options.archiveName || 'archive.zip', 180) || 'archive.zip';
  const maxArchiveBytes = options.maxArchiveBytes ?? MAX_ZIP_ARCHIVE_BYTES;
  const maxEntries = options.maxEntries ?? MAX_ZIP_ENTRY_COUNT;
  const maxEntryBytes = options.maxEntryBytes ?? MAX_ZIP_ENTRY_BYTES;
  const maxTotalUncompressedBytes =
    options.maxTotalUncompressedBytes ?? MAX_ZIP_UNCOMPRESSED_TOTAL_BYTES;
  const entryFilter = options.entryFilter;

  const sizeCheck = validateUploadFileSize(
    archiveName,
    bytes.byteLength,
    maxArchiveBytes,
    'a ZIP archive'
  );
  if (!sizeCheck.ok) {
    throw new Error(sizeCheck.error);
  }

  let entryCount = 0;
  let declaredTotalBytes = 0;
  let actualTotalBytes = 0;
  const sanitizedMap: Record<string, Uint8Array> = Object.create(null);
  const seenEntryNames = new Set<string>();

  class ZipRefusalError extends Error {}
  const entryDamagedMessage = (entryName: string): string =>
    `Entry "${sanitizeSingleLineText(entryName, 120)}" inside "${archiveName}" is damaged: its size does not match its header. Check the backup file.`;

  const entries: Array<{
    name: string;
    declaredSize: number;
    actualSize: number;
    ended: boolean;
  }> = [];

  try {
    // Streaming entries written with a data descriptor (flag bit 3) carry zero sizes in their
    // local headers; the central directory is the authoritative source for each entry's size
    // and CRC, so every safety check below reads the declared size from there.
    const centralRecords = readCentralDirectory(bytes);
    const unzip = new Unzip();
    unzip.register(UnzipPassThrough);
    unzip.register(UnzipInflate);
    unzip.onfile = (file) => {
      entryCount++;
      if (entryCount > maxEntries) {
        throw new ZipRefusalError(
          `ZIP archive "${archiveName}" contains more than ${maxEntries.toLocaleString('en-US')} entries and was rejected to prevent resource exhaustion.`
        );
      }
      const centralRecord = centralRecords.get(file.name)?.shift();
      if (!centralRecord) throw new Error('ZIP entry missing from central directory.');
      const declaredSize = centralRecord.uncompressedSize;
      // A duplicate entry name would silently replace the first copy in the
      // result map; which copy the keeper meant cannot be known, so refuse.
      if (seenEntryNames.has(file.name)) {
        throw new ZipRefusalError(
          `ZIP archive "${archiveName}" contains two entries named "${sanitizeSingleLineText(file.name, 120)}" and was rejected so neither copy is silently dropped.`
        );
      }
      seenEntryNames.add(file.name);
      if (declaredSize > maxEntryBytes) {
        throw new ZipRefusalError(
          `Entry "${sanitizeSingleLineText(file.name, 120)}" inside "${archiveName}" expands to ${formatReadableByteLimit(declaredSize)}, exceeding the ${formatReadableByteLimit(maxEntryBytes)} per-file limit.`
        );
      }
      // Compression-ratio brake: a large entry that expands more than 100x
      // its stored size is a bomb shape, not a normal export.
      if (declaredSize > 10 * 1024 * 1024 && declaredSize > Math.max(1, centralRecord.compressedSize) * 100) {
        throw new ZipRefusalError(
          `Entry "${sanitizeSingleLineText(file.name, 120)}" inside "${archiveName}" expands at an extreme compression ratio and was rejected to protect memory.`
        );
      }
      declaredTotalBytes += declaredSize;
      if (declaredTotalBytes > maxTotalUncompressedBytes) {
        throw new ZipRefusalError(
          `ZIP archive "${archiveName}" expands beyond the ${formatReadableByteLimit(maxTotalUncompressedBytes)} safety limit.`
        );
      }
      const keep = entryFilter ? Boolean(entryFilter(file.name)) : true;
      const state = { name: file.name, declaredSize, actualSize: 0, ended: false };
      entries.push(state);
      const chunks: Uint8Array[] = [];
      file.ondata = (_err, data, final) => {
        if (_err) throw _err;
        if (data && data.byteLength > 0) {
          state.actualSize += data.byteLength;
          if (state.actualSize > maxEntryBytes) {
            throw new ZipRefusalError(
              `Entry "${sanitizeSingleLineText(file.name, 120)}" inside "${archiveName}" exceeds the ${formatReadableByteLimit(maxEntryBytes)} decompressed file limit.`
            );
          }
          if (state.actualSize > declaredSize) {
            throw new ZipRefusalError(entryDamagedMessage(file.name));
          }
          if (keep) chunks.push(data);
        }
        if (final) {
          state.ended = true;
          if (state.actualSize !== declaredSize) {
            throw new ZipRefusalError(entryDamagedMessage(file.name));
          }
          if (keep && isSafeRecordKey(file.name)) {
            actualTotalBytes += state.actualSize;
            if (actualTotalBytes > maxTotalUncompressedBytes) {
              throw new ZipRefusalError(
                `ZIP archive "${archiveName}" decompressed to more than ${formatReadableByteLimit(maxTotalUncompressedBytes)} and was rejected.`
              );
            }
            const out = new Uint8Array(state.actualSize);
            let at = 0;
            for (const chunk of chunks) {
              out.set(chunk, at);
              at += chunk.byteLength;
            }
            sanitizedMap[file.name] = out;
          }
        }
      };
      file.start();
    };
    unzip.push(bytes, true);
    for (const entry of entries) {
      if (!entry.ended || entry.actualSize !== entry.declaredSize) {
        throw new ZipRefusalError(entryDamagedMessage(entry.name));
      }
    }
  } catch (err) {
    if (err instanceof ZipRefusalError) throw err;
    throw new Error(
      `Could not open ZIP archive "${archiveName}". Ensure the file is a valid, uncorrupted .zip archive.`
    );
  }

  // The streaming reader ignores the ZIP footer, so a valid empty archive is the only case with
  // no local entries and a footer at the end; anything else with no entry is not a ZIP.
  if (entryCount === 0) {
    const min = Math.max(0, bytes.byteLength - 65557);
    let hasEndRecord = false;
    for (let i = bytes.byteLength - 22; i >= min; i--) {
      if (
        bytes[i] === 0x50 &&
        bytes[i + 1] === 0x4b &&
        bytes[i + 2] === 0x05 &&
        bytes[i + 3] === 0x06
      ) {
        hasEndRecord = true;
        break;
      }
    }
    if (!hasEndRecord) {
      throw new Error(
        `Could not open ZIP archive "${archiveName}". Ensure the file is a valid, uncorrupted .zip archive.`
      );
    }
  }

  return sanitizedMap;
}

export function escapeSafeHtml(input: unknown): string {
  return String(input ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function isSvgImageInput(
  mimeOrDataUrl: string | undefined,
  fileName?: string,
  bytesPrefix?: Uint8Array
): boolean {
  if (mimeOrDataUrl && /svg/i.test(mimeOrDataUrl)) return true;
  if (fileName && /\.svgz?$/i.test(fileName.trim())) return true;
  if (bytesPrefix && bytesPrefix.length > 0) {
    const headLen = Math.min(bytesPrefix.length, 512);
    let head = '';
    for (let i = 0; i < headLen; i++) {
      const ch = bytesPrefix[i];
      if (ch === 0) break;
      head += String.fromCharCode(ch);
    }
    if (/^\s*(?:<\?xml[^>]*>\s*)?<svg[\s>]/i.test(head)) return true;
  }
  return false;
}

export function sanitizeSafeRasterImageDataUrl(
  value: unknown,
  maxChars = 15_000_000
): string {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxChars) return '';
  const match = trimmed.match(
    /^data:image\/(png|jpe?g|pjpeg|webp|gif|avif|bmp);base64,([A-Za-z0-9+/=\s]+)$/i
  );
  if (!match) return '';
  const subtype = match[1].toLowerCase() === 'pjpeg' ? 'jpeg' : match[1].toLowerCase();
  const cleanPayload = match[2].replace(/\s+/g, '');
  if (!cleanPayload) return '';
  return `data:image/${subtype};base64,${cleanPayload}`;
}

export function sanitizeCssHexColor(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return /^#[0-9a-fA-F]{6}$/.test(trimmed) ? trimmed.toUpperCase() : undefined;
}

export function sanitizeSafeExternalHttpUrl(raw: unknown, maxLen = 400): string {
  const clean = sanitizeSingleLineText(raw, maxLen);
  if (!clean) return '';
  if (/^(?:javascript|data|vbscript|file):/i.test(clean)) return '';
  const withScheme = /^https?:\/\//i.test(clean)
    ? clean
    : /^[a-z0-9.-]+\.[a-z]{2,}(?:\/.*)?$/i.test(clean)
    ? `https://${clean}`
    : '';
  if (!withScheme) return '';
  if (!/^https?:\/\/[^\s"'<>\\]+$/i.test(withScheme)) return '';
  try {
    const parsed = new URL(withScheme);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    if (!parsed.hostname) return '';
    // Embedded credentials turn a familiar-looking link into a different
    // destination than the keeper read; refuse rather than strip.
    if (parsed.username || parsed.password) return '';
    return parsed.href;
  } catch {
    return '';
  }
}

export function sanitizePlainDictionary<T>(
  raw: unknown,
  coerceValue: (val: unknown) => T | undefined,
  maxEntries = 500
): Record<string, T> {
  const out: Record<string, T> = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  let count = 0;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (count >= maxEntries) break;
    if (!isSafeRecordKey(k)) continue;
    const coerced = coerceValue(v);
    if (coerced !== undefined) {
      out[k] = coerced;
      count++;
    }
  }
  return out;
}

export function escapeRegExp(value: string): string {
  return String(value ?? '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function slugifySegment(
  value: string,
  fallback = 'export',
  maxLength?: number
): string {
  let clean = String(value ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (typeof maxLength === 'number' && maxLength > 0 && clean.length > maxLength) {
    clean = clean.slice(0, maxLength).replace(/-+$/g, '');
  }
  return clean || fallback;
}
