/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * PART 1 — FOR HUMANS: A faster SQLite store that keeps the database in the browser's private file
 * system. It is never loaded unless the browser passes the fast-storage check and the app asks for
 * it by a lazy import; it keeps the same simple get/save/remove rules as every other store.
 * PART 2 — FOR AI / DEVELOPERS:
 *
 * Incremental OPFS SQLite driver (`@engine/storage/sqliteOpfsVfsAdapter.ts`, S1).
 * Implements the unchanged `IStorageAdapter` over `installOpfsSAHPoolVfs` from
 * `@sqlite.org/sqlite-wasm`, with `clearOnInit: false` so a failed or fresh open can never wipe an
 * existing pool. The package is loaded only inside `initialize()` through `await import()`; no
 * static import of the package or of this module is allowed (`verify:layers`, S5). The wasm binary
 * is served as `sqlite3.wasm` from the consuming app's public `sqlite-wasm` folder with no CDN
 * fallback, and its URL follows `import.meta.env.BASE_URL` for subpath builds.
 *
 * The pool stores one SQLite database (`/<namespace>.sqlite`) with a single `kv_store` table:
 * `key TEXT PRIMARY KEY, value BLOB NOT NULL, encoding TEXT NOT NULL` (`utf8` or `binary`).
 * `close()` closes the database handle only; it never calls `removeVfs()` and never deletes the
 * pool directory. The driver is still unreachable from `createResilientStorageAdapter`; the probe
 * branch that can reach it lives in `sqliteOpfsVfsLoader.ts`.
 */
import { bytesToUtf8String, utf8StringToBytes } from '../binaryEncoding';
import type { IStorageAdapter, StorageCapabilities, StorageFilterOptions, StorageQuotaInfo } from './storageAdapter.interface';
import { filterAndSliceKeys } from './storageKeyFilter';
import { probeOpfsSahPoolVfs } from './opfsSahPoolProbe';

const DEFAULT_VFS_NAME = 'opfs-sahpool';
const DEFAULT_CAPACITY = 6;
export const CURRENT_POOL_FORMAT_VERSION = 1;
const DEFAULT_SNAPSHOT_THROTTLE_MS = 5000;

/** Minimal shape of one sqlite3.oo1 database handle used here (real one comes from sqlite-wasm). */
export interface SahPoolDatabaseLike {
  exec(opts: {
    sql: string;
    bind?: unknown[];
    rowMode?: 'array';
    callback?: (row: unknown[]) => void;
  }): unknown;
  close(): void;
}

/** Minimal shape of the pool utility `installOpfsSAHPoolVfs()` resolves to. */
export interface SahPoolUtilLike {
  OpfsSAHPoolDb: new (filename: string) => SahPoolDatabaseLike;
  pauseVfs?: () => void | Promise<void>;
  unpauseVfs?: () => void | Promise<void>;
  removeVfs?: () => void | Promise<void>;
}

/** Minimal shape of the sqlite3 module needed to install the pool VFS. */
export interface Sqlite3PoolModuleLike {
  installOpfsSAHPoolVfs(opts: {
    clearOnInit?: boolean;
    name?: string;
    directory?: string;
    initialCapacity?: number;
  }): Promise<SahPoolUtilLike>;
}

export interface PoolMeta {
  epoch: number;
  formatVersion: number;
}

export interface PoolSnapshotPayload {
  kind: 'opfs-sahpool-snapshot';
  namespace: string;
  epoch: number;
  formatVersion: number;
  entries: Array<{ key: string; encoding: 'utf8' | 'binary'; value: string }>;
}

