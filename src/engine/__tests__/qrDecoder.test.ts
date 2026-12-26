/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * PART 1 — FOR HUMANS: Proves the QR decoder reads every code the encoder makes, survives a few
 * damaged pixels, and refuses blanks, noise, and broken input.
 * PART 2 — FOR AI / DEVELOPERS:
 *
 * Round-trip and rejection tests for `src/engine/primitives/qrDecoder.ts`.
 * Fixtures are generated with the sibling `encodeQrMatrix` / `renderQrSvg` encoder and rasterised
 * to RGBA at controlled scale and quiet zone.
 */

import { describe, expect, it } from 'vitest';
import { encodeQrMatrix, renderQrSvg } from '../primitives/qrCodec';
import { decodeQr, decodeQrPixels } from '../primitives/qrDecoder';
import { shouldMaskFlip } from '../primitives/qrMask';

interface RasterizedImage {
  rgba: Uint8ClampedArray;
  width: number;
  height: number;
}

const MAX_PAYLOAD_M = [14, 26, 42, 62, 84, 106, 122, 152, 180, 213, 251, 287, 331, 362];
const MAX_PAYLOAD_L = [17, 32, 53, 78, 106, 134, 154, 192, 230, 271, 321, 367, 425, 458];

function rasterizeMatrix(
  modules: boolean[][],
  options: { scale?: number; quietZone?: number; extraMargin?: number } = {}
): RasterizedImage {
  const scale = options.scale ?? 4;
  const quietZone = options.quietZone ?? 4;
  const extraMargin = options.extraMargin ?? 0;
  const moduleSize = modules.length;
  const totalUnits = moduleSize + (quietZone + extraMargin) * 2;
  const pixelWidth = totalUnits * scale;
  const rgba = new Uint8ClampedArray(pixelWidth * pixelWidth * 4);
  rgba.fill(255);
  const offsetUnits = quietZone + extraMargin;

  for (let row = 0; row < moduleSize; row++) {
    for (let col = 0; col < moduleSize; col++) {
      if (!modules[row][col]) continue;
      const startY = (offsetUnits + row) * scale;
      const startX = (offsetUnits + col) * scale;
      for (let y = startY; y < startY + scale; y++) {
        for (let x = startX; x < startX + scale; x++) {
          const pixel = (y * pixelWidth + x) * 4;
          rgba[pixel] = 0;
          rgba[pixel + 1] = 0;
          rgba[pixel + 2] = 0;
          rgba[pixel + 3] = 255;
        }
      }
    }
  }
  return { rgba, width: pixelWidth, height: pixelWidth };
}

function rasterizeSvg(svg: string, scale = 4): RasterizedImage {
  const viewBoxMatch = svg.match(/viewBox="0 0 (\d+) (\d+)"/);
  if (!viewBoxMatch) throw new Error('SVG has no viewBox');
  const totalUnits = Number(viewBoxMatch[1]);
  const pixelWidth = totalUnits * scale;
  const rgba = new Uint8ClampedArray(pixelWidth * pixelWidth * 4);
  rgba.fill(255);
  const pathMatch = svg.match(/<path d="([^"]+)"/);
  if (!pathMatch) throw new Error('SVG has no path');
  const segmentPattern = /M(\d+) (\d+)h(\d+)v1h-(\d+)z/g;
  let match: RegExpExecArray | null;
  while ((match = segmentPattern.exec(pathMatch[1])) !== null) {
    const startX = Number(match[1]);
    const startY = Number(match[2]);
    const runWidth = Number(match[3]);
    for (let y = startY * scale; y < (startY + 1) * scale; y++) {
      for (let x = startX * scale; x < (startX + runWidth) * scale; x++) {
        const pixel = (y * pixelWidth + x) * 4;
        rgba[pixel] = 0;
        rgba[pixel + 1] = 0;
        rgba[pixel + 2] = 0;
        rgba[pixel + 3] = 255;
      }
    }
  }
  return { rgba, width: pixelWidth, height: pixelWidth };
}

