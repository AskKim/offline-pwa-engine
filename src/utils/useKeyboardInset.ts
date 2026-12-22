/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * PART 1 — FOR HUMANS: When the keyboard opens over a tall sheet, the sheet shortens instead of
 * hiding the field you are typing in.
 * PART 2 — FOR AI / DEVELOPERS:
 *
 * Keyboard inset (`src/utils/useKeyboardInset.ts` — V4-extractable with zero domain/content dependencies).
 *
 * `interactive-widget=resizes-content` in the viewport meta is the browser-native answer; there the
 * layout viewport shrinks with the keyboard, so the focused field is re-revealed when the layout
 * viewport gets shorter. Safari ignores that meta: the layout viewport keeps its full height and the
 * keyboard is drawn over the page.
 * `window.visualViewport` still reports the covered height, so this hook publishes it as
 * `--kb-inset` on `<html>` and the sheet utilities in `src/index.css` subtract it from their own
 * `dvh` caps. Nothing reads the variable when the viewport is stable, because the inset is 0 then —
 * a few pixels of toolbar jitter are deliberately floored to 0 so the layout cannot drift.
 */
import { useEffect } from 'react';

/** Anything smaller than this is browser chrome moving, not a keyboard. */
export const KEYBOARD_INSET_FLOOR_PX = 24;

export interface ViewportMetrics {
  /** `window.innerHeight` — the layout viewport the page is laid out in. */
  layoutHeight: number;
  /** `visualViewport.height` — what is actually visible. */
  viewportHeight: number;
  /** `visualViewport.offsetTop` — how far the visible area is scrolled down the layout viewport. */
  viewportOffsetTop?: number;
}

const TEXT_INPUT_TYPE = /^(text|search|email|number|password|tel|url)$/;

/** True for a control that raises the on-screen keyboard: a text-like field, not a picker. */
function isKeyboardField(element: Element | null): boolean {
  if (!(element instanceof HTMLElement)) return false;
  if (element.isContentEditable) return true;
  if (element instanceof HTMLTextAreaElement) return !element.readOnly && !element.disabled;
  if (element instanceof HTMLInputElement) {
    return !element.readOnly && !element.disabled && TEXT_INPUT_TYPE.test(element.type);
  }
  return false;
}

/**
 * How many pixels the on-screen keyboard (or anything else overlaying the page) is covering.
 *
 * Pure so it can be tested without a browser, and floored so a toolbar sliding away does not
 * resize every sheet.
 */
export function keyboardInsetFor({
  layoutHeight,
  viewportHeight,
  viewportOffsetTop = 0,
}: ViewportMetrics): number {
  if (!Number.isFinite(layoutHeight) || !Number.isFinite(viewportHeight)) return 0;
  const covered = layoutHeight - (viewportHeight + viewportOffsetTop);
  if (!Number.isFinite(covered) || covered < KEYBOARD_INSET_FLOOR_PX) return 0;
  return Math.round(covered);
}

/** Publishes the covered height as `--kb-inset` for as long as the shell is mounted. */
export function useKeyboardInset(): void {
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const viewport = window.visualViewport;
    if (!viewport) return;
    const root = document.documentElement;
    let frame = 0;

    // Whether a keyboard field has had focus. iOS Safari can leave `visualViewport.height` or
    // `offsetTop` at its keyboard-open value after the keyboard closes, so once a field has been
    // focused the inset is reported only while such a field still has focus. The sheet then
    // follows the inset back to zero on focusout instead of staying raised with a dark gap under
    // it (KINDLE-SHEET-STUCK-1).
    let keyboardFieldSeen = false;
    // The field already revealed in the current focus. A focused page field is scrolled into view
    // at most once per focus: the viewport fires many resize and scroll events while the keyboard
    // slides in and Safari scrolls it to reveal the field, and every `scrollIntoView` on a page
    // field moves the page again, which fires another viewport scroll and re-inflates the inset —
    // a loop the user saw as the screen fluttering (FORM-NOTES-FLICKER-1).
    let revealed: HTMLElement | null = null;
    let lastLayoutHeight = 0;

    /**
     * Keeps a focused field inside the sheet after the sheet has shrunk.
     *
     * The browser scrolls a field into view when the keyboard appears, but it does that before the
     * `dvh` cap has been reapplied, so a field near the bottom of a tall sheet ends up outside the
     * visible band. `block: 'nearest'` moves the sheet's own scroller the shortest distance instead
     * of yanking the page. A layout-viewport shrink (resizes-content keyboard) forces one reveal per
     * shrink even if the field was already revealed, because the sheet's visible band changed.
     */
    const revealFocusedField = (): void => {
      const active = document.activeElement;
      if (!(active instanceof HTMLElement && active.matches('input,select,textarea'))) return;
      if (active === revealed) return;
      revealed = active;
      try {
        active.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      } catch {
        // Older engines reject the options object; the sheet is still shorter, which is the fix.
      }
    };

    const apply = (): void => {
      frame = 0;
      const keyboardField = isKeyboardField(document.activeElement);
      if (keyboardField) keyboardFieldSeen = true;
      const rawOffsetTop = viewport.offsetTop;
      const offsetTop =
        Number.isFinite(rawOffsetTop) && rawOffsetTop > 0 ? Math.round(rawOffsetTop) : 0;
      const layoutHeight = innerHeight;
      const layoutShrank = layoutHeight < lastLayoutHeight;
      lastLayoutHeight = layoutHeight;
      const measuredInset = keyboardInsetFor({
        layoutHeight,
        viewportHeight: viewport.height,
        viewportOffsetTop: viewport.offsetTop,
      });
      const inset = keyboardFieldSeen && !keyboardField ? 0 : measuredInset;
      root.style.setProperty('--kb-inset', `${inset}px`);
      // iOS Safari may scroll the visual viewport down the layout viewport to reveal a field. The
      // overlay uses this offset so a keyboard-open sheet starts at the top of the visible band.
      // `data-kb-open` lets CSS switch a sheet from centred to top-aligned and to fill the visual
      // band; `--kb-inset` still carries the number for the overlay's bottom padding.
      if (inset > 0) {
        root.style.setProperty('--kb-offset-top', `${offsetTop}px`);
        root.dataset.kbOpen = 'true';
        revealFocusedField();
      } else {
        root.style.removeProperty('--kb-offset-top');
        delete root.dataset.kbOpen;
      }
      if (layoutShrank) {
        revealed = null;
        revealFocusedField();
      }
    };

    const schedule = (): void => {
      if (frame) return;
      frame = requestAnimationFrame(apply);
    };

    const handleFocus = (): void => {
      // A new focus gets one reveal of its own, and losing the last keyboard field drops the
      // inset to zero even when Safari has not restored the viewport numbers yet.
      revealed = null;
      schedule();
    };

    apply();
    viewport.addEventListener('resize', schedule);
    viewport.addEventListener('scroll', schedule);
    window.addEventListener('orientationchange', schedule);
    document.addEventListener('focusin', handleFocus);
    document.addEventListener('focusout', handleFocus);

    return () => {
      if (frame) cancelAnimationFrame(frame);
      viewport.removeEventListener('resize', schedule);
      viewport.removeEventListener('scroll', schedule);
      window.removeEventListener('orientationchange', schedule);
      document.removeEventListener('focusin', handleFocus);
      document.removeEventListener('focusout', handleFocus);
      root.style.removeProperty('--kb-inset');
      root.style.removeProperty('--kb-offset-top');
      delete root.dataset.kbOpen;
    };
  }, []);
}
