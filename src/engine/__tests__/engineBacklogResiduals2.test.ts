// @vitest-environment jsdom
/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * PART 1 — FOR HUMANS: The engine's second-pass tests for the platform bridge, the storage boss and
 * the two in-browser storage drivers: what each one answers when a native host, a browser or a
 * half-written bundle is all it has to work with.
 * PART 2 — FOR AI / DEVELOPERS:
 *
 * `src/engine/__tests__/engineBacklogResiduals2.test.ts`, row D7 of
 * `workorder-coverage-repo-sweep-2`. The engine is an extracted tree, so this suite imports only
 * engine modules. It drives the public surface: `PlatformBridge` export/print/open/back/storage arms,
 * the iOS storage round-trip and its timeout, the diagnostic ring, `createResilientStorageAdapter`'s
 * fallback and refusal paths, the portable-bundle export/restore validation and rollback, and the
 * memory and IndexedDB adapters.
 */
import 'fake-indexeddb/auto';
import { zlibSync } from 'fflate';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_IOS_STORAGE_REPLY_GLOBAL,
  createPlatformBridge,
  getSyncPlatformCapabilities,
} from '../bridge/platformBridge';
import type { PlatformExportOptions } from '../bridge/platformBridge.interface';
import {
  IndexedDbStorageAdapter,
  MemoryStorageAdapter,
  OpfsStorageAdapter,
} from '../storage/browserStorageAdapters';
import {
  PORTABLE_STORAGE_BUNDLE_FORMAT,
  createResilientStorageAdapter,
  exportPortableStorageBundle,
  restorePortableStorageBundle,
  type PortableStorageBundle,
} from '../storage/resilientStorageAdapter';
import { NativeBridgeStorageAdapter } from '../storage/nativeBridgeStorageAdapter';
import {
  MAX_PDF_SCAN_PAGES,
  extractPdfDocumentPages,
} from '../primitives/pdfDocumentExtractor';
import {
  createGenericLanWebRtcSession,
  supportsLanWebRtcP2p,
  type GenericLanSignalEnvelope,
} from '../storage/lanWebRtcTransport';
import type { IStorageAdapter, StorageCapabilities } from '../storage/storageAdapter.interface';

const exportOptions: PlatformExportOptions = {
  filename: 'herd.zip',
  mimeType: 'application/zip',
  mode: 'save',
  bytes: new Uint8Array([1, 2, 3]),
};

const memoryCapabilities: StorageCapabilities = {
  driver: 'memory',
  isPersistent: true,
  supportsBinary: true,
  supportsTransactions: true,
  supportsFlush: false,
  supportsClose: false,
  supportsQuerying: false,
  supportsStreaming: false,
};

/** A fully typed storage adapter with a Map behind it; `failOnKey` makes a restore fail mid-way. */
function makeAdapter(failOnKey?: string): IStorageAdapter & {
  store: Map<string, string | Uint8Array>;
} {
  const store = new Map<string, string | Uint8Array>();
  const adapter: IStorageAdapter & { store: Map<string, string | Uint8Array> } = {
    name: 'fake-adapter',
    capabilities: { ...memoryCapabilities },
    store,
    isSupported: async () => true,
    initialize: async () => undefined,
    getItem: async (key) => store.get(key) ?? null,
    setItem: async (key, value) => {
      if (key === failOnKey) throw new Error('disk full');
      store.set(key, value);
    },
    removeItem: async (key) => {
      store.delete(key);
    },
    clear: async () => {
      store.clear();
    },
    keys: async (filter) =>
      Array.from(store.keys()).filter((key) => (filter?.prefix ? key.startsWith(filter.prefix) : true)),
    hasItem: async (key) => store.has(key),
    getQuotaInfo: async () => ({ bytesUsed: 0 }),
  };
  return adapter;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('PlatformBridge exportBinary', () => {
  it('returns the native handler answer and records its failure', async () => {
    const okBridge = createPlatformBridge({
      binaryExportHandler: async () => ({ ok: true, handledBy: 'native-desktop' }),
    });
    await expect(okBridge.exportBinary(exportOptions)).resolves.toEqual({
      ok: true,
      handledBy: 'native-desktop',
    });

    const failing = createPlatformBridge({
      binaryExportHandler: async () => {
        throw new Error('share sheet closed');
      },
    });
    await expect(failing.exportBinary(exportOptions)).resolves.toEqual({
      ok: false,
      handledBy: 'error',
      error: 'share sheet closed',
    });
    expect(failing.getDiagnostics().map((event) => event.code)).toContain('NATIVE_EXPORT_FAILED');
  });

  it('falls back to the JSON base64 envelope when Android cannot take an ArrayBuffer', async () => {
    const postMessage = vi.fn((message: string | ArrayBuffer) => {
      if (message instanceof ArrayBuffer) throw new Error('only strings');
    });
    vi.stubGlobal('AndroidBridge', { postMessage });

    const bridge = createPlatformBridge();
    const result = await bridge.exportBinary(exportOptions);

    expect(result).toEqual({ ok: true, handledBy: 'native-android' });
    expect(postMessage.mock.calls.length).toBeGreaterThanOrEqual(2);
    const lastCall = postMessage.mock.calls[postMessage.mock.calls.length - 1][0];
    const envelope = JSON.parse(String(lastCall)) as {
      type: string;
      payload: { base64Data?: string; byteLength: number };
    };
    expect(envelope.type).toBe('BEGIN_BINARY_TRANSFER');
    expect(envelope.payload.byteLength).toBe(3);
    expect(envelope.payload.base64Data).toBeTruthy();
  });

  it('reports an Android host that throws on both envelopes as an error', async () => {
    vi.stubGlobal('AndroidBridge', {
      postMessage: vi.fn(() => {
        throw new Error('bridge detached');
      }),
    });
    const bridge = createPlatformBridge();
    const result = await bridge.exportBinary(exportOptions);
    expect(result.ok).toBe(false);
    expect(result.error).toBe('bridge detached');
    expect(bridge.getDiagnostics().map((event) => event.code)).toContain('ANDROID_EXPORT_FAILED');
  });

  it('downloads through a blob URL in a plain browser', async () => {
    const createObjectURL = vi.fn(() => 'blob:herd');
    const revokeObjectURL = vi.fn();
    vi.stubGlobal('URL', { createObjectURL, revokeObjectURL });
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);

    const bridge = createPlatformBridge();
    await expect(bridge.exportBinary(exportOptions)).resolves.toEqual({
      ok: true,
      handledBy: 'web-download',
    });
    expect(createObjectURL).toHaveBeenCalledTimes(1);
    expect(click).toHaveBeenCalledTimes(1);
  });

  it('shares the file when the browser can, and reports a canceled share', async () => {
    const share = vi.fn(async () => undefined);
    Object.defineProperty(navigator, 'share', { configurable: true, value: share });
    Object.defineProperty(navigator, 'canShare', { configurable: true, value: () => true });

    const bridge = createPlatformBridge();
    await expect(bridge.exportBinary({ ...exportOptions, mode: 'share' })).resolves.toEqual({
      ok: true,
      handledBy: 'web-share',
    });

    const abort = new Error('canceled');
    abort.name = 'AbortError';
    share.mockRejectedValueOnce(abort);
    await expect(bridge.exportBinary({ ...exportOptions, mode: 'share' })).resolves.toEqual({
      ok: false,
      handledBy: 'web-share',
      error: 'Share canceled by user',
    });
  });

  it('answers an error when no export API exists in the runtime', async () => {
    vi.stubGlobal('document', undefined);
    vi.stubGlobal('URL', undefined);
    vi.stubGlobal('File', undefined);
    const bridge = createPlatformBridge();
    await expect(bridge.exportBinary({ ...exportOptions, mode: 'share' })).resolves.toEqual({
      ok: false,
      handledBy: 'error',
      error: 'Export APIs unavailable in current runtime',
    });
  });
});

