/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * PART 1 — FOR HUMANS: The browser capability probes, driven with the browser edge the way a
 * restricted or older browser answers: the API is absent, the API throws, or the API is present.
 * PART 2 — FOR AI / DEVELOPERS:
 *
 * Proof suite for the remaining dark arms of `src/engine/storage/browserProbes.ts` (sweep 3, row
 * M5 E6). The module under test is never mocked; the stand-ins sit at the global edge only
 * (`globalThis.localStorage`, `sessionStorage`, `indexedDB`, `navigator`, `BroadcastChannel`,
 * `window`).
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  abortPendingWebLocks,
  acquireForegroundTransferLease,
  closeTrackedDb,
  getSafeBroadcastChannelCtor,
  getSafeIndexedDb,
  getSafeLocalStorage,
  getSafeSessionStorage,
  getSafeStorageManager,
  getSafeWebLocks,
  getTrackedActiveResourceCounts,
  hasActiveForegroundTransferLease,
  isIndexedDbBlockedError,
  isQuotaExceededError,
  probeBroadcastChannelSupport,
  probeLocalStorageSupport,
  registerIndexedDbOpfsDumper,
  registerPendingWebLockAbort,
  releaseOpenBroadcastChannels,
  releaseOpenIdbResources,
  resetForegroundTransferLeasesForTests,
  resetTrackedProbeResourcesForTests,
  trackActiveIdbConnection,
  trackActiveIdbTransaction,
  trackBroadcastChannel,
  triggerIndexedDbOpfsDump,
} from '../storage/browserProbes';

type SavedGlobal = { key: string; descriptor: PropertyDescriptor | undefined };

const savedGlobals: SavedGlobal[] = [];

function setGlobal(key: string, descriptor: PropertyDescriptor): void {
  savedGlobals.push({ key, descriptor: Object.getOwnPropertyDescriptor(globalThis, key) });
  Object.defineProperty(globalThis, key, { configurable: true, ...descriptor });
}

function setGlobalValue(key: string, value: unknown): void {
  setGlobal(key, { value, writable: true });
}

function setThrowingGlobal(key: string): void {
  setGlobal(key, {
    get() {
      throw new Error(`${key} blocked`);
    },
  });
}

function restoreGlobals(): void {
  for (const { key, descriptor } of savedGlobals.reverse()) {
    if (descriptor) {
      Object.defineProperty(globalThis, key, descriptor);
    } else {
      Reflect.deleteProperty(globalThis, key);
    }
  }
  savedGlobals.length = 0;
}

function makeStorage(overrides: Record<string, unknown> = {}): Storage {
  const store = new Map<string, string>();
  const storage = {
    length: 0,
    clear: () => store.clear(),
    key: () => null,
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => {
      store.set(k, v);
    },
    removeItem: (k: string) => {
      store.delete(k);
    },
    ...overrides,
  };
  return storage as unknown as Storage;
}

afterEach(() => {
  restoreGlobals();
  resetTrackedProbeResourcesForTests();
  resetForegroundTransferLeasesForTests();
  vi.restoreAllMocks();
});

