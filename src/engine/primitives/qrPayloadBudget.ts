/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * PART 1 — FOR HUMANS: Measures text or a link before making a QR code, says whether it fits,
 * which QR size and recovery level it needs, and how many bits of room are left.
 * PART 2 — FOR AI / DEVELOPERS:
 *
 * Pure Content-Agnostic QR Payload Budget (`@engine/primitives/qrPayloadBudget.ts`).
 *
 * Mirrors `encodeQrMatrix`'s Byte-mode selection rules: UTF-8 byte count, 4-bit mode indicator,
 * 8-bit character count for Versions 1–9, 16-bit character count for Versions 10–14, EC-M first
 * with EC-L fallback when the caller prefers M, and EC-L only when the caller prefers L.
 *
 * Zero DOM, zero Node built-ins, zero React, zero domain terminology.
 */

import { buildQueryDeepLink, type QrErrorCorrectionLevel } from './qrCodec';

export type QrPayloadBudgetStatus = 'fits' | 'tooLarge';
export type QrPayloadTooLargeReason = 'exceeds-version-14-capacity';

export interface QrPayloadBudgetOptions {
  preferredEc?: QrErrorCorrectionLevel;
}

export interface QrPayloadBudgetBase {
  payload: string;
  preferredEc: QrErrorCorrectionLevel;
  utf8ByteCount: number;
  modeIndicatorBits: number;
  characterCountBits: number;
  byteModeOverheadBits: number;
  payloadBits: number;
  requiredBits: number;
  maxSupportedVersion: 14;
  capacityBits: number;
  remainingCapacityBits: number;
  remainingCapacityBytes: number;
  overflowBits: number;
  status: QrPayloadBudgetStatus;
  fits: boolean;
  reason: QrPayloadTooLargeReason | null;
}

export interface QrPayloadBudgetFits extends QrPayloadBudgetBase {
  status: 'fits';
  fits: true;
  reason: null;
  version: number;
  ecLevel: QrErrorCorrectionLevel;
}

export interface QrPayloadBudgetTooLarge extends QrPayloadBudgetBase {
  status: 'tooLarge';
  fits: false;
  reason: QrPayloadTooLargeReason;
  version: null;
  ecLevel: null;
}

export type QrPayloadBudgetResult = QrPayloadBudgetFits | QrPayloadBudgetTooLarge;

interface VersionEcSpec {
  version: number;
  totalCodewords: number;
  ecPerBlock: number;
  group1Blocks: number;
  group1Data: number;
  group2Blocks: number;
  group2Data: number;
}

const MAX_VERSION = 14;
const MODE_INDICATOR_BITS = 4;

// ISO/IEC 18004 Table 9 — Versions 1..14, Error Correction Level M (~15% recovery)
const VERSION_SPECS_M: readonly VersionEcSpec[] = [
  { version: 1, totalCodewords: 26, ecPerBlock: 10, group1Blocks: 1, group1Data: 16, group2Blocks: 0, group2Data: 0 },
  { version: 2, totalCodewords: 44, ecPerBlock: 16, group1Blocks: 1, group1Data: 28, group2Blocks: 0, group2Data: 0 },
  { version: 3, totalCodewords: 70, ecPerBlock: 26, group1Blocks: 1, group1Data: 44, group2Blocks: 0, group2Data: 0 },
  { version: 4, totalCodewords: 100, ecPerBlock: 18, group1Blocks: 2, group1Data: 32, group2Blocks: 0, group2Data: 0 },
  { version: 5, totalCodewords: 134, ecPerBlock: 24, group1Blocks: 2, group1Data: 43, group2Blocks: 0, group2Data: 0 },
  { version: 6, totalCodewords: 172, ecPerBlock: 16, group1Blocks: 4, group1Data: 27, group2Blocks: 0, group2Data: 0 },
  { version: 7, totalCodewords: 196, ecPerBlock: 18, group1Blocks: 4, group1Data: 31, group2Blocks: 0, group2Data: 0 },
  { version: 8, totalCodewords: 242, ecPerBlock: 22, group1Blocks: 2, group1Data: 38, group2Blocks: 2, group2Data: 39 },
  { version: 9, totalCodewords: 292, ecPerBlock: 22, group1Blocks: 3, group1Data: 36, group2Blocks: 2, group2Data: 37 },
  { version: 10, totalCodewords: 346, ecPerBlock: 26, group1Blocks: 4, group1Data: 43, group2Blocks: 1, group2Data: 44 },
  { version: 11, totalCodewords: 404, ecPerBlock: 30, group1Blocks: 1, group1Data: 50, group2Blocks: 4, group2Data: 51 },
  { version: 12, totalCodewords: 466, ecPerBlock: 22, group1Blocks: 6, group1Data: 36, group2Blocks: 2, group2Data: 37 },
  { version: 13, totalCodewords: 532, ecPerBlock: 22, group1Blocks: 8, group1Data: 37, group2Blocks: 1, group2Data: 38 },
  { version: 14, totalCodewords: 581, ecPerBlock: 24, group1Blocks: 4, group1Data: 40, group2Blocks: 5, group2Data: 41 },
];

