/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * PART 1 — FOR HUMANS: Streams large files into and out of the browser private file system without loading them all at once.
 * PART 2 — FOR AI / DEVELOPERS:
 *
 * Content-Agnostic Worker-Safe OPFS Scratchpad & Chunk Streamer
 * (`@engine/storage/opfsStream.ts`).
 *
 * Pure OPFS directory/handle lifecycle, abort-on-error write guards (a failed `createWritable`
 * swap is discarded with `abort()`, never committed with `close()`), Safari 15.2-16.3
 * sync/promise compatibility, `.previous` safety copies for the in-place sync lane, and
 * QuotaExceededError `/tmp` purge-and-retry recovery.
 */

import { randomHexToken } from '../primitives/randomToken';
import {
  acquireForegroundTransferLease,
  getSafeStorageManager,
  isQuotaExceededError,
  resetForegroundTransferLeasesForTests,
} from './browserProbes';

/**
 * The OPFS folders the app owns. `db` holds the one database image; it is the only folder the
 * database owner writes, and every other folder is out of its reach.
 */
export type OpfsNamespace = 'tmp' | 'backups' | 'cold' | 'db';

export interface OpfsWritableStream {
  write(data: string | Uint8Array | ArrayBuffer | Blob): Promise<void>;
  /** Commits the staged swap file over the original. Only call after a fully successful write. */
  close(): void | Promise<void>;
  /**
   * Discards the staged swap file, leaving the original untouched. This is the only safe way to
   * end a failed write: `close()` would commit the partial content over the last good file.
   * Optional in the type for older/restricted runtimes; when it is missing the engine refuses to
   * close a failed write at all rather than committing it.
   */
  abort?: (reason?: unknown) => void | Promise<void>;
  flush?: () => void | Promise<void>;
  truncate?: (size: number) => void | Promise<void>;
}

/** A write was discarded (aborted/released) before it could commit; the last good file stands. */
export class OpfsWriteAbortedError extends Error {
  constructor(message = 'OPFS write was aborted before it could commit; the previous file was kept.') {
    super(message);
    this.name = 'OpfsWriteAbortedError';
  }
}

export interface OpfsSyncAccessHandle {
  write(buffer: ArrayBuffer | ArrayBufferView, options?: { at?: number }): number;
  flush(): void | Promise<void>;
  getSize(): number | Promise<number>;
  truncate(newSize: number): void | Promise<void>;
  close(): void | Promise<void>;
}

export type OpfsCloseableHandle = OpfsWritableStream | OpfsSyncAccessHandle;

export interface OpfsFileHandle {
  kind?: 'file';
  name: string;
  getFile(): Promise<File | Blob>;
  createWritable?: () => Promise<OpfsWritableStream>;
  createSyncAccessHandle?: () => Promise<OpfsSyncAccessHandle>;
}

export interface OpfsDirectoryHandle {
  kind?: 'directory';
  name?: string;
  getDirectoryHandle(name: string, options?: { create?: boolean }): Promise<OpfsDirectoryHandle>;
  getFileHandle(name: string, options?: { create?: boolean }): Promise<OpfsFileHandle>;
  removeEntry(name: string, options?: { recursive?: boolean }): Promise<void>;
  entries?: () => AsyncIterable<[string, OpfsFileHandle | OpfsDirectoryHandle]>;
  values?: () => AsyncIterable<OpfsFileHandle | OpfsDirectoryHandle>;
}

export interface StreamedOpfsTempFileResult<T = void> {
  fileName: string;
  byteSize: number;
  blob: Blob;
  meta: T;
}

export type OpfsDiagnosticLogger = (event: {
  level: 'info' | 'warn' | 'error';
  category: 'storage' | 'memory';
  message: string;
  error?: unknown;
}) => void;

const TEMP_WRITE_CHUNK_BYTES = 256 * 1024;
const TEMP_TEXT_SLICE_CHARS = 128 * 1024;

const activeTempFiles = new Set<string>();
/** Which lane a tracked handle writes on; decides whether release aborts or closes it. */
export type OpfsHandleKind = 'writable' | 'sync' | 'unknown';
const activeOpfsHandles = new Map<OpfsCloseableHandle, OpfsHandleKind>();
const closedOpfsHandles = new WeakSet<object>();
let blockedStorageManagers = new WeakSet<object>();
let testRootResolver: (() => Promise<OpfsDirectoryHandle | null>) | null = null;
let diagnosticLogger: OpfsDiagnosticLogger | null = null;
let customIdGenerator: (() => string) | null = null;
let opfsNamespacePrefix = '';

export function registerOpfsDiagnosticLogger(logger: OpfsDiagnosticLogger | null): void {
  diagnosticLogger = logger;
}

export function configureOpfsIdGenerator(generator: (() => string) | null): void {
  customIdGenerator = generator;
}

export function configureOpfsNamespacePrefix(prefix: string): void {
  opfsNamespacePrefix = prefix;
}

function emitOpfsLog(event: {
  level: 'info' | 'warn' | 'error';
  category: 'storage' | 'memory';
  message: string;
  error?: unknown;
}): void {
  diagnosticLogger?.(event);
}

function defaultUniqueToken(): string {
  if (customIdGenerator) {
    try {
      return customIdGenerator();
    } catch {
      // Fall back cleanly if custom generator fails
    }
  }
  const c = typeof globalThis !== 'undefined' ? globalThis.crypto : undefined;
  if (c && typeof c.randomUUID === 'function') {
    return c.randomUUID();
  }
  return `${Date.now().toString(36)}-${randomHexToken(5)}`;
}

