/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * PART 1 — FOR HUMANS: Uses a phone or laptop camera or an uploaded image to scan QR codes in the
 * browser, with no CDN asset and no network request.
 * PART 2 — FOR AI / DEVELOPERS:
 *
 * Optional Browser Camera and Image Adapter (`@features/qr-scanner/browser`).
 *
 * Probes `navigator.mediaDevices.getUserMedia`, `HTMLVideoElement`, `canvas.getContext('2d')` and
 * `createImageBitmap` behind `typeof` and feature checks. All camera access goes through one
 * request function. Stopping a scan clears its timer and stops every media track. The scanner core
 * is loaded with a dynamic import, so this module has no static import from `@engine/*` or the
 * feature barrel. Zero CDN, zero Node built-ins, ES2018-safe.
 */

import type { QrPixelFrame, QrScanOutcome, QrScanResult, QrScannerError } from './qrScanner.interface';

/**
 * Use when you pass camera constraints to `startCameraScan`.
 * Needs standard media flags such as `video` and `audio`; no app-specific fields.
 */
export interface QrBrowserMediaConstraints {
  readonly video?: boolean | Record<string, unknown>;
  readonly audio?: boolean | Record<string, unknown>;
}

/**
 * Use when a media stream returns tracks that need cleanup.
 * Needs a `stop` method; every track must be stopped when a scan ends.
 */
export interface QrBrowserMediaStreamTrackLike {
  stop(): void;
}

/**
 * Use when a camera request returns a media stream.
 * Needs `getTracks` so the adapter can stop every track on every exit path.
 */
export interface QrBrowserMediaStreamLike {
  getTracks(): QrBrowserMediaStreamTrackLike[];
}

/**
 * Use when you inject a fake or real media devices object.
 * Needs `getUserMedia`; the adapter calls it only through its single request helper.
 */
export interface QrBrowserMediaDevicesLike {
  getUserMedia(constraints: QrBrowserMediaConstraints): Promise<QrBrowserMediaStreamLike>;
}

/**
 * Use when you inject a fake or real navigator object.
 * Needs `mediaDevices.getUserMedia` for camera scanning; missing fields report unsupported.
 */
export interface QrBrowserNavigatorLike {
  readonly mediaDevices?: QrBrowserMediaDevicesLike | null;
}

/**
 * Use when a canvas context returns RGBA pixels for a frame or image.
 * Needs `data`, `width` and `height` in the standard `ImageData` shape.
 */
export interface QrBrowserCanvasImageDataLike {
  readonly data: Uint8ClampedArray;
  readonly width: number;
  readonly height: number;
}

/**
 * Use when the adapter samples a video frame or draws an uploaded image.
 * Needs `drawImage` and `getImageData` from a 2D canvas context.
 */
export interface QrBrowserCanvasContext2dLike {
  drawImage(source: unknown, dx: number, dy: number, dw?: number, dh?: number): void;
  getImageData(sx: number, sy: number, sw: number, sh: number): QrBrowserCanvasImageDataLike;
}

/**
 * Use when you inject a fake or real canvas element.
 * Needs `getContext('2d')`; a null context reports canvas support as unsupported.
 */
export interface QrBrowserCanvasLike {
  width: number;
  height: number;
  getContext(contextId: '2d'): QrBrowserCanvasContext2dLike | null;
}

/**
 * Use when you inject a fake or real video element for live scanning.
 * Needs `srcObject`; `videoWidth` and `videoHeight` must be ready before frames are read.
 */
export interface QrBrowserVideoElementLike {
  srcObject: unknown;
  readonly videoWidth?: number;
  readonly videoHeight?: number;
  play?: () => Promise<void> | void;
  pause?: () => void;
}

/**
 * Use when an uploaded image bitmap is returned by `createImageBitmap`.
 * Needs `width` and `height`; an optional `close` method releases the bitmap in cleanup.
 */
export interface QrBrowserImageBitmapLike {
  readonly width: number;
  readonly height: number;
  close?: () => void;
}

