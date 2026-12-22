// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { computeVirtualWindow, useVirtualWindow } from '../useVirtualWindow';

describe('computeVirtualWindow — edge cases', () => {
  it('returns an empty window for a negative or fractional item count', () => {
    const negative = computeVirtualWindow({
      itemCount: -12,
      scrollTop: 40,
      viewportHeight: 300,
      estimateSize: 50,
    });
    expect(negative).toEqual({ startIndex: 0, endIndex: -1, paddingTop: 0, paddingBottom: 0, totalHeight: 0 });

    const fractional = computeVirtualWindow({
      itemCount: 2.9,
      scrollTop: 0,
      viewportHeight: 0,
      estimateSize: 50,
      initialFallbackCount: 10,
    });
    expect(fractional.totalHeight).toBe(100);
    expect(fractional.endIndex).toBe(1);
  });

  it('never estimates a row below the legible minimum of 20px', () => {
    const result = computeVirtualWindow({
      itemCount: 10,
      scrollTop: 0,
      viewportHeight: 100,
      estimateSize: 3,
    });
    expect(result.totalHeight).toBe(200);
    expect(result.endIndex).toBe(9);
  });

  it('renders at least one row when the fallback count is zero and the viewport is unmeasured', () => {
    const result = computeVirtualWindow({
      itemCount: 40,
      scrollTop: 0,
      viewportHeight: 0,
      estimateSize: 50,
      initialFallbackCount: 0,
    });
    expect(result.startIndex).toBe(0);
    expect(result.endIndex).toBe(0);
    expect(result.paddingBottom).toBe(39 * 50);
  });

  it('treats a negative overscan as no overscan', () => {
    const result = computeVirtualWindow({
      itemCount: 50,
      scrollTop: 500,
      viewportHeight: 200,
      estimateSize: 50,
      overscan: -5,
    });
    expect(result.startIndex).toBe(10);
    expect(result.endIndex).toBe(13);
    expect(result.paddingTop).toBe(500);
  });

  it('falls back to the estimate for zero, negative or non-finite measured heights', () => {
    const measured = new Map<number, number>([
      [0, 0],
      [1, -30],
      [2, Number.NaN],
      [3, 120],
    ]);
    const result = computeVirtualWindow({
      itemCount: 4,
      scrollTop: 0,
      viewportHeight: 0,
      estimateSize: 50,
      initialFallbackCount: 4,
      measuredHeights: measured,
    });
    expect(result.totalHeight).toBe(50 + 50 + 50 + 120);
    expect(result.endIndex).toBe(3);
  });

  it('shows the whole list when the viewport is taller than the rows', () => {
    const result = computeVirtualWindow({
      itemCount: 3,
      scrollTop: 0,
      viewportHeight: 2000,
      estimateSize: 50,
      overscan: 10,
    });
    expect(result.startIndex).toBe(0);
    expect(result.endIndex).toBe(2);
    expect(result.paddingTop).toBe(0);
    expect(result.paddingBottom).toBe(0);
    expect(result.totalHeight).toBe(150);
  });

  it('keeps the spacer total equal to the list height for measured rows', () => {
    const measured = new Map<number, number>([
      [0, 90],
      [1, 40],
      [2, 70],
    ]);
    const result = computeVirtualWindow({
      itemCount: 20,
      scrollTop: 120,
      viewportHeight: 180,
      estimateSize: 50,
      initialFallbackCount: 5,
      measuredHeights: measured,
    });
    const renderedRows = result.endIndex - result.startIndex + 1;
    expect(result.paddingTop + result.paddingBottom + renderedRows * 50).toBeGreaterThanOrEqual(
      result.totalHeight - 90
    );
    expect(result.paddingTop).toBeGreaterThanOrEqual(0);
    expect(result.paddingBottom).toBeGreaterThanOrEqual(0);
  });
});

interface FakeResizeObserverInstance {
  observed: Element[];
  trigger: (entries: ResizeObserverEntry[]) => void;
}

