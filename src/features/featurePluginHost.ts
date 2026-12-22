/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * PART 1 — FOR HUMANS: A central registry that turns optional features on only when the device supports them, and shuts them down cleanly.
 * PART 2 — FOR AI / DEVELOPERS:
 *
 * Engine Feature Plugin Host (`@features/featurePluginHost.ts`).
 *
 * Manages registration, capability-gated initialization (via `IPlatformBridge.detectCapabilities()`),
 * and lifecycle teardown for `IFeatureModule` plugins.
 */

import type { IPlatformBridge, PlatformCapabilities } from '@engine/bridge/platformBridge.interface';
import {
  NOOP_DIAGNOSTIC_SINK,
  type IDiagnosticSink,
  type IEngineEventBus,
} from '@engine/primitives';
import type {
  FeatureLifecycleContext,
  FeatureMetadata,
  IFeatureModule,
} from './featureModule.interface';

export interface FeaturePluginHostOptions {
  readonly bridge: Pick<IPlatformBridge, 'detectCapabilities'>;
  readonly eventBus?: IEngineEventBus;
  readonly diagnostics?: IDiagnosticSink;
  readonly configByFeatureId?: Readonly<Record<string, Record<string, unknown>>>;
}

export interface IFeaturePluginHost {
  register(module: IFeatureModule): void;
  unregister(id: string): Promise<boolean>;
  initializeAll(signal?: AbortSignal): Promise<void>;
  disposeAll(): Promise<void>;
  listRegistered(): readonly FeatureMetadata[];
  isEnabled(id: string): boolean;
}

function hasCapability(capabilities: PlatformCapabilities, capability: string): boolean {
  if (!(capability in capabilities)) {
    return false;
  }
  return capabilities[capability as keyof PlatformCapabilities] === true;
}

export function createFeaturePluginHost(options: FeaturePluginHostOptions): IFeaturePluginHost {
  const diagnostics = options.diagnostics ?? NOOP_DIAGNOSTIC_SINK;
  const modules = new Map<string, IFeatureModule>();
  const enabledIds = new Set<string>();

  return {
    register(module: IFeatureModule): void {
      const id = module.metadata.id.trim();
      if (!id) {
        throw new Error('Cannot register a feature module without a non-empty metadata.id.');
      }
      if (modules.has(id)) {
        throw new Error(`Feature module "${id}" is already registered.`);
      }
      modules.set(id, module);
    },

    async unregister(id: string): Promise<boolean> {
      const key = id.trim();
      const existing = modules.get(key);
      if (!existing) {
        return false;
      }
      try {
        if (enabledIds.has(key)) {
          enabledIds.delete(key);
          await existing.dispose?.();
        }
      } finally {
        modules.delete(key);
      }
      return true;
    },

    async initializeAll(signal?: AbortSignal): Promise<void> {
      const capabilities = await options.bridge.detectCapabilities();
      for (const [id, module] of modules.entries()) {
        if (signal?.aborted) {
          break;
        }
        if (enabledIds.has(id)) {
          continue;
        }
        const required = module.metadata.requiredCapabilities ?? [];
        const missing = required.filter((cap) => !hasCapability(capabilities, cap));
        if (missing.length > 0) {
          diagnostics.log({
            level: 'warn',
            category: 'feature-plugin-host',
            message: `Skipping feature "${id}" due to missing capabilities: ${missing.join(', ')}`,
            context: {
              featureId: id,
              missingCapabilities: missing,
            },
          });
          continue;
        }

        const context: FeatureLifecycleContext = {
          config: options.configByFeatureId?.[id],
          signal,
          diagnostics,
          eventBus: options.eventBus,
        };
        try {
          await module.initialize(context);
          enabledIds.add(id);
        } catch (error) {
          diagnostics.log({
            level: 'error',
            category: 'feature-plugin-host',
            message: `Failed to initialize feature "${id}": ${
              error instanceof Error ? error.message : String(error)
            }`,
            context: {
              featureId: id,
            },
          });
        }
      }
    },

    async disposeAll(): Promise<void> {
      const registeredEntries = Array.from(modules.entries()).reverse();
      for (const [id, module] of registeredEntries) {
        if (!enabledIds.has(id)) {
          continue;
        }
        enabledIds.delete(id);
        try {
          await module.dispose?.();
        } catch (error) {
          diagnostics.log({
            level: 'error',
            category: 'feature-plugin-host',
            message: `Failed to dispose feature "${id}": ${
              error instanceof Error ? error.message : String(error)
            }`,
            context: {
              featureId: id,
            },
          });
        }
      }
    },

    listRegistered(): readonly FeatureMetadata[] {
      return Array.from(modules.values(), (mod) => mod.metadata);
    },

    isEnabled(id: string): boolean {
      return enabledIds.has(id.trim());
    },
  };
}
