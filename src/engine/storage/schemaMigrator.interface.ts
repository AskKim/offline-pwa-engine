/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * PART 1 — FOR HUMANS: A safe upgrade runner for stored data that takes a safety snapshot first, checks every version step in order, and rolls back if anything fails.
 * PART 2 — FOR AI / DEVELOPERS:
 *
 * Content-Agnostic Schema Migrator Contract & Safe Migration Runner
 * (`@engine/storage/schemaMigrator.interface.ts`).
 *
 * V4 pre-split prep (Part 3/5): lets engine adopters plug in domain SQLite or
 * key-value schema migrations behind one safety-snapshot, chain-validation,
 * and rollback boundary. Zero DOM globals, zero domain terms.
 */

import type { IDiagnosticSink } from '../primitives/diagnosticSink';

export interface SchemaMigrationStep<TContext = unknown> {
  readonly fromVersion: number;
  readonly toVersion: number;
  readonly description: string;
  migrate(context: TContext): Promise<void> | void;
}

export interface ISchemaMigrator<TContext = unknown> {
  readonly currentVersion: number;
  readonly minDirectUpgradeVersion?: number;
  readonly steps: readonly SchemaMigrationStep<TContext>[];
  writeSafetySnapshot?(fromVersion: number): Promise<void>;
  rollback?(fromVersion: number, error: unknown): Promise<void>;
}

export type SchemaMigrationStatus =
  | 'up-to-date'
  | 'migrated'
  | 'newer-build-required'
  | 'too-old-for-direct-upgrade'
  | 'failed';

export interface SchemaMigrationResult {
  readonly status: SchemaMigrationStatus;
  readonly fromVersion: number;
  readonly toVersion: number;
  readonly appliedSteps: number;
  readonly error?: string;
}

function formatErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function resolveMigrationChain<TContext>(
  storedVersion: number,
  targetVersion: number,
  steps: readonly SchemaMigrationStep<TContext>[]
):
  | { readonly ok: true; readonly chain: readonly SchemaMigrationStep<TContext>[] }
  | { readonly ok: false; readonly reason: string } {
  const candidates = steps
    .filter((step) => step.fromVersion >= storedVersion && step.toVersion <= targetVersion)
    .sort((a, b) => a.fromVersion - b.fromVersion || a.toVersion - b.toVersion);

  const chain: SchemaMigrationStep<TContext>[] = [];
  let cursor = storedVersion;

  for (const step of candidates) {
    if (step.toVersion <= step.fromVersion) {
      return {
        ok: false,
        reason: `Invalid migration step ${step.fromVersion} -> ${step.toVersion}: toVersion must exceed fromVersion.`,
      };
    }
    if (step.fromVersion < cursor) {
      return {
        ok: false,
        reason: `Overlapping or duplicate migration step at version ${step.fromVersion}.`,
      };
    }
    if (step.fromVersion > cursor) {
      return {
        ok: false,
        reason: `Broken migration chain: missing step from version ${cursor} to ${step.fromVersion}.`,
      };
    }
    chain.push(step);
    cursor = step.toVersion;
  }

  if (cursor !== targetVersion) {
    return {
      ok: false,
      reason: `Incomplete migration chain: reached version ${cursor}, expected ${targetVersion}.`,
    };
  }

  return { ok: true, chain };
}

export async function runSafeSchemaMigration<TContext>(
  storedVersion: number,
  migrator: ISchemaMigrator<TContext>,
  context: TContext,
  sink?: IDiagnosticSink
): Promise<SchemaMigrationResult> {
  const targetVersion = migrator.currentVersion;

  if (!Number.isFinite(storedVersion) || !Number.isFinite(targetVersion)) {
    const error = 'Schema versions must be finite numbers.';
    sink?.log({
      level: 'error',
      category: 'schema-migration',
      message: error,
      timestampUtc: new Date().toISOString(),
      context: { storedVersion, targetVersion },
    });
    return {
      status: 'failed',
      fromVersion: storedVersion,
      toVersion: targetVersion,
      appliedSteps: 0,
      error,
    };
  }

  if (storedVersion === targetVersion) {
    return {
      status: 'up-to-date',
      fromVersion: storedVersion,
      toVersion: targetVersion,
      appliedSteps: 0,
    };
  }

  if (storedVersion > targetVersion) {
    return {
      status: 'newer-build-required',
      fromVersion: storedVersion,
      toVersion: targetVersion,
      appliedSteps: 0,
    };
  }

  if (
    migrator.minDirectUpgradeVersion !== undefined &&
    storedVersion < migrator.minDirectUpgradeVersion
  ) {
    return {
      status: 'too-old-for-direct-upgrade',
      fromVersion: storedVersion,
      toVersion: targetVersion,
      appliedSteps: 0,
    };
  }

  const resolved = resolveMigrationChain(storedVersion, targetVersion, migrator.steps);
  if (!resolved.ok) {
    sink?.log({
      level: 'error',
      category: 'schema-migration',
      message: resolved.reason,
      timestampUtc: new Date().toISOString(),
      context: { fromVersion: storedVersion, toVersion: targetVersion },
    });
    return {
      status: 'failed',
      fromVersion: storedVersion,
      toVersion: targetVersion,
      appliedSteps: 0,
      error: resolved.reason,
    };
  }

  let appliedSteps = 0;
  try {
    await migrator.writeSafetySnapshot?.(storedVersion);
    for (const step of resolved.chain) {
      await step.migrate(context);
      appliedSteps += 1;
    }
    return {
      status: 'migrated',
      fromVersion: storedVersion,
      toVersion: targetVersion,
      appliedSteps,
    };
  } catch (error) {
    const message = formatErrorMessage(error);
    sink?.log({
      level: 'error',
      category: 'schema-migration',
      message,
      timestampUtc: new Date().toISOString(),
      context: {
        fromVersion: storedVersion,
        toVersion: targetVersion,
        appliedSteps,
      },
    });
    if (migrator.rollback) {
      try {
        await migrator.rollback(storedVersion, error);
      } catch (rollbackError) {
        // Record rollback failure without masking the primary migration error returned below.
        sink?.log({
          level: 'error',
          category: 'schema-migration',
          message: `Rollback failed: ${formatErrorMessage(rollbackError)}`,
          timestampUtc: new Date().toISOString(),
          context: {
            fromVersion: storedVersion,
            toVersion: targetVersion,
            appliedSteps,
          },
        });
      }
    }
    // Return structured failure result instead of throwing so callers can handle recovery uniformly.
    return {
      status: 'failed',
      fromVersion: storedVersion,
      toVersion: targetVersion,
      appliedSteps,
      error: message,
    };
  }
}
