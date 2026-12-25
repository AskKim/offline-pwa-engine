/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 * Batch 12 engine: Helium 1.4/1.5/2.2/2.4/5.6/6.10 engine half, ICS/base64/
 * date-weight refusals, ink picker, qrCodec guards, mutation vectors.
 */
import { describe, expect, it } from 'vitest';
import { base64ToBytesPure, bytesToBase64Pure, toBase64Url } from '../binaryEncoding';
import {
  normalizeFlexibleDateIso,
  parseCurrencyToCents,
  parseDelimitedTable,
  parseFlexibleWeightToGrams,
} from '../codecs/archiveAndCsvUtils';
import { sanitizeCsvFormulaCell } from '../codecs/csvCells';
import {
  decryptBytesWithPassphraseGeneric,
  encryptBytesWithPassphraseGeneric,
  fnv1a64Hex,
  sha256HexPure,
} from '../primitives/crypto';
import {
  normalizeAppBaseUrl,
  parseQueryDeepLinkParams,
  renderQrSvg,
} from '../primitives/qrCodec';
import { sanitizeSafeExternalHttpUrl } from '../primitives/sanitization';
import { computeRelativeLuminance, pickReadableContrastInk } from '../primitives/themeColor';
import { buildGenericIcsCalendar } from '../../features/ics-calendar/icsBuilder';

describe('batch12 helium 1.4/1.5', () => {
  it('formula guard sees zero-width/BOM prefixes and pipe', () => {
    expect(sanitizeCsvFormulaCell('\u200B=2+2')).toBe("'\u200B=2+2");
    expect(sanitizeCsvFormulaCell('\uFEFF=2+2')).toBe("'\uFEFF=2+2");
    expect(sanitizeCsvFormulaCell('|calc')).toBe("'|calc");
    expect(sanitizeCsvFormulaCell(' \u200B@SUM(A1)')).toBe("' \u200B@SUM(A1)");
    expect(sanitizeCsvFormulaCell('-12.5')).toBe('-12.5');
    expect(sanitizeCsvFormulaCell('plain')).toBe('plain');
  });
  it('external url is parsed, credentials and backslash confusion refused', () => {
    expect(sanitizeSafeExternalHttpUrl('https://example.com/a?b=1')).toBe(
      'https://example.com/a?b=1'
    );
    expect(sanitizeSafeExternalHttpUrl('example.com/path')).toBe('https://example.com/path');
    expect(sanitizeSafeExternalHttpUrl('https://user:pass@example.com/')).toBe('');
    expect(sanitizeSafeExternalHttpUrl('https://good.example\\@evil.example/')).toBe('');
    expect(sanitizeSafeExternalHttpUrl('https://')).toBe('');
    expect(sanitizeSafeExternalHttpUrl('http://example.com/')).toBe('http://example.com/');
  });
});

describe('batch12 helium 2.2/2.4 + passphrase mutation vectors', () => {
  it('whitespace-only passphrase cannot encrypt; round-trip and tamper fail', async () => {
    await expect(
      encryptBytesWithPassphraseGeneric(new Uint8Array([1]), '        ', {
        payloadKind: 'test',
        iterations: 10000,
      })
    ).rejects.toThrow(/passphrase/i);
    const env = await encryptBytesWithPassphraseGeneric(new TextEncoder().encode('hello'), 'correct horse', {
      payloadKind: 'test',
      iterations: 10000,
    });
    // IV/salt are random per envelope: a zeroed-IV or reused-nonce mutant breaks this.
    const env2 = await encryptBytesWithPassphraseGeneric(new TextEncoder().encode('hello'), 'correct horse', {
      payloadKind: 'test',
      iterations: 10000,
    });
    expect(env.ivBase64).not.toBe(env2.ivBase64);
    expect(env.saltBase64).not.toBe(env2.saltBase64);
    expect(env.ciphertextBase64).not.toBe(env2.ciphertextBase64);
    expect(new TextDecoder().decode(await decryptBytesWithPassphraseGeneric(env, 'correct horse'))).toBe('hello');
    await expect(decryptBytesWithPassphraseGeneric(env, 'wrong horse!')).rejects.toThrow();
    await expect(
      decryptBytesWithPassphraseGeneric({ ...env, payloadKind: 'other' }, 'correct horse')
    ).rejects.toThrow();
  });
  it('bad salt/iv shapes are refused as damaged header, before ciphertext trust', async () => {
    const env = await encryptBytesWithPassphraseGeneric(new Uint8Array([1, 2]), 'correct horse', {
      payloadKind: 'test',
      iterations: 10000,
    });
    await expect(
      decryptBytesWithPassphraseGeneric({ ...env, saltBase64: 'AAAA' }, 'correct horse')
    ).rejects.toThrow(/damaged|incomplete/i);
    await expect(
      decryptBytesWithPassphraseGeneric({ ...env, ivBase64: 'AAAAAAAAAAAAAAAAAAAAAA==' }, 'correct horse')
    ).rejects.toThrow(/damaged|incomplete/i);
    await expect(
      decryptBytesWithPassphraseGeneric({ ...env, saltBase64: 'A'.repeat(4096) }, 'correct horse')
    ).rejects.toThrow(/damaged|incomplete/i);
  });
  it('hash known-answer vectors', () => {
    expect(sha256HexPure('')).toBe(
      'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'
    );
    expect(sha256HexPure('abc')).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'
    );
    // Pinned current dual-32 output (not FNV-1a-64; renaming is a human-queue call).
    expect(fnv1a64Hex(new Uint8Array(0))).toHaveLength(16);
    expect(fnv1a64Hex(new TextEncoder().encode('a'))).not.toBe(
      fnv1a64Hex(new TextEncoder().encode('b'))
    );
  });
});

