/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * PART 1 — FOR HUMANS: The storage boss: it picks the best option available, notices when one fails, and can export or restore everything as one portable bundle.
 * PART 2 — FOR AI / DEVELOPERS:
 *
 * Resilient Storage Orchestrator & Portable Bundle Export/Restore (`@engine/storage/resilientStorageAdapter.ts`).
 */

import {
  STORAGE_WARNING_TEXT,
  reportStorageWarning,
} from './storageWatch';
import { acquireWriterLease, FOLLOWER_SAVING_LINE, type WriterLease } from './crossTabSync';
import { base64ToBytesPure, bytesToBase64Pure, utf8StringToBytes } from '../binaryEncoding';
import { createPlatformBridge } from '../bridge/platformBridge';
import type { IPlatformBridge } from '../bridge/platformBridge.interface';
import { fnv1a64Hex, isSafeObjectKey, sha256HexPure } from '../primitives';
import {
  IndexedDbStorageAdapter,
  MemoryStorageAdapter,
  OpfsStorageAdapter,
} from './browserStorageAdapters';
import { NativeBridgeStorageAdapter } from './nativeBridgeStorageAdapter';
import { SqliteWasmStorageAdapter } from './sqliteWasmStorageAdapter';
import {
  createStagedStorageTransaction,
  FollowerReadOnlyError,
  hasStorageOperation,
  StorageBatchUnsupportedError,
  type IStorageAdapter,
  type StorageBatchOperation,
  type StorageFilterOptions,
  type StorageQuotaInfo,
  type StorageTransaction,
} from './storageAdapter.interface';

export interface StorageResolutionOptions {
  namespace?: string;
  bridge?: IPlatformBridge;
  preferSqliteWasm?: boolean;
  allowMemoryFallback?: boolean;
  /** Maximum ms to wait for OPFS SAH-pool VFS initialization before falling back to snapshot. */
  poolInitTimeoutMs?: number;
  /** Optional snapshot backing adapter for pre-pool verification and interchange. */
  snapshotAdapter?: IStorageAdapter;
}

export interface PortableStorageEntry {
  key: string;
  encoding: 'utf8' | 'base64';
  value: string;
}

/** Canonical portable-bundle format tag written and read by the engine. */
export const PORTABLE_STORAGE_BUNDLE_FORMAT = 'engine-storage-bundle' as const;
export type PortableStorageBundleFormat = typeof PORTABLE_STORAGE_BUNDLE_FORMAT;

export interface PortableStorageBundle {
  format: PortableStorageBundleFormat;
  schemaVersion: 1;
  exportedAtIso: string;
  driver: string;
  entryCount: number;
  checksumHex: string;
  /** Cryptographic SHA-256 digest of the canonical entries payload (paired with FNV-1a `checksumHex`). */
  sha256Hex?: string;
  /** Write epoch of the pool this bundle came from; used to decide which copy wins. */
  epoch?: number;
  /** Format version of the pool this bundle came from; a newer pool is never migrated downward. */
  formatVersion?: number;
  entries: PortableStorageEntry[];
}

/**
 * The canonical bytes both digests are computed over: a JSON array of `[key, encoding, value]`
 * triples. The previous `key:encoding:value` joined with newlines collided whenever a stored value
 * itself contained a newline and a colon pair, so a rebuilt bundle could carry the exported digest
 * and describe different entries.
 */
function canonicalEntriesBytes(entries: PortableStorageEntry[]): Uint8Array {
  const canonical = JSON.stringify(
    entries
      .slice()
      .sort((a, b) => a.key.localeCompare(b.key))
      .map((e) => [e.key, e.encoding, e.value])
  );
  return utf8StringToBytes(canonical);
}

/**
 * The pre-fix canonical form. Bundles exported before the unambiguous encoding still carry digests
 * over these bytes, so a restore accepts them and says so rather than refusing a real backup.
 */
