/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * PART 1 — FOR HUMANS: Verifies the Built-With-This-Engine showcase and Pages subpath isolation.
 * PART 2 — FOR AI / DEVELOPERS:
 *
 * `npx tsx scripts/verify-pages-showcase.ts` (X7):
 * - Every card in `showcase.json` has `name`, `purpose`, `liveUrl`, `repoUrl`, and `modulesUsed`.
 * - Every URL is `https://`.
 * - No showcased app directory sits inside `public/` (strict Pages subpath isolation).
 */
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const failures: string[] = [];

const showcasePath = path.join(ROOT, 'showcase.json');
if (!fs.existsSync(showcasePath)) {
  failures.push('Missing showcase.json');
} else {
  const data = JSON.parse(fs.readFileSync(showcasePath, 'utf8')) as {
    apps?: Array<{
      name?: unknown;
      purpose?: unknown;
      liveUrl?: unknown;
      repoUrl?: unknown;
      modulesUsed?: unknown;
    }>;
  };
  if (!Array.isArray(data.apps) || data.apps.length === 0) {
    failures.push('showcase.json must contain a non-empty apps array');
  } else {
    for (const [idx, app] of data.apps.entries()) {
      for (const field of ['name', 'purpose', 'liveUrl', 'repoUrl'] as const) {
        if (typeof app[field] !== 'string' || !app[field].trim()) {
          failures.push(`showcase.json apps[${idx}] missing string field "${field}"`);
        }
      }
      if (!Array.isArray(app.modulesUsed) || app.modulesUsed.length === 0) {
        failures.push(`showcase.json apps[${idx}] missing non-empty modulesUsed array`);
      }
      for (const urlField of ['liveUrl', 'repoUrl'] as const) {
        const val = app[urlField];
        if (typeof val === 'string' && !val.startsWith('https://')) {
          failures.push(`showcase.json apps[${idx}].${urlField} must use https://`);
        }
      }
    }
  }
}

const publicDir = path.join(ROOT, 'public');
if (!fs.existsSync(path.join(publicDir, 'index.html'))) {
  failures.push('Missing public/index.html');
}
if (!fs.existsSync(path.join(publicDir, 'llms.txt'))) {
  failures.push('Missing public/llms.txt');
}
for (const entry of fs.readdirSync(publicDir, { withFileTypes: true })) {
  if (entry.isDirectory()) {
    failures.push(`public/ must not nest app directories (${entry.name}); keep showcase apps on their own Pages subpaths`);
  }
}

if (!fs.existsSync(path.join(ROOT, '.github/workflows/pages.yml'))) {
  failures.push('Missing .github/workflows/pages.yml');
}

if (failures.length > 0) {
  for (const f of failures) console.error(`[verify:pages-showcase] FAIL — ${f}`);
  process.exit(1);
}

console.log('[verify:pages-showcase] PASS — showcase.json, public/ isolation, and pages.yml verified.');
