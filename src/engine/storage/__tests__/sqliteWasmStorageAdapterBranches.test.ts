/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * PART 1 — FOR HUMANS: The database the app keeps on the device — filtering a key range, deleting,
 * staging a transaction, refusing a file that is not a database, and reopening exactly what was
 * saved after a close.
 * PART 2 — FOR AI / DEVELOPERS:
 *
 * Branch coverage for `src/engine/storage/sqliteWasmStorageAdapter.ts` over a real `sql.js`
 * database: the header check, key filters (prefix escaping, reverse, limit/offset), batch and
 * transaction arms, the refused import, quota/entry/payload figures, and the close/reopen path.
 */

import { describe, expect, it } from 'vitest';
import { MemoryStorageAdapter } from '../browserStorageAdapters';
import {
  SqliteWasmStorageAdapter,
  isValidSqliteBinary,
} from '../sqliteWasmStorageAdapter';
import { clearStorageWarning, getStorageWarning } from '../storageWatch';

const BACKING_KEY = 'core_store.sqlite';

async function openAdapter(backing = new MemoryStorageAdapter()): Promise<SqliteWasmStorageAdapter> {
  const adapter = new SqliteWasmStorageAdapter({ backingAdapter: backing });
  await adapter.initialize();
  return adapter;
}

describe('the SQLite header check', () => {
  it('refuses a byte array too short to be a database', () => {
    expect(isValidSqliteBinary(new Uint8Array(10))).toBe(false);
  });

  it('refuses a long byte array with the wrong header', () => {
    const bytes = new Uint8Array(120);
    bytes.fill(65);
    expect(isValidSqliteBinary(bytes)).toBe(false);
  });

  it('accepts the image the adapter itself exports', async () => {
    const adapter = await openAdapter();
    const image = await adapter.exportRawSqliteBytes();

    expect(image).not.toBeNull();
    expect(isValidSqliteBinary(image!)).toBe(true);
  });
});

describe('opening a store', () => {
  it('starts empty when the backing store has no image', async () => {
    const adapter = await openAdapter();

    await expect(adapter.getItem('missing')).resolves.toBeNull();
    await expect(adapter.hasItem('missing')).resolves.toBe(false);
    await expect(adapter.getEntryCount()).resolves.toBe(0);
    await expect(adapter.keys()).resolves.toEqual([]);
  });

  it('keeps a copy of an image it cannot read, before a save can overwrite it', async () => {
    const backing = new MemoryStorageAdapter();
    await backing.initialize();
    await backing.setItem(BACKING_KEY, 'this is not a sqlite file');

    const adapter = await openAdapter(backing);

    await expect(adapter.getItem('anything')).resolves.toBeNull();
    expect(adapter.unreadableSnapshotKept).toBe(true);
    const asText = async (key: string) => {
      const raw = await backing.getItem(key);
      return typeof raw === 'string' ? raw : new TextDecoder().decode(raw as Uint8Array);
    };
    await expect(asText(`${BACKING_KEY}.unreadable`)).resolves.toBe('this is not a sqlite file');

    // The first save writes over the live key. The copy must outlive it, or the records are gone.
    await adapter.setItem('kept', 'value');
    await expect(adapter.getItem('kept')).resolves.toBe('value');
    await expect(asText(BACKING_KEY)).resolves.not.toBe('this is not a sqlite file');
    await expect(asText(`${BACKING_KEY}.unreadable`)).resolves.toBe('this is not a sqlite file');
  });

  it('keeps a copy of an image with a real header over a damaged body', async () => {
    const backing = new MemoryStorageAdapter();
    await backing.initialize();
    const header = new TextEncoder().encode('SQLite format 3\u0000');
    const damaged = new Uint8Array(120);
    damaged.set(header);
    await backing.setItem(BACKING_KEY, damaged);

    const adapter = await openAdapter(backing);

    expect(adapter.unreadableSnapshotKept).toBe(true);
    await expect(backing.getItem(`${BACKING_KEY}.unreadable`)).resolves.toEqual(damaged);
  });

  it('reports a refused save so the keeper is told to export', async () => {
    class FullStore extends MemoryStorageAdapter {
      public override async setItem(_key: string, _value: Uint8Array | string): Promise<void> {
        throw Object.assign(new Error('The quota has been exceeded.'), {
          name: 'QuotaExceededError',
        });
      }
    }
    const writer = new SqliteWasmStorageAdapter({ backingAdapter: new FullStore() });
    await writer.initialize();

    await expect(writer.setItem('row', 'value')).rejects.toThrow(/quota/i);
    expect(getStorageWarning()?.kind).toBe('write-refused');
    clearStorageWarning();
  });

  it('keeps no copy when the store is simply empty', async () => {
    const backing = new MemoryStorageAdapter();
    await backing.initialize();

    const adapter = await openAdapter(backing);

    expect(adapter.unreadableSnapshotKept).toBe(false);
    await expect(backing.getItem(`${BACKING_KEY}.unreadable`)).resolves.toBeNull();
  });

  it('reopens the rows a previous session saved', async () => {
    const backing = new MemoryStorageAdapter();
    const first = await openAdapter(backing);
    await first.setItem('row:one', 'Maple');
    await first.setItem('row:two', new Uint8Array([1, 2, 3]));
    await first.close();

    const reopened = await openAdapter(backing);

    await expect(reopened.getItem('row:one')).resolves.toBe('Maple');
    await expect(reopened.getItem('row:two')).resolves.toEqual(new Uint8Array([1, 2, 3]));
    await reopened.close();
  });

  it('reports the driver as supported wherever WebAssembly exists', async () => {
    const adapter = await openAdapter();
    await expect(adapter.isSupported()).resolves.toBe(true);
  });
});