// ISO/IEC 18004 Table 9 — Versions 1..14, Error Correction Level L (~7% recovery)
const VERSION_SPECS_L: readonly VersionEcSpec[] = [
  { version: 1, totalCodewords: 26, ecPerBlock: 7, group1Blocks: 1, group1Data: 19, group2Blocks: 0, group2Data: 0 },
  { version: 2, totalCodewords: 44, ecPerBlock: 10, group1Blocks: 1, group1Data: 34, group2Blocks: 0, group2Data: 0 },
  { version: 3, totalCodewords: 70, ecPerBlock: 15, group1Blocks: 1, group1Data: 55, group2Blocks: 0, group2Data: 0 },
  { version: 4, totalCodewords: 100, ecPerBlock: 20, group1Blocks: 1, group1Data: 80, group2Blocks: 0, group2Data: 0 },
  { version: 5, totalCodewords: 134, ecPerBlock: 26, group1Blocks: 1, group1Data: 108, group2Blocks: 0, group2Data: 0 },
  { version: 6, totalCodewords: 172, ecPerBlock: 18, group1Blocks: 2, group1Data: 68, group2Blocks: 0, group2Data: 0 },
  { version: 7, totalCodewords: 196, ecPerBlock: 20, group1Blocks: 2, group1Data: 78, group2Blocks: 0, group2Data: 0 },
  { version: 8, totalCodewords: 242, ecPerBlock: 24, group1Blocks: 2, group1Data: 97, group2Blocks: 0, group2Data: 0 },
  { version: 9, totalCodewords: 292, ecPerBlock: 30, group1Blocks: 2, group1Data: 116, group2Blocks: 0, group2Data: 0 },
  { version: 10, totalCodewords: 346, ecPerBlock: 18, group1Blocks: 2, group1Data: 68, group2Blocks: 2, group2Data: 69 },
  { version: 11, totalCodewords: 404, ecPerBlock: 20, group1Blocks: 4, group1Data: 81, group2Blocks: 0, group2Data: 0 },
  { version: 12, totalCodewords: 466, ecPerBlock: 24, group1Blocks: 2, group1Data: 92, group2Blocks: 2, group2Data: 93 },
  { version: 13, totalCodewords: 532, ecPerBlock: 26, group1Blocks: 4, group1Data: 107, group2Blocks: 0, group2Data: 0 },
  { version: 14, totalCodewords: 581, ecPerBlock: 30, group1Blocks: 3, group1Data: 115, group2Blocks: 1, group2Data: 116 },
];

function getSpec(
  version: number,
  ecLevel: QrErrorCorrectionLevel
): VersionEcSpec {
  if (!Number.isInteger(version) || version < 1 || version > MAX_VERSION) {
    throw new RangeError('QR version must be an integer from 1 to 14.');
  }
  const specs = ecLevel === 'L' ? VERSION_SPECS_L : VERSION_SPECS_M;
  return specs[version - 1];
}

function getDataCapacityBitsFromSpec(spec: VersionEcSpec): number {
  const dataBytes = spec.group1Blocks * spec.group1Data + spec.group2Blocks * spec.group2Data;
  return dataBytes * 8;
}

/**
 * Counts the UTF-8 bytes of a string without using browser or Node encoding APIs.
 */
export function countUtf8Bytes(text: string): number {
  let bytes = 0;
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff && index + 1 < text.length) {
      const next = text.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        index += 1;
        continue;
      }
    }
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else bytes += 3;
  }
  return bytes;
}

/**
 * Returns the Byte-mode overhead in bits for a QR version: mode indicator plus character count.
 */
export function getQrByteModeOverheadBits(version: number): number {
  const characterCountBits = version <= 9 ? 8 : 16;
  return MODE_INDICATOR_BITS + characterCountBits;
}

/**
 * Returns the data capacity in bits for a QR version and error-correction level.
 */
export function getQrDataCapacityBits(
  version: number,
  ecLevel: QrErrorCorrectionLevel
): number {
  return getDataCapacityBitsFromSpec(getSpec(version, ecLevel));
}

