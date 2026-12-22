/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * PART 1 — FOR HUMANS: Proves the QR payload budget agrees with the real encoder at every size
 * boundary, counts UTF-8 correctly, and rejects text that is too large for Version 14.
 * PART 2 — FOR AI / DEVELOPERS:
 *
 * Exact byte, boundary and agreement tests for `src/engine/primitives/qrPayloadBudget.ts`.
 * The boundary walk covers every payload length from empty through the Version 14 L limit, and
 * encoder agreement is checked at every version boundary for M and L.
 */

import { describe, expect, it } from 'vitest';
import { buildQueryDeepLink, encodeQrMatrix } from '../primitives/qrCodec';
import {
  budgetQrDeepLinkPayload,
  budgetQrPayload,
  countUtf8Bytes,
  getQrByteModeOverheadBits,
  getQrDataCapacityBits,
  getQrDataCapacityBytes,
  measureQrDeepLinkPayload,
  measureQrPayload,
} from '../primitives/qrPayloadBudget';

const MAX_PAYLOAD_M = [14, 26, 42, 62, 84, 106, 122, 152, 180, 213, 251, 287, 331, 362];
const MAX_PAYLOAD_L = [17, 32, 53, 78, 106, 134, 154, 192, 230, 271, 321, 367, 425, 458];

function expectedMForBytes(byteCount: number): { version: number; ecLevel: 'M' | 'L' } | null {
  for (let version = 1; version <= 14; version++) {
    if (byteCount <= MAX_PAYLOAD_M[version - 1]) {
      return { version, ecLevel: 'M' };
    }
  }
  return expectedLForBytes(byteCount);
}

function expectedLForBytes(byteCount: number): { version: number; ecLevel: 'L' } | null {
  for (let version = 1; version <= 14; version++) {
    if (byteCount <= MAX_PAYLOAD_L[version - 1]) {
      return { version, ecLevel: 'L' };
    }
  }
  return null;
}