/**
 * Use when you inject a fake `createImageBitmap` for uploaded image tests.
 * Needs a `Blob` input and returns a bitmap with dimensions; it must not use the network.
 */
export type QrBrowserCreateImageBitmap = (source: Blob) => Promise<QrBrowserImageBitmapLike>;

/**
 * Use when you inject a fake or real document for element creation.
 * Needs `createElement` for `video` and `canvas`; no other DOM method is required.
 */
export interface QrBrowserDocumentLike {
  createElement(tagName: string): unknown;
}

/**
 * Use when you want deterministic browser adapter tests or a custom host environment.
 * Needs any subset of browser ports; omitted fields fall back to guarded global probes.
 */
export interface QrBrowserEnvironment {
  readonly navigator?: QrBrowserNavigatorLike | null;
  readonly HTMLVideoElement?: unknown;
  readonly document?: QrBrowserDocumentLike | null;
  readonly createImageBitmap?: QrBrowserCreateImageBitmap | null;
  readonly setTimeout?: ((handler: () => void, delayMs: number) => unknown) | null;
  readonly clearTimeout?: ((handle: unknown) => void) | null;
  readonly now?: () => number;
}

/**
 * Use when you need to know which browser QR paths are available before calling them.
 * Needs the probe result; `camera` and `imageDecode` are the top-level booleans.
 */
export interface QrBrowserCapabilities {
  readonly getUserMedia: boolean;
  readonly videoElement: boolean;
  readonly canvas2d: boolean;
  readonly createImageBitmap: boolean;
  readonly timers: boolean;
  readonly camera: boolean;
  readonly imageDecode: boolean;
}

/**
 * Use when handling an error from the browser QR adapter.
 * Needs the error code; unsupported and image-decode-error join the scanner codes.
 */
export type QrBrowserAdapterErrorCode =
  | QrScannerError['code']
  | 'unsupported'
  | 'image-decode-error';

/**
 * Use when a browser QR adapter call fails and the caller needs a clean reason.
 * Needs `code` and `message`; messages are content-agnostic and safe to show.
 */
export interface QrBrowserAdapterError {
  code: QrBrowserAdapterErrorCode;
  message: string;
}

/**
 * Use when starting a live camera scan and wiring result, duplicate, error or stop callbacks.
 * Needs optional media constraints, polling controls and handlers; defaults cover simple use.
 */
export interface QrBrowserCameraScanOptions {
  readonly constraints?: QrBrowserMediaConstraints;
  readonly pollIntervalMs?: number;
  readonly maxConsecutiveMisses?: number;
  readonly duplicateWindowMs?: number;
  readonly onResult?: (result: QrScanResult) => void;
  readonly onDuplicate?: (result: QrScanResult) => void;
  readonly onError?: (error: QrBrowserAdapterError) => void;
  readonly onStop?: () => void;
}

/**
 * Use when you hold a live camera scan and need its state or a clean stop.
 * Needs `stop` to clear timers and stop tracks; `active` tells whether frames are still scanned.
 */
export interface QrBrowserCameraScan {
  readonly active: boolean;
  stop(): Promise<void>;
}

/**
 * Use when `startCameraScan` succeeds and returns the live scan handle.
 * Needs the scan handle; `status` is `started` and `error` is null.
 */
export interface QrBrowserCameraScanStartedOutcome {
  status: 'started';
  scan: QrBrowserCameraScan;
  error: null;
}

/**
 * Use when `startCameraScan` fails with unsupported, permission or camera errors.
 * Needs the error; `scan` is null because no live session is active.
 */
export interface QrBrowserCameraScanFailedOutcome {
  status: QrBrowserAdapterErrorCode;
  scan: null;
  error: QrBrowserAdapterError;
}

/**
 * Use when you await `startCameraScan` and branch between a live scan and a clean failure.
 * Needs the `started` status check before using `scan`; failures carry a typed error.
 */
