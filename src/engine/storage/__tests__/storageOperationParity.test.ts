/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Contract test: every optional `IStorageAdapter` member is gated by a `StorageCapabilities` flag,
 * and the two persistence paths that must survive without `flush`/`close` (a SQLite image written to
 * a backing store, and the iOS native-bridge backing) round-trip bytes unchanged.
 */

import { describe, expect, it } from 'vitest';
import {
  createPlatformBridge,
  type IPlatformBridge,
  type NativeStorageBridgeOperation,
  type NativeStorageBridgeResult,
} from '@engine/bridge';
import {
  assertStorageOperation,
  hasStorageOperation,
  type IStorageAdapter,
  type StorageOperation,
} from '../storageAdapter.interface';
import {
  IndexedDbStorageAdapter,
  MemoryStorageAdapter,
  OpfsStorageAdapter,
} from '../browserStorageAdapters';
import { NativeBridgeStorageAdapter } from '../nativeBridgeStorageAdapter';
import { SqliteWasmStorageAdapter } from '../sqliteWasmStorageAdapter';
import {
  exportPortableStorageBundle,
  restorePortableStorageBundle,
} from '../resilientStorageAdapter';

const OPERATIONS: StorageOperation[] = ['batch', 'beginTransaction', 'flush', 'close'];

function createHostBridge(): { bridge: IPlatformBridge; host: Map<string, string> } {
  const host = new Map<string, string>();
  const bridge = createPlatformBridge({
    storageBridgeHandler: async (
      op: NativeStorageBridgeOperation
    ): Promise<NativeStorageBridgeResult> => {
      if (op.action === 'write' && op.key && typeof op.data === 'string') {
        host.set(op.key, op.data);
        return { ok: true };
      }
      if (op.action === 'read' && op.key) {
        return { ok: true, data: host.get(op.key) ?? null };
      }
      if (op.action === 'delete' && op.key) {
        host.delete(op.key);
        return { ok: true };
      }
      if (op.action === 'list') {
        return { ok: true, data: Array.from(host.keys()) };
      }
      return { ok: false, error: 'Unknown op' };
    },
  });
  return { bridge, host };
}

function createBackends(bridge: IPlatformBridge): IStorageAdapter[] {
  return [
    new MemoryStorageAdapter(),
    new IndexedDbStorageAdapter({ dbName: 'capability_parity_db' }),
    new OpfsStorageAdapter({ namespace: 'capability_parity' }),
    new SqliteWasmStorageAdapter({ backingAdapter: new MemoryStorageAdapter() }),
    new NativeBridgeStorageAdapter(bridge, 'capability_parity'),
  ];
}

describe('Storage capability flags match the optional members', () => {
  it('reports exactly the operations each backend implements', () => {
    const { bridge } = createHostBridge();
    for (const adapter of createBackends(bridge)) {
      const { capabilities } = adapter;
      expect(typeof adapter.batch).toBe(capabilities.supportsTransactions ? 'function' : 'undefined');
      expect(typeof adapter.beginTransaction).toBe(
        capabilities.supportsTransactions ? 'function' : 'undefined'
      );
      expect(typeof adapter.flush).toBe(capabilities.supportsFlush ? 'function' : 'undefined');
      expect(typeof adapter.close).toBe(capabilities.supportsClose ? 'function' : 'undefined');
      for (const operation of OPERATIONS) {
        expect(hasStorageOperation(adapter, operation)).toBe(
          typeof adapter[operation] === 'function'
        );
      }
    }
  });

  it('pins the per-driver matrix the guards rely on', () => {
    const { bridge } = createHostBridge();
    const byDriver = new Map(
      createBackends(bridge).map((adapter) => [adapter.capabilities.driver, adapter.capabilities])
    );
    expect(byDriver.get('memory')).toMatchObject({
      supportsTransactions: true,
      supportsFlush: false,
      supportsClose: false,
    });
    expect(byDriver.get('indexeddb')).toMatchObject({
      supportsTransactions: true,
      supportsFlush: false,
      supportsClose: true,
    });
    expect(byDriver.get('opfs')).toMatchObject({
      supportsTransactions: false,
      supportsFlush: false,
      supportsClose: true,
    });
    expect(byDriver.get('sqlite-wasm')).toMatchObject({
      supportsTransactions: true,
      supportsFlush: true,
      supportsClose: true,
    });
    expect(byDriver.get('native-bridge')).toMatchObject({
      supportsTransactions: false,
      supportsFlush: false,
      supportsClose: false,
    });
  });

  it('throws loudly instead of skipping an operation a backend cannot perform', () => {
    const { bridge } = createHostBridge();
    const backendList = createBackends(bridge);
    const opfs = backendList.find((adapter) => adapter.capabilities.driver === 'opfs')!;
    const native = backendList.find((adapter) => adapter.capabilities.driver === 'native-bridge')!;
    const sqlite = backendList.find((adapter) => adapter.capabilities.driver === 'sqlite-wasm')!;

    expect(() => assertStorageOperation(opfs, 'flush')).toThrow(/does not support flush/);
    expect(() => assertStorageOperation(opfs, 'flush')).toThrow(/\(opfs\)/);
    expect(() => assertStorageOperation(native, 'batch')).toThrow(/does not support batch/);
    expect(() => assertStorageOperation(native, 'beginTransaction')).toThrow(
      /does not support beginTransaction/
    );
    expect(() => assertStorageOperation(native, 'close')).toThrow(/does not support close/);
    expect(() => assertStorageOperation(sqlite, 'flush')).not.toThrow();
    expect(() => assertStorageOperation(sqlite, 'close')).not.toThrow();
  });
});

