/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * PART 1 — FOR HUMANS: Keeps canvas pixel area under a ceiling without returning a zero side.
 * PART 2 — FOR AI / DEVELOPERS:
 *
 * Canvas area clamp (`@engine/primitives/canvasAreaClamp.ts`).
 *
 * Zero DOM, zero Node built-ins, zero domain terminology.
 */

const DEFAULT_CANVAS_AREA_CEILING = 16_000_000;

/**
 * Proportionally clamps canvas dimensions so `width * height <= maxAreaPx` (never returning < 1px).
 * A non-finite `maxAreaPx` falls back to the standard 16M px ceiling; a scale that still lands one
 * pixel over steps down until the product fits.
 */
export function clampCanvasDimensionsToAreaCeiling(
  width: number,
  height: number,
  maxAreaPx: number = DEFAULT_CANVAS_AREA_CEILING
): { width: number; height: number; wasClamped: boolean } {
  const safeW = Number.isFinite(width) ? Math.max(1, Math.round(width)) : 1;
  const safeH = Number.isFinite(height) ? Math.max(1, Math.round(height)) : 1;
  const ceiling = Number.isFinite(maxAreaPx)
    ? Math.max(1, Math.floor(maxAreaPx))
    : DEFAULT_CANVAS_AREA_CEILING;

  if (safeW * safeH <= ceiling) {
    return { width: safeW, height: safeH, wasClamped: false };
  }

  const scale = Math.sqrt(ceiling / (safeW * safeH));
  let outW = Math.max(1, Math.floor(safeW * scale));
  let outH = Math.max(1, Math.floor(safeH * scale));
  while (outW * outH > ceiling && (outW > 1 || outH > 1)) {
    if (outW >= outH && outW > 1) {
      outW -= 1;
    } else if (outH > 1) {
      outH -= 1;
    } else {
      break;
    }
  }
  return { width: outW, height: outH, wasClamped: true };
}