describe('qrPayloadBudget measurement helpers', () => {
  it('counts exact UTF-8 bytes for ASCII and multi-byte text', () => {
    const samples = ['', 'A', 'é', '€', '🐇', 'café ✓ 日本語 🐇', 'line\nbreak'];
    for (const sample of samples) {
      expect(countUtf8Bytes(sample), sample).toBe(new TextEncoder().encode(sample).length);
    }
    expect(countUtf8Bytes('A')).toBe(1);
    expect(countUtf8Bytes('é')).toBe(2);
    expect(countUtf8Bytes('€')).toBe(3);
    expect(countUtf8Bytes('🐇')).toBe(4);
    expect(countUtf8Bytes('\uD800')).toBe(3);
  });

  it('reports Byte-mode overhead and data capacities for Versions 1 to 14 and M/L', () => {
    expect(getQrByteModeOverheadBits(1)).toBe(12);
    expect(getQrByteModeOverheadBits(9)).toBe(12);
    expect(getQrByteModeOverheadBits(10)).toBe(20);
    expect(getQrByteModeOverheadBits(14)).toBe(20);

    expect(getQrDataCapacityBits(1, 'M')).toBe(128);
    expect(getQrDataCapacityBytes(1, 'M')).toBe(16);
    expect(getQrDataCapacityBits(9, 'L')).toBe(1856);
    expect(getQrDataCapacityBytes(9, 'L')).toBe(232);
    expect(getQrDataCapacityBits(10, 'M')).toBe(1728);
    expect(getQrDataCapacityBytes(10, 'M')).toBe(216);
    expect(getQrDataCapacityBytes(14, 'M')).toBe(365);
    expect(getQrDataCapacityBits(14, 'L')).toBe(3688);
    expect(getQrDataCapacityBytes(14, 'L')).toBe(461);

    expect(() => getQrDataCapacityBits(0, 'M')).toThrow(RangeError);
    expect(() => getQrDataCapacityBits(15, 'L')).toThrow(RangeError);
  });

  it('measures the empty payload and exact Version 1 M/L boundaries', () => {
    const emptyM = measureQrPayload('', { preferredEc: 'M' });
    expect(emptyM).toMatchObject({
      payload: '',
      preferredEc: 'M',
      utf8ByteCount: 0,
      modeIndicatorBits: 4,
      characterCountBits: 8,
      byteModeOverheadBits: 12,
      payloadBits: 0,
      requiredBits: 12,
      maxSupportedVersion: 14,
      version: 1,
      ecLevel: 'M',
      capacityBits: 128,
      remainingCapacityBits: 116,
      remainingCapacityBytes: 14,
      overflowBits: 0,
      status: 'fits',
      fits: true,
      reason: null,
    });
    expect(measureQrPayload('', { preferredEc: 'L' })).toMatchObject({
      version: 1,
      ecLevel: 'L',
      capacityBits: 152,
      requiredBits: 12,
      remainingCapacityBits: 140,
      remainingCapacityBytes: 17,
      status: 'fits',
      fits: true,
    });

    expect(measureQrPayload('a'.repeat(14), { preferredEc: 'M' })).toMatchObject({
      utf8ByteCount: 14,
      requiredBits: 124,
      version: 1,
      ecLevel: 'M',
      remainingCapacityBits: 4,
      remainingCapacityBytes: 0,
      fits: true,
    });
    expect(measureQrPayload('a'.repeat(15), { preferredEc: 'M' })).toMatchObject({
      utf8ByteCount: 15,
      requiredBits: 132,
      version: 2,
      ecLevel: 'M',
      capacityBits: 224,
      remainingCapacityBits: 92,
      remainingCapacityBytes: 11,
      fits: true,
    });
    expect(measureQrPayload('a'.repeat(17), { preferredEc: 'L' })).toMatchObject({
      requiredBits: 148,
      version: 1,
      ecLevel: 'L',
      remainingCapacityBits: 4,
      fits: true,
    });
    expect(measureQrPayload('a'.repeat(18), { preferredEc: 'L' })).toMatchObject({
      requiredBits: 156,
      version: 2,
      ecLevel: 'L',
      capacityBits: 272,
      remainingCapacityBits: 116,
      fits: true,
    });
  });

  it('walks every byte length from empty through the Version 14 capacity', () => {
    for (let byteCount = 0; byteCount <= 465; byteCount++) {
      const text = 'a'.repeat(byteCount);
      for (const preferredEc of ['M', 'L'] as const) {
        const expected =
          preferredEc === 'L'
            ? expectedLForBytes(byteCount)
            : expectedMForBytes(byteCount);
        const result = measureQrPayload(text, { preferredEc });
        if (expected === null) {
          expect(result.status, `tooLarge ${byteCount} ${preferredEc}`).toBe('tooLarge');
          expect(result.fits).toBe(false);
          expect(result.reason).toBe('exceeds-version-14-capacity');
          expect(result.version).toBeNull();
          expect(result.ecLevel).toBeNull();
          expect(result.characterCountBits).toBe(16);
          expect(result.byteModeOverheadBits).toBe(20);
          expect(result.requiredBits).toBe(20 + byteCount * 8);
          expect(result.capacityBits).toBe(3688);
          expect(result.remainingCapacityBits).toBe(0);
          expect(result.remainingCapacityBytes).toBe(0);
          expect(result.overflowBits).toBe(20 + byteCount * 8 - 3688);
        } else {
          const charCountBits = expected.version <= 9 ? 8 : 16;
          const overheadBits = 4 + charCountBits;
          const requiredBits = overheadBits + byteCount * 8;
          const capacityBits = getQrDataCapacityBits(expected.version, expected.ecLevel);
          expect(result.status, `fits ${byteCount} ${preferredEc}`).toBe('fits');
          expect(result.fits).toBe(true);
          expect(result.reason).toBeNull();
          expect(result.version, `${byteCount} ${preferredEc}`).toBe(expected.version);
          expect(result.ecLevel).toBe(expected.ecLevel);
          expect(result.utf8ByteCount).toBe(byteCount);
          expect(result.payloadBits).toBe(byteCount * 8);
          expect(result.characterCountBits).toBe(charCountBits);
          expect(result.byteModeOverheadBits).toBe(overheadBits);
          expect(result.requiredBits).toBe(requiredBits);
          expect(result.capacityBits).toBe(capacityBits);
          expect(result.remainingCapacityBits).toBe(capacityBits - requiredBits);
          expect(result.remainingCapacityBytes).toBe(Math.floor((capacityBits - requiredBits) / 8));
          expect(result.overflowBits).toBe(0);
        }
      }
    }
  });

  it('agrees with encodeQrMatrix at every version boundary for M and L', () => {
    for (const preferredEc of ['M', 'L'] as const) {
      const maximums = preferredEc === 'M' ? MAX_PAYLOAD_M : MAX_PAYLOAD_L;
      for (let version = 1; version <= 14; version++) {
        const firstLength = version === 1 ? 0 : maximums[version - 2] + 1;
        const lastLength = maximums[version - 1];
        for (const length of Array.from(new Set([firstLength, lastLength]))) {
          const text = 'a'.repeat(length);
          const budget = measureQrPayload(text, { preferredEc });
          const encoded = encodeQrMatrix(text, preferredEc);
          expect(budget.fits, `fits ${preferredEc} ${length}`).toBe(true);
          expect(budget.version, `version ${preferredEc} ${length}`).toBe(version);
          expect(budget.ecLevel).toBe(preferredEc);
          expect(budget.requiredBits).toBe(4 + (version <= 9 ? 8 : 16) + length * 8);
          expect(budget.version).toBe(encoded.version);
          expect(budget.ecLevel).toBe(encoded.ecLevel);
        }
      }
    }
  });

  it('handles the M-to-L fallback and the over-budget Version 14 limit', () => {
    const fallbackFirst = measureQrPayload('a'.repeat(MAX_PAYLOAD_M[13] + 1), { preferredEc: 'M' });
    const fallbackEncoded = encodeQrMatrix('a'.repeat(MAX_PAYLOAD_M[13] + 1), 'M');
    expect(fallbackFirst).toMatchObject({
      status: 'fits',
      fits: true,
      version: 12,
      ecLevel: 'L',
      utf8ByteCount: 363,
      characterCountBits: 16,
      byteModeOverheadBits: 20,
      requiredBits: 2924,
      capacityBits: 2960,
      remainingCapacityBits: 36,
      overflowBits: 0,
    });
    expect(fallbackEncoded.version).toBe(12);
    expect(fallbackEncoded.ecLevel).toBe('L');

    const fallbackLastL = measureQrPayload('a'.repeat(MAX_PAYLOAD_L[13]), { preferredEc: 'M' });
    const fallbackLastEncoded = encodeQrMatrix('a'.repeat(MAX_PAYLOAD_L[13]), 'M');
    expect(fallbackLastL).toMatchObject({
      status: 'fits',
      version: 14,
      ecLevel: 'L',
      requiredBits: 3684,
      capacityBits: 3688,
      remainingCapacityBits: 4,
      remainingCapacityBytes: 0,
      fits: true,
    });
    expect(fallbackLastEncoded.version).toBe(14);
    expect(fallbackLastEncoded.ecLevel).toBe('L');

    const tooLargeText = 'a'.repeat(MAX_PAYLOAD_L[13] + 1);
    const tooLarge = measureQrPayload(tooLargeText, { preferredEc: 'M' });
    expect(tooLarge).toMatchObject({
      status: 'tooLarge',
      fits: false,
      reason: 'exceeds-version-14-capacity',
      version: null,
      ecLevel: null,
      utf8ByteCount: 459,
      characterCountBits: 16,
      byteModeOverheadBits: 20,
      requiredBits: 3692,
      capacityBits: 3688,
      remainingCapacityBits: 0,
      remainingCapacityBytes: 0,
      overflowBits: 4,
    });
    expect(measureQrPayload(tooLargeText, { preferredEc: 'L' })).toEqual({
      ...tooLarge,
      preferredEc: 'L',
    });
    expect(() => encodeQrMatrix(tooLargeText, 'M')).toThrow(
      /exceeds maximum supported Version 14 capacity/
    );
  });

  it('uses UTF-8 byte counts, not string lengths, for multi-byte payloads', () => {
    const accented = 'é'.repeat(8);
    expect(accented.length).toBe(8);
    expect(countUtf8Bytes(accented)).toBe(16);
    const accentedBudget = measureQrPayload(accented, { preferredEc: 'M' });
    const accentedEncoded = encodeQrMatrix(accented, 'M');
    expect(accentedBudget).toMatchObject({
      status: 'fits',
      utf8ByteCount: 16,
      payloadBits: 128,
      characterCountBits: 8,
      requiredBits: 140,
      version: 2,
      ecLevel: 'M',
      capacityBits: 224,
    });
    expect(accentedEncoded.version).toBe(2);
    expect(accentedEncoded.ecLevel).toBe('M');

    const emoji = '🐇'.repeat(4);
    expect(emoji.length).toBe(8);
    expect(countUtf8Bytes(emoji)).toBe(16);
    const emojiBudget = measureQrPayload(emoji, { preferredEc: 'M' });
    const emojiEncoded = encodeQrMatrix(emoji, 'M');
    expect(emojiBudget).toMatchObject({
      utf8ByteCount: 16,
      requiredBits: 140,
      version: 2,
      ecLevel: 'M',
    });
    expect(emojiEncoded.version).toBe(2);

    const mixed = 'café ✓ 日本語 🐇';
    const mixedBudget = measureQrPayload(mixed, { preferredEc: 'L' });
    const mixedEncoded = encodeQrMatrix(mixed, 'L');
    expect(mixedBudget.utf8ByteCount).toBe(new TextEncoder().encode(mixed).length);
    expect(mixedBudget.fits).toBe(true);
    expect(mixedBudget.version).toBe(mixedEncoded.version);
    expect(mixedBudget.ecLevel).toBe(mixedEncoded.ecLevel);

    const nearM14 = 'é'.repeat(MAX_PAYLOAD_M[13] / 2);
    expect(countUtf8Bytes(nearM14)).toBe(362);
    const nearM14Budget = measureQrPayload(nearM14, { preferredEc: 'M' });
    const nearM14Encoded = encodeQrMatrix(nearM14, 'M');
    expect(nearM14Budget).toMatchObject({
      status: 'fits',
      utf8ByteCount: 362,
      version: 14,
      ecLevel: 'M',
      capacityBits: 2920,
      remainingCapacityBits: 4,
      remainingCapacityBytes: 0,
    });
    expect(nearM14Encoded.version).toBe(14);
    expect(nearM14Encoded.ecLevel).toBe('M');

    const overBudgetUtf8 = '🐇'.repeat(115);
    const overBudget = measureQrPayload(overBudgetUtf8, { preferredEc: 'L' });
    expect(overBudget).toMatchObject({
      status: 'tooLarge',
      fits: false,
      reason: 'exceeds-version-14-capacity',
      utf8ByteCount: 460,
      requiredBits: 3700,
      capacityBits: 3688,
      overflowBits: 12,
    });
  });

  it('budgets generic deep-link query payloads with buildQueryDeepLink', () => {
    const baseUrl = 'https://example.test/view?old=1#section';
    const entries: ReadonlyArray<readonly [string, string | undefined]> = [
      ['route', 'card'],
      ['id', 'A/B C'],
      ['note', 'café'],
      ['empty', undefined],
    ];
    const payload = buildQueryDeepLink(baseUrl, entries);
    expect(payload).toBe('https://example.test/view?route=card&id=A%2FB%20C&note=caf%C3%A9');

    const measured = measureQrDeepLinkPayload(baseUrl, entries);
    expect(measured).toEqual(measureQrPayload(payload));
    expect(measured.payload).toBe(payload);
    expect(measured.fits).toBe(true);
    expect(measureQrDeepLinkPayload(baseUrl, entries, { preferredEc: 'L' })).toEqual(
      measureQrPayload(payload, { preferredEc: 'L' })
    );
    expect(budgetQrDeepLinkPayload(baseUrl, entries)).toEqual(measured);
    expect(budgetQrPayload(payload)).toEqual(measured);

    const options = Array.from({ length: 40 }, (_, index): [string, string] => [
      `field${index}`,
      'x'.repeat(12),
    ]);
    const longPayload = buildQueryDeepLink('https://example.test/view', options);
    const tooLarge = measureQrDeepLinkPayload('https://example.test/view', options);
    expect(countUtf8Bytes(longPayload)).toBeGreaterThan(MAX_PAYLOAD_L[13]);
    expect(tooLarge).toMatchObject({
      payload: longPayload,
      status: 'tooLarge',
      fits: false,
      reason: 'exceeds-version-14-capacity',
      version: null,
      ecLevel: null,
    });

    const emptyLink = measureQrDeepLinkPayload('', entries);
    expect(emptyLink).toMatchObject({
      payload: '',
      utf8ByteCount: 0,
      status: 'fits',
      version: 1,
      ecLevel: 'M',
    });
  });
});
