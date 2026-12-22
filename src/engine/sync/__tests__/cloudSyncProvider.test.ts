/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { describe, expect, it, vi } from 'vitest';
import {
  createCloudSyncProviderRegistry,
  type CloudSyncDeltaResult,
  type CloudSyncFileMeta,
  type ICloudSyncProvider,
} from '../cloudSyncProvider.interface';

function makeProvider(id: string, label = `Provider ${id}`): ICloudSyncProvider {
  const sampleMeta: CloudSyncFileMeta = {
    id: `${id}-file-1`,
    name: 'snapshot.json',
    sizeBytes: 128,
  };
  const emptyDelta: CloudSyncDeltaResult = {
    cursor: 'cursor-1',
    hasMore: false,
    files: [sampleMeta],
  };

  return {
    id,
    label,
    isConfigured: vi.fn(() => true),
    listFiles: vi.fn(async () => [sampleMeta]),
    pullDelta: vi.fn(async () => emptyDelta),
    pushDelta: vi.fn(async () => emptyDelta),
    revoke: vi.fn(async () => {}),
  };
}

describe('createCloudSyncProviderRegistry', () => {
  it('registers, retrieves, lists, and unregisters cloud sync providers', () => {
    const registry = createCloudSyncProviderRegistry();
    const gdrive = makeProvider('google-drive', 'Google Drive');
    const webdav = makeProvider('webdav', 'WebDAV');

    registry.register(gdrive);
    registry.register(webdav);

    expect(registry.get('google-drive')).toBe(gdrive);
    expect(registry.get('webdav')).toBe(webdav);
    expect(registry.get('missing')).toBeUndefined();
    expect(registry.list().map((p) => p.id)).toEqual(['google-drive', 'webdav']);

    expect(registry.unregister('google-drive')).toBe(true);
    expect(registry.unregister('google-drive')).toBe(false);
    expect(registry.get('google-drive')).toBeUndefined();
    expect(registry.list().map((p) => p.id)).toEqual(['webdav']);
  });

  it('rejects duplicate or empty provider ids and trims lookup ids', () => {
    const registry = createCloudSyncProviderRegistry();
    const icloud = makeProvider(' icloud ');
    registry.register(icloud);

    expect(registry.get('icloud')).toBe(icloud);
    expect(registry.get(' icloud ')).toBe(icloud);
    expect(() => registry.register(makeProvider('icloud'))).toThrow(/already registered/i);
    expect(() => registry.register(makeProvider('   '))).toThrow(/non-empty id/i);
    expect(registry.unregister(' icloud ')).toBe(true);
    expect(registry.get('icloud')).toBeUndefined();
  });
});