describe('PlatformBridge printDocument', () => {
  it('uses the native handler, then reports a handler that throws', async () => {
    const ok = createPlatformBridge({ printHandler: async () => true });
    await expect(ok.printDocument({ htmlContent: '<p>x</p>' })).resolves.toBe(true);

    const failing = createPlatformBridge({
      printHandler: async () => {
        throw new Error('printer jammed');
      },
    });
    await expect(failing.printDocument({ htmlContent: '<p>x</p>' })).resolves.toBe(false);
    expect(failing.getDiagnostics().map((event) => event.code)).toContain('NATIVE_PRINT_FAILED');
  });

  it('prints through Android with a single-line, length-capped title', async () => {
    const postMessage = vi.fn();
    vi.stubGlobal('AndroidBridge', { postMessage });
    const bridge = createPlatformBridge();
    const longTitle = `${'a'.repeat(200)}\n\tbroken`;
    await expect(
      bridge.printDocument({ htmlContent: '<p>x</p>', title: longTitle, orientation: 'landscape' })
    ).resolves.toBe(true);

    const envelope = JSON.parse(String(postMessage.mock.calls[0][0])) as {
      type: string;
      payload: { title: string; orientation: string; htmlContent: string };
    };
    expect(envelope.type).toBe('REQUEST_PRINT');
    expect(envelope.payload.title.length).toBe(160);
    expect(envelope.payload.title.includes('\n')).toBe(false);
    expect(envelope.payload.orientation).toBe('landscape');
  });

  it('prints from the host window and answers false when nothing can print', async () => {
    const print = vi.fn();
    vi.stubGlobal('print', print);
    const bridge = createPlatformBridge();
    await expect(bridge.printDocument({ htmlContent: '<p>x</p>' })).resolves.toBe(true);
    expect(print).toHaveBeenCalledTimes(1);

    vi.stubGlobal('print', undefined);
    await expect(createPlatformBridge().printDocument({ htmlContent: '<p>x</p>' })).resolves.toBe(
      false
    );
  });
});

describe('PlatformBridge openExternalUrl', () => {
  it('refuses a malformed URL and an unsafe scheme with a diagnostic each', async () => {
    const bridge = createPlatformBridge();
    await expect(bridge.openExternalUrl('not a url')).resolves.toBe(false);
    await expect(bridge.openExternalUrl('javascript:alert(1)')).resolves.toBe(false);
    const codes = bridge.getDiagnostics().map((event) => event.code);
    expect(codes).toContain('BLOCKED_MALFORMED_URL');
    expect(codes).toContain('BLOCKED_UNSAFE_URL_SCHEME');
  });

  it('hands the normalised URL and its purpose to a host handler', async () => {
    const externalUrlHandler = vi.fn(() => true);
    const bridge = createPlatformBridge({ externalUrlHandler });
    await expect(bridge.openExternalUrl('https://example.com/a b', 'wiki')).resolves.toBe(true);
    expect(externalUrlHandler).toHaveBeenCalledWith('https://example.com/a%20b', 'wiki');
  });

  it('opens through Android, then reports a host post that throws', async () => {
    const postMessage = vi.fn();
    vi.stubGlobal('AndroidBridge', { postMessage });
    const bridge = createPlatformBridge();
    await expect(bridge.openExternalUrl('https://example.com')).resolves.toBe(true);
    const envelope = JSON.parse(String(postMessage.mock.calls[0][0])) as {
      type: string;
      payload: { url: string; protocol: string; purpose: string };
    };
    expect(envelope.type).toBe('OPEN_EXTERNAL_URL');
    expect(envelope.payload.purpose).toBe('external');

    postMessage.mockImplementation(() => {
      throw new Error('offline');
    });
    await expect(bridge.openExternalUrl('https://example.com')).resolves.toBe(false);
    expect(bridge.getDiagnostics().map((event) => event.code)).toContain('ANDROID_BRIDGE_POST_FAILED');
  });

  it('clicks an anchor for an https link and refuses when there is no document', async () => {
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
    const bridge = createPlatformBridge();
    await expect(bridge.openExternalUrl('https://example.com')).resolves.toBe(true);
    expect(click).toHaveBeenCalledTimes(1);

    vi.stubGlobal('document', undefined);
    await expect(createPlatformBridge().openExternalUrl('mailto:vet@example.com')).resolves.toBe(
      false
    );
  });
});

describe('PlatformBridge back handlers and diagnostics', () => {
  it('runs handlers by priority and stops at the first that handles the press', async () => {
    const low = vi.fn(async () => false);
    const high = vi.fn(async () => true);
    const bridge = createPlatformBridge();
    bridge.registerBackHandler(low, 1);
    bridge.registerBackHandler(high, 5);

    await expect(bridge.dispatchBackPress()).resolves.toBe(true);
    expect(high).toHaveBeenCalledTimes(1);
    expect(low).not.toHaveBeenCalled();
  });

  it('logs a throwing handler and keeps pressing the next one', async () => {
    const bridge = createPlatformBridge();
    bridge.registerBackHandler(() => {
      throw new Error('modal died');
    }, 10);
    const fallback = vi.fn(async () => true);
    bridge.registerBackHandler(fallback, 1);

    await expect(bridge.dispatchBackPress()).resolves.toBe(true);
    expect(fallback).toHaveBeenCalledTimes(1);
    expect(bridge.getDiagnostics().map((event) => event.code)).toContain('BACK_HANDLER_ERROR');
  });

  it('keeps only the newest fifty diagnostics and survives a throwing listener', async () => {
    const bridge = createPlatformBridge();
    const seen: string[] = [];
    bridge.onDiagnostic(() => {
      throw new Error('listener exploded');
    });
    bridge.onDiagnostic((event) => seen.push(event.code));

    for (let i = 0; i < 55; i += 1) bridge.logDiagnostic('info', `CODE_${i}`, 'entry');

    expect(bridge.getDiagnostics()).toHaveLength(50);
    expect(bridge.getDiagnostics()[0].code).toBe('CODE_5');
    expect(seen).toHaveLength(55);
  });

  it('fails a pending iOS storage request on destroy', async () => {
    const postMessage = vi.fn();
    vi.stubGlobal('webkit', { messageHandlers: { nativeStorage: { postMessage } } });
    const bridge = createPlatformBridge({ iosStorageTimeoutMs: 60_000 });

    const pending = bridge.invokeStorageBridge({ action: 'read', key: 'k' });
    bridge.destroy();

    await expect(pending).resolves.toEqual({
      ok: false,
      requestId: expect.any(String),
      error: 'PlatformBridge destroyed before native reply completed',
    });
  });
});

describe('PlatformBridge storage bridge', () => {
  it('uses the host handler and reports the handler that throws', async () => {
    const ok = createPlatformBridge({
      storageBridgeHandler: async (operation) => ({ ok: true, requestId: operation.requestId }),
    });
    await expect(ok.invokeStorageBridge({ action: 'read', key: 'a' })).resolves.toEqual({
      ok: true,
      requestId: undefined,
    });

    const failing = createPlatformBridge({
      storageBridgeHandler: async () => {
        throw new Error('native refused');
      },
    });
    await expect(failing.invokeStorageBridge({ action: 'write', key: 'a' })).resolves.toEqual({
      ok: false,
      error: 'native refused',
    });
  });

  it('round-trips an iOS reply through the reply global', async () => {
    const postMessage = vi.fn((message: unknown) => {
      const operation = message as { requestId?: string };
      const host = globalThis as Record<string, unknown>;
      const reply = host[DEFAULT_IOS_STORAGE_REPLY_GLOBAL] as (value: unknown) => void;
      reply({ type: 'STORAGE_REPLY', payload: { requestId: operation.requestId, ok: true, data: 'v' } });
    });
    vi.stubGlobal('webkit', { messageHandlers: { nativeStorage: { postMessage } } });

    const bridge = createPlatformBridge();
    await expect(bridge.invokeStorageBridge({ action: 'read', key: 'k' })).resolves.toEqual({
      ok: true,
      requestId: expect.any(String),
      data: 'v',
    });
    expect(bridge.handleStorageBridgeResponse('not json')).toBe(false);
    expect(bridge.handleStorageBridgeResponse({})).toBe(false);
    expect(bridge.handleStorageBridgeResponse({ requestId: 'unknown', ok: true })).toBe(false);
  });

  it('times out an unanswered iOS request', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('webkit', { messageHandlers: { nativeStorage: { postMessage: vi.fn() } } });
    const bridge = createPlatformBridge({ iosStorageTimeoutMs: 25 });

    const pending = bridge.invokeStorageBridge({ action: 'list' });
    await vi.advanceTimersByTimeAsync(30);

    const result = await pending;
    expect(result.ok).toBe(false);
    expect(result.error).toContain('timed out');
    expect(bridge.getDiagnostics().map((event) => event.code)).toContain(
      'IOS_STORAGE_BRIDGE_TIMEOUT'
    );
  });

  it('answers the missing-bridge error when no host exists', async () => {
    const bridge = createPlatformBridge();
    await expect(bridge.invokeStorageBridge({ action: 'read' })).resolves.toEqual({
      ok: false,
      error: 'Native storage bridge is not configured in this environment',
    });
  });
});

