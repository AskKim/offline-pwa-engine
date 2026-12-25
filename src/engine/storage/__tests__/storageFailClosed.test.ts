/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Fail-closed storage semantics: a failed OPFS write must never commit over the last good file,
 * a cross-tab lock must never degrade to an unlocked run by default, and a follower tab's saves
 * must refuse loudly instead of resolving while dropping the data.
 *
 * The OPFS fakes follow the platform spec: `createWritable()` stages into a swap file, `close()`
 * commits the swap over the original, and `abort()` discards it. The sync-access-handle lane
 * writes in place (truncate first), so it needs the `.previous` safety copy to undo a failure.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { abortPendingWebLocks } from '../browserProbes';
import { MemoryStorageAdapter, OpfsStorageAdapter } from '../browserStorageAdapters';
import {
  acquireWriterLease,
  CrossTabLockError,
  DEFAULT_CROSS_TAB_LOCK_TIMEOUT_MS,
  withCrossTabLock,
  type WriterLease,
} from '../crossTabSync';
import {
  openOpfsFileChunkWriter,
  OpfsWriteAbortedError,
  readOpfsFileBytesWithPreviousFallback,
  readOpfsFileText,
  readOpfsFileTextWithPreviousFallback,
  restoreOpfsFileFromPrevious,
  releaseActiveOpfsHandles,
  resetOpfsProbesForTests,
  setOpfsRootResolverForTest,
  trackActiveOpfsHandle,
  writeChunksToOpfsDir,
  writeFileToOpfsDir,
  type OpfsDirectoryHandle,
  type OpfsFileHandle,
} from '../opfsStream';
import { FollowerStorageAdapter } from '../resilientStorageAdapter';
import {
  notifyPageHide,
  resetBackgroundFreezeCoordinatorForTests,
} from '../lifecycleCoordinator';
import { clearStorageWarning } from '../storageWatch';
import {
  FollowerReadOnlyError,
  StorageBatchUnsupportedError,
  type IStorageAdapter,
} from '../storageAdapter.interface';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

interface FakeOpfs {
  dir: OpfsDirectoryHandle;
  files: Map<string, Uint8Array>;
  closes: Map<string, number>;
  aborts: Map<string, number>;
  failWrites: unknown[];
  failCloses: unknown[];
  seed(name: string, text: string): void;
  text(name: string): string | null;
}

function chunkBytes(chunk: string | Uint8Array | ArrayBuffer | Blob): Promise<Uint8Array> {
  if (typeof chunk === 'string') return Promise.resolve(encoder.encode(chunk));
  if (chunk instanceof Uint8Array) return Promise.resolve(new Uint8Array(chunk));
  if (chunk instanceof ArrayBuffer) return Promise.resolve(new Uint8Array(chunk));
  return chunk.arrayBuffer().then((buf) => new Uint8Array(buf));
}

function joinBytes(parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.byteLength, 0);
  const joined = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    joined.set(part, offset);
    offset += part.byteLength;
  }
  return joined;
}

