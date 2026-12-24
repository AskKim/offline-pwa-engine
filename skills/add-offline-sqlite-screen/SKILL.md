---
name: add-offline-sqlite-screen
description: Add a new offline-first screen backed by IStorageAdapter in a starter app.
---

# Recipe: Add an Offline SQLite Screen

1. Create a storage helper in the consuming app's storage folder, importing `openAppStorage` from its app storage module:
   ```ts
   import { openAppStorage } from './appStorage';
   export async function saveRecord(key: string, value: unknown): Promise<void> {
     const { adapter } = await openAppStorage('my_app');
     await adapter.setItem(key, JSON.stringify(value));
   }
   ```
2. Add a lazy route in the consuming app's router using `AppRouteDescriptor` (`@engine/primitives/appConfig`) and the app's `lazyNamedRoute` helper.
3. Verify with `npm run typecheck && npm run test && npm run build`.
