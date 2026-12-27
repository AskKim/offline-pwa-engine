/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * PART 1 — FOR HUMANS: Tests that the shared warning recorder and feature message board work as promised.
 * PART 2 — FOR AI / DEVELOPERS:
 *
 * Unit tests for `@engine/primitives/diagnosticSink` and `@engine/primitives/engineEventBus`.
 */

import { describe, expect, it, vi } from 'vitest';
import {
  NOOP_DIAGNOSTIC_SINK,
  createBufferedDiagnosticSink,
  createEngineEventBus,
} from '../primitives';

interface TestEvents extends Record<string, unknown> {
  'sync:completed': { count: number };
  'cache:cleared': undefined;
}

describe('diagnosticSink', () => {
  it('NOOP_DIAGNOSTIC_SINK accepts diagnostic events and discards them with an undefined return', () => {
    const result = NOOP_DIAGNOSTIC_SINK.log({
      level: 'info',
      category: 'boot',
      message: 'ready',
    });
    expect(result).toBeUndefined();
    expect(NOOP_DIAGNOSTIC_SINK.log).toBeTypeOf('function');
  });

  it('createBufferedDiagnosticSink bounds entries by evicting oldest and clears on clear()', () => {
    const buffered = createBufferedDiagnosticSink(2);

    buffered.sink.log({ level: 'info', category: 'a', message: 'first' });
    buffered.sink.log({ level: 'warn', category: 'b', message: 'second' });
    buffered.sink.log({
      level: 'error',
      category: 'c',
      message: 'third',
      timestampUtc: '2026-12-20T00:00:00.000Z',
      context: { code: 500 },
    });

    const snapshot = buffered.entries();
    expect(snapshot).toHaveLength(2);
    expect(snapshot.map((entry) => entry.message)).toEqual(['second', 'third']);
    expect(snapshot[1]?.context).toEqual({ code: 500 });

    buffered.clear();
    expect(buffered.entries()).toEqual([]);
  });
});

describe('createEngineEventBus', () => {
  it('delivers emitted payloads to subscribed listeners and stops after unsubscribe', () => {
    const bus = createEngineEventBus<TestEvents>();
    const received: number[] = [];

    const unsubscribe = bus.on('sync:completed', (payload) => {
      received.push(payload.count);
    });

    bus.emit('sync:completed', { count: 3 });
    unsubscribe();
    bus.emit('sync:completed', { count: 7 });

    expect(received).toEqual([3]);
  });

  it('snapshots listeners before emit so self-unsubscribing does not skip subsequent listeners', () => {
    const bus = createEngineEventBus<TestEvents>();
    const calls: string[] = [];

    let unsubFirst: (() => void) | undefined;
    unsubFirst = bus.on('sync:completed', () => {
      calls.push('first');
      unsubFirst?.();
    });
    bus.on('sync:completed', () => {
      calls.push('second');
    });

    bus.emit('sync:completed', { count: 1 });
    bus.emit('sync:completed', { count: 2 });

    expect(calls).toEqual(['first', 'second', 'second']);
  });

  it('fires once() listeners at most once and respects early unsubscribe', () => {
    const bus = createEngineEventBus<TestEvents>();
    const listener = vi.fn();
    const cancelledListener = vi.fn();

    bus.once('sync:completed', listener);
    const cancel = bus.once('sync:completed', cancelledListener);
    cancel();

    bus.emit('sync:completed', { count: 1 });
    bus.emit('sync:completed', { count: 2 });

    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledWith({ count: 1 });
    expect(cancelledListener).not.toHaveBeenCalled();
  });

  it('isolates throwing listeners and forwards errors to IDiagnosticSink', () => {
    const buffered = createBufferedDiagnosticSink(10);
    const bus = createEngineEventBus<TestEvents>(buffered.sink);
    const healthyListener = vi.fn();

    bus.on('sync:completed', () => {
      throw new Error('subscriber boom');
    });
    bus.on('sync:completed', healthyListener);

    expect(() => bus.emit('sync:completed', { count: 4 })).not.toThrow();
    expect(healthyListener).toHaveBeenCalledWith({ count: 4 });

    const logs = buffered.entries();
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({
      level: 'error',
      category: 'event-bus',
      message: 'subscriber boom',
      context: { event: 'sync:completed' },
    });
  });

  it('clear() removes all registered listeners', () => {
    const bus = createEngineEventBus<TestEvents>();
    const listener = vi.fn();

    bus.on('sync:completed', listener);
    bus.once('cache:cleared', listener);
    bus.clear();

    bus.emit('sync:completed', { count: 9 });
    bus.emit('cache:cleared', undefined);

    expect(listener).not.toHaveBeenCalled();
  });
});