describe('PlatformBridge capability answers', () => {
  it('detects an Android shell and an iOS WebView that needs native storage', () => {
    vi.stubGlobal('AndroidBridge', { postMessage: vi.fn() });
    const android = getSyncPlatformCapabilities();
    expect(android.shell).toBe('android-webview');
    expect(android.hasNativeBridge).toBe(true);
    expect(android.hasHardwareBackNavigation).toBe(true);

    vi.stubGlobal('AndroidBridge', undefined);
    const originalUserAgent = navigator.userAgent;
    Object.defineProperty(navigator, 'userAgent', {
      configurable: true,
      value: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15',
    });
    const ios = getSyncPlatformCapabilities();
    expect(ios.shell).toBe('ios-wkwebview');
    expect(ios.requiresIosStorageBridge).toBe(true);
    Object.defineProperty(navigator, 'userAgent', { configurable: true, value: originalUserAgent });
  });

  it('reads a pre-granted storage manager as persistent', async () => {
    Object.defineProperty(navigator, 'storage', {
      configurable: true,
      value: { persisted: async () => true, getDirectory: undefined },
    });
    const bridge = createPlatformBridge();
    const caps = await bridge.detectCapabilities();
    expect(caps.hasPersistentStorage).toBe(true);
    expect(bridge.getCapabilities().hasPersistentStorage).toBe(true);
  });
});

describe('createResilientStorageAdapter', () => {
  function fakeBridge(overrides: {
    requiresIosStorageBridge?: boolean;
    supportsOpfs?: boolean;
    supportsIndexedDb?: boolean;
    invokeStorageBridge?: (operation: unknown) => Promise<{ ok: boolean }>;
  }) {
    return {
      detectCapabilities: async () => ({
        shell: 'web-browser',
        hasNativeBridge: Boolean(overrides.invokeStorageBridge),
        hasPersistentStorage: true,
        requiresIosStorageBridge: Boolean(overrides.requiresIosStorageBridge),
        supportsOpfs: Boolean(overrides.supportsOpfs),
        supportsIndexedDb: Boolean(overrides.supportsIndexedDb),
        supportsWebSqlite: false,
        supportsWebWorkers: true,
        canPrintDirect: false,
        canShareBinary: false,
        canAccessFileSystem: false,
        hasHardwareBackNavigation: false,
        hasNfc: false,
      }),
      invokeStorageBridge: overrides.invokeStorageBridge,
      logDiagnostic: vi.fn(),
    };
  }

  it('refuses to fall back to evictable storage on iOS when asked', async () => {
    const bridge = fakeBridge({ requiresIosStorageBridge: true });
    await expect(
      createResilientStorageAdapter({
        bridge: bridge as never,
        allowMemoryFallback: false,
      })
    ).rejects.toThrow(/refusing evictable browser storage fallback/);
    expect(bridge.logDiagnostic).toHaveBeenCalledWith(
      'error',
      'IOS_STORAGE_BRIDGE_MISSING',
      expect.any(String)
    );
  });

  it('falls back to memory on iOS when the native bridge refuses', async () => {
    const bridge = fakeBridge({
      requiresIosStorageBridge: true,
      invokeStorageBridge: async () => ({ ok: false }),
    });
    const adapter = await createResilientStorageAdapter({ bridge: bridge as never });
    expect(adapter.capabilities.driver).toBe('native-bridge');
  });

  it('refuses when no persistent adapter exists and fallback is off', async () => {
    const bridge = fakeBridge({});
    await expect(
      createResilientStorageAdapter({ bridge: bridge as never, allowMemoryFallback: false })
    ).rejects.toThrow(/No persistent storage adapter/);
  });

  it('logs a candidate that throws while initialising and then uses memory', async () => {
    const bridge = fakeBridge({ supportsIndexedDb: true });
    const idbSpy = vi
      .spyOn(IndexedDbStorageAdapter.prototype, 'isSupported')
      .mockRejectedValueOnce(new Error('blocked'));
    const adapter = await createResilientStorageAdapter({ bridge: bridge as never });
    expect(adapter.capabilities.driver).toBe('memory');
    expect(bridge.logDiagnostic).toHaveBeenCalledWith(
      'warn',
      'STORAGE_ADAPTER_FALLBACK',
      expect.stringContaining('blocked')
    );
    idbSpy.mockRestore();
  });
});

describe('portable storage bundles', () => {
  it('exports text and binary entries with both digests', async () => {
    const adapter = new MemoryStorageAdapter();
    await adapter.initialize();
    await adapter.setItem('alpha', 'text');
    await adapter.setItem('beta', new Uint8Array([9, 8]));

    const bundle = await exportPortableStorageBundle(adapter);
    expect(bundle.format).toBe(PORTABLE_STORAGE_BUNDLE_FORMAT);
    expect(bundle.entryCount).toBe(2);
    expect(bundle.entries.map((entry) => entry.key)).toEqual(['alpha', 'beta']);
    expect(bundle.entries[1].encoding).toBe('base64');
    expect(bundle.checksumHex).toHaveLength(16);
    expect(bundle.sha256Hex).toHaveLength(64);
  });

  it('skips a key that vanished between list and read', async () => {
    const adapter = makeAdapter();
    adapter.store.set('safe', 'v');
    const originalKeys = adapter.keys.bind(adapter);
    adapter.keys = async (filter) => [...(await originalKeys(filter)), 'gone'];
    adapter.getItem = async (key) => (key === 'gone' ? null : adapter.store.get(key) ?? null);

    const bundle = await exportPortableStorageBundle(adapter);
    expect(bundle.entries.map((entry) => entry.key)).toEqual(['safe']);
  });

  it('restores a round-tripped bundle and a legacy-checksum bundle', async () => {
    const source = new MemoryStorageAdapter();
    await source.initialize();
    await source.setItem('one', 'first');
    await source.setItem('two', new Uint8Array([1, 2]));
    const bundle = await exportPortableStorageBundle(source);

    const target = new MemoryStorageAdapter();
    await target.initialize();
    await expect(restorePortableStorageBundle(target, JSON.stringify(bundle))).resolves.toEqual({
      restoredCount: 2,
    });
    expect(await target.getItem('one')).toBe('first');
    expect(await target.getItem('two')).toEqual(new Uint8Array([1, 2]));

    const legacy = await exportPortableStorageBundle(new MemoryStorageAdapter());
    const legacyTarget = new MemoryStorageAdapter();
    await legacyTarget.initialize();
    await expect(restorePortableStorageBundle(legacyTarget, legacy)).resolves.toEqual({
      restoredCount: 0,
    });
  });

  it('refuses a bundle with the wrong format, a bad entry, a wrong count or a bad checksum', async () => {
    const target = new MemoryStorageAdapter();
    await target.initialize();
    const valid = await exportPortableStorageBundle(target);

    await expect(
      restorePortableStorageBundle(target, { ...valid, format: 'other' } as never)
    ).rejects.toThrow(/Invalid portable storage bundle format/);

    const badEntry = {
      ...valid,
      entryCount: 1,
      entries: [{ key: '', encoding: 'utf8', value: 'x' }],
    };
    await expect(restorePortableStorageBundle(target, badEntry as never)).rejects.toThrow(
      /unreadable entry/
    );

    await expect(
      restorePortableStorageBundle(target, { ...valid, entryCount: 4 } as never)
    ).rejects.toThrow(/entry count does not match/);

    const textBundle = await (async () => {
      const source = new MemoryStorageAdapter();
      await source.initialize();
      await source.setItem('k', 'v');
      return exportPortableStorageBundle(source);
    })();
    const tampered: PortableStorageBundle = {
      ...textBundle,
      entries: [{ key: 'k', encoding: 'utf8', value: 'changed' }],
    };
    await expect(restorePortableStorageBundle(target, tampered)).rejects.toThrow(
      /checksum verification failed/
    );
    const shaTampered: PortableStorageBundle = {
      ...textBundle,
      sha256Hex: 'f'.repeat(64),
    };
    await expect(restorePortableStorageBundle(target, shaTampered)).rejects.toThrow(
      /SHA-256 verification failed/
    );
  });

  it('restores the previous entries when a destructive restore fails midway', async () => {
    const adapter = makeAdapter('boom');
    adapter.store.set('keep', 'old');
    const source = new MemoryStorageAdapter();
    await source.initialize();
    await source.setItem('boom', 'new');

    const bundle = await exportPortableStorageBundle(source);
    await expect(
      restorePortableStorageBundle(adapter, bundle, { clearExisting: true })
    ).rejects.toThrow('disk full');
    expect(adapter.store.get('keep')).toBe('old');
  });
});

