# `src/features/` — Reusable Feature Modules (`@features/*`)

Layer 2. Each folder is a self-contained engine with a small public entry point, usable without the
pedigree domain. They may import `@engine/*` and their own files, and nothing else.

## Wiring

Nothing in this layer is wired to anything: a feature is handed its vocabulary and capabilities by the
caller, and the app layer does the assembly (§ 1 and § 8 of
[`docs/WIRING_GUIDE.md`](../../docs/WIRING_GUIDE.md)). That is what keeps a feature extractable.

## Catalog

| Feature | Entry | What it does |
| --- | --- | --- |
| `csv-importer` | `csvImporter.ts`, `csvParser.ts`, `types.ts` | Schema-driven tabular import: header normalization, column mapping, type inference, preview rows, conflict-ready values. |
| `csv-exporter` | `csvExporter.ts`, `types.ts` | RFC 4180 serialization with formula-injection escaping. |
| `backup-vault` | `portableVault.ts` | Portable vault archive framing with SHA-256 payload verification. |
| `document-export` | `htmlPrintPackage.ts`, `printStagePresenters.ts` | Builds a self-contained HTML print package and hands it to a platform print bridge; the presenters hold the print-stage CSS scoping, `@page` detection and the abort check. Export-failure wording lives in `src/components/PrintPreviewModal.tsx` (`formatPrintPreviewFileError`). |
| `viewport` | `zoomFocalPoint.ts` | The zoom-around-a-focal-point arithmetic shared by the pedigree tree and the print preview: project the focal point onto the unscaled content, then place the scaled content under it. |
| `google-calendar` | `googleCalendarTransport.ts` | Stateless Google Calendar connection transport: the PKCE authorization-code redirect and callback flow, and the Google Calendar v3 REST read/write client. Every dependency (session storage, location, redirect URI, token and online check) is passed in by the caller; the barrel is `@features/google-calendar`. |
| `ics-calendar` | `icsBuilder.ts`, `icsReader.ts` | RFC 5545 event stream builder, including all-day entries, and the tolerant reader that pulls titles back out of a calendar file for import. The `@features/ics-calendar` barrel exports both the builder and the reader. |
| `ocr-parser` | `ocrTextPipeline.ts` | 2D line grouping and rule-based field extraction over OCR text. |
| `reminders` | `reminderSchedule.ts` | Decides which reminders are due within a horizon, minus delivered ones and with snoozes pushed to their wake time. Delivery belongs to `@app/ports/reminders`, never to this feature. |

`featureModule.interface.ts` defines the optional `IFeatureModule` lifecycle (`metadata`,
`initialize`, `dispose`, `getStateSnapshot`) for features that need one. The `@features` barrel
exports every feature entry, including `reminders` and `viewport`.

## Rules

- **No sibling imports.** `@features/csv-importer` must never import `@features/csv-exporter`.
  Cross-feature work is composed in `@app/*` or mediated through an `@engine/*` contract. The layer
  audit and `modularLayerArchitecture.test.ts` both enforce this, including relative-path imports.
- **No domain terms.** A feature takes its vocabulary from the caller: pass in column definitions,
  terminology and schemas rather than importing `@domain/*`.
- **No React.** These are pure TypeScript engines. UI lives in `src/components/`, wiring in `src/app/`.
- **One public entry per feature.** `index.ts` is the surface; keep internals unexported so the
  feature can be extracted later. One production import still reaches past a barrel: `src/components/CalendarImportModal.tsx` imports `parseIcsEntries` from `@features/ics-calendar/icsReader`; the barrel already exports the reader, so the move is one line when the dev preview static-edge ceiling of 673 has room, and it waits because the move adds two static edges to a ceiling with no slack.

## Verification

`npm run verify:engine` typechecks these modules in isolation, and `npm run verify:extraction`
compiles them in a temp directory with no `src/domain` or `src/app` present.

## Adding a feature

1. Create `src/features/<kebab-name>/` with `index.ts` plus the implementation files.
2. Give every file a `@license` header and a sentence saying what the module guarantees.
3. Export the feature from `src/features/index.ts`.
4. Add tests next to it (`*.test.ts`) — they run in the normal `npm test` suite.
5. If the feature needs a capability the platform may not have, declare it in `FeatureMetadata`
   rather than sniffing the environment itself.
