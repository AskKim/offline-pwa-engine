/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * PART 1 — FOR HUMANS: The rules every storage option must follow, so they can be swapped without touching the rest of the app.
 * PART 2 — FOR AI / DEVELOPERS:
 *
 * Content-Agnostic Storage Adapter Interface (`@engine/storage/storageAdapter.interface.ts`).
 *
 * Architectural Invariant:
 * Pure content-agnostic TypeScript contract with zero domain terms.
 * Defines swappable persistent and transient storage engines across Web,
 * Android WebView, and native desktop/Apple containers.
 */

export type StorageDriverType =
  | 'sqlite-wasm'
  | 'opfs'
  | 'indexeddb'
  | 'native-bridge'
  | 'memory';

export interface StorageQuotaInfo {
  /** Approximate bytes consumed by this storage adapter or origin */
  bytesUsed: number;
  /** Estimated remaining available bytes, or undefined if unknown */
  bytesAvailable?: number;
  /** Estimated total quota allocation in bytes, or undefined if unknown */
  quotaBytes?: number;
  /** Percentage of quota used (0 - 100), or undefined if unknown */
  percentageUsed?: number;
}

export interface StorageCapabilities {
  /** Underlying driver technology */
  driver: StorageDriverType;
  /** Whether data survives browser session or app restart */
  isPersistent: boolean;
  /** Whether the adapter natively supports Uint8Array or binary blobs without base64 overhead */
  supportsBinary: boolean;
  /** Whether atomic `batch` / `beginTransaction` writes are supported (both members follow this flag) */
  supportsTransactions: boolean;
  /** Whether `flush()` is implemented; false means there is no write-ahead buffer to drain */
  supportsFlush: boolean;
  /** Whether `close()` is implemented; false means nothing stays open to release */
  supportsClose: boolean;
  /** Whether structured or index-based querying is supported */
  supportsQuerying: boolean;
  /** Whether file or blob streaming is available */
  supportsStreaming: boolean;
}

export interface StorageBatchOperation {
  type: 'put' | 'delete';
  key: string;
  value?: Uint8Array | string;
}

export interface StorageTransaction {
  put(key: string, value: Uint8Array | string): Promise<void>;
  delete(key: string): Promise<void>;
  commit(): Promise<void>;
  rollback(): Promise<void>;
}

/**
 * Builds a `StorageTransaction` that stages `put`/`delete` calls and hands the staged operations to
 * `commitBatch` on `commit`. Shared by every transactional adapter so settlement rules and the
 * settled error stay identical.
 */
export function createStagedStorageTransaction(
  commitBatch: (operations: StorageBatchOperation[]) => Promise<void>
): StorageTransaction {
  const staged: StorageBatchOperation[] = [];
  let settled = false;
  return {
    put: async (key, value) => {
      if (settled) throw new Error('Transaction already settled');
      staged.push({ type: 'put', key, value });
    },
    delete: async (key) => {
      if (settled) throw new Error('Transaction already settled');
      staged.push({ type: 'delete', key });
    },
    commit: async () => {
      if (settled) throw new Error('Transaction already settled');
      settled = true;
      await commitBatch(staged);
    },
    rollback: async () => {
      settled = true;
      staged.length = 0;
    },
  };
}

export interface StorageFilterOptions {
  prefix?: string;
  limit?: number;
  offset?: number;
  reverse?: boolean;
}

/**
 * Universal Content-Agnostic Storage Adapter Contract.
 */
export interface IStorageAdapter {
  /** Human-readable identifier for diagnostics and logging */
  readonly name: string;

  /** Capability flags for feature gating and performance routing */
  readonly capabilities: StorageCapabilities;

  /** Checks whether the runtime environment supports this storage engine */
  isSupported(): Promise<boolean>;

  /** Initializes database connection, tables, or file handles */
  initialize(): Promise<void>;

  /** Retrieves a value by key, returning binary or text representation, or null if missing */
  getItem(key: string): Promise<Uint8Array | string | null>;

  /** Persists a binary or text value by key */
  setItem(key: string, value: Uint8Array | string): Promise<void>;

  /** Removes a single entry by key */
  removeItem(key: string): Promise<void>;

