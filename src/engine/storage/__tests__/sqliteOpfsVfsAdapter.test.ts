/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * S1 acceptance tests: `probeOpfsSahPoolVfs()` answers false for an absent browser surface, false
 * for a throwing getter and true for a present one; `SqliteOpfsVfsAdapter` initializes against a
 * fake VFS with `clearOnInit: false` and round-trips entries; the probe-gated loader returns null
 * without importing the driver when the probe fails and only reaches the driver through its branch.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MemoryStorageAdapter } from '../browserStorageAdapters';
import { probeOpfsSahPoolVfs } from '../opfsSahPoolProbe';
import {
  SqliteOpfsVfsAdapter,
  type SahPoolDatabaseLike,
  type SahPoolUtilLike,
  type Sqlite3PoolModuleLike,
} from '../sqliteOpfsVfsAdapter';
import { createSqliteOpfsVfsAdapterOnProbe } from '../sqliteOpfsVfsLoader';

function stubPresentSurface(): void {
  vi.stubGlobal('Worker', class WorkerStub {});
  vi.stubGlobal('navigator', { storage: { getDirectory: async () => ({}) } });
  vi.stubGlobal('FileSystemFileHandle', {
    prototype: { createSyncAccessHandle: async () => ({}) },
  });
}

function createFakePool(options: {
  integrityResult?: string;
  initialMeta?: Record<string, string>;
  initialRows?: Record<string, { value: Uint8Array; encoding: string }>;
} = {}): {
  pool: SahPoolUtilLike & {
    pauseVfs: ReturnType<typeof vi.fn>;
    unpauseVfs: ReturnType<typeof vi.fn>;
    removeVfs: ReturnType<typeof vi.fn>;
  };
  closed: { value: boolean };
  meta: Map<string, string>;
  rows: Map<string, { value: Uint8Array; encoding: string }>;
} {
  const rows = new Map<string, { value: Uint8Array; encoding: string }>(
    Object.entries(options.initialRows ?? {})
  );
  const meta = new Map<string, string>(Object.entries(options.initialMeta ?? {}));
  const closed = { value: false };
  const integrityResult = options.integrityResult ?? 'ok';

  class FakeDb implements SahPoolDatabaseLike {
    public exec(opts: {
      sql: string;
      bind?: unknown[];
      rowMode?: 'array';
      callback?: (row: unknown[]) => void;
    }): unknown {
      if (closed.value) throw new Error('database is closed');
      const { sql, bind = [], callback } = opts;
      if (sql === 'PRAGMA integrity_check') {
        callback?.([integrityResult]);
        return undefined;
      }
      if (sql.startsWith('CREATE TABLE')) return undefined;
      if (sql === 'SELECT COUNT(*) FROM kv_store') {
        callback?.([rows.size]);
        return undefined;
      }
      if (sql === 'SELECT key, value FROM pool_meta') {
        for (const [k, v] of meta) callback?.([k, v]);
        return undefined;
      }
      if (sql.startsWith('INSERT INTO pool_meta')) {
        meta.set(String(bind[0]), String(bind[1]));
        return undefined;
      }
      if (sql.startsWith('INSERT INTO kv_store')) {
        const key = String(bind[0]);
        const value =
          bind[1] instanceof Uint8Array
            ? bind[1]
            : new Uint8Array(bind[1] as ArrayLike<number>);
        rows.set(key, { value, encoding: String(bind[2]) });
        return undefined;
      }
      if (sql.startsWith('DELETE FROM kv_store WHERE key')) {
        rows.delete(String(bind[0]));
        return undefined;
      }
      if (sql.startsWith('DELETE FROM kv_store')) {
        rows.clear();
        return undefined;
      }
      if (sql.startsWith('SELECT encoding, value')) {
        const row = rows.get(String(bind[0]));
        if (row && callback) callback([row.encoding, row.value]);
        return undefined;
      }
      if (sql === 'SELECT key, encoding, value FROM kv_store ORDER BY key') {
        for (const key of [...rows.keys()].sort()) {
          const row = rows.get(key)!;
          callback?.([key, row.encoding, row.value]);
        }
        return undefined;
      }
      if (sql.startsWith('SELECT key FROM kv_store')) {
        for (const key of [...rows.keys()].sort()) callback?.([key]);
        return undefined;
      }
      if (sql.startsWith('SELECT 1 FROM kv_store')) {
        if (rows.has(String(bind[0]))) callback?.([1]);
        return undefined;
      }
      if (sql.startsWith('SELECT COALESCE(SUM')) {
        let total = 0;
        for (const [key, row] of rows) total += key.length + row.value.byteLength;
        callback?.([total]);
        return undefined;
      }
      throw new Error(`unexpected SQL: ${sql}`);
    }

    public close(): void {
      closed.value = true;
    }
  }

  const pauseVfs = vi.fn();
  const unpauseVfs = vi.fn();
  const removeVfs = vi.fn();
  return {
    pool: { OpfsSAHPoolDb: FakeDb, pauseVfs, unpauseVfs, removeVfs },
    closed,
    meta,
    rows,
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('probeOpfsSahPoolVfs', () => {
  it('answers false when the required browser surface is absent', () => {
    vi.stubGlobal('Worker', undefined);
    vi.stubGlobal('navigator', {});
    vi.stubGlobal('FileSystemFileHandle', undefined);
    expect(probeOpfsSahPoolVfs()).toBe(false);
  });

  it('answers false when a getter throws in a restricted browser', () => {
    const original = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      get() {
        throw new Error('blocked');
      },
    });
    try {
      expect(probeOpfsSahPoolVfs()).toBe(false);
    } finally {
      if (original) Object.defineProperty(globalThis, 'navigator', original);
      else Reflect.deleteProperty(globalThis, 'navigator');
    }
  });

  it('answers true when worker, getDirectory and createSyncAccessHandle are present', () => {
    stubPresentSurface();
    expect(probeOpfsSahPoolVfs()).toBe(true);
  });
});