describe('reading keys a caller asked for', () => {
  async function seeded(): Promise<SqliteWasmStorageAdapter> {
    const adapter = await openAdapter();
    await adapter.setItem('a%b1', 'one');
    await adapter.setItem('a_b1', 'two');
    await adapter.setItem('axb1', 'three');
    await adapter.setItem('ab1', 'four');
    return adapter;
  }

  it('matches a prefix literally instead of treating % and _ as wildcards', async () => {
    const adapter = await seeded();

    await expect(adapter.keys({ prefix: 'a%b' })).resolves.toEqual(['a%b1']);
    await expect(adapter.keys({ prefix: 'a_b' })).resolves.toEqual(['a_b1']);
  });

  it('orders ascending by default and descending when asked', async () => {
    const adapter = await seeded();

    await expect(adapter.keys()).resolves.toEqual(['a%b1', 'a_b1', 'ab1', 'axb1']);
    await expect(adapter.keys({ reverse: true })).resolves.toEqual([
      'axb1',
      'ab1',
      'a_b1',
      'a%b1',
    ]);
  });

  it('applies a limit with and without an offset', async () => {
    const adapter = await seeded();

    await expect(adapter.keys({ limit: 2 })).resolves.toEqual(['a%b1', 'a_b1']);
    await expect(adapter.keys({ limit: 2, offset: 1 })).resolves.toEqual(['a_b1', 'ab1']);
    await expect(adapter.keys({ offset: 3 })).resolves.toEqual(['axb1']);
  });

  it('ignores a zero or negative limit', async () => {
    const adapter = await seeded();

    await expect(adapter.keys({ limit: 0 })).resolves.toHaveLength(4);
    await expect(adapter.keys({ limit: -2 })).resolves.toHaveLength(4);
  });
});

