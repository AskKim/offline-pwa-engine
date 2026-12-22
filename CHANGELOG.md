# Changelog

All notable changes to `@askkim/offline-pwa-engine` are recorded here.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses [Semantic Versioning](https://semver.org/).

## [Unreleased]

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