async function readBlobArrayBufferSafe(blob: Blob): Promise<ArrayBuffer> {
  const candidate = (blob as unknown as { arrayBuffer?: () => Promise<ArrayBuffer> })?.arrayBuffer;
  if (typeof candidate === 'function') {
    try {
      return await Promise.resolve(candidate.call(blob));
    } catch {
      // Blob accessor rejected (odd blob or blocked API): fall through to the FileReader path, which rejects upward if it also fails
    }
  }
  if (typeof FileReader === 'function') {
    return await new Promise<ArrayBuffer>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        if (reader.result instanceof ArrayBuffer) {
          resolve(reader.result);
        } else {
          reject(new Error('FileReader did not return an ArrayBuffer.'));
        }
      };
      reader.onerror = () => reject(reader.error || new Error('Failed to read binary blob.'));
      reader.onabort = () => reject(new Error('Binary blob read aborted.'));
      reader.readAsArrayBuffer(blob);
    });
  }
  if (typeof Response === 'function') {
    return await new Response(blob).arrayBuffer();
  }
  throw new Error('Blob binary reader is unavailable in this browser.');
}

async function readBlobTextSafe(blob: Blob): Promise<string> {
  const candidate = (blob as unknown as { text?: () => Promise<string> })?.text;
  if (typeof candidate === 'function') {
    try {
      return await Promise.resolve(candidate.call(blob));
    } catch {
      // Blob accessor rejected (odd blob or blocked API): fall through to the FileReader path, which rejects upward if it also fails
    }
  }
  if (typeof FileReader === 'function') {
    return await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : '');
      reader.onerror = () => reject(reader.error || new Error('Failed to read text blob.'));
      reader.onabort = () => reject(new Error('Text blob read aborted.'));
      reader.readAsText(blob, 'utf-8');
    });
  }
  if (typeof Response === 'function') {
    return await new Response(blob).text();
  }
  const buf = await readBlobArrayBufferSafe(blob);
  if (typeof TextDecoder === 'function') {
    return new TextDecoder('utf-8').decode(new Uint8Array(buf));
  }
  const bytes = new Uint8Array(buf);
  let out = '';
  for (let i = 0; i < bytes.length; i += 1) {
    out += String.fromCharCode(bytes[i]);
  }
  return out;
}

export function isOpfsQuotaError(err: unknown): boolean {
  return isQuotaExceededError(err);
}

export async function safeAwaitOpfsClose(handle: OpfsCloseableHandle | null | undefined): Promise<void> {
  if (!handle) return;
  activeOpfsHandles.delete(handle);
  if (typeof handle === 'object' && closedOpfsHandles.has(handle)) {
    return;
  }
  if (typeof handle === 'object') {
    closedOpfsHandles.add(handle);
  }
  if (typeof handle.close === 'function') {
    await Promise.resolve(handle.close());
  }
}

/**
 * Ends a handle without committing a partial write. A `createWritable` stream is aborted, which
 * discards its swap file and keeps the original. A sync access handle has no swap to discard —
 * its writes already landed in place — so it is closed; undoing those writes needs the
 * `.previous` safety copy (see `keepPrevious`). A writable with no `abort()` is deliberately
 * NOT closed: closing would commit the partial swap over the last good file.
 */
export async function safeAwaitOpfsAbort(
  handle: OpfsCloseableHandle | null | undefined,
  options?: { force?: boolean }
): Promise<void> {
  if (!handle) return;
  activeOpfsHandles.delete(handle);
  const alreadySettled = typeof handle === 'object' && closedOpfsHandles.has(handle);
  if (alreadySettled && !options?.force) {
    return;
  }
  if (typeof handle === 'object') {
    closedOpfsHandles.add(handle);
  }
  const abortFn = (handle as OpfsWritableStream).abort;
  if (typeof abortFn === 'function') {
    await Promise.resolve(abortFn.call(handle));
    return;
  }
  const syncLike = typeof (handle as OpfsSyncAccessHandle).getSize === 'function';
  if (syncLike) {
    if (typeof handle.close === 'function') {
      await Promise.resolve(handle.close());
    }
    return;
  }
  emitOpfsLog({
    level: 'warn',
    category: 'storage',
    message:
      'OPFS writable has no abort(); leaving the failed write unclosed rather than committing its partial swap over the last good file',
  });
}

export async function safeAwaitOpfsFlush(
  handle: { flush?: () => void | Promise<void> } | null | undefined
): Promise<void> {
  if (!handle || typeof handle.flush !== 'function') return;
  await Promise.resolve(handle.flush());
}

export async function safeAwaitOpfsGetSize(
  handle: { getSize?: () => number | Promise<number> } | null | undefined
): Promise<number> {
  if (!handle || typeof handle.getSize !== 'function') return 0;
  const size = await Promise.resolve(handle.getSize());
  return Number.isFinite(Number(size)) ? Number(size) : 0;
}

export async function safeAwaitOpfsTruncate(
  handle: { truncate?: (newSize: number) => void | Promise<void> } | null | undefined,
  newSize: number
): Promise<void> {
  if (!handle || typeof handle.truncate !== 'function') return;
  await Promise.resolve(handle.truncate(newSize));
}

export function trackActiveOpfsHandle<T extends OpfsCloseableHandle>(
  handle: T,
  kind: OpfsHandleKind = 'unknown'
): () => void {
  activeOpfsHandles.set(handle, kind);
  return () => {
    activeOpfsHandles.delete(handle);
  };
}

export async function flushActiveOpfsHandles(): Promise<number> {
  const handles = Array.from(activeOpfsHandles.keys());
  let flushed = 0;
  for (const handle of handles) {
    try {
      await safeAwaitOpfsFlush(handle);
      flushed++;
    } catch {
      // Ignore flush failures on already-closed or invalidated handles
    }
  }
  return flushed;
}

/**
 * Releases every tracked handle (tab hidden/closing). Writable streams are aborted, never
 * closed: closing would commit a possibly-partial swap over the last good file. Sync handles
 * are closed (their writes are already in place).
 */
