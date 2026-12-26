/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * PART 1 — FOR HUMANS: Decides which QR code squares flip for each mask pattern, so the QR maker and reader share one rule.
 * PART 2 — FOR AI / DEVELOPERS:
 *
 * Pure Content-Agnostic ISO/IEC 18004 QR Mask Pattern Helper (`@engine/primitives/qrMask.ts`).
 *
 * One implementation of `shouldMaskFlip` shared by the QR encoder (`qrCodec`) and decoder
 * (`qrDecoder`). Zero DOM, zero Node built-ins, zero React, zero domain terminology.
 */

export function shouldMaskFlip(mask: number, row: number, col: number): boolean {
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