export type QrBrowserCameraScanStartOutcome =
  | QrBrowserCameraScanStartedOutcome
  | QrBrowserCameraScanFailedOutcome;

/**
 * Use when `decodeImage` fails because the browser lacks image APIs or bitmap decoding failed.
 * Needs the error; `result` is null and `status` names the reason.
 */
export interface QrBrowserImageDecodeFailedOutcome {
  status: 'unsupported' | 'image-decode-error';
  result: null;
  error: QrBrowserAdapterError;
}

/**
 * Use when you await `decodeImage` and want either a scanner outcome or a browser failure.
 * Needs the status check; scanner outcomes reuse the QR scanner feature result shape.
 */
export type QrBrowserImageDecodeOutcome = QrScanOutcome | QrBrowserImageDecodeFailedOutcome;

/**
 * Use when creating a browser adapter with an optional injected environment for tests.
 * Needs no fields in a browser; pass `environment` to make probes and timers deterministic.
 */
export interface QrBrowserAdapterOptions {
  readonly environment?: QrBrowserEnvironment;
}

/**
 * Use when a feature needs camera scanning or uploaded image decoding in a browser.
 * Needs no arguments; call `probe` first, then `startCameraScan` or `decodeImage`, and stop scans.
 */
export interface QrBrowserAdapter {
  probe(): QrBrowserCapabilities;
  startCameraScan(options?: QrBrowserCameraScanOptions): Promise<QrBrowserCameraScanStartOutcome>;
  stopCameraScan(): Promise<void>;
  decodeImage(source: Blob): Promise<QrBrowserImageDecodeOutcome>;
}

interface ResolvedQrBrowserEnvironment {
  readonly navigator: QrBrowserNavigatorLike | null;
  readonly HTMLVideoElement: unknown;
  readonly document: QrBrowserDocumentLike | null;
  readonly createImageBitmap: QrBrowserCreateImageBitmap | null;
  readonly setTimeoutFn: ((handler: () => void, delayMs: number) => unknown) | null;
  readonly clearTimeoutFn: ((handle: unknown) => void) | null;
  readonly now: () => number;
}

interface Canvas2dSetup {
  readonly canvas: QrBrowserCanvasLike;
  readonly context: QrBrowserCanvasContext2dLike;
}

type QrScannerCoreModule = typeof import('./qrScanner');

const ERROR_MESSAGES: Record<QrBrowserAdapterErrorCode, string> = {
  'permission-denied': 'Camera permission was denied.',
  'camera-unavailable': 'Camera is not available.',
  'no-qr-found': 'No QR code was found.',
  'invalid-frame': 'Image pixels are not a valid RGBA frame.',
  'decoder-error': 'QR decoding failed.',
  'session-stopped': 'The scan session is not active.',
  'source-error': 'The browser QR adapter failed.',
  unsupported: 'This browser does not support the requested QR scanner feature.',
  'image-decode-error': 'The image could not be decoded.',
};

const DEFAULT_POLL_INTERVAL_MS = 100;
let scannerCorePromise: Promise<QrScannerCoreModule> | null = null;

function loadQrScannerCore(): Promise<QrScannerCoreModule> {
  if (scannerCorePromise === null) {
    scannerCorePromise = import('./qrScanner');
  }
  return scannerCorePromise;
}

function hasOwn(value: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(value, key);
}

function defaultNavigatorLike(): QrBrowserNavigatorLike | null {
  if (typeof navigator === 'undefined') return null;
  const raw = navigator as unknown as {
    mediaDevices?: { getUserMedia?: unknown };
  };
  if (!raw || !raw.mediaDevices || typeof raw.mediaDevices.getUserMedia !== 'function') {
    return null;
  }
  const mediaDevices = raw.mediaDevices;
  const getUserMedia = mediaDevices.getUserMedia as (
    constraints: QrBrowserMediaConstraints
  ) => Promise<QrBrowserMediaStreamLike>;
  return {
    mediaDevices: {
      getUserMedia: (constraints) => getUserMedia.call(mediaDevices, constraints),
    },
  };
}

