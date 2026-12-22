/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * PART 1 — FOR HUMANS: The one door to the fast SQLite pool driver. The browser is asked first
 * whether it can run it; only when the answer is yes does the app fetch the driver code. A browser
 * that says no never downloads it.
 * PART 2 — FOR AI / DEVELOPERS:
 *
 * Probe-gated lazy loader for `sqliteOpfsVfsAdapter.ts` (S1). `createSqliteOpfsVfsAdapterOnProbe()`
 * calls `probeOpfsSahPoolVfs()` and returns `null` when the browser lacks the required OPFS
 * synchronous-access-handle surface; only inside the passing probe branch does it run
 * `await import('./sqliteOpfsVfsAdapter')`. That is why `verify:layers` refuses any static import
 * of the driver or of `@sqlite.org/sqlite-wasm` (S5) and why `scripts/verify-browser-floor.ts`
 * records the named driver chunk as the one syntax-floor allowance.
 *
 * Still unreachable from `createResilientStorageAdapter` on purpose: S1 does not change runtime
 * adapter selection. Importing this module alone adds nothing to the boot closure.
 */
import type { IStorageAdapter } from './storageAdapter.interface';
import { probeOpfsSahPoolVfs } from './opfsSahPoolProbe';

/** Mirrors `SqliteOpfsVfsOptions` without a static import edge to the driver module. */
export interface SqliteOpfsVfsLoaderOptions {
  namespace?: string;
  initialCapacity?: number;
  supportedFormatVersion?: number;
  snapshotAdapter?: IStorageAdapter;
  snapshotThrottleMs?: number;
  onWriteSnapshot?: (info: {
    namespace: string;
    snapshotKey: string;
    epoch: number;
    formatVersion: number;
  }) => Promise<void> | void;
  wasmUrl?: string;
  loadSqlite3?: () => Promise<import('./sqliteOpfsVfsAdapter').Sqlite3PoolModuleLike>;
}

export async function createSqliteOpfsVfsAdapterOnProbe(
  options: SqliteOpfsVfsLoaderOptions = {}
): Promise<IStorageAdapter | null> {
  if (!probeOpfsSahPoolVfs()) return null;
  const { SqliteOpfsVfsAdapter } = await import('./sqliteOpfsVfsAdapter');
  return new SqliteOpfsVfsAdapter(options);
}
