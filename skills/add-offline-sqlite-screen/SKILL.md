---
name: add-offline-sqlite-screen
description: Add a new offline-first screen backed by IStorageAdapter in a consuming app.
---

# Recipe: Add an Offline Storage Screen

The engine ships storage adapters. It ships no app storage opener, no router and no lazy-route helper, so the consuming app supplies those. This recipe is the smallest working version.

1. Pick an adapter from the engine's browser storage module. `IndexedDbStorageAdapter` is the usual choice for a browser app. `MemoryStorageAdapter` is good for a first run or a test.

   ```ts
   import { IndexedDbStorageAdapter } from '@askkim/offline-pwa-engine/engine/storage/browserStorageAdapters';
   import type { IStorageAdapter } from '@askkim/offline-pwa-engine/engine/storage/storageAdapter.interface';

   let adapterPromise: Promise<IStorageAdapter> | null = null;

   export function openAppStorage(): Promise<IStorageAdapter> {
     adapterPromise ??= (async () => {
       const adapter = new IndexedDbStorageAdapter({ dbName: 'my_app' });
       await adapter.initialize();
       return adapter;
     })();
     return adapterPromise;
   }
   ```

   The constructor takes one options object: `dbName`, `storeName` and `version`. The default names are `app_core_kv_db`, `kv_entries` and `1`. Read `src/engine/storage/browserStorageAdapters.ts` before you copy this, because the app owns its database name and its migrations.

2. Add a route for the screen in the consuming app's own router. This step needs an app that already exists and already has a router. The engine alone cannot do it. In a React app with a route table, the smallest version is one entry:

   ```tsx
   { path: '/my-screen', element: <MyScreen /> }
   ```

   Use the app's route type and its own lazy-loading helper, if it has one.

3. Read and write only through the adapter. `setItem(key, value)` and `getItem(key)` are both async, and a value is a `string` or a `Uint8Array`. Call `initialize()` once before the first read or write.

4. Verify inside the engine folder with the README commands: `npm ci && npm run typecheck && npm run test`. The engine ships no build script.
