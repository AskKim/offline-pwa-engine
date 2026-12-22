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
 * - All required `SKILL.md` recipes exist under `skills/`.
 * - Every example in `examples/` imports only documented `@engine/*` / `@features/*` subpaths,
 *   and each imported subpath resolves to a real export target.
 * - Every public export in `examples/` and the QR browser adapter carries a two-line JSDoc.
 */
import fs from 'node:fs';
import path from 'node:path';

type ExportValue = string | { types?: string; import?: string; default?: string };

const ROOT = path.resolve(import.meta.dirname, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')) as {
  scripts?: Record<string, string>;
  exports?: Record<string, ExportValue>;
};
const scripts = pkg.scripts ?? {};
const exportsMap = pkg.exports ?? {};
const exportKeys = new Set(Object.keys(exportsMap));
const failures: string[] = [];

function targetPath(value: ExportValue | undefined): string | undefined {
  if (!value) return undefined;
  if (typeof value === 'string') return value;
  return value.import ?? value.types ?? value.default;
}

function resolveExistingFile(base: string): boolean {
  const candidates = [
    base,
    `${base}.ts`,
    `${base}.tsx`,
    path.posix.join(base, 'index.ts'),
    path.posix.join(base, 'index.tsx'),
  ];
  return candidates.some((candidate) => {
    const abs = path.join(ROOT, candidate);
    return fs.existsSync(abs) && fs.statSync(abs).isFile();
  });
}

function hasTwoLineJsDoc(lines: string[], exportLineIndex: number): boolean {
  let index = exportLineIndex - 1;
  while (index >= 0 && lines[index].trim() === '') index -= 1;
  if (index < 0 || lines[index].trim() !== '*/') return false;
  const content: string[] = [];
  index -= 1;
  while (index >= 0 && !lines[index].trim().startsWith('/**')) {
    const cleaned = lines[index]
      .trim()
      .replace(/^\*\s?/, '')
      .trim();
    if (cleaned && !cleaned.startsWith('@license') && !cleaned.startsWith('SPDX-License-Identifier')) {
      content.push(cleaned);
    }
    index -= 1;
  }
  if (index < 0) return false;
  return content.length >= 2;
}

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
  'skills/scan-qr-code/SKILL.md',
]) {
  if (!fs.existsSync(path.join(ROOT, skill))) {
    failures.push(`Missing required skill recipe: ${skill}`);
  }
}

const examplesDir = path.join(ROOT, 'examples');
const exampleFiles: string[] = [];
if (!fs.existsSync(examplesDir)) {
  failures.push('Missing examples/ directory');
} else {
  for (const file of fs.readdirSync(examplesDir)) {
    if (!file.endsWith('.ts')) continue;
    exampleFiles.push(`examples/${file}`);
    const text = fs.readFileSync(path.join(examplesDir, file), 'utf8');
    for (const match of text.matchAll(/from\s+['"]((?:@engine|@features)(?:\/[^'"]*)?)['"]/g)) {
      const spec = match[1];
      const [scope, ...rest] = spec.split('/');
      const family = scope === '@engine' ? 'engine' : 'features';
      const tail = rest.join('/');
      const subpath = tail ? `./${family}/${tail}` : `./${family}`;
      if (exportKeys.has(subpath)) {
        const target = targetPath(exportsMap[subpath]);
        if (!target || !resolveExistingFile(target)) {
          failures.push(`examples/${file} imports subpath "${spec}" with a missing export target`);
        }
        continue;
      }
      const wildcardKey = `./${family}/*`;
      if (exportKeys.has(wildcardKey)) {
        const wildcardTarget = targetPath(exportsMap[wildcardKey]);
        if (!wildcardTarget || !wildcardTarget.includes('*')) {
          failures.push(`examples/${file} imports "${spec}" but ${wildcardKey} has no wildcard target`);
          continue;
        }
        const resolvedTarget = wildcardTarget.replace('*', tail);
        if (!resolveExistingFile(resolvedTarget)) {
          failures.push(`examples/${file} imports undocumented subpath "${spec}"`);
        }
        continue;
      }
      failures.push(`examples/${file} imports undocumented subpath "${spec}"`);
    }
  }
}

const publicDocFiles = [...exampleFiles, 'src/features/qr-scanner/qrScannerBrowser.ts'];
for (const rel of publicDocFiles) {
  const full = path.join(ROOT, rel);
  if (!fs.existsSync(full)) {
    failures.push(`Missing public export file for JSDoc check: ${rel}`);
    continue;
  }
  const lines = fs.readFileSync(full, 'utf8').split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    if (!/^export\s+(?:async\s+)?(?:function|const|let|class|interface|type|enum)\s+/.test(lines[index])) {
      continue;
    }
    if (!hasTwoLineJsDoc(lines, index)) {
      failures.push(`${rel}: public export at line ${index + 1} lacks a two-line JSDoc`);
    }
  }
}

if (failures.length > 0) {
  for (const f of failures) console.error(`[verify:agent-entry] FAIL — ${f}`);
  process.exit(1);
}

console.log(
  '[verify:agent-entry] PASS — AGENTS.md, public/llms.txt, skills/, examples/, subpaths and two-line JSDoc verified.'
);