export interface SqliteOpfsVfsOptions {
  namespace?: string;
  initialCapacity?: number;
  /** Maximum pool format version this build can open; newer pools are refused untouched. */
  supportedFormatVersion?: number;
  /** Optional backing adapter where `${namespace}.sqlite` snapshot interchange is persisted. */
  snapshotAdapter?: IStorageAdapter;
  /** Throttle window (ms) for background snapshot writes after mutations. */
  snapshotThrottleMs?: number;
  /** Optional callback invoked whenever a snapshot write is triggered (pause, close, hidden, throttle). */
  onWriteSnapshot?: (info: {
    namespace: string;
    snapshotKey: string;
    epoch: number;
    formatVersion: number;
  }) => Promise<void> | void;
  /** Test hook: replaces the lazy `await import('@sqlite.org/sqlite-wasm')` loader. */
  loadSqlite3?: () => Promise<Sqlite3PoolModuleLike>;
  /** Optional override for the served wasm URL; defaults to `<base>sqlite-wasm/sqlite3.wasm`. */
  wasmUrl?: string;
}

function resolveWasmUrl(file: string): string {
  const env = (import.meta as ImportMeta & { env?: { BASE_URL?: string } }).env;
  const base = env?.BASE_URL && env.BASE_URL.trim() !== '' ? env.BASE_URL : '/';
  return `${base.endsWith('/') ? base : `${base}/`}sqlite-wasm/${file}`;
}

function encodeBinaryToHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.byteLength; i += 1) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out;
}

function decodeHexToBinary(hex: string): Uint8Array {
  const len = Math.floor(hex.length / 2);
  const out = new Uint8Array(len);
  for (let i = 0; i < len; i += 1) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16) || 0;
  }
  return out;
}

export class SqliteOpfsVfsAdapter implements IStorageAdapter {
  public readonly name: string;
  public readonly capabilities: StorageCapabilities = {
    driver: 'opfs',
    isPersistent: true,
    supportsBinary: true,
    supportsTransactions: false,
    supportsFlush: true,
    supportsClose: true,
    supportsQuerying: false,
    supportsStreaming: false,
  };

  private readonly namespace: string;
  private readonly databaseName: string;
  private readonly snapshotKey: string;
  private readonly initialCapacity: number;
  private readonly supportedFormatVersion: number;
  private readonly snapshotAdapter?: IStorageAdapter;
  private readonly snapshotThrottleMs: number;
  private readonly onWriteSnapshot?: SqliteOpfsVfsOptions['onWriteSnapshot'];
  private readonly loadSqlite3?: () => Promise<Sqlite3PoolModuleLike>;
  private readonly wasmUrl?: string;
  private pool: SahPoolUtilLike | null = null;
  private db: SahPoolDatabaseLike | null = null;
  private epoch = 0;
  private formatVersion = CURRENT_POOL_FORMAT_VERSION;
  private throttleTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(options: SqliteOpfsVfsOptions = {}) {
    this.namespace = (options.namespace || 'core_kv').replace(/[^a-zA-Z0-9_-]/g, '_');
    this.databaseName = `/${this.namespace}.sqlite`;
    this.snapshotKey = `${this.namespace}.sqlite`;
    this.initialCapacity = options.initialCapacity ?? DEFAULT_CAPACITY;
    this.supportedFormatVersion = options.supportedFormatVersion ?? CURRENT_POOL_FORMAT_VERSION;
    this.snapshotAdapter = options.snapshotAdapter;
    this.snapshotThrottleMs = options.snapshotThrottleMs ?? DEFAULT_SNAPSHOT_THROTTLE_MS;
    this.onWriteSnapshot = options.onWriteSnapshot;
    this.loadSqlite3 = options.loadSqlite3;
    this.wasmUrl = options.wasmUrl;
    this.name = `opfs-sahpool:${this.namespace}`;
  }

  public async isSupported(): Promise<boolean> {
    return probeOpfsSahPoolVfs();
  }

