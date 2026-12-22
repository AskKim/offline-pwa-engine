// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildContrastGrayscaleCanvas,
  clampCanvasDimensions,
  decodeBlobToCanvasSource,
  releaseCanvas,
  DEFAULT_CONSTRAINED_CANVAS_AREA_CEILING,
  DEFAULT_STANDARD_CANVAS_AREA_CEILING,
} from '../canvasUtils';
import { stubControlledImage } from './controlledImage';

interface FakeContext2D {
  clearRect: (x: number, y: number, width: number, height: number) => void;
  fillRect: (x: number, y: number, width: number, height: number) => void;
  drawImage: (source: CanvasImageSource, x: number, y: number, width: number, height: number) => void;
  getImageData: (x: number, y: number, width: number, height: number) => ImageData;
  putImageData: (data: ImageData, x: number, y: number) => void;
  fillStyle: string;
  imageSmoothingEnabled: boolean;
  imageSmoothingQuality: string;
}

interface FakeContextOptions {
  pixels?: Uint8ClampedArray<ArrayBuffer>;
  throwOnRead?: boolean;
}

function fakeContext(options: FakeContextOptions = {}): FakeContext2D {
  const calls: string[] = [];
  const ctx: FakeContext2D = {
    clearRect: () => calls.push('clearRect'),
    fillRect: () => calls.push('fillRect'),
    drawImage: () => calls.push('drawImage'),
    getImageData: (x, y, width, height) => {
      calls.push('getImageData');
      if (options.throwOnRead) throw new Error('pixels are not readable here');
      const data: Uint8ClampedArray<ArrayBuffer> =
        options.pixels ?? new Uint8ClampedArray(width * height * 4);
      return { data, width, height, colorSpace: 'srgb' };
    },
    putImageData: () => calls.push('putImageData'),
    fillStyle: '',
    imageSmoothingEnabled: false,
    imageSmoothingQuality: 'low',
  };
  Object.defineProperty(ctx, '__calls', { value: calls });
  return ctx;
}

function callsOf(ctx: FakeContext2D): string[] {
  return (ctx as unknown as { __calls: string[] }).__calls;
}

describe('canvas utils — dimension clamping', () => {
  it('keeps a small image at its own size and reports no clamp', () => {
    expect(clampCanvasDimensions(320, 240)).toEqual({ width: 320, height: 240, wasClamped: false });
  });

  it('proportionally shrinks an oversized image under the ceiling', () => {
    const result = clampCanvasDimensions(5000, 4000);
    expect(result.wasClamped).toBe(true);
    expect(result.width * result.height).toBeLessThanOrEqual(DEFAULT_STANDARD_CANVAS_AREA_CEILING);
    expect(result.width / result.height).toBeCloseTo(5000 / 4000, 1);
  });

  it('treats a non-finite dimension as one pixel and still completes', () => {
    expect(clampCanvasDimensions(Number.POSITIVE_INFINITY, 900, DEFAULT_STANDARD_CANVAS_AREA_CEILING)).toEqual({
      width: 1,
      height: 900,
      wasClamped: false,
    });
    expect(clampCanvasDimensions(Number.NaN, Number.NaN)).toEqual({ width: 1, height: 1, wasClamped: false });
  });

  it('rounds fractional dimensions and clamps a zero ceiling to one pixel', () => {
    expect(clampCanvasDimensions(10.6, 4.2)).toEqual({ width: 11, height: 4, wasClamped: false });
    expect(clampCanvasDimensions(40, 40, 0)).toEqual({ width: 1, height: 1, wasClamped: true });
  });

  it('honours the constrained low-memory ceiling', () => {
    const result = clampCanvasDimensions(2000, 2000, DEFAULT_CONSTRAINED_CANVAS_AREA_CEILING);
    expect(result.width * result.height).toBeLessThanOrEqual(DEFAULT_CONSTRAINED_CANVAS_AREA_CEILING);
    expect(result.wasClamped).toBe(true);
  });
});

