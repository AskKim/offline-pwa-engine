/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * PART 1 — FOR HUMANS: Reads a QR code from raw camera or image pixels, so a phone can scan a
 * printed code offline without calling a cloud service.
 * PART 2 — FOR AI / DEVELOPERS:
 *
 * Pure Content-Agnostic ISO/IEC 18004 QR Code Decoder (`@engine/primitives/qrDecoder.ts`).
 *
 * Accepts RGBA pixel data (`Uint8ClampedArray`), width and height, finds the three finder
 * patterns, samples the module matrix, reads and error-corrects format and version information,
 * unmasks the data, corrects Reed-Solomon errors per block, and decodes Byte-mode UTF-8 payloads
 * produced by `encodeQrMatrix` / `renderQrSvg` (Versions 1–14, EC levels M and L).
 *
 * Zero DOM, zero Node built-ins, zero React, zero domain terminology.
 */

export type QrDecodeErrorCorrectionLevel = 'M' | 'L';

export interface QrDecodeResult {
  text: string;
  version: number;
  ecLevel: QrDecodeErrorCorrectionLevel;
  maskPattern: number;
}

interface VersionEcSpec {
  version: number;
  totalCodewords: number;
  ecPerBlock: number;
  group1Blocks: number;
  group1Data: number;
  group2Blocks: number;
  group2Data: number;
}

interface FinderCandidate {
  minX: number;
  minY: number;
  width: number;
  height: number;
  centerX: number;
  centerY: number;
  moduleSize: number;
  matchCount: number;
  area: number;
}

interface FinderTriple {
  topLeft: FinderCandidate;
  uVector: { x: number; y: number };
  vVector: { x: number; y: number };
  moduleSize: number;
  legPixels: number;
}

interface FormatInfo {
  ecLevel: QrDecodeErrorCorrectionLevel;
  maskPattern: number;
  distance: number;
}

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

// ISO/IEC 18004 Annex E — Alignment pattern center positions per version (1-indexed)
const ALIGNMENT_CENTERS: readonly (readonly number[])[] = [
  [],
  [],
  [6, 18],
  [6, 22],
  [6, 26],
  [6, 30],
  [6, 34],
  [6, 22, 38],
  [6, 24, 42],
  [6, 26, 46],
  [6, 28, 50],
  [6, 30, 54],
  [6, 32, 58],
  [6, 34, 62],
  [6, 26, 46, 66],
];

// GF(256) tables for Reed-Solomon decoding over primitive polynomial 0x11d.
const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
{
  let value = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = value;
    GF_LOG[value] = i;
    value <<= 1;
    if (value & 0x100) value ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) {
    GF_EXP[i] = GF_EXP[i - 255];
  }
}

