# Changelog

All notable changes to `@askkim/offline-pwa-engine` are recorded here.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses [Semantic Versioning](https://semver.org/).

## [Unreleased]

- Backup: a portable vault whose `schemaVersion` is newer than this build no longer restores silently. The read path refuses it with a clear sentence, and refuses a file that names no version or a version below 1. `PORTABLE_VAULT_SUPPORTED_SCHEMA_VERSION` says the highest version this build reads. A restore that used to succeed without a word now stops before it writes anything.
- Package: the `./engine/*` subpath export now names `.ts` files, so TypeScript resolves the deep imports the skills recipe shows. Before this, `tsc` reported TS2307 on them and only `tsx` could load them.
- Encoding: `toBase64Url` uses the pure `bytesToBase64Pure` helper, so the OAuth PKCE path no longer needs the DOM `btoa` global.
- Docs: `skills/add-offline-sqlite-screen/SKILL.md` now shows the engine's real storage API (`IndexedDbStorageAdapter` with its options object and `initialize()`), says the route step needs an app that already has a router and shows the smallest route entry, and no longer names an app-side opener, a router helper or a bundling step the engine does not have.
- Docs: `README.md` Quick Verification names Node.js 20 or newer and the config files the commands read; `CONTRIBUTING.md` names this project instead of the consuming app.

## [0.1.0-alpha.4] - 2026-12-24

- Security: PDF Flate streams inflate through a bounded streaming inflater that stops at the
  output cap, so a small compressed stream cannot expand into a large allocation (F1, HIGH).
- Security: ZIP unpacking checks each entry's declared size against the bytes it really
  produces, so a forged header cannot clip or add data (F7, LOW).
- Shared engine helpers: extracted `formatUtcStamp` into `@engine/codecs/icsStamp`, exported
  `sliceUtf16Safe` from `@engine/storage/opfsStream`, shared `toBase64Url` from
  `@engine/binaryEncoding`, and shared the latin1 byte helper.
- CI & Docs: added reusable DCO, license, actionlint, and community ops workflows, and
  updated `CONTRIBUTING.md` and `scripts/README.md` (including all four gates and standalone
  showcase check) plus stale doc path fixes.

## [0.1.0-alpha.3] - 2026-12-22

- Initial standalone extraction baseline from the Pedigree modularity split.
- Optional capabilities move behind documented subpath exports: QR codecs, OCR,
  Google Calendar auth, and the SQLite/OPFS storage drivers.
- Added QR decoder, QR payload-budget and QR scanner core subpaths, plus the
  optional `./features/qr-scanner/browser` camera and image adapter documented in
  the README, with a skills recipe and a runnable example. Zero CDN assets were added.
- Isolated `featurePluginHost` lifecycle errors and trimmed plugin/provider IDs.
- Added reusable npm publish workflow (`.github/workflows/reusable-npm-publish.yml`)
  and `@askkim/offline-pwa-engine` publish caller (`.github/workflows/npm-publish.yml`).
