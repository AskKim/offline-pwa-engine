/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Example: standalone OCR text pipeline using the documented `@features/ocr-parser` subpath.
 */
import { normalizeOcrExtractedText } from '@features/ocr-parser';

export function runOcrPassExample(rawText: string): string {
  return normalizeOcrExtractedText(rawText);
}
