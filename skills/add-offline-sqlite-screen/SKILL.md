---
name: add-offline-sqlite-screen
description: Add a new offline-first screen backed by IStorageAdapter in a starter app.
---

# Recipe: Add an Offline SQLite Screen

1. Create a storage helper in `src/storage/<feature>Store.ts` importing `openAppStorage` from `./appStorage`:
   ```ts
   import { openAppStorage } from './appStorage';
   export async function saveRecord(key: string, value: unknown): Promise<void> {
     const { adapter } = await openAppStorage('my_app');
     await adapter.setItem(key, JSON.stringify(value));
   }
   ```
2. Add a lazy route in `src/app/routes.tsx` using `AppRouteDescriptor` (`@engine/primitives/appConfig`) and `lazyNamedRoute` (`../utils/lazyRoute`).
3. Verify with `npm run typecheck && npm run test && npm run build`.