function defaultDocumentLike(): QrBrowserDocumentLike | null {
  if (typeof document === 'undefined') return null;
  if (typeof document.createElement !== 'function') return null;
  return {
    createElement: (tagName: string) => document.createElement(tagName),
  };
}

function defaultCreateImageBitmap(): QrBrowserCreateImageBitmap | null {
  if (typeof createImageBitmap !== 'function') return null;
  return (source: Blob) => createImageBitmap(source);
}

function defaultSetTimeout(): ((handler: () => void, delayMs: number) => unknown) | null {
  if (typeof setTimeout !== 'function') return null;
  return (handler: () => void, delayMs: number) => setTimeout(handler, delayMs);
}

function defaultClearTimeout(): ((handle: unknown) => void) | null {
  if (typeof clearTimeout !== 'function') return null;
  return (handle: unknown) => clearTimeout(handle as number);
}

function resolveEnvironment(environment?: QrBrowserEnvironment): ResolvedQrBrowserEnvironment {
  const env = environment || {};
  const navigatorLike = hasOwn(env, 'navigator')
    ? env.navigator ?? null
    : defaultNavigatorLike();
  const videoCtor = hasOwn(env, 'HTMLVideoElement')
    ? env.HTMLVideoElement
    : typeof HTMLVideoElement !== 'undefined'
      ? HTMLVideoElement
      : null;
  const documentLike = hasOwn(env, 'document')
    ? env.document ?? null
    : defaultDocumentLike();
  const createBitmap = hasOwn(env, 'createImageBitmap')
    ? env.createImageBitmap ?? null
    : defaultCreateImageBitmap();
  const setTimeoutFn = hasOwn(env, 'setTimeout')
    ? env.setTimeout ?? null
    : defaultSetTimeout();
  const clearTimeoutFn = hasOwn(env, 'clearTimeout')
    ? env.clearTimeout ?? null
    : defaultClearTimeout();
  const now = hasOwn(env, 'now') && typeof env.now === 'function' ? env.now : () => Date.now();
  return {
    navigator: navigatorLike,
    HTMLVideoElement: videoCtor,
    document: documentLike,
    createImageBitmap: createBitmap,
    setTimeoutFn,
    clearTimeoutFn,
    now,
  };
}

function toCanvasLike(value: unknown): QrBrowserCanvasLike | null {
  if (!value || typeof value !== 'object') return null;
  const candidate = value as { getContext?: unknown };
  if (typeof candidate.getContext !== 'function') return null;
  return value as QrBrowserCanvasLike;
}

function toCanvasContext2d(value: unknown): QrBrowserCanvasContext2dLike | null {
  if (!value || typeof value !== 'object') return null;
  const candidate = value as { drawImage?: unknown; getImageData?: unknown };
  if (typeof candidate.drawImage !== 'function') return null;
  if (typeof candidate.getImageData !== 'function') return null;
  return value as QrBrowserCanvasContext2dLike;
}

function createCanvas2d(resolved: ResolvedQrBrowserEnvironment): Canvas2dSetup | null {
  if (!resolved.document) return null;
  try {
    const canvas = toCanvasLike(resolved.document.createElement('canvas'));
    if (!canvas) return null;
    let context: QrBrowserCanvasContext2dLike | null;
    try {
      context = toCanvasContext2d(canvas.getContext('2d'));
    } catch {
      return null;
    }
    if (!context) return null;
    return { canvas, context };
  } catch {
    return null;
  }
}

function createVideoElement(resolved: ResolvedQrBrowserEnvironment): QrBrowserVideoElementLike | null {
  if (!resolved.document) return null;
  try {
    const video = resolved.document.createElement('video');
    if (!video || typeof video !== 'object') return null;
    if (!('srcObject' in video)) return null;
    return video as QrBrowserVideoElementLike;
  } catch {
    return null;
  }
}

function makeBrowserError(
  code: QrBrowserAdapterErrorCode,
  message?: string
): QrBrowserAdapterError {
  return { code, message: message || ERROR_MESSAGES[code] };
}

