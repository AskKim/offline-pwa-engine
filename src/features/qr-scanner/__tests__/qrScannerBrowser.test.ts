/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * PART 1 — FOR HUMANS: Proves the browser QR adapter probes support, reports permission and
 * unsupported errors, stops tracks and timers, and decodes an uploaded image, all with fakes.
 * PART 2 — FOR AI / DEVELOPERS:
 *
 * Deterministic injected-environment tests for `src/features/qr-scanner/qrScannerBrowser.ts`.
 */

import { describe, expect, it } from 'vitest';
import { encodeQrMatrix } from '@engine/primitives/qrCodec';
import {
  createQrBrowserAdapter,
  probeQrBrowserCapabilities,
} from '../qrScannerBrowser';
import type {
  QrBrowserCanvasImageDataLike,
  QrBrowserCanvasLike,
  QrBrowserCreateImageBitmap,
  QrBrowserDocumentLike,
  QrBrowserEnvironment,
  QrBrowserMediaConstraints,
  QrBrowserMediaStreamLike,
  QrBrowserMediaStreamTrackLike,
  QrBrowserNavigatorLike,
  QrBrowserVideoElementLike,
} from '../qrScannerBrowser';
import type { QrScanResult } from '../qrScanner.interface';

function rasterizeQr(text: string, scale = 3, quietZone = 4) {
  const encoded = encodeQrMatrix(text, 'M');
  const moduleSize = encoded.modules.length;
  const totalUnits = moduleSize + quietZone * 2;
  const pixelWidth = totalUnits * scale;
  const data = new Uint8ClampedArray(pixelWidth * pixelWidth * 4);
  data.fill(255);
  for (let row = 0; row < moduleSize; row += 1) {
    for (let col = 0; col < moduleSize; col += 1) {
      if (!encoded.modules[row][col]) continue;
      const startY = (quietZone + row) * scale;
      const startX = (quietZone + col) * scale;
      for (let y = startY; y < startY + scale; y += 1) {
        for (let x = startX; x < startX + scale; x += 1) {
          const pixel = (y * pixelWidth + x) * 4;
          data[pixel] = 0;
          data[pixel + 1] = 0;
          data[pixel + 2] = 0;
          data[pixel + 3] = 255;
        }
      }
    }
  }
  return { data, width: pixelWidth, height: pixelWidth, version: encoded.version };
}

function blankImageData(width: number, height: number): QrBrowserCanvasImageDataLike {
  const data = new Uint8ClampedArray(width * height * 4);
  data.fill(255);
  return { data, width, height };
}

function createFakeCanvas(options: { contextAvailable?: boolean; imageData?: QrBrowserCanvasImageDataLike } = {}) {
  const calls = { getContext: [] as string[], drawImage: 0, getImageData: 0 };
  const context = {
    drawImage(): void {
      calls.drawImage += 1;
    },
    getImageData(_sx: number, _sy: number, sw: number, sh: number): QrBrowserCanvasImageDataLike {
      calls.getImageData += 1;
      return options.imageData || blankImageData(sw, sh);
    },
  };
  const canvas: QrBrowserCanvasLike = {
    width: 0,
    height: 0,
    getContext(contextId: '2d') {
      calls.getContext.push(contextId);
      return options.contextAvailable === false ? null : context;
    },
  };
  return { canvas, calls };
}

function createFakeVideo(width = 100, height = 100) {
  const calls = { play: 0, pause: 0 };
  const element: QrBrowserVideoElementLike = {
    srcObject: null,
    videoWidth: width,
    videoHeight: height,
    play(): Promise<void> {
      calls.play += 1;
      return Promise.resolve();
    },
    pause(): void {
      calls.pause += 1;
    },
  };
  return { element, calls };
}

function createFakeDocument(parts: { video?: QrBrowserVideoElementLike; canvas: QrBrowserCanvasLike }) {
  const calls = { video: 0, canvas: 0 };
  const document: QrBrowserDocumentLike = {
    createElement(tagName: string): unknown {
      if (tagName === 'video') {
        calls.video += 1;
        return parts.video || null;
      }
      if (tagName === 'canvas') {
        calls.canvas += 1;
        return parts.canvas;
      }
      return null;
    },
  };
  return { document, calls };
}

