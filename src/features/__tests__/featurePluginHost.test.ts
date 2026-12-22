/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { describe, expect, it, vi } from 'vitest';
import type { PlatformCapabilities } from '@engine/bridge/platformBridge.interface';
import { createBufferedDiagnosticSink } from '@engine/primitives';
import type { FeatureLifecycleContext, IFeatureModule } from '../featureModule.interface';
import { createFeaturePluginHost } from '../featurePluginHost';

function makeCapabilities(overrides: Partial<PlatformCapabilities> = {}): PlatformCapabilities {
  return {
    shell: 'web-browser',
    hasNativeBridge: false,
    hasPersistentStorage: true,
    requiresIosStorageBridge: false,
    supportsOpfs: true,
    supportsIndexedDb: true,
    supportsWebSqlite: true,
    supportsWebWorkers: true,
    canPrintDirect: true,
    canShareBinary: false,
    canAccessFileSystem: true,
    hasHardwareBackNavigation: false,
    hasNfc: false,
    ...overrides,
  };
}

function makeModule(
  id: string,
  requiredCapabilities?: string[],
  spies?: {
    initialize?: (context: FeatureLifecycleContext) => Promise<void>;
    dispose?: () => Promise<void>;
  }
): IFeatureModule {
  const initialize = spies?.initialize ?? vi.fn(async () => {});
  const dispose = spies?.dispose ?? vi.fn(async () => {});
  return {
    metadata: {
      id,
      name: `Feature ${id}`,
      version: '1.0.0',
      description: `Test feature ${id}`,
      requiredCapabilities,
    },
    initialize,
    dispose,
  };
}

describe('createFeaturePluginHost', () => {
  it('registers modules, gates on capabilities, and logs unsupported plugins without throwing', async () => {
    const diagnostics = createBufferedDiagnosticSink();
    const host = createFeaturePluginHost({
      bridge: {
        detectCapabilities: async () => makeCapabilities({ hasNfc: false, supportsOpfs: true }),
      },
      diagnostics: diagnostics.sink,
      configByFeatureId: {
        'opfs-vault': { maxMb: 32 },
      },
    });

    const receivedContexts: FeatureLifecycleContext[] = [];
    const opfsInit = vi.fn(async (context: FeatureLifecycleContext) => {
      receivedContexts.push(context);
    });
    const nfcInit = vi.fn(async () => {});
    const opfsModule = makeModule('opfs-vault', ['supportsOpfs'], { initialize: opfsInit });
    const nfcModule = makeModule('nfc-scanner', ['hasNfc'], { initialize: nfcInit });

    host.register(opfsModule);
    host.register(nfcModule);

    expect(host.listRegistered().map((m) => m.id)).toEqual(['opfs-vault', 'nfc-scanner']);

    await host.initializeAll();

    expect(host.isEnabled('opfs-vault')).toBe(true);
    expect(host.isEnabled('nfc-scanner')).toBe(false);
    expect(opfsInit).toHaveBeenCalledTimes(1);
    expect(receivedContexts[0]).toMatchObject({ config: { maxMb: 32 } });
    expect(nfcInit).not.toHaveBeenCalled();

    const warnings = diagnostics.entries().filter((e) => e.level === 'warn');
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.message).toContain('nfc-scanner');
    expect(warnings[0]?.message).toContain('hasNfc');
  });

  it('rejects double registration of the same feature id', () => {
    const host = createFeaturePluginHost({
      bridge: { detectCapabilities: async () => makeCapabilities() },
    });

    host.register(makeModule('backup-vault'));
    expect(() => host.register(makeModule('backup-vault'))).toThrow(/already registered/i);
  });

  it('disposes enabled modules cleanly on disposeAll and unregister', async () => {
    const host = createFeaturePluginHost({
      bridge: { detectCapabilities: async () => makeCapabilities() },
    });

    const disposeA = vi.fn(async () => {});
    const disposeB = vi.fn(async () => {});
    const modA = makeModule('mod-a', undefined, { dispose: disposeA });
    const modB = makeModule('mod-b', undefined, { dispose: disposeB });

    host.register(modA);
    host.register(modB);
    await host.initializeAll();

    expect(host.isEnabled('mod-a')).toBe(true);
    expect(host.isEnabled('mod-b')).toBe(true);

    expect(await host.unregister('mod-a')).toBe(true);
    expect(await host.unregister('mod-a')).toBe(false);
    expect(disposeA).toHaveBeenCalledTimes(1);
    expect(host.isEnabled('mod-a')).toBe(false);
    expect(host.listRegistered().map((m) => m.id)).toEqual(['mod-b']);

    await host.disposeAll();
    expect(disposeB).toHaveBeenCalledTimes(1);
    expect(host.isEnabled('mod-b')).toBe(false);
  });

  it('isolates initialize/dispose errors, respects AbortSignal, and trims lookup ids', async () => {
    const diagnostics = createBufferedDiagnosticSink();
    const host = createFeaturePluginHost({
      bridge: { detectCapabilities: async () => makeCapabilities() },
      diagnostics: diagnostics.sink,
    });

    const failingInit = vi.fn(async () => {
      throw new Error('boom-init');
    });
    const healthyInit = vi.fn(async () => {});
    const failingDispose = vi.fn(async () => {
      throw new Error('boom-dispose');
    });
    const healthyDispose = vi.fn(async () => {});

    host.register(makeModule(' broken ', undefined, { initialize: failingInit }));
    host.register(makeModule('healthy-a', undefined, { initialize: healthyInit, dispose: failingDispose }));
    host.register(makeModule('healthy-b', undefined, { dispose: healthyDispose }));

    await host.initializeAll();

    expect(host.isEnabled('broken')).toBe(false);
    expect(host.isEnabled(' healthy-a ')).toBe(true);
    expect(host.isEnabled('healthy-b')).toBe(true);

    await host.disposeAll();
    expect(failingDispose).toHaveBeenCalledTimes(1);
    expect(healthyDispose).toHaveBeenCalledTimes(1);
    expect(host.isEnabled('healthy-a')).toBe(false);
    expect(host.isEnabled('healthy-b')).toBe(false);

    const errors = diagnostics.entries().filter((e) => e.level === 'error');
    expect(errors.some((e) => e.message.includes('boom-init'))).toBe(true);
    expect(errors.some((e) => e.message.includes('boom-dispose'))).toBe(true);

    const controller = new AbortController();
    controller.abort();
    await host.initializeAll(controller.signal);
    expect(host.isEnabled('healthy-a')).toBe(false);

    expect(await host.unregister(' broken ')).toBe(true);
  });
});