/** Spec-semantics OPFS directory. `lane` picks which write API its file handles expose. */
function makeFakeOpfs(lane: 'writable' | 'sync'): FakeOpfs {
  const files = new Map<string, Uint8Array>();
  const closes = new Map<string, number>();
  const aborts = new Map<string, number>();
  const failWrites: unknown[] = [];
  const failCloses: unknown[] = [];
  const bump = (map: Map<string, number>, name: string) => map.set(name, (map.get(name) ?? 0) + 1);

  const fileHandle = (name: string): OpfsFileHandle => {
    const handle: OpfsFileHandle = {
      kind: 'file',
      name,
      getFile: async () => new Blob([files.get(name) ?? new Uint8Array()] as BlobPart[]),
    };
    if (lane === 'writable') {
      handle.createWritable = async () => {
        const staged: Uint8Array[] = [];
        let settled = false;
        return {
          write: async (chunk) => {
            if (settled) throw new Error('writable already settled');
            if (failWrites.length > 0) throw failWrites.shift();
            staged.push(await chunkBytes(chunk));
          },
          flush: async () => undefined,
          close: async () => {
            if (settled) throw new Error('writable already settled');
            settled = true;
            bump(closes, name);
            if (failCloses.length > 0) throw failCloses.shift();
            files.set(name, joinBytes(staged));
          },
          abort: async () => {
            if (settled) throw new Error('writable already settled');
            settled = true;
            bump(aborts, name);
            staged.length = 0;
          },
        };
      };
    } else {
      handle.createSyncAccessHandle = async () => {
        let settled = false;
        return {
          write: (buffer, options) => {
            if (settled) throw new Error('sync handle already closed');
            if (failWrites.length > 0) throw failWrites.shift();
            const view =
              buffer instanceof Uint8Array
                ? buffer
                : ArrayBuffer.isView(buffer)
                  ? new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength)
                  : new Uint8Array(buffer);
            const at = options?.at ?? 0;
            const current = files.get(name) ?? new Uint8Array();
            const next = new Uint8Array(Math.max(current.byteLength, at + view.byteLength));
            next.set(current);
            next.set(view, at);
            files.set(name, next);
            return view.byteLength;
          },
          flush: async () => undefined,
          getSize: () => (files.get(name) ?? new Uint8Array()).byteLength,
          truncate: (size) => {
            const current = files.get(name) ?? new Uint8Array();
            const next = new Uint8Array(size);
            next.set(current.subarray(0, Math.min(size, current.byteLength)));
            files.set(name, next);
          },
          close: async () => {
            settled = true;
            bump(closes, name);
            if (failCloses.length > 0) throw failCloses.shift();
          },
        };
      };
    }
    return handle;
  };

  const dir: OpfsDirectoryHandle = {
    kind: 'directory',
    name: 'fake',
    getDirectoryHandle: async (_child, options) => {
      if (!options?.create) throw new Error('NotFoundError');
      return dir;
    },
    getFileHandle: async (name, options) => {
      if (!files.has(name)) {
        if (!options?.create) throw new Error('NotFoundError');
        files.set(name, new Uint8Array());
      }
      return fileHandle(name);
    },
    removeEntry: async (name) => {
      if (!files.delete(name)) throw new Error('NotFoundError');
    },
    entries: () =>
      (async function* iterate() {
        for (const name of files.keys()) {
          yield [name, fileHandle(name)] as [string, OpfsFileHandle];
        }
      })(),
  };

  return {
    dir,
    files,
    closes,
    aborts,
    failWrites,
    failCloses,
    seed: (name, text) => files.set(name, encoder.encode(text)),
    text: (name) => {
      const bytes = files.get(name);
      return bytes === undefined ? null : decoder.decode(bytes);
    },
  };
}

const quotaError = (): Error => {
  const error = new Error('quota full');
  error.name = 'QuotaExceededError';
  return error;
};

