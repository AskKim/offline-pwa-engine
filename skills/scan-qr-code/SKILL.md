---
name: scan-qr-code
description: Scan a QR code from an uploaded image or a live camera stream with the documented QR scanner subpaths.
---

# Recipe: Scan a QR Code

1. Import the browser adapter from `@askkim/offline-pwa-engine/features/qr-scanner/browser` (or `@features/qr-scanner/browser` in a repo with the engine aliases) and probe support:

   ```ts
   import { createQrBrowserAdapter } from '@askkim/offline-pwa-engine/features/qr-scanner/browser';

   const adapter = createQrBrowserAdapter();
   const support = adapter.probe();
   if (!support.camera) {
     throw new Error('Camera QR scanning is not supported.');
   }
   ```

2. Start a live camera scan and stop it when you leave the screen. Stopping clears the timer and stops every camera track:

   ```ts
   const started = await adapter.startCameraScan({
     onResult(result) {
       console.log(result.text, result.format, result.version, result.timestamp);
     },
     onError(error) {
       console.error(error.code, error.message);
     },
   });
   if (started.status !== 'started') {
     throw new Error(started.error.message);
   }

   // Later, on screen exit or a Stop button:
   await started.scan.stop();
   ```

3. Decode an uploaded image with the same adapter. No CDN asset and no network request are used:

   ```ts
   import { createQrBrowserAdapter } from '@askkim/offline-pwa-engine/features/qr-scanner/browser';

   const adapter = createQrBrowserAdapter();
   const outcome = await adapter.decodeImage(file);
   if (outcome.status === 'found') {
     console.log(outcome.result.text, outcome.result.version);
   } else {
     console.error(outcome.error.code, outcome.error.message);
   }
   ```

4. For a pure one-shot scan in any environment, import `scanQrImage` from `@askkim/offline-pwa-engine/features/qr-scanner` (or `@features/qr-scanner`) and pass RGBA pixels plus width and height. Budget a payload first with `measureQrPayload` from `@askkim/offline-pwa-engine/engine/primitives/qrPayloadBudget` when you need to confirm it fits Version 14.

5. Verify with `npx tsc --noEmit` in the consuming repo, and in the engine repo with `npx tsx scripts/verify-agent-entry.ts && npm run typecheck && npm run test`.
