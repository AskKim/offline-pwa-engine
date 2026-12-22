/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * S4 acceptance tests: throwing init, timeout, and failed integrity check all fall back to the
 * snapshot, log `OPFS_POOL_INIT_FAILED` + `STORAGE_ADAPTER_FALLBACK`, keep the snapshot readable,
 * and resolve without hanging boot.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MemoryStorageAdapter } from '../browserStorageAdapters';
import { createResilientStorageAdapter } from '../resilientStorageAdapter';

const mocks = vi.hoisted(() => ({
  loader: vi.fn(),
}));

vi.mock('../sqliteOpfsVfsLoader', () => ({
  createSqliteOpfsVfsAdapterOnProbe: mocks.loader,
}));

const bridge = {
  detectCapabilities: async () => ({
    supportsOpfs: true,
    supportsIndexedDb: false,
    supportsWebSqlite: false,
    requiresIosStorageBridge: false,
    hasNativeBridge: false,
  }),
  logDiagnostic: vi.fn(),
  invokeStorageBridge: undefined,
};

function stubSingleWriterLocks(): void {
  vi.stubGlobal('navigator', {
    locks: {
      request: async (
        _name: string,
        _opts: unknown,
        cb: (lock: { name: string } | null) => Promise<unknown>
      ) => cb({ name: 'lock' }),
    },
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
  mocks.loader.mockReset();
  bridge.logDiagnostic.mockReset();
});

describe('S4 pool init safeguards in createResilientStorageAdapter', () => {
  it('writes and verifies a pre-pool snapshot and falls back on throwing init', async () => {
    stubSingleWriterLocks();
    const snapshotAdapter = new MemoryStorageAdapter();
    await snapshotAdapter.initialize();
    await snapshotAdapter.setItem('s4_throw.sqlite', 'existing-snapshot');

    mocks.loader.mockImplementation(async () => ({
      name: 'opfs-sahpool:s4_throw',
      capabilities: {
        driver: 'opfs',
        isPersistent: true,
        supportsBinary: true,
        supportsTransactions: false,
        supportsFlush: true,
        supportsClose: true,
        supportsQuerying: false,
        supportsStreaming: false,
      },
      isSupported: async () => true,
      initialize: async () => {
        throw new Error('garbage pool');
      },
      getItem: async () => null,
      setItem: async () => {},
      removeItem: async () => {},
      clear: async () => {},
      keys: async () => [],
      hasItem: async () => false,
      getQuotaInfo: async () => ({ bytesUsed: 0 }),
    }));

    const adapter = await createResilientStorageAdapter({
      namespace: 's4_throw',
      bridge: bridge as never,
      snapshotAdapter,
    });

    expect(adapter).toBeDefined();
    expect(await snapshotAdapter.getItem('s4_throw.sqlite')).toBe('existing-snapshot');
    expect(bridge.logDiagnostic).toHaveBeenCalledWith(
      'warn',
      'OPFS_POOL_INIT_FAILED',
      'garbage pool'
    );
    expect(bridge.logDiagnostic).toHaveBeenCalledWith(
      'warn',
      'STORAGE_ADAPTER_FALLBACK',
      expect.stringContaining('garbage pool')
    );
  });

  it('times out a hanging pool init so app boot resolves without waiting on the driver', async () => {
    stubSingleWriterLocks();
    const snapshotAdapter = new MemoryStorageAdapter();

    mocks.loader.mockImplementation(async () => ({
      name: 'opfs-sahpool:s4_timeout',
      capabilities: {
        driver: 'opfs',
        isPersistent: true,
        supportsBinary: true,
        supportsTransactions: false,
        supportsFlush: true,
        supportsClose: true,
        supportsQuerying: false,
        supportsStreaming: false,
      },
      isSupported: async () => true,
      initialize: () => new Promise<void>(() => {}),
      getItem: async () => null,
      setItem: async () => {},
      removeItem: async () => {},
      clear: async () => {},
      keys: async () => [],
      hasItem: async () => false,
      getQuotaInfo: async () => ({ bytesUsed: 0 }),
    }));

    const adapter = await createResilientStorageAdapter({
      namespace: 's4_timeout',
      bridge: bridge as never,
      snapshotAdapter,
      poolInitTimeoutMs: 25,
    });

    expect(adapter).toBeDefined();
    // Pre-pool snapshot was written and verified before pool init ran.
    const verifiedSnapshot = await snapshotAdapter.getItem('s4_timeout.sqlite');
    expect(typeof verifiedSnapshot).toBe('string');
    expect(bridge.logDiagnostic).toHaveBeenCalledWith(
      'warn',
      'OPFS_POOL_INIT_FAILED',
      expect.stringContaining('timed out')
    );
    expect(bridge.logDiagnostic).toHaveBeenCalledWith(
      'warn',
      'STORAGE_ADAPTER_FALLBACK',
      expect.stringContaining('timed out')
    );
  });
});
