/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Row M5 E5 of workorder-coverage-repo-sweep-3: the native-bridge storage adapter edge refusals.
 * A bridge that is absent (no `invokeStorageBridge`), a bridge that refuses a write or delete, and
 * a bridge that answers a read or list with a shape the adapter must reject or decode defensively.
 * The module under test is never mocked; every stand-in sits on the `IPlatformBridge` edge.
 */

import { describe, expect, it } from 'vitest';
import type {
  IPlatformBridge,
  NativeStorageBridgeOperation,
  NativeStorageBridgeResult,
  PlatformCapabilities,
} from '../bridge/platformBridge.interface';
import { NativeBridgeStorageAdapter } from '../storage/nativeBridgeStorageAdapter';

function makeCapabilities(hasNativeBridge: boolean): PlatformCapabilities {
  return {
    shell: 'ios-wkwebview',
    hasNativeBridge,
    hasPersistentStorage: hasNativeBridge,
    requiresIosStorageBridge: true,
    supportsOpfs: false,
    supportsIndexedDb: false,
    supportsWebSqlite: false,
    supportsWebWorkers: false,
    canPrintDirect: false,
    canShareBinary: false,
    canAccessFileSystem: false,
    hasHardwareBackNavigation: false,
    hasNfc: false,
  };
}

function makeBridge(
  options: {
    hasNativeBridge?: boolean;
    handler?: (op: NativeStorageBridgeOperation) => Promise<NativeStorageBridgeResult>;
  } = {}
): IPlatformBridge {
  const hasNativeBridge = options.hasNativeBridge ?? options.handler !== undefined;
  const bridge: IPlatformBridge = {
    shellType: 'ios-wkwebview',
    detectCapabilities: async () => makeCapabilities(hasNativeBridge),
    getCapabilities: () => makeCapabilities(hasNativeBridge),
    exportBinary: async () => ({ ok: false, handledBy: 'error' }),
    printDocument: async () => false,
    registerBackHandler: () => () => undefined,
    logDiagnostic: () => undefined,
  };
  if (options.handler) {
    bridge.invokeStorageBridge = options.handler;
  }
  return bridge;
}

describe('NativeBridgeStorageAdapter with an absent bridge', () => {
  it('reports unsupported and refuses every bridge-backed operation without throwing for reads', async () => {
    const adapter = new NativeBridgeStorageAdapter(makeBridge(), 'absentns');

    expect(adapter.name).toBe('native-bridge(ios-wkwebview)');
    await expect(adapter.isSupported()).resolves.toBe(false);
    await expect(adapter.initialize()).rejects.toThrow('Native storage bridge is unavailable');
    await expect(adapter.getItem('k')).resolves.toBeNull();
    await expect(adapter.hasItem('k')).resolves.toBe(false);
    await expect(adapter.setItem('k', 'v')).rejects.toThrow('Native storage bridge is unavailable');
    await expect(adapter.removeItem('k')).resolves.toBeUndefined();
    await expect(adapter.keys()).resolves.toEqual([]);
    await expect(adapter.keys({ prefix: 'k' })).resolves.toEqual([]);
    await expect(adapter.getQuotaInfo()).resolves.toEqual({ bytesUsed: 0 });
    await expect(adapter.clear()).resolves.toBeUndefined();
  });
});

describe('NativeBridgeStorageAdapter with a bridge mounted but not configured', () => {
  it('reports unsupported and refuses initialize when capabilities report no native bridge', async () => {
    const adapter = new NativeBridgeStorageAdapter(
      makeBridge({ hasNativeBridge: false, handler: async () => ({ ok: true }) }),
      'unconfiguredns'
    );

    await expect(adapter.isSupported()).resolves.toBe(false);
    await expect(adapter.initialize()).rejects.toThrow(
      'Native storage bridge is not configured in this environment'
    );
  });
});

describe('NativeBridgeStorageAdapter write and delete refusals', () => {
  it('throws the host error message on a refused write and the fallback sentence without one', async () => {
    const bridge = makeBridge({
      handler: async (op) => {
        if (op.action === 'write' && op.key?.endsWith('full')) {
          return { ok: false, error: 'disk full' };
        }
        if (op.action === 'write') {
          return { ok: false };
        }
        return { ok: true };
      },
    });
    const adapter = new NativeBridgeStorageAdapter(bridge, 'writesns');

    await expect(adapter.setItem('full', 'value')).rejects.toThrow('disk full');
    await expect(adapter.setItem('bare', 'value')).rejects.toThrow(
      'Native storage bridge write failed'
    );
  });

  it('throws the host error message on a refused delete and the fallback sentence without one', async () => {
    const bridge = makeBridge({
      handler: async (op) => {
        if (op.action === 'delete' && op.key?.endsWith('locked')) {
          return { ok: false, error: 'file locked' };
        }
        if (op.action === 'delete') {
          return { ok: false };
        }
        return { ok: true };
      },
    });
    const adapter = new NativeBridgeStorageAdapter(bridge, 'deletesns');

    await expect(adapter.removeItem('locked')).rejects.toThrow('file locked');
    await expect(adapter.removeItem('bare')).rejects.toThrow(
      'Native storage bridge delete failed'
    );
  });

  it('encodes a binary write as base64 JSON at the bridge edge', async () => {
    const seen: NativeStorageBridgeOperation[] = [];
    const bridge = makeBridge({
      handler: async (op) => {
        seen.push(op);
        return { ok: true };
      },
    });
    const adapter = new NativeBridgeStorageAdapter(bridge, 'binaryns');
    await adapter.initialize();

    await adapter.setItem('bytes', new Uint8Array([0, 1, 2, 255]));

    expect(seen).toHaveLength(1);
    expect(seen[0].action).toBe('write');
    expect(seen[0].key).toBe('kv__binaryns__bytes');
    expect(seen[0].data).toBe('{"encoding":"base64","payload":"AAEC/w=="}');
  });
});

