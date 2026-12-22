// Test-only image loader stand-in: one class with a fail flag for the load and error paths.
import { vi } from 'vitest';

export interface ControlledImageOptions {
  naturalWidth?: number;
  naturalHeight?: number;
  width?: number;
  height?: number;
  fail?: boolean;
}

export class ControlledImage {
  decoding = '';
  naturalWidth = 0;
  naturalHeight = 0;
  width = 0;
  height = 0;
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  private source = '';
  fail = false;

  constructor(options: ControlledImageOptions = {}) {
    this.naturalWidth = options.naturalWidth ?? 0;
    this.naturalHeight = options.naturalHeight ?? 0;
    this.width = options.width ?? 0;
    this.height = options.height ?? 0;
    this.fail = options.fail ?? false;
  }

  get src(): string {
    return this.source;
  }

  set src(value: string) {
    this.source = value;
    if (!value) return;
    queueMicrotask(() => (this.fail ? this.onerror?.() : this.onload?.()));
  }
}

export function stubControlledImage(options: ControlledImageOptions = {}): void {
  vi.stubGlobal(
    'Image',
    class extends ControlledImage {
      constructor() {
        super(options);
      }
    },
  );
}
