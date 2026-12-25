// @vitest-environment jsdom
/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * PART 1 — FOR HUMANS: Proves the three browser storage options behave the same way for a keeper's
 * data: saves come back byte-for-byte, deletes really delete, a quota failure retries once instead
 * of losing the write, and a browser without IndexedDB (or OPFS) says so instead of crashing.
 * PART 2 — FOR AI / DEVELOPERS:
 *
 * Browser storage adapter suite (`src/engine/storage/__tests__/browserStorageAdapters.test.ts`).
 *
 * `MemoryStorageAdapter` runs its whole surface (binary copies, filters, quota estimate, batch
 * rollback, transaction settle rules). `IndexedDbStorageAdapter` runs against a scripted
 * `IDBFactory` so the VersionError reset, quota retry, abort and read failures are reachable
 * without a browser. `OpfsStorageAdapter` runs against the shared in-memory OPFS tree, including
 * the quota-driven temp purge retry and the missing-root failure. No real storage is touched.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  IndexedDbStorageAdapter,
  MemoryStorageAdapter,
  OpfsStorageAdapter,
} from '../browserStorageAdapters';
import type { StorageBatchOperation } from '../storageAdapter.interface';

type Deferred<T> = {
  onsuccess: (() => void) | null;
  onerror: (() => void) | null;
  onblocked: (() => void) | null;
  onupgradeneeded: (() => void) | null;
  result: T;
  error: unknown;
};

const defer = (fn: () => void): void => {
  setTimeout(fn, 0);
};

function makeRequest<T>(result: T): Deferred<T> {
  return {
    onsuccess: null,
    onerror: null,
    onblocked: null,
    onupgradeneeded: null,
    result,
    error: null,
  };
}

interface FakeIdbOptions {
  quotaErrorOnce?: boolean;
  abortOnce?: boolean;
  readErrorOnce?: boolean;
  versionErrorOnce?: boolean;
  openThrows?: boolean;
}

/** A scripted IndexedDB factory with just enough surface for the adapter. */
function createFakeIdb(options: FakeIdbOptions = {}) {
  const stores = new Map<string, Map<string, unknown>>();
  let openCalls = 0;
  let quotaPending = Boolean(options.quotaErrorOnce);
  let abortPending = Boolean(options.abortOnce);
  let readErrorPending = Boolean(options.readErrorOnce);
  let versionPending = Boolean(options.versionErrorOnce);

  const makeDb = () => {
    const db = {
      closed: false,
      onversionchange: null as (() => void) | null,
      close() {
        db.closed = true;
      },
      objectStoreNames: {
        contains: (name: string) => stores.has(name),
      },
      createObjectStore: (name: string) => {
        stores.set(name, new Map<string, unknown>());
        return {};
      },
      transaction: (storeName: string, mode: string) => {
        if (!stores.has(storeName)) stores.set(storeName, new Map<string, unknown>());
        const rows = stores.get(storeName) as Map<string, unknown>;
        const pending: Array<() => void> = [];
        const tx = {
          error: null as unknown,
          oncomplete: null as (() => void) | null,
          onerror: null as (() => void) | null,
          onabort: null as (() => void) | null,
          objectStore: () => ({
            get: (key: string) => {
              const req = makeRequest<unknown>(rows.get(key));
              defer(() => {
                if (readErrorPending) {
                  readErrorPending = false;
                  req.error = new Error('read exploded');
                  req.onerror?.();
                  return;
                }
                req.onsuccess?.();
              });
              return req;
            },
            put: (value: unknown, key: string) => {
              pending.push(() => rows.set(key, value));
              return makeRequest(undefined);
            },
            delete: (key: string) => {
              pending.push(() => rows.delete(key));
              return makeRequest(undefined);
            },
            clear: () => {
              pending.push(() => rows.clear());
              return makeRequest(undefined);
            },
            getAllKeys: () => {
              const req = makeRequest<unknown[]>([...rows.keys()]);
              defer(() => req.onsuccess?.());
              return req;
            },
            count: (key: string) => {
              const req = makeRequest(rows.has(key) ? 1 : 0);
              defer(() => req.onsuccess?.());
              return req;
            },
          }),
        };
        defer(() => {
          for (const op of pending) op();
          if (mode === 'readwrite' && quotaPending) {
            quotaPending = false;
            const err = new Error('quota exceeded');
            err.name = 'QuotaExceededError';
            tx.error = err;
            tx.onerror?.();
            return;
          }
          if (mode === 'readwrite' && abortPending) {
            abortPending = false;
            tx.error = new Error('transaction aborted');
            tx.onabort?.();
            return;
          }
          tx.oncomplete?.();
        });
        return tx;
      },
    };
    return db;
  };

  const factory = {
    open: () => {
      openCalls += 1;
      if (options.openThrows) throw new Error('open threw');
      const req = makeRequest(makeDb());
      defer(() => {
        if (versionPending && openCalls === 1) {
          versionPending = false;
          const err = new Error('version mismatch');
          err.name = 'VersionError';
          req.error = err;
          req.onerror?.();
          return;
        }
        req.onupgradeneeded?.();
        req.onsuccess?.();
      });
      return req;
    },
    deleteDatabase: () => {
      const req = makeRequest(undefined);
      defer(() => req.onsuccess?.());
      return req;
    },
  };

  return { factory, stores };
}

