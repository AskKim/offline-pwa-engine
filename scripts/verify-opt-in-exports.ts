/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * PART 1 — FOR HUMANS: Proves that every optional capability ships behind its own documented
 * subpath and never leaks through the root entry, that no engine or feature file imports React
 * or lucide-react, and that the package `files` list stays lean.
 * PART 2 — FOR AI / DEVELOPERS: Reads package.json exports, walks re-export edges from every
 * non-optional export target, fails when an optional capability file is reachable outside its
 * own subpath, checks the react/lucide import ban across src/engine and src/features non-test
 * files, and validates the `files` whitelist. Exits 1 and prints every violation.
 */

import fs from 'node:fs';
import path from 'node:path';

const ROOT_DIR = process.cwd();

interface ExportTarget {
  readonly types?: string;
  readonly import?: string;
  readonly default?: string;
}

type ExportValue = string | ExportTarget;
type ExportsMap = Record<string, ExportValue>;

interface PackageManifest {
  readonly exports?: ExportsMap;
  readonly files?: readonly string[];
}

interface CapabilitySubpath {
  readonly key: string;
  readonly entry: string;
}

interface PresentCapability {
  readonly name: string;
  readonly subpaths: readonly CapabilitySubpath[];
}

interface AbsentCapability {
  readonly name: string;
  readonly filePattern: RegExp;
}

const CAPABILITIES: readonly PresentCapability[] = [
  {
    name: 'OCR',
    subpaths: [{ key: './features/ocr-parser', entry: 'src/features/ocr-parser/index.ts' }],
  },
  {
    name: 'QR codecs',
    subpaths: [{ key: './engine/primitives/qrCodec', entry: 'src/engine/primitives/qrCodec.ts' }],
  },
  {
    name: 'Google Calendar auth',
    subpaths: [
      { key: './features/google-calendar', entry: 'src/features/google-calendar/index.ts' },
    ],
  },
  {
    name: 'OPFS SQLite',
    subpaths: [
      {
        key: './engine/storage/sqliteOpfsVfsAdapter',
        entry: 'src/engine/storage/sqliteOpfsVfsAdapter.ts',
      },
      {
        key: './engine/storage/sqliteOpfsVfsLoader',
        entry: 'src/engine/storage/sqliteOpfsVfsLoader.ts',
      },
    ],
  },
];

const ABSENT_CAPABILITIES: readonly AbsentCapability[] = [
  {
    name: 'Google Drive AppFolder sync',
    filePattern: /(?:google[-_. ]?drive|appfolder|cloudappfolder)/i,
  },
];

const REACT_IMPORT_RE =
  /(?:from\s+|import\s*\()\s*['"](?:react|lucide-react)(?:\/[^'"]*)?['"]/;
const RE_EXPORT_RE = /export\s+(?:\*|\{[^}]*\})\s+from\s+['"]([^'"]+)['"]/g;
const FORBIDDEN_FILES_RE =
  /^(?:docs|public|examples?|showcase|\.github)(?:\/|$)|(?:^|\/)pages(?:\.|$)/i;

function normalizeRel(filePath: string): string {
  return filePath.split(path.sep).join('/');
}

function readManifest(): PackageManifest {
  return JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'package.json'), 'utf8')) as PackageManifest;
}

function targetPath(value: ExportValue | undefined): string | undefined {
  if (!value) return undefined;
  if (typeof value === 'string') return value;
  return value.import ?? value.types ?? value.default;
}

function resolveFile(base: string): string | null {
  const candidates = [
    base,
    `${base}.ts`,
    `${base}.tsx`,
    path.posix.join(base, 'index.ts'),
    path.posix.join(base, 'index.tsx'),
  ];
  for (const candidate of candidates) {
    const abs = path.join(ROOT_DIR, candidate);
    if (fs.existsSync(abs) && fs.statSync(abs).isFile()) return candidate;
  }
  return null;
}

function resolveSpecifier(fromFile: string, specifier: string): string | null {
  let base: string | null = null;
  if (specifier.startsWith('.')) {
    base = path.posix.normalize(path.posix.join(path.posix.dirname(fromFile), specifier));
  } else if (specifier === '@engine') {
    base = 'src/engine';
  } else if (specifier.startsWith('@engine/')) {
    base = path.posix.join('src/engine', specifier.slice('@engine/'.length));
  } else if (specifier === '@features') {
    base = 'src/features';
  } else if (specifier.startsWith('@features/')) {
    base = path.posix.join('src/features', specifier.slice('@features/'.length));
  }
  if (!base) return null;
  return resolveFile(base);
}

