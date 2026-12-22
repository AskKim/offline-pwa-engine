/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * PART 1 — FOR HUMANS: Scans QR codes from an image or a stream of camera frames. The browser
 * pieces are supplied as ports, so this file works offline in any environment and the tests can
 * use fake frames.
 * PART 2 — FOR AI / DEVELOPERS:
 *
 * React-Free, DOM-Free QR Scanner Feature Core (`@features/qr-scanner`).
 *
 * One-shot decode uses a decoder port backed by `@engine/primitives/qrDecoder`. Live sessions
 * wrap an injected frame source port (`start`, `stop`, `grabFrame`), suppress repeated results
 * within a time window, stop after a configurable run of consecutive misses, and always stop the
 * source on every terminal path.
 *
 * Zero DOM, zero Node built-ins, zero React, zero domain terminology.
 */

import { decodeQr } from '@engine/primitives/qrDecoder';
import type { QrDecodeResult } from '@engine/primitives/qrDecoder';
import type {
  QrDecoderPort,
  QrDuplicateSuppressedOutcome,
  QrFrameSourcePort,
  QrPixelFrame,
  QrScanFailureOutcome,
  QrScanFoundOutcome,
  QrScanOptions,
  QrScanOutcome,
  QrScanResult,
  QrScanSession,
  QrScanSessionOptions,
  QrScannerError,
  QrScannerErrorCode,
  QrSessionStartOutcome,
} from './qrScanner.interface';

export const DEFAULT_MAX_CONSECUTIVE_MISSES = 5;
export const DEFAULT_DUPLICATE_WINDOW_MS = 2000;

const ERROR_MESSAGES: Record<QrScannerErrorCode, string> = {
  'permission-denied': 'Camera permission was denied.',
  'camera-unavailable': 'Camera is not available.',
  'no-qr-found': 'No QR code was found.',
  'invalid-frame': 'Frame data is not a valid RGBA image.',
  'decoder-error': 'QR decoding failed.',
  'session-stopped': 'The scan session is not active.',
  'source-error': 'The frame source failed.',
};

/**
 * Builds a typed scanner error with a plain default message for its code.
 */
export function createQrScannerError(
  code: QrScannerErrorCode,
  message?: string
): QrScannerError {
  return { code, message: message || ERROR_MESSAGES[code] };
}

/**
 * Checks whether a thrown value is already a typed scanner error.
 */
export function isQrScannerError(value: unknown): value is QrScannerError {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as { code?: unknown; message?: unknown };
  return (
    typeof candidate.code === 'string' &&
    typeof candidate.message === 'string' &&
    Object.prototype.hasOwnProperty.call(ERROR_MESSAGES, candidate.code)
  );
}

function classifySourceError(error: unknown): QrScannerError {
  if (isQrScannerError(error)) return error;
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
    code === 'permission_denied' ||
    /permission|denied|not allowed|notallowed/i.test(message)
  ) {
    return createQrScannerError('permission-denied');
  }

  if (
    name === 'notfounderror' ||
    name === 'devicesnotfounderror' ||
    name === 'overconstrainederror' ||
    code === 'camera-unavailable' ||
    code === 'not-found' ||
    code === 'device-not-found' ||
    /no camera|camera[^.]*(unavailable|not found)|device[^.]*not found/i.test(message)
  ) {
    return createQrScannerError('camera-unavailable');
  }

  return createQrScannerError('source-error');
}

function defaultNow(): number {
  return Date.now();
}

function isFrameSource(source: unknown): source is QrFrameSourcePort {
  if (!source || typeof source !== 'object') return false;
  const candidate = source as Partial<QrFrameSourcePort>;
  return (
    typeof candidate.start === 'function' &&
    typeof candidate.stop === 'function' &&
    typeof candidate.grabFrame === 'function'
  );
}

function frameData(frame: unknown): Uint8ClampedArray | null {
  if (!frame || typeof frame !== 'object') return null;
  const candidate = frame as {
    data?: unknown;
    readData?: unknown;
    width?: unknown;
    height?: unknown;
  };
  const data =
    candidate.data !== undefined
      ? candidate.data
      : typeof candidate.readData === 'function'
        ? (candidate.readData as () => unknown)()
        : undefined;
  if (!data || typeof (data as { length?: unknown }).length !== 'number') return null;
  const width = candidate.width;
  const height = candidate.height;
  if (
    typeof width !== 'number' ||
    typeof height !== 'number' ||
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    width <= 0 ||
    height <= 0
  ) {
    return null;
  }
  if ((data as { length: number }).length < width * height * 4) return null;
  return data as Uint8ClampedArray;
}

/**
 * Creates the default decoder port backed by the pure Q2 `qrDecoder` primitive.
 */
export function createQrDecoderPort(
  decoder: (
    rgba: Uint8ClampedArray,
    width: number,
    height: number
  ) => QrDecodeResult | null = decodeQr
): QrDecoderPort {
  return {
    decode(frame: QrPixelFrame): QrDecodeResult | null {
      const data = frameData(frame);
      if (data === null) return null;
      return decoder(data, frame.width, frame.height);
    },
  };
}

const defaultDecoderPort = createQrDecoderPort();

function failure(
  code: QrScannerErrorCode,
  message?: string
): QrScanFailureOutcome {
  return {
    status: code,
    result: null,
    error: createQrScannerError(code, message),
  };
}

