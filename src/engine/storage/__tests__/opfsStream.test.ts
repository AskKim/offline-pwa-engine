/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Fake-handle tests for the content-agnostic OPFS leaf. Every case drives the real module through
 * `setOpfsRootResolverForTest`, so no browser, no service worker and no real Origin Private File
 * System is involved.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  configureOpfsIdGenerator,
  flushActiveOpfsHandles,
  getActiveOpfsHandleCount,
  getActiveTempFiles,
  getOpfsRoot,
  getOpfsSubdir,
  isOpfsQuotaError,
  isOpfsSupported,
  isTempOpfsFileActive,
  listDirEntries,
  markTempOpfsFileActive,
  openOpfsFileChunkWriter,
  probeOpfsRuntime,
  purgeOpfsTmp,
  readOpfsFileBytes,
  readOpfsFileText,
  readTempOpfsFileAsBlob,
  registerOpfsDiagnosticLogger,
  releaseActiveOpfsHandles,
  removeOpfsEntrySafe,
  removeTempOpfsFile,
  resetOpfsProbesForTests,
  safeAwaitOpfsClose,
  safeAwaitOpfsFlush,
  safeAwaitOpfsGetSize,
  safeAwaitOpfsTruncate,
  setOpfsRootResolverForTest,
  sweepOrphanedOpfsTmpOnBoot,
  trackActiveOpfsHandle,
  unmarkTempOpfsFileActive,
  writeChunksToOpfsDir,
  writeFileToOpfsDir,
  writeTempOpfsFile,
  writeTempOpfsFileStreamed,
  type OpfsDirectoryHandle,
  type OpfsFileHandle,
  type OpfsSyncAccessHandle,
  type OpfsWritableStream,
} from '../opfsStream';

interface FakeFileRecord {
  parts: BlobPart[];
  closes: number;
  aborts: number;
  failNextWrite?: unknown;
}

const makeFakeFileSystem = () => {
  const files = new Map<string, FakeFileRecord>();
  const dirs = new Map<string, OpfsDirectoryHandle>();
  const nextWriteFailure: { value?: unknown } = {};

  const record = (name: string): FakeFileRecord => {
    const existing = files.get(name);
    if (existing) return existing;
    const created: FakeFileRecord = { parts: [], closes: 0, aborts: 0 };
    files.set(name, created);
    return created;
  };

  const fileHandle = (name: string): OpfsFileHandle => {
    const data = record(name);
    return {
      kind: 'file',
      name,
      getFile: async () => new Blob(data.parts),
      // Spec semantics: writes stage into a swap file, close() commits it over the original,
      // abort() discards it and leaves the original untouched.
      createWritable: async (): Promise<OpfsWritableStream> => {
        const staged: BlobPart[] = [];
        return {
          write: async (chunk) => {
            const failure = nextWriteFailure.value ?? data.failNextWrite;
            if (failure) {
              nextWriteFailure.value = undefined;
              data.failNextWrite = undefined;
              throw failure;
            }
            staged.push(chunk as BlobPart);
          },
          flush: async () => undefined,
          close: async () => {
            data.closes += 1;
            data.parts = staged;
          },
          abort: async () => {
            data.aborts += 1;
            staged.length = 0;
          },
        };
      },
    };
  };

  const dir = (name: string): OpfsDirectoryHandle => {
    const handle: OpfsDirectoryHandle = {
      kind: 'directory',
      name,
      getDirectoryHandle: async (child, options) => {
        const existing = dirs.get(child);
        if (existing) return existing;
        if (!options?.create) throw new Error('NotFoundError');
        const created = dir(child);
        dirs.set(child, created);
        return created;
      },
      getFileHandle: async (file, options) => {
        if (!files.has(file) && !options?.create) throw new Error('NotFoundError');
        return fileHandle(file);
      },
      removeEntry: async (entry) => {
        if (files.delete(entry)) return;
        if (dirs.delete(entry)) return;
        throw new Error('NotFoundError');
      },
      entries: () =>
        (async function* iterate() {
          for (const entryName of files.keys()) {
            yield [entryName, fileHandle(entryName)] as [string, OpfsFileHandle];
          }
        })(),
    };
    return handle;
  };

  const root = dir('root');
  return { root, dirs, files, record, fileHandle, nextWriteFailure };
};

const installRoot = () => {
  const fs = makeFakeFileSystem();
  fs.dirs.set('tmp', undefined as unknown as OpfsDirectoryHandle);
  const tmpDir = fs.root.getDirectoryHandle('tmp', { create: true });
  setOpfsRootResolverForTest(async () => fs.root);
  return { ...fs, tmpDir };
};

