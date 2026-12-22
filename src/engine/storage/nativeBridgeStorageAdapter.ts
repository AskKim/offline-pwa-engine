/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * PART 1 — FOR HUMANS: Saves through storage owned by the phone app, which survives the browser clearing its data - the fix for iOS discarding it.
 * PART 2 — FOR AI / DEVELOPERS:
 *
 * Content-Agnostic Native Bridge Storage Adapter (`@engine/storage/nativeBridgeStorageAdapter.ts`).
 * Routes persistence through `IPlatformBridge.invokeStorageBridge(...)` so iOS WKWebView
 * and desktop native containers bypass evictable WebKit storage.
 */

import { base64ToBytesPure, bytesToBase64Pure, utf8StringToBytes } from '../binaryEncoding';
import { filterAndSliceKeys } from './storageKeyFilter';
import type { IPlatformBridge } from '../bridge/platformBridge.interface';
import type {
  IStorageAdapter,
  StorageCapabilities,
  StorageFilterOptions,
  StorageQuotaInfo,
} from './storageAdapter.interface';

interface SerializedBridgeValue {
  encoding: 'utf8' | 'base64';
  payload: string;
}

const BRIDGE_UNAVAILABLE = 'Native storage bridge is unavailable';

function encodeBridgeValue(value: Uint8Array | string): string {
  return JSON.stringify(
    typeof value === 'string'
      ? { encoding: 'utf8', payload: value }
      : { encoding: 'base64', payload: bytesToBase64Pure(value) }
  );
}

function decodeBridgeValue(raw: unknown): Uint8Array | string | null {
  if (raw === null || raw === undefined) return null;
  if (raw instanceof Uint8Array) return new Uint8Array(raw);
  if (typeof raw !== 'string') return String(raw);
  try {
    const parsed = JSON.parse(raw) as Partial<SerializedBridgeValue>;
    if (parsed && typeof parsed.payload === 'string') {
      if (parsed.encoding === 'utf8') return parsed.payload;
      if (parsed.encoding === 'base64') return base64ToBytesPure(parsed.payload);
    }
  } catch {
    // Non-JSON bridge payloads fall through and return the raw string.
  }
  return raw;
}

/** Scoped-key encoding: ASCII letters and digits stay; every other UTF-16 code unit becomes `_<hex>_`. */
function encodeKeyPart(part: string): string {
  return part.replace(/[^A-Za-z0-9]/g, (ch) => `_${ch.charCodeAt(0).toString(16)}_`);
}

function decodeKeyPart(part: string): string {
  return part.replace(/_([0-9a-f]+)_/g, (_, hex: string) =>
    String.fromCharCode(parseInt(hex, 16))
  );
}

export class NativeBridgeStorageAdapter implements IStorageAdapter {
  public readonly name: string;
  public readonly capabilities: StorageCapabilities = {
    driver: 'native-bridge',
    isPersistent: true,
    supportsBinary: true,
    supportsTransactions: false,
    supportsFlush: false,
    supportsClose: false,
    supportsQuerying: false,
    supportsStreaming: false,
  };

  private readonly host: IPlatformBridge;
  private readonly scope: string;

  constructor(bridge: IPlatformBridge, namespace = 'app_storage') {
    this.host = bridge;
    this.scope = `kv__${encodeKeyPart(namespace)}__`;
    this.name = `native-bridge(${bridge.shellType})`;
  }

  private toKey(key: string): string {
    return `${this.scope}${encodeKeyPart(key)}`;
  }

  private fromKey(fullKey: string): string {
    return fullKey.startsWith(this.scope)
      ? decodeKeyPart(fullKey.slice(this.scope.length))
      : fullKey;
  }

  public async isSupported(): Promise<boolean> {
    if (typeof this.host.invokeStorageBridge !== 'function') {
      return false;
    }
    const caps = await this.host.detectCapabilities();
    return caps.hasNativeBridge;
  }

  public async initialize(): Promise<void> {
    if (typeof this.host.invokeStorageBridge !== 'function') {
      throw new Error(BRIDGE_UNAVAILABLE);
    }
    const caps = await this.host.detectCapabilities();
    if (!caps.hasNativeBridge) {
      throw new Error('Native storage bridge is not configured in this environment');
    }
  }

  public async getItem(key: string): Promise<Uint8Array | string | null> {
    if (!this.host.invokeStorageBridge) return null;
    const res = await this.host.invokeStorageBridge({
      action: 'read',
      key: this.toKey(key),
    });
    if (!res.ok) return null;
    return decodeBridgeValue(res.data);
  }

  public async setItem(key: string, value: Uint8Array | string): Promise<void> {
    if (!this.host.invokeStorageBridge) {
      throw new Error(BRIDGE_UNAVAILABLE);
    }
    const res = await this.host.invokeStorageBridge({
      action: 'write',
      key: this.toKey(key),
      data: encodeBridgeValue(value),
    });
    if (!res.ok) {
      throw new Error(res.error || 'Native storage bridge write failed');
    }
  }

  public async removeItem(key: string): Promise<void> {
    if (!this.host.invokeStorageBridge) return;
    const res = await this.host.invokeStorageBridge({
      action: 'delete',
      key: this.toKey(key),
    });
    if (!res.ok) {
      throw new Error(res.error || 'Native storage bridge delete failed');
    }
  }

  public async clear(): Promise<void> {
    for (const key of await this.keys()) {
      await this.removeItem(key);
    }
  }

  public async keys(filter?: StorageFilterOptions): Promise<string[]> {
    if (!this.host.invokeStorageBridge) return [];
    const res = await this.host.invokeStorageBridge({
      action: 'list',
      options: { prefix: `${this.scope}${encodeKeyPart(filter?.prefix || '')}` },
    });
    if (!res.ok || !Array.isArray(res.data)) {
      return [];
    }
    const out = res.data.map((item) => this.fromKey(String(item)));
    return filterAndSliceKeys(out, filter);
  }

  public async hasItem(key: string): Promise<boolean> {
    return (await this.getItem(key)) !== null;
  }

  public async getQuotaInfo(): Promise<StorageQuotaInfo> {
    let bytesUsed = 0;
    for (const key of await this.keys()) {
      const val = await this.getItem(key);
      if (typeof val === 'string') bytesUsed += utf8StringToBytes(val).byteLength;
      else if (val) bytesUsed += val.byteLength;
    }
    return { bytesUsed };
  }
}