export async function releaseActiveOpfsHandles(): Promise<number> {
  const entries = Array.from(activeOpfsHandles.entries());
  let released = 0;
  for (const [handle, kind] of entries) {
    try {
      if (kind === 'writable' || typeof (handle as OpfsWritableStream).abort === 'function') {
        await safeAwaitOpfsAbort(handle);
      } else {
        await safeAwaitOpfsClose(handle);
      }
      released++;
    } catch {
      // Ignore release failures on already-closed or invalidated handles
    }
  }
  return released;
}

export function getActiveOpfsHandleCount(): number {
  return activeOpfsHandles.size;
}

export function getActiveTempFiles(): string[] {
  return Array.from(activeTempFiles.values());
}

export function markTempOpfsFileActive(fileName: string): void {
  if (fileName) activeTempFiles.add(fileName);
}

export function unmarkTempOpfsFileActive(fileName: string): void {
  if (fileName) activeTempFiles.delete(fileName);
}

export function isTempOpfsFileActive(fileName: string): boolean {
  return Boolean(fileName && activeTempFiles.has(fileName));
}

export function resetOpfsProbesForTests(): void {
  blockedStorageManagers = new WeakSet<object>();
  activeOpfsHandles.clear();
  activeTempFiles.clear();
  diagnosticLogger = null;
  customIdGenerator = null;
  opfsNamespacePrefix = '';
  resetForegroundTransferLeasesForTests();
}

export function setOpfsRootResolverForTest(
  resolver: (() => Promise<OpfsDirectoryHandle | null>) | null
): void {
  testRootResolver = resolver;
  if (!resolver) {
    activeTempFiles.clear();
    activeOpfsHandles.clear();
  }
}

export function isOpfsSupported(): boolean {
  if (testRootResolver) return true;
  const storage = getSafeStorageManager();
  if (!storage) return false;
  if (blockedStorageManagers.has(storage)) return false;
  try {
    return typeof storage.getDirectory === 'function';
  } catch {
    // Capability probe: restricted storage.getDirectory returns false.
    return false;
  }
}

export async function probeOpfsRuntime(): Promise<{
  supported: boolean;
  reason?: string;
}> {
  if (testRootResolver) {
    try {
      const root = await testRootResolver();
      return { supported: Boolean(root) };
    } catch (err) {
      // Capability probe: returned reason explains why OPFS is unsupported.
      return { supported: false, reason: err instanceof Error ? err.message : String(err) };
    }
  }
  const storage = getSafeStorageManager();
  if (!storage || typeof storage.getDirectory !== 'function') {
    return { supported: false, reason: 'navigator.storage.getDirectory is unavailable' };
  }
  try {
    const root = (await storage.getDirectory()) as OpfsDirectoryHandle | null;
    if (!root) {
      blockedStorageManagers.add(storage);
      return { supported: false, reason: 'OPFS root directory returned null' };
    }
    return { supported: true };
  } catch (err) {
    // Capability probe: cache blocked storage manager and return reason.
    blockedStorageManagers.add(storage);
    return { supported: false, reason: err instanceof Error ? err.message : String(err) };
  }
}

export async function getOpfsRoot(): Promise<OpfsDirectoryHandle | null> {
  if (testRootResolver) {
    try {
      return await testRootResolver();
    } catch (err) {
      // Recorded via emitOpfsLog; returns null so caller falls back.
      emitOpfsLog({
        level: 'warn',
        category: 'storage',
        message: 'OPFS root resolver rejected — using fallback storage',
        error: err,
      });
      return null;
    }
  }
  const storage = getSafeStorageManager();
  if (!storage) return null;
  if (blockedStorageManagers.has(storage)) return null;
  let getDirFn: (() => Promise<unknown>) | undefined;
  try {
    getDirFn = typeof storage.getDirectory === 'function' ? storage.getDirectory : undefined;
  } catch {
    // Capability probe: cache blocked storage manager and return null.
    blockedStorageManagers.add(storage);
    return null;
  }
  if (!getDirFn) {
    return null;
  }
  try {
    return (await getDirFn.call(storage)) as unknown as OpfsDirectoryHandle;
  } catch (err) {
    // Recorded via emitOpfsLog and cached in blockedStorageManagers.
    blockedStorageManagers.add(storage);
    emitOpfsLog({
      level: 'warn',
      category: 'storage',
      message: 'Could not open Origin Private File System root directory — using fallback storage',
      error: err,
    });
    return null;
  }
}

export async function getOpfsSubdir(
  namespace: OpfsNamespace,
  create = true
): Promise<OpfsDirectoryHandle | null> {
  const root = await getOpfsRoot();
  if (!root) return null;
  try {
    const resolvedNamespace = opfsNamespacePrefix ? `${opfsNamespacePrefix}${namespace}` : namespace;
    return await root.getDirectoryHandle(resolvedNamespace, { create });
  } catch {
    // Absence is the answer: missing OPFS namespace returns null.
    return null;
  }
}

export async function listDirEntries(
  dir: OpfsDirectoryHandle
): Promise<Array<{ name: string; handle: OpfsFileHandle | OpfsDirectoryHandle }>> {
  const results: Array<{ name: string; handle: OpfsFileHandle | OpfsDirectoryHandle }> = [];
  if (typeof dir.entries === 'function') {
    for await (const [name, handle] of dir.entries()) {
      results.push({ name, handle });
    }
    return results;
  }
  if (typeof dir.values === 'function') {
    for await (const handle of dir.values()) {
      if (handle && typeof handle.name === 'string') {
        results.push({ name: handle.name, handle });
      }
    }
  }
  return results;
}

export async function readOpfsFileText(
  dir: OpfsDirectoryHandle,
  fileName: string,
  onReadError?: (error: unknown) => void
): Promise<string | null> {
  try {
    const fh = await dir.getFileHandle(fileName, { create: false });
    const file = await fh.getFile();
    return await readBlobTextSafe(file);
  } catch (error) {
    // The engine stays content-agnostic: it reports the failure through an injected callback and
    // still answers "could not read". A caller that knows the entry exists passes `onReadError`,
    // so "unreadable" stops collapsing into "absent" without this layer importing a logger.
    onReadError?.(error);
    return null;
  }
}