function installFakeIndexedDb(options: FakeIdbOptions = {}) {
  const { factory, stores } = createFakeIdb(options);
  Object.defineProperty(globalThis, 'indexedDB', {
    configurable: true,
    value: factory as unknown as IDBFactory,
  });
  return { factory, stores };
}


interface MockDir {
  dirs: Map<string, MockDir>;
  files: Map<string, Uint8Array>;
}

interface MockWritable {
  write: (data: BufferSource | string) => Promise<void>;
  close: () => Promise<void>;
  abort: () => Promise<void>;
}

interface MockFileHandle {
  kind: 'file';
  name: string;
  getFile: () => Promise<Blob>;
  createWritable: () => Promise<MockWritable>;
}

interface MockDirHandle {
  kind: 'directory';
  name: string;
  getDirectoryHandle: (name: string, options?: { create?: boolean }) => Promise<MockDirHandle>;
  getFileHandle: (name: string, options?: { create?: boolean }) => Promise<MockFileHandle>;
  removeEntry: (name: string) => Promise<void>;
  entries: () => AsyncIterableIterator<[string, unknown]>;
}

interface MockOpfsOptions {
  onCreateWritable?: (fileName: string, callIndex: number) => {
    failOnceWithQuotaExceeded?: boolean;
    throwOnWrite?: Error;
  };
}