  public async initialize(): Promise<void> {
    if (this.db) return;
    if (!probeOpfsSahPoolVfs()) {
      throw new Error('OPFS SAH-pool VFS is not supported in this runtime');
    }
    if (!this.pool) {
      const sqlite3 = await this.loadModule();
      this.pool = await sqlite3.installOpfsSAHPoolVfs({
        clearOnInit: false,
        name: DEFAULT_VFS_NAME,
        directory: `/${this.namespace}.sahpool`,
        initialCapacity: this.initialCapacity,
      });
    }
    const Database = this.pool.OpfsSAHPoolDb;
    const candidate = new Database(this.databaseName);

    // S4: Verify database integrity and read a known table before trusting the driver.
    try {
      let integrityOk = false;
      candidate.exec({
        sql: 'PRAGMA integrity_check',
        rowMode: 'array',
        callback: (row) => {
          if (String(row[0]).toLowerCase() === 'ok') {
            integrityOk = true;
          }
        },
      });
      if (!integrityOk) {
        throw new Error('OPFS SAH-pool database failed PRAGMA integrity_check');
      }

      candidate.exec({
        sql: 'CREATE TABLE IF NOT EXISTS kv_store (key TEXT PRIMARY KEY, value BLOB NOT NULL, encoding TEXT NOT NULL)',
      });
      candidate.exec({
        sql: 'CREATE TABLE IF NOT EXISTS pool_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)',
      });
      candidate.exec({
        sql: 'SELECT COUNT(*) FROM kv_store',
        rowMode: 'array',
        callback: () => {},
      });

      const meta = this.readMetaFromDb(candidate);
      if (meta.formatVersion > this.supportedFormatVersion) {
        throw new Error(
          `Refusing to open pool with newer format version ${meta.formatVersion} (supported ${this.supportedFormatVersion})`
        );
      }

      this.db = candidate;
      this.epoch = meta.epoch;
      this.formatVersion = meta.formatVersion;

      if (!meta.hasFormatVersion) {
        this.writeMetaToDb(candidate, 'format_version', String(this.formatVersion));
      }
      if (!meta.hasEpoch) {
        this.writeMetaToDb(candidate, 'epoch', String(this.epoch));
      }
    } catch (err) {
      try {
        candidate.close();
      } catch {
        // Ignore close errors during failed init; never delete the pool directory.
      }
      this.db = null;
      throw err;
    }

    await this.importNewerSnapshotIfPresent();
  }

  private readMetaFromDb(db: SahPoolDatabaseLike): {
    epoch: number;
    formatVersion: number;
    hasEpoch: boolean;
    hasFormatVersion: boolean;
  } {
    let epoch = 0;
    let formatVersion = this.supportedFormatVersion;
    let hasEpoch = false;
    let hasFormatVersion = false;
    db.exec({
      sql: 'SELECT key, value FROM pool_meta',
      rowMode: 'array',
      callback: (row) => {
        const key = String(row[0]);
        const value = Number(row[1]);
        if (key === 'epoch' && Number.isFinite(value)) {
          epoch = value;
          hasEpoch = true;
        } else if (key === 'format_version' && Number.isFinite(value)) {
          formatVersion = value;
          hasFormatVersion = true;
        }
      },
    });
    return { epoch, formatVersion, hasEpoch, hasFormatVersion };
  }

  private writeMetaToDb(db: SahPoolDatabaseLike, key: string, value: string): void {
    db.exec({
      sql: 'INSERT INTO pool_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      bind: [key, value],
    });
  }

  public async getPoolMeta(): Promise<PoolMeta> {
    this.requireDb();
    return { epoch: this.epoch, formatVersion: this.formatVersion };
  }

  public async setPoolMeta(meta: Partial<PoolMeta>): Promise<void> {
    const db = this.requireDb();
    if (typeof meta.epoch === 'number' && Number.isFinite(meta.epoch)) {
      this.epoch = meta.epoch;
      this.writeMetaToDb(db, 'epoch', String(this.epoch));
    }
    if (typeof meta.formatVersion === 'number' && Number.isFinite(meta.formatVersion)) {
      this.formatVersion = meta.formatVersion;
      this.writeMetaToDb(db, 'format_version', String(this.formatVersion));
    }
  }

  public async pauseVfs(): Promise<void> {
    if (this.pool?.pauseVfs) {
      await this.pool.pauseVfs();
    }
  }

  public async unpauseVfs(): Promise<void> {
    if (this.pool?.unpauseVfs) {
      await this.pool.unpauseVfs();
    }
  }