function decodeFrame(
  frame: QrPixelFrame,
  decoder: QrDecoderPort,
  now: () => number
): QrScanFoundOutcome | QrScanFailureOutcome {
  const data = frameData(frame);
  if (data === null) return failure('invalid-frame');

  let decoded: QrDecodeResult | null;
  try {
    decoded = decoder.decode(frame);
  } catch {
    return failure('decoder-error');
  }
  if (
    decoded === null ||
    typeof decoded !== 'object' ||
    typeof decoded.text !== 'string' ||
    typeof decoded.version !== 'number' ||
    !Number.isFinite(decoded.version)
  ) {
    if (decoded === null) return failure('no-qr-found');
    return failure('decoder-error');
  }

  const result: QrScanResult = {
    text: decoded.text,
    format: 'qr',
    version: decoded.version,
    timestamp: now(),
  };
  const outcome: QrScanFoundOutcome = {
    status: 'found',
    result,
    error: null,
  };
  return outcome;
}

/**
 * Decodes one already-captured RGBA image and returns a result or a typed failure.
 */
export function scanQrImage(
  image: QrPixelFrame,
  options?: QrScanOptions
): QrScanOutcome {
  const decoder = options?.decoder || defaultDecoderPort;
  const now = options?.now || defaultNow;
  return decodeFrame(image, decoder, now);
}

async function stopSourceQuietly(source: QrFrameSourcePort): Promise<void> {
  try {
    await source.stop();
  } catch {
    // Cleanup must continue even when the source refuses to stop.
  }
}

/**
 * Starts a live scan session over an injected frame source port.
 *
 * On every failure path the source is stopped before the outcome returns. A session stays active
 * after a found result until the caller stops it or the consecutive-miss cap is reached.
 */
export async function startQrScanSession(
  source: QrFrameSourcePort,
  options?: QrScanSessionOptions
): Promise<QrSessionStartOutcome> {
  if (!isFrameSource(source)) return failure('source-error');

  const decoder = options?.decoder || defaultDecoderPort;
  const now = options?.now || defaultNow;
  const rawMissLimit = options?.maxConsecutiveMisses;
  const maxConsecutiveMisses =
    typeof rawMissLimit === 'number' && Number.isFinite(rawMissLimit)
      ? Math.max(1, Math.floor(rawMissLimit))
      : DEFAULT_MAX_CONSECUTIVE_MISSES;
  const rawWindow = options?.duplicateWindowMs;
  const duplicateWindowMs =
    typeof rawWindow === 'number' && Number.isFinite(rawWindow)
      ? Math.max(0, rawWindow)
      : DEFAULT_DUPLICATE_WINDOW_MS;

  try {
    await source.start();
  } catch (error) {
    const classified = classifySourceError(error);
    await stopSourceQuietly(source);
    return failure(classified.code, classified.message);
  }

  let active = true;
  let consecutiveMisses = 0;
  let lastResult: QrScanResult | null = null;

  const stop = async (): Promise<void> => {
    if (!active) return;
    active = false;
    await stopSourceQuietly(source);
  };

  const failAndStop = async (
    code: QrScannerErrorCode,
    message?: string
  ): Promise<QrScanFailureOutcome> => {
    await stop();
    return failure(code, message);
  };

  const scanNextFrame = async (): Promise<QrScanOutcome> => {
    if (!active) return failure('session-stopped');

    let frame: QrPixelFrame | null;
    try {
      frame = await source.grabFrame();
    } catch (error) {
      if (!active) return failure('session-stopped');
      const classified = classifySourceError(error);
      return failAndStop(classified.code, classified.message);
    }
    if (!active) return failure('session-stopped');

    if (frame === null) {
      consecutiveMisses += 1;
      if (consecutiveMisses >= maxConsecutiveMisses) {
        await stop();
        return failure(
          'no-qr-found',
          `No QR code was found in ${maxConsecutiveMisses} consecutive frames.`
        );
      }
      return failure('no-qr-found');
    }

    const outcome = decodeFrame(frame, decoder, now);
    if (outcome.status === 'found') {
      const result = outcome.result;
      if (
        lastResult !== null &&
        result.text === lastResult.text &&
        result.timestamp - lastResult.timestamp <= duplicateWindowMs
      ) {
        consecutiveMisses = 0;
        const duplicate: QrDuplicateSuppressedOutcome = {
          status: 'duplicate-suppressed',
          result: null,
          error: null,
          suppressedResult: result,
        };
        return duplicate;
      }
      consecutiveMisses = 0;
      lastResult = result;
      return outcome;
    }
    if (outcome.status === 'no-qr-found') {
      consecutiveMisses += 1;
      if (consecutiveMisses >= maxConsecutiveMisses) {
        await stop();
        return failure(
          'no-qr-found',
          `No QR code was found in ${maxConsecutiveMisses} consecutive frames.`
        );
      }
      return outcome;
    }
    return failAndStop(outcome.status, outcome.error.message);
  };

  const session: QrScanSession = {
    get active(): boolean {
      return active;
    },
    get consecutiveMisses(): number {
      return consecutiveMisses;
    },
    get lastResult(): QrScanResult | null {
      return lastResult;
    },
    scanNextFrame,
    stop,
  };

  return { status: 'started', session, error: null };
}