function legacyCanonicalEntriesBytes(entries: PortableStorageEntry[]): Uint8Array {
  const canonical = entries
    .slice()
    .sort((a, b) => a.key.localeCompare(b.key))
    .map((e) => `${e.key}:${e.encoding}:${e.value}`)
    .join('\n');
  return utf8StringToBytes(canonical);
}

function computeEntriesChecksum(entries: PortableStorageEntry[]): string {
  return fnv1a64Hex(canonicalEntriesBytes(entries));
}

function computeEntriesSha256(entries: PortableStorageEntry[]): string {
  return sha256HexPure(canonicalEntriesBytes(entries));
}

/** Digests a legacy bundle would carry, so an already-exported backup still restores. */
function computeLegacyEntriesDigests(entries: PortableStorageEntry[]): {
  checksumHex: string;
  sha256Hex: string;
} {
  const bytes = legacyCanonicalEntriesBytes(entries);
  return { checksumHex: fnv1a64Hex(bytes), sha256Hex: sha256HexPure(bytes) };
}

/** An entry the restore loop can actually write; anything else is a corrupt bundle, not a skip. */
function isRestorableEntry(entry: PortableStorageEntry | undefined): entry is PortableStorageEntry {
  return Boolean(
    entry &&
      typeof entry.key === 'string' &&
      isSafeObjectKey(entry.key) &&
      typeof entry.value === 'string' &&
      (entry.encoding === 'utf8' || entry.encoding === 'base64')
  );
}

/** Lock name shared by every tab of this origin for one storage namespace. */
export function writerLeaseLockName(namespace: string): string {
  return `core_storage_writer_v1:${namespace}`;
}

/**
 * Read-only follower over the whole-image snapshot adapter. Writes do not reach storage and
 * reject with `FollowerReadOnlyError` — resolving would report a save that never happened and
 * the work would vanish when the tab closes. The one quiet follower line is still reported as a
 * storage warning for the UI, and the adapter stays read-only until the writer lease is promoted
 * after the leader tab closes.
 */
export class FollowerStorageAdapter implements IStorageAdapter {
  private delegate: IStorageAdapter;
  private readonly lease: WriterLease;
  private readonly openPool: () => Promise<IStorageAdapter | null>;
  private noteShown = false;

  constructor(
    delegate: IStorageAdapter,
    lease: WriterLease,
    openPool: () => Promise<IStorageAdapter | null>
  ) {
    this.delegate = delegate;
    this.lease = lease;
    this.openPool = openPool;
  }

  public get name(): string {
    return this.lease.isFollower() ? `follower(${this.delegate.name})` : this.delegate.name;
  }

  public get capabilities() {
    return this.delegate.capabilities;
  }

  public isFollower(): boolean {
    return this.lease.isFollower();
  }

  public getFollowerNotice(): string | null {
    return this.lease.isFollower() ? FOLLOWER_SAVING_LINE : null;
  }

  public noteFollowerSave(): void {
    if (this.noteShown) return;
    this.noteShown = true;
    reportStorageWarning('follower', FOLLOWER_SAVING_LINE);
  }

  /** Promoted follower: open the pool when it is ready, else keep the snapshot adapter. */
  public async promote(): Promise<void> {
    if (!this.lease.isWriter()) return;
    try {
      const pool = await this.openPool();
      if (!pool) return;
      await pool.initialize();
      this.delegate = pool;
    } catch {
      // Keep the snapshot adapter the follower already reads.
    }
  }

  public isSupported(): Promise<boolean> {
    return this.delegate.isSupported();
  }

  public initialize(): Promise<void> {
    return this.delegate.initialize();
  }

  public getItem(key: string): Promise<Uint8Array | string | null> {
    return this.delegate.getItem(key);
  }

  /** Refuse a follower write loudly: warn once for the UI, then reject so nothing is silently dropped. */
  private refuseFollowerWrite(operation: string): never {
    this.noteFollowerSave();
    throw new FollowerReadOnlyError(operation, FOLLOWER_SAVING_LINE);
  }

