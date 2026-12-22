/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Example: standalone OCR text pipeline using the documented `@features/ocr-parser` subpath.
 */
import { extractStructuredFieldsFromOcr } from '@features/ocr-parser';

/**
 * Use when you want to normalize raw OCR text with the documented OCR feature subpath.
 * Needs a raw text string; returns the normalized text.
 */
export function runOcrPassExample(rawText: string): string {
  return extractStructuredFieldsFromOcr(rawText, []).normalizedText;
}