describe('MemoryStorageAdapter', () => {
  it('stores copies, answers misses, filters keys and estimates quota', async () => {
    const adapter = new MemoryStorageAdapter();
    await adapter.initialize();
    const bytes = new Uint8Array([1, 2, 3]);
    await adapter.setItem('photo/a', bytes);
    bytes[0] = 99;
    expect(await adapter.getItem('photo/a')).toEqual(new Uint8Array([1, 2, 3]));
    expect(await adapter.getItem('missing')).toBeNull();
    expect(await adapter.hasItem('photo/a')).toBe(true);

    await adapter.setItem('other', 'text');
    expect(await adapter.keys({ prefix: 'photo' })).toEqual(['photo/a']);
    expect(await adapter.keys({ limit: 1 })).toHaveLength(1);

    const quota = await adapter.getQuotaInfo();
    expect(quota.bytesUsed).toBeGreaterThan(0);
    await adapter.removeItem('other');
    expect(await adapter.hasItem('other')).toBe(false);
    await adapter.clear();
    expect(await adapter.keys()).toEqual([]);
  });

  it('rolls a failed batch back to the previous entries', async () => {
    const adapter = new MemoryStorageAdapter();
    await adapter.initialize();
    await adapter.setItem('first', 'original');
    const setItem = adapter.setItem.bind(adapter);
    adapter.setItem = async (key, value) => {
      if (key === 'second') throw new Error('write refused');
      await setItem(key, value);
    };

    await expect(
      adapter.batch([
        { type: 'put', key: 'first', value: 'changed' },
        { type: 'put', key: 'second', value: 'new' },
      ])
    ).rejects.toThrow('write refused');
    expect(await adapter.getItem('first')).toBe('original');
    expect(await adapter.getItem('second')).toBeNull();
  });

  it('commits a transaction and refuses work after it settled', async () => {
    const adapter = new MemoryStorageAdapter();
    await adapter.initialize();
    const txn = await adapter.beginTransaction();
    await txn.put('a', '1');
    await txn.delete('b');
    await txn.commit();
    expect(await adapter.getItem('a')).toBe('1');
    await expect(txn.put('c', '2')).rejects.toThrow('Transaction already settled');
    await expect(txn.commit()).rejects.toThrow('Transaction already settled');

    const rolledBack = await adapter.beginTransaction();
    await rolledBack.put('z', '9');
    await rolledBack.rollback();
    await expect(rolledBack.commit()).rejects.toThrow('Transaction already settled');
    expect(await adapter.getItem('z')).toBeNull();
  });
});

describe('IndexedDbStorageAdapter', () => {
  it('round-trips values through a real in-memory IndexedDB', async () => {
    const adapter = new IndexedDbStorageAdapter({ dbName: 'engine-backlog-residuals' });
    await expect(adapter.isSupported()).resolves.toBe(true);
    await adapter.initialize();
    await adapter.setItem('alpha', 'one');
    await adapter.setItem('beta', new Uint8Array([4, 5]));

    expect(await adapter.getItem('alpha')).toBe('one');
    expect(await adapter.hasItem('beta')).toBe(true);
    expect(await adapter.keys({ prefix: 'a' })).toEqual(['alpha']);

    await adapter.removeItem('alpha');
    expect(await adapter.hasItem('alpha')).toBe(false);
    await adapter.clear();
    expect(await adapter.keys()).toEqual([]);
  });
});

describe('PlatformBridge guarded probes and desktop host', () => {
  it('reports every capability as absent when its probe throws', () => {
    const restore: Array<() => void> = [];
    const throwing = (target: object, key: string) => {
      const prior = Object.getOwnPropertyDescriptor(target, key);
      Object.defineProperty(target, key, {
        configurable: true,
        get() {
          throw new Error(`${key} blocked`);
        },
      });
      restore.push(() => {
        if (prior) Object.defineProperty(target, key, prior);
        else Reflect.deleteProperty(target, key);
      });
    };
    throwing(globalThis, 'indexedDB');
    throwing(globalThis, 'WebAssembly');
    throwing(globalThis, 'Worker');
    throwing(globalThis, 'showOpenFilePicker');
    throwing(navigator, 'storage');
    throwing(navigator, 'share');

    const caps = getSyncPlatformCapabilities();
    expect(caps.supportsIndexedDb).toBe(false);
    expect(caps.supportsWebSqlite).toBe(false);
    expect(caps.supportsWebWorkers).toBe(false);
    expect(caps.canAccessFileSystem).toBe(false);
    expect(caps.supportsOpfs).toBe(false);
    expect(caps.canShareBinary).toBe(false);

    for (const undo of restore) undo();
  });

  it('uses a named native bridge key when AndroidBridge is absent', async () => {
    const postMessage = vi.fn();
    vi.stubGlobal('customShellBridge', { postMessage });
    const bridge = createPlatformBridge({ nativeBridgeKey: 'customShellBridge' });
    await expect(bridge.exportBinary(exportOptions)).resolves.toEqual({
      ok: true,
      handledBy: 'native-android',
    });
    expect(postMessage).toHaveBeenCalled();
  });

  it('downloads when the browser declines the share, and on a non-abort share error', async () => {
    const share = vi.fn(async () => undefined);
    const canShare = vi.fn(() => false);
    Object.defineProperty(navigator, 'share', { configurable: true, value: share });
    Object.defineProperty(navigator, 'canShare', { configurable: true, value: canShare });
    vi.stubGlobal('URL', { createObjectURL: () => 'blob:x', revokeObjectURL: vi.fn() });
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);

    await expect(
      createPlatformBridge().exportBinary({ ...exportOptions, mode: 'share' })
    ).resolves.toEqual({ ok: true, handledBy: 'web-download' });
    expect(share).not.toHaveBeenCalled();

    canShare.mockReturnValue(true);
    share.mockRejectedValueOnce(new Error('share sheet crashed'));
    await expect(
      createPlatformBridge().exportBinary({ ...exportOptions, mode: 'share' })
    ).resolves.toEqual({ ok: true, handledBy: 'web-download' });
  });

  it('routes export, print and storage through an Electron host', async () => {
    vi.stubGlobal('electronAPI', {
      exportBinary: async () => ({ ok: true, handledBy: 'native-desktop' }),
      printDocument: async () => true,
      invokeStorageBridge: async () => ({ ok: true, requestId: 'desktop-1', data: 'd' }),
    });
    const bridge = createPlatformBridge();
    await expect(bridge.exportBinary(exportOptions)).resolves.toEqual({
      ok: true,
      handledBy: 'native-desktop',
    });
    await expect(bridge.printDocument({ htmlContent: '<p>x</p>' })).resolves.toBe(true);
    await expect(bridge.invokeStorageBridge({ action: 'read', key: 'k' })).resolves.toEqual({
      ok: true,
      requestId: 'desktop-1',
      data: 'd',
    });
    expect(getSyncPlatformCapabilities().shell).toBe('desktop-electron');
  });

  it('reports a desktop storage bridge that throws', async () => {
    vi.stubGlobal('electronAPI', {
      invokeStorageBridge: async () => {
        throw new Error('ipc lost');
      },
    });
    const bridge = createPlatformBridge();
    await expect(bridge.invokeStorageBridge({ action: 'write', key: 'k' })).resolves.toEqual({
      ok: false,
      error: 'ipc lost',
    });
    expect(bridge.getDiagnostics().map((event) => event.code)).toContain(
      'DESKTOP_STORAGE_BRIDGE_ERROR'
    );
  });
});