  public async setItem(key: string, value: Uint8Array | string): Promise<void> {
    if (this.lease.isFollower()) {
      this.refuseFollowerWrite('setItem');
    }
    await this.delegate.setItem(key, value);
  }

  public async removeItem(key: string): Promise<void> {
    if (this.lease.isFollower()) {
      this.refuseFollowerWrite('removeItem');
    }
    await this.delegate.removeItem(key);
  }

  public async clear(): Promise<void> {
    if (this.lease.isFollower()) {
      this.refuseFollowerWrite('clear');
    }
    await this.delegate.clear();
  }

  public keys(filter?: StorageFilterOptions): Promise<string[]> {
    return this.delegate.keys(filter);
  }

  public hasItem(key: string): Promise<boolean> {
    return this.delegate.hasItem(key);
  }

  public getQuotaInfo(): Promise<StorageQuotaInfo> {
    return this.delegate.getQuotaInfo();
  }

  public async batch(operations: StorageBatchOperation[]): Promise<void> {
    // An empty batch stores nothing, so there is nothing to drop; it resolves on every tab.
    if (operations.length === 0) return;
    if (this.lease.isFollower()) {
      this.refuseFollowerWrite('batch');
    }
    await this.delegateBatch(operations);
  }

  public async beginTransaction(): Promise<StorageTransaction> {
    return createStagedStorageTransaction(async (staged) => {
      if (staged.length === 0) return;
      if (this.lease.isFollower()) {
        this.refuseFollowerWrite('transaction commit');
      }
      await this.delegateBatch(staged);
    });
  }

  /**
   * A delegate without `batch()` must refuse, not silently resolve: the staged operations would
   * be dropped while the caller believes they were stored atomically.
   */
  private async delegateBatch(operations: StorageBatchOperation[]): Promise<void> {
    if (typeof this.delegate.batch !== 'function') {
      throw new StorageBatchUnsupportedError(
        this.delegate.name,
        this.delegate.capabilities.driver
      );
    }
    await this.delegate.batch(operations);
  }

  public async flush(): Promise<void> {
    if (hasStorageOperation(this.delegate, 'flush')) {
      await this.delegate.flush?.();
    }
  }

  public async close(): Promise<void> {
    if (hasStorageOperation(this.delegate, 'close')) {
      await this.delegate.close?.();
    }
  }
}

