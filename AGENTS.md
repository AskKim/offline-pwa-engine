# Agent Instructions: offline-pwa-engine

- **Repository URL:** `https://github.com/AskKim/offline-pwa-engine`
- **Starter Template URL:** `https://github.com/AskKim/offline-pwa-starter`

## Commands

```bash
npm ci
npm run typecheck
npm run test
npm run test:coverage
```

Script gates (run with `npx tsx`):
- `npx tsx scripts/verify-shareable-identifiers.ts`
- `npx tsx scripts/verify-opt-in-exports.ts`
- `npx tsx scripts/verify-readme-claims.ts`
- `npx tsx scripts/verify-agent-entry.ts`

## Architectural Boundaries

- **React-free framework:** `@engine/*` (`src/engine/`) and `@features/*` (`src/features/`) must NEVER import `react`, `react-dom`, or `lucide-react`. Optional React hooks live in `src/utils/` behind `./react/*` exports.
- **No cross-feature imports:** A feature under `src/features/<name>/` must never import a sibling feature.
- **Zero domain leakage:** No livestock, pedigree, or app-specific terms; keep stored identifiers behind configurable parameters.
- **ES2018 target & zero CDN:** Keep `tsconfig.json` at `ES2018` (`types: []`) and gate modern OPFS/WASM behind runtime probes.
- **Off-limits files in downstream apps:** Never edit Pedigree's boot-locked `main.tsx`, `App.tsx`, `index.html`, or live `release` / Pages workflows.

## Wording

- **Vendor-neutral wording (every AskKim repository):** write teammates as people, by their names (Casey, Bea, Bo, Dana, Nora, Frank) or by role. Call the tool that runs them "the app" or "the runner". Do not use brand, vendor or retired team names for the tool or the team. Check your text for those names before you commit.