  /** Clears all entries managed by this adapter */
  clear(): Promise<void>;

  /** Lists all keys, optionally filtered by key prefix or pagination */
  keys(filter?: StorageFilterOptions): Promise<string[]>;

  /** Checks whether a specific key exists */
  hasItem(key: string): Promise<boolean>;

  /** Reports approximate storage consumption and remaining quota */
  getQuotaInfo(): Promise<StorageQuotaInfo>;

  /** Executes an atomic batch of put/delete operations — gate on `hasStorageOperation(adapter, 'batch')` */
  batch?(operations: StorageBatchOperation[]): Promise<void>;

  /** Begins an explicit atomic transaction — gate on `hasStorageOperation(adapter, 'beginTransaction')` */
  beginTransaction?(): Promise<StorageTransaction>;

  /** Flushes buffered write-ahead logs — gate on `hasStorageOperation(adapter, 'flush')` */
  flush?(): Promise<void>;

  /** Tears down connections and driver locks — gate on `hasStorageOperation(adapter, 'close')` */
  close?(): Promise<void>;

  /** True while another tab holds the writer lease and this adapter is a read-only follower. */
  isFollower?(): boolean;

  /** Shows the one quiet follower saving line; follower writes still reject (see FollowerReadOnlyError). */
  noteFollowerSave?(): void;
}

/** Optional adapter member a caller can reach for; each is gated by a `StorageCapabilities` flag. */
export type StorageOperation = 'batch' | 'beginTransaction' | 'flush' | 'close';

const STORAGE_OPERATION_CAPABILITY: Record<
  StorageOperation,
  'supportsTransactions' | 'supportsFlush' | 'supportsClose'
> = {
  batch: 'supportsTransactions',
  beginTransaction: 'supportsTransactions',
  flush: 'supportsFlush',
  close: 'supportsClose',
};

/**
 * True only when the backend both declares the capability and implements the member, so a caller
 * never reaches a missing optional method. Use this instead of probing `adapter.flush` directly:
 * the capability flag is the contract, and the method check keeps a half-wired adapter safe.
 */
export function hasStorageOperation(adapter: IStorageAdapter, operation: StorageOperation): boolean {
  return (
    adapter.capabilities[STORAGE_OPERATION_CAPABILITY[operation]] === true &&
    typeof adapter[operation] === 'function'
  );
}

/**
 * A write was attempted from a read-only follower tab (another tab holds the writer lease).
 * The write was NOT stored. Callers should surface this to the user — e.g. show the follower
 * saving line — and keep the unsaved work in hand for a retry once this tab becomes the writer,
 * rather than treating the save as done.
 */
export class FollowerReadOnlyError extends Error {
  readonly operation: string;

  constructor(operation: string, message?: string) {
    super(
      message ??
        `This tab is read-only because another tab is saving; ${operation} was not stored.`
    );
    this.name = 'FollowerReadOnlyError';
    this.operation = operation;
  }
}

/**
 * A batch/transaction commit reached an adapter that does not implement `batch()`. The staged
 * operations were NOT stored; resolving silently would drop them while reporting success.
 */
export class StorageBatchUnsupportedError extends Error {
  readonly adapterName: string;
  readonly operation: string;

  constructor(adapterName: string, driver?: string, operation = 'batch') {
    super(
      `Storage adapter ${adapterName}${driver ? ` (${driver})` : ''} does not support ${operation}; the staged operations were not stored.`
    );
    this.name = 'StorageBatchUnsupportedError';
    this.adapterName = adapterName;
    this.operation = operation;
  }
}

/**
 * Throws instead of silently doing nothing when a caller needs an operation this backend lacks.
 * Use it where skipping the write would be a correctness bug, not a graceful degradation.
 */
export function assertStorageOperation(
  adapter: IStorageAdapter,
  operation: StorageOperation
): void {
  if (!hasStorageOperation(adapter, operation)) {
    if (operation === 'batch' || operation === 'beginTransaction') {
      throw new StorageBatchUnsupportedError(adapter.name, adapter.capabilities.driver, operation);
    }
    throw new Error(
      `Storage adapter ${adapter.name} (${adapter.capabilities.driver}) does not support ${operation}`
    );
  }
}
