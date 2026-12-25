/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * PART 1 — FOR HUMANS: The one place the app remembers that storage refused a save, so the keeper can
 * be told to export instead of being shown an app that looks normal and saves nothing.
 * PART 2 — FOR AI / DEVELOPERS:
 *
 * A tiny module-level watch: storage adapters report a warning, the shell banner reads it. No store,
 * no schema, no boot edit. `write-refused` is a save the device would not take (usually a full disk);
 * `store-unreadable` is a saved database the app could not read; `driver-unavailable` is the database
 * driver failing to load, where the app falls back to a store that holds none of the keeper's rows;
 * `memory-only` is every persistent adapter failing, where the store empties when the page closes.
 */

import { isQuotaExceededError } from './browserProbes';

export type StorageWarningKind =
  | 'write-refused'
  | 'store-unreadable'
  | 'driver-unavailable'
  | 'memory-only'
  | 'follower';

export interface StorageWarning {
  kind: StorageWarningKind;
  message: string;
}

let current: StorageWarning | null = null;
const listeners = new Set<(warning: StorageWarning | null) => void>();

function publish(next: StorageWarning | null): void {
  current = next;
  for (const listener of listeners) listener(next);
}

/** Records the warning the keeper must see. The first one wins until it is dismissed. */
export function reportStorageWarning(kind: StorageWarningKind, message: string): void {
  if (current) return;
  publish({ kind, message });
}

export function clearStorageWarning(): void {
  if (!current) return;
  publish(null);
}

export function getStorageWarning(): StorageWarning | null {
  return current;
}

export function subscribeStorageWarning(
  listener: (warning: StorageWarning | null) => void
): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** True when the device refused a write because it has no room left. */
export function isStorageFullError(err: unknown): boolean {
  if (isQuotaExceededError(err)) return true;
  if (!err || typeof err !== 'object') return false;
  const named = err as { message?: string };
  return /storage is full|no space/i.test(named.message ?? '');
}

/** The words the banner shows for each kind; kept here so every caller says the same thing. */
export const STORAGE_WARNING_TEXT: Record<StorageWarningKind, string> = {
  'write-refused': 'The device is full, so the last save did not reach storage. Export a backup now.',
  'store-unreadable': 'The saved database could not be read. A copy is kept here. Export a backup now.',
  'driver-unavailable': 'The database driver did not load, so this store holds none of your records. Export a backup now.',
  'memory-only':
    'This device could not save to its own storage. Anything you add now will be gone when you close this page.',
  follower: 'Another tab is saving. This tab is read-only.',
};