function classifyCameraError(error: unknown): QrBrowserAdapterError {
  const candidate =
    error && typeof error === 'object'
      ? (error as { name?: unknown; code?: unknown; message?: unknown })
      : null;
  const name = typeof candidate?.name === 'string' ? candidate.name.toLowerCase() : '';
  const code = typeof candidate?.code === 'string' ? candidate.code.toLowerCase() : '';
  const message =
    typeof candidate?.message === 'string'
      ? candidate.message
      : typeof error === 'string'
        ? error
        : '';

  if (
    name === 'notallowederror' ||
    name === 'permissiondeniederror' ||
    code === 'permission-denied' ||
    code === 'not-allowed' ||
    /permission|denied|not allowed/i.test(message)
  ) {
    return makeBrowserError('permission-denied');
  }

  if (
    name === 'notfounderror' ||
    name === 'devicesnotfounderror' ||
    name === 'overconstrainederror' ||
    name === 'notreadableerror' ||
    name === 'notsupportederror' ||
    code === 'camera-unavailable' ||
    code === 'not-found' ||
    /no camera|camera[^.]*(unavailable|not found)|device[^.]*not found/i.test(message)
  ) {
    return makeBrowserError('camera-unavailable');
  }

  return makeBrowserError('source-error');
}

function getStreamTracks(stream: QrBrowserMediaStreamLike): QrBrowserMediaStreamTrackLike[] {
  if (!stream || typeof stream.getTracks !== 'function') return [];
  try {
    const tracks = stream.getTracks();
    return Array.isArray(tracks) ? tracks : [];
  } catch {
    return [];
  }
}

function stopStreamTracks(stream: QrBrowserMediaStreamLike): void {
  const tracks = getStreamTracks(stream);
  for (let index = 0; index < tracks.length; index += 1) {
    const track = tracks[index];
    if (track && typeof track.stop === 'function') {
      try {
        track.stop();
      } catch {
        // Keep stopping the remaining tracks.
      }
    }
  }
}

function isImageBitmapLike(value: unknown): value is QrBrowserImageBitmapLike {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as { width?: unknown; height?: unknown; close?: unknown };
  if (typeof candidate.width !== 'number' || typeof candidate.height !== 'number') return false;
  if (!Number.isFinite(candidate.width) || !Number.isFinite(candidate.height)) return false;
  if (candidate.width <= 0 || candidate.height <= 0) return false;
  if (candidate.close !== undefined && typeof candidate.close !== 'function') return false;
  return true;
}

function isCanvasImageDataLike(
  value: QrBrowserCanvasImageDataLike | null | undefined,
  expectedWidth: number,
  expectedHeight: number
): value is QrBrowserCanvasImageDataLike {
  if (!value || !value.data || typeof value.data.length !== 'number') return false;
  const width = typeof value.width === 'number' && value.width > 0 ? value.width : expectedWidth;
  const height = typeof value.height === 'number' && value.height > 0 ? value.height : expectedHeight;
  return value.data.length >= width * height * 4;
}

function makeImageFailure(
  code: 'unsupported' | 'image-decode-error',
  message?: string
): QrBrowserImageDecodeFailedOutcome {
  return {
    status: code,
    result: null,
    error: makeBrowserError(code, message),
  };
}

function makeCameraStartFailure(
  error: QrBrowserAdapterError
): QrBrowserCameraScanFailedOutcome {
  return { status: error.code, scan: null, error };
}

async function requestCameraStream(
  navigatorLike: QrBrowserNavigatorLike | null,
  constraints: QrBrowserMediaConstraints
): Promise<QrBrowserMediaStreamLike> {
  const mediaDevices = navigatorLike?.mediaDevices;
  if (!mediaDevices || typeof mediaDevices.getUserMedia !== 'function') {
    throw makeBrowserError('unsupported');
  }
  // All camera access in this module goes through this one getUserMedia call.
  return await mediaDevices.getUserMedia(constraints);
}

