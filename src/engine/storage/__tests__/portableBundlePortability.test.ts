import { describe, expect, it } from 'vitest';
import { MemoryStorageAdapter } from '../browserStorageAdapters';
import { SqliteWasmStorageAdapter } from '../sqliteWasmStorageAdapter';
import {
  exportPortableStorageBundle,
  restorePortableStorageBundle,
} from '../resilientStorageAdapter';

describe('portable bundle portability: pool -> sql.js -> pool', () => {
  it('round-trips entries and preserves the driver field', async () => {
    const pool = new MemoryStorageAdapter();
    await pool.initialize();
    await pool.setItem('p:text', 'hello');
    await pool.setItem('p:bin', new Uint8Array([1, 2, 3]));

    const poolBundle = await exportPortableStorageBundle(pool, 'p:');
    expect(poolBundle.driver).toBe('memory');
    expect(poolBundle.entryCount).toBe(2);

    const sql = new SqliteWasmStorageAdapter({ backingAdapter: new MemoryStorageAdapter() });
    await sql.initialize();
    const imported = await restorePortableStorageBundle(sql, poolBundle, { clearExisting: true });
    expect(imported.restoredCount).toBe(2);
    expect(await sql.getItem('p:text')).toBe('hello');
    expect(await sql.getItem('p:bin')).toEqual(new Uint8Array([1, 2, 3]));

    const sqlBundle = await exportPortableStorageBundle(sql, 'p:');
    expect(sqlBundle.driver).toBe('sqlite-wasm');
    expect(sqlBundle.entries).toEqual(poolBundle.entries);

    const pool2 = new MemoryStorageAdapter();
    await pool2.initialize();
    const restored = await restorePortableStorageBundle(pool2, sqlBundle, { clearExisting: true });
    expect(restored.restoredCount).toBe(2);
    expect(await pool2.getItem('p:text')).toBe('hello');
    expect(await pool2.getItem('p:bin')).toEqual(new Uint8Array([1, 2, 3]));

    const finalBundle = await exportPortableStorageBundle(pool2, 'p:');
    expect(finalBundle.driver).toBe('memory');
    expect(finalBundle.entries).toEqual(poolBundle.entries);
  });
});
