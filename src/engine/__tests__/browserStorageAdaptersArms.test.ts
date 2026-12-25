// @vitest-environment jsdom
/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * PART 1 — FOR HUMANS: The three browser storage adapters behind the engine, driven through the
 * refusals and fallbacks a real browser throws at them: a write the browser refuses because the
 * device is full, a browser whose IndexedDB or OPFS capability is missing or blocked, and a read
 * from an adapter that was never opened. Every answer the keeper relies on is asserted: a quota
 * retry keeps the value, a failed retry shows the "device is full" warning, a missing capability
 * is reported instead of crashing, and a first read opens the store on its own.
 * PART 2 — FOR AI / DEVELOPERS:
 *
 * Arms suite for row M5 E2 of `workorder-coverage-repo-sweep-3`
 * (`src/engine/storage/browserStorageAdapters.ts`). The module under test is never mocked. The
 * switches sit at its edges: a scripted `indexedDB` factory on `globalThis`, `navigator.storage`
 * (present, absent, throwing getter, odd estimates) on the jsdom window, and an in-memory OPFS
 * folder tree. Memory, IndexedDB and OPFS adapters are all three exercised here because the
 * measured command runs only `src/engine/__tests__`, not the older suite beside the adapters.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  IndexedDbStorageAdapter,
  MemoryStorageAdapter,
  OpfsStorageAdapter,
} from '../storage/browserStorageAdapters';
import { clearStorageWarning, getStorageWarning, STORAGE_WARNING_TEXT } from '../storage/storageWatch';

const IDB_ERROR_MSG = {
  openFallback: 'Failed to open IndexedDB database',
  readFallback: 'IndexedDB read failed',
  clearFallback: 'IndexedDB clear failed',
  keysFallback: 'IndexedDB keys query failed',
  countFallback: 'IndexedDB count failed',
  batchAbort: 'IndexedDB batch transaction aborted',
  batchError: 'IndexedDB batch transaction failed',
};

const quotaError = () => {
  const err = new Error('quota exceeded');
  err.name = 'QuotaExceededError';
  return err;
};

function versionError() {
  const err = new Error('version mismatch');
  err.name = 'VersionError';
  return err;
}

interface RequestLike<T> {
  onsuccess: (() => void) | null;
  onerror: (() => void) | null;
  onblocked: (() => void) | null;
  onupgradeneeded: (() => void) | null;
  result: T;
  error: unknown;
}

function makeRequest<T>(result: T): RequestLike<T> {
  return {
    onsuccess: null,
    onerror: null,
    onblocked: null,
    onupgradeneeded: null,
    result,
    error: null,
  };
}

type OpenPlan =
  | { kind: 'ok' }
  | { kind: 'versionError' }
  | { kind: 'error'; error: unknown }
  | { kind: 'errorNoError' }
  | { kind: 'upgradeError'; error: unknown }
  | { kind: 'throw'; error?: unknown };

type DeletePlan = 'success' | 'error' | 'blocked' | 'throw';

interface FakeIdbControl {
  openPlan: OpenPlan[];
  openArgs: Array<{ dbName: string; version: number | undefined }>;
  deletePlan: DeletePlan[];
  deleteCalls: number;
  quotaFailures: number;
  txErrorQueue: unknown[];
  txAbortQueue: unknown[];
  getErrors: Array<{ error: unknown }>;
  clearErrors: Array<{ error: unknown }>;
  keysErrors: Array<{ error: unknown }>;
  countErrors: Array<{ error: unknown }>;
  keysResultUndefined: boolean;
  storeAlreadyExists: boolean;
  upgradeThrow: unknown;
  hasUpgradeThrow: boolean;
  upgradeThrowArmed: boolean;
}

interface FakeDatabase {
  closed: boolean;
  onversionchange: (() => void) | null;
  close: () => void;
  objectStoreNames: { contains: (name: string) => boolean };
  createObjectStore: (name: string) => object;
  transaction: (storeName: string, mode: string) => FakeTransaction;
}

interface FakeTransaction {
  error: unknown;
  oncomplete: (() => void) | null;
  onerror: (() => void) | null;
  onabort: (() => void) | null;
  objectStore: () => {
    get: (key: string) => RequestLike<unknown>;
    put: (value: unknown, key: string) => RequestLike<undefined>;
    delete: (key: string) => RequestLike<undefined>;
    clear: () => RequestLike<undefined>;
    getAllKeys: () => RequestLike<unknown>;
    count: (key: string) => RequestLike<number>;
  };
}