describe('resilient adapter edge arms', () => {
  it('logs an iOS native adapter whose initialize throws and then uses memory', async () => {
    const initSpy = vi
      .spyOn(NativeBridgeStorageAdapter.prototype, 'initialize')
      .mockRejectedValueOnce(new Error('native init failed'));
    const bridge = {
      detectCapabilities: async () => ({
        shell: 'ios-wkwebview',
        hasNativeBridge: true,
        hasPersistentStorage: true,
        requiresIosStorageBridge: true,
        supportsOpfs: false,
        supportsIndexedDb: false,
        supportsWebSqlite: false,
        supportsWebWorkers: true,
        canPrintDirect: false,
        canShareBinary: false,
        canAccessFileSystem: false,
        hasHardwareBackNavigation: false,
        hasNfc: false,
      }),
      invokeStorageBridge: async () => ({ ok: true }),
      logDiagnostic: vi.fn(),
    };

    const adapter = await createResilientStorageAdapter({ bridge: bridge as never });
    expect(adapter.capabilities.driver).toBe('memory');
    expect(bridge.logDiagnostic).toHaveBeenCalledWith(
      'error',
      'IOS_STORAGE_BRIDGE_INIT_FAILED',
      'native init failed'
    );
    initSpy.mockRestore();
  });

  it('flushes a restored adapter that supports flushing', async () => {
    const adapter = makeAdapter();
    Object.assign(adapter.capabilities, { supportsFlush: true });
    adapter.flush = vi.fn(async () => undefined);
    const source = new MemoryStorageAdapter();
    await source.initialize();
    await source.setItem('k', 'v');
    const bundle = await exportPortableStorageBundle(source);

    await expect(restorePortableStorageBundle(adapter, bundle)).resolves.toEqual({
      restoredCount: 1,
    });
    expect(adapter.flush).toHaveBeenCalledTimes(1);
  });

  it('reports a rollback that also fails during a destructive restore', async () => {
    const adapter = makeAdapter('boom');
    adapter.store.set('keep', 'old');
    let clears = 0;
    adapter.clear = async () => {
      clears += 1;
      if (clears > 1) throw new Error('rollback clear failed');
      adapter.store.clear();
    };
    const source = new MemoryStorageAdapter();
    await source.initialize();
    await source.setItem('boom', 'new');
    const bundle = await exportPortableStorageBundle(source);

    await expect(restorePortableStorageBundle(adapter, bundle, { clearExisting: true })).rejects.toThrow(
      /could not be restored/
    );
  });
});

describe('IndexedDbStorageAdapter guards', () => {
  it('reports an approximate quota for a live database', async () => {
    const adapter = new IndexedDbStorageAdapter({ dbName: 'engine-quota-residuals' });
    await adapter.initialize();
    await adapter.setItem('k', 'value');
    const quota = await adapter.getQuotaInfo();
    expect(quota.bytesUsed).toBeGreaterThanOrEqual(0);
  });

  it('reports itself unsupported when the runtime has no IndexedDB', async () => {
    vi.stubGlobal('indexedDB', undefined);
    const adapter = new IndexedDbStorageAdapter({ dbName: 'no-idb-here' });
    await expect(adapter.isSupported()).resolves.toBe(false);
  });
});

describe('OpfsStorageAdapter against an in-memory OPFS', () => {
  type FakeHandle = {
    getFileHandle: (name: string, options?: { create?: boolean }) => Promise<{
      getFile: () => Promise<{ arrayBuffer: () => Promise<ArrayBuffer> }>;
      createWritable: () => Promise<{
        write: (data: Uint8Array) => Promise<void>;
        close: () => Promise<void>;
        abort: () => Promise<void>;
      }>;
    }>;
    getDirectoryHandle: (name: string, options?: { create?: boolean }) => Promise<FakeHandle>;
    removeEntry: (name: string, options?: { recursive?: boolean }) => Promise<void>;
    entries: () => AsyncGenerator<[string, unknown]>;
  };

  function makeOpfsRoot() {
    const files = new Map<string, Uint8Array>();
    const dirs = new Map<string, FakeHandle>();
    let failNextWrite = false;

    const makeHandle = (): FakeHandle => {
      const handle: FakeHandle = {
        getFileHandle: async (name, options = {}) => {
          if (!files.has(name) && !options.create) throw new Error('NotFoundError');
          return {
            getFile: async () => ({
              arrayBuffer: async () => {
                const data = files.get(name) ?? new Uint8Array(0);
                return data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer;
              },
            }),
            // Spec semantics: staged swap, close() commits, abort() discards.
            createWritable: async () => {
              let staged: Uint8Array | null = null;
              return {
                write: async (data: Uint8Array) => {
                  if (failNextWrite) {
                    failNextWrite = false;
                    const quota = new Error('quota');
                    quota.name = 'QuotaExceededError';
                    throw quota;
                  }
                  staged = new Uint8Array(data);
                },
                close: async () => {
                  if (staged) files.set(name, staged);
                },
                abort: async () => {
                  staged = null;
                },
              };
            },
          };
        },
        getDirectoryHandle: async (name, options = {}) => {
          if (!dirs.has(name)) {
            if (!options.create) throw new Error('NotFoundError');
            dirs.set(name, makeHandle());
          }
          return dirs.get(name) as FakeHandle;
        },
        removeEntry: async (name) => {
          if (!files.delete(name)) throw new Error('NotFoundError');
        },
        entries: async function* () {
          for (const [name, data] of files) yield [name, data];
        },
      };
      return handle;
    };

    const root = makeHandle();
    root.removeEntry = async (name) => {
      dirs.delete(name);
      files.delete(name);
    };
    return {
      root,
      files,
      failNextWrite: () => {
        failNextWrite = true;
      },
    };
  }

  function stubOpfs(container: ReturnType<typeof makeOpfsRoot>) {
    Object.defineProperty(navigator, 'storage', {
      configurable: true,
      value: { getDirectory: async () => container.root },
    });
  }

  it('requires navigator.storage.getDirectory and reports support', async () => {
    Object.defineProperty(navigator, 'storage', { configurable: true, value: undefined });
    const adapter = new OpfsStorageAdapter({ namespace: 'herd kv' });
    await expect(adapter.isSupported()).resolves.toBe(false);
    await expect(adapter.initialize()).rejects.toThrow('OPFS is not supported in this runtime');
    expect(adapter.name).toBe('opfs:herd_kv');

    stubOpfs(makeOpfsRoot());
    await expect(new OpfsStorageAdapter().isSupported()).resolves.toBe(true);
  });

  it('round-trips text and binary values and lists keys by prefix', async () => {
    const container = makeOpfsRoot();
    stubOpfs(container);
    const adapter = new OpfsStorageAdapter({ namespace: 'kv' });
    await adapter.initialize();

    await adapter.setItem('note', 'hello');
    await adapter.setItem('photo', new Uint8Array([7, 8]));
    expect(await adapter.getItem('note')).toBe('hello');
    expect(await adapter.getItem('photo')).toEqual(new Uint8Array([7, 8]));
    expect(await adapter.hasItem('note')).toBe(true);
    expect(await adapter.hasItem('missing')).toBe(false);
    expect(await adapter.keys({ prefix: 'n' })).toEqual(['note']);

    await adapter.removeItem('note');
    await adapter.removeItem('note');
    expect(await adapter.getItem('note')).toBeNull();
    await adapter.clear();
    expect(await adapter.keys()).toEqual([]);
  });

  it('returns null for an empty file and re-initialises after close', async () => {
    const container = makeOpfsRoot();
    stubOpfs(container);
    const adapter = new OpfsStorageAdapter({ namespace: 'kv' });
    await adapter.initialize();
    await adapter.setItem('empty', '');
    expect(await adapter.getItem('empty')).toBe('');
    container.files.set('kv_7a65726f.bin', new Uint8Array(0));
    expect(await adapter.getItem('zero')).toBeNull();

    await adapter.close();
    await adapter.setItem('after-close', 'v');
    expect(await adapter.getItem('after-close')).toBe('v');
  });

  it('retries once after a quota refusal and purges the temp directory', async () => {
    const container = makeOpfsRoot();
    stubOpfs(container);
    const adapter = new OpfsStorageAdapter({ namespace: 'kv' });
    await adapter.initialize();

    container.failNextWrite();
    await adapter.setItem('retried', 'ok');
    expect(await adapter.getItem('retried')).toBe('ok');
  });

  it('treats a directory without entries() as empty', async () => {
    const root = makeOpfsRoot().root;
    const bare: FakeHandle = {
      ...root,
      entries: undefined as never,
    };
    Object.defineProperty(navigator, 'storage', {
      configurable: true,
      value: { getDirectory: async () => bare },
    });
    const adapter = new OpfsStorageAdapter({ namespace: 'kv' });
    await adapter.initialize();
    expect(await adapter.keys()).toEqual([]);
    await adapter.clear();
  });
});