afterEach(() => {
  resetBackgroundFreezeCoordinatorForTests();
  setOpfsRootResolverForTest(null);
  resetOpfsProbesForTests();
  clearStorageWarning();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('OPFS abort-on-error (createWritable lane)', () => {
  it('aborts instead of closing when a whole-file write fails, keeping the last good file', async () => {
    const fake = makeFakeOpfs('writable');
    fake.seed('records.bin', 'GOOD');
    fake.failWrites.push(new Error('disk on fire'));

    await expect(writeFileToOpfsDir(fake.dir, 'records.bin', 'NEW-DATA')).rejects.toThrow(
      'disk on fire'
    );

    expect(fake.text('records.bin')).toBe('GOOD');
    expect(fake.aborts.get('records.bin')).toBe(1);
    expect(fake.closes.get('records.bin') ?? 0).toBe(0);
  });

  it('aborts the quota-failed attempt, then commits the retry', async () => {
    const fake = makeFakeOpfs('writable');
    setOpfsRootResolverForTest(async () => fake.dir);
    fake.seed('records.bin', 'GOOD');
    fake.failWrites.push(quotaError());

    await writeFileToOpfsDir(fake.dir, 'records.bin', 'NEW');

    expect(fake.text('records.bin')).toBe('NEW');
    expect(fake.aborts.get('records.bin')).toBe(1);
    expect(fake.closes.get('records.bin')).toBe(1);
  });

  it('aborts when the chunk producer throws mid-stream', async () => {
    const fake = makeFakeOpfs('writable');
    fake.seed('stream.bin', 'GOOD');

    await expect(
      writeChunksToOpfsDir(fake.dir, 'stream.bin', function* produce() {
        yield 'PART';
        throw new Error('producer failed');
      })
    ).rejects.toThrow('producer failed');

    expect(fake.text('stream.bin')).toBe('GOOD');
    expect(fake.aborts.get('stream.bin')).toBe(1);
    expect(fake.closes.get('stream.bin') ?? 0).toBe(0);
  });

  it('chunk-writer abort() discards the staged swap instead of committing it', async () => {
    const fake = makeFakeOpfs('writable');
    fake.seed('stream.bin', 'GOOD');
    const writer = await openOpfsFileChunkWriter(fake.dir, 'stream.bin');
    await writer.write('PART');
    await writer.abort();

    expect(fake.text('stream.bin')).toBe('GOOD');
    expect(fake.aborts.get('stream.bin')).toBe(1);
    expect(fake.closes.get('stream.bin') ?? 0).toBe(0);
    await expect(writer.write('late')).rejects.toThrow('already closed');
  });

  it('releasing active handles aborts a writable instead of committing its partial swap', async () => {
    const fake = makeFakeOpfs('writable');
    fake.seed('stream.bin', 'GOOD');
    const writer = await openOpfsFileChunkWriter(fake.dir, 'stream.bin');
    await writer.write('PART');

    await releaseActiveOpfsHandles();

    expect(fake.text('stream.bin')).toBe('GOOD');
    expect(fake.aborts.get('stream.bin')).toBe(1);
    expect(fake.closes.get('stream.bin') ?? 0).toBe(0);
    // The writer must not report success for a write that was discarded under it.
    await expect(writer.close()).rejects.toThrow(/abort/i);
  });

  it('trackActiveOpfsHandle with the writable kind releases by aborting', async () => {
    const abort = vi.fn(async () => undefined);
    const close = vi.fn(async () => undefined);
    trackActiveOpfsHandle({ write: async () => undefined, close, abort }, 'writable');

    await releaseActiveOpfsHandles();

    expect(abort).toHaveBeenCalledTimes(1);
    expect(close).not.toHaveBeenCalled();
  });

  it('keepPrevious on the writable lane leaves a .previous copy of the last good file', async () => {
    const fake = makeFakeOpfs('writable');
    fake.seed('records.bin', 'GOOD');

    await writeFileToOpfsDir(fake.dir, 'records.bin', 'NEW', { keepPrevious: true });

    expect(fake.text('records.bin')).toBe('NEW');
    expect(fake.text('records.bin.previous')).toBe('GOOD');
  });
});

describe('OPFS abort-on-error (sync-access-handle lane)', () => {
  it('keepPrevious restores the last good file when a chunk producer throws', async () => {
    const fake = makeFakeOpfs('sync');
    fake.seed('stream.bin', 'GOOD');

    await expect(
      writeChunksToOpfsDir(
        fake.dir,
        'stream.bin',
        function* produce() {
          yield 'PART';
          throw new Error('producer failed');
        },
        { keepPrevious: true }
      )
    ).rejects.toThrow('producer failed');

    expect(fake.text('stream.bin')).toBe('GOOD');
    expect(fake.text('stream.bin.previous')).toBe('GOOD');
  });

  it('chunk-writer abort() with keepPrevious restores the last good file', async () => {
    const fake = makeFakeOpfs('sync');
    fake.seed('stream.bin', 'GOOD');
    const writer = await openOpfsFileChunkWriter(fake.dir, 'stream.bin', { keepPrevious: true });
    await writer.write('PART');
    await writer.abort();

    expect(fake.text('stream.bin')).toBe('GOOD');
    expect(fake.text('stream.bin.previous')).toBe('GOOD');
  });

  it('keepPrevious removes a brand-new partial file instead of leaving it masquerading', async () => {
    const fake = makeFakeOpfs('sync');
    const writer = await openOpfsFileChunkWriter(fake.dir, 'new.bin', { keepPrevious: true });
    await writer.write('PART');
    await writer.abort();

    expect(fake.text('new.bin')).toBeNull();
  });

  it('a failed close on the sync lane restores the last good file and rethrows', async () => {
    const fake = makeFakeOpfs('sync');
    fake.seed('records.bin', 'GOOD');
    const writer = await openOpfsFileChunkWriter(fake.dir, 'records.bin', { keepPrevious: true });
    await writer.write('NEW');
    fake.failCloses.push(new Error('close exploded'));
    await expect(writer.close()).rejects.toThrow('close exploded');
    expect(fake.text('records.bin')).toBe('GOOD');
  });
});

describe('OpfsStorageAdapter.setItem abort-on-error', () => {
  it('keeps the last good value when a write fails, and aborts rather than closes', async () => {
    const fake = makeFakeOpfs('writable');
    vi.stubGlobal('navigator', {
      storage: { getDirectory: async () => fake.dir },
    });
    const adapter = new OpfsStorageAdapter({ namespace: 'kv' });
    await adapter.initialize();
    await adapter.setItem('key', 'GOOD');
    expect(await adapter.getItem('key')).toBe('GOOD');

    const closesBefore = [...fake.closes.values()].reduce((a, b) => a + b, 0);
    fake.failWrites.push(new Error('disk on fire'));
    await expect(adapter.setItem('key', 'NEW-DATA')).rejects.toThrow('disk on fire');

    expect(await adapter.getItem('key')).toBe('GOOD');
    const closesAfter = [...fake.closes.values()].reduce((a, b) => a + b, 0);
    const aborts = [...fake.aborts.values()].reduce((a, b) => a + b, 0);
    expect(closesAfter).toBe(closesBefore);
    expect(aborts).toBe(1);
  });
});

type LockCallback = (lock: { name: string } | null) => Promise<unknown>;
type LockRequestFn = (
  name: string,
  options: { mode?: string; ifAvailable?: boolean; signal?: AbortSignal },
  callback: LockCallback
) => Promise<unknown>;

const stubLocks = (request: LockRequestFn) => {
  vi.stubGlobal('navigator', { locks: { request } });
};

describe('cross-tab lock fails closed', () => {
  it('rejects with a typed error on timeout and never runs the task unlocked', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const seenOptions: Array<{ mode?: string }> = [];
    stubLocks((_name, options) => {
      seenOptions.push(options);
      return new Promise(() => undefined);
    });
    const task = vi.fn(async () => 'ran');

    const pending = withCrossTabLock('db-write', task, { timeoutMs: 30 });
    await expect(pending).rejects.toMatchObject({
      name: 'CrossTabLockError',
      reason: 'timeout',
      lockName: 'db-write',
    });
    expect(task).not.toHaveBeenCalled();
    expect(seenOptions[0]?.mode).toBe('exclusive');
    expect(DEFAULT_CROSS_TAB_LOCK_TIMEOUT_MS).toBe(30_000);
    expect(console.warn).toHaveBeenCalled();
  });

  it('queues longer than the old 5s before failing closed by default', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    stubLocks(() => new Promise(() => undefined));
    const task = vi.fn(async () => 'ran');

    const pending = withCrossTabLock('db-write-default', task);
    const assertion = expect(pending).rejects.toMatchObject({
      name: 'CrossTabLockError',
      reason: 'timeout',
    });
    await vi.advanceTimersByTimeAsync(5000);
    expect(task).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(25_000);
    await assertion;
    expect(task).not.toHaveBeenCalled();
  });

  it('rejects instead of running unlocked when pending locks are aborted (tab hidden)', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    stubLocks(() => new Promise(() => undefined));
    const task = vi.fn(async () => 'ran');

    const pending = withCrossTabLock('db-write-hide', task, { timeoutMs: 60_000 });
    // Let the request register its abort hook.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(abortPendingWebLocks()).toBe(1);

    await expect(pending).rejects.toMatchObject({
      name: 'CrossTabLockError',
      reason: 'aborted',
    });
    expect(task).not.toHaveBeenCalled();
  });

  it('rejects instead of running unlocked when the lock request itself fails', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    stubLocks(async () => {
      throw new Error('lock denied');
    });
    const task = vi.fn(async () => 'ran');

    await expect(withCrossTabLock('db-write-denied', task)).rejects.toMatchObject({
      name: 'CrossTabLockError',
      reason: 'request-failed',
    });
    expect(task).not.toHaveBeenCalled();
  });

  it('rejects instead of running unlocked when the lock request throws synchronously', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    stubLocks((() => {
      throw new Error('sync lock failure');
    }) as LockRequestFn);
    const task = vi.fn(async () => 'ran');

    await expect(withCrossTabLock('db-write-sync-denied', task)).rejects.toMatchObject({
      name: 'CrossTabLockError',
      reason: 'request-failed',
    });
    expect(task).not.toHaveBeenCalled();
  });

  it('runs unlocked only when the caller explicitly opts in, and exactly once', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    let lateCallback: LockCallback | null = null;
    stubLocks((_name, _options, callback) => {
      lateCallback = callback;
      return new Promise(() => undefined);
    });
    const task = vi.fn(async () => 'fallback-ran');

    await expect(
      withCrossTabLock('read-only-task', task, { timeoutMs: 20, allowUnlockedFallback: true })
    ).resolves.toBe('fallback-ran');
    expect(task).toHaveBeenCalledTimes(1);

    // The lock arriving late must not run the task a second time.
    await lateCallback?.({ name: 'read-only-task' });
    expect(task).toHaveBeenCalledTimes(1);
  });

  it('without Web Locks it runs on the documented single-tab path, unless locks are required', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.stubGlobal('navigator', {});
    await expect(withCrossTabLock('no-locks', async () => 'plain')).resolves.toBe('plain');

    const task = vi.fn(async () => 'ran');
    await expect(
      withCrossTabLock('no-locks-required', task, { requireWebLocks: true })
    ).rejects.toMatchObject({ name: 'CrossTabLockError', reason: 'unavailable' });
    expect(task).not.toHaveBeenCalled();
  });

  it('a rejecting writer-lease request makes the tab a follower, never a second writer', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    stubLocks(async () => {
      throw new DOMException('Blocked', 'SecurityError');
    });
    const lease = await acquireWriterLease({ lockName: 'lease-denied' });
    expect(lease.isFollower()).toBe(true);
    expect(lease.isWriter()).toBe(false);
    lease.release();
  });
});

