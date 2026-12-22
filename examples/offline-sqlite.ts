/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Example: offline IStorageAdapter read/write using the documented `@engine/storage/*` subpath.
 */
import { MemoryStorageAdapter } from '@engine/storage/browserStorageAdapters';

export async function runOfflineStorageExample(): Promise<string | null> {
  const adapter = new MemoryStorageAdapter();
  await adapter.initialize();
  await adapter.setItem('demo:key', 'hello-offline');
  return adapter.getItem('demo:key');
}
