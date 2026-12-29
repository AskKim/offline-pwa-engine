/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * PART 1 — FOR HUMANS: Decides which browser caches and service workers belong to this deployment.
 * Only entries whose scope is this deployment's own base path are matched; sibling deployments on
 * the same origin are left alone.
 * PART 2 — FOR AI / DEVELOPERS:
 *
 * Pure helper for the scoped cache and service-worker reset (WO-61). No Cache Storage or browser
 * call lives here. Cache names without a deterministic scope in their name (for example shared
 * names such as `diagnostics-chunks` or a legacy unprefixed cache on a subpath deployment) are
 * placed in `skipped` instead of being guessed at. A reset must never fall back to wiping every
 * cache on the origin.
 */

interface DeploymentCachePartition {
  readonly matching: string[];
  readonly skipped: string[];
}

type ScopeIdentity = {
  /** Origin when the caller passed a full URL; `null` for a path-only prefix. */
  readonly origin: string | null;
  /** Path prefix, always starting and ending with `/`. */
  readonly path: string;
};

function normalizePathname(pathname: string): string {
  const withLeading = pathname.startsWith('/') ? pathname : `/${pathname}`;
  return withLeading.endsWith('/') ? withLeading : `${withLeading}/`;
}

function parseScopePrefix(appScopePrefix: string): ScopeIdentity | null {
  const raw = appScopePrefix.trim();
  if (raw === '') return null;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) {
    try {
      const url = new URL(raw);
      return { origin: url.origin, path: normalizePathname(url.pathname) };
    } catch {
      // An unparseable scope cannot prove ownership, so the caller skips every cache.
      return null;
    }
  }
  return { origin: null, path: normalizePathname(raw) };
}

function embeddedScopeUrl(cacheName: string): URL | null {
  const match = /https?:\/\/\S+$/i.exec(cacheName.trim());
  if (!match) return null;
  try {
    return new URL(match[0]);
  } catch {
    // A malformed URL inside a cache name is not a scope claim; the name is skipped.
    return null;
  }
}

function cacheNameMatchesScope(cacheName: string, scope: ScopeIdentity): boolean {
  const url = embeddedScopeUrl(cacheName);
  if (url) {
    if (scope.origin !== null && url.origin !== scope.origin) return false;
    return normalizePathname(url.pathname) === scope.path;
  }
  // Workbox's legacy unscoped precache names belong to the root deployment only. On a subpath
  // deployment they have no deterministic prefix, so they stay in `skipped`.
  if (scope.path === '/') {
    return /workbox|precache/i.test(cacheName);
  }
  return cacheName.endsWith(scope.path);
}

/**
 * Splits browser cache names into those that belong to this deployment and those to leave alone.
 *
 * `appScopePrefix` may be a path prefix such as `/A3-5/` or a full origin-plus-path URL. Matching
 * uses a path boundary, so `/A3-5/` never matches `/A3-50/` and `/MyApp/` never matches
 * `/MyApp-dev/`. Input order is preserved in both lists.
 */
export function partitionCachesForDeployment(
  cacheNames: readonly string[],
  appScopePrefix: string
): DeploymentCachePartition {
  const matching: string[] = [];
  const skipped: string[] = [];
  const scope = parseScopePrefix(appScopePrefix);
  for (const cacheName of cacheNames) {
    if (scope && cacheName.trim() !== '' && cacheNameMatchesScope(cacheName, scope)) {
      matching.push(cacheName);
    } else {
      skipped.push(cacheName);
    }
  }
  return { matching, skipped };
}

/**
 * True only when a service worker registration's scope belongs to this app's deployment.
 *
 * The origin must match exactly. The pathname check uses a prefix boundary, so a worker scoped to
 * `/app-2/` or `/MyApp-dev/` is never treated as belonging to `/app/` or `/MyApp/`.
 */
export function isServiceWorkerInScope(swScopeUrl: string, appScopeUrl: string): boolean {
  try {
    const sw = new URL(swScopeUrl);
    const app = new URL(appScopeUrl);
    if (sw.origin !== app.origin) return false;
    const appPath = normalizePathname(app.pathname);
    const swPath = normalizePathname(sw.pathname);
    // A root deployment and a subpath deployment (for example `/A3-5/`) are siblings on one
    // origin, so the root scope matches only itself; other prefixes match nested scopes by path
    // boundary.
    if (appPath === '/') return swPath === '/';
    return swPath === appPath || swPath.startsWith(appPath);
  } catch {
    // An unparseable scope cannot match this deployment, so the caller leaves the worker alone.
    return false;
  }
}
