# Scripts

Repo checks for `offline-pwa-engine`. Run them from the repo root with `npx tsx`.

| Check | Command | What it proves |
| --- | --- | --- |
| `verify-shareable-identifiers.ts` | `npx tsx scripts/verify-shareable-identifiers.ts` | Non-test sources under `src/` carry no livestock terms, and `pedigree` appears only as the package specifier or as a committed default behind a namespace or config value. |
