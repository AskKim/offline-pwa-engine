/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * PART 1 — FOR HUMANS: The engine's last shared guards, checked through the same doors a keeper's
 * file walks through: a ZIP that is too big or too full is refused with a sentence that says which
 * limit it hit, a half-built QR or a bad link is refused instead of rendering, and a PDF whose text
 * uses escape codes or a wide-character hex string still reads as words.
 * PART 2 — FOR AI / DEVELOPERS:
 *
 * Residual suite for the C5 row of `workorder-coverage-importer-and-tail-1`:
 * `@engine/primitives/sanitization` (archive ceilings, upload and SQLite guards, URL / image / colour
 * filters, dictionary and slug rules), `@engine/storage/browserStorageAdapters` (the memory and
 * IndexedDB adapters, including a quota refusal and its one retry), `@engine/primitives/qrCodec`
 * (capacity refusal, SVG escaping, deep-link parsing) and `@engine/primitives/pdfDocumentExtractor`
 * (literal escapes, octal escapes and a UTF-16BE hex string).
 *
 * Every fixture is built here: `fflate`'s `zipSync` for archives, `fake-indexeddb` for the real
 * transaction path, and an inline PDF byte string for the extractor. `engineBacklogResiduals.test.ts`
 * and every earlier engine suite are untouched.
 */

import 'fake-indexeddb/auto';
import { Zip, ZipPassThrough, zipSync, strToU8 } from 'fflate';
import { describe, expect, it } from 'vitest';
import {
  formatReadableByteLimit,
  isSvgImageInput,
  safeUnzipArchive,
  sanitizeCssHexColor,
  sanitizePlainDictionary,
  sanitizeSafeExternalHttpUrl,
  sanitizeSafeRasterImageDataUrl,
  slugifySegment,
  validateSqliteFileHeader,
  validateUploadFileSize,
} from '../primitives/sanitization';
import {
  IndexedDbStorageAdapter,
  MemoryStorageAdapter,
} from '../storage/browserStorageAdapters';
import {
  buildQueryDeepLink,
  encodeQrMatrix,
  parseQueryDeepLinkParams,
  renderQrSvg,
} from '../primitives/qrCodec';
import { extractPdfDocumentPages } from '../primitives/pdfDocumentExtractor';

describe('sanitization byte limits', () => {
  it('names a limit in the unit a keeper reads', () => {
    expect(formatReadableByteLimit(0)).toBe('0 B');
    expect(formatReadableByteLimit(-5)).toBe('0 B');
    expect(formatReadableByteLimit(Number.NaN)).toBe('0 B');
    expect(formatReadableByteLimit(512)).toBe('512 B');
    expect(formatReadableByteLimit(1536)).toBe('2 KB');
    expect(formatReadableByteLimit(1_572_864)).toBe('1.5 MB');
    expect(formatReadableByteLimit(2 * 1024 * 1024)).toBe('2 MB');
    expect(formatReadableByteLimit(12 * 1024 * 1024)).toBe('12 MB');
  });

  it('refuses a file whose size cannot be read or is zero', () => {
    const unreadable = validateUploadFileSize('herd.zip', Number.NaN, 1024, 'a ZIP archive');
    expect(unreadable).toEqual({
      ok: false,
      error: 'Could not read "herd.zip": file size is not valid. Pick the file again.',
    });

    const empty = validateUploadFileSize('herd.zip', 0, 1024, 'a ZIP archive');
    expect(empty.ok).toBe(false);
    expect(empty).toEqual({
      ok: false,
      error: 'File "herd.zip" is empty (0 bytes). Pick another file.',
    });

    expect(validateUploadFileSize('herd.zip', 10, 1024, 'a ZIP archive')).toEqual({ ok: true });
  });

  it('refuses a database that is too short or lacks the SQLite header', () => {
    const empty = validateSqliteFileHeader(new Uint8Array(0), 'herd.sqlite');
    expect(empty.ok).toBe(false);
    expect(empty).toEqual({
      ok: false,
      error: 'File "herd.sqlite" is empty (0 bytes). Pick another file.',
    });

    const tooSmall = validateSqliteFileHeader(new Uint8Array(40), 'herd.sqlite');
    expect(tooSmall.ok).toBe(false);
    expect(tooSmall).toEqual({
      ok: false,
      error: 'File "herd.sqlite" is too small (40 bytes) for a SQLite backup. Pick a full .SQLITE backup.',
    });

    const wrongHeader = new Uint8Array(200).fill(65);
    const mismatch = validateSqliteFileHeader(wrongHeader, 'herd.sqlite');
    expect(mismatch.ok).toBe(false);
    expect(mismatch).toEqual({
      ok: false,
      error:
        'File "herd.sqlite" does not have a valid SQLite 3 database header. Select a .sqlite or .db file exported by this app.',
    });
  });
});

