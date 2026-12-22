/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * PART 1 — FOR HUMANS: Checks that README.md links, npm commands, and licence references stay true.
 * PART 2 — FOR AI / DEVELOPERS:
 *
 * `npx tsx scripts/verify-readme-claims.ts` (X5):
 * - Every relative markdown link in `README.md` resolves to a file in the repository.
 * - Every `npm run <script>` in `README.md` exists in `package.json`.
 * - The `What This License Means for You` bullets name `LICENSE`, `LICENSE-APACHE`, `CONTRIBUTING.md`, and `NOTICE`,
 *   and all four files exist on disk.
 */
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')) as {
  scripts?: Record<string, string>;
};
const scripts = pkg.scripts ?? {};
const failures: string[] = [];

for (const match of readme.matchAll(/\[[^\]]+\]\(([^)]+)\)/g)) {
  const target = match[1];
  if (/^https?:\/\//.test(target) || target.startsWith('#')) continue;
  const rel = target.split('#')[0].replace(/^\.\//, '');
  if (!fs.existsSync(path.join(ROOT, rel))) {
    failures.push(`README.md relative link does not resolve: ${target}`);
  }
}

for (const match of readme.matchAll(/\bnpm run ([a-zA-Z0-9:_-]+)/g)) {
  const cmd = match[1];
  if (!(cmd in scripts)) {
    failures.push(`README.md references missing npm script: npm run ${cmd}`);
  }
}

for (const file of ['LICENSE', 'LICENSE-APACHE', 'CONTRIBUTING.md', 'NOTICE']) {
  if (!fs.existsSync(path.join(ROOT, file))) {
    failures.push(`Missing required licence/governance file: ${file}`);
  }
  if (!readme.includes(file)) {
    failures.push(`README.md licence summary must name ${file}`);
  }
}

if (!readme.includes('What This License Means for You')) {
  failures.push('README.md must include "What This License Means for You"');
}

if (failures.length > 0) {
  for (const f of failures) console.error(`[verify:readme-claims] FAIL — ${f}`);
  process.exit(1);
}

console.log('[verify:readme-claims] PASS — README links, npm commands, and licence files verified.');
