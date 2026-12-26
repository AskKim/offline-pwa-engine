/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { randomHexToken } from '../primitives/randomToken';
import { generateGenericId } from '../primitives/genericSync';
import { generateTabId } from '../storage/crossTabSync';

describe('randomHexToken — identifiers come from the platform CSPRNG', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('returns hex of the requested size and never repeats', () => {
    const first = randomHexToken(8);
    const second = randomHexToken(8);
    expect(first).toMatch(/^[0-9a-f]{16}$/);
    expect(second).toMatch(/^[0-9a-f]{16}$/);
    expect(first).not.toBe(second);
  });

  it('clamps the requested size into the supported range', () => {
    expect(randomHexToken(1)).toMatch(/^[0-9a-f]{8}$/);
    expect(randomHexToken(999)).toMatch(/^[0-9a-f]{64}$/);
  });

  it('asks the platform CSPRNG and uses the bytes it returns', () => {
    const getRandomValues = vi.fn((bytes: Uint8Array) => {
      bytes.fill(0xab);
      return bytes;
    });
    vi.stubGlobal('crypto', { getRandomValues });

    expect(randomHexToken(4)).toBe('abababab');
    expect(getRandomValues).toHaveBeenCalledTimes(1);
  });

  it('falls back to a clock-and-sequence token when no CSPRNG exists, and still never repeats', () => {
    vi.stubGlobal('crypto', undefined);

    const first = randomHexToken(8);
    const second = randomHexToken(8);
    expect(first).toBeTruthy();
    expect(first).not.toBe(second);
    expect(first).toMatch(/^[0-9a-z]+$/);
  });

  it('fallback keeps a random part so a reload in the same millisecond cannot repeat', async () => {
    vi.stubGlobal('crypto', undefined);
    vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
    let draw = 0.13;
    vi.spyOn(Math, 'random').mockImplementation(() => {
      draw = (draw + 0.29) % 1;
      return draw;
    });

    const first = randomHexToken(8);
    vi.resetModules();
    const { randomHexToken: reloaded } = await import('../primitives/randomToken');
    const second = reloaded(8);

    expect(first).toMatch(/^[0-9a-z]+$/);
    expect(second).toMatch(/^[0-9a-z]+$/);
    expect(first).not.toBe(second);
  });

  it('gives the tab and outbox identifiers the same guarantee', () => {
    expect(generateTabId('tab')).toMatch(/^tab-/);
    expect(generateTabId('tab')).not.toBe(generateTabId('tab'));
    expect(generateGenericId()).not.toBe(generateGenericId());
  });
});