function versionPayload(version: number, ecLevel: 'M' | 'L'): string {
  const maximums = ecLevel === 'M' ? MAX_PAYLOAD_M : MAX_PAYLOAD_L;
  const length = version === 1 ? maximums[0] : maximums[version - 2] + 1;
  const prefix = `QR-${version}-${ecLevel}-`;
  return prefix.padEnd(length, 'x');
}

function cloneModules(modules: boolean[][]): boolean[][] {
  return modules.map((row) => row.slice());
}

function flipModule(modules: boolean[][], row: number, col: number): void {
  modules[row][col] = !modules[row][col];
}

describe('decodeQr round trips', () => {
  it('round-trips Versions 1 to 14 at both EC levels through encodeQrMatrix pixels', () => {
    for (const ecLevel of ['M', 'L'] as const) {
      for (let version = 1; version <= 14; version++) {
        const text = versionPayload(version, ecLevel);
        const encoded = encodeQrMatrix(text, ecLevel);
        expect(encoded.version, `version for ${version}-${ecLevel}`).toBe(version);
        expect(encoded.ecLevel).toBe(ecLevel);
        const image = rasterizeMatrix(encoded.modules, { scale: 3, quietZone: 4 });
        expect(decodeQr(image.rgba, image.width, image.height)).toEqual({
          text,
          version,
          ecLevel,
          maskPattern: encoded.maskPattern,
        });
      }
    }
  });

  it('decodes the Byte-mode UTF-8 payloads for plain text, accents, CJK and emoji', () => {
    const samples = [
      'Hello, offline QR!',
      'café ✓ déjà vu',
      '日本語のテスト',
      'emoji 🐇 and ünïcode',
    ];
    for (const ecLevel of ['M', 'L'] as const) {
      for (const text of samples) {
        const encoded = encodeQrMatrix(text, ecLevel);
        const image = rasterizeMatrix(encoded.modules, { scale: 4, quietZone: 4 });
        const decoded = decodeQrPixels(image.rgba, image.width, image.height);
        expect(decoded).toEqual({
          text,
          version: encoded.version,
          ecLevel: encoded.ecLevel,
          maskPattern: encoded.maskPattern,
        });
      }
    }
  });

  it('decodes the pixel image produced by renderQrSvg', () => {
    const text = 'renderQrSvg round trip ✓';
    const svg = renderQrSvg(text, { sizePx: 240, quietZone: 4, ecLevel: 'M' });
    const encoded = encodeQrMatrix(text, 'M');
    const image = rasterizeSvg(svg, 4);
    expect(decodeQr(image.rgba, image.width, image.height)).toEqual({
      text,
      version: encoded.version,
      ecLevel: encoded.ecLevel,
      maskPattern: encoded.maskPattern,
    });
  });

  it('decodes the Version 14 M and L long payload limits and rejects one byte more', () => {
    const textM = 'M'.repeat(MAX_PAYLOAD_M[13]);
    const encodedM = encodeQrMatrix(textM, 'M');
    expect(encodedM.version).toBe(14);
    expect(encodedM.ecLevel).toBe('M');
    const imageM = rasterizeMatrix(encodedM.modules, { scale: 2, quietZone: 4 });
    expect(decodeQr(imageM.rgba, imageM.width, imageM.height)).toEqual({
      text: textM,
      version: 14,
      ecLevel: 'M',
      maskPattern: encodedM.maskPattern,
    });

    const textL = 'L'.repeat(MAX_PAYLOAD_L[13]);
    const encodedL = encodeQrMatrix(textL, 'L');
    expect(encodedL.version).toBe(14);
    expect(encodedL.ecLevel).toBe('L');
    const imageL = rasterizeMatrix(encodedL.modules, { scale: 2, quietZone: 4 });
    expect(decodeQr(imageL.rgba, imageL.width, imageL.height)).toEqual({
      text: textL,
      version: 14,
      ecLevel: 'L',
      maskPattern: encodedL.maskPattern,
    });

    const utf8Text = 'café 🐇 '.repeat(40);
    const encodedUtf8 = encodeQrMatrix(utf8Text, 'M');
    expect(encodedUtf8.version).toBe(14);
    expect(encodedUtf8.ecLevel).toBe('L');
    const imageUtf8 = rasterizeMatrix(encodedUtf8.modules, { scale: 2, quietZone: 4 });
    expect(decodeQr(imageUtf8.rgba, imageUtf8.width, imageUtf8.height)).toEqual({
      text: utf8Text,
      version: 14,
      ecLevel: 'L',
      maskPattern: encodedUtf8.maskPattern,
    });

    expect(() => encodeQrMatrix('x'.repeat(MAX_PAYLOAD_L[13] + 1), 'M')).toThrow(
      /exceeds maximum supported Version 14 capacity/
    );
  });

  it('finds the symbol with one pixel per module, wider margins, and a 90-degree rotation', () => {
    const text = 'placement ✓';
    const encoded = encodeQrMatrix(text, 'M');
    const tiny = rasterizeMatrix(encoded.modules, { scale: 1, quietZone: 0 });
    expect(decodeQr(tiny.rgba, tiny.width, tiny.height)).toEqual({
      text,
      version: encoded.version,
      ecLevel: encoded.ecLevel,
      maskPattern: encoded.maskPattern,
    });

    const padded = rasterizeMatrix(encoded.modules, {
      scale: 5,
      quietZone: 3,
      extraMargin: 4,
    });
    expect(decodeQr(padded.rgba, padded.width, padded.height)).toEqual({
      text,
      version: encoded.version,
      ecLevel: encoded.ecLevel,
      maskPattern: encoded.maskPattern,
    });

    const rotated = rasterizeMatrix(encoded.modules, { scale: 4, quietZone: 4 });
    const rotatedWidth = rotated.height;
    const rotatedRgba = new Uint8ClampedArray(rotated.rgba.length);
    for (let y = 0; y < rotated.height; y++) {
      for (let x = 0; x < rotated.width; x++) {
        const source = (y * rotated.width + x) * 4;
        const targetX = rotated.height - 1 - y;
        const targetY = x;
        const target = (targetY * rotatedWidth + targetX) * 4;
        rotatedRgba[target] = rotated.rgba[source];
        rotatedRgba[target + 1] = rotated.rgba[source + 1];
        rotatedRgba[target + 2] = rotated.rgba[source + 2];
        rotatedRgba[target + 3] = rotated.rgba[source + 3];
      }
    }
    expect(decodeQr(rotatedRgba, rotatedWidth, rotated.width)).toEqual({
      text,
      version: encoded.version,
      ecLevel: encoded.ecLevel,
      maskPattern: encoded.maskPattern,
    });
  });
});

