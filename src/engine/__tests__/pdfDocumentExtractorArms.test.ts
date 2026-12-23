/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * PART 1 — FOR HUMANS: These cases feed the offline PDF reader awkward files and check what a
 * keeper gets back: a page with no text layer, a stream packed twice, a file cut off mid-object,
 * broken compressed streams and unusual text escapes.
 * PART 2 — FOR AI / DEVELOPERS:
 *
 * Row M5 E1 of `workorder-coverage-repo-sweep-3` for `@engine/primitives/pdfDocumentExtractor.ts`.
 * The module under test is never mocked; every fixture is an inline PDF byte string built here.
 */

import { deflateSync, zlibSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { extractPdfDocumentPages, type PdfExtractionResult } from '../primitives/pdfDocumentExtractor';

const latin1Bytes = (text: string): Uint8Array => {
  const bytes = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) bytes[i] = text.charCodeAt(i) & 0xff;
  return bytes;
};

const latin1String = (bytes: Uint8Array): string => {
  let out = '';
  for (let i = 0; i < bytes.length; i++) out += String.fromCharCode(bytes[i]);
  return out;
};

const buildPdf = (objects: string[]): Uint8Array =>
  latin1Bytes(
    [
      '%PDF-1.4',
      ...objects.map((body, index) => `${index + 1} 0 obj\n${body}\nendobj`),
      'trailer\n<< /Root 1 0 R >>',
      '%%EOF',
    ].join('\n')
  );

const buildPdfEntries = (entries: Array<{ id: number; body: string }>): Uint8Array =>
  latin1Bytes(
    [
      '%PDF-1.4',
      ...entries.map((entry) => `${entry.id} 0 obj\n${entry.body}\nendobj`),
      'trailer\n<< /Root 1 0 R >>',
      '%%EOF',
    ].join('\n')
  );

const contentObject = (content: string, dict = '<< >>'): string =>
  `${dict}\nstream\n${content}\nendstream`;

const textPageObjects = (content: string, contentDict = '<< >>'): string[] => [
  '/Type /Catalog /Pages 2 0 R',
  '/Type /Pages /Kids [3 0 R] /Count 1',
  '/Type /Page /MediaBox [0 0 612 792] /Contents 4 0 R',
  contentObject(content, contentDict),
];

const textOf = (result: PdfExtractionResult): string =>
  result.pages.map((page) => page.rawText ?? '').join('\n');

const largeJpeg = (() => {
  const bytes = new Uint8Array(1400);
  bytes[0] = 0xff;
  bytes[1] = 0xd8;
  for (let i = 2; i < bytes.length - 2; i++) bytes[i] = (i * 7) & 0xfe;
  bytes[bytes.length - 2] = 0xff;
  bytes[bytes.length - 1] = 0xd9;
  return bytes;
})();