function createFakeStream(trackCount: number) {
  const stops: number[] = [];
  const tracks: QrBrowserMediaStreamTrackLike[] = [];
  for (let index = 0; index < trackCount; index += 1) {
    const trackIndex = stops.length;
    stops.push(0);
    tracks.push({
      stop(): void {
        stops[trackIndex] += 1;
      },
    });
  }
  const stream: QrBrowserMediaStreamLike = {
    getTracks(): typeof tracks {
      return tracks;
    },
  };
  return { stream, stops };
}

function createFakeNavigator(stream: QrBrowserMediaStreamLike | null, rejection?: unknown) {
  const calls: QrBrowserMediaConstraints[] = [];
  const navigator: QrBrowserNavigatorLike = {
    mediaDevices: {
      async getUserMedia(constraints: QrBrowserMediaConstraints): Promise<QrBrowserMediaStreamLike> {
        calls.push(constraints);
        if (rejection !== undefined) throw rejection;
        if (!stream) throw new Error('No fake stream');
        return stream;
      },
    },
  };
  return { navigator, calls };
}

function createFakeTimers() {
  let nextId = 1;
  const scheduled = new Map<number, () => void>();
  const cleared: unknown[] = [];
  const delays: number[] = [];
  return {
    scheduled,
    cleared,
    delays,
    setTimeout(handler: () => void, delayMs: number): unknown {
      const id = nextId;
      nextId += 1;
      scheduled.set(id, handler);
      delays.push(delayMs);
      return id;
    },
    clearTimeout(handle: unknown): void {
      cleared.push(handle);
      if (typeof handle === 'number') scheduled.delete(handle);
    },
    runNext(): boolean {
      const next = scheduled.entries().next();
      if (next.done) return false;
      const [id, handler] = next.value;
      scheduled.delete(id);
      handler();
      return true;
    },
  };
}

type FakeTimers = ReturnType<typeof createFakeTimers>;

function makeEnvironment(parts: {
  navigator?: QrBrowserNavigatorLike | null;
  videoElement?: unknown;
  document?: QrBrowserDocumentLike | null;
  createImageBitmap?: QrBrowserCreateImageBitmap | null;
  timers?: FakeTimers;
  now?: () => number;
}): QrBrowserEnvironment {
  return {
    navigator: parts.navigator ?? null,
    HTMLVideoElement: parts.videoElement ?? null,
    document: parts.document ?? null,
    createImageBitmap: parts.createImageBitmap ?? null,
    setTimeout: parts.timers ? parts.timers.setTimeout : null,
    clearTimeout: parts.timers ? parts.timers.clearTimeout : null,
    now: parts.now || (() => 0),
  };
}

async function flushAsync(): Promise<void> {
  for (let index = 0; index < 25; index += 1) {
    await Promise.resolve();
  }
}

function requireStarted(
  outcome: Awaited<ReturnType<ReturnType<typeof createQrBrowserAdapter>['startCameraScan']>>
) {
  expect(outcome.status).toBe('started');
  if (outcome.status !== 'started') throw new Error('Expected a started browser scan');
  return outcome.scan;
}

