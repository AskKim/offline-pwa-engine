/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * TAURI-STORAGE-KEY-COLON-1: NativeBridgeStorageAdapter scoped keys must pass the Windows bridge
 * validator in `desktop-wrapper/src-tauri/src/shell_naming.rs` (`safe_storage_key`), and a
 * scoped key must round-trip through read, write, delete and list.
 */

import { describe, expect, it } from 'vitest';
import {
  createPlatformBridge,
  type IPlatformBridge,
  type NativeStorageBridgeOperation,
  type NativeStorageBridgeResult,
} from '@engine/bridge';
import { NativeBridgeStorageAdapter } from '../nativeBridgeStorageAdapter';

const RESERVED_DEVICE_NAMES = new Set([
  'CON',
  'PRN',
  'AUX',
  'NUL',
  'COM1',
  'COM2',
  'COM3',
  'COM4',
  'COM5',
  'COM6',
  'COM7',
  'COM8',
  'COM9',
  'LPT1',
  'LPT2',
  'LPT3',
  'LPT4',
  'LPT5',
  'LPT6',
  'LPT7',
  'LPT8',
  'LPT9',
]);

/** Mirror of Rust `safe_storage_key`; returns null where the Windows bridge refuses the key. */
function safeStorageKey(key: string): string | null {
  if (
    key.length === 0 ||
    key.length > 200 ||
    key.startsWith('.') ||
    key.endsWith('.') ||
    key.includes('..') ||
    RESERVED_DEVICE_NAMES.has(key.split('.')[0].toUpperCase()) ||
    !/^[A-Za-z0-9._-]+$/.test(key)
  ) {
    return null;
  }
  return key;
}

function createValidatorBridge(): { bridge: IPlatformBridge; host: Map<string, string> } {
  const host = new Map<string, string>();
  const invalid = (): NativeStorageBridgeResult => ({ ok: false, error: 'Invalid storage key' });
  const bridge = createPlatformBridge({
    storageBridgeHandler: async (
      op: NativeStorageBridgeOperation
    ): Promise<NativeStorageBridgeResult> => {
      if (op.action === 'list') {
        return { ok: true, data: Array.from(host.keys()) };
      }
      const key = safeStorageKey(op.key ?? '');
      if (key === null) return invalid();
      if (op.action === 'write' && typeof op.data === 'string') {
        host.set(key, op.data);
        return { ok: true };
      }
      if (op.action === 'read') {
        return { ok: true, data: host.get(key) ?? null };
      }
      if (op.action === 'delete') {
        host.delete(key);
        return { ok: true };
      }
      return { ok: false, error: 'Unknown op' };
    },
  });
  return { bridge, host };
}

describe('NativeBridgeStorageAdapter scoped keys (TAURI-STORAGE-KEY-COLON-1)', () => {
  it('writes, reads and deletes a scoped key accepted by the Windows key validator', async () => {
    const { bridge, host } = createValidatorBridge();
    const adapter = new NativeBridgeStorageAdapter(bridge, 'app_core');
    await adapter.initialize();

    await adapter.setItem('activeSpeciesData', 'sample-value');
    expect(host.size).toBe(1);
    const stored = Array.from(host.keys())[0];
    expect(safeStorageKey(stored)).toBe(stored);
    expect(stored).not.toContain(':');

    expect(await adapter.getItem('activeSpeciesData')).toBe('sample-value');
    expect(await adapter.hasItem('activeSpeciesData')).toBe(true);
    expect(await adapter.keys()).toEqual(['activeSpeciesData']);

    await adapter.removeItem('activeSpeciesData');
    expect(await adapter.getItem('activeSpeciesData')).toBeNull();
    expect(host.size).toBe(0);
  });

  it('encodes separators, underscores and non-ASCII characters in namespace and key, then lists them back', async () => {
    const { bridge, host } = createValidatorBridge();
    const adapter = new NativeBridgeStorageAdapter(bridge, 'a3-5:app_db');
    await adapter.initialize();

    const keys = ['rt:text', 'a.b', 'manual_1', 'k\u00e9y'];
    for (const key of keys) {
      await adapter.setItem(key, `value-${key}`);
    }
    for (const stored of host.keys()) {
      expect(safeStorageKey(stored)).toBe(stored);
    }
    for (const key of keys) {
      expect(await adapter.getItem(key)).toBe(`value-${key}`);
    }
    expect(await adapter.keys()).toEqual([...keys].sort());
    expect(await adapter.keys({ prefix: 'rt' })).toEqual(['rt:text']);
    expect(await adapter.keys({ prefix: 'a.' })).toEqual(['a.b']);

    await adapter.removeItem('rt:text');
    expect(await adapter.getItem('rt:text')).toBeNull();

    await adapter.clear();
    expect(host.size).toBe(0);
    expect(await adapter.keys()).toEqual([]);
  });

  it('keeps representative store keys valid under the app namespaces', async () => {
    const storeKeys = [
      'activeSpeciesData',
      'appConfig',
      'backupStatus',
      'coldStoreBundles',
      'manual_1734000000000',
      'pre_reset-1734000000000',
      'data.v2',
      'rt:text',
      'nested_key.value-1',
    ];
    const namespaces = ['app_core', 'a3_5__app_db', 'a3_5__app_alpha3', 'a3_5__app_notes'];

    for (const namespace of namespaces) {
      const { bridge, host } = createValidatorBridge();
      const adapter = new NativeBridgeStorageAdapter(bridge, namespace);
      await adapter.initialize();
      for (const key of storeKeys) {
        await adapter.setItem(key, 'v');
      }
      expect(host.size).toBe(storeKeys.length);
      for (const stored of host.keys()) {
        expect(safeStorageKey(stored)).toBe(stored);
      }
      expect((await adapter.keys()).length).toBe(storeKeys.length);
      await adapter.clear();
      expect(host.size).toBe(0);
    }
  });
});
