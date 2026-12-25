/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * PART 1 — FOR HUMANS: These cases feed the offline PDF reader small, hand-built PDF files and read
 * back exactly what a caller sees: the page text, the page size, the embedded scan image, or the one
 * sentence explaining why the file could not be read.
 * PART 2 — FOR AI / DEVELOPERS:
 *
 * Every fixture is an inline PDF byte string built here, so the module's object parser, stream
 * decompressor, text-placement walker and image trimmer all run for real: uncompressed and
 * Flate-compressed content streams, several content refs per page, a page tree with no page objects,
 * hex and escaped literals, a truncated xref, an encrypted file, a non-PDF blob, an embedded JPEG and
 * the byte/page scan limits. No fixture is shared with the domain facade's tests.
 */

import { deflateSync, zlibSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import {
  MAX_PDF_SCAN_PAGES,
  extractPdfDocumentPages,
  type PdfExtractionResult,
} from '../pdfDocumentExtractor';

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

/** A complete-enough PDF: header, objects, a trailer and (deliberately) no usable xref table. */
const buildPdf = (objects: string[]): Uint8Array =>
  latin1Bytes(
    ['%PDF-1.4', ...objects.map((body, index) => `${index + 1} 0 obj\n${body}\nendobj`), 'trailer\n<< /Root 1 0 R >>', '%%EOF'].join(
      '\n'
    )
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

describe('Engine pdfDocumentExtractor input guards', () => {
  it('refuses an empty file and a file without a PDF header', () => {
    expect(extractPdfDocumentPages(new Uint8Array(0))).toEqual({
      ok: false,
      pages: [],
      isEncrypted: false,
      warnings: [],
      errorMessage: 'Selected PDF file is empty (0 bytes).',
    });

    const notPdf = extractPdfDocumentPages(latin1Bytes('just a text file, nothing to see'));
    expect(notPdf.ok).toBe(false);
    expect(notPdf.errorMessage).toBe('File does not start with a valid %PDF header.');
    expect(notPdf.pages).toEqual([]);
  });

  it('refuses a file over the byte limit and names the limit in the message', () => {
    const oversized = extractPdfDocumentPages(buildPdf(textPageObjects('BT ET')), { maxBytes: 20 });
    expect(oversized.ok).toBe(false);
    expect(oversized.errorMessage).toContain('PDF exceeds the 0 MB mobile scan limit');
    expect(oversized.errorMessage).toContain('export individual pages as JPG/PNG');
  });

  it('reports an encrypted file with the default copy and with the caller-supplied copy', () => {
    const encrypted = buildPdf([
      '/Type /Catalog /Pages 2 0 R',
      '/Encrypt 9 0 R',
      ...textPageObjects('BT ET').slice(1),
    ]);

    const defaultCopy = extractPdfDocumentPages(encrypted);
    expect(defaultCopy.ok).toBe(false);
    expect(defaultCopy.isEncrypted).toBe(true);
    expect(defaultCopy.errorMessage).toContain('password-protected or encrypted');

    const customCopy = extractPdfDocumentPages(encrypted, {
      encryptedErrorMessage: 'Unlock the PDF in another app, then scan the page image.',
    });
    expect(customCopy.errorMessage).toBe('Unlock the PDF in another app, then scan the page image.');
  });

  it('explains that a file with no text and no scan has nothing to read', () => {
    const result = extractPdfDocumentPages(
      buildPdf(['/Type /Catalog', '/Type /Page /MediaBox [0 0 612 792]'])
    );
    expect(result.ok).toBe(false);
    expect(result.pages).toEqual([]);
    expect(result.errorMessage).toBe(
      'No searchable text or embedded JPEG page scans were found in this PDF (it may use CCITT/JBIG2 fax compression or vector outlines). Take a screenshot or export the page as JPG/PNG and scan it here.'
    );
  });
});

describe('Engine pdfDocumentExtractor vector text pages', () => {
  it('reads an uncompressed content stream and reports the MediaBox size with positioned words', () => {
    const result = extractPdfDocumentPages(
      buildPdf(
        textPageObjects('BT /F1 14 Tf 72 700 Td (Quarterly ledger summary for the barn) Tj ET')
      )
    );

    expect(result.ok).toBe(true);
    expect(result.pages).toHaveLength(1);
    const page = result.pages[0];
    expect(page.kind).toBe('vector_text');
    expect(page.pageIndex).toBe(0);
    expect(page.width).toBe(612);
    expect(page.height).toBe(792);
    expect(page.rawText).toBe('Quarterly ledger summary for the barn');
    expect(page.words?.map((word) => word.text)).toEqual([
      'Quarterly',
      'ledger',
      'summary',
      'for',
      'the',
      'barn',
    ]);
    const firstWord = page.words?.[0];
    expect(firstWord?.x0).toBeGreaterThanOrEqual(0);
    expect(firstWord?.x1 ?? 0).toBeGreaterThan(firstWord?.x0 ?? 0);
    expect(firstWord?.y1 ?? 0).toBeGreaterThan(firstWord?.y0 ?? 0);
  });

  it('decompresses a Flate-encoded content stream before reading its text', () => {
    const content = 'BT /F1 11 Tf 40 640 Td (Compressed stream body reads fine) Tj ET';
    const compressed = latin1String(zlibSync(new TextEncoder().encode(content)));

    const result = extractPdfDocumentPages(
      buildPdf(textPageObjects(compressed, '<< /Filter /FlateDecode >>'))
    );

    expect(result.ok).toBe(true);
    expect(textOf(result)).toBe('Compressed stream body reads fine');
  });

  it('accepts a bare deflate stream as well as a zlib-wrapped one', () => {
    const content = 'BT 30 660 Td (Raw deflate stream body reads too) Tj ET';
    const rawDeflate = latin1String(deflateSync(new TextEncoder().encode(content)));

    const result = extractPdfDocumentPages(
      buildPdf(textPageObjects(rawDeflate, '<< /Filter /FlateDecode >>'))
    );

    expect(result.ok).toBe(true);
    expect(textOf(result)).toBe('Raw deflate stream body reads too');
  });

  it('reads a PDF larger than the latin1 chunk size without losing text', () => {
    const padding = `% ${'lorem ipsum dolor sit amet '.repeat(2_000)}\n`;
    const objects = [
      '/Type /Catalog',
      `/Type /Page /MediaBox [0 0 612 792] /Contents 3 0 R\n${padding.trim()}`,
      contentObject('BT 30 660 Td (Large PDF still reads its one text line) Tj ET'),
    ];

    const result = extractPdfDocumentPages(buildPdf(objects));

    expect(result.ok).toBe(true);
    expect(textOf(result)).toBe('Large PDF still reads its one text line');
  });

  it('concatenates several content refs for one page in the order the page lists them', () => {
    const objects = [
      '/Type /Catalog',
      '/Type /Pages /Kids [3 0 R] /Count 1',
      '/Type /Page /MediaBox [0 0 300 400] /Contents [4 0 R 5 0 R]',
      contentObject('BT 10 300 Td (First stream half) Tj ET'),
      contentObject('BT 10 280 Td (second stream half) Tj ET'),
    ];

    const result = extractPdfDocumentPages(buildPdf(objects));

    expect(result.ok).toBe(true);
    expect(result.pages[0].width).toBe(300);
    expect(result.pages[0].height).toBe(400);
    expect(textOf(result)).toBe('First stream half\nsecond stream half');
  });

  it('reads hex strings, escaped literals, TJ kerning gaps and the quote text operators', () => {
    const content = [
      'BT',
      '/F1 12 Tf',
      '72 720 Td',
      '<48656C6C6F20776F726C642066726F6D20686578> Tj',
      '0 -14 TD',
      '(Line with \\n newline and \\050parenthesised\\051 text) Tj',
      '0 -14 Td',
      '[(Tight) -300 (kerning) -300 (pair)] TJ',
      '14 TL',
      'T*',
      '(First quoted line of the block) \'',
      '2 2 (Second quoted line of the block) "',
      'ET',
    ].join(' ');

    const result = extractPdfDocumentPages(buildPdf(textPageObjects(content)));
    const text = textOf(result);

    expect(result.ok).toBe(true);
    expect(text).toContain('Hello world from hex');
    expect(text).toContain('parenthesised');
    expect(text).toContain('Tight kerning pair');
    expect(text).toContain('First quoted line of the block');
    expect(text).toContain('Second quoted line of the block');
    // TD also sets the leading, so the T* line sits below the quoted block's start.
    const second = result.pages[0].words?.find((word) => word.text === 'Second');
    const first = result.pages[0].words?.find((word) => word.text === 'First');
    expect((second?.y0 ?? 0) > (first?.y0 ?? 0)).toBe(true);
  });

  it('decodes a UTF-16BE hex literal into readable text', () => {
    // "Hello wide world, one line" as UTF-16BE with the byte-order mark the parser looks for.
    const utf16Hex = 'FEFF00480065006C006C006F0020007700690064006500200077006F0072006C0064002C0020006F006E00650020006C0069006E0065';
    const result = extractPdfDocumentPages(
      buildPdf(textPageObjects(`BT 20 700 Td <${utf16Hex}> Tj ET`))
    );
    expect(textOf(result)).toBe('Hello wide world, one line');
  });

  it('falls back to a landscape letter page when the MediaBox is unusable', () => {
    const objects = [
      '/Type /Catalog',
      '/Type /Page /MediaBox [0 0 10 10] /Contents 3 0 R',
      contentObject('BT 30 100 Td (Tiny media box still yields a page) Tj ET'),
    ];
    const result = extractPdfDocumentPages(buildPdf(objects));
    expect(result.pages[0].width).toBe(792);
    expect(result.pages[0].height).toBe(612);
  });

  it('drops a page whose readable text is shorter than a useful snippet', () => {
    const result = extractPdfDocumentPages(buildPdf(textPageObjects('BT 10 700 Td (hi) Tj ET')));
    expect(result.ok).toBe(false);
    expect(result.errorMessage).toContain('No searchable text or embedded JPEG page scans');
  });

  it('reads a text stream when the PDF has no page objects at all', () => {
    const objects = [
      '/Type /Catalog',
      contentObject('BT 50 500 Td (Content stream without a page object) Tj ET'),
    ];
    const result = extractPdfDocumentPages(buildPdf(objects));
    expect(result.ok).toBe(true);
    expect(result.pages[0].pageIndex).toBe(0);
    expect(result.pages[0].width).toBe(792);
    expect(result.pages[0].height).toBe(612);
    expect(textOf(result)).toBe('Content stream without a page object');
  });

  it('scans only the first pages of a long PDF and says so in its warnings', () => {
    const objects: string[] = ['/Type /Catalog', '/Type /Pages /Kids [] /Count 7'];
    for (let page = 0; page < 7; page++) {
      const pageObjId = objects.length + 1;
      const contentObjId = pageObjId + 1;
      objects.push(`/Type /Page /MediaBox [0 0 612 792] /Contents ${contentObjId} 0 R`);
      objects.push(
        contentObject(`BT 40 700 Td (Document body line number ${page + 1} of seven) Tj ET`)
      );
    }

    const result = extractPdfDocumentPages(buildPdf(objects));

    expect(result.ok).toBe(true);
    expect(result.pages).toHaveLength(MAX_PDF_SCAN_PAGES);
    expect(result.warnings).toEqual([
      `PDF has 7 pages; scanned the first ${MAX_PDF_SCAN_PAGES} pages to protect mobile memory.`,
    ]);
  });

  it('honours a smaller page limit from the caller', () => {
    const objects = [
      '/Type /Catalog',
      '/Type /Page /MediaBox [0 0 612 792] /Contents 3 0 R',
      contentObject('BT 40 700 Td (Page one carries enough readable text) Tj ET'),
      '/Type /Page /MediaBox [0 0 612 792] /Contents 5 0 R',
      contentObject('BT 40 700 Td (Page two carries enough readable text) Tj ET'),
    ];

    const result = extractPdfDocumentPages(buildPdf(objects), { maxPages: 1 });

    expect(result.pages).toHaveLength(1);
    expect(textOf(result)).toBe('Page one carries enough readable text');
    expect(result.warnings).toEqual(['PDF has 2 pages; scanned the first 1 pages to protect mobile memory.']);
  });
});

describe('Engine pdfDocumentExtractor embedded page scans', () => {
  const jpegBytes = (() => {
    const bytes = new Uint8Array(1400);
    bytes[0] = 0xff;
    bytes[1] = 0xd8;
    for (let i = 2; i < bytes.length - 2; i++) bytes[i] = (i * 7) & 0xfe;
    bytes[bytes.length - 2] = 0xff;
    bytes[bytes.length - 1] = 0xd9;
    return bytes;
  })();

  it('returns the embedded JPEG scan when the PDF has no readable text', () => {
    const objects = [
      '/Type /Catalog',
      `<< /Subtype /Image /DCTDecode /Width 1200 /Height 900 >>\nstream\n${latin1String(jpegBytes)}\nendstream`,
    ];

    const result = extractPdfDocumentPages(buildPdf(objects));

    expect(result.ok).toBe(true);
    expect(result.pages).toHaveLength(1);
    const page = result.pages[0];
    expect(page.kind).toBe('raster_jpeg');
    expect(page.width).toBe(1200);
    expect(page.height).toBe(900);
    expect(page.jpegBytes?.[0]).toBe(0xff);
    expect(page.jpegBytes?.[1]).toBe(0xd8);
    expect(page.jpegBytes?.at(-1)).toBe(0xd9);
    expect(page.jpegBytes?.byteLength ?? 0).toBeGreaterThanOrEqual(1024);
  });

  it('skips icon-sized images so a logo is never mistaken for a scanned page', () => {
    const objects = [
      '/Type /Catalog',
      `<< /Subtype /Image /DCTDecode /Width 64 /Height 900 >>\nstream\n${latin1String(jpegBytes)}\nendstream`,
    ];

    const result = extractPdfDocumentPages(buildPdf(objects));

    expect(result.ok).toBe(false);
    expect(result.pages).toEqual([]);
  });

  it('ignores a DCT stream that does not carry a usable JPEG frame', () => {
    const objects = [
      '/Type /Catalog',
      `<< /Subtype /Image /DCTDecode /Width 1200 /Height 900 >>\nstream\n${'not-a-jpeg'.repeat(200)}\nendstream`,
    ];

    const result = extractPdfDocumentPages(buildPdf(objects));

    expect(result.ok).toBe(false);
    expect(result.errorMessage).toContain('No searchable text or embedded JPEG page scans');
  });

  it('prefers readable text over the image when a page carries both', () => {
    const objects = [
      '/Type /Catalog',
      '/Type /Pages /Kids [2 0 R] /Count 1',
      '/Type /Page /MediaBox [0 0 612 792] /Contents 4 0 R',
      contentObject('BT 40 700 Td (Text layer wins over the background scan) Tj ET'),
      `<< /Subtype /Image /DCTDecode /Width 1200 /Height 900 >>\nstream\n${latin1String(jpegBytes)}\nendstream`,
    ];

    const result = extractPdfDocumentPages(buildPdf(objects));

    expect(result.pages).toHaveLength(1);
    expect(result.pages[0].kind).toBe('vector_text');
    expect(textOf(result)).toBe('Text layer wins over the background scan');
  });
});

describe('batch 3 security bounds (Helium 5.1)', () => {
  it('detects /Encrypt in the trailer past 200 KB', () => {
    const filler = 'x'.repeat(210_000);
    const pdf = latin1Bytes(`%PDF-1.4\n%${filler}\ntrailer\n<< /Root 1 0 R /Encrypt 9 0 R >>\n%%EOF`);
    const result = extractPdfDocumentPages(pdf);
    expect(result.isEncrypted).toBe(true);
    expect(result.ok).toBe(false);
  });

  it('a huge placement count does not overflow the call stack', () => {
    const line = 'BT /F1 12 Tf 72 720 Td (Some readable pedigree text here) Tj ET\n';
    const objects = textPageObjects(line.repeat(250_000));
    const result = extractPdfDocumentPages(buildPdf(objects));
    expect(result.ok).toBe(true);
  });

  it('duplicate content refs are inflated once, not per reference', () => {
    const content = 'BT /F1 12 Tf 72 720 Td (Duplicated content stream text) Tj ET';
    const objects = [
      '/Type /Catalog /Pages 2 0 R',
      '/Type /Pages /Kids [3 0 R] /Count 1',
      `/Type /Page /MediaBox [0 0 612 792] /Contents [${'4 0 R '.repeat(50)}]`,
      contentObject(content),
    ];
    const result = extractPdfDocumentPages(buildPdf(objects));
    expect(result.ok).toBe(true);
    expect(textOf(result).match(/Duplicated/g)).toHaveLength(1);
  });
});