describe('QR browser adapter probes and unsupported paths', () => {
  it('probes browser APIs behind typeof checks and reports unsupported without throwing', async () => {
    const defaultAdapter = createQrBrowserAdapter();
    const defaultCapabilities = defaultAdapter.probe();
    expect(defaultCapabilities.camera).toBe(false);
    expect(defaultCapabilities.imageDecode).toBe(false);

    const defaultStart = await defaultAdapter.startCameraScan();
    expect(defaultStart).toMatchObject({
      status: 'unsupported',
      scan: null,
      error: { code: 'unsupported' },
    });
    const blob = new Blob([new Uint8Array([137, 80, 78, 71])], { type: 'image/png' });
    const defaultImage = await defaultAdapter.decodeImage(blob);
    expect(defaultImage).toMatchObject({
      status: 'unsupported',
      result: null,
      error: { code: 'unsupported' },
    });

    const fakeCanvas = createFakeCanvas();
    const fakeDocument = createFakeDocument({ canvas: fakeCanvas.canvas });
    const timers = createFakeTimers();
    const fakeStream = createFakeStream(1);
    const fakeNavigator = createFakeNavigator(fakeStream.stream);

    const cameraOnly = probeQrBrowserCapabilities(
      makeEnvironment({
        navigator: fakeNavigator.navigator,
        videoElement: function FakeVideo() {},
        document: fakeDocument.document,
        createImageBitmap: null,
        timers,
      })
    );
    expect(cameraOnly).toMatchObject({
      getUserMedia: true,
      videoElement: true,
      canvas2d: true,
      createImageBitmap: false,
      timers: true,
      camera: true,
      imageDecode: false,
    });

    const noCamera = probeQrBrowserCapabilities(
      makeEnvironment({
        navigator: { mediaDevices: null },
        videoElement: function FakeVideo() {},
        document: fakeDocument.document,
        createImageBitmap: async () => ({ width: 1, height: 1 }),
        timers,
      })
    );
    expect(noCamera).toMatchObject({
      getUserMedia: false,
      camera: false,
      imageDecode: true,
    });

    const noCanvasFake = createFakeCanvas({ contextAvailable: false });
    const noCanvasDocument = createFakeDocument({ canvas: noCanvasFake.canvas });
    const noCanvas = probeQrBrowserCapabilities(
      makeEnvironment({
        navigator: fakeNavigator.navigator,
        videoElement: function FakeVideo() {},
        document: noCanvasDocument.document,
        createImageBitmap: async () => ({ width: 1, height: 1 }),
        timers,
      })
    );
    expect(noCanvas).toMatchObject({
      canvas2d: false,
      camera: false,
      imageDecode: false,
    });
  });
});