export async function createResilientStorageAdapter(
  options: StorageResolutionOptions = {}
): Promise<IStorageAdapter> {
  const namespace = options.namespace || 'app_core';
  const bridge = options.bridge ?? createPlatformBridge();
  const caps = await bridge.detectCapabilities();

  // iOS WKWebView MUST route persistence through native host storage to prevent 7-day WebKit eviction.
  if (caps.requiresIosStorageBridge) {
    if (typeof bridge.invokeStorageBridge === 'function') {
      const nativeAdapter = new NativeBridgeStorageAdapter(bridge, namespace);
      try {
        if (await nativeAdapter.isSupported()) {
          await nativeAdapter.initialize();
          return nativeAdapter;
        }
      } catch (err) {
        bridge.logDiagnostic(
          'error',
          'IOS_STORAGE_BRIDGE_INIT_FAILED',
          err instanceof Error ? err.message : 'Failed to initialize iOS native storage bridge'
        );
      }
    } else {
      bridge.logDiagnostic(
        'error',
        'IOS_STORAGE_BRIDGE_MISSING',
        'iOS WKWebView requires native SQLite storage bridge to avoid 7-day WebKit eviction'
      );
    }

    if (options.allowMemoryFallback === false) {
      throw new Error(
        'iOS WKWebView requires a working native SQLite storage bridge; refusing evictable browser storage fallback'
      );
    }
    const memory = new MemoryStorageAdapter();
    await memory.initialize();
    return memory;
  }

  const tryOpenPool = async (): Promise<IStorageAdapter | null> => {
    if (!caps.supportsOpfs) return null;
    const { createSqliteOpfsVfsAdapterOnProbe } = await import('./sqliteOpfsVfsLoader');
    return createSqliteOpfsVfsAdapterOnProbe({
      namespace,
      snapshotAdapter: options.snapshotAdapter,
    });
  };
  let followerWrapper: FollowerStorageAdapter | null = null;
  const lease = await acquireWriterLease({
    lockName: writerLeaseLockName(namespace),
    onPromoted: async () => {
      if (followerWrapper) await followerWrapper.promote();
    },
  });
  const asRole = (adapter: IStorageAdapter): IStorageAdapter => {
    if (lease.isWriter()) return adapter;
    const wrapper = new FollowerStorageAdapter(adapter, lease, tryOpenPool);
    followerWrapper = wrapper;
    wrapper.noteFollowerSave();
    return wrapper;
  };

  // The writer holds the pool while the lease is held; a follower never calls the pool loader.
  // Without Web Locks the current tab is a writer on today's single-tab path (no pool attempt).
  if (lease.isWriter() && lease.webLocksAvailable) {
    const poolInitTimeoutMs = options.poolInitTimeoutMs ?? 3000;
    try {
      if (options.snapshotAdapter) {
        await options.snapshotAdapter.initialize();
        const snapshotKey = `${namespace}.sqlite`;
        const existing = await options.snapshotAdapter.getItem(snapshotKey);
        if (existing === null) {
          const initialSnapshot = JSON.stringify({
            kind: 'opfs-sahpool-snapshot',
            namespace,
            epoch: 0,
            formatVersion: 1,
            entries: [],
          });
          await options.snapshotAdapter.setItem(snapshotKey, initialSnapshot);
          const verified = await options.snapshotAdapter.getItem(snapshotKey);
          if (verified === null) {
            throw new Error('Pre-pool snapshot verification failed');
          }
        }
      }
      const pool = await tryOpenPool();
      if (pool && (await pool.isSupported())) {
        let timer: ReturnType<typeof setTimeout> | null = null;
        try {
          await Promise.race([
            pool.initialize(),
            new Promise<never>((_, reject) => {
              timer = setTimeout(() => {
                reject(new Error(`OPFS SAH-pool init timed out after ${poolInitTimeoutMs}ms`));
              }, poolInitTimeoutMs);
            }),
          ]);
        } finally {
          if (timer) clearTimeout(timer);
        }
        return pool;
      }
    } catch (err) {
      const reason = err instanceof Error ? err.message : 'init failed';
      bridge.logDiagnostic('warn', 'OPFS_POOL_INIT_FAILED', reason);
      bridge.logDiagnostic(
        'warn',
        'STORAGE_ADAPTER_FALLBACK',
        `Falling back from the OPFS SAH-pool VFS: ${reason}`
      );
    }
  }

  const candidates: IStorageAdapter[] = [];

  if (caps.supportsOpfs) {
    const opfs = new OpfsStorageAdapter({ namespace });
    if (options.preferSqliteWasm && caps.supportsWebSqlite) {
      candidates.push(
        new SqliteWasmStorageAdapter({
          backingAdapter: opfs,
          backingKey: `${namespace}.sqlite`,
        })
      );
    }
    candidates.push(opfs);
  }

  if (caps.supportsIndexedDb) {
    const idb = new IndexedDbStorageAdapter({ dbName: `${namespace}_db` });
    if (options.preferSqliteWasm && caps.supportsWebSqlite) {
      candidates.push(
        new SqliteWasmStorageAdapter({
          backingAdapter: idb,
          backingKey: `${namespace}.sqlite`,
        })
      );
    }
    candidates.push(idb);
  }

  if (caps.hasNativeBridge && typeof bridge.invokeStorageBridge === 'function') {
    candidates.push(new NativeBridgeStorageAdapter(bridge, namespace));
  }

  for (const adapter of candidates) {
    try {
      if (await adapter.isSupported()) {
        await adapter.initialize();
        if (adapter instanceof SqliteWasmStorageAdapter && adapter.unreadableSnapshotKept) {
          bridge.logDiagnostic(
            'error',
            'STORAGE_SNAPSHOT_UNREADABLE',
            `The saved database could not be read; a copy is kept at ${adapter.unreadableCopyKey}`
          );
        }
        return asRole(adapter);
      }
    } catch (err) {
      // A driver that will not start means the app opens on a store that holds none of the
      // keeper's rows. Say so before they add more.
      if (adapter instanceof SqliteWasmStorageAdapter) {
        reportStorageWarning('driver-unavailable', STORAGE_WARNING_TEXT['driver-unavailable']);
      }
      bridge.logDiagnostic(
        'warn',
        'STORAGE_ADAPTER_FALLBACK',
        `Falling back from ${adapter.name}: ${err instanceof Error ? err.message : 'init failed'}`
      );
    }
  }

  if (options.allowMemoryFallback === false) {
    throw new Error('No persistent storage adapter is available in the current environment');
  }

  const memory = new MemoryStorageAdapter();
  await memory.initialize();
  const role = asRole(memory);
  // Every persistent adapter failed: the keeper is about to work on a store that empties when
  // the page closes. Say so before they add more. A follower tab already reported its own line,
  // and the first warning wins, so that line stays.
  reportStorageWarning('memory-only', STORAGE_WARNING_TEXT['memory-only']);
  bridge.logDiagnostic(
    'warn',
    'STORAGE_MEMORY_ONLY_FALLBACK',
    'Every persistent storage adapter failed; using memory storage, so changes will be lost when the page closes'
  );
  return role;
}