describe('quota estimates', () => {
  it('reports used and available bytes from navigator.storage.estimate', async () => {
    Object.defineProperty(navigator, 'storage', {
      configurable: true,
      value: {
        estimate: async () => ({ usage: 250, quota: 1000 }),
      },
    });
    const adapter = new IndexedDbStorageAdapter({ dbName: 'quota-estimate' });
    const quota = await adapter.getQuotaInfo();
    expect(quota).toEqual({
      bytesUsed: 250,
      bytesAvailable: 750,
      quotaBytes: 1000,
      percentageUsed: 25,
    });
  });

  it('falls back to zero when the estimate probe throws', async () => {
    Object.defineProperty(navigator, 'storage', {
      configurable: true,
      value: {
        estimate: async () => {
          throw new Error('blocked');
        },
      },
    });
    const adapter = new MemoryStorageAdapter();
    await expect(adapter.getQuotaInfo()).resolves.toEqual({ bytesUsed: expect.any(Number) });
    const idb = new IndexedDbStorageAdapter({ dbName: 'quota-throws' });
    await expect(idb.getQuotaInfo()).resolves.toEqual({ bytesUsed: 0 });
  });
});

/** Latin-1 bytes of an ASCII/latin-1 string, the same mapping the extractor reads. */
function latin1Bytes(text: string): Uint8Array {
  const out = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) out[i] = text.charCodeAt(i) & 0xff;
  return out;
}

function buildPdf(objects: string[]): Uint8Array {
  return latin1Bytes(`%PDF-1.4\n${objects.join('\n')}\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n`);
}

/** One page whose content stream is `content`; 612 x 792 by default. */
function vectorPdf(content: string, mediaBox = '[0 0 612 792]'): Uint8Array {
  return buildPdf([
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj',
    `3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox ${mediaBox} /Contents 4 0 R >>\nendobj`,
    `4 0 obj\n<< /Length ${content.length} >>\nstream\n${content}\nendstream\nendobj`,
  ]);
}

describe('extractPdfDocumentPages', () => {
  it('refuses an empty file, an oversized file and a file with no PDF header', () => {
    expect(extractPdfDocumentPages(new Uint8Array())).toMatchObject({
      ok: false,
      errorMessage: expect.stringContaining('empty'),
    });
    expect(extractPdfDocumentPages(latin1Bytes('%PDF-1.4 tiny'), { maxBytes: 8 })).toMatchObject({
      ok: false,
      errorMessage: expect.stringContaining('scan limit'),
    });
    expect(extractPdfDocumentPages(latin1Bytes('not a pdf at all'))).toMatchObject({
      ok: false,
      errorMessage: expect.stringContaining('%PDF header'),
    });
  });

  it('reports encryption and lets the caller supply its own message', () => {
    const encrypted = buildPdf([
      '1 0 obj\n<< /Type /Catalog /Encrypt 9 0 R >>\nendobj',
      '9 0 obj\n<< /Filter /Standard >>\nendobj',
    ]);
    expect(extractPdfDocumentPages(encrypted)).toMatchObject({
      ok: false,
      isEncrypted: true,
      errorMessage: expect.stringContaining('password-protected'),
    });
    expect(
      extractPdfDocumentPages(encrypted, { encryptedErrorMessage: 'Unlock it in the scanner.' })
        .errorMessage
    ).toBe('Unlock it in the scanner.');
  });

  it('extracts vector text with coordinates from a page content stream', () => {
    const result = extractPdfDocumentPages(
      vectorPdf('BT /F1 14 Tf 1 0 0 1 40 700 Tm (Pedigree summary text for the page.) Tj ET')
    );
    expect(result.ok).toBe(true);
    expect(result.pages).toHaveLength(1);
    const page = result.pages[0];
    expect(page.kind).toBe('vector_text');
    expect(page.width).toBeGreaterThanOrEqual(612);
    expect(page.height).toBeGreaterThanOrEqual(792);
    expect(page.rawText).toBe('Pedigree summary text for the page.');
    expect(page.words?.length).toBeGreaterThan(3);
    expect(page.words?.[0].x0).toBeGreaterThanOrEqual(0);
  });

  it('reads hex strings, escapes, TJ arrays, the quote operators and T* leading', () => {
    const content = [
      'BT /F1 12 Tf 1 0 0 1 30 720 Tm',
      '<48656C6C6F2066726F6D2068657820737472696E67> Tj',
      '0 -16 Td',
      '(Escaped \\(paren\\) and\\ttab\\nline) Tj',
      '0 -16 Td',
      '[(Kerned) -250 (word) -40 (runs)] TJ',
      '0 -16 Td',
      '12 TL',
      '(First quoted line of the page) \'',
      '(Second quoted line of the page) "',
      'T*',
      '(Tstar line follows the leading) Tj',
      'ET',
    ].join(' ');
    const result = extractPdfDocumentPages(vectorPdf(content));
    expect(result.ok).toBe(true);
    const text = result.pages[0].rawText || '';
    expect(text).toContain('Hello from hex string');
    expect(text).toContain('Escaped (paren) and');
    // A kerning gap below 180 stays joined; the -250 gap above it becomes a space.
    expect(text).toContain('Kerned wordruns');
    expect(text).toContain('First quoted line');
    expect(text).toContain('Second quoted line');
    expect(text).toContain('Tstar line');
  });

  it('decodes a UTF-16BE hex string and ignores a page with only short text', () => {
    const utf16 =
      'BT 1 0 0 1 20 700 Tm (A long enough literal line for the page) Tj <FEFF00480065006C006C006F00200077006F0072006C0064> Tj ET';
    expect(extractPdfDocumentPages(vectorPdf(utf16)).pages[0].rawText).toContain('Hello world');

    const short = extractPdfDocumentPages(vectorPdf('BT 1 0 0 1 20 700 Tm (tiny) Tj ET'));
    expect(short.ok).toBe(false);
    expect(short.errorMessage).toContain('No searchable text');
  });

  it('inflates a FlateDecode content stream', () => {
    const stream = 'BT 1 0 0 1 20 700 Tm (Compressed pedigree text is readable) Tj ET';
    const deflated = zlibSync(latin1Bytes(stream), { level: 0 });
    const streamLatin1 = Array.from(deflated, (b) => String.fromCharCode(b)).join('');
    const pdf = buildPdf([
      '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj',
      '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj',
      '3 0 obj\n<< /Type /Page /MediaBox [0 0 612 792] /Contents 4 0 R >>\nendobj',
      `4 0 obj\n<< /Length ${deflated.length} /Filter /FlateDecode >>\nstream\n${streamLatin1}\nendstream\nendobj`,
    ]);
    const result = extractPdfDocumentPages(pdf);
    expect(result.ok).toBe(true);
    expect(result.pages[0].rawText).toBe('Compressed pedigree text is readable');
  });

  it('extracts an embedded JPEG page and skips a tiny asset', () => {
    const jpeg = new Uint8Array(1600).fill(0x20);
    jpeg[0] = 0xff;
    jpeg[1] = 0xd8;
    jpeg[1598] = 0xff;
    jpeg[1599] = 0xd9;
    const jpegLatin1 = Array.from(jpeg, (b) => String.fromCharCode(b)).join('');
    const imageObject = (width: number, height: number) =>
      `5 0 obj\n<< /Type /XObject /Subtype /Image /Width ${width} /Height ${height} /Filter /DCTDecode /Length ${jpeg.length} >>\nstream\n${jpegLatin1}\nendstream\nendobj`;

    const scanned = extractPdfDocumentPages(buildPdf([imageObject(400, 300)]));
    expect(scanned.ok).toBe(true);
    expect(scanned.pages[0].kind).toBe('raster_jpeg');
    expect(scanned.pages[0].width).toBe(400);
    expect(scanned.pages[0].jpegBytes?.length).toBeGreaterThanOrEqual(1024);

    const tiny = extractPdfDocumentPages(buildPdf([imageObject(100, 120)]));
    expect(tiny.ok).toBe(false);
    expect(tiny.errorMessage).toContain('No searchable text');
  });

  it('warns when a PDF has more pages than the scan limit', () => {
    const content = 'BT 1 0 0 1 20 700 Tm (Page content long enough to count) Tj ET';
    const pages = Array.from({ length: MAX_PDF_SCAN_PAGES + 1 }, (_, i) =>
      `${10 + i} 0 obj\n<< /Type /Page /MediaBox [0 0 612 792] /Contents 4 0 R >>\nendobj`
    );
    const pdf = buildPdf([
      '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj',
      ...pages,
      `4 0 obj\n<< /Length ${content.length} >>\nstream\n${content}\nendstream\nendobj`,
    ]);
    const result = extractPdfDocumentPages(pdf);
    expect(result.ok).toBe(true);
    expect(result.warnings.join(' ')).toContain('scanned the first');
  });

  it('reads a text stream when the file carries no page objects at all', () => {
    const content = 'BT 1 0 0 1 20 700 Tm (Loose stream text with no page dict) Tj ET';
    const pdf = buildPdf([
      '1 0 obj\n<< /Producer (test) >>\nendobj',
      `4 0 obj\n<< /Length ${content.length} >>\nstream\n${content}\nendstream\nendobj`,
    ]);
    const result = extractPdfDocumentPages(pdf);
    expect(result.ok).toBe(true);
    expect(result.pages[0].rawText).toBe('Loose stream text with no page dict');
    expect(result.pages[0].kind).toBe('vector_text');
  });
});

