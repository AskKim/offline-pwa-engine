/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * PART 1 — FOR HUMANS: Proves the QR scanner core decodes images and live frames, ignores repeats,
 * stops after repeated misses, and always stops its frame source.
 * PART 2 — FOR AI / DEVELOPERS:
 *
 * Deterministic port-driven tests for `src/features/qr-scanner`.
 */

import { describe, expect, it } from 'vitest';
import { encodeQrMatrix } from '@engine/primitives/qrCodec';
import {
  DEFAULT_DUPLICATE_WINDOW_MS,
  DEFAULT_MAX_CONSECUTIVE_MISSES,
  createQrDecoderPort,
  createQrScannerError,
  scanQrImage,
  startQrScanSession,
} from '../index';
import type { QrFrameSourcePort, QrPixelFrame, QrScanSession } from '../index';

function rasterizeMatrix(modules: boolean[][], scale = 3, quietZone = 4): QrPixelFrame {
  const moduleSize = modules.length;
  const totalUnits = moduleSize + quietZone * 2;
  const pixelWidth = totalUnits * scale;
  const data = new Uint8ClampedArray(pixelWidth * pixelWidth * 4);
  data.fill(255);
  for (let row = 0; row < moduleSize; row++) {
    for (let col = 0; col < moduleSize; col++) {
      if (!modules[row][col]) continue;
      const startY = (quietZone + row) * scale;
      const startX = (quietZone + col) * scale;
      for (let y = startY; y < startY + scale; y++) {
        for (let x = startX; x < startX + scale; x++) {
          const pixel = (y * pixelWidth + x) * 4;
          data[pixel] = 0;
          data[pixel + 1] = 0;
          data[pixel + 2] = 0;
          data[pixel + 3] = 255;
        }
      }
    }
  }
  return { data, width: pixelWidth, height: pixelWidth };
}

function makeQrFrame(text: string, ecLevel: 'M' | 'L' = 'M'): { frame: QrPixelFrame; version: number } {
  const encoded = encodeQrMatrix(text, ecLevel);
  return { frame: rasterizeMatrix(encoded.modules), version: encoded.version };
}

function blankFrame(): QrPixelFrame {
  const data = new Uint8ClampedArray(80 * 80 * 4);
  data.fill(255);
  return { data, width: 80, height: 80 };
}

type ScriptItem = QrPixelFrame | null | Error | Promise<QrPixelFrame | null>;

interface FakeSourceControl {
  startError?: unknown;
  stopError?: unknown;
}

function createFakeSource(script: ScriptItem[], control: FakeSourceControl = {}) {
  const counters = { startCalls: 0, stopCalls: 0, grabCalls: 0 };
  const queue = script.slice();
  const source: QrFrameSourcePort = {
    async start(): Promise<void> {
      counters.startCalls += 1;
      if (control.startError !== undefined) throw control.startError;
    },
    async stop(): Promise<void> {
      counters.stopCalls += 1;
      if (control.stopError !== undefined) throw control.stopError;
    },
    async grabFrame(): Promise<QrPixelFrame | null> {
      counters.grabCalls += 1;
      const next = queue.length > 0 ? queue.shift() : null;
      if (next instanceof Error) throw next;
      if (next === undefined) return null;
      return await next;
    },
  };
  return { source, counters };
}

function requireSession(outcome: Awaited<ReturnType<typeof startQrScanSession>>): QrScanSession {
  expect(outcome.status).toBe('started');
  if (outcome.status !== 'started') throw new Error('Expected a started session');
  return outcome.session;
}

