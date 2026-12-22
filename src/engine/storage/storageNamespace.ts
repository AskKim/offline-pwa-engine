/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * PART 1 — FOR HUMANS: Keeps browser storage isolated per deployment subpath (e.g. /preview/ vs /)
 * without hardcoding repository names.
 * PART 2 — FOR AI / DEVELOPERS:
 *
 * Pure BASE_URL Storage Namespace Resolver (`src/engine/storage/storageNamespace.ts`).
 *
 * Derives a deterministic storage prefix from Vite's `import.meta.env.BASE_URL` (or an explicit
 * `baseUrl` override for tests) so multiple subpath deployments on the same origin (such as
 * `*.github.io/<repo>/`) do not collide in IndexedDB, OPFS, Web Locks, or Web Storage.
 */

export interface StorageNamespaceOptions {
  baseUrl?: string;
  unprefixedSlugs?: readonly string[];
}

function readRuntimeBaseUrl(): string {
  return import.meta.env.BASE_URL || '/';
}

export function normalizeBaseUrlSlug(rawBaseUrl?: string): string {
  const input = (rawBaseUrl ?? readRuntimeBaseUrl()).split(/[?#]/, 1)[0].trim();
  const stripped = input.replace(/^\/+|\/+$/g, '');
  if (!stripped || stripped === '.') return '';
  return stripped.toLowerCase().replace(/[^a-z0-9_-]+/g, '_');
}

export function resolveBaseStoragePrefix(options: StorageNamespaceOptions = {}): string {
  const slug = normalizeBaseUrlSlug(options.baseUrl);
  if (!slug) return '';
  const unprefixed = options.unprefixedSlugs ?? [];
  if (unprefixed.some((entry) => entry.toLowerCase() === slug)) {
    return '';
  }
  return `${slug}__`;
}

export function scopeStorageIdentifier(
  baseIdentifier: string,
  options: StorageNamespaceOptions = {}
): string {
  const prefix = resolveBaseStoragePrefix(options);
  return prefix ? `${prefix}${baseIdentifier}` : baseIdentifier;
}