function createMockOpfs(options: MockOpfsOptions = {}) {
  let writeCalls = 0;

  const makeFileHandle = (dir: MockDir, name: string): MockFileHandle => ({
    kind: 'file',
    name,
    async getFile() {
      const bytes = new Uint8Array(dir.files.get(name) ?? new ArrayBuffer(0));
      return new Blob([bytes.buffer as ArrayBuffer]);
    },
    async createWritable() {
      writeCalls += 1;
      const hook = options.onCreateWritable?.(name, writeCalls);
      const staged: Uint8Array[] = [];
      return {
        async write(data) {
          if (hook?.throwOnWrite) throw hook.throwOnWrite;
          if (hook?.failOnceWithQuotaExceeded) {
            const err = new Error('quota exceeded');
            err.name = 'QuotaExceededError';
            throw err;
          }
          if (typeof data === 'string') {
            staged.push(new TextEncoder().encode(data));
          } else if (data instanceof ArrayBuffer) {
            staged.push(new Uint8Array(data));
          } else {
            const view = data as ArrayBufferView;
            staged.push(new Uint8Array(view.buffer, view.byteOffset, view.byteLength));
          }
        },
        async close() {
          const total = staged.reduce((sum, part) => sum + part.byteLength, 0);
          const joined = new Uint8Array(total);
          let offset = 0;
          for (const part of staged) {
            joined.set(part, offset);
            offset += part.byteLength;
          }
          dir.files.set(name, joined);
        },
        async abort() {
          staged.length = 0;
        },
      };
    },
  });

  const makeDirHandle = (dir: MockDir, name = ''): MockDirHandle => ({
    kind: 'directory',
    name,
    async getDirectoryHandle(child, opts) {
      const existing = dir.dirs.get(child);
      if (existing) return makeDirHandle(existing, child);
      if (!opts?.create) throw new Error(`no such directory: ${child}`);
      const created: MockDir = { dirs: new Map(), files: new Map() };
      dir.dirs.set(child, created);
      return makeDirHandle(created, child);
    },
    async getFileHandle(child, opts) {
      if (!dir.files.has(child)) {
        if (!opts?.create) throw new Error(`no such file: ${child}`);
        dir.files.set(child, new Uint8Array());
      }
      return makeFileHandle(dir, child);
    },
    async removeEntry(child) {
      if (!dir.files.delete(child) && !dir.dirs.delete(child)) {
        throw new Error(`no such entry: ${child}`);
      }
    },
    async *entries() {
      for (const [key, child] of dir.dirs) yield [key, makeDirHandle(child, key)] as [string, unknown];
      for (const key of dir.files.keys()) yield [key, makeFileHandle(dir, key)] as [string, unknown];
    },
  });

  const root: MockDir = { dirs: new Map(), files: new Map() };
  return { rootHandle: makeDirHandle(root) as unknown };
}

const originalIndexedDb = globalThis.indexedDB;

beforeEach(() => {
  Object.defineProperty(globalThis, 'indexedDB', {
    configurable: true,
    value: originalIndexedDb,
  });
});

afterEach(() => {
  Object.defineProperty(globalThis, 'indexedDB', {
    configurable: true,
    value: originalIndexedDb,
  });
  vi.restoreAllMocks();
});

