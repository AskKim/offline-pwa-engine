/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * PART 1 — FOR HUMANS: The front door for storage: the shared rules every storage option has to follow.
 * PART 2 — FOR AI / DEVELOPERS:
 *
 * Storage Module (`@engine/storage`).
 * Pure content-agnostic storage contracts and abstractions.
 */

export * from './storageAdapter.interface';
export * from './browserProbes';
export * from './browserStorageAdapters';
export * from './opfsStream';
export * from './crossTabSync';
export * from './lifecycleCoordinator';
export * from './lanWebRtcTransport';
export * from './sqliteWasmStorageAdapter';
export * from './nativeBridgeStorageAdapter';
export * from './resilientStorageAdapter';
export * from './schemaMigrator.interface';
export * from './trackedTransaction';