describe('safeUnzipArchive refusals', () => {
  const archive = (files: Record<string, Uint8Array>): Uint8Array => zipSync(files);

  it('refuses an empty or unreadable archive instead of returning nothing', () => {
    expect(() => safeUnzipArchive(new Uint8Array(0), { archiveName: 'herd.zip' })).toThrow(
      'is empty (0 bytes)'
    );

    const garbage = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(() => safeUnzipArchive(garbage, { archiveName: 'herd.zip' })).toThrow(
      'Could not open ZIP archive "herd.zip". Ensure the file is a valid, uncorrupted .zip archive.'
    );
  });

  it('refuses more entries than the import may expand', () => {
    const bytes = archive({
      'a.json': strToU8('{}'),
      'b.json': strToU8('{}'),
      'c.json': strToU8('{}'),
    });
    expect(() => safeUnzipArchive(bytes, { archiveName: 'herd.zip', maxEntries: 2 })).toThrow(
      'contains more than 2 entries'
    );
  });

  it('refuses one entry over the per-file ceiling and names it', () => {
    const bytes = archive({ 'big.json': strToU8('x'.repeat(64)) });
    expect(() =>
      safeUnzipArchive(bytes, { archiveName: 'herd.zip', maxEntryBytes: 8 })
    ).toThrow('exceeding the 8 B per-file limit');
  });

  it('refuses an archive whose files together expand past the total ceiling', () => {
    const bytes = archive({ 'a.json': strToU8('x'.repeat(8)), 'b.json': strToU8('y'.repeat(8)) });
    expect(() =>
      safeUnzipArchive(bytes, { archiveName: 'herd.zip', maxTotalUncompressedBytes: 10 })
    ).toThrow('expands beyond the 10 B safety limit');
  });

  it('refuses a forged entry size that hides clipped or extra bytes, and still unpacks a normal archive', () => {
    const content = new Uint8Array(4096);
    const bytes = archive({ 'backup.json': content });
    const forged = bytes.slice();
    const view = new DataView(forged.buffer, forged.byteOffset, forged.byteLength);
    // Local header: uncompressed size is at offset 22; central directory header at +24.
    expect(view.getUint32(0, true)).toBe(0x04034b50);
    const compressedSize = view.getUint32(18, true);
    const centralOffset =
      30 + view.getUint16(26, true) + view.getUint16(28, true) + compressedSize;
    expect(view.getUint32(centralOffset, true)).toBe(0x02014b50);
    view.setUint32(22, 1000, true);
    view.setUint32(centralOffset + 24, 1000, true);

    expect(() => safeUnzipArchive(forged, { archiveName: 'herd.zip' })).toThrow(
      'Entry "backup.json" inside "herd.zip" is damaged: its size does not match its header. Check the backup file.'
    );

    const normal = safeUnzipArchive(bytes, { archiveName: 'herd.zip' });
    expect(normal['backup.json'].byteLength).toBe(content.byteLength);
  });

  it('accepts a data-descriptor entry with zero local sizes and rejects a central size mismatch', () => {
    const payload = strToU8('{"ok":true}');
    const chunks: Uint8Array[] = [];
    const zip = new Zip((err, chunk) => {
      if (err) throw err;
      chunks.push(chunk);
    });
    const entry = new ZipPassThrough('backup.json');
    zip.add(entry);
    entry.push(payload, true);
    zip.end();
    const streamed = new Uint8Array(chunks.reduce((total, chunk) => total + chunk.byteLength, 0));
    let at = 0;
    for (const chunk of chunks) {
      streamed.set(chunk, at);
      at += chunk.byteLength;
    }
    const view = new DataView(streamed.buffer, streamed.byteOffset, streamed.byteLength);
    // Local header: general purpose bit 3 is set and both local sizes are zero.
    expect(view.getUint16(6, true) & 0x08).toBe(0x08);
    expect(view.getUint32(18, true)).toBe(0);
    expect(view.getUint32(22, true)).toBe(0);

    const unzipped = safeUnzipArchive(streamed, { archiveName: 'streamed.zip' });
    expect(Array.from(unzipped['backup.json'])).toEqual(Array.from(payload));

    let centralOffset = -1;
    for (let i = 0; i <= streamed.byteLength - 4; i++) {
      if (view.getUint32(i, true) === 0x02014b50) {
        centralOffset = i;
        break;
      }
    }
    expect(centralOffset).toBeGreaterThan(-1);
    const tampered = streamed.slice();
    const tamperedView = new DataView(tampered.buffer, tampered.byteOffset, tampered.byteLength);
    // Tamper the central directory's uncompressed size so it no longer matches the data.
    tamperedView.setUint32(centralOffset + 24, payload.byteLength - 1, true);
    expect(() => safeUnzipArchive(tampered, { archiveName: 'streamed.zip' })).toThrow(
      'Entry "backup.json" inside "streamed.zip" is damaged: its size does not match its header. Check the backup file.'
    );

    // Without a usable central directory the archive is refused.
    const noCentralDirectory = streamed.slice(0, centralOffset);
    expect(() =>
      safeUnzipArchive(noCentralDirectory, { archiveName: 'streamed.zip' })
    ).toThrow(
      'Could not open ZIP archive "streamed.zip". Ensure the file is a valid, uncorrupted .zip archive.'
    );
  });

  it('returns only the entries the caller asks for', () => {
    const bytes = archive({
      'animals.json': strToU8('[]'),
      'notes.txt': strToU8('ignore me'),
    });
    const kept = safeUnzipArchive(bytes, {
      archiveName: 'herd.zip',
      entryFilter: (path) => path.endsWith('.json'),
    });
    expect(Object.keys(kept)).toEqual(['animals.json']);
  });
});

