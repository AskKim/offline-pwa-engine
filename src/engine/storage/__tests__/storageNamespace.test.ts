/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { afterEach, describe, expect, it } from 'vitest';
import {
  configureOpfsNamespacePrefix,
  getOpfsSubdir,
  resetOpfsProbesForTests,
  setOpfsRootResolverForTest,
  type OpfsDirectoryHandle,
} from '../opfsStream';
import {
  normalizeBaseUrlSlug,
  resolveBaseStoragePrefix,
  scopeStorageIdentifier,
} from '../storageNamespace';

describe('storageNamespace', () => {
  afterEach(() => {
    setOpfsRootResolverForTest(null);
    resetOpfsProbesForTests();
  });

  it('normalizes root and subpath BASE_URL values into lowercase slugs', () => {
    expect(normalizeBaseUrlSlug('/')).toBe('');
    expect(normalizeBaseUrlSlug('')).toBe('');
    expect(normalizeBaseUrlSlug('.')).toBe('');
    expect(normalizeBaseUrlSlug('/A3-5/')).toBe('a3-5');
    expect(normalizeBaseUrlSlug('/My-Dogfood-Repo/?v=1#top')).toBe('my-dogfood-repo');
  });

  it('keeps unprefixed slugs unprefixed and prefixes other subpaths', () => {
    const opts = { unprefixedSlugs: ['primary-app'] };
    expect(resolveBaseStoragePrefix({ ...opts, baseUrl: '/' })).toBe('');
    expect(resolveBaseStoragePrefix({ ...opts, baseUrl: '/Primary-App/' })).toBe('');
    expect(resolveBaseStoragePrefix({ ...opts, baseUrl: '/A3-5/' })).toBe('a3-5__');

    expect(scopeStorageIdentifier('local_db', { ...opts, baseUrl: '/Primary-App/' })).toBe('local_db');
    expect(scopeStorageIdentifier('local_db', { ...opts, baseUrl: '/A3-5/' })).toBe('a3-5__local_db');
  });

  it('scopes getOpfsSubdir directory names when configureOpfsNamespacePrefix is set', async () => {
    const requested: string[] = [];
    const fakeRoot = {
      name: 'root',
      getDirectoryHandle: async (name: string) => {
        requested.push(name);
        return { name } as unknown as OpfsDirectoryHandle;
      },
    } as unknown as OpfsDirectoryHandle;
    setOpfsRootResolverForTest(async () => fakeRoot);

    configureOpfsNamespacePrefix('a3-5__');
    await getOpfsSubdir('backups');
    expect(requested).toEqual(['a3-5__backups']);

    resetOpfsProbesForTests();
    await getOpfsSubdir('backups');
    expect(requested).toEqual(['a3-5__backups', 'backups']);
  });
});
