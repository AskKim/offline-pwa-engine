# Changelog

## 0.1.0-alpha.7 (2026-12-29)

- Added React-free `@features/diagnostics` helpers (`scopedCacheFilter`, `storageForecast`).

All notable changes to `@askkim/offline-pwa-engine` are recorded here.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses [Semantic Versioning](https://semver.org/).

## [Unreleased]

- Google Calendar transport: an optional `isOnline` hook now blocks every network operation before any `fetch` runs when it returns false, so an app-level offline switch such as Manual Offline Mode is honoured by direct transport calls too. The host `assertOnline` hook still supplies the app's offline sentence; with no `isOnline` hook, older callers see the same behaviour as before.

- CSV export: the default date slug now follows the skew-adjusted local calendar day instead of the raw device clock, through the engine's clock-skew helpers (`setCoreClockSkewMs`, `getCoreClockSkewMs`, `nowEpochMs`). The `YYYY-MM-DD` `dateSlug` shape and a caller-supplied slug are unchanged.

- Day windows now step by calendar days instead of a fixed 24-hour span. The Google Calendar event window keeps the same local clock time across a DST change, and the reminder horizon/grace window steps by UTC calendar fields, matching the UTC fire-hour contract. ISO output and the schedule shape are unchanged.

- Passphrase encryption refuses a fractional `iterations` value instead of silently rounding it, so the stored and authenticated key-derivation count matches the count the caller asked for. Integer callers see no change.

- Google Calendar transport: every network request now passes an `AbortController` signal with a 30-second timeout, so a stalled request stops instead of hanging for good. Request and response shapes are unchanged, and a runtime with no `AbortController` still calls `fetch` as before.

## [0.1.0-alpha.6] - 2026-12-25

- Import guards: ZIP compression-ratio/duplicate-entry refusal, weight-regex
  input cap, `sep=` delimiter allowlist, accounting-negative currency and
  partial dates refused instead of guessed. PDF extraction bounds trailer
  Encrypt scan, total inflation and placement, and dedupes without spread.
- Security: CSV formula guard sees zero-width/BOM prefixes and `|`; external
  URL sanitiser parses with `new URL()` and refuses embedded credentials and
  backslash confusion; passphrase decrypt validates salt/IV header limits
  before decoding ciphertext, and whitespace-only passphrases cannot encrypt
  (older backups still decrypt). QR deep-link bases must be http(s)/relative,
  QR geometry is finite and clamped, query parameters are capped.
- Honesty refusals: date parsing never invents a year, `$.50` is fifty cents,
  negative weights are not positive, CSV `maxBytes` counts UTF-8 bytes and
  text after a closing quote warns, ICS refuses impossible dates/times and
  UID/PRODID line injection, base64url decodes correctly and malformed
  base64 is refused instead of decoded into wrong bytes.
- Accessibility: readable-ink picker chooses by measured contrast and always
  reaches 4.5:1; dialog background `inert` now covers the portal layout and
  nested dialogs keep the background inert until the last one closes.
- LAN WebRTC: transfer ids cannot collide within a millisecond, chunk
  total/size bounds are enforced, and a spliced or oversized transfer is
  dropped whole. Packaging: README install/quickstart documents the alias
  contract; `exports` gains explicit feature/engine index subpaths and a
  resolvable `features/*` pattern.
- Storage fallback: when every persistent adapter fails and the app opens on the memory store, the keeper is now warned instead of getting a store that looks normal and loses everything on page close. A new `memory-only` warning says `This device could not save to its own storage. Anything you add now will be gone when you close this page.`, and the diagnostic log records `STORAGE_MEMORY_ONLY_FALLBACK`. With `allowMemoryFallback: false` the adapter still throws the same sentence and reports no warning.

- Storage barrel: `sql.js` now loads with a dynamic import only when `SqliteWasmStorageAdapter` starts, so importing the storage barrel or the engine root no longer needs `sql.js` installed. The adapter stays exported from the barrel, its public API and options are unchanged, and starting the SQLite path without `sql.js` rejects with one plain sentence, `The SQLite database driver is not installed on this device.`

- Google Calendar transport: the PKCE digest hashes with the engine's UTF-8 encoder, and every query string and callback URL reads through guarded helpers with pure fallbacks, so the transport runs on a runtime with no global `TextEncoder`, `URLSearchParams` or `URL`. When a global is present the output is unchanged; on the fallback path an href the pure parser cannot read throws a plain sentence instead of building a wrong URL.

- Google Calendar transport: the id_token label is read with the engine's own base64 decoder and UTF-8 reader, so it works on a runtime with no global `atob`. A runtime with no `fetch` now fails with one plain sentence, `Calendar sync needs network access on this device.`, instead of a bare `ReferenceError`. Old callers see no change.

- CSV and text reader: reads a file on a runtime with no global `TextDecoder`, using hand decoders for UTF-8, UTF-16LE, UTF-16BE and Windows-1252, and gives the same text as before when `TextDecoder` is present.

- Restore says what went wrong with the file the keeper picked. `tryExtractGenericEncryptedEnvelopeFromZip` keeps returning `null`, and now takes an optional `onReject` callback that receives one plain sentence for an empty file, a file that is not a locked backup, a locked file with no backup data, a payload over the size limit, an unreadable header, or a damaged ZIP (the ZIP message is passed through instead of dropped). Old callers see no change.
- Restore says when the app was left unchanged. When a write fails and the rollback succeeds, `restorePortableStorageBundle` now throws `Portable storage bundle restore failed (<reason>). The previous entries were put back, so this app still holds the data it had before the restore.` instead of the bare adapter error.

## [0.1.0-alpha.5] - 2026-12-24

- Backup: a portable vault whose `schemaVersion` is newer than this build no longer restores silently. The read path refuses it with a clear sentence, and refuses a file that names no version or a version below 1. `PORTABLE_VAULT_SUPPORTED_SCHEMA_VERSION` says the highest version this build reads. A restore that used to succeed without a word now stops before it writes anything.

- Storage fails closed. OPFS `createWritable` error paths now `abort()` instead of
  `close()`-committing a partial file (stream writers, chunk writer, `OpfsStorageAdapter`,
  lifecycle release); the `keepPrevious` safety copy is honored on both lanes with restore
  on failure and `.previous` read-back helpers. The cross-tab lock never falls back to
  running unlocked: timeout (now 30s), tab-hide abort, and lock-request errors reject with
  a typed `CrossTabLockError` (unlocked fallback is explicit opt-in only). Follower-tab
  writes reject with `FollowerReadOnlyError` instead of resolving success while dropping
  data, and a delegate without `batch()` rejects with `StorageBatchUnsupportedError`.
- Security: the print-stage sanitiser now entity-decodes attribute values before judging URL
  schemes, so `href="&#106;avascript:…"` is stripped like `javascript:`; `<link>` elements,
  `@import` rules (including CSS-escaped spellings), and script-URL CSS are removed, while
  legitimate print markup, https/relative/fragment links, and raster `data:image/` photos are
  kept. `buildPrintableHtmlDocument` sanitises `bodyHtml` and `customCss` instead of inserting
  them verbatim.
- Security: portable vaults now carry `checksumVersion: 2`, a SHA-256 seal over the whole
  envelope — app tag, schema version, creation date, and the bundle with its epoch/format
  version — so labels cannot be relabelled without breaking verification. Compatibility:
  pre-seal vaults still parse, flagged `legacyChecksum: true` (their labels are unverified),
  but restoring one requires the explicit `allowLegacyChecksum` opt-in. `restorePortableVault`
  again forwards the epoch/format downgrade guards (`currentEpoch`/`currentFormatVersion`,
  fail-closed when a vault cannot prove its epoch; `allowDowngrade` is the explicit rollback
  choice), and `exportPortableVault` accepts `epoch`/`formatVersion` to seal into the vault.
  The vault is checksummed, not encrypted, and is now described that way.
- Security: passphrase-encrypted envelopes bind their header (format, payload kind, original
  file name, creation date, cipher/kdf/iterations/salt/iv) into the AES-GCM tag as additional
  data (`aadVersion: 1`), so relabelling or ciphertext transplant fails decryption, and the
  shape guard type-checks `payloadKind`/`createdAtIso`. Compatibility: pre-AAD envelopes
  decrypt only with the explicit `allowLegacyEnvelopeWithoutAad` opt-in (with an
  `onUnauthenticatedHeader` warning callback); `hasAuthenticatedGenericEnvelopeHeader` lets a
  caller warn before asking for a passphrase.
- Sync merge ordering is now one total order for mixed-record batches:
  `compareSameEntityGenericSyncOperations` compares (record_rev, timestamp, logical_counter,
  device_id, op_id, entity, field, value) for every pair, instead of comparing revision only
  within a record and timestamps across records, which cycled and made merge outcomes depend
  on arrival order. Same-record semantics are unchanged (higher revision still beats a later
  clock; rev-bearing beats rev-less); cross-record relative order changes where revision and
  timestamp disagreed, which is exactly the convergence fix. `compareGenericSyncOperations`
  keeps timestamp-first order and gains the same deterministic tiebreaks, so distinct
  operations no longer compare equal. Consumers sorting a multi-record batch for
  last-writer-wins should use the former; no signature changed.
- CSV truncation is never silent. Import: `parseDelimitedTable`, `parseCsvTable`, and
  `parseAndValidateCsv`/`runCsvImport` results gain `warnings`, `truncations`,
  `truncatedCellCount`, `truncatedHeaderCount`, `refusedOverflowRowCount`, and
  `droppedOverflowCellCount` (plus `blankRowCount` where it was missing); cells over 20,000
  characters and headers over 200 are still cut at those caps, now counted and warned about,
  and `parseDelimitedTable` accepts `maxCellLength`/`maxHeaderLength` to raise them. The
  feature CSV reader now refuses overflow rows like the engine default instead of silently
  dropping the extra cells and importing the shifted row; refused rows appear in `warnings`
  and `issues`, count in `totalRows`/`skippedRowCount`, and an import whose every data row
  was refused is no longer `ok`. Export: `CsvExportOutput` gains `warnings`, `truncations`,
  `truncatedCellCount`, and `truncatedHeaderCount` for cells/headers cut at the
  32,000-character cap, and `escapeCsvCellWithLimitReport` / `escapeCsvCellWithReport`
  report a single cell's cut. All additions are backward-compatible for destructuring
  callers; exact-shape result comparisons will see the new fields.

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