export async function exportPortableStorageBundle(
  adapter: IStorageAdapter,
  prefix?: string,
  options: { epoch?: number; formatVersion?: number } = {}
): Promise<PortableStorageBundle> {
  const keyList = await adapter.keys(prefix ? { prefix } : undefined);
  const entries: PortableStorageEntry[] = [];

  for (const key of keyList) {
    if (!isSafeObjectKey(key)) continue;
    const raw = await adapter.getItem(key);
    if (raw === null) continue;
    if (typeof raw === 'string') {
      entries.push({ key, encoding: 'utf8', value: raw });
    } else {
      entries.push({ key, encoding: 'base64', value: bytesToBase64Pure(raw) });
    }
  }

  entries.sort((a, b) => a.key.localeCompare(b.key));
  return {
    format: PORTABLE_STORAGE_BUNDLE_FORMAT,
    schemaVersion: 1,
    exportedAtIso: new Date().toISOString(),
    driver: adapter.capabilities.driver,
    epoch: options.epoch,
    formatVersion: options.formatVersion ?? 1,
    entryCount: entries.length,
    checksumHex: computeEntriesChecksum(entries),
    sha256Hex: computeEntriesSha256(entries),
    entries,
  };
}

export async function restorePortableStorageBundle(
  adapter: IStorageAdapter,
  bundleInput: PortableStorageBundle | string,
  options: { clearExisting?: boolean; currentEpoch?: number; currentFormatVersion?: number } = {}
): Promise<{ restoredCount: number }> {
  const parsed =
    typeof bundleInput === 'string'
      ? (JSON.parse(bundleInput) as PortableStorageBundle)
      : bundleInput;

  if (
    !parsed ||
    parsed.format !== PORTABLE_STORAGE_BUNDLE_FORMAT ||
    parsed.schemaVersion !== 1 ||
    !Array.isArray(parsed.entries)
  ) {
    throw new Error('Invalid portable storage bundle format');
  }

  const entries = parsed.entries;
  for (const entry of entries) {
    if (!isRestorableEntry(entry)) {
      throw new Error('Portable storage bundle holds an unreadable entry');
    }
  }
  if (typeof parsed.entryCount === 'number' && parsed.entryCount !== entries.length) {
    throw new Error('Portable storage bundle entry count does not match its entries');
  }

  // Epoch compare: a snapshot that is older than the pool it targets must not overwrite it.
  if (
    typeof options.currentEpoch === 'number' &&
    typeof parsed.epoch === 'number' &&
    parsed.epoch < options.currentEpoch
  ) {
    throw new Error('Portable storage bundle epoch is older than the current pool; refusing downgrade');
  }

  // Format version: a pool stamped with a newer format version is never migrated downward.
  const incomingFormatVersion =
    typeof parsed.formatVersion === 'number' ? parsed.formatVersion : 1;
  if (
    typeof options.currentFormatVersion === 'number' &&
    incomingFormatVersion < options.currentFormatVersion
  ) {
    throw new Error('Refusing to migrate a newer pool downward');
  }

  const legacyDigests = computeLegacyEntriesDigests(entries);
  const matchedLegacyForm =
    parsed.checksumHex === legacyDigests.checksumHex &&
    (typeof parsed.sha256Hex !== 'string' ||
      parsed.sha256Hex.length === 0 ||
      parsed.sha256Hex.toLowerCase() === legacyDigests.sha256Hex.toLowerCase());
  if (matchedLegacyForm) {
    // Restores a backup exported before the canonical encoding changed: the digests still bind the
    // exact entries, only the layout is the older one.
  } else {
    const expectedChecksum = computeEntriesChecksum(entries);
    if (parsed.checksumHex !== expectedChecksum) {
      throw new Error('Portable storage bundle checksum verification failed');
    }
    if (typeof parsed.sha256Hex === 'string' && parsed.sha256Hex.length > 0) {
      const expectedSha256 = computeEntriesSha256(entries);
      if (parsed.sha256Hex.toLowerCase() !== expectedSha256.toLowerCase()) {
        throw new Error('Portable storage bundle SHA-256 verification failed');
      }
    }
  }

  // A destructive restore snapshots what it is about to clear, so a mid-restore failure can put
  // the previous entries back instead of leaving the destination half-written.
  let priorEntries: Array<{ key: string; value: string | Uint8Array }> | null = null;
  if (options.clearExisting) {
    priorEntries = [];
    for (const key of await adapter.keys()) {
      const raw = await adapter.getItem(key);
      if (raw !== null) priorEntries.push({ key, value: raw });
    }
    await adapter.clear();
  }

  try {
    let restoredCount = 0;
    for (const entry of parsed.entries) {
      const decoded =
        entry.encoding === 'base64' ? base64ToBytesPure(entry.value) : entry.value;
      await adapter.setItem(entry.key, decoded);
      restoredCount += 1;
    }

    if (hasStorageOperation(adapter, 'flush')) {
      await adapter.flush?.();
    }

    return { restoredCount };
  } catch (err) {
    if (priorEntries) {
      try {
        await adapter.clear();
        for (const prior of priorEntries) {
          await adapter.setItem(prior.key, prior.value);
        }
        if (hasStorageOperation(adapter, 'flush')) {
          await adapter.flush?.();
        }
      } catch (rollbackErr) {
        const reason = err instanceof Error ? err.message : String(err);
        const rollbackReason =
          rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr);
        throw new Error(
          `Portable storage bundle restore failed (${reason}) and the previous entries could not be restored (${rollbackReason})`
        );
      }
      // The rollback worked, so say so: the keeper needs to know the app is unchanged.
      const restoredReason = err instanceof Error ? err.message : String(err);
      throw new Error(
        `Portable storage bundle restore failed (${restoredReason}). The previous entries were put back, so this app still holds the data it had before the restore.`
      );
    }
    throw err;
  }
}