describe('NativeBridgeStorageAdapter read and list shape rejections', () => {
  it('returns null for a refused read and decodes only recognised shapes, rejecting the rest raw', async () => {
    const referenceBytes = new Uint8Array([1, 2, 3]);
    const shapes: Record<string, unknown> = {
      refused: undefined,
      nullish: null,
      binary: referenceBytes,
      number: 42,
      text: JSON.stringify({ encoding: 'utf8', payload: 'hello' }),
      binaryEncoded: JSON.stringify({ encoding: 'base64', payload: 'AAEC/w==' }),
      badPayload: '{"encoding":"utf8","payload":12}',
      badEncoding: '{"encoding":"latin1","payload":"abc"}',
      jsonNull: 'null',
      jsonString: '"quoted"',
      plain: 'plain text',
    };
    const bridge = makeBridge({
      handler: async (op) => {
        if (op.key?.endsWith('refused')) {
          return { ok: false, error: 'read refused' };
        }
        return { ok: true, data: shapes[op.key?.replace('kv__shapesns__', '') ?? ''] };
      },
    });
    const adapter = new NativeBridgeStorageAdapter(bridge, 'shapesns');

    await expect(adapter.getItem('refused')).resolves.toBeNull();
    await expect(adapter.getItem('nullish')).resolves.toBeNull();

    const binary = await adapter.getItem('binary');
    expect(binary).toBeInstanceOf(Uint8Array);
    expect(binary).not.toBe(referenceBytes);
    expect(Array.from(binary as Uint8Array)).toEqual([1, 2, 3]);

    await expect(adapter.getItem('number')).resolves.toBe('42');
    await expect(adapter.getItem('text')).resolves.toBe('hello');

    const decoded = await adapter.getItem('binaryEncoded');
    expect(Array.from(decoded as Uint8Array)).toEqual([0, 1, 2, 255]);

    await expect(adapter.getItem('badPayload')).resolves.toBe(
      '{"encoding":"utf8","payload":12}'
    );
    await expect(adapter.getItem('badEncoding')).resolves.toBe(
      '{"encoding":"latin1","payload":"abc"}'
    );
    await expect(adapter.getItem('jsonNull')).resolves.toBe('null');
    await expect(adapter.getItem('jsonString')).resolves.toBe('"quoted"');
    await expect(adapter.getItem('plain')).resolves.toBe('plain text');
  });

  it('drops a refused or non-array list answer and keeps foreign keys raw while filtering, sorting and slicing', async () => {
    let listResult: NativeStorageBridgeResult = { ok: false, error: 'list refused' };
    const bridge = makeBridge({
      handler: async (op) => {
        if (op.action === 'list') return listResult;
        return { ok: true };
      },
    });
    const adapter = new NativeBridgeStorageAdapter(bridge, 'listns');

    await expect(adapter.keys()).resolves.toEqual([]);

    listResult = { ok: true, data: 'not-an-array' };
    await expect(adapter.keys()).resolves.toEqual([]);

    listResult = {
      ok: true,
      data: ['kv__listns__beta', 'foreign_key', 'kv__listns__alpha', 'kv__listns__alpine'],
    };
    await expect(adapter.keys()).resolves.toEqual(['alpha', 'alpine', 'beta', 'foreign_key']);
    await expect(adapter.keys({ prefix: 'al' })).resolves.toEqual(['alpha', 'alpine']);
    await expect(adapter.keys({ reverse: true })).resolves.toEqual([
      'foreign_key',
      'beta',
      'alpine',
      'alpha',
    ]);
    await expect(adapter.keys({ offset: 1, limit: 2 })).resolves.toEqual(['alpine', 'beta']);
    await expect(adapter.keys({ offset: -3 })).resolves.toEqual([
      'alpha',
      'alpine',
      'beta',
      'foreign_key',
    ]);
  });

  it('sums string, binary and missing values and clears every listed key', async () => {
    const stored = new Map<string, string>();
    const bridge = makeBridge({
      handler: async (op) => {
        if (op.action === 'write' && op.key && typeof op.data === 'string') {
          stored.set(op.key, op.data);
          return { ok: true };
        }
        if (op.action === 'read' && op.key) {
          return { ok: true, data: stored.get(op.key) ?? null };
        }
        if (op.action === 'delete' && op.key) {
          stored.delete(op.key);
          return { ok: true };
        }
        if (op.action === 'list') {
          return { ok: true, data: [...stored.keys(), 'kv__quotans__ghost'] };
        }
        return { ok: false, error: 'unknown' };
      },
    });
    const adapter = new NativeBridgeStorageAdapter(bridge, 'quotans');
    const binary = new Uint8Array([1, 2, 3, 4]);
    await adapter.setItem('text', 'héllo');
    await adapter.setItem('bin', binary);

    const quota = await adapter.getQuotaInfo();
    expect(quota.bytesUsed).toBe(6 + binary.byteLength);

    await adapter.clear();
    expect(stored.size).toBe(0);
    expect(await adapter.keys()).toEqual(['ghost']);
  });
});