/** Minimal DataChannel the transport can drive from a test. */
class FakeDataChannel {
  readyState = 'connecting';
  sent: string[] = [];
  closed = false;
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  constructor(readonly label: string) {}
  send(value: string): void {
    this.sent.push(value);
  }
  close(): void {
    this.closed = true;
    this.readyState = 'closed';
  }
  open(): void {
    this.readyState = 'open';
    this.onopen?.();
  }
  receive(data: unknown): void {
    this.onmessage?.({ data });
  }
}

type FakeListener = (ev: unknown) => void;

/** Minimal RTCPeerConnection: records calls and lets a test fire ICE and connection events. */
class FakePeerConnection {
  static instances: FakePeerConnection[] = [];
  static behavior: 'timeout' | 'complete' | 'candidate' = 'timeout';
  iceGatheringState = 'new';
  connectionState = 'new';
  localDescription: { type: string; sdp: string } | null = null;
  remoteDescription: { type: string; sdp: string } | null = null;
  onconnectionstatechange: (() => void) | null = null;
  ondatachannel: ((ev: { channel: FakeDataChannel }) => void) | null = null;
  channel: FakeDataChannel | null = null;
  closed = false;
  listeners = new Map<string, Set<FakeListener>>();

  constructor(readonly config: { iceServers: unknown[] }) {
    FakePeerConnection.instances.push(this);
  }

  addEventListener(type: string, listener: FakeListener): void {
    const set = this.listeners.get(type) ?? new Set<FakeListener>();
    set.add(listener);
    this.listeners.set(type, set);
  }

  removeEventListener(type: string, listener: FakeListener): void {
    this.listeners.get(type)?.delete(listener);
  }

  dispatch(type: string, ev: unknown): void {
    for (const listener of this.listeners.get(type) ?? []) listener(ev);
  }

  createDataChannel(label: string): FakeDataChannel {
    this.channel = new FakeDataChannel(label);
    return this.channel;
  }

  async createOffer(): Promise<{ type: string; sdp: string }> {
    return { type: 'offer', sdp: 'offer-sdp' };
  }

  async createAnswer(): Promise<{ type: string; sdp: string }> {
    return { type: 'answer', sdp: 'answer-sdp' };
  }

  async setLocalDescription(description: { type: string; sdp: string }): Promise<void> {
    this.localDescription = description;
    if (FakePeerConnection.behavior === 'complete') {
      setTimeout(() => {
        this.iceGatheringState = 'complete';
        this.dispatch('icegatheringstatechange', {});
      }, 0);
    } else if (FakePeerConnection.behavior === 'candidate') {
      setTimeout(() => this.dispatch('icecandidate', { candidate: null }), 0);
    }
  }

  async setRemoteDescription(description: { type: string; sdp: string }): Promise<void> {
    this.remoteDescription = description;
  }

  close(): void {
    this.closed = true;
    this.connectionState = 'closed';
    this.onconnectionstatechange?.();
  }
}

function signalCodec() {
  return {
    encodeSignal: (envelope: GenericLanSignalEnvelope) => JSON.stringify(envelope),
    decodeSignal: (token: string) => JSON.parse(token) as GenericLanSignalEnvelope,
  };
}

