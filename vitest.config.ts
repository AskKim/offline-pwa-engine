/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * PART 1 — FOR HUMANS: Runs the framework (engine, features, utils) test suites on their own,
 * without the Pedigree app layers, so the standalone framework package can be checked in isolation.
 * PART 2 — FOR AI / DEVELOPERS: Standalone Vitest config for `@askkim/offline-pwa-engine`: node +
 * jsdom projects, native v8 coverage, fake-indexeddb-aware isolation, @engine/@features/@utils aliases
 * only (no @domain/@app aliases).
 */

import fs from 'node:fs';
import { availableParallelism } from 'node:os';
import path from 'node:path';
import { configDefaults, defineConfig, type TestProjectConfiguration } from 'vitest/config';

const SKIP_DIRS = new Set(['import', 'old', 'android-wrapper', 'node_modules']);
const JSDOM_ENV_RE = /@vitest-environment\s+jsdom/;
const JSDOM_SETUP = path.resolve(import.meta.dirname, 'vitest.setup.jsdom.ts');
const NEEDS_ISOLATION_RE =
  /\bvi\.(mock|doMock|resetModules|stubGlobal|stubEnv)\s*\(|fake-indexeddb|Object\.defineProperty\(\s*(?:globalThis|window|navigator|document|URL)\b/;

function partitionTestProjects(scanRoots: string[]): TestProjectConfiguration[] {
  const rootDir = import.meta.dirname;
  const buckets = {
    nodeShared: [] as string[],
    jsdomShared: [] as string[],
    nodeIso: [] as string[],
    jsdomIso: [] as string[],
  };

  function walk(dir: string): void {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) walk(path.join(dir, entry.name));
      } else if (/\.test\.tsx?$/.test(entry.name)) {
        const fullPath = path.join(dir, entry.name);
        const relPath = path.relative(rootDir, fullPath).split(path.sep).join('/');
        const source = fs.readFileSync(fullPath, 'utf8');
        const usesJsdom = JSDOM_ENV_RE.test(source);
        const needsIsolation = NEEDS_ISOLATION_RE.test(source);
        if (usesJsdom) {
          (needsIsolation ? buckets.jsdomIso : buckets.jsdomShared).push(relPath);
        } else {
          (needsIsolation ? buckets.nodeIso : buckets.nodeShared).push(relPath);
        }
      }
    }
  }

  for (const scanRoot of scanRoots) walk(path.resolve(rootDir, scanRoot));
  for (const list of Object.values(buckets)) list.sort();

  const candidates: Array<{
    name: string;
    environment: 'node' | 'jsdom';
    isolate: boolean;
    include: string[];
  }> = [
    { name: 'node-shared', environment: 'node', isolate: false, include: buckets.nodeShared },
    { name: 'jsdom-shared', environment: 'jsdom', isolate: false, include: buckets.jsdomShared },
    { name: 'node-isolated', environment: 'node', isolate: true, include: buckets.nodeIso },
    { name: 'jsdom-isolated', environment: 'jsdom', isolate: true, include: buckets.jsdomIso },
  ];

  return candidates
    .filter((candidate) => candidate.include.length > 0)
    .map((candidate) => ({
      extends: true,
      test: {
        name: candidate.name,
        environment: candidate.environment,
        isolate: candidate.isolate,
        include: candidate.include,
        ...(candidate.environment === 'jsdom' ? { setupFiles: [JSDOM_SETUP] } : {}),
      },
    }));
}

export default defineConfig({
  resolve: {
    alias: [
      { find: '@', replacement: path.resolve(import.meta.dirname, '.') },
      { find: '@engine', replacement: path.resolve(import.meta.dirname, 'src/engine') },
      { find: '@features', replacement: path.resolve(import.meta.dirname, 'src/features') },
      { find: '@utils', replacement: path.resolve(import.meta.dirname, 'src/utils') },
    ],
  },
  test: {
    testTimeout: 15000,
    isolate: true,
    maxWorkers: Math.min(8, Math.max(2, availableParallelism())),
    exclude: [...configDefaults.exclude, 'import/**', 'old/**', 'android-wrapper/**'],
    projects: partitionTestProjects(['src/engine', 'src/features', 'src/utils']),
    coverage: {
      provider: 'v8',
      reporter: ['text-summary', 'json-summary'],
      include: ['src/engine/**/*.{ts,tsx}', 'src/features/**/*.{ts,tsx}', 'src/utils/**/*.{ts,tsx}'],
      exclude: ['src/**/__tests__/**', 'src/**/*.d.ts'],
      thresholds: {
        'src/engine/**': { statements: 85, branches: 75, functions: 86, lines: 87 },
        'src/features/**': { statements: 59, branches: 54, functions: 73, lines: 60 },
      },
    },
  },
});
