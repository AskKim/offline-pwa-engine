/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * PART 1 — FOR HUMANS: The zoom-around-a-point sum the tree viewport and the print preview both do, written once so the two cannot drift.
 * PART 2 — FOR AI / DEVELOPERS:
 *
 * Both viewports kept the same arithmetic: convert the focal point to viewport coordinates, project it
 * onto the unscaled content, then place the scaled content so that point stays under the finger or
 * cursor. Only the zoom ceiling and the transformed element differ per screen, so those stay at the
 * call sites and the arithmetic lives here.
 */

/** The geometry one zoom step needs, measured from the live viewport and the scaled-content sizer. */
export interface ZoomAnchorInput {
  viewportRect: DOMRect;
  sizerRect: DOMRect | null;
  scrollLeft: number;
  scrollTop: number;
  focalVpX: number;
  focalVpY: number;
  prevZoom: number;
}

/** The focal point projected onto the unscaled content, plus the content origin inside the viewport. */
export interface ZoomAnchor {
  originLeft: number;
  originTop: number;
  contentX: number;
  contentY: number;
}

export function computeZoomAnchor(input: ZoomAnchorInput): ZoomAnchor {
  const { viewportRect, sizerRect, scrollLeft, scrollTop, focalVpX, focalVpY, prevZoom } = input;
  const originLeft = sizerRect ? sizerRect.left - viewportRect.left + scrollLeft : 12;
  const originTop = sizerRect ? sizerRect.top - viewportRect.top + scrollTop : 12;

  const contentX = (scrollLeft + focalVpX - originLeft) / prevZoom;
  const contentY = (scrollTop + focalVpY - originTop) / prevZoom;

  return { originLeft, originTop, contentX, contentY };
}

export function computeZoomScrollTargets(
  anchor: ZoomAnchor,
  nextZoom: number,
  focalVpX: number,
  focalVpY: number
): { scrollLeft: number; scrollTop: number } {
  return {
    scrollLeft: anchor.originLeft + anchor.contentX * nextZoom - focalVpX,
    scrollTop: anchor.originTop + anchor.contentY * nextZoom - focalVpY,
  };
}