describe('storage capability probes', () => {
  it('answers absent, window-fallback, present and throwing for localStorage', () => {
    setGlobalValue('window', undefined);
    setGlobalValue('localStorage', undefined);
    expect(getSafeLocalStorage()).toBeNull();

    const windowStore = makeStorage();
    setGlobalValue('window', { localStorage: windowStore });
    expect(getSafeLocalStorage('k')).toBe(windowStore);

    setGlobalValue('localStorage', {});
    expect(getSafeLocalStorage()).toBeNull();

    setThrowingGlobal('localStorage');
    expect(getSafeLocalStorage()).toBeNull();

    const throwingStore = makeStorage({
      getItem: () => {
        throw new Error('SecurityError');
      },
    });
    setGlobalValue('localStorage', throwingStore);
    setGlobalValue('window', undefined);
    expect(getSafeLocalStorage()).toBeNull();

    const goodStore = makeStorage();
    setGlobalValue('localStorage', goodStore);
    expect(getSafeLocalStorage('probe')).toBe(goodStore);
  });

  it('reports localStorage support absent, read-only, throwing and writable', () => {
    setGlobalValue('window', undefined);
    setGlobalValue('localStorage', undefined);
    expect(probeLocalStorageSupport()).toEqual({ available: false, writable: false });

    setGlobalValue('localStorage', makeStorage({ setItem: undefined }));
    expect(probeLocalStorageSupport()).toEqual({ available: true, writable: false });

    setGlobalValue(
      'localStorage',
      makeStorage({
        setItem: () => {
          throw new Error('QuotaExceededError');
        },
      })
    );
    expect(probeLocalStorageSupport()).toEqual({ available: true, writable: false });

    const writes: string[] = [];
    const goodStore = makeStorage({
      setItem: (k: string) => {
        writes.push(`set:${k}`);
      },
      removeItem: (k: string) => {
        writes.push(`remove:${k}`);
      },
    });
    setGlobalValue('localStorage', goodStore);
    expect(probeLocalStorageSupport('w', 'r')).toEqual({ available: true, writable: true });
    expect(writes).toEqual(['set:w', 'remove:w']);
  });

  it('answers absent, window-fallback, present and throwing for sessionStorage', () => {
    setGlobalValue('window', undefined);
    setGlobalValue('sessionStorage', undefined);
    expect(getSafeSessionStorage()).toBeNull();

    const windowStore = makeStorage();
    setGlobalValue('window', { sessionStorage: windowStore });
    expect(getSafeSessionStorage('k')).toBe(windowStore);

    setGlobalValue('sessionStorage', {});
    expect(getSafeSessionStorage()).toBeNull();

    setThrowingGlobal('sessionStorage');
    expect(getSafeSessionStorage()).toBeNull();

    const throwingStore = makeStorage({
      getItem: () => {
        throw new Error('SecurityError');
      },
    });
    setGlobalValue('sessionStorage', throwingStore);
    setGlobalValue('window', undefined);
    expect(getSafeSessionStorage()).toBeNull();

    const goodStore = makeStorage();
    setGlobalValue('sessionStorage', goodStore);
    expect(getSafeSessionStorage('probe')).toBe(goodStore);
  });

  it('answers absent, window-fallback, present and throwing for indexedDB', () => {
    const goodIdb = { open: vi.fn() } as unknown as IDBFactory;
    setGlobalValue('window', undefined);
    setGlobalValue('indexedDB', undefined);
    expect(getSafeIndexedDb()).toBeNull();

    setGlobalValue('window', { indexedDB: goodIdb });
    expect(getSafeIndexedDb()).toBe(goodIdb);

    setGlobalValue('indexedDB', {});
    expect(getSafeIndexedDb()).toBeNull();

    setGlobalValue('indexedDB', goodIdb);
    setGlobalValue('window', undefined);
    expect(getSafeIndexedDb()).toBe(goodIdb);

    setThrowingGlobal('indexedDB');
    expect(getSafeIndexedDb()).toBeNull();
  });

  it('answers storage manager and web locks absent, accidental, present and throwing', () => {
    setGlobalValue('navigator', undefined);
    expect(getSafeStorageManager()).toBeNull();
    expect(getSafeWebLocks()).toBeNull();

    setGlobalValue('navigator', {});
    expect(getSafeStorageManager()).toBeNull();
    expect(getSafeWebLocks()).toBeNull();

    setGlobalValue('navigator', { storage: 'not-an-object', locks: {} });
    expect(getSafeStorageManager()).toBeNull();
    expect(getSafeWebLocks()).toBeNull();

    const manager = { estimate: vi.fn() };
    const request = vi.fn();
    setGlobalValue('navigator', { storage: manager, locks: { request } });
    expect(getSafeStorageManager()).toBe(manager);
    expect(getSafeWebLocks()).toEqual({ request });

    setGlobalValue('navigator', {
      get storage() {
        throw new Error('blocked');
      },
    });
    expect(getSafeStorageManager()).toBeNull();

    setGlobalValue('navigator', {
      get locks() {
        throw new Error('blocked');
      },
    });
    expect(getSafeWebLocks()).toBeNull();

    setThrowingGlobal('navigator');
    expect(getSafeStorageManager()).toBeNull();
    expect(getSafeWebLocks()).toBeNull();
  });

  it('answers BroadcastChannel constructor absent, throwing and present', () => {
    setGlobalValue('BroadcastChannel', undefined);
    expect(getSafeBroadcastChannelCtor()).toBeNull();

    setGlobalValue('BroadcastChannel', 42);
    expect(getSafeBroadcastChannelCtor()).toBeNull();

    class FakeChannel {
      static closed: string[] = [];
      constructor(readonly name: string) {}
      postMessage(): void {}
      addEventListener(): void {}
      removeEventListener(): void {}
      dispatchEvent(): boolean {
        return true;
      }
      close(): void {
        FakeChannel.closed.push(this.name);
      }
    }
    setGlobalValue('BroadcastChannel', FakeChannel);
    expect(getSafeBroadcastChannelCtor()).toBe(FakeChannel);

    setThrowingGlobal('BroadcastChannel');
    expect(getSafeBroadcastChannelCtor()).toBeNull();
  });

  it('probes BroadcastChannel absent, throwing on construct, present and throwing on close', () => {
    setGlobalValue('BroadcastChannel', undefined);
    expect(probeBroadcastChannelSupport()).toBe(false);

    const closed: string[] = [];
    class GoodChannel {
      constructor(readonly name: string) {}
      close(): void {
        closed.push(this.name);
      }
    }
    setGlobalValue('BroadcastChannel', GoodChannel);
    expect(probeBroadcastChannelSupport('probe-channel')).toBe(true);
    expect(closed).toEqual(['probe-channel']);

    class CloseThrowsChannel {
      constructor(readonly name: string) {}
      close(): void {
        throw new Error('close failed');
      }
    }
    setGlobalValue('BroadcastChannel', CloseThrowsChannel);
    expect(probeBroadcastChannelSupport('probe-channel')).toBe(true);

    class ConstructThrowsChannel {
      constructor() {
        throw new Error('blocked');
      }
      close(): void {}
    }
    setGlobalValue('BroadcastChannel', ConstructThrowsChannel);
    expect(probeBroadcastChannelSupport()).toBe(false);
  });
});