describe('canvas utils — teardown', () => {
  const originalGetContext = Object.getOwnPropertyDescriptor(HTMLCanvasElement.prototype, 'getContext');

  afterEach(() => {
    if (originalGetContext) Object.defineProperty(HTMLCanvasElement.prototype, 'getContext', originalGetContext);
  });

  it('zeroes the drawing surface and clears it before release', () => {
    const ctx = fakeContext();
    Object.defineProperty(HTMLCanvasElement.prototype, 'getContext', {
      configurable: true,
      value: (id: string) => (id === '2d' ? ctx : null),
    });
    const canvas = document.createElement('canvas');
    canvas.width = 800;
    canvas.height = 600;

    releaseCanvas(canvas);

    expect(callsOf(ctx)).toContain('clearRect');
    expect(canvas.width).toBe(0);
    expect(canvas.height).toBe(0);
  });

  it('still zeroes the surface when acquiring the context throws', () => {
    Object.defineProperty(HTMLCanvasElement.prototype, 'getContext', {
      configurable: true,
      value: () => {
        throw new Error('context lost');
      },
    });
    const canvas = document.createElement('canvas');
    canvas.width = 100;
    canvas.height = 100;

    expect(() => releaseCanvas(canvas)).not.toThrow();
    expect(canvas.width).toBe(0);
    expect(canvas.height).toBe(0);
  });

  it('does nothing for a missing canvas', () => {
    expect(() => releaseCanvas(null)).not.toThrow();
    expect(() => releaseCanvas(undefined)).not.toThrow();
  });
});

describe('canvas utils — decoding an image blob', () => {
  let createBitmapSpy: ReturnType<typeof vi.fn>;
  let closeSpy: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    closeSpy = vi.fn();
    createBitmapSpy = vi.fn(() => Promise.resolve({ width: 640, height: 480, close: closeSpy }));
    vi.stubGlobal('createImageBitmap', createBitmapSpy);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('uses the bitmap path and closes the bitmap on cleanup', async () => {
    const decoded = await decodeBlobToCanvasSource(new Blob(['x'], { type: 'image/png' }));

    expect(decoded.width).toBe(640);
    expect(decoded.height).toBe(480);
    expect(createBitmapSpy).toHaveBeenCalledTimes(1);

    decoded.cleanup();
    expect(closeSpy).toHaveBeenCalledTimes(1);
  });

  it('falls back to an image element when the bitmap decoder refuses the blob', async () => {
    createBitmapSpy.mockImplementationOnce(() => Promise.reject(new Error('unsupported')));
    Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: vi.fn(() => 'blob:mock-image') });
    Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: vi.fn() });

    stubControlledImage({ naturalWidth: 320, naturalHeight: 200 });

    const decoded = await decodeBlobToCanvasSource(new Blob(['x'], { type: 'image/png' }));
    expect(decoded.width).toBe(320);
    expect(decoded.height).toBe(200);

    decoded.cleanup();
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:mock-image');
  });

  it('rejects with the caller’s error message when the image cannot load', async () => {
    createBitmapSpy.mockImplementationOnce(() => Promise.reject(new Error('unsupported')));
    Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: vi.fn(() => 'blob:broken') });
    Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: vi.fn() });

    stubControlledImage({ fail: true });

    await expect(
      decodeBlobToCanvasSource(new Blob(['x'], { type: 'image/png' }), {
        buildError: () => new Error('The scan could not be read.'),
      })
    ).rejects.toThrow('The scan could not be read.');
  });

  it('rejects with the default message when no builder is supplied', async () => {
    createBitmapSpy.mockImplementationOnce(() => Promise.reject(new Error('unsupported')));
    Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: vi.fn(() => 'blob:broken') });
    Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: vi.fn() });

    stubControlledImage({ fail: true });

    await expect(decodeBlobToCanvasSource(new Blob(['x'], { type: 'image/png' }))).rejects.toThrow(
      'Could not decode image in this browser.'
    );
  });

  it('reports a one-pixel source when the loader knows no intrinsic size', async () => {
    createBitmapSpy.mockImplementationOnce(() => Promise.reject(new Error('unsupported')));
    Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: vi.fn(() => 'blob:sizeless') });
    Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: vi.fn() });

    stubControlledImage();

    const decoded = await decodeBlobToCanvasSource(new Blob(['x'], { type: 'image/png' }));
    expect(decoded.width).toBe(1);
    expect(decoded.height).toBe(1);
    decoded.cleanup();
  });

  it('skips the bitmap decoder entirely when the browser has none', async () => {
    vi.stubGlobal('createImageBitmap', undefined);
    Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: vi.fn(() => 'blob:plain') });
    Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: vi.fn() });

    stubControlledImage({ width: 150, height: 90 });

    const decoded = await decodeBlobToCanvasSource(new Blob(['x'], { type: 'image/png' }));
    expect(decoded.width).toBe(150);
    expect(decoded.height).toBe(90);
    decoded.cleanup();
  });
});