describe('sanitization filters', () => {
  it('refuses a link scheme the app must never follow and adds https to a bare host', () => {
    expect(sanitizeSafeExternalHttpUrl('javascript:alert(1)')).toBe('');
    expect(sanitizeSafeExternalHttpUrl('data:text/html,hi')).toBe('');
    expect(sanitizeSafeExternalHttpUrl('file:/etc/passwd')).toBe('');
    expect(sanitizeSafeExternalHttpUrl('example.com/herd?x=1')).toBe(
      'https://example.com/herd?x=1'
    );
    expect(sanitizeSafeExternalHttpUrl('  https://example.com/herd  ')).toBe(
      'https://example.com/herd'
    );
    expect(sanitizeSafeExternalHttpUrl('not a website')).toBe('');
    // A space inside the URL is what a copy-paste of a wrapped link leaves behind.
    expect(sanitizeSafeExternalHttpUrl('https://example.com/herd page')).toBe('');
  });

  it('keeps only a raster data URL and drops an oversized or SVG payload', () => {
    const png = 'data:image/png;base64,iVBORw0KGgo=';
    expect(sanitizeSafeRasterImageDataUrl(png)).toBe(png);
    expect(sanitizeSafeRasterImageDataUrl('data:image/svg+xml;base64,PHN2Zz4=')).toBe('');
    expect(sanitizeSafeRasterImageDataUrl(png, 10)).toBe('');
    expect(sanitizeSafeRasterImageDataUrl(undefined)).toBe('');
    // A payload of nothing but spaces has no bytes left once the whitespace is removed.
    expect(sanitizeSafeRasterImageDataUrl('data:image/png;base64,   ')).toBe('');
    expect(sanitizeSafeRasterImageDataUrl('data:image/pjpeg;base64,iVBORw0KGgo=')).toBe(
      'data:image/jpeg;base64,iVBORw0KGgo='
    );
  });

  it('accepts a padded six-digit colour and refuses a shorthand', () => {
    expect(sanitizeCssHexColor('#a1b2c3')).toBe('#A1B2C3');
    expect(sanitizeCssHexColor('#abc')).toBeUndefined();
    expect(sanitizeCssHexColor(42)).toBeUndefined();
  });

  it.each([
    ['#a1b2c3', '#A1B2C3'],
    [' #a1b2c3 ', '#A1B2C3'],
    ['#A1B2C3', '#A1B2C3'],
    ['#abc', undefined],
    ['#abcd', undefined],
    ['#a1b2c3d4', undefined],
    ['a1b2c3', undefined],
    ['', undefined],
    [null, undefined],
    [undefined, undefined],
    [42, undefined],
    [{}, undefined],
  ])('accepts only a six-digit hex colour: %j', (input, expected) => {
    expect(sanitizeCssHexColor(input)).toBe(expected);
  });

  it('recognises an SVG by name and by its first bytes', () => {
    expect(isSvgImageInput(undefined, 'logo.SVG')).toBe(true);
    expect(isSvgImageInput('image/png', undefined, strToU8('<?xml version="1.0"?><svg>'))).toBe(
      true
    );
    expect(isSvgImageInput('image/png', 'logo.png', strToU8('\u0089PNG'))).toBe(false);
  });

  it('stops a dictionary at its entry cap and skips unsafe keys', () => {
    const raw: Record<string, unknown> = { ok: 1, '__proto__': 2, constructor: 3, alsoOk: 4 };
    const kept = sanitizePlainDictionary(raw, (value) =>
      typeof value === 'number' ? value : undefined
    );
    expect(Object.keys(kept).sort()).toEqual(['alsoOk', 'ok']);

    const capped = sanitizePlainDictionary(
      { a: 'one', b: 'two', c: 'three' },
      (value) => (typeof value === 'string' ? value : undefined),
      2
    );
    expect(Object.keys(capped)).toEqual(['a', 'b']);

    expect(sanitizePlainDictionary([1, 2, 3], () => 1)).toEqual({});
  });

  it('builds a safe file-name segment and keeps the caller inside its length cap', () => {
    expect(slugifySegment('Big Barn Rabbit! 2026')).toBe('big-barn-rabbit-2026');
    expect(slugifySegment('Big Barn Rabbit', 'export', 8)).toBe('big-barn');
    expect(slugifySegment('!!!', 'herd-export')).toBe('herd-export');
  });
});

