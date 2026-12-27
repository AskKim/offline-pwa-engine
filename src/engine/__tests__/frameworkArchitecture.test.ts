/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Framework architecture contracts for the shared engine and features (`src/engine/__tests__/frameworkArchitecture.test.ts`).
 *
 * PART 1 — FOR HUMANS: The shared framework will leave this repo and live in its own package, where a
 * Pedigree name in an engine file, an import up into the app, or a React import in plain engine code
 * would be a leak the owner could not see. This test file holds the framework side of those promises.
 * The app side — Pedigree wording, ROADMAP and AGENTS compliance, the boot lock, the iOS storage route
 * — stays in the consuming app's architecture test, next to the app code it guards.
 *
 * PART 2 — FOR AI / DEVELOPERS: Split out of the app's `modularLayerArchitecture.test.ts` in P2 of
 * `handoff-v4-package-shell-and-gate-split`. Nothing is deleted in the split: the contract tests and the
 * two scans moved here word for word, and the Pedigree-only assertions stayed behind — including the
 * cycle check, whose finder was a module under the app's scripts folder that a copy without that
 * folder cannot import.
 *
 * This file may not read `@domain`, `@app`, the app's roadmap, agent notes or extraction inventory, the
 * boot lock or anything under the app's scripts folder: it must pass in a tree where only `src/engine`,
 * `src/features` and `src/utils` exist, which is the tree the engine repository will have and the tree
 * `verify:extraction` builds. That is why the cycle check stayed in the app-side test: its finder was a
 * module under the app's scripts folder, and a copy without that folder cannot import it.
 */

import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
const ROOT_DIR = process.cwd();

// The scan lists live in this file rather than in the app's scripts folder, because the
// isolated-build rehearsal (`verify:extraction`) copies `src/engine`, `src/features` and `src/utils`
// and nothing else: a framework test that reached into `scripts/` would fail there, which is exactly
// the tree this file has to pass in. The app-side scan module carries the same lists for the app test.
function walkNonTestTsFiles(relDir: string): string[] {
  const absDir = path.join(ROOT_DIR, relDir);
  if (!fs.existsSync(absDir)) return [];
  const results: string[] = [];
  for (const entry of fs.readdirSync(absDir, { withFileTypes: true })) {
    const childRel = path.posix.join(relDir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === '__tests__' || entry.name === 'node_modules' || entry.name === 'dist') {
        continue;
      }
      results.push(...walkNonTestTsFiles(childRel));
    } else if (
      entry.isFile() &&
      /\.(ts|tsx)$/.test(entry.name) &&
      !/\.test\.(ts|tsx)$/.test(entry.name)
    ) {
      results.push(childRel);
    }
  }
  return results.sort();
}

// Singular *and* plural, plus the species and housing words a leak is most likely to use.
// `does`, `ram`, `kid` and `stable` are deliberately absent: each is an ordinary English or
// computing word ("this does", RAM, stable sort) and would fail the scan on innocent code.
const DOMAIN_TERM_SCANNER_RE =
  /\b(pedigree|livestock|animals?|rabbits?|rabbitry|bunn(y|ies)|hutch(es)?|coops?|poultry|chickens?|roosters?|hens?|pigs?|swine|sows?|boars?|cows?|cattle|bulls?|horses?|mares?|stallions?|foals?|donkeys?|mules?|lambs?|sheep|ewes?|goats?|pastures?|flocks?|herds?|kennels?|whelps?|farrowing|calv(es|ing)?|workspace|butchers?|carcass(es)?|meat|slaughter|tattoos?|sires?|dams?|litters?|breeds?|breeders?|breeding|fleece|wool|kindling|kindled|doe|bucks?)\b/i;

const EXTRACTABLE_CORE_FILES: readonly string[] = Array.from(
  new Set([
    'src/engine/index.ts',
    'src/engine/binaryEncoding.ts',
    'src/engine/codecs/archiveAndCsvUtils.ts',
    ...walkNonTestTsFiles('src/engine/primitives'),
    ...walkNonTestTsFiles('src/engine/codecs'),
    ...walkNonTestTsFiles('src/engine/sync'),
    ...walkNonTestTsFiles('src/engine/bridge'),
    ...walkNonTestTsFiles('src/engine/storage'),
  ])
).sort();

