# Contributing to The Free Pedigree Project

Thank you for your interest in contributing to the The Free Pedigree Project!

## Contributor Licensing Terms

By submitting a pull request or other contribution to the The Free Pedigree Project, you agree to the following:

1. **Original Work:** You represent that your contribution is your own original work (or that you have the legal right to submit it) and that it does not infringe on any third-party copyrights or patents.
2. **Dual-Licensed Inbound (required — this is what keeps Apache-2.0 distribution possible):** The project is distributed under the **AGPL-3.0-or-later**, and may also be distributed under the **Apache License 2.0** — the route needed to work closely with Apache-2.0 public-interest tooling (such as USDA-aligned software and research tools) and to ship official builds on platforms with restrictive terms (such as the Apple App Store). By submitting a contribution you therefore grant AskKim and the project's maintainers and successors a perpetual, irrevocable, worldwide, non-exclusive, royalty-free, transferable copyright and patent licence to use, reproduce, modify, prepare derivative works of, publicly display, sublicense and distribute your contribution, in source and object form, under **both** the AGPL-3.0-or-later and the Apache License 2.0. The Apache-2.0 side of that grant includes the patent licence in Section 3 of the Apache License 2.0. You keep the copyright in your contribution; this licence is a condition of the contribution being accepted, so do not submit a pull request if you cannot agree to it.
3. **Permissive Dependencies Only:** To preserve compatibility with Apache 2.0 and mobile app store distribution, any new third-party dependencies introduced to the shared codebase must use permissive licenses (such as MIT, Apache 2.0, BSD, or ISC).
4. **Attribution:** You retain the copyright to your contributions, and attribution will be maintained in the project's version control history and contributor records.

The two licence texts are [LICENSE](./LICENSE) (AGPL-3.0) and [LICENSE-APACHE](./LICENSE-APACHE) (Apache License 2.0), and the project notice is [NOTICE](./NOTICE).

### Developer Certificate of Origin (commit sign-off)

Every commit in a pull request must carry a `Signed-off-by:` line whose address matches the commit author. That line certifies the [Developer Certificate of Origin 1.1](./DCO), and it is the provenance record behind the dual-licence grant above — so the Apache-2.0 half of the grant is auditable for every contribution, not just promised in this file.

```bash
git commit -s                     # sign off each new commit
git rebase --signoff origin/main  # add sign-off to commits already written
```

CI checks this on pull requests, which is where third-party contributions arrive. The maintainer's own commits on `main` (including merge-train landings) are not third-party contributions and are not required to carry a trailer.

---

## Development & Verification Workflow

### Local Setup
```bash
npm ci   # deterministic install from the committed lockfile
```

### Required Pre-PR Checks
Run the full verification suite before opening a Pull Request:
```bash
npm run verify            # typecheck, tests, and the four gate scripts
npm run verify:coverage   # the same with the coverage floor
```
CI runs `npm run typecheck`, `npm run test:coverage`, and these four gates:
- `npx tsx scripts/verify-shareable-identifiers.ts`
- `npx tsx scripts/verify-opt-in-exports.ts`
- `npx tsx scripts/verify-readme-claims.ts`
- `npx tsx scripts/verify-agent-entry.ts`

`npx tsx scripts/verify-pages-showcase.ts` is a standalone check for `showcase.json` and Pages subpath isolation. It is not part of `verify` or CI; run it when `showcase.json` or `public/` changes.

What each gate proves, and what it fails on, is documented in
[scripts/README.md](./scripts/README.md).

### Engineering Guardrails
- **React-free framework:** `src/engine/` and `src/features/` must never import `react`, `react-dom` or `lucide-react`. Optional React hooks live in `src/utils/` behind `./react/*` exports.
- **No cross-feature imports:** a feature under `src/features/<name>/` must never import a sibling feature.
- **Zero domain leakage:** no livestock, pedigree or app-specific terms; keep stored identifiers behind configurable parameters.
- **Strict Types:** Do not suppress TypeScript errors with `as any`, `@ts-ignore`, or `@ts-expect-error`.
- **ES2018 target and zero CDN:** keep `tsconfig.json` at `ES2018` (`types: []`) and gate modern OPFS/WASM behind runtime probes.

### Semantic Versioning
This package follows Semantic Versioning (`MAJOR.MINOR.PATCH`):
- **MAJOR** for a breaking public API or export change.
- **MINOR** for a backward-compatible feature or new documented subpath.
- **PATCH** for a backward-compatible fix.

Record every user-visible change in [CHANGELOG.md](./CHANGELOG.md). The owner runs releases and tags. Publishing runs from a published GitHub Release through [.github/workflows/npm-publish.yml](./.github/workflows/npm-publish.yml).