describe('error classifiers', () => {
  it('answers non-objects and code 22 in the quota classifier', () => {
    expect(isQuotaExceededError(null)).toBe(false);
    expect(isQuotaExceededError(undefined)).toBe(false);
    expect(isQuotaExceededError('quota')).toBe(false);
    expect(isQuotaExceededError(22)).toBe(false);
    expect(isQuotaExceededError({ code: 22 })).toBe(true);
    expect(isQuotaExceededError({ name: 'QuotaExceededError' })).toBe(true);
    expect(isQuotaExceededError({ message: 'over quota' })).toBe(true);
  });

  it('answers falsy, string, name-only and message-only in the blocked classifier', () => {
    expect(isIndexedDbBlockedError(null)).toBe(false);
    expect(isIndexedDbBlockedError(undefined)).toBe(false);
    expect(isIndexedDbBlockedError('')).toBe(false);
    expect(isIndexedDbBlockedError(0)).toBe(false);
    expect(isIndexedDbBlockedError('private browsing')).toBe(true);
    expect(isIndexedDbBlockedError('ordinary text')).toBe(false);
    expect(isIndexedDbBlockedError({ name: 'SecurityError' })).toBe(true);
    expect(isIndexedDbBlockedError({ message: 'lockdown mode' })).toBe(true);
    expect(isIndexedDbBlockedError({ name: 'TypeError', message: 'bad arg' })).toBe(false);
  });
});

