/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * PART 1 — FOR HUMANS: Gives every dialog the same keyboard and screen-reader behaviour.
 * PART 2 — FOR AI / DEVELOPERS:
 *
 * Accessible Modal Dialog Hook (`src/utils/useAccessibleDialog.ts`).
 *
 * Provides consistent keyboard & screen-reader dialog behavior across all modals:
 * - Saves previously focused trigger element and restores focus on close/unmount
 * - Traps `Tab` / `Shift+Tab` inside the active (topmost) modal dialog
 * - Handles `Escape` on the topmost `[role="dialog"][aria-modal="true"]` only
 *   (unless prevented by an inner combobox or `closeOnEscape === false`)
 * - Moves initial focus cleanly into the dialog on open
 */

import { RefObject, useEffect, useRef } from 'react';

type OpenDialogListener = (openCount: number) => void;
let openDialogCount = 0;
/** Refcount of dialogs holding each background element inert, so nested
 * dialogs keep the background inert until the last one closes. */
const inertRefCounts = new Map<HTMLElement, number>();
const openDialogListeners = new Set<OpenDialogListener>();

function notifyOpenDialogListeners(): void {
  for (const listener of openDialogListeners) {
    try {
      listener(openDialogCount);
    } catch {
      // Ignore subscriber errors
    }
  }
}

/** Number of dialogs currently marked open. */
export function getOpenDialogCount(): number {
  return openDialogCount;
}

/** Notifies when the open-dialog count changes. */
export function subscribeOpenDialogCount(listener: OpenDialogListener): () => void {
  openDialogListeners.add(listener);
  listener(openDialogCount);
  return () => {
    openDialogListeners.delete(listener);
  };
}

const FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not([disabled]):not([aria-hidden="true"])',
  'input:not([disabled]):not([type="hidden"]):not([aria-hidden="true"])',
  'select:not([disabled]):not([aria-hidden="true"])',
  'textarea:not([disabled]):not([aria-hidden="true"])',
  '[tabindex]:not([tabindex="-1"]):not([aria-hidden="true"])',
].join(', ');

function getVisibleFocusableElements(container: HTMLElement): HTMLElement[] {
  const candidates = Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR));
  return candidates.filter((el) => {
    if (el.hasAttribute('disabled') || el.getAttribute('aria-disabled') === 'true') {
      return false;
    }
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden') {
      return false;
    }
    return el.getClientRects().length > 0;
  });
}

function isTopmostDialog(container: HTMLElement): boolean {
  const allDialogs = document.querySelectorAll('[role="dialog"][aria-modal="true"]');
  if (allDialogs.length === 0) return true;
  return allDialogs[allDialogs.length - 1] === container;
}

/** Options for focus trapping and escape handling. */
interface UseAccessibleDialogOptions {
  isOpen: boolean;
  onClose: () => void;
  closeOnEscape?: boolean;
  initialFocusRef?: RefObject<HTMLElement | null>;
}

/** Traps focus, restores it on close and handles Escape on the top dialog. */
export function useAccessibleDialog<T extends HTMLElement = HTMLDivElement>({
  isOpen,
  onClose,
  closeOnEscape = true,
  initialFocusRef,
}: UseAccessibleDialogOptions): RefObject<T | null> {
  const dialogRef = useRef<T | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!isOpen) return;

    openDialogCount += 1;
    notifyOpenDialogListeners();

    // `aria-modal` tells assistive tech the page behind is inert, but it does nothing for pointer
    // or Tab users. Lock the page scroll and mark the shell inert while a dialog is open.
    const bodyEl = document.body;
    const previousBodyOverflow = bodyEl.style.overflow;
    if (openDialogCount === 1) bodyEl.style.overflow = 'hidden';
    const inertElements: HTMLElement[] = [];
    const inertBackground = () => {
      const dialog = dialogRef.current;
      if (!dialog) return;
      // Walk every ancestor up to and including <body>: in the standard
      // portal layout the dialog is a direct child of body and the app root
      // is its sibling, which the old loop (stopping before body) never
      // inerted.
      let node: HTMLElement = dialog;
      while (node.parentElement) {
        for (const sibling of Array.from(node.parentElement.children)) {
          if (sibling === node || !(sibling instanceof HTMLElement)) continue;
          if (sibling.contains(dialog)) continue;
          // An element the app itself made inert (not via this hook) is
          // left alone and never un-inerted by us.
          if (sibling.hasAttribute('inert') && !inertRefCounts.has(sibling)) continue;
          inertRefCounts.set(sibling, (inertRefCounts.get(sibling) ?? 0) + 1);
          sibling.setAttribute('inert', '');
          inertElements.push(sibling);
        }
        if (node.parentElement === bodyEl) break;
        node = node.parentElement;
      }
    };
    inertBackground();

    const container = dialogRef.current;
    const previouslyFocused =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;

    const rafId = window.requestAnimationFrame(() => {
      const targetEl = initialFocusRef?.current;
      if (targetEl && typeof targetEl.focus === 'function') {
        targetEl.focus({ preventScroll: true });
        return;
      }
      if (!container) return;
      const active = document.activeElement;
      if (active instanceof HTMLElement && container.contains(active) && active !== container) {
        return;
      }
      const focusables = getVisibleFocusableElements(container);
      if (focusables.length > 0) {
        focusables[0].focus({ preventScroll: true });
      } else {
        container.focus({ preventScroll: true });
      }
    });

    const handleKeyDown = (e: KeyboardEvent) => {
      if (!container || !isTopmostDialog(container)) return;

      if (e.key === 'Escape') {
        if (!e.defaultPrevented && closeOnEscape) {
          e.preventDefault();
          onCloseRef.current();
        }
        return;
      }

      if (e.key === 'Tab') {
        const focusables = getVisibleFocusableElements(container);
        if (focusables.length === 0) {
          e.preventDefault();
          container.focus({ preventScroll: true });
          return;
        }
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        const active = document.activeElement;

        if (!active || !container.contains(active)) {
          e.preventDefault();
          (e.shiftKey ? last : first).focus({ preventScroll: true });
          return;
        }

        if (e.shiftKey) {
          if (active === first || active === container) {
            e.preventDefault();
            last.focus({ preventScroll: true });
          }
        } else if (active === last) {
          e.preventDefault();
          first.focus({ preventScroll: true });
        }
      }
    };

    document.addEventListener('keydown', handleKeyDown);
    return () => {
      openDialogCount = Math.max(0, openDialogCount - 1);
      notifyOpenDialogListeners();
      for (const el of inertElements) {
        const remaining = (inertRefCounts.get(el) ?? 1) - 1;
        if (remaining <= 0) {
          inertRefCounts.delete(el);
          el.removeAttribute('inert');
        } else {
          inertRefCounts.set(el, remaining);
        }
      }
      if (openDialogCount === 0) bodyEl.style.overflow = previousBodyOverflow;
      window.cancelAnimationFrame(rafId);
      document.removeEventListener('keydown', handleKeyDown);
      if (
        previouslyFocused &&
        previouslyFocused.isConnected &&
        typeof previouslyFocused.focus === 'function'
      ) {
        window.requestAnimationFrame(() => {
          if (previouslyFocused.isConnected) {
            previouslyFocused.focus({ preventScroll: true });
          }
        });
      }
    };
  }, [isOpen, closeOnEscape, initialFocusRef]);

  return dialogRef;
}