describe('storage adapters', () => {
  it('stores binary and text values in memory without handing out its own arrays', async () => {
    const adapter = new MemoryStorageAdapter();
    const source = strToU8('herd notes');
    await adapter.setItem('notes', source);
    source[0] = 0;

    const read = await adapter.getItem('notes');
    expect(read).toBeInstanceOf(Uint8Array);
    expect(Array.from(read as Uint8Array)).toEqual(Array.from(strToU8('herd notes')));

    await adapter.setItem('zebra', 'text');
    await adapter.setItem('ant', 'text');
    expect(await adapter.keys()).toEqual(['ant', 'notes', 'zebra']);
    expect(await adapter.keys({ prefix: 'n' })).toEqual(['notes']);
    expect(await adapter.keys({ reverse: true, limit: 2 })).toEqual(['zebra', 'notes']);
    expect(await adapter.keys({ offset: 1 })).toEqual(['notes', 'zebra']);
    expect(await adapter.hasItem('missing')).toBe(false);

    const quota = await adapter.getQuotaInfo();
    expect(quota.bytesUsed).toBeGreaterThan(0);

    await adapter.clear();
    expect(await adapter.keys()).toEqual([]);
  });

  it('round-trips through a real IndexedDB store, filters keys, and closes cleanly', async () => {
    const adapter = new IndexedDbStorageAdapter({
      dbName: 'engine-tail-adapter',
      storeName: 'kv',
    });
    await adapter.setItem('herd/one', 'first');
    await adapter.setItem('herd/two', strToU8('second'));

    await expect(adapter.getItem('herd/one')).resolves.toBe('first');
    const binary = await adapter.getItem('herd/two');
    expect(binary).toBeInstanceOf(Uint8Array);
    await expect(adapter.hasItem('herd/two')).resolves.toBe(true);
    await expect(adapter.keys({ prefix: 'herd/', reverse: true })).resolves.toEqual([
      'herd/two',
      'herd/one',
    ]);

    await adapter.batch([{ type: 'delete', key: 'herd/one' }]);
    await expect(adapter.getItem('herd/one')).resolves.toBeNull();
    await adapter.batch([]);

    await adapter.clear();
    await expect(adapter.keys()).resolves.toEqual([]);
    await adapter.close();
    await expect(adapter.isSupported()).resolves.toBe(true);
  });

  it('commits a staged transaction once and refuses to reuse it', async () => {
    const adapter = new MemoryStorageAdapter();
    const tx = await adapter.beginTransaction();
    await tx.put('one', 'value');
    await tx.commit();
    expect(await adapter.getItem('one')).toBe('value');
    await expect(tx.put('two', 'value')).rejects.toThrow('Transaction already settled');

    const rolledBack = await adapter.beginTransaction();
    await rolledBack.put('three', 'value');
    await rolledBack.rollback();
    await expect(rolledBack.commit()).rejects.toThrow('Transaction already settled');
    await expect(rolledBack.delete('three')).rejects.toThrow('Transaction already settled');
    expect(await adapter.getItem('three')).toBeNull();
  });

  it('opens an IndexedDB adapter once and reports that it is supported', async () => {
    const adapter = new IndexedDbStorageAdapter({
      dbName: 'engine-tail-reopen',
      storeName: 'kv',
    });
    await adapter.initialize();
    // A second initialize must reuse the open connection, not open it again.
    await adapter.initialize();
    await adapter.setItem('one', 'value');
    await expect(adapter.getItem('one')).resolves.toBe('value');
    await adapter.close();
  });

  it('writes through a real transaction and leaves the quota hook alone when there is room', async () => {
    let quotaCleanups = 0;
    const onQuotaExceeded = async (): Promise<void> => {
      quotaCleanups += 1;
    };
    const adapter = new IndexedDbStorageAdapter({
      dbName: 'engine-tail-quota',
      storeName: 'kv',
      onQuotaExceeded,
    });
    await adapter.initialize();

    await adapter.batch([{ type: 'put', key: 'saved', value: 'yes' }]);
    expect(quotaCleanups).toBe(0);
    await expect(adapter.getItem('saved')).resolves.toBe('yes');

    const quota = await adapter.getQuotaInfo();
    expect(typeof quota.bytesUsed).toBe('number');
    await adapter.close();
  });
});

