/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * PART 1 — FOR HUMANS: A shared place for engine helpers to record warnings and errors without needing a screen or console.
 * PART 2 — FOR AI / DEVELOPERS:
 *
 * Content-Agnostic Diagnostic Sink Surface (`@engine/primitives/diagnosticSink.ts`).
 *
 * V4 pre-split prep (Part 2/5): provides a zero-DOM, zero-domain structured
 * telemetry/warning contract (`IDiagnosticSink`) plus a no-op sink and a
 * bounded in-memory ring-buffer sink for deterministic tests and headless runs.
 */

export type DiagnosticLevel = 'info' | 'warn' | 'error';

export interface DiagnosticEvent {
  readonly level: DiagnosticLevel;
  readonly category: string;
  readonly message: string;
  readonly timestampUtc?: string;
  readonly context?: Readonly<Record<string, unknown>>;
}

export interface IDiagnosticSink {
  log(event: DiagnosticEvent): void;
}

export const NOOP_DIAGNOSTIC_SINK: IDiagnosticSink = {
  log(): void {
    // Intentionally discards diagnostic events when telemetry is disabled.
  },
};

export interface BufferedDiagnosticSink {
  readonly sink: IDiagnosticSink;
  entries(): readonly DiagnosticEvent[];
  clear(): void;
}

export function createBufferedDiagnosticSink(maxEntries = 100): BufferedDiagnosticSink {
  const limit = Number.isFinite(maxEntries) ? Math.max(1, Math.floor(maxEntries)) : 100;
  const buffer: DiagnosticEvent[] = [];

  return {
    sink: {
      log(event: DiagnosticEvent): void {
        if (buffer.length >= limit) {
          buffer.shift();
        }
        buffer.push(event);
      },
    },
    entries(): readonly DiagnosticEvent[] {
      return buffer.slice();
    },
    clear(): void {
      buffer.length = 0;
    },
  };
}