export async function readOpfsFileBytes(
  dir: OpfsDirectoryHandle,
  fileName: string,
  onReadError?: (error: unknown) => void
): Promise<Uint8Array | null> {
  try {
    const fh = await dir.getFileHandle(fileName, { create: false });
    const file = await fh.getFile();
    const buf = await readBlobArrayBufferSafe(file);
    return new Uint8Array(buf);
  } catch (error) {
    onReadError?.(error);
    return null;
  }
}

export async function removeOpfsEntrySafe(dir: OpfsDirectoryHandle, name: string): Promise<boolean> {
  try {
    await dir.removeEntry(name);
    return true;
  } catch {
    // Best-effort cleanup: missing or locked OPFS entry returns false.
    return false;
  }
}

export function sliceUtf16Safe(
  text: string,
  start: number,
  maxChars: number
): { slice: string; nextOffset: number } {
  let end = Math.min(text.length, start + maxChars);
  if (end < text.length && end > start) {
    const lastCode = text.charCodeAt(end - 1);
    if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
      end = Math.min(text.length, end + 1);
    }
  }
  return { slice: text.slice(start, end), nextOffset: end };
}

/**
 * Returns a view whose backing buffer holds exactly this chunk.
 *
 * Safari 26 (WebKit bug 302733) writes the whole backing ArrayBuffer of a TypedArray view from
 * offset 0 and ignores the view's byteOffset and byteLength. A chunk of a larger image is such a
 * view, so a 508 KiB database image landed about twice its size and failed the read-back check.
 * An exact-size copy keeps the bytes out of the view's backing buffer.
 */
function exactUint8Chunk(data: Uint8Array, start: number, end: number): Uint8Array {
  if (
    start === 0 &&
    end === data.byteLength &&
    data.byteOffset === 0 &&
    data.buffer.byteLength === data.byteLength
  ) {
    return data;
  }
  return data.slice(start, end);
}

async function writeChunkedDataToWritable(
  writable: OpfsWritableStream,
  data: string | Uint8Array | Blob
): Promise<void> {
  if (typeof data === 'string') {
    if (data.length <= TEMP_TEXT_SLICE_CHARS) {
      await writable.write(data);
      return;
    }
    let offset = 0;
    while (offset < data.length) {
      const { slice, nextOffset } = sliceUtf16Safe(data, offset, TEMP_TEXT_SLICE_CHARS);
      if (slice.length > 0) {
        await writable.write(slice);
      }
      offset = nextOffset;
    }
    return;
  }

  if (data instanceof Uint8Array) {
    if (data.byteLength <= TEMP_WRITE_CHUNK_BYTES) {
      await writable.write(exactUint8Chunk(data, 0, data.byteLength));
      return;
    }
    for (let offset = 0; offset < data.byteLength; offset += TEMP_WRITE_CHUNK_BYTES) {
      const end = Math.min(data.byteLength, offset + TEMP_WRITE_CHUNK_BYTES);
      await writable.write(exactUint8Chunk(data, offset, end));
    }
    return;
  }

  await writable.write(data);
}

async function chunkDataToUint8Arrays(data: string | Uint8Array | Blob): Promise<Uint8Array[]> {
  if (typeof data === 'string') {
    if (data.length === 0) return [];
    const encoder = typeof TextEncoder === 'function' ? new TextEncoder() : null;
    const chunks: Uint8Array[] = [];
    let offset = 0;
    while (offset < data.length) {
      const { slice, nextOffset } = sliceUtf16Safe(data, offset, TEMP_TEXT_SLICE_CHARS);
      if (slice.length > 0) {
        if (encoder) {
          chunks.push(encoder.encode(slice));
        } else {
          const buf = await readBlobArrayBufferSafe(new Blob([slice]));
          chunks.push(new Uint8Array(buf));
        }
      }
      offset = nextOffset;
    }
    return chunks;
  }

  if (data instanceof Uint8Array) {
    if (data.byteLength <= TEMP_WRITE_CHUNK_BYTES) return [data];
    const chunks: Uint8Array[] = [];
    for (let offset = 0; offset < data.byteLength; offset += TEMP_WRITE_CHUNK_BYTES) {
      chunks.push(
        data.subarray(offset, Math.min(data.byteLength, offset + TEMP_WRITE_CHUNK_BYTES))
      );
    }
    return chunks;
  }

  const buf = await readBlobArrayBufferSafe(data);
  const bytes = new Uint8Array(buf);
  return chunkDataToUint8Arrays(bytes);
}

interface OpfsHandleSink {
  handle: OpfsCloseableHandle;
  lane: 'writable' | 'sync';
  writeChunk: (chunk: string | Uint8Array | Blob) => Promise<void>;
  flushAndSize: () => Promise<number | null>;
  /** Commit: close the writable swap / close the sync handle. */
  close: () => Promise<void>;
  /** Discard: abort the writable swap / close the sync handle (restore is the caller's job). */
  abort: (options?: { force?: boolean }) => Promise<void>;
  /** True once the handle was closed/aborted, including by lifecycle release under the writer. */
  isSettled: () => boolean;
}

