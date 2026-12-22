/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * PART 1 — FOR HUMANS: A lightweight message board so separate features can react to events without being wired directly together.
 * PART 2 — FOR AI / DEVELOPERS:
 *
 * Content-Agnostic Typed Event Bus (`@engine/primitives/engineEventBus.ts`).
 *
 * V4 pre-split prep (Part 2/5): fulfills the typed pub/sub bus promised by
 * `src/features/featureModule.interface.ts`. Zero DOM globals, zero domain
 * terms, snapshot-safe emission, and per-listener exception isolation.
 */

import type { IDiagnosticSink } from './diagnosticSink';

export type EngineEventMap = Record<string, unknown>;

export type EngineEventListener<TPayload> = (payload: TPayload) => void;

export interface IEngineEventBus<TEvents extends EngineEventMap = EngineEventMap> {
  on<K extends keyof TEvents>(event: K, listener: EngineEventListener<TEvents[K]>): () => void;
  once<K extends keyof TEvents>(event: K, listener: EngineEventListener<TEvents[K]>): () => void;
  emit<K extends keyof TEvents>(event: K, payload: TEvents[K]): void;
  clear(): void;
}

export function createEngineEventBus<TEvents extends EngineEventMap = EngineEventMap>(
  sink?: IDiagnosticSink
): IEngineEventBus<TEvents> {
  const listenersByEvent = new Map<keyof TEvents, Set<(payload: unknown) => void>>();

  const on = <K extends keyof TEvents>(
    event: K,
    listener: EngineEventListener<TEvents[K]>
  ): (() => void) => {
    let bucket = listenersByEvent.get(event);
    if (!bucket) {
      bucket = new Set<(payload: unknown) => void>();
      listenersByEvent.set(event, bucket);
    }
    const wrapped = (payload: unknown): void => {
      listener(payload as TEvents[K]);
    };
    bucket.add(wrapped);

    return (): void => {
      const current = listenersByEvent.get(event);
      if (!current) return;
      current.delete(wrapped);
      if (current.size === 0) {
        listenersByEvent.delete(event);
      }
    };
  };

  const once = <K extends keyof TEvents>(
    event: K,
    listener: EngineEventListener<TEvents[K]>
  ): (() => void) => {
    let active = true;
    const unsubscribe = on(event, (payload) => {
      if (!active) return;
      active = false;
      unsubscribe();
      listener(payload);
    });
    return unsubscribe;
  };

  const emit = <K extends keyof TEvents>(event: K, payload: TEvents[K]): void => {
    const bucket = listenersByEvent.get(event);
    if (!bucket || bucket.size === 0) return;

    // Snapshot before iterating so unsubscribing inside a listener never skips the next listener.
    const snapshot = Array.from(bucket);
    for (const listener of snapshot) {
      try {
        listener(payload);
      } catch (error) {
        // Isolate subscriber exceptions so one broken listener cannot break other subscribers.
        sink?.log({
          level: 'error',
          category: 'event-bus',
          message: error instanceof Error ? error.message : String(error),
          timestampUtc: new Date().toISOString(),
          context: {
            event: String(event),
          },
        });
      }
    }
  };

  const clear = (): void => {
    listenersByEvent.clear();
  };

  return { on, once, emit, clear };
}
