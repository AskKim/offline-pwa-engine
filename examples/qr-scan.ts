/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Example: budget, encode and scan one QR payload in memory, plus probe browser support.
 */
import { encodeQrMatrix } from '@engine/primitives/qrCodec';
import { measureQrPayload } from '@engine/primitives/qrPayloadBudget';
import { scanQrImage } from '@features/qr-scanner';
import { createQrBrowserAdapter } from '@features/qr-scanner/qrScannerBrowser';

function rasterizeMatrix(modules: boolean[][], scale = 3, quietZone = 4) {
  const moduleSize = modules.length;
  const totalUnits = moduleSize + quietZone * 2;
  const pixelWidth = totalUnits * scale;
  const data = new Uint8ClampedArray(pixelWidth * pixelWidth * 4);
  data.fill(255);
  for (let row = 0; row < moduleSize; row += 1) {
    for (let col = 0; col < moduleSize; col += 1) {
      if (!modules[row][col]) continue;
      const startY = (quietZone + row) * scale;
      const startX = (quietZone + col) * scale;
      for (let y = startY; y < startY + scale; y += 1) {
        for (let x = startX; x < startX + scale; x += 1) {
          const pixel = (y * pixelWidth + x) * 4;
          data[pixel] = 0;
          data[pixel + 1] = 0;
          data[pixel + 2] = 0;
          data[pixel + 3] = 255;
        }
      }
    }
  }
  return { data, width: pixelWidth, height: pixelWidth };
}

/**
 * Use when you want to budget, encode and scan one QR payload without a browser.
 * Needs a payload that fits Version 14; returns the decoded text, version and timestamp.
 */
export function runQrScanExample(text: string): {
  text: string;
  version: number;
  timestamp: number;
} {
  const budget = measureQrPayload(text, { preferredEc: 'M' });
  if (!budget.fits) {
    throw new Error(`Payload is too large: ${budget.utf8ByteCount} bytes.`);
  }
  const matrix = encodeQrMatrix(text, 'M');
  const frame = rasterizeMatrix(matrix.modules);
  const outcome = scanQrImage(frame, { now: () => 0 });
  if (outcome.status !== 'found') {
    const message = outcome.error ? outcome.error.message : outcome.status;
    throw new Error(`QR scan failed: ${message}`);
  }
  return {
    text: outcome.result.text,
    version: outcome.result.version,
    timestamp: outcome.result.timestamp,
  };
}

/**
 * Use when you want to check what the browser QR adapter supports before starting a scan.
 * Needs no arguments; returns the camera and image-decode probe booleans.
 */
export function probeQrScanBrowserExample(): { camera: boolean; imageDecode: boolean } {
  const probe = createQrBrowserAdapter().probe();
  return { camera: probe.camera, imageDecode: probe.imageDecode };
}