async function openOpfsHandleSink(fh: OpfsFileHandle): Promise<OpfsHandleSink> {
  if (typeof fh.createWritable === 'function') {
    const writable = await fh.createWritable().catch((err) => {
      emitOpfsLog({
        level: 'error',
        category: 'storage',
        message: 'Failed to create OPFS writable stream',
        error: err,
      });
      throw err;
    });
    trackActiveOpfsHandle(writable, 'writable');
    return {
      handle: writable,
      lane: 'writable',
      writeChunk: (chunk) => writeChunkedDataToWritable(writable, chunk),
      flushAndSize: async () => {
        await safeAwaitOpfsFlush(writable);
        return null;
      },
      close: () => safeAwaitOpfsClose(writable),
      abort: (options) => safeAwaitOpfsAbort(writable, options),
      isSettled: () => closedOpfsHandles.has(writable),
    };
  }

  if (typeof fh.createSyncAccessHandle === 'function') {
    const syncHandle = await fh.createSyncAccessHandle();
    trackActiveOpfsHandle(syncHandle, 'sync');
    try {
      await safeAwaitOpfsTruncate(syncHandle, 0);
    } catch (err) {
      // The target may already be truncated; do not leak the handle on top of that.
      try {
        await safeAwaitOpfsClose(syncHandle);
      } catch {
        // Preserve the truncate error.
      }
      throw err;
    }
    let cursor = 0;
    return {
      handle: syncHandle,
      lane: 'sync',
      writeChunk: async (chunk) => {
        const byteSlices = await chunkDataToUint8Arrays(chunk);
        for (const slice of byteSlices) {
          let writtenInSlice = 0;
          while (writtenInSlice < slice.byteLength) {
            const view = slice.subarray(writtenInSlice);
            const written = Number(syncHandle.write(view, { at: cursor }));
            if (!Number.isFinite(written) || written <= 0) {
              throw new Error('OPFS sync access handle wrote no bytes.');
            }
            writtenInSlice += written;
            cursor += written;
          }
        }
      },
      flushAndSize: async () => {
        await safeAwaitOpfsFlush(syncHandle);
        return safeAwaitOpfsGetSize(syncHandle);
      },
      close: () => safeAwaitOpfsClose(syncHandle),
      abort: (options) => safeAwaitOpfsAbort(syncHandle, options),
      isSettled: () => closedOpfsHandles.has(syncHandle),
    };
  }

  throw new Error('OPFS file handle supports neither createWritable nor createSyncAccessHandle.');
}

/**
 * Runs a write body and settles the handle honestly: close (commit) only after the body fully
 * succeeds; abort (discard) on any failure, so a partial write never replaces the last good
 * file. A handle settled underneath the body (lifecycle release) is an aborted write, not a
 * success. The primary error always wins over abort/close cleanup errors.
 */
async function runOpfsHandleBody(sink: OpfsHandleSink, body: () => Promise<void>): Promise<void> {
  let closeAttempted = false;
  try {
    await body();
    if (sink.isSettled()) {
      throw new OpfsWriteAbortedError();
    }
    closeAttempted = true;
    await sink.close();
  } catch (err) {
    // Force-abort after a failed close (swap may still be discardable); a handle settled
    // underneath the body was already aborted/closed by lifecycle release, so leave it.
    if (!sink.isSettled() || closeAttempted) {
      try {
        // Force: after a failed close the handle is marked settled, but the swap may still be
        // discardable, and aborting is the only way to keep it off the last good file.
        await sink.abort({ force: true });
      } catch (abortErr) {
        emitOpfsLog({
          level: 'error',
          category: 'storage',
          message: 'Failed to abort a failed OPFS write; the previous file may not be intact',
          error: abortErr,
        });
      }
    }
    throw err;
  }
}

async function runOpfsWriteWithQuotaRetry(
  write: () => Promise<void>,
  failureMessage: (removedFiles: number) => string
): Promise<void> {
  try {
    await write();
  } catch (err) {
    // Quota-exceeded tmp purge triggers one retry; other errors rethrow.
    if (isOpfsQuotaError(err)) {
      const purged = await purgeOpfsTmp();
      emitOpfsLog({
        level: 'warn',
        category: 'memory',
        message: failureMessage(purged.filesRemoved),
        error: err,
      });
      await write();
      return;
    }
    throw err;
  }
}

export interface OpfsWriteOptions {
  /**
   * Keep a `<fileName>.previous` copy of the file being overwritten, on either write lane, and
   * restore it if the write fails. The sync-access-handle lane truncates the target before
   * writing, so this copy is what makes a failed/aborted sync write undoable; on the
   * `createWritable` lane abort already protects the original, and the copy additionally covers
   * a kill during commit and gives readers a fallback (`readOpfsFileBytesWithPreviousFallback`).
   * Costs one extra copy of the file (read into memory) per write, so it is opt-in.
   */
  keepPrevious?: boolean;
}

/** The safety-copy name for a file written with `keepPrevious`. */
export function opfsPreviousFileName(fileName: string): string {
  return `${fileName}.previous`;
}

interface PreviousCapture {
  /** The caller asked for a safety copy and it was captured before any attempt ran. */
  captured: boolean;
  existed: boolean;
  bytes: Uint8Array | null;
  lane: 'writable' | 'sync' | null;
}

function isNotFoundError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { name?: string; message?: string };
  return e.name === 'NotFoundError' || e.message === 'NotFoundError';
}

/**
 * Captures the last good file before the first write attempt: reads it, writes the `.previous`
 * copy, and remembers the bytes so a failed write can be undone exactly. Capturing once, before
 * any quota retry, matters — re-capturing after a torn attempt would overwrite `.previous` with
 * the partial file. If the existing file cannot be read, the write is refused rather than
 * overwriting evidence the safety copy could not preserve.
 */
async function capturePrevious(
  dir: OpfsDirectoryHandle,
  fileName: string,
  keepPrevious: boolean
): Promise<PreviousCapture> {
  if (!keepPrevious) {
    return { captured: false, existed: false, bytes: null, lane: null };
  }
  let bytes: Uint8Array | null = null;
  let existed = false;
  try {
    const existing = await dir.getFileHandle(fileName, { create: false });
    existed = true;
    const file = await existing.getFile();
    bytes = new Uint8Array(await readBlobArrayBufferSafe(file));
  } catch (err) {
    if (!isNotFoundError(err)) {
      throw err;
    }
  }
  const fh = await dir.getFileHandle(fileName, { create: true });
  const lane =
    typeof fh.createWritable === 'function'
      ? 'writable'
      : typeof fh.createSyncAccessHandle === 'function'
        ? 'sync'
        : null;
  if (bytes !== null && lane !== null) {
    await writeFileToOpfsDir(dir, opfsPreviousFileName(fileName), bytes);
  }
  return { captured: true, existed, bytes, lane };
}

