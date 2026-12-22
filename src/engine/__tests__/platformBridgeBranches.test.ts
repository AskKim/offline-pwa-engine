// @vitest-environment jsdom
/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * PART 1 — FOR HUMANS: The same app has to know what the device in front of it can do — a phone
 * shell, an iPad WebView, a desktop container or a plain browser — and then export, print and open
 * links the way that device expects.
 * PART 2 — FOR AI / DEVELOPERS:
 *
 * `src/engine/__tests__/platformBridgeBranches.test.ts`
 *
 * The existing `bridgeConformance` and `platformBridgeFailureDiagnostics` suites pin the wire
 * envelopes and the behaviour-changing failure reports. This suite covers the arms they leave dark:
 * host-shape detection (Android, iOS handler and user agent, Tauri, plain browser, no host),
 * OPFS/StorageManager persistence, the browser download and host-print fallbacks, the anchor path
 * for external links, and the unusable storage replies a native host can send.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_IOS_STORAGE_REPLY_GLOBAL,
  createPlatformBridge,
  detectPlatformCapabilities,
  getSyncPlatformCapabilities,
} from '../bridge/platformBridge';
import { toUint8Array } from '../binaryEncoding';

describe('host capability detection', () => {
  beforeEach(() => {
    vi.unstubAllGlobals();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('reports a plain browser as a browser, with no native navigation or NFC', () => {
    const caps = getSyncPlatformCapabilities();

    expect(caps.shell).toBe('web-browser');
    expect(caps.hasNativeBridge).toBe(false);
    expect(caps.hasHardwareBackNavigation).toBe(false);
    expect(caps.hasNfc).toBe(false);
    expect(caps.canAccessFileSystem).toBe(false);
  });

  it('reports an Android WebView with the native bridge, back navigation and native export', () => {
    vi.stubGlobal('AndroidBridge', { postMessage: vi.fn() });

    const caps = getSyncPlatformCapabilities();

    expect(caps.shell).toBe('android-webview');
    expect(caps.hasNativeBridge).toBe(true);
    expect(caps.canPrintDirect).toBe(true);
    expect(caps.canShareBinary).toBe(true);
    expect(caps.hasHardwareBackNavigation).toBe(true);
    expect(caps.requiresIosStorageBridge).toBe(false);
  });

  it('honours an app-specific native bridge key instead of the generic AndroidBridge name', () => {
    vi.stubGlobal('pedigreeNative', { postMessage: vi.fn() });

    expect(getSyncPlatformCapabilities().shell).toBe('web-browser');
    const caps = getSyncPlatformCapabilities({ nativeBridgeKey: 'pedigreeNative' });
    expect(caps.shell).toBe('android-webview');
    expect(caps.hasNativeBridge).toBe(true);
  });

  it('requires the native storage bridge on an iOS WebView message handler', () => {
    vi.stubGlobal('webkit', { messageHandlers: { nativeStorage: { postMessage: vi.fn() } } });

    const caps = getSyncPlatformCapabilities();

    expect(caps.shell).toBe('ios-wkwebview');
    expect(caps.hasNativeBridge).toBe(true);
    expect(caps.requiresIosStorageBridge).toBe(true);
    expect(caps.hasHardwareBackNavigation).toBe(false);
  });

  it('recognises an iPhone WebKit user agent that is not carrying a Safari token', () => {
    vi.stubGlobal('navigator', {
      userAgent:
        'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148',
    });

    const caps = getSyncPlatformCapabilities();

    expect(caps.shell).toBe('ios-wkwebview');
    expect(caps.requiresIosStorageBridge).toBe(true);
  });

  it('reports a Tauri container with its documented-back support and persistent storage', () => {
    vi.stubGlobal('__TAURI_INTERNALS__', { invoke: vi.fn(async () => ({})) });

    const caps = getSyncPlatformCapabilities();

    expect(caps.shell).toBe('desktop-tauri');
    expect(caps.hasNativeBridge).toBe(true);
    expect(caps.hasHardwareBackNavigation).toBe(true);
    expect(caps.hasPersistentStorage).toBe(true);
  });

  it('reports an unknown shell when there is no host navigator to inspect', () => {
    vi.stubGlobal('navigator', undefined);

    const caps = getSyncPlatformCapabilities();

    expect(caps.shell).toBe('unknown');
    expect(caps.hasNativeBridge).toBe(false);
    expect(caps.hasPersistentStorage).toBe(false);
    expect(caps.hasHardwareBackNavigation).toBe(false);
  });

  it('counts OPFS as persistent storage', () => {
    vi.stubGlobal('navigator', { storage: { getDirectory: vi.fn() } });

    const caps = getSyncPlatformCapabilities();

    expect(caps.supportsOpfs).toBe(true);
    expect(caps.hasPersistentStorage).toBe(true);
  });

  it('upgrades persistence when the browser confirms the origin is persisted', async () => {
    vi.stubGlobal('navigator', { storage: { persisted: async () => true } });

    const caps = await detectPlatformCapabilities();

    expect(caps.hasPersistentStorage).toBe(true);
  });

  it('stays honest when the StorageManager refuses to answer', async () => {
    vi.stubGlobal('navigator', {
      storage: {
        persisted: async () => {
          throw new Error('storage access denied');
        },
      },
    });

    const caps = await detectPlatformCapabilities();

    expect(caps.hasPersistentStorage).toBe(false);
    expect(caps.supportsOpfs).toBe(false);
  });
});

describe('browser fallbacks', () => {
  const createObjectURL = vi.fn(() => 'blob:pedigree-export');
  const revokeObjectURL = vi.fn();

  beforeEach(() => {
    vi.unstubAllGlobals();
    Object.defineProperty(URL, 'createObjectURL', { value: createObjectURL, configurable: true });
    Object.defineProperty(URL, 'revokeObjectURL', { value: revokeObjectURL, configurable: true });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    Reflect.deleteProperty(URL, 'createObjectURL');
    Reflect.deleteProperty(URL, 'revokeObjectURL');
  });

  it('downloads the bytes when the browser cannot share files', async () => {
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    const bridge = createPlatformBridge();

    const result = await bridge.exportBinary({
      filename: 'herd-backup.zip',
      mimeType: 'application/zip',
      mode: 'save',
      bytes: new Uint8Array([1, 2, 3]),
    });

    expect(result).toEqual({ ok: true, handledBy: 'web-download' });
    expect(createObjectURL).toHaveBeenCalledTimes(1);
    expect(click).toHaveBeenCalledTimes(1);
  });

  it('prints through the host print function when no native handler is injected', async () => {
    const print = vi.fn();
    vi.stubGlobal('print', print);
    const bridge = createPlatformBridge();

    await expect(bridge.printDocument({ title: 'Herd roster', htmlContent: '<h1>Roster</h1>' })).resolves.toBe(
      true
    );
    expect(print).toHaveBeenCalledTimes(1);
  });

  it('opens an https link through a new tab when the host has no native opener', async () => {
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    const bridge = createPlatformBridge();

    await expect(bridge.openExternalUrl('https://example.com/help', 'support')).resolves.toBe(true);
    expect(click).toHaveBeenCalledTimes(1);
  });
});

describe('storage replies from a native host', () => {
  beforeEach(() => {
    vi.unstubAllGlobals();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('rejects a reply that cannot be matched to a pending request', () => {
    const bridge = createPlatformBridge();

    expect(bridge.handleStorageBridgeResponse('not json')).toBe(false);
    expect(bridge.handleStorageBridgeResponse(null)).toBe(false);
    expect(bridge.handleStorageBridgeResponse('42')).toBe(false);
    expect(bridge.handleStorageBridgeResponse({ type: 'NATIVE_STORAGE_REPLY' })).toBe(false);
    expect(bridge.handleStorageBridgeResponse({ requestId: 'unknown-request', ok: true })).toBe(false);
  });

  it('settles an iOS round-trip from the declared reply global and ignores a repeat', async () => {
    const postMessage = vi.fn();
    vi.stubGlobal('webkit', { messageHandlers: { nativeStorage: { postMessage } } });
    const bridge = createPlatformBridge({ iosStorageTimeoutMs: 1000 });

    const pending = bridge.invokeStorageBridge({ action: 'read', key: 'animals' });
    expect(postMessage).toHaveBeenCalledTimes(1);

    const envelope = postMessage.mock.calls[0][0] as {
      type: string;
      requestId: string;
      replyGlobal: string;
      payload: { action: string; key: string };
    };
    expect(envelope.type).toBe('NATIVE_STORAGE_OP');
    expect(envelope.replyGlobal).toBe(DEFAULT_IOS_STORAGE_REPLY_GLOBAL);
    expect(envelope.payload).toMatchObject({ action: 'read', key: 'animals' });

    const receiver = (globalThis as unknown as Record<string, unknown>)[
      DEFAULT_IOS_STORAGE_REPLY_GLOBAL
    ];
    expect(typeof receiver).toBe('function');
    (receiver as (message: unknown) => void)({
      requestId: envelope.requestId,
      ok: true,
      data: '{"animals":[]}',
    });

    await expect(pending).resolves.toEqual({
      ok: true,
      requestId: envelope.requestId,
      data: '{"animals":[]}',
    });
    expect(bridge.handleStorageBridgeResponse({ requestId: envelope.requestId, ok: true })).toBe(false);

    bridge.destroy();
    expect(
      (globalThis as unknown as Record<string, unknown>)[DEFAULT_IOS_STORAGE_REPLY_GLOBAL]
    ).toBeUndefined();
  });
});

describe('shared W7 helper — toUint8Array', () => {
  it('keeps a Uint8Array identity and wraps an ArrayBuffer in a byte view', () => {
    const bytes = new Uint8Array([1, 2, 3]);
    expect(toUint8Array(bytes)).toBe(bytes);
    const wrapped = toUint8Array(new Uint8Array([4, 5, 6]).buffer);
    expect(wrapped).toBeInstanceOf(Uint8Array);
    expect(Array.from(wrapped)).toEqual([4, 5, 6]);
  });
});
