/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * PART 1 — FOR HUMANS: Checks that AGENTS.md, public/llms.txt, skills/, and examples/ stay accurate.
 * PART 2 — FOR AI / DEVELOPERS:
 *
 * `npx tsx scripts/verify-agent-entry.ts` (X6):
 * - Every `npm run <cmd>` in `AGENTS.md` exists in `package.json`.
 * - Every repo-relative path in `AGENTS.md` and `public/llms.txt` resolves to a file or directory.
 * - Both `SKILL.md` recipes exist under `skills/`.
 * - Every example in `examples/` imports only documented `@engine/*` / `@features/*` subpaths.
 */
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')) as {
  scripts?: Record<string, string>;
  exports?: Record<string, unknown>;
};
const scripts = pkg.scripts ?? {};
const exportKeys = new Set(Object.keys(pkg.exports ?? {}));
const failures: string[] = [];

const agentsMd = fs.readFileSync(path.join(ROOT, 'AGENTS.md'), 'utf8');
for (const match of agentsMd.matchAll(/\bnpm run ([a-zA-Z0-9:_-]+)/g)) {
  if (!(match[1] in scripts)) {
    failures.push(`AGENTS.md references missing npm script: npm run ${match[1]}`);
  }
}

for (const relDoc of ['AGENTS.md', 'public/llms.txt']) {
  const full = path.join(ROOT, relDoc);
  if (!fs.existsSync(full)) {
    failures.push(`Missing required agent doc: ${relDoc}`);
    continue;
  }
  const text = fs.readFileSync(full, 'utf8');
  for (const match of text.matchAll(/`((?:src|scripts|examples|skills|public)\/[A-Za-z0-9_./-]+)`/g)) {
    const candidate = match[1].replace(/\/+$/, '');
    if (candidate.includes('*')) continue;
    if (!fs.existsSync(path.join(ROOT, candidate))) {
      failures.push(`${relDoc} references missing path: ${candidate}`);
    }
  }
}

for (const skill of [
  'skills/add-offline-sqlite-screen/SKILL.md',
  'skills/wire-android-bridge-action/SKILL.md',
]) {
  if (!fs.existsSync(path.join(ROOT, skill))) {
    failures.push(`Missing required skill recipe: ${skill}`);
  }
}

const examplesDir = path.join(ROOT, 'examples');
if (!fs.existsSync(examplesDir)) {
  failures.push('Missing examples/ directory');
} else {
  for (const file of fs.readdirSync(examplesDir)) {
    if (!file.endsWith('.ts')) continue;
    const text = fs.readFileSync(path.join(examplesDir, file), 'utf8');
    for (const match of text.matchAll(/from\s+['"]((?:@engine|@features)(?:\/[^'"]*)?)['"]/g)) {
      const spec = match[1];
      const [scope, ...rest] = spec.split('/');
      const family = scope === '@engine' ? 'engine' : 'features';
      const tail = rest.join('/');
      const subpath = tail ? `./${family}/${tail}` : `./${family}`;
      if (!exportKeys.has(subpath) && !exportKeys.has(`./${family}/*`)) {
        failures.push(`examples/${file} imports undocumented subpath "${spec}"`);
      }
    }
  }
}

if (failures.length > 0) {
  for (const f of failures) console.error(`[verify:agent-entry] FAIL — ${f}`);
  process.exit(1);
}

console.log('[verify:agent-entry] PASS — AGENTS.md, public/llms.txt, skills/, and examples/ verified.');