/**
 * Undoes a failed write from the captured safety copy. Best-effort and logged: the original
 * write error stays the caller's answer, and the `.previous` file remains for reader recovery
 * if the restore itself cannot land (e.g. quota).
 */
async function restorePrevious(
  dir: OpfsDirectoryHandle,
  fileName: string,
  capture: PreviousCapture
): Promise<void> {
  if (!capture.captured) return;
  try {
    if (capture.bytes !== null) {
      await writeFileToOpfsDir(dir, fileName, capture.bytes);
    } else if (!capture.existed) {
      await removeOpfsEntrySafe(dir, fileName);
    }
  } catch (err) {
    emitOpfsLog({
      level: 'error',
      category: 'storage',
      message: `Failed to restore "${fileName}" from its .previous safety copy after a failed write; the .previous copy is still on disk`,
      error: err,
    });
  }
}

export async function writeFileToOpfsDir(
  dir: OpfsDirectoryHandle,
  fileName: string,
  data: string | Uint8Array | Blob,
  options?: OpfsWriteOptions
): Promise<void> {
  const releaseLease = acquireForegroundTransferLease();
  let capture: PreviousCapture | null = null;
  const runWrite = async () => {
    if (!capture) {
      capture = await capturePrevious(dir, fileName, Boolean(options?.keepPrevious));
    }
    const fh = await dir.getFileHandle(fileName, { create: true });
    const sink = await openOpfsHandleSink(fh);
    await runOpfsHandleBody(sink, async () => {
      await sink.writeChunk(data);
      await sink.flushAndSize();
    });
  };

  try {
    await runOpfsWriteWithQuotaRetry(
      runWrite,
      (filesRemoved) =>
        `Corrective action: QuotaExceededError during OPFS write "${fileName}" — purged ${filesRemoved} /tmp file(s) and retrying once`
    );
  } catch (err) {
    // Writable lane: abort already kept the original. Sync lane: writes landed in place, so
    // put the captured last good file back.
    const captured = capture as PreviousCapture | null;
    if (captured && captured.lane === 'sync') {
      await restorePrevious(dir, fileName, captured);
    }
    throw err;
  } finally {
    releaseLease();
  }
}

/** Re-creatable chunk source: a quota retry re-runs the producer from the first chunk. */
export type OpfsChunkProducer = () =>
  | Iterable<string | Uint8Array>
  | AsyncIterable<string | Uint8Array>;

/**
 * Writes a chunk stream to `dir/fileName` without materialising the payload, with the same
 * abort-on-error guard and QuotaExceededError purge-and-retry as `writeFileToOpfsDir`.
 * The producer must be re-callable because a retry restarts the stream from the beginning.
 */
export async function writeChunksToOpfsDir(
  dir: OpfsDirectoryHandle,
  fileName: string,
  produceChunks: OpfsChunkProducer,
  options?: OpfsWriteOptions
): Promise<void> {
  const releaseLease = acquireForegroundTransferLease();
  let capture: PreviousCapture | null = null;
  const runWrite = async () => {
    if (!capture) {
      capture = await capturePrevious(dir, fileName, Boolean(options?.keepPrevious));
    }
    const fh = await dir.getFileHandle(fileName, { create: true });
    const sink = await openOpfsHandleSink(fh);
    await runOpfsHandleBody(sink, async () => {
      for await (const chunk of produceChunks()) {
        if (typeof chunk === 'string') {
          if (chunk.length === 0) continue;
        } else if (chunk.byteLength === 0) {
          continue;
        }
        await sink.writeChunk(chunk);
      }
      await sink.flushAndSize();
    });
  };

  try {
    await runOpfsWriteWithQuotaRetry(
      runWrite,
      (filesRemoved) =>
        `Corrective action: QuotaExceededError during streamed OPFS write "${fileName}" — purged ${filesRemoved} /tmp file(s) and retrying once`
    );
  } catch (err) {
    const captured = capture as PreviousCapture | null;
    if (captured && captured.lane === 'sync') {
      await restorePrevious(dir, fileName, captured);
    }
    throw err;
  } finally {
    releaseLease();
  }
}

export interface OpfsFileChunkWriter {
  write(chunk: string | Uint8Array): Promise<void>;
  close: () => Promise<{ byteSize: number | null }>;
  abort: () => Promise<void>;
}

/**
 * Opens an OPFS file for incremental chunk writes. Unlike `writeFileToOpfsDir`, this never holds
 * the whole payload in memory: the caller streams text or bytes and closes when finished, so a
 * file larger than the remaining heap can still be written.
 *
 * `abort()` is a real abort: on the `createWritable` lane the staged swap is discarded and the
 * previous file stands. On the sync-access-handle lane writes land in place, so abort can only
 * undo them when `keepPrevious` captured the previous file first — without it, abort closes the
 * handle and the partial file remains for the caller to remove. A failed `write()` poisons the
 * writer: `close()` then aborts/restores and rethrows instead of committing the partial file.
 * The writer holds a foreground-transfer lease until it settles, so hiding the tab flushes
 * rather than releasing it mid-write.
 */