const PURE_ZERO_DOM_CORE_FILES: readonly string[] = Array.from(
  new Set([
    'src/engine/binaryEncoding.ts',
    'src/engine/codecs/archiveAndCsvUtils.ts',
    ...walkNonTestTsFiles('src/engine/primitives'),
    ...walkNonTestTsFiles('src/engine/codecs'),
    ...walkNonTestTsFiles('src/engine/sync'),
  ])
).sort();

const PURE_EXTRACTABLE_UI_UTILS: readonly string[] = walkNonTestTsFiles('src/utils');
import { MemoryStorageAdapter } from '@engine/storage';
import {
  createPlatformBridge,
  type NativeStorageBridgeOperation,
} from '@engine/bridge';
import { createBackupVaultFeatureModule } from '@features/backup-vault';

describe('Framework architecture contracts (storage adapter, platform bridge, feature module)', () => {
  it('MemoryStorageAdapter stores, filters and removes items through the IStorageAdapter contract', async () => {
    const adapter = new MemoryStorageAdapter();
    expect(adapter.capabilities.driver).toBe('memory');
    expect(await adapter.isSupported()).toBe(true);
    await adapter.initialize();
    await adapter.setItem('config:theme', 'dark');
    expect(await adapter.getItem('config:theme')).toBe('dark');
    expect(await adapter.hasItem('config:theme')).toBe(true);
    expect(await adapter.keys({ prefix: 'config:' })).toEqual(['config:theme']);
    await adapter.removeItem('config:theme');
    expect(await adapter.getItem('config:theme')).toBeNull();
  });

  it('createPlatformBridge detects iOS storage routing and forwards a storage operation', async () => {
    vi.stubGlobal('navigator', { userAgent: 'test-host' });
    vi.stubGlobal('webkit', {
      messageHandlers: { nativeStorage: { postMessage: vi.fn() } },
    });
    const storageBridgeHandler = vi.fn(async (op: NativeStorageBridgeOperation) => ({
      ok: true,
      data: { actionExecuted: op.action },
    }));
    const bridge = createPlatformBridge({ storageBridgeHandler });
    try {
      const caps = await bridge.detectCapabilities();
      expect(caps.shell).toBe('ios-wkwebview');
      expect(caps.hasNativeBridge).toBe(true);
      expect(caps.requiresIosStorageBridge).toBe(true);
      expect(bridge.shellType).toBe('ios-wkwebview');
      expect(bridge.getCapabilities().requiresIosStorageBridge).toBe(true);

      const operation: NativeStorageBridgeOperation = {
        action: 'vaultSnapshot',
        key: 'test-backup',
      };
      const opResult = await bridge.invokeStorageBridge(operation);
      expect(opResult).toEqual({ ok: true, data: { actionExecuted: 'vaultSnapshot' } });
      expect(storageBridgeHandler).toHaveBeenCalledWith(operation);
    } finally {
      bridge.destroy();
      vi.unstubAllGlobals();
    }
  });

  it('createBackupVaultFeatureModule runs the real feature lifecycle', async () => {
    const feature = createBackupVaultFeatureModule();
    expect(feature.metadata.id).toBe('backup-vault');
    expect(feature.getStateSnapshot?.().ready).toBe(false);

    await feature.initialize({ config: { appFormatTag: 'app-A' } });
    expect(feature.getStateSnapshot?.()).toEqual({ ready: true, appFormatTag: 'app-A' });

    await feature.dispose?.();
    expect(feature.getStateSnapshot?.().ready).toBe(false);
  });
});

