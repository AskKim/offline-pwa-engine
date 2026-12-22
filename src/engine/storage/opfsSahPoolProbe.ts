/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * PART 1 — FOR HUMANS: Answers whether this browser can run the fast SQLite pool driver, without
 * loading it. A locked-down browser gets a quiet `false`, never an error.
 * PART 2 — FOR AI / DEVELOPERS:
 *
 * Capability probe for the OPFS synchronous-access-handle pool VFS (`opfs-sahpool`), beside the
 * existing OPFS probe (`safeCheckOpfs` in `@engine/bridge/platformBridge.ts`). It answers `true`
 * only when the worker constructor, `navigator.storage.getDirectory` and
 * `FileSystemFileHandle.prototype.createSyncAccessHandle` are all callable. Every getter sits
 * inside one try/catch so a restricted browser answers `false` instead of throwing.
 *
 * Kept in its own module so the boot closure does not pay bytes for a probe the runtime ladder does
 * not call yet (S1 keeps the pool driver unreachable from `createResilientStorageAdapter`).
 */

export function probeOpfsSahPoolVfs(): boolean {
  try {
    const g = globalThis as unknown as {
      Worker?: unknown;
      FileSystemFileHandle?: { prototype?: Record<string, unknown> };
      navigator?: { storage?: Record<string, unknown> };
    };
    if (typeof g.Worker !== 'function') return false;
    const storage = g.navigator?.storage;
    if (!storage || typeof storage.getDirectory !== 'function') return false;
    const proto = g.FileSystemFileHandle?.prototype;
    if (!proto || typeof proto.createSyncAccessHandle !== 'function') return false;
    return true;
  } catch {
    // Capability probe: restricted browser getters can throw; answer false.
    return false;
  }
}