export async function openOpfsFileChunkWriter(
  dir: OpfsDirectoryHandle,
  fileName: string,
  options?: OpfsWriteOptions
): Promise<OpfsFileChunkWriter> {
  const releaseLease = acquireForegroundTransferLease();
  let capture: PreviousCapture | null = null;
  let sink: OpfsHandleSink;
  try {
    capture = await capturePrevious(dir, fileName, Boolean(options?.keepPrevious));
    const fh = await dir.getFileHandle(fileName, { create: true });
    sink = await openOpfsHandleSink(fh);
  } catch (err) {
    // A sync-lane open may already have truncated the target; put the last good file back.
    // (capture is assigned before the sink opens; if capture itself failed, main is untouched.)
    const partialCapture = capture;
    if (partialCapture && partialCapture.lane === 'sync') {
      await restorePrevious(dir, fileName, partialCapture);
    }
    releaseLease();
    throw err;
  }
  const openedCapture = capture as PreviousCapture;
  let settled = false;
  let writeError: unknown = null;
  let hasWriteError = false;
  let terminalError: OpfsWriteAbortedError | null = null;

  const settle = (): boolean => {
    if (settled) return false;
    settled = true;
    releaseLease();
    return true;
  };

  const abortAndRestore = async (): Promise<void> => {
    try {
      await sink.abort({ force: true });
    } catch (err) {
      emitOpfsLog({
        level: 'error',
        category: 'storage',
        message: `Failed to abort OPFS chunk writer for "${fileName}"`,
        error: err,
      });
    }
    if (sink.lane === 'sync') {
      await restorePrevious(dir, fileName, openedCapture);
    }
  };

  return {
    async write(chunk: string | Uint8Array): Promise<void> {
      if (settled) throw new Error('OPFS chunk writer is already closed.');
      if (hasWriteError) throw writeError;
      if (sink.isSettled()) {
        terminalError = new OpfsWriteAbortedError(
          `OPFS chunk writer for "${fileName}" was aborted (released) before it could commit; the previous file was kept.`
        );
        settle();
        if (sink.lane === 'sync') {
          await restorePrevious(dir, fileName, openedCapture);
        }
        throw terminalError;
      }
      try {
        await sink.writeChunk(chunk);
      } catch (err) {
        hasWriteError = true;
        writeError = err;
        throw err;
      }
    },
    async close(): Promise<{ byteSize: number | null }> {
      if (terminalError) throw terminalError;
      if (settled) return { byteSize: null };
      if (hasWriteError) {
        settle();
        await abortAndRestore();
        throw writeError;
      }
      if (sink.isSettled()) {
        settle();
        if (sink.lane === 'sync') {
          await restorePrevious(dir, fileName, openedCapture);
        }
        terminalError = new OpfsWriteAbortedError(
          `OPFS chunk writer for "${fileName}" was aborted (released) before it could commit; the previous file was kept.`
        );
        throw terminalError;
      }
      try {
        const byteSize = await sink.flushAndSize();
        await sink.close();
        settle();
        return { byteSize };
      } catch (err) {
        settle();
        // Commit outcome is unknown after a flush/close failure; discard what can still be
        // discarded and restore the safety copy so the error answer matches what is on disk.
        try {
          await sink.abort({ force: true });
        } catch {
          // Logged by restore outcome below; the close error stays primary.
        }
        await restorePrevious(dir, fileName, openedCapture);
        throw err;
      }
    },
    async abort(): Promise<void> {
      if (!settle()) return;
      await abortAndRestore();
    },
  };
}

/**
 * Reads a file with its `.previous` safety copy as fallback: the main file wins when it exists
 * and is usable; otherwise a usable `.previous` is returned with `source: 'previous'` so the
 * caller knows it is looking at the older copy and can say so. `isUsable` is the caller's
 * completeness check (parse/header/checksum) — without it, a non-empty main file is trusted and
 * an empty/missing one falls back. If neither copy is usable, the main file (or `.previous` when
 * main is absent) is still returned so the caller can inspect the evidence; `null` means neither
 * file exists.
 */
export async function readOpfsFileBytesWithPreviousFallback(
  dir: OpfsDirectoryHandle,
  fileName: string,
  options?: {
    isUsable?: (bytes: Uint8Array) => boolean;
    onReadError?: (error: unknown) => void;
  }
): Promise<{ bytes: Uint8Array; source: 'main' | 'previous' } | null> {
  const isUsable = options?.isUsable ?? ((bytes: Uint8Array) => bytes.byteLength > 0);
  const main = await readOpfsFileBytes(dir, fileName, options?.onReadError);
  if (main !== null && isUsable(main)) {
    return { bytes: main, source: 'main' };
  }
  const previous = await readOpfsFileBytes(
    dir,
    opfsPreviousFileName(fileName),
    options?.onReadError
  );
  if (previous !== null && isUsable(previous)) {
    return { bytes: previous, source: 'previous' };
  }
  if (main !== null) return { bytes: main, source: 'main' };
  if (previous !== null) return { bytes: previous, source: 'previous' };
  return null;
}

/** Text form of `readOpfsFileBytesWithPreviousFallback`. */
export async function readOpfsFileTextWithPreviousFallback(
  dir: OpfsDirectoryHandle,
  fileName: string,
  options?: {
    isUsable?: (text: string) => boolean;
    onReadError?: (error: unknown) => void;
  }
): Promise<{ text: string; source: 'main' | 'previous' } | null> {
  const result = await readOpfsFileBytesWithPreviousFallback(dir, fileName, {
    onReadError: options?.onReadError,
    isUsable: options?.isUsable
      ? (bytes) =>
          options.isUsable!(
            typeof TextDecoder === 'function'
              ? new TextDecoder('utf-8').decode(bytes)
              : Array.from(bytes, (byte) => String.fromCharCode(byte)).join('')
          )
      : undefined,
  });
  if (!result) return null;
  return { text: await readBlobTextSafe(new Blob([result.bytes as BlobPart])), source: result.source };
}

/**
 * Explicit recovery: copies the `.previous` safety copy back over the main file. Returns false
 * when there is no `.previous` copy to restore. The `.previous` file itself is left in place.
 */
export async function restoreOpfsFileFromPrevious(
  dir: OpfsDirectoryHandle,
  fileName: string
): Promise<boolean> {
  const previous = await readOpfsFileBytes(dir, opfsPreviousFileName(fileName));
  if (previous === null) return false;
  await writeFileToOpfsDir(dir, fileName, previous);
  return true;
}