async function decodeImageWithEnvironment(
  environment: QrBrowserEnvironment | undefined,
  source: Blob
): Promise<QrBrowserImageDecodeOutcome> {
  const resolved = resolveEnvironment(environment);
  const capabilities = probeResolvedEnvironment(resolved);
  if (!capabilities.imageDecode || !resolved.createImageBitmap) {
    return makeImageFailure('unsupported');
  }
  const setup = createCanvas2d(resolved);
  if (!setup) return makeImageFailure('unsupported');

  let bitmap: QrBrowserImageBitmapLike | null = null;
  try {
    const created = await resolved.createImageBitmap(source);
    if (!isImageBitmapLike(created)) return makeImageFailure('image-decode-error');
    bitmap = created;
    const width = bitmap.width;
    const height = bitmap.height;
    setup.canvas.width = width;
    setup.canvas.height = height;
    setup.context.drawImage(bitmap, 0, 0, width, height);
    const imageData = setup.context.getImageData(0, 0, width, height);
    if (!isCanvasImageDataLike(imageData, width, height)) {
      return makeImageFailure('image-decode-error');
    }
    const frame: QrPixelFrame = {
      data: imageData.data,
      width: typeof imageData.width === 'number' && imageData.width > 0 ? imageData.width : width,
      height:
        typeof imageData.height === 'number' && imageData.height > 0 ? imageData.height : height,
    };
    const core = await loadQrScannerCore();
    return core.scanQrImage(frame, { now: resolved.now });
  } catch {
    return makeImageFailure('image-decode-error');
  } finally {
    if (bitmap && typeof bitmap.close === 'function') {
      try {
        bitmap.close();
      } catch {
        // Closing the bitmap is best effort.
      }
    }
  }
}

function probeResolvedEnvironment(resolved: ResolvedQrBrowserEnvironment): QrBrowserCapabilities {
  const getUserMedia =
    !!resolved.navigator &&
    !!resolved.navigator.mediaDevices &&
    typeof resolved.navigator.mediaDevices.getUserMedia === 'function';
  const videoElement =
    resolved.HTMLVideoElement !== undefined && resolved.HTMLVideoElement !== null;
  const canvas2d = createCanvas2d(resolved) !== null;
  const createImageBitmapAvailable =
    resolved.createImageBitmap !== null && typeof resolved.createImageBitmap === 'function';
  const timers =
    typeof resolved.setTimeoutFn === 'function' && typeof resolved.clearTimeoutFn === 'function';
  return {
    getUserMedia,
    videoElement,
    canvas2d,
    createImageBitmap: createImageBitmapAvailable,
    timers,
    camera: getUserMedia && videoElement && canvas2d && timers,
    imageDecode: createImageBitmapAvailable && canvas2d,
  };
}

/**
 * Use when you need to probe camera and uploaded-image support before using the adapter.
 * Needs an optional injected environment; missing browser APIs return false without throwing.
 */
export function probeQrBrowserCapabilities(
  environment?: QrBrowserEnvironment
): QrBrowserCapabilities {
  return probeResolvedEnvironment(resolveEnvironment(environment));
}

interface CameraFrameSource {
  start(): Promise<void>;
  stop(): Promise<void>;
  grabFrame(): QrPixelFrame | null;
}

