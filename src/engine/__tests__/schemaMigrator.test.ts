/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * PART 1 — FOR HUMANS: Tests that the safe schema upgrade runner snapshots first, runs steps in order, stops on broken chains, and rolls back on failure.
 * PART 2 — FOR AI / DEVELOPERS:
 *
 * Unit tests for `@engine/storage/schemaMigrator.interface`.
 */

import { describe, expect, it, vi } from 'vitest';
import { createBufferedDiagnosticSink } from '../primitives';
import {
  type ISchemaMigrator,
  runSafeSchemaMigration,
} from '../storage/schemaMigrator.interface';

interface FakeContext {
  readonly log: string[];
}

describe('runSafeSchemaMigration', () => {
  it('returns up-to-date without calling snapshot or steps when versions match', async () => {
    const writeSafetySnapshot = vi.fn(async () => {});
    const migrate = vi.fn();
    const migrator: ISchemaMigrator<FakeContext> = {
      currentVersion: 6,
      steps: [{ fromVersion: 5, toVersion: 6, description: 'v5 to v6', migrate }],
      writeSafetySnapshot,
    };

    const result = await runSafeSchemaMigration(6, migrator, { log: [] });

    expect(result).toEqual({
      status: 'up-to-date',
      fromVersion: 6,
      toVersion: 6,
      appliedSteps: 0,
    });
    expect(writeSafetySnapshot).not.toHaveBeenCalled();
    expect(migrate).not.toHaveBeenCalled();
  });

  it('returns newer-build-required when storedVersion exceeds currentVersion', async () => {
    const writeSafetySnapshot = vi.fn(async () => {});
    const migrator: ISchemaMigrator<FakeContext> = {
      currentVersion: 5,
      steps: [],
      writeSafetySnapshot,
    };

    const result = await runSafeSchemaMigration(7, migrator, { log: [] });

    expect(result).toEqual({
      status: 'newer-build-required',
      fromVersion: 7,
      toVersion: 5,
      appliedSteps: 0,
    });
    expect(writeSafetySnapshot).not.toHaveBeenCalled();
  });

  it('returns too-old-for-direct-upgrade when storedVersion is below minDirectUpgradeVersion', async () => {
    const writeSafetySnapshot = vi.fn(async () => {});
    const migrator: ISchemaMigrator<FakeContext> = {
      currentVersion: 6,
      minDirectUpgradeVersion: 4,
      steps: [],
      writeSafetySnapshot,
    };

    const result = await runSafeSchemaMigration(3, migrator, { log: [] });

    expect(result).toEqual({
      status: 'too-old-for-direct-upgrade',
      fromVersion: 3,
      toVersion: 6,
      appliedSteps: 0,
    });
    expect(writeSafetySnapshot).not.toHaveBeenCalled();
  });

  it('runs writeSafetySnapshot before sequential multi-step migrations (v4 -> v5 -> v6)', async () => {
    const events: string[] = [];
    const context: FakeContext = { log: events };
    const migrator: ISchemaMigrator<FakeContext> = {
      currentVersion: 6,
      minDirectUpgradeVersion: 4,
      writeSafetySnapshot: async (fromVersion) => {
        events.push(`snapshot:${fromVersion}`);
      },
      steps: [
        {
          fromVersion: 5,
          toVersion: 6,
          description: 'v5 -> v6',
          migrate: (ctx) => {
            ctx.log.push('step:5->6');
          },
        },
        {
          fromVersion: 4,
          toVersion: 5,
          description: 'v4 -> v5',
          migrate: async (ctx) => {
            ctx.log.push('step:4->5');
          },
        },
      ],
    };

    const result = await runSafeSchemaMigration(4, migrator, context);

    expect(result).toEqual({
      status: 'migrated',
      fromVersion: 4,
      toVersion: 6,
      appliedSteps: 2,
    });
    expect(events).toEqual(['snapshot:4', 'step:4->5', 'step:5->6']);
  });

  it('triggers rollback and logs to IDiagnosticSink when a step fails', async () => {
    const buffered = createBufferedDiagnosticSink(10);
    const rollback = vi.fn(async () => {});
    const migrator: ISchemaMigrator<FakeContext> = {
      currentVersion: 6,
      writeSafetySnapshot: async () => {},
      rollback,
      steps: [
        {
          fromVersion: 4,
          toVersion: 5,
          description: 'v4 -> v5',
          migrate: (ctx) => {
            ctx.log.push('ok');
          },
        },
        {
          fromVersion: 5,
          toVersion: 6,
          description: 'v5 -> v6',
          migrate: () => {
            throw new Error('disk full during v6');
          },
        },
      ],
    };

    const result = await runSafeSchemaMigration(4, migrator, { log: [] }, buffered.sink);

    expect(result).toEqual({
      status: 'failed',
      fromVersion: 4,
      toVersion: 6,
      appliedSteps: 1,
      error: 'disk full during v6',
    });
    expect(rollback).toHaveBeenCalledTimes(1);
    expect(rollback).toHaveBeenCalledWith(4, expect.any(Error));
    expect(buffered.entries()).toHaveLength(1);
    expect(buffered.entries()[0]).toMatchObject({
      level: 'error',
      category: 'schema-migration',
      message: 'disk full during v6',
      context: { fromVersion: 4, toVersion: 6, appliedSteps: 1 },
    });
  });

  it('fails before snapshot or mutation when the step chain has a gap', async () => {
    const buffered = createBufferedDiagnosticSink(10);
    const writeSafetySnapshot = vi.fn(async () => {});
    const migrate = vi.fn();
    const migrator: ISchemaMigrator<FakeContext> = {
      currentVersion: 6,
      writeSafetySnapshot,
      steps: [
        {
          fromVersion: 4,
          toVersion: 5,
          description: 'v4 -> v5',
          migrate,
        },
        // Missing 5 -> 6; only 6 -> 7 is out of range, or 4 -> 5 stops at 5.
      ],
    };

    const result = await runSafeSchemaMigration(4, migrator, { log: [] }, buffered.sink);

    expect(result.status).toBe('failed');
    expect(result.appliedSteps).toBe(0);
    expect(result.error).toContain('Incomplete migration chain');
    expect(writeSafetySnapshot).not.toHaveBeenCalled();
    expect(migrate).not.toHaveBeenCalled();
    expect(buffered.entries()).toHaveLength(1);
  });

  it('fails before snapshot or mutation when a middle step is missing in the chain', async () => {
    const writeSafetySnapshot = vi.fn(async () => {});
    const migrate = vi.fn();
    const migrator: ISchemaMigrator<FakeContext> = {
      currentVersion: 7,
      writeSafetySnapshot,
      steps: [
        { fromVersion: 4, toVersion: 5, description: 'v4 -> v5', migrate },
        { fromVersion: 6, toVersion: 7, description: 'v6 -> v7', migrate },
      ],
    };

    const result = await runSafeSchemaMigration(4, migrator, { log: [] });

    expect(result.status).toBe('failed');
    expect(result.appliedSteps).toBe(0);
    expect(result.error).toContain('Broken migration chain');
    expect(writeSafetySnapshot).not.toHaveBeenCalled();
    expect(migrate).not.toHaveBeenCalled();
  });
});
