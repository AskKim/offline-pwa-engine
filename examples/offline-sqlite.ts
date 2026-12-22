/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Example: offline IStorageAdapter read/write using the documented `@engine/storage/*` subpath.
 */
import { MemoryStorageAdapter } from '@engine/storage/browserStorageAdapters';

/**
 * Use when you want a minimal offline storage read/write using the documented storage subpath.
 * Needs no arguments; returns the stored value or null when it is missing.
 */
export async function runOfflineStorageExample(): Promise<string | null> {
  const adapter = new MemoryStorageAdapter();
  await adapter.initialize();
  await adapter.setItem('demo:key', 'hello-offline');
  const value = await adapter.getItem('demo:key');
  return typeof value === 'string' ? value : null;
}