afterEach(() => {
  setOpfsRootResolverForTest(null);
  resetOpfsProbesForTests();
  vi.unstubAllGlobals();
});

describe('Engine opfsStream handle hygiene', () => {
  it('closes a handle once and treats a repeat close as a no-op', async () => {
    const close = vi.fn(async () => undefined);
    const handle = { write: async () => undefined, close };
    await safeAwaitOpfsClose(handle);
    await safeAwaitOpfsClose(handle);
    await safeAwaitOpfsClose(null);
    await safeAwaitOpfsClose(undefined);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('flushes only handles that publish a flush, and lets a flush failure surface', async () => {
    const flush = vi.fn(async () => undefined);
    await safeAwaitOpfsFlush({ flush });
    await safeAwaitOpfsFlush({});
    await safeAwaitOpfsFlush(null);
    expect(flush).toHaveBeenCalledTimes(1);
    await expect(safeAwaitOpfsFlush({ flush: () => Promise.reject(new Error('closed')) })).rejects.toThrow(
      'closed'
    );
  });

  it('reports a size only when the handle answers with a number', async () => {
    await expect(safeAwaitOpfsGetSize({ getSize: () => 2048 })).resolves.toBe(2048);
    await expect(safeAwaitOpfsGetSize({ getSize: async () => 64 })).resolves.toBe(64);
    await expect(safeAwaitOpfsGetSize({})).resolves.toBe(0);
    await expect(safeAwaitOpfsGetSize(null)).resolves.toBe(0);
  });

  it('truncates through the handle it was given', async () => {
    const truncate = vi.fn((_size: number) => undefined);
    await safeAwaitOpfsTruncate({ truncate }, 0);
    expect(truncate).toHaveBeenCalledWith(0);
    await expect(safeAwaitOpfsTruncate({}, 10)).resolves.toBeUndefined();
    await expect(safeAwaitOpfsTruncate(null, 10)).resolves.toBeUndefined();
  });

  it('tracks active handles, releases them, and stops tracking on demand', async () => {
    const first = { write: async () => undefined, close: vi.fn(async () => undefined) };
    const second = { write: async () => undefined, close: vi.fn(async () => undefined) };
    const untrack = trackActiveOpfsHandle(first);
    trackActiveOpfsHandle(second);
    expect(getActiveOpfsHandleCount()).toBe(2);
    untrack();
    expect(getActiveOpfsHandleCount()).toBe(1);
    await expect(releaseActiveOpfsHandles()).resolves.toBe(1);
    expect(second.close).toHaveBeenCalledTimes(1);
    expect(getActiveOpfsHandleCount()).toBe(0);
  });

  it('counts a flush only for handles that flush cleanly', async () => {
    trackActiveOpfsHandle({ write: async () => undefined, flush: async () => undefined, close: async () => undefined });
    trackActiveOpfsHandle({
      write: async () => undefined,
      flush: async () => {
        throw new Error('already closed');
      },
      close: async () => undefined,
    });
    await expect(flushActiveOpfsHandles()).resolves.toBe(1);
  });
});

describe('Engine opfsStream temp-file registry', () => {
  it('marks, reports and unmarks an active temp file, ignoring empty names', () => {
    markTempOpfsFileActive('export-1.csv');
    markTempOpfsFileActive('');
    expect(isTempOpfsFileActive('export-1.csv')).toBe(true);
    expect(getActiveTempFiles()).toEqual(['export-1.csv']);
    unmarkTempOpfsFileActive('export-1.csv');
    expect(isTempOpfsFileActive('export-1.csv')).toBe(false);
    expect(getActiveTempFiles()).toEqual([]);
  });

  it('recognises the quota errors browsers actually throw', () => {
    expect(isOpfsQuotaError({ name: 'QuotaExceededError' })).toBe(true);
    expect(isOpfsQuotaError({ name: 'NS_ERROR_DOM_QUOTA_REACHED' })).toBe(true);
    expect(isOpfsQuotaError({ code: 22 })).toBe(true);
    expect(isOpfsQuotaError(new Error('The quota has been exceeded'))).toBe(true);
    expect(isOpfsQuotaError(new Error('disk is tired'))).toBe(false);
    expect(isOpfsQuotaError(null)).toBe(false);
  });
});

describe('Engine opfsStream directory access', () => {
  it('probes the resolver instead of the browser', async () => {
    installRoot();
    await expect(probeOpfsRuntime()).resolves.toEqual({ supported: true });
    setOpfsRootResolverForTest(async () => null);
    await expect(probeOpfsRuntime()).resolves.toEqual({ supported: false });
    setOpfsRootResolverForTest(async () => {
      throw new Error('blocked by policy');
    });
    await expect(probeOpfsRuntime()).resolves.toEqual({ supported: false, reason: 'blocked by policy' });
  });

  it('creates a namespace only when asked, and returns null when it is missing', async () => {
    const fs = installRoot();
    expect(await getOpfsSubdir('tmp')).not.toBeNull();
    expect(await getOpfsSubdir('backups', false)).toBeNull();
    expect(await getOpfsSubdir('backups', true)).not.toBeNull();
    expect(fs.dirs.has('backups')).toBe(true);
  });

  it('reads text back and answers null for a missing file', async () => {
    const fs = installRoot();
    await writeFileToOpfsDir(fs.root, 'notes.txt', 'hello opfs');
    await expect(readOpfsFileText(fs.root, 'notes.txt')).resolves.toBe('hello opfs');
    await expect(readOpfsFileText(fs.root, 'absent.txt')).resolves.toBeNull();
  });

  it('lists entries by name without touching a real directory', async () => {
    const fs = installRoot();
    await writeFileToOpfsDir(fs.root, 'a.txt', 'a');
    await writeFileToOpfsDir(fs.root, 'b.txt', 'b');
    const names = (await listDirEntries(fs.root)).map((entry) => entry.name).sort();
    expect(names).toEqual(['a.txt', 'b.txt']);
  });
});

describe('Engine opfsStream temp writes', () => {
  it('streams chunks into a temp file and unmarks it when the caller does not ask to keep it', async () => {
    const fs = installRoot();
    const result = await writeTempOpfsFileStreamed('Export CSV', 'csv', async (write) => {
      await write('id,name\n');
      await write('');
      await write(new Uint8Array([]));
      await write('1,Ada\n');
      return { rows: 1 };
    });
    expect(result).not.toBeNull();
    expect(result?.fileName).toMatch(/^export-csv-[a-z0-9]+-[a-z0-9]+\.csv$/);
    expect(result?.meta).toEqual({ rows: 1 });
    await expect(result?.blob.text()).resolves.toBe('id,name\n1,Ada\n');
    expect(result?.byteSize).toBe(result?.blob.size);
    expect(isTempOpfsFileActive(result?.fileName ?? '')).toBe(false);
    expect(fs.files.has(result?.fileName ?? '')).toBe(true);
  });

  it('keeps the file marked active when the caller still needs it', async () => {
    installRoot();
    const result = await writeTempOpfsFileStreamed('archive', 'zip', async (write) => {
      await write('payload');
    }, { keepActiveAfterWrite: true });
    expect(isTempOpfsFileActive(result?.fileName ?? '')).toBe(true);
    await removeTempOpfsFile(result?.fileName ?? '');
    expect(isTempOpfsFileActive(result?.fileName ?? '')).toBe(false);
  });

  it('removes the partial file and clears the mark when the producer throws', async () => {
    const fs = installRoot();
    await expect(
      writeTempOpfsFileStreamed('broken', 'csv', async (write) => {
        await write('partial');
        throw new Error('producer failed');
      })
    ).rejects.toThrow('producer failed');
    expect(getActiveTempFiles()).toEqual([]);
    expect([...fs.files.keys()]).toEqual([]);
  });

  it('purges /tmp and retries once when a write hits the quota', async () => {
    const fs = installRoot();
    const events: string[] = [];
    registerOpfsDiagnosticLogger((event) => events.push(`${event.level}:${event.message}`));
    fs.nextWriteFailure.value = { name: 'QuotaExceededError' };

    const result = await writeTempOpfsFileStreamed('csv', 'csv', async (write) => {
      await write('retried');
    });

    await expect(result?.blob.text()).resolves.toBe('retried');
    expect(events.some((entry) => entry.includes('Corrective action'))).toBe(true);
  });

  it('writes, reads and removes a whole temp file through the facade helpers', async () => {
    installRoot();
    const written = await writeTempOpfsFile('backup', 'snapshot data', 'json');
    expect(written?.fileName).toMatch(/^backup-[a-z0-9]+-[a-z0-9]+\.json$/);
    const blob = await readTempOpfsFileAsBlob(written?.fileName ?? '');
    await expect(blob?.text()).resolves.toBe('snapshot data');
    await removeTempOpfsFile(written?.fileName ?? '');
    await expect(readTempOpfsFileAsBlob(written?.fileName ?? '')).resolves.toBeNull();
  });
});

describe('Engine opfsStream tmp purge', () => {
  it('skips files that are still active unless the caller insists', async () => {
    const fs = installRoot();
    await writeFileToOpfsDir(fs.root, 'idle.bin', 'idle');
    await writeFileToOpfsDir(fs.root, 'active.bin', 'active!');
    markTempOpfsFileActive('active.bin');

    const conservative = await purgeOpfsTmp();
    expect(conservative.filesRemoved).toBe(1);
    expect(conservative.bytesFreed).toBe(4);
    expect([...fs.files.keys()]).toEqual(['active.bin']);

    const aggressive = await purgeOpfsTmp({ includeActive: true });
    expect(aggressive.filesRemoved).toBe(1);
    expect(aggressive.bytesFreed).toBe(7);
    expect([...fs.files.keys()]).toEqual([]);
  });

  it('reports nothing to purge when there is no tmp namespace', async () => {
    setOpfsRootResolverForTest(async () => makeFakeFileSystem().root);
    await expect(purgeOpfsTmp()).resolves.toEqual({ filesRemoved: 0, bytesFreed: 0 });
    await expect(sweepOrphanedOpfsTmpOnBoot()).resolves.toEqual({ filesRemoved: 0, bytesFreed: 0 });
  });
});

describe('chunk-streamed OPFS writes under quota pressure', () => {
  it('re-runs the producer after purging /tmp when the first chunk write hits the quota', async () => {
    const fs = installRoot();
    const events: string[] = [];
    registerOpfsDiagnosticLogger((event) => events.push(`${event.level}:${event.message}`));
    fs.nextWriteFailure.value = { name: 'QuotaExceededError' };
    const dir = await fs.root.getDirectoryHandle('files', { create: true });
    let runs = 0;

    await writeChunksToOpfsDir(dir, 'streamed.bin', () => {
      runs += 1;
      return ['first', 'second'];
    });

    expect(runs).toBe(2);
    expect(events.some((entry) => entry.includes('QuotaExceededError during streamed OPFS write'))).toBe(
      true
    );
    await expect(readOpfsFileText(dir, 'streamed.bin')).resolves.toBe('firstsecond');
  });
});

describe('whole-file OPFS writes under quota pressure', () => {
  it('purges /tmp, retries once and still lands the file when the quota rejects the first write', async () => {
    const fs = installRoot();
    const events: string[] = [];
    registerOpfsDiagnosticLogger((event) => events.push(`${event.level}:${event.message}`));
    fs.nextWriteFailure.value = { name: 'QuotaExceededError' };
    const dir = await fs.root.getDirectoryHandle('files', { create: true });

    await writeFileToOpfsDir(dir, 'records.bin', new TextEncoder().encode('payload'));

    expect(events.some((entry) => entry.includes('Corrective action'))).toBe(true);
    expect(events.some((entry) => entry.includes('QuotaExceededError during OPFS write'))).toBe(true);
    await expect(readOpfsFileText(dir, 'records.bin')).resolves.toBe('payload');
  });
});

/** A directory whose file handles only expose the Safari-style sync access handle. */
const makeSyncHandleDir = () => {
  const written: Uint8Array[] = [];
  const writes: Array<{ at: number | null; length: number }> = [];
  const truncations: number[] = [];
  let flushes = 0;
  let closes = 0;

  const viewOf = (buffer: ArrayBuffer | ArrayBufferView): Uint8Array => {
    if (buffer instanceof Uint8Array) return new Uint8Array(buffer);
    if (ArrayBuffer.isView(buffer)) {
      return new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
    }
    return new Uint8Array(buffer);
  };

  const syncHandle: OpfsSyncAccessHandle = {
    write: (buffer, options) => {
      const view = viewOf(buffer);
      writes.push({ at: options?.at ?? null, length: view.byteLength });
      written.push(view.slice());
      return view.byteLength;
    },
    flush: () => {
      flushes += 1;
    },
    getSize: () => written.reduce((total, chunk) => total + chunk.byteLength, 0),
    truncate: (newSize) => {
      truncations.push(newSize);
    },
    close: () => {
      closes += 1;
    },
  };

  const fileHandle: OpfsFileHandle = {
    kind: 'file',
    name: 'streamed.bin',
    getFile: async () => new Blob(written as BlobPart[]),
    createSyncAccessHandle: async () => syncHandle,
  };

  const dir: OpfsDirectoryHandle = {
    kind: 'directory',
    name: 'sync',
    getDirectoryHandle: async () => dir,
    getFileHandle: async () => fileHandle,
    removeEntry: async () => undefined,
  };

  return {
    dir,
    written,
    writes,
    truncations,
    get flushes() {
      return flushes;
    },
    get closes() {
      return closes;
    },
  };
};

describe('Engine opfsStream sync access handle writes', () => {
  it('truncates first, writes 256 KiB byte slices at increasing offsets and flushes once', async () => {
    const fake = makeSyncHandleDir();
    const payload = new Uint8Array(600 * 1024);
    for (let i = 0; i < payload.length; i++) payload[i] = i & 0xff;

    await writeFileToOpfsDir(fake.dir, 'streamed.bin', payload);

    expect(fake.truncations).toEqual([0]);
    expect(fake.writes.map((write) => write.at)).toEqual([0, 262_144, 524_288]);
    expect(fake.writes.map((write) => write.length)).toEqual([262_144, 262_144, 90_112]);
    expect(fake.written.reduce((total, chunk) => total + chunk.byteLength, 0)).toBe(payload.byteLength);
    expect(fake.flushes).toBe(1);
    expect(fake.closes).toBe(1);
  });

  it('encodes strings and splits a long one on the 128 Ki characters boundary without breaking a pair', async () => {
    const fake = makeSyncHandleDir();
    const text = `${'a'.repeat(131_071)}😀tail`;

    await writeFileToOpfsDir(fake.dir, 'streamed.bin', text);

    // The 131 072nd slice boundary lands on the emoji's high surrogate, so it moves one code unit
    // later rather than splitting the character into two invalid halves.
    const firstSlice = new TextDecoder().decode(fake.written[0]);
    expect(firstSlice).toHaveLength(131_073);
    expect(firstSlice.endsWith('😀')).toBe(true);
    expect(fake.written).toHaveLength(2);
    expect(new TextDecoder().decode(fake.written[1])).toBe('tail');
  });

  it('reports the flushed byte size from the sync handle when a chunk writer closes', async () => {
    const fake = makeSyncHandleDir();
    const writer = await openOpfsFileChunkWriter(fake.dir, 'streamed.bin');

    await writer.write('alpha');
    await writer.write(new Uint8Array([1, 2, 3]));
    await expect(writer.close()).resolves.toEqual({ byteSize: 8 });
    await expect(writer.close()).resolves.toEqual({ byteSize: null });
    await expect(writer.write('late')).rejects.toThrow('OPFS chunk writer is already closed.');
    await expect(writer.abort()).resolves.toBeUndefined();
    expect(fake.closes).toBe(1);
  });

  it('aborts a sync writer by closing the handle without flushing', async () => {
    const fake = makeSyncHandleDir();
    const writer = await openOpfsFileChunkWriter(fake.dir, 'streamed.bin');
    await writer.write('partial');
    await writer.abort();
    expect(fake.closes).toBe(1);
    expect(fake.flushes).toBe(0);
    await expect(writer.close()).resolves.toEqual({ byteSize: null });
  });
});

describe('Engine opfsStream chunk boundaries on a writable stream', () => {
  it('splits a long string, a big byte array and passes a blob straight through', async () => {
    const fs = installRoot();
    fs.files.set('wide.txt', { parts: [], closes: 0, aborts: 0 });

    const longText = 'x'.repeat(300_000);
    await writeFileToOpfsDir(fs.root, 'wide.txt', longText);
    const textParts = fs.files.get('wide.txt')?.parts ?? [];
    expect(textParts.map((part) => (typeof part === 'string' ? part.length : 0))).toEqual([
      131_072, 131_072, 37_856,
    ]);
    await expect(readOpfsFileText(fs.root, 'wide.txt')).resolves.toBe(longText);

    fs.files.set('wide.bin', { parts: [], closes: 0, aborts: 0 });
    const bytes = new Uint8Array(600 * 1024);
    await writeFileToOpfsDir(fs.root, 'wide.bin', bytes);
    const byteParts = (fs.files.get('wide.bin')?.parts ?? []) as Uint8Array[];
    expect(byteParts.map((part) => part.byteLength)).toEqual([262_144, 262_144, 90_112]);

    fs.files.set('copy.txt', { parts: [], closes: 0, aborts: 0 });
    await writeFileToOpfsDir(fs.root, 'copy.txt', new Blob(['blob payload']));
    await expect(readOpfsFileText(fs.root, 'copy.txt')).resolves.toBe('blob payload');
  });

  it('writes exact bytes when the stream ignores a view offset and writes its whole backing buffer', async () => {
    // Safari 26 (WebKit bug 302733): a TypedArray view's writes the whole backing ArrayBuffer
    // from offset 0. A 508 KiB image is split into chunks, so the second chunk is a view into
    // the same buffer; without an exact-size copy the file lands about twice its size.
    const payload = new Uint8Array(508 * 1024);
    for (let i = 0; i < payload.length; i += 1) payload[i] = (i * 31 + 7) & 0xff;
    const parts: Uint8Array[] = [];
    const webKitBugStream: OpfsWritableStream = {
      write: async (chunk) => {
        if (!(chunk instanceof Uint8Array)) {
          parts.push(new TextEncoder().encode(String(chunk)));
          return;
        }
        // The bug: a view over a larger backing buffer writes the whole backing buffer.
        if (chunk.byteOffset !== 0 || chunk.buffer.byteLength !== chunk.byteLength) {
          parts.push(new Uint8Array(chunk.buffer));
          return;
        }
        parts.push(new Uint8Array(chunk));
      },
      close: async () => undefined,
      abort: async () => undefined,
    };
    const fileHandle: OpfsFileHandle = {
      kind: 'file',
      name: 'database.sqlite',
      getFile: async () => new Blob(parts as BlobPart[]),
      createWritable: async () => webKitBugStream,
    };
    const dir: OpfsDirectoryHandle = {
      kind: 'directory',
      name: 'db',
      getDirectoryHandle: async () => dir,
      getFileHandle: async () => fileHandle,
      removeEntry: async () => undefined,
    };

    await writeFileToOpfsDir(dir, 'database.sqlite', payload);

    const written = await readOpfsFileBytes(dir, 'database.sqlite');
    expect(written?.byteLength).toBe(payload.byteLength);
    expect(written).toEqual(payload);
  });

  it('aborts the writable and surfaces a non-quota write failure without retrying', async () => {
    const fs = installRoot();
    const events: string[] = [];
    registerOpfsDiagnosticLogger((event) => events.push(`${event.level}:${event.message}`));
    fs.nextWriteFailure.value = new Error('disk on fire');
    const dir = await fs.root.getDirectoryHandle('files', { create: true });

    await expect(writeFileToOpfsDir(dir, 'records.bin', 'payload')).rejects.toThrow('disk on fire');

    expect(events.some((entry) => entry.includes('Corrective action'))).toBe(false);
    // Abort, never close: closing would commit the partial swap over the last good file.
    expect(fs.files.get('records.bin')?.closes).toBe(0);
    expect(fs.files.get('records.bin')?.aborts).toBe(1);
  });

  it('refuses a file handle with neither writable factory and reports the factory failure', async () => {
    const unusable: OpfsFileHandle = {
      kind: 'file',
      name: 'odd.bin',
      getFile: async () => new Blob([]),
    };
    const dir: OpfsDirectoryHandle = {
      kind: 'directory',
      getDirectoryHandle: async () => dir,
      getFileHandle: async () => unusable,
      removeEntry: async () => undefined,
    };

    await expect(writeFileToOpfsDir(dir, 'odd.bin', 'data')).rejects.toThrow(
      'OPFS file handle supports neither createWritable nor createSyncAccessHandle.'
    );

    const events: string[] = [];
    registerOpfsDiagnosticLogger((event) => events.push(`${event.level}:${event.message}`));
    const refusing: OpfsFileHandle = {
      kind: 'file',
      name: 'locked.bin',
      getFile: async () => new Blob([]),
      createWritable: async () => {
        throw new Error('write lock held elsewhere');
      },
    };
    const lockedDir: OpfsDirectoryHandle = {
      kind: 'directory',
      getDirectoryHandle: async () => lockedDir,
      getFileHandle: async () => refusing,
      removeEntry: async () => undefined,
    };

    await expect(writeFileToOpfsDir(lockedDir, 'locked.bin', 'data')).rejects.toThrow(
      'write lock held elsewhere'
    );
    expect(events.some((entry) => entry.startsWith('error:Failed to create OPFS writable stream'))).toBe(
      true
    );
    expect(events.some((entry) => entry.includes('falling back'))).toBe(false);
  });

  it('skips empty chunks, accepts an async source, and propagates a failing source', async () => {
    const fs = installRoot();
    const dir = await fs.root.getDirectoryHandle('files', { create: true });

    await writeChunksToOpfsDir(dir, 'async.txt', async function* produce() {
      yield '';
      yield new Uint8Array(0);
      yield 'async ';
      yield 'chunks';
    });
    await expect(readOpfsFileText(dir, 'async.txt')).resolves.toBe('async chunks');

    await writeChunksToOpfsDir(dir, 'empty.txt', () => []);
    await expect(readOpfsFileText(dir, 'empty.txt')).resolves.toBe('');

    fs.files.set('broken.txt', { parts: [], closes: 0, aborts: 0 });
    await expect(
      writeChunksToOpfsDir(dir, 'broken.txt', function* produce() {
        yield 'first';
        throw new Error('source failed');
      })
    ).rejects.toThrow('source failed');
    expect(fs.files.get('broken.txt')?.closes).toBe(0);
    expect(fs.files.get('broken.txt')?.aborts).toBe(1);
    expect(fs.files.get('broken.txt')?.parts).toEqual([]);
  });
});

describe('Engine opfsStream reads, removal and ids', () => {
  it('reads bytes back, reports read failures through the callback and removes only what exists', async () => {
    const fs = installRoot();
    await writeFileToOpfsDir(fs.root, 'bytes.bin', new Uint8Array([9, 8, 7]));

    const bytes = await readOpfsFileBytes(fs.root, 'bytes.bin');
    expect([...(bytes ?? [])]).toEqual([9, 8, 7]);

    const readErrors: unknown[] = [];
    await expect(readOpfsFileBytes(fs.root, 'absent.bin', (error) => readErrors.push(error))).resolves.toBeNull();
    await expect(readOpfsFileText(fs.root, 'absent.txt', (error) => readErrors.push(error))).resolves.toBeNull();
    expect(readErrors).toHaveLength(2);

    await expect(removeOpfsEntrySafe(fs.root, 'bytes.bin')).resolves.toBe(true);
    await expect(removeOpfsEntrySafe(fs.root, 'bytes.bin')).resolves.toBe(false);

    const tempErrors: unknown[] = [];
    await expect(readTempOpfsFileAsBlob('never-written.csv', (error) => tempErrors.push(error))).resolves.toBeNull();
    expect(tempErrors).toHaveLength(1);
    await expect(removeTempOpfsFile('never-written.csv')).resolves.toBeUndefined();
  });

  it('lists a directory that only publishes values(), skipping handles with no name', async () => {
    const fileHandle = (name: string): OpfsFileHandle => ({
      kind: 'file',
      name,
      getFile: async () => new Blob([]),
    });
    const dir: OpfsDirectoryHandle = {
      kind: 'directory',
      getDirectoryHandle: async () => dir,
      getFileHandle: async (name) => fileHandle(name),
      removeEntry: async () => undefined,
      values: () =>
        (async function* iterate() {
          yield fileHandle('alpha.txt');
          yield { kind: 'file', getFile: async () => new Blob([]) } as unknown as OpfsFileHandle;
          yield fileHandle('beta.txt');
        })(),
    };

    const listed = await listDirEntries(dir);
    expect(listed.map((entry) => entry.name)).toEqual(['alpha.txt', 'beta.txt']);
  });

  it('sanitises the temp file name, honours a custom id, and falls back when the id generator throws', async () => {
    const fs = installRoot();
    configureOpfsIdGenerator(() => 'AbCdEfGh');
    const named = await writeTempOpfsFile('My Export File!!', 'x', 'CSV', { keepActiveAfterWrite: true });
    expect(named?.fileName).toMatch(/^my-export-file-+-[a-z0-9]+-abcdefgh\.csv$/i);
    expect(isTempOpfsFileActive(named?.fileName ?? '')).toBe(true);
    await removeTempOpfsFile(named?.fileName ?? '');

    configureOpfsIdGenerator(() => {
      throw new Error('no ids left');
    });
    const fallback = await writeTempOpfsFile('', 'y');
    expect(fallback?.fileName).toMatch(/^export-[a-z0-9]+-[a-z0-9]+\.tmp$/);
    expect(fs.files.has(fallback?.fileName ?? '')).toBe(true);
  });

  it('gives two temp files distinct names in the same millisecond without randomUUID', async () => {
    installRoot();
    configureOpfsIdGenerator(null);
    let tick = 0;
    vi.stubGlobal('crypto', {
      getRandomValues: (bytes: Uint8Array) => {
        for (let i = 0; i < bytes.length; i += 1) {
          tick = (tick + 17) & 0xff;
          bytes[i] = tick;
        }
        return bytes;
      },
    });
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);

    const first = await writeTempOpfsFile('export', 'data', 'csv');
    const second = await writeTempOpfsFile('export', 'data', 'csv');
    now.mockRestore();

    expect(first?.fileName).toMatch(/^export-[a-z0-9]+-[a-z0-9]{8}\.csv$/);
    expect(first?.fileName).not.toBe(second?.fileName);
  });

  it('answers null when the tmp namespace cannot be created', async () => {
    setOpfsRootResolverForTest(async () => ({
      kind: 'directory',
      getDirectoryHandle: async () => {
        throw new Error('namespace refused');
      },
      getFileHandle: async () => {
        throw new Error('no files');
      },
      removeEntry: async () => undefined,
    }));

    await expect(writeTempOpfsFileStreamed('csv', 'csv', async () => undefined)).resolves.toBeNull();
    await expect(writeTempOpfsFile('csv', 'data')).resolves.toBeNull();
    await expect(readTempOpfsFileAsBlob('anything.csv')).resolves.toBeNull();
    await expect(getOpfsSubdir('backups')).resolves.toBeNull();
  });

  it('reports a rejected root resolver and stays answerable', async () => {
    const events: string[] = [];
    registerOpfsDiagnosticLogger((event) => events.push(`${event.level}:${event.message}`));
    setOpfsRootResolverForTest(async () => {
      throw new Error('resolver blocked');
    });

    await expect(getOpfsRoot()).resolves.toBeNull();
    expect(events.some((entry) => entry.startsWith('warn:OPFS root resolver rejected'))).toBe(true);
  });
});

describe('Engine opfsStream runtime probing without a test resolver', () => {
  it('reports unsupported when the browser publishes no storage manager', async () => {
    vi.stubGlobal('navigator', {});
    expect(isOpfsSupported()).toBe(false);
    await expect(probeOpfsRuntime()).resolves.toEqual({
      supported: false,
      reason: 'navigator.storage.getDirectory is unavailable',
    });
    await expect(getOpfsRoot()).resolves.toBeNull();
  });

  it('reports unsupported when the storage manager has no getDirectory', async () => {
    vi.stubGlobal('navigator', { storage: {} });
    expect(isOpfsSupported()).toBe(false);
    await expect(probeOpfsRuntime()).resolves.toEqual({
      supported: false,
      reason: 'navigator.storage.getDirectory is unavailable',
    });
  });

  it('blocks a manager whose root is null and remembers the refusal', async () => {
    const storage = {
      getDirectory: vi.fn<() => Promise<unknown>>(async () => null),
    };
    vi.stubGlobal('navigator', { storage });

    await expect(probeOpfsRuntime()).resolves.toEqual({
      supported: false,
      reason: 'OPFS root directory returned null',
    });
    expect(isOpfsSupported()).toBe(false);
    await expect(getOpfsRoot()).resolves.toBeNull();
    expect(storage.getDirectory).toHaveBeenCalledTimes(1);

    storage.getDirectory.mockImplementation(async () => ({ kind: 'directory' }) as unknown as FileSystemDirectoryHandle);
    await expect(getOpfsRoot()).resolves.toBeNull();
    expect(storage.getDirectory).toHaveBeenCalledTimes(1);
  });

  it('reports the manager error and blocks it after a rejected root', async () => {
    const storage = {
      getDirectory: vi.fn(async () => {
        throw new Error('permission denied');
      }),
    };
    vi.stubGlobal('navigator', { storage });

    await expect(probeOpfsRuntime()).resolves.toEqual({
      supported: false,
      reason: 'permission denied',
    });
    // The probe's refusal is remembered: the next root request never touches the manager again.
    await expect(getOpfsRoot()).resolves.toBeNull();
    expect(storage.getDirectory).toHaveBeenCalledTimes(1);
  });
});

describe('Engine opfsStream tmp purge edge arms', () => {
  it('skips directories, ignores an unreadable size, and survives a listing failure', async () => {
    const dirWithEntries: OpfsDirectoryHandle = {
      kind: 'directory',
      getDirectoryHandle: async () => dirWithEntries,
      getFileHandle: async () => {
        throw new Error('NotFoundError');
      },
      removeEntry: async () => undefined,
      entries: () =>
        (async function* iterate() {
          yield ['nested', { kind: 'directory', name: 'nested' } as OpfsDirectoryHandle];
          yield [
            'ghost.bin',
            {
              kind: 'file',
              name: 'ghost.bin',
              getFile: async () => {
                throw new Error('unreadable');
              },
            } as OpfsFileHandle,
          ];
          yield ['real.bin', { kind: 'file', name: 'real.bin', getFile: async () => new Blob(['abcd']) } as OpfsFileHandle];
        })(),
    };

    setOpfsRootResolverForTest(async () => ({
      kind: 'directory',
      getDirectoryHandle: async (name) => (name === 'tmp' ? dirWithEntries : dirWithEntries),
      getFileHandle: async () => {
        throw new Error('NotFoundError');
      },
      removeEntry: async () => undefined,
    }));

    await expect(purgeOpfsTmp()).resolves.toEqual({ filesRemoved: 2, bytesFreed: 4 });

    const failing: OpfsDirectoryHandle = {
      kind: 'directory',
      getDirectoryHandle: async () => failing,
      getFileHandle: async () => {
        throw new Error('NotFoundError');
      },
      removeEntry: async () => undefined,
      entries: () => {
        throw new Error('listing exploded');
      },
    };
    setOpfsRootResolverForTest(async () => ({
      kind: 'directory',
      getDirectoryHandle: async () => failing,
      getFileHandle: async () => {
        throw new Error('NotFoundError');
      },
      removeEntry: async () => undefined,
    }));

    await expect(purgeOpfsTmp()).resolves.toEqual({ filesRemoved: 0, bytesFreed: 0 });
  });
});
