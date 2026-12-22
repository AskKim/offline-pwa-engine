# Changelog

All notable changes to `@askkim/pedigree-engine` are recorded here.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses [Semantic Versioning](https://semver.org/).

## [Unreleased]

- Initial standalone extraction baseline from the Pedigree modularity split.
- Optional capabilities move behind documented subpath exports: QR codecs, OCR,
  Google Calendar auth, and the SQLite/OPFS storage drivers.
- Added QR decoder, QR payload-budget and QR scanner core subpaths, plus the
  optional `./features/qr-scanner/browser` camera and image adapter documented in
  the README, with a skills recipe and a runnable example. Zero CDN assets were added.
