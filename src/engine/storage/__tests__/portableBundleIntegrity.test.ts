import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import type { PortableStorageBundle, PortableStorageEntry } from '../resilientStorageAdapter';
import {
  PORTABLE_STORAGE_BUNDLE_FORMAT,
  restorePortableStorageBundle,
} from '../resilientStorageAdapter';
import { MemoryStorageAdapter } from '../browserStorageAdapters';
import { fnv1a64Hex } from '../../primitives';

/** The digest layout the bundle has always used, so the export/restore pair is tested end to end. */
const canonicalJson = (entries: PortableStorageEntry[]) =>
  JSON.stringify(
    entries
      .slice()
      .sort((a, b) => a.key.localeCompare(b.key))
      .map((e) => [e.key, e.encoding, e.value])
  );

const legacyText = (entries: PortableStorageEntry[]) =>
  entries
    .slice()
    .sort((a, b) => a.key.localeCompare(b.key))
    .map((e) => `${e.key}:${e.encoding}:${e.value}`)
    .join('\n');

const digestOf = (text: string) => {
  const bytes = new TextEncoder().encode(text);
  return {
    checksumHex: fnv1a64Hex(bytes),
    sha256Hex: createHash('sha256').update(bytes).digest('hex'),
  };
};

const bundleOf = (entries: PortableStorageEntry[]): PortableStorageBundle => ({
  format: PORTABLE_STORAGE_BUNDLE_FORMAT,
  schemaVersion: 1,
  exportedAtIso: '2026-12-02T00:00:00.000Z',
  driver: 'memory',
  entryCount: entries.length,
  entries,
  ...digestOf(canonicalJson(entries)),
});

const adapter = () => new MemoryStorageAdapter();

/**
 * The bundle digest is the only thing standing between a hand-edited backup and a workspace restore,
 * so it has to bind the entry structure rather than a text layout a stored value can imitate.
 */
describe('portable storage bundle integrity binds the entries themselves', () => {
  it('round-trips a bundle whose values contain the old separator', async () => {
    const store = adapter();
    const entries: PortableStorageEntry[] = [
      { key: 'a', encoding: 'utf8', value: 'x\ny:utf8:z' },
      { key: 'b', encoding: 'utf8', value: 'plain' },
    ];
    await store.setItem('a', 'x\ny:utf8:z');
    await store.setItem('b', 'plain');

    const restored = adapter();
    const result = await restorePortableStorageBundle(restored, bundleOf(entries));
    expect(result.restoredCount).toBe(2);
    expect(await restored.getItem('a')).toBe('x\ny:utf8:z');
  });

  it('rejects a bundle whose entries no longer match their digest', async () => {
    const entries: PortableStorageEntry[] = [
      { key: 'a', encoding: 'utf8', value: 'original' },
      { key: 'b', encoding: 'utf8', value: 'second' },
    ];
    const tampered: PortableStorageBundle = {
      ...bundleOf(entries),
      entries: [
        { key: 'a', encoding: 'utf8', value: 'swapped' },
        { key: 'b', encoding: 'utf8', value: 'second' },
      ],
    };
    await expect(restorePortableStorageBundle(adapter(), tampered)).rejects.toThrow(
      /checksum verification failed/
    );
  });

  it('cannot be spoofed by a value that imitates the line layout', async () => {
    const exported: PortableStorageEntry[] = [
      { key: 'a', encoding: 'utf8', value: 'x\ny:utf8:z' },
    ];
    const rebuilt: PortableStorageEntry[] = [
      { key: 'a', encoding: 'utf8', value: 'x' },
      { key: 'y', encoding: 'utf8', value: 'z' },
    ];
    const spoofed: PortableStorageBundle = {
      ...bundleOf(exported),
      entryCount: rebuilt.length,
      entries: rebuilt,
    };
    await expect(restorePortableStorageBundle(adapter(), spoofed)).rejects.toThrow(
      /checksum verification failed/
    );
  });

  it('rejects an entry encoding it cannot decode instead of restoring the raw text', async () => {
    const entries = [
      { key: 'a', encoding: 'weird' as unknown as 'utf8', value: 'QQ==' },
    ] as PortableStorageEntry[];
    await expect(restorePortableStorageBundle(adapter(), bundleOf(entries))).rejects.toThrow(
      /unreadable entry/
    );
  });

  it('rejects a bundle whose declared entry count disagrees with its entries', async () => {
    const entries: PortableStorageEntry[] = [{ key: 'a', encoding: 'utf8', value: 'one' }];
    const bundle = { ...bundleOf(entries), entryCount: 2 };
    await expect(restorePortableStorageBundle(adapter(), bundle)).rejects.toThrow(
      /entry count does not match/
    );
  });

  it('still restores a backup exported under the legacy line layout', async () => {
    const entries: PortableStorageEntry[] = [
      { key: 'a', encoding: 'utf8', value: 'first' },
      { key: 'b', encoding: 'base64', value: 'AQID' },
    ];
    const legacy: PortableStorageBundle = {
      format: PORTABLE_STORAGE_BUNDLE_FORMAT,
      schemaVersion: 1,
      exportedAtIso: '2026-11-30T00:00:00.000Z',
      driver: 'memory',
      entryCount: entries.length,
      entries,
      ...digestOf(legacyText(entries)),
    };
    const store = adapter();
    const result = await restorePortableStorageBundle(store, legacy);
    expect(result.restoredCount).toBe(2);
    expect(await store.getItem('a')).toBe('first');
  });
});
