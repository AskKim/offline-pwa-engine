/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { describe, expect, it } from 'vitest';
import { iterateJsonTextChunks } from '../primitives/jsonStream';
import { createSha256Stream, sha256HexPure, sha256HexTextStream } from '../primitives/crypto';

function joinChunks(value: unknown, maxChunkChars?: number): { text: string; chunks: string[] } {
  const chunks = [...iterateJsonTextChunks(value, { maxChunkChars })];
  return { text: chunks.join(''), chunks };
}

describe('@engine/primitives/jsonStream', () => {
  it('reproduces JSON.stringify exactly for nested snapshot-shaped data', () => {
    const value = {
      format: 'pedigree-vault-backup',
      _schemaVersion: 6,
      settings: { workspaceName: 'Cedar Ridge 🐇', autoOffloadRetiredToOpfs: true },
      animals: [
        { id: 'a-1', name: 'Daisy', notes: 'line\nbreak\tand "quotes"', weight: 12.5, archived: false },
        { id: 'a-2', name: '', sireId: null, tags: [] },
      ],
      animalPhotos: [{ id: 'p-1', dataUrl: 'data:image/png;base64,AAAA' }],
      speciesProfiles: [],
      nested: { deep: { deeper: [{ x: 1 }, { y: [2, 3, {}] }] } },
    };
    const { text } = joinChunks(value);
    expect(text).toBe(JSON.stringify(value));
  });

  it('drops undefined object members and nulls undefined array entries like JSON.stringify', () => {
    const value = {
      keep: 1,
      drop: undefined,
      nested: { alsoDrop: undefined, keep: 'yes' },
      list: [1, undefined, 'three', () => undefined],
    };
    const { text } = joinChunks(value);
    expect(text).toBe(JSON.stringify(value));
    expect(text).not.toContain('drop');
  });

  it('handles primitives, dates, non-finite numbers and empty containers', () => {
    expect(joinChunks(null).text).toBe('null');
    expect(joinChunks('x').text).toBe('"x"');
    expect(joinChunks(Number.NaN).text).toBe('null');
    expect(joinChunks([]).text).toBe('[]');
    expect(joinChunks({}).text).toBe('{}');
    const withDate = { at: new Date('2026-01-02T03:04:05.000Z') };
    expect(joinChunks(withDate).text).toBe(JSON.stringify(withDate));
  });

  it('splits large payloads into bounded chunks without changing the text', () => {
    const value = {
      animalPhotos: Array.from({ length: 40 }, (_, i) => ({
        id: `p-${i}`,
        dataUrl: `data:image/png;base64,${'A'.repeat(500)}`,
      })),
      note: '🐇'.repeat(2000),
    };
    const { text, chunks } = joinChunks(value, 1024);
    expect(text).toBe(JSON.stringify(value));
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      // A chunk may end with one atomic piece, but never holds the whole document.
      expect(chunk.length).toBeLessThan(text.length);
    }
  });

  it('rejects circular structures the way JSON.stringify does', () => {
    const loop: Record<string, unknown> = { name: 'loop' };
    loop.self = loop;
    expect(() => joinChunks(loop)).toThrow(/circular structure/i);
    expect(() => JSON.stringify(loop)).toThrow(/circular structure/i);
  });
});

describe('@engine/primitives/crypto sha256HexTextStream', () => {
  it('matches the one-shot digest for ASCII, unicode and block-boundary text', () => {
    const samples = [
      '',
      'a',
      'a'.repeat(63),
      'a'.repeat(64),
      'a'.repeat(65),
      '🐇 Workspace #1 — Pedigree UTF-8 Block Boundary Check '.repeat(5),
      `${'x'.repeat(1023)}🐇${'y'.repeat(2048)}`,
    ];
    for (const sample of samples) {
      expect(sha256HexTextStream(sample)).toBe(sha256HexPure(sample));
    }
  });

  it('never splits a surrogate pair across encoded chunks', () => {
    const text = `${'a'.repeat(1023)}🐇${'b'.repeat(1023)}🐇`;
    expect(sha256HexTextStream(text, 1024)).toBe(sha256HexPure(text));

    const expected = createSha256Stream();
    expected.update(new TextEncoder().encode(text));
    expect(sha256HexTextStream(text, 1024)).toBe(expected.digestHex());
  });
});