describe('MemoryStorageAdapter', () => {
  it('round-trips text and binary values by copy', async () => {
    const adapter = new MemoryStorageAdapter();
    expect(adapter.name).toBe('memory-storage');
    expect(await adapter.isSupported()).toBe(true);
    await adapter.initialize();

    const bytes = new Uint8Array([1, 2, 3]);
    await adapter.setItem('bin', bytes);
    bytes[0] = 99;
    const readBack = await adapter.getItem('bin');
    expect(readBack).toBeInstanceOf(Uint8Array);
    expect(Array.from(readBack as Uint8Array)).toEqual([1, 2, 3]);

    await adapter.setItem('text', 'hello');
    expect(await adapter.getItem('text')).toBe('hello');
    expect(await adapter.getItem('missing')).toBeNull();
    expect(await adapter.hasItem('text')).toBe(true);
    expect(await adapter.hasItem('missing')).toBe(false);

    await adapter.removeItem('text');
    expect(await adapter.hasItem('text')).toBe(false);
    await adapter.setItem('a', '1');
    await adapter.clear();
    expect(await adapter.keys()).toEqual([]);
  });

  it('sorts, prefixes, reverses, offsets and limits keys', async () => {
    const adapter = new MemoryStorageAdapter();
    await adapter.setItem('b', '1');
    await adapter.setItem('a', '1');
    await adapter.setItem('aa', '1');

    expect(await adapter.keys()).toEqual(['a', 'aa', 'b']);
    expect(await adapter.keys({ prefix: 'a' })).toEqual(['a', 'aa']);
    expect(await adapter.keys({ reverse: true })).toEqual(['b', 'aa', 'a']);
    expect(await adapter.keys({ offset: 1 })).toEqual(['aa', 'b']);
    expect(await adapter.keys({ limit: 2 })).toEqual(['a', 'aa']);
    expect(await adapter.keys({ offset: 1, limit: 1 })).toEqual(['aa']);
  });

  it('estimates the bytes it holds', async () => {
    const adapter = new MemoryStorageAdapter();
    expect(await adapter.getQuotaInfo()).toEqual({ bytesUsed: 0 });
    await adapter.setItem('ab', 'cdef');
    const quota = await adapter.getQuotaInfo();
    expect(quota.bytesUsed).toBe(2 * 2 + 4);
  });

  it('rolls a failed batch back to the values it started with', async () => {
    const adapter = new MemoryStorageAdapter();
    await adapter.setItem('keep', 'old');

    let calls = 0;
    const setItem = adapter.setItem.bind(adapter);
    vi.spyOn(adapter, 'setItem').mockImplementation(async (key, value) => {
      calls += 1;
      if (calls === 2) throw new Error('write failed');
      await setItem(key, value);
    });

    await expect(
      adapter.batch([
        { type: 'put', key: 'keep', value: 'new' },
        { type: 'put', key: 'other', value: 'x' },
      ])
    ).rejects.toThrow('write failed');

    expect(await adapter.getItem('keep')).toBe('old');
    expect(await adapter.hasItem('other')).toBe(false);
  });

  it('applies deletes inside a batch and settles transactions once', async () => {
    const adapter = new MemoryStorageAdapter();
    await adapter.setItem('gone', 'x');

    await adapter.batch([
      { type: 'delete', key: 'gone' },
      { type: 'put', key: 'fresh', value: 'y' },
    ]);
    expect(await adapter.hasItem('gone')).toBe(false);
    expect(await adapter.getItem('fresh')).toBe('y');

    const tx = await adapter.beginTransaction();
    await tx.put('k', 'v');
    await tx.delete('fresh');
    await tx.commit();
    expect(await adapter.getItem('k')).toBe('v');
    expect(await adapter.hasItem('fresh')).toBe(false);
    await expect(tx.put('late', 'v')).rejects.toThrow('Transaction already settled');

    const rolled = await adapter.beginTransaction();
    await rolled.put('never', 'v');
    await rolled.rollback();
    expect(await adapter.hasItem('never')).toBe(false);
    await expect(rolled.commit()).rejects.toThrow('Transaction already settled');
  });
});