describe('QR scanner one-shot image decode', () => {
  it('decodes one RGBA image through the default Q2 decoder port with text, format, version and timestamp', () => {
    const captured = makeQrFrame('offline one-shot ✓');
    const outcome = scanQrImage(captured.frame, { now: () => 1234 });
    expect(outcome).toEqual({
      status: 'found',
      error: null,
      result: {
        text: 'offline one-shot ✓',
        format: 'qr',
        version: captured.version,
        timestamp: 1234,
      },
    });
  });

  it('returns clean no-qr-found and invalid-frame outcomes without throwing', () => {
    let nowCalls = 0;
    const blank = scanQrImage(blankFrame(), {
      now: () => {
        nowCalls += 1;
        return 55;
      },
    });
    expect(blank).toMatchObject({
      status: 'no-qr-found',
      result: null,
      error: { code: 'no-qr-found' },
    });
    expect(nowCalls).toBe(0);

    const badFrames: unknown[] = [
      null,
      { data: new Uint8ClampedArray(10), width: 2, height: 2 },
      { data: new Uint8ClampedArray(16), width: 0, height: 2 },
      { data: new Uint8ClampedArray(15), width: 2, height: 2 },
    ];
    for (const badFrame of badFrames) {
      const outcome = scanQrImage(badFrame as QrPixelFrame, { now: () => 55 });
      expect(outcome).toMatchObject({
        status: 'invalid-frame',
        result: null,
        error: { code: 'invalid-frame' },
      });
    }
  });

  it('uses an injected decoder port and reports decoder failures cleanly', () => {
    const frame = blankFrame();
    const seen: QrPixelFrame[] = [];
    const custom = {
      decode(input: QrPixelFrame) {
        seen.push(input);
        return { text: 'custom payload', version: 3, ecLevel: 'M' as const, maskPattern: 0 };
      },
    };
    const found = scanQrImage(frame, { decoder: custom, now: () => 77 });
    expect(seen[0]).toBe(frame);
    expect(found).toEqual({
      status: 'found',
      error: null,
      result: { text: 'custom payload', format: 'qr', version: 3, timestamp: 77 },
    });

    const throwing = {
      decode(): null {
        throw new Error('decoder exploded');
      },
    };
    const failed = scanQrImage(frame, { decoder: throwing, now: () => 77 });
    expect(failed).toMatchObject({
      status: 'decoder-error',
      result: null,
      error: { code: 'decoder-error' },
    });

    const port = createQrDecoderPort((rgba, width, height) => {
      expect(rgba.length).toBeGreaterThanOrEqual(width * height * 4);
      return { text: 'port wrapper', version: 2, ecLevel: 'L', maskPattern: 1 };
    });
    const wrapped = scanQrImage(frame, { decoder: port, now: () => 88 });
    expect(wrapped).toMatchObject({
      status: 'found',
      result: { text: 'port wrapper', format: 'qr', version: 2, timestamp: 88 },
    });
  });
});