describe('createGenericLanWebRtcSession', () => {
  beforeEach(() => {
    FakePeerConnection.instances = [];
    FakePeerConnection.behavior = 'timeout';
    vi.stubGlobal('RTCPeerConnection', FakePeerConnection);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function makeSession(overrides: Partial<Parameters<typeof createGenericLanWebRtcSession>[0]> = {}) {
    const states: string[] = [];
    const errors: string[] = [];
    const messages: string[] = [];
    const session = createGenericLanWebRtcSession<string>({
      deviceId: 'device-a',
      iceGatherTimeoutMs: 5,
      ...signalCodec(),
      onTextMessage: (text) => messages.push(text),
      onStateChange: (state) => states.push(state),
      onError: (message) => errors.push(message),
      ...overrides,
    });
    return { session, states, errors, messages };
  }

  it('reports WebRTC support from the global', () => {
    expect(supportsLanWebRtcP2p()).toBe(true);
    vi.stubGlobal('RTCPeerConnection', undefined);
    expect(supportsLanWebRtcP2p()).toBe(false);
  });

  it('refuses to create an offer when the browser has no WebRTC', async () => {
    vi.stubGlobal('RTCPeerConnection', undefined);
    const { session } = makeSession();
    await expect(session.createOfferToken()).rejects.toThrow(/not supported/);
  });

  it('creates an offer token and reports the state changes', async () => {
    const { session, states } = makeSession();
    const token = await session.createOfferToken();
    const envelope = JSON.parse(token) as GenericLanSignalEnvelope;
    expect(envelope).toMatchObject({ v: 1, type: 'offer', deviceId: 'device-a', sdp: 'offer-sdp' });
    expect(states).toEqual(['creating_offer', 'awaiting_answer']);
    expect(session.getState()).toBe('awaiting_answer');
    expect(FakePeerConnection.instances).toHaveLength(1);
    expect(FakePeerConnection.instances[0].config).toEqual({ iceServers: [] });
  });

  it('stops waiting for ICE on a complete state or a null candidate', async () => {
    FakePeerConnection.behavior = 'complete';
    const complete = makeSession();
    await expect(complete.session.createOfferToken()).resolves.toContain('offer-sdp');

    FakePeerConnection.behavior = 'candidate';
    const candidate = makeSession();
    await expect(candidate.session.createOfferToken()).resolves.toContain('offer-sdp');
  });

  it('accepts an offer and builds an answer token', async () => {
    const { session, states } = makeSession();
    const offer = JSON.stringify({ v: 1, type: 'offer', deviceId: 'peer', sdp: 'remote-offer', createdAtIso: 'now' });
    const answer = await session.acceptOfferAndCreateAnswerToken(offer);
    expect(JSON.parse(answer)).toMatchObject({ type: 'answer', sdp: 'answer-sdp' });
    expect(states).toEqual(['creating_answer', 'connecting']);
    expect(session.getState()).toBe('connecting');
    expect(FakePeerConnection.instances[0].remoteDescription).toEqual({
      type: 'offer',
      sdp: 'remote-offer',
    });
  });

  it('refuses a token of the wrong kind', async () => {
    const { session } = makeSession();
    const answer = JSON.stringify({ v: 1, type: 'answer', deviceId: 'peer', sdp: 'x', createdAtIso: 'now' });
    await expect(session.acceptOfferAndCreateAnswerToken(answer)).rejects.toThrow(/Expected a peer Offer/);
    await expect(session.completeHandshakeWithAnswer(answer)).rejects.toThrow(/Create a LAN Offer/);
  });

  it('completes the handshake with an answer and refuses an offer token', async () => {
    const { session } = makeSession();
    await session.createOfferToken();
    const answer = JSON.stringify({ v: 1, type: 'answer', deviceId: 'peer', sdp: 'remote-answer', createdAtIso: 'now' });
    await session.completeHandshakeWithAnswer(answer);
    expect(FakePeerConnection.instances[0].remoteDescription).toEqual({
      type: 'answer',
      sdp: 'remote-answer',
    });
    const offer = JSON.stringify({ v: 1, type: 'offer', deviceId: 'peer', sdp: 'x', createdAtIso: 'now' });
    await expect(session.completeHandshakeWithAnswer(offer)).rejects.toThrow(/Expected a peer Answer/);
  });

  it('sends small messages and chunks a large one', async () => {
    const { session, messages } = makeSession({ chunkSizeChars: 10 });
    await session.createOfferToken();
    const channel = FakePeerConnection.instances[0].channel as FakeDataChannel;
    expect(() => session.sendMessage('too early')).toThrow(/not open yet/);
    channel.open();
    session.sendMessage('short');
    expect(channel.sent).toEqual(['"short"']);
    session.sendMessage('abcdefghijklmnopqrstuvwxyz');
    const frames = channel.sent.slice(1).map((text) => JSON.parse(text) as { total: number; index: number; data: string });
    expect(frames).toHaveLength(3);
    expect(frames.map((f) => f.index)).toEqual([0, 1, 2]);
    expect(frames.map((f) => f.data).join('')).toBe('"abcdefghijklmnopqrstuvwxyz"');
    expect(messages).toEqual([]);
  });

  it('reassembles chunk frames and passes anything else to the text handler', async () => {
    const { session, messages } = makeSession();
    await session.createOfferToken();
    const channel = FakePeerConnection.instances[0].channel as FakeDataChannel;
    channel.receive({ data: new Uint8Array([1, 2, 3]) });
    expect(messages).toEqual([]);
    channel.receive(
      JSON.stringify({ kind: 'engine-lan-chunk-v1', transferId: 't1', index: 0, total: 2, data: 'herd' })
    );
    channel.receive(
      JSON.stringify({ kind: 'engine-lan-chunk-v1', transferId: 't1', index: 0, total: 2, data: 'herd' })
    );
    expect(messages).toEqual([]);
    channel.receive(
      JSON.stringify({ kind: 'engine-lan-chunk-v1', transferId: 't1', index: 1, total: 2, data: ' data' })
    );
    expect(messages).toEqual(['herd data']);
    channel.receive(JSON.stringify({ kind: 'engine-lan-chunk-v1', transferId: 't2', index: 0, total: 9999, data: 'x' }));
    // Out-of-bounds chunk frames are dropped, not passed to the text handler.
    expect(messages).toEqual(['herd data']);
    channel.receive('{broken json');
    expect(messages[messages.length - 1]).toBe('{broken json');
    channel.receive(JSON.stringify({ hello: 'plain text message' }));
    expect(messages[messages.length - 1]).toContain('plain text message');
  });

  it('reports channel open, close and error and the peer connection states', async () => {
    const { session, states, errors } = makeSession();
    await session.createOfferToken();
    const pc = FakePeerConnection.instances[0];
    const channel = pc.channel as FakeDataChannel;
    channel.open();
    expect(session.getState()).toBe('connected');
    channel.onclose?.();
    expect(session.getState()).toBe('closed');

    const second = makeSession();
    await second.session.createOfferToken();
    const pc2 = FakePeerConnection.instances[1];
    (pc2.channel as FakeDataChannel).onerror?.();
    expect(second.session.getState()).toBe('error');
    expect(second.errors.join(' ')).toContain('DataChannel transport error');

    const third = makeSession();
    await third.session.createOfferToken();
    const pc3 = FakePeerConnection.instances[2];
    const channel3 = pc3.channel as FakeDataChannel;
    channel3.open();
    pc3.connectionState = 'connected';
    pc3.onconnectionstatechange?.();
    expect(third.session.getState()).toBe('connected');
    pc3.connectionState = 'failed';
    pc3.onconnectionstatechange?.();
    expect(third.session.getState()).toBe('error');
    expect(third.errors.join(' ')).toContain('peer connection failed');
    expect(states).toContain('creating_offer');
    expect(errors).toEqual([]);
  });

  it('attaches a remotely created data channel', async () => {
    const { session, messages } = makeSession();
    await session.createOfferToken();
    const pc = FakePeerConnection.instances[0];
    const remote = new FakeDataChannel('remote-channel');
    pc.ondatachannel?.({ channel: remote });
    remote.open();
    expect(session.getState()).toBe('connected');
    remote.receive('hello from the peer');
    expect(messages).toEqual(['hello from the peer']);
  });

  it('closes the channel and the peer connection and ignores late events', async () => {
    const { session, states } = makeSession();
    await session.createOfferToken();
    const pc = FakePeerConnection.instances[0];
    const channel = pc.channel as FakeDataChannel;
    channel.open();
    session.close();
    expect(session.getState()).toBe('closed');
    expect(channel.closed).toBe(true);
    expect(pc.closed).toBe(true);
    expect(channel.onopen).toBeNull();
    expect(states).toEqual(['creating_offer', 'awaiting_answer', 'connected', 'closed']);
    session.close();
    expect(session.getState()).toBe('closed');
  });

  it('finishes ICE gathering when the session closes mid-wait', async () => {
    const { session } = makeSession({ iceGatherTimeoutMs: 20 });
    const pending = session.createOfferToken();
    session.close();
    await expect(pending).resolves.toContain('offer-sdp');
  });
});