describe('QR browser adapter camera scan paths', () => {
  it('returns permission-denied and camera-unavailable errors from getUserMedia without starting timers', async () => {
    const fakeVideo = createFakeVideo();
    const fakeCanvas = createFakeCanvas();
    const fakeDocument = createFakeDocument({ video: fakeVideo.element, canvas: fakeCanvas.canvas });
    const timers = createFakeTimers();
    const denied = Object.assign(new Error('Permission denied'), { name: 'NotAllowedError' });
    const deniedNavigator = createFakeNavigator(null, denied);
    const deniedAdapter = createQrBrowserAdapter({
      environment: makeEnvironment({
        navigator: deniedNavigator.navigator,
        videoElement: function FakeVideo() {},
        document: fakeDocument.document,
        timers,
      }),
    });
    const deniedOutcome = await deniedAdapter.startCameraScan();
    expect(deniedOutcome).toMatchObject({
      status: 'permission-denied',
      scan: null,
      error: { code: 'permission-denied' },
    });
    expect(deniedNavigator.calls.length).toBe(1);
    expect(timers.scheduled.size).toBe(0);
    expect(fakeVideo.calls.play).toBe(0);
    expect(fakeDocument.calls.video).toBe(0);

    const unavailable = Object.assign(new Error('Device not found'), { name: 'NotFoundError' });
    const unavailableNavigator = createFakeNavigator(null, unavailable);
    const unavailableAdapter = createQrBrowserAdapter({
      environment: makeEnvironment({
        navigator: unavailableNavigator.navigator,
        videoElement: function FakeVideo() {},
        document: fakeDocument.document,
        timers,
      }),
    });
    const unavailableOutcome = await unavailableAdapter.startCameraScan();
    expect(unavailableOutcome).toMatchObject({
      status: 'camera-unavailable',
      scan: null,
      error: { code: 'camera-unavailable' },
    });
    expect(unavailableNavigator.calls.length).toBe(1);
    expect(timers.scheduled.size).toBe(0);
  });

  it('starts a camera scan with one getUserMedia call and stops tracks and timers on stop', async () => {
    const fakeVideo = createFakeVideo();
    const fakeCanvas = createFakeCanvas();
    const fakeDocument = createFakeDocument({ video: fakeVideo.element, canvas: fakeCanvas.canvas });
    const timers = createFakeTimers();
    const fakeStream = createFakeStream(2);
    const fakeNavigator = createFakeNavigator(fakeStream.stream);
    const constraints: QrBrowserMediaConstraints = {
      video: { facingMode: 'environment' },
      audio: false,
    };
    const adapter = createQrBrowserAdapter({
      environment: makeEnvironment({
        navigator: fakeNavigator.navigator,
        videoElement: function FakeVideo() {},
        document: fakeDocument.document,
        timers,
        now: () => 9,
      }),
    });

    const started = await adapter.startCameraScan({ constraints, pollIntervalMs: 50 });
    const scan = requireStarted(started);
    expect(fakeNavigator.calls).toEqual([constraints]);
    expect(fakeVideo.element.srcObject).toBe(fakeStream.stream);
    expect(fakeVideo.calls.play).toBe(1);
    expect(fakeDocument.calls.video).toBe(1);
    expect(timers.delays).toEqual([50]);
    expect(timers.scheduled.size).toBe(1);
    expect(scan.active).toBe(true);

    await scan.stop();
    expect(scan.active).toBe(false);
    expect(fakeStream.stops).toEqual([1, 1]);
    expect(fakeVideo.calls.pause).toBe(1);
    expect(fakeVideo.element.srcObject).toBeNull();
    expect(timers.cleared.length).toBe(1);
    expect(timers.scheduled.size).toBe(0);

    await adapter.stopCameraScan();
    await scan.stop();
    expect(fakeStream.stops).toEqual([1, 1]);
    expect(timers.cleared.length).toBe(1);
  });

  it('decodes live frames through the timer and reports results, then stops cleanly', async () => {
    const qrFrame = rasterizeQr('live browser frame');
    const fakeCanvas = createFakeCanvas({
      imageData: { data: qrFrame.data, width: qrFrame.width, height: qrFrame.height },
    });
    const fakeVideo = createFakeVideo(qrFrame.width, qrFrame.height);
    const fakeDocument = createFakeDocument({ video: fakeVideo.element, canvas: fakeCanvas.canvas });
    const timers = createFakeTimers();
    const fakeStream = createFakeStream(1);
    const fakeNavigator = createFakeNavigator(fakeStream.stream);
    const results: QrScanResult[] = [];
    const adapter = createQrBrowserAdapter({
      environment: makeEnvironment({
        navigator: fakeNavigator.navigator,
        videoElement: function FakeVideo() {},
        document: fakeDocument.document,
        timers,
        now: () => 321,
      }),
    });

    const started = await adapter.startCameraScan({
      pollIntervalMs: 25,
      onResult: (result) => results.push(result),
    });
    const scan = requireStarted(started);
    expect(timers.runNext()).toBe(true);
    await flushAsync();
    expect(results).toEqual([
      {
        text: 'live browser frame',
        format: 'qr',
        version: qrFrame.version,
        timestamp: 321,
      },
    ]);
    expect(fakeCanvas.calls.drawImage).toBe(1);
    expect(fakeCanvas.calls.getImageData).toBe(1);
    expect(timers.scheduled.size).toBe(1);

    await scan.stop();
    expect(scan.active).toBe(false);
    expect(fakeStream.stops).toEqual([1]);
    expect(timers.cleared.length).toBe(1);
    expect(timers.scheduled.size).toBe(0);
  });

  it('stops tracks and timers when consecutive misses reach the cap', async () => {
    const fakeCanvas = createFakeCanvas();
    const fakeVideo = createFakeVideo(40, 40);
    const fakeDocument = createFakeDocument({ video: fakeVideo.element, canvas: fakeCanvas.canvas });
    const timers = createFakeTimers();
    const fakeStream = createFakeStream(1);
    const fakeNavigator = createFakeNavigator(fakeStream.stream);
    const errors: string[] = [];
    const adapter = createQrBrowserAdapter({
      environment: makeEnvironment({
        navigator: fakeNavigator.navigator,
        videoElement: function FakeVideo() {},
        document: fakeDocument.document,
        timers,
        now: () => 1,
      }),
    });

    const started = await adapter.startCameraScan({
      maxConsecutiveMisses: 2,
      onError: (error) => errors.push(error.code),
    });
    const scan = requireStarted(started);
    expect(timers.runNext()).toBe(true);
    await flushAsync();
    expect(scan.active).toBe(true);
    expect(timers.scheduled.size).toBe(1);
    expect(timers.runNext()).toBe(true);
    await flushAsync();
    expect(scan.active).toBe(false);
    expect(errors).toEqual(['no-qr-found']);
    expect(fakeStream.stops).toEqual([1]);
    expect(timers.delays.length).toBe(2);
    expect(timers.scheduled.size).toBe(0);
  });
});