describe('shouldMaskFlip masks', () => {
  it('applies each of the eight ISO/IEC 18004 mask conditions and rejects unknown masks', () => {
    expect([shouldMaskFlip(0, 0, 0), shouldMaskFlip(0, 0, 1)]).toEqual([true, false]);
    expect([shouldMaskFlip(1, 0, 1), shouldMaskFlip(1, 1, 1)]).toEqual([true, false]);
    expect([shouldMaskFlip(2, 1, 0), shouldMaskFlip(2, 1, 1)]).toEqual([true, false]);
    expect([shouldMaskFlip(3, 1, 2), shouldMaskFlip(3, 1, 1)]).toEqual([true, false]);
    expect([
      shouldMaskFlip(4, 0, 0),
      shouldMaskFlip(4, 2, 0),
      shouldMaskFlip(4, 0, 3),
      shouldMaskFlip(4, 2, 3),
    ]).toEqual([true, false, false, true]);
    expect([shouldMaskFlip(5, 0, 1), shouldMaskFlip(5, 1, 1)]).toEqual([true, false]);
    expect([shouldMaskFlip(6, 1, 1), shouldMaskFlip(6, 1, 3)]).toEqual([true, false]);
    expect([shouldMaskFlip(7, 0, 0), shouldMaskFlip(7, 1, 1), shouldMaskFlip(7, 1, 3)]).toEqual([
      true,
      false,
      true,
    ]);
    expect([shouldMaskFlip(8, 0, 0), shouldMaskFlip(-1, 0, 0)]).toEqual([false, false]);
  });
});