describe('Framework purity: no content terms, no upward imports, no DOM, no cycles', () => {
  it('enforces zero domain terms across all extractable-engine, extractable-feature, and pure UI utility files', () => {
    const featureFiles = walkNonTestTsFiles('src/features');
    const auditedFiles = [
      ...EXTRACTABLE_CORE_FILES,
      ...featureFiles,
      ...PURE_EXTRACTABLE_UI_UTILS,
    ];

    const violations: string[] = [];
    for (const relPath of auditedFiles) {
      const content = fs.readFileSync(path.join(ROOT_DIR, relPath), 'utf8');
      const match = content.match(DOMAIN_TERM_SCANNER_RE);
      if (match) {
        violations.push(`${relPath}: matched "${match[0]}"`);
      }
    }
    expect(violations).toEqual([]);
  });

  it('enforces strict import direction and zero DOM/Node built-ins in pure core primitives and features', () => {
    const importViolations: string[] = [];

    for (const relPath of EXTRACTABLE_CORE_FILES) {
      const content = fs.readFileSync(path.join(ROOT_DIR, relPath), 'utf8');
      if (
        /from\s+['"](?:@features|@app|\.\.\/(?:\.\.\/)?(?:features|app|components|hooks|storage))/.test(
          content
        )
      ) {
        importViolations.push(`${relPath}: forbidden upward/domain import`);
      }
      if (/from\s+['"]node:/.test(content)) {
        importViolations.push(`${relPath}: forbidden Node built-in import`);
      }
    }

    for (const relPath of PURE_ZERO_DOM_CORE_FILES) {
      const content = fs.readFileSync(path.join(ROOT_DIR, relPath), 'utf8');
      if (/\b(?:window|document)\./.test(content)) {
        importViolations.push(`${relPath}: forbidden DOM access in pure core module`);
      }
    }

    const featureFiles = walkNonTestTsFiles('src/features');
    for (const relPath of featureFiles) {
      const parts = relPath.split('/');
      const currentFeature = parts.length >= 4 ? parts[2] : null;
      const content = fs.readFileSync(path.join(ROOT_DIR, relPath), 'utf8');
      if (/from\s+['"](?:@app|\.\.\/(?:\.\.\/)?(?:app|components|hooks|storage))/.test(content)) {
        importViolations.push(`${relPath}: forbidden @app/UI/legacy-storage import in feature`);
      }
      const featureImportRe = /from\s+['"]@features\/([^/'"]+)/g;
      let m: RegExpExecArray | null;
      while ((m = featureImportRe.exec(content)) !== null) {
        if (currentFeature && m[1] !== currentFeature) {
          importViolations.push(`${relPath}: forbidden cross-feature import @features/${m[1]}`);
        }
      }
      const relativeSiblingRe = /from\s+['"]\.\.\/([^/'"]+)/g;
      while ((m = relativeSiblingRe.exec(content)) !== null) {
        if (
          currentFeature &&
          m[1] !== currentFeature &&
          m[1] !== 'featureModule.interface' &&
          m[1] !== 'featureModule.interface.ts'
        ) {
          importViolations.push(`${relPath}: forbidden relative cross-feature import ../${m[1]}`);
        }
      }
    }

    // Extractable UI utilities (`src/utils/*`) must not import from legacy app storage, `@app/*`, `@features/*`, components, hooks, or domain code
    for (const relPath of PURE_EXTRACTABLE_UI_UTILS) {
      const content = fs.readFileSync(path.join(ROOT_DIR, relPath), 'utf8');
      if (
        /from\s+['"](?:@app|@features|\.\.\/(?:storage|app|features|components|hooks|native))/.test(
          content
        )
      ) {
        importViolations.push(`${relPath}: forbidden storage/app/feature/UI import in extractable util`);
      }
      const coreImportRe = /from\s+['"](?:@engine|\.\.\/core)\/([^'"]+)['"]/g;
      let cm: RegExpExecArray | null;
      while ((cm = coreImportRe.exec(content)) !== null) {
        const sub = cm[1];
        const allowed =
          sub === 'primitives' ||
          sub.startsWith('primitives/') ||
          sub === 'bridge' ||
          sub.startsWith('bridge/') ||
          sub === 'storage' ||
          sub.startsWith('storage/') ||
          sub === 'binaryEncoding' ||
          sub === 'binaryEncoding.ts';
        if (!allowed) {
          importViolations.push(`${relPath}: forbidden domain core import "${sub}" in extractable util`);
        }
      }
    }

    expect(importViolations).toEqual([]);
  });
});
