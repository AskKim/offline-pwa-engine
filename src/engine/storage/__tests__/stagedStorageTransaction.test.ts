// @vitest-environment node
/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * PART 1 — FOR HUMANS: Proves the shared transaction helper stages writes, applies them only at
 * commit, and refuses work after it settles.
 * PART 2 — FOR AI / DEVELOPERS:
 *
 * Shared staged transaction helper suite (`src/engine/storage/__tests__/stagedStorageTransaction.test.ts`).
 * One table drives both settlement paths so Memory, IndexedDB, and SQLite adapters share the same
 * contract through `createStagedStorageTransaction`.
 */

import { describe, expect, it } from 'vitest';
import {
  createStagedStorageTransaction,
  type StorageBatchOperation,
} from '../storageAdapter.interface';

describe('createStagedStorageTransaction', () => {
  it.each([
    { settle: 'commit', applies: true },
    { settle: 'rollback', applies: false },
  ] as const)('stages writes and settles once on $settle', async ({ settle, applies }) => {
    const batches: StorageBatchOperation[][] = [];
    const tx = createStagedStorageTransaction(async (operations) => {
      batches.push(operations);
    });

    await tx.put('kept', 'value');
    await tx.delete('gone');
    expect(batches).toEqual([]);

    await tx[settle]();

    expect(batches).toEqual(
      applies
        ? [
            [
              { type: 'put', key: 'kept', value: 'value' },
              { type: 'delete', key: 'gone' },
            ],
          ]
        : []
    );

    await expect(tx.put('late', 'value')).rejects.toThrow('Transaction already settled');
    await expect(tx.delete('late')).rejects.toThrow('Transaction already settled');
    await expect(tx.commit()).rejects.toThrow('Transaction already settled');
  });
});