describe('decodeQr error correction and rejection', () => {
  it('corrects Reed-Solomon data errors and a damaged format copy', () => {
    const text = 'RS correction works';
    const encoded = encodeQrMatrix(text, 'M');
    expect(encoded.ecLevel).toBe('M');
    const damaged = cloneModules(encoded.modules);
    flipModule(damaged, 9, 9);
    flipModule(damaged, 9, 10);
    flipModule(damaged, 12, 12);
    flipModule(damaged, 12, 13);
    flipModule(damaged, 13, 11);
    flipModule(damaged, 8, 0);
    flipModule(damaged, 8, damaged.length - 1);
    const image = rasterizeMatrix(damaged, { scale: 4, quietZone: 4 });
    expect(decodeQr(image.rgba, image.width, image.height)).toEqual({
      text,
      version: encoded.version,
      ecLevel: encoded.ecLevel,
      maskPattern: encoded.maskPattern,
    });
  });

  it('returns null for blank, transparent, single-colour and noise images', () => {
    const blankWhite = new Uint8ClampedArray(80 * 80 * 4);
    blankWhite.fill(255);
    expect(decodeQr(blankWhite, 80, 80)).toBeNull();

    const blankBlack = new Uint8ClampedArray(64 * 64 * 4);
    for (let i = 0; i < 64 * 64; i++) blankBlack[i * 4 + 3] = 255;
    expect(decodeQr(blankBlack, 64, 64)).toBeNull();

    const transparent = new Uint8ClampedArray(64 * 64 * 4);
    expect(decodeQr(transparent, 64, 64)).toBeNull();

    const noise = new Uint8ClampedArray(120 * 120 * 4);
    let seed = 0x12345678;
    for (let i = 0; i < 120 * 120; i++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      const value = (seed >>> 24) & 1 ? 255 : 0;
      noise[i * 4] = value;
      noise[i * 4 + 1] = value;
      noise[i * 4 + 2] = value;
      noise[i * 4 + 3] = 255;
    }
    expect(decodeQr(noise, 120, 120)).toBeNull();
  });

  it('returns null for malformed input and damage beyond Reed-Solomon capacity', () => {
    const text = 'damage beyond capacity';
    const encoded = encodeQrMatrix(text, 'M');
    const image = rasterizeMatrix(encoded.modules, { scale: 4, quietZone: 4 });

    expect(decodeQr(image.rgba.slice(0, 20), image.width, image.height)).toBeNull();
    expect(decodeQr(image.rgba, 0, image.height)).toBeNull();
    expect(decodeQr(image.rgba, image.width, -4)).toBeNull();
    expect(decodeQr(image.rgba, image.width + 0.5, image.height)).toBeNull();
    expect(decodeQr(null as unknown as Uint8ClampedArray, image.width, image.height)).toBeNull();

    const damaged = cloneModules(encoded.modules);
    const size = damaged.length;
    for (let row = 9; row < size; row++) {
      for (let col = 9; col < size; col++) {
        flipModule(damaged, row, col);
      }
    }
    const damagedImage = rasterizeMatrix(damaged, { scale: 4, quietZone: 4 });
    expect(decodeQr(damagedImage.rgba, damagedImage.width, damagedImage.height)).toBeNull();
  });
});
