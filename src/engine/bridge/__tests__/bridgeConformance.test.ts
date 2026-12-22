/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * PART 1 — FOR HUMANS: The one test that pins the phone-and-desktop bridge protocol, so the Android
 * wrapper, the Apple WKWebView contract and the app all agree on the same messages.
 * PART 2 — FOR AI / DEVELOPERS:
 *
 * Bridge conformance (`@engine/bridge/__tests__/bridgeConformance.test.ts`).
 *
 * This is the executable copy of the wire contract that `android-wrapper/README.md`,
 * `apple-wrapper/BRIDGE_CONTRACT.md` and `ios-wrapper/BRIDGE_CONTRACT.md` describe by hand, and that
 * `scripts/verify-android.ts` points at. It runs the content-agnostic `PlatformBridge` against a fake
 * native host: one `AndroidBridge` object posting WebMessage frames, one `webkit.messageHandlers`
 * object answering Swift-style replies.
 *
 * The origin half of the same contract belongs to the receiving side, which is the app-side shell
 * adapter, so it is asserted in `src/native/pedigreeBridge.test.ts`. This file stays domain-free:
 * `@engine` may not name a domain (an existing gate checks that).
 *
 * Each case asserts something the bridge suites did not: the engine bridge's Android export,
 * print and external-URL envelopes, concurrent iOS replies settling by id, a reply that arrives
 * after its timeout, a reply nested under `payload`, `destroy()` rejecting a pending round-trip,
 * priority ordering above and below the same level, a throwing handler, and a fully declining stack.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createPlatformBridge, DEFAULT_IOS_STORAGE_REPLY_GLOBAL } from '../platformBridge';

interface PostedEnvelope {
  type: string;
  requestId?: string;
  replyGlobal?: string;
  payload?: Record<string, unknown>;
}

interface Destroyable {
  destroy: () => void;
}

const bridges: Destroyable[] = [];

function track<T extends Destroyable>(bridge: T): T {
  bridges.push(bridge);
  return bridge;
}

/** Installs the globals `getHostGlobal()` reads, so the engine bridge detects the shell asked for. */
function stubHost(extra: Record<string, unknown> = {}): void {
  vi.stubGlobal('navigator', {
    userAgent:
      'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/120.0.0.0 Mobile Safari/537.36',
  });
  vi.stubGlobal('document', {});
  for (const [key, value] of Object.entries(extra)) {
    vi.stubGlobal(key, value);
  }
}

function postedEnvelopes(posted: Array<string | ArrayBuffer>): PostedEnvelope[] {
  return posted
    .filter((message): message is string => typeof message === 'string')
    .map((message) => JSON.parse(message) as PostedEnvelope);
}

function createAndroidHost(options: { rejectArrayBuffer?: boolean; rejectAll?: boolean } = {}): {
  posted: Array<string | ArrayBuffer>;
  envelopes: () => PostedEnvelope[];
} {
  const posted: Array<string | ArrayBuffer> = [];
  const postMessage = vi.fn((message: string | ArrayBuffer) => {
    if (options.rejectAll) {
      throw new TypeError('native bridge unavailable');
    }
    if (options.rejectArrayBuffer && message instanceof ArrayBuffer) {
      throw new TypeError('ArrayBuffer unsupported in legacy WebView');
    }
    posted.push(message);
  });
  stubHost({ AndroidBridge: { postMessage } });
  return { posted, envelopes: () => postedEnvelopes(posted) };
}

function createIosHost(timeoutMs?: number): {
  bridge: ReturnType<typeof createPlatformBridge>;
  posted: PostedEnvelope[];
  reply: (message: unknown) => void;
} {
  const posted: PostedEnvelope[] = [];
  stubHost({
    webkit: {
      messageHandlers: {
        nativeStorage: {
          postMessage: vi.fn((message: unknown) => {
            posted.push(message as PostedEnvelope);
          }),
        },
      },
    },
  });
  const bridge = track(
    createPlatformBridge(timeoutMs === undefined ? {} : { iosStorageTimeoutMs: timeoutMs })
  );
  const reply = (message: unknown): void => {
    const receiver = (globalThis as unknown as Record<string, unknown>)[
      DEFAULT_IOS_STORAGE_REPLY_GLOBAL
    ];
    if (typeof receiver !== 'function') {
      throw new Error('iOS reply receiver was never attached');
    }
    (receiver as (payload: unknown) => void)(message);
  };
  return { bridge, posted, reply };
}