describe('active resource tracking and cleanup', () => {
  it('tracks an IDB connection, runs its prior version handler and closes on versionchange', () => {
    expect(() => trackActiveIdbConnection(null)()).not.toThrow();
    expect(() => trackActiveIdbConnection(undefined)()).not.toThrow();

    const close = vi.fn();
    const prev = vi.fn(() => {
      throw new Error('prior handler');
    });
    const db = { close, onversionchange: prev } as unknown as IDBDatabase;
    const untrack = trackActiveIdbConnection(db);
    expect(getTrackedActiveResourceCounts().idbConnections).toBe(1);

    const handler = db.onversionchange as (ev: IDBVersionChangeEvent) => void;
    expect(() => handler({} as IDBVersionChangeEvent)).not.toThrow();
    expect(prev).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledTimes(1);
    expect(getTrackedActiveResourceCounts().idbConnections).toBe(0);
    untrack();
  });

  it('swallows a version handler that is not a function and a throwing close', () => {
    const throwingDb = {
      onversionchange: 'not-a-function',
      close: () => {
        throw new Error('already closed');
      },
    } as unknown as IDBDatabase;
    trackActiveIdbConnection(throwingDb);
    const handler = throwingDb.onversionchange as unknown as (ev: IDBVersionChangeEvent) => void;
    expect(() => handler({} as IDBVersionChangeEvent)).not.toThrow();
    expect(getTrackedActiveResourceCounts().idbConnections).toBe(0);
  });

  it('survives a connection that refuses onversionchange and still tracks it', () => {
    const getterThrows = {
      get onversionchange(): ((ev: IDBVersionChangeEvent) => void) | null {
        throw new Error('read only');
      },
      set onversionchange(_value: ((ev: IDBVersionChangeEvent) => void) | null) {
        throw new Error('read only');
      },
      close: vi.fn(),
    } as unknown as IDBDatabase;
    const untrack1 = trackActiveIdbConnection(getterThrows);
    expect(getTrackedActiveResourceCounts().idbConnections).toBe(1);
    untrack1();
    expect(getTrackedActiveResourceCounts().idbConnections).toBe(0);

    const setterThrows = {
      onversionchange: null,
      close: vi.fn(),
    };
    Object.defineProperty(setterThrows, 'onversionchange', {
      get: () => null,
      set: () => {
        throw new Error('cannot set');
      },
      configurable: true,
    });
    const untrack2 = trackActiveIdbConnection(setterThrows as unknown as IDBDatabase);
    expect(getTrackedActiveResourceCounts().idbConnections).toBe(1);
    untrack2();
    expect(getTrackedActiveResourceCounts().idbConnections).toBe(0);
  });

  it('closes tracked connections through closeTrackedDb and ignores a missing one', () => {
    expect(() => closeTrackedDb(null)).not.toThrow();
    expect(() => closeTrackedDb(undefined)).not.toThrow();

    const close = vi.fn();
    const db = { close, onversionchange: null } as unknown as IDBDatabase;
    trackActiveIdbConnection(db);
    closeTrackedDb(db);
    expect(close).toHaveBeenCalledTimes(1);
    expect(getTrackedActiveResourceCounts().idbConnections).toBe(0);

    const throwing = {
      close: () => {
        throw new Error('close failed');
      },
    } as unknown as IDBDatabase;
    trackActiveIdbConnection(throwing);
    expect(() => closeTrackedDb(throwing)).not.toThrow();
    expect(getTrackedActiveResourceCounts().idbConnections).toBe(0);
  });

  it('tracks IDB transactions, cleans up on events, and records release counts', () => {
    expect(() => trackActiveIdbTransaction(null)()).not.toThrow();
    expect(() => trackActiveIdbTransaction(undefined)()).not.toThrow();

    const listeners = new Map<string, () => void>();
    const tx = {
      addEventListener: (type: string, listener: () => void) => {
        listeners.set(type, listener);
      },
    } as unknown as IDBTransaction;
    trackActiveIdbTransaction(tx);
    expect(getTrackedActiveResourceCounts().idbTransactions).toBe(1);
    listeners.get('complete')?.();
    expect(getTrackedActiveResourceCounts().idbTransactions).toBe(0);

    const throwingAttach = {
      addEventListener: () => {
        throw new Error('no listeners');
      },
    } as unknown as IDBTransaction;
    const cleanup = trackActiveIdbTransaction(throwingAttach);
    expect(getTrackedActiveResourceCounts().idbTransactions).toBe(1);
    cleanup();
    expect(getTrackedActiveResourceCounts().idbTransactions).toBe(0);

    const noAbort = {} as unknown as IDBTransaction;
    const abort = vi.fn();
    const abortThrows = {
      abort: () => {
        throw new Error('inactive');
      },
    } as unknown as IDBTransaction;
    trackActiveIdbTransaction(noAbort);
    trackActiveIdbTransaction({ abort } as unknown as IDBTransaction);
    trackActiveIdbTransaction(abortThrows);

    const noClose = {} as unknown as IDBDatabase;
    const close = vi.fn();
    const closeThrows = {
      close: () => {
        throw new Error('already closed');
      },
    } as unknown as IDBDatabase;
    trackActiveIdbConnection(noClose);
    trackActiveIdbConnection({ close } as unknown as IDBDatabase);
    trackActiveIdbConnection(closeThrows);

    expect(releaseOpenIdbResources()).toEqual({ transactionsAborted: 1, connectionsClosed: 1 });
    expect(abort).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledTimes(1);
    expect(getTrackedActiveResourceCounts()).toMatchObject({
      idbConnections: 0,
      idbTransactions: 0,
      broadcastChannels: 0,
    });
  });

  it('tracks broadcast channels and releases them with throwing callbacks and close edges', () => {
    expect(() => trackBroadcastChannel(null)()).not.toThrow();
    expect(() => trackBroadcastChannel(undefined)()).not.toThrow();

    const channel = {} as unknown as BroadcastChannel;
    const untrack = trackBroadcastChannel(channel);
    expect(getTrackedActiveResourceCounts().broadcastChannels).toBe(1);
    untrack();
    expect(getTrackedActiveResourceCounts().broadcastChannels).toBe(0);

    const forceClose = vi.fn();
    const close = vi.fn();
    trackBroadcastChannel({ close } as unknown as BroadcastChannel, forceClose);

    const throwingCallback = {
      close: vi.fn(),
    } as unknown as BroadcastChannel;
    trackBroadcastChannel(throwingCallback, () => {
      throw new Error('callback failed');
    });

    const closeThrows = {
      close: () => {
        throw new Error('close failed');
      },
    } as unknown as BroadcastChannel;
    trackBroadcastChannel(closeThrows);

    trackBroadcastChannel({} as unknown as BroadcastChannel, () => {});

    expect(releaseOpenBroadcastChannels()).toBe(3);
    expect(forceClose).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledTimes(1);
    expect(throwingCallback.close).toHaveBeenCalledTimes(1);
    expect(getTrackedActiveResourceCounts().broadcastChannels).toBe(0);
  });

  it('aborts pending web locks and ignores a throwing aborter', () => {
    const good = vi.fn();
    const bad = vi.fn(() => {
      throw new Error('abort failed');
    });
    registerPendingWebLockAbort(good);
    registerPendingWebLockAbort(bad);
    expect(abortPendingWebLocks()).toBe(1);
    expect(good).toHaveBeenCalledTimes(1);
    expect(bad).toHaveBeenCalledTimes(1);
    expect(abortPendingWebLocks()).toBe(0);
  });

  it('releases a foreground transfer lease once and reports live counts', () => {
    const first = acquireForegroundTransferLease();
    const second = acquireForegroundTransferLease();
    expect(hasActiveForegroundTransferLease()).toBe(true);
    expect(getTrackedActiveResourceCounts().activeForegroundTransferLeases).toBe(2);
    expect(getTrackedActiveResourceCounts()).toEqual({
      idbConnections: 0,
      idbTransactions: 0,
      broadcastChannels: 0,
      pendingWebLocks: 0,
      activeForegroundTransferLeases: 2,
    });

    first();
    first();
    expect(getTrackedActiveResourceCounts().activeForegroundTransferLeases).toBe(1);
    second();
    expect(hasActiveForegroundTransferLease()).toBe(false);
    expect(getTrackedActiveResourceCounts()).toMatchObject({
      idbConnections: 0,
      idbTransactions: 0,
      broadcastChannels: 0,
    });
  });

  it('dispatches the registered IndexedDB OPFS dumper and swallows its failures', async () => {
    triggerIndexedDbOpfsDump('db', 'reason');

    const seen: string[] = [];
    registerIndexedDbOpfsDumper(async (dbName, reason) => {
      seen.push(`${dbName}:${reason}`);
    });
    triggerIndexedDbOpfsDump('db', 'quota');
    await Promise.resolve();
    expect(seen).toEqual(['db:quota']);

    registerIndexedDbOpfsDumper(() => Promise.reject(new Error('dump failed')));
    expect(() => triggerIndexedDbOpfsDump('db', 'reject')).not.toThrow();
    await Promise.resolve();

    registerIndexedDbOpfsDumper(() => {
      throw new Error('sync dump failed');
    });
    expect(() => triggerIndexedDbOpfsDump('db', 'throw')).not.toThrow();

    registerIndexedDbOpfsDumper(null);
    triggerIndexedDbOpfsDump('db', 'none');
  });
});