describe('SqliteOpfsVfsAdapter against a fake VFS', () => {
  it('initializes with clearOnInit false and round-trips entries', async () => {
    stubPresentSurface();
    const { pool, closed } = createFakePool();
    const install = vi.fn(async (_opts: { clearOnInit?: boolean }) => pool);
    const fakeSqlite3: Sqlite3PoolModuleLike = { installOpfsSAHPoolVfs: install };
    const adapter = new SqliteOpfsVfsAdapter({
      namespace: 's1_test',
      loadSqlite3: async () => fakeSqlite3,
    });

    await adapter.initialize();

    expect(install).toHaveBeenCalledTimes(1);
    expect(install.mock.calls[0]?.[0]).toMatchObject({ clearOnInit: false });
    expect(await adapter.isSupported()).toBe(true);
    expect(await adapter.getItem('missing')).toBeNull();

    await adapter.setItem('text-key', 'hello keeper');
    await adapter.setItem('bytes-key', new Uint8Array([1, 2, 3]));
    expect(await adapter.getItem('text-key')).toBe('hello keeper');
    expect(await adapter.getItem('bytes-key')).toEqual(new Uint8Array([1, 2, 3]));
    expect(await adapter.keys()).toEqual(['bytes-key', 'text-key']);
    expect(await adapter.hasItem('text-key')).toBe(true);

    const quota = await adapter.getQuotaInfo();
    expect(quota.bytesUsed).toBeGreaterThan(0);

    await adapter.removeItem('text-key');
    expect(await adapter.hasItem('text-key')).toBe(false);
    await adapter.clear();
    expect(await adapter.keys()).toEqual([]);

    await adapter.close();
    expect(closed.value).toBe(true);
  });

  it('refuses to initialize when the probe answers false', async () => {
    vi.stubGlobal('Worker', undefined);
    vi.stubGlobal('navigator', {});
    vi.stubGlobal('FileSystemFileHandle', undefined);
    const install = vi.fn();
    const adapter = new SqliteOpfsVfsAdapter({
      loadSqlite3: async () => ({ installOpfsSAHPoolVfs: install }),
    });
    await expect(adapter.initialize()).rejects.toThrow('not supported');
    expect(install).not.toHaveBeenCalled();
  });
});

describe('createSqliteOpfsVfsAdapterOnProbe', () => {
  it('returns null without loading the driver when the probe fails', async () => {
    vi.stubGlobal('Worker', undefined);
    vi.stubGlobal('navigator', {});
    vi.stubGlobal('FileSystemFileHandle', undefined);
    expect(await createSqliteOpfsVfsAdapterOnProbe({ namespace: 'probe_no' })).toBeNull();
  });

  it('returns an adapter inside the passing probe branch', async () => {
    stubPresentSurface();
    const { pool } = createFakePool();
    const adapter = await createSqliteOpfsVfsAdapterOnProbe({
      namespace: 'probe_yes',
      loadSqlite3: async () => ({ installOpfsSAHPoolVfs: async () => pool }),
    });
    expect(adapter).toBeInstanceOf(SqliteOpfsVfsAdapter);
    await adapter?.initialize();
    await adapter?.setItem('k', 'v');
    expect(await adapter?.getItem('k')).toBe('v');
  });
});