describe('bridge conformance', () => {
  beforeEach(() => {
    // Every case installs the exact host it needs; nothing may leak from a previous one.
    vi.unstubAllGlobals();
  });

  afterEach(() => {
    for (const bridge of bridges.splice(0)) {
      bridge.destroy();
    }
    vi.unstubAllGlobals();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  describe('Android WebMessage frame protocol', () => {
    it('sends one correlated metadata frame and then the exact byte view as a second ArrayBuffer frame', async () => {
      const host = createAndroidHost();
      const bridge = track(createPlatformBridge());

      const backing = new Uint8Array([9, 10, 11, 12, 13, 14]);
      const view = backing.subarray(1, 5);

      const result = await bridge.exportBinary({
        filename: 'chart.pdf',
        mimeType: 'application/pdf',
        mode: 'share',
        bytes: view,
      });

      expect(result).toEqual({ ok: true, handledBy: 'native-android' });
      expect(host.posted).toHaveLength(2);

      const [meta] = host.envelopes();
      expect(meta.type).toBe('BEGIN_BINARY_TRANSFER');
      expect(meta.requestId).toMatch(/^bin_/);
      expect(meta.payload).toEqual({
        filename: 'chart.pdf',
        mimeType: 'application/pdf',
        mode: 'share',
        byteLength: 4,
      });
      expect(meta.payload?.base64Data).toBeUndefined();

      expect(host.posted[1]).toBeInstanceOf(ArrayBuffer);
      expect(Array.from(new Uint8Array(host.posted[1] as ArrayBuffer))).toEqual([10, 11, 12, 13]);
    });

    it('falls back to an inline base64 frame on a pre-116 WebView that rejects ArrayBuffer writes', async () => {
      const host = createAndroidHost({ rejectArrayBuffer: true });
      const bridge = track(createPlatformBridge());

      const result = await bridge.exportBinary({
        filename: 'legacy.txt',
        mimeType: 'text/plain',
        mode: 'save',
        bytes: new Uint8Array([72, 105]),
      });

      expect(result).toEqual({ ok: true, handledBy: 'native-android' });
      expect(host.posted).toHaveLength(2);

      const [meta, fallback] = host.envelopes();
      expect(meta.payload?.base64Data).toBeUndefined();
      expect(fallback.requestId).toBe(meta.requestId);
      expect(fallback.payload).toEqual({
        filename: 'legacy.txt',
        mimeType: 'text/plain',
        mode: 'save',
        byteLength: 2,
        base64Data: 'SGk=',
      });
    });

    it('reports ANDROID_EXPORT_FAILED and posts nothing when the metadata frame cannot be written', async () => {
      const host = createAndroidHost({ rejectAll: true });
      const bridge = track(createPlatformBridge());

      const result = await bridge.exportBinary({
        filename: 'blocked.bin',
        mimeType: 'application/octet-stream',
        mode: 'save',
        bytes: new Uint8Array([1, 2, 3]),
      });

      expect(result.ok).toBe(false);
      expect(result.handledBy).toBe('error');
      expect(result.error).toBe('native bridge unavailable');
      expect(host.posted).toHaveLength(0);
      expect(bridge.getDiagnostics().map((event) => event.code)).toContain(
        'ANDROID_EXPORT_FAILED'
      );
    });

    it('wraps print and external-URL requests in correlated control envelopes', async () => {
      const host = createAndroidHost();
      const bridge = track(createPlatformBridge());

      expect(
        await bridge.printDocument({
          title: 'Lineage\nChart\tCC-12',
          orientation: 'landscape',
          htmlContent: '<html><body><h1>Chart</h1></body></html>',
        })
      ).toBe(true);
      expect(await bridge.openExternalUrl('https://example.org/docs', 'docs')).toBe(true);

      const [printEnvelope, urlEnvelope] = host.envelopes();
      expect(printEnvelope.type).toBe('REQUEST_PRINT');
      expect(printEnvelope.requestId).toMatch(/^print_/);
      expect(printEnvelope.payload).toEqual({
        title: 'Lineage Chart CC-12',
        orientation: 'landscape',
        htmlContent: '<html><body><h1>Chart</h1></body></html>',
      });
      expect(urlEnvelope.type).toBe('OPEN_EXTERNAL_URL');
      expect(urlEnvelope.requestId).toMatch(/^ext_/);
      expect(urlEnvelope.payload).toEqual({
        url: 'https://example.org/docs',
        protocol: 'https:',
        purpose: 'docs',
      });
    });

    it('blocks an unsafe or malformed URL before it reaches the native host', async () => {
      const host = createAndroidHost();
      const bridge = track(createPlatformBridge());

      expect(await bridge.openExternalUrl('http://insecure.example.org')).toBe(false);
      expect(await bridge.openExternalUrl('javascript:alert(1)')).toBe(false);
      expect(await bridge.openExternalUrl('not a valid url')).toBe(false);
      expect(host.posted).toHaveLength(0);

      const codes = bridge.getDiagnostics().map((event) => event.code);
      expect(codes).toContain('BLOCKED_UNSAFE_URL_SCHEME');
      expect(codes).toContain('BLOCKED_MALFORMED_URL');
    });
  });

  describe('iOS WKWebView correlated storage round-trips', () => {
    it('resolves each concurrent request only with the reply that carries its own id', async () => {
      const host = createIosHost();
      const first = host.bridge.invokeStorageBridge({ action: 'read', key: 'alpha' });
      const second = host.bridge.invokeStorageBridge({ action: 'read', key: 'beta' });

      expect(host.posted).toHaveLength(2);
      const [firstEnvelope, secondEnvelope] = host.posted;
      expect(firstEnvelope.type).toBe('NATIVE_STORAGE_OP');
      expect(firstEnvelope.replyGlobal).toBe(DEFAULT_IOS_STORAGE_REPLY_GLOBAL);
      expect(firstEnvelope.requestId).toMatch(/^ios_storage_/);
      expect(firstEnvelope.requestId).not.toBe(secondEnvelope.requestId);

      // Reply out of order: the second request answers first.
      host.reply({ requestId: secondEnvelope.requestId, ok: true, data: 'beta-value' });
      host.reply({ requestId: firstEnvelope.requestId, ok: true, data: 'alpha-value' });

      await expect(first).resolves.toEqual({
        ok: true,
        requestId: firstEnvelope.requestId,
        data: 'alpha-value',
      });
      await expect(second).resolves.toEqual({
        ok: true,
        requestId: secondEnvelope.requestId,
        data: 'beta-value',
      });

      expect(
        host.bridge.handleStorageBridgeResponse({ requestId: 'ios_storage_unknown', ok: true })
      ).toBe(false);
    });

    it('drops a reply that arrives after the timeout instead of settling the request twice', async () => {
      vi.useFakeTimers();
      const host = createIosHost(50);
      const pending = host.bridge.invokeStorageBridge({ action: 'read', key: 'slow' });
      const requestId = host.posted[0].requestId;

      vi.advanceTimersByTime(51);

      await expect(pending).resolves.toEqual({
        ok: false,
        requestId,
        error: 'iOS native storage bridge timed out after 50ms',
      });
      expect(host.bridge.getDiagnostics().map((event) => event.code)).toContain(
        'IOS_STORAGE_BRIDGE_TIMEOUT'
      );
      expect(
        host.bridge.handleStorageBridgeResponse({ requestId, ok: true, data: 'late' })
      ).toBe(false);
    });

    it('sends binary payloads as base64 with the dataEncoding option', async () => {
      const host = createIosHost();
      const write = host.bridge.invokeStorageBridge({
        action: 'write',
        key: 'kv:one',
        data: new Uint8Array([65, 66]),
      });
      const envelope = host.posted[0];

      expect(envelope.payload).toMatchObject({
        action: 'write',
        key: 'kv:one',
        data: 'QUI=',
        options: { dataEncoding: 'base64' },
      });

      host.reply({ requestId: envelope.requestId, ok: true });
      await expect(write).resolves.toEqual({ ok: true, requestId: envelope.requestId });
    });

    it('accepts a reply whose id and result are nested under payload and rejects unusable replies', async () => {
      const host = createIosHost();
      const pending = host.bridge.invokeStorageBridge({ action: 'list' });
      const requestId = host.posted[0].requestId;

      expect(
        host.bridge.handleStorageBridgeResponse({
          payload: { requestId, ok: true, data: ['a', 'b'] },
        })
      ).toBe(true);
      await expect(pending).resolves.toEqual({ ok: true, requestId, data: ['a', 'b'] });

      const failing = host.bridge.invokeStorageBridge({ action: 'delete', key: 'kv:gone' });
      const failingId = host.posted[1].requestId;
      host.reply({ requestId: failingId, ok: false, error: 'disk full' });
      await expect(failing).resolves.toEqual({
        ok: false,
        requestId: failingId,
        error: 'disk full',
      });

      expect(host.bridge.handleStorageBridgeResponse(null)).toBe(false);
      expect(host.bridge.handleStorageBridgeResponse('{not json')).toBe(false);
      expect(host.bridge.handleStorageBridgeResponse({ ok: true })).toBe(false);
    });

    it('rejects a pending round-trip on destroy and detaches the reply receiver', async () => {
      const host = createIosHost();
      const pending = host.bridge.invokeStorageBridge({ action: 'read', key: 'never' });
      const requestId = host.posted[0].requestId;

      const receiverKey = DEFAULT_IOS_STORAGE_REPLY_GLOBAL;
      expect(typeof (globalThis as unknown as Record<string, unknown>)[receiverKey]).toBe(
        'function'
      );

      host.bridge.destroy();

      await expect(pending).resolves.toEqual({
        ok: false,
        requestId,
        error: 'PlatformBridge destroyed before native reply completed',
      });
      expect(receiverKey in (globalThis as object)).toBe(false);
    });
  });

  describe('hardware back-button dispatch', () => {
    it('runs the highest priority first and the most recent handler within a priority', async () => {
      stubHost();
      const bridge = track(createPlatformBridge());
      const order: string[] = [];

      bridge.registerBackHandler(() => {
        order.push('route');
        return false;
      }, 0);
      bridge.registerBackHandler(() => {
        order.push('modal');
        return false;
      }, 5);
      bridge.registerBackHandler(() => {
        order.push('toast');
        return false;
      }, 5);

      expect(await bridge.dispatchBackPress()).toBe(false);
      expect(order).toEqual(['toast', 'modal', 'route']);

      order.length = 0;
      const unregisterWinner = bridge.registerBackHandler(() => {
        order.push('sheet');
        return true;
      }, 9);

      expect(await bridge.dispatchBackPress()).toBe(true);
      expect(order).toEqual(['sheet']);

      unregisterWinner();
      order.length = 0;
      expect(await bridge.dispatchBackPress()).toBe(false);
      expect(order).toEqual(['toast', 'modal', 'route']);
    });

    it('skips a handler that throws, records BACK_HANDLER_ERROR and lets a lower priority handle the press', async () => {
      stubHost();
      const bridge = track(createPlatformBridge());
      const order: string[] = [];

      bridge.registerBackHandler(() => {
        order.push('exploding');
        throw new Error('handler exploded');
      }, 5);
      bridge.registerBackHandler(() => {
        order.push('fallback');
        return true;
      }, 0);

      expect(await bridge.dispatchBackPress()).toBe(true);
      expect(order).toEqual(['exploding', 'fallback']);
      expect(bridge.getDiagnostics()).toContainEqual(
        expect.objectContaining({
          level: 'error',
          code: 'BACK_HANDLER_ERROR',
          message: 'handler exploded',
        })
      );
    });

    it('reports nothing handled when every registered handler declines', async () => {
      stubHost();
      const bridge = track(createPlatformBridge());

      bridge.registerBackHandler(() => false, 3);
      bridge.registerBackHandler(async () => false, 3);

      expect(await bridge.dispatchBackPress()).toBe(false);
      expect(bridge.getDiagnostics()).toHaveLength(0);
    });
  });
});
