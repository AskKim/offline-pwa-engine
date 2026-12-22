/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * PART 1 — FOR HUMANS: The leftover corners of the OCR text pipeline — an empty page, a big
 * stream of word boxes, a word with no confidence reading, every side of a field zone, and
 * patterns that miss or capture nothing.
 * PART 2 — FOR AI / DEVELOPERS:
 *
 * Row M6 F1 of `workorder-coverage-repo-sweep-3`. Every test drives a public export of
 * `src/features/ocr-parser/ocrTextPipeline.ts`; the module under test is never mocked.
 */
import { describe, expect, it } from 'vitest';
import {
  createOcrParserFeatureModule,
  extractStructuredFieldsFromOcr,
  groupWordBoxesIntoLines,
  type OcrWordToken,
} from '../ocrTextPipeline';

function word(text: string, x0: number, y0: number, x1: number, y1: number): OcrWordToken {
  return { text, bbox: { x0, y0, x1, y1 } };
}

describe('ocrTextPipeline arms', () => {
  it('returns nothing for an empty text layer with no words, blank words, or no word boxes', () => {
    const rules = [{ key: 'name', patterns: [/^Name:\s*(.+)$/] }];
    const emptyText = extractStructuredFieldsFromOcr('', rules);
    expect(emptyText.normalizedText).toBe('');
    expect(emptyText.lines).toEqual([]);
    expect(emptyText.extractedFields).toEqual({});
    expect(emptyText.unmatchedLines).toEqual([]);

    const emptyBoxes = extractStructuredFieldsFromOcr('Name: Ada', rules, []);
    expect(emptyBoxes.lines).toEqual(['Name: Ada']);
    expect(emptyBoxes.extractedFields.name).toBe('Ada');

    const blankLines = extractStructuredFieldsFromOcr('\n   \n\n', rules);
    expect(blankLines.lines).toEqual([]);
    expect(blankLines.unmatchedLines).toEqual([]);

    const blankTokens = groupWordBoxesIntoLines([word('   ', 0, 0, 5, 5), word('\n', 10, 0, 15, 5)]);
    expect(blankTokens).toEqual([]);

    const blankOnlyBounds = extractStructuredFieldsFromOcr('Name: Ada', rules, [
      word('   ', 0, 0, 5, 5),
    ]);
    expect(blankOnlyBounds.lines).toEqual(['Name: Ada']);
    expect(blankOnlyBounds.extractedFields.name).toBe('Ada');
  });

  it('groups a large token stream across rows and keeps a token whose confidence is absent', () => {
    const tokens: OcrWordToken[] = [];
    for (let row = 0; row < 40; row += 1) {
      for (let col = 0; col < 20; col += 1) {
        const base = { bbox: { x0: col * 20, y0: row * 30, x1: col * 20 + 10, y1: row * 30 + 10 } };
        const text = `r${row}c${col}`;
        tokens.push(
          col === 0 && row % 2 === 0
            ? { ...base, text }
            : { ...base, text, confidence: 90 }
        );
      }
    }
    const lines = groupWordBoxesIntoLines(tokens);
    expect(lines).toHaveLength(40);
    expect(lines[0].words[0].confidence).toBeUndefined();
    expect(lines[0].words[1].confidence).toBe(90);
    expect(lines[1].words[0].confidence).toBe(90);
    expect(lines[39].text.startsWith('r39c0 ')).toBe(true);

    const extracted = extractStructuredFieldsFromOcr(
      '',
      [{ key: 'first', patterns: [/^(r0c0) /] }],
      tokens
    );
    expect(extracted.extractedFields.first).toBe('r0c0');
    expect(extracted.lines).toHaveLength(40);
  });

  it('rejects a visual line outside every side of its zone and accepts one inside or unbounded', () => {
    const boxes = [word('Tag:', 0, 0, 10, 10), word('7', 12, 0, 20, 10)];
    const run = (zone: {
      xMin?: number;
      xMax?: number;
      yMin?: number;
      yMax?: number;
    }) =>
      extractStructuredFieldsFromOcr(
        '',
        [{ key: 'tag', patterns: [/^Tag:\s*(\d+)$/], zone }],
        boxes
      ).extractedFields.tag;

    expect(run({ xMin: 20 })).toBeUndefined();
    expect(run({ xMax: 2 })).toBeUndefined();
    expect(run({ yMin: 20 })).toBeUndefined();
    expect(run({ yMax: 2 })).toBeUndefined();
    expect(run({ xMin: 0, xMax: 16, yMin: 0, yMax: 10 })).toBe('7');
    expect(run({})).toBe('7');
  });

  it('skips a repeated rule key once the first rule has filled it', () => {
    const result = extractStructuredFieldsFromOcr('Name: Ada', [
      { key: 'name', patterns: [/^Name:\s*(.+)$/] },
      { key: 'name', patterns: [/^Name:\s*(.+)$/] },
    ]);
    expect(result.extractedFields.name).toBe('Ada');
    expect(result.unmatchedLines).toEqual([]);
  });

  it('falls back to the whole match, ignores an empty capture, and leaves a missed line unmatched', () => {
    const fallback = extractStructuredFieldsFromOcr('Tag: 9', [
      {
        key: 'tag',
        patterns: [/^Nope:\s*(.+)$/, /^Tag:/],
        normalize: (captured, lineText) => `${captured}|${lineText}`,
      },
    ]);
    expect(fallback.extractedFields.tag).toBe('Tag:|Tag: 9');

    const emptyCapture = extractStructuredFieldsFromOcr('Tag:', [
      { key: 'tag', patterns: [/^Tag:(.*)$/] },
    ]);
    expect(emptyCapture.extractedFields.tag).toBeUndefined();
    expect(emptyCapture.unmatchedLines).toEqual(['Tag:']);

    const missed = extractStructuredFieldsFromOcr('Nothing here', [
      { key: 'tag', patterns: [/^Tag:\s*(.+)$/] },
    ]);
    expect(missed.extractedFields.tag).toBeUndefined();
    expect(missed.unmatchedLines).toEqual(['Nothing here']);
  });

  it('runs the module lifecycle with and without a configured tolerance', async () => {
    const module = createOcrParserFeatureModule();
    await module.initialize?.({} as Parameters<typeof module.initialize>[0]);
    expect(module.getStateSnapshot?.()).toEqual({ ready: true, lineMergeTolerancePx: 10 });
    const configured = createOcrParserFeatureModule();
    await configured.initialize?.({ config: { lineMergeTolerancePx: 4 } } as Parameters<
      typeof configured.initialize
    >[0]);
    expect(configured.getStateSnapshot?.()).toEqual({ ready: true, lineMergeTolerancePx: 4 });
    await module.dispose?.();
    expect(module.getStateSnapshot?.()).toEqual({ ready: false, lineMergeTolerancePx: 10 });
  });
});
