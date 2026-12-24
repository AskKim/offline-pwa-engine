# `src/utils/` — Browser Adapters and UI Utilities

The thin layer between browser/native APIs and the React components that call them. Everything here
is UI plumbing or a browser capability; none of it knows what a pedigree is, and none of it reaches
into storage or the domain to get its work done.

## Catalog

| File | Owns |
| --- | --- |
| `canvasUtils.ts` | Offscreen `<canvas>` / `OffscreenCanvas` teardown and safe area clamping, so image work cannot leak GPU/RAM on Safari or a low-memory tier. |
| `comboboxListPlacement.ts` | Pure dropdown-list placement geometry: five-row height cap, below/above choice, and clamping to the visible band above a dialog footer. |
| `comboboxNav.ts` | Pure WAI-ARIA combobox/listbox index math: arrow/Home/End movement, enabled-option skipping, index clamping. |
| `perfTiming.ts` | Labelled duration ring (last 50 samples) for restores, offloads and exports; never throws into the operation it measures. The app-wide recorder runs only in development builds (inert in production), and the destructive restore is its one caller today. |
| `useAccessibleDialog.ts` | Shared modal behaviour: focus restore on close, `Tab` trapping inside the topmost dialog, `Escape` handling, initial focus. |
| `useActionNotice.ts` | One placed success/error notice: readable minimum time, dismiss, scroll/busy pause, and errors that stay until dismissed. |
| `useAsyncSubmitLock.ts` | Synchronous ref-based double-submit guard plus `useAsyncKeyedLock` for per-row actions, with `try/finally` release. |
| `useKeyboardInset.ts` | Publishes how much of the viewport the on-screen keyboard covers as `--kb-inset` on `<html>`, so form-bearing sheets shrink above it instead of hiding the field being typed in. |
| `useVirtualWindow.ts` | Zero-dependency scroll-window virtualizer for long lists and tables. |

## The one import rule

The framework architecture test (`src/engine/__tests__/frameworkArchitecture.test.ts`) permits exactly one import direction:

```ts
utils: ['engine']
```

So `src/utils/*` may import `@engine/*`, its own files and npm packages such as `react` and
`lucide-react`, and no other app layer — no domain, app, storage, hooks or component code — and no
Node built-ins. Anything that needs a domain type or a store action belongs one layer up; anything
that needs a platform contract belongs in `@engine/*` and is called from here.

## This is the browser swap boundary

`src/utils/` is the layer a native build replaces wholesale. The browser-specific work in this
package lives in `canvasUtils.ts`, `useKeyboardInset.ts` and the browser-facing hooks, so a native
shell needs a check during the port.

## Verification

```bash
npm run verify:layers    # import direction and DOM-global rules
npm run verify:engine    # typechecks utils alongside engine/features in isolation
npm run verify:readmes   # this README must name every module in this folder
```

`src/utils/__tests__/` covers the pure helpers; a new module belongs there with a case that would fail
if its guard were removed.
