/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { describe, expect, it } from 'vitest';
import {
  isServiceWorkerInScope,
  partitionCachesForDeployment,
} from '../scopedCacheFilter';

describe('scopedCacheFilter', () => {
  it('matches /MyApp/ caches and never /MyApp-dev/ on the same origin', () => {
    const result = partitionCachesForDeployment(
      [
        'workbox-precache-v2-https://askkim.github.io/MyApp/',
        'workbox-precache-v2-https://askkim.github.io/MyApp-dev/',
        'diagnostics-chunks',
      ],
      '/MyApp/'
    );

    expect(result).toEqual({
      matching: ['workbox-precache-v2-https://askkim.github.io/MyApp/'],
      skipped: [
        'workbox-precache-v2-https://askkim.github.io/MyApp-dev/',
        'diagnostics-chunks',
      ],
    });
  });

  it('matches /A3-5/ caches and never /A3-50/ on the same origin', () => {
    const result = partitionCachesForDeployment(
      [
        'workbox-precache-v2-https://askkim.github.io/A3-5/',
        'workbox-precache-v2-https://askkim.github.io/A3-50/',
        'workbox-precache-v2-https://askkim.github.io/',
        'ocr-engine',
      ],
      '/A3-5/'
    );

    expect(result.matching).toEqual([
      'workbox-precache-v2-https://askkim.github.io/A3-5/',
    ]);
    expect(result.skipped).toEqual([
      'workbox-precache-v2-https://askkim.github.io/A3-50/',
      'workbox-precache-v2-https://askkim.github.io/',
      'ocr-engine',
    ]);
  });

  it('keeps root, sibling and origin boundaries apart', () => {
    const root = partitionCachesForDeployment(
      [
        'workbox-precache-v2-https://askkim.github.io/',
        'workbox-precache-v2-https://askkim.github.io/A3-5/',
        'workbox-precache-v2',
        'keeper-runtime-precache',
        'myapp-manual-offline',
      ],
      'https://askkim.github.io/'
    );
    expect(root.matching).toEqual([
      'workbox-precache-v2-https://askkim.github.io/',
      'workbox-precache-v2',
      'keeper-runtime-precache',
    ]);
    expect(root.skipped).toEqual([
      'workbox-precache-v2-https://askkim.github.io/A3-5/',
      'myapp-manual-offline',
    ]);

    const otherOrigin = partitionCachesForDeployment(
      ['workbox-precache-v2-https://other.example/A3-5/'],
      'https://askkim.github.io/A3-5/'
    );
    expect(otherOrigin).toEqual({
      matching: [],
      skipped: ['workbox-precache-v2-https://other.example/A3-5/'],
    });
  });

  it('leaves every cache alone when the prefix is missing or unusable', () => {
    const names = [
      'workbox-precache-v2-https://askkim.github.io/A3-5/',
      'diagnostics-chunks',
    ];
    expect(partitionCachesForDeployment(names, '')).toEqual({
      matching: [],
      skipped: names,
    });
    expect(partitionCachesForDeployment(names, '/')).toEqual({
      matching: [],
      skipped: names,
    });
  });

  it('checks service-worker scope with an exact origin and path boundary', () => {
    expect(
      isServiceWorkerInScope(
        'https://askkim.github.io/MyApp/',
        'https://askkim.github.io/MyApp/'
      )
    ).toBe(true);
    expect(
      isServiceWorkerInScope(
        'https://askkim.github.io/MyApp/sub/',
        'https://askkim.github.io/MyApp/'
      )
    ).toBe(true);
    expect(
      isServiceWorkerInScope(
        'https://askkim.github.io/MyApp-dev/',
        'https://askkim.github.io/MyApp/'
      )
    ).toBe(false);
    expect(
      isServiceWorkerInScope(
        'https://askkim.github.io/A3-50/',
        'https://askkim.github.io/A3-5/'
      )
    ).toBe(false);
    expect(
      isServiceWorkerInScope(
        'https://other.example/A3-5/',
        'https://askkim.github.io/A3-5/'
      )
    ).toBe(false);
    expect(
      isServiceWorkerInScope(
        'https://askkim.github.io/A3-5/',
        'https://askkim.github.io/'
      )
    ).toBe(false);
    expect(isServiceWorkerInScope('not a url', 'https://askkim.github.io/A3-5/')).toBe(false);
  });
});