const followerLease = (): WriterLease =>
  ({
    lockName: 'lease',
    webLocksAvailable: true,
    role: () => 'follower',
    isWriter: () => false,
    isFollower: () => true,
    subscribe: () => () => undefined,
    release: () => undefined,
  }) as WriterLease;

const writerLease = (): WriterLease =>
  ({
    lockName: 'lease',
    webLocksAvailable: true,
    role: () => 'writer',
    isWriter: () => true,
    isFollower: () => false,
    subscribe: () => () => undefined,
    release: () => undefined,
  }) as WriterLease;

describe('follower tab saves refuse loudly', () => {
  it('setItem/removeItem/clear/batch/transaction-commit all reject and store nothing', async () => {
    const base = new MemoryStorageAdapter();
    await base.initialize();
    await base.setItem('kept', 'original');
    const follower = new FollowerStorageAdapter(base, followerLease(), async () => null);

    await expect(follower.setItem('k', 'v')).rejects.toBeInstanceOf(FollowerReadOnlyError);
    await expect(follower.removeItem('kept')).rejects.toMatchObject({
      name: 'FollowerReadOnlyError',
    });
    await expect(follower.clear()).rejects.toMatchObject({ name: 'FollowerReadOnlyError' });
    await expect(follower.batch([{ type: 'put', key: 'x', value: '1' }])).rejects.toMatchObject({
      name: 'FollowerReadOnlyError',
    });
    const tx = await follower.beginTransaction();
    await tx.put('t', 'v');
    await expect(tx.commit()).rejects.toMatchObject({ name: 'FollowerReadOnlyError' });

    expect(await base.getItem('kept')).toBe('original');
    expect(await base.keys()).toEqual(['kept']);
    // Reads still work.
    expect(await follower.getItem('kept')).toBe('original');
  });

  it('an empty batch and an empty transaction commit drop nothing, so they resolve', async () => {
    const base = new MemoryStorageAdapter();
    await base.initialize();
    const follower = new FollowerStorageAdapter(base, followerLease(), async () => null);
    await expect(follower.batch([])).resolves.toBeUndefined();
    const tx = await follower.beginTransaction();
    await expect(tx.commit()).resolves.toBeUndefined();
  });

  it('a writer whose delegate lacks batch() gets a typed refusal, not a silent no-op', async () => {
    const base = new MemoryStorageAdapter();
    await base.initialize();
    const noBatch: IStorageAdapter = {
      name: 'no-batch',
      capabilities: { ...base.capabilities, supportsTransactions: false },
      isSupported: () => base.isSupported(),
      initialize: () => base.initialize(),
      getItem: (key) => base.getItem(key),
      setItem: (key, value) => base.setItem(key, value),
      removeItem: (key) => base.removeItem(key),
      clear: () => base.clear(),
      keys: (filter) => base.keys(filter),
      hasItem: (key) => base.hasItem(key),
      getQuotaInfo: () => base.getQuotaInfo(),
    };
    const wrapper = new FollowerStorageAdapter(noBatch, writerLease(), async () => null);

    await expect(wrapper.batch([{ type: 'put', key: 'x', value: '1' }])).rejects.toBeInstanceOf(
      StorageBatchUnsupportedError
    );
    const tx = await wrapper.beginTransaction();
    await tx.put('t', 'v');
    await expect(tx.commit()).rejects.toMatchObject({ name: 'StorageBatchUnsupportedError' });
    expect(await base.keys()).toEqual([]);
    await expect(wrapper.batch([])).resolves.toBeUndefined();
  });
});

