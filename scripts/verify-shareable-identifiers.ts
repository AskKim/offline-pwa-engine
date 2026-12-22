/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * PART 1 — FOR HUMANS: Fails when a shipped source file names livestock, or when the word
 * "pedigree" is stored in a key, cache name, directory name, generated file name or sentence on
 * screen instead of sitting behind a config default. The package specifier
 * `@askkim/offline-pwa-engine` is the published npm name and is allowed.
 * PART 2 — FOR AI / DEVELOPERS: Scans every non-test `.ts`/`.tsx` file under `src/` for the
 * domain term list, then rejects any remaining `pedigree` literal that is not a committed
 * default behind a namespace or config parameter (a `DEFAULT_*` constant, a parameter default,
 * or a `??`/`||` fallback). Exits 1 and prints every violation on failure.
 */

import fs from 'node:fs';
import path from 'node:path';

const ROOT_DIR = process.cwd();
const SCAN_ROOTS = ['src'];
const PACKAGE_SPECIFIER = '@askkim/offline-pwa-engine';

const DOMAIN_TERM_RE =
  /\b(pedigree|livestock|animals?|rabbits?|rabbitry|bunn(y|ies)|hutch(es)?|coops?|poultry|chickens?|roosters?|hens?|pigs?|swine|sows?|boars?|cows?|cattle|bulls?|horses?|mares?|stallions?|foals?|donkeys?|mules?|lambs?|sheep|ewes?|goats?|pastures?|flocks?|herds?|kennels?|whelps?|farrowing|calv(es|ing)?|butchers?|carcass(es)?|meat|slaughter|tattoos?|sires?|dams?|litters?|breeds?|breeders?|breeding|fleece|wool|kindling|kindled|doe|bucks?)\b/i;

const CONFIG_DEFAULT_RE =
  /\bDEFAULT_[A-Z0-9_]+\s*=\s*['"`][^'"`]*pedigree[^'"`]*['"`]|(?:[A-Za-z_$][\w$]*\s*(?::\s*[^=]+)?=|(?:\?\?|\|\|))\s*['"`][^'"`]*pedigree[^'"`]*['"`]/i;

function walkSourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === '__tests__' || entry.name === 'node_modules' || entry.name === 'dist') {
        continue;
      }
      walkSourceFiles(full, out);
    } else if (
      entry.isFile() &&
      /\.(ts|tsx)$/.test(entry.name) &&
      !/\.test\.(ts|tsx)$/.test(entry.name)
    ) {
      out.push(full);
    }
  }
  return out;
}

const files = SCAN_ROOTS.flatMap((root) => {
  const abs = path.join(ROOT_DIR, root);
  return fs.existsSync(abs) ? walkSourceFiles(abs) : [];
}).sort();

const violations: string[] = [];

for (const file of files) {
  const relPath = path.relative(ROOT_DIR, file).split(path.sep).join('/');
  const lines = fs.readFileSync(file, 'utf8').split('\n');
  lines.forEach((line, index) => {
    // The published package specifier is a name, not a stored identifier or domain copy.
    const withoutPackage = line.split(PACKAGE_SPECIFIER).join('');
    const match = withoutPackage.match(DOMAIN_TERM_RE);
    if (!match) return;

    const isPedigreeDefault =
      match[0].toLowerCase() === 'pedigree' && CONFIG_DEFAULT_RE.test(withoutPackage);
    if (isPedigreeDefault) return;

    violations.push(
      `${relPath}:${index + 1}: "${match[0]}" is not a default behind a namespace or config value`
    );
  });
}

if (violations.length > 0) {
  console.error('Shareable identifier check failed:');
  for (const violation of violations) console.error(`  ${violation}`);
  process.exit(1);
}

console.log(
  `Shareable identifier check passed: ${files.length} non-test source files carry no livestock terms or unparameterised pedigree identifiers.`
);
