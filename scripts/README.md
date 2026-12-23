# Scripts

Repo checks for `offline-pwa-engine`. Run them from the repo root with `npx tsx`. `npm run verify:gates` runs the first four rows in order, and CI runs the same four.

| Check | Command | What it proves |
| --- | --- | --- |
| `verify-shareable-identifiers.ts` | `npx tsx scripts/verify-shareable-identifiers.ts` | Non-test sources under `src/` carry no livestock terms, and `pedigree` appears only as the package specifier or as a committed default behind a namespace or config value. |
| `verify-opt-in-exports.ts` | `npx tsx scripts/verify-opt-in-exports.ts` | Every optional capability (QR codecs, OCR, Google Calendar auth, OPFS SQLite) sits behind its documented subpath and is unreachable from the root entry; engine and feature files import no React or lucide-react; `files` stays lean. Google Drive AppFolder sync is not in this repo. |
| `verify-readme-claims.ts` | `npx tsx scripts/verify-readme-claims.ts` | Every relative link in `README.md` resolves, every `npm run <script>` in `README.md` exists in `package.json`, and the licence bullets name `LICENSE`, `LICENSE-APACHE`, `CONTRIBUTING.md` and `NOTICE`, all four present on disk. |
| `verify-agent-entry.ts` | `npx tsx scripts/verify-agent-entry.ts` | Every `npm run <cmd>` and repo-relative path in `AGENTS.md` and `public/llms.txt` resolves, all required `SKILL.md` recipes exist under `skills/`, examples import only documented subpaths that resolve, and public exports in examples and the QR browser adapter carry a two-line JSDoc. |
| `verify-pages-showcase.ts` | `npx tsx scripts/verify-pages-showcase.ts` | Every card in `showcase.json` has `name`, `purpose`, `liveUrl`, `repoUrl` and `modulesUsed` with `https://` URLs, and no showcased app sits inside `public/`. Standalone: not in `verify:gates` or CI; run it when `showcase.json` or `public/` changes. |