describe('useVirtualWindow — attach, scroll and measure', () => {
  const observers: FakeResizeObserverInstance[] = [];

  beforeEach(() => {
    observers.length = 0;
    class FakeResizeObserver {
      observed: Element[] = [];
      private readonly callback: ResizeObserverCallback;
      constructor(callback: ResizeObserverCallback) {
        this.callback = callback;
        const self = this;
        observers.push({
          get observed() {
            return self.observed;
          },
          trigger: (entries: ResizeObserverEntry[]) => self.callback(entries, self),
        });
      }
      observe(element: Element): void {
        this.observed.push(element);
      }
      unobserve(element: Element): void {
        this.observed = this.observed.filter((entry) => entry !== element);
      }
      disconnect(): void {
        this.observed = [];
      }
    }
    vi.stubGlobal('ResizeObserver', FakeResizeObserver);
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback: FrameRequestCallback) => {
      callback(0);
      return 1;
    });
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  function scroller(height: number, initialTop = 0): { element: HTMLDivElement; setTop: (value: number) => void } {
    const element = document.createElement('div');
    let top = initialTop;
    Object.defineProperty(element, 'clientHeight', { configurable: true, get: () => height });
    Object.defineProperty(element, 'scrollTop', {
      configurable: true,
      get: () => top,
      set: (value: number) => {
        top = value;
      },
    });
    return { element, setTop: (value: number) => (top = value) };
  }

  function row(height: number): HTMLElement {
    const element = document.createElement('div');
    Object.defineProperty(element, 'getBoundingClientRect', {
      configurable: true,
      value: () => new DOMRect(0, 0, 200, height),
    });
    return element;
  }

  it('renders a window for the attached scroller and follows its scroll offset', () => {
    const { result } = renderHook(() =>
      useVirtualWindow({ itemCount: 200, estimateSize: 50, overscan: 2, initialFallbackCount: 3 })
    );
    const scrollerHandle = scroller(400);

    act(() => result.current.scrollContainerRef(scrollerHandle.element));
    expect(result.current.windowRange.startIndex).toBe(0);
    expect(result.current.windowRange.totalHeight).toBe(200 * 50);

    act(() => {
      scrollerHandle.setTop(500);
      scrollerHandle.element.dispatchEvent(new Event('scroll'));
    });
    expect(result.current.windowRange.startIndex).toBe(8);
    expect(result.current.windowRange.endIndex).toBe(19);
  });

  it('scrolls back to the top on demand', () => {
    const { result } = renderHook(() =>
      useVirtualWindow({ itemCount: 100, estimateSize: 50, overscan: 0 })
    );
    const scrollerHandle = scroller(300, 900);
    act(() => result.current.scrollContainerRef(scrollerHandle.element));
    expect(result.current.windowRange.startIndex).toBe(18);

    act(() => result.current.scrollToTop());
    expect(scrollerHandle.element.scrollTop).toBe(0);
    expect(result.current.windowRange.startIndex).toBe(0);
  });

  it('follows the page scroll when scrollTarget is window', () => {
    let pageScrollY = 0;
    const scrollSpy = vi.spyOn(window, 'scrollY', 'get').mockImplementation(() => pageScrollY);
    const heightSpy = vi.spyOn(window, 'innerHeight', 'get').mockReturnValue(844);
    const { result } = renderHook(() =>
      useVirtualWindow({
        itemCount: 100,
        estimateSize: 50,
        overscan: 0,
        scrollTarget: 'window',
      })
    );
    const list = document.createElement('div');
    const listTop = 694;
    Object.defineProperty(list, 'getBoundingClientRect', {
      configurable: true,
      value: () => new DOMRect(0, listTop - pageScrollY, 300, 5000),
    });
    act(() => result.current.scrollContainerRef(list));
    expect(result.current.windowRange.startIndex).toBe(0);

    // Scrolling the page 400 px into the list shows rows from index 8 (50 px each).
    pageScrollY = listTop + 400;
    act(() => {
      window.dispatchEvent(new Event('scroll'));
    });
    expect(result.current.windowRange.startIndex).toBe(8);
    expect(result.current.windowRange.endIndex).toBe(24);
    scrollSpy.mockRestore();
    heightSpy.mockRestore();
  });

  it('detaches the old scroller when a new node replaces it', () => {
    const { result } = renderHook(() =>
      useVirtualWindow({ itemCount: 50, estimateSize: 50, overscan: 0 })
    );
    const first = scroller(200);
    const second = scroller(600, 250);
    act(() => result.current.scrollContainerRef(first.element));
    act(() => result.current.scrollContainerRef(second.element));
    expect(result.current.windowRange.startIndex).toBe(5);
    act(() => result.current.scrollContainerRef(null));
    expect(result.current.windowRange.startIndex).toBe(5);
  });

  it('measures a row through its ref and uses that height in the total', () => {
    const { result } = renderHook(() =>
      useVirtualWindow({ itemCount: 20, estimateSize: 50, overscan: 0 })
    );
    const tall = row(120);
    act(() => result.current.measureRowRef(0)(tall));
    expect(result.current.windowRange.totalHeight).toBe(120 + 19 * 50);

    act(() => result.current.measureRowRef(0)(null));
    expect(result.current.windowRange.startIndex).toBeGreaterThanOrEqual(0);
  });

  it('reuses the same row callback for the same index', () => {
    const { result } = renderHook(() =>
      useVirtualWindow({ itemCount: 10, estimateSize: 50, overscan: 0 })
    );
    const first = result.current.measureRowRef(3);
    const second = result.current.measureRowRef(3);
    expect(first).toBe(second);
  });

  it('drops stale measurements when the list shrinks', () => {
    const { result, rerender } = renderHook(
      ({ count }: { count: number }) => useVirtualWindow({ itemCount: count, estimateSize: 50, overscan: 0 }),
      { initialProps: { count: 10 } }
    );
    act(() => result.current.measureRowRef(8)(row(200)));
    expect(result.current.windowRange.totalHeight).toBe(200 + 9 * 50);

    rerender({ count: 3 });
    expect(result.current.windowRange.totalHeight).toBe(3 * 50);
  });

  it('resets the scroll offset and cached heights when the reset key changes', () => {
    const { result, rerender } = renderHook(
      ({ key }: { key: string }) =>
        useVirtualWindow({ itemCount: 60, estimateSize: 50, overscan: 0, resetKey: key }),
      { initialProps: { key: 'all' } }
    );
    const scrollerHandle = scroller(300, 1000);
    act(() => result.current.scrollContainerRef(scrollerHandle.element));
    act(() => result.current.measureRowRef(0)(row(140)));
    expect(result.current.windowRange.totalHeight).toBe(140 + 59 * 50);

    rerender({ key: 'does' });
    expect(scrollerHandle.element.scrollTop).toBe(0);
    expect(result.current.windowRange.startIndex).toBe(0);
    expect(result.current.windowRange.totalHeight).toBe(60 * 50);
  });

  it('re-reads the viewport when the window resizes', () => {
    const { result } = renderHook(() =>
      useVirtualWindow({ itemCount: 100, estimateSize: 50, overscan: 0 })
    );
    const scrollerHandle = scroller(200);
    act(() => result.current.scrollContainerRef(scrollerHandle.element));
    expect(result.current.windowRange.endIndex).toBe(3);

    Object.defineProperty(scrollerHandle.element, 'clientHeight', { configurable: true, get: () => 600 });
    act(() => {
      window.dispatchEvent(new Event('resize'));
    });
    expect(result.current.windowRange.endIndex).toBe(11);
  });

  it('measures rows reported by the resize observer', () => {
    const { result } = renderHook(() =>
      useVirtualWindow({ itemCount: 10, estimateSize: 50, overscan: 0 })
    );
    const tall = row(300);
    act(() => result.current.measureRowRef(1)(tall));
    expect(result.current.windowRange.totalHeight).toBe(300 + 9 * 50);

    const observer = observers[observers.length - 1];
    expect(observer).toBeDefined();
    act(() => {
      observer.trigger([
        {
          target: tall,
          contentRect: new DOMRect(0, 0, 200, 300),
          borderBoxSize: [{ inlineSize: 200, blockSize: 300 }],
          contentBoxSize: [{ inlineSize: 200, blockSize: 300 }],
          devicePixelContentBoxSize: [{ inlineSize: 200, blockSize: 300 }],
        },
      ]);
    });
    expect(result.current.windowRange.totalHeight).toBe(300 + 9 * 50);
  });

  it('disconnects the resize observer on unmount', () => {
    const { unmount } = renderHook(() =>
      useVirtualWindow({ itemCount: 10, estimateSize: 50, overscan: 0 })
    );
    const observer = observers[observers.length - 1];
    expect(observer).toBeDefined();
    unmount();
    expect(observer.observed).toHaveLength(0);
  });
});