describe('previous-copy read-back', () => {
  it('reads the .previous copy when the main file is missing, empty, or unusable', async () => {
    const fake = makeFakeOpfs('sync');
    fake.seed('records.bin.previous', 'GOOD');

    const missing = await readOpfsFileTextWithPreviousFallback(fake.dir, 'records.bin');
    expect(missing).toEqual({ text: 'GOOD', source: 'previous' });

    fake.seed('records.bin', '');
    const empty = await readOpfsFileTextWithPreviousFallback(fake.dir, 'records.bin');
    expect(empty).toEqual({ text: 'GOOD', source: 'previous' });

    fake.seed('records.bin', 'TORN');
    const torn = await readOpfsFileBytesWithPreviousFallback(fake.dir, 'records.bin', {
      isUsable: (bytes) => decoder.decode(bytes) === 'GOOD',
    });
    expect(torn?.source).toBe('previous');
    expect(decoder.decode(torn?.bytes)).toBe('GOOD');

    fake.seed('records.bin', 'GOOD');
    const healthy = await readOpfsFileTextWithPreviousFallback(fake.dir, 'records.bin');
    expect(healthy).toEqual({ text: 'GOOD', source: 'main' });

    await expect(readOpfsFileTextWithPreviousFallback(fake.dir, 'absent.bin')).resolves.toBeNull();
  });

  it('restoreOpfsFileFromPrevious copies the safety copy back over a torn main file', async () => {
    const fake = makeFakeOpfs('sync');
    fake.seed('records.bin', 'TORN');
    fake.seed('records.bin.previous', 'GOOD');

    await expect(restoreOpfsFileFromPrevious(fake.dir, 'records.bin')).resolves.toBe(true);
    expect(fake.text('records.bin')).toBe('GOOD');
    expect(fake.text('records.bin.previous')).toBe('GOOD');
    await expect(restoreOpfsFileFromPrevious(fake.dir, 'absent.bin')).resolves.toBe(false);
  });

  it('exports the aborted-write error type for callers to branch on', () => {
    expect(new OpfsWriteAbortedError().name).toBe('OpfsWriteAbortedError');
    expect(new CrossTabLockError('x', 'timeout').reason).toBe('timeout');
  });
});