describe('canvas utils — high-contrast grayscale render', () => {
  const originalGetContext = Object.getOwnPropertyDescriptor(HTMLCanvasElement.prototype, 'getContext');

  afterEach(() => {
    if (originalGetContext) Object.defineProperty(HTMLCanvasElement.prototype, 'getContext', originalGetContext);
  });

  function stubContext(ctx: FakeContext2D | null): void {
    Object.defineProperty(HTMLCanvasElement.prototype, 'getContext', {
      configurable: true,
      value: (id: string) => (id === '2d' ? ctx : null),
    });
  }

  const source = {} as unknown as CanvasImageSource;

  it('scales a large source down to the requested long edge and paints grayscale pixels', () => {
    const pixels = new Uint8ClampedArray([10, 20, 30, 255, 250, 250, 250, 255]);
    const ctx = fakeContext({ pixels });
    stubContext(ctx);

    const canvas = buildContrastGrayscaleCanvas(source, 4000, 2000, { maxDimensionPx: 1000 });

    expect(canvas.width).toBe(1000);
    expect(canvas.height).toBe(500);
    // White background is laid down before the scaled image.
    expect(callsOf(ctx)).toEqual(['fillRect', 'drawImage', 'getImageData', 'putImageData']);
    // The dark pixel is pushed darker than 128 and the light one stays clipped at 255.
    expect(pixels[0]).toBeLessThan(128);
    expect(pixels[0]).toBe(pixels[1]);
    expect(pixels[1]).toBe(pixels[2]);
    expect(pixels[4]).toBe(255);
  });

  it('applies the caller’s contrast setting', () => {
    const soft = new Uint8ClampedArray([140, 140, 140, 255]);
    const hard = new Uint8ClampedArray([140, 140, 140, 255]);
    stubContext(fakeContext({ pixels: soft }));
    buildContrastGrayscaleCanvas(source, 200, 200, { maxDimensionPx: 200, contrast: 1 });
    stubContext(fakeContext({ pixels: hard }));
    buildContrastGrayscaleCanvas(source, 200, 200, { maxDimensionPx: 200, contrast: 2.5 });
    expect(hard[0]).toBeGreaterThan(soft[0]);
  });

  it('clamps the requested long edge by the pixel-area ceiling', () => {
    const ctx = fakeContext();
    stubContext(ctx);
    const canvas = buildContrastGrayscaleCanvas(source, 4000, 4000, {
      maxDimensionPx: 4000,
      maxAreaPixels: 1_000_000,
    });
    expect(canvas.width * canvas.height).toBeLessThanOrEqual(1_000_000);
  });

  it('releases the canvas and throws the caller’s message when no context is available', () => {
    stubContext(null);
    expect(() =>
      buildContrastGrayscaleCanvas(source, 100, 100, {
        maxDimensionPx: 100,
        contextErrorMessage: 'This device cannot prepare the scan.',
      })
    ).toThrow('This device cannot prepare the scan.');
  });

  it('throws the default message when no context is available and no message is given', () => {
    stubContext(null);
    expect(() => buildContrastGrayscaleCanvas(source, 100, 100, { maxDimensionPx: 100 })).toThrow(
      '2D Canvas context is unavailable.'
    );
  });

  it('returns the painted canvas when pixel access is blocked', () => {
    const ctx = fakeContext({ throwOnRead: true });
    stubContext(ctx);
    const canvas = buildContrastGrayscaleCanvas(source, 300, 300, { maxDimensionPx: 300 });
    expect(canvas.width).toBe(300);
    expect(callsOf(ctx)).toContain('drawImage');
    expect(callsOf(ctx)).not.toContain('putImageData');
  });
});
