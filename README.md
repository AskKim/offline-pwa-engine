# offline-pwa-engine

An open-source **offline-first web app engine** with **local SQLite**, **ES2018 older-device support**, **zero CDN** runtime dependencies, and a matching **Android APK wrapper** contract.

`offline-pwa-engine` is React-free and content-agnostic (`@engine/*` and `@features/*`), with optional React hooks isolated under `./react/*`.

## Why This Instead of Canned APK Builders / What This Is Not

| Pain Point | How This Engine Solves It |
| --- | --- |
| Google OAuth blocked inside WebViews | Real Google OAuth through **Chrome Custom Tabs** via the documented Android bridge contract |
| Wrapper-locked file exports & share sheets | Native file save and OS share pass-through behind `IPlatformBridge` |
| Data wiped after 7 days in browser storage | **Offline SQLite** persistence (`opfs-sahpool` / `sql.js` / IndexedDB / native bridge fallback) |
| Paywalled wrapper basics | Open-source wrapper contract and build config with no per-seat or feature paywall |
| Hosted cloud dependency | **Zero CDN** runtime assets and full offline operation |

**What this is not:** It is not a hosted SaaS backend, not a no-code drag-and-drop builder, and not a proprietary app-store wrapper.

## Optional subpaths

Optional capabilities are opt-in through their own subpaths. They are not exported from the root entry.

| Capability | Subpath |
| --- | --- |
| QR codecs | `@askkim/offline-pwa-engine/engine/primitives/qrCodec` |
| QR decoder | `@askkim/offline-pwa-engine/engine/primitives/qrDecoder` |
| QR payload budget | `@askkim/offline-pwa-engine/engine/primitives/qrPayloadBudget` |
| QR scanner core | `@askkim/offline-pwa-engine/features/qr-scanner` |
| QR scanner browser adapter | `@askkim/offline-pwa-engine/features/qr-scanner/browser` |
| OCR | `@askkim/offline-pwa-engine/features/ocr-parser` |
| Google Calendar auth | `@askkim/offline-pwa-engine/features/google-calendar` |
| OPFS SQLite | `@askkim/offline-pwa-engine/engine/storage/sqliteOpfsVfsAdapter` (and `.../sqliteOpfsVfsLoader`) |

Google Drive AppFolder sync stays in the Pedigree app repository.

## Quick Verification

Requires Node.js 20 or newer. The engine folder on its own is enough: no other folder from a consuming app is needed.

Keep these files beside `package.json`, because the commands below read them: `package-lock.json` (the committed lockfile), `tsconfig.json`, `vitest.config.ts` and `vitest.setup.jsdom.ts`.

```bash
npm ci && npm run typecheck && npm run test
```

The engine ships no build script. A consuming app owns its own build. This repository has no bundling step of its own.

## What This License Means for You

- **Outbound (`AGPL-3.0-or-later`, [`LICENSE`](./LICENSE)):** If you modify this engine and serve users over a network, you must share the modified source under `AGPL-3.0-or-later`.
- **Inbound contributions (`Apache-2.0` option, [`LICENSE-APACHE`](./LICENSE-APACHE), [`CONTRIBUTING.md`](./CONTRIBUTING.md), [`NOTICE`](./NOTICE)):** Contributors grant an inbound `Apache-2.0` option (including patent grant) so public-interest interoperability needs no per-partner agreement.
- **Name and branding:** Project names and branding are not licensed by the code licences.

## Sanitize before you write

This repo is public. No keys, no tokens, no passwords, no email addresses (the GitHub noreply address is the only one allowed), no private keeper data.
