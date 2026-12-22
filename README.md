# offline-pwa-engine

The home of the offline PWA engine for The Free Pedigree Project.

This repo is the React-free engine: the domain, storage, import/export and other logic with no React and no Pedigree app shell. It serves the Pedigree app and any other app that wants an offline-first engine.

No code yet. The engine extraction (V4) comes here later, after the V3 tag.

## Sanitize before you write

This repo is public. No keys, no tokens, no passwords, no email addresses (the GitHub noreply address is the only one allowed), no private keeper data.

## Optional subpaths

Optional capabilities are opt-in through their own subpaths. They are not exported from the root entry.

| Capability | Subpath |
| --- | --- |
| QR codecs | `@askkim/pedigree-engine/engine/primitives/qrCodec` |
| OCR | `@askkim/pedigree-engine/features/ocr-parser` |
| Google Calendar auth | `@askkim/pedigree-engine/features/google-calendar` |
| OPFS SQLite | `@askkim/pedigree-engine/engine/storage/sqliteOpfsVfsAdapter` (and `.../sqliteOpfsVfsLoader`) |

Google Drive AppFolder sync is not in this repo yet. It stays in the Pedigree app.