  /** Exports a snapshot under `${namespace}.sqlite` wrapped in `pauseVfs()`/`unpauseVfs()`. */
  public async writeSnapshot(): Promise<void> {
    const db = this.requireDb();
    await this.pauseVfs();
    try {
      if (this.snapshotAdapter) {
        const entries: PoolSnapshotPayload['entries'] = [];
        db.exec({
          sql: 'SELECT key, encoding, value FROM kv_store ORDER BY key',
          rowMode: 'array',
          callback: (row) => {
            const key = String(row[0]);
            const encoding = String(row[1]) === 'utf8' ? 'utf8' : 'binary';
            const raw = row[2];
            const bytes =
              raw instanceof Uint8Array ? raw : new Uint8Array(raw as ArrayLike<number>);
            entries.push({
              key,
              encoding,
              value: encoding === 'utf8' ? bytesToUtf8String(bytes) : encodeBinaryToHex(bytes),
            });
          },
        });
        const payload: PoolSnapshotPayload = {
          kind: 'opfs-sahpool-snapshot',
          namespace: this.namespace,
          epoch: this.epoch,
          formatVersion: this.formatVersion,
          entries,
        };
        await this.snapshotAdapter.setItem(this.snapshotKey, JSON.stringify(payload));
      }
      if (this.onWriteSnapshot) {
        await this.onWriteSnapshot({
          namespace: this.namespace,
          snapshotKey: this.snapshotKey,
          epoch: this.epoch,
          formatVersion: this.formatVersion,
        });
      }
    } finally {
      await this.unpauseVfs();
    }
  }

  /** Called when the document moves to `hidden` or on lifecycle pause. */
  public async handleVisibilityHidden(): Promise<void> {
    if (!this.db) return;
    await this.writeSnapshot();
  }

  private async importNewerSnapshotIfPresent(): Promise<void> {
    if (!this.snapshotAdapter || !this.db) return;
    const raw = await this.snapshotAdapter.getItem(this.snapshotKey);
    if (typeof raw !== 'string') return;
    let parsed: PoolSnapshotPayload | null = null;
    try {
      const candidate = JSON.parse(raw) as Partial<PoolSnapshotPayload>;
      if (candidate && candidate.kind === 'opfs-sahpool-snapshot' && Array.isArray(candidate.entries)) {
        parsed = candidate as PoolSnapshotPayload;
      }
    } catch {
      // Malformed or legacy binary snapshot is ignored; pool continues with its own data.
      return;
    }
    if (!parsed) return;
    if (parsed.formatVersion > this.supportedFormatVersion) {
      throw new Error(
        `Refusing to import snapshot with newer format version ${parsed.formatVersion}`
      );
    }
    if (parsed.epoch <= this.epoch) return;

    await this.pauseVfs();
    try {
      const db = this.requireDb();
      db.exec({ sql: 'DELETE FROM kv_store' });
      for (const entry of parsed.entries) {
        const bytes =
          entry.encoding === 'utf8'
            ? utf8StringToBytes(entry.value)
            : decodeHexToBinary(entry.value);
        db.exec({
          sql: 'INSERT INTO kv_store (key, value, encoding) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, encoding = excluded.encoding',
          bind: [entry.key, bytes, entry.encoding],
        });
      }
      this.epoch = parsed.epoch;
      this.writeMetaToDb(db, 'epoch', String(this.epoch));
    } finally {
      await this.unpauseVfs();
    }
  }

  private bumpEpochAndScheduleSnapshot(): void {
    if (!this.db) return;
    this.epoch += 1;
    this.writeMetaToDb(this.db, 'epoch', String(this.epoch));
    if (!this.snapshotAdapter && !this.onWriteSnapshot) return;
    if (this.throttleTimer) return;
    this.throttleTimer = setTimeout(() => {
      this.throttleTimer = null;
      if (this.db) {
        void this.writeSnapshot().catch(() => {
          // Best-effort throttled snapshot; close/pause/hidden still persists.
        });
      }
    }, this.snapshotThrottleMs);
  }