describe('Engine pdfDocumentExtractor arms', () => {
  it('reports no text layer for a page with drawing commands only and a loose stream with no BT block', () => {
    const pageOnly = extractPdfDocumentPages(buildPdf(textPageObjects('0 0 m 10 10 l S')));
    expect(pageOnly.ok).toBe(false);
    expect(pageOnly.pages).toEqual([]);
    expect(pageOnly.errorMessage).toContain('No searchable text');

    const loose = extractPdfDocumentPages(
      buildPdf([
        '/Type /Catalog',
        contentObject('0 0 m 10 10 l S'),
      ])
    );
    expect(loose.ok).toBe(false);
    expect(loose.pages).toEqual([]);
    expect(loose.errorMessage).toContain('No searchable text');
  });

  it('does not read a stream compressed twice', () => {
    const inner = zlibSync(
      new TextEncoder().encode('BT 40 700 Td (Double compressed text stays unreadable) Tj ET')
    );
    const outer = zlibSync(inner);
    const result = extractPdfDocumentPages(
      buildPdf(
        textPageObjects(
          latin1String(outer),
          '<< /Filter [/FlateDecode /FlateDecode] >>'
        )
      )
    );
    expect(result.ok).toBe(false);
    expect(result.pages).toEqual([]);
    expect(result.errorMessage).toContain('No searchable text');
  });

  it('skips an object cut off by a truncated tail but still reads the page before it', () => {
    const good = buildPdf(textPageObjects('BT 40 700 Td (Good page before the truncated tail) Tj ET'));
    const tail = latin1Bytes('\n9 0 obj\n<< /Type /Page /MediaBox [0 0 612 792] /Contents 4 0 R >>\n');
    const combined = new Uint8Array(good.length + tail.length);
    combined.set(good, 0);
    combined.set(tail, good.length);

    const result = extractPdfDocumentPages(combined);
    expect(result.ok).toBe(true);
    expect(textOf(result)).toBe('Good page before the truncated tail');
  });

  it('reads raw deflate, refuses corrupt and empty Flate streams, and skips a loose one', () => {
    const raw = deflateSync(
      new TextEncoder().encode('BT 40 700 Td (Raw deflate fallback carries the text) Tj ET')
    );
    const rawResult = extractPdfDocumentPages(
      buildPdf(textPageObjects(latin1String(raw), '<< /Filter /FlateDecode >>'))
    );
    expect(rawResult.ok).toBe(true);
    expect(textOf(rawResult)).toBe('Raw deflate fallback carries the text');

    const corrupt = extractPdfDocumentPages(
      buildPdf(textPageObjects('this is not a zlib or deflate payload', '<< /Filter /FlateDecode >>'))
    );
    expect(corrupt.ok).toBe(false);
    expect(corrupt.errorMessage).toContain('No searchable text');

    const empty = extractPdfDocumentPages(
      buildPdf(textPageObjects('', '<< /Filter /FlateDecode >>'))
    );
    expect(empty.ok).toBe(false);
    expect(empty.errorMessage).toContain('No searchable text');

    const looseCorrupt = extractPdfDocumentPages(
      buildPdf(['/Type /Catalog', contentObject('also corrupt compressed bytes', '<< /Filter /FlateDecode >>')])
    );
    expect(looseCorrupt.ok).toBe(false);
    expect(looseCorrupt.errorMessage).toContain('No searchable text');
  });

  it('refuses a decompressed stream over the stream byte cap for both wrappers', () => {
    const big = new Uint8Array(8 * 1024 * 1024 + 1024).fill(65);
    const zlibPdf = extractPdfDocumentPages(
      buildPdf(
        textPageObjects(latin1String(zlibSync(big)), '<< /Filter /FlateDecode >>')
      )
    );
    expect(zlibPdf.ok).toBe(false);
    expect(zlibPdf.errorMessage).toContain('No searchable text');

    const deflatePdf = extractPdfDocumentPages(
      buildPdf(
        textPageObjects(latin1String(deflateSync(big)), '<< /Filter /FlateDecode >>')
      )
    );
    expect(deflatePdf.ok).toBe(false);
    expect(deflatePdf.errorMessage).toContain('No searchable text');
  });

  it('refuses a small stream that would expand to many times the cap, for both wrappers', () => {
    // F1 of the 2026-12-23 security audit: a few kilobytes of deflate can expand to far more
    // than the 8 MB cap. The streaming inflater must stop at the cap instead of expanding it all.
    const bomb = new Uint8Array(96 * 1024 * 1024);
    const zlibPdf = extractPdfDocumentPages(
      buildPdf(textPageObjects(latin1String(zlibSync(bomb)), '<< /Filter /FlateDecode >>'))
    );
    expect(zlibPdf.ok).toBe(false);
    expect(zlibPdf.errorMessage).toContain('No searchable text');

    const deflatePdf = extractPdfDocumentPages(
      buildPdf(textPageObjects(latin1String(deflateSync(bomb)), '<< /Filter /FlateDecode >>'))
    );
    expect(deflatePdf.ok).toBe(false);
    expect(deflatePdf.errorMessage).toContain('No searchable text');
  }, 20_000);

  it('trims a carriage return before endstream', () => {
    const pdf = buildPdf([
      '/Type /Catalog',
      '/Type /Page /MediaBox [0 0 612 792] /Contents 3 0 R',
      '<< >>\nstream\nBT 40 700 Td (Carriage return before endstream survives) Tj ET\r\nendstream',
    ]);
    const result = extractPdfDocumentPages(pdf);
    expect(result.ok).toBe(true);
    expect(textOf(result)).toBe('Carriage return before endstream survives');
  });

  it('reads literal escapes, comments, nested parentheses, dict brackets and unknown operators', () => {
    const content = [
      'BT',
      '% a comment line inside the text block',
      '<< /X 1 >>',
      '/F1 0 Tf',
      'Tf',
      '1 0 Tm',
      '5 Td',
      'TL',
      '0 0 Td',
      '0 TD',
      '-',
      '(Carriage \\r escape, \\q unknown and \\12z octal break) Tj',
      '0 -14 TD',
      '(Nested (inner (deep)) parens) Tj',
      '(Continuation \\\r\nline and \\\nnext line) Tj',
      '(Bare carriage \\\rX here) Tj',
      '(   ) Tj',
      '() \'',
      '() "',
      '<4> Tj',
      '(Some text after the odd hex) Tj',
      '<41017F42> Tj <FEFF0041000142> Tj',
      'q 1 0 0 1 5 5 cm',
      '<> Tj',
      '() Tj',
      '[(Hex in ) <546A> -300 ( array ) : +50 ] TJ',
      '(First block carries a long enough line for the page) Tj',
      'ET',
      'BT (abc\\ET',
      'BT (Unterminated hex after a long enough line here) Tj <4142 ET',
      'BT (Unclosed array after a long enough line here) Tj [(abc ET',
    ].join('\n');
    const result = extractPdfDocumentPages(buildPdf(textPageObjects(content)));
    expect(result.ok).toBe(true);
    const text = textOf(result);
    expect(text).toContain('Carriage');
    expect(text).toContain('Nested');
    expect(text).toContain('Continuation');
    expect(text).toContain('Bare carriage');
    expect(text).toContain('Hex in Tj array');
    expect(text).toContain('First block carries a long enough line for the page');
  });

  it('handles stream markers without endstream, page boxes and pages without contents', () => {
    const noEndstream = extractPdfDocumentPages(
      buildPdf([
        '/Type /Catalog',
        '/Type /Page /MediaBox [0 0 612 792] /Contents 3 0 R',
        '<< >>\nstream\nBT 40 700 Td (No closing marker means no stream) Tj ET',
      ])
    );
    expect(noEndstream.ok).toBe(false);
    expect(noEndstream.errorMessage).toContain('No searchable text');

    const noNewline = extractPdfDocumentPages(
      buildPdf([
        '/Type /Catalog',
        '/Type /Page /MediaBox [0 0 612 792] /Contents 3 0 R',
        '<< >>\nstream\nBT 40 700 Td (No newline before endstream marker here) Tj ETendstream',
      ])
    );
    expect(noNewline.ok).toBe(true);
    expect(textOf(noNewline)).toBe('No newline before endstream marker here');

    const pages = extractPdfDocumentPages(
      buildPdfEntries([
        { id: 1, body: '/Type /Catalog /Pages 2 0 R' },
        { id: 2, body: '/Type /Pages /Kids [3 0 R 4 0 R 5 0 R] /Count 3' },
        { id: 3, body: '/Type /Page /Contents 6 0 R' },
        { id: 4, body: '/Type /Page /MediaBox [0 0 10 10] /Contents 6 0 R' },
        { id: 5, body: '/Type /Page /MediaBox [0 0 612 792]' },
        { id: 6, body: contentObject('BT 40 700 Td (Page shape text is long enough to keep) Tj ET') },
      ])
    );
    expect(pages.ok).toBe(true);
    expect(pages.pages).toHaveLength(2);
    expect(pages.pages[0].width).toBe(792);
    expect(pages.pages[0].height).toBe(718);
    expect(pages.pages[1].width).toBe(792);
    expect(pages.pages[1].height).toBe(718);
  });

  it('reads a Contents array and skips a content reference to a missing stream', () => {
    const pdf = buildPdfEntries([
      { id: 1, body: '/Type /Catalog /Pages 2 0 R' },
      { id: 2, body: '/Type /Pages /Kids [3 0 R] /Count 1' },
      { id: 3, body: '/Type /Page /MediaBox [0 0 300 400] /Contents [4 0 R 5 0 R 6 0 R]' },
      { id: 4, body: contentObject('BT 10 300 Td (First half of the array page) Tj ET') },
      { id: 6, body: contentObject('BT 10 280 Td (second half of the array page) Tj ET') },
    ]);
    const result = extractPdfDocumentPages(pdf);
    expect(result.ok).toBe(true);
    expect(result.pages[0].width).toBe(300);
    expect(result.pages[0].height).toBe(400);
    expect(textOf(result)).toBe('First half of the array page\nsecond half of the array page');
  });

  it('fills default scan dimensions and skips images without a JPEG frame', () => {
    const noDims = extractPdfDocumentPages(
      buildPdf([
        '/Type /Catalog',
        `<< /Subtype /Image /DCTDecode >>\nstream\n${latin1String(largeJpeg)}\nendstream`,
      ])
    );
    expect(noDims.ok).toBe(true);
    expect(noDims.pages[0].width).toBe(1200);
    expect(noDims.pages[0].height).toBe(900);

    const noSoi = extractPdfDocumentPages(
      buildPdf([
        '/Type /Catalog',
        `<< /Subtype /Image /DCTDecode >>\nstream\n${'not-a-jpeg'.repeat(200)}\nendstream`,
      ])
    );
    expect(noSoi.ok).toBe(false);
    expect(noSoi.errorMessage).toContain('No searchable text');

    const shortFrame = new Uint8Array(500);
    shortFrame[0] = 0xff;
    shortFrame[1] = 0xd8;
    shortFrame[498] = 0xff;
    shortFrame[499] = 0xd9;
    const tooShort = extractPdfDocumentPages(
      buildPdf([
        '/Type /Catalog',
        `<< /Subtype /Image /DCTDecode >>\nstream\n${latin1String(shortFrame)}\nendstream`,
      ])
    );
    expect(tooShort.ok).toBe(false);
    expect(tooShort.errorMessage).toContain('No searchable text');

    const noEnd = largeJpeg.slice();
    noEnd[noEnd.length - 2] = 0x00;
    noEnd[noEnd.length - 1] = 0x00;
    const noEndMarker = extractPdfDocumentPages(
      buildPdf([
        '/Type /Catalog',
        `<< /Subtype /Image /DCTDecode >>\nstream\n${latin1String(noEnd)}\nendstream`,
      ])
    );
    expect(noEndMarker.ok).toBe(true);
    expect(noEndMarker.pages[0].kind).toBe('raster_jpeg');
  });
});
