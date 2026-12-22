// @vitest-environment jsdom
/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderHook } from '@testing-library/react';
import {
  KEYBOARD_INSET_FLOOR_PX,
  keyboardInsetFor,
  useKeyboardInset,
} from '../useKeyboardInset';

describe('keyboardInsetFor', () => {
  it('reports the height the keyboard covers', () => {
    expect(keyboardInsetFor({ layoutHeight: 844, viewportHeight: 544 })).toBe(
      300,
    );
  });

  it('accounts for the visible area being scrolled down the layout viewport', () => {
    // iOS reports offsetTop when it scrolls the page to reveal a focused field.
    expect(
      keyboardInsetFor({
        layoutHeight: 844,
        viewportHeight: 544,
        viewportOffsetTop: 40,
      }),
    ).toBe(260);
  });

  it('stays at zero when nothing overlays the page', () => {
    expect(keyboardInsetFor({ layoutHeight: 844, viewportHeight: 844 })).toBe(
      0,
    );
    expect(keyboardInsetFor({ layoutHeight: 844, viewportHeight: 880 })).toBe(
      0,
    );
  });

  it('ignores toolbar jitter below the floor so sheets do not resize on a scroll', () => {
    expect(
      keyboardInsetFor({ layoutHeight: 844, viewportHeight: 844 - 30 }),
    ).toBe(30);
    expect(
      keyboardInsetFor({
        layoutHeight: 844,
        viewportHeight: 844 - (KEYBOARD_INSET_FLOOR_PX - 1),
      }),
    ).toBe(0);
  });

  it('never publishes a number a max-height cannot use', () => {
    expect(
      keyboardInsetFor({ layoutHeight: Number.NaN, viewportHeight: 500 }),
    ).toBe(0);
    expect(
      keyboardInsetFor({
        layoutHeight: 800,
        viewportHeight: Number.POSITIVE_INFINITY,
      }),
    ).toBe(0);
  });
});

