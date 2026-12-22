// @vitest-environment jsdom
/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * OFFLINE-EXTERNAL-LINKS-1: with the offline switch on, `openExternalUrl` opens nothing and says
 * why. With it off (or absent), the existing opener still runs.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createPlatformBridge } from '../platformBridge';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('PlatformBridge.openExternalUrl offline guard', () => {
  it('refuses to open an outside link while offline', async () => {
    const externalUrlHandler = vi.fn(() => true);
    const postMessage = vi.fn();
    vi.stubGlobal('AndroidBridge', { postMessage });
    const anchorClick = vi
      .spyOn(HTMLAnchorElement.prototype, 'click')
      .mockImplementation(() => undefined);
    const bridge = createPlatformBridge({
      externalUrlHandler,
      isOnline: () => false,
    } as never);

    const opened = await bridge.openExternalUrl('https://example.com/guide', 'health_wiki');

    expect(opened).toBe(false);
    expect(externalUrlHandler).not.toHaveBeenCalled();
    expect(postMessage).not.toHaveBeenCalled();
    expect(anchorClick).not.toHaveBeenCalled();
  });

  it('still opens through the handler while online', async () => {
    const externalUrlHandler = vi.fn(() => true);
    const bridge = createPlatformBridge({
      externalUrlHandler,
      isOnline: () => true,
    } as never);

    const opened = await bridge.openExternalUrl('https://example.com/guide', 'health_wiki');

    expect(opened).toBe(true);
    expect(externalUrlHandler).toHaveBeenCalledWith('https://example.com/guide', 'health_wiki');
  });
});