describe('writing, deleting and counting', () => {
  it('writes text and binary under one key, replacing the previous value', async () => {
    const adapter = await openAdapter();

    await adapter.setItem('photo', 'first');
    await adapter.setItem('photo', new Uint8Array([9, 8]));
    await expect(adapter.getItem('photo')).resolves.toEqual(new Uint8Array([9, 8]));

    await adapter.setItem('photo', 'second');
    await expect(adapter.getItem('photo')).resolves.toBe('second');
  });

  it('deletes a key and leaves the rest alone', async () => {
    const adapter = await openAdapter();
    await adapter.setItem('keep', 'yes');
    await adapter.setItem('drop', 'no');

    await adapter.removeItem('drop');

    await expect(adapter.hasItem('drop')).resolves.toBe(false);
    await expect(adapter.getItem('keep')).resolves.toBe('yes');
    await expect(adapter.getEntryCount()).resolves.toBe(1);
  });

  it('treats an empty batch as a no-op', async () => {
    const adapter = await openAdapter();

    await adapter.batch([]);

    await expect(adapter.getEntryCount()).resolves.toBe(0);
  });

  it('applies puts and deletes in one batch', async () => {
    const adapter = await openAdapter();
    await adapter.setItem('old', 'value');

    await adapter.batch([
      { type: 'delete', key: 'old' },
      { type: 'put', key: 'new', value: 'fresh' },
    ]);

    await expect(adapter.getItem('old')).resolves.toBeNull();
    await expect(adapter.getItem('new')).resolves.toBe('fresh');
  });

  it('estimates the payload from the stored text and binary bytes', async () => {
    const adapter = await openAdapter();
    await adapter.setItem('text', 'hello');
    await adapter.setItem('blob', new Uint8Array(3));

    await expect(adapter.estimatePayloadBytes()).resolves.toBe(8);
  });

  it('clears every row', async () => {
    const adapter = await openAdapter();
    await adapter.setItem('a', '1');
    await adapter.setItem('b', '2');

    await adapter.clear();

    await expect(adapter.keys()).resolves.toEqual([]);
  });
});

describe('transactions a caller stages', () => {
  it('applies staged writes only at commit', async () => {
    const adapter = await openAdapter();
    const tx = await adapter.beginTransaction();

    await tx.put('staged', 'value');
    await expect(adapter.getItem('staged')).resolves.toBeNull();

    await tx.commit();
    await expect(adapter.getItem('staged')).resolves.toBe('value');
  });

  it('discards staged writes on rollback', async () => {
    const adapter = await openAdapter();
    const tx = await adapter.beginTransaction();

    await tx.put('discarded', 'value');
    await tx.delete('anything');
    await tx.rollback();

    await expect(adapter.getItem('discarded')).resolves.toBeNull();
  });

  it('refuses work staged after the transaction settled', async () => {
    const adapter = await openAdapter();
    const committed = await adapter.beginTransaction();
    await committed.commit();
    await expect(committed.put('late', 'value')).rejects.toThrow('Transaction already settled');

    const rolledBack = await adapter.beginTransaction();
    await rolledBack.rollback();
    await expect(rolledBack.delete('late')).rejects.toThrow('Transaction already settled');
    await expect(rolledBack.commit()).rejects.toThrow('Transaction already settled');
  });
});

describe('raw images and figures', () => {
  it('refuses a file that does not start with the SQLite header', async () => {
    const adapter = await openAdapter();

    await expect(adapter.importRawSqliteBytes(new Uint8Array(200))).rejects.toThrow(
      'Invalid SQLite 3 binary file header'
    );
  });

  it('restores an exported image into a fresh adapter', async () => {
    const source = await openAdapter();
    await source.setItem('carried', 'value');
    const image = await source.exportRawSqliteBytes();

    const target = await openAdapter();
    await target.importRawSqliteBytes(image!);

    await expect(target.getItem('carried')).resolves.toBe('value');
  });

  it('reports the larger of the backing quota and the database image', async () => {
    const adapter = await openAdapter();
    await adapter.setItem('row', 'value');

    const image = await adapter.exportRawSqliteBytes();
    const quota = await adapter.getQuotaInfo();

    expect(quota.bytesUsed).toBeGreaterThanOrEqual(image!.byteLength);
  });

  it('keeps working after a close by reopening the saved image', async () => {
    const backing = new MemoryStorageAdapter();
    const adapter = await openAdapter(backing);
    await adapter.setItem('survivor', 'value');

    await adapter.close();
    await expect(adapter.getItem('survivor')).resolves.toBe('value');
    await adapter.close();
  });
});