describe('SqliteOpfsVfsAdapter S3 snapshot interchange & format refusal', () => {
  it('writes ${namespace}.sqlite on pause/close/hidden with pauseVfs/unpauseVfs and bumps epoch', async () => {
    stubPresentSurface();
    const { pool } = createFakePool();
    const snapshotAdapter = new MemoryStorageAdapter();
    await snapshotAdapter.initialize();

    const adapter = new SqliteOpfsVfsAdapter({
      namespace: 's3_sync',
      snapshotAdapter,
      loadSqlite3: async () => ({ installOpfsSAHPoolVfs: async () => pool }),
    });
    await adapter.initialize();
    await adapter.setItem('herd', 'goat-1');
    const metaAfterWrite = await adapter.getPoolMeta();
    expect(metaAfterWrite.epoch).toBe(1);
    expect(metaAfterWrite.formatVersion).toBe(1);

    await adapter.handleVisibilityHidden();
    expect(pool.pauseVfs).toHaveBeenCalledTimes(1);
    expect(pool.unpauseVfs).toHaveBeenCalledTimes(1);
    const snapRaw = await snapshotAdapter.getItem('s3_sync.sqlite');
    expect(typeof snapRaw).toBe('string');
    const snap = JSON.parse(snapRaw as string);
    expect(snap.epoch).toBe(1);
    expect(snap.formatVersion).toBe(1);
    expect(snap.entries).toEqual([{ key: 'herd', encoding: 'utf8', value: 'goat-1' }]);

    await adapter.setItem('herd', 'goat-2');
    await adapter.close();
    expect(pool.pauseVfs).toHaveBeenCalledTimes(2);
    expect(pool.unpauseVfs).toHaveBeenCalledTimes(2);
    expect(pool.removeVfs).not.toHaveBeenCalled();
    const snapAfterClose = JSON.parse((await snapshotAdapter.getItem('s3_sync.sqlite')) as string);
    expect(snapAfterClose.epoch).toBe(2);
    expect(snapAfterClose.entries).toEqual([{ key: 'herd', encoding: 'utf8', value: 'goat-2' }]);
  });

  it('imports a newer snapshot on open instead of serving stale pool data', async () => {
    stubPresentSurface();
    const { pool } = createFakePool({
      initialMeta: { epoch: '1', format_version: '1' },
      initialRows: { k: { encoding: 'utf8', value: new TextEncoder().encode('stale') } },
    });
    const snapshotAdapter = new MemoryStorageAdapter();
    await snapshotAdapter.initialize();
    await snapshotAdapter.setItem(
      's3_import.sqlite',
      JSON.stringify({
        kind: 'opfs-sahpool-snapshot',
        namespace: 's3_import',
        epoch: 4,
        formatVersion: 1,
        entries: [{ key: 'k', encoding: 'utf8', value: 'fresh-from-snapshot' }],
      })
    );

    const adapter = new SqliteOpfsVfsAdapter({
      namespace: 's3_import',
      snapshotAdapter,
      loadSqlite3: async () => ({ installOpfsSAHPoolVfs: async () => pool }),
    });
    await adapter.initialize();
    expect(await adapter.getItem('k')).toBe('fresh-from-snapshot');
    expect((await adapter.getPoolMeta()).epoch).toBe(4);
    expect(pool.pauseVfs).toHaveBeenCalledTimes(1);
    expect(pool.unpauseVfs).toHaveBeenCalledTimes(1);
  });

  it('refuses a pool stamped with a newer formatVersion and leaves it untouched', async () => {
    stubPresentSurface();
    const { pool, closed, rows } = createFakePool({
      initialMeta: { epoch: '2', format_version: '99' },
      initialRows: { k: { encoding: 'utf8', value: new TextEncoder().encode('keep-me') } },
    });

    const adapter = new SqliteOpfsVfsAdapter({
      namespace: 's3_newer',
      supportedFormatVersion: 1,
      loadSqlite3: async () => ({ installOpfsSAHPoolVfs: async () => pool }),
    });

    await expect(adapter.initialize()).rejects.toThrow(/newer format version 99/i);
    expect(closed.value).toBe(true);
    expect(pool.removeVfs).not.toHaveBeenCalled();
    expect(rows.has('k')).toBe(true);
  });
});

describe('SqliteOpfsVfsAdapter S4 integrity check', () => {
  it('rejects a pool that fails PRAGMA integrity_check without deleting the pool directory', async () => {
    stubPresentSurface();
    const { pool, closed } = createFakePool({ integrityResult: 'malformed database' });

    const adapter = new SqliteOpfsVfsAdapter({
      namespace: 's4_bad_integrity',
      loadSqlite3: async () => ({ installOpfsSAHPoolVfs: async () => pool }),
    });

    await expect(adapter.initialize()).rejects.toThrow(/PRAGMA integrity_check/i);
    expect(closed.value).toBe(true);
    expect(pool.removeVfs).not.toHaveBeenCalled();
  });
});