function createVideoFrameSource(
  video: QrBrowserVideoElementLike,
  setup: Canvas2dSetup,
  stream: QrBrowserMediaStreamLike
): CameraFrameSource {
  let sourceStopped = false;
  const stop = async (): Promise<void> => {
    if (sourceStopped) return;
    sourceStopped = true;
    try {
      if (typeof video.pause === 'function') video.pause();
    } catch {
      // Keep stopping the remaining resources.
    }
    try {
      video.srcObject = null;
    } catch {
      // The stream is still stopped below.
    }
    stopStreamTracks(stream);
  };

  return {
    async start(): Promise<void> {
      video.srcObject = stream;
      if (typeof video.play === 'function') {
        await video.play();
      }
    },
    stop,
    grabFrame(): QrPixelFrame | null {
      if (sourceStopped) return null;
      const width = typeof video.videoWidth === 'number' ? video.videoWidth : 0;
      const height = typeof video.videoHeight === 'number' ? video.videoHeight : 0;
      if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
        return null;
      }
      try {
        if (setup.canvas.width !== width) setup.canvas.width = width;
        if (setup.canvas.height !== height) setup.canvas.height = height;
        setup.context.drawImage(video, 0, 0, width, height);
        const imageData = setup.context.getImageData(0, 0, width, height);
        if (!isCanvasImageDataLike(imageData, width, height)) return null;
        return {
          data: imageData.data,
          width: typeof imageData.width === 'number' && imageData.width > 0 ? imageData.width : width,
          height:
            typeof imageData.height === 'number' && imageData.height > 0
              ? imageData.height
              : height,
        };
      } catch {
        return null;
      }
    },
  };
}

/**
 * Use when a feature needs camera scanning or uploaded image decoding in a browser.
 * Needs no arguments; call `probe` first, then `startCameraScan` or `decodeImage`, and stop scans.
 */
