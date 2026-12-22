/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * PART 1 — FOR HUMANS: The small set of shapes the QR scanner uses to talk to a camera or image
 * source without knowing anything about browsers, React, or one content domain.
 * PART 2 — FOR AI / DEVELOPERS:
 *
 * Content-Agnostic QR Scanner Ports and Outcome Contracts (`@features/qr-scanner`).
 *
 * Zero DOM, zero Node built-ins, zero React, zero domain terminology.
 */

import type { QrDecodeResult } from '@engine/primitives/qrDecoder';

export type QrScanFormat = 'qr';

export interface QrPixelFrame {
  readonly data: Uint8ClampedArray;
  readonly width: number;
  readonly height: number;
}

export interface QrFrameSourcePort {
  start(): Promise<void> | void;
  stop(): Promise<void> | void;
  grabFrame(): Promise<QrPixelFrame | null> | QrPixelFrame | null;
}

export interface QrDecoderPort {
  decode(frame: QrPixelFrame): QrDecodeResult | null;
}

export interface QrScanResult {
  text: string;
  format: QrScanFormat;
  version: number;
  timestamp: number;
}

export type QrScannerErrorCode =
  | 'permission-denied'
  | 'camera-unavailable'
  | 'no-qr-found'
  | 'invalid-frame'
  | 'decoder-error'
  | 'session-stopped'
  | 'source-error';

export interface QrScannerError {
  code: QrScannerErrorCode;
  message: string;
}

export interface QrScanOptions {
  decoder?: QrDecoderPort;
  now?: () => number;
}

export interface QrScanSessionOptions extends QrScanOptions {
  maxConsecutiveMisses?: number;
  duplicateWindowMs?: number;
}

export interface QrScanFoundOutcome {
  status: 'found';
  result: QrScanResult;
  error: null;
}

export interface QrDuplicateSuppressedOutcome {
  status: 'duplicate-suppressed';
  result: null;
  error: null;
  suppressedResult: QrScanResult;
}

export interface QrScanFailureOutcome {
  status: QrScannerErrorCode;
  result: null;
  error: QrScannerError;
}

export type QrScanOutcome =
  | QrScanFoundOutcome
  | QrDuplicateSuppressedOutcome
  | QrScanFailureOutcome;

export interface QrScanSession {
  readonly active: boolean;
  readonly consecutiveMisses: number;
  readonly lastResult: QrScanResult | null;
  scanNextFrame(): Promise<QrScanOutcome>;
  stop(): Promise<void>;
}

export interface QrSessionStartedOutcome {
  status: 'started';
  session: QrScanSession;
  error: null;
}

export type QrSessionStartOutcome = QrSessionStartedOutcome | QrScanFailureOutcome;
