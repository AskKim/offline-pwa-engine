# Scripts

Repo checks for `offline-pwa-engine`. Run them from the repo root with `npx tsx`.

| Check | Command | What it proves |
| --- | --- | --- |
| `verify-shareable-identifiers.ts` | `npx tsx scripts/verify-shareable-identifiers.ts` | Non-test sources under `src/` carry no livestock terms, and `pedigree` appears only as the package specifier or as a committed default behind a namespace or config value. |
| `verify-opt-in-exports.ts` | `npx tsx scripts/verify-opt-in-exports.ts` | Every optional capability (QR codecs, OCR, Google Calendar auth, OPFS SQLite) sits behind its documented subpath and is unreachable from the root entry; engine and feature files import no React or lucide-react; `files` stays lean. Google Drive AppFolder sync is not in this repo. |
