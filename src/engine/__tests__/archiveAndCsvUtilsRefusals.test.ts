/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * PART 1 — FOR HUMANS: An upload with more files than the app will unpack is refused with a plain
 * reason instead of exhausting memory, and a third archive level is kept as an opaque file rather
 * than unpacked forever.
 * PART 2 — FOR AI / DEVELOPERS:
 *
 * `src/engine/__tests__/archiveAndCsvUtilsRefusals.test.ts` (IMP-601)
 *
 * These are the refusal arms IMP-598 left dark because the fixture looked expensive. They are cheap
 * here: the entry ceiling is reached with a flat list of one-byte inputs, and the depth ceiling with
 * a three-level archive built by `fflate`. Nothing stubs the size or count checks.
 */

import { describe, expect, it } from 'vitest';
import { strToU8, zipSync } from 'fflate';
import { extractVirtualEntries } from '../codecs/archiveAndCsvUtils';
import { MAX_ZIP_ENTRY_COUNT } from '../primitives/sanitization';

function oneByteInputs(count: number) {
  return Array.from({ length: count }, (_, index) => ({
    fileName: `row-${index}.csv`,
    bytes: new Uint8Array([0x61]),
  }));
}

describe('virtual archive entry ceiling', () => {
  it('accepts exactly the documented number of files', () => {
    const entries = extractVirtualEntries(oneByteInputs(MAX_ZIP_ENTRY_COUNT));

    expect(entries).toHaveLength(MAX_ZIP_ENTRY_COUNT);
    expect(entries[MAX_ZIP_ENTRY_COUNT - 1].baseName).toBe(`row-${MAX_ZIP_ENTRY_COUNT - 1}.csv`);
  });

  it('refuses one file past the ceiling with the memory-protection reason', () => {
    expect(() => extractVirtualEntries(oneByteInputs(MAX_ZIP_ENTRY_COUNT + 1))).toThrow(
      /Import archives contain more than 5,000 files and were rejected to protect memory\./
    );
  });

  it('refuses an archive that unpacks past the ceiling', () => {
    const tooMany: Record<string, Uint8Array> = {};
    for (let index = 0; index <= MAX_ZIP_ENTRY_COUNT; index++) {
      tooMany[`data/row-${index}.csv`] = new Uint8Array([0x61]);
    }
    const archive = zipSync(tooMany);

    // The archive refuses before any entry is unpacked, and names itself in the reason.
    expect(() =>
      extractVirtualEntries([{ fileName: 'overflow.zip', bytes: archive }])
    ).toThrow(/ZIP archive "overflow\.zip" contains more than 5,000 entries and was rejected/);
  });
});

describe('nested archive depth ceiling', () => {
  it('keeps a third-level archive as an opaque file instead of unpacking it', () => {
    const third = zipSync({ 'animals.csv': strToU8('Name,Ear Tag\nToo Deep,TD-1') });
    const second = zipSync({ 'third.zip': third });
    const first = zipSync({ 'second.zip': second });

    const entries = extractVirtualEntries([{ fileName: 'first.zip', bytes: first }], 1);

    // Nothing from the third level is read as a table…
    expect(entries.some((entry) => entry.extension === 'csv')).toBe(false);
    // …the archive is kept whole, so a keeper can still see what was skipped.
    const kept = entries.find((entry) => entry.baseName === 'third.zip');
    expect(kept).toBeDefined();
    expect(kept?.isMediaOrBinary).toBe(true);
    expect(kept?.sizeBytes).toBe(third.byteLength);
  });

  it('reads the third level when the caller allows the deeper depth', () => {
    const third = zipSync({ 'animals.csv': strToU8('Name,Ear Tag\nDeep Enough,DE-1') });
    const second = zipSync({ 'third.zip': third });
    const first = zipSync({ 'second.zip': second });

    const entries = extractVirtualEntries([{ fileName: 'first.zip', bytes: first }], 2);

    const table = entries.find((entry) => entry.extension === 'csv');
    expect(table).toBeDefined();
    expect(table?.textContent).toContain('Deep Enough');
  });
});
