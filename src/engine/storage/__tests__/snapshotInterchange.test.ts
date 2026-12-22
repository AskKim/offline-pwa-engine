import { describe, expect, it } from 'vitest';
import { MemoryStorageAdapter } from '../browserStorageAdapters';
import {
  exportPortableStorageBundle,
  restorePortableStorageBundle,
} from '../resilientStorageAdapter';

describe('snapshot as the interchange format (S3)', () => {
  it('imports a newer snapshot with nothing lost (rollback case)', async () => {
    const source = new MemoryStorageAdapter();
    await source.initialize();
    await source.setItem('a', 'newer');
    const bundle = await exportPortableStorageBundle(source, undefined, { epoch: 2, formatVersion: 1 });

    const target = new MemoryStorageAdapter();
    await target.initialize();
    await target.setItem('a', 'older');

    const result = await restorePortableStorageBundle(target, bundle, {
      clearExisting: true,
      currentEpoch: 1,
      currentFormatVersion: 1,
    });
    expect(result.restoredCount).toBe(1);
    expect(await target.getItem('a')).toBe('newer');
  });

  it('refuses an older snapshot (downgrade case)', async () => {
    const source = new MemoryStorageAdapter();
    await source.initialize();
    await source.setItem('a', 'older');
    const bundle = await exportPortableStorageBundle(source, undefined, { epoch: 1, formatVersion: 1 });

    const target = new MemoryStorageAdapter();
    await target.initialize();

    await expect(
      restorePortableStorageBundle(target, bundle, {
        clearExisting: true,
        currentEpoch: 2,
        currentFormatVersion: 1,
      })
    ).rejects.toThrow(/refusing downgrade/i);
  });

  it('refuses to migrate a newer pool downward (format-refusal case)', async () => {
    const source = new MemoryStorageAdapter();
    await source.initialize();
    await source.setItem('a', 'old format');
    const bundle = await exportPortableStorageBundle(source, undefined, { epoch: 5, formatVersion: 1 });

    const target = new MemoryStorageAdapter();
    await target.initialize();

    await expect(
      restorePortableStorageBundle(target, bundle, {
        clearExisting: true,
        currentEpoch: 1,
        currentFormatVersion: 2,
      })
    ).rejects.toThrow(/newer pool downward/i);
  });
});