describe('fail-closed edges (mutation survivors)', () => {
  it('two tasks on one lock name never overlap, even when the lock grants at once', async () => {
    stubLocks(async (_name, _options, callback) => callback({ name: 'fifo' }));
    const events: string[] = [];
    let releaseFirst: () => void = () => undefined;
    const first = withCrossTabLock('fifo-overlap', async () => {
      events.push('first-start');
      await new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
      events.push('first-end');
    });
    const second = withCrossTabLock('fifo-overlap', async () => {
      events.push('second-start');
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(events).toEqual(['first-start']);
    releaseFirst();
    await Promise.all([first, second]);
    expect(events).toEqual(['first-start', 'first-end', 'second-start']);
  });

  it('a lock granted after the timeout does not run the refused task', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    let lateCallback: LockCallback | null = null;
    stubLocks((_name, _options, callback) => {
      lateCallback = callback;
      return new Promise(() => undefined);
    });
    const task = vi.fn(async () => 'ran');
    await expect(withCrossTabLock('late-grant', task, { timeoutMs: 20 })).rejects.toMatchObject({
      name: 'CrossTabLockError',
      reason: 'timeout',
    });
    await lateCallback?.({ name: 'late-grant' });
    expect(task).not.toHaveBeenCalled();
  });

  it('the abort rejection racing an opted-in fallback does not run the task twice', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    stubLocks(
      (_name, options) =>
        new Promise((_resolve, reject) => {
          options.signal?.addEventListener('abort', () => {
            reject(new DOMException('Lock request aborted', 'AbortError'));
          });
        })
    );
    const task = vi.fn(async () => 'fallback-ran');
    await expect(
      withCrossTabLock('abort-race', task, { timeoutMs: 20, allowUnlockedFallback: true })
    ).resolves.toBe('fallback-ran');
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(task).toHaveBeenCalledTimes(1);
  });

  it('reports lock failure to an injected diagnostic sink instead of the console', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    stubLocks(async () => {
      throw new Error('lock denied');
    });
    const events: Array<{ level: string; category: string; message: string }> = [];
    await expect(
      withCrossTabLock('sink-lock', async () => 'ran', {
        diagnosticSink: { log: (event) => events.push(event) },
      })
    ).rejects.toMatchObject({ name: 'CrossTabLockError' });
    expect(events).toHaveLength(1);
    expect(events[0]?.category).toBe('cross-tab-lock');
    expect(warn).not.toHaveBeenCalled();
  });

  it('pagehide refuses a pending lock and aborts an open chunk writer, keeping the good file', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    stubLocks(() => new Promise(() => undefined));
    const fake = makeFakeOpfs('writable');
    fake.seed('stream.bin', 'GOOD');
    const writer = await openOpfsFileChunkWriter(fake.dir, 'stream.bin');
    await writer.write('PART');
    const task = vi.fn(async () => 'ran');
    const pending = withCrossTabLock('pagehide-lock', task, { timeoutMs: 60_000 });
    const assertion = expect(pending).rejects.toMatchObject({
      name: 'CrossTabLockError',
      reason: 'aborted',
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    notifyPageHide();

    await assertion;
    expect(task).not.toHaveBeenCalled();
    // Release is async; let it land, then the writer must refuse to report success.
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(fake.text('stream.bin')).toBe('GOOD');
    await expect(writer.close()).rejects.toThrow(/abort/i);
  });

  it('a writable without abort() is left unclosed on failure rather than committed', async () => {
    const closes = vi.fn(async () => undefined);
    const dir: OpfsDirectoryHandle = {
      kind: 'directory',
      getDirectoryHandle: async () => dir,
      getFileHandle: async () => ({
        kind: 'file',
        name: 'x.bin',
        getFile: async () => new Blob(['GOOD']),
        createWritable: async () => ({
          write: async () => {
            throw new Error('disk on fire');
          },
          close: closes,
        }),
      }),
      removeEntry: async () => undefined,
    };
    await expect(writeFileToOpfsDir(dir, 'x.bin', 'NEW')).rejects.toThrow('disk on fire');
    expect(closes).not.toHaveBeenCalled();
  });

  it('a failed chunk write poisons close(): it aborts/restores and rethrows', async () => {
    const fake = makeFakeOpfs('sync');
    fake.seed('stream.bin', 'GOOD');
    const writer = await openOpfsFileChunkWriter(fake.dir, 'stream.bin', { keepPrevious: true });
    await writer.write('PART');
    fake.failWrites.push(new Error('disk on fire'));
    await expect(writer.write('MORE')).rejects.toThrow('disk on fire');
    await expect(writer.close()).rejects.toThrow('disk on fire');
    expect(fake.text('stream.bin')).toBe('GOOD');
  });

  it('sync lane loops until a partial write lands in full', async () => {
    const files = new Map<string, Uint8Array>();
    const dir: OpfsDirectoryHandle = {
      kind: 'directory',
      getDirectoryHandle: async () => dir,
      getFileHandle: async (name) => ({
        kind: 'file',
        name,
        getFile: async () => new Blob([files.get(name) ?? new Uint8Array()] as BlobPart[]),
        createSyncAccessHandle: async () => ({
          write: (buffer, options) => {
            const view = buffer as Uint8Array;
            const half = Math.max(1, Math.floor(view.byteLength / 2));
            const at = options?.at ?? 0;
            const current = files.get(name) ?? new Uint8Array();
            const next = new Uint8Array(Math.max(current.byteLength, at + half));
            next.set(current);
            next.set(view.subarray(0, half), at);
            files.set(name, next);
            return half;
          },
          flush: async () => undefined,
          getSize: () => (files.get(name) ?? new Uint8Array()).byteLength,
          truncate: (size) => files.set(name, new Uint8Array(size)),
          close: async () => undefined,
        }),
      }),
      removeEntry: async () => undefined,
    };
    await writeFileToOpfsDir(dir, 'partial.bin', '0123456789');
    expect(decoder.decode(files.get('partial.bin'))).toBe('0123456789');
  });

  it('keepPrevious refuses to overwrite a main file it cannot read for the safety copy', async () => {
    const fake = makeFakeOpfs('sync');
    fake.seed('records.bin', 'GOOD');
    const dir: OpfsDirectoryHandle = {
      ...fake.dir,
      getFileHandle: async (name, options) => {
        const handle = await fake.dir.getFileHandle(name, options);
        if (name === 'records.bin' && !options?.create) {
          return {
            ...handle,
            getFile: async () => {
              throw new Error('unreadable');
            },
          };
        }
        return handle;
      },
    };
    await expect(
      writeFileToOpfsDir(dir, 'records.bin', 'NEW', { keepPrevious: true })
    ).rejects.toThrow('unreadable');
    expect(fake.text('records.bin')).toBe('GOOD');
  });
});