describe('useKeyboardInset', () => {
  const viewport = {
    height: 544,
    offsetTop: 0,
    listeners: new Map<string, () => void>(),
    removed: [] as string[],
    addEventListener(type: string, listener: () => void) {
      this.listeners.set(type, listener);
    },
    removeEventListener(type: string) {
      this.removed.push(type);
    },
  };

  const publishedInset = (): string =>
    document.documentElement.style.getPropertyValue('--kb-inset');

  const nextFrame = (): Promise<void> =>
    new Promise((resolve) => window.requestAnimationFrame(() => resolve()));

  beforeEach(() => {
    viewport.height = 544;
    viewport.offsetTop = 0;
    viewport.listeners.clear();
    viewport.removed = [];
    Object.defineProperty(window, 'innerHeight', {
      configurable: true,
      value: 844,
    });
    Object.defineProperty(window, 'visualViewport', {
      configurable: true,
      value: viewport,
    });
  });

  afterEach(() => {
    document.documentElement.style.removeProperty('--kb-inset');
    document.documentElement.style.removeProperty('--kb-offset-top');
    delete document.documentElement.dataset.kbOpen;
    Reflect.deleteProperty(window, 'visualViewport');
  });

  it('publishes the covered height once mounted and withdraws it on unmount', async () => {
    const { unmount } = renderHook(() => useKeyboardInset());
    expect(publishedInset()).toBe('300px');

    viewport.height = 644;
    viewport.listeners.get('resize')?.();
    await nextFrame();
    expect(publishedInset()).toBe('200px');

    unmount();
    expect(publishedInset()).toBe('');
    expect(viewport.removed).toEqual(
      expect.arrayContaining(['resize', 'scroll']),
    );
  });

  it('brings a focused field back into the shortened sheet', () => {
    const input = document.createElement('input');
    const scrollIntoView = vi.fn();
    input.scrollIntoView = scrollIntoView;
    document.body.append(input);
    input.focus();

    renderHook(() => useKeyboardInset());

    expect(scrollIntoView).toHaveBeenCalledWith({
      block: 'nearest',
      inline: 'nearest',
    });
    input.remove();
  });

  it('does nothing where the browser reports no visual viewport', () => {
    Reflect.deleteProperty(window, 'visualViewport');
    renderHook(() => useKeyboardInset());
    expect(publishedInset()).toBe('');
  });

  it('publishes the visual viewport offset so a keyboard-open sheet fits its band', async () => {
    viewport.offsetTop = 40;
    viewport.height = 504;
    const { unmount } = renderHook(() => useKeyboardInset());
    const root = document.documentElement;
    expect(root.style.getPropertyValue('--kb-inset')).toBe('300px');
    expect(root.style.getPropertyValue('--kb-offset-top')).toBe('40px');
    expect(root.dataset.kbOpen).toBe('true');

    viewport.offsetTop = 0;
    viewport.height = 844;
    viewport.listeners.get('resize')?.();
    await nextFrame();
    expect(root.style.getPropertyValue('--kb-offset-top')).toBe('');
    expect(root.dataset.kbOpen).toBeUndefined();

    unmount();
    expect(root.style.getPropertyValue('--kb-offset-top')).toBe('');
  });

  it('scrolls a field focused while the keyboard is open into view', async () => {
    renderHook(() => useKeyboardInset());
    const input = document.createElement('input');
    const scrollIntoView = vi.fn();
    input.scrollIntoView = scrollIntoView;
    document.body.append(input);
    input.focus();
    await nextFrame();

    expect(scrollIntoView).toHaveBeenCalledWith({
      block: 'nearest',
      inline: 'nearest',
    });
    input.remove();
  });

  it('BREED-NOTES-FLICKER-1 reveals a plain page field once while the keyboard opens and the viewport scrolls', async () => {
    viewport.height = 844;
    viewport.offsetTop = 0;
    const { unmount } = renderHook(() => useKeyboardInset());
    const input = document.createElement('input');
    const scrollIntoView = vi.fn();
    input.scrollIntoView = scrollIntoView;
    document.body.append(input);
    input.focus();

    // The keyboard slides in while Safari scrolls the visual viewport to reveal the field. Each
    // resize or scroll changes the published inset; a page field must still be scrolled once.
    viewport.height = 744;
    viewport.listeners.get('resize')?.();
    await nextFrame();
    await nextFrame();
    viewport.height = 544;
    viewport.offsetTop = 40;
    viewport.listeners.get('scroll')?.();
    await nextFrame();
    await nextFrame();
    viewport.offsetTop = 120;
    viewport.listeners.get('scroll')?.();
    await nextFrame();
    await nextFrame();

    expect(document.documentElement.style.getPropertyValue('--kb-inset')).toBe('180px');
    expect(scrollIntoView).toHaveBeenCalledTimes(1);
    input.remove();
    unmount();
  });

  it('R3-1 reveals the focused field when the layout viewport shrinks with the keyboard and the inset stays zero', async () => {
    viewport.height = 844;
    const input = document.createElement('input');
    const scrollIntoView = vi.fn();
    input.scrollIntoView = scrollIntoView;
    document.body.append(input);
    input.focus();

    renderHook(() => useKeyboardInset());
    expect(scrollIntoView).not.toHaveBeenCalled();

    // interactive-widget=resizes-content shrinks the layout and visual viewport together, so
    // --kb-inset stays 0 and only the window resize says the sheet has become shorter.
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 514 });
    viewport.height = 514;
    viewport.listeners.get('resize')?.();
    await nextFrame();

    expect(document.documentElement.style.getPropertyValue('--kb-inset')).toBe('0px');
    expect(document.documentElement.dataset.kbOpen).toBeUndefined();
    expect(scrollIntoView).toHaveBeenCalledWith({
      block: 'nearest',
      inline: 'nearest',
    });
    input.remove();
  });

  it('R3-1 reveals a focused select when the layout viewport shrinks with the keyboard', async () => {
    viewport.height = 844;
    const select = document.createElement('select');
    const scrollIntoView = vi.fn();
    select.scrollIntoView = scrollIntoView;
    document.body.append(select);
    select.focus();

    renderHook(() => useKeyboardInset());
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 514 });
    viewport.height = 514;
    viewport.listeners.get('resize')?.();
    await nextFrame();

    expect(scrollIntoView).toHaveBeenCalledWith({
      block: 'nearest',
      inline: 'nearest',
    });
    select.remove();
  });

  it('KINDLE-SHEET-STUCK-1 drops the inset to zero when the field loses focus even if Safari leaves the viewport numbers stale', async () => {
    const input = document.createElement('input');
    document.body.append(input);
    input.focus();
    viewport.height = 504;
    viewport.offsetTop = 40;
    const { unmount } = renderHook(() => useKeyboardInset());
    const root = document.documentElement;
    expect(root.style.getPropertyValue('--kb-inset')).toBe('300px');
    expect(root.style.getPropertyValue('--kb-offset-top')).toBe('40px');
    expect(root.dataset.kbOpen).toBe('true');

    // Closing the keyboard blurs the field. Safari can leave visualViewport at its keyboard-open
    // height or offset without firing a resize, so focusout must clear the inset itself.
    input.blur();
    await nextFrame();
    expect(root.style.getPropertyValue('--kb-inset')).toBe('0px');
    expect(root.style.getPropertyValue('--kb-offset-top')).toBe('');
    expect(root.dataset.kbOpen).toBeUndefined();

    unmount();
    input.remove();
  });

  it('KINDLE-SHEET-STUCK-1 does not treat a checkbox or a select as an open keyboard', async () => {
    const input = document.createElement('input');
    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    const select = document.createElement('select');
    document.body.append(input, checkbox, select);
    viewport.height = 544;
    viewport.offsetTop = 0;
    const { unmount } = renderHook(() => useKeyboardInset());
    const root = document.documentElement;

    input.focus();
    await nextFrame();
    expect(root.style.getPropertyValue('--kb-inset')).toBe('300px');

    checkbox.focus();
    await nextFrame();
    expect(root.style.getPropertyValue('--kb-inset')).toBe('0px');
    expect(root.dataset.kbOpen).toBeUndefined();

    input.focus();
    await nextFrame();
    expect(root.style.getPropertyValue('--kb-inset')).toBe('300px');

    select.focus();
    await nextFrame();
    expect(root.style.getPropertyValue('--kb-inset')).toBe('0px');

    unmount();
    input.remove();
    checkbox.remove();
    select.remove();
  });

  it('reveals each newly focused field once while the keyboard stays open', async () => {
    renderHook(() => useKeyboardInset());
    const first = document.createElement('input');
    const firstScroll = vi.fn();
    first.scrollIntoView = firstScroll;
    const second = document.createElement('input');
    const secondScroll = vi.fn();
    second.scrollIntoView = secondScroll;
    document.body.append(first, second);

    first.focus();
    await nextFrame();
    expect(firstScroll).toHaveBeenCalledTimes(1);

    second.focus();
    await nextFrame();
    expect(secondScroll).toHaveBeenCalledTimes(1);

    first.focus();
    await nextFrame();
    expect(firstScroll).toHaveBeenCalledTimes(2);

    first.remove();
    second.remove();
  });
});