export async function purgeOpfsTmp(options: { includeActive?: boolean } = {}): Promise<{
  filesRemoved: number;
  bytesFreed: number;
}> {
  const includeActive = Boolean(options.includeActive);
  const tmpDir = await getOpfsSubdir('tmp', false);
  if (!tmpDir) return { filesRemoved: 0, bytesFreed: 0 };

  let filesRemoved = 0;
  let bytesFreed = 0;
  try {
    const entries = await listDirEntries(tmpDir);
    for (const item of entries) {
      if (item.handle.kind === 'directory') continue;
      if (!includeActive && activeTempFiles.has(item.name)) continue;
      try {
        const file = await (item.handle as OpfsFileHandle).getFile();
        bytesFreed += Number(file.size) || 0;
      } catch {
        // Ignore size inspect failure
      }
      if (await removeOpfsEntrySafe(tmpDir, item.name)) {
        filesRemoved++;
      }
    }
  } catch {
    // Non-fatal purge failure
  }
  return { filesRemoved, bytesFreed };
}

export async function sweepOrphanedOpfsTmpOnBoot(): Promise<{
  filesRemoved: number;
  bytesFreed: number;
}> {
  const res = await purgeOpfsTmp({ includeActive: false });
  if (res.filesRemoved > 0) {
    emitOpfsLog({
      level: 'info',
      category: 'storage',
      message: `Corrective action: Boot orphan sweep removed ${res.filesRemoved} stale /tmp OPFS file(s) (${res.bytesFreed} bytes reclaimed)`,
    });
  }
  return res;
}

function buildTempOpfsFileName(prefix: string, extension: string): string {
  const cleanPrefix = (prefix || 'export')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .slice(0, 32);
  const cleanExt = (extension || 'tmp').replace(/[^a-z0-9]/gi, '') || 'tmp';
  return `${cleanPrefix}-${Date.now().toString(36)}-${defaultUniqueToken().slice(0, 8)}.${cleanExt}`;
}

export async function writeTempOpfsFileStreamed<T = void>(
  prefix: string,
  extension: string,
  produceChunks: (
    writeChunk: (chunk: string | Uint8Array | Blob) => Promise<void>
  ) => Promise<T>,
  options?: { keepActiveAfterWrite?: boolean }
): Promise<StreamedOpfsTempFileResult<T> | null> {
  const releaseLease = acquireForegroundTransferLease();
  try {
    const tmpDir = await getOpfsSubdir('tmp', true);
    if (!tmpDir) return null;

    const fileName = buildTempOpfsFileName(prefix, extension);
    markTempOpfsFileActive(fileName);
    let writeSucceeded = false;

    const runAttempt = async (): Promise<StreamedOpfsTempFileResult<T>> => {
      const fh = await tmpDir.getFileHandle(fileName, { create: true });
      const sink = await openOpfsHandleSink(fh);
      let meta!: T;
      let flushedSize: number | null = null;
      await runOpfsHandleBody(sink, async () => {
        meta = await produceChunks(async (chunk) => {
          if (typeof chunk === 'string' && chunk.length === 0) return;
          if (chunk instanceof Uint8Array && chunk.byteLength === 0) return;
          await sink.writeChunk(chunk);
        });
        flushedSize = await sink.flushAndSize();
      });
      const file = await fh.getFile();
      return {
        fileName,
        byteSize: Number(file.size) || flushedSize || 0,
        blob: file,
        meta,
      };
    };

    try {
      let result!: StreamedOpfsTempFileResult<T>;
      let quotaCleanupPending = false;
      await runOpfsWriteWithQuotaRetry(
        async () => {
          try {
            result = await runAttempt();
          } catch (err) {
            if (isOpfsQuotaError(err) && !quotaCleanupPending) {
              quotaCleanupPending = true;
              await removeOpfsEntrySafe(tmpDir, fileName);
            }
            throw err;
          }
        },
        (filesRemoved) =>
          `Corrective action: QuotaExceededError during streamed OPFS export "${fileName}" — purged ${filesRemoved} /tmp file(s) and retrying once`
      );
      writeSucceeded = true;
      return result;
    } finally {
      if (!writeSucceeded) {
        unmarkTempOpfsFileActive(fileName);
        await removeOpfsEntrySafe(tmpDir, fileName);
      } else if (!options?.keepActiveAfterWrite) {
        unmarkTempOpfsFileActive(fileName);
      }
    }
  } finally {
    releaseLease();
  }
}

export async function writeTempOpfsFile(
  prefix: string,
  data: string | Uint8Array | Blob,
  extension = 'tmp',
  options?: { keepActiveAfterWrite?: boolean }
): Promise<{ fileName: string } | null> {
  const releaseLease = acquireForegroundTransferLease();
  try {
    const tmpDir = await getOpfsSubdir('tmp', true);
    if (!tmpDir) return null;
    const fileName = buildTempOpfsFileName(prefix, extension);
    markTempOpfsFileActive(fileName);
    let writeSucceeded = false;
    try {
      await writeFileToOpfsDir(tmpDir, fileName, data);
      writeSucceeded = true;
      return { fileName };
    } finally {
      if (!writeSucceeded || !options?.keepActiveAfterWrite) {
        unmarkTempOpfsFileActive(fileName);
      }
    }
  } finally {
    releaseLease();
  }
}

export async function readTempOpfsFileAsBlob(
  fileName: string,
  onReadError?: (error: unknown) => void
): Promise<Blob | null> {
  const tmpDir = await getOpfsSubdir('tmp', false);
  if (!tmpDir) return null;
  try {
    const fh = await tmpDir.getFileHandle(fileName, { create: false });
    return await fh.getFile();
  } catch (error) {
    onReadError?.(error);
    return null;
  }
}

export async function removeTempOpfsFile(fileName: string): Promise<void> {
  unmarkTempOpfsFileActive(fileName);
  const tmpDir = await getOpfsSubdir('tmp', false);
  if (!tmpDir) return;
  await removeOpfsEntrySafe(tmpDir, fileName);
}