  /** Loads the sqlite-wasm module lazily; static imports of it are refused by verify:layers. */
  private async loadModule(): Promise<Sqlite3PoolModuleLike> {
    if (this.loadSqlite3) return this.loadSqlite3();
    const mod = await import('@sqlite.org/sqlite-wasm');
    const init = mod.default as unknown as (opts: {
      locateFile?: (file: string) => string;
    }) => Promise<Sqlite3PoolModuleLike>;
    const wasmUrl = this.wasmUrl;
    return init({ locateFile: (file) => wasmUrl ?? resolveWasmUrl(file) });
  }

  private requireDb(): SahPoolDatabaseLike {
    if (!this.db) throw new Error('OPFS SAH-pool VFS adapter is not initialized');
    return this.db;
  }

  public async getItem(key: string): Promise<Uint8Array | string | null> {
    let found: Uint8Array | string | null = null;
    this.requireDb().exec({
      sql: 'SELECT encoding, value FROM kv_store WHERE key = ?',
      bind: [key],
      rowMode: 'array',
      callback: (row) => {
        if (found !== null) return;
        const encoding = String(row[0]);
        const raw = row[1];
        const bytes =
          raw instanceof Uint8Array ? raw : new Uint8Array(raw as ArrayLike<number>);
        found = encoding === 'utf8' ? bytesToUtf8String(bytes) : bytes;
      },
    });
    return found;
  }

  public async setItem(key: string, value: Uint8Array | string): Promise<void> {
    const encoding = typeof value === 'string' ? 'utf8' : 'binary';
    const bytes = typeof value === 'string' ? utf8StringToBytes(value) : value;
    this.requireDb().exec({
      sql: 'INSERT INTO kv_store (key, value, encoding) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, encoding = excluded.encoding',
      bind: [key, bytes, encoding],
    });
    this.bumpEpochAndScheduleSnapshot();
  }

  public async removeItem(key: string): Promise<void> {
    this.requireDb().exec({ sql: 'DELETE FROM kv_store WHERE key = ?', bind: [key] });
    this.bumpEpochAndScheduleSnapshot();
  }

  public async clear(): Promise<void> {
    this.requireDb().exec({ sql: 'DELETE FROM kv_store' });
    this.bumpEpochAndScheduleSnapshot();
  }

  public async keys(filter?: StorageFilterOptions): Promise<string[]> {
    const all: string[] = [];
    this.requireDb().exec({
      sql: 'SELECT key FROM kv_store ORDER BY key',
      rowMode: 'array',
      callback: (row) => {
        all.push(String(row[0]));
      },
    });
    return filterAndSliceKeys(all, filter);
  }

  public async hasItem(key: string): Promise<boolean> {
    let found = false;
    this.requireDb().exec({
      sql: 'SELECT 1 FROM kv_store WHERE key = ? LIMIT 1',
      bind: [key],
      rowMode: 'array',
      callback: () => {
        found = true;
      },
    });
    return found;
  }

  public async getQuotaInfo(): Promise<StorageQuotaInfo> {
    let bytesUsed = 0;
    this.requireDb().exec({
      sql: 'SELECT COALESCE(SUM(LENGTH(key) + LENGTH(value)), 0) FROM kv_store',
      rowMode: 'array',
      callback: (row) => {
        bytesUsed = Number(row[0]) || 0;
      },
    });
    return { bytesUsed };
  }

  public async flush(): Promise<void> {
    if (!this.db) return;
    if (this.snapshotAdapter || this.onWriteSnapshot) {
      await this.writeSnapshot();
    }
  }

  /** Closes the handle only; the pool directory is never removed here. */
  public async close(): Promise<void> {
    if (this.throttleTimer) {
      clearTimeout(this.throttleTimer);
      this.throttleTimer = null;
    }
    if (!this.db) return;
    if (this.snapshotAdapter || this.onWriteSnapshot) {
      await this.writeSnapshot();
    }
    this.db.close();
    this.db = null;
  }
}