function exportClosure(entry: string): Set<string> {
  const visited = new Set<string>();
  const queue = [entry];
  while (queue.length > 0) {
    const current = queue.pop();
    if (!current || visited.has(current)) continue;
    visited.add(current);
    const abs = path.join(ROOT_DIR, current);
    if (!fs.existsSync(abs)) continue;
    const content = fs.readFileSync(abs, 'utf8');
    RE_EXPORT_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = RE_EXPORT_RE.exec(content)) !== null) {
      const resolved = resolveSpecifier(current, match[1]);
      if (resolved && !visited.has(resolved)) queue.push(resolved);
    }
  }
  return visited;
}

function walkFiles(dir: string, out: string[] = []): string[] {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === '__tests__' || entry.name === 'node_modules' || entry.name === 'dist') {
        continue;
      }
      walkFiles(full, out);
    } else if (
      entry.isFile() &&
      /\.(ts|tsx)$/.test(entry.name) &&
      !/\.test\.(ts|tsx)$/.test(entry.name)
    ) {
      out.push(normalizeRel(path.relative(ROOT_DIR, full)));
    }
  }
  return out;
}

const manifest = readManifest();
const exportsMap = manifest.exports ?? {};
const violations: string[] = [];

const capabilityEntries = new Set<string>();
const capabilitySubpaths = new Set<string>();
for (const capability of CAPABILITIES) {
  for (const subpath of capability.subpaths) {
    capabilityEntries.add(subpath.entry);
    capabilitySubpaths.add(subpath.key);
    const value = exportsMap[subpath.key];
    const resolved = targetPath(value);
    if (!resolved) {
      violations.push(`${capability.name}: documented subpath ${subpath.key} is missing from package.json exports`);
      continue;
    }
    const normalized = normalizeRel(path.posix.normalize(resolved.replace(/^\.\//, '')));
    if (normalized !== subpath.entry) {
      violations.push(
        `${capability.name}: subpath ${subpath.key} maps to ${normalized}, expected ${subpath.entry}`
      );
    }
    if (!fs.existsSync(path.join(ROOT_DIR, subpath.entry))) {
      violations.push(`${capability.name}: entry file ${subpath.entry} does not exist`);
    }
  }
}

for (const [key, value] of Object.entries(exportsMap)) {
  if (key.includes('*') || capabilitySubpaths.has(key)) continue;
  const target = targetPath(value);
  if (!target) continue;
  const normalized = normalizeRel(path.posix.normalize(target.replace(/^\.\//, '')));
  if (!fs.existsSync(path.join(ROOT_DIR, normalized))) {
    violations.push(`package.json export ${key} points to missing file ${normalized}`);
    continue;
  }
  const closure = exportClosure(normalized);
  for (const capability of CAPABILITIES) {
    for (const subpath of capability.subpaths) {
      if (closure.has(subpath.entry)) {
        const where = key === '.' ? 'the root entry' : `export ${key}`;
        violations.push(
          `${capability.name}: ${subpath.entry} is reachable from ${where}; use only ${subpath.key}`
        );
      }
    }
  }
}

const sourceFiles = [...walkFiles(path.join(ROOT_DIR, 'src/engine')), ...walkFiles(path.join(ROOT_DIR, 'src/features'))];
for (const file of sourceFiles) {
  const content = fs.readFileSync(path.join(ROOT_DIR, file), 'utf8');
  if (REACT_IMPORT_RE.test(content)) {
    violations.push(`${file}: imports react or lucide-react inside the React-free layer`);
  }
}

for (const absent of ABSENT_CAPABILITIES) {
  const leaked = sourceFiles.filter((file) => absent.filePattern.test(file));
  for (const file of leaked) {
    violations.push(
      `${absent.name}: source file ${file} exists without a documented opt-in subpath; add it to CAPABILITIES`
    );
  }
}

if (!Array.isArray(manifest.files) || manifest.files.length === 0) {
  violations.push('package.json has no files whitelist; lean install cannot be proved');
} else {
  if (!manifest.files.includes('src')) {
    violations.push('package.json files whitelist does not include src');
  }
  for (const entry of manifest.files) {
    if (entry.startsWith('!')) continue;
    if (FORBIDDEN_FILES_RE.test(entry)) {
      violations.push(`package.json files whitelist includes forbidden path ${entry}`);
    }
  }
}

if (violations.length > 0) {
  console.error('Opt-in exports check failed:');
  for (const violation of violations) console.error(`  ${violation}`);
  process.exit(1);
}

const absentNames = ABSENT_CAPABILITIES.map((absent) => absent.name).join(', ');
console.log(
  `Opt-in exports check passed: ${CAPABILITIES.length} present capabilities sit behind documented subpaths, ${absentNames || 'no absent capability'} is not in this repo, ${sourceFiles.length} engine/feature files import no React or lucide-react, and the files whitelist excludes docs, Pages assets and examples.`
);