describe('QR scanner live session', () => {
  it('decodes frames, suppresses duplicates, resets misses and stops the source on stop', async () => {
    const alpha = makeQrFrame('alpha');
    const beta = makeQrFrame('beta');
    const { source, counters } = createFakeSource([
      blankFrame(),
      alpha.frame,
      alpha.frame,
      beta.frame,
    ]);
    let tick = 1000;
    const session = requireSession(
      await startQrScanSession(source, {
        now: () => tick,
        maxConsecutiveMisses: 3,
        duplicateWindowMs: 500,
      })
    );
    expect(session.active).toBe(true);
    expect(counters.startCalls).toBe(1);
    expect(counters.stopCalls).toBe(0);

    tick = 1000;
    const miss = await session.scanNextFrame();
    expect(miss).toMatchObject({
      status: 'no-qr-found',
      result: null,
      error: { code: 'no-qr-found' },
    });
    expect(session.consecutiveMisses).toBe(1);
    expect(session.active).toBe(true);
    expect(counters.stopCalls).toBe(0);

    tick = 1100;
    const first = await session.scanNextFrame();
    expect(first).toEqual({
      status: 'found',
      error: null,
      result: { text: 'alpha', format: 'qr', version: alpha.version, timestamp: 1100 },
    });
    expect(session.consecutiveMisses).toBe(0);
    expect(session.lastResult?.text).toBe('alpha');
    expect(counters.stopCalls).toBe(0);

    tick = 1200;
    const duplicate = await session.scanNextFrame();
    expect(duplicate).toMatchObject({
      status: 'duplicate-suppressed',
      result: null,
      error: null,
      suppressedResult: {
        text: 'alpha',
        format: 'qr',
        version: alpha.version,
        timestamp: 1200,
      },
    });
    expect(session.consecutiveMisses).toBe(0);
    expect(session.lastResult?.timestamp).toBe(1100);
    expect(session.active).toBe(true);
    expect(counters.stopCalls).toBe(0);

    tick = 1300;
    const second = await session.scanNextFrame();
    expect(second).toEqual({
      status: 'found',
      error: null,
      result: { text: 'beta', format: 'qr', version: beta.version, timestamp: 1300 },
    });
    expect(session.lastResult?.text).toBe('beta');
    expect(counters.grabCalls).toBe(4);
    expect(counters.stopCalls).toBe(0);

    await session.stop();
    expect(session.active).toBe(false);
    expect(counters.stopCalls).toBe(1);

    const afterStop = await session.scanNextFrame();
    expect(afterStop).toMatchObject({
      status: 'session-stopped',
      result: null,
      error: { code: 'session-stopped' },
    });
    expect(counters.grabCalls).toBe(4);
    await session.stop();
    expect(counters.stopCalls).toBe(1);
  });

  it('suppresses duplicates only inside the duplicate window and allows a repeat after it', async () => {
    const alpha = makeQrFrame('repeat me');
    const { source, counters } = createFakeSource([alpha.frame, alpha.frame, alpha.frame]);
    let tick = 5000;
    const session = requireSession(
      await startQrScanSession(source, {
        now: () => tick,
        duplicateWindowMs: 100,
        maxConsecutiveMisses: 2,
      })
    );

    tick = 5000;
    expect(await session.scanNextFrame()).toMatchObject({ status: 'found' });
    tick = 5100;
    expect(await session.scanNextFrame()).toMatchObject({ status: 'duplicate-suppressed' });
    tick = 5200;
    const repeated = await session.scanNextFrame();
    expect(repeated).toMatchObject({
      status: 'found',
      result: { text: 'repeat me', timestamp: 5200 },
    });
    expect(counters.stopCalls).toBe(0);
    await session.stop();
    expect(counters.stopCalls).toBe(1);
  });

  it('stops the source when consecutive misses reach the cap and then refuses more frames', async () => {
    const { source, counters } = createFakeSource([null, blankFrame(), blankFrame()]);
    const session = requireSession(
      await startQrScanSession(source, {
        now: () => 50,
        maxConsecutiveMisses: 2,
      })
    );

    const firstMiss = await session.scanNextFrame();
    expect(firstMiss).toMatchObject({
      status: 'no-qr-found',
      result: null,
      error: { code: 'no-qr-found' },
    });
    expect(session.consecutiveMisses).toBe(1);
    expect(session.active).toBe(true);
    expect(counters.stopCalls).toBe(0);

    const secondMiss = await session.scanNextFrame();
    expect(secondMiss).toMatchObject({
      status: 'no-qr-found',
      result: null,
      error: { code: 'no-qr-found' },
    });
    expect((secondMiss as { error: { message: string } }).error.message).toContain(
      '2 consecutive frames'
    );
    expect(session.consecutiveMisses).toBe(2);
    expect(session.active).toBe(false);
    expect(counters.stopCalls).toBe(1);

    const afterCap = await session.scanNextFrame();
    expect(afterCap).toMatchObject({
      status: 'session-stopped',
      result: null,
      error: { code: 'session-stopped' },
    });
    expect(counters.grabCalls).toBe(2);
    expect(counters.stopCalls).toBe(1);
  });

  it('counts only consecutive misses and resets the miss count after a found result', async () => {
    const alpha = makeQrFrame('miss reset');
    const { source, counters } = createFakeSource([
      blankFrame(),
      alpha.frame,
      blankFrame(),
    ]);
    const session = requireSession(
      await startQrScanSession(source, { now: () => 10, maxConsecutiveMisses: 2 })
    );
    expect(await session.scanNextFrame()).toMatchObject({ status: 'no-qr-found' });
    expect(session.consecutiveMisses).toBe(1);
    expect(await session.scanNextFrame()).toMatchObject({ status: 'found' });
    expect(session.consecutiveMisses).toBe(0);
    expect(await session.scanNextFrame()).toMatchObject({ status: 'no-qr-found' });
    expect(session.consecutiveMisses).toBe(1);
    expect(session.active).toBe(true);
    expect(counters.stopCalls).toBe(0);
    await session.stop();
    expect(counters.stopCalls).toBe(1);
  });

  it('uses clear defaults for miss cap and duplicate window', async () => {
    expect(DEFAULT_MAX_CONSECUTIVE_MISSES).toBeGreaterThan(0);
    expect(DEFAULT_DUPLICATE_WINDOW_MS).toBeGreaterThanOrEqual(0);
    const { source, counters } = createFakeSource([]);
    const session = requireSession(await startQrScanSession(source, { now: () => 1 }));
    for (let index = 0; index < DEFAULT_MAX_CONSECUTIVE_MISSES; index++) {
      const outcome = await session.scanNextFrame();
      expect(outcome.status).toBe('no-qr-found');
      if (index < DEFAULT_MAX_CONSECUTIVE_MISSES - 1) {
        expect(session.active).toBe(true);
        expect(counters.stopCalls).toBe(0);
      }
    }
    expect(session.active).toBe(false);
    expect(counters.stopCalls).toBe(1);
  });
});