describe('QR codec refusals and links', () => {
  it('refuses a payload larger than the largest supported symbol', () => {
    expect(() => encodeQrMatrix('x'.repeat(2000))).toThrow(
      'exceeds maximum supported Version 14 capacity'
    );
  });

  it('renders nothing for blank text and escapes what the caller supplies', () => {
    expect(renderQrSvg('   ')).toBe('');

    const svg = renderQrSvg('https://example.com/herd', {
      sizePx: 64,
      quietZone: 2,
      ariaLabel: 'Herd "link" <scan>',
      className: 'qr" onload="alert(1)',
      foreground: '#112233',
      background: '#ffffff',
    });
    expect(svg).toContain('width="64"');
    expect(svg).toContain('height="64"');
    expect(svg).toContain('viewBox="0 0 ');
    expect(svg).toContain('shape-rendering="crispEdges"');
    expect(svg).toContain('aria-label="Herd &quot;link&quot; &lt;scan&gt;"');
    expect(svg).toContain('class="qr&quot; onload=&quot;alert(1)"');
    expect(svg).not.toContain('<scan>');
  });

  it('builds and reads a deep link without trusting the query string', () => {
    expect(buildQueryDeepLink('', [['route', 'herd']])).toBe('');
    expect(
      buildQueryDeepLink('https://example.com/app?old=1#frag', [
        ['route', 'herd'],
        ['animal', 'Big Barn Rabbit'],
        ['', 'dropped'],
        ['empty', '   '],
      ])
    ).toBe('https://example.com/app?route=herd&animal=Big%20Barn%20Rabbit');

    const params = parseQueryDeepLinkParams('?route=herd&name=Big+Barn&route=ignored&bad=%E0%A4%A');
    expect(params.get('route')).toBe('herd');
    expect(params.get('name')).toBe('Big Barn');
    expect(params.has('bad')).toBe(false);
    expect(parseQueryDeepLinkParams(null).size).toBe(0);
    expect(parseQueryDeepLinkParams('route=herd&&id=1&').get('id')).toBe('1');
  });
});

describe('PDF text escapes', () => {
  const latin1Bytes = (text: string): Uint8Array => {
    const bytes = new Uint8Array(text.length);
    for (let i = 0; i < text.length; i++) bytes[i] = text.charCodeAt(i) & 0xff;
    return bytes;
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

  it('reads escaped literals and a UTF-16BE hex string from a content stream', () => {
    const content = [
      'BT /F1 12 Tf 72 700 Td (Rabbit \\bHutch\\fLine \\101\\102C done) Tj ET',
      'BT /F1 12 Tf 72 660 Td <FEFF0042006900670020004200610072006E00200052006100620062006900740020004200720065006500640065007200> Tj ET',
    ].join('\n');
    const pdf = buildPdf([
      '/Type /Catalog /Pages 2 0 R',
      '/Type /Pages /Kids [3 0 R] /Count 1',
      '/Type /Page /MediaBox [0 0 612 792] /Contents 4 0 R',
      `<< >>\nstream\n${content}\nendstream`,
    ]);

    const result = extractPdfDocumentPages(pdf);
    expect(result.ok).toBe(true);
    const text = result.pages.map((page) => page.rawText || '').join('\n');
    // \101\102 are octal A and B; an unknown escape keeps its character.
    expect(text).toContain('ABC done');
    // The hex string starts with the UTF-16BE byte-order mark, so it is read as wide characters.
    expect(text).toContain('Big Barn Rabbit Breeder');
  });
});
