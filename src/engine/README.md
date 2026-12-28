# `src/engine/` — Content-Agnostic Engine (`@engine/*`)

Layer 1 of the three-layer split. This folder must be extractable into a standalone package without
touching a single line: no livestock, breed, litter, pedigree, herd, ear tag or animal-care term, and
no import that points up at `@features/*` or at the consuming app's layers (components, hooks,
storage, domain or app).

Called "engine" on purpose; "core" is not used as a layer name anywhere.

## Layout

| Path | Contains |
| --- | --- |
| `binaryEncoding.ts` | Pure byte, UTF-8 and base64 encode/decode helpers. |
| `importMetaEnv.d.ts` | Minimal ambient `ImportMeta.env` shape for `tsconfig.json` (`"types": []`); merges with Vite's types in the app profile. |
| `primitives/` | `crypto` (FNV-1a, SHA-256 one-shot and streamed, PBKDF2/AES-GCM), `jsonStream` (chunked JSON text for streamed writes and hashing), `localDate` (clock-skew state and one Date to the local calendar day as `YYYY-MM-DD`), `sanitization` (payload limits, prototype-safe keys, zip-slip/zip-bomb guards, CSV/HTML escaping), `randomToken` (CSPRNG hex tokens with a clock-and-sequence fallback, shared by tab, session and outbox ids), `qrCodec` (ISO 18004 matrix + SVG), `genericSync` (operation log, LWW comparator, field diffing, P2P wire codec), `genericRegistries` (exporter/importer catalogs), `deviceCapabilityProfile` (barrel re-exporting the two split modules), `deviceCapabilityTiers` (hardware tiers and storage policy), `browserRuntimeSurfaces` (browser identity and per-platform install guidance), `themeColor`, `pdfDocumentExtractor`, `boundedCache`, `weightUnits` (the one pound/ounce-to-gram constant and rounding rule the whole tree shares), `appConfig` (module categories/status, app metadata and the enabled-module lookup), `canvasAreaClamp` (one canvas area clamp with the non-finite guard, scale and step-down loop; callers keep their own ceiling defaults), `primitives/diagnosticSink.ts` (`IDiagnosticSink` structured telemetry/warning surface with no-op and bounded ring-buffer sinks), `primitives/engineEventBus.ts` (`IEngineEventBus` typed pub/sub bus with snapshot-safe emission and listener exception isolation). |
| `codecs/` | `archiveAndCsvUtils` (ZIP/CSV primitives), `csvCells` (dependency-free RFC 4180 cell escaping, kept out of the boot closure), `textFormats` (RFC 4180 cells, RFC 5545 ICS lines), and `codecs/contentCodec.interface.ts` (`IContentImporter`, `IContentExporter`, `createContentCodecRegistry` pluggable format registry). |
| `render/` | `htmlDocument` (one doctype/head/body wrapper for every printable or exported document, emitting the exact bytes the builders used to inline, with styles and body inserted verbatim) and `pdfWriter` (the stateless PDF 1.4 object/xref writer plus WinAnsi text narrowing, width/wrap, ASCII/uint8 encoders and JPEG guard). |
| `storage/` | The storage contract and its adapters: `storageAdapter.interface`, `browserStorageAdapters` (memory/IndexedDB/OPFS), `storageKeyFilter`, `sqliteWasmStorageAdapter`, `nativeBridgeStorageAdapter`, `resilientStorageAdapter`, `storageWatch`, `opfsStream`, `storageNamespace`, `browserProbes`, `crossTabSync`, `lifecycleCoordinator`, `lanWebRtcTransport`, `trackedTransaction`, `storage/schemaMigrator.interface.ts` (`ISchemaMigrator` contract and `runSafeSchemaMigration` safety-snapshot/rollback runner). |
| `bridge/` | `platformBridge.interface` (`IPlatformBridge`), `platformBridge` (capability detection, back-handler stack, correlated native storage replies), `desktopBridgeAdapter` (Electron/Tauri), `desktopSandboxClient` (Tauri sandbox commands, kept out of boot closure) and `nativeOAuth` (the custom-scheme Android OAuth return constant and result shape). |
| `sync/` | Sync/integrity barrel re-exporting `genericSync` and `crypto`. |
| `index.ts` | The `@engine` entry surface, including the `render` barrel. |

## Rules

- **No domain terms.** `src/engine/__tests__/frameworkArchitecture.test.ts` scans for them. If a
  helper needs to know what a "litter" is, it belongs in `@domain/*` instead.
- **No upward imports.** `@engine/*` may import `@engine/*`. Nothing else.
- **DOM access only where the contract requires it.** `bridge/` and `storage/` own the DOM and
  platform surfaces; a few primitives use guarded Web APIs (`TextEncoder`/`TextDecoder`,
  `globalThis.crypto`, `crypto.randomUUID`, `URL.revokeObjectURL`) behind feature checks, so every
  module stays worker-safe.
- **Types over instances.** Anything swappable (storage, bridges, codecs) is defined as an interface
  here and implemented by the caller.

## Verification

```bash
npm run verify:engine      # isolated typecheck via tsconfig.json
npm run verify:extraction  # compiles the extractable layers in a temp dir with no domain present
npm run verify:layers      # import direction, sibling imports, DOM globals
```

All three run inside `npm run verify`.

## Adding a module

1. Place it under the narrowest folder that fits (`primitives`, `codecs`, `render`, `storage`, `bridge`, `sync`).
2. Give the file a `@license` header explaining what it is and the invariant it upholds.
3. Export it through the folder's `index.ts`, and through `src/engine/index.ts` only when it belongs
   in the top-level surface.
4. Add a unit test under `src/engine/__tests__/` when it has branching logic.
5. Re-check extraction: a new import of `zod`, `react` or a Node built-in will fail `verify:extraction`
   even when the app compiles.
