/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * PART 1 — FOR HUMANS: Importing the storage door must not require the SQLite download. Only a
 * real SQLite store needs it, and when it is missing that store says so in one plain sentence.
 * PART 2 — FOR AI / DEVELOPERS:
 *
 * Pins the dynamic `import('sql.js')` in `sqliteWasmStorageAdapter.ts`: with `sql.js` unable to
 * load, the storage barrel still imports and exports `SqliteWasmStorageAdapter`, and starting the
 * adapter without a custom loader rejects with its own missing-driver sentence.
 */

import { describe, expect, it, vi } from 'vitest';

vi.mock('sql.js', () => {
  throw new Error("Cannot find package 'sql.js'");
});

describe('the SQLite-WASM adapter without sql.js', () => {
  it('imports the storage barrel and names the missing driver when the SQLite path starts', async () => {
    const storage = await import('../index');

    expect(typeof storage.SqliteWasmStorageAdapter).toBe('function');

    const adapter = new storage.SqliteWasmStorageAdapter();
    await expect(adapter.initialize()).rejects.toThrow(
      'The SQLite database driver is not installed on this device.'
    );
  });
});