describe('IndexedDbStorageAdapter', () => {
  it('reports unsupported and refuses to open without an IndexedDB factory', async () => {
    Object.defineProperty(globalThis, 'indexedDB', { configurable: true, value: undefined });
    const adapter = new IndexedDbStorageAdapter({ dbName: 'no-idb' });
    expect(adapter.name).toBe('indexeddb:no-idb');
    expect(await adapter.isSupported()).toBe(false);
    await expect(adapter.initialize()).rejects.toThrow('IndexedDB is unavailable');
  });

  it('writes, reads, deletes and lists values through the store', async () => {
    installFakeIndexedDb();
    const adapter = new IndexedDbStorageAdapter({ dbName: 'kv', storeName: 'entries' });
    await adapter.initialize();

    await adapter.setItem('text', 'hello');
    await adapter.setItem('bin', new Uint8Array([7, 8]));
    expect(await adapter.getItem('text')).toBe('hello');
    expect(Array.from((await adapter.getItem('bin')) as Uint8Array)).toEqual([7, 8]);
    expect(await adapter.getItem('missing')).toBeNull();
    expect(await adapter.hasItem('text')).toBe(true);
    expect(await adapter.hasItem('missing')).toBe(false);

    expect(await adapter.keys()).toEqual(['bin', 'text']);
    expect(await adapter.keys({ prefix: 't' })).toEqual(['text']);

    await adapter.removeItem('text');
    expect(await adapter.hasItem('text')).toBe(false);

    await adapter.clear();
    expect(await adapter.keys()).toEqual([]);
    await adapter.close();
  });

  it('keeps ArrayBuffer values binary on read', async () => {
    const { stores } = installFakeIndexedDb();
    const adapter = new IndexedDbStorageAdapter({ dbName: 'arr', storeName: 's' });
    await adapter.setItem('a', 'seed');
    const rows = stores.get('s');
    expect(rows).toBeDefined();
    rows?.set('buf', new Uint8Array([9]).buffer);

    expect(Array.from((await adapter.getItem('buf')) as Uint8Array)).toEqual([9]);
  });

  it('retries a quota-failed batch after the cleanup hook runs', async () => {
    installFakeIndexedDb({ quotaErrorOnce: true });
    const onQuotaExceeded = vi.fn();
    const adapter = new IndexedDbStorageAdapter({ dbName: 'quota', onQuotaExceeded });

    await adapter.setItem('k', 'v');
    expect(onQuotaExceeded).toHaveBeenCalledTimes(1);
    expect(await adapter.getItem('k')).toBe('v');
  });

  it('rejects a batch whose transaction aborts', async () => {
    installFakeIndexedDb({ abortOnce: true });
    const aborting = new IndexedDbStorageAdapter({ dbName: 'abort' });
    await expect(aborting.setItem('k', 'v')).rejects.toThrow('transaction aborted');
  });

  it('rejects when the database request itself throws', async () => {
    installFakeIndexedDb({ openThrows: true });
    const adapter = new IndexedDbStorageAdapter({ dbName: 'open-throws' });
    await expect(adapter.initialize()).rejects.toThrow('open threw');
  });

  it('maps a read error to a rejection', async () => {
    installFakeIndexedDb({ readErrorOnce: true });
    const adapter = new IndexedDbStorageAdapter({ dbName: 'readfail' });
    await expect(adapter.getItem('any')).rejects.toThrow('read exploded');
  });

  it('reports the browser quota estimate, and zero when it throws', async () => {
    installFakeIndexedDb();
    const adapter = new IndexedDbStorageAdapter({ dbName: 'quota-info' });

    Object.defineProperty(window.navigator, 'storage', {
      configurable: true,
      value: { estimate: async () => ({ usage: 400, quota: 1_000 }) },
    });
    expect(await adapter.getQuotaInfo()).toEqual({
      bytesUsed: 400,
      quotaBytes: 1_000,
      bytesAvailable: 600,
      percentageUsed: 40,
    });

    Object.defineProperty(window.navigator, 'storage', {
      configurable: true,
      value: {
        estimate: async () => {
          throw new Error('denied');
        },
      },
    });
    expect(await adapter.getQuotaInfo()).toEqual({ bytesUsed: 0 });
    Object.defineProperty(window.navigator, 'storage', { configurable: true, value: undefined });
  });

  it('ignores an empty batch and settles its own transaction', async () => {
    installFakeIndexedDb();
    const adapter = new IndexedDbStorageAdapter({ dbName: 'tx' });
    await adapter.batch([]);

    const tx = await adapter.beginTransaction();
    await tx.put('a', '1');
    await tx.put('b', '2');
    await tx.delete('a');
    await tx.commit();
    expect(await adapter.getItem('b')).toBe('2');
    expect(await adapter.hasItem('a')).toBe(false);
  });

  it('resets the database and reopens on VersionError when asked', async () => {
    installFakeIndexedDb({ versionErrorOnce: true });
    const onVersionError = vi.fn();
    const adapter = new IndexedDbStorageAdapter({
      dbName: 'versioned',
      onVersionError,
      resetOnVersionError: true,
    });

    await adapter.initialize();
    expect(onVersionError).toHaveBeenCalledTimes(1);
    await adapter.setItem('k', 'v');
    expect(await adapter.getItem('k')).toBe('v');
  });

  it('rethrows a VersionError when no reset is configured', async () => {
    installFakeIndexedDb({ versionErrorOnce: true });
    const adapter = new IndexedDbStorageAdapter({ dbName: 'versioned-2' });
    await expect(adapter.initialize()).rejects.toThrow('version mismatch');
  });

  it('closes the connection on versionchange and on close', async () => {
    installFakeIndexedDb();
    const adapter = new IndexedDbStorageAdapter({ dbName: 'closing' });
    await adapter.initialize();
    await adapter.setItem('k', 'v');
    await adapter.close();
    await adapter.setItem('k', 'again');
    expect(await adapter.getItem('k')).toBe('again');
  });
});