/**
 * Returns the data capacity in bytes for a QR version and error-correction level.
 */
export function getQrDataCapacityBytes(
  version: number,
  ecLevel: QrErrorCorrectionLevel
): number {
  return getQrDataCapacityBits(version, ecLevel) / 8;
}

interface CandidateSelection {
  version: number;
  ecLevel: QrErrorCorrectionLevel;
  characterCountBits: number;
  capacityBits: number;
}

function selectCandidate(
  byteCount: number,
  preferredEc: QrErrorCorrectionLevel
): CandidateSelection | null {
  const groups: Array<{
    ecLevel: QrErrorCorrectionLevel;
    specs: readonly VersionEcSpec[];
  }> =
    preferredEc === 'L'
      ? [{ ecLevel: 'L', specs: VERSION_SPECS_L }]
      : [
          { ecLevel: 'M', specs: VERSION_SPECS_M },
          { ecLevel: 'L', specs: VERSION_SPECS_L },
        ];

  for (const group of groups) {
    for (const spec of group.specs) {
      const characterCountBits = spec.version <= 9 ? 8 : 16;
      const requiredBits = MODE_INDICATOR_BITS + characterCountBits + byteCount * 8;
      const capacityBits = getDataCapacityBitsFromSpec(spec);
      if (requiredBits <= capacityBits) {
        return {
          version: spec.version,
          ecLevel: group.ecLevel,
          characterCountBits,
          capacityBits,
        };
      }
    }
  }
  return null;
}

/**
 * Measures a payload before QR encoding and reports whether it fits Versions 1–14.
 */
export function measureQrPayload(
  payload: string,
  options?: QrPayloadBudgetOptions
): QrPayloadBudgetResult {
  const preferredEc: QrErrorCorrectionLevel = options?.preferredEc === 'L' ? 'L' : 'M';
  const utf8ByteCount = countUtf8Bytes(payload);
  const payloadBits = utf8ByteCount * 8;
  const candidate = selectCandidate(utf8ByteCount, preferredEc);

  if (candidate !== null) {
    const byteModeOverheadBits = MODE_INDICATOR_BITS + candidate.characterCountBits;
    const requiredBits = byteModeOverheadBits + payloadBits;
    const remainingCapacityBits = candidate.capacityBits - requiredBits;
    return {
      payload,
      preferredEc,
      utf8ByteCount,
      modeIndicatorBits: MODE_INDICATOR_BITS,
      characterCountBits: candidate.characterCountBits,
      byteModeOverheadBits,
      payloadBits,
      requiredBits,
      maxSupportedVersion: MAX_VERSION,
      version: candidate.version,
      ecLevel: candidate.ecLevel,
      capacityBits: candidate.capacityBits,
      remainingCapacityBits,
      remainingCapacityBytes: Math.floor(remainingCapacityBits / 8),
      overflowBits: 0,
      status: 'fits',
      fits: true,
      reason: null,
    };
  }

  const characterCountBits = 16;
  const byteModeOverheadBits = MODE_INDICATOR_BITS + characterCountBits;
  const requiredBits = byteModeOverheadBits + payloadBits;
  const maxCapacityBits = getDataCapacityBitsFromSpec(VERSION_SPECS_L[MAX_VERSION - 1]);
  return {
    payload,
    preferredEc,
    utf8ByteCount,
    modeIndicatorBits: MODE_INDICATOR_BITS,
    characterCountBits,
    byteModeOverheadBits,
    payloadBits,
    requiredBits,
    maxSupportedVersion: MAX_VERSION,
    version: null,
    ecLevel: null,
    capacityBits: maxCapacityBits,
    remainingCapacityBits: 0,
    remainingCapacityBytes: 0,
    overflowBits: requiredBits - maxCapacityBits,
    status: 'tooLarge',
    fits: false,
    reason: 'exceeds-version-14-capacity',
  };
}

/**
 * Builds a query deep link with `buildQueryDeepLink` and measures its UTF-8 QR budget.
 */
export function measureQrDeepLinkPayload(
  baseUrl: string | undefined,
  entries: ReadonlyArray<readonly [string, string | undefined]>,
  options?: QrPayloadBudgetOptions
): QrPayloadBudgetResult {
  const payload = buildQueryDeepLink(baseUrl, entries);
  return measureQrPayload(payload, options);
}

/**
 * Alias for `measureQrPayload` for callers that prefer a verb-first budget name.
 */
export const budgetQrPayload = measureQrPayload;

/**
 * Alias for `measureQrDeepLinkPayload` for callers that prefer a verb-first budget name.
 */
export const budgetQrDeepLinkPayload = measureQrDeepLinkPayload;
