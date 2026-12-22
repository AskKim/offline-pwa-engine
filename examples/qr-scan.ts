/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Example: standalone QR payload codec using the documented `@engine/primitives/qrCodec` subpath.
 */
import { encodeQrPayloadHeader } from '@engine/primitives/qrCodec';

export function runQrScanExample(version: number, part: number, total: number): string {
  return encodeQrPayloadHeader({ version, part, total });
}