describe('QR scanner error states and cleanup', () => {
  it('maps permission denial on start to permission-denied and stops the source', async () => {
    const denied = Object.assign(new Error('User denied permission'), { name: 'NotAllowedError' });
    const { source, counters } = createFakeSource([], { startError: denied });
    const outcome = await startQrScanSession(source);
    expect(outcome).toMatchObject({
      status: 'permission-denied',
      error: { code: 'permission-denied' },
    });
    expect(counters.startCalls).toBe(1);
    expect(counters.stopCalls).toBe(1);
    expect(counters.grabCalls).toBe(0);
  });

  it('maps an unavailable camera on start to camera-unavailable and stops the source', async () => {
    const missing = Object.assign(new Error('Device not found'), { name: 'NotFoundError' });
    const { source, counters } = createFakeSource([], { startError: missing });
    const outcome = await startQrScanSession(source, {});
    expect(outcome).toMatchObject({
      status: 'camera-unavailable',
      error: { code: 'camera-unavailable' },
    });
    expect(counters.stopCalls).toBe(1);

    const typed = createFakeSource([], {
      startError: createQrScannerError('camera-unavailable'),
    });
    const typedOutcome = await startQrScanSession(typed.source);
    expect(typedOutcome).toMatchObject({
      status: 'camera-unavailable',
      error: { code: 'camera-unavailable' },
    });
    expect(typed.counters.stopCalls).toBe(1);
  });

  it('stops the source after permission, camera and unknown source errors during a live session', async () => {
    const deniedError = Object.assign(new Error('Permission denied'), { name: 'NotAllowedError' });
    const denied = createFakeSource([deniedError]);
    const deniedSession = requireSession(await startQrScanSession(denied.source));
    const deniedOutcome = await deniedSession.scanNextFrame();
    expect(deniedOutcome).toMatchObject({
      status: 'permission-denied',
      result: null,
      error: { code: 'permission-denied' },
    });
    expect(deniedSession.active).toBe(false);
    expect(denied.counters.stopCalls).toBe(1);

    const unavailableError = Object.assign(new Error('Camera unavailable'), { name: 'NotFoundError' });
    const unavailable = createFakeSource([unavailableError]);
    const unavailableSession = requireSession(await startQrScanSession(unavailable.source));
    const unavailableOutcome = await unavailableSession.scanNextFrame();
    expect(unavailableOutcome).toMatchObject({
      status: 'camera-unavailable',
      result: null,
      error: { code: 'camera-unavailable' },
    });
    expect(unavailableSession.active).toBe(false);
    expect(unavailable.counters.stopCalls).toBe(1);

    const unknown = createFakeSource([new Error('unexpected camera fault')]);
    const unknownSession = requireSession(await startQrScanSession(unknown.source));
    const unknownOutcome = await unknownSession.scanNextFrame();
    expect(unknownOutcome).toMatchObject({
      status: 'source-error',
      result: null,
      error: { code: 'source-error' },
    });
    expect(unknownSession.active).toBe(false);
    expect(unknown.counters.stopCalls).toBe(1);
  });

  it('stops the source on invalid frames and decoder errors during a live session', async () => {
    const shortFrame = { data: new Uint8ClampedArray(4), width: 2, height: 2 };
    const invalid = createFakeSource([shortFrame]);
    const invalidSession = requireSession(await startQrScanSession(invalid.source));
    const invalidOutcome = await invalidSession.scanNextFrame();
    expect(invalidOutcome).toMatchObject({
      status: 'invalid-frame',
      result: null,
      error: { code: 'invalid-frame' },
    });
    expect(invalidSession.active).toBe(false);
    expect(invalid.counters.stopCalls).toBe(1);

    const alpha = makeQrFrame('decoder fail');
    const throwingDecoder = {
      decode(): null {
        throw new Error('bad pixels');
      },
    };
    const decoderFailure = createFakeSource([alpha.frame]);
    const decoderSession = requireSession(
      await startQrScanSession(decoderFailure.source, { decoder: throwingDecoder })
    );
    const decoderOutcome = await decoderSession.scanNextFrame();
    expect(decoderOutcome).toMatchObject({
      status: 'decoder-error',
      result: null,
      error: { code: 'decoder-error' },
    });
    expect(decoderSession.active).toBe(false);
    expect(decoderFailure.counters.stopCalls).toBe(1);
    expect(await decoderSession.scanNextFrame()).toMatchObject({ status: 'session-stopped' });
    expect(decoderFailure.counters.grabCalls).toBe(1);
  });

  it('stops once and ignores a frame that resolves after stop was requested', async () => {
    const alpha = makeQrFrame('late frame');
    let resolveFrame: (frame: QrPixelFrame | null) => void = () => undefined;
    const pendingFrame = new Promise<QrPixelFrame | null>((resolve) => {
      resolveFrame = resolve;
    });
    const { source, counters } = createFakeSource([pendingFrame]);
    const session = requireSession(await startQrScanSession(source, { now: () => 900 }));

    const pendingScan = session.scanNextFrame();
    expect(counters.grabCalls).toBe(1);
    await session.stop();
    expect(session.active).toBe(false);
    expect(counters.stopCalls).toBe(1);

    resolveFrame(alpha.frame);
    const outcome = await pendingScan;
    expect(outcome).toMatchObject({
      status: 'session-stopped',
      result: null,
      error: { code: 'session-stopped' },
    });
    expect(session.lastResult).toBeNull();
    expect(counters.stopCalls).toBe(1);
  });

  it('still marks the session inactive and returns an outcome when source.stop throws', async () => {
    const { source, counters } = createFakeSource([blankFrame(), blankFrame()], {
      stopError: new Error('stop failed'),
    });
    const session = requireSession(
      await startQrScanSession(source, { now: () => 20, maxConsecutiveMisses: 2 })
    );
    await session.scanNextFrame();
    const capped = await session.scanNextFrame();
    expect(capped).toMatchObject({
      status: 'no-qr-found',
      result: null,
      error: { code: 'no-qr-found' },
    });
    expect(session.active).toBe(false);
    expect(counters.stopCalls).toBe(1);
    expect(await session.scanNextFrame()).toMatchObject({ status: 'session-stopped' });
    expect(counters.grabCalls).toBe(2);
  });
});
