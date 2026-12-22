/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Row 8 of `handoff-error-logging`: the engine bridge's behaviour-changing catches.
 *
 * `PlatformBridge` keeps its capability probes silent on purpose — a missing OPFS or share API is a
 * normal environment, not a failure. The three catches that change behaviour used to return `false`
 * or swallow silently, so a desktop host that refused a URL, an Android shell that threw on post and
 * a teardown listener that threw all looked identical to "not supported". Each now records a
 * diagnostic through the bridge's own channel (an `@engine` module may not import `crashLogger`).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPlatformBridge } from '../platformBridge';

describe('PlatformBridge failure diagnostics', () => {
  beforeEach(() => {
    vi.unstubAllGlobals();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('records OPEN_EXTERNAL_URL_FAILED when the desktop host throws', async () => {
    vi.stubGlobal('electronAPI', {
      openExternal: vi.fn(async () => {
        throw new Error('shell refused to open the URL');
      }),
    });
    const bridge = createPlatformBridge();

    await expect(bridge.openExternalUrl('https://example.org/report')).resolves.toBe(false);

    expect(bridge.getDiagnostics()).toContainEqual(
      expect.objectContaining({
        level: 'warn',
        code: 'OPEN_EXTERNAL_URL_FAILED',
        message: 'Desktop host threw while opening an external URL',
      })
    );
    bridge.destroy();
  });

  it('records ANDROID_BRIDGE_POST_FAILED when the Android shell throws on post', async () => {
    vi.stubGlobal('AndroidBridge', {
      postMessage: vi.fn(() => {
        throw new TypeError('native bridge unavailable');
      }),
    });
    const bridge = createPlatformBridge();

    await expect(bridge.openExternalUrl('https://example.org/report')).resolves.toBe(false);

    expect(bridge.getDiagnostics()).toContainEqual(
      expect.objectContaining({
        level: 'warn',
        code: 'ANDROID_BRIDGE_POST_FAILED',
      })
    );
    bridge.destroy();
  });

  it('records HOST_TEARDOWN_FAILED when the desktop back-handler unsubscribe throws', () => {
    vi.stubGlobal('electronAPI', {
      onBackPressed: vi.fn(() => () => {
        throw new Error('listener already detached');
      }),
    });
    const bridge = createPlatformBridge();
    bridge.registerBackHandler(() => true);

    bridge.destroy();

    expect(bridge.getDiagnostics()).toContainEqual(
      expect.objectContaining({
        level: 'warn',
        code: 'HOST_TEARDOWN_FAILED',
      })
    );
  });
});

describe('PlatformBridge export, print and storage failure arms', () => {
  const bytes = new Uint8Array([1, 2, 3]);
  const exportRequest = {
    filename: 'data.json',
    mimeType: 'application/json',
    mode: 'save' as const,
    bytes,
  };
  const printRequest = { title: 'Store report', htmlContent: '<p>store</p>' };
  const storageOperation = { action: 'read' as const, key: 'app_db' };

  beforeEach(() => {
    vi.unstubAllGlobals();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('records NATIVE_EXPORT_FAILED when the injected native exporter throws', async () => {
    const bridge = createPlatformBridge({
      binaryExportHandler: async () => {
        throw new Error('native exporter refused');
      },
    });

    await expect(bridge.exportBinary(exportRequest)).resolves.toEqual({
      ok: false,
      handledBy: 'error',
      error: 'native exporter refused',
    });

    expect(bridge.getDiagnosticEvents()).toContainEqual(
      expect.objectContaining({
        level: 'error',
        code: 'NATIVE_EXPORT_FAILED',
        message: 'native exporter refused',
      })
    );
    bridge.destroy();
  });

  it('records DESKTOP_EXPORT_FAILED when the Electron host throws', async () => {
    vi.stubGlobal('electronAPI', {
      exportBinary: vi.fn(async () => {
        throw new Error('electron export failed');
      }),
    });
    const bridge = createPlatformBridge();

    await expect(bridge.exportBinary(exportRequest)).resolves.toEqual({
      ok: false,
      handledBy: 'error',
      error: 'electron export failed',
    });

    expect(bridge.getDiagnosticEvents()).toContainEqual(
      expect.objectContaining({ level: 'error', code: 'DESKTOP_EXPORT_FAILED' })
    );
    bridge.destroy();
  });

  it('records ANDROID_EXPORT_FAILED when the Android shell throws on the transfer', async () => {
    vi.stubGlobal('AndroidBridge', {
      postMessage: vi.fn(() => {
        throw new TypeError('android shell gone');
      }),
    });
    const bridge = createPlatformBridge();

    await expect(bridge.exportBinary(exportRequest)).resolves.toEqual({
      ok: false,
      handledBy: 'error',
      error: 'android shell gone',
    });

    expect(bridge.getDiagnosticEvents()).toContainEqual(
      expect.objectContaining({ level: 'error', code: 'ANDROID_EXPORT_FAILED' })
    );
    bridge.destroy();
  });

  it('treats a cancelled share as a user choice, not a failing export', async () => {
    vi.stubGlobal('navigator', {
      canShare: () => true,
      share: vi.fn(async () => {
        const cancelled = new Error('share sheet dismissed');
        cancelled.name = 'AbortError';
        throw cancelled;
      }),
    });
    const bridge = createPlatformBridge();

    await expect(bridge.exportBinary({ ...exportRequest, mode: 'share' })).resolves.toEqual({
      ok: false,
      handledBy: 'web-share',
      error: 'Share canceled by user',
    });

    // A keeper dismissing the sheet must not look like a broken export in the diagnostics panel.
    expect(bridge.getDiagnosticEvents()).toEqual([]);
    bridge.destroy();
  });

  it('records WEB_DOWNLOAD_FAILED when the blob URL cannot be created', async () => {
    // This suite runs without a DOM, so the download branch needs its three globals before it can
    // reach the failing call; the assertion is on the arm, not on jsdom behaviour.
    vi.stubGlobal(
      'Blob',
      class TestBlob {
        constructor(public readonly parts: unknown[]) {}
      }
    );
    vi.stubGlobal('document', {
      createElement: () => ({ style: {}, download: '', href: '', click: () => {} }),
      body: { appendChild: () => {}, removeChild: () => {} },
    });
    const original = Object.getOwnPropertyDescriptor(URL, 'createObjectURL');
    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      writable: true,
      value: () => {
        throw new Error('blob store unavailable');
      },
    });
    const bridge = createPlatformBridge();

    try {
      await expect(bridge.exportBinary(exportRequest)).resolves.toEqual({
        ok: false,
        handledBy: 'error',
        error: 'blob store unavailable',
      });
      expect(bridge.getDiagnosticEvents()).toContainEqual(
        expect.objectContaining({ level: 'error', code: 'WEB_DOWNLOAD_FAILED' })
      );
    } finally {
      if (original) Object.defineProperty(URL, 'createObjectURL', original);
      else delete (URL as { createObjectURL?: unknown }).createObjectURL;
    }
    bridge.destroy();
  });

  it('records NATIVE_PRINT_FAILED when the injected print handler throws', async () => {
    const bridge = createPlatformBridge({
      printHandler: async () => {
        throw new Error('print spooler refused');
      },
    });

    await expect(bridge.printDocument(printRequest)).resolves.toBe(false);

    expect(bridge.getDiagnosticEvents()).toContainEqual(
      expect.objectContaining({ level: 'error', code: 'NATIVE_PRINT_FAILED' })
    );
    bridge.destroy();
  });

  it('records DESKTOP_PRINT_FAILED when the Electron host throws', async () => {
    vi.stubGlobal('electronAPI', {
      printDocument: vi.fn(async () => {
        throw new Error('electron print failed');
      }),
    });
    const bridge = createPlatformBridge();

    await expect(bridge.printDocument(printRequest)).resolves.toBe(false);

    expect(bridge.getDiagnosticEvents()).toContainEqual(
      expect.objectContaining({ level: 'error', code: 'DESKTOP_PRINT_FAILED' })
    );
    bridge.destroy();
  });

  it('records ANDROID_PRINT_FAILED when the Android shell throws on the print post', async () => {
    vi.stubGlobal('AndroidBridge', {
      postMessage: vi.fn(() => {
        throw new TypeError('android print channel closed');
      }),
    });
    const bridge = createPlatformBridge();

    await expect(bridge.printDocument(printRequest)).resolves.toBe(false);

    expect(bridge.getDiagnosticEvents()).toContainEqual(
      expect.objectContaining({ level: 'error', code: 'ANDROID_PRINT_FAILED' })
    );
    bridge.destroy();
  });

  it('records STORAGE_BRIDGE_ERROR when the injected storage handler throws', async () => {
    const bridge = createPlatformBridge({
      storageBridgeHandler: async () => {
        throw new Error('native storage refused');
      },
    });

    await expect(bridge.invokeStorageBridge(storageOperation)).resolves.toEqual({
      ok: false,
      error: 'native storage refused',
    });

    expect(bridge.getDiagnosticEvents()).toContainEqual(
      expect.objectContaining({ level: 'error', code: 'STORAGE_BRIDGE_ERROR' })
    );
    bridge.destroy();
  });

  it('records DESKTOP_STORAGE_BRIDGE_ERROR when the Electron host throws', async () => {
    vi.stubGlobal('electronAPI', {
      invokeStorageBridge: vi.fn(async () => {
        throw new Error('desktop storage failed');
      }),
    });
    const bridge = createPlatformBridge();

    await expect(bridge.invokeStorageBridge(storageOperation)).resolves.toEqual({
      ok: false,
      error: 'desktop storage failed',
    });

    expect(bridge.getDiagnosticEvents()).toContainEqual(
      expect.objectContaining({ level: 'error', code: 'DESKTOP_STORAGE_BRIDGE_ERROR' })
    );
    bridge.destroy();
  });

  it('records IOS_STORAGE_BRIDGE_ERROR when the WebView handler throws on post', async () => {
    vi.stubGlobal('webkit', {
      messageHandlers: {
        nativeStorage: {
          postMessage: () => {
            throw new Error('webview handler gone');
          },
        },
      },
    });
    const bridge = createPlatformBridge();

    await expect(bridge.invokeStorageBridge(storageOperation)).resolves.toMatchObject({
      ok: false,
      error: 'webview handler gone',
    });

    expect(bridge.getDiagnosticEvents()).toContainEqual(
      expect.objectContaining({ level: 'error', code: 'IOS_STORAGE_BRIDGE_ERROR' })
    );
    bridge.destroy();
  });
});