function createFakeIdb(options: { withoutDeleteDatabase?: boolean; existingStore?: boolean } = {}) {
  const control: FakeIdbControl = {
    openPlan: [],
    openArgs: [],
    deletePlan: [],
    deleteCalls: 0,
    quotaFailures: 0,
    txErrorQueue: [],
    txAbortQueue: [],
    getErrors: [],
    clearErrors: [],
    keysErrors: [],
    countErrors: [],
    keysResultUndefined: false,
    storeAlreadyExists: Boolean(options.existingStore),
    upgradeThrow: undefined,
    hasUpgradeThrow: false,
    upgradeThrowArmed: false,
  };
  const stores = new Map<string, Map<string, unknown>>();
  const dbs: FakeDatabase[] = [];

  const rowsFor = (storeName: string) => {
    let rows = stores.get(storeName);
    if (!rows) {
      rows = new Map<string, unknown>();
      stores.set(storeName, rows);
    }
    return rows;
  };

  const makeDb = (): FakeDatabase => {
    const db: FakeDatabase = {
      closed: false,
      onversionchange: null,
      close() {
        db.closed = true;
      },
      objectStoreNames: {
        contains: (name: string) => stores.has(name) || control.storeAlreadyExists,
      },
      createObjectStore: (name: string) => {
        if (control.upgradeThrowArmed) {
          control.upgradeThrowArmed = false;
          throw control.upgradeThrow;
        }
        stores.set(name, new Map<string, unknown>());
        return {};
      },
      transaction: (storeName: string, mode: string) => {
        const rows = rowsFor(storeName);
        const pending: Array<() => void> = [];
        const tx: FakeTransaction = {
          error: null,
          oncomplete: null,
          onerror: null,
          onabort: null,
          objectStore: () => ({
            get: (key: string) => {
              const req = makeRequest<unknown>(undefined);
              setTimeout(() => {
                const entry = control.getErrors.shift();
                if (entry) {
                  req.error = entry.error ?? null;
                  req.onerror?.();
                  return;
                }
                req.result = rows.has(key) ? rows.get(key) : undefined;
                req.onsuccess?.();
              }, 0);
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
              const req = makeRequest<undefined>(undefined);
              setTimeout(() => {
                const entry = control.clearErrors.shift();
                if (entry) {
                  req.error = entry.error ?? null;
                  req.onerror?.();
                  return;
                }
                pending.push(() => rows.clear());
                req.onsuccess?.();
              }, 0);
              return req;
            },
            getAllKeys: () => {
              const req = makeRequest<unknown>([...rows.keys()]);
              setTimeout(() => {
                const entry = control.keysErrors.shift();
                if (entry) {
                  req.error = entry.error ?? null;
                  req.onerror?.();
                  return;
                }
                req.result = control.keysResultUndefined ? undefined : [...rows.keys()];
                req.onsuccess?.();
              }, 0);
              return req;
            },
            count: (key: string) => {
              const req = makeRequest<number>(rows.has(key) ? 1 : 0);
              setTimeout(() => {
                const entry = control.countErrors.shift();
                if (entry) {
                  req.error = entry.error ?? null;
                  req.onerror?.();
                  return;
                }
                req.result = rows.has(key) ? 1 : 0;
                req.onsuccess?.();
              }, 0);
              return req;
            },
          }),
        };
        setTimeout(() => {
          if (mode === 'readwrite' && control.quotaFailures > 0) {
            control.quotaFailures -= 1;
            tx.error = quotaError();
            tx.onerror?.();
            return;
          }
          if (mode === 'readwrite' && control.txErrorQueue.length > 0) {
            const error = control.txErrorQueue.shift();
            tx.error = error ?? null;
            tx.onerror?.();
            return;
          }
          if (mode === 'readwrite' && control.txAbortQueue.length > 0) {
            const error = control.txAbortQueue.shift();
            tx.error = error ?? null;
            tx.onabort?.();
            return;
          }
          for (const op of pending) op();
          tx.oncomplete?.();
        }, 10);
        return tx;
      },
    };
    dbs.push(db);
    return db;
  };

  const factory: {
    open: (dbName: string, version?: number) => RequestLike<FakeDatabase>;
    deleteDatabase?: (dbName: string) => RequestLike<undefined>;
  } = {
    open: (dbName: string, version?: number) => {
      control.openArgs.push({ dbName, version });
      const plan = control.openPlan.shift() ?? { kind: 'ok' };
      if (plan.kind === 'throw') {
        throw plan.error ?? new Error('open threw');
      }
      const db = makeDb();
      const req = makeRequest<FakeDatabase>(db);
      setTimeout(() => {
        if (plan.kind === 'versionError') {
          req.error = versionError();
          req.onerror?.();
          return;
        }
        if (plan.kind === 'error') {
          req.error = plan.error;
          req.onerror?.();
          return;
        }
        if (plan.kind === 'errorNoError') {
          req.error = null;
          req.onerror?.();
          return;
        }
        const upgradeError = plan.kind === 'upgradeError' ? plan.error : undefined;
        if (plan.kind === 'upgradeError') {
          control.upgradeThrow = upgradeError;
          control.hasUpgradeThrow = true;
          control.upgradeThrowArmed = true;
        }
        req.onupgradeneeded?.();
        control.hasUpgradeThrow = false;
        control.upgradeThrowArmed = false;
        if (plan.kind === 'upgradeError') return;
        req.onsuccess?.();
      }, 0);
      return req;
    },
  };
  if (!options.withoutDeleteDatabase) {
    factory.deleteDatabase = () => {
      control.deleteCalls += 1;
      const plan = control.deletePlan.shift() ?? 'success';
      if (plan === 'throw') throw new Error('delete threw');
      const req = makeRequest<undefined>(undefined);
      setTimeout(() => {
        if (plan === 'error') {
          req.onerror?.();
        } else if (plan === 'blocked') {
          req.onblocked?.();
        } else {
          req.onsuccess?.();
        }
      }, 0);
      return req;
    };
  }
  return { factory, stores, control, dbs };
}

