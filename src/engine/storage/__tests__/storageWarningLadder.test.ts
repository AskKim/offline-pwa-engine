/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * A database driver that will not start means the app opens on a store that holds none of the
 * keeper's rows. The ladder must say so, not fall back in silence.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../sqliteWasmStorageAdapter', () => ({
  SqliteWasmStorageAdapter: class {
    public readonly name = 'sqlite-wasm(fake)';
    public async isSupported(): Promise<boolean> {
      return true;
    }
    public async initialize(): Promise<void> {
      throw new Error('sql.js wasm did not load');
    }
    public async setItem(): Promise<void> {}
    public async getItem(): Promise<null> {
      return null;
    }
  },
}));

import { createResilientStorageAdapter } from '../resilientStorageAdapter';
import { clearStorageWarning, getStorageWarning } from '../storageWatch';

const bridge = {
  detectCapabilities: async () => ({
    supportsOpfs: true,
    supportsIndexedDb: false,
    supportsWebSqlite: true,
    requiresIosStorageBridge: false,
    hasNativeBridge: false,
  }),
  logDiagnostic: vi.fn(),
  invokeStorageBridge: undefined,
};

afterEach(() => clearStorageWarning());

describe('the storage ladder', () => {
  it('tells the keeper when the database driver will not start', async () => {
    await expect(
      createResilientStorageAdapter({
        bridge: bridge as never,
        preferSqliteWasm: true,
        allowMemoryFallback: false,
      })
    ).rejects.toThrow();

    expect(getStorageWarning()?.kind).toBe('driver-unavailable');
    expect(bridge.logDiagnostic).toHaveBeenCalledWith(
      'warn',
      'STORAGE_ADAPTER_FALLBACK',
      expect.stringContaining('wasm did not load')
    );
  });
});