function gfMultiply(a: number, b: number): number {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

function gfInverse(a: number): number {
  return GF_EXP[255 - GF_LOG[a]];
}

function gfPowerAlpha(exponent: number): number {
  const normalized = ((exponent % 255) + 255) % 255;
  return GF_EXP[normalized];
}

function popcount(value: number): number {
  let count = 0;
  let remaining = value;
  while (remaining !== 0) {
    count += remaining & 1;
    remaining >>>= 1;
  }
  return count;
}

function toGrayscale(rgba: Uint8ClampedArray, width: number, height: number): Uint8Array {
  const pixelCount = width * height;
  const gray = new Uint8Array(pixelCount);
  for (let index = 0, offset = 0; index < pixelCount; index++, offset += 4) {
    const alpha = rgba[offset + 3] / 255;
    const luminance = rgba[offset] * 0.299 + rgba[offset + 1] * 0.587 + rgba[offset + 2] * 0.114;
    gray[index] = Math.round(luminance * alpha + 255 * (1 - alpha));
  }
  return gray;
}

function otsuThreshold(gray: Uint8Array): number | null {
  const histogram = new Uint32Array(256);
  let minimum = 255;
  let maximum = 0;
  for (let i = 0; i < gray.length; i++) {
    const value = gray[i];
    histogram[value] += 1;
    if (value < minimum) minimum = value;
    if (value > maximum) maximum = value;
  }
  if (maximum - minimum < 16) return null;

  const total = gray.length;
  let sumAll = 0;
  for (let value = 0; value < 256; value++) sumAll += value * histogram[value];

  let sumBackground = 0;
  let weightBackground = 0;
  let bestVariance = -1;
  let threshold = minimum;
  for (let value = 0; value < 256; value++) {
    weightBackground += histogram[value];
    if (weightBackground === 0) continue;
    const weightForeground = total - weightBackground;
    if (weightForeground === 0) break;
    sumBackground += value * histogram[value];
    const meanBackground = sumBackground / weightBackground;
    const meanForeground = (sumAll - sumBackground) / weightForeground;
    const spread = meanBackground - meanForeground;
    const variance = weightBackground * weightForeground * spread * spread;
    if (variance > bestVariance) {
      bestVariance = variance;
      threshold = value;
    }
  }
  return threshold;
}

function sampleGrayAt(
  gray: Uint8Array,
  width: number,
  height: number,
  x: number,
  y: number
): number {
  const sampleX = x - 0.5;
  const sampleY = y - 0.5;
  const x0 = Math.floor(sampleX);
  const y0 = Math.floor(sampleY);
  const tx = sampleX - x0;
  const ty = sampleY - y0;
  const left = x0 < 0 ? 0 : x0 >= width ? width - 1 : x0;
  const right = x0 + 1 < 0 ? 0 : x0 + 1 >= width ? width - 1 : x0 + 1;
  const top = y0 < 0 ? 0 : y0 >= height ? height - 1 : y0;
  const bottom = y0 + 1 < 0 ? 0 : y0 + 1 >= height ? height - 1 : y0 + 1;
  const topLeft = gray[top * width + left];
  const topRight = gray[top * width + right];
  const bottomLeft = gray[bottom * width + left];
  const bottomRight = gray[bottom * width + right];
  const topValue = topLeft + (topRight - topLeft) * tx;
  const bottomValue = bottomLeft + (bottomRight - bottomLeft) * tx;
  return topValue + (bottomValue - topValue) * ty;
}

function buildFunctionMask(version: number, size: number): boolean[][] {
  const isFunction = Array.from({ length: size }, () => Array<boolean>(size).fill(false));
  const mark = (row: number, col: number) => {
    if (row >= 0 && row < size && col >= 0 && col < size) isFunction[row][col] = true;
  };

  for (let i = 0; i < size; i++) {
    mark(6, i);
    mark(i, 6);
  }

  const markFinderArea = (centerRow: number, centerCol: number) => {
    for (let dy = -4; dy <= 4; dy++) {
      for (let dx = -4; dx <= 4; dx++) {
        mark(centerRow + dy, centerCol + dx);
      }
    }
  };
  markFinderArea(3, 3);
  markFinderArea(3, size - 4);
  markFinderArea(size - 4, 3);

  const centers = ALIGNMENT_CENTERS[version] || [];
  for (let i = 0; i < centers.length; i++) {
    for (let j = 0; j < centers.length; j++) {
      if (
        (i === 0 && j === 0) ||
        (i === 0 && j === centers.length - 1) ||
        (i === centers.length - 1 && j === 0)
      ) {
        continue;
      }
      const centerRow = centers[i];
      const centerCol = centers[j];
      for (let dy = -2; dy <= 2; dy++) {
        for (let dx = -2; dx <= 2; dx++) {
          mark(centerRow + dy, centerCol + dx);
        }
      }
    }
  }

  for (let i = 0; i <= 5; i++) {
    mark(8, i);
    mark(i, 8);
  }
  mark(8, 7);
  mark(8, 8);
  mark(7, 8);
  for (let i = 0; i < 8; i++) mark(8, size - 1 - i);
  for (let i = 0; i < 7; i++) mark(size - 1 - i, 8);
  mark(size - 8, 8);

  if (version >= 7) {
    for (let i = 0; i < 18; i++) {
      const a = Math.floor(i / 3);
      const b = (i % 3) + size - 11;
      mark(b, a);
      mark(a, b);
    }
  }

  return isFunction;
}

function shouldMaskFlip(mask: number, row: number, col: number): boolean {
  switch (mask) {
    case 0:
      return (row + col) % 2 === 0;
    case 1:
      return row % 2 === 0;
    case 2:
      return col % 3 === 0;
    case 3:
      return (row + col) % 3 === 0;
    case 4:
      return (Math.floor(row / 2) + Math.floor(col / 3)) % 2 === 0;
    case 5:
      return ((row * col) % 2) + ((row * col) % 3) === 0;
    case 6:
      return (((row * col) % 2) + ((row * col) % 3)) % 2 === 0;
    case 7:
      return (((row + col) % 2) + ((row * col) % 3)) % 2 === 0;
    default:
      return false;
  }
}

function matchesFinderTemplate(
  gray: Uint8Array,
  width: number,
  height: number,
  threshold: number,
  minX: number,
  minY: number,
  boxWidth: number,
  boxHeight: number
): number {
  let matches = 0;
  for (let row = 0; row < 7; row++) {
    for (let col = 0; col < 7; col++) {
      const x = minX + ((col + 0.5) * boxWidth) / 7;
      const y = minY + ((row + 0.5) * boxHeight) / 7;
      const isDark = sampleGrayAt(gray, width, height, x, y) <= threshold;
      const distance = Math.max(Math.abs(row - 3), Math.abs(col - 3));
      const expectedDark = distance === 3 || distance <= 1;
      if (isDark === expectedDark) matches += 1;
    }
  }
  return matches;
}

function findFinderCandidates(
  binary: Uint8Array,
  gray: Uint8Array,
  width: number,
  height: number,
  threshold: number
): FinderCandidate[] {
  const pixelCount = width * height;
  const queue = new Int32Array(pixelCount);
  const candidates: FinderCandidate[] = [];

  for (let start = 0; start < pixelCount; start++) {
    if (binary[start] === 0) continue;
    let head = 0;
    let tail = 0;
    queue[tail++] = start;
    binary[start] = 0;
    let area = 0;
    let minX = width;
    let minY = height;
    let maxX = -1;
    let maxY = -1;

    while (head < tail) {
      const current = queue[head++];
      const x = current % width;
      const y = (current - x) / width;
      area += 1;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;

      if (x > 0) {
        const left = current - 1;
        if (binary[left] === 1) {
          binary[left] = 0;
          queue[tail++] = left;
        }
      }
      if (x + 1 < width) {
        const right = current + 1;
        if (binary[right] === 1) {
          binary[right] = 0;
          queue[tail++] = right;
        }
      }
      if (y > 0) {
        const up = current - width;
        if (binary[up] === 1) {
          binary[up] = 0;
          queue[tail++] = up;
        }
      }
      if (y + 1 < height) {
        const down = current + width;
        if (binary[down] === 1) {
          binary[down] = 0;
          queue[tail++] = down;
        }
      }
    }

    const boxWidth = maxX - minX + 1;
    const boxHeight = maxY - minY + 1;
    if (boxWidth < 7 || boxHeight < 7) continue;
    if (Math.abs(boxWidth - boxHeight) > Math.max(2, Math.floor(Math.min(boxWidth, boxHeight) * 0.25))) {
      continue;
    }
    const fillRatio = area / (boxWidth * boxHeight);
    if (fillRatio < 0.2 || fillRatio > 0.75) continue;

    const matchCount = matchesFinderTemplate(
      gray,
      width,
      height,
      threshold,
      minX,
      minY,
      boxWidth,
      boxHeight
    );
    if (matchCount < 44) continue;

    candidates.push({
      minX,
      minY,
      width: boxWidth,
      height: boxHeight,
      centerX: minX + boxWidth / 2,
      centerY: minY + boxHeight / 2,
      moduleSize: (boxWidth + boxHeight) / 14,
      matchCount,
      area,
    });
  }

  candidates.sort((a, b) => b.area - a.area || b.matchCount - a.matchCount);
  return candidates.slice(0, 12);
}

function distanceSquared(
  ax: number,
  ay: number,
  bx: number,
  by: number
): number {
  const dx = ax - bx;
  const dy = ay - by;
  return dx * dx + dy * dy;
}

function pickFinderTriple(candidates: FinderCandidate[]): FinderTriple | null {
  if (candidates.length < 3) return null;
  let best: FinderTriple | null = null;
  let bestScore = Number.POSITIVE_INFINITY;

  for (let i = 0; i < candidates.length - 2; i++) {
    for (let j = i + 1; j < candidates.length - 1; j++) {
      for (let k = j + 1; k < candidates.length; k++) {
        const points = [candidates[i], candidates[j], candidates[k]];
        const pairs: Array<{ a: number; b: number; d2: number }> = [
          { a: 0, b: 1, d2: distanceSquared(points[0].centerX, points[0].centerY, points[1].centerX, points[1].centerY) },
          { a: 0, b: 2, d2: distanceSquared(points[0].centerX, points[0].centerY, points[2].centerX, points[2].centerY) },
          { a: 1, b: 2, d2: distanceSquared(points[1].centerX, points[1].centerY, points[2].centerX, points[2].centerY) },
        ];
        pairs.sort((left, right) => left.d2 - right.d2);
        const legA = pairs[0];
        const legB = pairs[1];
        const diagonal = pairs[2];
        if (legA.d2 <= 0 || legB.d2 <= 0 || diagonal.d2 <= 0) continue;

        const ratioLegs = Math.sqrt(legA.d2 / legB.d2);
        if (ratioLegs < 0.8 || ratioLegs > 1.25) continue;
        const ratioDiagonal = diagonal.d2 / ((legA.d2 + legB.d2) / 2);
        if (ratioDiagonal < 1.65 || ratioDiagonal > 2.35) continue;

        const sizes = points.map((point) => point.moduleSize);
        const minSize = Math.min.apply(null, sizes);
        const maxSize = Math.max.apply(null, sizes);
        if (minSize <= 0 || maxSize / minSize > 1.3) continue;

        let topLeftIndex = -1;
        for (const endpoint of [legA.a, legA.b]) {
          if (endpoint === legB.a || endpoint === legB.b) {
            topLeftIndex = endpoint;
            break;
          }
        }
        if (topLeftIndex < 0) continue;
        const topLeft = points[topLeftIndex];
        const others = points.filter((_, index) => index !== topLeftIndex);
        if (others.length !== 2) continue;

        let vectorA = {
          x: others[0].centerX - topLeft.centerX,
          y: others[0].centerY - topLeft.centerY,
        };
        let vectorB = {
          x: others[1].centerX - topLeft.centerX,
          y: others[1].centerY - topLeft.centerY,
        };
        const cross = vectorA.x * vectorB.y - vectorA.y * vectorB.x;
        if (Math.abs(cross) < 1e-6) continue;
        if (cross < 0) {
          const swap = vectorA;
          vectorA = vectorB;
          vectorB = swap;
        }

        const averageLegPixels = (Math.sqrt(legA.d2) + Math.sqrt(legB.d2)) / 2;
        const moduleSize = (sizes[0] + sizes[1] + sizes[2]) / 3;
        const score =
          Math.abs(ratioLegs - 1) +
          Math.abs(ratioDiagonal - 2) / 2 +
          (maxSize / minSize - 1);
        if (score < bestScore) {
          bestScore = score;
          best = {
            topLeft,
            uVector: vectorA,
            vVector: vectorB,
            moduleSize,
            legPixels: averageLegPixels,
          };
        }
      }
    }
  }

  return best;
}

function candidateVersions(triple: FinderTriple): number[] {
  const estimatedSize = triple.legPixels / triple.moduleSize + 7;
  const versions: number[] = [];
  for (let version = 1; version <= 14; version++) {
    const size = version * 4 + 17;
    versions.push(version);
  }
  versions.sort((a, b) => {
    const sizeA = a * 4 + 17;
    const sizeB = b * 4 + 17;
    return Math.abs(sizeA - estimatedSize) - Math.abs(sizeB - estimatedSize);
  });
  return versions.slice(0, 3);
}

function sampleMatrix(
  gray: Uint8Array,
  width: number,
  height: number,
  threshold: number,
  triple: FinderTriple,
  version: number
): boolean[][] | null {
  const size = version * 4 + 17;
  const span = size - 7;
  if (span <= 0) return null;
  const ux = triple.uVector.x / span;
  const uy = triple.uVector.y / span;
  const vx = triple.vVector.x / span;
  const vy = triple.vVector.y / span;
  const matrix = Array.from({ length: size }, () => Array<boolean>(size).fill(false));

  for (let row = 0; row < size; row++) {
    for (let col = 0; col < size; col++) {
      const x = triple.topLeft.centerX + (col - 3) * ux + (row - 3) * vx;
      const y = triple.topLeft.centerY + (col - 3) * uy + (row - 3) * vy;
      if (x < 0 || y < 0 || x > width || y > height) return null;
      matrix[row][col] = sampleGrayAt(gray, width, height, x, y) <= threshold;
    }
  }
  return matrix;
}

function matrixHasFinderPatterns(matrix: boolean[][]): boolean {
  const size = matrix.length;
  const check = (startRow: number, startCol: number): boolean => {
    let matches = 0;
    for (let row = 0; row < 7; row++) {
      for (let col = 0; col < 7; col++) {
        const distance = Math.max(Math.abs(row - 3), Math.abs(col - 3));
        const expectedDark = distance === 3 || distance <= 1;
        if (matrix[startRow + row][startCol + col] === expectedDark) matches += 1;
      }
    }
    return matches >= 45;
  };
  return check(0, 0) && check(0, size - 7) && check(size - 7, 0);
}

function decodeFormatWord(read: number): FormatInfo | null {
  let best: FormatInfo | null = null;
  for (let ecBits = 0; ecBits <= 1; ecBits++) {
    for (let mask = 0; mask < 8; mask++) {
      const data = (ecBits << 3) | mask;
      let remainder = data;
      for (let i = 0; i < 10; i++) {
        remainder = (remainder << 1) ^ ((remainder >>> 9) * 0x537);
      }
      const codeword = ((data << 10) | remainder) ^ 0x5412;
      const distance = popcount(read ^ codeword);
      if (best === null || distance < best.distance) {
        best = {
          ecLevel: ecBits === 1 ? 'L' : 'M',
          maskPattern: mask,
          distance,
        };
      }
    }
  }
  return best !== null && best.distance <= 3 ? best : null;
}

function readFormatCopy(matrix: boolean[][], copy: number): number {
  const size = matrix.length;
  const coordinates: Array<[number, number]> = [];
  if (copy === 0) {
    for (let i = 0; i <= 5; i++) coordinates.push([8, i]);
    coordinates.push([8, 7], [8, 8], [7, 8]);
    for (let i = 0; i <= 5; i++) coordinates.push([5 - i, 8]);
  } else {
    for (let i = 0; i < 7; i++) coordinates.push([size - 1 - i, 8]);
    for (let i = 0; i < 8; i++) coordinates.push([8, size - 8 + i]);
  }
  let value = 0;
  for (let i = 0; i < coordinates.length; i++) {
    const [row, col] = coordinates[i];
    value = (value << 1) | (matrix[row][col] ? 1 : 0);
  }
  return value;
}

function readFormatInfo(matrix: boolean[][]): FormatInfo | null {
  const first = decodeFormatWord(readFormatCopy(matrix, 0));
  const second = decodeFormatWord(readFormatCopy(matrix, 1));
  if (first !== null && second !== null) {
    if (first.distance < second.distance) return first;
    if (second.distance < first.distance) return second;
    if (first.ecLevel === second.ecLevel && first.maskPattern === second.maskPattern) return first;
    return null;
  }
  return first !== null ? first : second;
}

function versionCodeword(version: number): number {
  let remainder = version;
  for (let i = 0; i < 12; i++) {
    remainder = (remainder << 1) ^ ((remainder >>> 11) * 0x1f25);
  }
  return (version << 12) | remainder;
}

function readVersionCopy(matrix: boolean[][], copy: number): number {
  const size = matrix.length;
  let value = 0;
  for (let i = 0; i < 18; i++) {
    const a = Math.floor(i / 3);
    const b = (i % 3) + size - 11;
    const bit = copy === 0 ? matrix[a][b] : matrix[b][a];
    if (bit) value |= 1 << i;
  }
  return value;
}

function decodeVersionWord(read: number): number | null {
  let bestVersion = 0;
  let bestDistance = Number.POSITIVE_INFINITY;
  for (let version = 7; version <= 14; version++) {
    const distance = popcount(read ^ versionCodeword(version));
    if (distance < bestDistance) {
      bestDistance = distance;
      bestVersion = version;
    }
  }
  return bestDistance <= 3 ? bestVersion : null;
}

function readVersionInfo(matrix: boolean[][]): number | null {
  const first = decodeVersionWord(readVersionCopy(matrix, 0));
  const second = decodeVersionWord(readVersionCopy(matrix, 1));
  if (first !== null && second !== null) {
    if (first === second) return first;
    const firstDistance = popcount(readVersionCopy(matrix, 0) ^ versionCodeword(first));
    const secondDistance = popcount(readVersionCopy(matrix, 1) ^ versionCodeword(second));
    return firstDistance < secondDistance ? first : second;
  }
  return first !== null ? first : second;
}

function getVersionSpec(
  version: number,
  ecLevel: QrDecodeErrorCorrectionLevel
): VersionEcSpec {
  const specs = ecLevel === 'L' ? VERSION_SPECS_L : VERSION_SPECS_M;
  return specs[version - 1];
}

function readRawCodewords(
  matrix: boolean[][],
  version: number,
  maskPattern: number,
  spec: VersionEcSpec
): Uint8Array | null {
  const size = matrix.length;
  const isFunction = buildFunctionMask(version, size);
  const totalBits = spec.totalCodewords * 8;
  const bits = new Uint8Array(totalBits);
  let bitIndex = 0;

  for (let rightCol = size - 1; rightCol >= 1; rightCol -= 2) {
    if (rightCol === 6) rightCol = 5;
    const upward = ((rightCol + 1) & 2) === 0;
    for (let step = 0; step < size; step++) {
      const row = upward ? size - 1 - step : step;
      for (let dx = 0; dx < 2; dx++) {
        const col = rightCol - dx;
        if (isFunction[row][col]) continue;
        if (bitIndex >= totalBits) continue;
        let dark = matrix[row][col];
        if (shouldMaskFlip(maskPattern, row, col)) dark = !dark;
        bits[bitIndex++] = dark ? 1 : 0;
      }
    }
  }
  if (bitIndex < totalBits) return null;

  const codewords = new Uint8Array(spec.totalCodewords);
  for (let i = 0; i < totalBits; i++) {
    if (bits[i] === 1) codewords[i >>> 3] |= 1 << (7 - (i & 7));
  }
  return codewords;
}

function evaluatePolynomial(codewords: Uint8Array, x: number): number {
  let result = 0;
  for (let i = 0; i < codewords.length; i++) {
    result = gfMultiply(result, x) ^ codewords[i];
  }
  return result;
}

function correctReedSolomonBlock(
  codewords: Uint8Array,
  ecCount: number
): Uint8Array | null {
  const syndromes = new Uint8Array(ecCount);
  let hasError = false;
  for (let i = 0; i < ecCount; i++) {
    const syndrome = evaluatePolynomial(codewords, GF_EXP[i]);
    syndromes[i] = syndrome;
    if (syndrome !== 0) hasError = true;
  }
  const corrected = codewords.slice();
  if (!hasError) return corrected;

  let locator: number[] = [1];
  let previous: number[] = [1];
  let degree = 0;
  let shift = 1;
  let lastDiscrepancy = 1;

  for (let n = 0; n < ecCount; n++) {
    let discrepancy = syndromes[n];
    for (let i = 1; i <= degree; i++) {
      const coefficient = i < locator.length ? locator[i] : 0;
      discrepancy ^= gfMultiply(coefficient, syndromes[n - i]);
    }
    if (discrepancy === 0) {
      shift += 1;
      continue;
    }
    const saved = locator.slice();
    const factor = gfMultiply(discrepancy, gfInverse(lastDiscrepancy));
    const requiredLength = previous.length + shift;
    while (locator.length < requiredLength) locator.push(0);
    for (let i = 0; i < previous.length; i++) {
      locator[i + shift] ^= gfMultiply(factor, previous[i]);
    }
    if (2 * degree <= n) {
      degree = n + 1 - degree;
      previous = saved;
      lastDiscrepancy = discrepancy;
      shift = 1;
    } else {
      shift += 1;
    }
  }

  if (degree === 0 || degree > ecCount / 2) return null;

  const positions: number[] = [];
  const locations: number[] = [];
  const blockLength = corrected.length;
  for (let position = 0; position < blockLength; position++) {
    const exponent = blockLength - 1 - position;
    const inverseRoot = gfPowerAlpha(-exponent);
    let value = 0;
    for (let i = locator.length - 1; i >= 0; i--) {
      value = gfMultiply(value, inverseRoot) ^ locator[i];
    }
    if (value === 0) {
      positions.push(position);
      locations.push(gfPowerAlpha(exponent));
    }
  }
  if (positions.length !== degree) return null;

  const matrix: number[][] = [];
  for (let row = 0; row < degree; row++) {
    const equation = Array<number>(degree + 1).fill(0);
    for (let col = 0; col < degree; col++) {
      equation[col] = gfPowerAlpha(GF_LOG[locations[col]] * row);
    }
    equation[degree] = syndromes[row];
    matrix.push(equation);
  }

  for (let col = 0; col < degree; col++) {
    let pivot = col;
    while (pivot < degree && matrix[pivot][col] === 0) pivot += 1;
    if (pivot === degree) return null;
    if (pivot !== col) {
      const swap = matrix[col];
      matrix[col] = matrix[pivot];
      matrix[pivot] = swap;
    }
    const inverse = gfInverse(matrix[col][col]);
    for (let c = col; c <= degree; c++) {
      matrix[col][c] = gfMultiply(matrix[col][c], inverse);
    }
    for (let row = 0; row < degree; row++) {
      if (row === col || matrix[row][col] === 0) continue;
      const factor = matrix[row][col];
      for (let c = col; c <= degree; c++) {
        matrix[row][c] ^= gfMultiply(factor, matrix[col][c]);
      }
    }
  }

  for (let i = 0; i < degree; i++) {
    corrected[positions[i]] ^= matrix[i][degree];
  }
  for (let i = 0; i < ecCount; i++) {
    if (evaluatePolynomial(corrected, GF_EXP[i]) !== 0) return null;
  }
  return corrected;
}

function correctAndDeinterleave(
  raw: Uint8Array,
  spec: VersionEcSpec
): Uint8Array | null {
  if (raw.length !== spec.totalCodewords) return null;
  const blockDataLengths: number[] = [];
  for (let i = 0; i < spec.group1Blocks; i++) blockDataLengths.push(spec.group1Data);
  for (let i = 0; i < spec.group2Blocks; i++) blockDataLengths.push(spec.group2Data);
  const blockCount = blockDataLengths.length;
  if (blockCount === 0) return null;

  const dataBlocks: Uint8Array[] = [];
  for (let i = 0; i < blockCount; i++) dataBlocks.push(new Uint8Array(blockDataLengths[i]));
  const ecBlocks: Uint8Array[] = [];
  for (let i = 0; i < blockCount; i++) ecBlocks.push(new Uint8Array(spec.ecPerBlock));

  let offset = 0;
  let maxDataLength = 0;
  for (let i = 0; i < blockDataLengths.length; i++) {
    if (blockDataLengths[i] > maxDataLength) maxDataLength = blockDataLengths[i];
  }
  for (let index = 0; index < maxDataLength; index++) {
    for (let block = 0; block < blockCount; block++) {
      if (index < blockDataLengths[block]) {
        dataBlocks[block][index] = raw[offset++];
      }
    }
  }
  for (let index = 0; index < spec.ecPerBlock; index++) {
    for (let block = 0; block < blockCount; block++) {
      ecBlocks[block][index] = raw[offset++];
    }
  }
  if (offset !== raw.length) return null;

  let totalDataLength = 0;
  for (let i = 0; i < blockCount; i++) totalDataLength += blockDataLengths[i];
  const correctedData = new Uint8Array(totalDataLength);
  let outputOffset = 0;
  for (let block = 0; block < blockCount; block++) {
    const dataLength = blockDataLengths[block];
    const blockCodewords = new Uint8Array(dataLength + spec.ecPerBlock);
    blockCodewords.set(dataBlocks[block], 0);
    blockCodewords.set(ecBlocks[block], dataLength);
    const corrected = correctReedSolomonBlock(blockCodewords, spec.ecPerBlock);
    if (corrected === null) return null;
    correctedData.set(corrected.slice(0, dataLength), outputOffset);
    outputOffset += dataLength;
  }
  return correctedData;
}

function decodeUtf8(bytes: Uint8Array): string | null {
  const codePoints: number[] = [];
  let index = 0;
  while (index < bytes.length) {
    const first = bytes[index++];
    if (first < 0x80) {
      codePoints.push(first);
      continue;
    }
    let codePoint: number;
    let continuationCount: number;
    let minimum: number;
    if ((first & 0xe0) === 0xc0) {
      codePoint = first & 0x1f;
      continuationCount = 1;
      minimum = 0x80;
    } else if ((first & 0xf0) === 0xe0) {
      codePoint = first & 0x0f;
      continuationCount = 2;
      minimum = 0x800;
    } else if ((first & 0xf8) === 0xf0) {
      codePoint = first & 0x07;
      continuationCount = 3;
      minimum = 0x10000;
    } else {
      return null;
    }
    if (index + continuationCount > bytes.length) return null;
    for (let i = 0; i < continuationCount; i++) {
      const next = bytes[index++];
      if ((next & 0xc0) !== 0x80) return null;
      codePoint = (codePoint << 6) | (next & 0x3f);
    }
    if (codePoint < minimum || codePoint > 0x10ffff) return null;
    if (codePoint >= 0xd800 && codePoint <= 0xdfff) return null;
    codePoints.push(codePoint);
  }

  let text = '';
  for (let i = 0; i < codePoints.length; i++) {
    const codePoint = codePoints[i];
    if (codePoint <= 0xffff) {
      text += String.fromCharCode(codePoint);
    } else {
      const offset = codePoint - 0x10000;
      text += String.fromCharCode(0xd800 + (offset >> 10), 0xdc00 + (offset & 0x3ff));
    }
  }
  return text;
}

function decodeBytePayload(data: Uint8Array, version: number): string | null {
  let bitIndex = 0;
  const totalBits = data.length * 8;
  const readBits = (count: number): number | null => {
    if (count < 0 || bitIndex + count > totalBits) return null;
    let value = 0;
    for (let i = 0; i < count; i++) {
      const byte = data[bitIndex >>> 3];
      const bit = (byte >>> (7 - (bitIndex & 7))) & 1;
      value = (value << 1) | bit;
      bitIndex += 1;
    }
    return value;
  };

  const mode = readBits(4);
  if (mode !== 0b0100) return null;
  const countBits = version <= 9 ? 8 : 16;
  const byteCount = readBits(countBits);
  if (byteCount === null || byteCount * 8 > totalBits - bitIndex) return null;
  const payload = new Uint8Array(byteCount);
  for (let i = 0; i < byteCount; i++) {
    const value = readBits(8);
    if (value === null) return null;
    payload[i] = value;
  }
  return decodeUtf8(payload);
}

function decodeQrImage(
  rgba: Uint8ClampedArray,
  width: number,
  height: number
): QrDecodeResult | null {
  if (!rgba || typeof width !== 'number' || typeof height !== 'number') return null;
  if (!Number.isFinite(width) || !Number.isFinite(height)) return null;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    return null;
  }
  if (rgba.length < width * height * 4) return null;

  const gray = toGrayscale(rgba, width, height);
  const threshold = otsuThreshold(gray);
  if (threshold === null) return null;
  const binary = new Uint8Array(width * height);
  for (let i = 0; i < gray.length; i++) {
    binary[i] = gray[i] <= threshold ? 1 : 0;
  }

  const candidates = findFinderCandidates(binary, gray, width, height, threshold);
  const triple = pickFinderTriple(candidates);
  if (triple === null) return null;

  for (const version of candidateVersions(triple)) {
    const matrix = sampleMatrix(gray, width, height, threshold, triple, version);
    if (matrix === null) continue;
    if (!matrixHasFinderPatterns(matrix)) continue;
    if (version >= 7) {
      const versionInfo = readVersionInfo(matrix);
      if (versionInfo !== version) continue;
    }
    const format = readFormatInfo(matrix);
    if (format === null) continue;
    const spec = getVersionSpec(version, format.ecLevel);
    const rawCodewords = readRawCodewords(matrix, version, format.maskPattern, spec);
    if (rawCodewords === null) continue;
    const dataCodewords = correctAndDeinterleave(rawCodewords, spec);
    if (dataCodewords === null) continue;
    const text = decodeBytePayload(dataCodewords, version);
    if (text === null) continue;
    return {
      text,
      version,
      ecLevel: format.ecLevel,
      maskPattern: format.maskPattern,
    };
  }
  return null;
}

/**
 * Decodes one QR symbol from raw RGBA pixels and returns its Byte-mode UTF-8 payload, or `null`.
 */
export function decodeQr(
  rgba: Uint8ClampedArray,
  width: number,
  height: number
): QrDecodeResult | null {
  return decodeQrImage(rgba, width, height);
}

/**
 * Alias for `decodeQr` that names the RGBA input explicitly.
 */
export const decodeQrPixels = decodeQr;