function installIdb(factory: unknown) {
  Object.defineProperty(globalThis, 'indexedDB', {
    configurable: true,
    value: factory,
  });
}

function installRestrictedIdb() {
  Object.defineProperty(globalThis, 'indexedDB', {
    configurable: true,
    get() {
      throw new Error('storage is blocked');
    },
  });
}

function installStorage(value: unknown) {
  Object.defineProperty(window.navigator, 'storage', {
    configurable: true,
    value,
  });
}

function installStorageGetter(getter: () => unknown) {
  Object.defineProperty(window.navigator, 'storage', {
    configurable: true,
    get: getter,
  });
}

interface MockDir {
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
  removeEntry: (name: string, options?: { recursive?: boolean }) => Promise<void>;
  entries?: () => AsyncIterableIterator<[string, unknown]>;
}

interface MockOpfsOptions {
  withoutEntries?: boolean;
  onCreateWritable?: (fileName: string, callIndex: number) => { quota?: boolean; error?: Error } | void;
  onRemoveEntry?: (name: string) => void;
  onFileHandle?: (name: string) => void;
}

function createMockOpfs(options: MockOpfsOptions = {}) {
  let writeCalls = 0;
  const dir: MockDir = { files: new Map<string, Uint8Array>() };

  const makeFileHandle = (name: string): MockFileHandle => ({
    kind: 'file',
    name,
    async getFile() {
      const bytes = dir.files.get(name) ?? new Uint8Array();
      return new Blob([bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer]);
    },
    async createWritable() {
      writeCalls += 1;
      const hook = options.onCreateWritable?.(name, writeCalls);
      const staged: Uint8Array[] = [];
      return {
        async write(data) {
          if (hook?.error) throw hook.error;
          if (hook?.quota) throw quotaError();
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

  const handle: MockDirHandle = {
    kind: 'directory',
    name: '',
    async getDirectoryHandle(name, opts) {
      if (name === 'core_kv' || opts?.create) return handle;
      throw new Error(`no such directory: ${name}`);
    },
    async getFileHandle(name, opts) {
      options.onFileHandle?.(name);
      if (!dir.files.has(name)) {
        if (!opts?.create) throw new Error(`no such file: ${name}`);
        dir.files.set(name, new Uint8Array());
      }
      return makeFileHandle(name);
    },
    async removeEntry(name) {
      options.onRemoveEntry?.(name);
      if (dir.files.has(name)) {
        dir.files.delete(name);
      } else if (name === 'tmp') {
        throw new Error('no such directory: tmp');
      } else {
        throw new Error(`no such entry: ${name}`);
      }
    },
  };
  if (!options.withoutEntries) {
    handle.entries = async function* entries() {
      for (const name of dir.files.keys()) {
        yield [name, makeFileHandle(name)] as [string, unknown];
      }
    };
  }
  return { handle, dir, writeCalls: () => writeCalls };
}

const originalIdbDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'indexedDB');

beforeEach(() => {
  clearStorageWarning();
  installStorage(undefined);
});

afterEach(() => {
  clearStorageWarning();
  installStorage(undefined);
  if (originalIdbDescriptor) {
    Object.defineProperty(globalThis, 'indexedDB', originalIdbDescriptor);
  } else {
    delete (globalThis as unknown as { indexedDB?: IDBFactory }).indexedDB;
  }
});

describe('MemoryStorageAdapter arms', () => {
  it('reports support and round-trips values with copies, filters and quota estimates', async () => {
    const adapter = new MemoryStorageAdapter();
    expect(await adapter.isSupported()).toBe(true);
    await adapter.initialize();
    expect(await adapter.getItem('missing')).toBeNull();

    const binary = new Uint8Array([1, 2, 3]);
    await adapter.setItem('bin', binary);
    binary[0] = 99;
    const readBack = await adapter.getItem('bin');
    expect(readBack).toBeInstanceOf(Uint8Array);
    expect(Array.from(readBack as Uint8Array)).toEqual([1, 2, 3]);
    await adapter.setItem('text', 'hello');
    expect(await adapter.getItem('text')).toBe('hello');
    expect(await adapter.hasItem('text')).toBe(true);
    expect(await adapter.hasItem('missing')).toBe(false);

    await adapter.setItem('aa', 'x');
    expect(await adapter.keys()).toEqual(['aa', 'bin', 'text']);
    expect(await adapter.keys({ prefix: 'a' })).toEqual(['aa']);
    expect(await adapter.keys({ reverse: true })).toEqual(['text', 'bin', 'aa']);
    expect(await adapter.keys({ offset: 1 })).toEqual(['bin', 'text']);
    expect(await adapter.keys({ limit: 2 })).toEqual(['aa', 'bin']);
    expect(await adapter.keys({ offset: -1, limit: -2 })).toEqual(['aa', 'bin', 'text']);

    expect(await adapter.getQuotaInfo()).toEqual({ bytesUsed: 27 });
    await adapter.removeItem('aa');
    expect(await adapter.hasItem('aa')).toBe(false);
    await adapter.clear();
    expect(await adapter.keys()).toEqual([]);
  });

  it('applies batches with deletes and empty puts, rolls back on failure and settles transactions once', async () => {
    const adapter = new MemoryStorageAdapter();
    await adapter.setItem('keep', 'old');
    await adapter.batch([
      { type: 'delete', key: 'gone' },
      { type: 'put', key: 'valid', value: 'yes' },
      { type: 'put', key: 'blank' },
    ]);
    expect(await adapter.getItem('valid')).toBe('yes');
    expect(await adapter.hasItem('blank')).toBe(false);

    let calls = 0;
    const originalSet = adapter.setItem.bind(adapter);
    adapter.setItem = async (key, value) => {
      calls += 1;
      if (calls === 2) throw new Error('write failed');
      await originalSet(key, value);
    };
    await expect(
      adapter.batch([
        { type: 'put', key: 'keep', value: 'new' },
        { type: 'put', key: 'fresh', value: 'x' },
      ])
    ).rejects.toThrow('write failed');
    expect(await adapter.getItem('keep')).toBe('old');
    expect(await adapter.hasItem('fresh')).toBe(false);

    const tx = await adapter.beginTransaction();
    await tx.put('p', '1');
    await tx.delete('valid');
    await tx.commit();
    expect(await adapter.getItem('p')).toBe('1');
    expect(await adapter.hasItem('valid')).toBe(false);
    await expect(tx.put('late', 'v')).rejects.toThrow('Transaction already settled');
    await expect(tx.delete('p')).rejects.toThrow('Transaction already settled');
    await expect(tx.commit()).rejects.toThrow('Transaction already settled');

    const rolled = await adapter.beginTransaction();
    await rolled.put('never', 'v');
    await rolled.rollback();
    expect(await adapter.hasItem('never')).toBe(false);
    await expect(rolled.commit()).rejects.toThrow('Transaction already settled');
  });
});

describe('IndexedDbStorageAdapter arms', () => {
  it('defaults its options and reports missing or restricted capability', async () => {
    installIdb(undefined);
    const missing = new IndexedDbStorageAdapter();
    expect(missing.name).toBe('indexeddb:app_core_kv_db');
    expect(await missing.isSupported()).toBe(false);
    await expect(missing.initialize()).rejects.toThrow('IndexedDB is unavailable');

    installRestrictedIdb();
    const restricted = new IndexedDbStorageAdapter({ dbName: 'blocked' });
    expect(await restricted.isSupported()).toBe(false);
    await expect(restricted.initialize()).rejects.toThrow('IndexedDB is unavailable');

    const { factory, control, stores } = createFakeIdb();
    installIdb(factory);
    const adapter = new IndexedDbStorageAdapter();
    expect(await adapter.isSupported()).toBe(true);
    await adapter.initialize();
    expect(control.openArgs[0]).toEqual({ dbName: 'app_core_kv_db', version: 1 });
    expect(stores.has('kv_entries')).toBe(true);
  });

  it('opens lazily for a first read, then round-trips text, binary, ArrayBuffer and stringified values', async () => {
    const { factory, control, stores } = createFakeIdb();
    installIdb(factory);
    const adapter = new IndexedDbStorageAdapter({ dbName: 'kv', storeName: 'entries' });
    expect(await adapter.getItem('absent')).toBeNull();
    expect(control.openArgs).toHaveLength(1);

    await adapter.setItem('text', 'hello');
    await adapter.setItem('bin', new Uint8Array([7, 8]));
    await adapter.batch([
      { type: 'put', key: 'ignored' },
      { type: 'delete', key: 'nothing' },
    ]);
    expect(await adapter.getItem('text')).toBe('hello');
    expect(Array.from((await adapter.getItem('bin')) as Uint8Array)).toEqual([7, 8]);
    expect(await adapter.hasItem('text')).toBe(true);
    expect(await adapter.hasItem('missing')).toBe(false);

    const rows = stores.get('entries');
    expect(rows).toBeDefined();
    rows?.set('buffer', new Uint8Array([9]).buffer);
    rows?.set('number', 42);
    expect(Array.from((await adapter.getItem('buffer')) as Uint8Array)).toEqual([9]);
    expect(await adapter.getItem('number')).toBe('42');

    expect(await adapter.keys()).toEqual(['bin', 'buffer', 'number', 'text']);
    expect(await adapter.keys({ prefix: 't', reverse: true, limit: 1 })).toEqual(['text']);
    await adapter.removeItem('text');
    expect(await adapter.hasItem('text')).toBe(false);
    await adapter.clear();
    expect(await adapter.keys()).toEqual([]);

    const tx = await adapter.beginTransaction();
    await tx.put('a', '1');
    await tx.put('b', '2');
    await tx.delete('a');
    await tx.commit();
    expect(await adapter.getItem('b')).toBe('2');
    expect(await adapter.hasItem('a')).toBe(false);
    await expect(tx.put('late', 'v')).rejects.toThrow('Transaction already settled');
    await expect(tx.delete('b')).rejects.toThrow('Transaction already settled');
    await expect(tx.commit()).rejects.toThrow('Transaction already settled');

    const rolled = await adapter.beginTransaction();
    await rolled.put('never', 'v');
    await rolled.rollback();
    expect(await adapter.hasItem('never')).toBe(false);
    await expect(rolled.commit()).rejects.toThrow('Transaction already settled');
  });

  it('maps read, keys, count and clear request errors with and without the browser error', async () => {
    const { factory, control } = createFakeIdb();
    installIdb(factory);
    const adapter = new IndexedDbStorageAdapter({ dbName: 'errors', storeName: 'e' });
    await adapter.initialize();

    control.getErrors.push({ error: new Error('read exploded') });
    await expect(adapter.getItem('k')).rejects.toThrow('read exploded');
    control.getErrors.push({ error: null });
    await expect(adapter.getItem('k')).rejects.toThrow(IDB_ERROR_MSG.readFallback);

    control.keysErrors.push({ error: new Error('keys exploded') });
    await expect(adapter.keys()).rejects.toThrow('keys exploded');
    control.keysErrors.push({ error: null });
    await expect(adapter.keys()).rejects.toThrow(IDB_ERROR_MSG.keysFallback);
    control.keysResultUndefined = true;
    expect(await adapter.keys()).toEqual([]);
    control.keysResultUndefined = false;

    control.countErrors.push({ error: new Error('count exploded') });
    await expect(adapter.hasItem('k')).rejects.toThrow('count exploded');
    control.countErrors.push({ error: null });
    await expect(adapter.hasItem('k')).rejects.toThrow(IDB_ERROR_MSG.countFallback);

    control.clearErrors.push({ error: new Error('clear exploded') });
    await expect(adapter.clear()).rejects.toThrow('clear exploded');
    control.clearErrors.push({ error: null });
    await expect(adapter.clear()).rejects.toThrow(IDB_ERROR_MSG.clearFallback);
  });

  it('retries a quota-refused write once after cleanup and rethrows without a hook or on retry failure', async () => {
    const { factory, control } = createFakeIdb();
    installIdb(factory);
    let cleanups = 0;
    const adapter = new IndexedDbStorageAdapter({
      dbName: 'quota',
      onQuotaExceeded: () => {
        cleanups += 1;
      },
    });
    control.quotaFailures = 1;
    await adapter.setItem('k', 'v');
    expect(cleanups).toBe(1);
    expect(await adapter.getItem('k')).toBe('v');

    control.quotaFailures = 1;
    const noHook = new IndexedDbStorageAdapter({ dbName: 'quota-no-hook' });
    await expect(noHook.setItem('k', 'v')).rejects.toThrow('quota exceeded');

    control.quotaFailures = 2;
    await expect(adapter.setItem('retry', 'v')).rejects.toThrow('quota exceeded');
    expect(cleanups).toBe(2);
  });

  it('rethrows transaction errors and aborts with the adapter sentences when the browser gives no error', async () => {
    const { factory, control } = createFakeIdb();
    installIdb(factory);
    const adapter = new IndexedDbStorageAdapter({ dbName: 'tx-fail' });
    await adapter.initialize();

    control.txErrorQueue.push(new Error('write exploded'));
    await expect(adapter.setItem('a', '1')).rejects.toThrow('write exploded');
    control.txErrorQueue.push(undefined);
    await expect(adapter.setItem('a', '1')).rejects.toThrow(IDB_ERROR_MSG.batchError);

    control.txAbortQueue.push(new Error('transaction aborted'));
    await expect(adapter.setItem('b', '2')).rejects.toThrow('transaction aborted');
    control.txAbortQueue.push(undefined);
    await expect(adapter.setItem('b', '2')).rejects.toThrow(IDB_ERROR_MSG.batchAbort);
  });

  it('resets after a VersionError, handling every deleteDatabase answer and a factory without deleteDatabase', async () => {
    const cases: Array<{ plan: DeletePlan | 'missing'; label: string }> = [
      { plan: 'success', label: 'success' },
      { plan: 'error', label: 'error' },
      { plan: 'blocked', label: 'blocked' },
      { plan: 'throw', label: 'throw' },
      { plan: 'missing', label: 'missing' },
    ];
    for (const { plan } of cases) {
      const { factory, control } = createFakeIdb({ withoutDeleteDatabase: plan === 'missing' });
      installIdb(factory);
      control.openPlan.push({ kind: 'versionError' }, { kind: 'ok' });
      if (plan !== 'missing') control.deletePlan.push(plan);
      const onVersionError = (dbName: string) => {
        expect(dbName).toBe(`db-${plan}`);
      };
      const adapter = new IndexedDbStorageAdapter({
        dbName: `db-${plan}`,
        onVersionError,
        resetOnVersionError: true,
      });
      await adapter.initialize();
      if (plan !== 'missing') expect(control.deleteCalls).toBe(1);
      await adapter.setItem('k', 'v');
      expect(await adapter.getItem('k')).toBe('v');
      expect(control.openArgs).toHaveLength(2);
    }

    const withoutHook = createFakeIdb();
    installIdb(withoutHook.factory);
    withoutHook.control.openPlan.push({ kind: 'versionError' }, { kind: 'ok' });
    const noHook = new IndexedDbStorageAdapter({
      dbName: 'reset-without-hook',
      resetOnVersionError: true,
    });
    await noHook.initialize();
    expect(withoutHook.control.deleteCalls).toBe(1);
    await noHook.setItem('k', 'v');
    expect(await noHook.getItem('k')).toBe('v');

    const { factory, control } = createFakeIdb();
    installIdb(factory);
    control.openPlan.push({ kind: 'versionError' });
    let hookSeen: unknown;
    const noReset = new IndexedDbStorageAdapter({
      dbName: 'no-reset',
      onVersionError: (_dbName, err) => {
        hookSeen = err;
      },
    });
    await expect(noReset.initialize()).rejects.toThrow('version mismatch');
    expect(hookSeen).toBeInstanceOf(Error);
  });

  it('rejects open errors, upgrade errors and non-VersionError failures without resetting', async () => {
    const { factory, control } = createFakeIdb();
    installIdb(factory);

    control.openPlan.push({ kind: 'error', error: 'plain failure' });
    await expect(new IndexedDbStorageAdapter({ dbName: 'string-err' }).initialize()).rejects.toBe(
      'plain failure'
    );

    control.openPlan.push({ kind: 'error', error: {} });
    await expect(new IndexedDbStorageAdapter({ dbName: 'no-name' }).initialize()).rejects.toEqual({});

    control.openPlan.push({ kind: 'errorNoError' });
    await expect(new IndexedDbStorageAdapter({ dbName: 'no-error' }).initialize()).rejects.toThrow(
      IDB_ERROR_MSG.openFallback
    );

    control.openPlan.push({ kind: 'throw', error: new Error('open threw') });
    await expect(new IndexedDbStorageAdapter({ dbName: 'throws' }).initialize()).rejects.toThrow(
      'open threw'
    );

    control.openPlan.push({ kind: 'upgradeError', error: new Error('upgrade threw') });
    await expect(new IndexedDbStorageAdapter({ dbName: 'upgrade' }).initialize()).rejects.toThrow(
      'upgrade threw'
    );

    const existing = createFakeIdb({ existingStore: true });
    installIdb(existing.factory);
    const adapter = new IndexedDbStorageAdapter({ dbName: 'existing', storeName: 'kept' });
    await adapter.initialize();
    await adapter.setItem('k', 'v');
    expect(await adapter.getItem('k')).toBe('v');
  });

  it('closes on versionchange only for the live database and treats close on an unopened adapter as safe', async () => {
    const { factory, dbs, control } = createFakeIdb();
    installIdb(factory);
    const adapter = new IndexedDbStorageAdapter({ dbName: 'versionchange' });
    await adapter.close();
    expect(control.openArgs).toHaveLength(0);

    await adapter.initialize();
    const first = dbs[0];
    await adapter.close();
    await adapter.initialize();
    const second = dbs[1];
    first.onversionchange?.();
    expect(first.closed).toBe(true);
    expect(second.closed).toBe(false);
    expect(await adapter.getItem('still-open')).toBeNull();
    expect(control.openArgs).toHaveLength(2);

    second.onversionchange?.();
    expect(second.closed).toBe(true);
    expect(await adapter.getItem('reopened')).toBeNull();
    expect(control.openArgs).toHaveLength(3);
    await adapter.close();
  });
});

describe('OpfsStorageAdapter arms', () => {
  it('reports support, refuses a missing or restricted directory API and initialises once', async () => {
    installStorage(undefined);
    const unsupported = new OpfsStorageAdapter();
    expect(await unsupported.isSupported()).toBe(false);
    await expect(unsupported.initialize()).rejects.toThrow('OPFS is not supported');

    installStorageGetter(() => {
      throw new Error('storage is blocked');
    });
    const restricted = new OpfsStorageAdapter();
    expect(await restricted.isSupported()).toBe(false);
    await expect(restricted.initialize()).rejects.toThrow('storage is blocked');
    installStorage(undefined);
    await expect(restricted.initialize()).rejects.toThrow('OPFS is not supported');

    let directoryCalls = 0;
    const { handle } = createMockOpfs();
    installStorage({
      getDirectory: async () => {
        directoryCalls += 1;
        return handle;
      },
    });
    const adapter = new OpfsStorageAdapter({ namespace: 'store/kv' });
    expect(adapter.name).toBe('opfs:store_kv');
    expect(await adapter.isSupported()).toBe(true);
    await adapter.initialize();
    await adapter.initialize();
    expect(directoryCalls).toBe(1);
  });

  it('round-trips text and binary, refuses empty and missing files, and reopens after close', async () => {
    const { handle, dir } = createMockOpfs();
    let directoryCalls = 0;
    installStorage({
      getDirectory: async () => {
        directoryCalls += 1;
        return handle;
      },
    });
    const adapter = new OpfsStorageAdapter();
    await adapter.setItem('greeting', 'hello');
    await adapter.setItem('raw', new Uint8Array([4, 5, 6]));
    expect(await adapter.getItem('greeting')).toBe('hello');
    expect(Array.from((await adapter.getItem('raw')) as Uint8Array)).toEqual([4, 5, 6]);
    expect(await adapter.getItem('missing')).toBeNull();
    expect(await adapter.hasItem('greeting')).toBe(true);
    expect(await adapter.hasItem('missing')).toBe(false);

    dir.files.set('kv_656d707479.bin', new Uint8Array());
    expect(await adapter.getItem('empty')).toBeNull();

    await adapter.removeItem('greeting');
    await expect(adapter.removeItem('never-there')).resolves.toBeUndefined();
    expect(await adapter.hasItem('greeting')).toBe(false);

    await adapter.close();
    expect(await adapter.getItem('raw')).not.toBeNull();
    expect(directoryCalls).toBe(2);
  });

  it('lists only valid key filenames, filters them, and answers empty without an entries API', async () => {
    const { handle, dir } = createMockOpfs();
    installStorage({ getDirectory: async () => handle });
    dir.files.set('kv_6161.bin', new Uint8Array());
    dir.files.set('kv_6162.bin', new Uint8Array());
    dir.files.set('kv_616161.bin', new Uint8Array());
    dir.files.set('notes.txt', new Uint8Array());
    dir.files.set('kv_abc.bin', new Uint8Array());
    dir.files.set('kv_zz.bin', new Uint8Array());
    const adapter = new OpfsStorageAdapter();
    expect(await adapter.keys()).toEqual(['aa', 'aaa', 'ab']);
    expect(await adapter.keys({ prefix: 'a', reverse: true })).toEqual(['ab', 'aaa', 'aa']);
    expect(await adapter.keys({ offset: 1, limit: 1 })).toEqual(['aaa']);
    expect(await adapter.getQuotaInfo()).toEqual({ bytesUsed: 0 });

    const bareHandle = {
      getDirectoryHandle: async () => bareHandle,
      getFileHandle: async () => {
        throw new Error('missing');
      },
      removeEntry: async () => {
        throw new Error('missing');
      },
    };
    installStorage({ getDirectory: async () => bareHandle });
    const bare = new OpfsStorageAdapter();
    expect(await bare.keys()).toEqual([]);
    await expect(bare.clear()).resolves.toBeUndefined();
  });

  it('clears only key files and ignores a concurrent delete', async () => {
    const { handle, dir } = createMockOpfs();
    installStorage({ getDirectory: async () => handle });
    dir.files.set('kv_6b.bin', new Uint8Array([1]));
    dir.files.set('kv_6a.bin', new Uint8Array([1]));
    dir.files.set('notes.txt', new Uint8Array([1]));
    const adapter = new OpfsStorageAdapter();
    await adapter.clear();
    expect(await adapter.keys()).toEqual([]);
    expect(dir.files.has('notes.txt')).toBe(true);

    const failingHandle = {
      getDirectoryHandle: async () => failingHandle,
      getFileHandle: async () => {
        throw new Error('missing');
      },
      async *entries() {
        yield ['kv_6b.bin', null] as [string, unknown];
        yield ['kv_6a.bin', null] as [string, unknown];
      },
      removeEntry: async (name: string) => {
        if (name === 'kv_6a.bin') throw new Error('already gone');
      },
    };
    installStorage({ getDirectory: async () => failingHandle });
    const failing = new OpfsStorageAdapter();
    await expect(failing.clear()).resolves.toBeUndefined();
  });

  it('purges tmp and retries once on quota refusal, warns when the retry is refused, and rethrows other failures', async () => {
    let purges = 0;
    const { handle, dir } = createMockOpfs({
      onCreateWritable: (_name, callIndex) => {
        if (callIndex === 1) return { quota: true };
        return undefined;
      },
      onRemoveEntry: (name) => {
        if (name === 'tmp') purges += 1;
      },
    });
    installStorage({ getDirectory: async () => handle });
    const adapter = new OpfsStorageAdapter();
    await adapter.setItem('k', 'v');
    expect(purges).toBe(1);
    expect(await adapter.getItem('k')).toBe('v');

    let hideDirectory = false;
    const failing = createMockOpfs({
      onFileHandle: () => {
        hideDirectory = true;
      },
      onCreateWritable: () => ({ quota: true }),
    });
    installStorage({
      getDirectory: async () => (hideDirectory ? undefined : failing.handle),
    });
    const warned = new OpfsStorageAdapter();
    await expect(warned.setItem('k', 'v')).rejects.toThrow('quota exceeded');
    expect(getStorageWarning()).toEqual({
      kind: 'write-refused',
      message: STORAGE_WARNING_TEXT['write-refused'],
    });

    const plain = createMockOpfs({
      onCreateWritable: () => ({ error: new Error('disk full') }),
    });
    installStorage({ getDirectory: async () => plain.handle });
    await expect(new OpfsStorageAdapter().setItem('k', 'v')).rejects.toThrow('disk full');
  });

  it('reports a zero or clamped browser quota estimate when the host answers oddly', async () => {
    const adapter = new OpfsStorageAdapter();
    const cases: Array<{ estimate: unknown; expected: Record<string, unknown> }> = [
      { estimate: undefined, expected: { bytesUsed: 0 } },
      {
        estimate: async () => {
          throw new Error('denied');
        },
        expected: { bytesUsed: 0 },
      },
      {
        estimate: async () => ({ usage: 'many', quota: 1000 }),
        expected: { bytesUsed: 0, bytesAvailable: 1000, quotaBytes: 1000, percentageUsed: 0 },
      },
      {
        estimate: async () => ({ usage: 300, quota: 'many' }),
        expected: { bytesUsed: 300, bytesAvailable: undefined, quotaBytes: undefined, percentageUsed: undefined },
      },
      {
        estimate: async () => ({ usage: 300, quota: 0 }),
        expected: { bytesUsed: 300, bytesAvailable: 0, quotaBytes: 0, percentageUsed: undefined },
      },
      {
        estimate: async () => ({ usage: 1200, quota: 1000 }),
        expected: { bytesUsed: 1200, bytesAvailable: 0, quotaBytes: 1000, percentageUsed: 100 },
      },
    ];
    for (const { estimate, expected } of cases) {
      installStorage(estimate ? { estimate } : {});
      expect(await adapter.getQuotaInfo()).toEqual(expected);
    }
  });
});