export function createQrBrowserAdapter(options?: QrBrowserAdapterOptions): QrBrowserAdapter {
  const environment = options?.environment;
  let activeScan: QrBrowserCameraScan | null = null;

  const probe = (): QrBrowserCapabilities => probeQrBrowserCapabilities(environment);

  const stopCameraScan = async (): Promise<void> => {
    const current = activeScan;
    if (!current) return;
    activeScan = null;
    await current.stop();
  };

  const startCameraScan = async (
    scanOptions?: QrBrowserCameraScanOptions
  ): Promise<QrBrowserCameraScanStartOutcome> => {
    const resolved = resolveEnvironment(environment);
    const capabilities = probeResolvedEnvironment(resolved);
    if (!capabilities.camera) return makeCameraStartFailure(makeBrowserError('unsupported'));
    if (!resolved.setTimeoutFn || !resolved.clearTimeoutFn) {
      return makeCameraStartFailure(makeBrowserError('unsupported'));
    }
    if (activeScan !== null) await stopCameraScan();

    const constraints: QrBrowserMediaConstraints =
      scanOptions?.constraints || { video: true, audio: false };
    let stream: QrBrowserMediaStreamLike;
    try {
      stream = await requestCameraStream(resolved.navigator, constraints);
    } catch (error) {
      return makeCameraStartFailure(classifyCameraError(error));
    }
    if (!stream || typeof stream.getTracks !== 'function') {
      return makeCameraStartFailure(makeBrowserError('source-error'));
    }

    const video = createVideoElement(resolved);
    const setup = createCanvas2d(resolved);
    if (!video || !setup) {
      stopStreamTracks(stream);
      return makeCameraStartFailure(makeBrowserError('unsupported'));
    }

    const frameSource = createVideoFrameSource(video, setup, stream);
    const rawInterval = scanOptions?.pollIntervalMs;
    const pollIntervalMs =
      typeof rawInterval === 'number' && Number.isFinite(rawInterval)
        ? Math.max(0, Math.floor(rawInterval))
        : DEFAULT_POLL_INTERVAL_MS;
    const setTimeoutFn = resolved.setTimeoutFn;
    const clearTimeoutFn = resolved.clearTimeoutFn;

    let coreSession: Awaited<ReturnType<QrScannerCoreModule['startQrScanSession']>> | null = null;
    let handleActive = true;
    let timerHandle: unknown = null;
    let timerScheduled = false;
    let inFlight = false;
    let stopPromise: Promise<void> | null = null;
    let handle: QrBrowserCameraScan | null = null;

    const finish = (): Promise<void> => {
      if (stopPromise !== null) return stopPromise;
      stopPromise = (async () => {
        handleActive = false;
        if (timerScheduled && timerHandle !== null) {
          try {
            clearTimeoutFn(timerHandle);
          } catch {
            // Timer cleanup must continue.
          }
        }
        timerHandle = null;
        timerScheduled = false;
        if (coreSession && coreSession.status === 'started') {
          try {
            await coreSession.session.stop();
          } catch {
            // Source cleanup must continue.
          }
        }
        await frameSource.stop();
        if (handle !== null && activeScan === handle) activeScan = null;
        if (scanOptions?.onStop) {
          try {
            scanOptions.onStop();
          } catch {
            // Callback failures must not break cleanup.
          }
        }
      })();
      return stopPromise;
    };

    let coreModule: QrScannerCoreModule;
    try {
      coreModule = await loadQrScannerCore();
      const started = await coreModule.startQrScanSession(frameSource, {
        now: resolved.now,
        maxConsecutiveMisses: scanOptions?.maxConsecutiveMisses,
        duplicateWindowMs: scanOptions?.duplicateWindowMs,
      });
      coreSession = started;
      if (started.status !== 'started') {
        await frameSource.stop();
        return makeCameraStartFailure({
          code: started.error.code,
          message: started.error.message,
        });
      }
    } catch {
      await frameSource.stop();
      return makeCameraStartFailure(makeBrowserError('source-error'));
    }

    const scheduleNext = (): void => {
      if (!handleActive || stopPromise !== null) return;
      timerScheduled = true;
      timerHandle = setTimeoutFn(() => {
        timerScheduled = false;
        timerHandle = null;
        void runTick();
      }, pollIntervalMs);
    };

    const runTick = async (): Promise<void> => {
      if (!handleActive || inFlight) return;
      const activeCore = coreSession;
      if (!activeCore || activeCore.status !== 'started') return;
      inFlight = true;
      let outcome: QrScanOutcome;
      try {
        outcome = await activeCore.session.scanNextFrame();
      } catch {
        inFlight = false;
        await finish();
        if (scanOptions?.onError) {
          try {
            scanOptions.onError(makeBrowserError('source-error'));
          } catch {
            // Callback failures must not break cleanup.
          }
        }
        return;
      }
      inFlight = false;
      if (!handleActive) return;

      if (outcome.status === 'found') {
        if (scanOptions?.onResult) {
          try {
            scanOptions.onResult(outcome.result);
          } catch {
            // Callback failures must not break the scan loop.
          }
        }
        if (!handleActive) return;
        if (!activeCore.session.active) {
          await finish();
        } else {
          scheduleNext();
        }
        return;
      }

      if (outcome.status === 'duplicate-suppressed') {
        if (scanOptions?.onDuplicate) {
          try {
            scanOptions.onDuplicate(outcome.suppressedResult);
          } catch {
            // Callback failures must not break the scan loop.
          }
        }
        if (!handleActive) return;
        if (!activeCore.session.active) {
          await finish();
        } else {
          scheduleNext();
        }
        return;
      }

      if (outcome.status === 'no-qr-found') {
        if (!activeCore.session.active) {
          await finish();
          if (scanOptions?.onError) {
            try {
              scanOptions.onError({
                code: outcome.error.code,
                message: outcome.error.message,
              });
            } catch {
              // Callback failures must not break cleanup.
            }
          }
          return;
        }
        scheduleNext();
        return;
      }

      await finish();
      if (scanOptions?.onError) {
        try {
          scanOptions.onError({ code: outcome.error.code, message: outcome.error.message });
        } catch {
          // Callback failures must not break cleanup.
        }
      }
    };

    handle = {
      get active(): boolean {
        return handleActive && !!coreSession && coreSession.status === 'started' && coreSession.session.active;
      },
      stop: finish,
    };
    activeScan = handle;
    scheduleNext();
    return {
      status: 'started',
      scan: handle,
      error: null,
    };
  };

  const decodeImage = async (source: Blob): Promise<QrBrowserImageDecodeOutcome> => {
    return await decodeImageWithEnvironment(environment, source);
  };

  return {
    probe,
    startCameraScan,
    stopCameraScan,
    decodeImage,
  };
}
