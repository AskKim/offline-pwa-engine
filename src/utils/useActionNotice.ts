/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * PART 1 — FOR HUMANS: A short confirmation that stays beside the button the keeper just used,
 * long enough to read, and waits while the keeper scrolls or the screen is busy.
 * PART 2 — FOR AI / DEVELOPERS:
 *
 * A page-wide status banner is useful for a general message, but it is far from the control that
 * raised it and its five-second timer can clear before a person reads it. This hook owns one placed
 * notice: success notices get a readable minimum and pause while scrolling, the tab is hidden, or
 * the caller says the screen is busy. Error notices never time out; the person dismisses them. The
 * matching `ActionNotice` component renders it beside the control.
 */

import { useCallback, useEffect, useRef, useState } from 'react';

export type ActionNoticeTone = 'success' | 'error';

export interface ActionNoticeState {
  id: number;
  tone: ActionNoticeTone;
  message: string;
}

/** A short sentence needs at least this long on screen, even for a fast reader. */
export const ACTION_NOTICE_MIN_MS = 6000;

/** Longer sentences get a little longer, capped so a notice never becomes furniture. */
function actionNoticeDurationMs(message: string): number {
  const words = message.trim().split(/\s+/).filter(Boolean).length;
  return Math.max(ACTION_NOTICE_MIN_MS, Math.min(15000, 2000 + words * 350));
}

export interface UseActionNoticeOptions {
  /** True while the action is saving or the row is locked; the countdown waits. */
  paused?: boolean;
}

export interface UseActionNoticeResult {
  notice: ActionNoticeState | null;
  showSuccess: (message: string) => void;
  showError: (message: string) => void;
  dismiss: () => void;
}

export function useActionNotice(
  options: UseActionNoticeOptions = {}
): UseActionNoticeResult {
  const paused = options.paused ?? false;
  const [notice, setNotice] = useState<ActionNoticeState | null>(null);
  const [scrollPaused, setScrollPaused] = useState(false);
  const [documentHidden, setDocumentHidden] = useState(false);
  const sequenceRef = useRef(0);
  const remainingRef = useRef<{ id: number; ms: number }>({ id: 0, ms: 0 });

  const dismiss = useCallback(() => {
    remainingRef.current = { id: 0, ms: 0 };
    setNotice(null);
  }, []);

  const showSuccess = useCallback((message: string) => {
    const id = sequenceRef.current + 1;
    sequenceRef.current = id;
    remainingRef.current = { id, ms: actionNoticeDurationMs(message) };
    setNotice({ id, tone: 'success', message });
  }, []);

  const showError = useCallback((message: string) => {
    const id = sequenceRef.current + 1;
    sequenceRef.current = id;
    remainingRef.current = { id, ms: 0 };
    setNotice({ id, tone: 'error', message });
  }, []);

  // A scroll is a read, not a reason to lose the sentence: hold the countdown until the keeper
  // stops scrolling for a moment.
  useEffect(() => {
    if (!notice || notice.tone !== 'success' || typeof window === 'undefined') return;
    let idleTimer: ReturnType<typeof setTimeout> | null = null;
    const onScroll = () => {
      setScrollPaused(true);
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => setScrollPaused(false), 600);
    };
    window.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      window.removeEventListener('scroll', onScroll);
      if (idleTimer) clearTimeout(idleTimer);
    };
  }, [notice]);

  // A backgrounded tab is not being read. Resume when the keeper comes back.
  useEffect(() => {
    if (typeof document === 'undefined') return;
    const sync = () => setDocumentHidden(document.visibilityState === 'hidden');
    sync();
    document.addEventListener('visibilitychange', sync);
    return () => document.removeEventListener('visibilitychange', sync);
  }, []);

  useEffect(() => {
    if (!notice || notice.tone !== 'success') return;
    if (paused || scrollPaused || documentHidden) return;
    const currentId = notice.id;
    const startRemaining =
      remainingRef.current.id === currentId
        ? remainingRef.current.ms
        : actionNoticeDurationMs(notice.message);
    const startedAt = Date.now();
    const timer = setTimeout(() => {
      remainingRef.current = { id: 0, ms: 0 };
      setNotice(null);
    }, startRemaining);
    return () => {
      clearTimeout(timer);
      if (remainingRef.current.id === currentId) {
        remainingRef.current.ms = Math.max(
          0,
          startRemaining - (Date.now() - startedAt)
        );
      }
    };
  }, [notice, paused, scrollPaused, documentHidden]);

  return { notice, showSuccess, showError, dismiss };
}