describe('Byte round-trip without flush/close support', () => {
  it('flushes the exact SQLite image to the backing store and reopens it byte-identically', async () => {
    const backing = new MemoryStorageAdapter();
    const sqlite = new SqliteWasmStorageAdapter({ backingAdapter: backing });
    await sqlite.initialize();

    const text = 'Grüße — 東京';
    const binary = new Uint8Array([0, 1, 2, 127, 128, 254, 255]);
    await sqlite.setItem('rt:text', text);
    await sqlite.setItem('rt:bin', binary);

    const imageBytes = await sqlite.exportRawSqliteBytes();
    expect(imageBytes).not.toBeNull();
    await sqlite.flush();

    const persisted = await backing.getItem('core_store.sqlite');
    expect(persisted instanceof Uint8Array).toBe(true);
    expect(Array.from(persisted as Uint8Array)).toEqual(Array.from(imageBytes!));

    const reopened = new SqliteWasmStorageAdapter({ backingAdapter: backing });
    await reopened.initialize();
    expect(await reopened.getItem('rt:text')).toBe(text);
    expect(await reopened.getItem('rt:bin')).toEqual(binary);

    const restored = new SqliteWasmStorageAdapter({ backingAdapter: new MemoryStorageAdapter() });
    await restored.initialize();
    await restored.importRawSqliteBytes(imageBytes!);
    expect(await restored.getItem('rt:text')).toBe(text);
    expect(await restored.getItem('rt:bin')).toEqual(binary);
    await reopened.close();
    await restored.close();
  });

  it('round-trips text and binary through the native bridge bundle without relying on flush', async () => {
    const { bridge } = createHostBridge();
    const native = new NativeBridgeStorageAdapter(bridge, 'ios_backing');
    await native.initialize();

    const text = 'Ünïcode payload — 東京';
    const binary = new Uint8Array([9, 8, 7, 0, 255, 3]);
    await native.setItem('ios:text', text);
    await native.setItem('ios:bin', binary);
    expect(hasStorageOperation(native, 'flush')).toBe(false);
    expect(hasStorageOperation(native, 'close')).toBe(false);

    const bundle = await exportPortableStorageBundle(native, 'ios:');
    expect(bundle.entryCount).toBe(2);

    const target = new MemoryStorageAdapter();
    await target.initialize();
    const restored = await restorePortableStorageBundle(target, bundle, { clearExisting: true });
    expect(restored.restoredCount).toBe(2);
    expect(await target.getItem('ios:text')).toBe(text);
    expect(await target.getItem('ios:bin')).toEqual(binary);

    const reExported = await exportPortableStorageBundle(target, 'ios:');
    expect(reExported.entries).toEqual(bundle.entries);
  });

  it('restores the previous entries when a clearExisting restore fails part-way', async () => {
    const source = new MemoryStorageAdapter();
    await source.initialize();
    await source.setItem('seed:text', 'restored text');
    await source.setItem('seed:bin', new Uint8Array([1, 2, 3]));
    const bundle = await exportPortableStorageBundle(source, 'seed:');

    class FailingAdapter extends MemoryStorageAdapter {
      private failed = false;
      public override async setItem(key: string, value: string | Uint8Array): Promise<void> {
        // Fail once, on the second bundle entry, so the first one is already written.
        if (!this.failed && key === 'seed:text') {
          this.failed = true;
          throw new Error('disk full mid-restore');
        }
        return super.setItem(key, value);
      }
    }
    const target = new FailingAdapter();
    await target.initialize();
    await target.setItem('existing:text', 'keep me');
    await target.setItem('existing:bin', new Uint8Array([9, 9]));

    await expect(
      restorePortableStorageBundle(target, bundle, { clearExisting: true })
    ).rejects.toThrow('disk full mid-restore');

    // The destination is exactly as it was: both prior entries, no half-restored bundle.
    expect(await target.getItem('existing:text')).toBe('keep me');
    expect(await target.getItem('existing:bin')).toEqual(new Uint8Array([9, 9]));
    expect(await target.getItem('seed:text')).toBe(null);
    expect(await target.getItem('seed:bin')).toBe(null);
  });
});

describe('SQLite batch failures roll back instead of half-applying', () => {
  it('rolls the transaction back and rethrows when one operation cannot be bound', async () => {
    const sqlite = new SqliteWasmStorageAdapter({ backingAdapter: new MemoryStorageAdapter() });
    await sqlite.batch([{ type: 'put', key: 'kept', value: 'before' }]);

    await expect(
      sqlite.batch([
        { type: 'put', key: 'discarded', value: 'staged' },
        { type: 'put', key: 'broken', value: Symbol('unbindable') as unknown as string },
      ])
    ).rejects.toThrow();

    await expect(sqlite.getItem('kept')).resolves.toBe('before');
    await expect(sqlite.getItem('discarded')).resolves.toBeNull();
  });
});