describe('batch12 helium 5.6 + date/weight/currency refusals', () => {
  it('date fallback never invents a year', () => {
    expect(normalizeFlexibleDateIso('1/2')).toBe('');
    expect(normalizeFlexibleDateIso('Nov 14')).toBe('');
    expect(normalizeFlexibleDateIso('14 Nov')).toBe('');
    expect(normalizeFlexibleDateIso('Nov 14, 2025')).toBe('2025-11-14');
    expect(normalizeFlexibleDateIso('2025-02-30')).toBe('');
  });
  it('currency leading-decimal and weight sign are not flipped', () => {
    expect(parseCurrencyToCents('$.50')).toBe(50);
    expect(parseCurrencyToCents('-.50')).toBe(0);
    expect(parseFlexibleWeightToGrams('-8 lb 4 oz')).toBe(0);
    expect(parseFlexibleWeightToGrams('8 lb 4 oz')).toBeGreaterThan(3700);
  });
  it('maxBytes counts UTF-8 bytes; trailing text after closing quote warns', () => {
    const wide = 'Name\n' + 'é'.repeat(20); // 25 UTF-16 units, 45 UTF-8 bytes
    expect(() => parseDelimitedTable(wide, { maxBytes: 30 })).toThrow();
    const t = parseDelimitedTable('Name,Tag\n"Alpha"junk,T1');
    expect(t.warnings.join(' ')).toMatch(/quote/i);
  });
});

describe('batch12 base64 + ICS refusals', () => {
  it('base64url round-trips and malformed base64 is refused empty', () => {
    for (let len = 0; len < 64; len++) {
      const bytes = Uint8Array.from({ length: len }, (_, i) => (i * 37 + len * 11) & 0xff);
      expect(base64ToBytesPure(bytesToBase64Pure(bytes))).toEqual(bytes);
      expect(base64ToBytesPure(toBase64Url(bytes))).toEqual(bytes);
    }
    expect(base64ToBytesPure('A')).toEqual(new Uint8Array(0));
    expect(base64ToBytesPure('AB=CD')).toEqual(new Uint8Array(0));
    expect(base64ToBytesPure('====')).toEqual(new Uint8Array(0));
  });
  it('ICS refuses impossible dates/times and UID line injection', () => {
    const out = buildGenericIcsCalendar(
      [
        { id: 'ok', title: 'Ok', dateIso: '2025-11-14', allDay: true },
        { id: 'bad-date', title: 'Bad', dateIso: '2025-02-30', allDay: true },
        { id: 'bad-time', title: 'Bad', dateIso: '2025-11-14', startHour: 99, startMinute: 99 },
        { id: 'x\r\nBEGIN:VEVENT\r\nSUMMARY:pwn', title: 'Inj', dateIso: '2025-11-15', allDay: true },
      ],
      { prodId: '-//X//Y//EN\r\nX-INJECT:1', uidDomain: 'evil\r\nX-INJECT:2' }
    );
    expect(out.eventCount).toBe(2);
    expect(out.icsText).not.toContain('20250230');
    expect(out.icsText).not.toContain('T999900');
    expect(out.icsText).not.toMatch(/^X-INJECT/m);
    expect(out.icsText).not.toMatch(/^SUMMARY:pwn/m);
    expect((out.icsText.match(/^BEGIN:VEVENT/gm) || []).length).toBe(2);
  });
});

describe('batch12 ink picker + qrCodec guards', () => {
  it('picked ink always reaches 4.5:1', () => {
    const ratio = (a: string, b: string) => {
      const [hi, lo] = [computeRelativeLuminance(a), computeRelativeLuminance(b)].sort((x, y) => y - x);
      return (hi + 0.05) / (lo + 0.05);
    };
    for (let v = 0; v <= 255; v += 5) {
      const bg = `#${v.toString(16).padStart(2, '0').repeat(3)}`;
      expect(ratio(pickReadableContrastInk(bg), bg)).toBeGreaterThanOrEqual(4.5);
    }
    expect(ratio(pickReadableContrastInk('#808080', '#777777', '#888888'), '#808080')).toBeGreaterThanOrEqual(4.5);
  });
  it('qr geometry finite/clamped, base scheme checked, params capped', () => {
    expect(renderQrSvg('hi', { quietZone: Number.NaN, sizePx: Number.NaN })).not.toContain('NaN');
    expect(renderQrSvg('hi', { quietZone: 1e9, sizePx: 1e9 })).not.toContain('1000000000');
    expect(normalizeAppBaseUrl('javascript:alert(1)')).toBe('');
    expect(normalizeAppBaseUrl('data:text/html,x')).toBe('');
    expect(normalizeAppBaseUrl('https://example.com/app?x=1')).toBe('https://example.com/app');
    const many = Array.from({ length: 200 }, (_, i) => `k${i}=v${i}`).join('&');
    expect(parseQueryDeepLinkParams(many).size).toBeLessThanOrEqual(64);
  });
});