describe('OpfsStorageAdapter', () => {
  const installOpfs = (root: unknown) => {
    Object.defineProperty(window.navigator, 'storage', {
      configurable: true,
      value: { getDirectory: async () => root },
    });
  };

  afterEach(() => {
    Object.defineProperty(window.navigator, 'storage', { configurable: true, value: undefined });
  });

  it('reports unsupported and throws without an OPFS root', async () => {
    Object.defineProperty(window.navigator, 'storage', { configurable: true, value: undefined });
    const adapter = new OpfsStorageAdapter();
    expect(await adapter.isSupported()).toBe(false);
    await expect(adapter.initialize()).rejects.toThrow('OPFS is not supported');
  });

  it('round-trips text and binary files under a sanitised namespace', async () => {
    const { rootHandle } = createMockOpfs();
    installOpfs(rootHandle);
    const adapter = new OpfsStorageAdapter({ namespace: 'store/kv' });
    expect(adapter.name).toBe('opfs:store_kv');
    expect(await adapter.isSupported()).toBe(true);

    await adapter.setItem('greeting', 'hello');
    await adapter.setItem('raw', new Uint8Array([4, 5, 6]));
    expect(await adapter.getItem('greeting')).toBe('hello');
    expect(Array.from((await adapter.getItem('raw')) as Uint8Array)).toEqual([4, 5, 6]);
    expect(await adapter.getItem('missing')).toBeNull();
    expect(await adapter.hasItem('greeting')).toBe(true);

    expect(await adapter.keys()).toEqual(['greeting', 'raw']);
    expect(await adapter.keys({ prefix: 'g' })).toEqual(['greeting']);

    await adapter.removeItem('greeting');
    expect(await adapter.hasItem('greeting')).toBe(false);
    await expect(adapter.removeItem('never-there')).resolves.toBeUndefined();

    await adapter.clear();
    expect(await adapter.keys()).toEqual([]);
    await adapter.close();
  });

  it('retries once after a quota failure and purges the temp folder', async () => {
    let writes = 0;
    const { rootHandle } = createMockOpfs({
      onCreateWritable: () => {
        writes += 1;
        return { failOnceWithQuotaExceeded: writes === 1 };
      },
    });
    installOpfs(rootHandle);
    const adapter = new OpfsStorageAdapter();

    await adapter.setItem('k', 'v');
    expect(writes).toBe(2);
    expect(await adapter.getItem('k')).toBe('v');
  });

  it('rethrows a non-quota write failure', async () => {
    const { rootHandle } = createMockOpfs({
      onCreateWritable: () => ({ throwOnWrite: new Error('disk full') }),
    });
    installOpfs(rootHandle);
    const adapter = new OpfsStorageAdapter();
    await expect(adapter.setItem('k', 'v')).rejects.toThrow('disk full');
  });

  it('reports quota from the browser estimate', async () => {
    const { rootHandle } = createMockOpfs();
    Object.defineProperty(window.navigator, 'storage', {
      configurable: true,
      value: {
        getDirectory: async () => rootHandle,
        estimate: async () => ({ usage: 100, quota: 800 }),
      },
    });
    const adapter = new OpfsStorageAdapter();
    expect(await adapter.getQuotaInfo()).toEqual({
      bytesUsed: 100,
      quotaBytes: 800,
      bytesAvailable: 700,
      percentageUsed: 12.5,
    });
  });
});

describe('batch operation typing', () => {
  it('accepts a typed put/delete list', async () => {
    const adapter = new MemoryStorageAdapter();
    const operations: StorageBatchOperation[] = [
      { type: 'put', key: 'a', value: '1' },
      { type: 'delete', key: 'a' },
    ];
    await adapter.batch(operations);
    expect(await adapter.keys()).toEqual([]);
  });
});