describe('QR browser adapter uploaded image path', () => {
  it('decodes an uploaded image through createImageBitmap and a 2D canvas without network calls', async () => {
    const qrFrame = rasterizeQr('browser image ✓');
    const canvasFake = createFakeCanvas({
      imageData: { data: qrFrame.data, width: qrFrame.width, height: qrFrame.height },
    });
    const documentFake = createFakeDocument({ canvas: canvasFake.canvas });
    const imageCalls: Blob[] = [];
    let closeCalls = 0;
    const createBitmap: QrBrowserCreateImageBitmap = async (source: Blob) => {
      imageCalls.push(source);
      return {
        width: qrFrame.width,
        height: qrFrame.height,
        close(): void {
          closeCalls += 1;
        },
      };
    };
    const adapter = createQrBrowserAdapter({
      environment: makeEnvironment({
        document: documentFake.document,
        createImageBitmap: createBitmap,
        now: () => 777,
      }),
    });
    expect(adapter.probe()).toMatchObject({ camera: false, imageDecode: true });
    const blob = new Blob([new Uint8Array([137, 80, 78, 71])], { type: 'image/png' });
    const outcome = await adapter.decodeImage(blob);
    expect(outcome).toEqual({
      status: 'found',
      error: null,
      result: {
        text: 'browser image ✓',
        format: 'qr',
        version: qrFrame.version,
        timestamp: 777,
      },
    });
    expect(imageCalls).toEqual([blob]);
    expect(closeCalls).toBe(1);
    expect(canvasFake.calls.drawImage).toBe(1);
    expect(canvasFake.calls.getImageData).toBe(1);
    expect(canvasFake.canvas.width).toBe(qrFrame.width);
    expect(canvasFake.canvas.height).toBe(qrFrame.height);
  });

  it('returns unsupported for missing image APIs and image-decode-error for bitmap failures', async () => {
    const fakeCanvas = createFakeCanvas();
    const fakeDocument = createFakeDocument({ canvas: fakeCanvas.canvas });
    const unsupportedAdapter = createQrBrowserAdapter({
      environment: makeEnvironment({
        document: fakeDocument.document,
        createImageBitmap: null,
      }),
    });
    const blob = new Blob([new Uint8Array([1, 2, 3])], { type: 'image/png' });
    expect(unsupportedAdapter.probe().imageDecode).toBe(false);
    const unsupported = await unsupportedAdapter.decodeImage(blob);
    expect(unsupported).toMatchObject({
      status: 'unsupported',
      result: null,
      error: { code: 'unsupported' },
    });

    const failingAdapter = createQrBrowserAdapter({
      environment: makeEnvironment({
        document: fakeDocument.document,
        createImageBitmap: async () => {
          throw new Error('bad image bytes');
        },
      }),
    });
    const failed = await failingAdapter.decodeImage(blob);
    expect(failed).toMatchObject({
      status: 'image-decode-error',
      result: null,
      error: { code: 'image-decode-error' },
    });
  });
});
